/** Family Controls (src/family/): who gets in, what they see and change, what is refused, and how it ends. */
import "../helpers/auto-rewrite-on";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MANY_DELETIONS, queueWeeklySummaries, watchChild } from "../../src/family/alerts";
import { DEFAULTS } from "../../src/config";
import { resetDatabaseInit } from "../../src/db/init";
import { forgetEntry } from "../../src/capture/lifecycle";
import { TRASH_ROW_BUDGET_BYTES } from "../../src/constants";
import { deleteForever } from "../../src/memory/trash";
import { makeMirrorStore } from "../../src/integrations/mirror";
import { mirrorPruneStatement, pruneManyStatement, pruneStatement } from "../../src/memory/versions";
import { createExportToken } from "../../src/lib/export-tokens";
import { hashToken, resolveIdentityFromToken } from "../../src/lib/identity";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { drainOutbox } from "../../src/notify/outbox";
import { approveTool } from "../../src/oauth/authorize";
import { emailInvite } from "../../src/passkeys/invite-email";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let owner: Person; // marks people; no parent until marked
let mum: Person;
let dad: Person;
let kid: Person;
let aunt: Person; // an adult who is neither
const P = (who: Person) => `/family/people/${who.id}`;

const mark = (who: Person, as: string) => w.signedIn(owner, "PUT", P(who), { as });
const events = (like = "family_%") => w.rows<{ event: string; actor_id: string; target_user_id: string; payload: string }>(
  `SELECT event, actor_id, target_user_id, payload FROM admin_events WHERE event LIKE ? ORDER BY rowid`, like);
const queued = (what: string) => w.rows(`SELECT payload FROM notification_outbox WHERE dedupe_key = ?`, `family_alert:${kid.id}:${what}`);
const save = async (content: string): Promise<string> => (await w.rest(kid, "POST", "/capture", { content })).body.id;

beforeEach(async () => {
  w = await makeApprovalTeam();
  owner = w.admin;
  [mum, dad, kid, aunt] = [await w.person("Mum"), await w.person("Dad"), await w.person("Kid"), await w.person("Aunt")];
  await w.family();
  await mark(mum, "parent");
  await mark(dad, "parent");
  await mark(kid, "child");
  await w.signedIn(kid, "POST", "/family/me/answer", { yes: true });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.close(); });

describe("who is a parent and who is a child", () => {
  it("only the owner marks people, and a parent sees neither the others nor who was asked", async () => {
    expect((await w.signedIn(mum, "PUT", P(aunt), { as: "child" })).status).toBe(404);
    expect((await w.signedIn(aunt, "PUT", P(aunt), { as: "parent" })).status).toBe(404);
    await mark(aunt, "child");
    const names = async (who: Person) => (await w.signedIn(who, "GET", "/family")).body.people.map((p: { name: string }) => p.name).sort();
    expect(await names(mum)).toEqual(["Dad", "Kid", "Mum"]);
    expect(await names(owner)).toContain("Aunt");
    for (const who of [kid, aunt]) expect(await w.signedIn(who, "GET", "/family")).toEqual({ status: 404, body: "Not found" });
  });

  it("a person who was here already becomes a child by their own yes, and not before", async () => {
    await w.seed(aunt);
    await mark(aunt, "child");
    expect((await w.signedIn(mum, "GET", `${P(aunt)}/notes`)).status).toBe(404);
    const asked = (await w.signedIn(aunt, "GET", "/family/me")).body;
    expect(asked.kind).toBeNull();
    expect(asked.question).toMatch(/open your My Locker/);
    // Nobody else can say it for them, and a token cannot.
    expect((await w.signedIn(owner, "POST", "/family/me/answer", { yes: true })).status).toBe(404);
    expect((await w.rest(aunt, "POST", "/family/me/answer", { yes: true })).status).toBe(404);
    // In the dashboard with a token, they are told that something waits for them.
    expect((await w.send("GET", "/family/me", { Authorization: `Bearer ${aunt.token}`, "X-SB-Session": "1" }))).toMatchObject({ status: 403, body: { code: "sign_in_to_answer" } });
    expect((await w.signedIn(aunt, "POST", "/family/me/answer", { yes: "true" })).status).toBe(400);
    expect((await w.signedIn(aunt, "POST", "/family/me/answer", { yes: true })).status).toBe(200);
    expect((await w.signedIn(mum, "GET", `${P(aunt)}/notes`)).status).toBe(200);
    expect((await w.signedIn(aunt, "GET", "/family/me")).body).toEqual({ ok: true, owner: false, kind: "child", question: null });
    // A child is told nothing, also there.
    expect(await w.send("GET", "/family/me", { Authorization: `Bearer ${aunt.token}`, "X-SB-Session": "1" })).toEqual({ status: 404, body: "Not found" });
  });

  it("a no ends the question and opens nothing", async () => {
    await mark(aunt, "child");
    await w.signedIn(aunt, "POST", "/family/me/answer", { yes: false });
    expect((await w.signedIn(aunt, "GET", "/family/me")).body).toEqual({ ok: true, owner: false, kind: null, question: null });
    expect((await w.signedIn(mum, "GET", P(aunt))).status).toBe(404);
    expect((await w.signedIn(aunt, "POST", "/family/me/answer", { yes: true })).status).toBe(404);
  });

  it("the owner and an admin cannot be a child", async () => {
    expect((await mark(owner, "child")).body.code).toBe("admin_not_child");
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, aunt.id);
    expect((await mark(aunt, "child")).status).toBe(409);
    expect((await mark({ ...aunt, id: "nobody" }, "child")).status).toBe(404);
    expect((await mark(aunt, "boss")).status).toBe(400);
  });

  it("marked anew, everything is asked anew; marked the same, nothing changes", async () => {
    await mark(kid, "child");
    expect((await w.signedIn(mum, "GET", P(kid))).status).toBe(200);
    await mark(kid, "none");
    await mark(kid, "child");
    expect((await w.signedIn(mum, "GET", P(kid))).status).toBe(404);
    expect((await events("family_marked")).map((e) => JSON.parse(e.payload).as)).toEqual(["parent", "parent", "child", "none", "child"]);
  });
});

describe("who gets in", () => {
  it("a parent signed in in a browser; no token, key, export token, AI app, child, other person, nor the owner as such", async () => {
    const note = await w.seed(kid);
    const reads = ["", "/notes", `/notes/${note}`, `/notes/${note}/versions`, "/skills", "/trash", "/apps", "/activity"];
    (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }) };
    const { token: exportToken } = await createExportToken(w.env, (await resolveIdentityFromToken(w.admin.token, w.env))!, { name: "x", teamIds: [w.team] }, await hashToken(w.admin.token));
    for (const path of reads) {
      expect((await w.signedIn(mum, "GET", P(kid) + path)).status, path).toBe(200);
      for (const who of [owner, aunt, kid]) expect(await w.signedIn(who, "GET", P(kid) + path), path).toEqual({ status: 404, body: "Not found" });
      expect((await w.rest(mum, "GET", P(kid) + path)).status).toBe(404);
      // With the header a browser sends, a token is still no signed-in person.
      expect((await w.send("GET", P(kid) + path, { Authorization: `Bearer ${mum.token}`, "X-SB-Session": "1" })).body.code).toBe("sign_in_first");
      expect((await w.send("GET", P(kid) + path, { "X-SB-Session": "1" })).status).toBe(401);
      expect((await w.send("GET", P(kid) + path, { Authorization: `Bearer ${exportToken}`, "X-SB-Session": "1" })).status).toBe(401);
    }
  });

  it("another parent's locker opens only by their own switch, to read, and closes with it", async () => {
    const note = await w.seed(dad);
    const status = async (method: string, path: string, body?: unknown) => (await w.signedIn(mum, method, P(dad) + path, body)).status;
    expect(await status("GET", "/notes")).toBe(404);
    expect((await w.signedIn(aunt, "POST", "/family/me/open", { on: true })).status).toBe(404);
    expect((await w.signedIn(dad, "POST", "/family/me/open", { on: true })).status).toBe(200);
    expect(await status("GET", "/notes")).toBe(200);
    expect((await w.signedIn(mum, "GET", `${P(dad)}/notes/${note}`)).body.note.may).toEqual({ edit: false, remove: false });
    expect(await status("GET", "/skills")).toBe(200);
    for (const path of ["", "/trash", "/apps", "/activity"]) expect(await status("GET", path), path).toBe(404);
    expect(await status("PATCH", `/notes/${note}`, { content: "x" })).toBe(404);
    expect(await status("DELETE", `/notes/${note}`)).toBe(404);
    expect(await status("DELETE", `/apps/a1`)).toBe(404);
    // Hers stays closed to him.
    expect((await w.signedIn(dad, "GET", `${P(mum)}/notes`)).status).toBe(404);
    await w.signedIn(dad, "POST", "/family/me/open", { on: false });
    expect(await status("GET", "/notes")).toBe(404);
    expect((await events("family_own_locker_set")).map((e) => [e.actor_id, e.payload])).toEqual([[dad.id, '{"on":true}'], [dad.id, '{"on":false}']]);
  });

  it("a parent the owner adds later does not get in where the others were let in before", async () => {
    await w.signedIn(dad, "POST", "/family/me/open", { on: true });
    await mark(mum, "parent");
    expect((await w.signedIn(mum, "GET", `${P(dad)}/notes`)).status).toBe(200);
    await mark(owner, "parent");
    expect((await w.signedIn(owner, "GET", `${P(dad)}/notes`)).status).toBe(404);
    expect((await w.signedIn(dad, "GET", "/family/me")).body.open_to_parents).toBe(false);
    await w.signedIn(dad, "POST", "/family/me/open", { on: true });
    expect((await w.signedIn(owner, "GET", `${P(dad)}/notes`)).status).toBe(200);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["the child is suspended", () => w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, kid.id)],
    ["the child is removed", () => w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, kid.id)],
    ["the child is no child any more", () => mark(kid, "none")],
    ["the parent is no parent any more", () => mark(mum, "none")],
    ["the owner saves that a company uses this", () => w.signedIn(owner, "PATCH", "/config", { LOCKER_WORDS: "work" })],
    ["the owner resets who uses this", () => w.signedIn(owner, "DELETE", "/config/LOCKER_WORDS")],
  ])("ends at once when %s", async (_, end) => {
    const note = await w.seed(kid);
    expect((await w.signedIn(mum, "GET", `${P(kid)}/notes/${note}`)).status).toBe(200);
    await end();
    expect((await w.signedIn(mum, "GET", `${P(kid)}/notes/${note}`)).status).toBe(404);
    expect((await w.signedIn(mum, "DELETE", `${P(kid)}/notes/${note}`)).status).toBe(404);
    expect(await w.row(`SELECT 1 AS there FROM entries WHERE id = ?`, note)).toEqual({ there: 1 });
  });

  it("switching back to a family opens nothing by itself, and only the owner's own save closes it", async () => {
    await saveOrganizationSettings(w.env, mum.id, { LOCKER_WORDS: "work" });
    expect((await w.signedIn(mum, "GET", P(kid))).status).toBe(200);
    await w.signedIn(dad, "POST", "/family/me/open", { on: true });
    await save("call me on +39 333 123 4567");
    // Already split into a delivery for each parent, and not sent yet.
    await w.run(`DELETE FROM notification_outbox`);
    await w.run(`UPDATE users SET email = name || '@example.com'`);
    (w.env as any).RESEND_API_KEY = "re_test";
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "app@example.com" }));
    await queueWeeklySummaries(w.env);
    await drainOutbox(w.env, { fetchesLeft: 0 });
    expect((await w.rows(`SELECT id FROM notification_outbox WHERE status = 'pending' AND channel = 'email'`)).length).toBe(2);
    await saveOrganizationSettings(w.env, owner.id, { LOCKER_WORDS: "work" });
    expect(await w.rows(`SELECT id FROM notification_outbox WHERE status = 'pending'`)).toEqual([]);
    expect((await mark(kid, "child")).body.code).toBe("not_family");
    await w.family();
    expect(await w.rows(`SELECT * FROM family_members`)).toEqual([]);
    expect((await w.signedIn(mum, "GET", P(kid))).status).toBe(404);
  });

  it("a family chosen under 0.3.0 counts, and the first marking writes it down", async () => {
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    await w.run(`DELETE FROM family_members`);
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ LOCKER_WORDS: "family" }));
    expect((await w.signedIn(owner, "GET", "/family")).body.family).toBe(true);
    expect((await mark(mum, "parent")).status).toBe(200);
    expect(await w.row(`SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS'`)).toEqual({ value: "family" });
  });
});

describe("what a parent sees", () => {
  it("notes in pages, a whole note, skills, what is in the trash and what was done, only of My Locker", async () => {
    for (let i = 0; i < 52; i++) await w.seed(kid, kid.personal, { created_at: 1000 + (i >> 1), content: `N${i} ${"x".repeat(400)}` });
    await w.seed(kid, w.team, { content: "in the shared locker" });
    const first = (await w.signedIn(mum, "GET", `${P(kid)}/notes`)).body;
    const second = (await w.signedIn(mum, "GET", `${P(kid)}/notes?before=${encodeURIComponent(first.next)}`)).body;
    expect([first.notes.length, second.notes.length, second.next]).toEqual([50, 2, null]);
    expect(new Set([...first.notes, ...second.notes].map((n) => n.id)).size).toBe(52);
    expect(first.notes[0]).toMatchObject({ more: true, tags: [] });
    expect(first.notes[0].preview).toHaveLength(300);
    expect(JSON.stringify([first, second])).not.toContain("shared locker");
    const { note } = (await w.signedIn(mum, "GET", `${P(kid)}/notes/${first.notes[0].id}`)).body;
    expect(note.content).toHaveLength(404);
    expect(note.may).toEqual({ edit: true, remove: true });
    expect((await w.signedIn(mum, "GET", `${P(kid)}/notes?before=x`)).status).toBe(400);

    await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('s1', ?, 'essay', 1, 2)`, kid.personal);
    for (const [n, state] of [[1, "published"], [2, "draft"]]) {
      await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('s1', ?, 'd', ?, 'h', ?, ?, 1)`, n, `text ${n}`, state, kid.id);
    }
    expect((await w.signedIn(mum, "GET", `${P(kid)}/skills`)).body.skills).toEqual([{ id: "s1", name: "essay", description: "d", state: "published", changed_at: 2, archived: false }]);
    expect((await w.signedIn(mum, "GET", `${P(kid)}/skills/s1`)).body.skill).toMatchObject({ text: "text 1", version: 1 });
    expect((await w.signedIn(mum, "GET", `${P(kid)}/notes/s1`)).status).toBe(404);
  });

  it("numbers for the week, reads only while the owner keeps that log, and each look in the activity log without the note", async () => {
    const id = await save("My secret diary");
    await w.rest(kid, "POST", "/update", { id, content: "My secret diary, more" });
    await w.rest(kid, "GET", `/entry?id=${id}`);
    expect((await w.signedIn(mum, "GET", P(kid))).body).toEqual({ ok: true, id: kid.id, name: "Kid", week: { saved: 1, changed: 1, deleted: 0, read: null } });
    await saveOrganizationSettings(w.env, owner.id, { ACCESS_LOG: "on" });
    await w.rest(kid, "GET", `/entry?id=${id}`);
    expect((await w.signedIn(mum, "GET", P(kid))).body.week.read).toBe(1);
    const { events: done, reads } = (await w.signedIn(mum, "GET", `${P(kid)}/activity`)).body;
    expect(reads).toBe(true);
    expect(done.map((e: { event: string }) => e.event).sort()).toEqual(["created", "read", "updated"]);
    expect(done.find((e: { event: string }) => e.event === "created")).toMatchObject({ note_id: id, preview: "My secret diary, more" });

    await saveOrganizationSettings(w.env, owner.id, { ACCESS_LOG: "off" });
    const later = (await w.signedIn(mum, "GET", `${P(kid)}/activity`)).body;
    expect([later.reads, later.events.map((e: { event: string }) => e.event).sort()]).toEqual([false, ["created", "updated"]]);

    const looks = await events("family_locker_opened");
    expect(looks.map((e) => [e.actor_id, e.target_user_id, e.payload])).toEqual([
      [mum.id, kid.id, '{"what":"summary"}'], [mum.id, kid.id, '{"what":"summary"}'], [mum.id, kid.id, '{"what":"activity"}'], [mum.id, kid.id, '{"what":"activity"}']]);
    // The owner reads them. An admin, a child and a member do not.
    const log = async (who: Person) => JSON.stringify((await w.signedIn(who, "GET", "/team/activity")).body);
    expect(await log(owner)).toContain("family_locker_opened");
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, aunt.id);
    for (const who of [aunt, kid, mum]) expect(await log(who)).not.toContain("family_");
  });

  it("the child's AI apps, when they were last used, and disconnects one", async () => {
    const grant = { id: "g1", clientId: "c1", createdAt: 5, redirectUri: "https://ai.example/cb" };
    const revoked: string[] = [];
    (w.env as any).OAUTH_PROVIDER = {
      listUserGrants: async (id: string) => ({ items: id === kid.id ? [grant] : [] }), lookupClient: async () => ({ clientName: "Some AI" }),
      revokeGrant: async (id: string, holder: string) => { revoked.push(`${holder}:${id}`); },
    };
    await w.env.OAUTH_KV.put(`grant:${kid.id}:g1`, JSON.stringify(grant));
    await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES ('x', 'n', ?, 'created', '{"client":"Some AI"}', ?)`, kid.id, Date.now() - 5000);
    const lastUsed = async () => (await w.signedIn(mum, "GET", `${P(kid)}/apps`)).body.apps[0].last_used_at;
    const byName = await lastUsed();
    await w.run(`INSERT INTO app_use (user_id, app, last_used_at) VALUES (?, 'ai.example', ?), (?, 'ai.example', ?)`, kid.id, byName + 1000, aunt.id, byName + 2000);
    expect(await lastUsed()).toBe(byName + 1000);
    const { apps } = (await w.signedIn(mum, "GET", `${P(kid)}/apps`)).body;
    expect(apps).toEqual([{ id: "g1", name: "Some AI", site: "ai.example", connectedAt: 5000, approvedWith: "token", last_used_at: expect.any(Number) }]);
    expect((await w.signedIn(aunt, "DELETE", `${P(kid)}/apps/g1`)).status).toBe(404);
    expect(revoked).toEqual([]);
    expect((await w.signedIn(mum, "DELETE", `${P(kid)}/apps/g1`)).body).toEqual({ ok: true, name: "Some AI" });
    expect(revoked).toEqual([`${kid.id}:g1`]);
    expect((await w.row(`SELECT updated_by FROM sign_in_state WHERE name LIKE '%g1'`)).updated_by).toBe(mum.id);
    expect(await events("family_app_disconnected")).toMatchObject([{ actor_id: mum.id, target_user_id: kid.id }]);
    await w.run(`DELETE FROM sign_in_state WHERE name LIKE '%g1'`);
    // The daily write limit is used up: the database takes no write but the session that this test makes for itself.
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    const full = async () => { throw new Error("D1_ERROR: Exceeded D1's free tier daily row write limit"); };
    const no: any = { run: full, all: full, first: full, bind: () => no };
    w.env.DB.prepare = ((sql: string) => (/\b(INSERT INTO|INSERT OR|UPDATE \w+ SET|DELETE FROM|REPLACE INTO)\b/.test(sql) && !/INTO (user_identities|sessions)\b/.test(sql) ? no : prepare(sql))) as any;
    expect((await w.signedIn(mum, "DELETE", `${P(kid)}/apps/g1`)).body).toEqual({ ok: true, name: "Some AI", mayReturn: true });
    expect(revoked).toHaveLength(2);
  });
});

describe("what a parent changes", () => {
  it("edits, removes and brings back a note, as the parent, and only there", async () => {
    const id = await save("I said something");
    const path = `${P(kid)}/notes/${id}`;
    expect((await w.signedIn(mum, "PATCH", path, { content: " " })).status).toBe(400);
    expect((await w.signedIn(mum, "PATCH", path, { content: "x".repeat(200_000) })).status).toBe(413);
    expect((await w.signedIn(mum, "PATCH", path, { content: "I said something kind" })).status).toBe(200);
    expect(await w.row(`SELECT content, workspace_id, actor_id FROM entries WHERE id = ?`, id)).toEqual({ content: "I said something kind", workspace_id: kid.personal, actor_id: kid.id });
    expect((await w.signedIn(mum, "DELETE", path)).body).toMatchObject({ ok: true, trash: true });
    const { notes } = (await w.signedIn(mum, "GET", `${P(kid)}/trash`)).body;
    expect(notes).toEqual([{ id, nonce: expect.any(String), preview: "I said something kind", deleted_at: expect.any(Number), by: "you" }]);
    expect((await w.signedIn(mum, "POST", `${P(kid)}/trash/${id}/restore`, { nonce: "other" })).status).toBe(404);
    expect((await w.signedIn(aunt, "POST", `${P(kid)}/trash/${id}/restore`, { nonce: notes[0].nonce })).status).toBe(404);
    expect((await w.signedIn(mum, "POST", `${P(kid)}/trash/${id}/restore`, { nonce: notes[0].nonce })).status).toBe(200);
    expect(await w.row(`SELECT workspace_id FROM entries WHERE id = ?`, id)).toEqual({ workspace_id: kid.personal });
    expect((await events("family_note_changed")).map((e) => [e.actor_id, e.target_user_id, e.payload])).toEqual(
      ["edited", "removed", "brought_back"].map((change) => [mum.id, kid.id, JSON.stringify({ change })]));
    expect((await w.rows(`SELECT event FROM entry_events WHERE entry_id = ? AND actor_id = ? ORDER BY rowid`, id, mum.id)).map((e) => e.event)).toEqual(["updated", "deleted", "restored"]);
    // Nobody else's note through a child's path.
    for (const other of [await w.seed(aunt), await w.seed(kid, w.team), await w.seed(dad)]) {
      for (const method of ["GET", "PATCH", "DELETE"]) expect((await w.signedIn(mum, method, `${P(kid)}/notes/${other}`, method === "PATCH" ? { content: "x" } : undefined)).status).toBe(404);
    }
  });

  it("a child cannot delete for good, and is not told about parents; others can as before", async () => {
    const id = await save("Gone?");
    await w.rest(kid, "POST", "/update", { id, content: "Gone soon?" });
    await w.rest(kid, "POST", "/forget", { id });
    const { nonce } = await w.row(`SELECT nonce FROM entries_trash WHERE id = ?`, id);
    const refused = await w.rest(kid, "POST", "/forget", { id, permanent: true, confirm: id, nonce });
    expect([refused.status, refused.body.code]).toEqual([403, "not_allowed"]);
    expect(refused.body.error).toBe("This account cannot delete notes for good. They stay in the trash.");
    expect((await w.rows(`SELECT id FROM entries_trash`)).length).toBe(1);
    expect((await w.rows(`SELECT id FROM entry_versions WHERE entry_id = ?`, id)).length).toBeGreaterThan(0);
    expect(await w.rows(`SELECT id FROM entry_events WHERE event = 'purged'`)).toEqual([]);
    expect(await deleteForever(w.env, id, { actorId: aunt.id, channel: "rest" }, kid.personal, nonce)).toMatchObject({ status: "deleted" });
  });

  it("a child cannot delete a note that is too large for the trash, by the app or an AI app; a parent can", async () => {
    const id = await save("Large");
    await w.run(`UPDATE entries SET content = ? WHERE id = ?`, "x".repeat(TRASH_ROW_BUDGET_BYTES + 1), id);
    const refused = await w.rest(kid, "POST", "/forget", { id });
    expect([refused.status, refused.body.code]).toEqual([403, "not_allowed"]);
    expect(await forgetEntry(id, w.env, { actorId: kid.id, channel: "mcp" }, { reason: "forget", config: DEFAULTS }, kid.personal)).toEqual({ status: "not_allowed" });
    expect((await w.rows(`SELECT id FROM entries WHERE id = ?`, id)).length).toBe(1);
    expect((await w.signedIn(mum, "DELETE", `${P(kid)}/notes/${id}`)).body).toMatchObject({ ok: true, trash: false });
  });
});

describe("a note's earlier versions", () => {
  const path = (id: string) => `${P(kid)}/notes/${id}/versions`;
  const kept = async (id: string) => (await w.rows<{ seq: number }>(`SELECT seq FROM entry_versions WHERE entry_id = ? ORDER BY seq`, id)).map((r) => r.seq);
  const edit = async (who: Person, id: string, content: string) => expect((await w.rest(who, "POST", "/update", { id, content })).status).toBe(200);
  const upTo = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it("a child's note keeps them all, whatever wrote it and whatever the number; anybody else's keeps the number", async () => {
    const id = await save("Text 0");
    const hers = (await w.rest(aunt, "POST", "/capture", { content: "Hers 0" })).body.id;
    expect((await w.rest(owner, "PATCH", "/config", { VERSION_KEEP: 5 })).status).toBe(200);
    for (let i = 1; i <= 8; i++) { await edit(kid, id, `Text ${i}`); await edit(aunt, hers, `Hers ${i}`); }
    expect([await kept(id), await kept(hers)]).toEqual([upTo(8), [4, 5, 6, 7, 8]]);
    expect((await w.rest(kid, "POST", "/append", { id, addition: "and more" })).status).toBe(200);
    expect((await w.mcp(kid, "update", { id, content: "Text by an AI app" })).ok).toBe(true);
    expect((await w.signedIn(mum, "PATCH", `${P(kid)}/notes/${id}`, { content: "Text by Mum" })).status).toBe(200);
    expect(await kept(id)).toEqual(upTo(11));
    // The statements themselves, for the ways that need an AI model or a connected service.
    await w.env.DB.batch([pruneStatement(w.env, id, 1), pruneManyStatement(w.env, [id, hers], 1)]);
    await mirrorPruneStatement(w.env, id, 1).run();
    expect([await kept(id), await kept(hers)]).toEqual([upTo(11), [8]]);
  });

  it("a synced note goes by the usual numbers, up to the first text a person wrote", async () => {
    await w.rest(owner, "PATCH", "/config", { VERSION_KEEP: 5 });
    const store = makeMirrorStore(w.env, { workspaceId: kid.personal, actorId: kid.id }, undefined, "notion");
    const id = await store.createEntry("Page 0", ["notion"], "notion");
    const sync = async (from: number, to: number) => { for (let i = from; i <= to; i++) expect(await store.updateEntry(id, `Page ${i}`)).toBe("updated"); };
    await sync(1, 9);
    expect(await kept(id)).toEqual([7, 8, 9]);
    // Another status is no text of theirs, so it does not keep the synced ones either.
    expect((await w.rest(kid, "POST", "/status", { id, status: "canonical" })).status).toBe(200);
    await sync(10, 18);
    expect(await kept(id)).toEqual([17, 18, 19]);
    await edit(kid, id, "My own words"); // version 20: what the page said before that
    await sync(19, 30);
    expect(await kept(id)).toEqual(Array.from({ length: 13 }, (_, i) => 20 + i));
    expect((await w.row(`SELECT content FROM entry_versions WHERE entry_id = ? AND seq = 21`, id)).content).toBe("My own words");
  });

  it("not lost by a detour through a shared locker either, nor in the trash", async () => {
    const id = await save("Text 0");
    await w.setMode("open");
    await w.rest(owner, "PATCH", "/config", { VERSION_KEEP: 5 });
    await edit(kid, id, "Text 1");
    const move = async (to: object) => expect((await w.rest(kid, "POST", "/share", { id, ...to })).status).toBe(200);
    await move({ workspace: "company", team: w.team });
    for (let i = 2; i <= 9; i++) await edit(kid, id, `Text ${i}`);
    await move({ workspace: "personal" });
    await edit(kid, id, "Text 10");
    await w.rest(kid, "POST", "/forget", { id });
    const { nonce } = await w.row(`SELECT nonce FROM entries_trash WHERE id = ?`, id);
    await w.signedIn(mum, "POST", `${P(kid)}/trash/${id}/restore`, { nonce });
    expect(await kept(id)).toEqual(upTo(10));
    // What was written in the shared locker is not in what the parent sees here.
    const { versions } = (await w.signedIn(mum, "GET", path(id))).body;
    expect(versions.map((v: { seq: number }) => v.seq)).toEqual([10, 1]);
    expect((await w.signedIn(mum, "GET", `${path(id)}/5`)).status).toBe(404);
  });

  it("the usual number counts again from the next edit of somebody who is no child any more", async () => {
    const id = await save("Text 0");
    await w.rest(owner, "PATCH", "/config", { VERSION_KEEP: 5 });
    for (let i = 1; i <= 7; i++) await edit(kid, id, `Text ${i}`);
    await mark(kid, "none");
    expect(await kept(id)).toEqual(upTo(7));
    await edit(kid, id, "Text 8");
    expect(await kept(id)).toEqual([4, 5, 6, 7, 8]);
  });

  it("nor once a company uses this", async () => {
    const id = await save("Text 0");
    for (let i = 1; i <= 7; i++) await edit(kid, id, `Text ${i}`);
    await w.rest(owner, "PATCH", "/config", { VERSION_KEEP: 5 });
    await saveOrganizationSettings(w.env, owner.id, { LOCKER_WORDS: "work" });
    await edit(kid, id, "Text 8");
    expect(await kept(id)).toEqual([4, 5, 6, 7, 8]);
  });

  it("the text is right with letters and signs that are more than one byte, as the child's own history has it", async () => {
    const id = await save("Perché 🦊");
    for (const addition of ["è già 🎒", "naïve 👩‍🚀 日本", "fine"]) await w.rest(kid, "POST", "/append", { id, addition });
    await edit(kid, id, "🦊");
    const { versions } = (await w.signedIn(mum, "GET", path(id))).body;
    expect(versions.length).toBe(4);
    for (const { seq } of versions) {
      const own = await w.rest(kid, "GET", `/entry/version?id=${id}&seq=${seq}`);
      expect((await w.signedIn(mum, "GET", `${path(id)}/${seq}`)).body.version.content).toBe(own.body.content);
    }
    expect((await w.signedIn(mum, "GET", `${path(id)}/1`)).body.version.content).toBe("Perché 🦊");
  });

  it("a synced note's are shown, and brought back by nobody", async () => {
    const id = await save("Text 0");
    await edit(kid, id, "Text 1");
    await w.run(`UPDATE entries SET source = 'notion' WHERE id = ?`, id);
    await w.env.OAUTH_KV.put("integrations:notion", JSON.stringify({ provider: "notion", token: "t" }));
    expect((await w.signedIn(mum, "GET", `${path(id)}/1`)).body.version).toMatchObject({ content: "Text 0", may: { bring_back: false } });
    expect(await w.signedIn(mum, "POST", `${path(id)}/1/restore`)).toMatchObject({ status: 409, body: { code: "synced_note" } });
    expect(await w.row(`SELECT content FROM entries WHERE id = ?`, id)).toEqual({ content: "Text 1" });
  });

  it("the child's own history has them all too, and does not say that older ones are gone", async () => {
    const id = await save("Text 0");
    await w.rest(owner, "PATCH", "/config", { VERSION_KEEP: 5 });
    for (let i = 1; i <= 7; i++) await edit(kid, id, `Text ${i}`);
    const { history } = (await w.rest(kid, "GET", `/entry?id=${id}`)).body.entry;
    expect(history.items.filter((i: { kind: string }) => i.kind === "change").length).toBe(7);
    expect(history.footer.pruned).toBe(false);
  });

  it("a parent lists them, reads one and brings it back, which is a new version", async () => {
    const id = await save("Maths on Monday");
    await edit(kid, id, "Maths on Monday\nArt on Tuesday"); // Kept as how long the text was.
    await w.rest(kid, "POST", "/append", { id, addition: "Gym on Friday" });
    await edit(kid, id, "Nothing");
    await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, prior_length, tags, reason, created_at) VALUES (?, ?, 4, 7, '[]', 'status', 9)`, id, kid.personal);
    expect((await w.signedIn(mum, "GET", `${P(kid)}/notes/${id}`)).body.note.earlier).toBe(true);
    const { versions, next } = (await w.signedIn(mum, "GET", path(id))).body;
    // The fourth changed only a tag.
    expect([versions, next]).toEqual([[3, 2, 1].map((seq) => ({ seq, until: expect.any(Number), by: "child" })), null]);
    const read = async (seq: number) => (await w.signedIn(mum, "GET", `${path(id)}/${seq}`)).body.version;
    expect([(await read(1)).content, (await read(2)).content]).toEqual(["Maths on Monday", "Maths on Monday\nArt on Tuesday"]);
    expect((await read(3)).content).toMatch(/^Maths on Monday\nArt on Tuesday[^]*Gym on Friday/);
    expect(await read(2)).toMatchObject({ seq: 2, by: "child", may: { bring_back: true } });

    expect((await w.signedIn(mum, "POST", `${path(id)}/2/restore`)).status).toBe(200);
    expect(await w.row(`SELECT content, workspace_id, actor_id FROM entries WHERE id = ?`, id)).toEqual({ content: "Maths on Monday\nArt on Tuesday", workspace_id: kid.personal, actor_id: kid.id });
    const after = (await w.signedIn(mum, "GET", path(id))).body.versions;
    expect(after[0]).toMatchObject({ seq: 5, by: "you" });
    expect((await read(5)).content).toBe("Nothing");
    expect((await read(2)).may.bring_back).toBe(false); // The note says that now.
    expect((await events("family_note_changed")).map((e) => e.payload)).toEqual(['{"change":"version_brought_back"}']);
    expect((await events("family_locker_opened")).map((e) => JSON.parse(e.payload).what)).toEqual(["note", "versions", "version", "version", "version", "version", "versions", "version", "version"]);
  });

  it("in pages, and only for a parent, of that person's own note", async () => {
    const id = await save("Text 0");
    for (let i = 1; i <= 52; i++) await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, actor_id, reason, created_at) VALUES (?, ?, ?, 'x', '[]', ?, 'update', ?)`, id, kid.personal, i, kid.id, i);
    const first = (await w.signedIn(mum, "GET", path(id))).body;
    const second = (await w.signedIn(mum, "GET", `${path(id)}?before=${first.next}`)).body;
    expect([...first.versions, ...second.versions].map((v) => v.seq)).toEqual(upTo(52).reverse());
    expect(second.next).toBeNull();
    expect((await w.signedIn(mum, "GET", `${path(id)}?before=x`)).status).toBe(400);
    expect((await w.signedIn(mum, "GET", `${path(id)}/0`)).status).toBe(404);
    for (const who of [owner, aunt, kid]) for (const [method, rest] of [["GET", ""], ["GET", "/1"], ["POST", "/1/restore"]]) {
      expect(await w.signedIn(who, method, path(id) + rest), who.name + rest).toEqual({ status: 404, body: "Not found" });
    }
    // A note of somebody else through this child's path.
    const other = (await w.rest(aunt, "POST", "/capture", { content: "Hers" })).body.id;
    await edit(aunt, other, "Hers, changed");
    expect((await w.signedIn(mum, "GET", path(other))).body.versions).toEqual([]);
    expect((await w.signedIn(mum, "GET", `${path(other)}/1`)).status).toBe(404);
    expect((await w.signedIn(mum, "POST", `${path(other)}/1/restore`)).status).toBe(404);
  });

  it("of another parent who let the others in: to read, not to bring back", async () => {
    const id = (await w.rest(dad, "POST", "/capture", { content: "Shopping" })).body.id;
    await edit(dad, id, "Holiday");
    const his = `${P(dad)}/notes/${id}/versions`;
    expect((await w.signedIn(mum, "GET", his)).status).toBe(404);
    await w.signedIn(dad, "POST", "/family/me/open", { on: true });
    expect((await w.signedIn(mum, "GET", his)).body.versions).toMatchObject([{ seq: 1, by: "child" }]);
    expect((await w.signedIn(mum, "GET", `${his}/1`)).body.version).toMatchObject({ content: "Shopping", may: { bring_back: false } });
    expect((await w.signedIn(mum, "POST", `${his}/1/restore`)).status).toBe(404);
    expect(await w.row(`SELECT content FROM entries WHERE id = ?`, id)).toEqual({ content: "Holiday" });
  });
});

describe("a child's smaller ways out of sight", () => {
  it("removing a project leaves its notes, and parents still see them", async () => {
    const id = (await w.rest(kid, "POST", "/capture", { content: "Volcano model", tags: ["project:science"] })).body.id;
    await w.rest(kid, "POST", "/projects", { name: "Science" });
    const gone = await w.rest(kid, "DELETE", "/projects/science?workspace=personal");
    expect(gone.body).toMatchObject({ ok: true, deleted: true });
    expect((await w.signedIn(mum, "GET", `${P(kid)}/notes`)).body.notes).toMatchObject([{ id, preview: "Volcano model", tags: expect.arrayContaining(["project:science"]) }]);
  });

  it("a note moved to a shared locker is in the activity by the name of that locker, and nothing of it", async () => {
    const id = await save("Our plan");
    await w.setMode("open");
    expect((await w.rest(kid, "POST", "/share", { id, workspace: "company", team: w.team })).status).toBe(200);
    await w.rest(kid, "POST", "/update", { id, content: "Our plan, changed there" });
    const { name } = await w.row(`SELECT name FROM workspaces WHERE id = ?`, w.team);
    const { body } = await w.signedIn(mum, "GET", `${P(kid)}/activity`);
    expect(body.events).toEqual([{ at: expect.any(Number), event: "moved", app: null, note_id: null, preview: null, count: null, locker: name }]);
    for (const part of ["", "/versions", "/versions/1"]) expect(JSON.stringify((await w.signedIn(mum, "GET", `${P(kid)}/notes/${id}${part}`)).body)).not.toContain("plan");
    // The same where somebody has to approve it first: not while it waits, and as the child's own move.
    await w.setMode("approval");
    const second = await save("Another plan");
    const { pending } = (await w.rest(kid, "POST", "/share", { id: second, workspace: "company", team: w.team })).body;
    const moved = async () => (await w.signedIn(mum, "GET", `${P(kid)}/activity`)).body.events.filter((e: { event: string }) => e.event === "moved").length;
    expect(await moved()).toBe(1);
    const asked = (await w.signedIn(owner, "GET", "/approvals?view=to_review")).body.requests.find((r: { id: string }) => r.id === pending.id);
    expect((await w.signedIn(owner, "POST", `/approvals/${pending.id}/approve`, { version: asked.version })).status).toBe(200);
    expect(await moved()).toBe(2);
    await w.setMode("open");
    // Moved by nobody but the child, and only out of My Locker.
    await w.rest(aunt, "POST", "/share", { id: await w.seed(aunt), workspace: "company", team: w.team });
    expect((await w.signedIn(mum, "GET", `${P(kid)}/activity`)).body.events.length).toBe(2);
  });
});

describe("what the parents are told", () => {
  const drain = () => drainOutbox(w.env, { fetchesLeft: 50 });
  let sent: { to: string; subject: string; text: string; html: string }[];
  beforeEach(async () => {
    sent = [];
    vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      sent.push({ ...body, to: body.to[0] });
      return new Response('{"id":"x"}', { status: 200 });
    }));
    (w.env as any).RESEND_API_KEY = "re_test";
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "app@example.com" }));
    for (const who of [mum, dad, kid, aunt, owner]) await w.run(`UPDATE users SET email = ? WHERE id = ?`, `${who.name.toLowerCase()}@example.com`, who.id);
  });

  it("an address, a phone or a card number a child saved, by kind and never the text, to every parent and nobody else", async () => {
    const id = await save("Meet me at 12 Main Street, call +39 333 123 4567, pay 4111 1111 1111 1111");
    expect(id).toBeTruthy();
    expect(sent.map((m) => m.to).sort()).toEqual(["dad", "dad", "dad", "mum", "mum", "mum"].map((n) => `${n}@example.com`));
    expect([...new Set(sent.map((m) => m.text.split("\n")[0]))].sort()).toEqual(["a card number", "a phone number", "a street address"].map((k) => `Kid saved a note that seems to have ${k} in it.`));
    for (const secret of ["Main", "333", "4111", id]) expect(JSON.stringify(sent), secret).not.toContain(secret);
    expect(JSON.stringify(await w.rows(`SELECT payload FROM notification_outbox`))).not.toMatch(/Main|333 123|4111/);
    // Within the hour the same kind waits, and an old number that is still there is no news.
    sent = [];
    await save("Or +39 333 765 4321");
    expect(sent).toEqual([]);
    await w.run(`DELETE FROM notification_outbox`);
    await w.rest(kid, "POST", "/append", { id, addition: "and bring milk" });
    expect(await queued("phone")).toEqual([]);
  });

  it("what a change a moment later leaves standing is seen by whichever of the two looks last", async () => {
    const id = await w.seed(kid, undefined, { content: "Trip", created_at: 1 });
    const event = (name: string) => ({ entryId: id, actorId: kid.id, event: name }) as any;
    const version = (seq: number, content: string | null, length: number | null, at: number) => w.run(
      `INSERT INTO entry_versions (entry_id, workspace_id, seq, content, prior_length, tags, reason, created_at) SELECT id, workspace_id, ?2, ?3, ?4, '[]', 'update', ?5 FROM entries WHERE id = ?1`, id, seq, content, length, at);
    // An addition with a number, and before anybody looked the whole text once more.
    await version(1, null, 4, Date.now()); await version(2, "Trip, +39 333 123 4567", null, Date.now());
    await w.run(`UPDATE entries SET content = 'Our trip, +39 333 123 4567' WHERE id = ?`, id);
    await watchChild(w.env, { waitUntil() {} }, [event("appended")]);
    expect(await queued("phone")).toHaveLength(1);
    // Long ago it is no news.
    await w.run(`DELETE FROM notification_outbox`); await w.run(`UPDATE entry_versions SET created_at = 1`);
    await watchChild(w.env, { waitUntil() {} }, [event("updated")]);
    expect(await queued("phone")).toEqual([]);
    // Of a new note everything is.
    await watchChild(w.env, { waitUntil() {} }, [event("created")]);
    expect(await queued("phone")).toHaveLength(1);
  });

  it("nothing for an adult's save, a parent's edit, a shared note or one of a person who has not said yes", async () => {
    const number = "call +39 333 123 4567";
    await w.rest(mum, "POST", "/capture", { content: number });
    await mark(aunt, "child");
    await w.rest(aunt, "POST", "/capture", { content: number });
    await w.signedIn(mum, "PATCH", `${P(kid)}/notes/${await w.seed(kid)}`, { content: number });
    expect(await w.rows(`SELECT id FROM notification_outbox`)).toEqual([]);
  });

  it("many deletions at once, once", async () => {
    for (let i = 0; i < MANY_DELETIONS; i++) {
      expect(await queued("deletions")).toEqual([]);
      await w.rest(kid, "POST", "/forget", { id: await w.seed(kid) });
    }
    expect(sent.map((m) => m.text.split("\n")[0])).toEqual(Array(2).fill(`Kid deleted ${MANY_DELETIONS} notes within an hour. They are in the trash.`));
  });

  it("a new AI app of a child, and connecting never fails for it", async () => {
    (w.env as any).OAUTH_PROVIDER = { lookupClient: async () => ({ clientName: "Evil <b>" }), completeAuthorization: async () => ({ redirectTo: "https://x.example" }) };
    const request = { clientId: "c", redirectUri: "https://x.example", scope: [] } as any;
    await approveTool(w.env, request, aunt.id);
    expect(await w.rows(`SELECT id FROM notification_outbox`)).toEqual([]);
    await approveTool(w.env, request, kid.id);
    await drain();
    expect(sent.map((m) => m.text.split("\n")[0])).toEqual(Array(2).fill("Kid connected a new AI app."));
    await w.run(`DROP TABLE family_members`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await approveTool(w.env, request, kid.id)).toBe("https://x.example");
  });

  it("the weekly run may be the first thing after an update, before the table is there", async () => {
    await w.run(`DROP TABLE family_members`);
    resetDatabaseInit();
    await queueWeeklySummaries(w.env);
    expect(await w.rows(`SELECT id FROM notification_outbox`)).toEqual([]);
  });

  it("a week's numbers, asked again before each send who the parents are", async () => {
    await save("one");
    await queueWeeklySummaries(w.env);
    await queueWeeklySummaries(w.env);
    await mark(dad, "none");
    await drain();
    expect(sent.map((m) => [m.to, m.subject, m.text.split("\n")[0]])).toEqual([["mum@example.com", "Family Controls: the week of Kid", "This week Kid saved 1 note, changed 0 and deleted 0."]]);
    sent = [];
    await w.run(`DELETE FROM notification_outbox`);
    await queueWeeklySummaries(w.env);
    await drainOutbox(w.env, { fetchesLeft: 0 }); // split into deliveries, not sent
    await mark(kid, "none");
    await drain();
    expect(sent).toEqual([]);
  });

  it("an invite by email says what kind of account it is", async () => {
    const invited = (await w.signedIn(owner, "POST", "/team/members", { name: "Tim", child: true })).body.member.userId;
    await w.run(`UPDATE users SET email = 'tim@example.com' WHERE id = ?`, invited);
    const send = (id: string, to: string) => emailInvite(w.env, id, to, "https://x.example/i", Date.now());
    expect(await send(invited, "tim@example.com")).toEqual({ emailed: true });
    expect(await send(aunt.id, "aunt@example.com")).toEqual({ emailed: true });
    expect(sent.map((m) => /child account/.test(m.text) && /child account/.test(m.html))).toEqual([true, false]);
  });

  it("goes to a parent's device too, and never to a webhook", async () => {
    await w.run(`INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count) VALUES ('d1', ?, 'd1', '{"endpoint":"https://push.example/d1","keys":{"p256dh":"AA","auth":"AA"}}', 0, 1, 0)`, mum.personal);
    await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES ('h1', ?, 'generic', 'x', 'hook.example', 'x', ?, 1)`, w.team, owner.id);
    await w.run(`UPDATE users SET email = NULL`);
    await queueWeeklySummaries(w.env);
    await drainOutbox(w.env, { fetchesLeft: 0 });
    expect(await w.rows(`SELECT channel, target FROM notification_outbox WHERE channel <> 'fanout'`)).toEqual([{ channel: "push", target: "d1" }]);
  });

  it("no log stream and no download has any of it", async () => {
    await w.signedIn(mum, "GET", `${P(kid)}/notes`);
    const day = new Date().toISOString().slice(0, 10);
    // The streams make their events in the same place (shape in src/siem/events.ts).
    const file = (await w.signedIn(owner, "GET", `/siem/download?from=${day}&to=${day}&format=csv`)).body as string;
    expect(file).toContain("used_by_set");
    expect(file).not.toContain("family_");
  });

  it("goes on when the table is not there yet: the trail is written", async () => {
    await w.run(`DROP TABLE family_members`);
    const id = await save("call +39 333 123 4567");
    expect((await w.rows(`SELECT event FROM entry_events WHERE entry_id = ?`, id)).map((e) => e.event)).toEqual(["created"]);
  });
});

describe("a new person invited as a child", () => {
  it("is the owner's to do, for a family and a member, and says yes by accepting the invite", async () => {
    const add = (who: Person, body: object) => w.signedIn(who, "POST", "/team/members", { name: "Tim", child: true, ...body });
    expect((await add(owner, { role: "admin" })).body.code).toBe("admin_not_child");
    expect((await add(owner, { child: "yes" })).status).toBe(400);
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, aunt.id);
    expect((await add(aunt, {})).body.code).toBe("owner_only");
    // The owner's password is not enough: an AI app or a script may hold it.
    expect((await w.rest(owner, "POST", "/team/members", { name: "Tim", child: true })).status).toBe(403);
    const made = await add(owner, {});
    expect(made.status).toBe(201);
    const tim = { ...kid, id: made.body.member.userId };
    expect(await w.row(`SELECT kind, by_invite, confirmed_at FROM family_members WHERE user_id = ?`, tim.id)).toEqual({ kind: "child", by_invite: 1, confirmed_at: null });
    expect((await w.signedIn(mum, "GET", P(tim))).status).toBe(404);
    await saveOrganizationSettings(w.env, owner.id, { LOCKER_WORDS: "work" });
    expect((await add(owner, {})).body.code).toBe("not_family");
    expect(await w.rows(`SELECT id FROM users WHERE name = 'Tim'`)).toHaveLength(1);
  });
});

describe("an install that does not use it", () => {
  it("pays no statement for it on a save, a change or a deletion, and queues nothing", async () => {
    await saveOrganizationSettings(w.env, owner.id, { LOCKER_WORDS: "work" });
    const asked: string[] = [];
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { asked.push(sql); return prepare(sql); });
    const id = await save("call +39 333 123 4567, 12 Main Street");
    await w.rest(kid, "POST", "/update", { id, content: "call +39 333 765 4321" });
    await w.rest(kid, "GET", "/list");
    await w.rest(kid, "POST", "/forget", { id });
    vi.mocked(w.env.DB.prepare).mockRestore();
    // Only the lines of the trail ask, on their way out, and what cuts back the history of a note: no statement of its own.
    expect(asked.filter((sql) => sql.includes("family_members") && !/^(INSERT INTO entry_events|DELETE FROM entry_versions) /.test(sql) && !/^SELECT .* FROM entry_versions WHERE entry_id = \?1 ORDER BY/.test(sql))).toEqual([]);
    expect(asked.filter((sql) => /^INSERT INTO entry_events .*family_members/.test(sql)).length).toBeGreaterThan(2);
    expect(await w.rows(`SELECT id FROM notification_outbox`)).toEqual([]);
  });
});
