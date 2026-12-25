/** Who may write to a team: every cell of the role/mode table and of the action table. */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  assertTeamWrite, teamWriteDecision, TEAM_RESTRICTED_MESSAGE,
  type ShareMode, type TeamAction, type TeamRole,
} from "../../src/lib/team-policy";
import { ScopeWriteError } from "../../src/lib/scope";
import { resolveIdentityByUserId, resolveIdentityFromToken } from "../../src/lib/identity";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { makeIdentity } from "../helpers/make-identity";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import type { Env } from "../../src/env";

const TEAM = "ws-team";
const on = (role: TeamRole, mode: ShareMode, deployment: "admin" | "member" = "member") =>
  makeIdentity({ role: deployment, companyWorkspaceIds: [TEAM], teams: [{ id: TEAM, role, mode }] });
const ADDING: TeamAction[] = ["create", "move_in", "restore", "edit", "status", "undo", "link"];
const ALWAYS: TeamAction[] = ["move_out", "delete"];
const kind = (role: TeamRole, mode: ShareMode, action: TeamAction, deployment?: "admin") =>
  teamWriteDecision(on(role, mode, deployment), TEAM, action).kind;

describe("teamWriteDecision", () => {
  const table: [TeamRole, ShareMode, "allow" | "deny" | "approval"][] = [
    ["member", "open", "allow"], ["member", "restricted", "deny"], ["member", "approval", "approval"],
    ["contributor", "open", "allow"], ["contributor", "restricted", "allow"], ["contributor", "approval", "approval"],
    ["approver", "open", "allow"], ["approver", "restricted", "allow"], ["approver", "approval", "allow"],
    ["owner", "open", "allow"], ["owner", "restricted", "allow"], ["owner", "approval", "allow"],
  ];
  it.each(table)("%s on a team in mode %s: adding is %s", (role, mode, expected) => {
    for (const action of ADDING) expect(`${action}: ${kind(role, mode, action)}`).toBe(`${action}: ${expected}`);
  });

  it.each(table)("%s on a team in mode %s can always delete and take back", (role, mode) => {
    for (const action of ALWAYS) expect(kind(role, mode, action)).toBe("allow");
  });

  it("carries the message a person reads", () => {
    expect(teamWriteDecision(on("member", "restricted"), TEAM, "edit"))
      .toEqual({ kind: "deny", message: "This locker limits who can add to it. Ask one of its owners." });
  });

  it("a deployment admin on the team acts as its owner", () => {
    for (const mode of ["restricted", "approval"] as const) expect(kind("member", mode, "create", "admin")).toBe("allow");
  });

  it("always allows a personal workspace", () => {
    const identity = on("member", "restricted");
    for (const action of [...ADDING, ...ALWAYS]) {
      expect(teamWriteDecision(identity, identity.personalWorkspaceId, action).kind).toBe("allow");
    }
  });

  it("decides each team by its own role and mode", () => {
    const identity = makeIdentity({
      companyWorkspaceIds: ["a", "b"],
      teams: [{ id: "a", role: "contributor", mode: "restricted" }, { id: "b", role: "member", mode: "restricted" }],
    });
    expect(teamWriteDecision(identity, "a", "create").kind).toBe("allow");
    expect(teamWriteDecision(identity, "b", "create").kind).toBe("deny");
  });

  it("refuses a team the identity lists without a role", () => {
    expect(teamWriteDecision(makeIdentity({ companyWorkspaceIds: [TEAM], teams: [] }), TEAM, "create").kind).toBe("deny");
  });
});

describe("assertTeamWrite", () => {
  const thrown = (fn: () => void) => { try { fn(); } catch (e) { return e as ScopeWriteError; } return null; };

  it("throws a 403 ScopeWriteError on a deny and on an approval, and nothing on an allow", () => {
    const deny = thrown(() => assertTeamWrite(on("member", "restricted"), TEAM, "create"));
    expect(deny).toBeInstanceOf(ScopeWriteError);
    expect(deny).toMatchObject({ status: 403, message: TEAM_RESTRICTED_MESSAGE });
    expect(thrown(() => assertTeamWrite(on("member", "approval"), TEAM, "create"))).toMatchObject({ status: 403 });
    expect(thrown(() => assertTeamWrite(on("member", "open"), TEAM, "create"))).toBeNull();
    expect(thrown(() => assertTeamWrite(undefined, TEAM, "create"))).toBeNull();
  });

  it("says when a default chose the team", () => {
    const e = thrown(() => assertTeamWrite(on("member", "restricted"), TEAM, "create", true));
    expect(e!.message).toContain(TEAM_RESTRICTED_MESSAGE);
    expect(e!.message).toContain("your default");
    expect(e!.message).toContain("Nothing was saved");
  });
});

describe("the identity carries role and mode", () => {
  let d1: SqliteD1;
  let env: Env;
  let dana: { userId: string; token: string };
  let company: string;

  beforeEach(async () => {
    resetDatabaseInit();
    d1 = makeSqliteD1();
    env = makeTestEnv(undefined, { DB: d1.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await initializeDatabase(env);
    company = (await ensureTenantBootstrap(env)).companyWorkspaceId;
    const made = await createMember(env, { name: "Dana" });
    dana = { userId: made.member.userId, token: made.token };
  });
  afterEach(() => d1.close());

  const both = async () => {
    const byToken = (await resolveIdentityFromToken(dana.token, env))!;
    expect(await resolveIdentityByUserId(env, dana.userId)).toEqual({ ...byToken, auth: { via: "grant" } });
    return byToken;
  };

  it("existing rows read as member and open, by token and by user id", async () => {
    expect((await both()).teams).toEqual([{ id: company, role: "member", mode: "open" }]);
  });

  it("keeps the order of companyWorkspaceIds and each team's own values", async () => {
    await env.DB.prepare(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES ('ws-old', 'company', 'Old', 1, 'restricted')`).run();
    await env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, 'ws-old', 1, 'approver')`).bind(dana.userId).run();
    const identity = await both();
    expect(identity.companyWorkspaceIds).toEqual(["ws-old", company]);
    expect(identity.teams).toEqual([
      { id: "ws-old", role: "approver", mode: "restricted" }, { id: company, role: "member", mode: "open" },
    ]);
  });

  it("reads an unknown role as member and an unknown mode as restricted", async () => {
    await env.DB.prepare(`UPDATE memberships SET role = 'boss' WHERE user_id = ?`).bind(dana.userId).run();
    await env.DB.prepare(`UPDATE workspaces SET share_mode = 'whatever' WHERE id = ?`).bind(company).run();
    expect((await both()).teams).toEqual([{ id: company, role: "member", mode: "restricted" }]);
  });

  it("the deployment owner's own membership of the company team is an owner's", async () => {
    const row = await env.DB.prepare(
      `SELECT m.role AS role FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.role = 'admin' AND m.workspace_id = ?`,
    ).bind(company).first<{ role: string }>();
    expect(row!.role).toBe("owner");
  });
});
