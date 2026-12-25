/**
 * TOKEN_SIGN_IN: whether AUTH_TOKEN and people's own tokens sign anybody in. The gate itself is TOKENS_ON_SQL
 * (src/lib/token-setting.ts). Here is who may move the switch and when, and what the owner sees before they do.
 *
 * Off deletes nothing: every token is refused, and works again once it is on. An admin may move it too while the owner lets them
 * (ADMINS_CHANGE_SIGN_IN), and on only while that brings back no token the owner may not know of.
 *
 * Here is also the one question that every change asks which can take a way in away from the owner: which are they sure to have after it
 * (ownerSurelyKeeps)? test/integration/owner-keeps-a-way-in.test.ts asks it of every state.
 */
import { liveSessionSql } from "./live-session";
import type { Env } from "../env";
import { adminEventStatement, IF_CHANGED, NOT_LOGGED, type AdminEvent } from "./admin-audit";
import { classifyD1DailyLimitError } from "./daily-limit";
import { GRANT_PAGE, isOf, revokeTools } from "../oauth/authorize";
import { passkeysAllowed } from "../oauth/sign-in-settings";
import { GOOGLE_LINK, label, linkIssuer, ssoIssuerNow, type OidcConfig } from "../oidc/client";
import { readProviders } from "../oidc/google";
import { unlinkedOf, type Unlinked } from "../oidc/flow";
import { siteOf } from "../passkeys/ceremony";
import { ownerSecret } from "./http";
import { hashToken, type Identity } from "./identity";
import { can } from "./permissions";
import { sessionHash } from "./session";
import { besideSsoSql, linkAllowedSql } from "./sso-rules";
import { activeAdminSql, TeamAdminError } from "./team-admin";
import { isOwnerNow, OWNER_BY_SECRET_SQL, OWNER_ID_SQL } from "./tenancy";
import { settingsKeyLost } from "../settings/secrets";
import { ADMINS_MAY, keepSpentCode, LONG_ENOUGH, type Method, methodOnSql, rowOnSql, setupCode, spentCodeKept, tokensOff } from "./token-setting";

const ACTIVE = "u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)";
const DAY_MS = 86_400_000;

/** What someone could sign in with here now: passkeys of this host ("" is none, and matches no row; so while the settings key is lost), and links of these providers, a JSON list. Without those of `leaving`. */
export async function waysIn(env: Env, request: Request, leaving: readonly string[] = []): Promise<{ host: string; issuers: string }> {
  const [allowed, { sso, google }] = await Promise.all([passkeysAllowed(env), readProviders(env)]);
  const staying = [!leaving.includes("oidc") && sso, !leaving.includes("google") && google].filter((c): c is OidcConfig => !!c);
  return { host: allowed && !leaving.includes("passkey") && !(await settingsKeyLost(env)) ? siteOf(request).rpID : "", issuers: JSON.stringify(staying.map(linkIssuer)) };
}
/** Whether `user` has one that works, for the host and the issuers bound to these two places. Whether it is switched off is asked here, in the statement itself. */
export const hasPasskeySql = (user: string, host: string, more = "") => `EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id = ${user} AND k.rp_id = ${host} ${more} AND ${methodOnSql("passkey")})`;
/** For an admin's request, which can come over any address of this install: an old passkey of the owner's there says nothing about where they sign in. */
const PASSKEY_USED_MS = 30 * DAY_MS;
/** Whether the link `i` is of one of these providers, and that way is not switched off. */
const linkWorksSql = (issuers: string) => `i.issuer IN (SELECT value FROM json_each(${issuers})) AND ${rowOnSql(`CASE i.issuer WHEN '${GOOGLE_LINK}' THEN 'GOOGLE_SIGN_IN' ELSE 'SSO_SIGN_IN' END`)}`;
export const hasLinkSql = (user: string, issuers: string, more = "") => `EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = ${user} ${more} AND ${linkWorksSql(issuers)})`;

/**
 * What the providers are read from, as one text. ownerSurelyKeeps reads this before waysIn and asks in the statement
 * that it is still the same: a secret may be deleted in between, and the link then opens nothing.
 */
const PROVIDERS_SQL = `(SELECT COALESCE((SELECT group_concat(s.name || s.iv) FROM (SELECT name, iv FROM app_secrets WHERE name GLOB 'OIDC_*' OR name GLOB 'GOOGLE_*' ORDER BY name) s), '') || COALESCE((SELECT id FROM app_settings_key LIMIT 1), ''))`;
const providersNow = async (env: Env): Promise<string> => (await env.DB.prepare(`SELECT ${PROVIDERS_SQL} AS now`).first<{ now: string }>())!.now;

/** Longer than KV takes to show a new value everywhere. */
export const RULE_VISIBLE_MS = 120_000;
/**
 * REQUIRE_SSO is in KV, which can show an old value for about a minute, and has its line in the activity log before it is written
 * (changeSignInSetting). So a line of the last two minutes counts too: whoever turned it on asks after the write whether the owner can
 * still sign in with it, and one of the two sees the other, whichever comes first.
 */
export const noNewRuleSql = (since: string) =>
  `NOT EXISTS (SELECT 1 FROM admin_events e WHERE e.created_at > ${since} AND e.event = 'setting_changed' AND json_extract(e.payload, '$.name') = 'REQUIRE_SSO' AND json_extract(e.payload, '$.new') = 'on')`;

/** A condition for a write, with what belongs in its places. */
export interface Condition { sql: string; args: unknown[] }
/** Whether it holds now, for the answer before or after a write that asks it too. */
export const holds = async (env: Env, { sql, args }: Condition): Promise<boolean> => !!(await env.DB.prepare(`SELECT 1 WHERE ${sql}`).bind(...args).first());

/** What a change takes from the owner. Unlinking them takes the ways of their links, and requiring single sign-on takes ONLY_SSO. */
export interface Change {
  tokens?: true;
  ways?: readonly Method[];
  /** This passkey of theirs. */
  passkey?: string;
  /** The saved values behind these. Where the owner has no such link they lose nothing. */
  providers?: readonly ("oidc" | "google")[];
}
export const ONLY_SSO: Change = { ways: ["passkey", "google"] };

/** That the session bound here was opened with the link `i`, after the saved values of its provider last changed. A function: GOOGLE_LINK may not be there yet while this file loads. */
const shownSql = () => `EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ? AND ${liveSessionSql("s", "?")} AND s.user_id = i.user_id AND s.method = CASE i.issuer WHEN '${GOOGLE_LINK}' THEN 'google' ELSE 'oidc' END
  AND NOT EXISTS (SELECT 1 FROM app_secrets p WHERE p.updated_at > s.created_at AND p.name GLOB CASE s.method WHEN 'google' THEN 'GOOGLE_*' ELSE 'OIDC_*' END))`;

/**
 * That after `change` the owner surely has a way in, for the write that makes it. What counts:
 * - AUTH_TOKEN while it opens their account. That tokens are on does not say so: it may be gone, or ended by a setup code.
 * - A passkey of this address. In an admin's request (`actorId`) only one that the owner used here lately (PASSKEY_USED_MS).
 * - A link, only in a request of the owner's own session that was opened with a link of that kind after the provider's saved values last
 *   changed, and while the providers stay as they were read. That it is there says nothing: its secret may be wrong or have expired.
 * A passkey and Google count only while nobody has just required single sign-on, which refuses both (noNewRuleSql).
 * shortcut: a secret in Cloudflare has no date, so a session from before it was changed there still counts; nothing here can see that.
 * `loose` leaves one of these conditions out, to say why it does not hold.
 */
export async function ownerSurelyKeeps(request: Request, env: Env, change: Change, actorId: string, loose?: "rule" | "proof"): Promise<Condition> {
  const [now, providers] = [Date.now(), await providersNow(env)];
  const [{ host, issuers }, session, byOwner] = await Promise.all([waysIn(env, request, [...(change.ways ?? []), ...(change.providers ?? [])]), sessionHash(request, env), isOwnerNow(env, actorId)]);
  const since = loose ? Number.MAX_SAFE_INTEGER : now - RULE_VISIBLE_MS;
  const ways: Condition[] = [
    { sql: `${OWNER_ID_SQL} = ${OWNER_BY_SECRET_SQL}`, args: [change.tokens ? "" : await secretHash(env)] },
    { sql: `(${hasPasskeySql(OWNER_ID_SQL, "?", "AND k.id <> ? AND COALESCE(k.last_used_at, k.created_at) > ?")} AND ${noNewRuleSql("?")})`, args: [host, change.passkey ?? "", byOwner ? -1 : now - PASSKEY_USED_MS, since] },
  ];
  if (byOwner) ways.push({
    sql: `(${PROVIDERS_SQL} = ? AND EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = ${OWNER_ID_SQL} AND ${linkWorksSql("?")} AND (i.issuer <> '${GOOGLE_LINK}' OR ${noNewRuleSql("?")})
      AND ${loose === "proof" ? "1" : shownSql()}))`,
    args: [providers, issuers, since, ...(loose === "proof" ? [] : [session, now])],
  });
  if (change.providers) ways.push({
    sql: `NOT EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = ${OWNER_ID_SQL} AND CASE i.issuer WHEN '${GOOGLE_LINK}' THEN 'google' ELSE 'oidc' END IN (SELECT value FROM json_each(?)))`,
    args: [JSON.stringify(change.providers)],
  });
  return { sql: `(${ways.map((way) => way.sql).join(" OR ")})`, args: ways.flatMap((way) => way.args) };
}

/** What each refusal says here, and its code for the screens, which say it in the person's language. */
export const SSO_REQUIRED = "Single sign-on is required here. Stop requiring it first, in Settings, Sign-in, Sign-in rules. If you have just done that, wait two minutes.";
const LAST = "This is the last way in that is sure to work for you. Add another one first.";
const OWNERS_LAST = "This is the owner's last way in that is sure to work, so only the owner can turn it off. For an admin only two count: AUTH_TOKEN, and a passkey the owner used on this address in the last 30 days.";
const SHOW_THE_LINK = "Nobody can tell whether Google or single sign-on still lets you in. Sign in once with it, then try again from there.";
/** Why ownerSurelyKeeps does not hold for `change`: only the two minutes are missing, or only that a link shows that it works, or there is nothing. */
export async function whyKept(request: Request, env: Env, change: Change, actorId: string): Promise<TeamAdminError> {
  const without = async (loose: "rule" | "proof") => holds(env, await ownerSurelyKeeps(request, env, change, actorId, loose));
  if (await without("rule")) return new TeamAdminError(409, SSO_REQUIRED, "sso_required");
  if (!(await isOwnerNow(env, actorId))) return new TeamAdminError(409, OWNERS_LAST, "last_way_in");
  return (await without("proof")) ? new TeamAdminError(409, SHOW_THE_LINK, "sign_in_with_link") : new TeamAdminError(409, LAST, "last_way_in");
}

const ADMINS_MAY_SQL = `EXISTS (SELECT 1 FROM sign_in_state am WHERE am.name = '${ADMINS_MAY}' AND am.value = 'on')`;
export const adminsMay = async (env: Env): Promise<boolean> => !!(await env.DB.prepare(`SELECT 1 WHERE ${ADMINS_MAY_SQL}`).first());
/** Whether `actor` is an admin, not the owner, who may move a switch at the moment of the write. */
const adminMaySql = (actor: string) => `(${actor} <> ${OWNER_ID_SQL} AND ${activeAdminSql(actor)} AND ${ADMINS_MAY_SQL})`;
export const maySwitchSql = (actor: string) => `(${actor} = ${OWNER_ID_SQL} OR ${adminMaySql(actor)})`;
/** An admin signed in at the dashboard, while the owner lets them. A code gives a session no admin's rights, and no role has "run". */
export const mayAsAdmin = async (env: Env, auth: Identity): Promise<boolean> =>
  auth.auth.via === "session" && can(auth, "run") && !(await isOwnerNow(env, auth.userId)) && (await adminsMay(env));

/**
 * For what takes access away: `change` with its line in one transaction, and once more without the line if that fails, because the
 * line must not be what keeps somebody in. `line` comes right after the change, `first` before it. False when there is no line.
 */
export async function changeEvenUnlogged(env: Env, [change, ...rest]: D1PreparedStatement[], event: AdminEvent, first: D1PreparedStatement[] = []): Promise<{ changed: boolean; logged: boolean }> {
  const run = async (line: D1PreparedStatement[]) => !!(await env.DB.batch([...first, change, ...line, ...rest]))[first.length].results?.length;
  try {
    return { changed: await run([adminEventStatement(env, event, IF_CHANGED)]), logged: true };
  } catch (e) {
    console.error(`${event.event} is not in the activity log, and is done all the same:`, e);
    return { changed: await run([]), logged: false };
  }
}
/** For what gives access, whose line is in the same transaction: nothing was changed, and the answer says so. */
export const orNotLogged = (e: unknown): never => {
  if (classifyD1DailyLimitError(e)) throw e; // src/index.ts names the limit
  console.error("The activity log could not be written, so the change was not made:", e);
  throw new TeamAdminError(503, NOT_LOGGED, "not_logged");
};

const NOT_YOUR_WAY_IN = { error: "Sign in on this address with a passkey, Google or single sign-on first, then turn tokens off from there.", code: "sign_in_first" };
const NO_KNOWN_TOKEN = { error: "Tokens cannot be turned on: this Brain Locker has no AUTH_TOKEN that is yours. Set one never used here before with `npx wrangler secret put AUTH_TOKEN`, then try again.", code: "no_known_token" };
const OWNER_TURNS_ON = { error: "AUTH_TOKEN was changed while tokens were off, so only the owner can turn them on again.", code: "owner_turns_on" };
const TOKENS_GO: Change = { tokens: true };
/** Why this one stays where it is. */
async function whyNot(request: Request, env: Env, wanted: "off" | "on", actorId: string): Promise<{ error: string; code: string }> {
  const byOwner = await isOwnerNow(env, actorId);
  if (wanted === "on") return !byOwner && (await env.DB.prepare(changedWhileOff()).first()) ? OWNER_TURNS_ON : NO_KNOWN_TOKEN;
  // It may be only that this is no session of theirs.
  if (byOwner && (await holds(env, await ownerSurelyKeeps(request, env, TOKENS_GO, actorId)))) return NOT_YOUR_WAY_IN;
  const { message, code } = await whyKept(request, env, TOKENS_GO, actorId);
  return byOwner && code === "last_way_in" ? NOT_YOUR_WAY_IN : { error: message, code: code! };
}

/** The owner from a session of their own, or an admin they let do it: and that the owner keeps a way in. */
async function offAllowed(request: Request, env: Env, actorId: string): Promise<Condition> {
  const [session, keep] = [await sessionHash(request, env), await ownerSurelyKeeps(request, env, TOKENS_GO, actorId)];
  const admin = adminMaySql("?");
  return {
    sql: `(EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND ${liveSessionSql("s", "?")} AND s.method <> 'email' AND u.id = ? AND u.id = ${OWNER_ID_SQL} AND ${ACTIVE}) OR ${admin}) AND ${keep.sql}`,
    args: [session, Date.now(), actorId, ...Array(admin.split("?").length - 1).fill(actorId), ...keep.args],
  };
}
/** The AUTH_TOKEN this Worker runs with (hashed, ?3) is the newest one, and the owner's. Otherwise nobody would know a token that works. ?4 who it is: for an admin it must not have changed meanwhile. */
const onAllowed = () => `(EXISTS (SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ?1 AND ${liveSessionSql("s", "?2")} AND u.id = ?4 AND u.id = ${OWNER_ID_SQL} AND ${ACTIVE}) OR (${adminMaySql("?4")} AND NOT EXISTS (${changedWhileOff()})))
  AND EXISTS (SELECT 1 FROM (SELECT user_id, hash FROM owner_secrets ORDER BY created_at DESC, rowid DESC LIMIT 1) n WHERE n.hash = ?3 AND n.user_id = ${OWNER_ID_SQL})`;

export const secretHash = async (env: Env) => { const secret = ownerSecret(env); return secret ? hashToken(secret) : ""; };

const mayTurnOff = async (request: Request, env: Env, actorId: string): Promise<boolean> => holds(env, await offAllowed(request, env, actorId));
const mayTurnOn = async (request: Request, env: Env, actorId: string): Promise<boolean> =>
  !!(await env.DB.prepare(`SELECT 1 WHERE ${onAllowed()}`).bind(await sessionHash(request, env), Date.now(), await secretHash(env), actorId).first());

/** Why this request may not set TOKEN_SIGN_IN to `value`, or null. The write asks the same again. */
export async function tokenSignInError(request: Request, env: Env, auth: Identity, value: unknown): Promise<{ error: string; code?: string; status: number } | null> {
  const asAdmin = await mayAsAdmin(env, auth);
  if (!asAdmin && (auth.auth.via !== "session" || !(await isOwnerNow(env, auth.userId)))) return { error: "Only the owner can do this", status: 403 };
  if (value !== "off" && value !== "on") return { error: "TOKEN_SIGN_IN must be one of off, on", status: 400 };
  if ((value === "off") === (await tokensOff(env))) return null;
  const allowed = await (value === "off" ? mayTurnOff : mayTurnOn)(request, env, auth.userId);
  return allowed ? null : { ...(await whyNot(request, env, value, auth.userId)), status: 409 };
}

/** Sets it, with every condition inside the write. `logged`: whether the change is in the activity log. */
export async function writeTokenSignIn(request: Request, env: Env, value: "off" | "on", actorId: string): Promise<{ logged: boolean }> {
  let logged = true;
  if ((value === "off") === (await tokensOff(env))) return { logged };
  const [session, now] = [await sessionHash(request, env), Date.now()];
  let changed: boolean;
  const event: AdminEvent = { actorId, event: `token_sign_in_${value}` };
  if (value === "off") {
    const allowed = await offAllowed(request, env, actorId);
    ({ changed, logged } = await changeEvenUnlogged(env, [env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'TOKEN_SIGN_IN', 'off', ?, ? WHERE ${allowed.sql}
       ON CONFLICT (name) DO UPDATE SET value = 'off', updated_by = excluded.updated_by, updated_at = excluded.updated_at RETURNING 1`,
    ).bind(actorId, now, ...allowed.args)], event));
  } else {
    const [, on] = await env.DB.batch([
      // An AUTH_TOKEN changed while tokens were off ended nothing then. The one before it must not come back to life now, so
      // the new one takes its place in the owner's row. Their passkeys, link, sessions, keys and tools stay, and that is no
      // proof that they are the owner's own: somebody with a stolen token may have made them before tokens went off. What ends
      // those is SETUP_CODE with "end everything else" (src/passkeys/setup.ts); secretChangedWhileOff tells the owner to think of it.
      env.DB.prepare(
        `UPDATE users SET token_hash = ?3 WHERE id = ${OWNER_ID_SQL} AND token_hash <> ?3 AND ${onAllowed()}
            AND (token_hash IN (SELECT hash FROM owner_secrets)
              OR EXISTS (SELECT 1 FROM owner_secrets n JOIN sign_in_state t ON t.name = 'TOKEN_SIGN_IN' AND t.value = 'off' WHERE n.hash = ?3 AND n.created_at >= t.updated_at))`,
      ).bind(session, now, await secretHash(env), actorId),
      env.DB.prepare(
        `UPDATE sign_in_state SET value = 'on', updated_by = ?4, updated_at = ?2 WHERE name = 'TOKEN_SIGN_IN' AND ${onAllowed()} RETURNING 1`,
      ).bind(session, now, await secretHash(env), actorId),
      adminEventStatement(env, event, IF_CHANGED),
    ]).catch(orNotLogged);
    changed = !!on.results?.length;
  }
  // Off meanwhile, by somebody else or by a first try whose answer was lost: that is what was asked for.
  if (!changed && !(value === "off" && (await tokensOff(env)))) {
    const why = await whyNot(request, env, value, actorId);
    throw new TeamAdminError(409, why.error, why.code);
  }
  return { logged };
}

/** The provider without whose link the owner would not surely get in, or null: wrong new values for it may leave them a setup code. */
export async function ownersOnlyProvider(request: Request, env: Env, ownerId: string): Promise<"oidc" | "google" | null> {
  for (const way of ["google", "oidc"] as const) {
    const { issuers } = await waysIn(env, request, [way === "google" ? "oidc" : "google"]);
    if ((await holds(env, { sql: hasLinkSql(OWNER_ID_SQL, "?"), args: [issuers] })) && !(await holds(env, await ownerSurelyKeeps(request, env, { providers: [way] }, ownerId)))) return way;
  }
  return null;
}

const LINKS_GO: Change = { ways: ["oidc", "google"] };
/** The owner's own unlink while no token opens their account. Unlike anybody else's it leaves their passkeys, and needs one that works here. */
export async function unlinkOwner(request: Request, env: Env, ownerId: string): Promise<Unlinked | null> {
  const keep = await ownerSurelyKeeps(request, env, LINKS_GO, ownerId);
  const [links] = await env.DB.batch<{ issuer: string; subject: string; label: string; created_at: number; hd: string | null }>([
    env.DB.prepare(`DELETE FROM user_identities WHERE user_id = ? AND ${keep.sql} RETURNING issuer, subject, label, created_at, hd`).bind(ownerId, ...keep.args),
    env.DB.prepare(`UPDATE sessions SET expires_at = 0 WHERE user_id = ? AND method IN ('oidc', 'google') AND changes() > 0`).bind(ownerId),
  ]);
  if (links.results?.length) {
    if (await passkeysAllowed(env)) return unlinkedOf(links);
    // REQUIRE_SSO came on meanwhile, so the passkey this counted on is refused now. PATCH /config looks again after its write
    // too, so whichever of the two comes last sees the other.
    await env.DB.batch(links.results.map((gone) => env.DB.prepare(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at, hd) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
      .bind(gone.issuer, gone.subject, gone.label, ownerId, gone.created_at, gone.hd)));
    throw await whyKept(request, env, LINKS_GO, ownerId);
  }
  if (await env.DB.prepare(`SELECT 1 FROM user_identities WHERE user_id = ?`).bind(ownerId).first()) throw await whyKept(request, env, LINKS_GO, ownerId);
  return null;
}

/** Everybody who has a connected AI tool, as the OAuth library files them: by user ID, or "owner" for AUTH_TOKEN. */
async function toolHolders(env: Env): Promise<string[]> {
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await env.OAUTH_KV.list({ prefix: "grant:", cursor });
    for (const { name } of page.keys) ids.add(name.split(":")[1]);
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return [...ids];
}

const cutoffOf = (env: Env) => env.DB.prepare(`SELECT CAST(value AS INTEGER) AS at FROM sign_in_state WHERE name = 'TOKEN_TOOLS_CUTOFF'`).first<{ at: number }>();

// shortcut: looks at 300 connections at most, for one request's subrequest limit; page the answer if a team ever has more.
const MAX_LISTED = 300;

/** The AI tools somebody approved with a token. They keep working while tokens are off, until the owner disconnects them. */
async function toolsApprovedWithToken(env: Env): Promise<{ id: string; name: string; approvedAt: number }[]> {
  const provider = (env as any).OAUTH_PROVIDER;
  const since = (await cutoffOf(env))?.at ?? 0;
  const names = new Map<string, Promise<string>>();
  const nameOf = (clientId: string) => {
    if (!names.has(clientId)) names.set(clientId, provider.lookupClient(clientId).then((c: any) => label(c?.clientName) ?? "A tool with no name"));
    return names.get(clientId)!;
  };
  const tools: { id: string; name: string; approvedAt: number }[] = [];
  let seen = 0;
  for (const holder of await toolHolders(env)) {
    let cursor: string | undefined;
    do {
      const page = await provider.listUserGrants(holder, { limit: GRANT_PAGE, cursor });
      seen += page.items.length;
      for (const grant of page.items) {
        const approvedAt = grant.createdAt * 1000; // whole seconds
        if (isOf("token", grant.metadata) && approvedAt + 1000 > since) tools.push({ id: grant.id, name: await nameOf(grant.clientId), approvedAt });
      }
      cursor = page.cursor;
    } while (cursor && seen < MAX_LISTED);
    if (seen >= MAX_LISTED) break;
  }
  return tools.sort((a, b) => b.approvedAt - a.approvedAt);
}

/**
 * Disconnects every AI tool approved with a token, whoever approved it. The moment written down is what stops them, on their
 * next request (resolveIdentityByUserId); deleting the connections only tidies up, because a refresh under way can write one back.
 */
export async function disconnectTokenTools(env: Env, actorId: string): Promise<{ toolsDisconnected: number; toolsFailed: boolean; logged?: false }> {
  const now = Date.now();
  let [toolsDisconnected, toolsFailed, logged] = [0, false, true];
  const cutoff = env.DB.prepare(
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_TOOLS_CUTOFF', ?1, ?2, ?3)
     ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
      WHERE CAST(excluded.value AS INTEGER) > CAST(sign_in_state.value AS INTEGER)`, // two at once: the later moment stays
  ).bind(String(now), actorId, now);
  try {
    await env.DB.batch([cutoff, adminEventStatement(env, { actorId, event: "token_tools_disconnected" })]);
  } catch (e) {
    // Neither the line nor the moment keeps the connections below from being deleted. Without the moment one may come back: that is a failure.
    console.error("token_tools_disconnected is not in the activity log, and the tools are disconnected all the same:", e);
    logged = false;
    await cutoff.run().catch((e) => { console.error("The moment from which AI tools are refused could not be saved:", e); toolsFailed = true; });
  }
  try {
    for (const holder of await toolHolders(env)) {
      const done = await revokeTools(env, holder, "token", now);
      toolsDisconnected += done.toolsDisconnected;
      toolsFailed ||= done.toolsFailed;
    }
  } catch (e) {
    console.error("Listing the connected AI tools failed (those approved before the saved moment are refused all the same):", e);
    toolsFailed = true;
  }
  return { toolsDisconnected, toolsFailed, ...(!logged && { logged: false as const }) };
}

/** AUTH_TOKEN was changed after tokens went off, and the owner has not ended everything else with a setup code since. */
const changedWhileOff = () => `SELECT 1 FROM sign_in_state t WHERE t.name = 'TOKEN_SIGN_IN' AND t.value = 'off'
  AND (SELECT MAX(created_at) FROM owner_secrets) > MAX(t.updated_at,
    COALESCE((SELECT CAST(value AS INTEGER) FROM sign_in_state WHERE name = 'TOKEN_TOOLS_CUTOFF:' || ${OWNER_ID_SQL}), 0))`;

/** What the owner sees before they move the switch. `blockedReason`: why it cannot be moved from where it is now. */
export async function tokenSignInStatus(request: Request, env: Env, ownerId: string) {
  const [off, { host, issuers }, sso, now] = [await tokensOff(env), await waysIn(env, request), await ssoIssuerNow(env), Date.now()];
  const may = await (off ? mayTurnOn : mayTurnOff)(request, env, ownerId);
  const why = may ? null : await whyNot(request, env, off ? "on" : "off", ownerId);
  const code = setupCode(env);
  const codeHash = code ? await hashToken(code) : "";
  const [people, recent, keys, spent, changed] = await env.DB.batch<any>([
    env.DB.prepare(`SELECT u.id, u.name FROM users u WHERE ${ACTIVE} AND u.id <> ${OWNER_ID_SQL} AND NOT ${hasPasskeySql("u.id", "?1", `AND ${besideSsoSql("passkey", "u.id", "?3")}`)}
        AND NOT ${hasLinkSql("u.id", "?2", `AND ${linkAllowedSql("i", "?3")}`)} ORDER BY u.name`).bind(host, issuers, sso),
    env.DB.prepare(`SELECT u.id, u.name, u.last_used_at AS lastUsedAt FROM users u WHERE ${ACTIVE} AND u.last_used_at > ? ORDER BY u.last_used_at DESC`).bind(now - 30 * DAY_MS),
    env.DB.prepare(`SELECT 1 FROM export_tokens WHERE scopes <> '' AND revoked_at IS NULL AND expires_at > ? LIMIT 1`).bind(now),
    env.DB.prepare(`SELECT 1 FROM setup_codes_used WHERE hash = ?`).bind(codeHash),
    env.DB.prepare(changedWhileOff()),
  ]);
  const usedHere = !!spent.results?.length;
  const kept = !!code && await spentCodeKept(env, codeHash).catch(() => false);
  // A code used before 0.3.0, or whose record failed then.
  const notKept = usedHere && !kept && !(await keepSpentCode(env, codeHash));
  return {
    tokenSignIn: off ? "off" : "on",
    canTurnOff: !off && may,
    canTurnOn: off && may,
    blockedReason: why && why.error,
    blockedCode: why && why.code,
    peopleWithoutWayIn: people.results as { id: string; name: string }[],
    toolsApprovedWithToken: await toolsApprovedWithToken(env),
    tokensUsedRecently: recent.results as { id: string; name: string; lastUsedAt: number }[],
    hasScriptKey: !!keys.results?.length,
    // Only that it can be guessed: not the value, and not how long it is.
    tokenShort: !off && !!ownerSecret(env) && ownerSecret(env)!.length < LONG_ENOUGH,
    setupCodeUnused: !!code && !usedHere && !kept,
    setupCodeNotKept: notKept,
    secretChangedWhileOff: !!changed.results?.length,
  };
}
