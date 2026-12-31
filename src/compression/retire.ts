import { notWaitingSql } from "../approvals/waiting";
import { resolveConfig } from "../config";
import { VERSION_ROW_BUDGET_BYTES } from "../constants";
import type { Env } from "../env";
import { keptRowSql } from "../hold/condition";
import type { ChangeContext } from "../lib/audit";
import { unreadLockerSql } from "../lib/lockers";
import { hiddenRetractedSql } from "../memory/retracted";
import { planTrash, readTrashCandidates, trashedEventsStatement, trashHookOffset, trashManyStatements } from "../memory/trash";
import { auditValidity, digestOf, retractionHook } from "../memory/validity";
import { buildDerivedSnapshot, Params, pruneManyStatement } from "../memory/versions";
import { deleteOrQueueEntryVectors, vectorIdsOf } from "../vectorize/batch";

/** At most this many a night: as many as one night writes (COMPRESSION_MAX_TAGS_PER_RUN), with up to 50 sources each. */
export const RETIRE_DIGESTS_NIGHTLY = 4;
/** As many are looked at, so that those that have to wait do not keep the others from their turn. shortcut: with this many waiting the rest waits too, read on from a saved place if that ever happens. */
const RETIRE_LOOK_AT = 50;

/** The digest `e` is one that readers leave out, and nothing keeps it where it is. */
const retirableSql =
  // scope-exempt: a condition; the statement around it names the row and its locker
  `${hiddenRetractedSql("e.")} AND e.tags LIKE '%"synthesized"%' AND NOT ${unreadLockerSql("e.workspace_id")} AND ${notWaitingSql("e")} AND NOT ${keptRowSql("e")}
     AND NOT EXISTS (SELECT 1 FROM entries_trash et WHERE et.id = e.id)`;

/** No source of the digest `e` waits for an approver: new text would end that request. Asked by the write, because a request can come after the read. */
const sourcesReadySql =
  // scope-exempt: a condition; the statement around it names the row and its locker
  // validity: any: a request waits whatever the dates of its memory
  `NOT EXISTS (SELECT 1 FROM share_requests sr JOIN entries s ON s.id = sr.entry_id
     WHERE sr.status = 'pending' AND s.workspace_id = e.workspace_id AND s.tags LIKE '%"rolled-up"%' AND ${digestOf("s")} = e.id)`;

/** Read through the index on `source`, so only what the pipeline wrote is read, never the notes of people. `slice`: one locker, or null for all. */
export const retirableDigestsSql = (slice: boolean): string =>
  // scope-exempt: cron: the hidden digests of tonight's locker, ids only
  // validity: any: a hidden digest goes whatever its dates
  `SELECT e.id, e.workspace_id FROM entries e WHERE ${retirableSql}${slice ? " AND +e.workspace_id = ?2" : ""} ORDER BY +e.id LIMIT ?1`;

/**
 * A digest built on a memory that was forgotten or marked Wrong is hidden at once (memory/retracted.ts). At night it goes to the
 * trash, and its sources are ordinary notes again, so that the digests after this one can be made of them. A person who takes it
 * back out of the trash keeps it (restoreEntry). Insights stay where they are: they hold no sources.
 */
export async function retireHiddenDigests(env: Env, slice: string | null, limit = RETIRE_DIGESTS_NIGHTLY): Promise<number> {
  const { results } = await env.DB.prepare(retirableDigestsSql(slice !== null))
    .bind(RETIRE_LOOK_AT, ...(slice === null ? [] : [slice])).all<{ id: string; workspace_id: string }>();
  const found = results ?? [];
  let retired = 0;
  for (const workspaceId of new Set(found.map(d => d.workspace_id))) {
    if (retired >= limit) break;
    retired += await retireIn(env, workspaceId, found.filter(d => d.workspace_id === workspaceId).map(d => d.id), limit - retired);
  }
  return retired;
}

async function retireIn(env: Env, workspaceId: string, digests: string[], limit: number): Promise<number> {
  const { results: sources } = await env.DB.prepare(
    // scope-checked: the sources in the digests' own locker
    // validity: any: a source is freed whatever its dates
    `SELECT e.id, ${digestOf("e")} AS digest, ${notWaitingSql("e")} AND length(CAST(e.content AS BLOB)) <= ${VERSION_ROW_BUDGET_BYTES} AS free
       FROM entries e WHERE e.workspace_id = ? AND e.tags LIKE '%"rolled-up"%' AND ${digestOf("e")} IN (SELECT value FROM json_each(?))`,
  ).bind(workspaceId, JSON.stringify(digests)).all<{ id: string; digest: string; free: number }>();
  // While a request waits on a source, its text stays as the approver sees it, and the digest hidden with it.
  const stuck = new Set((sources ?? []).filter(s => !s.free).map(s => s.digest));
  const rows = await readTrashCandidates(env, digests.filter(id => !stuck.has(id)));
  // shortcut: a digest too large for the trash with its links stays hidden. Tell somebody when one ever is.
  const plan = { tier1: planTrash(rows).tier1.slice(0, limit), tier2: [], tier3: [] };
  const going = rows.filter(r => plan.tier1.includes(r.id) && r.workspace_id === workspaceId);
  if (!going.length) return 0;

  const cfg = await resolveConfig(env);
  const now = Date.now();
  const change: ChangeContext = { actorId: "", channel: "system:digest" };
  const workspacePairs = going.map(r => ({ id: r.id, workspaceId }));
  const inTrash = (id: string) =>
    // scope-exempt: by-id: whether this batch put that digest in the trash
    `EXISTS (SELECT 1 FROM entries_trash xt WHERE xt.id = ${id} AND xt.reason = 'retracted' AND xt.deleted_at = ${now})`;
  const hook = retractionHook(env, workspacePairs, () => inTrash("x.id"), change, cfg, now);

  // The sources go free only with their digest, and which they are is asked by the write itself: one can come back from the trash after the read.
  const freed = (sources ?? []).filter(s => plan.tier1.includes(s.digest)).map(s => s.id);
  const isFreed = (p: Params) =>
    // scope-checked: pinned to the digests' locker
    `e.workspace_id = ${p.add(workspaceId)} AND e.tags LIKE '%"rolled-up"%' AND ${inTrash(digestOf("e"))}`;
  const snapshot = buildDerivedSnapshot({
    reason: "rollup", change, now, shorter: true,
    meta: () => `json_object('digestId', ${digestOf("e")}, 'released', json('true'))`,
    where: p => `WHERE ${isFreed(p)}`,
  });
  const p = new Params();
  // versioning: snapshot
  const free = `UPDATE entries AS e SET content = replace(e.content, char(10, 10) || '[Digest: ' || ${digestOf("e")} || ']', ''), updated_at = MAX(${p.add(now)}, COALESCE(e.updated_at, e.created_at) + 1),
       tags = (SELECT json_group_array(value) FROM json_each(e.tags) WHERE value <> 'rolled-up')
     WHERE ${isFreed(p)}`;

  const results = await env.DB.batch<{ id: string }>([
    ...trashManyStatements(env, plan, { reason: "retracted", change, now, hook: hook.statements, workspacePairs, onlyIf: () => `${retirableSql} AND ${sourcesReadySql}` }),
    trashedEventsStatement(env, plan.tier1, "retracted", now, {}),
    env.DB.prepare(snapshot.sql).bind(...snapshot.bindings),
    env.DB.prepare(free).bind(...p.values()),
    pruneManyStatement(env, freed, cfg.VERSION_KEEP),
    // scope-exempt: by-id: which digests of this batch went
    env.DB.prepare(`SELECT t.id FROM entries_trash t WHERE t.reason = 'retracted' AND t.deleted_at = ?1 AND t.id IN (SELECT value FROM json_each(?2))`).bind(now, JSON.stringify(plan.tier1)),
  ]);
  await auditValidity(env, change, hook.read(results, trashHookOffset(plan)));
  const landed = new Set((results[results.length - 1].results ?? []).map(r => r.id));
  await deleteOrQueueEntryVectors(env, going.filter(r => landed.has(r.id)).map(r => ({ entryId: r.id, vectorIds: vectorIdsOf(r.vector_ids) })));
  return landed.size;
}
