/**
 * The owner going into a shared locker they were not in, and out again, as everybody in it sees it. Read from the activity log,
 * which nothing in src/ changes or deletes, so there is no switch for it and no second record. Imports nothing, as lockers.ts.
 */

/**
 * As in the WHERE of idx_admin_events_owner_visits (src/db/init.ts), word for word, or that index is not used. The ordinary line
 * for somebody who is out ends a visit too: version 0.3 knows no other, and an install can go back to it for a while.
 */
const EVENTS = `event IN ('owner_joined_locker', 'owner_left_locker', 'team_member_removed')`;
const SHOWN = 10;
/**
 * With `move`: the owner was in the locker the notes went to, so the merge opened the other one. That one has a line of its own
 * (`away`), which is there again when the merge is undone, and this one goes: what it is about has gone back.
 */
const shown = (v: string) => `NOT EXISTS (SELECT 1 FROM locker_moves lm WHERE lm.state = 'undone' AND json_extract(${v}.payload, '$.away') IS NULL AND lm.id = json_extract(${v}.payload, '$.move'))`;

/** True when `user` came into `team` by themselves and that has not ended yet. */
export const onVisitSql = (user: string, team: string) =>
  `COALESCE((SELECT v.event = 'owner_joined_locker' FROM admin_events v WHERE v.workspace_id = ${team} AND v.${EVENTS} AND ${shown("v")} AND v.target_user_id = ${user} ORDER BY v.rowid DESC LIMIT 1), 0)`;

/** The newest of `team`, newest first, as JSON: each time the owner came in, with the first line after it that ends it. */
export const visitsSql = (team: string) =>
  `(SELECT json_group_array(json_object('name', COALESCE(vu.name, ''), 'joinedAt', v.created_at, 'merged', json_extract(v.payload, '$.merged'), 'away', json_extract(v.payload, '$.away'),
        'leftAt', (SELECT e.created_at FROM admin_events e WHERE e.workspace_id = v.workspace_id AND e.${EVENTS} AND e.event <> 'owner_joined_locker'
                      AND e.target_user_id = v.target_user_id AND e.rowid > v.at ORDER BY e.rowid LIMIT 1)))
      FROM (SELECT *, rowid AS at FROM admin_events WHERE workspace_id = ${team} AND ${EVENTS} AND event = 'owner_joined_locker' AND ${shown("admin_events")}
             ORDER BY rowid DESC LIMIT ${SHOWN}) v LEFT JOIN users vu ON vu.id = v.target_user_id)`;

/** `merged`: the locker whose merge let the owner in, or null. `away`: they read it in another locker, while it was merged into that. */
export interface OwnerVisit { name: string; joinedAt: number; leftAt: number | null; merged: string | null; away?: true }

export const visitsOf = (rows: string): OwnerVisit[] =>
  (JSON.parse(rows) as (Omit<OwnerVisit, "away"> & { away: number | null })[])
    .map(({ name, joinedAt, leftAt, merged, away }) => ({ name, joinedAt, leftAt, merged, ...(away && { away: true as const }) }));
