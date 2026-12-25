/**
 * A default team per person (plan 03, Task 1): where the setting is stored,
 * how it reaches the Identity, and every way it can change or be cleared.
 *
 * The last describe covers where a shared memory is written (Task 2).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { addTeamMember, createMember, createTeam, removeMember, setMemberDefaultTeam, TeamAdminError } from "../../src/lib/team-admin";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { FOREIGN_TEAM_MESSAGE, TEAM_REQUIRED_MESSAGE } from "../../src/lib/scope";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "../../src/mcp/server";
import { mirrorWriteContext } from "../../src/integrations/mirror";
import type { Env } from "../../src/env";

const OWNER = "test-token";
const TEAM_B = "ws-team-b";
const TEAM_C = "ws-team-c";
const NOT_FOUND = "No team found with that ID";

let sqlite: SqliteD1;
let env: Env;
let pending: Promise<unknown>[] = [];
let roots: Awaited<ReturnType<typeof ensureTenantBootstrap>>;
let A: string;
let dana: { userId: string; token: string };

const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;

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

async function settle(): Promise<void> {
  while (pending.length) {
    const batch = pending;
    pending = [];
    await Promise.all(batch);
  }
}

/** The person's own view: GET /team/me's profile.defaultTeamId. */
async function defaultOf(token: string): Promise<unknown> {
  const body = await jsonOf(await call("GET", "/team/me", token));
  return body.profile.defaultTeamId;
}

const rawDefault = async (userId: string) =>
  (await env.DB.prepare(`SELECT default_team AS d FROM users WHERE id = ?`).bind(userId).first<{ d: string }>())?.d;

function makeTeamRow(id: string, name: string, offsetMs: number) {
  return sqlite.db
    .prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`)
    .bind(id, name, Date.now() + offsetMs).run();
}
/** Put a user on a team, bypassing the add path (so no automatic default). */
function join(userId: string, workspaceId: string) {
  return sqlite.db
    .prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, ?)`)
    .bind(userId, workspaceId, Date.now()).run();
}
function leave(userId: string, workspaceId: string) {
  return sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(userId, workspaceId).run();
}
async function newMember(name: string, role: "admin" | "member" = "member") {
  const made = await createMember(env, { name, role });
  return { userId: made.member.userId, token: made.token };
}

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  A = roots.companyWorkspaceId;
  dana = await newMember("Dana");
  await makeTeamRow(TEAM_B, "Platform", 1000);
  await makeTeamRow(TEAM_C, "Field", 2000);
});

afterEach(() => sqlite?.close());

describe("POST /team/me/default-team", () => {
  it("sets and clears the caller's default, and GET /team/me reports it", async () => {
    await join(dana.userId, TEAM_B);
    expect(await defaultOf(dana.token)).toBe("");

    const set = await call("POST", "/team/me/default-team", dana.token, { team: TEAM_B });
    expect(set.status).toBe(200);
    expect(await defaultOf(dana.token)).toBe(TEAM_B);

    const cleared = await call("POST", "/team/me/default-team", dana.token, { team: null });
    expect(cleared.status).toBe(200);
    expect(await defaultOf(dana.token)).toBe("");
  });

  it("refuses a team the caller is not on, and a personal workspace id", async () => {
    const other = await call("POST", "/team/me/default-team", dana.token, { team: TEAM_B });
    expect(other.status).toBe(400);
    expect((await jsonOf(other)).error).toBe(FOREIGN_TEAM_MESSAGE);

    const personal = (await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId;
    const res = await call("POST", "/team/me/default-team", dana.token, { team: personal });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe(FOREIGN_TEAM_MESSAGE);
    expect(await defaultOf(dana.token)).toBe("");
  });

  it("ignores an id in the body: the caller's own setting changes", async () => {
    await call("POST", "/team/me/default-team", dana.token, { id: roots.ownerUserId, team: A });
    expect(await defaultOf(dana.token)).toBe(A);
    expect(await defaultOf(OWNER)).toBe("");
  });

  it("rejects a body that is not a team id or null", async () => {
    for (const body of [{}, { team: "" }, { team: 5 }, { team: ["x"] }]) {
      const res = await call("POST", "/team/me/default-team", dana.token, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });
});

describe("POST /team/members/default-team", () => {
  beforeEach(async () => {
    await join(roots.ownerUserId, TEAM_B);
    await join(dana.userId, TEAM_B);
  });

  it("lets an admin set it when the admin and the person are both on the team", async () => {
    const res = await call("POST", "/team/members/default-team", OWNER, { id: dana.userId, team: TEAM_B });
    expect(res.status).toBe(200);
    expect(await defaultOf(dana.token)).toBe(TEAM_B);
  });

  it("answers 404 when the admin is not on the team", async () => {
    const gina = await newMember("Gina", "admin");
    const res = await call("POST", "/team/members/default-team", gina.token, { id: dana.userId, team: TEAM_B });
    expect(res.status).toBe(404);
    expect((await jsonOf(res)).error).toBe(NOT_FOUND);
    expect(await defaultOf(dana.token)).toBe("");
  });

  it("answers 404 when the person is not on the team", async () => {
    await leave(dana.userId, TEAM_B);
    const res = await call("POST", "/team/members/default-team", OWNER, { id: dana.userId, team: TEAM_B });
    expect(res.status).toBe(404);
    expect((await jsonOf(res)).error).toBe(NOT_FOUND);
    expect(await rawDefault(dana.userId)).toBe("");
  });

  it("is admin-only", async () => {
    const res = await call("POST", "/team/members/default-team", dana.token, { id: dana.userId, team: TEAM_B });
    expect(res.status).toBe(403);
  });

  it("lets an admin clear any default, and answers the same whatever it was", async () => {
    await join(dana.userId, TEAM_C);
    const gina = await newMember("Gina", "admin");
    await setMemberDefaultTeam(env, dana.userId, TEAM_C);
    // Gina is on neither TEAM_C nor TEAM_B: a clear needs only that she is an admin.
    const hidden = await call("POST", "/team/members/default-team", gina.token, { id: dana.userId, team: null });
    expect(hidden.status).toBe(200);
    expect(await rawDefault(dana.userId)).toBe("");
    const empty = await call("POST", "/team/members/default-team", gina.token, { id: dana.userId, team: null });
    expect(empty.status).toBe(200);
    expect(await jsonOf(empty)).toEqual(await jsonOf(hidden));
  });

  it("answers 404 to a clear of a person who does not exist", async () => {
    const res = await call("POST", "/team/members/default-team", OWNER, { id: "usr-nobody", team: null });
    expect(res.status).toBe(404);
  });

  it("rejects a missing id and a team that is neither a string nor null", async () => {
    expect((await call("POST", "/team/members/default-team", OWNER, { team: TEAM_B })).status).toBe(400);
    expect((await call("POST", "/team/members/default-team", OWNER, { id: dana.userId })).status).toBe(400);
    expect((await call("POST", "/team/members/default-team", OWNER, { id: dana.userId, team: 3 })).status).toBe(400);
  });
});

describe("setMemberDefaultTeam", () => {
  it("throws TeamAdminError when nothing was written, and clears with an empty string", async () => {
    await expect(setMemberDefaultTeam(env, dana.userId, TEAM_B)).rejects.toBeInstanceOf(TeamAdminError);
    await expect(setMemberDefaultTeam(env, "usr-nobody", "")).rejects.toBeInstanceOf(TeamAdminError);
    await setMemberDefaultTeam(env, dana.userId, A);
    expect(await rawDefault(dana.userId)).toBe(A);
    await setMemberDefaultTeam(env, dana.userId, "");
    expect(await rawDefault(dana.userId)).toBe("");
  });

  it("re-checks that the person is on the team inside the write", async () => {
    await join(dana.userId, TEAM_B);
    await leave(dana.userId, TEAM_B);
    await expect(setMemberDefaultTeam(env, dana.userId, TEAM_B)).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe("");
  });
});

describe("the admin checks inside the write", () => {
  // The route's own checks catch these first, so the write is called directly.
  let admin: { userId: string; token: string };
  beforeEach(async () => {
    admin = await newMember("Gina", "admin");
    await join(admin.userId, TEAM_B);
    await join(dana.userId, TEAM_B);
  });
  const dropAdmin = () => sqlite.db.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(admin.userId).run();
  const suspend = () => sqlite.db.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(admin.userId).run();

  it("sets for an admin who is on the team", async () => {
    await setMemberDefaultTeam(env, dana.userId, TEAM_B, admin.userId);
    expect(await rawDefault(dana.userId)).toBe(TEAM_B);
  });

  it("refuses a set by a demoted admin, a suspended admin, and an admin not on the team", async () => {
    await dropAdmin();
    await expect(setMemberDefaultTeam(env, dana.userId, TEAM_B, admin.userId)).rejects.toMatchObject({ status: 404 });
    await sqlite.db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).bind(admin.userId).run();
    await suspend();
    await expect(setMemberDefaultTeam(env, dana.userId, TEAM_B, admin.userId)).rejects.toMatchObject({ status: 404 });
    await sqlite.db.prepare(`UPDATE users SET suspended = 0 WHERE id = ?`).bind(admin.userId).run();
    await leave(admin.userId, TEAM_B);
    await expect(setMemberDefaultTeam(env, dana.userId, TEAM_B, admin.userId)).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe("");
  });

  it("refuses a clear by a demoted admin and by a suspended admin", async () => {
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    await dropAdmin();
    await expect(setMemberDefaultTeam(env, dana.userId, "", admin.userId)).rejects.toMatchObject({ status: 404 });
    await sqlite.db.prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).bind(admin.userId).run();
    await suspend();
    await expect(setMemberDefaultTeam(env, dana.userId, "", admin.userId)).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe(TEAM_B);
  });
});

describe("the bootstrap join", () => {
  /** A cold isolate: same database, a DB object the bootstrap memo has not seen. */
  async function coldStart() {
    const cold = makeTestEnv(undefined, { DB: new Proxy(sqlite.db, {}) as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await ensureTenantBootstrap(cold);
  }

  it("keeps the one team as the default when a replacement owner joins the company team", async () => {
    const gina = await newMember("Gina", "admin");
    await leave(gina.userId, A);
    await join(gina.userId, TEAM_B);
    await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(roots.ownerUserId).run(); // the owner cannot be removed
    await removeMember(env, gina.userId, roots.ownerUserId);
    await coldStart();
    expect((await resolveIdentityFromToken(gina.token, env))!.companyWorkspaceIds).toEqual([A, TEAM_B]);
    expect(await rawDefault(gina.userId)).toBe(TEAM_B);
  });

  it("leaves a cleared default cleared on every cold start", async () => {
    // On the company team only, then on two with the default cleared: neither changes.
    await coldStart();
    expect(await rawDefault(roots.ownerUserId)).toBe("");
    await join(roots.ownerUserId, TEAM_B);
    await coldStart();
    expect(await rawDefault(roots.ownerUserId)).toBe("");
  });
});

describe("the self route", () => {
  it("answers a clear whose account was removed mid-request with the error, not a server error", async () => {
    const db = env.DB as any;
    const original = db.prepare;
    db.prepare = (sql: string) => {
      const st = original.call(db, sql);
      if (!/^UPDATE users SET default_team = \?1/.test(sql)) return st;
      const wrap = (x: any): any => ({
        bind: (...a: unknown[]) => wrap(x.bind(...a)),
        sourceSql: () => x.sourceSql(),
        run: async () => {
          await sqlite.db.prepare(`UPDATE users SET removed_at = ? WHERE id = ?`).bind(Date.now(), dana.userId).run();
          return x.run();
        },
      });
      return wrap(st);
    };
    try {
      const res = await call("POST", "/team/me/default-team", dana.token, { team: null });
      expect(res.status).toBe(404);
      expect((await jsonOf(res)).error).toBe(`No member found with ID: ${dana.userId}`);
    } finally { db.prepare = original; }
  });
});

describe("what the identity carries", () => {
  it("is empty after the person is taken off that team, and survives losing another", async () => {
    await join(roots.ownerUserId, TEAM_B);
    await join(dana.userId, TEAM_B);
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    expect(await defaultOf(dana.token)).toBe(TEAM_B);

    const removed = await call("POST", "/team/workspaces/members/remove", OWNER, { team: TEAM_B, id: dana.userId });
    expect(removed.status).toBe(200);
    expect(await defaultOf(dana.token)).toBe("");
    expect(await rawDefault(dana.userId)).toBe("");

    await join(dana.userId, TEAM_B);
    await setMemberDefaultTeam(env, dana.userId, A);
    await call("POST", "/team/workspaces/members/remove", OWNER, { team: TEAM_B, id: dana.userId });
    expect(await defaultOf(dana.token)).toBe(A);
  });

  it("does not clear anything when the removal is refused", async () => {
    // Gina is the only admin on TEAM_B, so taking her off it is refused.
    const gina = await newMember("Gina", "admin");
    await join(gina.userId, TEAM_B);
    await setMemberDefaultTeam(env, gina.userId, TEAM_B);
    const res = await call("POST", "/team/workspaces/members/remove", gina.token, { team: TEAM_B, id: gina.userId });
    expect(res.status).toBe(400);
    expect(await rawDefault(gina.userId)).toBe(TEAM_B);
  });

  it("drops a stored value that is not one of the person's teams", async () => {
    await sqlite.db.prepare(`UPDATE users SET default_team = ? WHERE id = ?`).bind(TEAM_B, dana.userId).run();
    expect((await resolveIdentityFromToken(dana.token, env))!.defaultTeamId).toBe("");
    await join(dana.userId, TEAM_B);
    expect((await resolveIdentityFromToken(dana.token, env))!.defaultTeamId).toBe(TEAM_B);
  });
});

describe("joining another team", () => {
  beforeEach(async () => {
    await join(roots.ownerUserId, TEAM_B);
    await join(roots.ownerUserId, TEAM_C);
  });

  const add = (team: string, id: string) => call("POST", "/team/workspaces/members", OWNER, { team, id });

  it("leaves an existing default alone", async () => {
    await call("POST", "/team/me/default-team", dana.token, { team: A });
    expect((await add(TEAM_B, dana.userId)).status).toBe(200);
    expect(await defaultOf(dana.token)).toBe(A);
  });

  it("makes the first team the default when someone with none joins a second, by being added", async () => {
    expect(await defaultOf(dana.token)).toBe("");
    expect((await add(TEAM_B, dana.userId)).status).toBe(200);
    expect(await defaultOf(dana.token)).toBe(A);
    // A third team changes nothing: the person is no longer on exactly one.
    expect((await add(TEAM_C, dana.userId)).status).toBe(200);
    expect(await defaultOf(dana.token)).toBe(A);
  });

  it("makes the first team the default when an admin creates a second", async () => {
    const frank = await newMember("Frank", "admin");
    const res = await call("POST", "/team/workspaces", frank.token, { name: "Studio" });
    expect(res.status).toBe(201);
    expect(await defaultOf(frank.token)).toBe(A);
  });

  it("leaves a first team without a default", async () => {
    await leave(dana.userId, A);
    expect((await add(TEAM_B, dana.userId)).status).toBe(200);
    expect(await defaultOf(dana.token)).toBe("");
    expect((await resolveIdentityFromToken(dana.token, env))!.companyWorkspaceIds).toEqual([TEAM_B]);
  });

  it("leaves a brand new member without a default", async () => {
    const eve = await newMember("Eve");
    expect(await defaultOf(eve.token)).toBe("");
  });

  it("leaves a cleared default empty when the person joins a third team", async () => {
    await join(dana.userId, TEAM_B);
    await call("POST", "/team/me/default-team", dana.token, { team: TEAM_B });
    await call("POST", "/team/me/default-team", dana.token, { team: null });
    expect((await add(TEAM_C, dana.userId)).status).toBe(200);
    expect(await defaultOf(dana.token)).toBe("");
  });

  it("does nothing when someone already on both teams is added again", async () => {
    await join(dana.userId, TEAM_B);
    const again = await add(TEAM_B, dana.userId);
    expect((await jsonOf(again)).added).toBe(false);
    expect(await rawDefault(dana.userId)).toBe("");
    // Nor when a person on one team is added to that same team.
    const eve = await newMember("Eve");
    expect((await jsonOf(await add(A, eve.userId))).added).toBe(false);
    expect(await rawDefault(eve.userId)).toBe("");
  });

  it("leaves the default alone when the add is refused for the caller's role", async () => {
    // Gina is on TEAM_B but is a plain member there, so she cannot add anyone.
    const gina = await newMember("Gina");
    await join(gina.userId, TEAM_B);
    await expect(addTeamMember(env, TEAM_B, gina.userId, dana.userId)).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe("");
    expect((await resolveIdentityFromToken(dana.token, env))!.companyWorkspaceIds).toEqual([A]);
  });

  it("leaves the default alone when the caller is an admin who is not on the team", async () => {
    const hal = await newMember("Hal", "admin");
    await expect(addTeamMember(env, TEAM_B, hal.userId, dana.userId)).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe("");
  });

  it("does not touch a removed account", async () => {
    await sqlite.db.prepare(`UPDATE users SET removed_at = ? WHERE id = ?`).bind(Date.now(), dana.userId).run();
    await expect(addTeamMember(env, TEAM_B, roots.ownerUserId, dana.userId)).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe("");
  });

  it("does not set a default when creating the team is refused", async () => {
    // Dana is a plain member, so createTeam refuses and her one team stays unmarked.
    await expect(createTeam(env, dana.userId, "Nope")).rejects.toMatchObject({ status: 403 });
    expect(await rawDefault(dana.userId)).toBe("");
  });

});

describe("what other people's responses reveal", () => {
  it("keeps a person's default team out of GET /team/members", async () => {
    const gina = await newMember("Gina", "admin");
    await join(dana.userId, TEAM_B);
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    const body = await jsonOf(await call("GET", "/team/members", gina.token));
    const text = JSON.stringify(body);
    expect(text).not.toContain(TEAM_B);
    for (const m of body.members) expect(m).not.toHaveProperty("defaultTeamId");
  });
});

describe("audit", () => {
  const rows = async () =>
    (await env.DB.prepare(
      `SELECT actor_id, target_user_id, workspace_id, payload FROM admin_events
        WHERE event = 'member_default_team_set' ORDER BY created_at ASC, rowid ASC`,
    ).all<{ actor_id: string; target_user_id: string; workspace_id: string; payload: string }>()).results ?? [];

  it("records a set with the team and a clear with the team it was cleared from", async () => {
    await join(dana.userId, TEAM_B);
    await call("POST", "/team/me/default-team", dana.token, { team: TEAM_B });
    await call("POST", "/team/me/default-team", dana.token, { team: null });
    await settle();
    const r = await rows();
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ actor_id: dana.userId, target_user_id: dana.userId, workspace_id: TEAM_B });
    expect(JSON.parse(r[0].payload)).toMatchObject({ teamId: TEAM_B, self: true });
    expect(r[1].workspace_id).toBe(TEAM_B);
    expect(JSON.parse(r[1].payload)).toMatchObject({ cleared: true, self: true });
  });

  it("records an admin's change against the target person", async () => {
    await join(roots.ownerUserId, TEAM_B);
    await join(dana.userId, TEAM_B);
    await call("POST", "/team/members/default-team", OWNER, { id: dana.userId, team: TEAM_B });
    await call("POST", "/team/members/default-team", OWNER, { id: dana.userId, team: null });
    await settle();
    const r = await rows();
    expect(r.map((x) => [x.actor_id, x.target_user_id, x.workspace_id])).toEqual([
      [roots.ownerUserId, dana.userId, TEAM_B],
      [roots.ownerUserId, dana.userId, TEAM_B],
    ]);
  });

  it("hides the event from an admin who is not on that team", async () => {
    const gina = await newMember("Gina", "admin");
    await join(dana.userId, TEAM_B);
    await call("POST", "/team/me/default-team", dana.token, { team: TEAM_B });
    await settle();
    const seenByGina = await jsonOf(await call("GET", "/team/activity", gina.token));
    expect(seenByGina.events.map((e: any) => e.event)).not.toContain("member_default_team_set");
    expect(JSON.stringify(seenByGina)).not.toContain(TEAM_B);
    const seenByOwner = await jsonOf(await call("GET", "/team/activity", OWNER));
    expect(seenByOwner.events.map((e: any) => e.event)).toContain("member_default_team_set");
  });

  it("writes no row for a clear with nothing to clear, so an admin cannot tell a hidden default from none", async () => {
    const gina = await newMember("Gina", "admin");
    const erin = await newMember("Erin");
    await join(dana.userId, TEAM_C);
    await setMemberDefaultTeam(env, dana.userId, TEAM_C);
    const hidden = await call("POST", "/team/members/default-team", gina.token, { id: dana.userId, team: null });
    const none = await call("POST", "/team/members/default-team", gina.token, { id: erin.userId, team: null });
    expect(none.status).toBe(hidden.status);
    await settle();
    const feed = await jsonOf(await call("GET", "/team/activity", gina.token));
    expect(feed.events.map((e: any) => e.event)).not.toContain("member_default_team_set");
    // Only the clear that had something to clear leaves a row, filed under the hidden team.
    expect((await rows()).map((x) => x.workspace_id)).toEqual([TEAM_C]);
  });

  it("still records a clear on a team the admin is on, and a self clear with nothing set writes nothing", async () => {
    const gina = await newMember("Gina", "admin");
    await join(gina.userId, TEAM_B);
    await join(dana.userId, TEAM_B);
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    await call("POST", "/team/members/default-team", gina.token, { id: dana.userId, team: null });
    await call("POST", "/team/me/default-team", dana.token, { team: null });
    await settle();
    const feed = await jsonOf(await call("GET", "/team/activity", gina.token));
    expect(feed.events.filter((e: any) => e.event === "member_default_team_set")).toHaveLength(1);
    expect((await rows()).map((x) => x.workspace_id)).toEqual([TEAM_B]);
  });
});

describe("removing a member's account", () => {
  it("leaves the stored default alone rather than rewriting a removed row", async () => {
    await join(dana.userId, TEAM_B);
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    await removeMember(env, roots.ownerUserId, dana.userId);
    await expect(setMemberDefaultTeam(env, dana.userId, "")).rejects.toMatchObject({ status: 404 });
    expect(await rawDefault(dana.userId)).toBe(TEAM_B);
  });
});

// Task 2: where a shared memory goes.
describe("where a shared memory goes", () => {
  const wsOf = async (id: string) =>
    ((await env.DB.prepare(`SELECT workspace_id AS w FROM entries WHERE id = ?`).bind(id).first<{ w: string }>()) as { w: string }).w;
  const entryCount = async () =>
    ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM entries`).first<{ n: number }>()) as { n: number }).n;
  const eventCount = async (id: string) =>
    ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM entry_events WHERE entry_id = ?`).bind(id).first<{ n: number }>()) as { n: number }).n;
  const aiCalls = () => (env.AI.run as unknown as { mock: { calls: unknown[] } }).mock.calls.length;

  function seed(id: string, workspaceId: string, actorId: string) {
    const now = Date.now() - 3600_000;
    return sqlite.db.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
       VALUES (?, ?, '[]', 'test', ?, ?, '[]', ?, ?)`,
    ).bind(id, `Seeded note ${id}`, now, now, workspaceId, actorId).run();
  }

  async function mcpResult(token: string, name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
    const identity = (await resolveIdentityFromToken(token, env))!;
    const server = buildMcpServer(env, ctx, identity);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "default-team-write", version: "1.0.0" });
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const res = (await client.callTool({ name, arguments: args })) as any;
      return { isError: res.isError, text: res.content[0].text as string };
    } finally { await client.close(); }
  }
  const mcp = async (token: string, name: string, args: Record<string, unknown>) => (await mcpResult(token, name, args)).text;

  /** Dana on the company team and TEAM_B, joined directly, so she has no default. */
  async function danaOnTwoTeams() {
    await join(dana.userId, TEAM_B);
    await sqlite.db.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(dana.userId).run();
  }

  describe("someone on two teams with no default", () => {
    beforeEach(danaOnTwoTeams);

    it("refuses /capture with the message, before anything is written or embedded", async () => {
      const before = await entryCount();
      const ai = aiCalls();
      for (const body of [{ content: "Named company", workspace: "company" }, { content: "Share by default" }]) {
        const res = await call("POST", "/capture", dana.token, body);
        expect(res.status).toBe(400);
        expect((await jsonOf(res)).error).toBe(TEAM_REQUIRED_MESSAGE);
      }
      expect(await entryCount()).toBe(before);
      expect(aiCalls()).toBe(ai);
    });

    it("still saves a personal memory, and one that names a team", async () => {
      const mine = await jsonOf(await call("POST", "/capture", dana.token, { content: "Just mine", workspace: "personal" }));
      expect(await wsOf(mine.id)).toBe((await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId);
      const named = await jsonOf(await call("POST", "/capture", dana.token, { content: "For Platform", workspace: "company", team: TEAM_B }));
      expect(await wsOf(named.id)).toBe(TEAM_B);
    });

    it("refuses /share of a personal memory, moving nothing and writing no event", async () => {
      const personal = (await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId;
      await seed("mine", personal, dana.userId);
      const res = await call("POST", "/share", dana.token, { id: "mine", workspace: "company" });
      expect(res.status).toBe(400);
      expect((await jsonOf(res)).error).toBe(TEAM_REQUIRED_MESSAGE);
      expect(await wsOf("mine")).toBe(personal);
      expect(await eventCount("mine")).toBe(0);
    });

    it("leaves a memory already in one of their teams where it is, with no default", async () => {
      await seed("in-b", TEAM_B, dana.userId);
      const res = await call("POST", "/share", dana.token, { id: "in-b", workspace: "company" });
      expect(res.status).toBe(200);
      expect((await jsonOf(res)).status).toBe("no_change");
      expect(await wsOf("in-b")).toBe(TEAM_B);
    });

    it("reports remember and share as an error result carrying the message, with nothing added or moved", async () => {
      const personal = (await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId;
      await seed("mine", personal, dana.userId);
      const before = await entryCount();
      const ai = aiCalls();
      for (const [name, args] of [
        ["remember", { content: "Share this", workspace: "company" }],
        ["remember", { content: "Share by default too" }],
        ["share", { id: "mine", workspace: "company" }],
      ] as [string, Record<string, unknown>][]) {
        const res = await mcpResult(dana.token, name, args);
        expect(res.isError).toBe(true);
        expect(res.text).toContain(TEAM_REQUIRED_MESSAGE);
      }
      expect(await entryCount()).toBe(before);
      expect(await wsOf("mine")).toBe(personal);
      expect(aiCalls()).toBe(ai);
    });

    it("lets append and update through, which never choose a team", async () => {
      const personal = (await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId;
      const made = await jsonOf(await call("POST", "/capture", dana.token, { content: "Starting text", workspace: "personal" }));
      expect((await call("POST", "/append", dana.token, { id: made.id, addition: "More" })).status).toBe(200);
      expect((await call("POST", "/update", dana.token, { id: made.id, content: "Replaced text" })).status).toBe(200);
      expect(await wsOf(made.id)).toBe(personal);
    });

    it("refuses a new shared project with no team, and creates one that names a team", async () => {
      const refused = await call("POST", "/projects", dana.token, { id: "alpha", name: "Alpha", workspace: "company" });
      expect(refused.status).toBe(400);
      expect((await jsonOf(refused)).error).toBe(TEAM_REQUIRED_MESSAGE);
      expect((await call("POST", "/projects", dana.token, { id: "alpha", name: "Alpha", workspace: "company", team: TEAM_B })).status).toBe(201);
    });
  });

  describe("someone on two teams who has set a default", () => {
    beforeEach(async () => {
      await danaOnTwoTeams();
      await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    });

    it("sends /capture and /share to it and says which team, by id and name", async () => {
      const cap = await jsonOf(await call("POST", "/capture", dana.token, { content: "Goes to Platform", workspace: "company" }));
      expect(await wsOf(cap.id)).toBe(TEAM_B);
      expect(cap.team).toEqual({ id: TEAM_B, name: "Platform" });

      const personal = (await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId;
      await seed("mine", personal, dana.userId);
      const shared = await jsonOf(await call("POST", "/share", dana.token, { id: "mine", workspace: "company" }));
      expect(shared).toMatchObject({ status: "shared", workspaceId: TEAM_B, team: { id: TEAM_B, name: "Platform" } });
    });

    it("still lets a named team win, and reports that team", async () => {
      const cap = await jsonOf(await call("POST", "/capture", dana.token, { content: "Named wins", workspace: "company", team: A }));
      expect(await wsOf(cap.id)).toBe(A);
      expect(cap.team).toEqual({ id: A, name: "Company" });
    });

    it("names no team on a personal capture", async () => {
      const cap = await jsonOf(await call("POST", "/capture", dana.token, { content: "Private", workspace: "personal" }));
      expect(cap.team).toBeUndefined();
    });

    it("puts the team's name in the remember and share replies", async () => {
      const text = await mcp(dana.token, "remember", { content: "Remembered for Platform", workspace: "company" });
      expect(text).toContain("Platform");
      const stored = (await env.DB.prepare(`SELECT workspace_id AS w FROM entries WHERE content = ?`).bind("Remembered for Platform").first<{ w: string }>())!;
      expect(stored.w).toBe(TEAM_B);

      const personal = (await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId;
      await seed("mine", personal, dana.userId);
      expect(await mcp(dana.token, "share", { id: "mine", workspace: "company" })).toContain("Platform");
      expect(await wsOf("mine")).toBe(TEAM_B);
    });

    it("names the team in the reply for a memory held as too long", async () => {
      const text = await mcp(dana.token, "remember", { content: "lorem ipsum ".repeat(9000), workspace: "company" });
      expect(text).toContain("too long");
      expect(text).toContain("Platform");
    });

    it("saves even when the team's name cannot be looked up", async () => {
      const real = env.DB.prepare.bind(env.DB);
      (env.DB as any).prepare = (sql: string) => {
        if (/FROM workspaces w/.test(sql)) throw new Error("name lookup down");
        return real(sql);
      };
      const cap = await call("POST", "/capture", dana.token, { content: "Saved anyway", workspace: "company" });
      expect(cap.status).toBe(200);
      const body = await jsonOf(cap);
      expect(body.ok).toBe(true);
      expect(await wsOf(body.id)).toBe(TEAM_B);
      expect(body.team).toBeUndefined();
      expect(await mcp(dana.token, "remember", { content: "Saved anyway too", workspace: "company" })).toMatch(/^Stored\. ID: /);
    });

    it("keeps integrations on the owner's oldest team, with and without the owner's own default", async () => {
      await join(roots.ownerUserId, TEAM_B);
      const owner = { config: { mirrorWorkspace: "company" as const } };
      expect((await mirrorWriteContext(env, owner)).workspaceId).toBe(A);
      await setMemberDefaultTeam(env, roots.ownerUserId, TEAM_B);
      expect((await mirrorWriteContext(env, owner)).workspaceId).toBe(A);
    });
  });

  describe("an integration's move route", () => {
    async function connectNotion(itemMap: Record<string, { entryId: string; version: string }>) {
      await env.OAUTH_KV.put("integrations:notion", JSON.stringify({
        provider: "notion", authKind: "token", credentials: { token: "x" }, config: { mirrorWorkspace: "company" },
        status: "connected", workspaceName: "Acme", lastSyncedAt: Date.now(), lastSyncError: null, itemMap, createdAt: 0, updatedAt: 0,
      }));
    }

    it.each([false, true])("moves into the owner's oldest team, keeps a memory already in a team, own default set: %s", async (withDefault) => {
      await join(roots.ownerUserId, TEAM_B);
      if (withDefault) await setMemberDefaultTeam(env, roots.ownerUserId, TEAM_B);
      await seed("m-personal", roots.ownerPersonalWorkspaceId, roots.ownerUserId);
      await seed("m-in-b", TEAM_B, roots.ownerUserId);
      await connectNotion({ "page-1": { entryId: "m-personal", version: "v1" }, "page-2": { entryId: "m-in-b", version: "v1" } });
      const res = await call("POST", "/integrations/notion/move", OWNER, {});
      expect(res.status).toBe(200);
      expect(await jsonOf(res)).toMatchObject({ moved: 1, alreadyThere: 1 });
      await settle();
      expect(await wsOf("m-personal")).toBe(A);
      expect(await wsOf("m-in-b")).toBe(TEAM_B);
    });
  });

  describe("one team, or none", () => {
    it("pays no name lookup for someone on one team, and the team is the default without being set", async () => {
      await sqlite.db.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(dana.userId).run();
      const real = env.DB.prepare.bind(env.DB);
      let lookups = 0;
      (env.DB as any).prepare = (sql: string) => { if (/FROM workspaces w/.test(sql)) lookups++; return real(sql); };
      const cap = await jsonOf(await call("POST", "/capture", dana.token, { content: "One team note" }));
      expect(await wsOf(cap.id)).toBe(A);
      expect(cap.team).toBeUndefined();
      expect(lookups).toBe(0);
    });

    it("falls back to personal for someone on no team", async () => {
      await leave(dana.userId, A);
      const cap = await jsonOf(await call("POST", "/capture", dana.token, { content: "No team", workspace: "company" }));
      expect(await wsOf(cap.id)).toBe((await resolveIdentityFromToken(dana.token, env))!.personalWorkspaceId);
    });
  });

  describe("list_teams", () => {
    it("marks the default", async () => {
      await danaOnTwoTeams();
      await setMemberDefaultTeam(env, dana.userId, TEAM_B);
      const text = await mcp(dana.token, "list_teams", {});
      const lines = text.split("\n");
      expect(lines.find((l) => l.includes("Platform"))).toContain("default");
      expect(lines.find((l) => l.includes("Company"))).not.toContain("default");
    });

    it("marks nothing for several teams and no default, and says to name one", async () => {
      await danaOnTwoTeams();
      const text = await mcp(dana.token, "list_teams", {});
      expect(text).not.toContain("used when team is omitted");
      expect(text).toMatch(/no default locker/i);
      expect(text).toMatch(/name one/i);
    });

    it("marks the one team as today", async () => {
      const text = await mcp(dana.token, "list_teams", {});
      expect(text).toContain("used when team is omitted");
      expect(text).not.toMatch(/no default locker/i);
    });
  });
});

// Editing an existing shared project names no team on the dashboard, so it must not follow the default.
describe("editing an existing shared project", () => {
  const addProject = (workspaceId: string, id: string, name = id) =>
    sqlite.db.prepare(`INSERT INTO projects (id, workspace_id, name, created_at) VALUES (?, ?, ?, ?)`).bind(id, workspaceId, name, Date.now()).run();
  const nameIn = async (workspaceId: string, id: string) =>
    (await env.DB.prepare(`SELECT name FROM projects WHERE workspace_id = ? AND id = ?`).bind(workspaceId, id).first<{ name: string }>())?.name;
  const patch = (slug: string, query = "?workspace=company") =>
    call("PATCH", `/projects/${slug}${query}`, dana.token, { name: "Renamed" });

  beforeEach(async () => { await join(dana.userId, TEAM_B); });

  it("finds the project in its own team when the default is another team", async () => {
    await addProject(A, "alpha");
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    expect((await patch("alpha")).status).toBe(200);
    expect(await nameIn(A, "alpha")).toBe("Renamed");
  });

  it("finds it with no default set", async () => {
    await addProject(TEAM_B, "beta");
    expect((await patch("beta")).status).toBe(200);
    expect(await nameIn(TEAM_B, "beta")).toBe("Renamed");
  });

  it("refuses a slug that exists in two of their teams, and changes neither", async () => {
    await addProject(A, "gamma");
    await addProject(TEAM_B, "gamma");
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    const res = await patch("gamma");
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toMatch(/more than one workspace/);
    expect(await nameIn(A, "gamma")).toBe("gamma");
    expect(await nameIn(TEAM_B, "gamma")).toBe("gamma");
  });

  it("answers a project in a team they are not on exactly like a missing one", async () => {
    await addProject(TEAM_C, "secret");
    const hidden = await patch("secret");
    const missing = await patch("nothing-here");
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect((await jsonOf(hidden)).error).toBe((await jsonOf(missing)).error.replace("nothing-here", "secret"));
    expect(await nameIn(TEAM_C, "secret")).toBe("secret");
  });

  it("deletes the same way", async () => {
    await addProject(A, "delta");
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    expect((await call("DELETE", "/projects/delta?workspace=company", dana.token)).status).toBe(200);
    expect(await nameIn(A, "delta")).toBeUndefined();
  });

  it("still uses a named team", async () => {
    await addProject(A, "eps");
    await addProject(TEAM_B, "eps");
    expect((await patch("eps", `?workspace=company&team=${TEAM_B}`)).status).toBe(200);
    expect(await nameIn(TEAM_B, "eps")).toBe("Renamed");
    expect(await nameIn(A, "eps")).toBe("eps");
  });

  it("makes one extra lookup for someone on several teams and none for one team", async () => {
    await addProject(A, "solo");
    await addProject(TEAM_B, "duo");
    const real = env.DB.prepare.bind(env.DB);
    let queries = 0;
    (env.DB as any).prepare = (sql: string) => { if (/FROM projects WHERE workspace_id IN/.test(sql)) queries++; return real(sql); };
    expect((await patch("duo")).status).toBe(200);
    const onTwo = queries;
    await leave(dana.userId, TEAM_B);
    queries = 0;
    expect((await patch("solo")).status).toBe(200);
    expect(onTwo).toBe(queries + 1);
  });
});

describe("a dashboard note that names a team on Auto after the default became personal", () => {
  it("is answered 400 and saves nothing", async () => {
    await join(dana.userId, TEAM_B);
    const res = await call("POST", "/capture", dana.token, { content: "Auto into a team", team: TEAM_B, project: "trip" });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toMatch(/team is only valid when workspace is "company"/);
    await settle();
    const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM entries WHERE content = ?`).bind("Auto into a team").first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});
