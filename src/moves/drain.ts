import type { Env } from "../env";
import type { Config } from "../config";
import { INTEGRATION_PROVIDERS, loadIntegration } from "../integrations";
import { narrowMirrorTeam, updateIntegration } from "../integrations/framework";
import { changedRows } from "../lib/team-admin";
import { EDGE_ROW_COLUMNS, restoreColumnsSql } from "../memory/entry-columns";
import { EFFECTIVE_FROM } from "../memory/validity";
import { buildDerivedSnapshot, type Params } from "../memory/versions";
import { planTrash, readTrashCandidates, trashManyStatements } from "../memory/trash";
import { edgeEndpointsReadableSql } from "../graph/edges";
import { keptSkillSql } from "../hold/condition";
import { NOT_HELD_SQL, notHeldSqlFor } from "../quarantine/tags";
import { findSecret, writableLabel } from "../secrets/guard";
import { findSensitive } from "../secrets/sensitive";
import { SKILL_NAME_MAX_CHARS, skillHash } from "../skills/skill-md";
import { LEAVERS_ON_SQL } from "../leavers/kept";
import { claimed, MERGE_CHANNEL, OURS, UNDO_CHANNEL, type Claim } from "../teams/claim";
import { MAX_TEAMS_PER_PERSON, MIRRORED_SOURCES } from "../constants";
import { leavingTurnsPersonalSql, teamOwnerSql } from "../lib/team-admin";
import { onVisitSql } from "../lib/owner-visits";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { visitNotice } from "../people/lockers";
import { certainSql, heldByGroupSql, settleStatements } from "../scim/settle";

/**
 * What merging a locker into another, and undoing that, do besides moving notes. The notes themselves are moved by the one
 * drain there is, drainTeamDeletion (src/teams/delete.ts), which calls these.
 */

/** An edit that waits for approval has to follow its note: while the note is on its way the request is kept under this, or the note's move would close it. */
export const PARKED = "moving:";
/** What a merge remembers (locker_moves.detail). ?2 is the claim's nonce, for an undo ?3 is the merge's. */
export const remembered = (key: string, id = "?2") => `(SELECT value FROM json_each((SELECT detail FROM locker_moves WHERE id = ${id}), '$.${key}'))`;
/** The same as rows of a table. */
export const rememberedRows = (key: string, id = "?2") => `FROM json_each((SELECT detail FROM locker_moves WHERE id = ${id}), '$.${key}')`;

/** SQL: the scheduled backup is set to take this locker. */
export const inBackupSql = (team: string) => `EXISTS (SELECT 1 FROM json_each(backup_storage.team_ids) WHERE value = ${team})`;
/** The scheduled backup takes these lockers from now on. A run under way starts again an hour later, because its place was one among other notes. ?4 is now. */
export const backupOfSql = (lockers: string) =>
  `UPDATE backup_storage SET team_ids = (SELECT json_group_array(value) FROM (${lockers})),
          next_at = CASE WHEN run_id = '' THEN next_at ELSE ?4 + 3600000 END, lease_until = NULL, run_id = '', parts = '[]', deaths = 0`;

/** The other merges into locker `to` whose own locker was in the backup, not undone. ?3 is the one this is about. */
const othersInBackup = (to: string) => `FROM locker_moves m WHERE m.to_id = ${to} AND m.id <> ?3 AND m.state <> 'undone' AND json_extract(m.detail, '$.backup') IS NOT NULL`;

// ── Notes with the same text in both ──

const tagsOf = (e: string) => `CASE WHEN json_valid(${e}.tags) THEN ${e}.tags ELSE '[]' END`;
const statesOf = (e: string) =>
  `(SELECT group_concat(value) FROM (SELECT value FROM json_each(${tagsOf(e)})
     WHERE value LIKE 'status:%' OR value LIKE 'standing:%' ORDER BY value))`;
/** What the app marks a note with to say how it was made or sorted. Any other tag was given by a person or a project, or may have been. */
const MADE_BY_APP = [...["kind:", "volatility:", "stale:"].map((p) => `t.value LIKE '${p}%'`),
  `t.value IN ('auto-pattern', 'auto-insight', 'synthesized', 'rolled-up', 'duplicate-candidate', 'contradiction-resolved', 'user-edited', 'retracted-source')`].join(" OR ");
/** It never said anything else, so what it said on any day since it began is known without its history. The versions of an edited text differ from it, or in length. */
const ONE_TEXT = (e: string) =>
  // scope-exempt: by-id: whether one note of the two lockers was ever another text, no content
  `NOT EXISTS (SELECT 1 FROM entry_versions h WHERE h.entry_id = ${e}.id AND (h.content IS NOT NULL OR h.prior_length <> length(${e}.content)))`;
const replacedSome = (e: string) =>
  // scope-exempt: by-id: whether one note of the two lockers replaced another
  `EXISTS (SELECT 1 FROM edges s WHERE s.source_id = ${e}.id AND s.type = 'supersedes')`;
/**
 * Nothing is lost when only `b` stays: it has every tag somebody gave `a`, its project too, and its date. Two notes hardly ever
 * begin at the same moment, so that is no reason to keep both: the one that stays takes over the earlier start (twinStatements).
 * That needs notes that always said this, and the later one may have replaced nothing, because what it replaced ended when it began.
 * A retired note loses its day whatever is taken over, because a search as of a past day finds it by when it was saved (asOfPredicateSql).
 */
const losesNothingSql = (a: string, b: string) =>
  `(${a}.when_at IS NULL OR ${a}.when_at IS ${b}.when_at) AND instr(${a}.content, char(0)) = 0 AND ${ONE_TEXT(a)} AND ${ONE_TEXT(b)}
     AND NOT (${EFFECTIVE_FROM(a)} > ${EFFECTIVE_FROM(b)} AND ${replacedSome(a)}) AND NOT (${EFFECTIVE_FROM(b)} > ${EFFECTIVE_FROM(a)} AND ${replacedSome(b)})
     AND NOT EXISTS (SELECT 1 FROM json_each(${tagsOf(a)}) t WHERE t.value = 'status:deprecated'
       OR (NOT (${MADE_BY_APP}) AND t.value NOT IN (SELECT value FROM json_each(${tagsOf(b)}) WHERE value IS NOT NULL)))`;
/** Exactly the same text, neither is held for a look or says something the other does not (replaced, a draft, always read, out of date), and nothing is lost without `a`. */
export const sameNoteSql = (a: string, b: string) =>
  `${a}.content = ${b}.content AND ${a}.valid_until IS ${b}.valid_until AND ${statesOf(a)} IS ${statesOf(b)} AND ${losesNothingSql(a, b)}
     AND ${notHeldSqlFor(a)} AND ${notHeldSqlFor(b)}`;

/** Not a note that a connected app keeps up to date: the app would change or remove it, and the other one is somebody's own. */
const OWN_TEXT = `source NOT IN (${[...MIRRORED_SOURCES].map((s) => `'${s}'`).join(", ")}) AND ${NOT_HELD_SQL}`;

/**
 * Notes of locker `a` that `b` has too, as rows of d (in a) and k (in b, the one that stays). Sorted and grouped, never one
 * against the other, however many are alike: whole texts are compared only where length and first characters are in both.
 * shortcut: one note of b stands for all that are alike there. If it lacks a tag that another has, both stay; look at each when that is seen.
 */
export const twinsSql = (a: string, b: string) =>
  // scope-exempt: locker merge: matches the notes of two lockers the person merging manages, returns ids only
  // validity: any: a note is the same note whatever its dates, which have to be the same too
  `WITH both AS MATERIALIZED (SELECT id, workspace_id AS ws, length(content) AS n, substr(content, 1, 64) AS head FROM entries WHERE workspace_id IN (${a}, ${b}) AND ${OWN_TEXT})
   SELECT d, k FROM (
     SELECT e.id AS d, c.ws, MIN(CASE WHEN c.ws = ${b} THEN e.id END) OVER (PARTITION BY e.content, e.valid_until, ${statesOf("e")}) AS k
       FROM both c JOIN entries e ON e.id = c.id
      WHERE (c.n, c.head) IN (SELECT n, head FROM both WHERE ws = ${a}) AND (c.n, c.head) IN (SELECT n, head FROM both WHERE ws = ${b}))
    WHERE ws = ${a} AND EXISTS (SELECT 1 FROM entries x JOIN entries y ON y.id = k WHERE x.id = d AND ${losesNothingSql("x", "y")})`;

/** Of these notes, the ones with a twin in the other locker now, that fit in the trash. */
export async function twinsAmong(env: Env, claim: Claim, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const { results } = await env.DB.prepare(
    // scope-exempt: by-id: notes this merge is moving, and the ones of the locker they go to
    // validity: any: sameNoteSql compares the dates
    `SELECT t.entry_id AS d, t.kept_id AS k FROM locker_move_twins t JOIN entries d ON d.id = t.entry_id JOIN entries k ON k.id = t.kept_id AND k.workspace_id = ?3
      WHERE t.move_id = ?1 AND t.entry_id IN (SELECT value FROM json_each(?2)) AND ${sameNoteSql("d", "k")}`,
  ).bind(claim.nonce, JSON.stringify(ids), claim.target).all<{ d: string; k: string }>();
  const twins = new Map((results ?? []).map((r) => [r.d, r.k]));
  if (!twins.size) return twins;
  const fits = new Set(planTrash(await readTrashCandidates(env, [...twins.keys()])).tier1);
  return new Map([...twins].filter(([d]) => fits.has(d)));
}

/**
 * After note `d` came into the locker in the same batch: its links go to `kept`, its start too when it is the earlier one, so a
 * search as of a day in between still finds the note, and it goes to the trash, marked as merged. What an undo needs is in that event.
 * Nothing happens when either of them changed meanwhile. The last statement is the one that takes it out of the notes.
 */
export function twinStatements(env: Env, from: string, claim: Claim, d: string, kept: string): D1PreparedStatement[] {
  const now = Date.now();
  // scope-exempt: by-id: the two notes this batch is about
  // validity: any: sameNoteSql compares the dates
  const same = (dup: string, k: string, ws: string) => `EXISTS (SELECT 1 FROM entries k JOIN entries d ON d.id = ${dup} WHERE k.id = ${k} AND k.workspace_id = ${ws} AND d.workspace_id = ${ws} AND ${sameNoteSql("d", "k")})`;
  const change = { actorId: claim.by, channel: MERGE_CHANNEL } as const;
  const trash = trashManyStatements(env, { tier1: [d], tier2: [], tier3: [] }, {
    reason: "merged", change, now, workspacePairs: [{ id: d, workspaceId: claim.target }],
    onlyIf: (p) => same(p.add(d), p.add(kept), p.add(claim.target)),
  });
  // scope-exempt: by-id: the note that goes, read in the batch that takes it out
  // validity: any: its start is what is read
  const began = (dup: string) => `(SELECT ${EFFECTIVE_FROM("b")} FROM entries b WHERE b.id = ${dup})`;
  const earlier = (p: Params) => {
    const [dup, k] = [p.add(d), p.add(kept)];
    return `WHERE e.id = ${k} AND ${began(dup)} < ${EFFECTIVE_FROM("e")} AND ${same(dup, k, p.add(claim.target))}`;
  };
  const before = buildDerivedSnapshot({ reason: "validity", change, now, meta: () => `'{"cause":"explicit"}'`, where: earlier });
  return [
    env.DB.prepare(
      // validity: any: sameNoteSql compares the dates
      // scope-exempt: by-id: the two notes this batch is about
      `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at)
       SELECT ?4, ?1, ?5, 'deleted', json_patch(json_object('reason', 'merged', 'trash', json('true'), 'channel', ?6, 'mergedInto', ?2),
                CASE WHEN ${began("?1")} < ${EFFECTIVE_FROM("e")} THEN json_object('began', ${began("?1")}, 'beganWas', e.valid_from) ELSE '{}' END), ?7
         FROM entries e WHERE e.id = ?2 AND ${same("?1", "?2", "?3")}`,
    ).bind(d, kept, claim.target, crypto.randomUUID(), claim.by, MERGE_CHANNEL, now),
    env.DB.prepare(before.sql).bind(...before.bindings),
    // versioning: snapshot
    env.DB.prepare(`UPDATE entries AS e SET valid_from = ${began("?1")} WHERE e.id = ?2 AND ${began("?1")} < ${EFFECTIVE_FROM("e")} AND ${same("?1", "?2", "?3")}`).bind(d, kept, claim.target),
    env.DB.prepare(
      // scope-exempt: by-id: the links of one note, given to the note with the same text
      `INSERT OR IGNORE INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id)
       SELECT 'm:' || g.id, g.source_to, g.target_to, g.type, g.weight, g.provenance, g.metadata, g.created_at, ?4, ?3
         FROM (SELECT *, CASE source_id WHEN ?1 THEN ?2 ELSE source_id END AS source_to, CASE target_id WHEN ?1 THEN ?2 ELSE target_id END AS target_to
                 FROM edges WHERE source_id = ?1 OR target_id = ?1) g
        WHERE g.source_to <> g.target_to AND ${edgeEndpointsReadableSql("g.source_to", "g.target_to", "json_array(?3, ?5)")} AND ${same("?1", "?2", "?3")}`,
    ).bind(d, kept, claim.target, now, from),
    ...trash,
  ];
}

/** An undo brings such a note back out of the trash once its row is back in locker `team`: with its own links, and those it gave away taken back. Found by words at once; the nightly run indexes it for search by meaning. */
export function twinReturns(env: Env, claim: Claim, team: string, id: string, nonce: string): D1PreparedStatement[] {
  const { names, exprs } = restoreColumnsSql("t");
  const edge = EDGE_ROW_COLUMNS.map((c) => `json_extract(j.value, '$.${c}')`).join(", ");
  // scope-exempt: by-id: the trash row of one note this undo just put back in its locker
  const row = `FROM entries_trash t WHERE t.id = ?1 AND t.workspace_id = ?2 AND t.nonce = ?3`;
  /** What the note that stayed took over from this one, if it still begins there. */
  const given = (key: string, dup: string) => `(SELECT json_extract(x.payload, '$.${key}') FROM entry_events x WHERE x.entry_id = ${dup} AND x.event = 'deleted' ORDER BY x.rowid DESC LIMIT 1)`;
  // shortcut: when a locker that was merged into this one later is still merged, the earliest start stays, for good: its notes may
  // have begun in between. Undone from the last merge to the first, every note has its own again. Work it out from all of them if that is seen.
  // scope-exempt: by-id: the note that the one put back was merged into, by the merge's own event
  const took = (dup: string, ws: string, tr: string, n: string, at: string) =>
    `e.id = ${given("mergedInto", dup)} AND e.workspace_id = ${ws} AND e.valid_from = ${given("began", dup)} AND EXISTS (SELECT 1 FROM entries_trash t WHERE t.id = ${dup} AND t.workspace_id = ${tr} AND t.nonce = ${n})
       AND NOT EXISTS (SELECT 1 FROM locker_moves o WHERE o.to_id = ${ws} AND o.leaver = '' AND o.state <> 'undone' AND o.moved_at > ${at})`;
  const before = buildDerivedSnapshot({ reason: "validity", change: { actorId: claim.by, channel: UNDO_CHANNEL }, now: Date.now(), meta: () => `'{"cause":"explicit"}'`,
    where: (p) => `WHERE ${took(p.add(id), p.add(claim.target), p.add(team), p.add(nonce), p.add(claim.movedAt))}` });
  const links = `FROM entries_trash t, json_each(CASE WHEN json_valid(t.edges_json) THEN t.edges_json ELSE '[]' END) j WHERE t.id = ?1 AND t.workspace_id = ?2 AND t.nonce = ?3`;
  return [
    env.DB.prepare(before.sql).bind(...before.bindings),
    // versioning: snapshot
    env.DB.prepare(`UPDATE entries AS e SET valid_from = ${given("beganWas", "?1")} WHERE ${took("?1", "?2", "?3", "?4", "?5")}`).bind(id, claim.target, team, nonce, claim.movedAt),
    // scope-exempt: by-id: links that the merge made for this note
    // hold: not asked: copies of the links that come back with it in this batch
    env.DB.prepare(`DELETE FROM edges WHERE id IN (SELECT 'm:' || json_extract(j.value, '$.id') ${links})`).bind(id, team, nonce),
    // versioning: exempt: comes back from the trash as it was
    env.DB.prepare(`INSERT INTO entries (id, ${names}, content, vector_ids) SELECT t.id, ${exprs}, t.content, '[]' ${row}`).bind(id, team, nonce),
    env.DB.prepare(
      // scope-exempt: by-id: the note's own links, where both ends exist
      `INSERT OR IGNORE INTO edges (${EDGE_ROW_COLUMNS.join(", ")}) SELECT ${edge} ${links}
          AND ${edgeEndpointsReadableSql("json_extract(j.value, '$.source_id')", "json_extract(j.value, '$.target_id')", "json_array(?2, ?4)")}`,
    ).bind(id, team, nonce, claim.target),
    env.DB.prepare(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) SELECT ?4, t.id, ?5, 'restored', json_object('channel', ?6), ?7 ${row}`)
      .bind(id, team, nonce, crypto.randomUUID(), claim.by, UNDO_CHANNEL, Date.now()),
    // scope-exempt: by-id: the trash row the statements above brought back
    // hold: not asked: the note is live again, and the claim waits for a hold on either locker
    env.DB.prepare(`DELETE FROM entries_trash WHERE id = ?1 AND workspace_id = ?2 AND nonce = ?3`).bind(id, team, nonce),
  ];
}

// ── History ──

interface VersionRow { k: number; next: number | null; entry_id: string; ws: string; seq: number; content: string | null; prior_length: number | null; prior_length_utf16: number | null; tags: string; state: string | null }
/** One note's history as far as it has been read, newest first: ID, the newest version there was, the last one read (0: no more to read), and the newest that holds a key (-1: none). */
export type Checked = [id: string, upTo: number, last: number, above: number];

/**
 * Reads the history of these notes for a merge, up to `bytes` of it and at least one version, and looks for keys (and card
 * numbers, where those are refused). `part` is how far an earlier call came with one of them. `done`: how many of the notes,
 * from the first, need no more reading. A history can be larger than one answer of D1, or a Worker's memory, may be.
 */
export async function readHistory(env: Env, from: string, part: Checked | undefined, notes: { id: string; content?: string }[], cfg: Readonly<Config>, blocked: boolean, bytes: number): Promise<{ checked: Checked[]; done: number }> {
  if (!notes.length) return { checked: [], done: 0 };
  const old = notes.some((n) => n.id === part?.[0]) ? part : undefined;
  const [page, base] = await env.DB.batch([
    env.DB.prepare(
      // scope-exempt: by-id: history of the notes this merge is moving, checked for keys before anybody new can read it. What
      // was written while a note was in another locker only helps to put the older texts together: it stays where it is.
      `WITH n AS (SELECT key AS k, json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS below FROM json_each(?2)),
         v AS (SELECT n.k, h.id, h.seq, LEAD(n.k) OVER (ORDER BY n.k, h.seq DESC) AS next,
                      SUM(COALESCE(octet_length(h.content), 0) + octet_length(h.tags) + octet_length(h.state)) OVER (ORDER BY n.k, h.seq DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS before
                 FROM n JOIN entry_versions h ON h.entry_id = n.id AND h.seq < n.below
                  AND h.seq >= (SELECT MIN(o.seq) FROM entry_versions o WHERE o.entry_id = n.id AND o.workspace_id = ?1))
       SELECT v.k, v.next, h.entry_id, h.workspace_id AS ws, h.seq, h.content, h.prior_length, h.prior_length_utf16, h.tags, h.state
         FROM v JOIN entry_versions h ON h.id = v.id WHERE COALESCE(v.before, 0) < ?3 ORDER BY v.k, v.seq DESC`,
    ).bind(from, JSON.stringify(notes.map((n) => [n.id, n.id === old?.[0] ? old[2] : Number.MAX_SAFE_INTEGER])), bytes),
    // scope-exempt: by-id: the text that the next older version of that note may be the beginning of
    env.DB.prepare(`SELECT content FROM entry_versions WHERE entry_id = ?1 AND seq >= ?2 AND content IS NOT NULL ORDER BY seq LIMIT 1`).bind(old?.[0] ?? "", old?.[2] ?? 0),
  ]);
  const rows = (page.results ?? []) as unknown as VersionRow[];
  const checked = new Map<string, Checked>(old && [[old[0], [...old]]]);
  let newer = "";
  let k = -1;
  for (const v of rows) {
    const c = checked.get(v.entry_id) ?? [v.entry_id, v.seq, 0, -1];
    checked.set(v.entry_id, c);
    if (v.k !== k) newer = (v.entry_id === old?.[0] ? (base.results?.[0] as { content: string } | undefined)?.content : undefined) ?? notes[v.k].content ?? "";
    k = v.k;
    c[2] = v.seq;
    if (c[3] >= 0) continue;
    // Without a full copy it is the beginning of the next newer text (src/memory/versions.ts).
    newer = v.content ?? (v.prior_length_utf16 !== null ? newer.slice(0, v.prior_length_utf16) : [...newer].slice(0, v.prior_length ?? 0).join(""));
    if (v.ws !== from) continue;
    let tags: unknown = [];
    let label: string | null = null;
    try { tags = JSON.parse(v.tags); label = JSON.parse(v.state ?? "{}").when_label ?? null; } catch { /* checked on the text alone */ }
    if (findSecret(cfg, newer, tags) || writableLabel(cfg, label) !== label || (blocked && findSensitive(newer, tags, label))) c[3] = v.seq;
  }
  const last = rows[rows.length - 1];
  const more = last && last.next === last.k && checked.get(last.entry_id)![3] < 0;
  for (const c of checked.values()) if (!more || c[0] !== last.entry_id) c[2] = 0;
  return { checked: [...checked.values()], done: more ? last.k : !last || last.next === null ? notes.length : Math.max(last.next, last.k + 1) };
}

/** Notes how far that came with the one note whose history is too much for a call, for the next call to go on from there. */
export const historyRead = (env: Env, team: string, claim: Claim, part: Checked) =>
  env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.hist', json(?3)) WHERE id = ?1 AND ${OURS}`).bind(team, claim.nonce, JSON.stringify(part)).run();

/**
 * The history of these notes comes with them, so everybody who reads the note can read it. Except from the newest version
 * that holds a key (or a card number, where those are refused) back: that stays stamped with the old locker, which nobody
 * reads, and goes with it. A version written since it was read stays behind too.
 */
export const historyFollows = (env: Env, from: string, to: string, checked: Checked[]) => env.DB.prepare(
  // scope-exempt: by-id: history of the notes this batch moved, once they are where they were sent
  // hold: not asked: it stays with its note, whose own move has asked
  // validity: any: history follows its note, whatever its dates
  `UPDATE entry_versions SET workspace_id = ?2 WHERE workspace_id = ?1
      AND EXISTS (SELECT 1 FROM json_each(?3) j WHERE json_extract(j.value, '$[0]') = entry_versions.entry_id AND entry_versions.seq > json_extract(j.value, '$[3]') AND entry_versions.seq <= json_extract(j.value, '$[1]'))
      AND entry_id IN (SELECT json_extract(value, '$[0]') FROM json_each(?3))
      AND (EXISTS (SELECT 1 FROM entries e WHERE e.id = entry_id AND e.workspace_id = ?2) OR EXISTS (SELECT 1 FROM entries_trash t WHERE t.id = entry_id AND t.workspace_id = ?2))`,
).bind(from, to, JSON.stringify(checked));

/** An undo takes the history back with the note, but not that of a time before the merge when it was in the other locker already. */
export const historyReturns = (env: Env, claim: Claim, team: string, ids: string[]) => env.DB.prepare(
  // scope-exempt: by-id: history of the notes this batch put back, once they are back
  // hold: not asked: it stays with its note, whose own move has asked
  // validity: any: history follows its note, whatever its dates
  `UPDATE entry_versions SET workspace_id = ?1 WHERE workspace_id = ?2 AND entry_id IN (SELECT value FROM json_each(?3))
      AND (EXISTS (SELECT 1 FROM entries e WHERE e.id = entry_id AND e.workspace_id = ?1) OR EXISTS (SELECT 1 FROM entries_trash t WHERE t.id = entry_id AND t.workspace_id = ?1))
      AND created_at >= COALESCE((SELECT MAX(x.created_at) FROM entry_events x WHERE x.entry_id = entry_versions.entry_id AND x.event IN ('shared', 'unshared')
                                    AND x.created_at < ?4 AND json_extract(x.payload, '$.fromWorkspaceId') = ?2), 0)`,
).bind(team, claim.target, JSON.stringify(ids), claim.movedAt);

// ── What an undo takes back ──

/** The moves of a merge, as SQL. ?1 is the locker that was merged, ?2 the one it went into, ?3 who merged, ?4 when. */
const MOVES =
  // scope-exempt: locker merge: what one merge moved, by its own events, for the two statements below
  // validity: any: every note that was moved counts, whatever its dates
  `FROM entry_events x LEFT JOIN entries e ON e.id = x.entry_id LEFT JOIN entries_trash t ON t.id = x.entry_id AND e.id IS NULL
  WHERE x.actor_id = ?3 AND x.created_at >= ?4 AND x.event IN ('shared', 'unshared')
    AND json_extract(x.payload, '$.channel') = '${MERGE_CHANNEL}' AND json_extract(x.payload, '$.fromWorkspaceId') = ?1`;
/** Still there, live or in the trash, and moved nowhere since. The rowid tells before from after within a millisecond. */
const STILL_THERE = `json_extract(x.payload, '$.workspaceId') = ?2 AND COALESCE(e.workspace_id, t.workspace_id) = ?2
  AND NOT EXISTS (SELECT 1 FROM entry_events y WHERE y.entry_id = x.entry_id AND y.rowid > x.rowid
        AND (y.event IN ('shared', 'unshared', 'purged') OR (y.event = 'deleted' AND json_extract(y.payload, '$.trash') = 0)))`;

export interface Returning { back: number; with_authors: number; gone: number; moved_on: number }
/** What an undo would do with the notes: put back, with their author since the merge (they held a key), deleted for good since, moved elsewhere since. One pass over what the merge moved. */
export async function whatReturns(env: Env, from: string, to: string, by: string, at: number): Promise<Returning> {
  const row = await env.DB.prepare(
    // scope-exempt: locker merge: counts of what one merge moved, no content
    // validity: any: every note that was moved counts, whatever its dates
    `SELECT COUNT(CASE WHEN back THEN 1 END) AS back, COUNT(CASE WHEN home THEN 1 END) AS with_authors,
            COUNT(CASE WHEN NOT back AND NOT home AND gone THEN 1 END) AS gone, COUNT(CASE WHEN NOT back AND NOT home AND NOT gone THEN 1 END) AS moved_on
       FROM (SELECT (${STILL_THERE}) IS 1 AS back, json_extract(x.payload, '$.workspaceId') <> ?2 AS home, e.id IS NULL AND t.id IS NULL AS gone ${MOVES})`,
  ).bind(from, to, by, at).first<Returning>();
  return { back: row?.back ?? 0, with_authors: row?.with_authors ?? 0, gone: row?.gone ?? 0, moved_on: row?.moved_on ?? 0 };
}

export interface ReturnRow {
  at: number; ev: number; id: string; live: number; actor_id: string; home: null; vector_ids?: string; tags?: string | null; content?: string; source?: string | null; when_label?: string | null; reason: string | null; nonce: string | null;
}
/** The next notes to put back, the last to move first, so that links between two notes that were both doubled find both ends again. */
export async function toReturn(env: Env, team: string, claim: Claim, limit: number): Promise<ReturnRow[]> {
  const [at, ev] = claim.pos ?? [Number.MAX_SAFE_INTEGER, 0];
  const { results } = await env.DB.prepare(
    // scope-exempt: locker merge: the notes one merge moved and that are still where it put them
    // validity: any: every note that was moved goes back, whatever its dates
    `SELECT x.created_at AS at, x.rowid AS ev, x.entry_id AS id, e.id IS NOT NULL AS live, COALESCE(e.actor_id, t.actor_id) AS actor_id, NULL AS home, e.vector_ids, COALESCE(e.tags, CASE WHEN json_valid(t.row_json) THEN json_extract(t.row_json, '$.tags') END) AS tags,
            CASE WHEN t.deleted_at >= ?4 THEN t.reason END AS reason, t.nonce
       ${MOVES} AND x.created_at <= ?5 AND (x.created_at < ?5 OR (x.created_at = ?5 AND x.rowid < ?6)) AND ${STILL_THERE}
      ORDER BY x.created_at DESC, x.rowid DESC LIMIT ?7`,
  ).bind(team, claim.target, claim.movedBy, claim.movedAt, at, ev, limit).all<ReturnRow>();
  return results ?? [];
}

// ── Requests that wait for approval ──

/** Requests a merge took along go on to locker `to`; an edit is parked until its note is there. For a merge and its undo. */
export const moveRequestsSql = (from: string, to: string, ids: string) =>
  `UPDATE share_requests SET team_id = ${to}, entry_id = CASE WHEN kind = 'edit' AND substr(entry_id, 1, ${PARKED.length}) <> '${PARKED}' THEN '${PARKED}' || entry_id ELSE entry_id END
    WHERE status = 'pending' AND team_id = ${from} AND id IN ${ids}`;

/** Edits wait for their note again once it has arrived. */
export const unparkEdits = (env: Env, to: string, ids: string[]) => env.DB.prepare(
  // scope-exempt: by-id: requests about notes this batch moved
  // validity: any: a request follows its note, whatever its dates
  `UPDATE share_requests SET entry_id = substr(entry_id, ${PARKED.length + 1})
    WHERE status = 'pending' AND entry_id IN (SELECT '${PARKED}' || e.id FROM json_each(?2) j CROSS JOIN entries e ON e.id = j.value WHERE e.workspace_id = ?1)`,
).bind(to, JSON.stringify(ids));

/** Edits whose note did not arrive: it went to its author, or to the trash. */
const closeParked = (env: Env, team: string, nonce: string, move: string) => env.DB.prepare(
  `UPDATE share_requests SET content = '', tag_changes = NULL, base_hash = '', decided_at = ?4, status = 'closed'
    WHERE status = 'pending' AND substr(entry_id, 1, ${PARKED.length}) = '${PARKED}' AND id IN ${remembered("requests", "?3")} AND ${OURS}`,
).bind(team, nonce, move, Date.now());

// ── Skills and connected apps ──

/** Renamed skills in one call: each is a read and a batch. */
const RENAMES_PER_CALL = 5;

const freeName = (name: string, taken: Set<string>): string => {
  for (let n = 2; ; n++) {
    const end = `-${n}`;
    const next = name.slice(0, SKILL_NAME_MAX_CHARS - end.length).replace(/-+$/, "") + end;
    if (!taken.has(next)) return next;
  }
};
/** New names for skills whose name the other locker has. Used by the preview too, so it says the same. */
export async function skillRenames(env: Env, from: string, to: string): Promise<{ id: string; from: string; to: string }[]> {
  const { results } = await env.DB.prepare(`SELECT id, workspace_id, name FROM skills WHERE workspace_id IN (?1, ?2) ORDER BY name, id`).bind(from, to)
    .all<{ id: string; workspace_id: string; name: string }>();
  const rows = results ?? [];
  const theirs = new Set(rows.filter((r) => r.workspace_id === to).map((r) => r.name));
  const taken = new Set(rows.map((r) => r.name));
  return rows.filter((r) => r.workspace_id === from && theirs.has(r.name)).map((r) => {
    const name = freeName(r.name, taken);
    taken.add(name);
    return { id: r.id, from: r.name, to: name };
  });
}

/** Gives a skill another name, with every version's hash, which covers the name (src/skills/skill-md.ts). */
async function renameStatements(env: Env, team: string, nonce: string, skill: { id: string; to: string; into: string; asks: string }): Promise<D1PreparedStatement[]> {
  const { results } = await env.DB.prepare(`SELECT number, description, text FROM skill_versions WHERE skill_id = ?`).bind(skill.id)
    .all<{ number: number; description: string; text: string }>();
  const hashes = await Promise.all((results ?? []).map(async (v) => [v.number, await skillHash({ name: skill.to, description: v.description, text: v.text })]));
  return [
    env.DB.prepare(`UPDATE skills SET name = ?4, workspace_id = ?5 WHERE id = ?3 AND ${skill.asks} AND ${OURS}`).bind(team, nonce, skill.id, skill.to, skill.into),
    env.DB.prepare(
      `UPDATE skill_versions SET hash = (SELECT json_extract(j.value, '$[1]') FROM json_each(?4) j WHERE json_extract(j.value, '$[0]') = number)
        WHERE skill_id = ?3 AND number IN (SELECT json_extract(value, '$[0]') FROM json_each(?4)) AND EXISTS (SELECT 1 FROM skills s WHERE s.id = ?3 AND s.name = ?5) AND ${OURS}`,
    ).bind(team, nonce, skill.id, JSON.stringify(hashes), skill.to),
  ];
}

const noted = (env: Env, team: string, nonce: string, move: string, detail: Record<string, unknown>) => env.DB.prepare(
  `UPDATE locker_moves SET detail = json_patch(detail, ?4) WHERE id = ?3 AND ${OURS}`,
).bind(team, nonce, move, JSON.stringify(detail));

/**
 * Skills and connected apps, before the first note, so neither waits for 50,000 of them. Returns false when more is left for
 * the next call. Every step can be done twice.
 */
export async function bringAlong(env: Env, team: string, claim: Claim): Promise<boolean> {
  const undo = claim.as === "undo";
  const move = undo ? claim.move! : claim.nonce;
  // An undo asks about the two lockers only (OURS): a hold on a person covers the skill in either.
  const asks = undo ? "1" : `NOT ${keptSkillSql("skills")}`;
  const [from, to] = undo ? [claim.target, team] : [team, claim.target];
  const row = await env.DB.prepare(`SELECT detail FROM locker_moves WHERE id = ?`).bind(move).first<{ detail: string }>();
  const detail = JSON.parse(row?.detail ?? "{}") as { renamed?: Record<string, { from: string; to: string }>; apps?: Record<string, 1> };

  let renames: { id: string; from: string; to: string }[];
  if (undo) {
    const { results } = await env.DB.prepare(`SELECT id, name FROM skills WHERE workspace_id = ?1 AND id IN (SELECT value FROM json_each(?2))`)
      .bind(from, JSON.stringify(Object.keys(detail.renamed ?? {}))).all<{ id: string; name: string }>();
    renames = (results ?? []).filter((s) => s.name === detail.renamed![s.id].to).map((s) => ({ id: s.id, from: s.name, to: detail.renamed![s.id].from }));
  } else renames = await skillRenames(env, from, to);
  for (const r of renames.slice(0, RENAMES_PER_CALL)) {
    await env.DB.batch([
      ...(undo ? [] : [noted(env, team, claim.nonce, move, { renamed: { [r.id]: { from: r.from, to: r.to } } })]),
      ...(await renameStatements(env, team, claim.nonce, { id: r.id, to: r.to, into: to, asks })),
    ]);
  }
  if (renames.length > RENAMES_PER_CALL) return false;

  const providers = Object.values(INTEGRATION_PROVIDERS);
  const records = await Promise.all(providers.map((p) => loadIntegration(env, p.id)));
  const apps = providers.filter((p, i) => narrowMirrorTeam(records[i]?.config) === from && (!undo || detail.apps?.[p.id]));
  // Noted before it is done: KV and D1 have no transaction, and an undo must know of an app that was changed just before a stop.
  if (apps.length && !undo) await noted(env, team, claim.nonce, move, { apps: Object.fromEntries(apps.map((p) => [p.id, 1])) }).run();
  for (const p of apps) {
    // The events first, and once for this claim: a call that is ended or fails in between comes back here.
    await env.DB.batch([{ workspaceId: from, fromTeam: from }, { workspaceId: to, toTeam: to }].map(({ workspaceId, ...sides }) => env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?1, ?2, '', ?3, 'integration_layer_changed', ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM admin_events e
         WHERE e.created_at >= ?6 AND e.event = 'integration_layer_changed' AND e.workspace_id = ?3 AND e.payload = ?4)`,
    ).bind(crypto.randomUUID(), claim.by, workspaceId, JSON.stringify({ provider: p.id, from: "company", to: "company", ...sides }), Date.now(), claim.at)));
    const written = await updateIntegration(env, p.id, (r) => { if (narrowMirrorTeam(r.config) === from) r.config = { ...r.config, mirrorTeamId: to }; });
    // Null for a connection that is gone, and for one that could not be written just now: that one still names this locker, so the next call tries again.
    if (!written && narrowMirrorTeam((await loadIntegration(env, p.id))?.config) === from) return false;
  }
  await env.DB.batch([
    env.DB.prepare(`UPDATE skills SET workspace_id = ?4 WHERE workspace_id = ?3${undo ? ` AND id IN ${remembered("skills", "?5")}` : ""} AND ${asks} AND ${OURS}`)
      .bind(team, claim.nonce, from, to, ...(undo ? [move] : [])),
    env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.along', 1) WHERE id = ?1${undo ? "" : " AND NOT EXISTS (SELECT 1 FROM skills WHERE workspace_id = ?1)"} AND ${OURS}`).bind(team, claim.nonce),
  ]);
  return true;
}

// ── The end of a merge, and of an undo ──

/** Groups the merge took off locker, that nobody has linked elsewhere and that account sync still keeps up to date. `move` is the merge's ID, as SQL. */
const groupsBack = (move: string) =>
  `g.workspace_id = '' AND g.id IN ${remembered("groups", move)} AND EXISTS (SELECT 1 FROM scim_token WHERE created_by = ${OWNER_ID_SQL})`;
const remembers = (key: string) => `json_extract(p.value, '$.${key}')`;
/**
 * Who comes back into the locker, as rows of `p` (what the merge remembers) and `u`. Whoever a group had put there only while
 * one of those groups comes back and has them now: the directory may have taken them out since. Nobody removed or suspended since.
 * `freed` as SQL over their lockers `c`: one they are about to leave.
 */
export const peopleBack = (move: string, freed = "0") =>
  `FROM json_each((SELECT detail FROM locker_moves WHERE id = ${move}), '$.people') p JOIN users u ON u.id = ${remembers("id")} AND (u.removed_at IS NULL OR u.removed_at = 0) AND (u.suspended = 0 OR ${remembers("off")} = 1) AND ${remembers("removed")} IS NULL
    WHERE (SELECT COUNT(*) FROM memberships c JOIN workspaces cw ON cw.id = c.workspace_id AND cw.kind = 'company' WHERE c.user_id = u.id AND NOT (${freed})) < ${MAX_TEAMS_PER_PERSON}
      AND (${remembers("group")} = 0 OR EXISTS (SELECT 1 FROM scim_group_members gm JOIN scim_groups g ON g.id = gm.group_id WHERE gm.user_id = u.id AND ${groupsBack(move)} AND ${certainSql("u.id")}))`;

/** Everything has moved: the locker stays, closed and empty, until the merge can no longer be undone. */
export async function rest(env: Env, team: string, claim: Claim): Promise<boolean> {
  const count = await whatReturns(env, team, claim.target, claim.by, claim.at);
  const [resting] = await env.DB.batch([
    env.DB.prepare(
      // scope-exempt: locker merge: whether anything is left in the merged locker, no content
      // validity: any: every note in the locker moves, whatever its dates
      `UPDATE workspaces SET deleting = json_set(deleting, '$.rest', 1) WHERE id = ?1 AND ${OURS}
          AND (${claimed("deleting", "leaver")} = 1 OR (NOT EXISTS (SELECT 1 FROM entries WHERE workspace_id = ?1) AND NOT EXISTS (SELECT 1 FROM entries_trash WHERE workspace_id = ?1)))`,
    ).bind(team, claim.nonce),
    env.DB.prepare(
      // scope-exempt: locker merge: how many notes stayed in a leaver's My Locker, no content
      // validity: any: a note that stayed counts, whatever its dates
      `UPDATE locker_moves SET state = 'moved', detail = json_set(detail, '$.stayed', (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1), '$.with_authors', ?3, '$.moved', ?4, '$.doubled',
               (SELECT COUNT(*) FROM locker_move_twins d JOIN entries_trash t ON t.id = d.entry_id AND t.reason = 'merged' WHERE d.move_id = ?2)) WHERE id = ?2 AND ${OURS}`)
      .bind(team, claim.nonce, count.with_authors, count.back + count.moved_on + count.gone),
    env.DB.prepare(`DELETE FROM locker_move_twins WHERE move_id = ?2 AND ${OURS}`).bind(team, claim.nonce),
    closeParked(env, team, claim.nonce, claim.nonce),
  ]);
  return changedRows(resting) > 0;
}

/** The last day of a leaver's move is over: the claim ends, and with it what kept My Locker. The nightly run deletes that like any removed person's. */
export async function release(env: Env, team: string, claim: Claim): Promise<boolean> {
  const results = await env.DB.batch([
    env.DB.prepare(`UPDATE locker_moves SET state = 'final', detail = '{}' WHERE id = ?2 AND ${OURS}`).bind(team, claim.nonce),
    env.DB.prepare(`DELETE FROM locker_moves WHERE from_id = ?1 AND state = 'kept' AND ${OURS}`).bind(team, claim.nonce),
    env.DB.prepare(`UPDATE workspaces SET deleting = '' WHERE id = ?1 AND ${OURS}`).bind(team, claim.nonce),
  ]);
  return changedRows(results[2]) > 0;
}

/**
 * Every note is back: the people, their groups and defaults, and the locker is open again. Returns false when a note that
 * changed place while this ran is still to come; the next call finds it.
 */
export async function reopen(env: Env, team: string, claim: Claim): Promise<boolean> {
  const move = claim.move!;
  const now = Date.now();
  const left = await whatReturns(env, team, claim.target, claim.movedBy!, claim.movedAt!);
  if (left.back) {
    await env.DB.prepare(`UPDATE workspaces SET deleting = json_remove(deleting, '$.pos') WHERE id = ?1 AND ${OURS}`).bind(team, claim.nonce).run();
    return false;
  }
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(team, claim.nonce, move, ...more);
  const person = remembers;
  const PEOPLE = `FROM json_each((SELECT detail FROM locker_moves WHERE id = ?3), '$.people') p JOIN users u ON u.id = ${person("id")} AND (u.removed_at IS NULL OR u.removed_at = 0) AND ${person("removed")} IS NULL`;
  // Whoever came into the other locker by the merge and is there as they came. Not if that would leave it without anybody who manages it.
  const guests = `workspace_id = ?4 AND role = 'member' AND by_group = 0 AND created_at = ?5 AND user_id IN ${remembered("joined", "?3")}
      AND NOT ${heldByGroupSql("memberships.user_id", "?4")} AND ${teamOwnerSql("?4", `NOT IN ${remembered("joined", "?3")}`)}`;
  // The owner, if this merge let them in: that ends as it began.
  const visit = crypto.randomUUID();
  // And if it let them read this locker from the other one (awayVisits in src/people/lockers.ts).
  const away = crypto.randomUUID();
  const results = await env.DB.batch([
    run(`UPDATE users SET default_share = 'personal' WHERE id IN (SELECT user_id FROM memberships WHERE ${guests}) AND ${leavingTurnsPersonalSql("users.id", "?4")}
           AND NOT EXISTS (SELECT 1 ${PEOPLE} WHERE u.id = users.id AND ${person("home")} = 1) AND ${OURS}`, claim.target, claim.movedAt),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), ?6, user_id, ?4, 'team_member_removed', json_object('teamId', ?4, 'via', 'merge'), ?7 FROM memberships WHERE ${guests} AND NOT ${onVisitSql("memberships.user_id", "?4")} AND ${OURS}`,
      claim.target, claim.movedAt, claim.by, now),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?8, ?6, user_id, ?4, 'owner_left_locker', json_object('teamId', ?4, 'via', 'merge'), ?7 FROM memberships WHERE ${guests} AND ${onVisitSql("memberships.user_id", "?4")} AND ${OURS} LIMIT 1`,
      claim.target, claim.movedAt, claim.by, now, visit),
    run(`DELETE FROM memberships WHERE ${guests} AND ${OURS}`, claim.target, claim.movedAt),
    await visitNotice(env, visit),
    run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, role, created_at, by_group)
         SELECT u.id, ?1, CASE WHEN ${person("group")} = 1 AND ${person("role")} IN ('approver', 'owner') THEN 'member' ELSE ${person("role")} END, ${person("at")}, ${person("group")}
           ${peopleBack("?3")} AND ${OURS}`),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?4 || ':' || v.target_user_id, ?5, v.target_user_id, ?1, 'owner_left_locker', json_object('teamId', ?1, 'via', 'merge', 'away', 1), ?6 FROM admin_events v
          WHERE v.workspace_id = ?1 AND v.event = 'owner_joined_locker' AND json_extract(v.payload, '$.move') = ?3 AND json_extract(v.payload, '$.away') = 1 AND ${OURS} GROUP BY v.target_user_id`, away, claim.by, now),
    await visitNotice(env, away),
    run(`UPDATE users SET default_team = CASE WHEN EXISTS (SELECT 1 ${PEOPLE} WHERE u.id = users.id AND ${person("home")} = 1)
                                               AND EXISTS (SELECT 1 FROM memberships b WHERE b.user_id = users.id AND b.workspace_id = ?1) THEN ?1 ELSE '' END
          WHERE ((default_team = ?4 AND (id IN ${remembered("joined", "?3")} AND NOT EXISTS (SELECT 1 FROM memberships b WHERE b.user_id = users.id AND b.workspace_id = ?4)))
                 OR (default_team IN (?4, '') AND EXISTS (SELECT 1 ${PEOPLE} WHERE u.id = users.id AND ${person("home")} = 1))) AND ${OURS}`, claim.target),
    run(`UPDATE scim_groups AS g SET workspace_id = ?1 WHERE ${groupsBack("?3")} AND ${OURS}`),
    // A project the merge made there goes, unless somebody has used it for a note since.
    run(// scope-exempt: locker merge: projects this merge added to the other locker, by its own record
      // validity: any: a note in the project keeps it, whatever its dates
      `DELETE FROM projects WHERE workspace_id = ?4 AND id IN ${remembered("projects", "?3")}
          AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.workspace_id = ?4 AND instr(lower(e.tags), '"project:') > 0 AND instr(lower(e.tags), '"project:' || projects.id || '"') > 0) AND ${OURS}`, claim.target),
    run(`UPDATE projects SET aliases = (SELECT json_group_array(a.value) FROM json_each(projects.aliases) a WHERE NOT EXISTS (
             SELECT 1 ${rememberedRows("aliases", "?3")} j WHERE json_extract(j.value, '$.id') = projects.id AND json_extract(j.value, '$.alias') = a.value))
          WHERE workspace_id = ?4 AND json_valid(aliases) AND id IN (SELECT json_extract(j.value, '$.id') ${rememberedRows("aliases", "?3")} j) AND ${OURS}`, claim.target),
    closeParked(env, team, claim.nonce, move),
    // Back into the backup, unless its owner has set it up anew since. A locker that another merge closed would stop every run: it comes back with its own undo.
    // shortcut: only a merge of 0.4.0 has backup = 0. It put the other locker in, which goes out again with the undo of the last merge that relied on it.
    // Once nobody updates from 0.4.0 within the 30 days for an undo, that part and the next statement can go.
    run(`${backupOfSql(`SELECT value FROM json_each(team_ids) WHERE (value <> ?5 OR EXISTS (SELECT 1 FROM locker_moves m WHERE m.id = ?3 AND json_extract(m.detail, '$.backup') = 1)
             OR EXISTS (SELECT 1 ${othersInBackup("?5")} AND m.moved_at > saved_at)) AND NOT EXISTS (SELECT 1 FROM locker_moves c WHERE c.from_id = value AND c.id <> ?3 AND c.state <> 'undone') UNION SELECT ?1`)}
          WHERE EXISTS (SELECT 1 FROM memberships WHERE user_id = set_by AND workspace_id = ?1)
            AND saved_at < ?6 AND EXISTS (SELECT 1 FROM locker_moves m WHERE m.id = ?3 AND json_extract(m.detail, '$.backup') IS NOT NULL) AND ${OURS}`, now, claim.target, claim.movedAt),
    // It was not there before this merge, so it goes with the undo of the last of those.
    run(`UPDATE locker_moves SET detail = json_set(detail, '$.backup', 0) WHERE id IN (SELECT m.id ${othersInBackup("?4")})
          AND EXISTS (SELECT 1 FROM locker_moves t JOIN backup_storage b ON b.saved_at < t.moved_at WHERE t.id = ?3 AND json_extract(t.detail, '$.backup') = 0) AND ${OURS}`, claim.target),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?4, ?5, m.leaver, CASE m.leaver WHEN '' THEN ?1 ELSE m.to_id END, CASE m.leaver WHEN '' THEN 'locker_merge_undone' ELSE 'leaver_locker_undone' END, CASE m.leaver WHEN ''
                  THEN json_object('name', m.from_name, 'into', m.to_id, 'intoName', m.to_name, 'back', json_extract(m.detail, '$.result.back'), 'people', (SELECT COUNT(*) FROM memberships WHERE workspace_id = ?1))
                  ELSE json_object('from', m.leaver, 'teamId', m.to_id, 'back', json_extract(m.detail, '$.result.back')) END, ?6
           FROM locker_moves m WHERE m.id = ?3 AND ${OURS}`, crypto.randomUUID(), claim.by, now),
    // Switched off while the notes went back: this My Locker does not wait any more either.
    env.DB.prepare(`DELETE FROM locker_moves WHERE from_id = ?1 AND state = 'kept' AND NOT ${LEAVERS_ON_SQL} AND ${OURS}`).bind(team, claim.nonce),
    run(`UPDATE locker_moves SET state = 'undone', detail = json_object('result', json_set(json_extract(detail, '$.result'), '$.people_not_back',
             (SELECT COUNT(*) FROM json_each(detail, '$.people') p WHERE NOT EXISTS (SELECT 1 FROM memberships b WHERE b.workspace_id = ?1 AND b.user_id = ${person("id")}))))
          WHERE id = ?3 AND ${OURS}`),
    env.DB.prepare(`UPDATE workspaces SET deleting = '' WHERE id = ?1 AND ${OURS}`).bind(team, claim.nonce),
  ]);
  if (!changedRows(results[results.length - 1])) return false;
  // Whoever a group put there and has left the group since goes again.
  const { results: people } = await env.DB.prepare(`SELECT user_id AS id FROM memberships WHERE workspace_id = ? AND by_group = 1`).bind(team).all<{ id: string }>();
  if (people?.length) await env.DB.batch(settleStatements(env, { people: people.map((r) => r.id) }));
  return true;
}
