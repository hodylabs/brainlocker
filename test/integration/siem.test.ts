/** The activity log to a SIEM and as a file: who may, what leaves the app, and what happens when the other side fails. Real SQL, and a stand-in for the other side. */
import { createHmac } from "node:crypto";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../../src/config";
import worker from "../../src/index";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { deliverStreams } from "../../src/siem/deliver";
import { CSV_CASES, cellsThatRun } from "../helpers/csv-cases";
import { makeNotifyWorld, TEAM_B, type NotifyWorld } from "../helpers/notify-env";

// Real stateless MCP transport for /mcp (the global setup stubs agents/mcp with a bare "mcp" body).
vi.mock("agents/mcp", async () => {
  const dir = resolve(import.meta.dirname, "../../node_modules/agents/dist");
  const file = readdirSync(dir).find((f) => f.startsWith("handler-stateless-") && f.endsWith(".js"));
  if (!file) throw new Error("agents/dist/handler-stateless-*.js not found");
  const real = await import(/* @vite-ignore */ resolve(dir, file));
  const make = real.createStatelessMcpHandler ?? real.t;
  return { createLegacyMcpHandler: (server: unknown, opts?: unknown) => make(() => server, opts) };
});

const HOUR = 3600_000;
const TOKEN = "SPLUNK-TOKEN-VALUE";
const SPLUNK = { kind: "splunk", name: "Main", url: "https://splunk.example.com:8088", token: TOKEN };
const GENERIC = { kind: "generic", url: "https://collect.example.com/in?key=URL-KEY-VALUE" };
const ELASTIC = { kind: "elastic", url: "https://es.example.com", api_key: "ELASTIC-KEY-VALUE", index: "brainlocker" };
const SENTINEL = {
  kind: "sentinel", endpoint: "https://dce-1.westeurope-1.ingest.monitor.azure.com/ignored", tenant: "11111111-1111-4111-8111-111111111111",
  app_id: "22222222-2222-4222-8222-222222222222", secret: "AZURE-SECRET-VALUE", rule_id: "dcr-0123456789abcdef0123456789abcdef", stream: "Custom-BrainLocker_CL",
};
const SECRETS = [TOKEN, "URL-KEY-VALUE", "ELASTIC-KEY-VALUE", "AZURE-SECRET-VALUE", ":8088", "/in?"];

let w: NotifyWorld;
let pending: Promise<unknown>[];
let sent: { url: string; init: RequestInit }[];
let answer: (url: string, body: string) => Response | Promise<Response>;
const logs: unknown[][] = [];
const splunkOk = () => Response.json({ text: "Success", code: 0 });

const settle = async () => { for (let i = 0; i < pending.length; i++) await pending[i]; };
const call = async (method: string, path: string, token = w.env.AUTH_TOKEN!, body?: unknown) => {
  pending = [];
  const res = await worker.fetch(new Request(`https://brain.example${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), w.env, { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext);
  await settle();
  return res;
};
const add = async (body: unknown) => {
  const res = await call("POST", "/siem/streams", undefined, body);
  expect(res.status).toBe(201);
  return (await res.json()) as any;
};
const state = async () => ((await (await call("GET", "/siem/streams")).json()) as any).streams;
const hourly = (fetchesLeft = 50) => deliverStreams(w.env, { fetchesLeft });
/** Adds a stream, sends it its own "added" event, and forgets that. */
const ready = async (body: unknown) => {
  const made = await add(body);
  await hourly();
  sent.length = 0;
  return made.stream.id as string;
};
const splunkEvents = () => sent.flatMap(s => String(s.init.body).trim().split("\n").map(l => JSON.parse(l).event));

const note = (id: string, workspace: string) =>
  w.run(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, 'NOTE-TEXT', '["NOTE-TAG"]', 'api', 1, 1, '[]', ?, 'u')`, id, workspace);
let n = 0;
const entryEvent = (entryId: string, event: string, payload: unknown = {}, at = Date.now()) =>
  w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`, `e${++n}`, entryId, w.dana.userId, event, typeof payload === "string" ? payload : JSON.stringify(payload), at);
const adminEvent = (event: string, payload: unknown = {}, workspace = "", at = Date.now()) =>
  w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES (?, ?, '', ?, ?, ?, ?)`, `a${++n}`, w.ada.userId, workspace, event, JSON.stringify(payload), at);
const accessEvent = (o: { workspaces: string[]; entries?: string[]; words?: string; count?: number; at?: number }) =>
  w.run(`INSERT INTO access_events (created_at, actor_id, action, channel, client, workspace_ids, entry_ids, words, count) VALUES (?, ?, 'searched', 'mcp', 'Claude', ?, ?, ?, ?)`,
    o.at ?? Date.now(), w.dana.userId, JSON.stringify(o.workspaces), JSON.stringify(o.entries ?? []), o.words ?? "", o.count ?? 1);

beforeEach(async () => {
  pending = []; sent = []; n = 0; logs.length = 0;
  resetSettingsKeyCache();
  w = await makeNotifyWorld();
  answer = splunkOk;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { sent.push({ url: String(url), init }); return answer(String(url), String(init.body)); }));
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args); });
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("who may do what", () => {
  it("the owner changes, an admin reads the state, a member gets what an unknown path gets", async () => {
    const { stream } = await add(SPLUNK);
    const writes: [string, string, unknown?][] = [
      ["POST", "/siem/streams", GENERIC], ["PATCH", `/siem/streams/${stream.id}`, { enabled: false }], ["DELETE", `/siem/streams/${stream.id}`],
      ["POST", `/siem/streams/${stream.id}/test`, {}], ["GET", "/siem/download?from=2026-01-01&to=2026-01-02"],
    ];
    const unknown = await call("GET", "/no-such-route", w.dana.token);
    for (const [method, path, body] of writes) for (const who of [w.ada, w.dana]) {
      const res = await call(method, path, who.token, body);
      expect([res.status, await res.text()], `${method} ${path}`).toEqual([404, "Not found"]);
      expect((await call(method, path, "nobody", body)).status).toBe(401);
    }
    expect(unknown.status).toBe(404);
    expect((await call("GET", "/siem/streams", w.dana.token)).status).toBe(404);
    expect(await (await call("GET", "/siem/streams", w.ada.token)).json()).toMatchObject({ ok: true, can_change: false, max: 3, streams: [{ host: "splunk.example.com", enabled: true }] });
    expect(await w.rows(`SELECT enabled FROM log_streams`)).toEqual([{ enabled: 1 }]);
  });

  it("never gives back or logs an address or key, and seals them", async () => {
    answer = () => { throw new Error("connect https://collect.example.com/in?key=URL-KEY-VALUE failed"); };
    const texts: string[] = [];
    for (const body of [SPLUNK, GENERIC, ELASTIC]) texts.push(JSON.stringify((await add(body)).stream));
    await hourly();
    texts.push(JSON.stringify(await state()), JSON.stringify(await w.rows(`SELECT * FROM log_streams`)), JSON.stringify(await w.rows(`SELECT * FROM admin_events`)), JSON.stringify(logs));
    for (const secret of SECRETS) for (const text of texts) expect(text).not.toContain(secret);
    expect(await state()).toMatchObject([{ error: { code: "no_answer", status: null, type: null } }, {}, {}]);
  });

  it("refuses an address or field it should not use, a fourth stream, and a key as a name", async () => {
    const refused: [unknown, string?][] = [
      [{ ...SPLUNK, url: "http://splunk.example.com" }], [{ ...SPLUNK, url: "https://10.0.0.1" }], [{ ...SPLUNK, url: "https://splunk.internal" }],
      [{ ...SPLUNK, token: "a\r\nX-Other: b" }, "bad_token"], [{ ...ELASTIC, index: "../_all" }, "bad_index"], [{ ...ELASTIC, index: "a/b" }, "bad_index"],
      [{ ...SENTINEL, endpoint: "https://ingest.monitor.azure.com.evil.example" }, "bad_endpoint"], [{ ...SENTINEL, tenant: "../x" }, "bad_tenant"],
      [{ ...SENTINEL, rule_id: "dcr-1/../2" }, "bad_rule_id"], [{ kind: "other" }, "bad_kind"], [[], "bad_json"], [{ ...SPLUNK, name: "x".repeat(61) }, "bad_name"],
    ];
    for (const [body, code] of refused) {
      const res = await call("POST", "/siem/streams", undefined, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      if (code) expect(((await res.json()) as any).code).toBe(code);
    }
    expect((await call("POST", "/siem/streams", undefined, { ...SPLUNK, name: `ghp_${"a1B2".repeat(9)}` })).status).toBe(422);
    for (let i = 0; i < 3; i++) await add(SPLUNK);
    expect(await (await call("POST", "/siem/streams", undefined, SPLUNK)).json()).toMatchObject({ code: "too_many" });
    expect(await w.rows(`SELECT COUNT(*) AS n FROM log_streams`)).toEqual([{ n: 3 }]);
  });

  it("records every switch once, and nothing for a switch that changes nothing", async () => {
    const { stream } = await add(SPLUNK);
    const flip = (enabled: boolean) => call("PATCH", `/siem/streams/${stream.id}`, undefined, { enabled });
    for (const on of [true, false, false, true]) expect((await flip(on)).status).toBe(200);
    expect((await call("DELETE", `/siem/streams/${stream.id}`)).status).toBe(200);
    expect((await call("DELETE", `/siem/streams/${stream.id}`)).status).toBe(404);
    const events = await w.rows(`SELECT event, actor_id, payload FROM admin_events WHERE event LIKE 'log_stream_%' ORDER BY rowid`);
    expect(events.map(e => e.event)).toEqual(["log_stream_added", "log_stream_off", "log_stream_on", "log_stream_removed"]);
    for (const e of events) {
      expect(e.actor_id).toBe(w.roots.ownerUserId);
      expect(JSON.parse(e.payload)).toEqual({ kind: "splunk", host: "splunk.example.com", stream: stream.id });
    }
  });

  it("sends one test a minute", async () => {
    const id = await ready(SPLUNK);
    const res = await call("POST", `/siem/streams/${id}/test`);
    expect(await res.json()).toEqual({ ok: true, sent: true, error: null });
    expect(splunkEvents()).toMatchObject([{ event: "log_stream_test", source: "admin" }]);
    expect((await call("POST", `/siem/streams/${id}/test`)).status).toBe(429);
    expect(sent).toHaveLength(1);
  });
});

describe("what is sent", () => {
  it("starts at now, then sends each event once and in order", async () => {
    await adminEvent("team_renamed", { name: "Before" });
    await add(SPLUNK);
    // The request that added it wrote an event, so that one went out already.
    expect(splunkEvents().map(e => e.event)).toEqual(["log_stream_added"]);
    sent.length = 0;
    await adminEvent("team_renamed", { name: "One" }, w.roots.companyWorkspaceId);
    await adminEvent("team_mode_set", { mode: "open" }, TEAM_B);
    await hourly();
    await hourly();
    expect(sent).toHaveLength(1);
    expect(splunkEvents()).toEqual([
      expect.objectContaining({ id: "admin:a2", source: "admin", event: "team_renamed", actor: { id: w.ada.userId, name: "Ada" }, subject: null, app: null, detail: { name: "One" } }),
      expect.objectContaining({ id: "admin:a3", locker: { id: TEAM_B, name: "Platform" } }),
    ]);
  });

  it("sends only notes shared now and shared at the time, without text, tags or another note's ID", async () => {
    const company = w.roots.companyWorkspaceId;
    const mine = w.dana.personalWorkspaceId;
    await ready(SPLUNK);
    for (const [id, at] of [["shared", company], ["mine", mine], ["was-mine", company], ["now-mine", mine], ["again", company], ["odd", company]]) await note(id, at);
    await entryEvent("shared", "updated", { channel: "mcp", client: "Claude", by: "PRIVATE-ID", prior: { tags: "NOTE-TAG" }, workspaceId: mine });
    await entryEvent("mine", "created");
    await entryEvent("was-mine", "updated");
    await entryEvent("was-mine", "shared", { workspaceId: company, fromWorkspaceId: mine, channel: "rest" });
    await entryEvent("now-mine", "updated");
    await entryEvent("now-mine", "unshared", { workspaceId: mine, fromWorkspaceId: company });
    // An earlier note with this ID, gone for good.
    await entryEvent("again", "updated");
    await entryEvent("again", "purged");
    await entryEvent("again", "created");
    // A move that does not say from where: what came before it could have been private.
    await entryEvent("odd", "updated");
    await entryEvent("odd", "shared", "{broken");
    await entryEvent("gone", "deleted", { trash: false });
    await hourly();
    expect(splunkEvents().map(e => `${e.subject.id} ${e.event}`)).toEqual(["shared updated", "was-mine shared", "again created", "odd shared"]);
    expect(splunkEvents()[0]).toMatchObject({ subject: { id: "shared", name: null }, locker: { id: company }, app: "Claude", detail: { channel: "mcp" } });
    const body = String(sent[0].init.body);
    for (const no of ["NOTE-TEXT", "NOTE-TAG", "PRIVATE-ID", "now-mine", mine]) expect(body).not.toContain(no);
  });

  it("sends a note's move to the trash, from the locker it was in", async () => {
    await ready(SPLUNK);
    await w.run(`INSERT INTO entries_trash (id, workspace_id, content, row_json, deleted_at) VALUES ('binned', ?, 'NOTE-TEXT', '{}', 1)`, TEAM_B);
    await entryEvent("binned", "deleted", { trash: true });
    await hourly();
    expect(splunkEvents()).toMatchObject([{ event: "deleted", subject: { id: "binned" }, locker: { id: TEAM_B }, detail: { trash: true } }]);
  });

  it("says of a read in My Locker only that, and how much", async () => {
    const company = w.roots.companyWorkspaceId;
    const mine = w.dana.personalWorkspaceId;
    await ready(SPLUNK);
    await note("open", company);
    await note("moved", mine);
    await accessEvent({ workspaces: [company], entries: ["open", "moved"], words: "shared words", count: 2 });
    await accessEvent({ workspaces: [mine], entries: ["moved", "open"], words: "SECRET WORDS", count: 7 });
    await accessEvent({ workspaces: [mine, company], entries: ["open"], words: "SECRET WORDS", count: 3 });
    await hourly();
    const [one, two, three] = splunkEvents();
    expect(one).toMatchObject({ id: "access:1", source: "access", event: "searched", app: "Claude", locker: { id: company }, detail: { count: 2, notes: ["open"], words: "shared words" } });
    expect(two).toMatchObject({ locker: { id: null, name: "My Locker" }, detail: { channel: "mcp", count: 7 } });
    expect(Object.keys(two.detail)).toEqual(["channel", "count"]);
    expect(three).toMatchObject({ locker: null, detail: { count: 3, notes: ["open"], lockers: [{ id: company }, { id: null, name: "My Locker" }] } });
    for (const no of ["SECRET WORDS", "moved", mine]) expect(String(sent[0].init.body)).not.toContain(no);
  });

  it("never sends a personal project or skill, a skill's name the owner cannot read, and gets past a long run of private rows", async () => {
    await ready(SPLUNK);
    for (let i = 0; i < 230; i++) await adminEvent(i % 2 ? "project_created" : "own_skill_published", { slug: "PRIVATE" }, w.dana.personalWorkspaceId);
    await adminEvent("skill_published", { teamId: TEAM_B, skill: "HIDDEN", version: 1 }, TEAM_B);
    await adminEvent("skill_published", { teamId: w.roots.companyWorkspaceId, skill: "Visible", version: 1 }, w.roots.companyWorkspaceId);
    await hourly();
    expect(splunkEvents().map(e => e.detail)).toEqual([{ teamId: TEAM_B, version: 1 }, { teamId: w.roots.companyWorkspaceId, skill: "Visible", version: 1 }]);
    expect(String(sent[0].init.body)).not.toContain("PRIVATE");
  });

  it("goes out right after the request that wrote the event, and an install without a stream asks nothing more", async () => {
    const rename = (name: string) => call("PATCH", "/config", undefined, { ACCESS_LOG_DAYS: Number(name) });
    await rename("30");
    w.sqlite.issued.length = 0;
    await rename("31");
    await call("GET", "/siem/streams");
    expect(w.sqlite.issued.filter(s => /UPDATE log_streams|EXISTS \(SELECT 1 FROM log_streams/.test(s))).toEqual([]);
    await add(SPLUNK);
    sent.length = 0;
    await rename("32");
    expect(splunkEvents().map(e => e.event)).toEqual(["access_log_off"]);
    // Nothing written: nobody is asked.
    w.sqlite.issued.length = 0;
    await call("GET", "/list");
    expect(w.sqlite.issued.filter(s => s.includes("log_streams"))).toEqual([]);
  });

  it("goes out after an AI app's tool call too", async () => {
    await note("open", w.roots.companyWorkspaceId);
    await ready(SPLUNK);
    pending = [];
    const res = await worker.fetch(new Request("https://brain.example/mcp", {
      method: "POST", headers: { Authorization: `Bearer ${w.env.AUTH_TOKEN}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", Host: "brain.example" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_status", arguments: { id: "open", status: "canonical" } } }),
    }), w.env, { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext);
    expect(await res.text()).toContain("open");
    await settle();
    expect(splunkEvents()).toMatchObject([{ source: "note", event: "status_changed", subject: { id: "open" }, detail: { channel: "mcp" } }]);
  });

  it("an hour with three streams stays small", async () => {
    for (let i = 0; i < 3; i++) await add(SPLUNK);
    await hourly();
    await adminEvent("team_created");
    w.sqlite.issued.length = 0;
    await hourly();
    // The claim, the key, and for each stream one read, whether it is still on, and one write.
    expect(w.sqlite.issued.length).toBeLessThanOrEqual(11);
  });
});

describe("when the other side fails", () => {
  it("keeps the place, tries again each hour, says so once after a day, and catches up", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    const id = await ready(SPLUNK);
    await adminEvent("team_created", { name: "Kept" });
    answer = () => Response.json({ text: "Invalid token", code: 4 }, { status: 403 });
    for (let hour = 0; hour < 30; hour++) { await hourly(); vi.advanceTimersByTime(HOUR); }
    expect(sent).toHaveLength(30);
    expect((await state())[0]).toMatchObject({ error: { code: "refused", status: 403 }, failing_since: expect.any(Number) });
    const failing = await w.rows(`SELECT payload FROM admin_events WHERE event = 'log_stream_failing'`);
    expect(failing.map(f => JSON.parse(f.payload))).toEqual([{ kind: "splunk", host: "splunk.example.com", stream: id }]);
    // A request does not try a failing stream again, the hour does.
    sent.length = 0;
    await call("PATCH", "/config", undefined, { ACCESS_LOG_DAYS: 33 });
    expect(sent).toEqual([]);
    answer = splunkOk;
    await hourly();
    expect(splunkEvents().map(e => e.event)).toEqual(["team_created", "log_stream_failing", "access_log_off"]);
    expect((await state())[0]).toMatchObject({ error: null, failing_since: null, last_ok_at: Date.now() });
  });

  it("two runs never send at once, and a run that died is followed by the next after its lease", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await ready(SPLUNK);
    await adminEvent("team_created");
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    answer = async () => { await held; return splunkOk(); };
    const first = hourly();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await hourly();
    expect(sent).toHaveLength(1);
    // The first one hangs past its lease: the next takes over, and the first may no longer move the cursor.
    vi.advanceTimersByTime(3 * 60_000);
    answer = splunkOk;
    await hourly();
    expect(sent).toHaveLength(2);
    const after = await w.rows(`SELECT * FROM log_streams`);
    release();
    await first;
    expect(await w.rows(`SELECT * FROM log_streams`)).toEqual(after);
  });

  it("a stream removed or switched off while it is being sent stops there", async () => {
    const id = await ready(SPLUNK);
    for (let i = 0; i < 250; i++) await adminEvent("team_created");
    answer = async () => { await w.run(`UPDATE log_streams SET enabled = 0 WHERE id = ?`, id); return splunkOk(); };
    await hourly();
    expect(sent).toHaveLength(1);
    expect(await w.rows(`SELECT enabled, lease_until FROM log_streams`)).toEqual([{ enabled: 0, lease_until: null }]);
    await w.run(`UPDATE log_streams SET enabled = 1`);
    answer = async () => { await w.run(`DELETE FROM log_streams WHERE id = ?`, id); return splunkOk(); };
    await hourly();
    expect(sent).toHaveLength(2);
    expect(await w.rows(`SELECT * FROM log_streams`)).toEqual([]);
  });

  it("a batch that was already taken is not sent once the stream is off or gone, and that is no failure", async () => {
    const id = await ready(SPLUNK);
    await adminEvent("team_created");
    const batch = w.env.DB.batch;
    /** Between reading what is sent next and sending it. */
    const during = (change: string) => {
      (w.env.DB as any).batch = async (list: any) => {
        w.env.DB.batch = batch;
        const pages = await batch.call(w.env.DB, list);
        await w.run(change, id);
        return pages;
      };
    };
    during(`UPDATE log_streams SET enabled = 0 WHERE id = ?`);
    await hourly();
    expect(sent).toEqual([]);
    expect(await w.rows(`SELECT enabled, lease_until, failing_since FROM log_streams`)).toEqual([{ enabled: 0, lease_until: null, failing_since: null }]);
    // Resumed, it is sent after all.
    await w.run(`UPDATE log_streams SET enabled = 1`);
    await hourly();
    expect(splunkEvents()).toMatchObject([{ event: "team_created" }]);
    await adminEvent("team_created");
    during(`DELETE FROM log_streams WHERE id = ?`);
    await hourly();
    expect(sent).toHaveLength(1);
  });

  it("Azure: switched off while it signs in, nothing is posted", async () => {
    answer = url => url.includes("login") ? Response.json({ access_token: "abc" }) : new Response(null, { status: 204 });
    const id = await ready(SENTINEL);
    await adminEvent("team_created");
    answer = async () => { await w.run(`UPDATE log_streams SET enabled = 0 WHERE id = ?`, id); return Response.json({ access_token: "abc" }); };
    await hourly();
    expect(sent.map(s => new URL(s.url).hostname)).toEqual(["login.microsoftonline.com"]);
    expect(await w.rows(`SELECT lease_until, failing_since FROM log_streams`)).toEqual([{ lease_until: null, failing_since: null }]);
  });

  it("spends no more outside requests than are left, and calls that no failure", async () => {
    await ready(SPLUNK);
    await adminEvent("team_created");
    await hourly(0);
    expect(sent).toEqual([]);
    await w.run(`DELETE FROM log_streams`);
    answer = url => url.includes("login") ? Response.json({ access_token: "t" }) : new Response(null, { status: 204 });
    await ready(SENTINEL);
    await adminEvent("team_created");
    await hourly(1);
    expect(sent).toEqual([]);
    expect(await w.rows(`SELECT failing_since, lease_until FROM log_streams`)).toEqual([{ failing_since: null, lease_until: null }]);
  });

  it("splits a backlog by size and loses nothing", async () => {
    await ready(SPLUNK);
    for (let i = 0; i < 260; i++) await adminEvent("team_created", { name: "ש".repeat(1900) });
    for (let i = 0; i < 3; i++) await hourly();
    expect(new Set(splunkEvents().map(e => e.id)).size).toBe(260);
    expect(splunkEvents()).toHaveLength(260);
    for (const s of sent) expect(new TextEncoder().encode(String(s.init.body)).byteLength).toBeLessThan(1_000_000);
  });

  it("a target that no longer opens asks to be added again", async () => {
    await ready(SPLUNK);
    await w.run(`UPDATE log_streams SET target_sealed = 'AAAA.AAAA'`);
    await adminEvent("team_created");
    await hourly();
    expect(sent).toEqual([]);
    expect((await state())[0].error).toEqual({ code: "unreadable", status: null, type: null });
  });
});

describe("each maker's format", () => {
  it("Splunk: one object after another, with its time, to the event path", async () => {
    await add(SPLUNK);
    expect(sent[0].url).toBe("https://splunk.example.com:8088/services/collector/event");
    expect(sent[0].init).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: `Splunk ${TOKEN}` } });
    const line = JSON.parse(String(sent[0].init.body).trim());
    expect(line).toEqual({ time: Date.parse(line.event.at) / 1000, source: "brainlocker", sourcetype: "_json", event: expect.objectContaining({ event: "log_stream_added" }) });
  });

  it("generic: JSON lines, signed with the key shown once", async () => {
    answer = () => new Response("whatever", { status: 202 });
    const { signing_key: key } = await add(GENERIC);
    const { headers, body } = sent[0].init as any;
    expect(headers["X-SB-Signature"]).toBe(createHmac("sha256", key).update(`${headers["X-SB-Timestamp"]}.${body}`).digest("hex"));
    expect(JSON.parse(body.trim())).toMatchObject({ event: "log_stream_added", source: "admin" });
    expect(JSON.stringify(await state())).not.toContain(key);
  });

  it("Azure: signs in at Microsoft only, then posts an array the table can take", async () => {
    answer = url => url.includes("login") ? Response.json({ access_token: "AZURE-TOKEN" }) : new Response(null, { status: 204 });
    await add(SENTINEL);
    expect(sent.map(s => s.url)).toEqual([
      `https://login.microsoftonline.com/${SENTINEL.tenant}/oauth2/v2.0/token`,
      `https://dce-1.westeurope-1.ingest.monitor.azure.com/dataCollectionRules/${SENTINEL.rule_id}/streams/${SENTINEL.stream}?api-version=2023-01-01`,
    ]);
    expect(Object.fromEntries(new URLSearchParams(String(sent[0].init.body)))).toEqual({
      client_id: SENTINEL.app_id, client_secret: SENTINEL.secret, scope: "https://monitor.azure.com//.default", grant_type: "client_credentials",
    });
    const [row] = JSON.parse(String(sent[1].init.body));
    expect(row).toMatchObject({ TimeGenerated: row.at, EventId: expect.stringMatching(/^admin:/), event: "log_stream_added" });
    expect(row).not.toHaveProperty("id");
    answer = () => Response.json({ error: "invalid_client", error_description: "AADSTS7000215 SECRET" }, { status: 401 });
    await adminEvent("team_created");
    await hourly();
    expect((await state())[0].error).toEqual({ code: "refused", status: 401, type: "invalid_client" });
  });

  it("Elastic: creates by ID, and one refused event keeps the whole batch for the next try", async () => {
    const all = (body: string, status: (i: number) => number) => {
      const items = body.trim().split("\n").filter((_, i) => i % 2 === 0).map((_, i) => status(i))
        .map(s => ({ create: { status: s, ...(s >= 300 ? { error: { type: s === 409 ? "version_conflict_engine_exception" : "es_rejected_execution_exception" } } : {}) } }));
      return Response.json({ errors: items.some(i => i.create.status >= 300), items });
    };
    answer = (_, body) => all(body, () => 201);
    await ready(ELASTIC);
    await adminEvent("team_created");
    await adminEvent("team_renamed");
    answer = (_, body) => all(body, i => i ? 429 : 201);
    await hourly();
    expect(sent[0].url).toBe("https://es.example.com/brainlocker/_bulk?filter_path=errors,items.*.status,items.*.error.type");
    const [action, doc] = String(sent[0].init.body).split("\n").map(l => l && JSON.parse(l));
    expect(action).toEqual({ create: { _id: "admin:a1" } });
    expect(doc).toMatchObject({ "@timestamp": doc.at, id: "admin:a1", detail: "{}" });
    expect((await state())[0].error).toEqual({ code: "failed", status: 429, type: "es_rejected_execution_exception" });
    // The first is there already, which is as good as sent.
    answer = (_, body) => all(body, i => i ? 201 : 409);
    await hourly();
    expect(sent[1].init.body).toBe(sent[0].init.body);
    expect((await state())[0].error).toBeNull();
    // An answer that does not name every event is not trusted.
    await adminEvent("team_created");
    answer = () => new Response("<html>signed out</html>");
    await hourly();
    expect((await state())[0].error).toEqual({ code: "failed", status: 200, type: null });
  });
});

describe("the file", () => {
  it("a changed setting is in the stream and in the file, with what it was and is", async () => {
    await ready(SPLUNK);
    expect((await call("PATCH", "/config", undefined, { MMR_LAMBDA: 0.42, EMAIL_FROM: "notes@x.test" })).status).toBe(200);
    await hourly();
    const day = new Date().toISOString().slice(0, 10);
    const file = (await (await call("GET", `/siem/download?from=${day}&to=${day}&format=jsonl`)).text()).trim().split("\n").map(l => JSON.parse(l));
    for (const events of [splunkEvents(), file]) {
      expect(events.filter(e => e.event === "setting_changed").map(e => [e.source, e.detail])).toEqual(expect.arrayContaining([
        ["admin", { name: "MMR_LAMBDA", old: DEFAULTS.MMR_LAMBDA, new: 0.42 }], ["admin", { name: "EMAIL_FROM" }],
      ]));
      expect(JSON.stringify(events)).not.toContain("notes@x.test");
    }
  });

  const get = (query: string) => call("GET", `/siem/download?${query}`);
  const JAN = Date.UTC(2026, 0, 10);

  it("streams every page of the period and records the download", async () => {
    for (let i = 0; i < 1003; i++) await adminEvent("team_created", {}, "", JAN + (i % 3));
    await adminEvent("team_created", { name: "Too early" }, "", Date.UTC(2025, 11, 31, 23));
    await adminEvent("team_created", { name: "Too late" }, "", Date.UTC(2026, 1, 1));
    await note("shared", TEAM_B);
    await note("mine", w.dana.personalWorkspaceId);
    await entryEvent("shared", "updated", {}, JAN);
    await entryEvent("mine", "updated", {}, JAN);
    const res = await get("from=2026-01-01&to=2026-01-31&format=jsonl");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="brainlocker-activity-2026-01-01-to-2026-01-31.jsonl"');
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const events = (await res.text()).trim().split("\n").map(l => JSON.parse(l));
    expect(new Set(events.map(e => e.id)).size).toBe(1004);
    expect(events).toHaveLength(1004);
    expect(events.at(-1)).toMatchObject({ source: "note", subject: { id: "shared" } });
    expect(JSON.parse((await w.rows(`SELECT payload FROM admin_events WHERE event = 'activity_downloaded'`))[0].payload))
      .toEqual({ from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z", format: "jsonl" });
  });

  describe("a file that stops early", () => {
    const PERIOD = "from=2026-01-01&to=2026-01-31";
    const failing: any = { bind: () => ({ all: async () => { throw new Error("Too many API requests by single worker invocation."); } }) };
    /** The third page and all after it cannot be read, as past the calls the free plan allows. */
    const breaks = () => {
      const prepare = w.env.DB.prepare.bind(w.env.DB);
      let pages = 0;
      return vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => {
        if (/^WITH x AS/.test(sql) && ++pages > 2) return failing;
        return prepare(sql);
      });
    };
    const many = () => w.run(`INSERT INTO admin_events (id, actor_id, event, created_at)
      WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 3500) SELECT 'm' || i, '', 'team_created', ${JAN} + i % 3 FROM c`);

    it.each(["jsonl", "csv"])("says so in its last line, and goes on from there without a gap or a double (%s)", async (format) => {
      await many();
      const ids: string[] = [];
      let after = "", parts = 0;
      do {
        const spy = breaks();
        const text = await (await get(`${PERIOD}&format=${format}${after && `&after=${after}`}`)).text();
        spy.mockRestore();
        const rows = text.split(/\r?\n/).filter(Boolean);
        if (format === "csv") expect(!!rows[0]?.startsWith("id,at,")).toBe(parts === 0);
        const found = rows.map((l) => (format === "csv" ? /^"([^"]*)"/.exec(l)?.[1] : JSON.parse(l).id)).filter(Boolean) as string[];
        const stop = found.at(-1)?.startsWith("incomplete:") ? found.pop()! : "";
        ids.push(...found);
        after = stop.slice("incomplete:".length);
        parts++;
      } while (after && parts < 9);
      expect([parts, ids.length, new Set(ids).size]).toEqual([3, 3500, 3500]);
      expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'activity_downloaded'`)).toHaveLength(3);
    });

    it("breaks off when not even one page can be read", async () => {
      const prepare = w.env.DB.prepare.bind(w.env.DB);
      vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { return /^WITH x AS/.test(sql) ? failing : prepare(sql); });
      await expect((await get(PERIOD)).text()).rejects.toThrow();
    });

    it("goes on only inside the period asked for, and writes nothing otherwise", async () => {
      const from = Date.UTC(2026, 0, 1), to = Date.UTC(2026, 1, 1);
      for (const after of ["", "admin", `admin.${from - 1}.0.${to}`, `admin.${from}.0.${to + 1}`, `other.${from}.0.${to}`, `admin.${from}.-1.${to}`, `admin.${from}.0 OR 1=1.${to}`, `admin.${from}.0.${to}.1`]) {
        const res = await get(`${PERIOD}&after=${encodeURIComponent(after)}`);
        expect([res.status, ((await res.json()) as any).code], after).toEqual([400, "bad_after"]);
      }
      expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'activity_downloaded'`)).toEqual([]);
      expect((await get(`${PERIOD}&after=admin.${from}.0.${to}`)).status).toBe(200);
    });
  });

  it("CSV: no cell a spreadsheet would run", async () => {
    const names = ["=1+1", "+1", "-1", "@x", "\t=1", " =1", "\r=1", "＝1", 'a"b,c'];
    for (const [i, name] of names.entries()) {
      await w.run(`INSERT INTO users (id, name, role, token_hash, created_at) VALUES (?1, ?2, 'member', ?1, 1)`, `x${i}`, name);
      await w.run(`INSERT INTO admin_events (id, actor_id, event, created_at) VALUES (?, ?, 'team_created', ?)`, `c${i}`, `x${i}`, JAN + i);
    }
    const text = await (await get("from=2026-01-10&to=2026-01-10&format=csv")).text();
    expect(text.startsWith("id,at,source,event,actor_id")).toBe(true);
    for (const name of names.slice(0, -1)) expect(text).toContain(`"'${name.replace(/^[\t\r]/, "$&'")}"`);
    expect(text).toContain('"a""b,c"');
  });

  it("CSV: a value stays text where the list separator is a semicolon", async () => {
    for (const [i, name] of CSV_CASES.entries()) {
      await w.run(`INSERT INTO users (id, name, role, token_hash, created_at) VALUES (?1, ?2, 'member', ?1, 1)`, `x${i}`, name);
      await w.run(`INSERT INTO admin_events (id, actor_id, event, created_at) VALUES (?, ?, 'team_created', ?)`, `c${i}`, `x${i}`, JAN + i);
    }
    const text = await (await get("from=2026-01-10&to=2026-01-10&format=csv")).text();
    expect(text.match(/team_created/g)).toHaveLength(CSV_CASES.length);
    expect(cellsThatRun(text)).toEqual([]);
  });

  it("refuses a period that is missing, turned round or over 31 days, and writes nothing", async () => {
    for (const [query, code] of [["", "bad_period"], ["from=2026-01-02&to=2026-01-01", "bad_period"], ["from=yesterday&to=2026-01-01", "bad_period"],
      ["from=2026-01-01&to=2026-02-01", "too_long"], ["from=2026-01-01&to=2026-01-02&format=xml", "bad_format"]]) {
      const res = await get(query);
      expect([res.status, ((await res.json()) as any).code], query).toEqual([400, code]);
    }
    expect(await w.rows(`SELECT * FROM admin_events WHERE event = 'activity_downloaded'`)).toEqual([]);
  });
});
