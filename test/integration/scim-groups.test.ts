/** Directory groups through the real Worker and a real SQLite: what providers send, and who ends up in which locker. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { openTestD1 } from "../helpers/open-test-d1";
import type { SqliteD1 } from "../helpers/sqlite-d1";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap, type TenantRoots } from "../../src/lib/tenancy";
import { addTeamMember, createMember, createTeam, removeMember, removeTeamMember, setMemberSuspended, setTeamRole } from "../../src/lib/team-admin";
import { claimTeamDeletion } from "../../src/teams/delete";
import { requireIdentity, type Identity } from "../../src/lib/identity";
import type { Env } from "../../src/env";

const OWNER = "test-token";
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
let sqlite: SqliteD1;
let env: Env;
let roots: TenantRoots;
let owner: string;
let sync: string;
let sales: string;

function call(method: string, path: string, token: string | null, body?: unknown): Promise<Response> {
  return worker.fetch(new Request(`https://ms.test${path}`, {
    method, headers: { ...(token && { Authorization: `Bearer ${token}` }) }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
}
const scim = (method: string, path: string, body?: unknown) => call(method, `/scim/v2${path}`, sync, body);
const settings = (method: string, path = "", body?: unknown) => call(method, `/settings/scim${path}`, OWNER, body);
const jsonOf = (res: Response) => res.json() as Promise<any>;
const rows = async (sql: string, ...args: unknown[]) => ((await sqlite.db.prepare(sql).bind(...args).all()) as { results: any[] }).results;
const run = (sql: string, ...args: unknown[]) => sqlite.db.prepare(sql).bind(...args).run();
const add = async (name: string): Promise<string> => (await jsonOf(await scim("POST", "/Users", { userName: `${name.replace(/[^\w.-]/g, "")}@x.test`, externalId: `ext-${name}`, displayName: name, active: true }))).id;
const values = (ids: string[]) => ids.map((value) => ({ $ref: null, value }));
const group = async (name: string, ids?: string[]): Promise<string> => (await jsonOf(await scim("POST", "/Groups", {
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group", "http://schemas.microsoft.com/2006/11/ResourceManagement/ADSCIM/2.0/Group"],
  externalId: `ext-${name}`, displayName: name, meta: { resourceType: "Group" }, ...(ids && { members: values(ids) }),
}))).id;
const patch = (id: string, ...Operations: unknown[]) => scim("PATCH", `/Groups/${id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations });
const enter = (id: string, ...ids: string[]) => patch(id, { op: "Add", path: "members", value: values(ids) });
const leave = (id: string, ...ids: string[]) => patch(id, { op: "Remove", path: "members", value: values(ids) });
const link = async (id: string, locker = sales) => jsonOf(await settings("PUT", `/groups/${id}`, { locker, role: "member" }));
const active = (id: string, value: unknown) => scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: "active", value }] });
/** Who is in a locker, without the owner. */
const inside = async (locker = sales): Promise<string[]> => (await rows(`SELECT user_id FROM memberships WHERE workspace_id = ? AND user_id <> ? ORDER BY user_id`, locker, owner)).map((r) => r.user_id);
const inGroup = async (id: string): Promise<string[]> => (await jsonOf(await scim("GET", `/Groups/${id}`))).members.map((m: any) => m.value);
const events = (like = "team_member_%") => rows(`SELECT actor_id, target_user_id, workspace_id, event, payload FROM admin_events WHERE event LIKE ? ORDER BY rowid`, like);
const sorted = (...ids: string[]) => ids.sort();

afterEach(() => sqlite.close());
beforeEach(async () => {
  resetDatabaseInit();
  sqlite = await openTestD1();
  env = makeTestEnv(sqlite.db as any, { AUTH_TOKEN: OWNER, OAUTH_KV: makeMemoryKV() } as any) as unknown as Env;
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  owner = roots.ownerUserId;
  pending.length = 0;
  sync = (await jsonOf(await settings("POST"))).token;
  sales = (await createTeam(env, owner, "Sales")).id;
});

describe("what providers send", () => {
  it("a person's name is one line here, when they are added and when they are renamed", async () => {
    const id = await add("Ada\r\n=1");
    const shown = async () => (await rows(`SELECT name FROM users WHERE id = ?`, id))[0].name;
    expect(await shown()).toBe("Ada =1");
    expect((await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: "displayName", value: "Ada\n\t+2" }] })).status).toBe(200);
    expect(await shown()).toBe("Ada +2");
    expect((await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: "displayName", value: "Ada https://a.example" }] })).status).toBe(200);
    expect(await shown()).toBe("Ada https a.example");
    // Nothing left to show: refused, and nobody is added.
    const before = (await rows(`SELECT id FROM users`)).length;
    expect((await scim("POST", "/Users", { userName: "\u202E\u200F", active: true })).status).toBe(400);
    expect((await rows(`SELECT id FROM users`)).length).toBe(before);
  });

  it("a PUT clears the external ID, a patch with a path nobody can read changes nothing, and the schema says when people are listed", async () => {
    const id = await group("Ops");
    const now = async () => (await jsonOf(await scim("GET", `/Groups/${id}`)));
    const bad = await patch(id, { op: "replace", path: "displayName", value: "Other" }, { op: "replace", path: "displayName[", value: "x" });
    expect([bad.status, (await jsonOf(bad)).scimType]).toEqual([400, "invalidPath"]);
    expect(await now()).toMatchObject({ displayName: "Ops", externalId: "ext-Ops" });
    expect((await scim("PUT", `/Groups/${id}`, { displayName: "Ops", externalId: null })).status).toBe(200);
    expect((await now()).externalId ?? null).toBeNull();
    const schema = await jsonOf(await scim("GET", "/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group"));
    expect(schema.attributes.find((a: any) => a.name === "members").returned).toBe("request");
  });

  it("a list with the people in it is shorter, and going on after it leaves no group out", async () => {
    for (let i = 0; i < 12; i++) await group(`Group ${i}`);
    const seen: string[] = [];
    for (let start = 1; ;) {
      const page = await jsonOf(await scim("GET", `/Groups?attributes=members&count=100&startIndex=${start}`));
      expect([page.totalResults, page.itemsPerPage]).toEqual([12, page.Resources.length]);
      if (!page.Resources.length) break;
      expect(page.Resources.length).toBeLessThanOrEqual(10);
      seen.push(...page.Resources.map((g: any) => g.id)); start += page.itemsPerPage;
    }
    expect(new Set(seen).size).toBe(12);
    expect(seen).toHaveLength(12);
  });

  it("makes, finds, reads, renames and deletes a group, as Entra does it", async () => {
    const res = await scim("POST", "/Groups", { externalId: "8aa1", displayName: "Sales team", members: [] });
    const made = await jsonOf(res);
    expect([res.status, res.headers.get("location")]).toEqual([201, `https://ms.test/scim/v2/Groups/${made.id}`]);
    expect(made).toMatchObject({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], externalId: "8aa1", displayName: "Sales team", members: [], meta: { resourceType: "Group" } });
    const again = await scim("POST", "/Groups", { displayName: "SALES team" });
    expect([again.status, (await jsonOf(again)).scimType]).toEqual([409, "uniqueness"]);
    const found = async (filter: string) => (await jsonOf(await scim("GET", `/Groups?excludedAttributes=members&filter=${encodeURIComponent(filter)}`))).Resources.map((g: any) => g.id);
    expect(await found(`displayName eq "sales TEAM"`)).toEqual([made.id]);
    expect(await found(`externalId eq "8aa1"`)).toEqual([made.id]);
    expect(await found(`displayName eq "Nobody"`)).toEqual([]);
    expect((await scim("GET", `/Groups?filter=${encodeURIComponent('members eq "x"')}`)).status).toBe(400);
    expect(await jsonOf(await scim("GET", `/Groups/${made.id}?excludedAttributes=members`))).not.toHaveProperty("members");
    const person = await add("mia");
    await enter(made.id, person);
    for (const only of ["members.value", "urn:ietf:params:scim:schemas:core:2.0:Group:members"]) expect((await jsonOf(await scim("GET", `/Groups/${made.id}?attributes=${only}`))).members, only).toHaveLength(1);
    // Asked for by name, a list has them too, a few groups at a time.
    expect((await jsonOf(await scim("GET", "/Groups?attributes=members"))).Resources[0].members.map((m: any) => m.value)).toEqual([person]);
    expect((await jsonOf(await scim("GET", "/Groups"))).Resources[0]).not.toHaveProperty("members");
    const asked = await scim("PATCH", `/Groups/${made.id}?attributes=displayName`, { Operations: [{ op: "Replace", path: "displayName", value: "Sales" }] });
    expect(asked.status).toBe(200);
    const answer = await jsonOf(asked);
    expect(answer).toMatchObject({ id: made.id, displayName: "Sales" });
    expect(answer).not.toHaveProperty("members");
    const renamed = await patch(made.id, { op: "Replace", path: "displayName", value: "Sellers" });
    expect([renamed.status, await renamed.text()]).toEqual([204, ""]);
    await group("Other");
    expect((await patch(made.id, { op: "Replace", path: "displayName", value: "other" })).status).toBe(409);
    expect((await jsonOf(await scim("GET", `/Groups/${made.id}`))).displayName).toBe("Sellers");
    expect(await jsonOf(await scim("GET", "/Groups?startIndex=2&count=1"))).toMatchObject({ totalResults: 2, startIndex: 2, itemsPerPage: 1 });
    expect((await scim("DELETE", `/Groups/${made.id}`)).status).toBe(204);
    for (const method of ["GET", "DELETE"]) expect((await scim(method, `/Groups/${made.id}`)).status).toBe(404);
    expect((await patch(made.id, { op: "Add", path: "members", value: [] })).status).toBe(404);
  });
  it("takes members in every form Entra and Okta use", async () => {
    const [a, b, c] = [await add("a"), await add("b"), await add("c")];
    const id = await group("G");
    await enter(id, a);
    await patch(id, { op: "remove", path: `members[value eq "${a}"]` }, { op: "add", path: "members", value: [{ value: b, display: "b@x.test" }] });
    expect(await inGroup(id)).toEqual([b]);
    await patch(id, { op: "replace", value: { id, displayName: "G" } }); // Okta, with every change
    expect(await inGroup(id)).toEqual([b]);
    await patch(id, { op: "add", path: "members", value: values([a]) }, { op: "replace", path: "members", value: values([c]) });
    expect(await inGroup(id)).toEqual([c]); // in order: the list came last
    await patch(id, { op: "replace", path: "members", value: values([a, c]) });
    expect(await inGroup(id)).toEqual(sorted(a, c));
    const put = await scim("PUT", `/Groups/${id}`, { displayName: "G2", members: [{ value: b, display: "b" }] });
    expect(await jsonOf(put)).toMatchObject({ displayName: "G2", members: [{ value: b, display: "b", type: "User" }] });
    await scim("PUT", `/Groups/${id}`, { displayName: "G3" }); // says nothing about members
    expect(await inGroup(id)).toEqual([b]);
    expect((await scim("PUT", `/Groups/${id}`, { displayName: "G3", members: [] })).status).toBe(200);
    expect(await inGroup(id)).toEqual([]);
    await enter(id, b);
    await patch(id, { op: "remove", path: "members" });
    expect(await inGroup(id)).toEqual([]);
  });
  it("refuses what it cannot read, and changes nobody", async () => {
    const a = await add("a");
    const id = await group("G", [a]);
    for (const operation of [
      { op: "replace", path: "members", value: null }, { op: "replace", path: "members" }, { op: "remove", path: "members", value: [{}] }, { op: "remove", path: `members[display eq "a"]` },
      { op: "add", path: "members", value: [{ value: 7 }] }, { op: "replace", path: "displayName", value: " " }, { op: "move", path: "members" }, { op: "remove" },
    ]) expect([operation, (await patch(id, operation)).status]).toEqual([operation, 400]);
    expect((await scim("PUT", `/Groups/${id}`, { members: [] })).status).toBe(400);
    // Not "nobody" and not "no change": the sender hears of it, and nobody loses a locker.
    expect(await jsonOf(await scim("PUT", `/Groups/${id}`, { displayName: "G2", members: null }))).toMatchObject({ status: "400", scimType: "invalidValue", detail: expect.stringContaining("[]") });
    expect((await jsonOf(await scim("GET", `/Groups/${id}`))).displayName).toBe("G");
    expect(await jsonOf(await scim("POST", "/Groups", { displayName: "New", members: null }))).toMatchObject({ status: "400", scimType: "invalidValue" });
    expect((await scim("POST", "/Groups", { displayName: "sk-ant-api03-" + "aB3dE5fG7h".repeat(9) + "AA" })).status).toBe(400);
    expect(await inGroup(id)).toEqual([a]);
  });
  it("leaves out an ID nobody has, a removed person and the owner, and takes the rest", async () => {
    const [a, gone] = [await add("a"), await add("gone")];
    await removeMember(env, owner, gone);
    const id = await group("G");
    expect((await enter(id, "not-synced-yet", gone, owner, a)).status).toBe(204);
    expect(await inGroup(id)).toEqual([a]);
    const later = await add("later");
    await enter(id, later, later, a);
    expect(await inGroup(id)).toEqual(sorted(a, later));
  });
  it("is described to a provider that asks, and opens only with the sync's token", async () => {
    expect((await jsonOf(await scim("GET", "/ResourceTypes"))).Resources.map((r: any) => r.endpoint)).toEqual(["/Users", "/Groups"]);
    for (const path of ["/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group", "/ResourceTypes/Group"]) expect((await scim("GET", path)).status).toBe(200);
    for (const token of [null, OWNER]) expect((await call("GET", "/scim/v2/Groups", token)).status).toBe(401);
  });
});

describe("a linked group", () => {
  it("does nothing until it is linked, and then brings in, and takes out only whom it brought in", async () => {
    const [a, b, hand] = [await add("a"), await add("b"), await add("hand")];
    await addTeamMember(env, sales, owner, hand);
    const id = await group("G", [a, hand]);
    expect(await inside()).toEqual([hand]);
    expect(await link(id)).toMatchObject({ ok: true, added: 1, stayed: 0, group: { id, name: "G", role: "member", people: 2, placed: 1, locker: { id: sales, name: "Sales" } } });
    await enter(id, b);
    expect(await inside()).toEqual(sorted(a, b, hand));
    expect(await rows(`SELECT DISTINCT role FROM memberships WHERE workspace_id = ? AND user_id <> ?`, sales, owner)).toEqual([{ role: "member" }]);
    await leave(id, a, hand);
    expect(await inside()).toEqual(sorted(b, hand));
    await scim("DELETE", `/Groups/${id}`);
    expect(await inside()).toEqual([hand]);
    expect((await events()).map((e) => [e.actor_id, e.target_user_id, e.workspace_id, e.event, e.payload])).toEqual([
      ["", a, sales, "team_member_added"], ["", b, sales, "team_member_added"], ["", a, sales, "team_member_removed"], ["", b, sales, "team_member_removed"],
    ].map((e) => [...e, JSON.stringify({ teamId: sales, via: "scim", group: "G" })]));
    expect((await events("group_%")).map((e) => [e.actor_id, e.event, JSON.parse(e.payload)])).toEqual([
      [owner, "group_linked", { teamId: sales, group: "G" }], ["", "group_unlinked", { teamId: sales, group: "G", via: "scim" }],
    ]);
  });
  it("changes nothing the second time", async () => {
    const [a, b] = [await add("a"), await add("b")];
    const id = await group("G");
    await link(id);
    const state = async () => JSON.stringify([await rows(`SELECT * FROM memberships ORDER BY 1, 2`), await rows(`SELECT * FROM scim_group_members ORDER BY 1, 2`), await events("%"), await rows(`SELECT id, default_team, default_share FROM users ORDER BY id`)]);
    for (const change of [() => enter(id, a, b), () => leave(id, b), () => scim("PUT", `/Groups/${id}`, { displayName: "G", members: values([b]) }), () => link(id), () => scim("PATCH", `/Users/${b}`, { Operations: [{ op: "replace", value: { active: false } }] })]) {
      await change();
      await Promise.all(pending);
      const after = await state();
      await change();
      await Promise.all(pending);
      expect(await state()).toBe(after);
    }
  });
  it("lets someone go only when they are out of every group of that locker", async () => {
    const a = await add("a");
    const [one, two] = [await group("One", [a]), await group("Two", [a])];
    await link(one); await link(two);
    await leave(one, a);
    expect(await inside()).toEqual([a]);
    await scim("DELETE", `/Groups/${two}`);
    expect(await inside()).toEqual([]);
  });
  it("takes a suspended person out and brings them back only if they are still in the group", async () => {
    const [a, b, c] = [await add("a"), await add("b"), await add("c")];
    const id = await group("G", [a, b, c]);
    await link(id);
    for (const p of [a, b, c]) await active(p, "False");
    expect(await inside()).toEqual([]);
    await leave(id, b); // while switched off
    for (const p of [a, b]) await active(p, true);
    expect(await inside()).toEqual([a]);
    // The provider deleted them, so they are in no group when it adds them again.
    await scim("DELETE", `/Users/${c}`);
    expect(await add("c")).toBe(c);
    expect(await inside()).toEqual([a]);
    // An admin's own switch does the same.
    await setMemberSuspended(env, owner, a, true);
    expect(await inside()).toEqual([]);
    await enter(id, b, a);
    expect(await inside()).toEqual([b]);
    await setMemberSuspended(env, owner, a, false);
    expect(await inside()).toEqual(sorted(a, b));
  });
  it("leaves the install's owner where they are, suspended or brought back: the setup code has nothing to settle", async () => {
    const [a, b] = [await add("a"), await add("b")];
    const id = await group("G", [a, b]);
    await link(id);
    await active(a, "False");
    const all = () => rows(`SELECT workspace_id, role, by_group FROM memberships WHERE user_id = ? ORDER BY workspace_id`, a);
    const own = await all();
    // The oldest admin is the owner, also while suspended.
    await run(`UPDATE users SET role = 'admin', created_at = 1 WHERE id = ?`, a);
    await setMemberSuspended(env, owner, a, false);
    expect([await all(), await inside()]).toEqual([own, [b]]);
    // Nor does it take them out of one a group had put them in.
    await run(`INSERT INTO memberships (user_id, workspace_id, created_at, by_group) VALUES (?, ?, 1, 1)`, a, sales);
    await leave(id, a);
    await setMemberSuspended(env, owner, a, false);
    expect(await inside()).toEqual(sorted(a, b));
  });
  it("brings back someone the provider adds again as themselves, once it puts them in the group", async () => {
    const a = await add("a");
    const id = await group("G", [a]);
    await link(id);
    await scim("DELETE", `/Users/${a}`);
    expect(await rows(`SELECT * FROM scim_group_members`)).toEqual([]);
    await add("a");
    await enter(id, a);
    expect(await inside()).toEqual([a]);
  });
  it("never touches the install's owner, and never takes out an owner of the locker", async () => {
    const [a, b] = [await add("a"), await add("b")];
    const id = await group("G", [a, b, owner]);
    await link(id);
    await setTeamRole(env, sales, a, "owner", owner);
    await scim("PUT", `/Groups/${id}`, { displayName: "G", members: [] });
    expect(await inside()).toEqual([a]);
    expect(await rows(`SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ? AND role = 'owner'`, sales, owner)).toHaveLength(1);
    // A row written before the owner became the owner changes nothing either.
    await run(`INSERT INTO scim_group_members VALUES (?, ?)`, id, owner);
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, owner, sales);
    await enter(id, b, owner);
    expect(await inside()).toContain(b);
    expect(await rows(`SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?`, sales, owner)).toEqual([]);
    expect(await inGroup(id)).toEqual([b]);
  });
  it("never brings in an admin, who would manage the locker, and names them for the owner", async () => {
    const a = await add("a");
    const { member: ada } = await createMember(env, { name: "Ada", role: "admin" });
    await run(`INSERT INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, ada.userId);
    const id = await group("G", [a, ada.userId]);
    const admins = [{ id: ada.userId, name: "Ada" }];
    const list = async () => (await jsonOf(await settings("GET", "/groups"))).groups[0].admins;
    expect(await list()).toEqual([]); // no link, nothing to do
    expect(await jsonOf(await settings("PUT", `/groups/${id}?preview=1`, { locker: sales }))).toMatchObject({ adds: [{ id: a }], admins, atLimit: 0 });
    expect(await link(id)).toMatchObject({ added: 1, group: { people: 2, placed: 1, admins } });
    expect([await inside(), await list()]).toEqual([[a], admins]);
    await addTeamMember(env, sales, owner, ada.userId);
    expect(await list()).toEqual([]);
    await leave(id, ada.userId);
    expect(await inside()).toEqual(sorted(a, ada.userId)); // by hand, so they stay
    // Made a plain member while in the group: in, the next time anything settles them.
    await enter(id, ada.userId);
    await removeTeamMember(env, sales, owner, ada.userId, roots);
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, ada.userId);
    await enter(id, ada.userId);
    expect(await inside()).toEqual(sorted(a, ada.userId));
  });
  it("lets go of somebody who became an admin, unless nobody else would manage the locker", async () => {
    const [a, b, c] = sorted(await add("a"), await add("b"), await add("c"));
    const id = await group("G", [a, b, c]);
    await link(id);
    const promote = (...ids: string[]) => run(`UPDATE users SET role = 'admin' WHERE id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
    await promote(a, b, c);
    await setTeamRole(env, sales, c, "owner", owner);
    await active(a, false); // an admin switched off keeps their place, as before
    await leave(id, a, c);
    expect(await inside()).toEqual([a, b, c]);
    await active(a, true);
    expect(await inside()).toEqual([b, c]); // the owner manages it still; c, made its owner by hand, stays
    await enter(id, c);
    await setTeamRole(env, sales, c, "member", owner);
    // The install's owner is not in this locker any more: b and c are all it has, and both leave at once.
    await run(`DELETE FROM memberships WHERE workspace_id = ? AND user_id = ?`, sales, owner);
    await leave(id, b, c);
    expect(await inside()).toEqual([b]);
    await leave(id, b);
    expect(await inside()).toEqual([b]);
    // Somebody else manages it again.
    await run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'owner', 1)`, owner, sales);
    await leave(id, b);
    expect(await inside()).toEqual([]);
  });
  it("never takes the install's owner out, even if a group put them there before", async () => {
    const id = await group("G", [await add("a")]);
    await link(id);
    const { member: ada } = await createMember(env, { name: "Ada", role: "admin" });
    await addTeamMember(env, sales, owner, ada.userId);
    await run(`UPDATE memberships SET by_group = 1, role = 'member' WHERE user_id = ? AND workspace_id = ?`, owner, sales);
    await scim("PUT", `/Groups/${id}`, { displayName: "G", members: [] });
    expect(await rows(`SELECT 1 FROM memberships WHERE user_id = ? AND workspace_id = ?`, owner, sales)).toHaveLength(1);
  });
  it("follows the rules of adding and leaving: default locker, and saves that stay personal", async () => {
    const a = await add("a");
    const of = async () => (await rows(`SELECT default_team, default_share FROM users WHERE id = ?`, a))[0];
    const id = await group("G", [a]);
    await link(id);
    expect(await of()).toEqual({ default_team: roots.companyWorkspaceId, default_share: (await rows(`SELECT default_share FROM users WHERE id = ?`, owner))[0].default_share });
    await run(`UPDATE users SET default_team = ?, default_share = 'company' WHERE id = ?`, sales, a);
    await leave(id, a);
    // One locker left that they never chose: unnamed saves go to My Locker.
    expect(await of()).toEqual({ default_team: "", default_share: "personal" });
    await removeTeamMember(env, roots.companyWorkspaceId, owner, a, roots);
    await run(`UPDATE users SET default_share = 'company' WHERE id = ?`, a);
    await enter(id, a); // on no locker at all until now
    expect(await of()).toEqual({ default_team: "", default_share: "personal" });
  });
  it("stops at the limit of lockers per person, several at once included", async () => {
    const a = await add("a");
    await run(`INSERT INTO workspaces (id, name, kind, created_at) SELECT 'ws-' || value, 'w', 'company', 1 FROM json_each(?)`, JSON.stringify(Array.from({ length: 38 }, (_, i) => i)));
    await run(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?, 'ws-' || value, 1 FROM json_each(?)`, a, JSON.stringify(Array.from({ length: 38 }, (_, i) => i)));
    const other = (await createTeam(env, owner, "Other")).id;
    const [one, two] = [await group("One", [a]), await group("Two", [a])];
    await active(a, false);
    await link(one); await link(two, other);
    await active(a, true); // 39 by hand, two waiting
    expect((await inside()).length + (await inside(other)).length).toBe(1);
  });
  it("holds a thousand people with as many statements as one", async () => {
    const people = Array.from({ length: 1000 }, (_, i) => `usr-${String(i).padStart(4, "0")}`);
    await run(`INSERT INTO users (id, name, email, token_hash, role, created_at) SELECT value, value, value || '@x.test', value, 'member', 1 FROM json_each(?)`, JSON.stringify(people));
    await run(`INSERT INTO scim_users (user_id, user_name, synced_at, trust) SELECT value, value, 0, 'sync' FROM json_each(?)`, JSON.stringify(people));
    const id = await group("Everybody");
    await link(id);
    const real = env.DB;
    let count = 0;
    (env as any).DB = { prepare: (sql: string) => { count++; return real.prepare(sql); }, batch: (s: any) => real.batch(s), exec: (s: string) => real.exec(s) };
    const spent = async (work: () => Promise<Response>) => { count = 0; expect((await work()).status).toBeLessThan(300); return count; };
    const put = (ids: string[]) => () => scim("PUT", `/Groups/${id}`, { displayName: "Everybody", members: ids.map((value) => ({ value, display: `${value}@directory.example.test`, $ref: `https://ms.test/scim/v2/Users/${value}` })) });
    await spent(put([])); // the first request also reads the settings
    const one = await spent(put(people.slice(0, 1)));
    expect(await spent(put(people))).toBe(one);
    expect(await inside()).toEqual(people);
    expect(await spent(put([]))).toBe(one);
    expect(await inside()).toEqual([]);
    expect(one).toBeLessThan(25);
    (env as any).DB = real;
  });
  it("comes out right when two requests arrive at the same moment", async () => {
    const [a, b, c] = [await add("a"), await add("b"), await add("c")];
    const id = await group("G", [a]);
    await Promise.all([link(id), enter(id, b), enter(id, b, c), leave(id, a), active(c, false)]);
    expect(await inGroup(id)).toEqual(sorted(b, c));
    expect(await inside()).toEqual([b]);
    await Promise.all([link(id), settings("DELETE", `/groups/${id}/link`), enter(id, a)]);
    const linked = (await rows(`SELECT workspace_id FROM scim_groups`))[0].workspace_id === sales;
    // Whoever won: linked, everybody is in; not linked, nobody counts as put there by a group.
    if (linked) expect(await inside()).toEqual(sorted(a, b));
    else expect(await rows(`SELECT user_id FROM memberships WHERE by_group = 1`)).toEqual([]);
    expect(await inside()).toContain(b);
  });
});

describe("the owner's side", () => {
  it("lets admins look, the owner change, and tells anybody else nothing", async () => {
    const { token: admin, member: ada } = await createMember(env, { name: "Ada", role: "admin" });
    const { token: member } = await createMember(env, { name: "Mo" });
    const id = await group("G", [ada.userId]);
    await link(id);
    expect(await jsonOf(await settings("GET", "/groups"))).toMatchObject({ ok: true, mayChange: true, groups: [{ id, locker: { id: sales, name: "Sales" }, admins: [{ name: "Ada" }] }] });
    // An admin who is not in that locker is not told its name, or who is missing from it.
    expect(await jsonOf(await call("GET", "/settings/scim/groups", admin))).toMatchObject({ mayChange: false, groups: [{ id, locker: { id: sales, name: null }, admins: [] }] });
    for (const token of [admin, member]) {
      expect((await call("PUT", `/settings/scim/groups/${id}`, token, { locker: sales })).status).toBe(404);
      expect((await call("PUT", `/settings/scim/groups/${id}?preview=1`, token, { locker: sales })).status).toBe(404);
      expect((await call("DELETE", `/settings/scim/groups/${id}/link`, token)).status).toBe(404);
    }
    expect((await call("GET", "/settings/scim/groups", member)).status).toBe(404);
    expect((await call("GET", "/settings/scim/groups", null)).status).toBe(401);
    expect((await call("GET", "/settings/scim/groups", sync)).status).toBe(401);
  });
  it("says who would come in before anything changes", async () => {
    const [bea, Al, off, hand] = [await add("bea"), await add("Al"), await add("off"), await add("hand")];
    await addTeamMember(env, sales, owner, hand);
    await active(off, false);
    const id = await group("G", [bea, Al, off, hand]);
    expect(await jsonOf(await settings("PUT", `/groups/${id}?preview=1`, { locker: sales }))).toEqual({
      ok: true, preview: true, group: { id, name: "G" }, locker: { id: sales, name: "Sales" },
      adds: [{ id: Al, name: "Al" }, { id: bea, name: "bea" }], waiting: [], admins: [], already: 1, suspended: 1, atLimit: 0, seesAllNotes: true,
    });
    expect([await inside(), await events("group_%")]).toEqual([[hand], []]);
    expect((await link(id)).added).toBe(2);
  });
  it("links only to a locker of the owner's that takes people", async () => {
    const id = await group("G", [await add("a")]);
    const put = async (body: unknown, path = id) => { const res = await settings("PUT", `/groups/${path}`, body); const { code, error } = await jsonOf(res); return [res.status, code ?? typeof error]; };
    for (const locker of [roots.ownerPersonalWorkspaceId, "nope"]) expect(await put({ locker })).toEqual([404, "string"]);
    expect(await put({ locker: sales }, "nope")).toEqual([404, "string"]);
    for (const body of [{}, null, { locker: 7 }, { locker: sales, role: "owner" }, { locker: sales, role: "viewer" }]) expect(await put(body)).toEqual([400, "string"]);
    await run(`INSERT INTO sign_in_state VALUES ('TEAM_LOCKERS', 'off', ?, 1)  ON CONFLICT(name) DO UPDATE SET value = 'off'`, owner);
    expect(await put({ locker: sales })).toEqual([409, "locker_closed"]);
    await run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TEAM_LOCKERS'`);
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, owner, sales); // not theirs: they add themselves first, as for people
    expect(await put({ locker: sales })).toEqual([404, "string"]);
    expect(await put({ locker: roots.companyWorkspaceId })).toEqual([200, "undefined"]);
  });
  it("keeps everybody when it unlinks, moves a link or turns the sync off, and says how many", async () => {
    const [a, b] = [await add("a"), await add("b")];
    const other = (await createTeam(env, owner, "Other")).id;
    const [one, two] = [await group("One", [a, b]), await group("Two", [b])];
    await link(one); await link(two);
    // b is still held by Two.
    expect(await jsonOf(await settings("DELETE", `/groups/${one}/link`))).toMatchObject({ ok: true, stayed: 1, group: { locker: null, placed: 0 } });
    expect(await jsonOf(await settings("DELETE", `/groups/${one}/link`))).toMatchObject({ ok: true, stayed: 0 });
    await scim("DELETE", `/Groups/${one}`);
    expect(await inside()).toEqual(sorted(a, b));
    expect(await link(two, other)).toMatchObject({ added: 1, stayed: 1, group: { locker: { id: other } } });
    await leave(two, b);
    expect([await inside(), await inside(other)]).toEqual([sorted(a, b), []]);
    await enter(two, b);
    expect(await jsonOf(await settings("DELETE"))).toEqual({ ok: true, stayed: 1 });
    await setMemberSuspended(env, owner, b, true);
    await setMemberSuspended(env, owner, b, false);
    expect(await inside(other)).toEqual([b]);
    const refused = await settings("PUT", `/groups/${two}`, { locker: sales });
    expect([refused.status, (await jsonOf(refused)).code]).toEqual([409, "sync_off"]);
    expect((await events("group_unlinked")).map((e) => e.workspace_id)).toEqual([sales, sales, other]);
  });
  it("lets go of a locker that is being deleted and brings nobody into it", async () => {
    const id = await group("G", [await add("a")]);
    await link(id);
    const identity = await requireIdentity(new Request("https://ms.test/", { headers: { Authorization: `Bearer ${OWNER}` } }), env) as Identity;
    await claimTeamDeletion(env, identity, { team: sales, confirmName: "Sales", to: "authors" });
    expect((await jsonOf(await settings("GET", "/groups"))).groups[0].locker).toBeNull();
    await enter(id, await add("b"));
    expect(await rows(`SELECT 1 FROM memberships WHERE workspace_id = ?`, sales)).toEqual([]);
  });
  it("gives nobody more than a member has, whatever the provider or the owner's link asks for", async () => {
    const more = { roles: [{ value: "admin", primary: true }], entitlements: ["admin"], userType: "admin", role: "admin", groups: [{ value: "admins" }], isAdmin: true, suspended: false, id: owner,
      "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User": { manager: { value: owner } } };
    const made = await jsonOf(await scim("POST", "/Users", { userName: "mia@x.test", externalId: "ext-mia", displayName: "Mia", active: true, ...more }));
    expect(made.id).not.toBe(owner);
    expect((await scim("PUT", `/Users/${made.id}`, { userName: "mia@x.test", displayName: "Mia", active: true, ...more })).status).toBe(200);
    for (const Operation of [{ op: "Replace", path: "roles", value: [{ value: "admin" }] }, { op: "Add", value: more }, { op: "Replace", path: 'roles[primary eq "True"].value', value: "admin" }]) await scim("PATCH", `/Users/${made.id}`, { Operations: [Operation] });
    const admins = await group("Admins", [made.id]);
    for (const role of ["owner", "approver", "admin", "contributor", "", null]) expect((await settings("PUT", `/groups/${admins}`, { locker: sales, role })).status, String(role)).toBe(400);
    await link(admins);
    // Written with a role on the membership, and by naming the owner's own ID or another group as a member.
    await patch(admins, { op: "Add", path: "members", value: [{ value: made.id, type: "User", role: "owner", roles: ["owner"] }, { value: owner }, { value: admins, type: "Group" }] });
    expect(await rows(`SELECT role FROM users WHERE id = ?`, made.id)).toEqual([{ role: "member" }]);
    expect(await rows(`SELECT DISTINCT role FROM memberships WHERE user_id = ?`, made.id)).toEqual([{ role: "member" }]);
    expect(await inside()).toEqual([made.id]);
    expect(await rows(`SELECT id FROM users WHERE role = 'admin'`)).toEqual([{ id: owner }]);
  });

  it("a provider that sends an admin's or the owner's email takes over nobody", async () => {
    const { member: boss } = await createMember(env, { name: "Boss", role: "admin", email: "boss@x.test" });
    await run(`UPDATE users SET email = 'owner@x.test' WHERE id = ?`, owner);
    const people = () => rows(`SELECT id, name, email, role, suspended, token_hash FROM users WHERE id IN (?, ?) ORDER BY id`, owner, boss.userId);
    const before = await people();
    for (const userName of ["owner@x.test", "OWNER@X.TEST", "ow\u200bner@x.test"]) {
      const res = await scim("POST", "/Users", { userName, displayName: "Somebody", emails: [{ value: userName, primary: true }], active: false });
      // The third is another address: a character nobody sees is in it.
      if (userName.includes("\u200b")) expect((await jsonOf(res)).id).not.toBe(owner); else expect(res.status, userName).toBe(409);
    }
    for (const [method, body] of [["PUT", { userName: "x@x.test", displayName: "Taken", active: false }], ["PATCH", { Operations: [{ op: "Replace", path: "active", value: false }] }], ["DELETE", undefined]] as const) {
      expect((await scim(method, `/Users/${owner}`, body)).status, method).toBeLessThan(500); // a success, so the directory stops asking (scim.test.ts)
    }
    // Neither is an admin made again. Found by address, as everybody else is, an admin still comes into no locker through a group.
    expect((await scim("POST", "/Users", { userName: "boss@x.test", displayName: "Boss", active: true })).status).toBe(409);
    const found = await jsonOf(await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "boss@x.test"')}`));
    expect(found.Resources[0].id).toBe(boss.userId);
    await link(await group("All", [boss.userId]));
    expect(await inside()).not.toContain(boss.userId);
    expect(await people()).toEqual(before);
  });

  it("forgets a removed person", async () => {
    const a = await add("a");
    await group("G", [a]);
    await removeMember(env, owner, a);
    expect(await rows(`SELECT * FROM scim_group_members`)).toEqual([]);
  });
});
