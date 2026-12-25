/** Team owners who are not deployment admins: what they can do on their team, and nothing beyond it. */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import {
  addTeamMember, createMember, removeTeamMember, renameTeamWorkspace, setShareMode, setTeamRole,
} from "../../src/lib/team-admin";
import { TEAM_RESTRICTED_MESSAGE } from "../../src/lib/team-policy";
import type { Env } from "../../src/env";

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
const flush = async () => { while (pending.length) await Promise.allSettled(pending.splice(0)); };
const ADMIN = "test-token";
const NO_TEAM = "No team found with that ID";
const LAST = "A team needs at least one owner or admin";

let sqlite: SqliteD1;
let env: Env;
let roots: { companyWorkspaceId: string; ownerUserId: string; ownerPersonalWorkspaceId: string };
/** Dana owns the team `team` and is a plain member of the company team. No deployment admin is on `team`. */
let dana: { id: string; token: string };
let eli: { id: string; token: string };
let team: string;

async function call(method: string, path: string, token: string, body?: unknown) {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  await flush();
  return { status: res.status, body: await res.json() as any };
}
const role = (token: string, id: string, r: unknown, t: unknown = team) => call("POST", "/team/workspaces/members/role", token, { team: t, id, role: r });
const mode = (token: string, m: unknown, t: unknown = team) => call("POST", "/team/workspaces/mode", token, { team: t, mode: m });
const add = (token: string, who: Record<string, unknown>, t = team) => call("POST", "/team/workspaces/members", token, { team: t, ...who });
const remove = (token: string, id: string, t = team) => call("POST", "/team/workspaces/members/remove", token, { team: t, id });
const rename = (token: string, name: string, t = team) => call("POST", "/team/workspaces/rename", token, { id: t, name });
const storedRole = async (id: string, t = team) =>
  (await env.DB.prepare(`SELECT role FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(id, t).first<{ role: string }>())?.role;
const events = async (event: string) =>
  (await env.DB.prepare(`SELECT actor_id, target_user_id, workspace_id, payload FROM admin_events WHERE event = ?`).bind(event).all<any>()).results!;

async function person(name: string, opts: { email?: string; role?: "admin" } = {}) {
  const made = await createMember(env, { name, ...opts });
  return { id: made.member.userId, token: made.token };
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  dana = await person("Dana");
  eli = await person("Eli", { email: "eli@example.com" });
  team = (await call("POST", "/team/workspaces", ADMIN, { name: "Platform" })).body.team.id;
  await add(ADMIN, { id: dana.id });
  expect((await role(ADMIN, dana.id, "owner")).status).toBe(200);
  expect((await remove(ADMIN, roots.ownerUserId)).status).toBe(200);
});
afterEach(async () => { await flush(); sqlite.close(); });

describe("a team owner who is not an admin", () => {
  it("sets a role and the mode, renames, adds and removes people on their team", async () => {
    expect((await add(dana.token, { id: eli.id })).body).toEqual({ ok: true, added: true });
    expect(await storedRole(eli.id)).toBe("member");
    expect((await role(dana.token, eli.id, "contributor")).status).toBe(200);
    expect(await storedRole(eli.id)).toBe("contributor");
    expect((await mode(dana.token, "restricted")).status).toBe(200);
    expect((await rename(dana.token, "Renamed")).body).toMatchObject({ ok: true, name: "Renamed" });
    expect((await remove(dana.token, eli.id)).status).toBe(200);
    expect(await storedRole(eli.id)).toBeUndefined();

    expect(await events("team_role_set")).toContainEqual({
      actor_id: dana.id, target_user_id: eli.id, workspace_id: team, payload: JSON.stringify({ teamId: team, role: "contributor" }),
    });
    expect(await events("team_mode_set")).toEqual([
      { actor_id: dana.id, target_user_id: "", workspace_id: team, payload: JSON.stringify({ teamId: team, mode: "restricted" }) },
    ]);
  });

  it("gets a 404 for another team, the same as for one that does not exist", async () => {
    const other = (await call("POST", "/team/workspaces", ADMIN, { name: "Private" })).body.team.id;
    for (const t of [other, "ws-nope", roots.ownerPersonalWorkspaceId]) {
      for (const res of [
        await role(dana.token, roots.ownerUserId, "member", t), await mode(dana.token, "restricted", t), await rename(dana.token, "X", t),
        await add(dana.token, { id: eli.id }, t), await add(dana.token, { email: "eli@example.com" }, t), await remove(dana.token, roots.ownerUserId, t),
      ]) expect(res).toEqual({ status: 404, body: { ok: false, error: NO_TEAM, code: "locker_gone" } });
    }
  });

  it("gets nothing outside the team", async () => {
    for (const [method, path, body] of [
      ["GET", "/team/members"], ["GET", "/team/activity"], ["POST", "/team/workspaces", { name: "Mine" }],
      ["POST", "/team/members", { name: "New", email: "new@x.test", team }], ["POST", "/team/members/token", { id: eli.id }],
      ["POST", "/team/members/suspend", { id: eli.id }], ["POST", "/team/members/remove", { id: eli.id }],
      ["POST", "/team/members/default-share", { id: eli.id, default: "company" }], ["POST", "/team/members/default-team", { id: eli.id, team }],
      ["POST", "/team/profile", { id: eli.id, name: "X" }], ["PATCH", "/config", {}],
    ] as [string, string, unknown?][]) expect((await call(method, path, dana.token, body)).status, path).toBe(403);
  });

  it("still cannot edit a teammate's memory", async () => {
    await add(dana.token, { id: eli.id });
    const id = (await call("POST", "/capture", eli.token, { content: "Eli's note", workspace: "company", team })).body.id;
    expect((await call("POST", "/update", dana.token, { id, content: "x" })).status).toBe(403);
  });
});

describe("everyone else", () => {
  it("an approver, contributor or member is refused every one of those", async () => {
    await add(dana.token, { id: eli.id });
    for (const r of ["approver", "contributor", "member"]) {
      await role(dana.token, eli.id, r);
      for (const res of [
        await role(eli.token, eli.id, "owner"), await mode(eli.token, "open"), await rename(eli.token, "X"),
        await add(eli.token, { id: roots.ownerUserId }), await add(eli.token, { email: "nobody@example.com" }), await remove(eli.token, dana.id),
      ]) expect(res).toEqual({ status: 403, body: { ok: false, error: "Only a team owner can do that", code: "locker_owner_only" } });
    }
    expect(await storedRole(eli.id)).toBe("member");
  });

  it("a deployment admin who is not on the team gets the 404", async () => {
    for (const res of [await role(ADMIN, dana.id, "member"), await mode(ADMIN, "restricted"), await rename(ADMIN, "X"), await add(ADMIN, { id: eli.id })]) {
      expect(res).toEqual({ status: 404, body: { ok: false, error: NO_TEAM, code: "locker_gone" } });
    }
  });

  it("a deployment admin on the team counts as its owner, whatever their stored role", async () => {
    const gina = await person("Gina", { role: "admin" });
    await add(dana.token, { id: gina.id });
    expect(await storedRole(gina.id)).toBe("member");
    expect((await mode(gina.token, "restricted")).status).toBe(200);
    expect((await role(gina.token, dana.id, "member")).status).toBe(200);
  });

  it("creating a team makes the creator its owner", async () => {
    const made = (await call("POST", "/team/workspaces", ADMIN, { name: "New" })).body.team.id;
    expect(await storedRole(roots.ownerUserId, made)).toBe("owner");
  });
});

describe("adding by email", () => {
  it("adds the person with exactly that address", async () => {
    expect((await add(dana.token, { email: " eli@example.com " })).body).toEqual({ ok: true, added: true, id: eli.id });
    expect((await add(dana.token, { email: "eli@example.com" })).body).toEqual({ ok: true, added: false, id: eli.id });
    expect(await storedRole(eli.id)).toBe("member");
    expect((await events("team_member_added")).at(-1)).toMatchObject({ target_user_id: eli.id, workspace_id: team });
  });

  it("answers 404 for an address nobody has, or that belonged to a removed person", async () => {
    const missing = { status: 404, body: { ok: false, error: "No member found with that email", code: "no_such_email" } };
    expect(await add(dana.token, { email: "nobody@example.com" })).toEqual(missing);
    expect(await add(dana.token, { email: "eli" })).toEqual(missing);
    await env.DB.prepare(`UPDATE users SET removed_at = 1 WHERE id = ?`).bind(eli.id).run();
    expect(await add(dana.token, { email: "eli@example.com" })).toEqual(missing);
  });

  it("needs exactly one of id and email", async () => {
    for (const who of [{}, { id: eli.id, email: "eli@example.com" }, { email: 5 }]) expect((await add(dana.token, who)).status).toBe(400);
    expect((await call("POST", "/team/workspaces/members/remove", dana.token, { team, email: "eli@example.com" })).status).toBe(400);
  });
});

describe("adding a suspended person", () => {
  beforeEach(() => env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(eli.id).run());

  it("reads as unknown to an owner who is not an admin, by id and by email", async () => {
    expect(await add(dana.token, { id: eli.id })).toEqual({ status: 404, body: { ok: false, error: `No member found with ID: ${eli.id}`, code: "person_gone" } });
    expect(await add(dana.token, { email: "eli@example.com" })).toEqual(await add(dana.token, { email: "nobody@example.com" }));
    expect(await storedRole(eli.id)).toBeUndefined();
  });

  it("tells an admin why", async () => {
    for (const who of [{ id: eli.id }, { email: "eli@example.com" }]) {
      const res = await add(ADMIN, who, (await call("POST", "/team/workspaces", ADMIN, { name: "T" })).body.team.id);
      expect(res).toEqual({ status: 400, body: { ok: false, error: "That person is suspended. Restore their account before adding them to a team.", code: "person_suspended" } });
    }
  });
});

it("/health tells an admin from everybody else, also from the owner of a team", async () => {
  const admin = async (token: string) => (await call("GET", "/health", token)).body.admin;
  expect([await admin(ADMIN), await admin(dana.token)]).toEqual([true, false]);
});

describe("leaving a team", () => {
  const leave = (who: { id: string; token: string }, t = team) => remove(who.token, who.id, t);

  it("anyone can take themselves off a team, and only themselves", async () => {
    await add(dana.token, { id: eli.id });
    await call("POST", "/team/me/default-team", eli.token, { team });
    expect((await remove(eli.token, dana.id)).status).toBe(403);
    expect((await leave(eli)).status).toBe(200);
    expect(await storedRole(eli.id)).toBeUndefined();
    expect((await env.DB.prepare(`SELECT default_team AS d FROM users WHERE id = ?`).bind(eli.id).first<{ d: string }>())!.d).toBe("");
    expect((await events("team_member_removed")).at(-1)).toMatchObject({ actor_id: eli.id, target_user_id: eli.id, workspace_id: team });
    expect(await leave(eli)).toEqual({ status: 404, body: { ok: false, error: NO_TEAM, code: "locker_gone" } });
  });

  it("but not the company team", async () => {
    expect(await leave(eli, roots.companyWorkspaceId)).toEqual({ status: 400, body: { ok: false, error: "You cannot leave the company team. Ask an admin.", code: "company_locker_stays" } });
    await expect(removeTeamMember(env, roots.companyWorkspaceId, eli.id, eli.id, roots)).rejects.toMatchObject({ status: 404 });
    expect(await storedRole(eli.id, roots.companyWorkspaceId)).toBe("member");
  });

  it("and the last owner still cannot", async () => {
    await add(dana.token, { id: eli.id });
    expect((await leave(dana)).body.error).toBe(LAST);
  });
});

describe("being added by an owner who is not an admin", () => {
  const share = async (id: string) => (await env.DB.prepare(`SELECT default_share AS s FROM users WHERE id = ?`).bind(id).first<{ s: string }>())!.s;
  const offEveryTeam = () => env.DB.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(eli.id, roots.companyWorkspaceId).run();

  it("someone on no team starts saving to personal, whatever they or the brain had set", async () => {
    await offEveryTeam();
    await env.DB.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(eli.id).run();
    await add(dana.token, { email: "eli@example.com" });
    expect(await share(eli.id)).toBe("personal");
    const saved = await call("POST", "/capture", eli.token, { content: "A private thought" });
    expect((await env.DB.prepare(`SELECT workspace_id AS w FROM entries WHERE id = ?`).bind(saved.body.id).first<{ w: string }>())!.w).not.toBe(team);
    expect(JSON.parse((await events("team_member_added")).at(-1).payload)).toEqual({ teamId: team, defaultShare: "personal" });
  });

  it("changes nothing for someone already on a team, for an admin's add, or when the add is refused", async () => {
    await env.DB.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(eli.id).run();
    await add(dana.token, { id: eli.id });
    expect(await share(eli.id)).toBe("company");
    expect(JSON.parse((await events("team_member_added")).at(-1).payload)).toEqual({ teamId: team });

    await remove(dana.token, eli.id);
    await offEveryTeam();
    await expect(addTeamMember(env, team, roots.ownerUserId, eli.id)).rejects.toMatchObject({ status: 404 });
    expect(await share(eli.id)).toBe("company");
    await add(ADMIN, { id: eli.id }, roots.companyWorkspaceId);
    expect(await share(eli.id)).toBe("company");
  });
});

describe("saves after someone comes off a team", () => {
  let other: string;
  const settings = async () => (await env.DB.prepare(`SELECT default_share AS share, default_team AS team FROM users WHERE id = ?`).bind(eli.id).first<{ share: string; team: string }>())!;
  const lastRemoval = async () => JSON.parse((await events("team_member_removed")).at(-1).payload);
  const setDefault = (t: string) => env.DB.prepare(`UPDATE users SET default_team = ?, default_share = 'company' WHERE id = ?`).bind(t, eli.id).run();

  // Eli shares by default, and is on Dana's team and one more.
  beforeEach(async () => {
    other = (await call("POST", "/team/workspaces", ADMIN, { name: "Other" })).body.team.id;
    await add(ADMIN, { id: eli.id }, other);
    await env.DB.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(eli.id, roots.companyWorkspaceId).run();
    await add(dana.token, { id: eli.id });
  });

  for (const [how, off] of [
    ["leaving", () => remove(eli.token, eli.id, other)], ["being removed", () => remove(ADMIN, eli.id, other)],
  ] as const) {
    for (const [was, chosen] of [["the team they came off", () => other], ["cleared", () => ""]] as const) {
      it(`${how} never sends them to the one team left, when the default was ${was}`, async () => {
        await setDefault(chosen());
        expect((await off()).status).toBe(200);
        expect(await settings()).toEqual({ share: "personal", team: "" });
        expect(await lastRemoval()).toEqual({ teamId: other, defaultShare: "personal" });
        const saved = await call("POST", "/capture", eli.token, { content: "A private thought" });
        expect((await env.DB.prepare(`SELECT workspace_id AS w FROM entries WHERE id = ?`).bind(saved.body.id).first<{ w: string }>())!.w).not.toBe(team);
      });
    }

    it(`${how} changes nothing when the team left is the one they chose`, async () => {
      await setDefault(team);
      expect((await off()).status).toBe(200);
      expect(await settings()).toEqual({ share: "company", team });
      expect(await lastRemoval()).toEqual({ teamId: other });
    });

    it(`${how} changes nothing when two teams are left, since an unnamed save is refused there`, async () => {
      await add(ADMIN, { id: eli.id }, roots.companyWorkspaceId);
      await setDefault("");
      expect((await off()).status).toBe(200);
      expect((await settings()).share).toBe("company");
      expect(await lastRemoval()).toEqual({ teamId: other });
    });
  }

  it("a refused removal changes nothing", async () => {
    await setDefault(other);
    await expect(removeTeamMember(env, other, dana.id, eli.id, roots)).rejects.toMatchObject({ status: 404 });
    await role(ADMIN, eli.id, "owner", other);
    await remove(ADMIN, roots.ownerUserId, other);
    expect((await remove(eli.token, eli.id, other)).body.error).toBe(LAST);
    expect(await settings()).toEqual({ share: "company", team: other });
  });
});

describe("the last owner", () => {
  it("cannot step down or leave with no deployment admin on the team", async () => {
    await add(dana.token, { id: eli.id });
    for (const res of [await role(dana.token, dana.id, "approver"), await remove(dana.token, dana.id)]) {
      expect(res).toEqual({ status: 400, body: { ok: false, error: LAST, code: "last_locker_owner" } });
    }
    expect(await storedRole(dana.id)).toBe("owner");
  });

  it("can step down once someone else owns the team", async () => {
    await add(dana.token, { id: eli.id });
    await role(dana.token, eli.id, "owner");
    expect((await role(dana.token, dana.id, "member")).status).toBe(200);
    expect((await role(eli.token, eli.id, "member")).body.error).toBe(LAST);
  });

  it("can step down or leave when a deployment admin is on the team", async () => {
    const gina = await person("Gina", { role: "admin" });
    await add(dana.token, { id: gina.id });
    expect((await role(dana.token, dana.id, "member")).status).toBe(200);
    expect((await role(gina.token, dana.id, "owner")).status).toBe(200);
    expect((await remove(dana.token, dana.id)).status).toBe(200);
  });

  it("does not count a suspended owner or admin as the one who remains", async () => {
    await add(dana.token, { id: eli.id });
    await role(dana.token, eli.id, "owner");
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(eli.id).run();
    expect((await role(dana.token, dana.id, "member")).body.error).toBe(LAST);
    expect((await remove(dana.token, dana.id)).body.error).toBe(LAST);
    // The suspended owner is not the last one, so they can be demoted and removed.
    expect((await role(dana.token, eli.id, "member")).status).toBe(200);
    expect((await remove(dana.token, eli.id)).status).toBe(200);
  });
});

describe("roles and modes", () => {
  it("a role change applies on the person's next request", async () => {
    await add(dana.token, { id: eli.id });
    await mode(dana.token, "restricted");
    const save = () => call("POST", "/capture", eli.token, { content: `Note ${Math.random()}`, workspace: "company", team });
    expect(await save()).toMatchObject({ status: 403, body: { error: TEAM_RESTRICTED_MESSAGE } });
    await role(dana.token, eli.id, "contributor");
    expect((await save()).status).toBe(200);
    await role(dana.token, eli.id, "member");
    expect((await save()).status).toBe(403);
    await mode(dana.token, "open");
    expect((await save()).status).toBe(200);
  });

  it("approval needs single sign-on or tokens that may approve, and a refusal changes nothing", async () => {
    await mode(dana.token, "restricted");
    expect(await mode(dana.token, "approval")).toMatchObject({ status: 400, body: { ok: false, error: expect.stringContaining("single sign-on") } });
    expect((await env.DB.prepare(`SELECT share_mode AS m FROM workspaces WHERE id = ?`).bind(team).first<{ m: string }>())!.m).toBe("restricted");
  });

  it("refuses an unknown role, mode, person or body", async () => {
    for (const r of ["admin", "", undefined, 5, "Owner"]) expect((await role(dana.token, dana.id, r)).status).toBe(400);
    for (const m of ["closed", "", undefined, 5]) expect((await mode(dana.token, m)).status).toBe(400);
    expect((await role(dana.token, dana.id, "owner", 5)).status).toBe(400);
    expect((await call("POST", "/team/workspaces/mode", dana.token, null)).status).toBe(400);
    expect((await call("POST", "/team/workspaces/members/role", dana.token, null)).status).toBe(400);
    expect(await role(dana.token, eli.id, "contributor")).toEqual({ status: 404, body: { ok: false, error: `No member found with ID: ${eli.id}`, code: "person_gone" } });
  });

  it("the writes re-check the caller themselves, not only the route", async () => {
    await add(dana.token, { id: eli.id });
    const no = { status: 404, message: NO_TEAM };
    for (const actor of [eli.id, roots.ownerUserId]) {
      await expect(setTeamRole(env, team, eli.id, "owner", actor)).rejects.toMatchObject(no);
      await expect(setShareMode(env, team, "restricted", actor)).rejects.toMatchObject(no);
      await expect(renameTeamWorkspace(env, team, "X", actor)).rejects.toMatchObject(no);
      await expect(addTeamMember(env, team, actor, roots.ownerUserId === actor ? eli.id : roots.ownerUserId)).rejects.toMatchObject(no);
      await expect(removeTeamMember(env, team, actor, dana.id, roots)).rejects.toMatchObject(no);
    }
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(dana.id).run();
    await expect(setShareMode(env, team, "restricted", dana.id)).rejects.toMatchObject(no);
    expect(await storedRole(eli.id)).toBe("member");
  });
});

describe("GET /team/workspaces", () => {
  it("gives everyone their own role and each team's mode", async () => {
    await mode(dana.token, "restricted");
    expect((await call("GET", "/team/workspaces", dana.token)).body.teams).toEqual([
      { id: roots.companyWorkspaceId, name: "Company", memberCount: 3, role: "member", mode: "open", root: true },
      { id: team, name: "Platform", memberCount: 1, role: "owner", mode: "restricted", root: false },
    ]);
    expect((await call("GET", "/team/workspaces", ADMIN)).body.teams[0].role).toBe("owner");
  });

  it("?people=1 lists people with roles, only on teams the caller manages, and never an email", async () => {
    await add(dana.token, { id: eli.id });
    await role(dana.token, eli.id, "contributor");
    const gina = await person("Gina", { role: "admin" });
    await add(dana.token, { id: gina.id });
    const res = await call("GET", "/team/workspaces?people=1", dana.token);
    const [company, mine] = res.body.teams;
    expect(company).not.toHaveProperty("people");
    expect(mine.people).toEqual([
      { userId: dana.id, name: "Dana", role: "owner", admin: false },
      { userId: eli.id, name: "Eli", role: "contributor", admin: false },
      { userId: gina.id, name: "Gina", role: "owner", admin: true },
    ]);
    expect(JSON.stringify(res.body)).not.toContain("@");
    expect((await call("GET", "/team/workspaces?people=1", eli.token)).body.teams.every((t: any) => !("people" in t))).toBe(true);
  });
});
