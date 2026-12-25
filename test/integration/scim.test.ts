/** Account sync through the real Worker and a real SQLite: who may call it, what it can do, and what it must never do. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { openTestD1 } from "../helpers/open-test-d1";
import type { SqliteD1 } from "../helpers/sqlite-d1";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember, removeMember, setMemberSuspended } from "../../src/lib/team-admin";
import { unlinked } from "../../src/notify/text";
import { changePerson, deletePerson } from "../../src/scim/people";
import type { Env } from "../../src/env";

const OWNER = "test-token";
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
let sqlite: SqliteD1;
let env: Env;
let owner: string;
let company: string;
let sync: string;

function call(method: string, path: string, token: string | null, body?: unknown): Promise<Response> {
  return worker.fetch(new Request(`https://ms.test${path}`, {
    method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { "Content-Type": "application/scim+json" }) },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  }), env, ctx);
}
const scim = (method: string, path: string, body?: unknown) => call(method, `/scim/v2${path}`, sync, body);
const jsonOf = (res: Response) => res.json() as Promise<any>;
const rows = async (sql: string, ...args: unknown[]) => ((await sqlite.db.prepare(sql).bind(...args).all()) as { results: any[] }).results;
const run = (sql: string, ...args: unknown[]) => sqlite.db.prepare(sql).bind(...args).run();
const active = (value: unknown) => ({ schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value }] });
const user = (name: string, more: Record<string, unknown> = {}) => ({
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: `${name}@x.test`, externalId: `ext-${name}`, displayName: `${name} Smith`,
  name: { givenName: name, familyName: "Smith" }, emails: [{ primary: true, type: "work", value: `${name}@x.test` }], active: true, ...more,
});
const add = async (name: string, more?: Record<string, unknown>) => jsonOf(await scim("POST", "/Users", user(name, more)));
const account = async (id: string) => (await rows(`SELECT name, email, role, suspended, removed_at FROM users WHERE id = ?`, id))[0];

afterEach(() => sqlite.close());
beforeEach(async () => {
  resetDatabaseInit();
  sqlite = await openTestD1();
  env = makeTestEnv(sqlite.db as any, { AUTH_TOKEN: OWNER, OAUTH_KV: makeMemoryKV() } as any) as unknown as Env;
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  owner = roots.ownerUserId;
  company = roots.companyWorkspaceId;
  pending.length = 0;
  sync = (await jsonOf(await call("POST", "/settings/scim", OWNER))).token;
});

describe("the token", () => {
  it("is the owner's to make, replace and remove, and is stored only as a hash", async () => {
    expect(sync).toMatch(/^sbs_/);
    expect((await call("POST", "/settings/scim", OWNER)).headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(await rows(`SELECT * FROM scim_token`))).not.toContain(sync);
    const { token: admin } = await createMember(env, { name: "Ada", role: "admin" });
    const { token: member } = await createMember(env, { name: "Mo" });
    expect(await jsonOf(await call("GET", "/settings/scim", admin))).toMatchObject({ mayChange: false, token: { lastUsedAt: null } });
    for (const method of ["POST", "DELETE"]) expect((await call(method, "/settings/scim", admin)).status).toBe(404);
    expect((await call("GET", "/settings/scim", member)).status).toBe(404);
    expect((await call("GET", "/settings/scim", null)).status).toBe(401);

    const old = sync;
    sync = (await jsonOf(await call("POST", "/settings/scim", OWNER))).token;
    expect((await call("GET", "/scim/v2/Users", old)).status).toBe(401);
    expect((await scim("GET", "/Users")).status).toBe(200);
    expect((await call("DELETE", "/settings/scim", OWNER)).status).toBe(200);
    expect((await scim("GET", "/Users")).status).toBe(401);
  });
  it("opens /scim/v2 and nothing else, and nothing else opens /scim/v2", async () => {
    for (const path of ["/list", "/team/members", "/export", "/settings/scim", "/recall?query=x", "/mcp"]) expect([path, (await call("GET", path, sync)).status]).toEqual([path, 401]);
    const { token: admin } = await createMember(env, { name: "Ada", role: "admin" });
    for (const token of [null, OWNER, admin, "sbs_wrong"]) {
      const res = await call("GET", "/scim/v2/Users", token);
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/scim+json");
      expect(res.headers.get("access-control-allow-origin")).toBeNull();
    }
  });
  it("dies with the owner who made it", async () => {
    await run(`UPDATE scim_token SET created_by = 'usr-former-owner'`);
    expect((await scim("GET", "/Users")).status).toBe(401);
  });
});

describe("adding people", () => {
  it("makes a plain member on the company team and gives nobody a credential", async () => {
    const res = await scim("POST", "/Users", user("bea", { roles: [{ value: "admin" }], role: "admin", password: "hunter2" }));
    const body = await jsonOf(res);
    expect(res.status).toBe(201);
    expect(res.headers.get("location")).toBe(`https://ms.test/scim/v2/Users/${body.id}`);
    expect(body).toMatchObject({ userName: "bea@x.test", externalId: "ext-bea", active: true, name: { givenName: "bea", familyName: "Smith" }, emails: [{ value: "bea@x.test", type: "work", primary: true }] });
    expect(JSON.stringify(body)).not.toMatch(/token|hunter2|admin/);
    expect(await account(body.id)).toMatchObject({ name: "bea Smith", email: "bea@x.test", role: "member", suspended: 0 });
    expect(await rows(`SELECT 1 FROM memberships WHERE user_id = ? AND workspace_id = ?`, body.id, company)).toHaveLength(1);
  });
  it.each([":\u200b//", ":/\u202e/", "://"])("a name with a web address in it (%j) is taken without what makes it one", async (mark) => {
    const res = await scim("POST", "/Users", user("bea", { displayName: `Bea https${mark}login.example` }));
    expect(res.status).toBe(201);
    const { name } = await account((await jsonOf(res)).id);
    expect(name).toContain("Bea");
    expect(name).not.toContain("://");
    expect(unlinked(name)).not.toMatch(/[\p{L}\p{N}]\.[\p{L}\p{N}]/u); // in a mail no host name is left either
  });
  it("answers 409 for someone who is here, the owner included, whatever the case", async () => {
    await run(`UPDATE users SET email = 'boss@x.test' WHERE id = ?`, owner);
    await add("bea");
    for (const name of ["bea", "BEA", "boss"]) {
      const res = await scim("POST", "/Users", user(name));
      expect(res.status).toBe(409);
      expect(await jsonOf(res)).toMatchObject({ status: "409", scimType: "uniqueness" });
    }
    expect(await rows(`SELECT 1 FROM users`)).toHaveLength(2);
  });
  it("adds someone already switched off", async () => {
    const { id, active: on } = await add("bea", { active: false });
    expect(on).toBe(false);
    expect((await account(id)).suspended).toBe(1);
    expect((await jsonOf(await scim("PATCH", `/Users/${id}`, active(true)))).active).toBe(true);
  });
  it("refuses a name that is a key, as the Team screen does, and still switches the person off", async () => {
    const key = "sk-ant-api03-" + "aB3dE5fG7h".repeat(9) + "AA";
    expect((await scim("POST", "/Users", user("cy", { displayName: key }))).status).toBe(400);
    const { id } = await add("bea");
    const res = await scim("PUT", `/Users/${id}`, user("bea", { displayName: key, active: false }));
    expect([res.status, (await res.text()).includes(key)]).toEqual([400, false]);
    expect(await account(id)).toMatchObject({ name: "bea Smith", suspended: 1 });
  });
  it("shortens a long name here and sends the full one back", async () => {
    const long = "é".repeat(200);
    const { id, displayName } = await add("bea", { displayName: long });
    expect(displayName).toBe(long);
    expect((await account(id)).name).toBe("é".repeat(60));
    expect((await account((await add("cy", { displayName: "😀".repeat(40) })).id)).name).toBe("😀".repeat(30)); // two units each
  });
  it("can add someone again after an admin removed them for good", async () => {
    const { id } = await add("bea");
    await removeMember(env, owner, id);
    expect((await scim("GET", `/Users/${id}`)).status).toBe(404);
    const again = await scim("POST", "/Users", user("bea"));
    expect(again.status).toBe(201);
    expect((await jsonOf(again)).id).not.toBe(id);
  });
});

describe("finding people", () => {
  it("lists in a steady order, a page at a time, without the owner", async () => {
    await run(`UPDATE users SET email = 'boss@x.test' WHERE id = ?`, owner);
    const ids = [(await add("a")).id, (await add("b")).id, (await add("c")).id];
    await run(`UPDATE users SET created_at = 5 WHERE id <> ?`, owner);
    const all = await jsonOf(await scim("GET", "/Users?startIndex=1&count=100"));
    expect(all).toMatchObject({ totalResults: 3, startIndex: 1, itemsPerPage: 3 });
    expect(all.Resources.map((r: any) => r.id).sort()).toEqual(ids.sort());
    const pages = await Promise.all([1, 2, 3].map(async (i) => (await jsonOf(await scim("GET", `/Users?startIndex=${i}&count=1`))).Resources[0].id));
    expect(pages).toEqual(all.Resources.map((r: any) => r.id));
    expect((await jsonOf(await scim("GET", "/Users?count=0"))).Resources).toEqual([]);
  });
  it("finds by userName, externalId, email and id, and answers an empty list otherwise", async () => {
    const { id } = await add("bea");
    for (const filter of ['userName eq "BEA@x.test"', 'externalId eq "ext-bea"', 'emails[type eq "work"].value eq "bea@x.test"', `id eq "${id}"`]) {
      expect((await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent(filter)}`))).Resources.map((r: any) => r.id)).toEqual([id]);
    }
    // An address that is only the userName is not in `emails`, so a filter on emails does not find it.
    const { id: plain } = await add("cy", { emails: [] });
    expect((await account(plain)).email).toBe("cy@x.test");
    expect((await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent('emails.value eq "cy@x.test"')}`))).totalResults).toBe(0);
    expect(await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent(`userName eq "x' OR 1=1 --"`)}`))).toMatchObject({ totalResults: 0, Resources: [] });
  });
  it("takes over a member who was here first, admins included, and keeps their role", async () => {
    const { member } = await createMember(env, { name: "Ada Old", email: "ada@x.test", role: "admin" });
    await createMember(env, { name: "No Email" });
    const found = await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "ada@x.test"')}`));
    expect(found.Resources[0]).toMatchObject({ id: member.userId, active: true });
    expect((await jsonOf(await scim("GET", "/Users"))).totalResults).toBe(1);
    const res = await scim("PATCH", `/Users/${member.userId}`, { Operations: [{ op: "Add", path: "externalId", value: "e1" }] });
    expect(await jsonOf(res)).toMatchObject({ externalId: "e1", userName: "ada@x.test" });
    expect(await account(member.userId)).toMatchObject({ name: "Ada Old", role: "admin", suspended: 0 });
  });
});

describe("switching off", () => {
  it.each([["Entra", active("False")], ["Okta", { Operations: [{ op: "replace", value: { active: false } }] }]])("%s's request cuts off the token, sessions, invites and connected tools at once", async (_who, body) => {
    const { member, token } = await createMember(env, { name: "Bea", email: "bea@x.test" });
    await run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('s', ?, 'oidc', 1, 9999999999999)`, member.userId);
    await run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES ('i', ?, ?, 9999999999999)`, member.userId, owner);
    expect((await call("GET", "/list", token)).status).toBe(200);
    expect(await jsonOf(await scim("PATCH", `/Users/${member.userId}`, body))).toMatchObject({ active: false });
    expect((await call("GET", "/list", token)).status).not.toBe(200);
    expect(await rows(`SELECT expires_at FROM sessions`)).toEqual([{ expires_at: 0 }]);
    expect(await rows(`SELECT 1 FROM sign_in_invites`)).toEqual([]);
    const { resolveIdentityByUserId } = await import("../../src/lib/identity");
    expect(await resolveIdentityByUserId(env, member.userId)).toBeNull(); // what every /mcp call from a connected tool asks
  });
  it("works through PUT, and PUT without active changes nobody's access", async () => {
    const { id } = await add("bea");
    expect((await jsonOf(await scim("PUT", `/Users/${id}`, user("bea", { active: false })))).active).toBe(false);
    const { active: _drop, ...silent } = user("bea");
    expect((await jsonOf(await scim("PUT", `/Users/${id}`, silent))).active).toBe(false);
    expect((await jsonOf(await scim("PUT", `/Users/${id}`, user("bea")))).active).toBe(true);
  });
  it("cannot lift an admin's suspension, even one laid over its own", async () => {
    const { id } = await add("bea");
    await setMemberSuspended(env, owner, id, true);
    expect((await jsonOf(await scim("PATCH", `/Users/${id}`, active(true)))).active).toBe(false);
    await setMemberSuspended(env, owner, id, false);
    await scim("PATCH", `/Users/${id}`, active(false));
    await setMemberSuspended(env, owner, id, true); // an admin confirms it
    expect((await jsonOf(await scim("PATCH", `/Users/${id}`, active("True")))).active).toBe(false);
    await scim("PATCH", `/Users/${id}`, active(false)); // the sync agreeing does not make it the sync's
    expect((await jsonOf(await scim("PATCH", `/Users/${id}`, active(true)))).active).toBe(false);
  });
  it.each([
    ["PUT", { ...user("bea"), emails: [{ value: 42 }], active: false }],
    ["PUT", { active: "False" }],
    ["PUT", { active: false, Operations: [], emails: 7, displayName: 7 }],
    ["PATCH", { Operations: [{ op: "replace", path: "userName", value: "" }, { op: "Replace", path: "active", value: "False" }] }],
    ["PATCH", { Operations: [{ op: "move", path: "x" }, { op: "replace", value: { active: false, name: 7 } }] }],
    ["PATCH", { Operations: [{ op: "replace", path: "displayName[", value: "x" }, { op: "replace", path: "active", value: false }] }],
  ])("happens even when the rest of a %s cannot be read, and says what was wrong", async (method, body) => {
    const { id } = await add("bea");
    expect((await scim(method, `/Users/${id}`, body)).status).toBe(400);
    expect((await account(id)).suspended).toBe(1);
  });
  it("never changes the owner, answers with a success so the directory stops asking, and records it once a day", async () => {
    await run(`UPDATE users SET email = 'boss@x.test' WHERE id = ?`, owner);
    const before = await rows(`SELECT * FROM users`);
    // Nothing about the owner in the answer: not the name, the address, the status or the dates.
    for (const body of [active(false), active(true), {}]) {
      const res = await scim("PATCH", `/Users/${owner}`, body);
      expect([res.status, await res.text()]).toEqual([204, ""]);
    }
    const location = expect.stringContaining(`/scim/v2/Users/${owner}`);
    const schemas = ["urn:ietf:params:scim:schemas:core:2.0:User"];
    for (const [sent, back] of [[{ userName: "x" }, { userName: "x" }], [{ userName: "x", active: false, displayName: "Nobody" }, { userName: "x", active: false, displayName: "Nobody" }]]) {
      const res = await scim("PUT", `/Users/${owner}`, sent);
      expect([res.status, await jsonOf(res)]).toEqual([200, { schemas, id: owner, ...back, meta: { resourceType: "User", location } }]);
    }
    expect((await scim("DELETE", `/Users/${owner}`)).status).toBe(204);
    // A read answers as for someone who is not here, by id and in lists and searches.
    const read = async (id: string) => { const res = await scim("GET", `/Users/${id}`); return [res.status, (await res.text()).replaceAll(id, "ID")]; };
    expect(await read(owner)).toEqual(await read("usr-nobody"));
    expect((await read(owner))[0]).toBe(404);
    for (const query of ["", `?filter=${encodeURIComponent(`id eq "${owner}"`)}`]) expect((await jsonOf(await scim("GET", `/Users${query}`))).totalResults).toBe(0);
    expect(await rows(`SELECT * FROM users`)).toEqual(before);
    expect(await rows(`SELECT * FROM scim_users`)).toEqual([]);
    const recorded = async () => { await Promise.all(pending); return rows(`SELECT event, target_user_id, payload FROM admin_events WHERE event NOT IN ('scim_token_created', 'used_by_set')`); };
    const one = { event: "owner_change_refused", target_user_id: owner, payload: `{"via":"scim"}` };
    expect(await recorded()).toEqual([one]);
    await run(`UPDATE admin_events SET created_at = created_at - 86400001`);
    await scim("DELETE", `/Users/${owner}`);
    expect(await recorded()).toEqual([one, one]);
  });
  it("nor whoever became the owner while the request was on its way", async () => {
    const { member } = await createMember(env, { name: "Ada", email: "ada@x.test", role: "admin" });
    await createMember(env, { name: "Erin", role: "admin" });
    await run(`UPDATE users SET created_at = 5 WHERE id = ?`, member.userId);
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, owner);
    const record = vi.fn();
    await expect(deletePerson(env, owner, member.userId, record)).rejects.toMatchObject({ status: 404 });
    await expect(changePerson(env, owner, member.userId, false, (profile) => ({ profile }), record, async () => false)).rejects.toMatchObject({ status: 404 });
    expect((await account(member.userId)).suspended).toBe(0);
    expect(record).not.toHaveBeenCalled();
    expect((await scim("GET", "/Users")).status).toBe(401); // the token was the last owner's
  });
  it("refuses the last active admin and says so", async () => {
    const { member } = await createMember(env, { name: "Ada", email: "ada@x.test", role: "admin" });
    await run(`UPDATE users SET suspended = 1 WHERE id = ?`, owner);
    for (const [method, body] of [["PATCH", active(false)], ["DELETE", undefined]] as const) {
      const res = await scim(method, `/Users/${member.userId}`, body);
      expect(res.status).toBe(400);
      expect((await jsonOf(res)).detail).toContain("last active admin");
    }
    expect((await account(member.userId)).suspended).toBe(0);
    expect((await scim("GET", `/Users/${member.userId}`)).status).toBe(200);
  });
  it("is not held up by stored emails that clash", async () => {
    const both = [await createMember(env, { name: "Bea", email: "bea@x.test" }), await createMember(env, { name: "Other Bea" })];
    await run(`UPDATE users SET email = 'BEA@x.test' WHERE id = ?`, both[1].member.userId); // from before addresses were compared in any case
    for (const { member } of both) {
      expect((await scim("PATCH", `/Users/${member.userId}`, active(false))).status).toBe(200);
      expect((await account(member.userId)).suspended).toBe(1);
    }
  });
  it("happens, and is recorded, even when the same request is refused for its name or address", async () => {
    await add("ann");
    for (const [name, email, status] of [["bea", "ann@x.test", 409], ["cy", "nope", 400]] as const) {
      const { id } = await add(name);
      expect((await scim("PUT", `/Users/${id}`, user(name, { emails: [{ value: email }], active: false }))).status).toBe(status);
      expect(await account(id)).toMatchObject({ suspended: 1, email: `${name}@x.test` });
      await Promise.all(pending);
      expect(await rows(`SELECT 1 FROM admin_events WHERE target_user_id = ? AND event = 'member_suspended'`, id)).toHaveLength(1);
    }
  });
});

describe("an address changed here", () => {
  const change = async (id: string, email: string) => expect((await call("POST", "/team/profile", OWNER, { id, email })).status).toBe(200);
  const waysIn = async (id: string) => [await rows(`SELECT 1 FROM user_identities WHERE user_id = ?`, id), await rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, id), (await rows(`SELECT email_confirmed AS e FROM users WHERE id = ?`, id))[0].e];
  const byName = async (name: string) => (await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent(`userName eq "${name}"`)}`))).Resources.map((r: any) => r.id);

  it("leaves somebody the directory sent the same person, under both addresses, and is not undone by the next sync", async () => {
    const { id } = await add("bea");
    await change(id, "bea.new@x.test");
    expect(await byName("bea@x.test")).toEqual([id]);
    expect((await scim("PUT", `/Users/${id}`, user("bea"))).status).toBe(200);
    expect((await account(id)).email).toBe("bea.new@x.test");
    for (const name of ["bea", "bea.new"]) expect([name, (await scim("POST", "/Users", user(name, { externalId: "other" }))).status]).toEqual([name, 409]);
    expect(await waysIn(id)).toEqual([[], [], ""]);
  });
  it("makes the old address somebody new, without a way in, where the directory never sent this person", async () => {
    const { member } = await createMember(env, { name: "Cy", email: "cy@x.test" });
    await run(`UPDATE users SET email_confirmed = 'cy@x.test' WHERE id = ?`, member.userId);
    await change(member.userId, "cy.new@x.test");
    expect([await byName("cy@x.test"), await byName("cy.new@x.test")]).toEqual([[], [member.userId]]);
    const res = await scim("POST", "/Users", user("cy"));
    const { id } = await jsonOf(res);
    expect([res.status, id === member.userId]).toEqual([201, false]);
    for (const who of [id, member.userId]) expect(await waysIn(who)).toEqual([[], [], ""]);
    // The new one is the account that is here, and the sync adds no way in to it.
    expect((await scim("PUT", `/Users/${member.userId}`, user("cy.new"))).status).toBe(200);
    expect(await waysIn(member.userId)).toEqual([[], [], ""]);
  });
});

describe("an address the directory changes", () => {
  const open = (id: string, secret = "i") => run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, 9999999999999)`, secret, id, owner);
  const left = async () => (await rows(`SELECT token_hash AS t FROM sign_in_invites ORDER BY 1`)).map((r) => r.t);
  const told = async (id: string) => { await Promise.all(pending); return (await rows(`SELECT payload FROM admin_events WHERE target_user_id = ? AND event = 'member_profile_updated' ORDER BY rowid`, id)).map((r) => JSON.parse(r.payload)); };
  const mail = (value: string) => ({ Operations: [{ op: "replace", path: 'emails[type eq "work"].value', value }] });

  it.each([
    ["PATCH", (_: string) => mail("bea.new@x.test")], ["PUT", (_: string) => user("bea", { emails: [{ value: "bea.new@x.test", type: "work", primary: true }] })],
  ])("ends their unused invites with %s, no others, and the activity log says so", async (method, body) => {
    const [{ id }, { id: cy }] = [await add("bea"), await add("cy")];
    await open(id); await open(id, "j"); await open(cy, "cys");
    await run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at, used_at) VALUES ('used', ?, ?, 9999999999999, 5)`, id, owner);
    expect((await scim(method, `/Users/${id}`, body(id))).status).toBe(200);
    expect((await account(id)).email).toBe("bea.new@x.test");
    expect(await left()).toEqual(["cys", "used"]);
    expect(await told(id)).toEqual([{ via: "scim", email: true, invites: 2 }]);
  });
  it("ends nothing when it is the same one, also in other letters, when only the name is another one, or when it is what the account has already", async () => {
    const { id } = await add("bea");
    await open(id);
    for (const body of [user("bea"), user("bea", { displayName: "Beatrice" }), user("bea", { displayName: "Beatrice", emails: [{ value: "BEA@x.test", type: "work", primary: true }] })]) {
      expect((await scim("PUT", `/Users/${id}`, body)).status).toBe(200);
    }
    await run(`UPDATE users SET email = 'here@x.test' WHERE id = ?`, id);
    await open(id, "for the new one");
    expect((await scim("PATCH", `/Users/${id}`, mail("here@x.test"))).status).toBe(200);
    expect(await left()).toEqual(["for the new one", "i"]);
    expect((await told(id)).filter((p) => p.invites || p.email)).toEqual([]);
  });
  it("ends nothing when it is refused, or when somebody else changed them in between", async () => {
    const { id } = await add("bea"); await add("ann");
    await open(id);
    expect((await scim("PATCH", `/Users/${id}`, mail("ann@x.test"))).status).toBe(409);
    // Every try finds the row changed since it was read.
    const batch = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "batch").mockImplementation(async (statements) => {
      await run(`UPDATE scim_users SET profile = json_set(profile, '$.x', hex(randomblob(4))) WHERE user_id = ?`, id);
      return batch(statements as any) as any;
    });
    expect((await scim("PATCH", `/Users/${id}`, mail("bea.new@x.test"))).status).toBe(503);
    vi.restoreAllMocks();
    expect([(await account(id)).email, await left()]).toEqual(["bea@x.test", ["i"]]);
  });
  const found = async (email: string) => (await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent(`emails.value eq "${email}"`)}`))).Resources.map((r: any) => r.id);
  const NO_ADDRESS: [string, string, unknown][] = [
    ["a PUT without emails", "PUT", user("bea", { emails: undefined, displayName: "B" })], ["an empty list", "PUT", user("bea", { emails: [], displayName: "B" })], ["an empty value", "PUT", user("bea", { emails: [{ value: "" }] })],
    ["null", "PUT", user("bea", { emails: null })], ["a PATCH that removes it", "PATCH", { Operations: [{ op: "remove", path: "emails" }] }], ["a PATCH to nothing", "PATCH", mail("")],
    ["another userName too", "PUT", user("else", { emails: [] })],
  ];
  it.each(NO_ADDRESS)("stays when it sends none: %s", async (_what, method, body) => {
    const { id } = await add("bea", { emails: [{ value: "bea.mail@x.test", type: "work", primary: true }] });
    await run(`UPDATE users SET email_confirmed = email, email_confirmed_at = 5 WHERE id = ?`, id);
    await open(id);
    const res = await scim(method, `/Users/${id}`, body);
    expect([res.status, (await jsonOf(res)).emails[0].value]).toEqual([200, "bea.mail@x.test"]);
    expect(await rows(`SELECT email, email_confirmed FROM users WHERE id = ?`, id)).toEqual([{ email: "bea.mail@x.test", email_confirmed: "bea.mail@x.test" }]);
    expect([await found("bea.mail@x.test"), await left()]).toEqual([[id], ["i"]]);
    // The next one it sends counts again.
    expect((await scim("PATCH", `/Users/${id}`, mail("new@x.test"))).status).toBe(200);
    expect((await account(id)).email).toBe("new@x.test");
  });
  it("is answered as it is stored when it was changed here and the directory sends none", async () => {
    const { id } = await add("bea");
    await run(`UPDATE users SET email = 'here@x.test' WHERE id = ?`, id);
    const res = await jsonOf(await scim("PUT", `/Users/${id}`, user("bea", { emails: [] })));
    expect([res.emails[0].value, (await account(id)).email, await found("here@x.test")]).toEqual(["here@x.test", "here@x.test", [id]]);
  });
  it("may be missing for a new person, and the one they enter themselves then stays", async () => {
    const res = await scim("POST", "/Users", user("cy", { userName: "cy", emails: [] }));
    const { id, emails } = await jsonOf(res);
    expect([res.status, emails, (await account(id)).email]).toEqual([201, undefined, null]);
    await run(`UPDATE users SET email = 'cy.own@x.test' WHERE id = ?`, id);
    const again = await jsonOf(await scim("PUT", `/Users/${id}`, user("cy", { userName: "cy", displayName: "Cy", emails: [] })));
    expect([again.emails[0].value, (await account(id)).email, await found("cy.own@x.test")]).toEqual(["cy.own@x.test", "cy.own@x.test", [id]]);
  });
  it("that is only the userName goes with the userName", async () => {
    const { id } = await add("bea", { emails: [] });
    expect((await scim("PUT", `/Users/${id}`, user("bee", { emails: [] }))).status).toBe(200);
    expect((await account(id)).email).toBe("bee@x.test");
    // One entered here stays while the userName is the same.
    await run(`UPDATE users SET email = 'here@x.test' WHERE id = ?`, id);
    expect((await scim("PUT", `/Users/${id}`, user("bee", { emails: [], displayName: "B" }))).status).toBe(200);
    expect((await account(id)).email).toBe("here@x.test");
    await run(`UPDATE users SET email = 'bee@x.test' WHERE id = ?`, id);
    // Not to nothing, with one that is no address.
    const res = await jsonOf(await scim("PUT", `/Users/${id}`, user("bee", { userName: "bee", emails: [] })));
    expect([res.emails[0].value, (await account(id)).email]).toEqual(["bee@x.test", "bee@x.test"]);
  });
  it.each([["PATCH", { Operations: [{ op: "replace", path: "displayName", value: "B" }] }], ["PUT", user("bea", { emails: [], displayName: "B" })]])("goes with the userName also after %s changed only the name", async (method, body) => {
    const { id } = await add("bea", { emails: [] });
    await open(id);
    expect((await scim(method, `/Users/${id}`, body)).status).toBe(200);
    expect([(await account(id)).email, await left()]).toEqual(["bea@x.test", ["i"]]);
    expect((await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "replace", path: "userName", value: "bee@x.test" }] })).status).toBe(200);
    expect([(await account(id)).email, await left()]).toEqual(["bee@x.test", []]);
  });
  it("stays for somebody who was here first too", async () => {
    const { member } = await createMember(env, { name: "Ada", email: "ada@x.test" });
    expect((await scim("PUT", `/Users/${member.userId}`, user("ada", { userName: "ada", emails: [] }))).status).toBe(200);
    expect((await account(member.userId)).email).toBe("ada@x.test");
  });
});

describe("deleting", () => {
  it("says so when it can suspend someone but not hide them", async () => {
    await add("bea");
    const { member } = await createMember(env, { name: "Other Bea" });
    await run(`UPDATE users SET email = 'BEA@x.test' WHERE id = ?`, member.userId);
    const res = await scim("DELETE", `/Users/${member.userId}`);
    expect([res.status, (await account(member.userId)).suspended]).toEqual([409, 1]);
  });
  it("suspends and hides the person, erases nothing, and adding them again brings the same person back", async () => {
    const { id } = await add("bea");
    const [{ workspace_id: personal }] = await rows(`SELECT m.workspace_id FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal' WHERE m.user_id = ?`, id);
    await run(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES ('e1', 'hers', '[]', 'test', 1, 1, '[]', ?, ?)`, personal, id);
    const res = await scim("DELETE", `/Users/${id}`);
    expect([res.status, await res.text()]).toEqual([204, ""]);
    expect((await account(id))).toMatchObject({ suspended: 1, removed_at: null });
    expect(await rows(`SELECT id FROM entries`)).toEqual([{ id: "e1" }]);
    for (const [method, body] of [["GET", undefined], ["DELETE", undefined], ["PATCH", active(true)]] as const) expect((await scim(method, `/Users/${id}`, body)).status).toBe(404);
    expect((await jsonOf(await scim("GET", "/Users"))).totalResults).toBe(0);
    expect(await add("bea")).toMatchObject({ id, active: true });
  });
  it("leaves someone deleted when their return is refused, so a corrected one works", async () => {
    await add("ann");
    const { id } = await add("bea");
    await scim("DELETE", `/Users/${id}`);
    expect((await scim("POST", "/Users", user("bea", { emails: [{ value: "ann@x.test" }] }))).status).toBe(409);
    expect((await scim("GET", `/Users/${id}`)).status).toBe(404);
    expect((await account(id)).suspended).toBe(1);
    expect(await add("bea", { displayName: "Bea Back" })).toMatchObject({ id, active: true, displayName: "Bea Back" });
  });
  it("changes nothing when it refuses the last active admin", async () => {
    const { member } = await createMember(env, { name: "Ada", email: "ada@x.test", role: "admin" });
    await run(`UPDATE users SET suspended = 1 WHERE id = ?`, owner);
    expect((await scim("PUT", `/Users/${member.userId}`, user("ada", { displayName: "Changed", active: false }))).status).toBe(400);
    expect(await account(member.userId)).toMatchObject({ name: "Ada", suspended: 0 });
  });
  it("gives a reused userName a new account, never the last holder's", async () => {
    const old = await add("bea");
    await scim("DELETE", `/Users/${old.id}`);
    for (const externalId of ["someone-else", undefined]) {
      const next = await jsonOf(await scim("POST", "/Users", user("bea", { externalId })));
      expect(next.id).not.toBe(old.id);
      expect(await account(next.id)).toMatchObject({ suspended: 0, email: "bea@x.test" });
      expect(await account(old.id)).toMatchObject({ suspended: 1, email: null });
      await scim("DELETE", `/Users/${next.id}`);
    }
  });
  it("leaves the last holder as they were when the new account cannot be made", async () => {
    await add("ann");
    const { id } = await add("bea");
    await scim("DELETE", `/Users/${id}`);
    expect((await scim("POST", "/Users", user("bea", { externalId: "someone-else", emails: [{ value: "ann@x.test" }] }))).status).toBe(409);
    expect(await account(id)).toMatchObject({ suspended: 1, email: "bea@x.test" });
    expect(await rows(`SELECT 1 FROM users`)).toHaveLength(3);
    expect(await add("bea")).toMatchObject({ id, active: true });
  });
  it("brings someone back switched off when told to, even if an admin had switched them on", async () => {
    const { id } = await add("bea");
    await scim("DELETE", `/Users/${id}`);
    await setMemberSuspended(env, owner, id, false);
    expect(await add("bea", { active: false })).toMatchObject({ id, active: false });
  });
  it("refuses a reused userName while an admin has the last holder switched on, and leaves them as they are", async () => {
    const { id } = await add("bea");
    await scim("DELETE", `/Users/${id}`);
    await setMemberSuspended(env, owner, id, false);
    expect((await scim("POST", "/Users", user("bea", { externalId: "someone-else" }))).status).toBe(409);
    expect(await account(id)).toMatchObject({ suspended: 0, email: "bea@x.test" });
    expect(await add("bea")).toMatchObject({ id, active: true }); // their own return still finds them
  });
  it("does not let a return undo an admin's suspension", async () => {
    const { id } = await add("bea");
    await scim("DELETE", `/Users/${id}`);
    await setMemberSuspended(env, owner, id, true);
    expect(await add("bea")).toMatchObject({ id, active: false });
  });
});

describe("changing people", () => {
  it("writes only what changed, so a name an admin edited survives", async () => {
    const { id } = await add("bea");
    await run(`UPDATE users SET name = 'Bea (Sales)' WHERE id = ?`, id);
    await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: 'emails[type eq "work"].value', value: "b2@x.test" }] });
    expect(await account(id)).toMatchObject({ name: "Bea (Sales)", email: "b2@x.test" });
    await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: "displayName", value: "Bea Jones" }] });
    expect((await account(id)).name).toBe("Bea Jones");
  });
  it("refuses someone else's userName or email, and an address that is not one, and changes nothing", async () => {
    await add("ann");
    const { id } = await add("bea");
    for (const [path, value, status] of [["userName", "ANN@x.test", 409], ["emails", [{ value: "ann@x.test" }], 409], ["emails", [{ value: "nope" }], 400], ["emails", [{ value: " " }], 400]] as const) {
      expect((await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "replace", path, value }] })).status).toBe(status);
    }
    expect(await jsonOf(await scim("GET", `/Users/${id}`))).toMatchObject({ userName: "bea@x.test", emails: [{ value: "bea@x.test" }] });
  });
});

describe("requests that overlap", () => {
  /** Runs `between` once, just before the next batch that `matches`: another request getting there first. */
  function interleave(matches: RegExp, between: () => Promise<unknown>) {
    const { batch, prepare } = sqlite.db as any;
    const sql = new WeakMap<object, string>();
    let done = false;
    const tag = (statement: any, text: string): any => {
      sql.set(statement, text);
      const bind = statement.bind.bind(statement);
      statement.bind = (...args: unknown[]) => tag(bind(...args), text);
      return statement;
    };
    (sqlite.db as any).prepare = (text: string) => tag(prepare.call(sqlite.db, text), text);
    (sqlite.db as any).batch = async (statements: object[]) => {
      if (!done && statements.some((x) => matches.test(sql.get(x) ?? ""))) { done = true; await between(); }
      return batch.call(sqlite.db, statements);
    };
    return () => done;
  }
  const set = (path: string, value: unknown) => ({ Operations: [{ op: "Replace", path, value }] });

  it("keeps both of two changes to different things", async () => {
    const { id } = await add("bea");
    const ran = interleave(/UPDATE scim_users SET user_name/, () => scim("PATCH", `/Users/${id}`, set("externalId", "new-ext")));
    expect((await scim("PATCH", `/Users/${id}`, set("displayName", "Bea Jones"))).status).toBe(200);
    expect(ran()).toBe(true);
    expect(await jsonOf(await scim("GET", `/Users/${id}`))).toMatchObject({ externalId: "new-ext", displayName: "Bea Jones" });
    expect((await account(id)).name).toBe("Bea Jones");
  });
  it("switches nobody off when a return loses to another one", async () => {
    const { id } = await add("bea");
    await scim("DELETE", `/Users/${id}`);
    vi.spyOn(Date, "now").mockReturnValue(Date.now()); // in the same millisecond, too
    let won: Response | undefined;
    interleave(/deleted_at = NULL/, async () => { won = await scim("POST", "/Users", user("bea")); });
    const lost = await scim("POST", "/Users", user("bea", { active: false }));
    vi.restoreAllMocks();
    expect([won!.status, lost.status, (await account(id)).suspended]).toEqual([201, 503, 0]);
  });
  it("cannot leave a deleted person switched on", async () => {
    const { id } = await add("bea");
    const ran = interleave(/SET suspended = 0/, () => scim("DELETE", `/Users/${id}`));
    await scim("PATCH", `/Users/${id}`, active(true)); // read them as there, then lost to the delete
    expect(ran()).toBe(true);
    expect((await account(id)).suspended).toBe(1);
  });
});

describe("the edges", () => {
  it("records what the sync did, with no person as the actor", async () => {
    const { id } = await add("bea");
    await scim("PATCH", `/Users/${id}`, active(false));
    await scim("PATCH", `/Users/${id}`, active(false));
    await scim("PATCH", `/Users/${id}`, active(true));
    await scim("DELETE", `/Users/${id}`);
    await Promise.all(pending);
    const events = await rows(`SELECT event, actor_id, payload FROM admin_events WHERE target_user_id = ? ORDER BY rowid`, id);
    expect(events.map((e) => e.event)).toEqual(["member_created", "member_suspended", "member_unsuspended", "member_suspended"]);
    expect(new Set(events.map((e) => e.actor_id + e.payload))).toEqual(new Set(['{"via":"scim"}']));
    expect(await rows(`SELECT actor_id FROM admin_events WHERE event = 'scim_token_created'`)).toEqual([{ actor_id: owner }]);
  });
  it("answers the discovery and group requests providers start with", async () => {
    expect(await jsonOf(await scim("GET", "/ServiceProviderConfig"))).toMatchObject({ patch: { supported: true }, bulk: { supported: false } });
    expect((await jsonOf(await scim("GET", "/Schemas"))).Resources[0].id).toBe("urn:ietf:params:scim:schemas:core:2.0:User");
    expect((await jsonOf(await scim("GET", "/ResourceTypes"))).totalResults).toBe(2);
    expect(await jsonOf(await scim("GET", "/Groups?startIndex=1&count=100"))).toMatchObject({ totalResults: 0 });
    expect((await scim("POST", "/Groups", {})).status).toBe(400);
  });
  it("stops reading a body with no stated length once it is too long", async () => {
    let sent = 0;
    const body = new ReadableStream({ pull(c) { sent += 16_384; c.enqueue(new TextEncoder().encode("x".repeat(16_384))); } });
    const res = await worker.fetch(new Request("https://ms.test/scim/v2/Users", { method: "POST", body, duplex: "half", headers: { Authorization: `Bearer ${sync}` } } as RequestInit), env, ctx);
    expect(res.status).toBe(413);
    expect(sent).toBeLessThan(200_000);
  });
  it("refuses bad requests in SCIM's own form", async () => {
    for (const [method, path, body, status] of [
      ["POST", "/Users", "{", 400], ["POST", "/Users", JSON.stringify({ userName: "x".repeat(70_000) }), 413], ["GET", "/Users?count=ten", undefined, 400],
      ["GET", "/Users?filter=x", undefined, 400], ["GET", "/Nope", undefined, 404], ["GET", "/Users/a/b", undefined, 404], ["GET", "/Users/%E0%A4%A", undefined, 404], ["PUT", "/Users", {}, 404],
    ] as const) {
      const res = await scim(method, path, body);
      expect([path, res.status]).toEqual([path, status]);
      expect((await jsonOf(res)).schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);
    }
  });
});
