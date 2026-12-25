import type { Env } from "../env";
import { activeAdminSql, changedRows } from "../lib/team-admin";
import { settleStatements } from "../scim/settle";

/**
 * People the directory added while new people wait for a license (./freeze.ts). They are suspended, and `suspended_by_sync` says why. 0: an
 * admin did it, 1: the sync did. More than 1 is somebody who was never in: they wait for a license, or the directory or an admin has them off.
 * The sync of a version from before this lifts only 1, so there an admin lets them in.
 */
export const WAITS = 2, OFF_BY_SYNC = 3, OFF_BY_ADMIN = 4;

export const neverInSql = (user: string): string => `EXISTS (SELECT 1 FROM scim_users ni WHERE ni.user_id = ${user} AND ni.suspended_by_sync > 1)`;
export const neverIn = async (env: Env, userId: string): Promise<boolean> => !!(await env.DB.prepare(`SELECT 1 WHERE ${neverInSql("?")}`).bind(userId).first());

/** Lets in everybody who waits, with a line in the log for each before it. Returns how many. */
export async function letIn(env: Env, actorId: string): Promise<number> {
  const { results } = await env.DB.prepare(`SELECT user_id AS id FROM scim_users WHERE suspended_by_sync = ${WAITS} AND deleted_at IS NULL`).all<{ id: string }>();
  if (!results.length) return 0;
  const people = results.map((p) => p.id);
  const waiting = `u.id IN (SELECT value FROM json_each(?1)) AND u.suspended = 1 AND (u.removed_at IS NULL OR u.removed_at = 0) AND ${activeAdminSql("?2")}
    AND EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = u.id AND s.suspended_by_sync = ${WAITS} AND s.deleted_at IS NULL)`;
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(JSON.stringify(people), actorId, ...more);
  const [, opened] = await env.DB.batch([
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), ?2, u.id, '', 'member_unsuspended', '{}', ?3 FROM users u WHERE ${waiting}`, Date.now()),
    run(`UPDATE users AS u SET suspended = 0 WHERE ${waiting}`),
    env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = 0 WHERE suspended_by_sync = ${WAITS} AND EXISTS (SELECT 1 FROM users u WHERE u.id = scim_users.user_id AND u.suspended = 0)`),
    ...settleStatements(env, { people }),
  ]);
  return changedRows(opened);
}
