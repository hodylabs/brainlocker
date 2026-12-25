/** The nightly passes that go through many notes save as they go: a run that ends halfway keeps what it did. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { classifyRecentUnsorted } from "../../src/capture/classify";
import { DEFAULTS } from "../../src/config";
import { runInsightAccrual } from "../../src/insight/candidates";
import { runNightlyVectorizePending } from "../../src/vectorize/pending";
import { readWhenCursor, runWhenExtractPass } from "../../src/when/pass";
import { endedAfter } from "../helpers/ended";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";

let t: TrashEnv;
afterEach(() => { t?.close(); vi.restoreAllMocks(); });

const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
const OLD = Date.now() - 3_600_000;
const count = async (sql: string) => (await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`))!.n;
const answering = (text: string) => ({
  run: async (_model: string, input: any) => {
    if (!input.messages) return { data: [].concat(input.text).map(() => new Array(512).fill(0.1)) };
    if (!input.stream) return { response: text };
    return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ response: text })}\n\ndata: [DONE]\n\n`)); c.close(); } });
  },
});

/** Ends `work` after 0, 1, 2 ... calls, each time in a new world, and checks what is left. `whole`: this one was not ended. */
async function endedEverywhere(env: () => Promise<any>, work: (env: any) => Promise<unknown>, check: (calls: string[], at: string, whole: boolean) => Promise<void>) {
  for (let n = 0; ; n++) {
    const { ended, calls } = await endedAfter(await env(), n, work);
    await check(calls, `ended after ${n}`, !ended);
    t.close();
    if (!ended) return calls;
  }
}
const made = (calls: string[], what: string) => calls.filter(c => c === what).length;

describe("a nightly pass that is ended halfway", () => {
  it("is looked at only when what it had asked for is done, however long that takes", async () => {
    let done = false;
    const slow = { get: () => new Promise<void>(r => setTimeout(() => { done = true; r(); }, 50)) };
    const { ended } = await endedAfter({ OAUTH_KV: slow, DB: {}, VECTORIZE: {}, AI: {} } as any, 1, e => Promise.all([e.OAUTH_KV.get(), e.OAUTH_KV.get()]));
    expect([ended, done]).toEqual([true, true]);
  });

  it("indexing: at most the last upload is unknown to its note", async () => {
    const calls = await endedEverywhere(async () => {
      t = await makeTrashEnv();
      for (let i = 0; i < 6; i++) t.seed(`n${i}`, { content: `waiting note ${i}`, created_at: OLD + i });
      return t.env;
    }, e => runNightlyVectorizePending(e, DEFAULTS), async (calls, at, whole) => {
      const indexed = await count(`entries WHERE vector_ids <> '[]'`);
      expect(made(calls, "vectorize.upsert") - indexed, at).toBeLessThanOrEqual(1);
      if (whole) expect(indexed).toBe(6);
    });
    expect(made(calls, "vectorize.upsert")).toBe(6);
  });

  it("sorting: at most five notes are asked about again", async () => {
    const calls = await endedEverywhere(async () => {
      t = await makeTrashEnv();
      for (let i = 0; i < 10; i++) t.seed(`n${i}`, { content: `unsorted note ${i}`, created_at: OLD + i });
      return { ...t.env, AI: answering(`{"importance":3,"canonical":false,"kind":"semantic"}`) };
    }, e => classifyRecentUnsorted(e, async () => DEFAULTS), async (calls, at, whole) => {
      const sorted = await count(`entries WHERE tags LIKE '%"kind:%'`);
      expect(made(calls, "ai.run") - sorted, at).toBeLessThanOrEqual(5);
      if (whole) expect(sorted).toBe(10);
    });
    expect(made(calls, "ai.run")).toBe(10);
  });

  it("dates: at most five notes are asked about again, and none is passed over", async () => {
    const due = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const calls = await endedEverywhere(async () => {
      t = await makeTrashEnv();
      for (let i = 0; i < 12; i++) t.seed(`n${String(i).padStart(2, "0")}`, { content: `call them back ${i}`, tags: '["task"]', created_at: OLD + i });
      return { ...t.env, AI: answering(`{"is_commitment":true,"what":"call","due_at":"${due}","kind":"due","confidence":0.9}`) };
    }, e => runWhenExtractPass(e, ctx), async (calls, at, whole) => {
      const dated = await count(`entries WHERE when_at IS NOT NULL`);
      expect(made(calls, "ai.run") - dated, at).toBeLessThanOrEqual(5);
      if (whole) expect(dated).toBe(12);
      const cursor = await readWhenCursor(t.env);
      expect(await count(`entries WHERE when_at IS NULL AND created_at <= ${cursor?.createdAt ?? 0}`), at).toBe(0);
    });
    expect(made(calls, "ai.run")).toBe(12);
  });

  it("pairs for insights: the first half is kept, and the next night goes on after it", async () => {
    const long = "a thought that is long enough to be worth holding against another one, about the garden and the house";
    let queries = 0;
    let cut = 0;
    const world = async () => {
      t = await makeTrashEnv();
      for (let i = 0; i < 25; i++) t.seed(`n${String(i).padStart(2, "0")}`, { content: `${i} ${long}`, tags: '["garden"]', vector_ids: `["n${i}-0"]`, created_at: 1_000_000 + i * 40 * 86_400_000 });
      const at = (id: string) => `n${String(id.slice(1).split("-")[0]).padStart(2, "0")}`;
      const VECTORIZE = {
        ...t.env.VECTORIZE,
        getByIds: async (ids: string[]) => ids.map(id => ({ id, values: [Number(id.slice(1).split("-")[0])] })),
        query: async (values: number[]) => ({ matches: [{ id: "x", score: 0.95, metadata: { parentId: at(`n${(values[0] + 1) % 25}-0`) } }] }),
      };
      return { ...t.env, VECTORIZE } as any;
    };
    await endedEverywhere(world, e => runInsightAccrual(e, ctx), async (calls, at) => {
      queries = made(calls, "vectorize.query");
      if (queries === 20) cut = calls.length;
      const pairs = await count("insight_candidates");
      if (queries > 13) expect(pairs, at).toBeGreaterThanOrEqual(13);
    });
    expect(queries).toBe(25);

    const env = await world();
    // Ended among the queries of the second half.
    await endedAfter(env, cut, e => runInsightAccrual(e, ctx));
    const { calls } = await endedAfter(env, 10_000, e => runInsightAccrual(e, ctx));
    expect(made(calls, "vectorize.query")).toBe(12);
    expect(await count("insight_candidates")).toBe(25);
  });
});
