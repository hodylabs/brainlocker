/** Erasing the name and address of somebody who was removed (src/people/erase.ts): what goes, what stays, and who is refused. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tellOldAddress } from "../../src/email-codes/notice";
import { removeMember } from "../../src/lib/team-admin";
import { rowsAfter, shape } from "../../src/siem/events";
import { createPerson } from "../../src/scim/people";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let ann: Person; // an admin
let bob: Person; // a member
let lea: Person; // was removed

const NAME = "Lea Bright-Unusual";
const MAIL = "lea.unusual@x.test";
const list = (who: { id: string } = ann) => w.signedIn(who, "GET", "/team/members/removed");
const erase = (id = lea.id, who: { id: string } = ann) => w.signedIn(who, "POST", "/team/members/erase", { id });
const user = (id = lea.id) => w.row(`SELECT name, email, email_confirmed, removed_at <> 0 AS removed FROM users WHERE id = ?`, id);
const lines = () => w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'member_erased'`);
const hold = (scope: string, target = "") => w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h', 'n', 'r', ?, ?, 1, 'x')`, scope, target);
/** Every row of every table as text. */
const everything = async () => {
  const tables = await w.rows<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%fts%'`);
  const out: string[] = [];
  for (const { name } of tables) for (const r of await w.rows(`SELECT * FROM "${name}"`)) out.push(`${name} ${JSON.stringify(r)}`);
  return out;
};

beforeEach(async () => {
  w = await makeApprovalTeam();
  [ann, bob, lea] = [await w.person("Ann"), await w.person("Bob"), await w.person(NAME)];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ann.id);
  await w.run(`UPDATE users SET email = ?, email_confirmed = ? WHERE id = ?`, MAIL, MAIL, lea.id);
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });
const gone = (p: Person = lea) => removeMember(w.env, w.admin.id, p.id);

describe("erasing", () => {
  it("leaves nothing of the name or address in the database, and says who did it", async () => {
    const log = (event: string, payload: unknown) => w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, event, payload, created_at) VALUES (?, ?, ?, ?, ?, 5)`, `e-${event}`, lea.id, lea.id, event, JSON.stringify(payload));
    await log("sign_in_linked", { label: MAIL, google: true });
    await log("sign_in_unlinked", { label: MAIL });
    await log("passkey_added", { name: `${NAME}'s phone` });
    await log("passkey_removed", { name: `${NAME}'s phone` });
    await log("odd_activity", { kind: "reading", count: 3 });
    const queue = (id: string, payload: unknown) => w.run(`INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at) VALUES (?1, ?1, 'email', 'x', ?2, 'sent', 1, 1)`, id, JSON.stringify(payload));
    await queue("o1", { type: "odd_activity", id: "e-odd_activity", personName: NAME });
    await queue("o2", { type: "approval_waiting", teamId: w.team, requesterName: NAME });
    await queue("o3", { type: "family_alert", childId: lea.id, childName: NAME });
    await queue("o4", { type: "approval_waiting", teamId: w.team, requesterName: "Bob" });
    // From before a rename.
    await queue("o5", { type: "approval_waiting", teamId: w.team, requesterName: "Maiden Unusual" });
    await w.run(`INSERT INTO locker_moves (id, from_id, to_id, from_name, to_name, moved_by, moved_at, until, state, leaver) VALUES ('m', 'ws-x', ?, ?, 'Field', 'x', 1, 1, 'final', ?)`, w.team, NAME, lea.id);
    // As 0.6.0 and older wrote it, and one of somebody else.
    const told = (id: string, address: string) => w.run(`INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at) VALUES (?1, 'email_test:' || ?2, 'email', ?2, '{}', 'dropped', 1, 1)`, `t-${id}`, `address:${id}:${address}`);
    await told(lea.id, MAIL); await told(bob.id, "bob@x.test");
    await w.run(`INSERT INTO sign_in_attempts (state_hash, payload, expires_at) VALUES ('c', ?, 1)`, JSON.stringify({ user: lea.id, address: MAIL, mac: "m", tries: 0 }));
    const note = await w.seed(lea, w.team);
    await gone();
    // Rows a version before 0.4.0 left when it removed somebody.
    await w.run(`INSERT INTO scim_users (user_id, user_name, profile, synced_at) VALUES (?, ?, ?, 1)`, lea.id, MAIL, JSON.stringify({ displayName: NAME }));
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, label, created_at) VALUES ('i', 's', ?, ?, 1)`, lea.id, MAIL);
    expect((await everything()).filter((r) => r.includes("nusual")).length).toBeGreaterThan(8);

    const res = await erase();
    expect(res).toEqual({ status: 200, body: { ok: true, name: "Removed person 1" } });
    expect((await everything()).filter((r) => /unusual/i.test(r))).toEqual([]);
    expect(await user()).toEqual({ name: "Removed person 1", email: null, email_confirmed: "", removed: 1 });
    expect(await lines()).toEqual([{ actor_id: ann.id, payload: "{}" }]);
    // What was not theirs stays, and what the lines are about.
    expect(await w.row(`SELECT payload FROM notification_outbox WHERE id = 'o4'`)).toMatchObject({ payload: expect.stringContaining("Bob") });
    expect(await w.row(`SELECT payload FROM admin_events WHERE id = 'e-sign_in_linked'`)).toEqual({ payload: '{"google":true}' });
    expect(await w.rows(`SELECT id FROM notification_outbox WHERE id LIKE 't-%'`)).toEqual([{ id: `t-${bob.id}` }]);
    // The note is the locker's, and still theirs by number.
    expect(await w.row(`SELECT actor_id FROM entries WHERE id = ?`, note)).toEqual({ actor_id: lea.id });
  });

  it("nor of an address they had before, which is not written down when it is told of the change", async () => {
    Object.assign(w.env, { EMAIL_PROVIDER: "resend", RESEND_API_KEY: "k" });
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "a@b.test" }));
    const mails: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => { mails.push(String(init?.body)); return new Response('{"id":"1"}'); });
    const tell = () => tellOldAddress(w.env, lea.id, MAIL, "h.test");
    await tell(); await tell();
    // Told once, and the second time within a minute not.
    expect([mails.length, mails[0].includes(MAIL)]).toEqual([1, true]);
    const row = await w.row(`SELECT dedupe_key, target FROM notification_outbox`);
    expect(row.target).toContain(`address:${lea.id}:`);
    expect(JSON.stringify(row)).not.toMatch(/unusual/i);
    await gone(); await erase();
    expect(await w.rows(`SELECT id FROM notification_outbox WHERE target LIKE 'address:%'`)).toEqual([]);
  });

  it("numbers each one, and every line of the log says that number, old ones too", async () => {
    await gone(); await gone(bob);
    await erase(); await erase(bob.id);
    expect((await user(bob.id)).name).toBe("Removed person 2");
    const events = (await w.signedIn(ann, "GET", "/team/activity")).body.events;
    expect(events.filter((e: any) => e.event === "member_removed").map((e: any) => e.subject).sort()).toEqual(["Removed person 1", "Removed person 2"]);
    expect(JSON.stringify(events)).not.toContain(NAME);
    // The same for what a SIEM gets from now on.
    const { results } = await rowsAfter(w.env, "admin", 0, 100).all();
    const sent = (results as any[]).map((r) => shape("admin", r)).filter((e) => e?.subject?.id === lea.id);
    expect(sent.length).toBeGreaterThan(1);
    expect(new Set(sent.map((e) => e!.subject!.name))).toEqual(new Set(["Removed person 1"]));
  });

  it("is done once", async () => {
    await gone();
    await erase();
    expect(await erase()).toMatchObject({ status: 409, body: { code: "erased" } });
    expect(await lines()).toHaveLength(1);
    expect((await user()).name).toBe("Removed person 1");
  });
});

describe("who is refused", () => {
  const same = async (code: string, status = 409, id = lea.id) => {
    const before = await user(id);
    expect(await erase(id)).toMatchObject({ status, body: { ok: false, code } });
    expect(await user(id)).toEqual(before);
    expect(await lines()).toEqual([]);
  };
  it("somebody who is here, suspended, or nobody", async () => {
    await same("not_removed");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, lea.id);
    await same("not_removed");
    await same("not_removed", 409, w.admin.id);
    expect(await erase("nobody")).toMatchObject({ status: 404 });
    expect(await erase("")).toMatchObject({ status: 400 });
  });
  it("a member, and somebody who is not signed in", async () => {
    await gone();
    expect((await erase(lea.id, bob)).status).toBe(404);
    expect((await list(bob)).status).toBe(404);
    expect((await w.send("POST", "/team/members/erase", {}, { id: lea.id })).status).toBe(401);
    expect((await user()).name).toBe(NAME);
  });
  it("an Auditor and a People manager, who can remove nobody", async () => {
    await gone();
    for (const role of ["auditor", "people"]) {
      await w.run(`UPDATE users SET role = ? WHERE id = ?`, role, bob.id);
      expect((await erase(lea.id, bob)).status, role).toBe(404);
      expect((await list(bob)).status, role).toBe(404);
      const people = await w.signedIn(bob, "GET", "/team/members");
      expect(people.status, role).toBe(200); // the role counts here
      expect(people.body, role).not.toHaveProperty("removed");
    }
    expect((await user()).name).toBe(NAME);
    expect(await lines()).toEqual([]);
  });
  it("an admin who stops being one between the check and the write", async () => {
    await gone();
    const db = w.env.DB as any; const batch = db.batch;
    db.batch = async (statements: unknown[]) => { db.batch = batch; await w.run(`UPDATE users SET role = 'member' WHERE id = ?`, ann.id); return batch.call(db, statements); };
    expect((await erase()).status).toBe(403);
    expect((await user()).name).toBe(NAME);
    expect(await lines()).toEqual([]);
  });
  it("while their My Locker waits for a decision", async () => {
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LEAVER_LOCKERS', 'on', '', 0)`);
    await w.seed(lea);
    await gone();
    await same("locker_waits");
    expect((await list()).body.people).toMatchObject([{ id: lea.id, stops: "locker_waits" }]);
    await w.signedIn(ann, "POST", "/leavers/delete", { id: lea.id });
    expect((await erase()).status).toBe(200);
  });

  describe("while a legal hold covers them", () => {
    beforeEach(async () => { await w.seed(lea, w.team); await gone(); });
    const kept = async () => { await same("on_hold"); expect((await list()).body.people).toMatchObject([{ id: lea.id, stops: "on_hold" }]); };
    it("on everything", async () => { await hold("all"); await kept(); });
    it("on the person", async () => { await hold("person", lea.id); await kept(); });
    it("on a locker they wrote in", async () => { await hold("locker", w.team); await kept(); });
    it("on another person, in whose note they wrote", async () => {
      const note = await w.seed(bob, w.team);
      await w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, state, actor_id, channel, reason, meta, created_at) VALUES (99, ?, ?, 1, 'x', '[]', '{}', ?, 'rest', 'edit', '{}', 1)`, note, w.team, lea.id);
      await hold("person", bob.id);
      await kept();
    });
    it("but not one on somebody else, on a locker they never wrote in, or one that has ended", async () => {
      await hold("person", bob.id);
      await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-b', 'company', 'Field', 1)`);
      await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h2', 'n', 'r', 'locker', 'ws-b', 1, 'x')`);
      await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by, ended_at) VALUES ('h3', 'n', 'r', 'all', '', 1, 'x', 2)`);
      expect((await erase()).status).toBe(200);
    });
  });
});

describe("the list", () => {
  it("has the removed people who still have a name here, newest first", async () => {
    expect((await list()).body).toEqual({ ok: true, people: [], sync: false });
    await gone(); await gone(bob);
    await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, bob.id);
    expect((await list()).body.people).toEqual([
      { id: lea.id, name: NAME, email: MAIL, removed_at: expect.any(Number), stops: "" },
      { id: bob.id, name: "Bob", email: null, removed_at: 5, stops: "" },
    ]);
    await erase();
    expect((await list()).body.people.map((p: any) => p.id)).toEqual([bob.id]);
    expect((await w.signedIn(ann, "GET", "/team/members")).body.removed).toBe(1);
  });
});

describe("the account sync", () => {
  it("never finds an erased person again: whoever comes with the old address is somebody new", async () => {
    await gone();
    await w.run(`INSERT INTO scim_token (id, token_hash, created_by, created_at) VALUES ('token', 'h', ?, 1)`, w.admin.id);
    expect((await list()).body.sync).toBe(true);
    await erase();
    const made = await createPerson(w.env, w.admin.id, { profile: { userName: MAIL, displayName: NAME, email: MAIL } } as any, () => {}, async () => false);
    expect(made.id).not.toBe(lea.id);
    expect(await user()).toEqual({ name: "Removed person 1", email: null, email_confirmed: "", removed: 1 });
    expect(await user(made.id)).toMatchObject({ name: NAME, email: MAIL });
  });
});

it("lists at most 200, and nobody who can be erased is left out for those who cannot", async () => {
  await gone();
  await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, lea.id);
  await w.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200)
    INSERT INTO users (id, name, role, token_hash, suspended, created_at, removed_at) SELECT 'k' || i, 'K' || i, 'member', 'h' || i, 1, 1, 1000 + i FROM n`);
  await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) SELECT 'h-' || id, 'n', 'r', 'person', id, 1, 'x' FROM users WHERE id LIKE 'k%' AND name LIKE 'K%' AND removed_at > 1000`);
  const { people } = (await list()).body;
  expect([people.length, people[0].id, people[0].stops, people[1].id, people[1].stops]).toEqual([200, lea.id, "", "k200", "on_hold"]);
});

/** Notes have no index on who wrote them, so asking for each removed person apart would read every note once for each. */
it("reads the notes once for the whole list while a hold is on, not once for each person", async () => {
  await gone();
  await hold("person", bob.id);
  const asked: string[] = [];
  const real = w.env.DB.prepare.bind(w.env.DB);
  vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { asked.push(sql); return real(sql); });
  expect((await list()).status).toBe(200);
  const sql = asked.find((q) => q.includes("AS stops"))!;
  vi.restoreAllMocks();
  const plan = await w.rows<{ id: number; parent: number; detail: string }>(`EXPLAIN QUERY PLAN ${sql}`);
  const above = (r: { parent: number }): string[] => { const p = plan.find((x) => x.id === r.parent); return p ? [p.detail, ...above(p)] : []; };
  const scans = plan.filter((r) => /^SCAN (wn|wt|wv|ws)\b/.test(r.detail));
  expect(scans.length).toBeGreaterThan(0);
  for (const r of scans) expect(above(r).filter((d) => /CORRELATED/.test(d)), r.detail).toEqual([]);
});
