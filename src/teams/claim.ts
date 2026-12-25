import { keptInLockerSql, keptLockerSql } from "../hold/condition";

/**
 * The claim that holds a locker while it is emptied: `workspaces.deleting`, '' or JSON. Made by a deletion
 * (src/teams/delete.ts) or by a merge and its undo (src/moves/), and worked off by one drain, drainTeamDeletion.
 *
 * `rec` is reconcile()'s position, [created_at, id] of the last move event it passed. `lastError` and `stuckSince` are set
 * while Vectorize keeps a call from finishing, so a stuck claim shows.
 */
export interface Claim {
  /**
   * "authors", or "team" with the locker the notes go to in `target`. A merge and its undo are "team" too, with `as`: 0.3.x does not
   * know `as`, so an install that goes back to it while one is under way still sends the notes to that locker, not to their authors.
   */
  to: string; as?: "merge" | "undo"; target: string; by: string; at: number; nonce: string; rec?: [number, string]; lastError?: string; stuckSince?: number;
  /** What is not a note (skills, connected apps) has moved. */
  along?: 1;
  /** A merge: everything has moved, and the locker waits, closed, until `until`. */
  rest?: 1; until?: number;
  /** An undo: the merge it takes back, and [created_at, rowid] of the last of that merge's moves it has dealt with, newest first. */
  move?: string; movedBy?: string; movedAt?: number; pos?: [number, number]; left?: number;
  /**
   * The My Locker of somebody who was removed (src/leavers/), merged or taken back like a locker. Only its notes go, and one that
   * holds a key stays; `next` is [created_at, id] of the last note it has dealt with. `until`: then the ordinary removal deletes what is left.
   */
  leaver?: 1; next?: [number, string];
  /** A merge: how far the history of one note has been read that is too much for a call (readHistory in src/moves/drain.ts). */
  hist?: [id: string, upTo: number, last: number, above: number];
  /** A deletion: the IDs of who was in the locker. A merge has them in locker_moves. */
  people?: string[];
}

/** A key of a `deleting` claim, as SQL. NULL for '' (json_extract would fail on it and take the whole batch down). */
export const claimed = (col: string, key: string) => `CASE WHEN json_valid(${col}) THEN json_extract(${col}, '$.${key}') END`;
/** SQL: the IDs of who was in locker `w` when it was claimed for a deletion or a merge, as column `id`. */
export const wereInSql = (w: string) => `(SELECT j.value AS id FROM json_each(${claimed(`${w}.deleting`, "people")}) j
  UNION SELECT json_extract(j.value, '$.id') FROM locker_moves lm, json_each(lm.detail, '$.people') j WHERE lm.id = ${claimed(`${w}.deleting`, "nonce")})`;
/** SQL: this claim is on a My Locker, which no legal hold covers. */
const ofLeaver = (w: string) => `${claimed(`${w}.deleting`, "leaver")} = 1`;
/** An undo also takes notes out of the other locker, so a legal hold on that one stops it too. */
const undoKeptSql = (w: string) => `(${claimed(`${w}.deleting`, "as")} = 'undo' AND ${keptLockerSql(claimed(`${w}.deleting`, "target"))})`;
/** This claim, and not another one, holds team ?1, and no legal hold is on the team. The nonce is ?2. */
export const OURS = `EXISTS (SELECT 1 FROM workspaces g WHERE g.id = ?1 AND ${claimed("g.deleting", "nonce")} = ?2 AND NOT COALESCE(${undoKeptSql("g")}, 0) AND (${ofLeaver("g")} OR NOT ${keptLockerSql("?1")}))`;
/**
 * The claim on locker `w` waits for a legal hold: on anything in it, or for an undo on one of the two lockers. Not on a
 * person then: an undo leaves their notes in shared lockers, where that hold covers them. Except that of a leaver, which puts
 * them into a My Locker, where none does.
 */
export const keptClaimSql = (w: string) =>
  `CASE WHEN ${ofLeaver(w)} THEN ${claimed(`${w}.deleting`, "as")} = 'undo' AND ${keptInLockerSql(claimed(`${w}.deleting`, "target"))}
     WHEN ${claimed(`${w}.deleting`, "as")} = 'undo' THEN ${undoKeptSql(w)} OR ${keptLockerSql(`${w}.id`)} ELSE ${keptInLockerSql(`${w}.id`)} END`;

/** Channels of the moves a claim makes (entry_events payload). */
export const DELETE_CHANNEL = "system:team-delete";
export const MERGE_CHANNEL = "system:locker-merge";
export const UNDO_CHANNEL = "system:locker-merge-undo";
export const channelOf = (claim: Claim) => claim.as === "merge" ? MERGE_CHANNEL : claim.as === "undo" ? UNDO_CHANNEL : DELETE_CHANNEL;

/**
 * SQL: move event payload `p` is of a merge between two shared lockers, or of its undo, whose history came along. A leaver's My
 * Locker moves through the same channels and was private, so this asks the record (it stays when the locker is gone): none, no.
 */
export const sharedMergeSql = (p: string) => `EXISTS (SELECT 1 FROM locker_moves lm WHERE lm.leaver = '' AND CASE json_extract(${p}, '$.channel')
  WHEN '${MERGE_CHANNEL}' THEN lm.from_id = json_extract(${p}, '$.fromWorkspaceId')
  WHEN '${UNDO_CHANNEL}' THEN lm.to_id = json_extract(${p}, '$.fromWorkspaceId') AND lm.from_id = json_extract(${p}, '$.workspaceId') END)`;
