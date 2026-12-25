import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../../src/config";
import { RERANK_BREAKER_FAILURES, RERANK_MODEL, RERANK_READY_KV_KEY } from "../../src/constants";
import type { Env } from "../../src/env";
import { embedMany } from "../../src/lib/ai";
import { aiPause, countAiUse, flushAiUse, flushAiUseAfter } from "../../src/lib/ai-budget";
import { probeReranker, rerankStep, resetRerankReadyMemo } from "../../src/recall/model-reranker";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { passagesOf, scoreReply } from "../helpers/rerank";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

// The two busiest users of the daily AI allowance, wired to the meter and the limit in src/lib/ai-budget.ts.
let sqlite: SqliteD1, kv: KVNamespace, kept: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { kept.push(p); } } as unknown as ExecutionContext;
const envWith = (run: (model: string, input: any) => Promise<unknown>) => {
  const ai = vi.fn(run);
  return { ai, env: makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, AI: { run: ai } as unknown as Ai }) };
};
const stored = async () =>
  Object.fromEntries(((await sqlite.db.prepare(`SELECT job, units FROM ai_usage`).all()).results as any[]).map(r => [r.job, r.units]));
const units = async (env: Env) => {
  await flushAiUse(env);
  return stored();
};
const match = (id: string, score: number) => ({ id, score, metadata: {} }) as any;
const step = (env: Env) => rerankStep({
  mode: "on", forced: false, env, ctx, config: DEFAULTS, query: "which plan did we choose", queryTokens: ["plan"], evidenceTokens: ["plan"],
  direct: [match("a", 0.9), match("b", 0.8), match("c", 0.7)], root: [],
  loadContent: async ids => new Map(ids.map(id => [id, `note ${id} about the plan`])),
});
const usedUp = async () => { throw new Error("4006: you have used up your daily free allocation of 10,000 neurons"); };

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  sqlite = makeSqliteD1(); kv = makeMemoryKV(); kept = [];
  await kv.put(RERANK_READY_KV_KEY, "1");
  resetRerankReadyMemo();
});
afterEach(() => { sqlite.close(); resetRerankReadyMemo(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("the meter", () => {
  it("counts embeddings as search, by the provider's token count", async () => {
    const { env } = envWith(async (_m, input) => ({ data: input.input.map(() => new Array(DEFAULTS.EMBEDDING_DIM).fill(0)), usage: { prompt_tokens: 1_000_000 } }));
    await embedMany(["a", "b"], "document", env, DEFAULTS);
    expect((await units(env)).search).toBeCloseTo(154, 3);
  });

  it("counts a ranking call", async () => {
    const { env } = envWith(async (_m, input) => ({ ...scoreReply(passagesOf(input).map((_, i) => i)), usage: { prompt_tokens: 1000, completion_tokens: 100 } }));
    expect((await step(env)).route).toBe("applied");
    await Promise.all(kept);
    expect((await units(env)).ranking).toBeCloseTo(18.182 + 2.7273, 3);
  });

  it("counts a ranking answer that comes after the timeout, because it is billed", async () => {
    vi.useFakeTimers();
    let answer!: (v: unknown) => void;
    const { env } = envWith(() => new Promise(resolve => { answer = resolve; }));
    const pending = step(env);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await pending).route).toBe("timeout");
    answer({ ...scoreReply([1, 2, 3]), usage: { prompt_tokens: 1000, completion_tokens: 0 } });
    await Promise.all(kept);
    expect((await units(env)).ranking).toBeCloseTo(18.182, 3);
  });

  it("waits 20 s for a late answer, and 25 s after a ranking call that never answers saves the other counts", async () => {
    vi.useFakeTimers();
    let answer!: (v: unknown) => void;
    const late = envWith(() => new Promise(resolve => { answer = resolve; }));
    const saveLate = flushAiUseAfter(late.env, ctx);
    const slow = step(late.env);
    await vi.advanceTimersByTimeAsync(20_000);
    await slow;
    saveLate();
    answer({ ...scoreReply([1, 2, 3]), usage: { prompt_tokens: 1000, completion_tokens: 0 } });
    await Promise.all(kept);
    expect((await stored()).ranking).toBeCloseTo(18.182, 3);

    kept = [];
    const hung = envWith(() => new Promise(() => {}));
    const save = flushAiUseAfter(hung.env, ctx);
    countAiUse(hung.env, "chat", RERANK_MODEL, [], { prompt_tokens: 1000 });
    const never = step(hung.env);
    await vi.advanceTimersByTimeAsync(5_000);
    await never;
    save();
    await vi.advanceTimersByTimeAsync(19_000);
    expect((await stored()).chat).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.all(kept);
    expect(await stored()).toMatchObject({ chat: expect.closeTo(18.182, 3), ranking: expect.closeTo(18.182, 3) });
  });
});

describe("the limit", () => {
  it("ranking waits from 80 percent of the limit, before any model call", async () => {
    const { env, ai } = envWith(async (_m, input) => scoreReply(passagesOf(input).map((_, i) => i)));
    countAiUse(env, "chat", RERANK_MODEL, [], { prompt_tokens: 0.8 * DEFAULTS.AI_DAILY_LIMIT_NEURONS / 18_182 * 1_000_000 + 1 });
    expect((await step(env)).route).toBe("paused");
    expect(ai).not.toHaveBeenCalled();
  });

  it("a used-up allowance pauses ranking and never opens the six-hour breaker", async () => {
    const { env } = envWith(usedUp);
    expect((await step(env)).route).toBe("paused");
    expect(await aiPause(env, DEFAULTS, "chat")).toMatchObject({ by: "cloudflare" });
    // Past the short memory of the refusal each time, so every step really asks again.
    const start = Date.now();
    for (let i = 1; i <= RERANK_BREAKER_FAILURES; i++) {
      vi.spyOn(Date, "now").mockReturnValue(start + i * 6 * 60_000);
      expect((await step(env)).route).toBe("paused");
    }
    await Promise.all(kept);
    expect(await kv.get(RERANK_READY_KV_KEY)).toBe("1");
  });

  it("a probe refused for the allowance leaves the model unproven, not switched off", async () => {
    await kv.delete(RERANK_READY_KV_KEY);
    const { env } = envWith(usedUp);
    expect((await probeReranker(env)).ok).toBe(false);
    expect(await kv.get(RERANK_READY_KV_KEY)).toBeNull();
  });
});
