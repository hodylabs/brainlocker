/**
 * The switches of passkeys, Google and single sign-on, and the owner's switch that lets admins move them (ADMINS_CHANGE_SIGN_IN). The
 * switches of tokens and of codes are older and have their own places (token-sign-in.ts, ../routes/email-codes.ts); both ask the same who.
 *
 * Off deletes no key, no passkey and no link, and all of it works again when it is on. What off does is in the readers: no new sign-in
 * (createSession, readOidcConfig, readGoogleConfig, whyNoPasskeys), no session (methodThatCounts), and an AI app approved that way is
 * refused and disconnected at its next request, as with REQUIRE_SSO (../oauth/policy.ts). Here is the write, with every condition in it:
 * who it is, and that the owner keeps a way in that works on this address.
 */
import type { Env } from "../env";
import { codesOffered } from "../email-codes/codes";
import { codeOpensSql } from "../email-codes/address";
import { readSignInSetting } from "../oauth/sign-in-settings";
import { GOOGLE_ISSUER, GOOGLE_LINK, ssoIssuerNow } from "../oidc/client";
import { GOOGLE_NAMES } from "../oidc/google";
import { getSettings } from "../settings/secrets";
import { adminEventStatement, IF_CHANGED, type AdminEvent } from "./admin-audit";
import { besideSsoSql, domainSql, domainStandsSql } from "./sso-rules";
import { TeamAdminError } from "./team-admin";
import { OWNER_ID_SQL } from "./tenancy";
import { ADMINS_MAY, METHOD_ROWS, type Method } from "./token-setting";
import { adminsMay, changeEvenUnlogged, hasLinkSql, hasPasskeySql, holds, maySwitchSql, noNewRuleSql, orNotLogged, ownerSurelyKeeps, RULE_VISIBLE_MS, SSO_REQUIRED, waysIn, whyKept, type Change, type Condition } from "./token-sign-in";

type Value = "off" | "on";
export type Switch = (typeof METHOD_ROWS)[Method] | typeof ADMINS_MAY;
const METHODS = Object.keys(METHOD_ROWS) as Method[];
const SWITCHES: readonly string[] = [...Object.values(METHOD_ROWS), ADMINS_MAY];
export const isSignInSwitch = (key: string): key is Switch => SWITCHES.includes(key);
/** What each is with no row, and with anything in it that means nothing. */
export const SWITCH_DEFAULTS: Readonly<Record<Switch, Value>> = { PASSKEY_SIGN_IN: "on", GOOGLE_SIGN_IN: "on", SSO_SIGN_IN: "on", ADMINS_CHANGE_SIGN_IN: "off" };

/** How each stands, as GET /config shows them. */
export async function savedSwitches(env: Env): Promise<Record<Switch, Value>> {
  const { results } = await env.DB.prepare(`SELECT name, value FROM sign_in_state WHERE name IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(SWITCHES)).all<{ name: Switch; value: string }>();
  const now = { ...SWITCH_DEFAULTS };
  for (const { name, value } of results) if (value === "off" || value === "on") now[name] = value;
  return now;
}

export const noNewRule = (): Condition => ({ sql: noNewRuleSql("?"), args: [Date.now() - RULE_VISIBLE_MS] });
async function ruleAllowsSsoOff(env: Env): Promise<Condition> {
  const rule = await readSignInSetting(env, "REQUIRE_SSO");
  if (!("value" in rule)) throw new TeamAdminError(503, "Whether single sign-on is required cannot be read right now, so nothing was changed. Try again in a minute.", "settings_unread");
  if (rule.value === "on") throw new TeamAdminError(409, SSO_REQUIRED, "sso_required");
  return noNewRule();
}

/** Moves one. `logged`: whether the change is in the activity log. Whatever takes access away is done without that line too, never the other way round. */
export async function writeSignInSwitch(request: Request, env: Env, actorId: string, name: Switch, value: Value): Promise<{ logged: boolean }> {
  const before = (await savedSwitches(env))[name];
  if (before === value) return { logged: true };
  const now = Date.now();
  const event: AdminEvent = { actorId, event: "setting_changed", payload: { name, old: before, new: value } };
  const method = METHODS.find((m) => METHOD_ROWS[m] === name);
  const who = method ? maySwitchSql("?") : `? = ${OWNER_ID_SQL}`;
  const whoArgs = Array(who.split("?").length - 1).fill(actorId);
  const save = (...conditions: Condition[]) => env.DB.prepare(
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT ?, ?, ?, ? WHERE ${[who, ...conditions.map((c) => c.sql)].join(" AND ")}
     ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at WHERE sign_in_state.value <> excluded.value RETURNING 1`,
  ).bind(name, value, actorId, now, ...whoArgs, ...conditions.flatMap((c) => c.args));

  let [changed, logged] = [false, true];
  let keep: Condition | undefined;
  if (value === "on") {
    const [saved] = await env.DB.batch([save(), adminEventStatement(env, event, IF_CHANGED)]).catch(orNotLogged);
    changed = !!saved.results?.length;
  } else if (!method) {
    ({ changed, logged } = await changeEvenUnlogged(env, [save()], event));
  } else {
    const rule = method === "oidc" ? [await ruleAllowsSsoOff(env)] : [];
    keep = await ownerSurelyKeeps(request, env, { ways: [method] }, actorId);
    ({ changed, logged } = await changeEvenUnlogged(env, [
      save(keep, ...rule),
      // They stop with the switch. Ended as well, so that turning it on again does not bring them back.
      env.DB.prepare(`UPDATE sessions SET expires_at = 0 WHERE method = ? AND expires_at > ? AND ${IF_CHANGED}`).bind(method, now),
    ], event));
  }
  // Meanwhile, by somebody else or by a first try whose answer was lost: that is what was asked for.
  if (changed || (await savedSwitches(env))[name] === value) return { logged };
  if (!(await holds(env, { sql: who, args: whoArgs }))) throw new TeamAdminError(403, "Only the owner can change this setting", "owner_only");
  if (keep && !(await holds(env, keep))) throw await whyKept(request, env, { ways: [method!] }, actorId);
  if (method === "oidc" && !(await holds(env, noNewRule()))) throw new TeamAdminError(409, SSO_REQUIRED, "sso_required");
  throw new TeamAdminError(409, "This changed meanwhile. Load the page again.", "changed");
}

/** Whether each way opens the account on the users row `u` now: it works here, is switched on and allowed for them. The places take what worksArgs gives, and `but` a passkey that does not count. */
const worksSql = (host: string, google: string, ssoLinks: string, codes: string, sso: string, but = "''") => {
  const domainAllowed = `${domainSql("i.issuer", "i.hd", "u.id")} IS NULL`;
  return {
    passkey: hasPasskeySql("u.id", host, `AND k.id <> ${but} AND ${besideSsoSql("passkey", "u.id", sso)}`),
    google: hasLinkSql("u.id", google, `AND ${besideSsoSql("google", "u.id", sso)} AND ${domainAllowed}`),
    sso: hasLinkSql("u.id", ssoLinks, `AND ${domainAllowed}`),
    code: `(${codes} AND ${codeOpensSql("u", sso)})`,
  };
};
function worksArgs(host: string, issuers: string, codes: boolean, sso: string | null): unknown[] {
  const links: string[] = JSON.parse(issuers);
  return [host, JSON.stringify(links.filter((i) => i === GOOGLE_LINK)), JSON.stringify(links.filter((i) => i !== GOOGLE_LINK)), codes ? 1 : 0, sso];
}

/** That `userId`, not the owner, still has a way in after they made this change themselves, for the write that makes it. A token is none, as with `only_way` below. */
export async function keepsAWayIn(request: Request, env: Env, userId: string, { ways, passkey }: Pick<Change, "ways" | "passkey">): Promise<Condition> {
  const [{ host, issuers }, sso, codes] = await Promise.all([waysIn(env, request, ways), ssoIssuerNow(env), codesOffered(env)]);
  const works = worksSql("n.host", "n.google", "n.links", "n.codes", "n.sso", "n.but");
  return {
    sql: `EXISTS (SELECT 1 FROM users u, (SELECT ? AS host, ? AS google, ? AS links, ? AS codes, ? AS sso, ? AS but) n WHERE u.id = ? AND u.id <> ${OWNER_ID_SQL} AND (${works.passkey} OR ${works.google} OR ${works.sso} OR ${works.code}))`,
    args: [...worksArgs(host, issuers, codes, sso), passkey ?? "", userId],
  };
}
export const yourLastWayIn = () => new TeamAdminError(409, "This is your last way in. Make a passkey or connect single sign-on first.", "your_last_way_in");

/**
 * How each way stands, for Settings > Sign-in. `only_way`: how many active people, the owner apart, could not get in without it: they have
 * no other one that works here now. A token is never counted as another one, because tokens can be off too, and nobody can tell who has theirs.
 * Somebody whose passkey is for another address of this install counts too: turning passkeys off ends it there as well.
 * `domains`, joined with commas, are ones somebody is about to allow Google from: `outside` says what that would do to whom.
 */
export async function signInMethods(request: Request, env: Env, domains = "") {
  const [{ host, issuers }, on, admins, sso, google, codes] = await Promise.all([
    waysIn(env, request), savedSwitches(env), adminsMay(env), ssoIssuerNow(env), getSettings(env, GOOGLE_NAMES), codesOffered(env),
  ]);
  const works = worksSql("?1", "?2", "?3", "?4", "?5");
  const people = `WITH people AS (SELECT u.id, u.name, EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id = u.id) AS any_passkey, ${works.passkey} AS passkey,
                    ${works.google} AS google, ${works.sso} AS sso, ${works.code} AS code
               FROM users u WHERE u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0) AND u.id <> ${OWNER_ID_SQL})`;
  const args = worksArgs(host, issuers, codes, sso);
  const only = await env.DB.prepare(
    `${people}
     SELECT COALESCE(SUM(any_passkey AND NOT google AND NOT sso AND NOT code), 0) AS passkey, COALESCE(SUM(google AND NOT passkey AND NOT sso AND NOT code), 0) AS google,
            COALESCE(SUM(sso AND NOT passkey AND NOT google AND NOT code), 0) AS sso, COALESCE(SUM(code AND NOT passkey AND NOT google AND NOT sso), 0) AS code,
            COALESCE(SUM(NOT passkey AND NOT google AND NOT sso AND NOT code), 0) AS token
       FROM people`,
  ).bind(...args).first<Record<"passkey" | "google" | "sso" | "code" | "token", number>>();
  return {
    passkey: { on: on.PASSKEY_SIGN_IN === "on", only_way: only!.passkey },
    google: { on: on.GOOGLE_SIGN_IN === "on", set_up: !!(google.GOOGLE_CLIENT_ID && google.GOOGLE_CLIENT_SECRET), only_way: only!.google },
    sso: { on: on.SSO_SIGN_IN === "on", set_up: !!sso, only_way: only!.sso, ...(sso === GOOGLE_ISSUER && { is_google: true }) },
    code: { only_way: only!.code },
    token: { only_way: only!.token },
    admins_may: admins,
    ...(domains && { outside: await outsideOf(env, people, args, domains, sso === GOOGLE_ISSUER ? GOOGLE_ISSUER : GOOGLE_LINK) }),
  };
}

const NAMES_SHOWN = 10;
/**
 * Whom Google would no longer let in if only `domains` were allowed, the owner apart: `refused` have an account from elsewhere, and of
 * `unknown` Google has not said it yet, so they sign in with it once more. `issuer`: where links to Google count now, the button or single sign-on. `only_google` of them have no other way in, `names` are the first.
 */
async function outsideOf(env: Env, people: string, args: unknown[], domains: string, issuer: string) {
  const { results } = await env.DB.prepare(
    `${people}
     SELECT p.name, ${domainStandsSql("i.hd", "?6")} AS stands, NOT (p.passkey OR p.code OR (p.sso AND i.issuer = '${GOOGLE_LINK}')) AS stuck
       FROM people p JOIN user_identities i ON i.user_id = p.id AND i.issuer = ?7 WHERE stands IS NOT NULL ORDER BY p.name, p.id`,
  ).bind(...args, domains, issuer).all<{ name: string; stands: "refused" | "unknown"; stuck: number }>();
  const group = (stands: "refused" | "unknown") => {
    const all = results.filter((r) => r.stands === stands), stuck = all.filter((r) => r.stuck);
    return { people: all.length, only_google: stuck.length, names: stuck.slice(0, NAMES_SHOWN).map((r) => r.name) };
  };
  return { refused: group("refused"), unknown: group("unknown") };
}
