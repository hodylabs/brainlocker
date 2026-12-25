/**
 * A closed locker is closed on every path. The paths are the ones of test/helpers/team-write-cases.ts, and
 * test/unit/write-route-inventory.test.ts fails when a route or a tool is missing there, so a new one is run here too.
 * Each is run with the Company Locker closed and the Team Lockers open, and the other way around.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { buildMcpServer } from "../../src/mcp/server";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV, makeVectorizeMock } from "../helpers/make-env";
import { READ_ROUTES, READ_TOOLS, WRITE_CASES, type Outcome, type TeamFixture } from "../helpers/team-write-cases";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { SWITCH_ROWS, type LockerSwitch } from "../../src/lib/lockers";
import type { Env } from "../../src/env";

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
const flush = async () => { while (pending.length) await Promise.allSettled(pending.splice(0)); };

const SECRET = "ZEBRAFISH";
const NAMES: Record<LockerSwitch, string> = { company: "Company", teams: "Platform" };

let sqlite: SqliteD1;
let env: Env;
let teams: Record<LockerSwitch, string>;
let dana: { userId: string; personal: string; token: string };
let query: ReturnType<typeof vi.fn>;
let ai: ReturnType<typeof vi.fn>;

async function rest(method: string, path: string, body?: unknown, token = dana.token): Promise<Outcome> {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const text = await res.text();
  await flush();
  return { ok: res.ok && JSON.parse(text).ok !== false, status: res.status, text };
}

async function mcp(tool: string, args: Record<string, unknown>, token = dana.token): Promise<Outcome> {
  const server = buildMcpServer(env, ctx, (await resolveIdentityFromToken(token, env))!);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "lockers", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  const res = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { text?: string }[] };
  await client.close();
  await flush();
  return { ok: res.isError !== true, text: JSON.stringify(res) };
}

let n = 0;
async function insert(workspace: string, tags: string[] = [], extra: Record<string, unknown> = {}): Promise<string> {
  const id = `mem-${++n}`;
  const cols = { id, content: `${SECRET} note number ${n}`, tags: JSON.stringify(tags), source: "test", created_at: 1_700_000_000_000 + n, vector_ids: `["${id}"]`, workspace_id: workspace, actor_id: dana.userId, ...extra };
  await env.DB.prepare(`INSERT INTO entries (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`).bind(...Object.values(cols)).run();
  return id;
}
const get = async <T>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).first()) as T;
const rows = async (sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all()).results;
const set = (which: LockerSwitch, value: "on" | "off") =>
  env.DB.prepare(`UPDATE sign_in_state SET value = ?, updated_by = 'someone' WHERE name = ?`).bind(value, SWITCH_ROWS[which]).run();

async function content(where = ""): Promise<string> {
  const dump: unknown[] = [];
  for (const t of ["entries", "edges", "projects", "entries_trash", "skills"]) dump.push(await rows(`SELECT * FROM ${t} ${where} ORDER BY 1`));
  if (!where) for (const t of ["entry_versions", "entry_events", "share_requests", "skill_versions"]) dump.push(await rows(`SELECT * FROM ${t} ORDER BY 1`));
  return JSON.stringify(dump);
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  query = vi.fn().mockResolvedValue({ matches: [] });
  ai = vi.fn().mockImplementation(async (model: string, opts?: { stream?: boolean }) => {
    const reply = '{"importance":2,"canonical":false,"kind":"semantic"}';
    if (model.includes("embeddinggemma")) return { data: [new Array(512).fill(0.1)] };
    if (!opts?.stream) return { response: reply };
    return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(reply)}}\n\ndata: [DONE]\n\n`)); c.close(); } });
  });
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV(), AI: { run: ai } as unknown as Ai,
    VECTORIZE: makeVectorizeMock({
      query: query as any, upsert: vi.fn().mockResolvedValue({ mutationId: "m" }), insert: vi.fn().mockResolvedValue({ mutationId: "m" }),
      deleteByIds: vi.fn().mockResolvedValue({ mutationId: "m" }),
    }),
  });
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  teams = { company: roots.companyWorkspaceId, teams: "ws-platform" };
  const made = await createMember(env, { name: "Dana" });
  dana = { userId: made.member.userId, personal: made.member.personalWorkspaceId, token: made.token };
  await env.DB.prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-platform', 'company', 'Platform', ?)`).bind(Date.now() + 1000).run();
  await env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, 'ws-platform', 1)`).bind(dana.userId).run();
  await env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, 'ws-platform', 1, 'owner')`).bind(roots.ownerUserId).run();
  n = 0;
});
afterEach(async () => { await flush(); sqlite.close(); });

describe.each<LockerSwitch>(["company", "teams"])("with the %s switch off", (which) => {
  const fixture = (): TeamFixture => ({
    team: teams[which], rest, mcp, get,
    seed: (tags, extra) => insert(teams[which], tags, extra),
    seedPersonal: () => insert(dana.personal),
    shareByDefault: async () => { await env.DB.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(dana.userId).run(); },
  });
  beforeEach(async () => { await env.DB.prepare(`UPDATE users SET default_team = ? WHERE id = ?`).bind(teams[which], dana.userId).run(); });

  it.each(WRITE_CASES)("$key ($name) changes nothing in it", async (c) => {
    const f = fixture();
    const x = await c.arrange?.(f);
    await set(which, "off");
    const [all, inside] = [await content(), await content(`WHERE workspace_id = '${f.team}'`)];
    ai.mockClear(); query.mockClear();
    const out = await c.act(f, x);
    expect(out.text).not.toContain(SECRET);
    expect(await content(`WHERE workspace_id = '${f.team}'`)).toBe(inside);
    if (c.name === "save by default") {
      expect(out.ok, out.text).toBe(true);
      expect(out.text).toContain(`${NAMES[which]} is closed`);
      expect(await rows(`SELECT workspace_id FROM entries WHERE content = 'A new shared note'`)).toEqual([{ workspace_id: dana.personal }]);
      return;
    }
    // A restore puts the rest of its file back and reports this one, so its own reply is still a success.
    if (c.key === "POST /import") expect(out.text).toContain(`${NAMES[which]} is closed`);
    // The tools answer an unknown ID with a sentence, not an error, and a list says how many of it were skipped.
    else expect(!out.ok || /No (memory|entry|project)[^"]* found|"skipped": 1/.test(out.text), out.text).toBe(true);
    if (/named team|move in/.test(c.name)) {
      expect(out.text).toContain(`${NAMES[which]} is closed`);
      if (!c.key.startsWith("mcp ")) expect(JSON.parse(out.text)).toMatchObject({ code: "locker_closed" });
      if (!c.key.startsWith("mcp ")) expect(out.status).toBe(409);
    }
    expect(await content()).toBe(all);
    expect(ai).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();

    await set(which, "on");
    const again = await c.act(f, x);
    expect(again.ok, `after reopening: ${again.text}`).toBe(true);
  });

  /** One memory for every list there is, a project, a trashed one, and a search index that would return it. */
  async function fill(): Promise<string> {
    const f = fixture();
    await f.rest("POST", "/projects", { name: `${SECRET} roadmap`, slug: "roadmap", workspace: "company", team: f.team });
    const first = await f.seed(["project:roadmap", "weekly-sync", "zebrafish-tag"]);
    await f.rest("POST", "/update", { id: first, content: `${SECRET} note about the roadmap, edited` });
    const ids = [first];
    for (const tags of [["task"], ["auto-insight"], ["standing:active", "status:canonical"], ["stale:as-of"], ["waiting-for:dana"], ["capsule:core", "capsule-slot:identity", "status:canonical"]]) ids.push(await f.seed(tags));
    ids.push(await f.seed(["task"], { when_at: Date.now() + 3600_000, when_kind: "due", when_source: "explicit" }));
    ids.push(await f.seed(["ledger:decision"], { when_at: Date.now() - 1000, when_kind: "due", when_source: "explicit" }));
    await f.rest("POST", "/link", { source_id: ids[0], target_id: ids[1] });
    const gone = await f.seed();
    await f.rest("POST", "/forget", { id: gone });
    query.mockResolvedValue({ matches: ids.map((id, i) => ({ id, score: 0.9 - i / 100, metadata: { parentId: id, workspace_id: f.team } })) });
    return first;
  }
  /** The capsules need a team named, because Dana is on two. */
  const routes = (id: string) => [...Object.entries(READ_ROUTES).flatMap(([key, paths]) => paths(id).map((p) => [key, p])), ["capsule", `/prompt-capsules/core?workspace=company&team=${teams[which]}`]];
  const tools = (id: string) => [...Object.entries(READ_TOOLS).flatMap(([tool, calls]) => calls(id).map((a) => [tool, a] as const)), ["get_prompt_capsule", { kind: "core", workspace: "company", team: teams[which] }] as const];
  const callers = async () => ({ dana: dana.token, owner: env.AUTH_TOKEN as string });

  it("shows nothing of it on any route", async () => {
    const id = await fill();
    const shown = async () => {
      const seen = new Set<string>();
      for (const [who, token] of Object.entries(await callers())) {
        for (const [key, path] of routes(id)) {
          const out = await rest("GET", path, undefined, token).catch((e) => { throw new Error(`${path}: ${e}`); });
          if (/zebrafish/i.test(out.text)) seen.add(`${who} ${key}`);
          expect(out.status, `${path}: ${out.text.slice(0, 200)}`).toBeLessThan(500);
        }
      }
      return [...seen];
    };
    const open = await shown();
    // The control: these do show it while it is open.
    for (const key of ["GET /list", "GET /recall", "GET /export", "GET /graph", "GET /entry", "GET /entry/version", "GET /connections", "GET /tags", "GET /trash", "GET /projects",
      "GET /patterns", "GET /loops", "GET /due", "GET /stale", "GET /standing", "GET /decisions", "GET /brief", "capsule"]) expect(open, key).toContain(`dana ${key}`);
    await set(which, "off");
    expect(await shown()).toEqual([]);
    await set(which, "on");
    const lasting = (seen: string[]) => seen.filter((s) => !s.endsWith(" GET /brief")); // a brief keeps its pick for the day
    expect(lasting(await shown())).toEqual(lasting(open));
  });

  it("shows nothing of it through any tool", async () => {
    const id = await fill();
    const shown = async () => {
      const seen = new Set<string>();
      for (const [who, token] of Object.entries(await callers())) {
        for (const [tool, args] of tools(id)) {
          if (/zebrafish/i.test((await mcp(tool, args, token)).text)) seen.add(`${who} ${tool}`);
        }
      }
      return [...seen];
    };
    const open = await shown();
    for (const tool of ["list_projects", "brief", "history", "get_prompt_capsule", "recall", "list_recent", "explore_memory", "get", "connections"]) expect(open, tool).toContain(`dana ${tool}`);
    await set(which, "off");
    expect(await shown()).toEqual([]);
  });
});
