/**
 * The log of who read or searched. First that nothing is forgotten: every MCP tool and every GET route is below, either as
 * logged, and then it is really run and must leave a row, or with the reason why it is not. Then what a row may say.
 */
import "../helpers/auto-rewrite-on";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { buildMcpServer } from "../../src/mcp/server";
import { noteRead, withAccessLog } from "../../src/access-log/log";
import { OLD_ACCESS_EVENTS_SQL, purgeAccessLog, PURGE_BATCH } from "../../src/access-log/purge";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { hashToken, resolveIdentityFromToken } from "../../src/lib/identity";
import { createExportToken } from "../../src/lib/export-tokens";
import { organizationSettings, saveOrganizationSettings } from "../../src/lib/organization-settings";
import { createScriptKey } from "../../src/lib/script-keys";
import { createMember, createTeam } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import type { Env } from "../../src/env";
import { makeIdentity } from "../helpers/make-identity";
import { makeMemoryKV, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { scanAllRoutes } from "../helpers/route-scan";
import { openTestD1 } from "../helpers/open-test-d1";
import type { SqliteD1 } from "../helpers/sqlite-d1";
import { READ_ROUTES, READ_TOOLS } from "../helpers/team-write-cases";

// ── Every tool and route ────────────────────────────────────────────────────

/** Logged, and the calls to run. `true`: the ones in test/helpers/team-write-cases.ts. */
const LOGGED: Record<string, true | string[]> = {
  "mcp get_skill": true, "mcp brief": true, "mcp digest": true, "mcp history": true, "mcp get_prompt_capsule": true, "mcp recall": true,
  "mcp list_recent": true, "mcp explore_memory": true, "mcp get": true, "mcp connections": true,
  "GET /recall": true, "GET /list": true, "GET /entry": true, "GET /entry/version": true, "GET /trash": true, "GET /export": true,
  "GET /connections": true, "GET /graph": true, "GET /brief": true, "GET /prompt-capsules/*": ["/prompt-capsules/core?workspace=company", "/prompt-capsules/projects/roadmap?workspace=company"], "GET /digest": ["/digest?tag=weekly-sync"],
  "GET /patterns": true, "GET /stale": true, "GET /loops": true, "GET /due": true, "GET /decisions": true, "GET /standing": true,
  "GET /stats/recalled": true, "GET /extract/dry-run": true, "GET /insights/dry-run": true, "GET /team/activity": true, "GET /approvals": ["/approvals"],
  "GET /skills/:id": ["/skills/sk1"], "GET /skills/:id/versions": ["/skills/sk1/versions"], "GET /skills/:id/export": ["/skills/sk1/export"],
};

const reason = (why: string, keys: string[]) => Object.fromEntries(keys.map(k => [k, why]));
const NOT_LOGGED: Record<string, string> = {
  ...reason("a write: it is in the activity log, and answers with the person's own words or an ID (remember names a close older note when NOTICE_CONTRADICTIONS is on, and that is logged: contradictions.test.ts)", [
    "remember", "append", "update", "set_status", "share", "forget", "undo", "link", "unlink", "resolve", "save_skill"].map(t => `mcp ${t}`)),
  ...reason("names and descriptions, no note's or skill's text", ["mcp list_teams", "mcp list_projects", "mcp list_skills", "GET /projects", "GET /skills", "GET /tags"]),
  ...reason("numbers only", ["GET /stats", "GET /stats/graph", "GET /stats/activity", "GET /stats/night", "GET /health", "GET /count", "GET /approvals/count",
    "GET /decisions/calibration", "GET /ai-usage", "GET /migration/estimate", "GET /migration/status", "GET /lockers", "GET /lockers/closing"]),
  ...reason("people, settings and connections, no note", ["GET /team/members", "GET /team/members/removed", "GET /team/roster", "GET /team/me", "GET /team/workspaces", "GET /team/lockers/all", "GET /team/webhooks", "GET /export-tokens",
    "GET /script-keys", "GET /notifications/failures", "GET /notifications/me", "GET /notifications/email", "GET /automatic-updates", "GET /automatic-updates/status", "GET /config",
    "GET /integrations", "GET /push/vapid-public-key", "GET /settings/scim", "GET /settings/scim/groups", "GET /app-rules", "GET /license", "GET /networks", "GET /sign-in/code", "GET /sign-in/codes", "GET /moves", "GET /moves/preview", "GET /moves/undo", "GET /leavers", "GET /leavers/preview", "GET /leavers/undo", "GET /settings/secrets", "GET /error-reports", "GET /holds", "GET /retention", "GET /retention/preview", "GET /backup-storage", "GET /setup", "GET /sign-in/passkey", "GET /sign-in/passkey/list", "GET /sign-in/apps",
    "GET /sign-in/methods", "GET /sign-in/token-status", "GET /sign-in/options", "GET /sign-in/start", "GET /sign-in/callback", "GET /sign-in/google/start", "GET /sign-in/google/callback", "GET /scim/v2/Users", "GET /scim/v2/Users/:id", "GET /scim/v2/ServiceProviderConfig",
    "GET /scim/v2/ResourceTypes", "GET /scim/v2/ResourceTypes/User", "GET /scim/v2/Schemas", "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User", "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group",
    "GET /scim/v2/ResourceTypes/Group", "GET /scim/v2/Groups", "GET /scim/v2/Groups/:id"]),
  "GET /access-log": "this log itself: IDs, no text",
  ...reason("Family Controls: each look is in the activity log instead, which the child does not read (family.test.ts)", [
    "GET /family", "GET /family/me", "GET /family/people/:id", "GET /family/people/:id/notes", "GET /family/people/:id/notes/:item", "GET /family/people/:id/notes/:item/versions", "GET /family/people/:id/notes/:item/versions/:seq", "GET /family/people/:id/skills", "GET /family/people/:id/skills/:item", "GET /family/people/:id/trash", "GET /family/people/:id/apps", "GET /family/people/:id/activity"]),
  ...reason("the activity log and where it is sent: no note's text", ["GET /siem/streams", "GET /siem/download", "GET /warnings"]),
};
/** Not a GET, so not in the scan: POST /chat answers from text the page sent it, which an earlier search logged. POST /recall is under "search words". */

/** The row counts and does not name: the file of an export holds every note (one row, no IDs). */
const NOT_NAMED = ["GET /export"];

async function toolNames(register?: (server: ReturnType<typeof buildMcpServer>) => void): Promise<string[]> {
  const server = buildMcpServer(makeTestEnv(), { waitUntil() {} } as unknown as ExecutionContext, makeIdentity());
  register?.(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "inventory", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map(t => `mcp ${t.name}`);
}
const readingRoutes = () => [...new Set(scanAllRoutes().found)].filter(r => !/^(POST|PUT|PATCH|DELETE) /.test(r));
const unlisted = (keys: string[]) => keys.filter(k => !LOGGED[k] && !NOT_LOGGED[k]);

describe("nothing is forgotten", () => {
  it("lists every MCP tool and every reading route, once, and nothing that is gone", async () => {
    const known = [...await toolNames(), ...readingRoutes()];
    expect(unlisted(known)).toEqual([]);
    const listed = [...Object.keys(LOGGED), ...Object.keys(NOT_LOGGED)];
    expect(listed.filter(k => !known.includes(k))).toEqual([]);
    expect(listed.filter((k, i) => listed.indexOf(k) !== i)).toEqual([]);
  });

  it("fails for a new tool", async () => {
    expect(unlisted(await toolNames(s => s.registerTool("peek", { description: "x" }, async () => ({ content: [] }))))).toEqual(["mcp peek"]);
  });
});

// ── A small organization ────────────────────────────────────────────────────

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
const flush = async () => { while (pending.length) await Promise.allSettled(pending.splice(0)); };

interface Person { userId: string; personal: string; token: string }
interface Event { id: number; actor_id: string; action: string; channel: string; client: string; workspace_ids: string; entry_ids: string; words: string; count: number }
const INSIGHT = "Whenever a zebra note is written, a quagga note follows it within about one week.";

let sqlite: SqliteD1;
let env: Env;
let kv: KVNamespace;
let owner: string;
let company: string;
let platform: string;
let dana: Person; // a member of Company and Platform
let ada: Person; // an admin, in Company only

const named = (row: Event) => (JSON.parse(row.entry_ids) as (string | null)[]).filter(Boolean) as string[];

const all = async <T = any>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all()).results as T[];
const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
const events = () => all<Event>(`SELECT * FROM access_events ORDER BY id`);
const last = async () => (await events()).at(-1)!;
const settings = (patch: Parameters<typeof saveOrganizationSettings>[2]) => saveOrganizationSettings(env, owner, patch);

async function insert(id: string, workspace: string, tags: string[] = [], extra: Record<string, unknown> = {}): Promise<string> {
  const cols = { id, content: `A zebra note, ${id}`, tags: JSON.stringify(tags), source: "test", created_at: 1_700_000_000_000, vector_ids: "[]", workspace_id: workspace, actor_id: dana.userId, ...extra };
  await run(`INSERT INTO entries (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
  return id;
}

async function rest(path: string, token = dana.token, init: RequestInit = {}) {
  const res = await worker.fetch(new Request(`http://localhost${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } }), env, ctx);
  const text = await res.text();
  await flush();
  return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

async function mcp(calls: [string, Record<string, unknown>][], token = dana.token) {
  const server = buildMcpServer(env, ctx, (await resolveIdentityFromToken(token, env))!);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "x", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  const out = await Promise.all(calls.map(([name, args]) => client.callTool({ name, arguments: args, _meta: { "io.modelcontextprotocol/clientInfo": { name: "Some App" } } }) as Promise<{ isError?: boolean; content: { text: string }[] }>));
  await client.close();
  await flush();
  return out;
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = await openTestD1();
  kv = makeMemoryKV();
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, VECTORIZE: makeVectorizeMock(),
    AI: { run: vi.fn(async (model: string, opts?: { stream?: boolean }) => {
      if (model.includes("embeddinggemma")) return { data: [new Array(512).fill(0.1)] };
      const reply = JSON.stringify({ importance: 2, canonical: false, kind: "semantic", insight: true, shape: "throughline", text: INSIGHT });
      if (!opts?.stream) return { response: reply };
      return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ response: reply })}\n\ndata: [DONE]\n\n`)); c.close(); } });
    }) } as unknown as Ai,
  });
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  owner = roots.ownerUserId;
  company = roots.companyWorkspaceId;
  platform = (await createTeam(env, owner, "Platform")).id;
  const person = async (name: string, role?: string): Promise<Person> => {
    const { member, token } = await createMember(env, { name });
    if (role) await run(`UPDATE users SET role = ? WHERE id = ?`, role, member.userId);
    return { userId: member.userId, personal: member.personalWorkspaceId, token };
  };
  dana = await person("Dana");
  ada = await person("Ada", "admin");
  await run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'member', 1)`, dana.userId, platform);
  await settings({ ACCESS_LOG: "on" });
});
afterEach(async () => { await flush(); vi.restoreAllMocks(); await sqlite.close(); });

describe("every one listed as logged leaves one row a call", () => {
  beforeEach(async () => {
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, owner, platform); // so "company" names one team
    await rest("/projects", "test-token", { method: "POST", body: JSON.stringify({ name: "Roadmap", workspace: "company", team: company }) });
    await insert("n1", company, ["weekly-sync"]);
    await rest("/update", "test-token", { method: "POST", body: JSON.stringify({ id: "n1", content: "A zebra note, changed" }) });
    await insert("n2", company, ["status:canonical", "capsule:project:roadmap", "capsule-slot:decisions"]);
    await insert("n3", company, ["status:canonical", "capsule:core", "capsule-slot:identity"]);
    await rest("/link", "test-token", { method: "POST", body: JSON.stringify({ source_id: "n1", target_id: "n2" }) });
    await insert("gone", company);
    await rest("/forget", "test-token", { method: "POST", body: JSON.stringify({ id: "gone" }) });
    for (const tag of ["stale:as-of", "task", "auto-insight", "ledger:decision", "standing:active"]) {
      await insert(`t-${tag}`, company, [tag], { when_at: Date.now() - 1000, when_kind: "due", when_source: "explicit", actor_id: owner });
    }
    await insert("open", company, ["task", "project:roadmap"], { recall_count: 3, actor_id: owner });
    for (let i = 0; i < 12; i++) await insert(`w${i}`, company, ["weekly-sync", "project:roadmap"]);
    await insert("d1", company, ["synthesized", "weekly-sync"], { actor_id: "", source: "system" });
    await insert("d2", company, ["synthesized", "project:roadmap"], { actor_id: "", source: "system" });
    await insert("qa", company, [], { content: "A quagga note" });
    await run(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, created_at) VALUES ('c1', 'n2', 'qa', 0.8, 1, 1, 1)`);
    await insert("mine", dana.personal);
    await run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at) VALUES ('r1', 'share', 'mine', ?, ?, 'x', 'h', 1)`, company, dana.userId);
    await run(`INSERT INTO entry_events (id, entry_id, actor_id, event, created_at) VALUES ('e1', 'n1', ?, 'shared', 9999999999999)`, owner);
    await rest("/config", "test-token", { method: "PATCH", body: JSON.stringify({ APPROVALS_WITHOUT_SSO: "on" }) });
    await run(`UPDATE workspaces SET share_mode = 'approval' WHERE id = ?`, company);
    await run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('sk1', ?, 'write-offer', 1, 1)`, company);
    await run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('sk1', 1, 'd', 't', 'h', 'published', ?, 1)`, owner);
    await run(`DELETE FROM access_events`);
  });

  /** The shared notes with text in this answer. */
  const shownIn = async (text: string) =>
    (await all<{ id: string; content: string }>(`SELECT id, content FROM entries WHERE workspace_id = ?`, company))
      .filter(({ content }) => new RegExp(`${content.replace(/[^\w ]/g, "\\$&")}(?![\\w:-])`).test(text)).map(({ id }) => id);

  it.each(Object.keys(LOGGED))("%s, and names every shared note with text in the answer", async (key) => {
    const tool = key.startsWith("mcp ") ? key.slice(4) : "";
    const calls = LOGGED[key] === true ? (tool ? READ_TOOLS[tool]("n1") : READ_ROUTES[key]("n1")) : LOGGED[key] as string[];
    for (const call of calls) {
      const before = (await events()).length;
      let text: string;
      if (tool) {
        const [answer] = await mcp([[tool, call as Record<string, unknown>]], "test-token");
        expect(answer.isError).toBeFalsy();
        text = answer.content.map(c => c.text).join("\n");
      } else {
        const answer = await rest(call as string, "test-token");
        expect(answer.status, String(call)).toBe(200);
        text = answer.text;
      }
      const added = (await events()).slice(before);
      expect(added, JSON.stringify(call)).toHaveLength(1);
      expect(added[0]).toMatchObject({ actor_id: owner, channel: tool ? "mcp" : "dashboard", client: tool ? "Some App" : "" });
      if (key !== "GET /recall") expect(added[0].count, JSON.stringify(call)).toBeGreaterThan(0);
      expect(JSON.parse(added[0].workspace_ids)).toContain(company);
      if (!NOT_NAMED.includes(key)) expect((await shownIn(text)).filter(id => !named(added[0]).includes(id)), JSON.stringify(call)).toEqual([]);
    }
  });

  // A route that is put on the wrong list: it says it shows no note's text, and does.
  it("none listed as not logged shows the text of a shared note", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("no network in this test"); }));
    try {
      expect(await shownIn((await rest("/list?n=50", "test-token")).text)).toContain("n2"); // the search for text finds something
      const wrong: string[] = [];
      for (const key of Object.keys(NOT_LOGGED).filter(k => k.startsWith("GET "))) {
        for (const path of READ_ROUTES[key]?.("n1") ?? [key.slice(4).replace(/:\w+/g, "n1")]) {
          if ((await shownIn((await rest(path, "test-token")).text)).length) wrong.push(path);
        }
      }
      for (const [tool, calls] of Object.entries(READ_TOOLS).filter(([t]) => NOT_LOGGED[`mcp ${t}`])) {
        for (const args of calls("n1")) if ((await shownIn(JSON.stringify(await mcp([[tool, args]], "test-token")))).length) wrong.push(tool);
      }
      expect(wrong).toEqual([]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("asking whether a capsule changed is no read", async () => {
    await rest("/prompt-capsules/core?workspace=company", "test-token", { method: "HEAD" });
    expect(await events()).toEqual([]);
  });
});

// ── What a row says ─────────────────────────────────────────────────────────

describe("My Locker stays private", () => {
  beforeEach(async () => { await insert("own", dana.personal); await insert("c1", company); await insert("p1", platform); });

  it("a read there keeps the action, the app and the count", async () => {
    await mcp([["get", { id: "own" }]]);
    expect(await last()).toMatchObject({ action: "read", channel: "mcp", client: "Some App", workspace_ids: '["personal"]', entry_ids: "[]", words: "", count: 1 });
  });

  it("a search over it and shared lockers names only the shared notes, and no words", async () => {
    await settings({ ACCESS_LOG_WORDS: "on" });
    await rest("/recall?query=zebra");
    const row = await last();
    expect(row).toMatchObject({ action: "searched", words: "", count: 3 });
    const lockers = JSON.parse(row.workspace_ids) as string[];
    expect([...lockers].sort()).toEqual([company, platform, "personal"].sort());
    const groups = (JSON.parse(row.entry_ids) as (string | null)[]).reduce<string[][]>((g, id) => (id === null ? [...g, []] : [...g.slice(0, -1), [...g.at(-1)!, id]]), [[]]);
    expect(Object.fromEntries(lockers.map((l, i) => [l, groups[i]]))).toEqual({ [company]: ["c1"], [platform]: ["p1"], personal: [] });
    expect(JSON.stringify(await events())).not.toContain(dana.personal);
    expect(JSON.stringify(await events())).not.toContain('"own');
  });

  it("the words of a search that found only shared notes are left out too, when My Locker was searched", async () => {
    await settings({ ACCESS_LOG_WORDS: "on" });
    await run(`DELETE FROM entries WHERE id = 'own'`);
    await rest("/recall?query=zebra");
    expect(await last()).toMatchObject({ words: "", count: 2 });
  });

  it("a note shared later stays out of the rows from before, and one taken back keeps its row but is not named any more", async () => {
    await rest("/entry?id=own");
    await rest("/entry?id=c1");
    const before = await events();
    await run(`UPDATE entries SET workspace_id = ? WHERE id = 'own'`, company);
    await run(`UPDATE entries SET workspace_id = ? WHERE id = 'c1'`, dana.personal);
    expect(await events()).toEqual(before);
    const { body } = await rest("/access-log", "test-token");
    expect(body.events.map((e: any) => [e.my_locker, e.notes, e.lockers.map((l: any) => l.name)])).toEqual([[false, [], ["Company"]], [true, [], []]]);
    expect(body.events.map((e: any) => e.count)).toEqual([1, 1]);
  });

  it("asking for somebody else's note, or one that is not there, writes nothing", async () => {
    await rest("/entry?id=own", ada.token);
    await rest("/entry?id=nothing");
    await mcp([["get", { id: "own" }]], ada.token);
    expect(await events()).toEqual([]);
  });
});

describe("the lists for review name the shared notes they showed, and only those", () => {
  it.each([
    ["/stale", "stale:as-of", {}],
    ["/loops", "task", {}],
    ["/patterns", "auto-insight", { actor_id: "", source: "system" }],
  ])("%s", async (path, tag, extra) => {
    await insert("shared", company, [tag], extra);
    await insert("own", dana.personal, [tag], extra);
    const { body } = await rest(path);
    expect((body.entries ?? body.patterns).map((e: any) => e.id).sort()).toEqual(["own", "shared"]);
    const row = await last();
    expect(row).toMatchObject({ action: "read", count: 2 });
    expect((JSON.parse(row.entry_ids) as (string | null)[]).filter(Boolean)).toEqual(["shared"]);
    // The answer itself says no more about where a note is than before.
    if (path !== "/patterns") expect(JSON.stringify(body)).not.toContain("workspace_id");
  });

  it("/patterns names the notes a pattern came from too, and not one that is gone or that the reader cannot open", async () => {
    await insert("pattern", company, ["auto-insight"], { actor_id: "", source: "system" });
    await insert("from-shared", platform);
    await insert("from-own", dana.personal);
    await insert("from-ada", ada.personal);
    for (const target of ["from-shared", "from-own", "from-ada", "deleted"]) {
      await run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, 'pattern', ?, 'drawn_from', 1, 'explicit', '{}', 1, 1, ?)`, `e-${target}`, target, company);
    }
    const { body } = await rest("/patterns");
    expect(body.patterns[0].sources).toHaveLength(4);
    expect(body.patterns[0].sources.every((s: any) => !("workspace_id" in s))).toBe(true);
    const row = await last();
    expect(row.count).toBe(3);
    expect((JSON.parse(row.entry_ids) as (string | null)[]).filter(Boolean).sort()).toEqual(["from-shared", "pattern"]);
  });
});

describe("the other lists name shared notes too, and never one in My Locker", () => {
  const when = { when_at: 1_700_000_000_000, when_kind: "due", when_source: "explicit" };
  it.each([
    ["/due", [], when],
    ["/decisions?state=all", ["ledger:decision"], {}],
    ["/stats/recalled", [], {}],
    ["/extract/dry-run", ["task"], {}],
    ["/brief?lean=1", ["task"], {}],
  ])("%s", async (path, tags, extra) => {
    await insert("shared", company, tags, { actor_id: ada.userId, ...extra });
    await insert("own", ada.personal, tags, { actor_id: ada.userId, ...extra });
    const { status, text } = await rest(path, ada.token);
    expect(status).toBe(200);
    expect(text).toContain("A zebra note, own");
    expect(text).toContain("A zebra note, shared");
    expect(text).not.toContain("workspace_id");
    expect(await last()).toMatchObject({ action: "read", count: 2 });
    expect(named(await last())).toEqual(["shared"]);
  });
});

describe("requests to approve", () => {
  const request = (id: string, kind: string, entry: string, team: string) =>
    run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at) VALUES (?, ?, ?, ?, ?, 'New text', 'h', 1)`, id, kind, entry, team, dana.userId);
  beforeEach(async () => {
    await rest("/config", "test-token", { method: "PATCH", body: JSON.stringify({ APPROVALS_WITHOUT_SSO: "on" }) });
    await run(`UPDATE workspaces SET share_mode = 'approval' WHERE id IN (?, ?)`, company, platform);
    await insert("shared", company);
    await insert("linked", company);
    await insert("own", dana.personal);
    await run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('l', 'own', 'linked', 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, dana.personal);
    await request("r1", "edit", "shared", company);
    await request("r2", "share", "own", company);
    await run(`DELETE FROM access_events`);
  });

  it("name the shared notes in them, and only count the note that is still in its author's My Locker", async () => {
    const { text } = await rest("/approvals", "test-token");
    expect(text).toContain("A zebra note, shared");
    expect(text).toContain("A zebra note, linked");
    expect(named(await last()).sort()).toEqual(["linked", "shared"]);
    expect(await last()).toMatchObject({ count: 3, workspace_ids: JSON.stringify([company]) });
    expect((await rest("/access-log", ada.token)).body.events[0]).toMatchObject({ count: 3, notes: expect.arrayContaining(["linked", "shared"]) });
  });

  it("an admin who is not in every one of those lockers is not told a number that leaves some out", async () => {
    await insert("own2", dana.personal);
    await request("r3", "share", "own2", platform);
    await rest("/approvals", "test-token");
    expect((await last()).count).toBe(4);
    expect((await rest("/access-log", ada.token)).body.events[0]).toMatchObject({ count: null, notes: expect.arrayContaining(["shared"]) });
  });

  it("the person's own list names the shared note they want to change, and not the one in My Locker", async () => {
    await rest("/approvals?view=mine");
    expect(named(await last())).toEqual(["shared"]);
    expect((await last()).count).toBe(2);
  });
});

describe("text that was made from notes", () => {
  it("/insights/dry-run names both notes of a pair it wrote a sentence about, and not a pair without one", async () => {
    for (const [id, actor] of [["a1", dana.userId], ["b1", dana.userId]] as const) await insert(id, company, [], { actor_id: actor, content: `Something about ${id}` });
    await insert("own", ada.personal, [], { actor_id: ada.userId, content: "Something about own" });
    for (const [id, a, b] of [["c1", "a1", "b1"], ["c2", "a1", "own"]]) {
      await run(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, created_at) VALUES (?, ?, ?, 0.8, 1, 1, 1)`, id, a, b);
    }
    const { body } = await rest("/insights/dry-run", ada.token);
    expect(body.candidates.map((c: any) => c.text)).toEqual([INSIGHT, INSIGHT]);
    expect(named(await last()).sort()).toEqual(["a1", "b1"]);
    expect((await last()).count).toBe(3);
    expect(JSON.stringify(body)).not.toContain("workspace");
    vi.mocked(env.AI.run).mockRejectedValue(new Error("no answer"));
    await rest("/insights/dry-run", ada.token);
    expect(await events()).toHaveLength(1); // no sentence, so no note was shown
  });

  it("GET /digest names the digest it saved, and not one in My Locker", async () => {
    for (const [tag, workspace] of [["weekly-sync", company], ["diary", dana.personal]] as const) {
      for (let i = 0; i < 12; i++) await insert(`${tag}-${i}`, workspace, [tag]);
    }
    const shared = (await rest("/digest?tag=weekly-sync")).body;
    expect(shared.entry_id).toBeTruthy();
    expect(named(await last())).toEqual([shared.entry_id]);
    const own = (await rest("/digest?tag=diary")).body;
    expect(own.entry_id).toBeTruthy();
    expect(await last()).toMatchObject({ count: 1 });
    expect(JSON.stringify(await last())).not.toContain(own.entry_id);
  });
});

describe("search words", () => {
  beforeEach(async () => { await insert("c1", company); });
  const search = (words: string) => rest(`/recall?workspace=company&query=${encodeURIComponent(words)}`);

  it("are nowhere while the switch is off", async () => {
    await search("zebra stripes");
    expect(await last()).toMatchObject({ action: "searched", words: "" });
    expect(JSON.stringify(await events())).not.toContain("zebra");
  });

  it("are kept when it is on and only shared lockers were searched, but never a credential", async () => {
    await settings({ ACCESS_LOG_WORDS: "on" });
    await search("zebra stripes");
    expect(await last()).toMatchObject({ words: "zebra stripes" });
    await search(`zebra ${"ghp_"}${"a1B2".repeat(9)}`);
    expect(await last()).toMatchObject({ action: "searched", words: "" });
    await search("w".repeat(400) + " zebra ".repeat(40));
    expect((await last()).words.length).toBeLessThanOrEqual(500);
  });

  it("sent in the body leave the same row as in the address", async () => {
    await settings({ ACCESS_LOG_WORDS: "on" });
    const row = async () => { const { id: _id, created_at: _at, ...rest } = (await last()) as any; return rest; };
    await search("zebra stripes");
    const inAddress = await row();
    const res = await worker.fetch(new Request("http://localhost/recall", {
      method: "POST", headers: { Authorization: `Bearer ${dana.token}`, "Content-Type": "application/json" }, body: JSON.stringify({ query: "zebra stripes", workspace: "company" }),
    }), env, ctx);
    expect(res.status).toBe(200);
    await flush();
    expect([await row(), (await events()).length]).toEqual([inAddress, 2]);
  });

  it("a search that finds nothing is still one", async () => {
    await run(`DELETE FROM entries`);
    await search("zebra");
    expect(await last()).toMatchObject({ action: "searched", count: 0 });
    expect(JSON.parse((await last()).workspace_ids).sort()).toEqual([company, platform].sort());
  });
});

describe("cost and failure", () => {
  beforeEach(async () => { await insert("c1", company); await insert("p1", platform); });

  it("off: no row, no KV read and no statement beyond the settings, once a minute", async () => {
    await settings({ ACCESS_LOG: "off" });
    await organizationSettings(env);
    const kvReads = vi.spyOn(kv, "get");
    const cost = async () => {
      sqlite.issued.length = 0; kvReads.mockClear();
      await mcp([["get", { id: "c1" }]]);
      return { sql: sqlite.issued.filter(s => /access_events|ACCESS_LOG/.test(s)), all: sqlite.issued.length, kv: kvReads.mock.calls.length };
    };
    const off = await cost();
    expect(off.sql).toEqual([]);
    expect(await events()).toEqual([]);
    await settings({ ACCESS_LOG: "on" });
    await organizationSettings(env);
    const on = await cost();
    expect(on.sql).toHaveLength(1);
    expect(on.all).toBe(off.all + 1);
    expect(off.kv).toBeLessThanOrEqual(on.kv);
  });

  it("a row it cannot read fails nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(await withAccessLog(env, ctx, () => { noteRead(identity, [undefined as any]); return "answer"; }, () => true)).toBe("answer");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("could not note a read"), expect.anything());
  });

  it("a log that cannot be written fails nothing", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await run(`DROP TABLE access_events`);
    expect((await rest("/entry?id=c1")).status).toBe(200);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("access log write failed"), expect.anything());
  });

  it("keeps at most 200 IDs, and above that the number", async () => {
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    const notes = Array.from({ length: 201 }, (_, i) => ({ id: `n${i}`, workspace_id: company }));
    for (const rows of [notes.slice(1), notes]) await withAccessLog(env, ctx, () => noteRead(identity, rows), () => true);
    await flush();
    expect((await events()).map(e => [e.count, JSON.parse(e.entry_ids).length])).toEqual([[200, 200], [201, 0]]);
  });

  it("calls at the same moment do not mix", async () => {
    await mcp([["get", { id: "c1" }], ["get", { id: "p1" }], ["list_teams", {}]]);
    expect((await events()).map(e => [e.workspace_ids, e.entry_ids]).sort()).toEqual([[JSON.stringify([company]), '["c1"]'], [JSON.stringify([platform]), '["p1"]']].sort());
  });

  it("an export by a script key or an export token is one row without IDs", async () => {
    for (let i = 0; i < 40; i++) await insert(`x${i}`, i % 2 ? company : dana.personal);
    const key = await createScriptKey(env, (await resolveIdentityFromToken(dana.token, env))!, { name: "backup", scopes: ["export"], locker: "all" }, await hashToken(dana.token));
    expect((await rest("/export", key.key)).status).toBe(200);
    expect(await events()).toEqual([expect.objectContaining({ actor_id: dana.userId, action: "exported", channel: "script", client: "", entry_ids: "[]", count: 42 })]);
    expect(JSON.parse((await last()).workspace_ids).sort()).toEqual([company, platform, "personal"].sort());

    const made = await createExportToken(env, (await resolveIdentityFromToken("test-token", env))!, { name: "git", teamIds: [company] }, await hashToken("test-token"));
    expect((await rest("/export", made.token)).status).toBe(200);
    expect(await last()).toMatchObject({ actor_id: "export-token", action: "exported", channel: "script", workspace_ids: JSON.stringify([company]), count: 21 });
    expect(await events()).toHaveLength(2);
  });

  it("a key for one shared locker is not said to read My Locker", async () => {
    const key = await createScriptKey(env, (await resolveIdentityFromToken(dana.token, env))!, { name: "k", scopes: ["read"], locker: company }, await hashToken(dana.token));
    await rest("/recall?query=zebra", key.key);
    expect(await last()).toMatchObject({ channel: "script", workspace_ids: JSON.stringify([company]) });
    expect((await rest("/access-log", key.key)).status).toBe(401);
  });
});

// ── GET /access-log ─────────────────────────────────────────────────────────

describe("GET /access-log", () => {
  beforeEach(async () => { await insert("own", dana.personal); await insert("c1", company); await insert("p1", platform); });

  it("is for the owner and admins; anybody else gets the answer of an unknown path", async () => {
    const nobody = await rest("/access-log");
    const unknown = await rest("/no-such-path");
    expect([nobody.status, nobody.text]).toEqual([404, "Not found"]);
    expect([unknown.status, unknown.text]).toEqual([nobody.status, nobody.text]);
    expect((await rest("/access-log", "wrong")).status).toBe(401);
    expect((await rest("/access-log", ada.token)).status).toBe(200);
  });

  it("an admin sees only the part of a shared locker they are in", async () => {
    await settings({ ACCESS_LOG_WORDS: "on" });
    await rest("/recall?query=zebra"); // all three
    await rest("/recall?query=zebra&workspace=company"); // Company and Platform
    await rest(`/recall?query=zebra&workspace=company&team=${company}`);
    await rest("/entry?id=p1");
    await rest("/entry?id=own");
    await rest("/export");
    const { body, text } = await rest("/access-log", ada.token);
    const seen = body.events.map((e: any) => ({ action: e.action, lockers: e.lockers.map((l: any) => l.name), notes: e.notes, count: e.count, words: e.words, my_locker: e.my_locker }));
    const part = { lockers: ["Company"], notes: ["c1"], count: 1, words: null, my_locker: false };
    expect(seen).toEqual([
      { ...part, action: "exported", notes: [], count: null },
      { ...part, action: "searched", words: "zebra" }, { ...part, action: "searched" }, { ...part, action: "searched" },
    ]);
    for (const hidden of [platform, "Platform", "p1", "own", dana.personal]) expect(text).not.toContain(hidden);
  });

  it("the owner sees all, My Locker as a number", async () => {
    await mcp([["get", { id: "own" }]]);
    await rest("/entry?id=p1");
    const { body, text } = await rest("/access-log", "test-token");
    expect(body.events).toEqual([
      { id: expect.any(Number), at: expect.any(Number), person: { id: dana.userId, name: "Dana" }, action: "read", channel: "dashboard", app: null, lockers: [{ id: platform, name: "Platform" }], my_locker: false, notes: ["p1"], count: 1, words: null },
      { id: expect.any(Number), at: expect.any(Number), person: { id: dana.userId, name: "Dana" }, action: "read", channel: "mcp", app: "Some App", lockers: [], my_locker: true, notes: [], count: 1, words: null },
    ]);
    expect(text).not.toContain(dana.personal);
    expect(text).not.toContain('"own"');
  });

  it("pages and filters, and refuses what is not a filter", async () => {
    for (let i = 0; i < 5; i++) await rest("/entry?id=c1");
    await rest("/entry?id=c1", ada.token);
    await rest("/recall?query=zebra");
    const get = async (q: string) => (await rest(`/access-log?${q}`, "test-token")).body;
    const first = await get("limit=3");
    expect(first.events).toHaveLength(3);
    const second = await get(`limit=4&before=${first.next}`);
    expect(second.events).toHaveLength(4);
    expect(second.next).toBeNull();
    expect((await get(`person=${ada.userId}`)).events).toHaveLength(1);
    expect((await get("action=searched")).events).toHaveLength(1);
    for (const q of ["limit=0", "limit=101", "limit=x", "before=0", "before=-1", "before=1.5", "person=", `person=${"x".repeat(101)}`, "action=deleted"]) {
      expect((await rest(`/access-log?${q}`, "test-token")).status, q).toBe(400);
    }
  });
});

describe("old rows", () => {
  const add = (n: number, daysOld: number) => run(
    `WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) INSERT INTO access_events (created_at, actor_id, action, channel) SELECT ?, 'u', 'read', 'mcp' FROM i`, n, Date.now() - daysOld * 86_400_000);
  const count = async () => (await events()).length;

  it("go after ACCESS_LOG_DAYS, a batch at a time, also while the log is off", async () => {
    await add(PURGE_BATCH + 10, 31); await add(3, 29);
    await settings({ ACCESS_LOG: "off" });
    await purgeAccessLog(env, {});
    expect(await count()).toBe(PURGE_BATCH + 13); // 90 days
    await settings({ ACCESS_LOG_DAYS: 30 });
    sqlite.issued.length = 0;
    await purgeAccessLog(env, {});
    expect(sqlite.issued).toHaveLength(1);
    expect(await count()).toBe(13);
    await purgeAccessLog(env, {});
    expect(await count()).toBe(3);
  });

  it("the hourly run asks nothing more when there are none", async () => {
    const isOld = async () => (await env.DB.prepare(`SELECT ${OLD_ACCESS_EVENTS_SQL} AS old`).bind(Date.now()).first<{ old: number }>())!.old;
    await add(1, 6);
    expect(await isOld()).toBe(0);
    sqlite.issued.length = 0;
    await purgeAccessLog(env, { oldAccessEvents: false });
    expect(sqlite.issued).toEqual([]);
    await add(1, 8);
    expect(await isOld()).toBe(1);
  });
});
