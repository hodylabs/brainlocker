/** The owner gives somebody the role Auditor or People manager: who may, what ends with it, and that whoever has one is protected like an admin. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { hashToken, resolveIdentityByUserId } from "../../src/lib/identity";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { createSession } from "../../src/lib/session";
import { rotateMemberToken, setMemberProfile, setMemberSuspended, signInBySql } from "../../src/lib/team-admin";
import { createInvite, unlinkSignIn } from "../../src/oidc/flow";
import { confirmPerson, groupLinks, waitingPeople } from "../../src/scim/groups";
import { settleStatements } from "../../src/scim/settle";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { Authenticator } from "../helpers/fake-authenticator";
import { GOOGLE_ENV } from "../helpers/fake-oidc";

let w: ApprovalTeam;
/** `ann` is the person it is about, `bo` another admin. */
let ann: Person;
let bo: Person;
const TEAM = "ws-design";
const ROLES = ["auditor", "people"] as const;
/** The two, and one that only a later version knows. */
const HELD = [...ROLES, "chief"];

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
  [ann, bo] = [await w.person("Ann"), await w.person("Bo")];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, bo.id);
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

const set = (who: { id: string }, role: unknown, by: { id: string } = w.admin) => w.signedIn(by, "POST", "/team/members/role", { id: who.id, role });
const force = (who: { id: string }, role: string) => w.run(`UPDATE users SET role = ? WHERE id = ?`, role, who.id);
const roleOf = async (who: { id: string }) => (await w.row(`SELECT role FROM users WHERE id = ?`, who.id)).role;
const locker = (id = TEAM) => w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?1, 'company', 'Design', ?2, 'open')`, id, Date.now() + 1000);
const join = (who: Person, role = "member", byGroup = 0, id = TEAM) => w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role, by_group) VALUES (?, ?, 0, ?, ?)`, who.id, id, role, byGroup);
const lockersOf = (who: { id: string }) => w.rows(`SELECT workspace_id AS id, role FROM memberships WHERE user_id = ? ORDER BY 1`, who.id);
const events = (like = "member_%") => w.rows(`SELECT event, actor_id AS by, target_user_id AS who, payload FROM admin_events WHERE event LIKE ? AND event <> 'member_created' ORDER BY rowid`, like);
const invite = async (secret: string, who: { id: string }, by: { id: string }) => w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, 9999999999999)`, await hashToken(secret), who.id, by.id);
const passkey = (who: { id: string }) => w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'localhost', 'k', 0, 'Laptop', 0)`, `pk-${who.id}`, who.id);
/** Every row that could change. */
const kept = async () => JSON.stringify(await Promise.all(["users", "memberships", "export_tokens", "family_members", "sign_in_invites", "admin_events", "passkeys", "user_identities", "scim_users", "push_subscriptions", "sign_in_state"]
  .map((table) => w.rows(`SELECT ${table === "users" ? "id, role, name, email, token_hash, email_confirmed, suspended, removed_at" : "*"} FROM ${table}${table === "sign_in_state" ? " WHERE name <> 'LICENSE_NEEDED_FROM'" : ""} ORDER BY 1, 2`))));

describe("who may give one", () => {
  it("is the owner, signed in, and nobody else: not for a friend, and not for themselves", async () => {
    await w.signedIn(ann, "GET", "/team/me"); await w.signedIn(bo, "GET", "/team/me"); await w.signedIn(w.admin, "GET", "/team/me");
    for (const held of ["member", ...ROLES]) {
      await force(ann, held);
      const before = await kept();
      for (const role of [...ROLES, "admin", "member"]) {
        for (const by of [ann, bo]) for (const id of [ann.id, bo.id, w.sam.id]) for (const send of [w.signedIn, w.rest] as any[]) {
          expect(await send(by, "POST", "/team/members/role", { id, role })).toEqual({ status: 404, body: "Not found" });
        }
        expect(await w.rest(w.admin, "POST", "/team/members/role", { id: ann.id, role })).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
      }
      expect(await kept()).toBe(before);
    }
  });

  it.each(ROLES)("is asked again by the write of %s, with the session", async (role) => {
    const { changeRole } = await import("../../src/people/role");
    await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('over', ?1, 'passkey', 0, 0), ('hers', ?2, 'passkey', 0, 9999999999999), ('open', ?1, 'passkey', 0, 9999999999999)`, w.admin.id, ann.id);
    const before = await kept();
    for (const [by, session] of [[w.admin.id, "over"], [w.admin.id, "hers"], [w.admin.id, ""], [ann.id, "hers"], [bo.id, "open"]]) {
      await expect(changeRole(w.env, by, session, w.sam.id, role), session).rejects.toMatchObject({ code: "changed" });
    }
    expect(await kept()).toBe(before);
    expect((await changeRole(w.env, w.admin.id, "open", w.sam.id, role)).changed).toBe(true);
  });

  it("is refused for the owner, a child, and whoever is suspended or removed", async () => {
    const refused = async (who: { id: string }, code: string) => {
      const before = await kept();
      for (const role of ROLES) expect(await set(who, role)).toMatchObject({ status: 409, body: { code } });
      expect(await kept()).toBe(before);
    };
    await set(w.sam, "auditor"); await set(w.sam, "member"); // whoever asks has a link from here on
    await refused(w.admin, "is_owner");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, ann.id);
    await refused(ann, "person_suspended");
    await w.run(`UPDATE users SET suspended = 0, removed_at = 5 WHERE id = ?`, ann.id);
    await refused(ann, "person_removed");
    await w.run(`UPDATE users SET removed_at = 0 WHERE id = ?`, ann.id);
    await w.family();
    await refused(w.sam, "roles_not_in_family");
    await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at) VALUES (?, 'child', ?, 1)`, ann.id, w.admin.id);
    await refused(ann, "roles_not_in_family");
  });
});

describe("a role", () => {
  it.each(ROLES)("%s is one word per person, logged, and changes no locker", async (role) => {
    await locker(); await join(ann);
    const before = await lockersOf(ann);
    expect((await set(ann, role)).body).toMatchObject({ ok: true, role, changed: true, made_owner: [], backup_tokens_ended: 0, invites_ended: 0, made_invites_ended: 0, needs_invite: true });
    expect([await roleOf(ann), await lockersOf(ann)]).toEqual([role, before]);
    expect((await set(ann, role)).body).toMatchObject({ ok: true, changed: false });
    const other = role === "auditor" ? "people" : "auditor";
    expect((await set(ann, other)).body.changed).toBe(true);
    expect((await set(ann, "member")).body).toMatchObject({ changed: true, needs_invite: false, made_owner: [] });
    expect([await roleOf(ann), await lockersOf(ann)]).toEqual(["member", before]);
    const line = (event: string, role: string) => ({ event, by: w.admin.id, who: ann.id, payload: JSON.stringify({ role }) });
    expect(await events()).toEqual([line("member_role_given", role), line("member_role_ended", role), line("member_role_given", other), line("member_role_ended", other)]);
  });

  it.each(ROLES)("%s after admin ends what an admin has, in the same step", async (role) => {
    await locker(); await join(bo);
    const inIt = await lockersOf(bo);
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, scopes, expires_at) VALUES ('t', 't', 't', ?, ?, 1, '', 9999999999999)`, JSON.stringify([TEAM]), bo.id);
    await invite("by-bo", w.sam, bo);
    expect((await set(bo, role)).body).toMatchObject({ changed: true, backup_tokens_ended: 1, invites_ended: 0, made_invites_ended: 1, made_owner: [{ id: TEAM, name: "Design" }] });
    // Nobody else runs that one. They are in the same lockers as before.
    expect((await lockersOf(bo)).map((l) => l.id)).toEqual(inIt.map((l) => l.id));
    expect((await lockersOf(bo)).find((l) => l.id === TEAM).role).toBe("owner");
    const list = await w.signedIn(bo, "GET", "/team/members");
    expect([list.status, list.body.members.some((m: any) => "privateEntries" in m), list.body.members.some((m: any) => "may" in m)]).toEqual([200, false, role === "people"]);
    expect((await w.signedIn(bo, "GET", "/export-tokens")).status).toBe(403);
    expect((await events()).map((e) => [e.event, e.payload])).toEqual([["member_admin_ended", "{}"], ["member_role_given", JSON.stringify({ role })]]);
    // And back again.
    expect((await set(bo, "admin")).body).toMatchObject({ changed: true, made_owner: [] });
    expect((await w.signedIn(bo, "GET", "/team/members")).status).toBe(200);
    expect((await events()).slice(2).map((e) => e.event)).toEqual(["member_role_ended", "member_made_admin"]);
  });

  it("leaves a locker without an owner when it was not theirs to run", async () => {
    await locker(); await join(ann);
    await set(ann, "people");
    expect((await set(ann, "member")).body.made_owner).toEqual([]);
    expect((await lockersOf(ann)).find((l) => l.id === TEAM).role).toBe("member");
  });

  it("ends the unused invites a people manager made, and nobody else's", async () => {
    await set(ann, "people");
    await invite("a", w.sam, ann); await invite("b", w.eli, bo);
    expect((await set(ann, "member")).body).toMatchObject({ invites_ended: 1, made_invites_ended: 1 });
    expect(await w.rows(`SELECT user_id AS id FROM sign_in_invites`)).toEqual([{ id: w.eli.id }]);
  });

  it("can be ended when this version does not know it", async () => {
    await force(ann, "chief");
    expect((await set(ann, "member")).body.changed).toBe(true);
    expect((await events()).at(-1)).toMatchObject({ event: "member_role_ended", payload: `{"role":"chief"}` });
  });
});

describe("what was there before", () => {
  /** Everything somebody else could hold of this person, and their own passkey and link. */
  async function everything() {
    await passkey(ann);
    await w.signedIn(ann, "GET", "/team/me"); // links them
    await invite("from-admin", ann, bo); await invite("from-owner", ann, w.admin);
    await w.run(`INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, created_at) VALUES ('p', ?, 'p', '{}', 1)`, ann.personal);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('EMAIL_CODES', 'admins', ?, 1)`, w.admin.id);
    await w.run(`UPDATE users SET email = 'ann@x.test' WHERE id = ?`, ann.id); // a new address ends a confirmation, so apart
    await w.run(`UPDATE users SET email_confirmed = 'ann@x.test', email_confirmed_at = 5 WHERE id = ?`, ann.id);
    const cookies: Record<string, string> = {};
    for (const [method, opened] of [["email", 5], ["passkey", `pk-${ann.id}`], ["oidc", undefined]] as const) cookies[method] = (await createSession(w.env, ann.id, method, opened as never))!.cookie.split(";")[0];
    const approvedWith = await hashToken(ann.token), at = Date.now() - 1000;
    return async () => ({
      token: (await w.rest(ann, "GET", "/team/me")).status === 200,
      app: !!(await resolveIdentityByUserId(w.env, ann.id, undefined, undefined, approvedWith, undefined, at)),
      // One from before connections said which token approved them.
      oldApp: !!(await resolveIdentityByUserId(w.env, ann.id, undefined, undefined, undefined, undefined, at)),
      invites: (await w.rows(`SELECT 1 FROM sign_in_invites WHERE user_id = ? AND used_at IS NULL`, ann.id)).length,
      push: (await w.rows(`SELECT 1 FROM push_subscriptions`)).length,
      ...Object.fromEntries(await Promise.all(Object.entries(cookies).map(async ([method, Cookie]) => [method, (await w.send("GET", "/team/me", { Cookie, "X-SB-Session": "1", Origin: "http://localhost" })).status === 200]))),
      passkeys: (await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, ann.id)).length, links: (await w.rows(`SELECT 1 FROM user_identities WHERE user_id = ?`, ann.id)).length,
      confirmed: (await w.row(`SELECT email_confirmed AS c FROM users WHERE id = ?`, ann.id)).c,
    });
  }
  const ALL = { token: true, app: true, oldApp: true, invites: 2, push: 1, email: true, passkey: true, oidc: true, passkeys: 1, links: 1, confirmed: "ann@x.test" };

  it.each(ROLES)("opens nothing once they are %s, but their own passkey and link do", async (role) => {
    const opens = await everything();
    expect(await opens()).toEqual(ALL);
    expect((await set(ann, role)).body).toMatchObject({ changed: true, invites_ended: 2, needs_invite: false });
    expect(await opens()).toEqual({ ...ALL, token: false, app: false, oldApp: false, invites: 0, push: 0, email: false });
  });

  it.each(ROLES)("goes on when %s is refused", async (role) => {
    const opens = await everything();
    const { changeRole } = await import("../../src/people/role");
    await expect(changeRole(w.env, w.admin.id, "none", ann.id, role)).rejects.toMatchObject({ code: "changed" });
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 1)`);
    expect((await set(ann, role)).status).toBe(409);
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    expect(await opens()).toEqual(ALL);
  });

  it("goes on when the owner signs out between the question and the write", async () => {
    const opens = await everything();
    const { changeRole } = await import("../../src/people/role");
    await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('open', ?, 'passkey', 0, 9999999999999)`, w.admin.id);
    const DB = new Proxy(w.env.DB, { get: (db, key) => key === "batch" ? async (all: D1PreparedStatement[]) => { await w.run(`DELETE FROM sessions WHERE id_hash = 'open'`); return db.batch(all); } : typeof (db as any)[key] === "function" ? (db as any)[key].bind(db) : (db as any)[key] });
    await expect(changeRole({ ...w.env, DB }, w.admin.id, "open", ann.id, "auditor")).rejects.toMatchObject({ code: "changed" });
    expect([await opens(), await roleOf(ann), await events()]).toEqual([ALL, "member", []]);
  });
});

describe.each(HELD)("somebody with the role %s is protected like an admin", (role) => {
  beforeEach(async () => {
    await w.signedIn(ann, "GET", "/team/me"); await w.signedIn(bo, "GET", "/team/me"); await w.signedIn(w.admin, "GET", "/team/me");
    await passkey(ann);
    await force(ann, role);
  });

  it("from every admin: reset, unlink, address and invite", async () => {
    const asks: [string, object][] = [["/team/members/token", {}], ["/team/members/unlink", {}], ["/team/members/invite", {}], ["/team/profile", { email: "else@x.test" }], ["/team/profile", { email: null }]];
    for (const linked of [true, false]) {
      // An invite is only for somebody without a sign-in, so that is asked as well.
      if (!linked) for (const table of ["passkeys", "user_identities"]) await w.run(`DELETE FROM ${table} WHERE user_id = ?`, ann.id);
      const before = await kept();
      for (const [path, body] of asks) for (const send of [w.signedIn, w.rest] as any[]) {
        expect(await send(bo, "POST", path, { id: ann.id, ...body }), path).toMatchObject({ status: 403, body: { ok: false, code: "admin_protected" } });
      }
      expect(await kept()).toBe(before);
    }
  });

  it("also when they were given it after the route asked", async () => {
    const before = await kept();
    await expect(rotateMemberToken(w.env, ann.id, bo.id)).rejects.toMatchObject({ code: "admin_protected" });
    await expect(setMemberProfile(w.env, ann.id, { email: "else@x.test" }, bo.id)).rejects.toMatchObject({ code: "admin_protected" });
    expect(await unlinkSignIn(w.env, ann.id, signInBySql("u", "?"), bo.id)).toBeNull();
    expect(await kept()).toBe(before);
    for (const table of ["passkeys", "user_identities"]) await w.run(`DELETE FROM ${table} WHERE user_id = ?`, ann.id);
    for (const key of [true, false]) await expect(createInvite(w.env, bo.id, ann.id, key)).rejects.toMatchObject({ code: "admin_protected" });
    expect(await w.rows(`SELECT 1 FROM sign_in_invites`)).toEqual([]);
  });

  it("but not from the owner, and an admin may rename, suspend and remove them", async () => {
    expect((await w.signedIn(bo, "POST", "/team/profile", { id: ann.id, name: "Anna" })).status).toBe(200);
    expect((await w.signedIn(w.admin, "POST", "/team/profile", { id: ann.id, email: "ann@x.test" })).status).toBe(200);
    expect((await w.signedIn(w.admin, "POST", "/team/members/unlink", { id: ann.id })).status).toBe(200);
    expect((await w.signedIn(w.admin, "POST", "/team/members/invite", { id: ann.id })).status).toBeLessThan(300);
    expect((await w.signedIn(bo, "POST", "/team/members/suspend", { id: ann.id, suspended: true })).status).toBe(200);
    expect((await w.signedIn(bo, "POST", "/team/members/remove", { id: ann.id })).status).toBe(200);
    expect((await events("member_%")).filter((e) => e.by === bo.id).map((e) => e.event)).toEqual(expect.arrayContaining(["member_suspended", "member_removed"]));
  });

  it("no directory group brings them in, and the page names them", async () => {
    await locker(); await join(w.sam, "owner");
    await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g', 'Designers', ?, 1)`, TEAM);
    for (const who of [ann, w.eli]) {
      await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES ('g', ?)`, who.id);
      await w.run(`INSERT INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, who.id);
    }
    await w.env.DB.batch(settleStatements(w.env, { group: "g" }));
    expect((await w.rows(`SELECT user_id AS id FROM memberships WHERE workspace_id = ? AND by_group = 1`, TEAM)).map((r) => r.id)).toEqual([w.eli.id]);
    expect((await groupLinks(w.env, "all"))[0].admins).toEqual([{ id: ann.id, name: "Ann" }]);
    // Nor can the owner say "that is them" for an account the directory only found by its address.
    await w.run(`UPDATE users SET email = id || '@x.test' WHERE id IN (?, ?)`, ann.id, w.eli.id);
    await w.run(`UPDATE scim_users SET trust = 'here', user_name = user_id || '@x.test'`);
    await w.run(`DELETE FROM memberships WHERE by_group = 1`);
    expect((await waitingPeople(w.env)).map((p) => p.id)).toEqual([w.eli.id]);
    await force(ann, "member");
    const asked = Object.fromEntries((await waitingPeople(w.env)).map((p) => [p.id, p.seen]));
    await force(ann, role); // meanwhile
    await expect(confirmPerson(w.env, w.admin.id, ann.id, asked[ann.id])).rejects.toBeTruthy();
    expect(await w.rows(`SELECT 1 FROM memberships WHERE user_id = ? AND workspace_id = ?`, ann.id, TEAM)).toEqual([]);
    expect((await confirmPerson(w.env, w.admin.id, w.eli.id, asked[w.eli.id])).added).toBe(1);
  });

  it("can be ended by the owner while they are suspended, and then they are a suspended member", async () => {
    await locker(); await join(w.sam, "owner"); await join(ann, "approver", 1);
    await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g', 'Designers', ?, 1)`, TEAM);
    await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES ('g', ?)`, ann.id);
    await w.run(`INSERT INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, ann.id);
    const inTeam = async () => (await lockersOf(ann)).find((l) => l.id === TEAM)?.role;
    await setMemberSuspended(w.env, bo.id, ann.id, true);
    await invite("made", w.sam, ann);
    await w.signedIn(bo, "GET", "/team/me"); await w.signedIn(w.admin, "GET", "/team/me");
    const before = await kept();
    for (const other of [...ROLES, "admin"].filter((r) => r !== role)) expect(await set(ann, other)).toMatchObject({ status: 409, body: { code: "person_suspended" } });
    expect(await set(ann, "member", bo)).toEqual({ status: 404, body: "Not found" });
    expect(await kept()).toBe(before);
    expect((await set(ann, "member")).body).toMatchObject({ ok: true, changed: true, made_invites_ended: 1 });
    expect(await w.row(`SELECT role, suspended FROM users WHERE id = ?`, ann.id)).toEqual({ role: "member", suspended: 1 });
    expect((await w.rest(ann, "GET", "/list")).status).toBe(401);
    // As for any suspended member: out of the group's locker until somebody lets them back in, which an admin may now.
    expect(await inTeam()).toBeUndefined();
    expect((await w.signedIn(bo, "POST", "/team/members/suspend", { id: ann.id, suspended: false })).status).toBe(200);
    expect([await roleOf(ann), await inTeam()]).toEqual(["member", "member"]);
  });

  it("stays in the locker their group put them in, also while they are suspended", async () => {
    await locker(); await join(w.sam, "owner"); await join(ann, "member", 1);
    await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g', 'Designers', ?, 1)`, TEAM);
    await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES ('g', ?)`, ann.id);
    await w.run(`INSERT INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, ann.id);
    const before = await lockersOf(ann);
    await setMemberSuspended(w.env, bo.id, ann.id, true);
    expect(await lockersOf(ann)).toEqual(before);
    await setMemberSuspended(w.env, w.admin.id, ann.id, false);
    expect(await lockersOf(ann)).toEqual(before);
    // The group letting them go is another matter.
    await w.run(`DELETE FROM scim_group_members`);
    await w.env.DB.batch(settleStatements(w.env, { group: "g", people: [ann.id] }));
    expect((await lockersOf(ann)).map((l) => l.id)).not.toContain(TEAM);
  });

  it("gets codes only where admins do", async () => {
    const { codesForSql } = await import("../../src/email-codes/address");
    for (const [value, may] of [["on", 0], ["admins", 1]] as const) {
      await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('EMAIL_CODES', ?, '', 1)`, value);
      expect((await w.row(`SELECT ${codesForSql("u", "NULL")} AS may FROM users u WHERE u.id = ?`, ann.id)).may, value).toBe(may);
    }
  });

  it("comes back only by the owner once suspended", async () => {
    await setMemberSuspended(w.env, bo.id, ann.id, true);
    await passkey(ann); await invite("theirs", w.sam, ann); // a refusal takes none of it
    const before = await kept();
    const back = { id: ann.id, suspended: false };
    for (const send of [w.signedIn, w.rest] as any[]) expect(await send(bo, "POST", "/team/members/suspend", back)).toMatchObject({ status: 403, body: { code: "restore_by_owner" } });
    await expect(setMemberSuspended(w.env, bo.id, ann.id, false)).rejects.toMatchObject({ code: "restore_by_owner" });
    expect(await kept()).toBe(before);
    expect((await w.signedIn(w.admin, "POST", "/team/members/suspend", back)).status).toBe(200);
    expect(await roleOf(ann)).toBe(role);
  });
});

describe("a suspended admin", () => {
  it("can be made a member by the owner, and nobody removed can", async () => {
    await force(ann, "admin");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, ann.id);
    expect(await set(ann, "auditor")).toMatchObject({ status: 409, body: { code: "person_suspended" } });
    expect((await set(ann, "member")).body).toMatchObject({ ok: true, changed: true });
    expect(await w.row(`SELECT role, suspended FROM users WHERE id = ?`, ann.id)).toEqual({ role: "member", suspended: 1 });
    await force(ann, "admin");
    await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, ann.id);
    expect(await set(ann, "member")).toMatchObject({ status: 409, body: { code: "person_removed" } });
    expect(await roleOf(ann)).toBe("admin");
  });

  it("comes back only by the owner, signed in or with AUTH_TOKEN; a member and the owner by every admin", async () => {
    const back = (who: { id: string }) => ({ id: who.id, suspended: false });
    await force(ann, "admin");
    await w.signedIn(bo, "GET", "/team/me"); await w.signedIn(w.admin, "GET", "/team/me");
    const off = () => w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, ann.id);
    // Nobody to bring back: nothing for themselves, and of another admin it would end the confirmed address.
    await w.run(`UPDATE users SET email_confirmed = 'ann@example.test' WHERE id = ?`, ann.id);
    expect((await w.signedIn(bo, "POST", "/team/members/suspend", back(bo))).status).toBe(200);
    expect(await w.signedIn(bo, "POST", "/team/members/suspend", back(ann))).toMatchObject({ status: 403, body: { code: "restore_by_owner" } });
    expect((await w.row(`SELECT email_confirmed AS e FROM users WHERE id = ?`, ann.id)).e).toBe("ann@example.test");
    await off();
    for (const send of [w.signedIn, w.rest] as any[]) expect(await send(bo, "POST", "/team/members/suspend", back(ann))).toMatchObject({ status: 403, body: { code: "restore_by_owner" } });
    for (const send of [w.signedIn, w.rest] as any[]) { expect((await send(w.admin, "POST", "/team/members/suspend", back(ann))).status).toBe(200); await off(); }
    // Their stored token is not enough: an admin of before could have reset it.
    const { token } = (await w.signedIn(w.admin, "POST", "/team/members/token", { id: w.admin.id })).body;
    expect(await w.rest({ token }, "POST", "/team/members/suspend", back(ann))).toMatchObject({ status: 403, body: { code: "restore_by_owner" } });
    await w.run(`UPDATE users SET suspended = 1 WHERE id IN (?, ?)`, w.sam.id, w.admin.id);
    for (const who of [w.sam, w.admin]) {
      await setMemberSuspended(w.env, bo.id, who.id, false);
      expect((await w.row(`SELECT suspended FROM users WHERE id = ?`, who.id)).suspended).toBe(0);
    }
  });
});

describe("what the help and the question before giving a role say", () => {
  it("a restore brings back the token, script keys, and AI apps connected with the token or the link, and a removal does not", async () => {
    await w.signedIn(ann, "GET", "/team/me"); // links them
    await passkey(ann);
    const { linkedAt } = await w.row(`SELECT created_at AS linkedAt FROM user_identities WHERE user_id = ?`, ann.id);
    const key = (await w.signedIn(ann, "POST", "/script-keys", { name: "k", access: "read", scope: "read", scopes: ["read"] })).body.key as string;
    const approvedWith = await hashToken(ann.token), at = Date.now() - 1000;
    const app = async (...how: any[]) => !!(await resolveIdentityByUserId(w.env, ann.id, ...how));
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('EMAIL_CODES', 'admins', '', 0)`);
    await w.run(`UPDATE users SET email = 'ann@x.test' WHERE id = ?`, ann.id);
    await w.run(`UPDATE users SET email_confirmed = 'ann@x.test', email_confirmed_at = 5 WHERE id = ?`, ann.id);
    const works = async () => ({
      token: (await w.rest(ann, "GET", "/list")).status === 200, key: (await w.send("GET", "/list", { Authorization: `Bearer ${key}` })).status === 200,
      byToken: await app(undefined, undefined, approvedWith, undefined, at), byLink: await app(linkedAt, undefined, undefined, undefined, at), byPasskey: await app(undefined, undefined, undefined, `pk-${ann.id}`, at),
      byCode: await app(undefined, undefined, undefined, undefined, at, "", 5), link: !!(await createSession(w.env, ann.id, "oidc")),
    });
    const all = { token: true, key: true, byToken: true, byLink: true, byPasskey: true, byCode: true, link: true };
    const none = { token: false, key: false, byToken: false, byLink: false, byPasskey: false, byCode: false, link: false };
    expect(await works()).toEqual(all);
    const suspended = (on: boolean) => w.signedIn(w.admin, "POST", "/team/members/suspend", { id: ann.id, suspended: on });
    expect((await suspended(true)).status).toBe(200);
    expect(await works()).toEqual(none);
    expect((await suspended(false)).status).toBe(200);
    expect(await works()).toEqual({ ...all, byPasskey: false, byCode: false });
    expect((await w.signedIn(w.admin, "POST", "/team/members/remove", { id: ann.id })).status).toBe(200);
    expect(await works()).toEqual(none);
  });

  it.each(ROLES)("a code by email signs %s in only with the switch for admins", async (role) => {
    const signsIn = async () => !!(await createSession(w.env, ann.id, "email", 5));
    await w.run(`UPDATE users SET email = 'ann@x.test' WHERE id = ?`, ann.id);
    const confirm = () => w.run(`UPDATE users SET email_confirmed = 'ann@x.test', email_confirmed_at = 5 WHERE id = ?`, ann.id);
    await confirm();
    const codes = (value: string) => w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('EMAIL_CODES', ?, '', 0)`, value);
    await codes("on");
    expect(await signsIn()).toBe(true);
    await force(ann, role); await confirm();
    expect(await signsIn()).toBe(false);
    await codes("admins");
    expect(await signsIn()).toBe(true);
  });

  it("Google does not carry the role, but a passkey added while signed in with Google does", async () => {
    await w.close();
    w = await makeApprovalTeam({ oidc: false });
    Object.assign(w.env, GOOGLE_ENV);
    ann = await w.person("Ann"); await force(ann, "auditor");
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('google', 'g', ?, 0)`, ann.id);
    const headers = { "X-SB-Session": "1", Origin: "http://localhost" };
    const google = { ...headers, Cookie: (await createSession(w.env, ann.id, "google"))!.cookie.split(";")[0] };
    expect((await w.send("GET", "/access-log", google)).status).toBe(404);
    const begun = await w.send("POST", "/sign-in/passkey/new", google, {});
    expect((await w.send("POST", "/sign-in/passkey/save", google, { response: new Authenticator("http://localhost").create(begun.body.options) })).status).toBeLessThan(300);
    const { id } = await w.row(`SELECT id FROM passkeys WHERE user_id = ?`, ann.id);
    const Cookie = (await createSession(w.env, ann.id, "passkey", id))!.cookie.split(";")[0];
    expect((await w.send("GET", "/access-log", { ...headers, Cookie })).status).toBe(200);
  });
});

describe("the sign-in rules", () => {
  it.each(ROLES)("are not for %s to change", async (role) => {
    await set(ann, role);
    await w.signedIn(ann, "GET", "/team/me");
    const state = async () => JSON.stringify([await w.rows(`SELECT * FROM sign_in_state ORDER BY 1`), ...(await Promise.all(["REQUIRE_SSO", "MAX_SIGN_IN_AGE_DAYS", "APPROVALS_WITHOUT_SSO"].map((k) => w.env.OAUTH_KV.get(`config:${k}`)))), await w.env.OAUTH_KV.get("config:overrides")]);
    const before = await state();
    for (const [key, value] of [["REQUIRE_SSO", "on"], ["MAX_SIGN_IN_AGE_DAYS", 7], ["APPROVALS_WITHOUT_SSO", "on"]] as const) {
      expect((await w.signedIn(ann, "PATCH", "/config", { [key]: value })).status, key).toBe(403);
      expect((await w.signedIn(ann, "DELETE", `/config/${key}`)).status, key).toBe(403);
    }
    expect(await state()).toBe(before);
  });
});

describe("a family", () => {
  // Single sign-on is for companies: nobody can choose a family while it is set up.
  beforeEach(() => { Object.assign(w.env, { OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined }); });
  const usedBy = (value: string) => w.signedIn(w.admin, "PATCH", "/config", { LOCKER_WORDS: value });
  const words = async () => (await w.row(`SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS'`))?.value;

  it("does not start while somebody has a role, and says who", async () => {
    await set(w.sam, "people"); await set(ann, "auditor");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, ann.id); // they could come back with it
    await force(w.eli, "chief");
    expect(await usedBy("family")).toMatchObject({ status: 409, body: { code: "roles_held", people: ["Ann", "Eli Ross", "Sam Cole"] } });
    expect(await words()).toBe("work"); // the first role said so
    expect((await w.signedIn(bo, "PATCH", "/config", { LOCKER_WORDS: "family" })).body).not.toHaveProperty("people");
    await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, ann.id);
    for (const who of [w.sam, ann, w.eli]) expect((await set(who, "member")).status).toBe(200);
    expect((await usedBy("family")).status).toBe(200);
    expect(await words()).toBe("family");
  });

  it("that only 0.3.0 wrote down gives no role, and does not begin to count while there is one", async () => {
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ LOCKER_WORDS: "family" }));
    expect(await set(ann, "auditor")).toMatchObject({ status: 409, body: { code: "roles_not_in_family" } });
    await force(ann, "auditor");
    for (const as of ["parent", "child"]) expect(await w.signedIn(w.admin, "PUT", `/family/people/${w.sam.id}`, { as })).toMatchObject({ status: 409, body: { code: "roles_held" } });
    const people = (await w.rows(`SELECT id FROM users`)).length;
    expect(await w.signedIn(w.admin, "POST", "/team/members", { name: "Kit", child: true })).toMatchObject({ status: 409, body: { code: "roles_held" } });
    expect([await words(), (await w.rows(`SELECT id FROM users`)).length]).toEqual([undefined, people]);
  });

  it.each(["parent", "child", ""] as const)("gives a role that is left from before nothing at all, also to a %s", async (kind) => {
    const pam = await w.person("Pam");
    await force(ann, "auditor"); await force(pam, "people");
    // A session of theirs that is open already.
    const sees = async (who: Person) => [(await w.signedIn(who, "GET", "/team/me")).body.profile.can, ...(await Promise.all(["/team/members", "/team/activity", "/access-log", "/holds", "/networks"].map((path) => w.signedIn(who, "GET", path)))).map((r) => r.status)];
    expect(await sees(ann)).toEqual([["logs", "settings.see", "people.see"], 200, 200, 200, 200, 200]);
    expect((await sees(pam)).slice(0, 3)).toEqual([["people.see", "people.manage"], 200, 403]);
    // As 0.5.0 leaves it, which does not know the roles and lets the family start.
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 1)`);
    if (kind) for (const who of [ann, pam]) await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, ?, ?, 1, 2)`, who.id, kind, w.admin.id);
    const nobody = await w.person("Nobody");
    const asMember = await sees(nobody);
    expect(asMember.slice(0, 3)).toEqual([[], 403, 403]);
    expect(asMember).not.toContain(200);
    for (const who of [ann, pam]) expect(await sees(who), who.name).toEqual(asMember);
    expect((await w.signedIn(ann, "GET", `/siem/download?from=2026-01-01&to=2026-01-02`)).status).toBe(404);
    expect((await w.signedIn(pam, "POST", "/team/members", { name: "New", email: "new@x.test" })).status).toBe(403);
    expect((await w.signedIn(pam, "POST", "/team/members/suspend", { id: w.sam.id })).status).toBe(403);
    // The owner can still end it there, and it counts again once no family uses this.
    expect((await set(ann, "member")).status).toBe(200);
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    expect((await w.signedIn(pam, "GET", "/team/members")).status).toBe(200);
  });

  it("makes no child of somebody with a role", async () => {
    await usedBy("family");
    await force(ann, "auditor"); // an older version let the family start
    expect(await w.signedIn(w.admin, "PUT", `/family/people/${ann.id}`, { as: "child" })).toMatchObject({ status: 409, body: { code: "admin_not_child" } });
  });
});
