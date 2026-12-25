import type { Config } from "../config";
import { DISCONNECT_PURGE_CHUNK } from "../constants";
import type { Env } from "../env";
import { keptRowSql } from "../hold/condition";
import { lockerClosedSql } from "../lib/lockers";
import { openLoopSql } from "../memory/loops";
import type { Params } from "../memory/params";
import { planTrash, readTrashCandidates, trashedEventsStatement, trashHookOffset, trashManyStatements } from "../memory/trash";
import { auditValidity, retractionHook } from "../memory/validity";
import { deleteOrQueueEntryVectors, vectorIdsOf, type OwnedVectors } from "../vectorize/batch";

/**
 * Keeping the notes of a shared locker for a set time (workspaces.retention_days, 0 is off). At night, notes nobody
 * changed for that long go to the trash, where the usual time to undo applies. Never a note in anybody's My Locker.
 */
export const DAY_MS = 86_400_000;
/** At most this many notes a night, over all lockers. A locker with more goes on the next nights. */
export const RETENTION_NIGHTLY = 400;
/** Lockers looked at a night, the one that waited longest first. */
const NIGHTLY_LOCKERS = 5;
/** Rows one note is counted as. A plain one writes 13, measured on workerd (retention.test.ts); tags with an index of their own, links and what it had replaced add to that. */
const ROWS_PER_NOTE = 30;
/** After which note a locker goes on the next night, when some before it had to stay. It ends by itself, so a deleted locker leaves nothing behind. */
const placeKey = (locker: string) => `retention:after:${locker}`;
const PLACE_SECONDS = 30 * 86_400;

type Place = { at: number; id: string };

/** Without a place that can be read it starts at the first note, as it does once it was through. */
async function readPlace(env: Env, locker: string): Promise<Place | null> {
  try {
    const place = JSON.parse(await env.OAUTH_KV.get(placeKey(locker)) ?? "null") as Place | null;
    return typeof place?.at === "number" && typeof place.id === "string" ? place : null;
  } catch (e) {
    console.error("Reading where the notes past their time go on failed (non-fatal):", e);
    return null;
  }
}

/** Null: from the first note again, so that those that had to stay are asked once more. */
const savePlace = (env: Env, locker: string, place: Place | null): Promise<void> =>
  (place ? env.OAUTH_KV.put(placeKey(locker), JSON.stringify(place), { expirationTtl: PLACE_SECONDS }) : env.OAUTH_KV.delete(placeKey(locker)))
    .catch((e) => console.error("Saving where the notes past their time go on failed (non-fatal):", e));

export interface RetentionLocker { id: string; days: number; ran_at: number }

/** The lockers whose time has come. Read with the nightly look for removals, so an install without any pays nothing for it. */
export const dueLockersStatement = (env: Env): D1PreparedStatement => env.DB.prepare(
  `SELECT id, retention_days AS days, retention_ran_at AS ran_at FROM workspaces
    WHERE kind = 'company' AND deleting = '' AND retention_days > 0 AND retention_from <= ? AND NOT ${lockerClosedSql("workspaces.id")}
    ORDER BY retention_ran_at, id LIMIT ${NIGHTLY_LOCKERS}`,
).bind(Date.now());

/**
 * The note `e` (a row of entries, alone in its FROM) was last changed before `before`, and is none of those that stay: under a
 * hold, canonical, a standing instruction, an open task, or a decision with a date still to come. What happened to a
 * note counts as a change too: one that was shared here or taken back out of the trash does not go again the next night.
 * One whose ID is in the trash already stays: the trash holds one copy of an ID, and that one can still be restored.
 */
export const oldNoteSql = (before: number, now: number): string =>
  // scope-exempt: a condition; the statement around it names the locker
  `e.created_at < ${before} AND COALESCE(e.updated_at, e.created_at) < ${before}
     AND e.tags NOT LIKE '%"status:canonical"%' AND e.tags NOT LIKE '%"standing:active"%'
     AND NOT (${openLoopSql(now)}) AND NOT (e.tags LIKE '%"ledger:decision"%' AND COALESCE(e.when_at, 0) > ${now})
     AND NOT EXISTS (SELECT 1 FROM entries_trash et WHERE et.id = e.id)
     AND NOT EXISTS (SELECT 1 FROM entry_events ev WHERE ev.entry_id = e.id AND ev.created_at >= ${before})
     AND NOT ${keptRowSql("e")}`;

/** The locker still keeps its notes for `days`, and the first run may start. */
const standsSql = (p: Pick<Params, "add">, days: number, now: number) =>
  `EXISTS (SELECT 1 FROM workspaces rw WHERE rw.id = e.workspace_id AND rw.kind = 'company' AND rw.deleting = ''
     AND rw.retention_days = ${p.add(days)} AND rw.retention_from <= ${now})`;

/** Moves what is old enough to the trash, within `rowsLeft` rows written. Returns the rows it wrote, about. */
export async function runRetention(env: Env, lockers: RetentionLocker[], config: () => Promise<Readonly<Config>>, rowsLeft: number, limit = RETENTION_NIGHTLY): Promise<number> {
  let notesLeft = Math.min(limit, Math.floor((rowsLeft - NIGHTLY_LOCKERS) / ROWS_PER_NOTE));
  let rows = 0;
  for (const locker of lockers) {
    if (notesLeft <= 0) break;
    const gone: OwnedVectors[] = [];
    // Its turn is over before it starts: a run that fails or ends halfway goes on with another locker the next night.
    await env.DB.prepare(`UPDATE workspaces SET retention_ran_at = ? WHERE id = ?`).bind(Date.now(), locker.id).run();
    rows++;
    try {
      let place = await readPlace(env, locker.id);
      let after = place ?? { at: -1, id: "" };
      let through = false;
      while (notesLeft > 0) {
        const limit = Math.min(DISCONNECT_PURGE_CHUNK, notesLeft);
        const now = Date.now();
        const found = await env.DB.prepare(
          // scope-checked: one shared locker, by its ID
          // validity: any: a note goes when nobody changed it, whatever its dates
          `SELECT e.id, e.created_at FROM entries e WHERE e.workspace_id = ? AND (e.created_at, e.id) > (?, ?) AND ${oldNoteSql(now - locker.days * DAY_MS, now)}
            ORDER BY e.created_at, e.id LIMIT ?`,
        ).bind(locker.id, after.at, after.id, limit).all<{ id: string; created_at: number }>();
        const notes = found.results ?? [];
        if (!notes.length) { through = true; break; }
        after = { at: notes[notes.length - 1].created_at, id: notes[notes.length - 1].id };
        const landed = await trashOldNotes(env, locker, notes.map(n => n.id), await config());
        gone.push(...landed);
        // Notes tried, not notes gone: a run in which none may go any more ends too.
        notesLeft -= notes.length;
        rows += landed.length * ROWS_PER_NOTE;
        if (notes.length < limit) { through = true; break; }
        // Some stay (too large for the trash with their links, for one). After each batch, because a run can end anywhere.
        if (landed.length < notes.length) await savePlace(env, locker.id, place = after);
      }
      if (through && place) await savePlace(env, locker.id, null);
    } finally {
      // Once for the locker, because each call may take 30 requests. What does not fit is queued. If the run ends before this,
      // the trash still lists them.
      await deleteOrQueueEntryVectors(env, gone);
    }
  }
  return rows;
}

/** One batch. Returns the notes that went, with their vectors. Whether each note may still go is asked again by the write: somebody may have changed it, or the setting, since. */
async function trashOldNotes(env: Env, locker: RetentionLocker, ids: string[], cfg: Readonly<Config>): Promise<OwnedVectors[]> {
  const rows = await readTrashCandidates(env, ids);
  // shortcut: a note too large for the trash with its links stays, because it could not come back whole. Tell the owner about those when somebody has one.
  const plan = { ...planTrash(rows), tier2: [], tier3: [] };
  const going = rows.filter(r => plan.tier1.includes(r.id) && r.workspace_id === locker.id);
  if (!going.length) return [];
  const now = Date.now();
  const change = { actorId: "", channel: "system:retention" as const };
  const workspacePairs = going.map(r => ({ id: r.id, workspaceId: locker.id }));
  // scope-exempt: by-id: x is a note of this batch, and only whether it reached the trash is asked
  const hook = retractionHook(env, workspacePairs, () => `EXISTS (SELECT 1 FROM entries_trash xt WHERE xt.id = x.id AND xt.reason = 'retention' AND xt.deleted_at = ${now})`, change, cfg, now);
  // The notes of this batch that reached the trash.
  const landedSql = `t.reason = 'retention' AND t.deleted_at = ?1 AND t.id IN (SELECT value FROM json_each(?2))`;
  const ofLanded = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(now, JSON.stringify(plan.tier1), ...more);
  const results = await env.DB.batch<{ id: string }>([
    ...trashManyStatements(env, plan, {
      reason: "retention", change, now, hook: hook.statements, workspacePairs,
      onlyIf: p => `${standsSql(p, locker.days, now)} AND ${oldNoteSql(now - locker.days * DAY_MS, now)}`,
    }),
    // What went is on record with the notes, wherever the run ends.
    trashedEventsStatement(env, plan.tier1, "retention", now, { days: locker.days }),
    // scope-exempt: by-id: how many notes of this batch
    ofLanded(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
      SELECT lower(hex(randomblob(16))), '', '', ?3, 'retention_applied', json_object('teamId', ?3, 'count', COUNT(*)), ?1 FROM entries_trash t WHERE ${landedSql} GROUP BY t.reason`, locker.id),
    // scope-exempt: by-id: which notes of this batch
    ofLanded(`SELECT t.id FROM entries_trash t WHERE ${landedSql}`),
  ]);
  await auditValidity(env, change, hook.read(results, trashHookOffset(plan)));
  const landed = new Set((results[results.length - 1].results ?? []).map(r => r.id));
  return going.filter(r => landed.has(r.id)).map(r => ({ entryId: r.id, vectorIds: vectorIdsOf(r.vector_ids) }));
}
