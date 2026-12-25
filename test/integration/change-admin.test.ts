/** The owner makes somebody an admin later, and ends it again: who may, whom it is about, and what comes with it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { settleStatements } from "../../src/scim/settle";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { createMember, removeMember, rotateMemberToken, setMemberDefaultShare, setMemberProfile, setMemberSuspended, signInBySql, teamOwnerSql } from "../../src/lib/team-admin";
import { hashToken } from "../../src/lib/identity";
import { isOwnerNow } from "../../src/lib/tenancy";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let ann: Person;
let bo: Person;
const TEAM = "ws-design";

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
  [ann, bo] = [await w.person("Ann"), await w.person("Bo")];
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

const set = (who: { id: string }, role: unknown, by: { id: string } = w.admin) => w.signedIn(by, "POST", "/team/members/role", { id: who.id, role });
/** Their token stops when they become an admin, so here is a new one. A reset would end their keys too. */
const renew = async (who: Person) => { who.token = crypto.randomUUID(); await w.run(`UPDATE users SET token_hash = ? WHERE id = ?`, await hashToken(who.token), who.id); };
const grow = async (who: Person) => { expect((await set(who, "admin")).status).toBe(200); await renew(who); };
const roleOf = async (who: { id: string }) => (await w.row(`SELECT role FROM users WHERE id = ?`, who.id)).role;
const locker = async (id = TEAM, name = "Design") => { await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, Date.now() + 1000); };
const join = (who: Person, role = "member", byGroup = 0, id = TEAM) => w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role, by_group) VALUES (?, ?, 0, ?, ?)`, who.id, id, role, byGroup);
const place = (who: Person, id = TEAM) => w.row(`SELECT role, by_group FROM memberships WHERE user_id = ? AND workspace_id = ?`, who.id, id);
const events = (like = "member_%admin%") => w.rows(`SELECT event, actor_id AS by, target_user_id AS who, workspace_id AS team, payload FROM admin_events WHERE event LIKE ? ORDER BY rowid`, like);
const kept = async () => JSON.stringify([
  await w.rows(`SELECT id, role, created_at, suspended, removed_at, default_team, default_share FROM users ORDER BY id`),
  await w.rows(`SELECT * FROM memberships ORDER BY user_id, workspace_id`),
  await w.rows(`SELECT id, revoked_at FROM export_tokens ORDER BY id`),
  await w.rows(`SELECT * FROM family_members ORDER BY user_id`),
  await w.rows(`SELECT token_hash FROM sign_in_invites ORDER BY 1`),
  await w.rows(`SELECT * FROM admin_events ORDER BY id`),
]);
const manages = async (who: Person, id = TEAM) => !!(await w.row(`SELECT ${teamOwnerSql("?1", "= ?2")} AS ok`, id, who.id)).ok;

describe("who may", () => {
  it("is the owner, signed in, and nobody and nothing else", async () => {
    await grow(ann);
    const key = (await w.rest(w.admin, "POST", "/script-keys", { name: "k", scopes: ["read", "write"], locker: "all" })).body.key;
    expect(key).toBeTruthy();
    const before = await kept();
    const body = { id: bo.id, role: "admin" };
    for (const call of [
      () => w.signedIn(ann, "POST", "/team/members/role", body), () => w.rest(ann, "POST", "/team/members/role", body),
      () => w.signedIn(bo, "POST", "/team/members/role", body), () => w.rest(bo, "POST", "/team/members/role", body),
    ]) expect(await call()).toEqual({ status: 404, body: "Not found" });
    expect(await w.rest(w.admin, "POST", "/team/members/role", body)).toMatchObject({ status: 403, body: { ok: false, code: "sign_in_first" } });
    expect((await w.rest({ token: key }, "POST", "/team/members/role", body)).status).toBe(401);
    expect((await w.send("POST", "/team/members/role", {}, body)).status).toBe(401);
    expect(await kept()).toBe(before);
  });

  it("is asked again in the write itself", async () => {
    const { changeRole } = await import("../../src/people/role");
    await set(ann, "admin");
    const before = await kept();
    const session = async (who: { id: string }) => {
      const hash = crypto.randomUUID();
      await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 0, ?)`, hash, who.id, Date.now() + 60_000);
      return hash;
    };
    await expect(changeRole(w.env, ann.id, await session(ann), bo.id, "admin")).rejects.toMatchObject({ code: "changed" });
    await expect(changeRole(w.env, bo.id, await session(bo), ann.id, "member")).rejects.toMatchObject({ code: "changed" });
    // The owner, whose session ended meanwhile, or is somebody else's.
    await expect(changeRole(w.env, w.admin.id, await session(ann), ann.id, "member")).rejects.toMatchObject({ code: "changed" });
    const mine = await session(w.admin);
    await w.run(`UPDATE sessions SET expires_at = 0 WHERE id_hash = ?`, mine);
    await expect(changeRole(w.env, w.admin.id, mine, ann.id, "member")).rejects.toMatchObject({ code: "changed" });
    expect(await kept()).toBe(before);
    expect((await changeRole(w.env, w.admin.id, await session(w.admin), ann.id, "member")).changed).toBe(true);
  });

  it("refuses what it cannot read", async () => {
    for (const role of ["owner", "", undefined, 1]) expect((await set(ann, role)).status).toBe(400);
    expect((await set({ id: "" }, "admin")).status).toBe(400);
    expect((await set({ id: "nobody" }, "admin")).status).toBe(404);
  });
});

describe("whom it is about", () => {
  const refused = async (who: { id: string }, role: string, code: string) => {
    const before = await kept();
    expect(await set(who, role)).toMatchObject({ status: 409, body: { ok: false, code } });
    expect(await kept()).toBe(before);
  };

  it("is never the owner", async () => {
    await refused(w.admin, "member", "is_owner");
    await refused(w.admin, "admin", "is_owner");
  });

  it("is nobody suspended or removed", async () => {
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, ann.id);
    await refused(ann, "admin", "person_suspended");
    // Ending a role goes ahead: test/integration/give-role.test.ts.
    await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, bo.id);
    await refused(bo, "admin", "person_removed");
  });

  it("is nobody whose My Locker waits, and says that and not that they are suspended", async () => {
    await saveOrganizationSettings(w.env, w.admin.id, { LOCKER_WORDS: "work" });
    expect((await w.signedIn(w.admin, "POST", "/leavers/settings", { on: true })).status).toBe(200);
    await w.seed(ann);
    expect((await w.signedIn(w.admin, "POST", "/team/members/remove", { id: ann.id })).body.kept).toBe(true);
    await refused(ann, "admin", "locker_waits");
  });

  it("is no child, and nobody who has been asked to be one", async () => {
    await w.family();
    await w.signedIn(w.admin, "PUT", `/family/people/${ann.id}`, { as: "child" });
    await refused(ann, "admin", "child_asked");
    await w.signedIn(ann, "POST", "/family/me/answer", { yes: true });
    await refused(ann, "admin", "child_account");
    await w.signedIn(w.admin, "PUT", `/family/people/${bo.id}`, { as: "parent" });
    expect((await set(bo, "admin")).status).toBe(200);
  });

  it("makes no child of an admin when a company becomes a family again", async () => {
    await w.family();
    await w.signedIn(w.admin, "PUT", `/family/people/${ann.id}`, { as: "child" });
    await w.signedIn(ann, "POST", "/family/me/answer", { yes: true });
    await saveOrganizationSettings(w.env, w.admin.id, { LOCKER_WORDS: "work" });
    expect((await set(ann, "admin")).status).toBe(200);
    expect(await w.rows(`SELECT 1 FROM family_members WHERE user_id = ?`, ann.id)).toEqual([]);
  });

  it("is nobody whose account is not newer than the owner's: the owner stays the owner", async () => {
    const { created_at } = await w.row(`SELECT created_at FROM users WHERE id = ?`, w.admin.id);
    for (const at of [created_at - 1, created_at]) {
      await w.run(`UPDATE users SET created_at = ? WHERE id = ?`, at, ann.id);
      await refused(ann, "admin", "before_owner");
      expect(await isOwnerNow(w.env, w.admin.id)).toBe(true);
    }
  });

  it("changes and logs nothing when they are that already", async () => {
    const before = await kept();
    expect((await set(ann, "member")).body).toMatchObject({ ok: true, changed: false, made_owner: [], backup_tokens_ended: 0 });
    expect(await kept()).toBe(before);
    await set(ann, "admin");
    expect((await set(ann, "admin")).body).toMatchObject({ ok: true, role: "admin", changed: false });
    expect(await events()).toHaveLength(1);
  });
});

describe("what comes with it", () => {
  it("counts from the next request on, in the dashboard, for an AI app and for a script key", async () => {
    await locker(); await join(ann);
    const note = await w.seed(bo, TEAM);
    const { key } = (await w.signedIn(ann, "POST", "/script-keys", { name: "k", scopes: ["write"], locker: "all" })).body;
    const people = async () => (await w.signedIn(ann, "GET", "/team/members")).status;
    // A note of somebody else in a shared locker: only its author or an admin may change it.
    const change = async () => {
      const content = `Changed at ${crypto.randomUUID()}`;
      await w.mcp(ann, "update", { id: note, content });
      return (await w.row(`SELECT content FROM entries WHERE id = ?`, note)).content === content;
    };
    // What only an admin's key may do.
    const byKey = async () => (await w.rest({ token: key }, "POST", "/vectorize-pending")).status;
    expect([await people(), await change(), await byKey()]).toEqual([403, false, 403]);
    expect((await set(ann, "admin")).body).toMatchObject({ ok: true, id: ann.id, role: "admin", changed: true });
    await renew(ann);
    expect([await people(), await change(), await byKey()]).toEqual([200, true, 200]);
    expect((await set(ann, "member")).status).toBe(200);
    expect([await people(), await change(), await byKey()]).toEqual([403, false, 403]);
  });

  it("is in the activity log, with who and whom, one word for each way", async () => {
    await set(ann, "admin");
    await set(ann, "member");
    expect(await events()).toEqual(["member_made_admin", "member_admin_ended"].map((event) => ({ event, by: w.admin.id, who: ann.id, team: "", payload: "{}" })));
  });

  it("gives a locker nobody else manages to the person who was its admin, and names it", async () => {
    await locker(); await join(ann); await join(bo);
    await locker("ws-two", "Two"); await join(ann, "member", 0, "ws-two"); await join(bo, "owner", 0, "ws-two");
    await set(ann, "admin");
    expect((await set(ann, "member")).body.made_owner).toEqual([{ id: TEAM, name: "Design" }]);
    expect([await roleOf(ann), (await place(ann))!.role, (await place(ann, "ws-two"))!.role]).toEqual(["member", "owner", "member"]);
    expect(await manages(ann)).toBe(true);
    expect(await events("team_role_set")).toEqual([{ event: "team_role_set", by: w.admin.id, who: ann.id, team: TEAM, payload: JSON.stringify({ teamId: TEAM, role: "owner" }) }]);
  });

  it("does not count a suspended owner of the locker as somebody who manages it", async () => {
    await locker(); await join(ann); await join(bo, "owner");
    await set(ann, "admin");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, bo.id);
    expect((await set(ann, "member")).body.made_owner).toHaveLength(1);
  });

  it("ends their backup tokens and unused invites for good, and leaves their script keys and everybody else's", async () => {
    await locker(); await join(ann, "owner");
    await set(ann, "admin");
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, 'owner')`, w.admin.id, TEAM);
    for (const [id, by, scopes] of [["mine", ann.id, ""], ["key", ann.id, "read"], ["other", w.admin.id, ""]])
      await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, scopes, expires_at) VALUES (?1, ?1, ?1, ?2, ?3, 1, ?4, 9999999999999)`, id, JSON.stringify([TEAM]), by, scopes);
    for (const [hash, by] of [["i1", ann.id], ["i2", w.admin.id]]) await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, 9999999999999)`, hash, bo.id, by);
    expect((await set(ann, "member")).body).toMatchObject({ backup_tokens_ended: 1, invites_ended: 1 });
    await set(ann, "admin");
    expect((await w.rows(`SELECT id FROM export_tokens WHERE revoked_at IS NULL ORDER BY id`)).map((r) => r.id)).toEqual(["key", "other"]);
    expect((await w.rows(`SELECT token_hash AS t FROM sign_in_invites`)).map((r) => r.t)).toEqual(["i2"]);
    expect(await events("export_token_revoked")).toHaveLength(1);
  });
});

describe("a new account that is an admin's from the start", () => {
  let made = 0;
  const body = (name: string, role?: string) => ({ name, email: `${name}-${++made}@x.test`, ...(role && { role }) });
  const people = async () => JSON.stringify([await w.rows(`SELECT id, name, role FROM users ORDER BY id`), await w.rows(`SELECT * FROM workspaces ORDER BY id`), await w.rows(`SELECT * FROM memberships ORDER BY 1, 2`), await w.rows(`SELECT * FROM sign_in_invites`)]);

  it("is made by the owner alone, signed in or with AUTH_TOKEN", async () => {
    await grow(ann);
    const before = await people();
    for (const by of [w.signedIn, w.rest] as any[]) {
      expect(await by(ann, "POST", "/team/members", body("Eve", "admin"))).toMatchObject({ status: 403, body: { ok: false, code: "admin_by_owner" } });
      expect((await by(bo, "POST", "/team/members", body("Eve", "admin"))).status).toBe(403);
    }
    expect(await people()).toBe(before);
    for (const by of [w.signedIn, w.rest] as any[]) expect((await by(w.admin, "POST", "/team/members", body("Eve", "admin"))).body.member.role).toBe("admin");
    // The owner's stored token is not AUTH_TOKEN: like everything only they may do, it is refused.
    const { token } = (await w.signedIn(w.admin, "POST", "/team/members/token", { id: w.admin.id })).body;
    expect((await w.rest({ token }, "GET", "/team/members")).status).toBe(200);
    expect(await w.rest({ token }, "POST", "/team/members", body("Eve", "admin"))).toMatchObject({ status: 403, body: { code: "admin_by_owner" } });
    // Members, by every admin as before.
    for (const role of [undefined, "member"]) expect((await w.signedIn(ann, "POST", "/team/members", body("Finn", role))).body.member.role).toBe("member");
  });

  it("is asked again in the write itself", async () => {
    await set(ann, "admin");
    const before = await people();
    const team = { id: w.team, actorId: ann.id };
    await expect(createMember(w.env, { name: "Eve", role: "admin", team })).rejects.toMatchObject({ status: 403, code: "admin_by_owner" });
    expect(await people()).toBe(before);
    await expect(createMember(w.env, { name: "Eve", role: "admin", team: { id: "none", actorId: w.admin.id } })).rejects.toMatchObject({ status: 404 });
    expect((await createMember(w.env, { name: "Finn", team })).member.role).toBe("member");
  });
});

describe("how another admin signs in", () => {
  const PATHS = ["/team/members/token", "/team/members/unlink", "/team/members/invite"];
  const passkey = (who: Person) => w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'x', 'k', 0, 'Laptop', 0)`, `pk-${who.id}`, who.id);
  const signIns = async () => JSON.stringify([
    await w.rows(`SELECT id, role, token_hash FROM users ORDER BY id`), await w.rows(`SELECT id FROM passkeys ORDER BY id`),
    await w.rows(`SELECT * FROM sign_in_invites ORDER BY 1`), await w.rows(`SELECT id, revoked_at FROM export_tokens ORDER BY id`),
    await w.rows(`SELECT id FROM admin_events WHERE event NOT LIKE 'member_%admin%' ORDER BY id`),
  ]);

  it("is the owner's to change, not another admin's", async () => {
    await grow(ann); await grow(bo);
    await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES ('i', ?, ?, 9999999999999)`, bo.id, w.admin.id);
    for (const linked of [false, true]) {
      if (linked) await passkey(bo);
      const before = await signIns();
      for (const path of PATHS) for (const by of [w.signedIn, w.rest] as any[]) {
        expect(await by(ann, "POST", path, { id: bo.id }), path).toMatchObject({ status: 403, body: { ok: false, code: "admin_protected" } });
      }
      expect(await signIns()).toBe(before);
      expect((await w.rest(bo, "GET", "/team/members")).status).toBe(200);
    }
    // A suspended admin is an admin still, and the owner's own account keeps its own answer.
    await w.signedIn(ann, "POST", "/team/members/suspend", { id: bo.id, suspended: true });
    for (const path of PATHS) {
      expect((await w.signedIn(ann, "POST", path, { id: bo.id })).body.code, path).toBe("admin_protected");
      expect((await w.signedIn(ann, "POST", path, { id: w.admin.id })).body.code, path).toBe("owner_protected");
      expect((await w.signedIn(ann, "POST", path, { id: "nobody" })).status, path).toBe(404);
    }
  });

  it("can be changed by the owner, by each admin for themselves, and for members by every admin", async () => {
    await grow(ann);
    const all = async (by: any, actor: Person | typeof w.admin, who: Person) => {
      for (const path of PATHS) expect((await by(actor, "POST", path, { id: who.id })).status, path).toBeLessThan(300);
    };
    await all(w.signedIn, ann, bo); await all(w.rest, ann, bo);
    await all(w.signedIn, w.admin, ann); await all(w.rest, w.admin, ann);
    await passkey(ann);
    for (const path of ["/team/members/unlink", "/team/members/token"]) expect((await w.signedIn(ann, "POST", path, { id: ann.id })).status, path).toBe(200);
    // The owner's stored token is not enough, as everywhere.
    const { token } = (await w.signedIn(w.admin, "POST", "/team/members/token", { id: w.admin.id })).body;
    for (const path of PATHS) expect((await w.rest({ token }, "POST", path, { id: ann.id })).body.code, path).toBe("admin_protected");
    expect((await w.rest({ token }, "POST", "/team/profile", { id: ann.id, email: "x@x.test" })).body.code).toBe("admin_protected");
  });

  it("is asked again in the write itself", async () => {
    const { createInvite, unlinkSignIn } = await import("../../src/oidc/flow");
    await set(ann, "admin"); await set(bo, "admin");
    await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES ('i', ?, ?, 9999999999999)`, bo.id, w.admin.id);
    const before = await signIns();
    await expect(rotateMemberToken(w.env, bo.id, ann.id)).rejects.toMatchObject({ status: 403, code: "admin_protected" });
    for (const key of [true, false]) await expect(createInvite(w.env, ann.id, bo.id, key)).rejects.toMatchObject({ status: 403, code: "admin_protected" });
    expect(await signIns()).toBe(before);
    await passkey(bo);
    expect(await unlinkSignIn(w.env, bo.id, signInBySql("u", "?"), ann.id)).toBeNull();
    expect(await w.rows(`SELECT 1 FROM passkeys`)).toHaveLength(1);
    expect(await unlinkSignIn(w.env, bo.id, signInBySql("u", "?"), w.admin.id)).toMatchObject({ passkeys: 1 });
  });

  it("goes for their email address too, and not for their name", async () => {
    await grow(ann); await grow(bo);
    const address = async (who: Person) => (await w.row(`SELECT email FROM users WHERE id = ?`, who.id)).email;
    const put = (by: any, actor: { id: string; token: string }, who: Person, body: object) => by(actor, "POST", "/team/profile", { id: who.id, ...body });
    expect((await put(w.rest, w.admin, bo, { email: "bo@x.test" })).status).toBe(200);
    for (const by of [w.signedIn, w.rest] as any[]) for (const email of ["other@x.test", null]) {
      expect(await put(by, ann, bo, { name: "Else", email })).toMatchObject({ status: 403, body: { code: "admin_protected" } });
    }
    await expect(setMemberProfile(w.env, bo.id, { email: "other@x.test" }, ann.id)).rejects.toMatchObject({ status: 403, code: "admin_protected" });
    expect(await w.row(`SELECT name, email FROM users WHERE id = ?`, bo.id)).toEqual({ name: "Bo", email: "bo@x.test" });
    expect((await put(w.signedIn, ann, bo, { name: "Bob" })).status).toBe(200);
    expect((await put(w.signedIn, bo, bo, { email: "bob@x.test" })).status).toBe(200);
    expect((await put(w.signedIn, w.admin, bo, { email: "bo2@x.test" })).status).toBe(200);
    expect(await address(bo)).toBe("bo2@x.test");
    // A member's, by every admin as before.
    await set(bo, "member");
    expect((await put(w.signedIn, ann, bo, { email: "bo3@x.test" })).status).toBe(200);
  });

  it("lets nobody write about somebody else who stopped being an admin after the route asked", async () => {
    const cy = await w.person("Cy");
    await passkey(cy);
    await w.run(`INSERT INTO scim_users (user_id, user_name, suspended_by_sync, synced_at) VALUES (?, 'cy', 1, 0)`, cy.id);
    const state = async () => JSON.stringify([await w.rows(`SELECT * FROM users ORDER BY id`), await w.rows(`SELECT * FROM passkeys`), await w.rows(`SELECT * FROM scim_users`), await w.rows(`SELECT * FROM memberships ORDER BY 1, 2`)]);
    const writes: ((by: string) => Promise<unknown>)[] = [
      (by) => rotateMemberToken(w.env, cy.id, by),
      (by) => setMemberSuspended(w.env, by, cy.id, true), (by) => setMemberSuspended(w.env, by, cy.id, false),
      (by) => setMemberDefaultShare(w.env, cy.id, "company", by),
      (by) => setMemberProfile(w.env, cy.id, { name: "Else" }, by), (by) => setMemberProfile(w.env, cy.id, { email: "else@x.test" }, by),
      (by) => removeMember(w.env, by, cy.id),
    ];
    const ended = [["a member now", `role = 'member'`], ["suspended", `role = 'admin', suspended = 1`], ["removed", `suspended = 0, removed_at = 5`]];
    // Also when the change would find the account as it wants it: the sign-ins and the sync's mark stay then too.
    for (const off of [0, 1]) {
      await w.run(`UPDATE users SET suspended = ? WHERE id = ?`, off, cy.id);
      for (const [why, set] of ended) {
        await w.run(`UPDATE users SET role = 'admin', suspended = 0, removed_at = 0 WHERE id = ?`, ann.id);
        await w.run(`UPDATE users SET ${set} WHERE id = ?`, ann.id);
        const before = await state();
        for (const [n, write] of writes.entries()) {
          await expect(write(ann.id), `${why} ${off} ${n}`).rejects.toMatchObject({ status: 403 });
          expect(await state(), `${why} ${off} ${n}`).toBe(before);
        }
      }
    }
    // An admin still may, and everybody their own name, address and sharing.
    await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, cy.id);
    await setMemberProfile(w.env, cy.id, { name: "Cyn", email: "cyn@x.test" }, cy.id);
    await setMemberDefaultShare(w.env, cy.id, "company", cy.id);
    expect(await w.row(`SELECT name, email, default_share FROM users WHERE id = ?`, cy.id)).toEqual({ name: "Cyn", email: "cyn@x.test", default_share: "company" });
    await w.run(`UPDATE users SET role = 'admin', suspended = 0, removed_at = 0 WHERE id = ?`, ann.id);
    for (const write of writes) await write(ann.id);
  });

  it("leaves whoever is no admin any more no token of another admin", async () => {
    await grow(ann); await grow(bo);
    const { body } = await w.signedIn(ann, "POST", "/team/members/token", { id: bo.id });
    expect(body.token).toBeUndefined();
    expect((await set(ann, "member")).status).toBe(200);
    expect((await w.rest(bo, "GET", "/team/members")).status).toBe(200);
    expect((await w.rest(ann, "GET", "/team/members")).status).toBe(403);
  });

  it("starts anew for a new admin: unused invites others made for them end, the owner's stays", async () => {
    await set(ann, "admin");
    for (const [hash, by, who] of [["i1", ann.id, bo.id], ["i2", w.admin.id, bo.id], ["i3", ann.id, ann.id]]) await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, 9999999999999)`, hash, who, by);
    expect((await set(bo, "admin")).body).toMatchObject({ changed: true, invites_ended: 1 });
    expect((await w.rows(`SELECT token_hash AS t FROM sign_in_invites ORDER BY 1`)).map((r) => r.t)).toEqual(["i2", "i3"]);
    expect((await set(bo, "admin")).body).toMatchObject({ changed: false, invites_ended: 0 });
  });
});

describe("with directory groups", () => {
  const group = async (...people: Person[]) => {
    await w.run(`INSERT OR IGNORE INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g1', 'Designers', ?, 1)`, TEAM);
    for (const p of people) { await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES ('g1', ?)`, p.id); await w.run(`INSERT OR IGNORE INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, p.id); }
  };
  const settle = () => w.env.DB.batch(settleStatements(w.env, { group: "g1" }));

  it("keeps a new admin in the locker their group put them in", async () => {
    await locker(); await group(ann); await settle();
    await set(ann, "admin"); await settle();
    expect(await place(ann)).toEqual({ role: "member", by_group: 1 });
    expect(await manages(ann)).toBe(true);
  });

  it("brings in who is no admin any more, at once and as a member", async () => {
    await locker(); await join(bo, "owner"); await set(ann, "admin"); await group(ann); await settle();
    expect(await place(ann)).toBeUndefined();
    expect((await set(ann, "member")).body.made_owner).toEqual([]);
    expect(await place(ann)).toEqual({ role: "member", by_group: 1 });
    expect(await manages(ann)).toBe(false);
  });

  it("leaves the locker with an owner when the group lets that person go", async () => {
    await locker(); await group(ann); await settle();
    await set(ann, "admin");
    expect((await set(ann, "member")).body.made_owner).toHaveLength(1);
    await w.run(`DELETE FROM scim_group_members`);
    await w.env.DB.batch(settleStatements(w.env, { group: "g1", people: [ann.id] }));
    expect((await place(ann))!.role).toBe("owner");
  });

  it("does nothing to groups when there is nothing to change", async () => {
    await locker(); await group(ann);
    const before = await kept();
    expect((await set(ann, "member")).body.changed).toBe(false);
    expect(await kept()).toBe(before);
  });
});
