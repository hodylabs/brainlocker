/** Error reports to the install's own Sentry (src/sentry/), through the real fetch and scheduled handlers. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { CONFIG_KEY } from "../../src/config";
import type { Env } from "../../src/env";
import { INSIGHT_TEAM_WEEKLY_CRON } from "../../src/insight/schedule";
import { INTEGRATION_SYNC_CRON } from "../../src/integrations/mirror";
import { AiPausedError } from "../../src/lib/ai-budget";
import { ScopeReadError, ScopeWriteError } from "../../src/lib/scope";
import { TeamAdminError } from "../../src/lib/team-admin";
import { buildMcpServer } from "../../src/mcp/server";
import { SecretRefusedError } from "../../src/secrets/detect";
import { SensitiveWarningError } from "../../src/secrets/sensitive";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { makeIdentity } from "../helpers/make-identity";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const MARK = "ZEBRAMARKER";
const KEY = "0123456789abcdef0123456789abcdef";
const DSN = `https://${KEY}@o1.ingest.de.sentry.io/42`;
const ENDPOINT = "https://o1.ingest.de.sentry.io/api/42/envelope/";

let w: NotifyWorld;
let pending: Promise<unknown>[];
let logged: string;
let statements: string[];
/** Statements it matches fail, and the error quotes the statement and its values, as a database error can. */
let breaks: RegExp | null;
let failure: (text: string) => unknown;
let answer: () => Response | Promise<Response>;
let sent: { url: string; init: RequestInit }[];

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} }) as unknown as ExecutionContext;
const drain = async () => { while (pending.length) await Promise.all(pending.splice(0)); };

/** The database, failing where `breaks` says. */
function breakable(db: any): D1Database {
  const [prepare, batch] = [db.prepare.bind(db), db.batch.bind(db)];
  const fail = async (sql: string, values: unknown[]) => { throw failure(`D1_ERROR: near "${values.join(", ")}": ${sql} ${MARK}`); };
  const wrap = (sql: string, st: any, values: unknown[] = []): any => new Proxy(st, {
    get(target, prop) {
      if (prop === "asked") return { sql, values };
      if (prop === "bind") return (...args: unknown[]) => wrap(sql, target.bind(...args), args);
      if (["all", "first", "run", "raw"].includes(String(prop)) && breaks?.test(sql)) return () => fail(sql, values);
      const value = target[prop];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return Object.assign(Object.create(db), {
    prepare: (sql: string) => { statements.push(sql); return wrap(sql, prepare(sql)); },
    batch: (all: any[]) => {
      const broken = all.find((st) => breaks?.test(st.asked.sql));
      return broken ? fail(broken.asked.sql, broken.asked.values) : batch(all);
    },
  });
}

const call = async (method: string, path: string, opts: { token?: string | null; body?: unknown; headers?: Record<string, string> } = {}) => {
  const { token = w.env.AUTH_TOKEN, body, headers } = opts;
  try {
    return await worker.fetch(new Request(`http://localhost${path}`, {
      method, headers: { ...(token && { Authorization: `Bearer ${token}` }), "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }), w.env, ctx());
  } finally {
    await drain();
  }
};
const events = () => sent.map(({ init }) => JSON.parse(String(init.body).split("\n")[2]));
const everythingSent = () => JSON.stringify(sent.map(({ url, init }) => [url, init.headers, init.body]));

beforeEach(async () => {
  pending = []; sent = []; statements = []; breaks = null; logged = "";
  failure = (text) => new Error(text, { cause: new Error(text) });
  answer = () => Response.json({ id: "x" });
  resetSettingsKeyCache();
  w = await makeNotifyWorld();
  w.env.DB = breakable(w.env.DB) as Env["DB"];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { sent.push({ url, init }); return answer(); }));
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged += args.map((a) => a instanceof Error ? a.stack : String(a)).join(" ") + "\n"; });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

const save = () => saveSetting(w.env, "SENTRY_DSN", DSN, w.roots.ownerUserId);

/** Errors that are answers. */
const answers = [
  () => new Error("D1_ERROR: Exceeded the free tier daily row read limit"),
  () => new Error("4006: you have used up your daily free allocation"),
  ...[SecretRefusedError, SensitiveWarningError, ScopeWriteError, ScopeReadError, TeamAdminError, AiPausedError].map((known) => () => Object.assign(Object.create(known.prototype), { message: "refused" })),
];

describe("an error nobody handled", () => {
  it("is reported by class, place and route pattern, and nothing a person wrote is in it", async () => {
    await save();
    await w.run(`UPDATE users SET name = ?`, `${MARK} person`);
    const headers = { "X-Custom": MARK, "User-Agent": MARK, Referer: `https://x.example/${MARK}`, "CF-Connecting-IP": "203.0.113.77", Cookie: `a=${MARK}` };
    // The last word: whether the error itself quotes what the person sent.
    const tries: [string, string, RegExp, { token?: string; body?: unknown }, "quotes"?][] = [
      ["POST", "/capture", /INSERT INTO entries\b/i, { body: { content: `A note about ${MARK}`, tags: [MARK.toLowerCase()] } }, "quotes"],
      ["GET", `/recall?query=${MARK}`, /memberships/i, {}],
      ["GET", `/list?tag=${MARK}&q=${MARK}`, /FROM entries/i, {}, "quotes"],
      ["PATCH", `/projects/${MARK.toLowerCase()}`, /projects/i, { body: { name: MARK } }, "quotes"],
      ["GET", "/count", /users/i, { token: MARK }],
      ["POST", "/mcp", /users/i, { token: MARK, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "recall", arguments: { query: MARK } } } }],
    ];
    const reported: string[] = [];
    await call("GET", "/count");
    for (const [method, path, broken, opts, quotes] of tries) {
      breaks = broken;
      let thrown = "";
      const before = sent.length;
      await call(method, path, { ...opts, headers }).catch((e) => { thrown += e; });
      breaks = null;
      if (quotes) expect(thrown, path).toMatch(new RegExp(`near [^\\n]*${MARK}[^\\n]*": `, "i"));
      reported.push(...events().slice(before).map((e) => e.transaction));
    }
    expect(reported).toEqual(["POST /capture", "GET /recall", "GET /list", "PATCH /projects/:slug", "GET /count", "POST /mcp"]);
    for (const event of events()) {
      expect(event.exception.values.map((v: any) => v.type)).toEqual(["Error", "Error"]);
      expect(event.exception.values[1].stacktrace.frames.length).toBeGreaterThan(0);
      expect(Object.keys(event).sort()).toEqual(["event_id", "exception", "level", "platform", "release", "sdk", "timestamp", "transaction", "user"]);
    }
    const all = everythingSent();
    expect(all.toLowerCase()).not.toContain(MARK.toLowerCase());
    for (const inside of ["203.0.113.77", "D1_ERROR", "SELECT", "INSERT", w.roots.ownerUserId, w.roots.companyWorkspaceId, w.env.AUTH_TOKEN!, "localhost"]) expect(all).not.toContain(inside);
    expect(sent[0].url).toBe(ENDPOINT);
    expect(sent[0].init).toMatchObject({ method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-sentry-envelope", "X-Sentry-Auth": expect.stringMatching(new RegExp(`^Sentry sentry_version=7, sentry_client=brainlocker/[\\d.]+, sentry_key=${KEY}$`)) } });
    // The key is in the header alone.
    expect(sent.map((s) => String(s.init.body)).join()).not.toContain(KEY);
  });

  it("in a scheduled job is reported by the job's name, once, and logged as ever", async () => {
    await save();
    await w.env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ TEAM_INSIGHTS: "on" }));
    await w.run(`UPDATE workspaces SET name = ?`, MARK);
    // The nightly passes and the insight pass keep their own errors, the others throw them.
    const jobs: [string, RegExp, string, string][] = [
      [INSIGHT_TEAM_WEEKLY_CRON, /has_work/, "team insights", "team insights failed (non-fatal):"],
      [INTEGRATION_SYNC_CRON, /FROM push_subscriptions/, "push due items", "push due items failed (non-fatal):"],
      ["0 1 * * *", /weight < \?/, "graph pass", "Graph prune failed (non-fatal):"],
      ["0 1 * * *", /staleness_checked_at, 0\) ASC/, "staleness pass", "Staleness pass query failed (non-fatal):"],
    ];
    for (const [cron, broken, name, line] of jobs) {
      sent = []; logged = ""; breaks = broken;
      await worker.scheduled({ cron, scheduledTime: Date.now() } as ScheduledEvent, w.env, ctx());
      await drain();
      expect(events().map((e) => e.transaction), name).toEqual([`scheduled: ${name}`]);
      expect(logged).toContain(line);
      expect(logged).toContain(MARK);
      expect(everythingSent()).not.toMatch(new RegExp(`${MARK}|D1_ERROR|SELECT|DELETE`));
    }
  });

  describe("in a tool of an AI app", () => {
    /** Calls a tool the way the library does, with its answer as the AI app gets it. */
    const tool = async (name: string, args: Record<string, unknown>) => {
      const identity = makeIdentity({ userId: w.roots.ownerUserId, role: "admin", personalWorkspaceId: w.roots.ownerPersonalWorkspaceId });
      const server = buildMcpServer(w.env, ctx(), identity);
      const [a, b] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: MARK, version: "1" });
      await Promise.all([client.connect(a), server.connect(b)]);
      try { return await client.callTool({ name, arguments: args }) as any; } finally { await client.close(); await drain(); }
    };

    it("is reported by the tool's name, without its input, and the app gets the answer it always got", async () => {
      await save();
      const { content: [{ text }] } = await tool("remember", { content: "A plain note" });
      const id = (await w.rows(`SELECT id FROM entries`))[0].id;
      expect(text).toContain(id);
      expect(sent).toEqual([]);

      breaks = /INSERT INTO entries\b/i;
      const thrown = await tool("remember", { content: `A note about ${MARK}`, tags: [MARK.toLowerCase()] });
      expect(thrown).toEqual({ isError: true, content: [{ type: "text", text: expect.stringMatching(new RegExp(`^D1_ERROR: near [^\n]*A note about ${MARK}`)) }] });
      breaks = /UPDATE entries/i;
      expect(await tool("append", { id, addition: MARK })).toEqual({ content: [{ type: "text", text: `Couldn't add to memory ${id} just now. Try again in a few minutes.` }] });
      breaks = /FROM entries/i;
      expect((await tool("get_prompt_capsule", { kind: "core" })).content[0].text).toContain("internal_error");

      expect(events().map((e) => e.transaction)).toEqual(["MCP remember", "MCP append", "MCP get_prompt_capsule"]);
      expect(events()[0].exception.values.at(-1)).toMatchObject({ type: "Error" });
      expect(everythingSent()).not.toMatch(new RegExp(`${MARK}|D1_ERROR|UPDATE|INSERT|${id}`, "i"));
    });

    it("is not reported when it is an answer, or a call that never reached a tool", async () => {
      await save();
      breaks = /INSERT INTO entries\b/i;
      for (const make of answers) {
        failure = make;
        expect((await tool("remember", { content: "A plain note" })).isError).toBe(true);
      }
      expect((await tool(MARK, {})).isError).toBe(true);
      expect((await tool("remember", { content: 7 })).isError).toBe(true);
      expect(sent).toEqual([]);
      failure = () => new Error("not one of them");
      await tool("remember", { content: "A plain note" });
      expect(sent).toHaveLength(1);
    });
  });

  it("is not reported when it is an answer: the daily limits, a refused credential, a rule", async () => {
    await save();
    breaks = /users/i;
    for (const make of answers) {
      failure = make;
      await call("POST", "/mcp", { body: {} }).catch(() => {});
    }
    expect(sent).toEqual([]);
    failure = () => new Error("not one of them");
    await call("POST", "/mcp", { body: {} }).catch(() => {});
    expect(sent).toHaveLength(1);
  });

  it("goes out at most ten times a minute", async () => {
    await save();
    breaks = /users/i;
    for (let i = 0; i < 13; i++) await call("GET", "/count").catch(() => {});
    expect(sent).toHaveLength(10);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    await call("GET", "/count").catch(() => {});
    expect(sent).toHaveLength(11);
  });

  it("still reaches the caller when Sentry fails, with no second report and no address in the log", async () => {
    await save();
    breaks = /users/i;
    for (const broken of [() => { throw new Error(`cannot reach ${DSN}`); }, () => new Response(`no ${KEY}`, { status: 403 })]) {
      answer = broken;
      sent = [];
      await expect(call("GET", "/count")).rejects.toThrow("D1_ERROR");
      expect(sent).toHaveLength(1);
    }
    expect(logged).toContain("Error report not taken by Sentry");
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain("sentry.io");
  });

  it("waits as long as Sentry asks", async () => {
    await save();
    breaks = /users/i;
    answer = () => new Response(null, { status: 429, headers: { "Retry-After": "120" } });
    await call("GET", "/count").catch(() => {});
    await call("GET", "/count").catch(() => {});
    expect(sent).toHaveLength(1);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
    await call("GET", "/count").catch(() => {});
    expect(sent).toHaveLength(2);
  });

  it("is reported with a Cloudflare secret even while the whole database is down; a bad one there sends nothing", async () => {
    w.env.SENTRY_DSN = DSN;
    breaks = /./;
    await call("GET", "/count").catch(() => {});
    expect(sent).toHaveLength(1);
    w.env.SENTRY_DSN = `https://${KEY}@localhost/1`;
    await call("GET", "/count").catch(() => {});
    expect(sent).toHaveLength(1);
    expect(logged).not.toContain(KEY);
  });

  it("sends nothing without an address, and a request that works never reads the setting", async () => {
    await call("GET", "/count");
    statements = [];
    expect((await call("GET", "/count")).status).toBe(200);
    expect(statements.filter((s) => s.includes("app_secrets"))).toEqual([]);
    breaks = /users/i;
    await call("GET", "/count").catch(() => {});
    expect(sent).toEqual([]);
    expect(statements.filter((s) => s.includes("app_secrets"))).toHaveLength(1);
  });
});

describe("the routes", () => {
  const state = async (token?: string) => (await call("GET", "/error-reports", { token })).json();

  it("save, show the host only, and clear", async () => {
    expect(await state()).toEqual({ ok: true, on: false, source: "none", host: null, updatedAt: null, problem: null });
    const saved = await call("PUT", "/settings/secrets/SENTRY_DSN", { body: { value: DSN } });
    expect(saved.status).toBe(200);
    expect(await saved.text()).not.toMatch(/sentry\.io|0123456789abcdef/);
    for (const token of [w.env.AUTH_TOKEN!, w.ada.token]) {
      expect(await state(token)).toEqual({ ok: true, on: true, source: "saved", host: "o1.ingest.de.sentry.io", updatedAt: expect.any(Number), problem: null });
    }
    expect((await call("DELETE", "/settings/secrets/SENTRY_DSN")).status).toBe(200);
    expect(await state()).toMatchObject({ on: false, source: "none" });
    const trail = await w.rows(`SELECT event, payload FROM admin_events WHERE event LIKE 'setting_%' ORDER BY created_at, rowid`);
    expect(trail).toEqual([{ event: "setting_saved", payload: `{"name":"SENTRY_DSN"}` }, { event: "setting_cleared", payload: `{"name":"SENTRY_DSN"}` }]);
  });

  it("refuse a bad or private address, and keep the one there was", async () => {
    await save();
    for (const value of ["x", `http://${KEY}@sentry.example.com/1`, `https://${KEY}@10.0.0.1/1`, `https://${KEY}@sentry.local/1`]) {
      const res = await call("PUT", "/settings/secrets/SENTRY_DSN", { body: { value } });
      expect(res.status).toBe(400);
      expect(await res.text()).not.toContain(KEY);
    }
    expect(await state()).toMatchObject({ on: true, host: "o1.ingest.de.sentry.io" });
  });

  it("say what is wrong with a Cloudflare secret, without repeating it", async () => {
    w.env.SENTRY_DSN = `http://${KEY}@sentry.example.com/1`;
    expect(await state()).toEqual({ ok: true, on: false, source: "cloudflare", host: null, updatedAt: null, problem: "A Sentry address (DSN) must start with https://" });
    expect((await call("POST", "/error-reports/test")).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("answer like an unknown path to whoever may not, and send nothing for them", async () => {
    await save();
    expect((await call("GET", "/error-reports", { token: w.dana.token })).status).toBe(404);
    for (const token of [w.ada.token, w.dana.token]) expect((await call("POST", "/error-reports/test", { token })).status).toBe(404);
    for (const [method, path] of [["GET", "/error-reports"], ["POST", "/error-reports/test"]]) expect((await call(method, path, { token: null })).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it("test: one harmless event, and what Sentry answered", async () => {
    const test = () => call("POST", "/error-reports/test");
    expect((await test()).status).toBe(400);
    await save();
    const good = await test();
    expect(good.status).toBe(200);
    const [event] = events();
    expect(await good.json()).toEqual({ ok: true, status: 200, event_id: event.event_id });
    expect(event).toMatchObject({ level: "info", transaction: "POST /error-reports/test", exception: { values: [{ type: "TestReport", value: "A test from your Brain Locker. Nothing is wrong." }] } });
    answer = () => new Response(`denied ${KEY}`, { status: 403 });
    const refused = await test();
    expect(refused.status).toBe(502);
    expect(await refused.json()).toEqual({ ok: false, status: 403, error: "Sentry refused the report (HTTP 403). Copy the address (DSN) again from your Sentry project" });
    answer = () => { throw new Error(DSN); };
    expect(await (await test()).json()).toEqual({ ok: false, status: null, error: "Sentry did not answer. Check the address, then try again" });
    answer = () => Response.json({});
    for (let i = 0; i < 7; i++) await test();
    expect((await test()).status).toBe(429);
    expect(sent).toHaveLength(10);
  });
});
