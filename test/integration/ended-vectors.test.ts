/** Notes that go for good take their vectors with them, wherever the run or request that deletes them ends. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { forgetEntry } from "../../src/capture/lifecycle";
import { DEFAULTS } from "../../src/config";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { deleteForever, restoreEntry } from "../../src/memory/trash";
import { createMember } from "../../src/lib/team-admin";
import { drainPendingVectorDeletes, persistPendingVectorDeletes } from "../../src/vectorize/batch";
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
