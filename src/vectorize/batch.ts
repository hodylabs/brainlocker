import type { Env } from "../env";
import {
  VECTORIZE_DELETE_BY_IDS_BATCH, VECTORIZE_DELETE_MAX_IDS_PER_CALL, VECTORIZE_GET_BY_IDS_BATCH, VECTORIZE_PENDING_DELETE_KEYS_PER_DRAIN,
} from "../constants";
import { changesOf } from "../memory/versions";
import { isMintedFor } from "./ids";

/** Vector ids an entry claims as its own: what its row lists, an upload it made, or ids derived for it. */
export interface OwnedVectors { entryId: string; vectorIds: readonly string[] }

/** What a `vector_ids` column holds; nothing when it cannot be read. */
export function vectorIdsOf(raw: string | null | undefined): string[] {
  try { const ids = JSON.parse(raw ?? "[]"); return Array.isArray(ids) ? ids : []; } catch { return []; }
}

export interface DeleteEntryVectorsResult {
  /** False only when opts.maxIds cut the call short; `remaining` is everything not yet checked. */
  done: boolean;
  /** Ids this call did not reach, grouped by the entry that claims them, for a caller to persist and resume. */
  remaining: OwnedVectors[];
  /** With opts.keepListed: what a live note still lists, if anything. */
  kept?: OwnedVectors[];
  /** What the index did not show, if anything: gone, or written so recently that this delete may not reach it. To be tried again. */
  unseen?: OwnedVectors[];
}

/**
 * The only way this codebase deletes vectors (T-0089.1.1). A vector is deleted only if its own
 * metadata.parentId names an entry that claims it: entry ids are arbitrary, so a 3.7 id like
 * `x-chunk-0` can be another entry's vector id too, and a name alone never proves ownership. A
 * vector with no parentId (written before that field existed) is deleted only under the claiming
 * entry's own id, the one name that could only ever have been that entry's single vector.
 * Reads in batches of VECTORIZE_GET_BY_IDS_BATCH (Vectorize's getByIds limit). An id the index does not show is gone, or was
 * written in the last minutes: Vectorize shows a write only some time after it. If newVectorIds made it for the claiming entry,
 * its delete is asked for all the same and it is reported as `unseen`. Any other is from an older version, so it is gone.
 *
 * `opts.maxIds` (FX3 finding 2) caps how many ids one call checks and deletes: a removed member's
 * vectors can run into the tens of thousands, and one getByIds per 20 ids without a cap can exceed
 * the platform's 1,000-subrequest ceiling before a single deleteByIds runs, losing those vectors
 * for good (the D1 rows that named them are already gone by the time this runs). Uncapped callers
 * — every ordinary per-entry delete — are unaffected: `done` is always true and `remaining` empty.
 *
 * `opts.keepListed` leaves the ones a live note lists: for the queue, which is written before the rows go, and after a write that threw. The trash is not
 * asked. Its list is only for deleting them: every way back out of it uploads new vectors.
 */
export async function deleteEntryVectors(
  env: Env,
  owned: readonly OwnedVectors[],
  opts: { maxIds?: number; keepListed?: boolean } = {},
): Promise<DeleteEntryVectorsResult> {
  const claimants = new Map<string, Set<string>>();
  for (const o of owned) for (const v of o.vectorIds) (claimants.get(v) ?? claimants.set(v, new Set()).get(v)!).add(o.entryId);
  const allIds = [...claimants.keys()];
  if (!allIds.length) return { done: true, remaining: [] };

  const cap = opts.maxIds ?? allIds.length;
  const ids = allIds.slice(0, cap);
  const leftoverIds = new Set(allIds.slice(cap));

  let doomed: string[] = [];
  const unseen = new Set<string>();
  let listed = new Set<string>();
  for (let i = 0; i < ids.length; i += VECTORIZE_GET_BY_IDS_BATCH) {
    const batch = ids.slice(i, i + VECTORIZE_GET_BY_IDS_BATCH);
    const found = await env.VECTORIZE.getByIds(batch);
    const shown = new Set(found.map((v) => v.id));
    for (const v of batch) if (!shown.has(v) && [...claimants.get(v)!].some((owner) => isMintedFor(owner, v))) { unseen.add(v); doomed.push(v); }
    for (const v of found) {
      const parentId = (v.metadata as { parentId?: unknown } | undefined)?.parentId;
      const owners = claimants.get(v.id);
      if (!owners) continue;
      if (typeof parentId === "string" ? owners.has(parentId) : owners.has(v.id)) doomed.push(v.id);
    }
  }
  if (opts.keepListed && doomed.length) {
    const { results } = await env.DB.prepare(
      // scope-exempt: by-id: which of these vectors a live note still lists, no content
      // validity: any: a note's vectors are its own whatever its dates
      `SELECT v.value AS id FROM entries e, json_each(CASE WHEN json_valid(e.vector_ids) THEN e.vector_ids ELSE '[]' END) v
        WHERE e.id IN (SELECT value FROM json_each(?1)) AND v.value IN (SELECT value FROM json_each(?2))`,
    ).bind(JSON.stringify([...new Set(doomed.flatMap((v) => [...claimants.get(v)!]))]), JSON.stringify(doomed)).all<{ id: string }>();
    listed = new Set(results.map((r) => r.id));
    doomed = doomed.filter((v) => !listed.has(v));
    for (const v of listed) unseen.delete(v);
  }
  for (let i = 0; i < doomed.length; i += VECTORIZE_DELETE_BY_IDS_BATCH) await env.VECTORIZE.deleteByIds(doomed.slice(i, i + VECTORIZE_DELETE_BY_IDS_BATCH));

  const only = (some: Set<string>): OwnedVectors[] => owned
    .map((o) => ({ entryId: o.entryId, vectorIds: o.vectorIds.filter((v) => some.has(v)) }))
    .filter((o) => o.vectorIds.length);
  return { done: !leftoverIds.size, remaining: leftoverIds.size ? only(leftoverIds) : [], ...(listed.size && { kept: only(listed) }), ...(unseen.size && { unseen: only(unseen) }) };
}

/**
 * Where vector ids wait for drainPendingVectorDeletes: one key per queued batch, `<this>:<uuid>`. The bare key is
 * the old single queue (read-merge-write), still drained so nothing queued before the change is lost; one list of
 * this prefix finds both. The bare key matters only across the deploy rollover: an old Worker still running may
 * write it after the new one is live, so the drain keeps reading it until no old Worker is left.
 */
const PENDING_DELETES_KV_KEY = "vectorize:pending-deletes";

/** Longer than any run. A queued ID that a live note lists may be there because the write that takes it off the note is still to come. */
const WRITE_TO_COME_MS = 3_600_000;

/**
 * Rows of sign_in_state (`<this><uuid>`) for ids that wait only for the index to show them, and for those a batch of a
 * rebuild is replacing. In D1 and not in the queue above: there can be hundreds a day, KV takes 1,000 writes a day on the
 * free plan, and one query reads many. The night takes a row once it is an hour old.
 */
const WAITING = "VECTORS_TO_DELETE:";
const REBUILD_ROW = `${WAITING}rebuild`;
const WAITING_ROWS_PER_DRAIN = 200;

const waitingRow = (env: Env, name: string, owned: readonly OwnedVectors[], mark = "") => env.DB.prepare(
  `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
   ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`).bind(name, JSON.stringify(owned), mark, Date.now());

/** When a rebuild last wrote to the index. Not known any more once a night took the row. */
export const rebuildLastWrote = async (env: Env): Promise<number | undefined> =>
  (await env.DB.prepare(`SELECT updated_at AS at FROM sign_in_state WHERE name = ?`).bind(REBUILD_ROW).first<{ at: number }>())?.at;

/**
 * What a batch of a rebuild is about to replace, before it does. What a batch that ended halfway left there is kept for the night.
 * `afterHalfOne` when there was one: what it uploaded may be what this one replaces, and the index may not show it yet.
 * `mark` says whose list it is: two batches can run at once.
 */
export async function rebuildReplaces(env: Env, owned: readonly OwnedVectors[]): Promise<{ mark: string; afterHalfOne: boolean }> {
  const mark = crypto.randomUUID();
  const [kept] = await env.DB.batch([
    env.DB.prepare(`UPDATE sign_in_state SET name = ? WHERE name = ? AND value <> '[]'`).bind(WAITING + crypto.randomUUID(), REBUILD_ROW),
    waitingRow(env, REBUILD_ROW, owned, mark),
  ]);
  return { mark, afterHalfOne: changesOf(kept) > 0 };
}
/**
 * The batch deleted them, and its place is saved: not before, or the next one would not know that it ended halfway. The row stays, for its time.
 * Only its own list: by now another batch may have put its there.
 */
export const rebuildReplaced = (env: Env, mark: string): Promise<unknown> =>
  env.DB.prepare(`UPDATE sign_in_state SET value = '[]', updated_at = ? WHERE name = ? AND updated_by = ?`).bind(Date.now(), REBUILD_ROW, mark).run();

const uniqueIds = (owned: readonly OwnedVectors[]) => new Set(owned.flatMap((o) => o.vectorIds)).size;
const isOwnedVectorsList = (v: unknown): v is OwnedVectors[] => Array.isArray(v) && v.every((o) =>
  typeof o?.entryId === "string" && Array.isArray(o.vectorIds) && o.vectorIds.every((id: unknown) => typeof id === "string"));

/**
 * Queues ids for the nightly drain (FX3 finding 2). Append-only: a fresh key per batch and no read, so a KV read
 * that fails can never force a choice between writing over the queue and dropping these ids. Throws only when the
 * write itself fails; the caller still holds the ids then.
 *
 * A caller whose write makes the ids unknown to every row queues them BEFORE it: a run that ends in between has then lost
 * nothing, and the drain leaves the ones whose row stayed. A drain in between lets go of none of them for an hour
 * (WRITE_TO_COME_MS), counted from `at` in the key's metadata. Returns the key.
 */
export async function persistPendingVectorDeletes(env: Env, remaining: readonly OwnedVectors[]): Promise<string | undefined> {
  const owned = remaining.filter((o) => o.vectorIds.length);
  if (!owned.length) return undefined;
  const key = `${PENDING_DELETES_KV_KEY}:${crypto.randomUUID()}`;
  await env.OAUTH_KV.put(key, JSON.stringify(owned), { metadata: { at: Date.now() } });
  return key;
}

/** The same for a caller that deletes the vectors itself after its write, and then the key. A queue that cannot be written stops nobody. */
export const queueVectorsAhead = (env: Env, owned: readonly OwnedVectors[]): Promise<string | undefined> =>
  persistPendingVectorDeletes(env, owned).catch((e) => { console.error("Queueing vector deletes failed (non-fatal):", e); return undefined; });

/**
 * Deletes the vectors of notes that go for good or are in the trash already, capped per call, and queues what the cap left.
 * Before the rows go for good, not after: only they know the ids, and a run can end in between.
 * A Vectorize failure queues them all, so the drain retries them (ids already gone are skipped there), and so does an id the
 * index does not show yet. Never throws. Returns how many ids were deleted or queued: only ids whose queue write failed are
 * lost and not counted.
 *
 * `queued` is the key under which the caller queued all of these ahead: it goes when nothing is left, and stays otherwise.
 * `unseenIsGone` is for vectors that nobody wrote in the last minutes, such as those of a note in the trash: its own delete
 * went before. Without it every purge would leave a list for the night, which reads only a few.
 * `keepListed` is for a write that threw and may be done all the same. When the notes cannot be read either, all go to the queue,
 * whose drain asks them again.
 */
export async function deleteOrQueueEntryVectors(env: Env, owned: readonly OwnedVectors[],
  { maxIds = VECTORIZE_DELETE_MAX_IDS_PER_CALL, queued, unseenIsGone, keepListed }: { maxIds?: number; queued?: string; unseenIsGone?: boolean; keepListed?: boolean } = {}): Promise<number> {
  const total = uniqueIds(owned);
  if (!total && !queued) return 0;
  let left: readonly OwnedVectors[] = owned;
  try {
    const { remaining, unseen = [] } = await deleteEntryVectors(env, owned, { maxIds, keepListed });
    left = remaining;
    if (unseen.length && !unseenIsGone) await waitingRow(env, WAITING + crypto.randomUUID(), unseen).run().catch((e) => {
      console.error("Listing vectors that are not shown yet failed; they are queued instead (non-fatal):", e);
      left = [...remaining, ...unseen];
    });
  } catch (e) {
    console.error("Vectorize delete failed; the ids are queued for the nightly drain (non-fatal):", e);
  }
  try {
    if (!queued) await persistPendingVectorDeletes(env, left);
    else if (!left.length) await env.OAUTH_KV.delete(queued);
    return total;
  } catch (e) {
    console.error("Queueing vector deletes failed; those vectors stay in the index (non-fatal):", e);
    return total - uniqueIds(left);
  }
}

/**
 * Resumes whatever persistPendingVectorDeletes queued, at most `maxIds` ids across at most
 * VECTORIZE_PENDING_DELETE_KEYS_PER_DRAIN keys. A key is deleted only once its vectors are, or a live note keeps them, or it is
 * an hour old and the index still does not show them; a key the cap cut short
 * is rewritten with what is left. Stops at the first failure, which keeps its key for the next night. Never throws.
 */
export async function drainPendingVectorDeletes(env: Env, maxIds: number = VECTORIZE_DELETE_MAX_IDS_PER_CALL): Promise<void> {
  let budget = maxIds - await drainWaitingRows(env, maxIds).catch((e) => { console.error("Reading the vectors that were not shown before failed; the next night tries again (non-fatal):", e); return 0; });
  let queued: { name: string; metadata?: { at?: number } }[];
  try {
    const listed = await env.OAUTH_KV.list<{ at?: number }>({ prefix: PENDING_DELETES_KV_KEY, limit: VECTORIZE_PENDING_DELETE_KEYS_PER_DRAIN });
    queued = listed.keys
      .filter(({ name }) => name === PENDING_DELETES_KV_KEY || name.startsWith(`${PENDING_DELETES_KV_KEY}:`))
      .slice(0, VECTORIZE_PENDING_DELETE_KEYS_PER_DRAIN);
    // Visible backlog: how many keys tonight reads, and whether more wait behind them.
    if (queued.length || !listed.list_complete) {
      console.log(`Queued vector deletes: ${queued.length} key(s) this run${listed.list_complete ? "" : ", more waiting (backlog)"}`);
    }
  } catch (e) {
    console.error("Listing queued vector deletes failed (non-fatal):", e);
    return;
  }
  for (const { name, metadata } of queued) {
    if (budget <= 0) return;
    try {
      const raw = await env.OAUTH_KV.get(name);
      if (raw === null) continue; // already drained; the list is eventually consistent
      let stored: unknown = null;
      try { stored = JSON.parse(raw); } catch { /* handled below */ }
      if (!isOwnedVectorsList(stored)) {
        // Nothing in it can ever be read back, and left in place it would block every key behind it.
        console.error(`Queued vector deletes under ${name} were unreadable and are dropped (non-fatal)`);
        await env.OAUTH_KV.delete(name);
        continue;
      }
      const result = await deleteEntryVectors(env, stored, { maxIds: budget, keepListed: true });
      budget -= uniqueIds(stored);
      const waiting = Date.now() - (metadata?.at ?? 0) < WRITE_TO_COME_MS ? [...result.kept ?? [], ...result.unseen ?? []] : [];
      if (!result.done) await env.OAUTH_KV.put(name, JSON.stringify([...result.remaining, ...waiting]), { metadata });
      else if (!waiting.length) await env.OAUTH_KV.delete(name);
    } catch (e) {
      console.error("Draining queued vector deletes failed (non-fatal):", e);
      return;
    }
  }
}

/** The rows that are an hour old, oldest first, up to `maxIds` ids. By then the index shows what was written, so one try is enough. Returns how many ids it took. */
async function drainWaitingRows(env: Env, maxIds: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT name, value, updated_at AS at FROM sign_in_state WHERE name > ?1 AND name < 'VECTORS_TO_DELETE;' AND updated_at < ?2 ORDER BY updated_at, name LIMIT ?3`,
  ).bind(WAITING, Date.now() - WRITE_TO_COME_MS, WAITING_ROWS_PER_DRAIN).all<{ name: string; value: string; at: number }>();
  // The rebuild's row may have been written again meanwhile: then it is not the one that was read.
  const drop = (rows: { name: string; at: number }[]) => env.DB.prepare(
    `DELETE FROM sign_in_state WHERE (name, updated_at) IN (SELECT json_extract(value, '$.name'), json_extract(value, '$.at') FROM json_each(?))`).bind(JSON.stringify(rows)).run();
  const taken: { name: string; at: number }[] = [], unreadable: typeof taken = [], owned: OwnedVectors[] = [], ids = new Set<string>();
  for (const { name, value, at } of results) {
    let listed: unknown = null;
    try { listed = JSON.parse(value); } catch { /* handled below */ }
    if (!isOwnedVectorsList(listed)) {
      console.error(`Waiting vector deletes under ${name} were unreadable and are dropped (non-fatal)`);
      unreadable.push({ name, at });
      continue;
    }
    const more = new Set(listed.flatMap((o) => o.vectorIds).filter((v) => !ids.has(v)));
    if (taken.length && ids.size + more.size > maxIds) break;
    taken.push({ name, at });
    owned.push(...listed);
    for (const v of more) ids.add(v);
  }
  if (unreadable.length) await drop(unreadable);
  if (!taken.length) return 0;
  try {
    const { remaining } = await deleteEntryVectors(env, owned, { maxIds, keepListed: true });
    // A row that alone is over the share: the rest of it waits under the same name and time.
    if (remaining.length) await env.DB.prepare(`UPDATE sign_in_state SET value = ? WHERE name = ? AND updated_at = ?`).bind(JSON.stringify(remaining), taken[0].name, taken[0].at).run();
    else await drop(taken);
  } catch (e) {
    // Counted all the same: they may be deleted already, and the night has one share for both lists.
    console.error("Deleting vectors that were not shown before failed; the next night tries again (non-fatal):", e);
  }
  return ids.size;
}
