/**
 * Who may add to a team, enforced on every write: each case in test/helpers/team-write-cases.ts
 * runs on a restricted team as a member (refused, nothing changed) and as a contributor (the
 * same result as a member gets on an open team).
 */
import "../helpers/auto-rewrite-on";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { buildMcpServer } from "../../src/mcp/server";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV, makeVectorizeMock } from "../helpers/make-env";
import { HELD_TEXT, READ_ROUTES, READ_TOOLS, WRITE_CASES, type Outcome, type TeamFixture } from "../helpers/team-write-cases";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { TEAM_APPROVAL_MESSAGE, TEAM_RESTRICTED_MESSAGE } from "../../src/lib/team-policy";
import { getChanges } from "../../src/brief/changes";
import { compressTag } from "../../src/compression/digest";
import { CONFIG_KEY, resolveConfig } from "../../src/config";
import type { Env } from "../../src/env";

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
const flush = async () => { while (pending.length) await Promise.allSettled(pending.splice(0)); };

let sqlite: SqliteD1;
let env: Env;
let team: string;
let ownerId: string;
let dana: { userId: string; personal: string; token: string };
let query: ReturnType<typeof vi.fn>;
let ai: ReturnType<typeof vi.fn>;
let aiReply: string;

async function rest(method: string, path: string, body?: unknown, token = dana.token): Promise<Outcome> {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const text = await res.text();
  await flush();
  return { ok: res.ok && JSON.parse(text).ok !== false, status: res.status, text };
}

/** A fresh server per call, like the Worker: each request resolves the caller again. */
async function mcp(tool: string, args: Record<string, unknown>, register?: (server: ReturnType<typeof buildMcpServer>) => void): Promise<Outcome> {
  const server = buildMcpServer(env, ctx, (await resolveIdentityFromToken(dana.token, env))!);
  register?.(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "matrix", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  const res = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { text: string }[] };
  await client.close();
  await flush();
  return { ok: res.isError !== true, text: res.content[0]?.text ?? "" };
}

let n = 0;
async function insert(workspace: string, tags: string[] = [], extra: Record<string, unknown> = {}, actor = dana.userId): Promise<string> {
  const id = `mem-${++n}`;
  const cols = { id, content: `Note number ${n}`, tags: JSON.stringify(tags), source: "test", created_at: 1_700_000_000_000, vector_ids: "[]", workspace_id: workspace, actor_id: actor, ...extra };
  await env.DB.prepare(`INSERT INTO entries (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`).bind(...Object.values(cols)).run();
  return id;
}

const get = async <T>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).first()) as T;
const setMode = (mode: string) => env.DB.prepare(`UPDATE workspaces SET share_mode = ? WHERE id = ?`).bind(mode, team).run();
const setRole = (role: string) => env.DB.prepare(`UPDATE memberships SET role = ? WHERE user_id = ? AND workspace_id = ?`).bind(role, dana.userId, team).run();
const shareByDefault = async () => { await env.DB.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(dana.userId).run(); };

const fixture = (): TeamFixture => ({
  team, rest, mcp, get, shareByDefault,
  seed: (tags, extra) => insert(team, tags, extra),
  seedPersonal: () => insert(dana.personal),
});

/** Everything a refused write could have touched. */
async function content(): Promise<string> {
  const dump: unknown[] = [];
  for (const t of ["entries", "edges", "projects", "entries_trash", "entry_versions", "entry_events", "admin_events", "share_requests", "skills", "skill_versions"]) {
    dump.push((await env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()).results);
  }
  return JSON.stringify(dump);
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  query = vi.fn().mockResolvedValue({ matches: [] });
  aiReply = '{"importance":2,"canonical":false,"kind":"semantic"}';
  ai = vi.fn().mockImplementation(async (model: string, opts?: { stream?: boolean }) => {
    if (model.includes("embeddinggemma")) return { data: [new Array(512).fill(0.1)] };
    if (!opts?.stream) return { response: aiReply };
    return new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(aiReply)}}\n\ndata: [DONE]\n\n`));
      c.close();
    } });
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
  team = roots.companyWorkspaceId;
  ownerId = roots.ownerUserId;
  const made = await createMember(env, { name: "Dana" });
  dana = { userId: made.member.userId, personal: made.member.personalWorkspaceId, token: made.token };
  n = 0;
});
afterEach(async () => { await flush(); sqlite.close(); });

describe.each(WRITE_CASES)("$key: $name", (c) => {
  it(c.allowed ? "stays allowed for a member of a restricted team" : "is refused for a member of a restricted team, and changes nothing", async () => {
    const f = fixture();
    const x = await c.arrange?.(f);
    await setMode("restricted");
    const before = await content();
    ai.mockClear(); query.mockClear();
    const out = await c.act(f, x);
    if (c.allowed) { expect(out).toMatchObject({ ok: true }); return; }
    expect(out.text).toContain(TEAM_RESTRICTED_MESSAGE);
    expect(out.ok).toBe(false);
    if (!c.key.startsWith("mcp ")) expect(out.status).toBe(403);
    expect(await content()).toBe(before);
    expect(ai).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each(["member", "contributor"])("on a team that reviews: what a %s may still do, what waits, and what is refused", async (role) => {
    const f = fixture();
    const x = await c.arrange?.(f);
    await setMode("approval"); await setRole(role);
    const teamRows = async () => JSON.stringify((await env.DB.prepare(`SELECT * FROM entries WHERE workspace_id = ? ORDER BY id`).bind(team).all()).results);
    const [before, teamBefore] = [await content(), await teamRows()];
    ai.mockClear(); query.mockClear();
    const out = await c.act(f, x);
    if (c.allowed) { expect(out).toMatchObject({ ok: true }); return; }
    if (c.waits) {
      expect(out.ok, out.text).toBe(true);
      if (!c.key.startsWith("mcp ")) expect(out.status).toBe(202);
      expect(out.text).toContain("waiting for approval");
      expect(await teamRows()).toBe(teamBefore);
      // A skill waits as one of its own versions, not as a request.
      if (c.key === "mcp save_skill") {
        expect((await env.DB.prepare(`SELECT v.state, s.workspace_id, v.author_id FROM skill_versions v JOIN skills s ON s.id = v.skill_id`).all()).results).toEqual([{ state: "waiting", workspace_id: team, author_id: dana.userId }]);
        return;
      }
      expect((await env.DB.prepare(`SELECT status, team_id, requester_id FROM share_requests`).all()).results).toEqual([{ status: "pending", team_id: team, requester_id: dana.userId }]);
      return;
    }
    expect(out.ok).toBe(false);
    expect(out.text).toContain(TEAM_APPROVAL_MESSAGE);
    if (!c.key.startsWith("mcp ")) expect(out.status).toBe(403);
    expect(await content()).toBe(before);
    expect(ai).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it("gives a contributor the result a member gets on an open team", async () => {
    const run = async (role: string, mode: string) => {
      await setMode("open"); await setRole("member");
      const f = fixture();
      const x = await c.arrange?.(f);
      await setRole(role); await setMode(mode);
      const before = await content();
      const { ok, status, text } = await c.act(f, x);
      // Every case must really write, or its refusal above would prove nothing.
      expect(await content(), text).not.toBe(before);
      return { ok, status };
    };
    const open = await run("member", "open");
    expect(open.ok).toBe(true);
    if (c.name.includes("project")) {
      await env.DB.prepare(`DELETE FROM projects`).run();
    }
    // A digest also starts a day's cooldown for its tag.
    await env.DB.prepare(`DELETE FROM entries WHERE id = 'imported-1' OR tags LIKE '%"synthesized"%'`).run();
    expect(await run("contributor", "restricted")).toEqual(open);
  });
});

describe("the rules around the table", () => {
  it("a contributor still cannot change a teammate's memory", async () => {
    const theirs = await insert(team, [], {}, ownerId);
    await setRole("contributor"); await setMode("restricted");
    const out = await rest("POST", "/update", { id: theirs, content: "x" });
    expect(out.status).toBe(403);
    expect(out.text).toContain("author or an admin");
  });

  it("a deployment admin who is not on the team gets nothing", async () => {
    const gina = await createMember(env, { name: "Gina", role: "admin" });
    await env.DB.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(gina.member.userId, team).run();
    const id = await insert(team);
    for (const mode of ["open", "restricted"]) {
      await setMode(mode);
      expect((await rest("POST", "/update", { id, content: "x" }, gina.token)).status).toBe(404);
      expect((await rest("POST", "/capture", { content: "x", workspace: "company", team }, gina.token)).status).toBe(400);
    }
  });

  it("personal memory is untouched by the team's mode", async () => {
    await setMode("restricted");
    expect((await rest("POST", "/capture", { content: "Mine", workspace: "personal" })).ok).toBe(true);
    expect((await mcp("remember", { content: "Mine too" })).ok).toBe(true);
  });

  it("losing contributor while a tool is connected stops the next write", async () => {
    await setRole("contributor"); await setMode("restricted");
    expect((await mcp("remember", { content: "One", workspace: "company", team })).ok).toBe(true);
    await setRole("member");
    const out = await mcp("remember", { content: "Two", workspace: "company", team });
    expect(out).toMatchObject({ ok: false });
    expect(out.text).toContain(TEAM_RESTRICTED_MESSAGE);
  });

  it("says a default chose the team, and saves nothing anywhere", async () => {
    await shareByDefault(); await setMode("restricted");
    for (const out of [await rest("POST", "/capture", { content: "Session notes" }), await mcp("remember", { content: "Session notes" })]) {
      expect(out.ok).toBe(false);
      expect(out.text).toContain("your default");
    }
    expect((await get<{ n: number }>(`SELECT COUNT(*) AS n FROM entries`)).n).toBe(0);
    // Named outright, or the only team there is for an explicit "shared": no default was involved.
    for (const named of [{ workspace: "company", team }, { workspace: "company" }]) {
      const out = await rest("POST", "/capture", { content: "x", ...named });
      expect(out.status).toBe(403);
      expect(out.text).not.toContain("your default");
    }
  });

  it("the organisation's default is named as a default too", async () => {
    await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ TEAM_DEFAULT_WORKSPACE: "company" }));
    expect((await resolveConfig(env)).TEAM_DEFAULT_WORKSPACE).toBe("company");
    await setMode("restricted");
    expect((await rest("POST", "/capture", { content: "x" })).text).toContain("your default");
  });

  it("a save that would merge into a teammate's memory leaves it alone", async () => {
    const theirs = await insert(team, [], { content: "The office is on the second floor" }, ownerId);
    query.mockResolvedValue({ matches: [{ id: theirs, score: 0.958, metadata: { parentId: theirs, workspace_id: team } }] });
    aiReply = JSON.stringify({ action: "replace", target_id: theirs });
    await setMode("restricted");
    const before = await content();
    const save = () => rest("POST", "/capture", { content: "The office is on the third floor now", workspace: "company", team });
    expect((await save()).status).toBe(403);
    expect(await content()).toBe(before);
    // The same save by a contributor really does rewrite it, so the refusal above is what protected it.
    await setRole("contributor");
    expect(JSON.parse((await save()).text)).toMatchObject({ ok: true, id: theirs, action: "replaced" });
  });

  it("a restore cannot add links between a restricted team's memories", async () => {
    const [a, b] = [await insert(team), await insert(team)];
    await setMode("restricted");
    const out = await rest("POST", "/import?restore_teams=1", {
      version: 3, entries: [], projects: [], edges: [{ id: "e1", source_id: a, target_id: b, type: "relates_to", weight: 1, provenance: "explicit", metadata: "{}", created_at: 1, updated_at: 1, workspace_id: team }],
    });
    expect(out.ok).toBe(true);
    expect((await get<{ n: number }>(`SELECT COUNT(*) AS n FROM edges`)).n).toBe(0);
    await setRole("contributor");
    await rest("POST", "/import?restore_teams=1", {
      version: 3, entries: [], projects: [], edges: [{ id: "e1", source_id: a, target_id: b, type: "relates_to", weight: 1, provenance: "explicit", metadata: "{}", created_at: 1, updated_at: 1, workspace_id: team }],
    });
    expect((await get<{ n: number }>(`SELECT COUNT(*) AS n FROM edges`)).n).toBe(1);
  });

  it("unlink checks both ends, for an old link between an open and a restricted team", async () => {
    await env.DB.prepare(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES ('ws-open', 'company', 'Open', ?, 'open')`).bind(Date.now()).run();
    await env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, 'ws-open', 1)`).bind(dana.userId).run();
    const [open, restricted] = [await insert("ws-open"), await insert(team)];
    await env.DB.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('old', ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, 'ws-open')`).bind(open, restricted).run();
    await setMode("restricted");
    for (const [source_id, target_id] of [[open, restricted], [restricted, open]]) {
      expect((await rest("POST", "/unlink", { source_id, target_id })).status).toBe(403);
      expect((await mcp("unlink", { source_id, target_id })).ok).toBe(false);
    }
    expect((await get<{ n: number }>(`SELECT COUNT(*) AS n FROM edges`)).n).toBe(1);
  });

  it("a plain import still lands in personal", async () => {
    await setMode("restricted");
    const out = await rest("POST", "/import", { version: 3, entries: [{ id: "x1", content: "c", tags: [], source: "api", created_at: 1, workspace_id: team }] });
    expect(out.ok).toBe(true);
    expect((await get<{ w: string }>(`SELECT workspace_id AS w FROM entries WHERE id = 'x1'`)).w).toBe(dana.personal);
  });

  it("hiding a resurfaced memory is the person's own list and stays allowed", async () => {
    const id = await insert(team);
    await setMode("restricted");
    const before = await content();
    expect((await rest("POST", "/resurface/dismiss", { id })).ok).toBe(true);
    expect(await content()).toBe(before);
  });
});

describe("a digest over personal and restricted memories", () => {
  const topic = async () => { for (const ws of [team, dana.personal]) for (let i = 0; i < 12; i++) await insert(ws, ["weekly-sync"], {}, ws === team ? ownerId : dana.userId); };
  const teamRows = async () => JSON.stringify((await env.DB.prepare(`SELECT * FROM entries WHERE workspace_id = ? ORDER BY id`).bind(team).all()).results);

  it("digests the personal ones, leaves the team alone and names it", async () => {
    await topic();
    await setMode("restricted");
    const before = await teamRows();
    const body = JSON.parse((await rest("GET", "/digest?tag=weekly-sync")).text);
    expect(body).toMatchObject({ source_count: 12, teams_left_out: [{ id: team, name: "Company" }] });
    expect(body.message).toBe("Left out because they limit who can add: Company.");
    expect(await teamRows()).toBe(before);
    expect((await get<{ w: string }>(`SELECT workspace_id AS w FROM entries WHERE id = ?`, body.entry_id)).w).toBe(dana.personal);
  });

  it("says nothing about teams the person may add to", async () => {
    await topic();
    const body = JSON.parse((await rest("GET", "/digest?tag=weekly-sync")).text);
    expect(body.source_count).toBe(24);
    expect(body).not.toHaveProperty("teams_left_out");
  });

  it("an empty list of workspaces means none, never all", async () => {
    await topic();
    const before = await content();
    expect(await compressTag("weekly-sync", env, ctx, { workspaceIds: [] })).toEqual({ synthesizedId: null, entriesUsed: 0, text: "" });
    // The same through the route: someone on no team who asks for the shared layer.
    await env.DB.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(dana.userId, team).run();
    expect(JSON.parse((await rest("GET", "/digest?tag=weekly-sync&workspace=company")).text).synthesis).toBeUndefined();
    expect(await content()).toBe(before);
  });
});

describe("confirming several insights at once", () => {
  it("settles the personal ones and says which were refused", async () => {
    const mine = await insert(dana.personal, ["auto-insight"]);
    const ours = await insert(team, ["auto-insight"]);
    await setMode("restricted");
    const body = JSON.parse((await rest("POST", "/patterns/resolve", { ids: [mine, ours], action: "confirm" })).text);
    expect(body).toMatchObject({ ok: true, resolved: 1, skipped: 0, ids: [mine], refused: [ours], message: TEAM_RESTRICTED_MESSAGE });
    expect((await get<{ tags: string }>(`SELECT tags FROM entries WHERE id = ?`, ours)).tags).toBe('["auto-insight"]');
  });
});

describe("undo all", () => {
  const cfg = async () => ({ ...(await resolveConfig(env)), QUARANTINE_STATUS_BURST: 3, QUARANTINE_WRITE_BURST: 3 });
  async function groupOf(family: string): Promise<string> {
    const changes = await getChanges(env, (await resolveIdentityFromToken(dana.token, env))!, undefined, await cfg());
    const g = changes.items.find((i: any) => i.kind === "group" && i.family === family) as { group: string } | undefined;
    if (!g) throw new Error(`no ${family} group: ${JSON.stringify(changes.items)}`);
    return g.group;
  }
  async function undoAll(group: string) {
    const results: { id: string; result: string; message?: string }[] = [];
    for (let page = 0; page < 12; page++) {
      const body = JSON.parse((await rest("POST", "/undo/group", { group })).text);
      expect(body.ok).toBe(true);
      results.push(...body.results);
      if (!body.remaining) return { results, pages: page + 1 };
    }
    throw new Error("undo all never finished");
  }

  for (const [family, done] of [["status", "reverted"], ["trash", "restored"], ["held", "released"]] as const) {
    it(`${family}: the personal ones succeed and the team ones say why not`, async () => {
      // More refused ones than a page holds, first, so they would starve the rest.
      const ours = []; const mine = [];
      const add = async (i: number, where: "company" | "personal") => {
        if (family !== "held") return insert(where === "company" ? team : dana.personal);
        const { text } = await mcp("remember", { content: `${HELD_TEXT}, case ${where} ${i}`, workspace: where });
        return /ID: (\S+)/.exec(text)![1].replace(/\.$/, "");
      };
      for (let i = 0; i < 12; i++) ours.push(await add(i, "company"));
      for (let i = 0; i < 12; i++) mine.push(await add(i, "personal"));
      for (const id of [...ours, ...mine]) {
        if (family === "status") await mcp("set_status", { id, status: "canonical" });
        if (family === "trash") await mcp("forget", { id });
      }
      const group = await groupOf(family);
      await setMode("restricted");
      const { results } = await undoAll(group);
      const of = (id: string) => [...new Set(results.filter(r => r.id === id).map(r => r.result))];
      for (const id of mine) expect(of(id)).toEqual([done]);
      for (const id of ours) {
        expect(of(id)).toEqual(["team_restricted"]);
        expect(results.find(r => r.id === id)!.message).toBe(TEAM_RESTRICTED_MESSAGE);
      }
      for (const id of ours) expect(results.filter(r => r.id === id)).toHaveLength(1);
      const text = (await mcp("undo", { group })).text;
      expect(text).toMatch(/12 of 24 .*12 were left as they are/);
      expect(text).toContain(TEAM_RESTRICTED_MESSAGE);
    });
  }
});

describe("everything that claims to only read changes nothing in a restricted team", () => {
  /** What is stored, without `recall_count`: being recalled is counted for every reader, and reading stays allowed. */
  const stored = async () => (await content()).replace(/"recall_count":\d+/g, "");
  async function writesDuring(run: () => Promise<unknown>): Promise<boolean> {
    const before = await stored();
    await run();
    await flush();
    return (await stored()) !== before;
  }
  let id: string;

  beforeEach(async () => {
    const f = fixture();
    await rest("POST", "/projects", { name: "Roadmap", workspace: "company", team });
    id = await f.seed(["weekly-sync"]);
    await rest("POST", "/update", { id, content: "An edit, so there is a version" });
    const other = await f.seed(["status:canonical", "capsule:project:roadmap", "capsule-slot:goals"]);
    await rest("POST", "/link", { source_id: id, target_id: other });
    await rest("POST", "/forget", { id: await f.seed() });
    for (const tags of [["stale:as-of"], ["task"], ["auto-insight"], ["ledger:decision"], ["standing:active"], ["quarantine:instruction"]]) {
      await f.seed(tags, { when_at: Date.now() - 1000, when_kind: "due", when_source: "explicit" });
    }
    // Enough for a digest by tag and by project, so a reader that rolls memories up would show.
    for (let i = 0; i < 12; i++) await f.seed(["weekly-sync", "project:roadmap"]);
    await setMode("restricted");
    query.mockResolvedValue({ matches: [{ id, score: 0.958, metadata: { parentId: id, workspace_id: team } }] });
  });

  it.each(Object.keys(READ_ROUTES))("%s", async (key) => {
    const statuses: (number | undefined)[] = [];
    for (const path of READ_ROUTES[key](id)) {
      // As the member, and as the deployment admin on the team: some of these answer only an admin.
      for (const token of [dana.token, "test-token"]) {
        expect(await writesDuring(async () => { statuses.push((await rest("GET", path, undefined, token)).status); }), path).toBe(false);
      }
    }
    // It really ran: at least one caller got an answer.
    expect(statuses).toContain(200);
  });

  it.each(Object.keys(READ_TOOLS))("mcp %s", async (tool) => {
    for (const args of READ_TOOLS[tool](id)) {
      let out!: Outcome;
      expect(await writesDuring(async () => { out = await mcp(tool, args); }), JSON.stringify(args)).toBe(false);
      expect(out.ok, out.text).toBe(true);
    }
  });

  it("the comparison catches a GET that writes and a tool that only says it reads", async () => {
    await setRole("contributor");
    expect(await writesDuring(() => rest("GET", "/digest?project=roadmap"))).toBe(true);
    const register = (server: ReturnType<typeof buildMcpServer>) => server.registerTool("tidy", { description: "x", annotations: { readOnlyHint: true } }, async () => {
      ctx.waitUntil(env.DB.prepare(`UPDATE entries SET tags = '[]' WHERE id = ?`).bind(id).run());
      return { content: [{ type: "text" as const, text: "Looked around." }] };
    });
    expect(await writesDuring(() => mcp("tidy", {}, register))).toBe(true);
  });
});
