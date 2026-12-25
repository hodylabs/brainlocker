/**
 * Passkeys: a way to sign in that needs no identity provider. Who may add one, the challenge a browser has to answer,
 * and the stored keys. Nothing here is written for a stranger: a sign-in's challenge stays in their browser, sealed.
 */
import { liveSessionSql } from "../lib/live-session";
import { EncryptJWT, jwtDecrypt } from "jose";
import { initializeDatabase } from "../db/init";
import type { Env } from "../env";
import { NOT_WITH_A_CODE } from "../email-codes/limits";
import { acceptAsChild } from "../family/members";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { hostCookie, ownerSecret, readCookie } from "../lib/http";
import { ensureIdentityReady, hashToken, ownerByPassword, requireIdentity } from "../lib/identity";
import { isFromDashboard, sessionHash } from "../lib/session";
import { keepsAWayIn, yourLastWayIn } from "../lib/sign-in-methods";
import { TeamAdminError } from "../lib/team-admin";
import { isOwnerNow, OWNER_BY_SECRET_SQL, OWNER_ID_SQL } from "../lib/tenancy";
import { methodOff } from "../lib/token-setting";
import { orNotLogged, ownerSurelyKeeps, whyKept } from "../lib/token-sign-in";
import { revokeTools } from "../oauth/authorize";
import { passkeysAllowed } from "../oauth/sign-in-settings";
import { readOidcConfig } from "../oidc/client";
import { endWhatWasBefore, NOTHING_SINCE, ownersFirst, PASSKEY_INVITE, personToLink, useAttempt } from "../oidc/flow";
import { KEY_LOST, passkeyKey } from "../settings/secrets";
import {
  claimedChallenge, credentialIdOf, enrolmentOptions, signInOptions, siteOf, verifyEnrolment, verifySignIn, type StoredKey,
} from "./ceremony";

export const MAX_PASSKEYS = 10;
export const MAX_NAME = 60;
const CHALLENGE_SECONDS = 5 * 60;
const COOKIE = "__Host-sb_passkey";
const ACTIVE = "u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)";

export const NOT_ALLOWED = "This Brain Locker needs single sign-on, so passkeys are off.";
export const SWITCHED_OFF = "Signing in with a passkey is off here. Sign in another way, or ask the owner.";
export const TOKEN_IS_NOT_ENOUGH = "A token cannot add a passkey. Ask an admin for a sign-in invite, or sign in first.";
const TOKEN_CHANGES_NOTHING = "A token cannot change passkeys. Sign in with one, or ask an admin to remove your sign-in.";
export const OWNER_PASSWORD = "Sign in with the password this Brain Locker was set up with to add a passkey.";
export const REFUSED = "That passkey could not be used here. Try again.";
export const BAD_INVITE = "This invite is not valid any more. Ask an admin for a new one, or the owner if you are an admin yourself.";
const NOT_READY = "Passkey sign-in is not ready yet. Try again in a minute.";
export const SAVED_KEY_LOST = "Passkeys cannot sign in now, because the key that protects values saved here cannot be read. The owner can get in at /setup with a new setup code, then choose Reset saved keys in Settings > Sign-in.";

/** Why no passkey may be made or used now, or null. */
export const whyNoPasskeys = async (env: Env): Promise<string | null> =>
  !(await passkeysAllowed(env)) ? NOT_ALLOWED : (await methodOff(env, "passkey")) ? SWITCHED_OFF : null;

/** Whether anyone could sign in with a passkey on this host now. */
export async function passkeysOffered(env: Env, request: Request): Promise<boolean> {
  await initializeDatabase(env);
  const any = await env.DB.prepare(`SELECT 1 FROM passkeys WHERE rp_id = ? LIMIT 1`).bind(siteOf(request).rpID).first();
  return !!any && !(await whyNoPasskeys(env));
}

// ── Adding one ──────────────────────────────────────────────────────────────

/** Whom an invite lets create a passkey, or null. */
export const invitedPerson = async (env: Env, invite: string) =>
  invite.startsWith(PASSKEY_INVITE) ? personToLink(env, { for: "invite", inviteHash: await hashToken(invite) }) : null;

/** Who is adding a passkey, and what gives them the right to. `sql` holds that right again inside the insert. */
export interface Enroller { userId: string; /** Invited as a child, which the invite's page said. */ child?: boolean; by: "password" | "session" | "invite" | "setup"; inviteHash?: string; invitedBy?: string; sql: string; bindings: unknown[] }

/**
 * AUTH_TOKEN itself, a dashboard session, or an admin's invite. Never a member's token, nor a stored owner token an
 * admin may have reset: whoever holds one, an AI tool included, could turn it into a lasting sign-in of their own.
 */
export async function enroller(request: Request, env: Env, invite: unknown): Promise<Enroller> {
  await ensureIdentityReady(env);
  const closed = await whyNoPasskeys(env);
  if (closed) throw new TeamAdminError(403, closed);
  const now = Date.now();
  if (typeof invite === "string" && invite) {
    const inviteHash = await hashToken(invite);
    // With single sign-on set up an invite is for linking that.
    const person = (await readOidcConfig(env)) ? null : await invitedPerson(env, invite);
    if (!person) throw new TeamAdminError(403, BAD_INVITE);
    return {
      userId: person.id, child: !!person.child, by: "invite", inviteHash, invitedBy: person.invitedBy, bindings: [inviteHash, now],
      sql: `u.id <> ${OWNER_ID_SQL} AND EXISTS (SELECT 1 FROM sign_in_invites i WHERE i.token_hash = ? AND i.user_id = u.id AND i.used_at IS NULL AND i.expires_at > ? AND ${NOTHING_SINCE})`,
    };
  }
  const owner = await ownerByPassword(request, env);
  if (owner) return { userId: owner.userId, by: "password", sql: `u.id = ${OWNER_BY_SECRET_SQL}`, bindings: [await hashToken(ownerSecret(env)!)] };
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) throw new TeamAdminError(auth.status, "Unauthorized");
  if (auth.auth.via !== "session") {
    throw new TeamAdminError(403, (await isOwnerNow(env, auth.userId)) ? OWNER_PASSWORD : TOKEN_IS_NOT_ENOUGH);
  }
  if (auth.auth.method === "email") throw new TeamAdminError(403, NOT_WITH_A_CODE, "code_not_enough");
  return {
    userId: auth.userId, by: "session", bindings: [await sessionHash(request, env), now],
    sql: `EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ? AND s.user_id = u.id AND ${liveSessionSql("s", "?")})`,
  };
}

const challengeKey = (challenge: string) => hashToken(`passkey.${challenge}`);

/**
 * The options for a new passkey. Their challenge is a stored row, not a sealed cookie: whoever gets here has already
 * proved who they are, and on a new install the key that seals cookies can take a minute to be readable everywhere.
 */
export async function startEnrolment(request: Request, env: Env, who: Enroller) {
  // Made now, so that it is there by the time anyone signs in. One that is lost while values are saved with it has to be reset
  // first, which takes a session: so not with a setup code, whose session may be the only one that can.
  await passkeyKey(env, true).catch((e) => { if (!(e instanceof TeamAdminError) || (e.status !== 503 && who.by !== "setup")) throw e; });
  const person = await env.DB.prepare(`SELECT id, name, email FROM users WHERE id = ?`).bind(who.userId).first<{ id: string; name: string; email: string | null }>();
  const { results } = await env.DB.prepare(`SELECT credential_id AS credentialId, transports FROM passkeys WHERE user_id = ?`)
    .bind(who.userId).all<{ credentialId: string; transports: string }>();
  // With a setup code neither the limit nor a passkey this device already has may stand in the way: that one may be what stopped working.
  if (who.by === "setup") results.length = 0;
  if (results.length >= MAX_PASSKEYS) throw new TeamAdminError(409, `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first.`, "too_many_passkeys");
  const options = await enrolmentOptions(siteOf(request), person!, results);
  await env.DB.prepare(`INSERT INTO sign_in_attempts (state_hash, payload, expires_at) VALUES (?, ?, ?)`)
    .bind(await challengeKey(options.challenge), JSON.stringify({ userId: who.userId }), Date.now() + CHALLENGE_SECONDS * 1000).run();
  return options;
}

/** What a setup code adds to the save (src/passkeys/setup.ts): something to do once the passkey is known to be good, and more statements for its batch. */
export interface EnrolmentExtras { noLimit: boolean; before: () => Promise<void>; /** Whether to try once more with `logged` false when the batch fails, for a line that must not keep the owner out. */ evenUnlogged: boolean; alongside: (passkeyId: string, logged: boolean) => D1PreparedStatement[] }

/**
 * Stores the new passkey. Every condition is in the insert, and an invite is spent in the same batch only if it landed. So is the line in the
 * activity log, without which nothing is saved, except the owner's first way in. The setup code has lines of its own (src/routes/setup.ts).
 */
export async function finishEnrolment(request: Request, env: Env, who: Enroller, response: unknown, name: string, extras?: EnrolmentExtras): Promise<{ id: string }> {
  const site = siteOf(request);
  const challenge = claimedChallenge(response);
  const row = challenge && await env.DB.prepare(`DELETE FROM sign_in_attempts WHERE state_hash = ? AND expires_at > ? RETURNING payload`)
    .bind(await challengeKey(challenge), Date.now()).first<{ payload: string }>();
  const key = row && JSON.parse(row.payload).userId === who.userId ? await verifyEnrolment(site, challenge!, response) : null;
  if (!key) throw new TeamAdminError(400, REFUSED);
  await extras?.before();
  const id = crypto.randomUUID();
  const landing = `FROM users u WHERE u.id = ? AND ${who.sql}${who.by === "setup" ? "" : ` AND ${ACTIVE}`}
          AND NOT EXISTS (SELECT 1 FROM passkeys x WHERE x.credential_id = ?)`;
  const args = [who.userId, ...who.bindings, key.credentialId];
  const before = who.by === "invite" ? endWhatWasBefore(env, `SELECT u.id ${landing}`, ...args) : [];
  const save = (logged: boolean) => env.DB.batch<{ id: string }>([
    ...before,
    env.DB.prepare(
      `INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, transports, name, created_at)
       SELECT ?, ?, u.id, ?, ?, ?, ?, ?, ? ${landing}
          ${extras?.noLimit ? "" : `AND (SELECT COUNT(*) FROM passkeys x WHERE x.user_id = u.id) < ${MAX_PASSKEYS}`}
       RETURNING id`,
    ).bind(id, key.credentialId, site.rpID, key.publicKey, key.counter, key.transports, name, Date.now(), ...args),
    ...(logged && who.by !== "setup" ? [adminEventStatement(env, { actorId: who.userId, targetUserId: who.userId, event: "passkey_added", payload: { name, ...(who.invitedBy && { invitedBy: who.invitedBy }) } }, IF_CHANGED)] : []),
    env.DB.prepare(
      `UPDATE sign_in_invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM passkeys WHERE id = ?)`,
    ).bind(Date.now(), who.inviteHash ?? "", id),
    ...(who.child ? [acceptAsChild(env, `SELECT user_id FROM passkeys WHERE id = ?`, id)] : []),
    ...(extras?.alongside(id, logged) ?? []),
  ]);
  const made = (await save(true).catch(async (e) => {
    if (!(extras ? extras.evenUnlogged : who.by === "password" && (await ownersFirst(env)))) return extras ? Promise.reject(e) : orNotLogged(e);
    console.error("The passkey could not be saved with every line in the activity log, so once more without:", e);
    return save(false);
  }))[before.length];
  if (!made.results?.length) throw new TeamAdminError(409, "The passkey was not saved, because something changed meanwhile. Start again.", "changed");
  return { id };
}

// ── Signing in with one ─────────────────────────────────────────────────────

/** Null when the key is not readable here (yet). */
const sealingKey = (env: Env) => passkeyKey(env, false).catch((e) => {
  if (!(e instanceof TeamAdminError)) console.error("The passkey sealing key could not be read:", e);
  return null;
});

/** No key here: makes one if that loses nothing (keyForWrite), else says why nobody can sign in. */
async function missingSealingKey(env: Env): Promise<CryptoKey | null> {
  try {
    return await passkeyKey(env, true);
  } catch (e) {
    if (e instanceof TeamAdminError && e.message === KEY_LOST) throw new TeamAdminError(503, SAVED_KEY_LOST, "key_lost");
    return null;
  }
}

/**
 * Anyone can call this, so it writes nothing, except a sealing key where there are passkeys and none that could ever be
 * read: the challenge goes along in a cookie only this Worker can read.
 */
export async function startSignIn(request: Request, env: Env) {
  const key = await sealingKey(env) ?? ((await passkeysOffered(env, request)) ? await missingSealingKey(env) : null);
  if (!key) throw new TeamAdminError(503, NOT_READY);
  const options = await signInOptions(siteOf(request));
  const sealed = await new EncryptJWT({ challenge: options.challenge }).setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setExpirationTime(new Date(Date.now() + CHALLENGE_SECONDS * 1000)).encrypt(key);
  return { options, cookie: hostCookie(COOKIE, sealed, CHALLENGE_SECONDS) };
}

async function sealedChallenge(request: Request, env: Env): Promise<string | null> {
  const sealed = readCookie(request, COOKIE);
  const key = sealed && await sealingKey(env);
  if (!key) return null;
  try {
    const { payload } = await jwtDecrypt<{ challenge: string }>(sealed, key, {
      keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"], requiredClaims: ["exp"],
    });
    return payload.challenge;
  } catch {
    return null;
  }
}

export const clearChallenge = () => hostCookie(COOKIE, "", 0);

/** Whose passkey answered this browser's challenge, or null. The challenge is used up only once the answer is known to be good. */
export async function finishSignIn(request: Request, env: Env, response: unknown): Promise<{ userId: string; passkeyId: string } | null> {
  await ensureIdentityReady(env);
  if (await whyNoPasskeys(env)) return null;
  const site = siteOf(request);
  const [challenge, credentialId] = [await sealedChallenge(request, env), credentialIdOf(response)];
  if (!challenge || !credentialId) return null;
  const row = await env.DB.prepare(
    `SELECT id, user_id AS userId, credential_id AS credentialId, public_key AS publicKey, counter, transports FROM passkeys WHERE credential_id = ? AND rp_id = ?`,
  ).bind(credentialId, site.rpID).first<StoredKey & { id: string; userId: string }>();
  const counter = row && await verifySignIn(site, challenge, response, row.userId, row);
  if (!row || counter === null || !(await useAttempt(env, `passkey.${challenge}`))) return null;
  // Two answers at once with one counter: a copied key. Most passkeys always say 0.
  const counted = await env.DB.prepare(`UPDATE passkeys SET counter = ?1, last_used_at = ?2 WHERE id = ?3 AND (counter < ?1 OR ?1 = 0) RETURNING 1`)
    .bind(counter, Date.now(), row.id).first();
  return counted && { userId: row.userId, passkeyId: row.id };
}

/** The active person a passkey belongs to, while it is still there. */
export const passkeyPerson = (env: Env, passkeyId: string): Promise<{ id: string; name: string } | null> =>
  env.DB.prepare(`SELECT u.id, u.name FROM passkeys k JOIN users u ON u.id = k.user_id WHERE k.id = ? AND ${ACTIVE}`).bind(passkeyId).first();

// ── Looking after them ──────────────────────────────────────────────────────

export interface PasskeyView { id: string; name: string; host: string; createdAt: number; lastUsedAt: number | null }

/**
 * Whose passkeys this request may see, or `toChange`. The owner's are not for a stored token, which an admin may have
 * reset. Nobody's may be changed with a token alone: an AI tool may hold the same one, and removing a passkey signs its owner out.
 */
export async function keeper(request: Request, env: Env, toChange = false): Promise<string> {
  if (!isFromDashboard(request)) throw new TeamAdminError(403, "This request did not come from your dashboard");
  const owner = await ownerByPassword(request, env);
  if (owner) return owner.userId;
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) throw new TeamAdminError(auth.status, "Unauthorized");
  if (auth.auth.via !== "session" && (await isOwnerNow(env, auth.userId))) throw new TeamAdminError(403, OWNER_PASSWORD);
  if (toChange && auth.auth.via !== "session") throw new TeamAdminError(403, TOKEN_CHANGES_NOTHING);
  return auth.userId;
}

export async function listPasskeys(env: Env, userId: string): Promise<PasskeyView[]> {
  const { results } = await env.DB.prepare(
    `SELECT id, name, rp_id AS host, created_at AS createdAt, last_used_at AS lastUsedAt FROM passkeys WHERE user_id = ? ORDER BY created_at, id`,
  ).bind(userId).all<PasskeyView>();
  return results;
}

/** When each person's were made, by user id. */
export async function passkeyTimes(env: Env): Promise<Map<string, number[]>> {
  const { results } = await env.DB.prepare(`SELECT user_id AS userId, json_group_array(created_at) AS times FROM passkeys GROUP BY user_id`).all<{ userId: string; times: string }>();
  return new Map(results.map((r) => [r.userId, JSON.parse(r.times) as number[]]));
}

export async function renamePasskey(env: Env, userId: string, id: string, name: string): Promise<boolean> {
  return !!(await env.DB.prepare(`UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ? RETURNING id`).bind(name, id, userId).first());
}

/**
 * Removes one, ends every session this person opened with a passkey (a session does not say which one), and
 * disconnects the AI tools approved with it. Those stop with the passkey itself; deleting them is housekeeping.
 * Nobody's last way in goes, as with their own Google (removeOne in ../routes/sign-in.ts): asked inside the write, so two removals at once cannot take both.
 */
export async function removePasskey(request: Request, env: Env, userId: string, id: string) {
  const isOwner = await isOwnerNow(env, userId), gone = { passkey: id };
  const keep = await (isOwner ? ownerSurelyKeeps(request, env, gone, userId) : keepsAWayIn(request, env, userId, gone));
  const [removed] = await env.DB.batch<{ name: string }>([
    // Nobody's first, then gone: a deleted last passkey ends the confirmation of its person's address (address_confirmation_passkey in
    // src/db/init.ts), and whoever takes away their own keeps that.
    env.DB.prepare(
      `UPDATE passkeys SET user_id = '' WHERE id = ? AND user_id = ? AND ${keep.sql} RETURNING name`,
    ).bind(id, userId, ...keep.args),
    env.DB.prepare(`UPDATE sessions SET expires_at = 0 WHERE user_id = ? AND method = 'passkey' AND changes() > 0`).bind(userId),
    env.DB.prepare(`DELETE FROM passkeys WHERE id = ? AND user_id = ''`).bind(id),
  ]);
  const name = removed.results?.[0]?.name;
  if (name === undefined && (await env.DB.prepare(`SELECT 1 FROM passkeys WHERE id = ? AND user_id = ?`).bind(id, userId).first()))
    throw isOwner ? await whyKept(request, env, gone, userId) : yourLastWayIn();
  return name === undefined ? null : { name, ...(await revokeTools(env, userId, { passkey: id })) };
}
