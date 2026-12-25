/**
 * REQUIRE_SSO, MAX_SIGN_IN_AGE_DAYS and APPROVALS_WITHOUT_SSO. To a client they are settings like any other (src/routes/config.ts).
 * They are stored apart, each under its own KV key, because the shared settings are one blob: a write that
 * repairs a damaged one, or merges onto a stale read, must never switch single sign-on off. resolveConfig
 * does not know them, so no code can read them as a setting that is simply at its default.
 */
import type { Env } from "../env";
import { adminEventStatement, writeAdminEvent } from "../lib/admin-audit";
import { activeAdminSql, changedRows, TeamAdminError } from "../lib/team-admin";
import { tokensOff } from "../lib/token-setting";
import { GOOGLE_LINK, oidcIntended, readOidcConfig } from "../oidc/client";
import { readGoogleConfig } from "../oidc/google";

export interface SignInSettings {
  /**
   * "on": members connect AI tools only through single sign-on, and a connection they approved with a
   * token, or a member's token sent to /mcp, is refused. The owner's AUTH_TOKEN works.
   * NOT covered: a member's token still works on the REST API and the dashboard, because hooks and scripts
   * depend on it, so whoever holds one can still read and change everything that member can. With an
   * admin's token that includes linking a sign-in to someone who has none, but not this setting (src/routes/config.ts).
   * PATCH /config refuses "on" until OIDC is set up and the owner has linked a sign-in.
   */
  REQUIRE_SSO: "off" | "on";
  /**
   * Days a connected AI tool works after the sign-in that approved it. 0 means no limit. Refreshing is not
   * signing in. A connection with no recorded date (from before it was recorded) counts as too old.
   * Tokens have no age, so this covers neither the API nor a token sent straight to /mcp.
   */
  MAX_SIGN_IN_AGE_DAYS: number;
  /**
   * "on": a token is enough to approve what is waiting for a team. Whoever holds an approver's token can then
   * approve, an AI tool included, so it is only for a brain without single sign-on: while any OIDC value is set
   * this does nothing, whatever is stored, and PATCH /config refuses "on". Only a person or the owner's password turns it
   * on, or an admin's token could and then approve. Unreadable counts as off, and so does this while token sign-in is off.
   */
  APPROVALS_WITHOUT_SSO: "off" | "on";
}
export type SignInSettingKey = keyof SignInSettings;

export const SIGN_IN_DEFAULTS: Readonly<SignInSettings> = { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, APPROVALS_WITHOUT_SSO: "off" };
const KEYS = Object.keys(SIGN_IN_DEFAULTS) as SignInSettingKey[];
const kvKey = (key: SignInSettingKey) => `config:${key}`;

export const isSignInSetting = (key: string): key is SignInSettingKey => (KEYS as string[]).includes(key);

/** Why a value is not acceptable, or null when it is. */
export function signInSettingError(key: SignInSettingKey, value: unknown): string | null {
  if (key !== "MAX_SIGN_IN_AGE_DAYS") return value === "off" || value === "on" ? null : `${key} must be one of off, on`;
  return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 365 ? null : `${key} must be a whole number between 0 and 365`;
}

type Stored<K extends SignInSettingKey> = { value: SignInSettings[K] } | { problem: "unreadable" | "nonsense" };

export async function readSignInSetting<K extends SignInSettingKey>(env: Env, key: K): Promise<Stored<K>> {
  let raw: string | null;
  try {
    raw = await env.OAUTH_KV.get(kvKey(key));
  } catch (e) {
    console.error(`The sign-in setting ${key} could not be read:`, e);
    return { problem: "unreadable" };
  }
  if (raw == null) return { value: SIGN_IN_DEFAULTS[key] };
  const value: unknown = key !== "MAX_SIGN_IN_AGE_DAYS" ? raw : /^\d+$/.test(raw) ? Number(raw) : undefined;
  if (signInSettingError(key, value) === null) return { value: value as SignInSettings[K] };
  console.error(`The sign-in setting ${key} holds something that makes no sense. Set it again.`);
  return { problem: "nonsense" };
}

/** All as GET /config shows them: null for one that cannot be told, until it is set again. */
export async function describeSignInSettings(env: Env) {
  const config: Record<string, unknown> = {};
  const overrides: Record<string, unknown> = {};
  await Promise.all(KEYS.map(async (key) => {
    const stored = await readSignInSetting(env, key);
    config[key] = "value" in stored ? stored.value : null;
    if (config[key] !== SIGN_IN_DEFAULTS[key]) overrides[key] = config[key];
  }));
  return { config, overrides };
}

/** Writes without reading first, so what is stored now can be anything. The default is stored as nothing. `by` marks whose write it is. */
export async function writeSignInSetting(env: Env, key: SignInSettingKey, value: unknown, by?: string): Promise<void> {
  if (value === SIGN_IN_DEFAULTS[key]) await env.OAUTH_KV.delete(kvKey(key));
  else await env.OAUTH_KV.put(kvKey(key), String(value), ...(by ? [{ metadata: { by } }] : []));
}

/**
 * What a person does to one of them: first its line in the activity log, then the write. KV and D1 share no transaction, so without the
 * line nothing is changed. Always a line, also for a value that seems to be there already: KV can show an old one for about a minute.
 * The line is written only for somebody who is still an admin, and the KV write comes right after it: the route asked before it read the
 * body and the setting, and whoever stopped being an admin since then must not loosen how everybody signs in.
 */
export async function changeSignInSetting(env: Env, actorId: string, key: SignInSettingKey, value: unknown, by?: string): Promise<void> {
  const before = await readSignInSetting(env, key);
  const line = { actorId, event: "setting_changed" as const, payload: { name: key, ...("value" in before && { old: before.value }), new: value } };
  if (!changedRows(await adminEventStatement(env, line, activeAdminSql("?"), actorId).run())) throw new TeamAdminError(403, "Forbidden", "admin_only");
  try {
    await writeSignInSetting(env, key, value, by);
  } catch (e) {
    // Nothing in the log is ever changed, so a second line says it. Not what is stored now: KV can show an old value, or have saved this one all the same.
    await writeAdminEvent(env, { actorId, event: "setting_changed", payload: { name: key, new: "save failed" } })
      .catch((err) => console.error(`${key} was not saved, and the activity log could not be told:`, err));
    throw e;
  }
}

/** After an "on" that could not stay: the log must not end with it. The other way round than above, because an owner locked out is worse than a line that is missing. */
export async function undoRequireSso(env: Env, actorId: string): Promise<void> {
  await writeSignInSetting(env, "REQUIRE_SSO", SIGN_IN_DEFAULTS.REQUIRE_SSO);
  await writeAdminEvent(env, { actorId, event: "setting_changed", payload: { name: "REQUIRE_SSO", old: "on", new: SIGN_IN_DEFAULTS.REQUIRE_SSO } })
    .catch((e) => console.error("REQUIRE_SSO was turned off again, and the activity log could not be told:", e));
}

/**
 * Takes back the "on" that `by` wrote over an "off", unless another request has saved its own "on" since, or nobody can
 * tell: then the "on" stays, because switching off somebody else's rule is worse than an "on" to be switched off by hand.
 * shortcut: KV has no compare-and-set, so an "on" saved between this read and the delete, or in another region within
 * about a minute, is still taken back. A D1 row would close that, at one more read on every request to /mcp.
 */
export async function takeBackRequireSso(env: Env, by: string, actorId = ""): Promise<void> {
  const stored = await env.OAUTH_KV.getWithMetadata<{ by?: string }>(kvKey("REQUIRE_SSO")).catch(() => null);
  if (!stored || (stored.value === "on" && stored.metadata?.by !== by)) return;
  await undoRequireSso(env, actorId);
}

export async function tokensMayApprove(env: Env): Promise<boolean> {
  if (await oidcIntended(env)) return false;
  const stored = await readSignInSetting(env, "APPROVALS_WITHOUT_SSO");
  return "value" in stored && stored.value === "on" && !(await tokensOff(env));
}

/**
 * Whether a passkey, or signing in with Google (src/oidc/google.ts), may be set up or used. Not under REQUIRE_SSO, and not while nobody can tell whether that is on: the
 * same reading as readSignInPolicy, where a setting that only cannot be read counts as its default without OIDC.
 */
export async function passkeysAllowed(env: Env): Promise<boolean> {
  const stored = await readSignInSetting(env, "REQUIRE_SSO");
  return "value" in stored ? stored.value === "off" : stored.problem === "unreadable" && !(await oidcIntended(env));
}

/**
 * Whether someone signed in with a passkey or Google may approve what waits for a team. Only while no OIDC value is set: with
 * single sign-on set up, approving stays with the provider, and an admin's invite must not be a way around it.
 */
export const passkeysMayApprove = async (env: Env): Promise<boolean> => !(await oidcIntended(env));

/** Whether anyone could approve anything here: single sign-on is set up, someone has a passkey or a Google sign-in, or a token is enough. */
export const approvalsPossible = async (env: Env): Promise<boolean> =>
  !!(await readOidcConfig(env)) || (await tokensMayApprove(env)) ||
  ((await passkeysMayApprove(env)) && !!(await env.DB.prepare(`SELECT 1 FROM passkeys UNION ALL SELECT 1 FROM user_identities WHERE issuer = ? LIMIT 1`)
    .bind((await readGoogleConfig(env)) ? GOOGLE_LINK : "").first()));
