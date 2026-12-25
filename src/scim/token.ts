import type { Env } from "../env";
import { initializeDatabase } from "../db/init";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { extractToken, hashToken, LAST_USED_THROTTLE_MS } from "../lib/identity";
import { changedRows, generateToken } from "../lib/team-admin";
import { ensureTenantBootstrap, OWNER_ID_SQL } from "../lib/tenancy";
import { endLinks } from "./groups";

/**
 * The account-sync token: a bearer an identity provider uses on /scim/v2 and nowhere else. It is not a users
 * row, so every other route answers 401. There is one at a time, made by the owner, and making a new one ends
 * the old one. It stops working if the person who made it is no longer the owner.
 */
export const SCIM_TOKEN_PREFIX = "sbs_";

export interface ScimTokenStatus { createdAt: number; lastUsedAt: number | null }

export async function createScimToken(env: Env, ownerUserId: string): Promise<string> {
  const token = SCIM_TOKEN_PREFIX + (await generateToken()).token;
  await env.DB.batch([env.DB.prepare(
    `INSERT INTO scim_token (id, token_hash, created_by, created_at, last_used_at) VALUES ('token', ?1, ?2, ?3, NULL)
     ON CONFLICT(id) DO UPDATE SET token_hash = ?1, created_by = ?2, created_at = ?3, last_used_at = NULL`,
  ).bind(await hashToken(token), ownerUserId, Date.now()), adminEventStatement(env, { actorId: ownerUserId, event: "scim_token_created" })]);
  return token;
}

/** Ends the sync, and with it every group's link. `revoked`: there was a token. `stayed`: people a group put in a locker, who keep it. */
export async function revokeScimToken(env: Env, ownerId: string): Promise<{ revoked: boolean; stayed: number }> {
  const done = await env.DB.batch([env.DB.prepare(`DELETE FROM scim_token WHERE id = 'token'`), adminEventStatement(env, { actorId: ownerId, event: "scim_token_revoked" }, IF_CHANGED), ...endLinks(env, ownerId)]);
  return { revoked: changedRows(done[0]) > 0, stayed: changedRows(done[done.length - 1]) };
}

export async function scimTokenStatus(env: Env, ownerUserId: string): Promise<ScimTokenStatus | null> {
  return env.DB.prepare(
    `SELECT created_at AS createdAt, last_used_at AS lastUsedAt FROM scim_token WHERE created_by = ?`,
  ).bind(ownerUserId).first<ScimTokenStatus>();
}

/** The owner's id when this request carries the live token, else null. */
export async function resolveScimToken(request: Request, env: Env): Promise<string | null> {
  const token = extractToken(request);
  if (!token?.startsWith(SCIM_TOKEN_PREFIX)) return null;
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  const hash = await hashToken(token);
  const row = await env.DB.prepare(`SELECT created_by AS ownerId, last_used_at AS lastUsedAt FROM scim_token WHERE token_hash = ? AND created_by = ${OWNER_ID_SQL}`)
    .bind(hash).first<{ ownerId: string; lastUsedAt: number | null }>();
  if (!row) return null;
  const now = Date.now();
  if (!row.lastUsedAt || now - row.lastUsedAt > LAST_USED_THROTTLE_MS) {
    // Informational only: a failed stamp must never fail a sync.
    await env.DB.prepare(`UPDATE scim_token SET last_used_at = ? WHERE token_hash = ?`).bind(now, hash).run()
      .catch((e) => console.error("scim token last-used stamp failed (non-fatal):", e));
  }
  return row.ownerId;
}
