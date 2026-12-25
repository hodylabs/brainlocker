import { liveSessionSql } from "./live-session";
import { assertLockerOpen } from "./scope";
import type { Env } from "../env";
import { MAX_TEAMS_PER_PERSON } from "../constants";
import { ensureIdentityReady, extractToken, hashToken, LAST_USED_THROTTLE_MS } from "./identity";
import { can } from "./permissions";
import type { Identity } from "./identity";
import { assertOnTeam, generateToken, TeamAdminError } from "./team-admin";
import { lockerClosedSql, type ClosedLocker } from "./lockers";
import { OWNER_BY_SECRET_SQL } from "./tenancy";
import { TOKENS_ON_SQL } from "./token-setting";

/**
 * Export-only tokens: a bearer that can read GET /export for the teams named when it was
 * made, and nothing else. It is not a users row, so every other route answers 401.
 *
 * It borrows its creator's standing and re-checks it on every use, in SQL: the creator
 * exists, is active, is still an admin and is still on every listed team. If any of that
 * fails the whole token is dead; it never degrades to a smaller export.
 */
export const EXPORT_TOKEN_PREFIX = "sbx_";
const MAX_TOKEN_NAME_LENGTH = 60;
/** Revoked tokens shown after the live ones. Live tokens are never cut off. */
const LIST_REVOKED_LIMIT = 100;
export const MAX_ACTIVE_EXPORT_TOKENS_PER_CREATOR = 20;

export function hasExportTokenPrefix(request: Request): boolean {
  return extractToken(request)?.startsWith(EXPORT_TOKEN_PREFIX) ?? false;
}

function changedRows(result: D1Result<unknown>): number {
  const meta = result.meta as Record<string, number>;
  return meta.changes ?? meta.rows_written ?? 0;
}

// The teams travel as one JSON parameter (json_each), never one bound parameter each: a token
// may name 40 teams and D1 allows 100 per statement.
export const creatorActiveAdmin = (user: string) =>
  `EXISTS (SELECT 1 FROM users x WHERE x.id = ${user} AND x.role = 'admin' AND x.suspended = 0
             AND (x.removed_at IS NULL OR x.removed_at = 0))`;
export const creatorOnEveryTeam = (user: string, teamsJson: string) =>
  `NOT EXISTS (SELECT 1 FROM json_each(${teamsJson}) j WHERE NOT EXISTS (
     SELECT 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company'
      WHERE m.user_id = ${user} AND m.workspace_id = j.value))`;

/** The teams this token may read, or null when the token is unknown, revoked, or its creator no longer qualifies. */
export async function resolveExportToken(request: Request, env: Env): Promise<{ teamIds: string[]; closedLockers: ClosedLocker[] } | null> {
  const token = extractToken(request);
  if (!token?.startsWith(EXPORT_TOKEN_PREFIX)) return null;
  // Not only the tables: this is also what ends the tokens made under an AUTH_TOKEN that was replaced.
  await ensureIdentityReady(env);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT t.id AS id, t.team_ids AS teamIds,
            (SELECT json_group_array(json_object('id', cw.id, 'name', cw.name)) FROM json_each(t.team_ids) j JOIN workspaces cw ON cw.id = j.value WHERE ${lockerClosedSql("cw.id")}) AS closed FROM export_tokens t
       JOIN users u ON u.id = t.created_by
      WHERE t.token_hash = ?1 AND t.scopes = '' AND t.revoked_at IS NULL AND json_array_length(t.team_ids) > 0
        AND ${creatorActiveAdmin("u.id")} AND ${creatorOnEveryTeam("u.id", "t.team_ids")}`,
  ).bind(await hashToken(token)).first<{ id: string; teamIds: string; closed: string }>();
  if (!row) return null;
  try {
    await env.DB.prepare(
      `UPDATE export_tokens SET last_used_at = ?1 WHERE id = ?2 AND (last_used_at IS NULL OR ?1 - last_used_at > ?3)`,
    ).bind(now, row.id, LAST_USED_THROTTLE_MS).run();
  } catch (e) {
    // Informational only: a failed stamp must never fail a backup.
    console.error("export token last-used stamp failed (non-fatal):", e);
  }
  return { teamIds: JSON.parse(row.teamIds) as string[], closedLockers: JSON.parse(row.closed ?? "[]") as ClosedLocker[] };
}

/**
 * An Identity for the read path. It has no personal workspace and is never an admin, so
 * the layer-less scope cannot reach personal or legacy rows even if a caller forgets to
 * force `company`.
 */
export function exportTokenIdentity(teamIds: string[], closedLockers: ClosedLocker[]): Identity {
  return {
    userId: "export-token",
    role: "member",
    personalWorkspaceId: "export-token-has-no-personal-workspace",
    companyWorkspaceIds: teamIds,
    closedLockers,
    defaultShare: "",
    defaultTeamId: "", teams: [], auth: { via: "token" },
  };
}

// ?5 the creator, ?6 now, ?7 the hash of the credential: their token, AUTH_TOKEN while it is theirs, or a session.
// A function, because src/lib/tenancy.ts and this file load each other.
export const credentialHoldsSql = () => `((${TOKENS_ON_SQL} AND (?5 = ${OWNER_BY_SECRET_SQL.replace("?", "?7")} OR EXISTS (SELECT 1 FROM users WHERE id = ?5 AND token_hash = ?7)))
        OR EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ?7 AND s.user_id = ?5 AND ${liveSessionSql("s", "?6")}))`;

export async function createExportToken(
  env: Env,
  identity: Identity,
  input: { name: string; teamIds: string[] },
  // What made this request: the hash of a sign-in token, of a session or of AUTH_TOKEN.
  // The insert requires it to still be good, so a reset between the identity check and the write cannot
  // leave a token behind.
  credentialHash: string,
): Promise<{ id: string; token: string; name: string; teamIds: string[] }> {
  if (!can(identity, "run")) throw new TeamAdminError(403, "Forbidden");
  const name = input.name.trim();
  if (!name) throw new TeamAdminError(400, "name is required", "name_needed");
  if (name.length > MAX_TOKEN_NAME_LENGTH) {
    throw new TeamAdminError(400, `Token names are limited to ${MAX_TOKEN_NAME_LENGTH} characters`, "name_too_long");
  }
  const teamIds = [...new Set(input.teamIds)];
  if (!teamIds.length) throw new TeamAdminError(400, "Name at least one shared locker", "pick_locker");
  if (teamIds.length > MAX_TEAMS_PER_PERSON) {
    throw new TeamAdminError(400, `A token can cover at most ${MAX_TEAMS_PER_PERSON} lockers`, "too_many_covered");
  }
  // Unknown and not-yours read the same.
  for (const id of teamIds) {
    assertOnTeam(identity, id);
    assertLockerOpen(identity, id);
  }

  const id = crypto.randomUUID();
  const token = EXPORT_TOKEN_PREFIX + (await generateToken()).token;
  // The admin may have lost a team since the identity was read, so the insert re-checks.
  const result = await env.DB.prepare(
    `INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6
      WHERE ${creatorActiveAdmin("?5")} AND ${creatorOnEveryTeam("?5", "?4")}
        AND ${credentialHoldsSql()}
        AND (SELECT COUNT(*) FROM export_tokens WHERE created_by = ?5 AND scopes = '' AND revoked_at IS NULL) < ?8`,
  ).bind(id, name, await hashToken(token), JSON.stringify(teamIds), identity.userId, Date.now(), credentialHash, MAX_ACTIVE_EXPORT_TOKENS_PER_CREATOR).run();
  if (!changedRows(result)) {
    const good = await env.DB.prepare(`SELECT 1 AS ok WHERE ${credentialHoldsSql().replaceAll("?5", "?1").replaceAll("?6", "?2").replaceAll("?7", "?3")}`).bind(identity.userId, Date.now(), credentialHash).first();
    if (!good) throw new TeamAdminError(401, "Unauthorized");
    const live = await env.DB.prepare(`SELECT COUNT(*) AS n FROM export_tokens WHERE created_by = ? AND scopes = '' AND revoked_at IS NULL`).bind(identity.userId).first<{ n: number }>();
    if ((live?.n ?? 0) >= MAX_ACTIVE_EXPORT_TOKENS_PER_CREATOR) {
      throw new TeamAdminError(400, `You already have ${MAX_ACTIVE_EXPORT_TOKENS_PER_CREATOR} active export tokens. Revoke one first.`, "too_many_backup_tokens");
    }
    throw new TeamAdminError(404, "No team found with that ID");
  }
  return { id, token, name, teamIds };
}

// An admin sees a token when every team it covers is one they are on, or when it is
// their own. The deployment owner sees all. One predicate for list, lookup and revoke.
// Script keys share the table and are not export tokens (src/lib/script-keys.ts).
const VISIBLE_SQL = `export_tokens.scopes = '' AND (export_tokens.created_by = ?1 OR ?2 = 1 OR NOT EXISTS (
     SELECT 1 FROM json_each(export_tokens.team_ids) j WHERE j.value NOT IN (SELECT value FROM json_each(?3))))`;
const visibleArgs = (viewer: Identity, isOwner: boolean) =>
  [viewer.userId, isOwner ? 1 : 0, JSON.stringify(viewer.companyWorkspaceIds)];

export interface ExportTokenSummary {
  id: string;
  name: string;
  teams: { id: string; name: string }[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  mine: boolean;
}

/** Never the token or its hash. */
export async function listExportTokens(env: Env, viewer: Identity, isOwner: boolean): Promise<ExportTokenSummary[]> {
  type Row = {
    id: string; name: string; teamIds: string; createdBy: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null;
  };
  const columns = `id, name, team_ids AS teamIds, created_by AS createdBy, created_at AS createdAt,
            last_used_at AS lastUsedAt, revoked_at AS revokedAt`;
  // Live tokens first and without a limit (at most 20 per creator); only old revoked ones are cut.
  const [live, revoked] = await Promise.all([
    env.DB.prepare(`SELECT ${columns} FROM export_tokens WHERE revoked_at IS NULL AND ${VISIBLE_SQL} ORDER BY created_at DESC, id DESC`)
      .bind(...visibleArgs(viewer, isOwner)).all<Row>(),
    env.DB.prepare(`SELECT ${columns} FROM export_tokens WHERE revoked_at IS NOT NULL AND ${VISIBLE_SQL} ORDER BY created_at DESC, id DESC LIMIT ${LIST_REVOKED_LIMIT}`)
      .bind(...visibleArgs(viewer, isOwner)).all<Row>(),
  ]);
  const tokens = [...(live.results ?? []), ...(revoked.results ?? [])];
  const allIds = [...new Set(tokens.flatMap(t => JSON.parse(t.teamIds) as string[]))];
  const names = new Map<string, string>();
  if (allIds.length) {
    const { results: named } = await env.DB.prepare(
      `SELECT id, name FROM workspaces WHERE id IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify(allIds)).all<{ id: string; name: string }>();
    for (const w of named ?? []) names.set(w.id, w.name);
  }
  return tokens.map(t => ({
    id: t.id,
    name: t.name,
    teams: (JSON.parse(t.teamIds) as string[]).map(id => ({ id, name: names.get(id) ?? "" })),
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt ?? null,
    revokedAt: t.revokedAt ?? null,
    mine: t.createdBy === viewer.userId,
  }));
}

/**
 * Revoke a token the viewer can see. Anything else, including an id that does not exist,
 * is the same 404. `revoked` is false when it was already revoked (nothing to audit).
 */
export async function revokeExportToken(
  env: Env, viewer: Identity, isOwner: boolean, id: string,
): Promise<{ revoked: boolean; name: string; teamIds: string[] }> {
  const args = visibleArgs(viewer, isOwner);
  const found = await env.DB.prepare(
    `SELECT name, team_ids AS teamIds FROM export_tokens WHERE id = ?4 AND ${VISIBLE_SQL}`,
  ).bind(...args, id).first<{ name: string; teamIds: string }>();
  if (!found) throw new TeamAdminError(404, "No export token found with that ID", "already_gone");
  const result = await env.DB.prepare(
    `UPDATE export_tokens SET revoked_at = ?5 WHERE id = ?4 AND revoked_at IS NULL AND ${VISIBLE_SQL}`,
  ).bind(...args, id, Date.now()).run();
  return { revoked: changedRows(result) > 0, name: found.name, teamIds: JSON.parse(found.teamIds) as string[] };
}
