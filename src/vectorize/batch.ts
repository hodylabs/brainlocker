import type { Env } from "../env";
import {
  VECTORIZE_DELETE_BY_IDS_BATCH, VECTORIZE_DELETE_MAX_IDS_PER_CALL, VECTORIZE_GET_BY_IDS_BATCH, VECTORIZE_PENDING_DELETE_KEYS_PER_DRAIN,
} from "../constants";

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
}

/**
 * The only way this codebase deletes vectors (T-0089.1.1). A vector is deleted only if its own
 * metadata.parentId names an entry that claims it: entry ids are arbitrary, so a 3.7 id like
 * `x-chunk-0` can be another entry's vector id too, and a name alone never proves ownership. A
 * vector with no parentId (written before that field existed) is deleted only under the claiming
 * entry's own id, the one name that could only ever have been that entry's single vector.
 * Reads in batches of VECTORIZE_GET_BY_IDS_BATCH (Vectorize's getByIds limit); ids already gone are skipped.
 *
 * `opts.maxIds` (FX3 finding 2) caps how many ids one call checks and deletes: a removed member's
 * vectors can run into the tens of thousands, and one getByIds per 20 ids without a cap can exceed
 * the platform's 1,000-subrequest ceiling before a single deleteByIds runs, losing those vectors
 * for good (the D1 rows that named them are already gone by the time this runs). Uncapped callers
 * — every ordinary per-entry delete — are unaffected: `done` is always true and `remaining` empty.
 *
 * `opts.keepListed` leaves the ones a live note lists: for the queue, which is written before the rows go. The trash is not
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
  let listed = new Set<string>();
  for (let i = 0; i < ids.length; i += VECTORIZE_GET_BY_IDS_BATCH) {
    const found = await env.VECTORIZE.getByIds(ids.slice(i, i + VECTORIZE_GET_BY_IDS_BATCH));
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
  }
  for (let i = 0; i < doomed.length; i += VECTORIZE_DELETE_BY_IDS_BATCH) await env.VECTORIZE.deleteByIds(doomed.slice(i, i + VECTORIZE_DELETE_BY_IDS_BATCH));

  const only = (some: Set<string>): OwnedVectors[] => owned
    .map((o) => ({ entryId: o.entryId, vectorIds: o.vectorIds.filter((v) => some.has(v)) }))
    .filter((o) => o.vectorIds.length);
  return { done: !leftoverIds.size, remaining: leftoverIds.size ? only(leftoverIds) : [], ...(listed.size && { kept: only(listed) }) };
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
 * A Vectorize failure queues them all, so the drain retries them (ids already gone are skipped there). Never
 * throws. Returns how many ids were deleted or queued: only ids whose queue write failed are lost and not counted.
 */
export async function deleteOrQueueEntryVectors(env: Env, owned: readonly OwnedVectors[], maxIds = VECTORIZE_DELETE_MAX_IDS_PER_CALL): Promise<number> {
  const total = uniqueIds(owned);
  if (!total) return 0;
  let left: readonly OwnedVectors[] = owned;
  try {
    left = (await deleteEntryVectors(env, owned, { maxIds })).remaining;
  } catch (e) {
    console.error("Vectorize delete failed; the ids are queued for the nightly drain (non-fatal):", e);
  }
  try {
    await persistPendingVectorDeletes(env, left);
    return total;
  } catch (e) {
    console.error("Queueing vector deletes failed; those vectors stay in the index (non-fatal):", e);
    return total - uniqueIds(left);
  }
}

/**
 * Resumes whatever persistPendingVectorDeletes queued, at most `maxIds` ids across at most
 * VECTORIZE_PENDING_DELETE_KEYS_PER_DRAIN keys. A key is deleted only once its vectors are, or a live note keeps them; a key the cap cut short
 * is rewritten with what is left. Stops at the first failure, which keeps its key for the next night. Never throws.
 */
export async function drainPendingVectorDeletes(env: Env, maxIds: number = VECTORIZE_DELETE_MAX_IDS_PER_CALL): Promise<void> {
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
  let budget = maxIds;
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
      const waiting = Date.now() - (metadata?.at ?? 0) < WRITE_TO_COME_MS ? result.kept ?? [] : [];
      if (!result.done) await env.OAUTH_KV.put(name, JSON.stringify([...result.remaining, ...waiting]), { metadata });
      else if (!waiting.length) await env.OAUTH_KV.delete(name);
    } catch (e) {
      console.error("Draining queued vector deletes failed (non-fatal):", e);
      return;
    }
  }
}
