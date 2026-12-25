/**
 * A legal hold as SQL: what may not go away for good while one stands. Every statement that deletes a note, its history,
 * its links or a skill asks this in its own WHERE, so a hold that starts halfway through a cleanup stops the rest of it.
 * test/unit/hold-inventory.test.ts finds every such statement.
 *
 * A hold covers a note where it is now, in a shared locker or in that locker's trash, with its whole history. A note in
 * anybody's My Locker is never covered. `holds` is the outermost table everywhere, so without a hold nothing else is read.
 *
 * This file imports nothing, because the files that build the statements are loaded early (like src/lib/lockers.ts).
 */
/** Every refusal has the code "on_hold". */
export const keptMessage = (undone: string): string => `This is being kept for now. Ask the owner. ${undone}`;
/** What stays as it was. */
export const KEPT_UNDONE = {
  forever: "It stays in the trash.",
  forget: "It is too large for the trash, so it stays where it is.",
  move: "It stays in the locker it is in.",
  unlink: "The link stays.",
  locker: "The locker and everything in it stay. Nothing was moved or deleted.",
  rest: "What is left in the locker stays. Deleting goes on when that has ended.",
  person: "The person was not removed. You can suspend them instead.",
  name: "The name and address stay.",
  draft: "The draft stays.",
};

/** Any hold at all. */
export const ANY_KEPT_SQL = `EXISTS (SELECT 1 FROM holds WHERE ended_at IS NULL)`;

const sharedSql = (ws: string) => `EXISTS (SELECT 1 FROM workspaces hw WHERE hw.id = ${ws} AND hw.kind = 'company')`;
/** The person of a hold wrote this note or some of its text. */
const wroteSql = (n: string) =>
  // scope-exempt: by-id: only who wrote the note; nothing of it is returned
  `(h.target_id = ${n}.actor_id OR EXISTS (SELECT 1 FROM entry_versions hv WHERE hv.entry_id = ${n}.id AND hv.actor_id = h.target_id))`;
/** Hold `h` covers the note `n`, a row of entries or entries_trash. */
const coversSql = (n: string) =>
  `(h.scope = 'all' OR (h.scope = 'locker' AND h.target_id = ${n}.workspace_id) OR (h.scope = 'person' AND ${wroteSql(n)})) AND ${sharedSql(`${n}.workspace_id`)}`;

/** The same for a row that is at hand, live or in the trash: shorter than by ID, for a statement near D1's limit on depth (100). */
export const keptRowSql = (n: string): string => `EXISTS (SELECT 1 FROM holds h WHERE h.ended_at IS NULL AND ${coversSql(n)})`;

/** The note with this ID, live or in the trash, is under a hold. `id` must not be a bare column name of entries. */
export const keptNoteSql = (id: string): string =>
  // scope-exempt: by-id: only whether a hold covers the note; nothing of it is returned
  // validity: any: a hold is on every note, whatever its dates
  `EXISTS (SELECT 1 FROM holds h WHERE h.ended_at IS NULL AND (
     EXISTS (SELECT 1 FROM entries hn WHERE hn.id = ${id} AND ${coversSql("hn")})
     OR EXISTS (SELECT 1 FROM entries_trash ht WHERE ht.id = ${id} AND ${coversSql("ht")})))`;

/**
 * Moving a note to another locker would take it out from under a hold. Binds its ID, then the destination twice.
 * True before a refused move and false after one that landed, so every statement of a move's batch gets one answer.
 */
export const keptFromMovingSql = (table: "entries" | "entries_trash"): string =>
  // scope-exempt: by-id: only whether a hold covers the note; nothing of it is returned
  `EXISTS (SELECT 1 FROM holds h CROSS JOIN ${table} hn WHERE h.ended_at IS NULL AND hn.id = ? AND ${coversSql("hn")}
     AND NOT (${sharedSql("?")} AND (h.scope <> 'locker' OR h.target_id = ?)))`;
export const keptFromMovingBindings = (id: string, to: string): string[] => [id, to, to];

/** This skill is under a hold. `skill` is the alias of a row of skills. */
export const keptSkillSql = (skill: string): string =>
  `EXISTS (SELECT 1 FROM holds h WHERE h.ended_at IS NULL AND ${sharedSql(`${skill}.workspace_id`)} AND (h.scope = 'all'
     OR (h.scope = 'locker' AND h.target_id = ${skill}.workspace_id)
     OR (h.scope = 'person' AND EXISTS (SELECT 1 FROM skill_versions hs WHERE hs.skill_id = ${skill}.id AND hs.author_id = h.target_id))))`;

/** The person of hold `h` wrote something in this shared locker. */
export const wroteInSql = (ws: string): string =>
  // validity: any: a hold is on every note, whatever its dates
  `(EXISTS (SELECT 1 FROM entries hn WHERE hn.workspace_id = ${ws} AND ${wroteSql("hn")})
     OR EXISTS (SELECT 1 FROM entries_trash ht WHERE ht.workspace_id = ${ws} AND ${wroteSql("ht")})
     OR EXISTS (SELECT 1 FROM skills hk JOIN skill_versions hs ON hs.skill_id = hk.id WHERE hk.workspace_id = ${ws} AND hs.author_id = h.target_id))`;

/** A hold on this shared locker itself, or on all of them. */
export const keptLockerSql = (ws: string): string =>
  `EXISTS (SELECT 1 FROM holds h WHERE h.ended_at IS NULL AND (h.scope = 'all' OR (h.scope = 'locker' AND h.target_id = ${ws})))`;
/**
 * This shared locker cannot be deleted: a hold is on it, or on a person who wrote something in it, or some history written
 * in it belongs to a note that is under a hold elsewhere.
 */
export const keptInLockerSql = (ws: string): string =>
  `(${keptLockerSql(ws)} OR EXISTS (SELECT 1 FROM holds h WHERE h.ended_at IS NULL AND h.scope = 'person' AND ${wroteInSql(ws)})
   OR ${keptHistorySql(ws)})`;
/** History written in this locker belongs to a note that is under a hold, wherever that is now. */
export const keptHistorySql = (ws: string): string =>
  // scope-exempt: only whether a hold covers some history; nothing of it is returned
  `(${ANY_KEPT_SQL} AND EXISTS (SELECT 1 FROM entry_versions hx WHERE hx.workspace_id = ${ws} AND ${keptNoteSql("hx.entry_id")}))`;

/** A hold on this person. */
export const keptPersonSql = (user: string): string =>
  `EXISTS (SELECT 1 FROM holds h WHERE h.ended_at IS NULL AND h.scope = 'person' AND h.target_id = ${user})`;

/** Whether one of these notes is under a hold: asked only after a delete removed nothing, to say why. */
export async function noteKept(db: D1Database, ...ids: string[]): Promise<boolean> {
  return !!(await db.prepare(`SELECT 1 FROM json_each(?1) j WHERE ${keptNoteSql("j.value")} LIMIT 1`).bind(JSON.stringify(ids)).first());
}
