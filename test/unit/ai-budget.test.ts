import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiPausedError, aiPause, aiPauseFrom, aiUsageReport, countAiUse, flushAiUse, flushAiUseAfter, isAiAllowanceError, runLlm,
} from "../../src/lib/ai-budget";
import { DEFAULTS, type Config } from "../../src/config";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv } from "../helpers/make-env";
import type { Env } from "../../src/env";

const OSS = "@cf/openai/gpt-oss-20b"; // 18,182 in and 27,273 out per million tokens
let sqlite: SqliteD1, env: Env;
const stream = (text: string) => new Response(text).body!;
const drain = async (s: ReadableStream) => new Response(s).text();
const units = async () => Object.fromEntries(((await sqlite.db.prepare(`SELECT job, units FROM ai_usage`).all()).results as any[]).map(r => [r.job, r.units]));
const ask = { messages: [{ role: "user", content: "x".repeat(400) }], stream: true as const };

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 22, 12));
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"] });
});
afterEach(() => { sqlite.close(); vi.restoreAllMocks(); });

describe("counting", () => {
  it("uses the provider's token counts and the model's rate, and adds up across writes", async () => {
    countAiUse(env, "chat", OSS, ["ignored"], { prompt_tokens: 1000, completion_tokens: 100 });
    await flushAiUse(env);
    countAiUse(env, "chat", OSS, [], { prompt_tokens: 1000, completion_tokens: 100 });
    await flushAiUse(env);
    expect((await units()).chat).toBeCloseTo(2 * (18.182 + 2.7273), 3);
  });

  it("measures the text when there is no usage", async () => {
    countAiUse(env, "search", "@cf/google/embeddinggemma-2", ["a".repeat(4_000_000)]);
    await flushAiUse(env);
    expect((await units()).search).toBeCloseTo(154, 3);
  });

  it("never counts an unknown model as free, or cheaper than a known one", async () => {
    countAiUse(env, "ranking", "@cf/new/model", ["a".repeat(4000)]);
    countAiUse(env, "chat", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", ["a".repeat(4000)]);
    await flushAiUse(env);
    const u = await units();
    expect(u.ranking).toBeGreaterThan(u.chat);
  });

  it("keeps the count when the write fails, and does not throw", async () => {
    countAiUse(env, "chat", OSS, [], { prompt_tokens: 1_000_000 });
    const batch = env.DB.batch;
    env.DB.batch = vi.fn().mockRejectedValue(new Error("D1 down"));
    await flushAiUse(env);
    env.DB.batch = batch;
    await flushAiUse(env);
    expect((await units()).chat).toBeCloseTo(18_182, 0);
  });

  it("still holds what is being written against the limit, and counts it once afterwards", async () => {
    await aiPause(env, DEFAULTS, "ranking"); // the day's count is read, and remembered as 0
    countAiUse(env, "chat", OSS, [], { prompt_tokens: 1_000_000 });
    const batch = env.DB.batch.bind(env.DB);
    let during: unknown;
    env.DB.batch = (async (s: any) => { during = await aiPause(env, DEFAULTS, "chat"); return batch(s); }) as any;
    await flushAiUse(env);
    env.DB.batch = batch;
    expect(during).toMatchObject({ by: "limit" });
    // 18,182 once is under this limit; twice would be over it.
    expect(await aiPause(env, { ...DEFAULTS, AI_DAILY_LIMIT_NEURONS: 20_000 } as Config, "chat")).toBeNull();
  });

  it("lets go of a write whose request died, instead of holding it until midnight", async () => {
    const start = Date.now();
    countAiUse(env, "chat", OSS, [], { prompt_tokens: 1_000_000 });
    const batch = env.DB.batch;
    env.DB.batch = (() => new Promise(() => {})) as any;
    void flushAiUse(env);
    env.DB.batch = batch;
    expect(await aiPause(env, DEFAULTS, "chat")).toMatchObject({ by: "limit" });
    vi.mocked(Date.now).mockReturnValue(start + 61_000);
    expect(await aiPause(env, DEFAULTS, "chat")).toBeNull();
  });

  it("costs no statement when no AI ran", async () => {
    sqlite.issued.length = 0;
    await flushAiUse(env);
    expect(sqlite.issued).toEqual([]);
  });

  it("writes work done after the response, once all of it has finished", async () => {
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { kept.push(p); } } as unknown as ExecutionContext;
    const flush = flushAiUseAfter(env, ctx);
    ctx.waitUntil((async () => {
      await new Promise(r => setTimeout(r, 5));
      ctx.waitUntil((async () => { await new Promise(r => setTimeout(r, 5)); countAiUse(env, "sorting", OSS, [], { prompt_tokens: 1_000_000 }); })());
    })());
    ctx.waitUntil(Promise.reject(new Error("a job failed")).catch(() => {}));
    flush();
    await Promise.all(kept);
    expect((await units()).sorting).toBeCloseTo(18_182, 0);
  });
});

describe("runLlm", () => {
  it("passes the stream through unchanged and counts the usage event it ends with", async () => {
    const body = `data: {"response":"hello"}\n\ndata: {"response":"","usage":{"prompt_tokens":1000,"completion_tokens":100}}\n\ndata: [DONE]\n\n`;
    env.AI = { run: async () => stream(body) } as any;
    expect(await drain(await runLlm(env, DEFAULTS, "chat", OSS, ask))).toBe(body);
    await flushAiUse(env);
    expect((await units()).chat).toBeCloseTo(18.182 + 2.7273, 3);
  });

  it("measures both stream shapes when no usage comes, reasoning included", async () => {
    env.AI = { run: async () => stream(`data: {"response":"${"a".repeat(400)}"}\n\ndata: {"choices":[{"delta":{"content":"${"b".repeat(400)}","reasoning":"${"c".repeat(400)}"}}]}`) } as any;
    await drain(await runLlm(env, DEFAULTS, "chat", OSS, ask));
    await flushAiUse(env);
    expect((await units()).chat).toBeCloseTo((100 * 18_182 + 300 * 27_273) / 1e6, 3);
  });

  it("counts what was read when the reader walks away", async () => {
    env.AI = { run: async () => stream(`data: {"response":"hi"}\n\n`) } as any;
    const ended = vi.fn();
    const s = await runLlm(env, DEFAULTS, "chat", OSS, ask, ended);
    await s.cancel();
    expect(ended).toHaveBeenCalledTimes(1);
    await flushAiUse(env);
    expect((await units()).chat).toBeGreaterThan(0);
  });

  it("turns Cloudflare's refusal into a pause and does not ask again for a while", async () => {
    const run = vi.fn().mockRejectedValue(new Error("3036: You have used up your daily free allocation of 10,000 neurons."));
    env.AI = { run } as any;
    await expect(runLlm(env, DEFAULTS, "chat", OSS, ask)).rejects.toMatchObject({ pause: { by: "cloudflare", resetsAt: "2026-12-23T00:00:00.000Z" } });
    // The owner may have switched our limit off: Cloudflare's own refusal still counts.
    await expect(runLlm(env, { ...DEFAULTS, AI_DAILY_LIMIT: "off" }, "chat", OSS, ask)).rejects.toBeInstanceOf(AiPausedError);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("leaves any other failure as it is", async () => {
    env.AI = { run: vi.fn().mockRejectedValue(new Error("boom")) } as any;
    await expect(runLlm(env, DEFAULTS, "chat", OSS, ask)).rejects.toThrow("boom");
    expect(aiPauseFrom(new Error("boom"), env)).toBeNull();
  });
});

describe("isAiAllowanceError", () => {
  it.each([
    [new Error("3036: You have used up your daily free allocation of 10,000 neurons."), true],
    [new Error("AiError: 4006: you have used up your daily free allocation"), true],
    [Object.assign(new Error("Account limited"), { code: 3036 }), true],
    [new Error("Neurons daily limit exceeded (code 4006)"), true],
    [new Error("embedding failed", { cause: new Error("3036: Account limited") }), true],
    [new Error("3040: Capacity temporarily exceeded, please try again."), false],
    [new Error("429 Too Many Requests"), false],
    [new Error("request 13036 failed"), false],
    [new Error('D1_ERROR: near "8f1c2a77-51de-4006-9b1e-0c5f6a7d8e90": syntax error'), false],
    [undefined, false],
  ])("%s -> %s", (e, expected) => expect(isAiAllowanceError(e)).toBe(expected));
});

describe("what waits, and in which order", () => {
  const use = (job: string, n: number) => sqlite.db.prepare(`INSERT INTO ai_usage (day, job, units) VALUES ('2026-12-22', ?, ?)`).bind(job, n).run();
  const waiting = async (config: Readonly<Config> = DEFAULTS) => {
    const out: string[] = [];
    for (const job of ["search", "ranking", "sorting", "insights", "contradictions", "chat"] as const) if (await aiPause(env, config, job)) out.push(job);
    return out;
  };
  it.each([
    ["chat", 5500, []],
    // Nobody asked for this check that night, so it waits first.
    ["chat", 5600, ["contradictions"]],
    ["chat", 6400, ["ranking", "contradictions"]],
    ["chat", 7200, ["ranking", "sorting", "insights", "contradictions"]],
    ["chat", 8000, ["ranking", "sorting", "insights", "contradictions", "chat"]],
    // Background work alone stops at half, so the day keeps the rest.
    ["insights", 4000, ["insights"]],
    ["contradictions", 799, []],
    ["contradictions", 800, ["contradictions"]],
  ] as const)("%s used %i", async (job, n, expected) => {
    await use(job, n);
    expect(await waiting()).toEqual(expected);
  });

  it("nothing waits when the limit is off or 0", async () => {
    await use("chat", 50_000);
    expect(await waiting({ ...DEFAULTS, AI_DAILY_LIMIT: "off" })).toEqual([]);
    expect(await waiting({ ...DEFAULTS, AI_DAILY_LIMIT_NEURONS: 0 })).toEqual([]);
  });

  it("when the count cannot be read, a person is served and background work waits", async () => {
    env.DB = { prepare: () => { throw new Error("D1 down"); } } as any;
    expect(await aiPause(env, DEFAULTS, "chat")).toBeNull();
    expect(await aiPause(env, DEFAULTS, "insights")).not.toBeNull();
  });

  it("reads the count once for a run of calls", async () => {
    sqlite.issued.length = 0;
    await waiting(); await waiting();
    expect(sqlite.issued).toHaveLength(1);
  });
});

it("an empty install reports zeros", async () => {
  expect(await aiUsageReport(env, DEFAULTS)).toMatchObject({ limit: 8000, free_daily: 10_000, today: { total: 0, extra_usd: 0 }, last_7: { total: 0, per_day: 0 } });
});
