import { liveSessionSql } from "../lib/live-session";
import { acceptAsChild, invitedAsChildSql } from "../family/members";
import { EncryptJWT, jwtDecrypt } from "jose";
import type { Env } from "../env";
import { adminAuditEvent, adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { hostCookie, readCookie } from "../lib/http";
import { hashToken } from "../lib/identity";
import { dropPasskeys, endSessionsOf } from "../lib/session";
import { generateToken, ownerProtected, refuseIfAdmin, signInBySql, TeamAdminError } from "../lib/team-admin";
import { besideSsoSql, domainSql, endRefused } from "../lib/sso-rules";
import { orNotLogged } from "../lib/token-sign-in";
import { isOwnerNow, OWNER_BY_SECRET_SQL, OWNER_ID_SQL } from "../lib/tenancy";
import { revokeTools, type ToolsOf } from "../oauth/authorize";
import { buildAuthorizeUrl, GOOGLE_ISSUER, GOOGLE_LINK, linkIssuer, readOidcConfig, ssoIssuerNow, type OidcConfig } from "./client";
import { readGoogleConfig } from "./google";

/** What a sign-in is for, fixed when it starts and never taken from the provider's answer. */
export type Purpose =
  | { for: "dashboard" }
  | { for: "oauth"; request: AuthorizeRequest }
  | { for: "invite"; inviteHash: string }
  /** What started it: the owner's session, or the AUTH_TOKEN. Once that has ended or is changed, an attempt still open must not link. */
  | { for: "owner"; sessionHash: string }
  | { for: "owner"; secretHash: string }
  /** Somebody signed in, adding this to their own account. */
  | { for: "self"; sessionHash: string };

/** The AI tool's request as the OAuth library parsed it. */
export type AuthorizeRequest = { clientId: string; redirectUri: string; scope: string[] } & Record<string, unknown>;

/** A sign-in waiting for the provider to send the browser back. Kept in the browser, sealed; never stored. */
interface Attempt { state: string; purpose: Purpose; issuer: string; clientId: string; redirectUri: string; nonce: string; codeVerifier: string }
/** Signed in, at the provider, with a passkey or with an emailed code (then only `purpose` and that one count), waiting for the person to agree on our own page. A stored row. */
export interface ConfirmStep { purpose: Purpose; issuer: string; clientId: string; subject: string; label: string; passkeyId?: string; /** Whose emailed code it was, and when their address was confirmed. */ email?: { user: string; at: number }; /** Through Google's own slot, which gives another kind of session. */ google?: true; /** And the Workspace domain Google signed, "" for none. */ hd?: string; /** The page said that this is a child account (src/family/members.ts). */ child?: boolean }

const ATTEMPT_SECONDS = 10 * 60;
export const INVITE_MS = 7 * 24 * 60 * 60 * 1000;
/** Browsers drop a cookie over 4096 bytes without a word. */
const MAX_COOKIE_LENGTH = 4000;
const MAX_OPEN_ATTEMPTS = 5;

const ACTIVE = "u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)";

// One cookie per attempt, so a second tab cannot overwrite the first tab's.
const attemptCookie = async (state: string) => `__Host-sb_signin_${(await hashToken(state)).slice(0, 16)}` as const;
const ATTEMPT_COOKIE = /^__Host-sb_signin_[0-9a-f]{16}$/;

const randomSecret = async () => (await generateToken()).token;

/** From the client secret, not AUTH_TOKEN: a key that only ever protects sign-ins under way. */
async function sealingKey(config: OidcConfig): Promise<Uint8Array> {
  const secret = await crypto.subtle.importKey("raw", new TextEncoder().encode(config.clientSecret), "HKDF", false, ["deriveBits"]);
  const info = new TextEncoder().encode("brainlocker oidc sign-in attempt v1");
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info }, secret, 256));
}

/** Each provider has its own address to come back to, so an answer to one is never taken for the other's. */
const callbackPath = (config: OidcConfig) => (config.google ? "/sign-in/google/callback" : "/sign-in/callback");

/** The AI tool's request does not fit in the cookie. */
export class RequestTooLargeError extends Error {}

/**
 * Where to send the browser, and the cookies that tie the attempt to it. Anyone can call this, so it
 * writes nothing. The return address uses the origin this request came in on: Cloudflare only routes
 * hostnames this Worker owns, the cookies belong to that host anyway, and the provider refuses an
 * address that was not registered with it.
 */
export async function startSignIn(
  request: Request, config: OidcConfig, purpose: Purpose,
): Promise<{ url: string; cookies: string[] }> {
  const redirectUri = `${new URL(request.url).origin}${callbackPath(config)}`;
  const [state, nonce, codeVerifier] = await Promise.all([randomSecret(), randomSecret(), randomSecret()]);
  const attempt: Attempt = { state, purpose, issuer: config.issuer, clientId: config.clientId, redirectUri, nonce, codeVerifier };
  const sealed = await new EncryptJWT({ attempt }).setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setExpirationTime(new Date(Date.now() + ATTEMPT_SECONDS * 1000)).encrypt(await sealingKey(config));
  const cookie = hostCookie(await attemptCookie(state), sealed, ATTEMPT_SECONDS);
  if (cookie.length > MAX_COOKIE_LENGTH) throw new RequestTooLargeError();
  const url = await buildAuthorizeUrl(config, { state, nonce, codeVerifier }, redirectUri);
  // Browsers send the oldest cookie first.
  const open = (request.headers.get("Cookie") ?? "").split(";").map((part) => part.split("=")[0].trim()).filter((name) => ATTEMPT_COOKIE.test(name));
  const dropped = open.slice(0, Math.max(0, open.length - (MAX_OPEN_ATTEMPTS - 1)));
  return { url, cookies: [...dropped.map((name) => hostCookie(name as `__Host-${string}`, "", 0)), cookie] };
}

/** The attempt this browser started with `state`, and the cookie to clear; null for any other. Does not use it up. */
export async function openAttempt(request: Request, config: OidcConfig, state: string): Promise<{ attempt: Attempt | null; clearCookie?: string }> {
  const name = await attemptCookie(state);
  const sealed = readCookie(request, name);
  if (!sealed) return { attempt: null };
  const clearCookie = hostCookie(name, "", 0);
  try {
    const { payload } = await jwtDecrypt<{ attempt: Attempt }>(sealed, await sealingKey(config), {
      keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"], requiredClaims: ["exp"],
    });
    const { attempt } = payload;
    // The address too: single sign-on may be Google with the very client of the button (src/oidc/google.ts).
    const ours = attempt.state === state && attempt.issuer === config.issuer && attempt.clientId === config.clientId
      && new URL(attempt.redirectUri).pathname === callbackPath(config);
    return { attempt: ours ? attempt : null, clearCookie };
  } catch {
    return { attempt: null, clearCookie };
  }
}

/** Uses the attempt up: true for the first caller only. Called once the person is known, so a stranger writes nothing. */
export async function useAttempt(env: Env, state: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `INSERT INTO sign_in_attempts (state_hash, payload, expires_at) VALUES (?, '{}', ?) ON CONFLICT DO NOTHING RETURNING state_hash`,
  ).bind(await hashToken(`used.${state}`), Date.now() + ATTEMPT_SECONDS * 1000).first();
  return row !== null;
}

/** The row's key needs both the secret in the form and the cookie's, which stays in this browser. */
const confirmKey = (secret: string, browser: string) => hashToken(`confirm.${secret}.${browser}`);

export async function openConfirm(env: Env, step: ConfirmStep): Promise<{ secret: string; cookie: string }> {
  const [secret, browser] = await Promise.all([randomSecret(), randomSecret()]);
  await env.DB.prepare(`INSERT INTO sign_in_attempts (state_hash, payload, expires_at) VALUES (?, ?, ?)`)
    .bind(await confirmKey(secret, browser), JSON.stringify(step), Date.now() + ATTEMPT_SECONDS * 1000).run();
  return { secret, cookie: hostCookie(await attemptCookie(secret), browser, ATTEMPT_SECONDS) };
}

/** Takes the step, once: null when it is unknown, used, expired, from another browser or for other settings. */
export async function claimConfirm(
  request: Request, env: Env, secret: string,
): Promise<{ step: ConfirmStep; clearCookie: string } | null> {
  const name = await attemptCookie(secret);
  const browser = readCookie(request, name);
  if (!browser) return null;
  const row = await env.DB.prepare(`DELETE FROM sign_in_attempts WHERE state_hash = ? AND expires_at > ? RETURNING payload`)
    .bind(await confirmKey(secret, browser), Date.now()).first<{ payload: string }>();
  const step = row && JSON.parse(row.payload) as ConfirmStep;
  if (!step) return null;
  if (!step.passkeyId && !step.email) {
    const config = await (step.google ? readGoogleConfig(env) : readOidcConfig(env));
    if (!config || step.issuer !== linkIssuer(config) || step.clientId !== config.clientId) return null;
  }
  return { step, clearCookie: hostCookie(name, "", 0) };
}

/** The active person linked to this sign-in. Issuer and subject only, never an email. */
export function linkedPerson(env: Env, issuer: string, subject: string): Promise<{ id: string; name: string; linkedAt: number } | null> {
  return env.DB.prepare(
    `SELECT u.id, u.name, i.created_at AS linkedAt FROM user_identities i JOIN users u ON u.id = i.user_id WHERE i.issuer = ? AND i.subject = ? AND ${ACTIVE}`,
  ).bind(issuer, subject).first<{ id: string; name: string; linkedAt: number }>();
}

/**
 * For every answer of Google's, whether it came by the button or Google is the single sign-on (`issuer`: what its link is filed under):
 * writes down the domain Google signed, if it is another than before, and says why `userId` may not come in that way, or null. The session and every request of an AI app ask the same again (src/lib/sso-rules.ts).
 */
export async function whyNotGoogle(env: Env, userId: string, issuer: string, subject: string, hd: string): Promise<"beside_sso" | "domain" | null> {
  const sso = await ssoIssuerNow(env);
  // What the domain from before refused stays ended, also when this one is allowed.
  await env.DB.batch([...endRefused(env, sso, userId), env.DB.prepare(`UPDATE user_identities SET hd = ?1 WHERE issuer = ?3 AND subject = ?2 AND hd IS NOT ?1`).bind(hd, subject, issuer)]);
  const now = await env.DB.prepare(`SELECT ${besideSsoSql("google", "?1", "?3")} AS beside, ${domainSql("?4", "?2", "?1")} IS NULL AS domain`).bind(userId, hd, sso, issuer).first<{ beside: number; domain: number }>();
  return issuer === GOOGLE_LINK && !now?.beside ? "beside_sso" : !now?.domain ? "domain" : null;
}

type OwnPurpose = Purpose & { for: "owner" | "self" };
const isOwn = (purpose: Purpose): purpose is OwnPurpose => purpose.for === "owner" || purpose.for === "self";

/** The person `u` who links their own account, while what started the attempt still holds. */
const ownRight = (purpose: OwnPurpose): [string, unknown[]] => "sessionHash" in purpose
  ? [`${purpose.for === "owner" ? `u.id = ${OWNER_ID_SQL} AND ` : ""}EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ? AND s.user_id = u.id AND s.method <> 'email' AND ${liveSessionSql("s", "?")})`, [purpose.sessionHash, Date.now()]]
  : [`u.id = ${OWNER_BY_SECRET_SQL}`, [purpose.secretHash]];

/**
 * What every invite `i` needs: somebody else made it. Otherwise an admin's token alone would become a lasting sign-in of theirs.
 * createInvite makes no other, but one from an earlier version can still be open, so it is asked at each step.
 */
const BY_SOMEBODY_ELSE = "i.created_by <> i.user_id";

/** The person a usable invite is for, or the one who links their own account. */
export async function personToLink(env: Env, purpose: Purpose): Promise<{ id: string; name: string; child?: number; invitedBy?: string } | null> {
  if (isOwn(purpose)) {
    const [right, bindings] = ownRight(purpose);
    return env.DB.prepare(`SELECT u.id, u.name FROM users u WHERE ${right} AND ${ACTIVE}`).bind(...bindings).first();
  }
  if (purpose.for !== "invite") return null;
  return env.DB.prepare(
    `SELECT u.id, u.name, i.created_by AS invitedBy, ${invitedAsChildSql("u.id")} AS child FROM sign_in_invites i JOIN users u ON u.id = i.user_id
      WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ? AND u.id <> ${OWNER_ID_SQL} AND ${ACTIVE} AND ${BY_SOMEBODY_ELSE} AND ${NOTHING_SINCE}`,
  ).bind(purpose.inviteHash, Date.now()).first();
}

/** An invite `i` opens nothing any more once the account has got a way to sign in after it was made: its link may lie in an old email. */
export const NOTHING_SINCE = `NOT EXISTS (SELECT 1 FROM user_identities x WHERE x.user_id = i.user_id AND x.created_at >= i.expires_at - ${INVITE_MS})
  AND NOT EXISTS (SELECT 1 FROM passkeys x WHERE x.user_id = i.user_id AND x.created_at >= i.expires_at - ${INVITE_MS})`;

/**
 * An accepted invite gives the account to whoever accepts it, so every link and passkey it had goes, with what is signed in through them:
 * sessions, AI apps, open confirm pages, a confirmed address, devices. Which provider is set up, or switched off, is not asked: it can be another
 * tomorrow. `landing`: SQL for the ID of the person `u` whose new way in lands in the same batch, right after these. With nothing to
 * take away nothing changes, so somebody who has only a token or codes by email just gets one more way in.
 */
export const endWhatWasBefore = (env: Env, landing: string, ...bindings: unknown[]): D1PreparedStatement[] => {
  const person = `(${landing} AND ${HAS_SIGN_IN})`;
  return [
    `UPDATE sessions SET expires_at = 0 WHERE user_id = ${person}`,
    `DELETE FROM push_subscriptions WHERE workspace_id IN (SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = ${person})`,
    `DELETE FROM passkeys WHERE user_id = ${person}`,
    `DELETE FROM user_identities WHERE user_id = ${person}`,
  ].map((sql) => env.DB.prepare(sql).bind(...bindings));
};

/**
 * Links a sign-in to whoever links their own account, or to the person an invite is for, and returns who. Every condition is
 * in the insert, and the invite is spent in the same batch only if that insert landed: two people with
 * one invite cannot both link, and a refused link leaves the invite unused. So is the line in the activity log: without it nothing is linked,
 * except the owner's first way in with AUTH_TOKEN.
 *
 * Whoever is signed in may have one of Google's and one of single sign-on's. One to a provider
 * from before opens nothing: it stays theirs until a link to the one set up now takes its place, and until then nobody else can have it. No two of a person
 * are from the same moment: 0.5.0 knows a connected AI app's link by its time alone, and must not take the one for the other.
 */
export async function linkSignIn(env: Env, step: ConfirmStep): Promise<{ userId: string } | null> {
  const { purpose, issuer, subject, label, google } = step;
  if (!isOwn(purpose) && purpose.for !== "invite") return null;
  const now = Date.now();
  const hd = google || issuer === GOOGLE_ISSUER ? step.hd ?? "" : null, sso = google ? await ssoIssuerNow(env) : issuer;
  const [who, bindings] = isOwn(purpose) ? ownRight(purpose) : [
    `u.id <> ${OWNER_ID_SQL} AND u.id = (SELECT i.user_id FROM sign_in_invites i WHERE i.token_hash = ? AND i.used_at IS NULL AND i.expires_at > ? AND ${BY_SOMEBODY_ELSE} AND ${NOTHING_SINCE})`,
    [purpose.inviteHash, now],
  ];
  const landing = `FROM users u, (SELECT ? AS issuer, ? AS subject, ? AS hd, ? AS sso) n WHERE ${who} AND ${ACTIVE}
        AND NOT EXISTS (SELECT 1 FROM user_identities x WHERE x.issuer = n.issuer AND x.subject = n.subject)
        ${google ? `AND ${besideSsoSql("google", "u.id", "n.sso")}` : ""} AND ${domainSql("n.issuer", "n.hd", "u.id")} IS NULL`;
  const args = [issuer, subject, hd, sso, ...bindings];
  const first = env.DB.prepare(
    `INSERT INTO user_identities (issuer, subject, label, user_id, created_at, hd)
     SELECT n.issuer, n.subject, ?, u.id, MAX(?, COALESCE((SELECT MAX(x.created_at) + 1 FROM user_identities x WHERE x.user_id = u.id), 0)), n.hd ${landing}
     ON CONFLICT (user_id, (issuer = '${GOOGLE_LINK}')) DO UPDATE SET issuer = excluded.issuer, subject = excluded.subject, label = excluded.label, created_at = excluded.created_at, hd = excluded.hd
        WHERE user_identities.issuer <> excluded.issuer
     RETURNING user_id`,
  ).bind(label, now, ...args);
  const person = await personToLink(env, purpose);
  if (!person) return null;
  const line = adminEventStatement(env, { actorId: person.id, targetUserId: person.id, event: "sign_in_linked", payload: { label, ...(google && { google: true }), ...(person.invitedBy && { invitedBy: person.invitedBy }) } }, IF_CHANGED);
  const before = isOwn(purpose) ? [] : endWhatWasBefore(env, `SELECT u.id ${landing}`, ...args);
  const after = isOwn(purpose) ? [
    // A session of the provider from before must not become one of the new link.
    env.DB.prepare(
      `UPDATE sessions SET expires_at = ?1 WHERE method = 'oidc' AND expires_at > ?1 AND user_id = (SELECT x.user_id FROM user_identities x WHERE x.issuer = ?2 AND x.subject = ?3 AND x.created_at >= ?1 AND x.issuer <> '${GOOGLE_LINK}')`,
    ).bind(now, issuer, subject),
  ] : [
    env.DB.prepare(
      `UPDATE sign_in_invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL
          AND EXISTS (SELECT 1 FROM user_identities x WHERE x.issuer = ? AND x.subject = ? AND x.user_id = sign_in_invites.user_id)`,
    ).bind(now, purpose.inviteHash, issuer, subject),
    ...(step.child ? [acceptAsChild(env,
      `SELECT i.user_id FROM sign_in_invites i JOIN user_identities x ON x.user_id = i.user_id AND x.issuer = ? AND x.subject = ? WHERE i.token_hash = ?`,
      issuer, subject, purpose.inviteHash)] : []),
  ];
  const save = (lines: D1PreparedStatement[]) => env.DB.batch<{ user_id: string }>([...before, first, ...lines, ...after]);
  const done = await save([line]).catch(async (e) => ("secretHash" in purpose && (await ownersFirst(env)) ? save([]) : orNotLogged(e)));
  const userId = done[before.length].results?.[0]?.user_id;
  return userId ? { userId } : null;
}

/** Whether the owner has no link and no passkey yet: their first may be saved without its line in the activity log, or a new install could have no way in. */
export const ownersFirst = async (env: Env): Promise<boolean> =>
  !!(await env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ${OWNER_ID_SQL} AND NOT ${HAS_SIGN_IN}`).first());

/** What an admin, or the person themselves, sees about their link. */
export interface SignInStatus { linked: boolean; label: string | null; linkedAt: number | null; /** The link is one of Google's. */ google?: true; /** Google's, when the one above is single sign-on's. */ alsoGoogle?: { label: string | null; linkedAt: number } }
export const NOT_LINKED: SignInStatus = { linked: false, label: null, linkedAt: null };

/**
 * Every linked person's status by user id, or only `userId`'s. `sso`: the issuer of single sign-on now. A link to one from before is no way
 * in: those are in `former`, so that an admin can see and remove them.
 */
export async function signInStatuses(env: Env, sso: string, userId?: string): Promise<{ people: Map<string, SignInStatus>; former: Map<string, { label: string | null; linkedAt: number }> }> {
  const { results } = await env.DB.prepare(
    `SELECT user_id AS userId, issuer, label, created_at AS linkedAt FROM user_identities WHERE (?1 IS NULL OR user_id = ?1) ORDER BY issuer = '${GOOGLE_LINK}'`,
  ).bind(userId ?? null).all<{ userId: string; issuer: string; label: string; linkedAt: number }>();
  const people = new Map<string, SignInStatus>(), former = new Map<string, { label: string | null; linkedAt: number }>();
  const isFormer = (issuer: string) => issuer !== GOOGLE_LINK && issuer !== sso;
  // None is set up, or it cannot be read just now: then nobody can say that a link is one from before.
  const known = sso !== "" || !results.some((r) => isFormer(r.issuer)) || (await ssoIssuerNow(env)) !== null;
  for (const { userId: id, issuer, label, linkedAt } of results) {
    if (isFormer(issuer)) {
      if (known) former.set(id, { label: label || null, linkedAt });
      continue;
    }
    const first = people.get(id);
    if (first) first.alsoGoogle = { label: label || null, linkedAt };
    else people.set(id, { linked: true, label: label || null, linkedAt, ...(issuer === GOOGLE_LINK && { google: true as const }) });
  }
  return { people, former };
}

/** Whether the owner can sign in through the provider that is set up now. A link from another one does not count. */
export async function ownerHasSignIn(env: Env): Promise<boolean> {
  const config = await readOidcConfig(env);
  if (!config) return false;
  return !!(await env.DB.prepare(`SELECT 1 FROM user_identities WHERE user_id = ${OWNER_ID_SQL} AND issuer = ?`).bind(config.issuer).first());
}

/**
 * How a passkey invite starts. Only such a one may create a passkey: one made for linking single sign-on must not
 * turn into that when the provider's settings stop working. The stored hash covers it.
 */
export const PASSKEY_INVITE = "pk_";

/** What ending someone's ways to sign in took away: their links (the labels), their passkeys, or both. */
export interface Unlinked { label: string; passkeys: number; /** Only Google; whatever else they had stays. */ google?: true }
export function unlinkedOf(link: D1Result<{ label: string }>, passkeys?: D1Result): Unlinked | null {
  const [links, count] = [link.results ?? [], passkeys?.results?.length ?? 0];
  return links.length || count ? { label: links.map((l) => l.label).filter(Boolean).join(", "), passkeys: count } : null;
}

/** Removes every link and passkey, or null if there was neither. An unused invite goes either way. `when`: SQL that has to hold, asked in each statement about the users row `u`. */
export async function unlinkSignIn(env: Env, userId: string, when = "1", ...bindings: unknown[]): Promise<Unlinked | null> {
  const [link, passkeys] = await env.DB.batch<{ label: string }>([
    env.DB.prepare(`DELETE FROM user_identities WHERE user_id = (SELECT u.id FROM users u WHERE u.id = ? AND ${when}) RETURNING label`).bind(userId, ...bindings),
    dropPasskeys(env, userId, when, ...bindings),
    ...endSessionsOf(env, userId, when, ...bindings),
    env.DB.prepare(`UPDATE users AS u SET email_confirmed = '' WHERE u.id = ? AND ${when}`).bind(userId, ...bindings),
  ]);
  const removed = unlinkedOf(link, passkeys);
  if (removed) return removed;
  const exists = await env.DB.prepare(
    `SELECT 1 FROM users WHERE id = ? AND (removed_at IS NULL OR removed_at = 0)`,
  ).bind(userId).first();
  if (!exists) throw new TeamAdminError(404, `No member found with ID: ${userId}`);
  return null;
}

/**
 * Takes away one of a person's two links, by themselves, and ends the sessions that came through it. The other one, passkeys, invites and
 * the confirmed address stay: nobody's first and then gone, and an end of now and not of 0, or the address_confirmation_* triggers
 * (src/db/init.ts) would take this for an admin's unlink. `keep`: what has to hold in the write itself.
 */
export async function unlinkOne(env: Env, userId: string, way: "sso" | "google", keep: { sql: string; args: unknown[] }): Promise<{ label: string } | null> {
  const [gone] = await env.DB.batch<{ label: string }>([
    env.DB.prepare(`UPDATE user_identities SET user_id = '' WHERE user_id = ? AND (issuer = '${GOOGLE_LINK}') = ? AND ${keep.sql} RETURNING label`).bind(userId, way === "google" ? 1 : 0, ...keep.args),
    env.DB.prepare(`UPDATE sessions SET expires_at = MIN(expires_at, ?) WHERE user_id = ? AND method = ? AND changes() > 0`).bind(Date.now(), userId, way === "google" ? "google" : "oidc"),
    env.DB.prepare(`DELETE FROM user_identities WHERE user_id = ''`),
  ]);
  return gone.results?.[0] ?? null;
}

/**
 * The rest of an unlink or a token reset, once its batch has landed: the record of a removed link, and the AI
 * tools. Those are revoked even when there was no link left, so a failed attempt can be repeated.
 */
export async function finishUnlink(
  env: Env, ctx: ExecutionContext, actorId: string, userId: string, removed: Unlinked | null, tools: ToolsOf = "signIn",
): Promise<{ unlinked: boolean; toolsDisconnected: number; toolsFailed: boolean }> {
  if (removed) adminAuditEvent(env, ctx, { actorId, targetUserId: userId, event: "sign_in_unlinked", payload: { label: removed.label, ...(removed.google && { google: true }), ...(removed.passkeys && { passkeys: removed.passkeys }) } });
  return { unlinked: !!removed, ...(await revokeTools(env, userId, tools)) };
}

/**
 * Whether `u` has a way to sign in. Either kind counts, whether it is switched on or not: an invite must not put a second person's sign-in
 * beside theirs. A link to a provider from before opens nothing and does not. `sso` as in src/lib/sso-rules.ts.
 */
export const hasSignInSql = (sso: string) =>
  `(EXISTS (SELECT 1 FROM user_identities x WHERE x.user_id = u.id AND (x.issuer = 'google' OR x.issuer = COALESCE(${sso}, x.issuer))) OR EXISTS (SELECT 1 FROM passkeys x WHERE x.user_id = u.id))`;
/** The same with links to any provider, for where more care costs nobody anything. */
export const HAS_SIGN_IN = hasSignInSql("NULL");

/**
 * A one-time secret that lets whoever opens it link their sign-in to `userId`, or while single sign-on is not set up
 * (`passkey`) create their first passkey. Replaces an unused earlier one. Never for oneself: whoever is signed in has a
 * sign-in already, so it would only ever turn a token into one.
 */
export async function createInvite(env: Env, actorId: string, userId: string, passkey = false): Promise<{ token: string; expiresAt: number }> {
  if (userId === actorId) throw new TeamAdminError(403, "You cannot invite yourself. Ask the owner for an invite.", "own_invite");
  const sso = await ssoIssuerNow(env);
  const target = await env.DB.prepare(
    `SELECT u.suspended, ${hasSignInSql("?2")} AS linked
       FROM users u WHERE u.id = ?1 AND (u.removed_at IS NULL OR u.removed_at = 0)`,
  ).bind(userId, sso).first<{ suspended: number; linked: number }>();
  if (!target) throw new TeamAdminError(404, `No member found with ID: ${userId}`);
  if (target.linked) throw new TeamAdminError(409, "They already have a passkey, Google or single sign-on. Remove their sign-in first", "has_sign_in");
  if (target.suspended) throw new TeamAdminError(409, "This person is suspended. Restore them first", "person_suspended");

  const token = `${passkey ? PASSKEY_INVITE : ""}${(await generateToken()).token}`;
  const now = Date.now();
  const expiresAt = now + INVITE_MS;
  const [, made] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM sign_in_invites WHERE user_id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = sign_in_invites.user_id AND ${signInBySql("u", "?")})`).bind(userId, actorId),
    env.DB.prepare(
      `INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at)
       SELECT ?, u.id, a.id, ? FROM users u JOIN users a ON a.id = ?
        WHERE u.id = ? AND u.id <> ${OWNER_ID_SQL} AND ${ACTIVE} AND NOT ${hasSignInSql("?")} AND ${signInBySql("u", "a.id")}
          AND a.role = 'admin' AND a.suspended = 0 AND (a.removed_at IS NULL OR a.removed_at = 0)
       RETURNING user_id`,
    ).bind(await hashToken(token), expiresAt, actorId, userId, sso),
  ]);
  if (!made.results?.length && (await isOwnerNow(env, userId))) throw ownerProtected();
  if (!made.results?.length && !(await isOwnerNow(env, actorId))) await refuseIfAdmin(env, userId, actorId);
  if (!made.results?.length) throw new TeamAdminError(409, "Member state changed concurrently; try again", "changed");
  return { token, expiresAt };
}
