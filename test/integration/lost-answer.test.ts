/**
 * A save whose database call throws. It may have been stored all the same, with only the answer lost: then the note must stay
 * findable by meaning. If it was not stored, no text of it may stay in the index. Every place that uploads first is here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { approveRequest, listRequests } from "../../src/approvals/requests";
import { captureEntry } from "../../src/capture/entry";
import { applyStatus } from "../../src/capture/lifecycle";
import { appendToEntry, storeEntry, updateEntryContent } from "../../src/capture/store";
import { DEFAULTS } from "../../src/config";
import { CHUNK_MAX_CHARS } from "../../src/constants";
import type { Env } from "../../src/env";
import { restoreEntry } from "../../src/memory/trash";
import { revertEntry } from "../../src/memory/undo";
import { withHold } from "../../src/quarantine/tags";
import { drainPendingVectorDeletes } from "../../src/vectorize/batch";
import { runNightlyVectorizePending } from "../../src/vectorize/pending";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";

let w: ApprovalTeam;
let index: Map<string, any>;
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await w?.close(); });

/** The index takes a write at once and shows it only later, as Vectorize does. */
async function world() {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  index = new Map();
  // One vector for each text, also for a long note.
  const ai = w.ai.getMockImplementation()!;
  w.ai.mockImplementation(async (model: string, o?: any) => (o?.input ? { data: [o.input].flat().map(() => new Array(512).fill(0.1)) } : ai(model, o)));
  const put = async (list: any[]) => { for (const v of list) index.set(v.id, v); return { mutationId: "m" }; };
  Object.assign(w.env.VECTORIZE, {
    insert: put, upsert: put,
    getByIds: async (ids: string[]) => ids.flatMap(i => index.get(i)?.shown ? [index.get(i)] : []),
    deleteByIds: async (ids: string[]) => { for (const i of ids) index.delete(i); return { mutationId: "m" }; },
  });
}
const note = async (id: string, extra: Record<string, unknown> = {}, ws = w.sam.personal) => {
  index.set(`${id}-v`, { id: `${id}-v`, shown: true, metadata: { parentId: id } });
  await w.seed(w.sam, ws, { id, content: "the text before", vector_ids: `["${id}-v"]`, ...extra });
};
const version = (id: string, extra: Record<string, unknown>) => {
  const row = { entry_id: id, workspace_id: w.sam.personal, seq: 1, content: "the text before that", tags: "[]", state: "{}", actor_id: w.sam.id, channel: "rest", reason: "update", meta: "{}", valid_from: 500, created_at: 900, ...extra };
  return w.run(`INSERT INTO entry_versions (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
};

type How = "stored" | "not stored" | "stored, and the next reads fail";
/** The first write that lists vectors for a note throws: after it was stored, or instead. */
function breaking(how: How) {
  const real = w.env.DB as any;
  let thrown = false;
  const guard = async (sql: string, call: () => Promise<any>) => {
    if (thrown && how === "stored, and the next reads fail") throw new Error("D1_ERROR: overloaded");
    if (thrown || !/\b(UPDATE|INSERT INTO) entries\b[^;]*vector_ids/.test(sql)) return call();
    if (how !== "not stored") await call();
    thrown = true;
    throw new Error("D1_ERROR: Network connection lost.");
  };
  const statement = (sql: string, on: any): any => ({
    sql, on, bind: (...a: unknown[]) => statement(sql, on.bind(...a)),
    ...Object.fromEntries(["all", "run", "raw", "first"].map(m => [m, (...a: unknown[]) => guard(sql, () => on[m](...a))])),
  });
  const env = { ...w.env, DB: {
    prepare: (sql: string) => statement(sql, real.prepare(sql)),
    batch: (list: any[]) => guard(list.map(s => s.sql).join("; "), () => real.batch(list.map(s => s.on))),
    exec: (sql: string) => real.exec(sql),
  } } as unknown as Env;
  return { env, thrown: () => thrown };
}

const writer = () => ({ workspaceId: w.sam.personal, actorId: w.sam.id });
const change = () => ({ actorId: w.sam.id, channel: "rest" as const });
const append = (env: Env) => appendToEntry(env, "a", "", "one more line", [], "test", DEFAULTS, undefined, writer(), change(), undefined, w.sam.personal, w.ctx);
const undo = async (env: Env) => revertEntry(env, await w.as(w.sam), "a", change(), DEFAULTS, undefined, w.sam.personal);

const PLACES: Record<string, [prepare: () => Promise<unknown>, save: (env: Env) => Promise<unknown>]> = {
  "a first save": [() => note("a", { vector_ids: "[]" }), env => storeEntry(env, "a", "the text before", [], "test", 1, DEFAULTS, writer())],
  "the night that indexes what waits": [() => note("a", { vector_ids: "[]" }), env => runNightlyVectorizePending(env, DEFAULTS)],
  "an edit": [() => note("a"), env => updateEntryContent(env, "a", "the new text", DEFAULTS, undefined, undefined, writer(), change(), w.sam.personal)],
  "a short addition": [() => note("a"), append],
  "an addition to a long note": [() => note("a", { content: "long ".repeat(CHUNK_MAX_CHARS / 5) }), append],
  "a merge into an older note": [
    async () => {
      await note("a");
      w.query.mockResolvedValue({ matches: [{ id: "a-v", score: 0.958, metadata: { parentId: "a", workspace_id: w.sam.personal } }] });
      w.state.ai = JSON.stringify({ action: "merge", target_id: "a", merged_content: "the text before and the text that came later" });
    },
    env => captureEntry("the text that came later", [], "test", env, w.ctx, { ...DEFAULTS, AUTO_REWRITE_SIMILAR: "on" }, writer()),
  ],
  "a status that brings a note back": [() => note("a", { vector_ids: "[]", tags: '["status:deprecated"]' }), env => applyStatus("a", "canonical", env, change(), DEFAULTS, w.sam.personal)],
  "a restore from the trash": [
    () => w.run(`INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason, nonce)
      VALUES ('a', ?, ?, 'the text before', '{"created_at":1,"source":"test"}', '[]', '[]', 1, '', 'rest', 'forget', 'n')`, w.sam.personal, w.sam.id),
    async env => restoreEntry(env, await w.row(`SELECT * FROM entries_trash`), change(), DEFAULTS),
  ],
  "an undo, which also makes the merged note again": [
    async () => { await note("a"); await version("a", { reason: "merge", meta: JSON.stringify({ incoming: "the text merged in", incomingTags: [], incomingSource: "test" }) }); },
    undo,
  ],
  "an undo that releases a held note": [
    async () => {
      await note("a", { vector_ids: "[]", tags: JSON.stringify(withHold([], "instruction")) });
      await version("a", { content: null, prior_length: 15, reason: "status", meta: JSON.stringify({ hold: { reasons: ["instruction"], score: 1.8, signals: ["I1"] } }) });
      await version("a", { seq: 2, tags: JSON.stringify(withHold([], "instruction")) });
    },
    undo,
  ],
  "an approved edit": [
    async () => {
      await note("a", {}, w.team);
      expect((await w.rest(w.sam, "POST", "/update", { id: "a", content: "the text they asked for" })).status).toBe(202);
    },
    async env => {
      const gina = await w.as(w.gina);
      const [seen] = (await listRequests(w.env, gina, "to_review")).requests;
      return approveRequest(env, w.ctx, gina, seen.id, seen.version);
    },
  ],
};

const lists = async () => (await w.rows<{ id: string; vector_ids: string }>(`SELECT id, vector_ids FROM entries`)).map(r => ({ id: r.id, ids: JSON.parse(r.vector_ids) as string[] }));
/** What a note lists that the index does not have. */
const missing = async () => (await lists()).flatMap(r => r.ids).filter(v => !index.has(v));
async function save(place: string, how: How) {
  await world();
  await PLACES[place][0]();
  const before = await lists(), old = new Set(index.keys());
  const { env, thrown } = breaking(how);
  await expect(PLACES[place][1](env)).rejects.toThrow("Network connection lost");
  await w.flush();
  expect(thrown()).toBe(true);
  return { before, uploaded: () => [...index.keys()].filter(v => !old.has(v)) };
}

describe("the answer to a save is lost", () => {
  for (const place of Object.keys(PLACES)) {
    it(`${place}: it was stored, so all it lists stays in the index`, async () => {
      const { before, uploaded } = await save(place, "stored");
      expect(await lists()).not.toEqual(before);
      expect(uploaded().length).toBeGreaterThan(0);
      expect(await missing()).toEqual([]);
    });
    it(`${place}: it was not stored, so nothing of it stays in the index`, async () => {
      const { before, uploaded } = await save(place, "not stored");
      expect(await lists()).toEqual(before);
      expect(uploaded()).toEqual([]);
      expect(await missing()).toEqual([]);
    });
  }

  it("and the note cannot be asked either: the night decides, and keeps what it lists", async () => {
    const { uploaded } = await save("an edit", "stored, and the next reads fail");
    expect(uploaded().length).toBeGreaterThan(0);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 2 * 3_600_000 });
    await drainPendingVectorDeletes(w.env);
    expect(await missing()).toEqual([]);
    expect((await w.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys).toEqual([]);
  });
});

it("a waiting row that cannot be read is dropped, and the ones behind it are done the same night", async () => {
  await world();
  const old = Date.now() - 2 * 3_600_000;
  const row = (name: string, value: string, at: number) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, ?, '', ?)`, `VECTORS_TO_DELETE:${name}`, value, at);
  index.set("x:0123abcd:0", { id: "x:0123abcd:0", shown: true, metadata: { parentId: "x" } });
  await row("1", "{", old); await row("2", '{"not":"a list"}', old + 1); await row("3", '[{"entryId":"x","vectorIds":["x:0123abcd:0"]}]', old + 2);
  await drainPendingVectorDeletes(w.env);
  expect([...index.keys()]).toEqual([]);
  expect(await w.rows(`SELECT name FROM sign_in_state WHERE name LIKE 'VECTORS_TO_DELETE:%'`)).toEqual([]);
});
