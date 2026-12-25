/**
 * Creating an additional team: POST /team/workspaces.
 *
 * The 40-team limit lives inside the SQL writes, so these cases check the rows
 * (no orphan workspace after a refusal) and not just the status code.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV, makeVectorizeMock } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { resolveIdentityByUserId } from "../../src/lib/identity";
import { insertVersion } from "../helpers/as-of-fixtures";
import type { Env } from "../../src/env";

// Audit writes are fire-and-forget, so keep their promises to await before reading admin_events.
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<any>) => { pending.push(p); } } as ExecutionContext;
const flush = async () => { await Promise.all(pending.splice(0)); };
const ADMIN = "test-token";

let sqlite: SqliteD1;
let env: Env;
let roots: { companyWorkspaceId: string; ownerUserId: string };
let dana: { userId: string; personalWorkspaceId: string; token: string };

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

const jsonOf = (res: Response) => res.json() as Promise<any>;

async function workspaceCount(): Promise<number> {
  const row = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM workspaces`).first<{ n: number }>())!;
  return row.n;
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"],
    OAUTH_KV: makeMemoryKV(),
  });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  const created = await createMember(env, { name: "Dana" });
  dana = { userId: created.member.userId, personalWorkspaceId: created.member.personalWorkspaceId, token: created.token };
});

afterEach(() => sqlite?.close());

describe("POST /team/workspaces", () => {
  it("creates a team and joins the creator", async () => {
    const res = await call("POST", "/team/workspaces", ADMIN, { name: "  Platform " });
    expect(res.status).toBe(201);
    const body = await jsonOf(res);
    expect(body.team).toMatchObject({ name: "Platform", memberCount: 1 });

    await flush();
    const audit = await env.DB.prepare(
      `SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = 'team_created'`,
    ).all<{ actor_id: string; workspace_id: string; payload: string }>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results![0]).toMatchObject({ actor_id: roots.ownerUserId, workspace_id: body.team.id });
    expect(JSON.parse(audit.results![0].payload)).toEqual({ teamId: body.team.id, name: "Platform" });

    const list = await jsonOf(await call("GET", "/team/workspaces", ADMIN));
    expect(list.teams.map((t: any) => t.id)).toEqual([roots.companyWorkspaceId, body.team.id]);
  });

  it("refuses a member", async () => {
    const before = await workspaceCount();
    const res = await call("POST", "/team/workspaces", dana.token, { name: "Platform" });
    expect(res.status).toBe(403);
    expect(await workspaceCount()).toBe(before);
  });

  it("refuses an empty name and one of 61 characters", async () => {
    const before = await workspaceCount();
    for (const name of ["   ", "x".repeat(61)]) {
      const res = await call("POST", "/team/workspaces", ADMIN, { name });
      expect(res.status).toBe(400);
    }
    expect(await workspaceCount()).toBe(before);
  });

  it("answers 400 to a null body or a name that is not a string", async () => {
    const before = await workspaceCount();
    for (const body of [null, { name: 5 }, {}]) {
      const res = await call("POST", "/team/workspaces", ADMIN, body);
      expect(res.status).toBe(400);
      expect(await jsonOf(res)).toEqual({ ok: false, error: "Give the locker a name", code: "name_needed" });
    }
    expect(await workspaceCount()).toBe(before);
  });

  it("an admin suspended while the create is held creates no team and no membership", async () => {
    const b = await createMember(env, { name: "B", role: "admin" });
    const workspaces = await workspaceCount();
    const memberships = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM memberships`).first<{ n: number }>())!.n;
    const before = await memberships();
    // createTeam has no statement before its batch, so the batch itself is held.
    const db = env.DB as any;
    const original = db.batch;
    let arrive!: () => void; let release!: () => void;
    const arrived = new Promise<void>((r) => { arrive = r; });
    const open = new Promise<void>((r) => { release = r; });
    db.batch = async (...a: any[]) => {
      // Only the team insert: other batches (sign-in bookkeeping) must run first.
      if ((a[0] as any[]).some((s) => /INSERT INTO workspaces/.test(s.sourceSql?.() ?? ""))) { arrive(); await open; }
      return original.apply(db, a);
    };
    try {
      const inFlight = call("POST", "/team/workspaces", b.token, { name: "Late" });
      await arrived;
      await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(b.member.userId).run();
      release();
      const res = await inFlight;
      expect(res.status).toBe(403);
      expect(await jsonOf(res)).toEqual({ ok: false, error: "Forbidden" });
    } finally { db.batch = original; }
    expect(await workspaceCount()).toBe(workspaces);
    expect(await memberships()).toBe(before);
  });

  it("allows two teams with the same name", async () => {
    const a = await call("POST", "/team/workspaces", ADMIN, { name: "Platform" });
    const b = await call("POST", "/team/workspaces", ADMIN, { name: "Platform" });
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect((await jsonOf(a)).team.id).not.toBe((await jsonOf(b)).team.id);
  });

  it("refuses a 41st team for one person and leaves no orphan workspace", async () => {
    // The admin is already on the bootstrap team; 39 more makes 40.
    for (let i = 0; i < 39; i++) {
      const res = await call("POST", "/team/workspaces", ADMIN, { name: `Team ${i}` });
      expect(res.status).toBe(201);
    }
    const before = await workspaceCount();
    const res = await call("POST", "/team/workspaces", ADMIN, { name: "One too many" });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe("A person can be on at most 40 teams");
    expect(await workspaceCount()).toBe(before);
  });
});

const NO_TEAM = "No team found with that ID";

async function makeTeam(token: string, name = "Platform"): Promise<string> {
  const res = await call("POST", "/team/workspaces", token, { name });
  expect(res.status).toBe(201);
  return (await jsonOf(res)).team.id;
}
const add = (token: string, team: unknown, id: unknown) => call("POST", "/team/workspaces/members", token, { team, id });
const remove = (token: string, team: unknown, id: unknown) => call("POST", "/team/workspaces/members/remove", token, { team, id });

async function rows(userId: string, teamId: string): Promise<number> {
  const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM memberships WHERE user_id = ? AND workspace_id = ?`)
    .bind(userId, teamId).first<{ n: number }>();
  return r!.n;
}

/**
 * Hold every statement matching `pattern` just before it runs, until `release()`.
 * `arrived` resolves once `expected` of them are waiting. Patches env.DB.prepare in
 * place (the tenancy memo is keyed by the DB object); `restore()` undoes it.
 */
function gateMembershipWrites(pattern: RegExp, expected: number) {
  const db = env.DB as any;
  const original = db.prepare;
  let seen = 0;
  let release!: () => void;
  let arrive!: () => void;
  const open = new Promise<void>((r) => { release = r; });
  const arrived = new Promise<void>((r) => { arrive = r; });
  const wrap = (st: any): any => ({
    inner: st,
    bind: (...a: unknown[]) => wrap(st.bind(...a)),
    sourceSql: () => st.sourceSql(),
    run: async () => { if (++seen >= expected) arrive(); await open; return st.run(); },
    // Also holds a read, for writes that run inside a batch (a held batch would block every other statement).
    first: async (...a: unknown[]) => { if (++seen >= expected) arrive(); await open; return st.first(...a); },
  });
  db.prepare = (sql: string) => (pattern.test(sql) ? wrap(original(sql)) : original(sql));
  // A matching statement inside a batch (the add and remove writes pair a default-team
  // statement with the membership write) holds the whole batch BEFORE it starts, so it
  // blocks nothing else, and runs the real statements once released.
  const originalBatch = db.batch;
  db.batch = async (stmts: any[]) => {
    if (stmts.some((s) => s.inner)) { if (++seen >= expected) arrive(); await open; }
    return originalBatch.call(db, stmts.map((s) => s.inner ?? s));
  };
  return { arrived, release, restore: () => { db.prepare = original; db.batch = originalBatch; } };
}

function seedEntry(id: string, workspaceId: string, actorId: string) {
  const now = Date.now() - 3600_000;
  return sqlite.db
    .prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
       VALUES (?, 'shared note', '[]', 'test', ?, ?, '[]', ?, ?)`,
    )
    .bind(id, now, now, workspaceId, actorId)
    .run();
}

describe("adding people to a team", () => {
  it("adds a person, who can then read the team", async () => {
    const team = await makeTeam(ADMIN);
    await seedEntry("team-note", team, roots.ownerUserId);
    expect((await call("GET", "/entry?id=team-note", dana.token)).status).toBe(404);

    const res = await add(ADMIN, team, dana.userId);
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({ ok: true, added: true });
    expect((await call("GET", "/entry?id=team-note", dana.token)).status).toBe(200);

    await flush();
    const audit = await env.DB.prepare(
      `SELECT actor_id, target_user_id, workspace_id, payload FROM admin_events WHERE event = 'team_member_added'`,
    ).all<any>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results![0]).toMatchObject({ actor_id: roots.ownerUserId, target_user_id: dana.userId, workspace_id: team });
    expect(JSON.parse(audit.results![0].payload)).toEqual({ teamId: team });
  });

  it("adding twice is a no-op: added false, one row, one audit event", async () => {
    const team = await makeTeam(ADMIN);
    await add(ADMIN, team, dana.userId);
    const again = await add(ADMIN, team, dana.userId);
    expect(again.status).toBe(200);
    expect(await jsonOf(again)).toEqual({ ok: true, added: false });
    expect(await rows(dana.userId, team)).toBe(1);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_added'`).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("an admin not on the team, and an unknown team ID, get identical 404s", async () => {
    const team = await makeTeam(ADMIN);
    const other = await createMember(env, { name: "Other", role: "admin" });
    const notOn = await add(other.token, team, dana.userId);
    const unknown = await add(other.token, "ws-nope", dana.userId);
    expect(notOn.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await jsonOf(notOn)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    expect(await jsonOf(unknown)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    expect(await rows(dana.userId, team)).toBe(0);
  });

  it("refuses a member", async () => {
    const team = await makeTeam(ADMIN);
    // Not on this team, so it reads as unknown; on her own team she is told she may not.
    expect((await add(dana.token, team, dana.userId)).status).toBe(404);
    expect((await add(dana.token, roots.companyWorkspaceId, roots.ownerUserId)).status).toBe(403);
    expect(await rows(dana.userId, team)).toBe(0);
  });

  it("the owner can add nobody to a team they are not on; going in themselves is a join, which needs a sign-in (all-lockers.test.ts)", async () => {
    const other = await createMember(env, { name: "Other", role: "admin" });
    const team = await makeTeam(other.token);
    const someoneElse = await add(ADMIN, team, dana.userId);
    expect(someoneElse.status).toBe(404);
    expect(await jsonOf(someoneElse)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    expect(await rows(dana.userId, team)).toBe(0);
    for (const id of [team, dana.personalWorkspaceId, "ws-nope"]) {
      const res = await add(ADMIN, id, roots.ownerUserId);
      expect(res.status).toBe(403);
      expect(await jsonOf(res)).toMatchObject({ ok: false, code: "sign_in_first" });
      expect(await rows(roots.ownerUserId, id)).toBe(0);
    }
  });

  it("refuses an unknown or removed person, and a personal workspace ID as the team", async () => {
    const team = await makeTeam(ADMIN);
    const unknown = await add(ADMIN, team, "usr-nope");
    expect(unknown.status).toBe(404);
    expect((await jsonOf(unknown)).error).toBe("No member found with ID: usr-nope");

    await env.DB.prepare(`UPDATE users SET removed_at = ? WHERE id = ?`).bind(Date.now(), dana.userId).run();
    expect((await add(ADMIN, team, dana.userId)).status).toBe(404);
    expect(await rows(dana.userId, team)).toBe(0);

    const hal = await createMember(env, { name: "Hal" });
    expect((await add(ADMIN, dana.personalWorkspaceId, hal.member.userId)).status).toBe(404);
    expect(await rows(hal.member.userId, dana.personalWorkspaceId)).toBe(0);
  });

  it("refuses to add a suspended person", async () => {
    const team = await makeTeam(ADMIN);
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(dana.userId).run();
    expect((await add(ADMIN, team, dana.userId)).status).toBe(400);
    expect(await rows(dana.userId, team)).toBe(0);
  });

  it("refuses to add someone already on 40 teams, and writes no row", async () => {
    const team = await makeTeam(ADMIN);
    // Dana is on the bootstrap team; 39 more makes 40.
    for (let i = 0; i < 39; i++) {
      await env.DB.prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'T', ?)`).bind(`ws-fill-${i}`, Date.now()).run();
      await env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, ?)`).bind(dana.userId, `ws-fill-${i}`, Date.now()).run();
    }
    const res = await add(ADMIN, team, dana.userId);
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe("A person can be on at most 40 teams");
    expect(await rows(dana.userId, team)).toBe(0);
  });

  it("answers 400 for a missing or non-string team or id", async () => {
    const team = await makeTeam(ADMIN);
    for (const [t, i] of [[undefined, dana.userId], [team, undefined], [5, dana.userId], [team, ["x"]], [null, null]]) {
      expect((await add(ADMIN, t, i)).status).toBe(400);
      expect((await remove(ADMIN, t, i)).status).toBe(400);
    }
  });
});

describe("removing people from a team", () => {
  it("cuts access on the next request, by token and by user id", async () => {
    const team = await makeTeam(ADMIN);
    await add(ADMIN, team, dana.userId);
    await seedEntry("team-note", team, roots.ownerUserId);
    expect((await call("GET", "/entry?id=team-note", dana.token)).status).toBe(200);
    expect((await resolveIdentityByUserId(env, dana.userId))!.companyWorkspaceIds).toContain(team);

    const res = await remove(ADMIN, team, dana.userId);
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toEqual({ ok: true });
    expect((await call("GET", "/entry?id=team-note", dana.token)).status).toBe(404);
    expect((await resolveIdentityByUserId(env, dana.userId))!.companyWorkspaceIds).not.toContain(team);

    await flush();
    const audit = await env.DB.prepare(
      `SELECT target_user_id, workspace_id, payload FROM admin_events WHERE event = 'team_member_removed'`,
    ).all<any>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results![0]).toMatchObject({ target_user_id: dana.userId, workspace_id: team });
    expect(JSON.parse(audit.results![0].payload)).toEqual({ teamId: team });
  });

  it("leaves shared memories in place when their author leaves", async () => {
    const team = await makeTeam(ADMIN);
    await add(ADMIN, team, dana.userId);
    await seedEntry("danas-note", team, dana.userId);
    await remove(ADMIN, team, dana.userId);
    const row = await env.DB.prepare(`SELECT workspace_id, actor_id FROM entries WHERE id = 'danas-note'`).first<any>();
    expect(row).toEqual({ workspace_id: team, actor_id: dana.userId });
  });

  it("answers 404 for someone not on the team, with no audit event", async () => {
    const team = await makeTeam(ADMIN);
    const res = await remove(ADMIN, team, dana.userId);
    expect(res.status).toBe(404);
    expect((await jsonOf(res)).error).toBe(`No member found with ID: ${dana.userId}`);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_removed'`).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("an admin not on the team, and an unknown team ID, get identical 404s", async () => {
    const team = await makeTeam(ADMIN);
    await add(ADMIN, team, dana.userId);
    const other = await createMember(env, { name: "Other", role: "admin" });
    const notOn = await remove(other.token, team, dana.userId);
    const unknown = await remove(other.token, "ws-nope", dana.userId);
    expect(notOn.status).toBe(404);
    expect(await jsonOf(notOn)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    expect(await jsonOf(unknown)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    expect(await rows(dana.userId, team)).toBe(1);
  });

  it("refuses to remove the last active admin on the team", async () => {
    const team = await makeTeam(ADMIN);
    const res = await remove(ADMIN, team, roots.ownerUserId);
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe("A team needs at least one owner or admin");
    expect(await rows(roots.ownerUserId, team)).toBe(1);
  });

  it("lets an admin leave while another active admin remains", async () => {
    const team = await makeTeam(ADMIN);
    const other = await createMember(env, { name: "Other", role: "admin" });
    await add(ADMIN, team, other.member.userId);
    expect((await remove(ADMIN, team, roots.ownerUserId)).status).toBe(200);
    expect(await rows(roots.ownerUserId, team)).toBe(0);
  });

  it("does not count a suspended admin as the one who remains", async () => {
    const team = await makeTeam(ADMIN);
    const other = await createMember(env, { name: "Other", role: "admin" });
    await add(ADMIN, team, other.member.userId);
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(other.member.userId).run();
    expect((await remove(ADMIN, team, roots.ownerUserId)).status).toBe(400);
  });

  it("two admins removing each other at once, with both DELETEs held at a gate: exactly one succeeds and one admin remains", async () => {
    const team = await makeTeam(ADMIN);
    const b = await createMember(env, { name: "B", role: "admin" });
    const c = await createMember(env, { name: "C", role: "admin" });
    await add(ADMIN, team, b.member.userId);
    await add(ADMIN, team, c.member.userId);
    const gate = gateMembershipWrites(/^\s*DELETE FROM memberships/i, 2);
    try {
      const pa = remove(ADMIN, team, b.member.userId);
      const pb = remove(b.token, team, roots.ownerUserId);
      await gate.arrived;
      gate.release();
      const statuses = (await Promise.all([pa, pb])).map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    } finally { gate.restore(); }
    const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM memberships WHERE workspace_id = ?`).bind(team).first<{ n: number }>();
    expect(left!.n).toBe(2);
  });

  it("a removed admin's in-flight add cannot put them back", async () => {
    const team = await makeTeam(ADMIN);
    const b = await createMember(env, { name: "B", role: "admin" });
    await add(ADMIN, team, b.member.userId);
    const gate = gateMembershipWrites(/^\s*INSERT INTO memberships/i, 1);
    try {
      const inFlight = add(b.token, team, b.member.userId);
      await gate.arrived;
      expect((await remove(ADMIN, team, b.member.userId)).status).toBe(200);
      gate.release();
      const res = await inFlight;
      expect(res.status).toBe(404);
      expect(await jsonOf(res)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    } finally { gate.restore(); }
    expect(await rows(b.member.userId, team)).toBe(0);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_added' AND target_user_id = ?`).bind(b.member.userId).first<{ n: number }>();
    expect(n!.n).toBe(1); // only the original add
  });

  it("an admin suspended while their add is held cannot complete it", async () => {
    const team = await makeTeam(ADMIN);
    const b = await createMember(env, { name: "B", role: "admin" });
    await add(ADMIN, team, b.member.userId);
    const gate = gateMembershipWrites(/^\s*INSERT INTO memberships/i, 1);
    try {
      const inFlight = add(b.token, team, dana.userId);
      await gate.arrived;
      await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(b.member.userId).run();
      gate.release();
      const res = await inFlight;
      expect(res.status).toBe(404);
      expect(await jsonOf(res)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    } finally { gate.restore(); }
    expect(await rows(dana.userId, team)).toBe(0);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_added' AND target_user_id = ?`).bind(dana.userId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("an admin removed from the deployment while their removal is held cannot complete it", async () => {
    const team = await makeTeam(ADMIN);
    const b = await createMember(env, { name: "B", role: "admin" });
    await add(ADMIN, team, b.member.userId);
    await add(ADMIN, team, dana.userId);
    const gate = gateMembershipWrites(/^\s*DELETE FROM memberships/i, 1);
    try {
      const inFlight = remove(b.token, team, dana.userId);
      await gate.arrived;
      await env.DB.prepare(`UPDATE users SET removed_at = ? WHERE id = ?`).bind(Date.now(), b.member.userId).run();
      gate.release();
      const res = await inFlight;
      expect(res.status).toBe(404);
      expect(await jsonOf(res)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    } finally { gate.restore(); }
    expect(await rows(dana.userId, team)).toBe(1);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_removed'`).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("an admin can remove themselves while another admin remains", async () => {
    const team = await makeTeam(ADMIN);
    const b = await createMember(env, { name: "B", role: "admin" });
    await add(ADMIN, team, b.member.userId);
    expect((await remove(b.token, team, b.member.userId)).status).toBe(200);
    expect(await rows(b.member.userId, team)).toBe(0);
  });

  it("never removes the owner from the company team", async () => {
    const other = await createMember(env, { name: "Other", role: "admin" });
    const res = await remove(other.token, roots.companyWorkspaceId, roots.ownerUserId);
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe("The owner always belongs to the company team");
    expect(await rows(roots.ownerUserId, roots.companyWorkspaceId)).toBe(1);
  });
});

describe("choosing a team for a new member", () => {
  let made = 0;
  const create = (token: string, body: Record<string, unknown>) => call("POST", "/team/members", token, { email: `new-${++made}@example.com`, ...body });
  const userCount = async () =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>())!.n;
  const teamIdsOf = async (token: string) =>
    (await jsonOf(await call("GET", "/team/workspaces", token))).teams.map((t: any) => t.id);

  it("puts the new member on the named team only", async () => {
    const team = await makeTeam(ADMIN);
    const res = await create(ADMIN, { name: "Eli", team });
    expect(res.status).toBe(201);
    const body = await jsonOf(res);
    expect(body.member.teamIds).toEqual([team]);
    expect(await teamIdsOf(body.token)).toEqual([team]);

    await flush();
    const events = await env.DB.prepare(
      `SELECT event, workspace_id, payload FROM admin_events WHERE target_user_id = ? ORDER BY event`,
    ).bind(body.member.userId).all<{ event: string; workspace_id: string; payload: string }>();
    const byName = Object.fromEntries(events.results!.map((e) => [e.event, e]));
    expect(byName.team_member_added).toMatchObject({ workspace_id: team });
    expect(JSON.parse(byName.team_member_added.payload)).toEqual({ teamId: team });
    expect(JSON.parse(byName.member_created.payload)).toEqual({ role: "member", hasEmail: true });
  });

  it("without a team, joins the company team and records no team event", async () => {
    const res = await create(ADMIN, { name: "Eli" });
    expect(res.status).toBe(201);
    const body = await jsonOf(res);
    expect(body.member.teamIds).toEqual([roots.companyWorkspaceId]);
    expect(await teamIdsOf(body.token)).toEqual([roots.companyWorkspaceId]);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_added' AND target_user_id = ?`)
      .bind(body.member.userId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });

  it("refuses a team the admin is not on, creating nothing", async () => {
    const b = await createMember(env, { name: "B", role: "admin" });
    const theirs = await makeTeam(b.token, "Theirs");
    const users = await userCount();
    const workspaces = await workspaceCount();
    const res = await create(ADMIN, { name: "Eli", team: theirs });
    expect(res.status).toBe(404);
    expect(await jsonOf(res)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    expect(await userCount()).toBe(users);
    expect(await workspaceCount()).toBe(workspaces);
  });

  it("refuses a team that is present but not a non-empty string", async () => {
    const users = await userCount();
    for (const team of ["", "   ", 5, null, ["x"]]) {
      const res = await create(ADMIN, { name: "Eli", team });
      expect(res.status).toBe(400);
    }
    expect(await userCount()).toBe(users);
  });

  it("an admin removed from the team while the create is held cannot create the member", async () => {
    const team = await makeTeam(ADMIN);
    const b = await createMember(env, { name: "B", role: "admin" });
    await add(ADMIN, team, b.member.userId);
    const users = await userCount();
    const workspaces = await workspaceCount();
    const memberships = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM memberships`).first<{ n: number }>())!.n;
    const before = await memberships();
    // The email lookup runs just before the batch, so the caller goes stale after the route's own team check.
    const gate = gateMembershipWrites(/^\s*SELECT id FROM users WHERE lower\(email\)/i, 1);
    try {
      const inFlight = create(b.token, { name: "Eli", email: "eli@example.com", team });
      await gate.arrived;
      expect((await remove(ADMIN, team, b.member.userId)).status).toBe(200);
      gate.release();
      const res = await inFlight;
      expect(res.status).toBe(404);
      expect(await jsonOf(res)).toEqual({ ok: false, error: NO_TEAM, code: "locker_gone" });
    } finally { gate.restore(); }
    expect(await userCount()).toBe(users);
    expect(await workspaceCount()).toBe(workspaces);
    expect(await memberships()).toBe(before - 1); // only B's own removal
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'member_created' AND actor_id = ?`)
      .bind(b.member.userId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });
});

describe("GET /team/members teamIds", () => {
  it("lists only teams the caller is on, in the caller's order", async () => {
    const a = await makeTeam(ADMIN, "A");
    const b = await createMember(env, { name: "B", role: "admin" });
    const teamB = await makeTeam(b.token, "B-only");
    expect((await add(ADMIN, a, dana.userId)).status).toBe(200);
    expect((await add(b.token, teamB, dana.userId)).status).toBe(200);

    const forAdmin = await jsonOf(await call("GET", "/team/members", ADMIN));
    const danaForAdmin = forAdmin.members.find((m: any) => m.userId === dana.userId);
    // The caller's own order (creation time, which can tie within a millisecond), so read it back rather than assume it.
    const adminOrder = (await jsonOf(await call("GET", "/team/workspaces", ADMIN))).teams.map((t: any) => t.id);
    expect([...adminOrder].sort()).toEqual([roots.companyWorkspaceId, a].sort());
    expect(danaForAdmin.teamIds).toEqual(adminOrder);
    expect(forAdmin.members.find((m: any) => m.userId === roots.ownerUserId).teamIds).toEqual(adminOrder);

    const forB = await jsonOf(await call("GET", "/team/members", b.token));
    const bOrder = (await jsonOf(await call("GET", "/team/workspaces", b.token))).teams.map((t: any) => t.id);
    expect([...bOrder].sort()).toEqual([roots.companyWorkspaceId, teamB].sort());
    expect(forB.members.find((m: any) => m.userId === dana.userId).teamIds).toEqual(bOrder);
  });

  it("GET /team/roster gains no field", async () => {
    const body = await jsonOf(await call("GET", "/team/roster", ADMIN));
    for (const m of body.members) expect(Object.keys(m).sort()).toEqual(["name", "role", "userId"]);
  });
});

describe("creating a member with no team named", () => {
  let made = 0;
  const create = (token: string, body: Record<string, unknown>) => call("POST", "/team/members", token, { email: `new-${++made}@example.com`, ...body });
  const userCount = async () =>
    (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users`).first<{ n: number }>())!.n;

  async function adminOffCompanyTeam() {
    const b = await createMember(env, { name: "B", role: "admin" });
    const own = await makeTeam(b.token, "Own");
    await env.DB.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`)
      .bind(b.member.userId, roots.companyWorkspaceId).run();
    return { b, own };
  }

  it("an admin on one team, and not the company one, joins the person to it, recorded under that team", async () => {
    const { b, own } = await adminOffCompanyTeam();
    const res = await create(b.token, { name: "Eli" });
    expect(res.status).toBe(201);
    const { member } = await jsonOf(res);
    expect(member.teamIds).toEqual([own]);
    await flush();
    const row = await env.DB.prepare(`SELECT workspace_id, payload FROM admin_events WHERE event = 'team_member_added' AND target_user_id = ?`)
      .bind(member.userId).first<{ workspace_id: string; payload: string }>();
    expect([row!.workspace_id, JSON.parse(row!.payload)]).toEqual([own, { teamId: own }]);
  });

  it("refuses an admin on several teams but not the company one, creating nothing", async () => {
    const { b } = await adminOffCompanyTeam();
    await makeTeam(b.token, "Another");
    const users = await userCount();
    const res = await create(b.token, { name: "Eli" });
    expect(res.status).toBe(400);
    expect(await jsonOf(res)).toEqual({ ok: false, error: "You are not in the locker everyone shares. Name one you are in." });
    expect(await userCount()).toBe(users);
  });

  it("lets that admin create a member on their own team", async () => {
    const { b, own } = await adminOffCompanyTeam();
    const res = await create(b.token, { name: "Eli", team: own });
    expect(res.status).toBe(201);
    expect((await jsonOf(res)).member.teamIds).toEqual([own]);
  });

  it("an admin on the company team joins the person to it, with no team event", async () => {
    const res = await create(ADMIN, { name: "Eli" });
    expect(res.status).toBe(201);
    const body = await jsonOf(res);
    expect(body.member.teamIds).toEqual([roots.companyWorkspaceId]);
    await flush();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'team_member_added' AND target_user_id = ?`)
      .bind(body.member.userId).first<{ n: number }>();
    expect(n!.n).toBe(0);
  });
});

describe("a team's memories stay inside the team", () => {
  const MARK = "zq9-marker-4471";
  const HIST = "zq9-history-8832";
  let eve: { userId: string; token: string };

  const text = async (token: string, path: string) => (await call("GET", path, token)).text();

  beforeEach(async () => {
    // Every vector search finds both memories, so only the D1 scope can hide them.
    env = makeTestEnv(undefined, {
      DB: sqlite.db as unknown as Env["DB"],
      OAUTH_KV: makeMemoryKV(),
      VECTORIZE: makeVectorizeMock({
        query: vi.fn().mockResolvedValue({
          matches: ["mk-live", "mk-trash"].map((id) => ({ id, score: 0.9, metadata: { parentId: id } })),
        }),
      }),
    });
    const created = await createMember(env, { name: "Eve", role: "admin" });
    eve = { userId: created.member.userId, token: created.token };
    const made = await jsonOf(await call("POST", "/team/workspaces", eve.token, { name: `Team ${MARK}` }));
    const now = Date.now() - 3600_000;
    for (const [id, body] of [["mk-live", "budget"], ["mk-linked", "plan"], ["mk-trash", "trashed"]]) {
      await env.DB.prepare(
        `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
         VALUES (?, ?, '[]', 'test', ?, ?, '[]', ?, ?)`,
      ).bind(id, `${MARK} ${body}`, now, now, made.team.id, eve.userId).run();
    }
    // The graph only draws memories that are joined by an edge.
    await env.DB.prepare(
      `INSERT INTO edges (id, source_id, target_id, created_at, updated_at, workspace_id) VALUES ('mk-edge', 'mk-live', 'mk-linked', ?, ?, ?)`,
    ).bind(now, now, made.team.id).run();
    expect((await call("POST", "/forget", eve.token, { id: "mk-trash" })).status).toBe(200);
    // A prior version of mk-live, so the history surface has something to leak.
    insertVersion(sqlite, { entryId: "mk-live", seq: 1, content: `${HIST} earlier draft`, createdAt: now - 1000, workspaceId: made.team.id, actorId: eve.userId });
  });

  const SURFACES = [
    "/list?n=50", "/recall?query=budget", "/entry?id=mk-live", "/graph", "/export", "/team/roster", "/trash",
  ];

  it.each(SURFACES)("%s shows the team's marker to a person on the team", async (path) => {
    // The control: if this fails the request is wrong, and the next test would pass for nothing.
    expect(await text(eve.token, path)).toContain(MARK);
  });

  it.each(SURFACES)("%s shows the marker to nobody outside the team", async (path) => {
    expect(await text(dana.token, path)).not.toContain(MARK);
  });

  it.each(SURFACES)("%s shows the marker to an admin who is not on the team either", async (path) => {
    // Passes without a code change: admins read by the same scope as members.
    expect(await text(ADMIN, path)).not.toContain(MARK);
  });

  it("/entry history shows a person on the team an earlier version", async () => {
    // The control for the next test: the history read must actually carry the marker.
    expect(await text(eve.token, "/entry?id=mk-live")).toContain(HIST);
  });

  it("/entry history shows nobody outside the team an earlier version", async () => {
    expect(await text(dana.token, "/entry?id=mk-live")).not.toContain(HIST);
  });
});
