import { REMEMBER_DAYS } from "./guesses";
import { codeOpensSql } from "../email-codes/address";
import type { Env } from "../env";
import { GOOGLE_LINK, oidcSetUp, ssoIssuerNow } from "../oidc/client";
import { googleSetUp } from "../oidc/google";
import { hostCookie, readCookie } from "./http";
import { ensureIdentityReady, hashToken } from "./identity";
import { SESSION_MS } from "./live-session";
import { generateToken } from "./team-admin";
import { besideSsoSql, domainSql } from "./sso-rules";
import { methodOnSql } from "./token-setting";

/** Dashboard sessions: a second way to be signed in to the REST API, for people who came in through OIDC, Google, with a passkey or with an emailed code. */

export const SESSION_COOKIE = "__Host-sb_session";
const SESSION_SECONDS = SESSION_MS / 1000;

export type SessionMethod = "oidc" | "google" | "passkey" | "email";

/**
 * Before the cookie and the row's key of a session that 0.4.0 does not know. That version takes every kind but a passkey's for single
 * sign-on, with all rights of the person. It looks for the hash of the whole cookie, and no hash starts like this, so whatever cookie
 * somebody makes up there, it never finds the row.
 */
const NEWER = "n.";
const isNewer = (method: SessionMethod) => method === "google" || method === "email";
const rowOf = async (cookie: string) => (cookie.startsWith(NEWER) ? NEWER + (await hashToken(cookie.slice(NEWER.length))) : hashToken(cookie));

const DOMAIN_ALLOWED = `${domainSql("i.issuer", "i.hd", "u.id")} IS NULL`;
const linkStands = (when: string) => `EXISTS (SELECT 1 FROM user_identities i WHERE i.user_id = u.id AND i.issuer = ?6 AND ${when})`;
/** What each kind needs of the person `u`, and that it is not switched off, for everybody or for them. Named one by one, so that a new kind is never taken for another. ?6 is what opened it, ?7 the provider of single sign-on. */
const STILL_SQL: Record<SessionMethod, () => string> = {
  oidc: () => `${linkStands(DOMAIN_ALLOWED)} AND ${methodOnSql("oidc")}`,
  google: () => `${linkStands(DOMAIN_ALLOWED)} AND ${methodOnSql("google")} AND ${besideSsoSql("google", "u.id", "?7")}`,
  passkey: () => `EXISTS (SELECT 1 FROM passkeys k WHERE k.user_id = u.id AND k.id = ?6) AND ${methodOnSql("passkey")} AND ${besideSsoSql("passkey", "u.id", "?7")}`,
  email: () => `(${codeOpensSql("u", "?7")} AND u.email_confirmed_at = ?6)`,
};

/**
 * `opened`: which passkey, or when the address the code went to was confirmed. A link counts for the provider that is set up now.
 * Null when the person cannot sign in (any more): the insert checks it, so a suspension or unlink at the same moment wins.
 */
export async function createSession(env: Env, userId: string, method: SessionMethod, opened?: string | number): Promise<{ cookie: string } | null> {
  const { token, tokenHash } = await generateToken();
  const mark = isNewer(method) ? NEWER : "";
  const now = Date.now();
  // "" is no link's issuer, no passkey's ID and no time.
  const sso = await ssoIssuerNow(env);
  const by = (method === "oidc" ? sso : method === "google" ? (await googleSetUp(env)) && GOOGLE_LINK : opened) ?? "";
  const made = await env.DB.prepare(
    `INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at)
     SELECT ?1, u.id, ?2, ?3, ?4 FROM users u WHERE u.id = ?5 AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
        AND ${STILL_SQL[method]()}
     RETURNING user_id`,
  ).bind(mark + tokenHash, method, now, now + SESSION_MS, userId, by, ...(method === "oidc" ? [] : [sso])).first();
  return made ? { cookie: hostCookie(SESSION_COOKIE, mark + token, SESSION_SECONDS) } : null;
}

/** `userId`: whose session it was, or null when there was none. */
export async function endSession(request: Request, env: Env): Promise<{ cookie: string; userId: string | null }> {
  const id = readCookie(request, SESSION_COOKIE);
  const ended = id ? await env.DB.prepare(`DELETE FROM sessions WHERE id_hash = ? RETURNING user_id AS userId`).bind(await rowOf(id)).first<{ userId: string }>() : null;
  return { cookie: hostCookie(SESSION_COOKIE, "", 0), userId: ended?.userId ?? null };
}

/**
 * The hash of the request's session cookie, or null when the cookie does not count: OIDC is off and it is
 * no passkey's, Google's or code's (whether those are allowed now is asked where the person is looked up), or there is any Authorization header at all, so a token that fails never falls back to the cookie.
 */
export const sessionHash = async (request: Request, env: Env): Promise<string | null> => (await sessionOf(request, env))?.hash ?? null;

/** The same, with the issuer of single sign-on as it is set up now, so that whoever judges the session need not read it again. Whether a way in is switched off comes with the person (methodThatCounts), at no read of its own. */
export async function sessionOf(request: Request, env: Env): Promise<{ hash: string; issuer?: string } | null> {
  if (request.headers.has("Authorization")) return null;
  // The cookie first: a request without one never pays for reading the saved settings.
  const id = readCookie(request, SESSION_COOKIE);
  if (!id) return null;
  const hash = await rowOf(id);
  const sso = await oidcSetUp(env);
  if (sso) return { hash, issuer: sso.issuer };
  await ensureIdentityReady(env);
  return (await env.DB.prepare(`SELECT 1 FROM sessions WHERE id_hash = ? AND method IN ('passkey', 'google', 'email')`).bind(hash).first()) ? { hash } : null;
}

/**
 * Whether this site's own pages sent a request carried by a cookie. A browser attaches the cookie for
 * any page or link, but only our pages can add the header. Reads need it too: some GETs write
 * (/digest). A browser sends no Origin with a same-site GET, so only there may it be missing.
 */
export function isFromDashboard(request: Request): boolean {
  if (request.headers.get("X-SB-Session") !== "1") return false;
  const origin = request.headers.get("Origin");
  return origin ? origin === new URL(request.url).origin : request.method === "GET" || request.method === "HEAD";
}

/**
 * Whether the page that sent this was opened for someone else. Tabs share one cookie, so after another
 * person signs in, a page left open would otherwise act as them.
 */
export function isForAnotherPerson(request: Request, userId: string): boolean {
  const opened = request.headers.get("X-SB-User");
  return opened !== null && opened !== userId;
}

const ifChangedTo = (when: string) => `EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND ${when})`;

/** Removes every passkey of `userId`, on the same condition as endSessionsOf. An AI tool approved with one stops with it. */
export const dropPasskeys = (env: Env, userId: string, when: string, ...bindings: unknown[]): D1PreparedStatement =>
  env.DB.prepare(`DELETE FROM passkeys WHERE user_id = ? AND ${ifChangedTo(when)} RETURNING id`).bind(userId, userId, ...bindings);

/** endSessionsOf and dropPasskeys, which comes last. For whatever takes an account's access away. */
export const endSignInsOf = (env: Env, userId: string, when: string, ...bindings: unknown[]): D1PreparedStatement[] =>
  [...endSessionsOf(env, userId, when, ...bindings), dropPasskeys(env, userId, when, ...bindings)];

/** endSignInsOf, and the backup and script keys the person made. For a removal, which can be taken back (src/leavers/): nothing from before it may work then. */
export const endAccessOf = (env: Env, userId: string, when: string, ...bindings: unknown[]): D1PreparedStatement[] => [
  ...endSignInsOf(env, userId, when, ...bindings),
  env.DB.prepare(`UPDATE export_tokens SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL AND ${ifChangedTo(when)}`).bind(Date.now(), userId, userId, ...bindings),
];

/**
 * Ends every session of `userId`, and drops the unused invites that are for them or were made by them,
 * if `when` holds for the users row `u` after the change it is batched with: a refused change ends
 * nothing. The change itself sets `email_confirmed = ''`: their address has to be confirmed again before it signs anybody in
 * (src/email-codes/address.ts). Their devices go too: one registered with a stolen token would keep getting reminders, with memory text. The session row stays until it is cleaned up, so a suspended person can be told why.
 */
export function endSessionsOf(env: Env, userId: string, when: string, ...bindings: unknown[]): D1PreparedStatement[] {
  const ifChanged = ifChangedTo(when);
  return [
    env.DB.prepare(`UPDATE sessions SET expires_at = 0 WHERE user_id = ? AND ${ifChanged}`).bind(userId, userId, ...bindings),
    env.DB.prepare(`DELETE FROM sign_in_invites WHERE used_at IS NULL AND (user_id = ? OR created_by = ?) AND ${ifChanged}`)
      .bind(userId, userId, userId, ...bindings),
    env.DB.prepare(
      `DELETE FROM push_subscriptions WHERE workspace_id IN
         (SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = ?) AND ${ifChanged}`,
    ).bind(userId, userId, ...bindings),
  ];
}

/** Of each kind, a night: more sign-ins than a day can bring, and few enough to be quick. */
const NIGHTLY_LIMIT = 1000;
/** Rows D1 writes to delete one: the row, its key and its expiry index. */
const ROWS_PER_DELETE = 3;

/** Drops expired sign-in rows within the night's remaining rows-written budget, and returns what it spent. */
export async function cleanupSignIns(env: Env, rowsLeft: number): Promise<number> {
  const limit = Math.min(NIGHTLY_LIMIT, Math.floor(rowsLeft / ROWS_PER_DELETE / 4));
  if (limit < 1) return 0;
  const now = Date.now();
  const deleted = await env.DB.batch([
    `DELETE FROM sessions WHERE id_hash IN (SELECT id_hash FROM sessions WHERE expires_at <= ? LIMIT ?) RETURNING 1`,
    `DELETE FROM sign_in_attempts WHERE state_hash IN (SELECT state_hash FROM sign_in_attempts WHERE expires_at <= ? LIMIT ?) RETURNING 1`,
    `DELETE FROM sign_in_invites WHERE token_hash IN (SELECT token_hash FROM sign_in_invites WHERE expires_at <= ? LIMIT ?) RETURNING 1`,
    // Where the owner's token was used long ago (guesses.ts).
    `DELETE FROM sign_in_state WHERE name IN (SELECT name FROM sign_in_state WHERE name GLOB 'OWNER_PLACE:*' AND updated_at <= ? - ${REMEMBER_DAYS * 86_400_000} LIMIT ?) RETURNING 1`,
  ].map((sql) => env.DB.prepare(sql).bind(now, limit)));
  return ROWS_PER_DELETE * deleted.reduce((n, r) => n + (r.results?.length ?? 0), 0);
}
