/** Notes that go for good take their vectors with them, wherever the run or request that deletes them ends. */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetEntry } from "../../src/capture/lifecycle";
import { DEFAULTS } from "../../src/config";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { deleteForever, restoreEntry } from "../../src/memory/trash";
import { createMember } from "../../src/lib/team-admin";
import { discardUpload } from "../../src/capture/store";
import { MIGRATION_KEY, runBatch } from "../../src/migration/embedding";
import { deleteOrQueueEntryVectors, drainPendingVectorDeletes, persistPendingVectorDeletes, rebuildReplaced, rebuildReplaces } from "../../src/vectorize/batch";
import { newVectorIds } from "../../src/vectorize/ids";
import { endedAfter } from "../helpers/ended";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";

let t: TrashEnv;
afterEach(() => { t?.close(); vi.useRealTimers(); vi.restoreAllMocks(); });

/** An index with one vector per ID, each stamped with the note it is of: `v-<note>-<n>`. */
async function world() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  t = await makeTrashEnv();
  const index = new Map<string, string>();
  Object.assign(t.env.VECTORIZE as any, {
    getByIds: async (ids: string[]) => ids.filter(i => index.has(i)).map(id => ({ id, values: [], metadata: { parentId: index.get(id) } })),
    deleteByIds: async (ids: string[]) => { ids.forEach(i => index.delete(i)); return {}; },
    upsert: async (vs: any[]) => { vs.forEach(v => index.set(v.id, v.metadata.parentId)); return {}; },
  });
  const vectors = (id: string, n = 2) => { const ids = Array.from({ length: n }, (_, i) => `v-${id}-${i}`); ids.forEach(v => index.set(v, id)); return JSON.stringify(ids); };
  return { index, vectors };
}
const change = () => ({ actorId: t.roots.ownerUserId, channel: "rest" as const });
/** In the index, and no row lists them any more. */
async function orphans(index: Map<string, string>) {
  const listed = new Set((await t.all<{ v: string }>(`SELECT value AS v FROM entries, json_each(vector_ids) UNION SELECT value FROM entries_trash, json_each(vector_ids)`)).map(r => r.v));
  return [...index.keys()].filter(v => !listed.has(v));
}
const inTrash = (id: string, vectorIds: string, at = 1) => t.sqlite.db.prepare(
  `INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason, nonce)
   VALUES (?, ?, '', 'c', '{"created_at":1,"source":"api"}', '[]', ?, ?, '', 'rest', 'forget', ?)`,
).bind(id, t.roots.ownerPersonalWorkspaceId, vectorIds, at, `n-${id}`).run();

/** Ends `work` after every possible number of calls, then lets the nightly run finish what is left. All notes are ones that go. */
async function everywhere(seed: (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>, work: (env: any) => Promise<unknown>) {
  for (let n = 0; ; n++) {
    const w = await world();
    await seed(w);
    const { ended, calls } = await endedAfter(t.env, n, work);
    if (!ended) expect(await t.all(`SELECT id FROM entries UNION ALL SELECT id FROM entries_trash`)).toEqual([]);
    await runNightlyCleanup(t.env);
    expect(await orphans(w.index), `ended after ${n}: ${calls.at(-1)?.slice(0, 80)}`).toEqual([]);
    if (!ended) expect([...w.index.keys()]).toEqual([]);
    t.close();
    if (!ended) return n;
  }
}

describe("no vector is left behind when a run ends", () => {
  it("while it empties the trash", async () => {
    await everywhere(async w => { for (const id of ["a", "b"]) await inTrash(id, w.vectors(id)); }, env => runNightlyCleanup(env));
  });

  it("while it finishes the removal of a person", async () => {
    await everywhere(async w => {
      const { member } = await createMember(t.env, { name: "Ada" });
      for (const id of ["p", "q"]) t.seed(id, { workspace_id: member.personalWorkspaceId, actor_id: member.userId, vector_ids: w.vectors(id) });
      await t.sqlite.db.prepare(`UPDATE users SET removed_at = 5 WHERE id = ?`).bind(member.userId).run();
    }, env => runNightlyCleanup(env));
  });

  it("while one is deleted for good by hand", async () => {
    await everywhere(async w => { await inTrash("a", w.vectors("a"), Date.now()); },
      env => deleteForever(env, "a", change(), t.roots.ownerPersonalWorkspaceId, "n-a"));
  });

  it("while one that is too large for the trash is forgotten", async () => {
    await everywhere(async w => { t.seed("big", { vector_ids: w.vectors("big") }); },
      env => forgetEntry("big", env, change(), { reason: "forget", config: DEFAULTS, budget: 1 }, t.roots.ownerPersonalWorkspaceId));
  });
});

describe("the queue of vector deletes", () => {
  it("leaves the ones a live note lists, and forgets about them", async () => {
    const w = await world();
    t.seed("a", { vector_ids: w.vectors("a", 1) });
    w.index.set("old-a", "a");
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["v-a-0", "old-a"] }]);
    await drainPendingVectorDeletes(t.env);
    expect([...w.index.keys()]).toEqual(["v-a-0"]);
    // Not at once: the write that takes them off the note may still be to come.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 3_600_000 });
    await drainPendingVectorDeletes(t.env);
    expect([...w.index.keys()]).toEqual(["v-a-0"]);
    expect((await t.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys).toEqual([]);
  });

  it("does not reach a note that came back out of the trash: that one has vectors of its own", async () => {
    const w = await world();
    const old = w.vectors("a");
    await inTrash("a", old, Date.now());
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: JSON.parse(old) }]);
    expect(await restoreEntry(t.env, (await t.one(`SELECT * FROM entries_trash`)) as any, change(), DEFAULTS)).toMatchObject({ status: "restored" });
    await drainPendingVectorDeletes(t.env);
    const listed = JSON.parse((await t.one<{ vector_ids: string }>(`SELECT vector_ids FROM entries WHERE id = 'a'`))!.vector_ids);
    expect(listed.length).toBeGreaterThan(0);
    expect([...w.index.keys()].sort()).toEqual([...listed].sort());
  });
});

const HOUR = 3_600_000;
const waiting = async () => (await t.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys.length
  + (await t.all(`SELECT name FROM sign_in_state WHERE name LIKE 'VECTORS_TO_DELETE:%' AND value <> '[]'`)).length;
/** The night, `hours` from now. */
const later = async (hours: number) => { vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + hours * HOUR }); await drainPendingVectorDeletes(t.env); vi.useRealTimers(); };

describe("a rebuild of search into the same index", () => {
  it("leaves none of the vectors it replaces, wherever its run ends", async () => {
    for (let n = 0; ; n++) {
      const w = await world();
      for (const id of ["a", "b"]) t.seed(id, { vector_ids: w.vectors(id) });
      const { ended, calls } = await endedAfter(t.env, n, env => runBatch(env));
      await later(2);
      const old = (await orphans(w.index)).filter(v => v.startsWith("v-"));
      expect(old, `ended after ${n}: ${calls.at(-1)?.slice(0, 80)}`).toEqual([]);
      // A note that was not reached keeps its own.
      for (const { vector_ids } of await t.all<{ vector_ids: string }>(`SELECT vector_ids FROM entries`)) for (const v of JSON.parse(vector_ids)) expect(w.index.has(v)).toBe(true);
      if (!ended) expect(await waiting()).toBe(0);
      t.close();
      if (!ended) { expect(n).toBeGreaterThan(5); break; }
    }
  });

  it("into another index leaves no list behind: the old vectors are not in this one", async () => {
    const w = await world();
    t.seed("a", { vector_ids: JSON.stringify(newVectorIds("a", 2)) });
    await runBatch(t.env);
    expect(w.index.size).toBeGreaterThan(0);
    expect(await waiting()).toBe(0);
  });

  it("started over at once, deletes what the stopped one had just written, also when the index does not show that yet", async () => {
    const w = await world();
    t.seed("a", { created_at: 1, updated_at: 1 });
    await runBatch(t.env);
    const first = [...w.index.keys()];
    expect(first.length).toBeGreaterThan(0);
    first.forEach(v => w.index.delete(v));
    await runBatch(t.env, DEFAULTS, true);
    first.forEach(v => w.index.set(v, "a"));
    await later(2);
    expect(await orphans(w.index)).toEqual([]);
    expect(await waiting()).toBe(0);
  });

  it("resumed at once after a batch that ended anywhere, loses none of what that one wrote and the index shows late", async () => {
    for (let n = 0; ; n++) {
      const w = await world();
      for (const id of ["a", "b"]) t.seed(id, { vector_ids: w.vectors(id) });
      // Under way for a long time: neither its start nor a note is recent.
      await t.env.OAUTH_KV.put(MIGRATION_KEY, JSON.stringify({ model: DEFAULTS.EMBEDDING_MODEL, startedAt: 1, cursorCreatedAt: null, cursorId: null, processed: 0, failed: 0, totalAtStart: 2 }));
      const { ended, calls } = await endedAfter(t.env, n, env => runBatch(env));
      // What reached its note: an upload that ended before that is in no list, here or anywhere.
      const unlisted = await orphans(w.index);
      const late = [...w.index].filter(([v]) => !v.startsWith("v-") && !unlisted.includes(v));
      late.forEach(([v]) => w.index.delete(v));
      await runBatch(t.env);
      late.forEach(([v, note]) => w.index.set(v, note));
      await later(2);
      const left = await orphans(w.index);
      expect(late.filter(([v]) => left.includes(v)), `ended after ${n}: ${calls.at(-1)?.slice(0, 80)}`).toEqual([]);
      expect(await waiting()).toBe(0);
      t.close();
      if (!ended) { expect(n).toBeGreaterThan(5); break; }
    }
  });

  it("two batches at once: the one that ends first keeps the list of the one that began after it saved its place", async () => {
    const w = await world();
    for (const id of ["a", "b"]) t.seed(id, { vector_ids: w.vectors(id) });
    // The other one began, and ended halfway: these are in the index and on no note.
    const theirs = JSON.parse(w.vectors("b")) as string[];
    const { put } = t.env.OAUTH_KV;
    t.env.OAUTH_KV.put = (async (k: string, ...rest: [any]) => {
      await put.call(t.env.OAUTH_KV, k, ...rest);
      if (k !== MIGRATION_KEY) return;
      t.env.OAUTH_KV.put = put;
      await rebuildReplaces(t.env, [{ entryId: "b", vectorIds: theirs }]);
    }) as any;
    await runBatch(t.env);
    expect(await t.all(`SELECT value FROM sign_in_state WHERE name = 'VECTORS_TO_DELETE:rebuild'`)).toEqual([{ value: JSON.stringify([{ entryId: "b", vectorIds: theirs }]) }]);
    await later(2);
    expect(await orphans(w.index)).toEqual([]);
    expect(await waiting()).toBe(0);
  });

  it("a batch clears its own list only, also when the other one replaces the very same vectors", async () => {
    await world();
    const same = [{ entryId: "a", vectorIds: ["v-a-0"] }];
    const first = await rebuildReplaces(t.env, same), second = await rebuildReplaces(t.env, same);
    expect([first.afterHalfOne, second.afterHalfOne]).toEqual([false, true]);
    const list = async () => (await t.all<{ value: string }>(`SELECT value FROM sign_in_state WHERE name = 'VECTORS_TO_DELETE:rebuild'`))[0].value;
    await rebuildReplaced(t.env, first.mark);
    expect(await list()).toBe(JSON.stringify(same));
    await rebuildReplaced(t.env, second.mark);
    expect(await list()).toBe("[]");
  });

  it("writes KV once a batch: a full index is almost 500 batches, and the free plan has 1,000 writes a day for everything", async () => {
    const w = await world();
    for (let i = 0; i < 20; i++) t.seed(`n${i}`, { vector_ids: w.vectors(`n${i}`, 1) });
    const put = vi.spyOn(t.env.OAUTH_KV, "put"), prepare = vi.spyOn(t.env.DB, "prepare");
    await runBatch(t.env);
    expect(put.mock.calls.map(([k]) => k)).toEqual(["migration:embedding"]);
    expect(prepare.mock.calls.length).toBeLessThanOrEqual(45);
  });
});

/** Cloudflare shows a vector only some time after it was written, and a delete before that must not be the last word. */
describe("a vector that was written a moment ago", () => {
  /** In the index, and not shown until `show()`. A delete sent before that has no effect: the worst case. */
  async function unseen(note: string) {
    const w = await world();
    const ids = newVectorIds(note, 2);
    return { ...w, ids, show: () => ids.forEach(v => w.index.set(v, note)) };
  }

  it("is deleted by a later night when its note was deleted for good at once", async () => {
    const w = await unseen("a");
    t.seed("a", { vector_ids: JSON.stringify(w.ids) });
    await forgetEntry("a", t.env, change(), { reason: "forget", config: DEFAULTS }, t.roots.ownerPersonalWorkspaceId);
    const { nonce } = (await t.one<{ nonce: string }>(`SELECT nonce FROM entries_trash`))!;
    expect(await deleteForever(t.env, "a", change(), t.roots.ownerPersonalWorkspaceId, nonce)).toMatchObject({ status: "deleted" });
    w.show();
    await later(2);
    expect([...w.index.keys()]).toEqual([]);
    expect(await waiting()).toBe(0);
  });

  it("is deleted by a later night when its upload was thrown away", async () => {
    const w = await unseen("a");
    await discardUpload(t.env, "a", w.ids);
    w.show();
    await later(2);
    expect([...w.index.keys()]).toEqual([]);
  });

  it("waits an hour for it, and then the list goes too", async () => {
    const w = await unseen("a");
    await deleteOrQueueEntryVectors(t.env, [{ entryId: "a", vectorIds: w.ids }]);
    await drainPendingVectorDeletes(t.env);
    expect(await waiting()).toBe(1);
    await later(2);
    expect(await waiting()).toBe(0);
  });

  it("asks for its delete at once as well, and never for one that a live note lists or that is not surely the note's", async () => {
    const w = await unseen("a");
    const asked: string[] = [];
    (t.env.VECTORIZE as any).deleteByIds = async (ids: string[]) => { asked.push(...ids); return {}; };
    await deleteOrQueueEntryVectors(t.env, [{ entryId: "a", vectorIds: [w.ids[0], "a-chunk-0", newVectorIds("other", 1)[0]] }]);
    expect(asked).toEqual([w.ids[0]]);
    t.seed("a", { vector_ids: JSON.stringify([w.ids[1]]) });
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: [w.ids[1]] }]);
    await later(2);
    expect(asked).not.toContain(w.ids[1]);
  });
});

describe("the list of what the index did not show", () => {
  it("costs no KV write, and one night takes many", async () => {
    const w = await world();
    const put = vi.spyOn(t.env.OAUTH_KV, "put");
    const ids = Array.from({ length: 60 }, (_, i) => newVectorIds(`n${i}`, 1)[0]);
    for (const [i, v] of ids.entries()) await deleteOrQueueEntryVectors(t.env, [{ entryId: `n${i}`, vectorIds: [v] }]);
    expect(put).not.toHaveBeenCalled();
    expect(await waiting()).toBe(60);
    ids.forEach((v, i) => w.index.set(v, `n${i}`));
    await later(2);
    expect([...w.index.keys()]).toEqual([]);
    expect(await waiting()).toBe(0);
  });

  it("is taken oldest first, up to the night's share, and stays when the index is down", async () => {
    const w = await world();
    for (const n of ["a", "b"]) await deleteOrQueueEntryVectors(t.env, [{ entryId: n, vectorIds: newVectorIds(n, 3) }]);
    const read = vi.spyOn(t.env.VECTORIZE, "getByIds").mockRejectedValueOnce(new Error("index down"));
    await later(2);
    expect(await waiting()).toBe(2);
    read.mockClear();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * HOUR });
    await drainPendingVectorDeletes(t.env, 4);
    expect(read.mock.calls.flatMap(([v]) => v)).toHaveLength(3);
    expect(await waiting()).toBe(1);
    await drainPendingVectorDeletes(t.env, 2); // Larger than the share: taken in parts, never for ever in the way.
    await drainPendingVectorDeletes(t.env, 2);
    expect(await waiting()).toBe(0);
    expect(w.index.size).toBe(0);
  });

  it("counts against the night's share also when the list cannot be taken away after its vectors", async () => {
    const w = await world();
    const [a, b] = ["a", "b"].map((n) => { const ids = newVectorIds(n, 3); return [{ entryId: n, vectorIds: ids }]; });
    await deleteOrQueueEntryVectors(t.env, a);
    await persistPendingVectorDeletes(t.env, b);
    for (const [{ entryId, vectorIds }] of [a, b]) vectorIds.forEach(v => w.index.set(v, entryId));
    await t.sqlite.db.prepare(`CREATE TRIGGER no_delete BEFORE DELETE ON sign_in_state BEGIN SELECT RAISE(ABORT, 'busy'); END`).run();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * HOUR });
    await drainPendingVectorDeletes(t.env, 3);
    expect([...w.index.values()]).toEqual(["b", "b", "b"]);
    await t.sqlite.db.prepare(`DROP TRIGGER no_delete`).run();
    await drainPendingVectorDeletes(t.env, 6);
    expect(w.index.size).toBe(0);
    expect(await waiting()).toBe(0);
  });

  it("goes to the other queue when the database takes no more today", async () => {
    await world();
    await t.sqlite.db.prepare(`DROP TABLE sign_in_state`).run();
    await deleteOrQueueEntryVectors(t.env, [{ entryId: "a", vectorIds: newVectorIds("a", 1) }]);
    expect((await t.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys).toHaveLength(1);
  });
});

describe("a delete that fails", () => {
  it("of an upload that was thrown away is tried again at night", async () => {
    const w = await world();
    const ids = newVectorIds("a", 2);
    ids.forEach(v => w.index.set(v, "a"));
    const works = t.env.VECTORIZE.deleteByIds;
    (t.env.VECTORIZE as any).deleteByIds = async () => { throw new Error("index down"); };
    await discardUpload(t.env, "a", ids);
    (t.env.VECTORIZE as any).deleteByIds = works;
    await drainPendingVectorDeletes(t.env);
    expect([...w.index.keys()]).toEqual([]);
  });

  it("is nowhere only logged: every delete goes through the queue, or keeps the list it wrote ahead", () => {
    const src = fileURLToPath(new URL("../../src/", import.meta.url).href);
    const direct = (readdirSync(src, { recursive: true }) as string[])
      .filter(f => f.endsWith(".ts") && f !== "vectorize/batch.ts" && /\bdeleteEntryVectors\(/.test(readFileSync(src + f, "utf8")));
    expect(direct).toEqual([]);
  });
});
