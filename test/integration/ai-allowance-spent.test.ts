/**
 * What happens when Cloudflare refuses every AI call because the account's daily allowance is used up,
 * and when our own daily limit is reached. Real SQL (sqlite-d1), the real worker, one failing AI binding.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { DEFAULTS } from "../../src/config";
import { buildMcpServer } from "../../src/mcp/server";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { AI_USAGE_KEEP_DAYS } from "../../src/lib/ai-budget";
import { makeMemoryKV, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { req } from "../helpers/make-request";
import type { Env } from "../../src/env";

// The text on https://developers.cloudflare.com/workers-ai/platform/errors/ (read 2026-12-22).
const REFUSAL = "3036: You have used up your daily free allocation of 10,000 neurons. Please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.";
const DAY = 86_400_000;
const NOON = Date.UTC(2026, 11, 22, 12); // a Tuesday
const MAINTENANCE = "0 1 * * *";

let sqlite: SqliteD1, env: Env, ws: string, upsert: any, query: any;
let refuse: boolean, clock: number, pending: Promise<unknown>[];
let models: string[];
let answer: string;

const drain = async () => { for (let i = 0; i < pending.length; i++) await pending[i].catch(() => {}); pending = []; };
const makeCtx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); } }) as unknown as ExecutionContext;
const call = async (method: string, path: string, body?: unknown) => {
  const res = await worker.fetch(req(method, path, body === undefined ? {} : { body }), env, makeCtx());
  const text = await res.text();
  await drain();
  return { status: res.status, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
const night = async () => { await (worker as any).scheduled({ cron: MAINTENANCE }, env, makeCtx()); await drain(); };
const rows = async (sql: string): Promise<any[]> => (await sqlite.db.prepare(sql).all()).results as any[];
const row = async (id: string): Promise<any> => sqlite.db.prepare(`SELECT * FROM entries WHERE id = ?`).bind(id).first();
const vectorsOf = async (id: string) => JSON.parse((await row(id)).vector_ids);
const seed = (id: string, content: string, over: { tags?: string[]; age?: number; vectors?: string[] } = {}) =>
  sqlite.db.prepare(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, ?, 'api', ?, ?, ?, ?, '')`)
    .bind(id, content, JSON.stringify(over.tags ?? ["kind:semantic"]), clock - (over.age ?? DAY), clock - (over.age ?? DAY), JSON.stringify(over.vectors ?? [`${id}-0`]), ws).run();
const spend = (job: string, units: number, day = new Date(clock).toISOString().slice(0, 10)) =>
  sqlite.db.prepare(`INSERT INTO ai_usage (day, job, units) VALUES (?, ?, ?)`).bind(day, job, units).run();
async function mcp(name: string, args: Record<string, unknown>): Promise<string> {
  const server = buildMcpServer(env, makeCtx(), (await resolveIdentityFromToken("test-token", env))!);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    return String(((await client.callTool({ name, arguments: args })) as any).content[0].text);
  } finally { await client.close(); await drain(); }
}

beforeEach(async () => {
  resetDatabaseInit();
  vi.spyOn(console, "error").mockImplementation(() => {});
  clock = NOON;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  refuse = true;
  pending = [];
  models = [];
  answer = `{"importance": 4, "canonical": false, "kind": "semantic"}`;
  sqlite = makeSqliteD1();
  upsert = vi.fn().mockResolvedValue({ mutationId: "m" });
  query = vi.fn().mockResolvedValue({ matches: [] });
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"],
    OAUTH_KV: makeMemoryKV(),
    VECTORIZE: makeVectorizeMock({ upsert, query }),
    AI: {
      run: vi.fn(async (model: string, input: any) => {
        models.push(model);
        if (refuse) throw new Error(REFUSAL);
        if (input.messages) return new Response(`data: {"response":${JSON.stringify(answer)}}\n\ndata: [DONE]\n\n`).body;
        return { data: input.input.map(() => new Array(DEFAULTS.EMBEDDING_DIM).fill(0.1)) };
      }),
    } as unknown as Ai,
  });
  await initializeDatabase(env);
  ws = (await ensureTenantBootstrap(env)).ownerPersonalWorkspaceId;
});
afterEach(() => { sqlite.close(); vi.restoreAllMocks(); });

describe("Cloudflare says the daily AI allowance is used up", () => {
  it("a new note is saved and waits for its vector, then the next night indexes and sorts it", async () => {
    const saved = await call("POST", "/capture", { content: "The boiler service is booked with Marino" });
    expect(saved.status).toBe(200);
    const id = saved.json.id;
    expect(await row(id)).toMatchObject({ content: "The boiler service is booked with Marino", vector_ids: "[]" });
    expect((await row(id)).tags).not.toMatch(/kind:|status:/);

    refuse = false;
    clock += DAY;
    await night();
    expect((await vectorsOf(id)).length).toBeGreaterThan(0);
    expect(JSON.parse((await row(id)).tags)).toContain("kind:semantic");
    expect((await row(id)).importance_score).toBe(4);
  });

  it("a new note is saved even when the refusal is worded in a way we do not know", async () => {
    (env.AI as any).run = vi.fn().mockRejectedValue(new Error("something Cloudflare has never said before"));
    const saved = await call("POST", "/capture", { content: "The boiler service is booked with Marino" });
    expect(saved.status).toBe(200);
    expect(await row(saved.json.id)).toMatchObject({ content: "The boiler service is booked with Marino", vector_ids: "[]" });
    await seed("roof", "The roof was repaired in May");
    expect((await call("GET", "/recall?query=roof%20repaired")).json.results.map((r: any) => r.id)).toEqual(["roof"]);
  });

  it("the remember tool saves too", async () => {
    await mcp("remember", { content: "Lina prefers morning meetings" });
    expect(await rows(`SELECT vector_ids FROM entries WHERE content LIKE '%Lina prefers%'`)).toEqual([{ vector_ids: "[]" }]);
  });

  it("search still finds words, and says why meaning is missing", async () => {
    await seed("boiler", "The boiler service is booked with Marino");
    const found = await call("GET", "/recall?query=boiler%20service");
    expect(found.status).toBe(200);
    expect(found.json.results.map((r: any) => r.id)).toEqual(["boiler"]);
    expect(found.json).toMatchObject({ semantic_unavailable: true, ai_paused: true, resets_at: "2026-12-23T00:00:00.000Z" });
    expect(found.json.message).toMatch(/allowance/i);
    expect(query).not.toHaveBeenCalled();

    const text = await mcp("recall", { query: "boiler service" });
    expect(text).toContain("The boiler service is booked with Marino");
    expect(text).toMatch(/midnight UTC/);
  });

  it("another AI failure also falls back to words, without blaming the allowance", async () => {
    (env.AI as any).run = vi.fn().mockRejectedValue(new Error("3040: Capacity temporarily exceeded, please try again."));
    await seed("boiler", "The boiler service is booked with Marino");
    const found = await call("GET", "/recall?query=boiler%20service");
    expect(found.json.results.map((r: any) => r.id)).toEqual(["boiler"]);
    expect(found.json.semantic_unavailable).toBe(true);
    expect(found.json.ai_paused).toBeUndefined();
  });

  it("an edit and an addition are saved, drop the outdated vectors and wait to be indexed", async () => {
    await seed("edit", "Rent is 900 a month", { vectors: ["edit-0"] });
    await seed("add", "Rent is 900 a month", { vectors: ["add-0"] });
    const edited = await call("POST", "/update", { id: "edit", content: "Rent is 950 a month" });
    expect(edited.status).toBe(200);
    expect(edited.json.message).toMatch(/midnight UTC/);
    expect(await row("edit")).toMatchObject({ content: "Rent is 950 a month", vector_ids: "[]" });
    const added = await call("POST", "/append", { id: "add", addition: "It rises in March" });
    expect(added.status).toBe(200);
    expect(added.json.message).toMatch(/midnight UTC/);
    expect((await row("add")).content).toMatch(/900 a month[\s\S]*rises in March/);
    expect(await vectorsOf("add")).toEqual([]);

    refuse = false;
    clock += DAY;
    await night();
    expect((await vectorsOf("edit")).length).toBeGreaterThan(0);
    expect((await vectorsOf("add")).length).toBeGreaterThan(0);
  });

  /** Every text the index holds for the row, read from what was uploaded under the ids it lists. */
  const indexedText = async (id: string) => {
    const uploads = [...upsert.mock.calls, ...(env.VECTORIZE.insert as any).mock.calls].flatMap(([v]: any) => v);
    return (await vectorsOf(id)).map((v: string) => uploads.find((u: any) => u.id === v)?.metadata.content).join("\n");
  };

  it("a short addition to an edit that still waits indexes the whole text, not the addition alone", async () => {
    await seed("edit", "Rent is 900 a month", { vectors: ["edit-0"] });
    await call("POST", "/update", { id: "edit", content: "Rent is 950 a month" });
    expect(await vectorsOf("edit")).toEqual([]);
    refuse = false;
    expect((await call("POST", "/append", { id: "edit", addition: "It rises in March" })).status).toBe(200);
    expect(await indexedText("edit")).toMatch(/950 a month[\s\S]*rises in March/);
  });

  it("an edit that starts to wait while a short addition is being embedded is not taken off the list", async () => {
    refuse = false;
    await seed("race", "Rent is 900 a month", { vectors: ["race-0"], tags: ["kind:semantic", "user-edited"] });
    const run = env.AI.run as any, real = run.getMockImplementation();
    run.mockImplementationOnce(async (...args: any[]) => {
      await sqlite.db.prepare(`UPDATE entries SET content = 'Rent is 950 a month', vector_ids = '[]' WHERE id = 'race'`).run();
      return real(...args);
    });
    expect((await call("POST", "/append", { id: "race", addition: "It rises in March" })).status).toBe(200);
    expect((await row("race")).content).toMatch(/950 a month[\s\S]*rises in March/);
    expect(await indexedText("race")).toMatch(/950 a month[\s\S]*rises in March/);
  });

  describe("an addition whose last try is the first to be refused", () => {
    /** Two tries lose the row to another writer; the second leaves it short, so the third embeds the addition alone. */
    const lastTry = async (error: string) => {
      refuse = false;
      await seed("last", "Rent is 900 a month. ".repeat(200), { vectors: ["last-0"] });
      const run = env.AI.run as any, real = run.getMockImplementation();
      for (const text of ["Rent is 910 a month. ".repeat(200), "Rent is 920 a month"]) {
        run.mockImplementationOnce(async (...args: any[]) => {
          await sqlite.db.prepare(`UPDATE entries SET content = ? WHERE id = 'last'`).bind(text).run();
          return real(...args);
        });
      }
      run.mockImplementation(async () => { throw new Error(error); });
      return call("POST", "/append", { id: "last", addition: "It rises in March" });
    };

    it("is saved and waits to be indexed when the allowance is what refused it", async () => {
      expect((await lastTry(REFUSAL)).status).toBe(200);
      expect((await row("last")).content).toMatch(/920 a month[\s\S]*rises in March/);
      expect(await vectorsOf("last")).toEqual([]);
    });

    it("is not saved on any other failure", async () => {
      expect((await lastTry("something else broke")).status).toBeGreaterThanOrEqual(500);
      expect((await row("last")).content).toBe("Rent is 920 a month");
    });
  });

  it("undoing an edit is saved too", async () => {
    refuse = false;
    const id = (await call("POST", "/capture", { content: "Rent is 900 a month" })).json.id;
    await call("POST", "/update", { id, content: "Rent is 950 a month" });
    refuse = true;
    const undone = await mcp("undo", { id });
    expect((await row(id)).content, undone).toBe("Rent is 900 a month");
    expect(await vectorsOf(id)).toEqual([]);
  });

  it("restoring from the trash works, and the note waits to be indexed", async () => {
    await seed("gone", "Spare keys are with Paolo");
    await call("POST", "/forget", { id: "gone" });
    expect(await row("gone")).toBeNull();
    expect((await call("POST", "/restore", { id: "gone" })).status).toBe(200);
    expect(await row("gone")).toMatchObject({ content: "Spare keys are with Paolo", vector_ids: "[]" });
  });

  it("chat answers with a plain message and the reset time", async () => {
    const res = await call("POST", "/chat", { query: "rent?", memories: "[1] Rent is 900" });
    expect(res.status).toBe(429);
    expect(res.json).toMatchObject({ ok: false, error: "ai_limit", limit: "cloudflare", resets_at: "2026-12-23T00:00:00.000Z" });
    expect(res.headers.get("Retry-After")).toBe(String(12 * 3600));
  });

  it("sorting on request stops at the first refusal and leaves every note in the queue", async () => {
    for (const i of [1, 2, 3]) await seed(`n${i}`, `Note ${i}`, { tags: [] });
    const res = await call("POST", "/classify-pending");
    expect(res.json).toMatchObject({ processed: 0, failed: 0, remaining: 3, paused: true });
    expect(models).toHaveLength(1);
    refuse = false;
    clock += DAY;
    expect((await call("POST", "/classify-pending")).json).toMatchObject({ processed: 3, remaining: 0 });
  });

  it.each([
    ["a new note", async () => { await call("POST", "/capture", { content: "Rent is 900 a month" }); }],
    ["the nightly catch-up", async () => { await seed("n", "Rent is 900 a month", { tags: [] }); await night(); }],
    ["sorting on request", async () => { await seed("n", "Rent is 900 a month", { tags: [] }); await call("POST", "/classify-pending"); }],
  ])("%s: a verdict on text that changed meanwhile is dropped", async (_name, sort) => {
    refuse = false;
    const run = env.AI.run as any, real = run.getMockImplementation();
    run.mockImplementation(async (model: string, input: any) => {
      if (input.messages) await sqlite.db.prepare(`UPDATE entries SET content = 'Maybe rent goes up' WHERE content = 'Rent is 900 a month'`).run();
      return real(model, input);
    });
    await sort();
    const [now] = await rows(`SELECT content, tags, importance_score FROM entries`);
    expect(now).toMatchObject({ content: "Maybe rent goes up", importance_score: 0 });
    expect(now.tags).not.toMatch(/kind:|status:/);
  });

  it("a night does nothing it would have to redo, and the next night does it all", async () => {
    for (let i = 0; i < 12; i++) await seed(`g${i}`, `Garden log ${i}: planted beans`, { tags: ["garden", "kind:semantic"], age: 60 * DAY });
    await seed("task", "Call the plumber by 5 January 2027", { tags: ["task:open", "kind:semantic"] });
    await seed("waiting", "Not indexed yet", { vectors: [] });
    await night();
    const all = () => rows(`SELECT id, tags, vector_ids, when_source FROM entries`);
    let now = await all();
    expect(now).toHaveLength(14);
    expect(now.filter(r => /rolled-up/.test(r.tags) || r.when_source)).toEqual([]);
    expect(now.find(r => r.id === "waiting").vector_ids).toBe("[]");

    refuse = false;
    clock += DAY;
    await night();
    now = await all();
    expect(now.filter(r => /rolled-up/.test(r.tags))).toHaveLength(12);
    expect(now.filter(r => /synthesized/.test(r.tags))).toHaveLength(1);
    expect(JSON.parse(now.find(r => r.id === "waiting").vector_ids).length).toBeGreaterThan(0);
  });
});

describe("our own daily limit is reached", () => {
  beforeEach(async () => { refuse = false; await spend("chat", 8000); });

  it("saving and searching keep their vectors; chat, sorting and the night wait", async () => {
    const saved = await call("POST", "/capture", { content: "Tyres changed at Rossi" });
    expect(saved.status).toBe(200);
    expect((await vectorsOf(saved.json.id)).length).toBeGreaterThan(0);
    expect((await row(saved.json.id)).tags).not.toMatch(/kind:/);
    expect((await call("GET", "/recall?query=tyres")).json).toMatchObject({ semantic_unavailable: false });
    expect(query).toHaveBeenCalled();

    const chat = await call("POST", "/chat", { query: "q", memories: "m" });
    expect(chat.status).toBe(429);
    expect(chat.json).toMatchObject({ error: "ai_limit", limit: "limit" });
    expect(models.every(m => /bge|embed/.test(m))).toBe(true);
  });

  it("switching the limit off lets everything run, and it is still counted", async () => {
    expect((await call("PATCH", "/config", { AI_DAILY_LIMIT: "off" })).status).toBe(200);
    expect((await call("POST", "/chat", { query: "q", memories: "m" })).status).toBe(200);
    const usage = (await call("GET", "/ai-usage")).json;
    expect(usage.limit).toBeNull();
    expect(usage.today.total).toBeGreaterThan(8000);
    // The number is kept for when it is switched on again.
    expect((await call("PATCH", "/config", { AI_DAILY_LIMIT: "on" })).status).toBe(200);
    expect((await call("GET", "/ai-usage")).json.limit).toBe(8000);
  });

  it("the next UTC day starts from zero", async () => {
    clock += DAY / 2;
    expect((await call("POST", "/chat", { query: "q", memories: "m" })).status).toBe(200);
  });
});

describe("GET /ai-usage", () => {
  beforeEach(() => { refuse = false; });

  it("needs a sign-in", async () => {
    expect((await worker.fetch(req("GET", "/ai-usage", { token: null }), env, makeCtx())).status).toBe(401);
    expect((await worker.fetch(req("GET", "/ai-usage", { token: "wrong" }), env, makeCtx())).status).toBe(401);
  });

  it("reports today, 7 and 30 days, by job, and the extra cost over the free 10,000", async () => {
    await spend("search", 100);
    await spend("chat", 11_900);
    await spend("sorting", 700, "2026-12-17"); // 5 days ago
    await spend("insights", 1000, "2026-12-01");
    const u = (await call("GET", "/ai-usage")).json;
    expect(u.today).toEqual({ total: 12_000, by_job: { search: 100, ranking: 0, sorting: 0, insights: 0, contradictions: 0, chat: 11_900 }, extra_usd: 0.022 });
    expect(u.last_7).toMatchObject({ total: 12_700, per_day: Math.round(12_700 / 7) });
    expect(u.last_30).toMatchObject({ total: 13_700, per_day: Math.round(13_700 / 22) }); // counted for 22 days so far
  });

  it("a night on its own copy of the environment still saves what it used", async () => {
    await seed("n", "Rent is 900 a month", { tags: [] });
    await night();
    const used = Object.fromEntries((await rows(`SELECT job, units FROM ai_usage`)).map(r => [r.job, r.units]));
    expect(used.sorting).toBeGreaterThan(0);
  });

  it("drops days past the keep window when it writes", async () => {
    await spend("chat", 5, new Date(clock - (AI_USAGE_KEEP_DAYS + 1) * DAY).toISOString().slice(0, 10));
    await call("POST", "/chat", { query: "q", memories: "m" });
    const days = (await rows(`SELECT DISTINCT day FROM ai_usage`)).map(r => r.day);
    expect(days).toEqual(["2026-12-22"]);
  });
});
