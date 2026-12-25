import type { Env } from "../env";
import { TeamAdminError } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { neverInSql } from "../license/waiting";

/**
 * The My Locker of somebody who is removed while the owner has this switched on is kept, for an admin to turn into a shared
 * locker (./share.ts). While it waits there is one row of locker_moves for it, with state 'kept' and the person in `leaver`,
 * and nothing reads its notes (unreadLockerSql, src/lib/lockers.ts).
 * Without that row the removal goes on as always and deletes My Locker (src/lib/team-admin.ts).
 */

/** The switch. Saving "a family uses this" turns it off (endLeavers), so nothing else asks about that. */
export const LEAVERS_ON_SQL = `EXISTS (SELECT 1 FROM sign_in_state lo WHERE lo.name = 'LEAVER_LOCKERS' AND lo.value = 'on')`;
/** The My Locker of this removed person waits. */
export const keptForSharingSql = (user: string): string => `EXISTS (SELECT 1 FROM locker_moves lk WHERE lk.state = 'kept' AND lk.leaver = ${user})`;

/**
 * For the batch that removes a person, after the statement that sets removed_at to `now`. All of it only if that one landed
 * and the switch is on. Before their row of the directory goes: somebody who was never in has nothing to keep, and bringing them back would
 * let them in without a license. The first says whether it is kept. They leave their shared lockers at once, as with any removal.
 */
export function keepStatements(env: Env, userId: string, actorId: string, now: number): D1PreparedStatement[] {
  const id = crypto.randomUUID();
  const kept = `EXISTS (SELECT 1 FROM locker_moves lk WHERE lk.id = ?2)`;
  return [
    env.DB.prepare(
      `INSERT INTO locker_moves (id, from_id, to_id, from_name, to_name, moved_by, moved_at, until, state, leaver)
       SELECT ?2, w.id, '', u.name, '', ?3, ?4, 0, 'kept', u.id FROM users u JOIN memberships m ON m.user_id = u.id JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal'
        WHERE u.id = ?1 AND u.removed_at = ?4 AND ${LEAVERS_ON_SQL} AND NOT ${neverInSql("?1")} AND NOT ${keptForSharingSql("?1")}`,
    ).bind(userId, id, actorId, now),
    env.DB.prepare(`DELETE FROM memberships WHERE user_id = ?1 AND workspace_id IN (SELECT w.id FROM workspaces w WHERE w.kind = 'company') AND ${kept}`).bind(userId, id),
    // The time below zero: removed, but not for 0.3.x, whose nightly run deletes the My Locker of everybody with one above zero.
    // An install that goes back to it finds this one untouched later. Suspended too: that is what 0.3.x asks before it notifies a device.
    env.DB.prepare(`UPDATE users SET default_team = '', removed_at = -removed_at, suspended = 1 WHERE id = ?1 AND ${kept}`).bind(userId, id),
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?4, ?1, '', 'member_removed', '{"kept":true}', ?5 WHERE ${kept}`,
    ).bind(userId, id, crypto.randomUUID(), actorId, now),
  ];
}

/** For the same batch: undoing a merge gives them no place in a locker again, also if they are back by then. The line stays, so the undo counts them. */
export const leavesMerges = (env: Env, userId: string): D1PreparedStatement => env.DB.prepare(
  `UPDATE locker_moves SET detail = json_set(detail, '$.people', json((SELECT json_group_array(json(CASE json_extract(p.value, '$.id') WHEN ?1 THEN json_set(p.value, '$.removed', 1) ELSE p.value END)) FROM json_each(detail, '$.people') p)))
    WHERE EXISTS (SELECT 1 FROM json_each(detail, '$.people') p WHERE json_extract(p.value, '$.id') = ?1) AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.removed_at <> 0)`,
).bind(userId);

/** It is there, and nothing has been made of it yet. One that is on its way, or can still be undone, goes on to its end. */
export const UNTOUCHED = `state = 'kept' AND EXISTS (SELECT 1 FROM workspaces uw WHERE uw.id = locker_moves.from_id AND uw.deleting = '')`;

/** Those the owner has to say yes to before endLeavers. Also one on its way back from a shared locker: it waits again after that, as the same row. */
const WAITS = `state = 'kept' AND EXISTS (SELECT 1 FROM workspaces uw WHERE uw.id = locker_moves.from_id
  AND (uw.deleting = '' OR EXISTS (SELECT 1 FROM locker_moves un WHERE un.from_id = uw.id AND un.state = 'undoing')))`;
/** For the question: which wait. */
export const WAITING_SQL = `(SELECT json_group_array(id) FROM locker_moves WHERE ${WAITS})`;
/** shortcut: with more than this waiting at once a yes is not taken, only one by one (dropKept). A yes in parts if that ever happens to somebody. */
const MOST_AT_ONCE = 5000;
/**
 * The yes to that question: the list that came with it, sent back as it was, as JSON for json_each. It holds for those and for
 * nobody else, whenever they came to wait. Anything that is not such a list is a yes to nobody.
 */
export function eraseOf(value: unknown): string {
  if (typeof value !== "string" || value.length > MOST_AT_ONCE * 40) return "[]";
  let ids: unknown;
  try { ids = JSON.parse(value); } catch { return "[]"; }
  return Array.isArray(ids) && ids.length <= MOST_AT_ONCE && ids.every((id) => typeof id === "string" && /^[\w-]{1,64}$/.test(id)) ? JSON.stringify(ids) : "[]";
}
const among = (erase: string) => `id IN (SELECT value FROM json_each(${erase}))`;
/** The condition of every statement that ends it, `erase` being the placeholder of the yes: somebody can come to wait after any earlier read, and what is deleted here is gone for good. */
export const mayEndSql = (erase: string): string => `NOT EXISTS (SELECT 1 FROM locker_moves WHERE ${WAITS} AND NOT ${among(erase)})`;
/** The question, for WAITING_SQL read in the same batch. Null when nobody waits that was not said yes to. */
export function leaversWaiting(seen: string, erase: string): (TeamAdminError & { seen: string }) | null {
  const [ids, yes] = [JSON.parse(seen) as string[], new Set(JSON.parse(erase) as string[])];
  if (ids.every((id) => yes.has(id))) return null;
  const n = ids.length;
  return Object.assign(new TeamAdminError(409, `This deletes the My Locker of ${n} removed ${n === 1 ? "person" : "people"}. Nobody can get it back.`, "leavers_waiting"), { seen });
}

/** Switched off, by the owner or because a family uses this now: the My Lockers that wait are deleted by the nightly run, as without the switch. Nothing happens while one waits that is not in `erase` (eraseOf), or while `when` does not hold: what else the batch it is in asks for. */
export const endLeavers = (env: Env, ownerId: string, erase: string, when = "1"): D1PreparedStatement[] => {
  const byOwner = (yes: string) => `?1 = ${OWNER_ID_SQL} AND ${mayEndSql(yes)} AND ${when}`;
  return [
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?2, ?1, '', '', 'leaver_lockers_off', json_object('deleted', (SELECT COUNT(*) FROM locker_moves WHERE ${UNTOUCHED} AND ${among("?4")})), ?3 WHERE ${LEAVERS_ON_SQL} AND ${byOwner("?4")}`,
    ).bind(ownerId, crypto.randomUUID(), Date.now(), erase),
    env.DB.prepare(`UPDATE sign_in_state SET value = 'off', updated_by = ?1, updated_at = ?2 WHERE name = 'LEAVER_LOCKERS' AND value = 'on' AND ${byOwner("?3")}`).bind(ownerId, Date.now(), erase),
    env.DB.prepare(`DELETE FROM locker_moves WHERE ${UNTOUCHED} AND ${among("?2")} AND ${byOwner("?2")}`).bind(ownerId, erase),
  ];
};
