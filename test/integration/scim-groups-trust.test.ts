/**
 * Whom a directory group may bring in. People choose their own address, and the directory finds an account that was here first by it.
 * So such an account waits until the owner says whose it is, whatever led to the match.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { setMemberProfile } from "../../src/lib/team-admin";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let mal: Person;
let sync: string;
const SALES = "ws-sales";
const CFO = "cfo@x.test";

const scim = (method: string, path: string, body?: unknown) => w.rest({ token: sync }, method, `/scim/v2${path}`, body);
const find = async (filter: string) => (await scim("GET", `/Users?filter=${encodeURIComponent(filter)}`)).body.Resources.map((r: any) => r.id);
const change = (id: string, path: string, value: unknown) => scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path, value }] });
const group = async (name: string, ...ids: string[]) => (await scim("POST", "/Groups", { displayName: name, members: ids.map((value) => ({ value })) })).body.id;
const enter = (id: string, ...ids: string[]) => scim("PATCH", `/Groups/${id}`, { Operations: [{ op: "Add", path: "members", value: ids.map((value) => ({ value })) }] });
const put = (id: string, preview = false) => w.signedIn(w.admin, "PUT", `/settings/scim/groups/${id}${preview ? "?preview=1" : ""}`, { locker: SALES });
const waiting = async () => (await w.signedIn(w.admin, "GET", "/settings/scim/groups")).body.waiting as any[];
const confirm = (p: { id: string; seen: string }, by: Person = w.admin) => w.signedIn(by, "POST", "/settings/scim/groups/confirm", { id: p.id, seen: p.seen });
const address = (who: Person, email: string | null, by: Person = who) => w.signedIn(by, "POST", "/team/profile", { id: who.id, email });
const inside = async (who: { id: string }) => !!(await w.row(`SELECT 1 AS x FROM memberships WHERE user_id = ? AND workspace_id = ?`, who.id, SALES));
const events = (event: string) => w.rows(`SELECT actor_id AS actor, target_user_id AS who, payload FROM admin_events WHERE event = ? ORDER BY rowid`, event);

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
  mal = await w.person("Mal");
  await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', 'Sales', ?, 'open')`, SALES, Date.now() + 1000);
  await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 1, 'owner')`, w.admin.id, SALES);
  sync = (await w.signedIn(w.admin, "POST", "/settings/scim")).body.token;
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

describe("the name of an account", () => {
  const nameOf = async (id: string) => (await w.row(`SELECT name FROM users WHERE id = ?`, id)).name;
  const renames = async () => (await events("member_profile_updated")).length;
  const put = (more: object = {}) => scim("PUT", `/Users/${mal.id}`, { userName: CFO, externalId: "e-cfo", displayName: "Cora", emails: [{ value: CFO, primary: true }], active: true, ...more });

  it("that was here first stays as it is until the owner confirms it, and nothing says that it changed", async () => {
    await address(mal, CFO);
    const before = await renames();
    expect((await put()).body.displayName).toBe("Cora");
    await change(mal.id, "displayName", "Cora B.");
    expect([await nameOf(mal.id), await renames()]).toEqual(["Mal", before]);
    await w.signedIn(w.admin, "PUT", `/settings/scim/groups/${await group("Finance", mal.id)}`, { locker: SALES });
    expect((await confirm((await waiting())[0])).status).toBe(200);
    await change(mal.id, "displayName", "Cora C.");
    expect(await nameOf(mal.id)).toBe("Cora C.");
    // The confirmation ends with the address, and the name stays from then on.
    await address(mal, "mal@x.test");
    await change(mal.id, "displayName", "Cora D.");
    expect(await nameOf(mal.id)).toBe("Cora C.");
  });

  it("does not change either when the directory deletes it and adds it again without an ID", async () => {
    await address(mal, CFO);
    await change(mal.id, "userName", CFO);
    await scim("DELETE", `/Users/${mal.id}`);
    expect((await scim("POST", "/Users", { userName: CFO, displayName: "Cora", active: true })).body.id).toBe(mal.id);
    await change(mal.id, "displayName", "Cora B.");
    expect(await nameOf(mal.id)).toBe("Mal");
  });

  it("follows the directory when the sync made it, or when it was linked before anybody noted who made it", async () => {
    const { id } = (await scim("POST", "/Users", { userName: "bea@x.test", externalId: "e-bea", displayName: "Bea", active: true })).body;
    await change(id, "displayName", "Bea B.");
    expect(await nameOf(id)).toBe("Bea B.");
    await address(mal, CFO);
    await put();
    await w.run(`UPDATE scim_users SET trust = '' WHERE user_id = ?`, mal.id);
    await change(mal.id, "displayName", "Cora B.");
    expect(await nameOf(mal.id)).toBe("Cora B.");
  });

  it("and an address somebody has already is refused with who can help, whoever has it", async () => {
    await address(mal, CFO);
    const admin = (await w.row(`SELECT email FROM users WHERE id = ?`, w.admin.id)).email ?? "own@x.test";
    await address(w.admin, admin);
    const { id } = (await scim("POST", "/Users", { userName: "bea@x.test", externalId: "e-bea", active: true })).body;
    const said = new Set<string>();
    for (const value of [CFO, admin]) {
      const { status, body } = await change(id, "userName", value);
      expect(status).toBe(409);
      said.add(body.detail);
    }
    expect([...said]).toEqual(["Someone here already has that userName or email. Ask an admin of this Brain Locker: the People screen shows which account has that address. They can change its address with POST /team/profile or, if the account was removed, erase its name and address"]);
  });
});

describe("an account that was here first", () => {
  /** What a directory does with somebody it finds. */
  const ways: [string, () => Promise<unknown>][] = [
    ["nothing", async () => {}],
    ["PATCH of an externalId", () => change(mal.id, "externalId", "e-cfo")],
    ["PATCH of a userName", () => change(mal.id, "userName", "chief@x.test")],
    ["PUT", () => scim("PUT", `/Users/${mal.id}`, { userName: CFO, externalId: "e-cfo", displayName: "Cora", emails: [{ value: CFO, primary: true }], active: true })],
    ["off and on again", async () => { await change(mal.id, "active", false); await change(mal.id, "active", true); }],
    ["deleted and added again", async () => {
      await change(mal.id, "externalId", "e-cfo");
      expect((await scim("DELETE", `/Users/${mal.id}`)).status).toBe(204);
      expect((await scim("POST", "/Users", { userName: CFO, externalId: "e-cfo", displayName: "Cora", active: true })).body.id).toBe(mal.id);
    }],
  ];
  for (const [name, does] of ways) it(`waits, however the directory took it: ${name}`, async () => {
    expect((await address(mal, name === "PUT" ? "CFO@X.test" : CFO)).status).toBe(200);
    for (const filter of [`userName eq "${CFO}"`, `emails[type eq "work"].value eq "${CFO}"`]) expect(await find(filter)).toEqual([mal.id]);
    await does();
    const id = await group("Finance", mal.id);
    const preview = (await put(id, true)).body;
    expect([preview.adds, preview.waiting.map((p: any) => p.id), preview.atLimit]).toEqual([[], [mal.id], 0]);
    expect((await put(id)).body.added).toBe(0);
    await enter(id, mal.id);
    await does();
    await enter(id, mal.id);
    expect(await inside(mal)).toBe(false);
    const [one, ...more] = await waiting();
    expect(more).toEqual([]);
    expect(one).toMatchObject({ id: mal.id, groups: ["Finance"], since: "before" });
    // They set it themselves, also when the directory wrote the same address in other letters since.
    if (name !== "PATCH of a userName") expect(one).toMatchObject({ address: CFO, setBy: { who: "self" } });
  });

  it("is brought in by the owner alone, once, and only as they saw it", async () => {
    await address(mal, CFO);
    const id = await group("Finance", mal.id);
    await put(id);
    const ann = await w.person("Ann");
    await w.signedIn(w.admin, "POST", "/team/members/role", { id: ann.id, role: "admin" });
    const [seen] = await waiting();
    expect(seen).toMatchObject({ name: "Mal", address: CFO, directoryName: null, setBy: { who: "self", name: "Mal" } });
    // Not an admin, not the person, and an admin is not shown who waits.
    for (const by of [ann, mal]) expect((await confirm(seen, by)).status).toBe(404);
    expect((await w.signedIn(ann, "GET", "/settings/scim/groups")).body.waiting).toEqual([]);
    // Changed between the look and the answer: by them, or by the directory.
    await address(mal, "other@x.test");
    expect(await confirm(seen)).toMatchObject({ status: 409, body: { code: "person_changed" } });
    await address(mal, CFO);
    await change(mal.id, "externalId", "e-cfo");
    expect((await confirm(seen)).status).toBe(409);
    expect([await inside(mal), await events("group_person_confirmed")]).toEqual([false, []]);
    const [now] = await waiting();
    expect(await confirm(now)).toEqual({ status: 200, body: { ok: true, added: 1 } });
    expect([await inside(mal), await waiting()]).toEqual([true, []]);
    expect(await events("group_person_confirmed")).toEqual([{ actor: w.admin.id, who: mal.id, payload: "{}" }]);
    expect((await confirm(now)).status).toBe(409); // a second time does nothing
    // The same address in other letters is the same address, and other news from the directory changes nothing.
    await address(mal, "Cfo@X.test");
    await change(mal.id, "displayName", "Cora B.");
    expect(await inside(mal)).toBe(true);
  });

  it("goes out again when the address or the directory's person changes, whoever changes it", async () => {
    await address(mal, CFO);
    await change(mal.id, "externalId", "e-cfo");
    await put(await group("Finance", mal.id));
    const changes: (() => Promise<unknown>)[] = [
      () => address(mal, "mal@x.test"), () => address(mal, "third@x.test", w.admin), () => change(mal.id, 'emails[type eq "work"].value', "fourth@x.test"),
      () => change(mal.id, "userName", "somebody@x.test"), () => change(mal.id, "externalId", "e-else"), () => change(mal.id, 'emails[type eq "work"].value', "new@x.test"),
    ];
    for (const [n, does] of changes.entries()) {
      const [seen] = await waiting();
      expect((await confirm(seen)).body.added, String(n)).toBe(1);
      await does();
      expect(await inside(mal), String(n)).toBe(false);
      expect(await waiting()).toMatchObject([{ id: mal.id, since: "changed" }]);
    }
    expect(await events("team_member_removed")).toHaveLength(changes.length);
  });

  it("does not come back when what the owner confirmed is put back, whoever puts it back: they are asked again", async () => {
    await address(mal, CFO);
    await change(mal.id, "externalId", "e-cfo");
    await change(mal.id, "userName", "cora");
    await put(await group("Finance", mal.id));
    const thereAndBack: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["their own address", () => address(mal, "mal@x.test"), () => address(mal, CFO)],
      ["an admin's change", () => address(mal, "fourth@x.test", w.admin), () => address(mal, CFO, w.admin)],
      ["userName", () => change(mal.id, "userName", "else"), () => change(mal.id, "userName", "cora")],
      ["externalId", () => change(mal.id, "externalId", "e-else"), () => change(mal.id, "externalId", "e-cfo")],
      ["the directory's address", () => change(mal.id, 'emails[type eq "work"].value', "new@x.test"), () => change(mal.id, 'emails[type eq "work"].value', CFO)],
      ["changed by them, put back by the directory", () => address(mal, "mal@x.test"), async () => {
        await change(mal.id, 'emails[type eq "work"].value', "new@x.test"); await change(mal.id, 'emails[type eq "work"].value', CFO);
      }],
    ];
    for (const [name, there, back] of thereAndBack) {
      const [seen] = await waiting();
      expect((await confirm(seen)).body.added, name).toBe(1);
      await there();
      await back();
      const [now] = await waiting();
      expect([await inside(mal), now?.since, now?.seen], name).toEqual([false, "changed", seen.seen]);
    }
  });

  it("the directory is named only for an address it really gave", async () => {
    await address(mal, "Cfo@x.test");
    await change(mal.id, 'emails[type eq "work"].value', "other@x.test");
    await put(await group("Finance", mal.id));
    expect(await waiting()).toMatchObject([{ setBy: { who: "directory" } }]);
    await address(mal, CFO);
    // Another address for the directory, and the one they typed for us.
    await change(mal.id, 'emails[type eq "work"].value', "CFO@X.test");
    expect(await waiting()).toMatchObject([{ address: "CFO@X.test", setBy: { who: "self" } }]);
    // And in other letters from an admin.
    await address(mal, CFO, w.admin);
    expect(await waiting()).toMatchObject([{ address: CFO, setBy: { who: "self" } }]);
  });

  it("stays where a person added it by hand", async () => {
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, mal.id, SALES);
    await address(mal, CFO);
    await put(await group("Finance", mal.id));
    await change(mal.id, "externalId", "e-cfo");
    expect([await inside(mal), await waiting()]).toEqual([true, []]);
  });

  it("gets nothing else from the match: an admin's suspension stands, and a removed account is nobody", async () => {
    await address(mal, CFO);
    await change(mal.id, "externalId", "e-cfo");
    await put(await group("Finance", mal.id));
    await confirm((await waiting())[0]);
    await w.signedIn(w.admin, "POST", "/team/members/suspend", { id: mal.id, suspended: true });
    await change(mal.id, "active", true);
    expect([(await w.row(`SELECT suspended FROM users WHERE id = ?`, mal.id)).suspended, await inside(mal), await waiting()]).toEqual([1, false, []]);
    await w.signedIn(w.admin, "POST", "/team/members/suspend", { id: mal.id, suspended: false });
    expect(await inside(mal)).toBe(true); // confirmed still: nothing about them changed
    expect((await w.signedIn(w.admin, "POST", "/team/members/remove", { id: mal.id, confirm: true })).status).toBeLessThan(300);
    expect(await w.rows(`SELECT 1 FROM scim_users`)).toEqual([]);
    const made = await scim("POST", "/Users", { userName: CFO, externalId: "e-cfo", active: true });
    expect([made.status, made.body.id === mal.id]).toEqual([201, false]);
  });

  it("cannot stand beside the real one: two accounts with one address, in any letters", async () => {
    const real = (await scim("POST", "/Users", { userName: CFO, externalId: "e-cfo", displayName: "Cora", active: true })).body.id;
    expect((await address(mal, CFO)).status).toBe(409);
    expect((await address(mal, "CFO@x.test")).body.code).toBe("email_taken");
    // From before addresses were compared without their case.
    await w.run(`UPDATE users SET email = 'CFO@x.test' WHERE id = ?`, mal.id);
    await put(await group("Finance", mal.id, real));
    expect([await inside({ id: real }), await inside(mal)]).toEqual([true, false]);
    const [seen] = await waiting();
    expect(seen.id).toBe(mal.id);
    expect(await confirm(seen)).toMatchObject({ status: 409, body: { code: "email_taken" } });
    expect(await inside(mal)).toBe(false);
  });
});

describe("a confirmed address and a confirmed account are two things", () => {
  const holderConfirms = () => w.run(`UPDATE users SET email_confirmed = lower(email), email_confirmed_at = 5 WHERE id = ?`, mal.id);
  const holder = async () => (await w.row(`SELECT email_confirmed AS c FROM users WHERE id = ?`, mal.id)).c;
  const owner = async () => (await w.row(`SELECT trust FROM scim_users WHERE user_id = ?`, mal.id))?.trust ?? "";

  it("a holder who confirmed their address with a code still waits for the owner", async () => {
    await address(mal, CFO);
    await holderConfirms();
    await put(await group("Finance", mal.id));
    expect([await inside(mal), (await waiting()).map((p) => p.id)]).toEqual([false, [mal.id]]);
  });

  it("the owner's confirmation does not make the address one that signs in, and leaves the holder's alone", async () => {
    await address(mal, CFO);
    await put(await group("Finance", mal.id));
    expect((await confirm((await waiting())[0])).status).toBe(200);
    expect([await inside(mal), await holder()]).toEqual([true, ""]);
    await holderConfirms();
    expect([await inside(mal), await holder()]).toEqual([true, CFO]);
  });

  for (const [name, does] of [
    ["the person", () => address(mal, "else@x.test")],
    ["the directory", () => scim("PUT", `/Users/${mal.id}`, { userName: "else@x.test", active: true })],
  ] as const) it(`another address from ${name} ends both, and tells who had it`, async () => {
    await address(mal, CFO);
    await put(await group("Finance", mal.id));
    await confirm((await waiting())[0]);
    await holderConfirms();
    expect((await does()).status).toBe(200);
    expect([await inside(mal), await holder(), await owner()]).toEqual([false, "", "ended"]);
    expect(JSON.parse((await events("member_profile_updated")).at(-1)!.payload)).toMatchObject({ email: true });
  });
});

describe("an account the sync made", () => {
  const cora = () => scim("POST", "/Users", { userName: CFO, externalId: "e-cfo", displayName: "Cora", active: true });

  it("comes in at once, and keeps its lockers whatever address the person or the directory gives it", async () => {
    const { id } = (await cora()).body;
    expect((await put(await group("Finance", id))).body.added).toBe(1);
    await setMemberProfile(w.env, id, { email: "home@x.test" }, id);
    await change(id, "userName", "cora.new@x.test");
    expect([await inside({ id }), await waiting()]).toEqual([true, []]);
    // Another address does not make them somebody else to the directory.
    await setMemberProfile(w.env, id, { email: "ceo@x.test" }, id);
    expect([await find(`userName eq "ceo@x.test"`), await find(`emails[type eq "work"].value eq "ceo@x.test"`)]).toEqual([[], []]);
    expect((await scim("POST", "/Users", { userName: "ceo@x.test", externalId: "e-ceo", active: true })).status).toBe(409);
  });

  it("comes back as certain only by its externalId, not by a name somebody else may have now", async () => {
    const back = async (externalId?: string) => {
      const person = { userName: externalId ? "a@x.test" : "b@x.test", externalId, displayName: "A", active: true };
      const { id } = (await scim("POST", "/Users", person)).body;
      const g = await group(`G${externalId ?? ""}`, id);
      await put(g);
      await scim("DELETE", `/Users/${id}`);
      expect((await scim("POST", "/Users", person)).body.id).toBe(id);
      await enter(g, id);
      return inside({ id });
    };
    expect([await back("e-1"), await back()]).toEqual([true, false]);
    expect(await waiting()).toMatchObject([{ since: "unknown" }]);
  });

  it("counts as not known when it is from before 0.4.0", async () => {
    const { id } = (await cora()).body;
    await w.run(`UPDATE scim_users SET trust = ''`);
    await put(await group("Finance", id));
    expect(await inside({ id })).toBe(false);
    expect(await waiting()).toMatchObject([{ id, since: "unknown", address: CFO, setBy: { who: "directory" } }]);
  });
});

it("says who set an address last: an admin who added them with one, and never the address in the log", async () => {
  const made = await w.signedIn(w.admin, "POST", "/team/members", { name: "Dee", email: "dee@x.test" });
  const id = made.body.member?.userId ?? made.body.userId ?? (await w.row(`SELECT id FROM users WHERE name = 'Dee'`)).id;
  await put(await group("Finance", id));
  expect(await waiting()).toMatchObject([{ id, setBy: { who: "admin" } }]);
  // An older version logged a change without saying whether the address was in it.
  await w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES ('old', ?1, ?1, '', 'member_profile_updated', '{"self":true}', ?2)`, id, Date.now() + 1);
  expect(await waiting()).toMatchObject([{ id, setBy: null }]);
  await address(mal, "a1@x.test"); await address(mal, "a1@x.test"); await w.signedIn(mal, "POST", "/team/profile", { name: "Malcolm" });
  expect((await events("member_profile_updated")).filter((e) => e.who === mal.id).map((e) => JSON.parse(e.payload))).toEqual([{ self: true, email: true }, { self: true, email: false }, { self: true, email: false }]);
});
