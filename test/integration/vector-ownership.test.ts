import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";
import { importExportPayload } from "../../src/entries/import";
import { forgetEntry } from "../../src/capture/lifecycle";
import { deleteEntryVectors, drainPendingVectorDeletes, persistPendingVectorDeletes } from "../../src/vectorize/batch";
import { MAX_ENTRY_ID_BYTES, newVectorIds } from "../../src/vectorize/ids";
import { DEFAULTS } from "../../src/config";
import { VECTORIZE_DELETE_MAX_IDS_PER_CALL, VECTORIZE_GET_BY_IDS_BATCH } from "../../src/constants";

// T-0089.1.1 close-out, final round. (1) Every id an entry can be created with leaves room for the
// per-upload vector suffix inside Vectorize's 64-byte id limit. (2) No path deletes a vector unless
// the vector's own metadata.parentId names the entry being removed.

let t: TrashEnv;
afterEach(() => t?.close());

const bytes = (s: string) => new TextEncoder().encode(s).length;
const entry = (id: string) => ({ id, content: `memory ${id}`, source: "api", created_at: 1000 });

describe("entry ids leave room for the vector suffix", () => {
  it("every id within MAX_ENTRY_ID_BYTES fits in 64 bytes with the largest suffix (a 6-digit chunk index)", () => {
    for (const id of ["a".repeat(MAX_ENTRY_ID_BYTES), "é".repeat(MAX_ENTRY_ID_BYTES / 2), "€".repeat(Math.floor(MAX_ENTRY_ID_BYTES / 3))]) {
      expect(bytes(id)).toBeLessThanOrEqual(MAX_ENTRY_ID_BYTES);
      const ids = newVectorIds(id, 1_000_000);
      expect(bytes(ids[ids.length - 1])).toBeLessThanOrEqual(64);
    }
  });

  it("a legacy row whose id is already too long (3.7 had no bound) still gets vector ids within 64 bytes", () => {
    for (const v of newVectorIds("x".repeat(200), 3)) expect(bytes(v)).toBeLessThanOrEqual(64);
  });

  it("import keeps an id within the bound and maps a longer one to a minted id, reported as {id, original_id}", async () => {
    t = await makeTrashEnv();
    const ws = { workspaceId: t.roots.ownerPersonalWorkspaceId, actorId: t.roots.ownerUserId };
    const fits = "k".repeat(MAX_ENTRY_ID_BYTES), long = "L".repeat(MAX_ENTRY_ID_BYTES + 1), wide = "€".repeat(21);
    const s1 = await importExportPayload(t.env, { entries: [entry(fits), entry(long), entry(wide)] }, { writeCtx: ws });
    expect(s1.imported).toBe(3);
    expect(s1.results).toContainEqual({ id: fits, status: "imported" });
    const mapped = s1.results.filter((r: any) => r.original_id) as { id: string; original_id: string }[];
    expect(mapped.map((r) => r.original_id).sort()).toEqual([long, wide].sort());
    for (const r of mapped) expect(bytes(r.id)).toBeLessThanOrEqual(MAX_ENTRY_ID_BYTES);
    // Deterministic, so a re-import of the same export skips instead of duplicating.
    const s2 = await importExportPayload(t.env, { entries: [entry(long)] }, { writeCtx: ws });
    expect(s2).toMatchObject({ imported: 0, skipped: 1 });
    // Every id in the table leaves room for the suffix.
    for (const r of await t.all<{ id: string }>(`SELECT id FROM entries`)) expect(bytes(r.id), r.id).toBeLessThanOrEqual(MAX_ENTRY_ID_BYTES);
  });

  it("an edge in the same export that names a long id follows it to the minted id", async () => {
    t = await makeTrashEnv();
    const ws = { workspaceId: t.roots.ownerPersonalWorkspaceId, actorId: t.roots.ownerUserId };
    const long = "L".repeat(MAX_ENTRY_ID_BYTES + 5);
    const s = await importExportPayload(t.env, {
      entries: [entry(long), entry("short")],
      edges: [{ source_id: long, target_id: "short", type: "relates_to", weight: 1, provenance: "explicit", created_at: 1000 }],
    }, { writeCtx: ws });
    const minted = (s.results.find((r: any) => r.original_id === long) as any).id as string;
    expect(s.edges_imported).toBe(1);
    const edge = await t.one<{ source_id: string; target_id: string }>(`SELECT source_id, target_id FROM edges`);
    expect([edge!.source_id, edge!.target_id].sort()).toEqual([minted, "short"].sort());
  });
});

describe("a vector is deleted only by the entry its parentId names", () => {
  function vectorStore(t: TrashEnv, seeded: { id: string; parentId?: string }[]) {
    const store = new Map(seeded.map((v) => [v.id, v.parentId === undefined ? {} : { parentId: v.parentId }]));
    (t.env.VECTORIZE as any).getByIds = async (ids: string[]) => {
      if (ids.length > 20) throw new Error("getByIds takes at most 20 ids");
      return ids.filter((i) => store.has(i)).map((i) => ({ id: i, values: [], metadata: store.get(i) }));
    };
    (t.env.VECTORIZE as any).deleteByIds = async (ids: string[]) => { if (ids.length > 100) throw new Error("deleteByIds takes at most 100 ids"); ids.forEach((i) => store.delete(i)); return {}; };
    return store;
  }

  it("deleteEntryVectors keeps another entry's vector, deletes the owner's, and a metadata-less vector only under its own id", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, [
      { id: "x-chunk-0", parentId: "x-chunk-0" }, // another entry's own vector, under a name x's chunk 0 also had
      { id: "x-chunk-1", parentId: "x" },
      { id: "x" }, // 3.7-era, no metadata: its id is the owner's own
      { id: "y" }, // no metadata, some other id
    ]);
    await deleteEntryVectors(t.env, [{ entryId: "x", vectorIds: ["x-chunk-0", "x-chunk-1", "x", "y"] }]);
    expect([...store.keys()].sort()).toEqual(["x-chunk-0", "y"]);
  });

  it("checks in batches of at most 20 (Vectorize's getByIds limit)", async () => {
    t = await makeTrashEnv();
    const ids = Array.from({ length: 45 }, (_, i) => `z:${"0".repeat(8)}:${i}`);
    const store = vectorStore(t, ids.map((id) => ({ id, parentId: "z" })));
    await deleteEntryVectors(t.env, [{ entryId: "z", vectorIds: ids }]);
    expect(store.size).toBe(0);
  });

  it("a queue of more than 100 ids is drained: Vectorize refuses more in one deleteByIds", async () => {
    t = await makeTrashEnv();
    const ids = Array.from({ length: 250 }, (_, i) => `q:${i}`);
    const store = vectorStore(t, ids.map((id) => ({ id, parentId: "q" })));
    await persistPendingVectorDeletes(t.env, [{ entryId: "q", vectorIds: ids }]);
    await drainPendingVectorDeletes(t.env);
    expect(store.size).toBe(0);
    expect((await t.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys).toEqual([]);
  });

  it("FX3 finding 2: a call with no cap still deletes everything and reports done", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, [{ id: "x", parentId: "x" }, { id: "y", parentId: "y" }]);
    const result = await deleteEntryVectors(t.env, [
      { entryId: "x", vectorIds: ["x"] },
      { entryId: "y", vectorIds: ["y"] },
    ]);
    expect(store.size).toBe(0);
    expect(result).toEqual({ done: true, remaining: [] });
  });

  it("FX3 finding 2: a capped call processes only maxIds ids and reports the rest as remaining, grouped by owner", async () => {
    t = await makeTrashEnv();
    const xIds = Array.from({ length: 3 }, (_, i) => `x:${i}`);
    const yIds = Array.from({ length: 3 }, (_, i) => `y:${i}`);
    const store = vectorStore(t, [...xIds, ...yIds].map((id) => ({ id, parentId: id.startsWith("x") ? "x" : "y" })));
    const result = await deleteEntryVectors(
      t.env,
      [{ entryId: "x", vectorIds: xIds }, { entryId: "y", vectorIds: yIds }],
      { maxIds: 4 },
    );
    // Only the first 4 of the 6 ids (claim order: x:0, x:1, x:2, y:0) were checked and deleted.
    expect(store.size).toBe(2);
    expect([...store.keys()].sort()).toEqual(["y:1", "y:2"]);
    expect(result.done).toBe(false);
    expect(result.remaining).toEqual([{ entryId: "y", vectorIds: ["y:1", "y:2"] }]);
  });

  it("FX3 finding 2: a member-removal-sized delete (~20k vectors) stays far under the platform's 1,000-subrequest ceiling when capped", async () => {
    t = await makeTrashEnv();
    const ids = Array.from({ length: 20_000 }, (_, i) => `m:${i}`);
    const store = vectorStore(t, ids.map((id) => ({ id, parentId: "m" })));
    let getByIdsCalls = 0;
    const realGetByIds = (t.env.VECTORIZE as any).getByIds.bind(t.env.VECTORIZE);
    (t.env.VECTORIZE as any).getByIds = async (batch: string[]) => { getByIdsCalls++; return realGetByIds(batch); };

    const result = await deleteEntryVectors(t.env, [{ entryId: "m", vectorIds: ids }], { maxIds: VECTORIZE_DELETE_MAX_IDS_PER_CALL });

    const expectedCalls = Math.ceil(VECTORIZE_DELETE_MAX_IDS_PER_CALL / VECTORIZE_GET_BY_IDS_BATCH);
    expect(getByIdsCalls).toBe(expectedCalls);
    expect(getByIdsCalls + VECTORIZE_DELETE_MAX_IDS_PER_CALL / 100).toBeLessThan(100); // with the deleteByIds calls; nowhere near the 1,000 ceiling
    expect(result.done).toBe(false);
    expect(store.size).toBe(20_000 - VECTORIZE_DELETE_MAX_IDS_PER_CALL);
  });

  it("FX3 finding 2: leftover ids from a capped call survive a persist/drain round trip", async () => {
    t = await makeTrashEnv();
    const ids = Array.from({ length: 10 }, (_, i) => `m:${i}`);
    const store = vectorStore(t, ids.map((id) => ({ id, parentId: "m" })));

    const first = await deleteEntryVectors(t.env, [{ entryId: "m", vectorIds: ids }], { maxIds: 4 });
    expect(first.done).toBe(false);
    await persistPendingVectorDeletes(t.env, first.remaining);
    // The 4 checked ids are gone; the other 6 are untouched and still pending.
    expect(store.size).toBe(6);

    // Draining with a cap big enough to finish clears the KV entry and the rest of the vectors.
    await drainPendingVectorDeletes(t.env, 6);
    expect(store.size).toBe(0);

    // A second drain with nothing pending is a no-op, not an error.
    await drainPendingVectorDeletes(t.env, 6);
    expect(store.size).toBe(0);
  });

  const QUEUE = "vectorize:pending-deletes";
  const queued = async () => {
    const { keys } = await t.env.OAUTH_KV.list({ prefix: QUEUE });
    return Object.fromEntries(await Promise.all(keys.map(async (k) => [k.name, JSON.parse((await t.env.OAUTH_KV.get(k.name))!)])));
  };

  it("queueing never reads the queue: with KV reads down, both batches are kept, each under its own key", async () => {
    t = await makeTrashEnv();
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0"] }]);
    const kv = t.env.OAUTH_KV as any;
    const get = kv.get;
    kv.get = async () => { throw new Error("KV is down"); };
    await persistPendingVectorDeletes(t.env, [{ entryId: "b", vectorIds: ["b:0"] }]);
    kv.get = get;
    const q = await queued();
    expect(Object.keys(q).every((k) => k.startsWith(`${QUEUE}:`))).toBe(true);
    expect(Object.values(q).flat()).toEqual([{ entryId: "a", vectorIds: ["a:0"] }, { entryId: "b", vectorIds: ["b:0"] }]);
  });

  it("the drain finishes the old single queue key and the per-batch keys alike, deleting each key once its vectors are", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, [{ id: "old:0", parentId: "old" }, { id: "a:0", parentId: "a" }, { id: "b:0", parentId: "b" }]);
    await t.env.OAUTH_KV.put(QUEUE, JSON.stringify([{ entryId: "old", vectorIds: ["old:0"] }]));
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0"] }]);
    await persistPendingVectorDeletes(t.env, [{ entryId: "b", vectorIds: ["b:0"] }]);
    await drainPendingVectorDeletes(t.env);
    expect(store.size).toBe(0);
    expect(await queued()).toEqual({});
  });

  it("a vector delete that fails keeps its key, and the next drain finishes it", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, [{ id: "a:0", parentId: "a" }]);
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0"] }]);
    const vec = t.env.VECTORIZE as any;
    const del = vec.deleteByIds;
    vec.deleteByIds = async () => { throw new Error("Vectorize is down"); };
    vi.spyOn(console, "error").mockImplementation(() => {});
    await drainPendingVectorDeletes(t.env);
    expect(Object.values(await queued())).toEqual([[{ entryId: "a", vectorIds: ["a:0"] }]]);
    vec.deleteByIds = del;
    await drainPendingVectorDeletes(t.env);
    expect(store.size).toBe(0);
    expect(await queued()).toEqual({});
    vi.restoreAllMocks();
  });

  it("an ID queued a moment ago waits while its note still lists it, and one a note keeps is let go later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      t = await makeTrashEnv();
      const store = vectorStore(t, [{ id: "a:0", parentId: "a" }, { id: "b:0", parentId: "b" }]);
      t.seed("a", { vector_ids: '["a:0"]' });
      t.seed("b", { vector_ids: '["b:0"]' });
      await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0"] }]);
      await persistPendingVectorDeletes(t.env, [{ entryId: "b", vectorIds: ["b:0"] }]);
      // A drain between the queueing and the write that empties the row, then the run ends.
      await drainPendingVectorDeletes(t.env);
      expect(Object.keys(await queued())).toHaveLength(2);
      await t.sqlite.db.prepare(`UPDATE entries SET vector_ids = '[]' WHERE id = 'a'`).run();
      vi.setSystemTime(Date.now() + 24 * 3_600_000);
      await drainPendingVectorDeletes(t.env);
      expect([...store.keys()]).toEqual(["b:0"]);
      expect(await queued()).toEqual({});
    } finally { vi.useRealTimers(); }
  });

  it("a drain cut short keeps the time of what it writes back, and what still waits for its note", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      t = await makeTrashEnv();
      vectorStore(t, ["a:0", "a:1"].map((id) => ({ id, parentId: "a" })));
      t.seed("a", { vector_ids: '["a:0","a:1"]' });
      await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0", "a:1"] }]);
      await drainPendingVectorDeletes(t.env, 1);
      expect(Object.values(await queued()).flat().flatMap((o: any) => o.vectorIds).sort()).toEqual(["a:0", "a:1"]);
      vi.setSystemTime(Date.now() + 2 * 3_600_000);
      await drainPendingVectorDeletes(t.env);
      expect(await queued()).toEqual({});
    } finally { vi.useRealTimers(); }
  });

  it("an unreadable queue key is dropped, not retried forever ahead of the others", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, [{ id: "a:0", parentId: "a" }]);
    await t.env.OAUTH_KV.put(QUEUE, "not json");
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0"] }]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await drainPendingVectorDeletes(t.env);
    vi.restoreAllMocks();
    expect(store.size).toBe(0);
    expect(await queued()).toEqual({});
  });

  it("a key of the wrong shape is dropped so it cannot block the keys behind it; a look-alike key is left alone", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, [{ id: "a:0", parentId: "a" }]);
    await t.env.OAUTH_KV.put(`${QUEUE}:0-bad`, JSON.stringify([{ entryId: 1, vectorIds: "a:0" }]));
    await t.env.OAUTH_KV.put(`${QUEUE}-other`, JSON.stringify([{ entryId: "a", vectorIds: ["a:0"] }]));
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0"] }]);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await drainPendingVectorDeletes(t.env);
    expect(err).toHaveBeenCalledWith(expect.stringContaining(`${QUEUE}:0-bad`));
    expect(log).toHaveBeenCalledWith(expect.stringContaining("2 key(s)"));
    vi.restoreAllMocks();
    expect(store.size).toBe(0);
    expect(Object.keys(await queued())).toEqual([`${QUEUE}-other`]);
  });

  it("FX3 finding 2: a drain that is itself capped short writes back only what is still left", async () => {
    t = await makeTrashEnv();
    const ids = Array.from({ length: 10 }, (_, i) => `m:${i}`);
    vectorStore(t, ids.map((id) => ({ id, parentId: "m" })));
    await persistPendingVectorDeletes(t.env, [{ entryId: "m", vectorIds: ids }]);

    await drainPendingVectorDeletes(t.env, 4);
    expect(Object.values(await queued())).toEqual([[{ entryId: "m", vectorIds: ids.slice(4) }]]);
  });

  it("the id cap is shared across keys: a drain stops once it is spent and leaves later keys untouched", async () => {
    t = await makeTrashEnv();
    const store = vectorStore(t, ["a:0", "a:1", "b:0", "b:1"].map((id) => ({ id, parentId: id[0] })));
    await persistPendingVectorDeletes(t.env, [{ entryId: "a", vectorIds: ["a:0", "a:1"] }]);
    await persistPendingVectorDeletes(t.env, [{ entryId: "b", vectorIds: ["b:0", "b:1"] }]);
    await drainPendingVectorDeletes(t.env, 2);
    expect(store.size).toBe(2);
    expect(Object.values(await queued())).toHaveLength(1);
  });

  it("forgetting a legacy row whose listed chunk id is another entry's own vector leaves that vector alone", async () => {
    t = await makeTrashEnv();
    t.seed("x", { vector_ids: '["x","x-chunk-0"]' });
    t.seed("x-chunk-0", { vector_ids: '["x-chunk-0"]' });
    const store = vectorStore(t, [{ id: "x", parentId: "x" }, { id: "x-chunk-0", parentId: "x-chunk-0" }]);
    await forgetEntry("x", t.env, { actorId: "u", channel: "rest" }, { reason: "forget", config: DEFAULTS, purge: false }, t.roots.ownerPersonalWorkspaceId);
    expect(store.has("x-chunk-0")).toBe(true);
    expect(store.has("x")).toBe(false);
  });
});

describe("structural", () => {
  const SRC = join(__dirname, "../../src");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
  const all = files(SRC).map((p) => ({ file: p.slice(SRC.length + 1).replace(/\\/g, "/"), src: readFileSync(p, "utf8") }));

  it("every Vectorize delete goes through the parentId-checked helper", () => {
    for (const f of all) {
      if (f.file === "vectorize/batch.ts") continue;
      expect(f.src, f.file).not.toMatch(/\.deleteByIds\(/);
      expect(f.src, f.file).not.toMatch(/\bdeleteVectorIds\b/);
    }
    const batch = all.find((f) => f.file === "vectorize/batch.ts")!.src;
    expect(batch).not.toMatch(/export async function deleteVectorIds/);
    expect(batch).toMatch(/export async function deleteEntryVectors/);
  });

  it("import bounds caller-chosen ids with the shared constant", () => {
    expect(all.find((f) => f.file === "entries/import.ts")!.src).toMatch(/await boundedEntryId\(parsed\.row\.id\)/);
    expect(all.find((f) => f.file === "vectorize/ids.ts")!.src).toMatch(/if \(byteLength\(id\) <= MAX_ENTRY_ID_BYTES\) return id;/);
  });
});
