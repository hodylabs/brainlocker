/**
 * Export-only tokens: a bearer that reads GET /export for the teams named when it was
 * made, and nothing else. Every use re-checks the admin who made it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { openTestD1 } from "../helpers/open-test-d1";
import type { SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember, createTeam, setMemberSuspended } from "../../src/lib/team-admin";
import { hashToken } from "../../src/lib/identity";
import { MAX_TEAMS_PER_PERSON } from "../../src/constants";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<any>) => {} } as ExecutionContext;
const OWNER = "test-token";
const TEAM_B = "ws-team-b";
const TEAM_C = "ws-team-c";

let sqlite: SqliteD1;
let env: Env;
let roots: { companyWorkspaceId: string; ownerUserId: string; ownerPersonalWorkspaceId: string };
type Person = { userId: string; personalWorkspaceId: string; token: string };
let ada: Person; // admin on company, B and C
let bo: Person; // admin on company only
let eve: Person; // admin on B only
let dana: Person; // plain member

function call(method: string, path: string, token: string, body?: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
}
const get = (path: string, token: string) => call("GET", path, token);
const post = (path: string, token: string, body: unknown) => call("POST", path, token, body);
const jsonOf = (res: Response) => res.json() as Promise<any>;

async function rows(sql: string, ...args: unknown[]): Promise<any[]> {
  return ((await sqlite.db.prepare(sql).bind(...args).all()) as { results: any[] }).results;
}
const run = (sql: string, ...args: unknown[]) => sqlite.db.prepare(sql).bind(...args).run();

function seed(id: string, workspaceId: string, content = `memory ${id}`) {
  return run(
    `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
     VALUES (?, ?, '[]', 'test', 1000, 1000, '[]', ?, '')`,
    id, content, workspaceId,
  );
}
function link(source: string, target: string, workspaceId: string) {
  return run(
    `INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id)
     VALUES (?, ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`,
    `${source}-${target}`, source, target, workspaceId,
  );
}
const team = (id: string, name: string, createdAt: number) =>
  run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, name, createdAt);
const join = (userId: string, workspaceId: string) =>
  run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, ?)`, userId, workspaceId, Date.now());

async function person(name: string, role: "admin" | "member"): Promise<Person> {
  const { member, token } = await createMember(env, { name, role });
  return { userId: member.userId, personalWorkspaceId: member.personalWorkspaceId, token };
}

/** Make a token as `who`; returns the one-time token value and its id. */
async function makeToken(who: Person, teams: string[], name = "backup"): Promise<{ id: string; token: string }> {
  const res = await post("/export-tokens", who.token, { name, teams });
  expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
  const out = await jsonOf(res);
  return { id: out.id, token: out.token };
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = await openTestD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  await team(TEAM_B, "Platform", Date.now() + 1000);
  await team(TEAM_C, "Finance", Date.now() + 2000);
  ada = await person("Ada", "admin");
  bo = await person("Bo", "admin");
  dana = await person("Dana", "member");
  await join(ada.userId, TEAM_B);
  await join(ada.userId, TEAM_C);
  // Eve is made on the company team, then moved to B only.
  eve = await person("Eve", "admin");
  await join(eve.userId, TEAM_B);
  await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, eve.userId, roots.companyWorkspaceId);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await sqlite?.close();
});

describe("GET /export with an export token", () => {
  it("returns exactly the token's teams: no personal memory, no other team, no link across", async () => {
    await seed("p1", ada.personalWorkspaceId, "ADA-PERSONAL-MARKER");
    await seed("a1", roots.companyWorkspaceId, "COMPANY-MARKER");
    await seed("b1", TEAM_B, "B-MARKER-ONE");
    await seed("b2", TEAM_B, "B-MARKER-TWO");
    await seed("c1", TEAM_C, "C-MARKER");
    await link("b1", "b2", TEAM_B);
    await link("a1", "b1", roots.companyWorkspaceId);
    await link("c1", "p1", TEAM_C);
    const { token } = await makeToken(ada, [TEAM_B]);

    const res = await get("/export", token);
    expect(res.status).toBe(200);
    const text = await res.text();
    const data = JSON.parse(text);
    expect(data.entries.map((e: any) => e.id).sort()).toEqual(["b1", "b2"]);
    expect(data.edges.map((e: any) => [e.source_id, e.target_id])).toEqual([["b1", "b2"]]);
    expect(data.teams).toEqual([{ id: TEAM_B, name: "Platform", kind: "team" }]);
    for (const hidden of ["ADA-PERSONAL-MARKER", "COMPANY-MARKER", "C-MARKER", TEAM_C, "Finance", roots.companyWorkspaceId, ada.personalWorkspaceId, "p1", "a1", "c1"]) {
      expect(text, hidden).not.toContain(hidden);
    }
  });

  it("covers every team it was made for", async () => {
    await seed("a1", roots.companyWorkspaceId);
    await seed("b1", TEAM_B);
    await seed("c1", TEAM_C);
    const { token } = await makeToken(ada, [TEAM_B, TEAM_C]);
    const data = await jsonOf(await get("/export", token));
    expect(data.entries.map((e: any) => e.id).sort()).toEqual(["b1", "c1"]);
    expect(data.teams.map((t: any) => t.id).sort()).toEqual([TEAM_B, TEAM_C]);
  });

  it("?team= and ?workspace=company may only narrow; a team outside the token answers as one that does not exist", async () => {
    await seed("b1", TEAM_B);
    await seed("c1", TEAM_C);
    const { token } = await makeToken(ada, [TEAM_B]);

    const narrowed = await jsonOf(await get(`/export?team=${TEAM_B}`, token));
    expect(narrowed.entries.map((e: any) => e.id)).toEqual(["b1"]);
    expect((await get("/export?workspace=company", token)).status).toBe(200);

    // Ada is on C, so only the token's own limit can refuse this.
    const outside = await get(`/export?team=${TEAM_C}`, token);
    const missing = await get("/export?team=ws-does-not-exist", token);
    expect(outside.status).toBe(400);
    expect(missing.status).toBe(outside.status);
    expect(await outside.text()).toBe(await missing.text());

    expect((await get("/export?workspace=personal", token)).status).toBe(400);
  });

  it("answers 401 on every other route, including MCP", async () => {
    const { token } = await makeToken(ada, [TEAM_B]);
    for (const [method, path, body] of [
      ["GET", "/list", undefined],
      ["GET", "/recall?query=x", undefined],
      ["POST", "/recall", { query: "x" }],
      ["GET", "/team/me", undefined],
      ["POST", "/capture", { content: "hello" }],
      ["POST", "/mcp", undefined],
      ["GET", "/export-tokens", undefined],
      ["POST", "/import", { version: 3, entries: [] }],
    ] as [string, string, unknown][]) {
      const res = await call(method, path, token, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("a made-up sbx_ token is a plain 401", async () => {
    const res = await get("/export", "sbx_not-a-real-token");
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error).toBe("Unauthorized");
  });

  it("stays under D1's 100-parameter limit for a token on 40 teams", async () => {
    const ids = [roots.companyWorkspaceId, TEAM_B, TEAM_C];
    for (let i = 0; i < MAX_TEAMS_PER_PERSON - 3; i++) {
      await team(`ws-many-${i}`, `Many ${i}`, Date.now() + 5000 + i);
      await join(ada.userId, `ws-many-${i}`);
      ids.push(`ws-many-${i}`);
    }
    expect(ids).toHaveLength(MAX_TEAMS_PER_PERSON);
    await seed("a1", roots.companyWorkspaceId);
    await seed("a2", roots.companyWorkspaceId);
    await link("a1", "a2", roots.companyWorkspaceId);
    const { token } = await makeToken(ada, ids);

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

    const res = await get("/export", token);
    expect(res.status).toBe(200);
    const data = await jsonOf(res);
    expect(data.teams).toHaveLength(MAX_TEAMS_PER_PERSON);
    expect(data.edges).toHaveLength(1);
    expect(most).toBeGreaterThan(40);
    expect(most).toBeLessThanOrEqual(100);
  });
});

describe("the token is checked against its creator on every use", () => {
  async function working(): Promise<{ id: string; token: string }> {
    const made = await makeToken(ada, [TEAM_B, TEAM_C]);
    expect((await get("/export", made.token)).status).toBe(200);
    return made;
  }
  const dead = async (token: string) => {
    const res = await get("/export", token);
    expect(res.status).toBe(401);
    expect((await jsonOf(res)).error).toBe("Unauthorized");
  };

  it("revoked", async () => {
    const { id, token } = await working();
    expect((await post("/export-tokens/revoke", ada.token, { id })).status).toBe(200);
    await dead(token);
  });
  it("creator suspended", async () => {
    const { token } = await working();
    await setMemberSuspended(env, roots.ownerUserId, ada.userId, true);
    await dead(token);
  });
  it("creator removed", async () => {
    const { token } = await working();
    await run(`UPDATE users SET removed_at = ? WHERE id = ?`, Date.now(), ada.userId);
    await dead(token);
  });
  it("creator demoted", async () => {
    const { token } = await working();
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, ada.userId);
    await dead(token);
  });
  it("creator off one listed team: the whole token stops, not a smaller export", async () => {
    const { token } = await working();
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, ada.userId, TEAM_C);
    await dead(token);
  });
  it("creator back on the team: it works again (nothing is cached)", async () => {
    const { token } = await working();
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, ada.userId, TEAM_C);
    await dead(token);
    await join(ada.userId, TEAM_C);
    expect((await get("/export", token)).status).toBe(200);
  });
});

describe("last_used_at", () => {
  it("is stamped on use, at most once an hour, and a failed stamp never fails the export", async () => {
    const { id, token } = await makeToken(ada, [TEAM_B]);
    const lastUsed = async () => (await rows(`SELECT last_used_at AS t FROM export_tokens WHERE id = ?`, id))[0].t;
    expect(await lastUsed()).toBeNull();

    expect((await get("/export", token)).status).toBe(200);
    const first = await lastUsed();
    expect(first).toBeGreaterThan(0);

    await run(`UPDATE export_tokens SET last_used_at = ? WHERE id = ?`, first - 1000, id);
    expect((await get("/export", token)).status).toBe(200);
    expect(await lastUsed()).toBe(first - 1000);

    await run(`UPDATE export_tokens SET last_used_at = ? WHERE id = ?`, Date.now() - 2 * 3_600_000, id);
    expect((await get("/export", token)).status).toBe(200);
    expect(await lastUsed()).toBeGreaterThan(Date.now() - 60_000);

    const realDb = env.DB as any;
    await run(`UPDATE export_tokens SET last_used_at = NULL WHERE id = ?`, id);
    vi.spyOn(console, "error").mockImplementation(() => {});
    env = {
      ...env,
      DB: {
        ...realDb,
        prepare(sql: string) {
          if (/UPDATE export_tokens SET last_used_at/.test(sql)) throw new Error("stamp failed");
          return realDb.prepare(sql);
        },
        batch: (s: unknown[]) => realDb.batch(s),
      },
    } as Env;
    expect((await get("/export", token)).status).toBe(200);
  });
});

describe("making a token", () => {
  it("returns the value once, stores only its SHA-256, and never logs it", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(m => vi.spyOn(console, m).mockImplementation(() => {}));
    const res = await post("/export-tokens", ada.token, { name: "Nightly git backup", teams: [TEAM_B] });
    expect(res.status).toBe(201);
    const out = await jsonOf(res);
    expect(out.token).toMatch(/^sbx_[A-Za-z0-9_-]{40,}$/);

    const stored = await rows(`SELECT * FROM export_tokens`);
    expect(stored).toHaveLength(1);
    expect(stored[0].token_hash).toBe(await hashToken(out.token));
    expect(JSON.stringify(stored[0])).not.toContain(out.token);
    expect(JSON.parse(stored[0].team_ids)).toEqual([TEAM_B]);
    expect(stored[0].created_by).toBe(ada.userId);

    // Not in the list, not in the audit trail, not in the logs.
    expect(JSON.stringify(await jsonOf(await get("/export-tokens", ada.token)))).not.toContain(out.token);
    expect(JSON.stringify(await rows(`SELECT * FROM admin_events`))).not.toContain(out.token);
    for (const s of spies) expect(JSON.stringify(s.mock.calls)).not.toContain(out.token);
  });

  it("refuses a team the admin is not on (404, same as one that does not exist), no teams (400), and members (403)", async () => {
    const foreign = await post("/export-tokens", bo.token, { name: "x", teams: [TEAM_B] });
    const missing = await post("/export-tokens", bo.token, { name: "x", teams: ["ws-nope"] });
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await foreign.text()).toBe(await missing.text());

    for (const body of [{ name: "x", teams: [] }, { name: "x" }, { name: "x", teams: "ws-b" }, { name: "x", teams: [7] }, { name: "", teams: [TEAM_B] }, { teams: [TEAM_B] }, { name: "x".repeat(61), teams: [TEAM_B] }]) {
      expect((await post("/export-tokens", ada.token, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await post("/export-tokens", dana.token, { name: "x", teams: [roots.companyWorkspaceId] })).status).toBe(403);
    expect(await rows(`SELECT id FROM export_tokens`)).toEqual([]);
  });

  it("caps the teams per token at MAX_TEAMS_PER_PERSON", async () => {
    const many = Array.from({ length: MAX_TEAMS_PER_PERSON + 1 }, (_, i) => `ws-x-${i}`);
    const res = await post("/export-tokens", ada.token, { name: "x", teams: many });
    expect(res.status).toBe(400);
    expect(await rows(`SELECT id FROM export_tokens`)).toEqual([]);
  });

  it("a team listed twice is stored once; a team the admin just left writes nothing", async () => {
    const { id } = await makeToken(ada, [TEAM_B, TEAM_B]);
    expect(JSON.parse((await rows(`SELECT team_ids FROM export_tokens WHERE id = ?`, id))[0].team_ids)).toEqual([TEAM_B]);

    // The identity is read first, so drop the membership after it would have been read.
    const realDb = env.DB as any;
    env = {
      ...env,
      DB: {
        ...realDb,
        prepare(sql: string) {
          if (/^INSERT INTO export_tokens/.test(sql)) sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(ada.userId, TEAM_C).run();
          return realDb.prepare(sql);
        },
        batch: (s: unknown[]) => realDb.batch(s),
      },
    } as Env;
    const res = await post("/export-tokens", ada.token, { name: "late", teams: [TEAM_C] });
    expect(res.status).toBe(404);
    expect(await rows(`SELECT id FROM export_tokens WHERE name = 'late'`)).toEqual([]);
  });

  it("works with a team the admin created", async () => {
    const mine = await createTeam(env, bo.userId, "Bo's team");
    await seed("m1", mine.id);
    const { token } = await makeToken(bo, [mine.id]);
    expect((await jsonOf(await get("/export", token))).entries.map((e: any) => e.id)).toEqual(["m1"]);
  });
});

describe("listing and revoking", () => {
  it("lists no token and no hash", async () => {
    const { token } = await makeToken(ada, [TEAM_B], "Nightly");
    const res = await get("/export-tokens", ada.token);
    const text = await res.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain(await hashToken(token));
    expect(text).not.toContain("token_hash");
    const out = JSON.parse(text);
    expect(out.tokens).toHaveLength(1);
    expect(out.tokens[0]).toMatchObject({ name: "Nightly", teams: [{ id: TEAM_B, name: "Platform" }], mine: true, lastUsedAt: null, revokedAt: null });
    expect(Object.keys(out.tokens[0]).sort()).toEqual(["createdAt", "id", "lastUsedAt", "mine", "name", "revokedAt", "teams"]);
  });

  it("an admin sees and revokes tokens whose teams they are all on, plus their own, and nothing else", async () => {
    const wide = await makeToken(ada, [TEAM_B, TEAM_C], "wide");
    const company = await makeToken(ada, [roots.companyWorkspaceId], "company");
    const boOwn = await makeToken(bo, [roots.companyWorkspaceId], "bo own");
    const unknown = await post("/export-tokens/revoke", bo.token, { id: "does-not-exist" });

    const ids = async (who: Person) => (await jsonOf(await get("/export-tokens", who.token))).tokens.map((t: any) => t.id).sort();
    expect(await ids(ada)).toEqual([wide.id, company.id, boOwn.id].sort());
    expect(await ids(bo)).toEqual([company.id, boOwn.id].sort());
    expect(await ids(eve)).toEqual([]);

    // Revoking one Bo cannot see answers exactly like an id that does not exist.
    const hidden = await post("/export-tokens/revoke", bo.token, { id: wide.id });
    expect(hidden.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await hidden.text()).toBe(await unknown.text());
    expect((await get("/export", wide.token)).status).toBe(200);

    // One Bo can see works, and so does Ada's own.
    expect((await post("/export-tokens/revoke", bo.token, { id: company.id })).status).toBe(200);
    expect((await get("/export", company.token)).status).toBe(401);
    expect((await post("/export-tokens/revoke", ada.token, { id: boOwn.id })).status).toBe(200);
  });

  it("a creator still sees and can revoke their own token after leaving its team", async () => {
    const own = await makeToken(ada, [TEAM_C]);
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, ada.userId, TEAM_C);
    const listed = (await jsonOf(await get("/export-tokens", ada.token))).tokens;
    expect(listed.map((t: any) => t.id)).toEqual([own.id]);
    expect((await post("/export-tokens/revoke", ada.token, { id: own.id })).status).toBe(200);
  });

  it("the deployment owner can revoke any token", async () => {
    const wide = await makeToken(ada, [TEAM_B, TEAM_C]);
    expect((await jsonOf(await get("/export-tokens", OWNER))).tokens.map((t: any) => t.id)).toEqual([wide.id]);
    expect((await post("/export-tokens/revoke", OWNER, { id: wide.id })).status).toBe(200);
    expect((await get("/export", wide.token)).status).toBe(401);
  });

  it("revoking twice is quiet and writes one audit row per team", async () => {
    const { id } = await makeToken(ada, [TEAM_B, TEAM_C]);
    expect((await post("/export-tokens/revoke", ada.token, { id })).status).toBe(200);
    expect((await post("/export-tokens/revoke", ada.token, { id })).status).toBe(200);
    expect(await rows(`SELECT workspace_id FROM admin_events WHERE event = 'export_token_revoked' ORDER BY workspace_id`)).toEqual([
      { workspace_id: TEAM_B }, { workspace_id: TEAM_C },
    ]);
  });

  it("members get 403, a missing id gets 400", async () => {
    expect((await get("/export-tokens", dana.token)).status).toBe(403);
    expect((await post("/export-tokens/revoke", dana.token, { id: "x" })).status).toBe(403);
    expect((await post("/export-tokens/revoke", ada.token, {})).status).toBe(400);
  });
});

describe("the audit trail", () => {
  it("writes one event per team, each naming only its own team, so an admin cannot learn about a team they are not on", async () => {
    const { id } = await makeToken(ada, [TEAM_B, TEAM_C], "two teams");
    await post("/export-tokens/revoke", ada.token, { id });

    const events = await rows(`SELECT event, workspace_id, payload, actor_id FROM admin_events WHERE event LIKE 'export_token_%' ORDER BY event, workspace_id`);
    expect(events.map(e => [e.event, e.workspace_id])).toEqual([
      ["export_token_created", TEAM_B], ["export_token_created", TEAM_C],
      ["export_token_revoked", TEAM_B], ["export_token_revoked", TEAM_C],
    ]);
    for (const e of events) {
      const payload = JSON.parse(e.payload);
      expect(payload.tokenId).toBe(id);
      expect(payload.teamId).toBe(e.workspace_id);
      const other = e.workspace_id === TEAM_B ? TEAM_C : TEAM_B;
      expect(e.payload).not.toContain(other);
      expect(e.actor_id).toBe(ada.userId);
    }

    // Eve is only on B: her feed has the B rows, and no mention of C anywhere.
    const feed = await (await get("/team/activity", eve.token)).text();
    expect(feed).toContain("export_token_created");
    expect(feed).not.toContain(TEAM_C);
    // Bo is on neither team.
    const boFeed = await jsonOf(await get("/team/activity", bo.token));
    expect(boFeed.events.filter((e: any) => String(e.event).startsWith("export_token_"))).toEqual([]);
  });
});

describe("resetting a person's sign-in token", () => {
  const rotate = (who: string, id: string) => post("/team/members/token", who, { id });

  it("revokes only that person's export tokens, says how many, and the revoked token gets 401", async () => {
    const mine = await makeToken(ada, [TEAM_B, TEAM_C]);
    const mine2 = await makeToken(ada, [TEAM_B]);
    const others = await makeToken(bo, [roots.companyWorkspaceId]);

    const res = await rotate(OWNER, ada.userId);
    expect(res.status).toBe(200);
    const out = await jsonOf(res);
    expect(out.exportTokensRevoked).toBe(2);
    expect((await get("/export", mine.token)).status).toBe(401);
    expect((await get("/export", mine2.token)).status).toBe(401);
    expect((await get("/export", others.token)).status).toBe(200);
    expect((await get("/export", ada.token)).status).toBe(401); // her own old token is the one that was reset

    // Audited per team, like a normal revoke.
    expect(await rows(`SELECT workspace_id FROM admin_events WHERE event = 'export_token_revoked' ORDER BY workspace_id`)).toEqual([
      { workspace_id: TEAM_B }, { workspace_id: TEAM_B }, { workspace_id: TEAM_C },
    ]);
  });

  it("adds no count when there was nothing to revoke", async () => {
    const out = await jsonOf(await rotate(OWNER, bo.userId));
    expect(out).not.toHaveProperty("exportTokensRevoked");
  });

  it("a failed rotation revokes nothing", async () => {
    const mine = await makeToken(ada, [TEAM_B]);
    await run(`UPDATE users SET removed_at = ? WHERE id = ?`, Date.now(), ada.userId);
    expect((await rotate(OWNER, ada.userId)).status).toBe(404);
    expect((await rotate(OWNER, "usr-none")).status).toBe(404);
    expect((await rows(`SELECT revoked_at FROM export_tokens WHERE id = ?`, mine.id))[0].revoked_at).toBeNull();
  });
});

describe("making a token is bound to the credential that asked", () => {
  it("a reset between the identity check and the write is refused and leaves no row", async () => {
    const { resolveIdentityFromToken } = await import("../../src/lib/identity");
    const { createExportToken } = await import("../../src/lib/export-tokens");
    const { rotateMemberToken } = await import("../../src/lib/team-admin");
    const identity = (await resolveIdentityFromToken(ada.token, env))!;
    const oldHash = await hashToken(ada.token);
    await rotateMemberToken(env, ada.userId, roots.ownerUserId);
    await expect(createExportToken(env, identity, { name: "late", teamIds: [TEAM_B] }, oldHash))
      .rejects.toMatchObject({ status: 401 });
    expect(await rows(`SELECT id FROM export_tokens`)).toEqual([]);
  });
});

describe("making a token without a stored sign-in token", () => {
  const make = (headers: Record<string, string>) => worker.fetch(new Request("https://brain.example/export-tokens", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ name: "backup", teams: [TEAM_B] }),
  }), env, { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext);

  it("a single sign-on session can, and one that ended in between cannot", async () => {
    const { createSession } = await import("../../src/lib/session");
    const { createExportToken } = await import("../../src/lib/export-tokens");
    const { resolveIdentityFromToken } = await import("../../src/lib/identity");
    const { OIDC_ENV } = await import("../helpers/fake-oidc");
    env = { ...env, ...OIDC_ENV } as Env;
    await run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 'ada', ?, 1)`, ada.userId);
    const { cookie } = (await createSession(env, ada.userId, "oidc"))!;
    const dashboard = { Cookie: cookie.split(";")[0], "X-SB-Session": "1", Origin: "https://brain.example" };
    expect((await make(dashboard)).status).toBe(201);

    const identity = (await resolveIdentityFromToken(ada.token, env))!;
    const [{ id_hash }] = await rows(`SELECT id_hash FROM sessions`);
    await run(`DELETE FROM sessions`);
    await expect(createExportToken(env, identity, { name: "late", teamIds: [TEAM_B] }, id_hash)).rejects.toMatchObject({ status: 401 });
  });

  it("the owner's password still can after a reset of the owner's stored token", async () => {
    const { rotateMemberToken } = await import("../../src/lib/team-admin");
    const { ownerUserId } = await ensureTenantBootstrap(env);
    await run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, ownerUserId, TEAM_B);
    await rotateMemberToken(env, ownerUserId, ownerUserId);
    expect((await make({ Authorization: `Bearer ${env.AUTH_TOKEN}` })).status).toBe(201);
  });
});

describe("every live token is counted, listed and capped", () => {
  it("a token made while the reset is in flight is still revoked, counted and audited", async () => {
    await makeToken(ada, [TEAM_B]);
    const realDb = env.DB as any;
    let injected = false;
    env = {
      ...env,
      DB: {
        ...realDb,
        prepare: (sql: string) => realDb.prepare(sql),
        async batch(stmts: any[]) {
          if (!injected && stmts.some((s: any) => /UPDATE users SET token_hash/.test(s.sourceSql?.() ?? ""))) {
            injected = true;
            await run(
              `INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('late', 'late', 'h-late', ?, ?, ?)`,
              JSON.stringify([TEAM_C]), ada.userId, Date.now(),
            );
          }
          return realDb.batch(stmts);
        },
      },
    } as Env;
    const out = await jsonOf(await post("/team/members/token", OWNER, { id: ada.userId }));
    expect(out.exportTokensRevoked).toBe(2);
    expect(await rows(`SELECT id FROM export_tokens WHERE revoked_at IS NULL`)).toEqual([]);
    expect((await rows(`SELECT workspace_id FROM admin_events WHERE event = 'export_token_revoked' ORDER BY workspace_id`)).map(r => r.workspace_id)).toEqual([TEAM_B, TEAM_C]);
  });

  it("the list shows live tokens first and never drops one behind old revoked tokens", async () => {
    for (let i = 0; i < 150; i++) {
      await run(
        `INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, revoked_at) VALUES (?, 'old', ?, ?, ?, ?, ?)`,
        `old-${i}`, `h-${i}`, JSON.stringify([TEAM_B]), ada.userId, 1000 + i, 2000 + i,
      );
    }
    const live = await makeToken(ada, [TEAM_B], "the live one");
    await run(`UPDATE export_tokens SET created_at = 1 WHERE id = ?`, live.id);
    const tokens = (await jsonOf(await get("/export-tokens", ada.token))).tokens;
    expect(tokens[0].id).toBe(live.id);
    expect(tokens.filter((t: any) => !t.revokedAt)).toHaveLength(1);
    expect(tokens.length).toBeLessThan(151);
  });

  it("caps active tokens per creator at 20, inside the insert; revoking frees a slot", async () => {
    const made: string[] = [];
    for (let i = 0; i < 20; i++) made.push((await makeToken(ada, [TEAM_B], `t${i}`)).id);
    const refused = await post("/export-tokens", ada.token, { name: "one too many", teams: [TEAM_B] });
    expect(refused.status).toBe(400);
    expect((await jsonOf(refused)).error).toContain("20");
    expect(await rows(`SELECT id FROM export_tokens WHERE name = 'one too many'`)).toEqual([]);
    // Another admin is not affected.
    expect((await post("/export-tokens", bo.token, { name: "bo", teams: [roots.companyWorkspaceId] })).status).toBe(201);
    await post("/export-tokens/revoke", ada.token, { id: made[0] });
    expect((await post("/export-tokens", ada.token, { name: "fits now", teams: [TEAM_B] })).status).toBe(201);
  });
});
