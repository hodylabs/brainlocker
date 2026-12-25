/**
 * GET /export says which team each memory belongs to, and never carries a row,
 * a link or an ID the caller cannot read.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../../src/index";
import { openTestD1 } from "../helpers/open-test-d1";
import type { SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { FOREIGN_TEAM_MESSAGE } from "../../src/lib/scope";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<any>) => {} } as ExecutionContext;
const ADMIN = "test-token";
const TEAM_B = "ws-team-b";
const TEAM_C = "ws-team-c";

let sqlite: SqliteD1;
let env: Env;
let roots: { companyWorkspaceId: string; ownerPersonalWorkspaceId: string };
let dana: { userId: string; personalWorkspaceId: string; token: string };

function call(path: string, token: string): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost${path}`, { headers: { Authorization: `Bearer ${token}` } }),
    env,
    ctx,
  );
}

function seed(id: string, workspaceId: string, content = `memory ${id}`) {
  return sqlite.db
    .prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
       VALUES (?, ?, '[]', 'test', 1000, 1000, '[]', ?, '')`,
    )
    .bind(id, content, workspaceId)
    .run();
}

function link(source: string, target: string, workspaceId: string) {
  return sqlite.db
    .prepare(
      `INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id)
       VALUES (?, ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`,
    )
    .bind(`${source}-${target}`, source, target, workspaceId)
    .run();
}

function project(id: string, workspaceId: string) {
  return sqlite.db
    .prepare(
      `INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at)
       VALUES (?, ?, ?, '', '[]', 'active', 1, 1)`,
    )
    .bind(id, workspaceId, `Project ${id}`)
    .run();
}

function team(id: string, name: string, createdAt: number) {
  return sqlite.db
    .prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`)
    .bind(id, name, createdAt)
    .run();
}

function join(userId: string, workspaceId: string) {
  return sqlite.db
    .prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, ?)`)
    .bind(userId, workspaceId, Date.now())
    .run();
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = await openTestD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  const created = await createMember(env, { name: "Dana" });
  dana = { userId: created.member.userId, personalWorkspaceId: created.member.personalWorkspaceId, token: created.token };
  await team(TEAM_B, "Platform", Date.now() + 1000);
  await team(TEAM_C, "Finance", Date.now() + 2000);
});

afterEach(() => sqlite?.close());

describe("GET /export on a brain with teams", () => {
  it("stamps every entry, link and project with its workspace and lists the caller's teams", async () => {
    await join(dana.userId, TEAM_B);
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await seed("b1", TEAM_B);
    await link("p1", "a1", dana.personalWorkspaceId);
    await link("a1", "b1", roots.companyWorkspaceId);
    await project("proj-a", roots.companyWorkspaceId);
    await project("proj-b", TEAM_B);

    const data = await (await call("/export", dana.token)).json() as any;
    expect(data.version).toBe(3);
    const wsOf = (rows: any[], key: string) => Object.fromEntries(rows.map(r => [r[key], r.workspace_id]));
    expect(wsOf(data.entries, "id")).toEqual({ p1: dana.personalWorkspaceId, a1: roots.companyWorkspaceId, b1: TEAM_B });
    expect(data.edges.map((e: any) => [e.source_id, e.target_id, e.workspace_id]).sort()).toEqual([
      ["a1", "b1", roots.companyWorkspaceId],
      ["p1", "a1", dana.personalWorkspaceId],
    ]);
    expect(wsOf(data.projects, "id")).toEqual({ "proj-a": roots.companyWorkspaceId, "proj-b": TEAM_B });

    const listed = await (await call("/team/workspaces", dana.token)).json() as any;
    expect(data.teams).toEqual(listed.teams.map((t: any) => ({ id: t.id, name: t.name, kind: t.root ? "company" : "team", share_mode: "open" })));
    expect(data.teams.map((t: any) => [t.id, t.kind])).toEqual([[roots.companyWorkspaceId, "company"], [TEAM_B, "team"]]);
  });

  it("?team= narrows to that team's rows and lists only that team", async () => {
    await join(dana.userId, TEAM_B);
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await seed("b1", TEAM_B);
    await seed("b2", TEAM_B);
    await link("b1", "b2", TEAM_B);
    await link("a1", "b1", roots.companyWorkspaceId);
    await project("proj-a", roots.companyWorkspaceId);
    await project("proj-b", TEAM_B);

    const data = await (await call(`/export?team=${TEAM_B}`, dana.token)).json() as any;
    expect(data.entries.map((e: any) => e.id).sort()).toEqual(["b1", "b2"]);
    expect(data.edges.map((e: any) => e.source_id)).toEqual(["b1"]);
    expect(data.projects.map((p: any) => p.id)).toEqual(["proj-b"]);
    expect(data.teams).toEqual([{ id: TEAM_B, name: "Platform", kind: "team", share_mode: "open" }]);
  });

  it("?team= naming a team the caller is not on is a 400 with the standard message", async () => {
    const res = await call(`/export?team=${TEAM_B}`, dana.token);
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toBe(FOREIGN_TEAM_MESSAGE);
  });

  it("?team= with ?workspace=personal is a 400, as on the other read routes", async () => {
    const res = await call(`/export?workspace=personal&team=${roots.companyWorkspaceId}`, dana.token);
    expect(res.status).toBe(400);
  });

  it("?workspace=personal exports only personal rows and an empty teams list", async () => {
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await link("p1", "a1", dana.personalWorkspaceId);

    const data = await (await call("/export?workspace=personal", dana.token)).json() as any;
    expect(data.entries.map((e: any) => e.id)).toEqual(["p1"]);
    expect(data.edges).toEqual([]);
    expect(data.teams).toEqual([]);
  });

  it("?workspace=company exports every team's rows and no personal ones", async () => {
    await join(dana.userId, TEAM_B);
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await seed("b1", TEAM_B);

    const data = await (await call("/export?workspace=company", dana.token)).json() as any;
    expect(data.entries.map((e: any) => e.id).sort()).toEqual(["a1", "b1"]);
    expect(data.teams).toHaveLength(2);
  });

  it("an admin's export does not contain another person's personal memory", async () => {
    await seed("secret", dana.personalWorkspaceId, "DANA-PERSONAL-MARKER");
    await seed("a1", roots.companyWorkspaceId);

    const text = await (await call("/export", ADMIN)).text();
    expect(text).not.toContain("DANA-PERSONAL-MARKER");
    expect(text).not.toContain("secret");
  });

  it("drops a link to a memory in a team the caller is not on, and never shows that memory's ID", async () => {
    await seed("a1", roots.companyWorkspaceId);
    await seed("hidden-b1", TEAM_B);
    await link("a1", "hidden-b1", roots.companyWorkspaceId);
    await link("hidden-b1", "a1", roots.companyWorkspaceId);

    const text = await (await call("/export", dana.token)).text();
    const data = JSON.parse(text);
    expect(data.edges).toEqual([]);
    expect(text).not.toContain("hidden-b1");
  });

  it("?team= drops a link whose other end is a personal memory", async () => {
    await join(dana.userId, TEAM_B);
    await seed("p1", dana.personalWorkspaceId);
    await seed("b1", TEAM_B);
    await link("b1", "p1", TEAM_B);

    const data = await (await call(`/export?team=${TEAM_B}`, dana.token)).json() as any;
    expect(data.edges).toEqual([]);
    expect(JSON.stringify(data)).not.toContain("p1");
  });

  // D1 rejects a statement with more than 100 bound parameters; SQLite does not, so the
  // limit is enforced here at bind time.
  it("stays under D1's 100-parameter limit for a person on 40 teams", async () => {
    for (let i = 0; i < 39; i++) {
      await team(`ws-many-${i}`, `Many ${i}`, Date.now() + 5000 + i);
      await join(dana.userId, `ws-many-${i}`);
    }
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await link("p1", "a1", dana.personalWorkspaceId);

    const realDb = env.DB as any;
    let most = 0;
    const limited = {
      ...realDb,
      prepare(sql: string) {
        const stmt = realDb.prepare(sql);
        return new Proxy(stmt, {
          get(target, prop) {
            if (prop === "bind") {
              return (...args: unknown[]) => {
                most = Math.max(most, args.length);
                if (args.length > 100) throw new Error(`D1: too many SQL variables (${args.length})`);
                return target.bind(...args);
              };
            }
            const value = target[prop];
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };
    env = { ...env, DB: limited } as Env;

    const res = await call("/export", dana.token);
    expect(res.status).toBe(200);
    const data = await res.json() as any;
    expect(data.teams).toHaveLength(40);
    expect(data.edges).toHaveLength(1);
    expect(most).toBeGreaterThan(40);
    expect(most).toBeLessThanOrEqual(100);
  });

  it("an unfiltered export keeps a link between the caller's personal memory and a team memory", async () => {
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await link("p1", "a1", dana.personalWorkspaceId);

    const data = await (await call("/export", dana.token)).json() as any;
    expect(data.edges.map((e: any) => [e.source_id, e.target_id])).toEqual([["p1", "a1"]]);
  });
});

function post(path: string, token: string, body: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

const mem = (id: string, workspace_id?: string, created_at = 1000) =>
  ({ id, content: `memory ${id}`, created_at, ...(workspace_id === undefined ? {} : { workspace_id }) });
const ln = (source_id: string, target_id: string, workspace_id?: string) =>
  ({ source_id, target_id, type: "relates_to", ...(workspace_id === undefined ? {} : { workspace_id }) });

async function rows(sql: string): Promise<any[]> {
  return ((await sqlite.db.prepare(sql).all()) as { results: any[] }).results;
}
const entryWs = async () =>
  Object.fromEntries((await rows(`SELECT id, workspace_id FROM entries ORDER BY id`)).map(r => [r.id, r.workspace_id]));

describe("POST /import?restore_teams=1", () => {
  it("without restore_teams everything lands in personal memory, as before", async () => {
    await join(dana.userId, TEAM_B);
    const body = { version: 3, teams: [{ id: TEAM_B, name: "Platform" }], entries: [mem("b1", TEAM_B), mem("b2", TEAM_B, 2000)], edges: [ln("b1", "b2", TEAM_B)] };
    const out = await (await post("/import", dana.token, body)).json() as any;
    expect(out.imported).toBe(2);
    expect(out.edges_imported).toBe(1);
    expect(out.redirected_to_personal).toBe(0);
    expect(await entryWs()).toEqual({ b1: dana.personalWorkspaceId, b2: dana.personalWorkspaceId });
    expect((await rows(`SELECT workspace_id FROM edges`))[0].workspace_id).toBe(dana.personalWorkspaceId);
  });

  it("export, clear, import: every row returns to its original workspace, authored by the importer", async () => {
    await join(dana.userId, TEAM_B);
    await seed("p1", dana.personalWorkspaceId);
    await seed("a1", roots.companyWorkspaceId);
    await seed("b1", TEAM_B);
    await seed("b2", TEAM_B);
    await link("b1", "b2", TEAM_B);
    await project("proj-b", TEAM_B);
    await project("proj-p", dana.personalWorkspaceId);
    const file = await (await call("/export", dana.token)).json() as any;
    const before = await entryWs();

    await sqlite.db.prepare(`DELETE FROM edges`).run();
    await sqlite.db.prepare(`DELETE FROM entries`).run();
    await sqlite.db.prepare(`DELETE FROM projects`).run();

    const out = await (await post("/import?restore_teams=1", dana.token, file)).json() as any;
    expect(out.imported).toBe(4);
    expect(out.redirected_to_personal).toBe(0);
    expect(await entryWs()).toEqual(before);
    expect(await rows(`SELECT workspace_id FROM edges`)).toEqual([{ workspace_id: TEAM_B }]);
    expect((await rows(`SELECT id, workspace_id FROM projects ORDER BY id`))).toEqual([
      { id: "proj-b", workspace_id: TEAM_B },
      { id: "proj-p", workspace_id: dana.personalWorkspaceId },
    ]);
    const actors = new Set((await rows(`SELECT actor_id FROM entries`)).map(r => r.actor_id));
    expect([...actors]).toEqual([dana.userId]);
  });

  it("team_map sends rows of an old team to the mapped team", async () => {
    await join(dana.userId, TEAM_B);
    const body = {
      version: 3, teams: [{ id: "ws-old", name: "Old" }],
      entries: [mem("o1", "ws-old"), mem("o2", "ws-old", 2000)], edges: [ln("o1", "o2", "ws-old")],
      projects: [{ id: "proj-o", name: "O", workspace_id: "ws-old" }],
      team_map: { "ws-old": TEAM_B },
    };
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.imported).toBe(2);
    expect(out.redirected_to_personal).toBe(0);
    expect(await entryWs()).toEqual({ o1: TEAM_B, o2: TEAM_B });
    expect((await rows(`SELECT workspace_id FROM edges`))[0].workspace_id).toBe(TEAM_B);
    expect(await rows(`SELECT workspace_id FROM projects`)).toEqual([{ workspace_id: TEAM_B }]);
  });

  it("rows of a team the caller is not on go to personal, and the ones the file names are counted", async () => {
    const body = {
      version: 3, teams: [{ id: "ws-gone", name: "Gone" }],
      entries: [mem("g1", "ws-gone"), mem("g2", "ws-gone", 2000), mem("pp", dana.personalWorkspaceId, 3000), mem("nw", undefined, 4000), mem("el", "ws-elsewhere", 5000)],
    };
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.imported).toBe(5);
    expect(out.redirected_to_personal).toBe(2);
    expect(Object.values(await entryWs())).toEqual(Array(5).fill(dana.personalWorkspaceId));
  });

  it("a map to a team the caller is not on is a 400 and writes nothing", async () => {
    const res = await post("/import?restore_teams=1", dana.token, {
      version: 3, entries: [mem("o1", "ws-old")], team_map: { "ws-old": TEAM_C },
    });
    expect(res.status).toBe(400);
    expect((await res.json() as any).error).toBe(FOREIGN_TEAM_MESSAGE);
    expect(await rows(`SELECT id FROM entries`)).toEqual([]);
  });

  it("team_map is a 400 without restore_teams, or when it is not a plain object of strings", async () => {
    await join(dana.userId, TEAM_B);
    for (const [path, team_map] of [
      ["/import", { x: TEAM_B }],
      ["/import?restore_teams=1", [TEAM_B]],
      ["/import?restore_teams=1", "ws-b"],
      ["/import?restore_teams=1", null],
      ["/import?restore_teams=1", { x: 7 }],
    ] as [string, unknown][]) {
      const res = await post(path, dana.token, { version: 3, entries: [mem("m1")], team_map });
      expect(res.status, JSON.stringify([path, team_map])).toBe(400);
    }
    expect(await rows(`SELECT id FROM entries`)).toEqual([]);
  });

  it("a workspace_id such as __proto__ or constructor never resolves to anything", async () => {
    await join(dana.userId, TEAM_B);
    const body = {
      version: 3,
      entries: [mem("x1", "__proto__"), mem("x2", "constructor", 2000), mem("x3", "toString", 3000)],
      team_map: { "ws-old": TEAM_B },
    };
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.imported).toBe(3);
    expect(Object.values(await entryWs())).toEqual(Array(3).fill(dana.personalWorkspaceId));
  });

  it("a link whose ends landed in different workspaces is skipped", async () => {
    await join(dana.userId, TEAM_B);
    const body = { version: 3, entries: [mem("b1", TEAM_B), mem("p1", dana.personalWorkspaceId, 2000)], edges: [ln("b1", "p1")] };
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.imported).toBe(2);
    expect(out.edges_imported).toBe(0);
    expect(out.edges_skipped).toBe(1);
    expect(await rows(`SELECT id FROM edges`)).toEqual([]);
  });

  it("an existing memory is never moved and its location is not revealed", async () => {
    await join(dana.userId, TEAM_B);
    await seed("hidden", TEAM_C);
    await seed("mine", dana.personalWorkspaceId);
    const body = { version: 3, entries: [mem("hidden", TEAM_B), mem("mine", TEAM_B, 2000)] };
    const res = await post("/import?restore_teams=1", dana.token, body);
    const text = await res.text();
    const out = JSON.parse(text);
    expect(out.imported).toBe(0);
    expect(out.skipped).toBe(2);
    expect(text).not.toContain(TEAM_C);
    expect(await entryWs()).toEqual({ hidden: TEAM_C, mine: dana.personalWorkspaceId });
  });

  it("a link to an existing memory is written when both are in the same workspace, stamped with it", async () => {
    await join(dana.userId, TEAM_B);
    await seed("e1", TEAM_B);
    await seed("p0", dana.personalWorkspaceId);
    const body = {
      version: 3, entries: [mem("b2", TEAM_B)],
      edges: [ln("e1", "b2"), ln("p0", "b2"), ln("e1", "unreadable")],
    };
    await seed("unreadable", TEAM_C);
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.edges_imported).toBe(1);
    expect(out.edges_skipped).toBe(2);
    expect(await rows(`SELECT source_id, target_id, workspace_id FROM edges`)).toEqual([
      { source_id: "b2", target_id: "e1", workspace_id: TEAM_B },
    ]);
  });

  it("limit=1 over several pages gives the same rows as one page", async () => {
    await join(dana.userId, TEAM_B);
    const body = {
      version: 3, teams: [{ id: "ws-gone", name: "Gone" }],
      entries: [mem("a", TEAM_B), mem("b", "ws-gone", 2000), mem("c", TEAM_B, 3000)],
      edges: [ln("a", "c"), ln("a", "b")],
      projects: [{ id: "proj-1", name: "P1", workspace_id: TEAM_B }, { id: "proj-2", name: "P2", workspace_id: "ws-gone" }],
    };
    const snapshot = async () => ({
      entries: await entryWs(),
      edges: await rows(`SELECT source_id, target_id, workspace_id FROM edges ORDER BY source_id, target_id`),
      projects: await rows(`SELECT id, workspace_id FROM projects ORDER BY id`),
    });
    const whole = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    const expected = await snapshot();
    await sqlite.db.prepare(`DELETE FROM edges`).run();
    await sqlite.db.prepare(`DELETE FROM entries`).run();
    await sqlite.db.prepare(`DELETE FROM projects`).run();

    let q = "limit=1&offset=0&edge_offset=0&project_offset=0";
    let redirected = 0;
    for (let i = 0; i < 20; i++) {
      const out = await (await post(`/import?restore_teams=1&${q}`, dana.token, body)).json() as any;
      redirected += out.redirected_to_personal;
      if (out.remaining_entries + out.remaining_edges + out.remaining_projects === 0) break;
      q = `limit=1&offset=${out.next_offset}&edge_offset=${out.next_edge_offset}&project_offset=${out.next_project_offset}`;
    }
    expect(await snapshot()).toEqual(expected);
    expect(redirected).toBe(whole.redirected_to_personal);
    expect(whole.redirected_to_personal).toBe(1);
  });
});

function trash(id: string, workspaceId: string) {
  return sqlite.db
    .prepare(`INSERT INTO entries_trash (id, workspace_id, content, row_json, deleted_at, nonce) VALUES (?, ?, 'gone', '{}', 1, 'n')`)
    .bind(id, workspaceId)
    .run();
}

describe("POST /import?restore_teams=1, trash, failures and limits", () => {
  it("a memory in the trash of the importer's own team is explained; the default import and a foreign team's trash are not", async () => {
    await join(dana.userId, TEAM_B);
    await trash("t-own", TEAM_B);
    await trash("t-foreign", TEAM_C);
    const body = { version: 3, entries: [mem("t-own", TEAM_B), mem("t-foreign", TEAM_C, 2000)] };

    const restored = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(restored.skipped).toBe(2);
    expect(restored.skipped_in_trash).toBe(1);
    expect(restored.results).toEqual([{ id: "t-own", status: "skipped", reason: "in_trash" }]);
    expect(JSON.stringify(restored)).not.toContain(TEAM_C);

    const plain = await (await post("/import", dana.token, body)).json() as any;
    expect(plain.skipped).toBe(2);
    expect(plain.skipped_in_trash).toBe(0);
    expect(plain.results).toEqual([]);
  });

  it("redirected_to_personal counts only rows that were really inserted", async () => {
    const realDb = env.DB as any;
    const bound = new WeakMap<object, unknown[]>();
    env = {
      ...env,
      DB: {
        ...realDb,
        prepare(sql: string) {
          const stmt = realDb.prepare(sql);
          return new Proxy(stmt, {
            get(target, prop) {
              if (prop === "bind") return (...args: unknown[]) => { const b = target.bind(...args); bound.set(b, args); return b; };
              const v = target[prop];
              return typeof v === "function" ? v.bind(target) : v;
            },
          });
        },
        batch(stmts: object[]) {
          if (stmts.some(s => bound.get(s)?.[1] === "memory bad")) throw new Error("insert failed");
          return realDb.batch(stmts);
        },
      },
    } as Env;
    const body = { version: 3, teams: [{ id: "ws-gone", name: "Gone" }], entries: [mem("good", "ws-gone"), mem("bad", "ws-gone", 2000)] };
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.imported).toBe(1);
    expect(out.failed).toBe(1);
    expect(out.redirected_to_personal).toBe(1);
  });

  it("the map wins over a team the caller is already on", async () => {
    await join(dana.userId, TEAM_B);
    await join(dana.userId, TEAM_C);
    const body = { version: 3, entries: [mem("m1", TEAM_B), mem("m2", TEAM_C, 2000)], team_map: { [TEAM_B]: TEAM_C } };
    await post("/import?restore_teams=1", dana.token, body);
    expect(await entryWs()).toEqual({ m1: TEAM_C, m2: TEAM_C });
  });

  it("held content restored into a team stays held", async () => {
    await join(dana.userId, TEAM_B);
    const body = { version: 3, entries: [{ ...mem("h1", TEAM_B), tags: ["quarantine:hidden", "work"] }] };
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect(out.imported).toBe(1);
    const row = (await rows(`SELECT workspace_id, tags FROM entries WHERE id = 'h1'`))[0];
    expect(row.workspace_id).toBe(TEAM_B);
    expect(JSON.parse(row.tags)).toContain("quarantine:hidden");
    expect(await rows(`SELECT event FROM entry_events WHERE entry_id = 'h1' AND event = 'held'`)).toHaveLength(1);
  });

  it("a restore across 40 teams stays under D1's 100-parameter limit", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 39; i++) {
      await team(`ws-many-${i}`, `Many ${i}`, Date.now() + 5000 + i);
      await join(dana.userId, `ws-many-${i}`);
      ids.push(`ws-many-${i}`);
    }
    const all = [roots.companyWorkspaceId, ...ids];
    const entries = all.flatMap((ws, i) => [mem(`e${i}a`, ws, 1000 + i * 2), mem(`e${i}b`, ws, 1001 + i * 2)]);
    const edges = all.map((_, i) => ln(`e${i}a`, `e${i}b`));
    const projects = all.map((ws, i) => ({ id: `proj-${i}`, name: `P${i}`, workspace_id: ws }));
    const body = { version: 3, entries, edges, projects, team_map: { "ws-old": ids[0] } };

    const realDb = env.DB as any;
    let most = 0;
    env = {
      ...env,
      DB: {
        ...realDb,
        prepare(sql: string) {
          const stmt = realDb.prepare(sql);
          return new Proxy(stmt, {
            get(target, prop) {
              if (prop === "bind") {
                return (...args: unknown[]) => {
                  most = Math.max(most, args.length);
                  if (args.length > 100) throw new Error(`D1: too many SQL variables (${args.length})`);
                  return target.bind(...args);
                };
              }
              const v = target[prop];
              return typeof v === "function" ? v.bind(target) : v;
            },
          });
        },
      },
    } as Env;

    const out = await (await post("/import?restore_teams=1&limit=1000", dana.token, body)).json() as any;
    expect(out.imported).toBe(80);
    expect(out.edges_imported).toBe(40);
    expect(out.projects_imported).toBe(40);
    expect(out.failed + out.edges_failed + out.projects_failed).toBe(0);
    expect((await rows(`SELECT DISTINCT workspace_id FROM entries`)).length).toBe(40);
    expect(most).toBeLessThanOrEqual(100);
  });
});

describe("POST /import?restore_teams=1 with the dashboard's own map", () => {
  const close = (off: boolean) => sqlite.db.prepare(`INSERT INTO sign_in_state (name, value, updated_at, updated_by) VALUES ('TEAM_LOCKERS', ?, 1, 'x') ON CONFLICT(name) DO UPDATE SET value = excluded.value`).bind(off ? "off" : "on").run();
  const mode = (id: string, value: string) => sqlite.db.prepare(`UPDATE workspaces SET share_mode = ? WHERE id = ?`).bind(value, id).run();
  const teams = [{ id: TEAM_B, name: "Platform" }];

  it("personal in the map is the importer's own memory, for a locker that is closed or takes nothing from them", async () => {
    await join(dana.userId, TEAM_B);
    const body = { version: 3, teams, entries: [mem("b1", TEAM_B)], projects: [{ id: "proj-b", name: "B", workspace_id: TEAM_B }], team_map: { [TEAM_B]: "personal" } };
    await close(true);
    const out = await (await post("/import?restore_teams=1", dana.token, body)).json() as any;
    expect([out.imported, out.redirected_to_personal, out.projects_imported]).toEqual([1, 1, 1]);
    expect(await entryWs()).toEqual({ b1: dana.personalWorkspaceId });
    expect(await rows(`SELECT workspace_id FROM projects`)).toEqual([{ workspace_id: dana.personalWorkspaceId }]);
  });

  it("restored again once its locker is open, a memory stays where it is and there is still one of it", async () => {
    await join(dana.userId, TEAM_B);
    const file = { version: 3, teams, entries: [mem("b1", TEAM_B)] };
    await post("/import?restore_teams=1", dana.token, { ...file, team_map: { [TEAM_B]: "personal" } });
    const again = await (await post("/import?restore_teams=1", dana.token, { ...file, team_map: { [TEAM_B]: TEAM_B } })).json() as any;
    expect([again.imported, again.skipped]).toEqual([0, 1]);
    expect(await rows(`SELECT id, workspace_id FROM entries`)).toEqual([{ id: "b1", workspace_id: dana.personalWorkspaceId }]);
  });

  it("a locker that closed, or stopped taking from them, after the map was made refuses the page and writes nothing", async () => {
    await join(dana.userId, TEAM_B);
    const body = { version: 3, teams, entries: [mem("b1", TEAM_B), mem("p1", dana.personalWorkspaceId, 2000)], team_map: { [TEAM_B]: TEAM_B } };
    await close(true);
    expect((await post("/import?restore_teams=1", dana.token, body)).status).toBe(409);
    await close(false);
    for (const value of ["restricted", "approval"]) {
      await mode(TEAM_B, value);
      expect((await post("/import?restore_teams=1", dana.token, body)).status, value).toBe(403);
    }
    expect(await rows(`SELECT id FROM entries`)).toEqual([]);
  });

  it.each([["closed", () => close(true)], ["restricted", () => mode(TEAM_B, "restricted")]])("a locker %s between the check and the write takes nothing", async (what, change) => {
    await join(dana.userId, TEAM_B);
    const realDb = env.DB as any;
    let inserting = false;
    let changed = false;
    env = { ...env, DB: {
      ...realDb,
      prepare(sql: string) { inserting ||= sql.startsWith("INSERT INTO entries ("); return realDb.prepare(sql); },
      async batch(stmts: object[]) {
        if (inserting && !changed) { changed = true; await change(); }
        return realDb.batch(stmts);
      },
    } } as Env;
    const out = await (await post("/import?restore_teams=1", dana.token, { version: 3, teams, entries: [mem("b1", TEAM_B)], team_map: { [TEAM_B]: TEAM_B } })).json() as any;
    expect(changed).toBe(true);
    expect([out.imported, out.failed]).toEqual([0, 1]);
    // The real reason, not a collision: no retry and no new ID for each row.
    expect(out.results).toEqual([expect.objectContaining({ id: "b1", status: "failed", reason: what === "closed" ? "locker_closed" : "locker_rules" })]);
    expect(await rows(`SELECT id FROM entries`)).toEqual([]);
  });

  it("a crafted file links other people's notes only as POST /link would, and nowhere they may not", async () => {
    await join(dana.userId, TEAM_B);
    const put = (id: string, ws: string, tags: string[]) =>
      sqlite.db.prepare(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, ?, 'api', 1, 1, '[]', ?, 'someone-else')`).bind(id, id, JSON.stringify(tags), ws).run();
    for (const id of ["f1", "f2"]) await put(id, TEAM_B, ["kind:semantic"]);
    for (const id of ["x1", "x2"]) await put(id, "ws-not-hers", []);
    const file = { version: 3, teams, entries: [], edges: [{ ...ln("f1", "f2", TEAM_B), type: "follows" }, ln("x1", "x2", TEAM_B), ln("f1", "f2", TEAM_B)], team_map: { [TEAM_B]: TEAM_B } };
    const out = await (await post("/import?restore_teams=1", dana.token, file)).json() as any;
    expect([out.edges_imported, out.edges_skipped]).toEqual([1, 2]);
    expect(await rows(`SELECT source_id, target_id, type, workspace_id FROM edges`)).toEqual([{ source_id: "f1", target_id: "f2", type: "relates_to", workspace_id: TEAM_B }]);
    expect((await post("/link", dana.token, { source_id: "f1", target_id: "f2", type: "follows" })).status).toBe(400);
  });
});
