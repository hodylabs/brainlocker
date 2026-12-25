/**
 * A legal hold: nothing under it goes away for good, whichever way it is asked, also when it starts halfway. Real SQL, and
 * with EVAL_WORKERD=1 a real local D1, which has the limits on a statement that node:sqlite does not.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { TEAM_DELETE_CHUNK } from "../../src/constants";
import type { Env } from "../../src/env";
import { trashMirroredEntries } from "../../src/memory/trash";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { pruneStatement } from "../../src/memory/versions";

const TEAM = "ws-design";
const OTHER = "ws-field";
const OLD = 1_000;
const BIG = 1_900_000; // more than a trash row holds, so forget deletes the note at once
const KEPT = "This is being kept for now. Ask the owner.";

const WORKERD = process.env.EVAL_WORKERD === "1";
let d1: Awaited<ReturnType<typeof openD1>> | null;
let w: ApprovalTeam;
let ada: Person; // owner of both lockers
let bo: Person; // member of Design

/** The local D1 is a proxy that ignores what a test puts in its place. */
const patchable = (db: D1Database) => ({ prepare: (sql: string) => db.prepare(sql), batch: (l: D1PreparedStatement[]) => db.batch(l), exec: (sql: string) => db.exec(sql) }) as unknown as D1Database;

const hold = async (scope: string, target?: string) => {
  const res = await w.signedIn(w.admin, "POST", "/holds", { name: "Case 7", reason: "A dispute", scope, target });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.hold.id as string;
};
const end = (id: string) => w.signedIn(w.admin, "POST", `/holds/${id}/end`);
/** A hold made by the database itself, in the middle of somebody else's work. */
const holdNow = (scope: string, target = "") => w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h', 'n', 'r', ?, ?, 1, 'o')`, scope, target);
/** Changes the database after the next batch was prepared, and before it runs. `skip`: how many batches to let pass first. */
function inTheGap(change: () => Promise<unknown>, skip = 0) {
  const batch = w.env.DB.batch;
  w.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
    if (skip-- <= 0) { w.env.DB.batch = batch; await change(); }
    return batch.call(w.env.DB, statements);
  }) as typeof batch;
}
const version = (entry: string, seq: number, workspace: string, actor = "x") =>
  w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (?, ?, ?, ?, '[]', ?, 'rest', 'update', ?)`, entry, workspace, seq, `v${seq}`, actor, seq);
const trashed = async (id: string, workspace: string, actor = "x", at = OLD) => {
  await w.run(`INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason, nonce)
    VALUES (?, ?, ?, 'c', json_object('id', ?, 'workspace_id', ?, 'created_at', 1), '[]', '["v-' || ? || '"]', ?, '', 'rest', 'forget', 'n-' || ?)`, id, workspace, actor, id, workspace, id, at, id);
  await version(id, 1, workspace, actor);
};
const edge = (id: string, a: string, b: string, workspace: string) =>
  w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, 'relates_to', 0.5, 'explicit', '{}', 1, 1, ?)`, id, a, b, workspace);
const ids = async (table: string, column = "id") => (await w.rows(`SELECT ${column} AS id FROM ${table} ORDER BY 1`)).map(r => r.id);
const forever = (who: Person, id: string) => w.rest(who, "POST", "/forget", { id, permanent: true, confirm: id, nonce: `n-${id}` });
const deleteLocker = (body: object = { to: "authors" }) => w.signedIn(ada, "POST", "/team/delete", { team: TEAM, confirmName: "Design", ...body });

beforeEach(async () => {
  d1 = WORKERD ? await openD1("workerd") : null;
  w = await makeApprovalTeam(d1 ? { db: patchable(d1.db as unknown as Env["DB"]) } : {});
  for (const [id, name] of [[TEAM, "Design"], [OTHER, "Field"]]) await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, Date.now() + 1000);
  await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'on', 'x', 1), ('COMPANY_LOCKER', 'on', 'x', 1)`);
  ada = await w.person("Ada");
  bo = await w.person("Bo");
  for (const [who, team, role] of [[ada, TEAM, "owner"], [ada, OTHER, "owner"], [bo, TEAM, "member"], [bo, OTHER, "member"]] as const) {
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, team, role);
  }
});
afterEach(async () => { await w.close(); await d1?.close(); });
afterAll(cleanTemp);

describe("the routes", () => {
  it("the owner starts and ends one, admins see them, and nobody else learns that they are here", async () => {
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ada.id);
    const id = await hold("locker", TEAM);
    const seen = await w.signedIn(ada, "GET", "/holds");
    expect(seen.body).toMatchObject({ ok: true, can_change: false, max: 20, holds: [{
      id, name: "Case 7", reason: "A dispute", scope: "locker", target: { id: TEAM, name: "Design" }, deleting: false, started_by: { id: w.admin.id }, ended_at: null, ended_by: null }] });
    expect((await w.signedIn(w.admin, "GET", "/holds")).body.can_change).toBe(true);
    for (const [who, method, path, body] of [
      [bo, "GET", "/holds"], [bo, "POST", "/holds", {}], [ada, "POST", "/holds", { name: "n", reason: "r", scope: "all" }], [ada, "POST", `/holds/${id}/end`], [bo, "POST", `/holds/${id}/end`],
    ] as const) expect((await w.signedIn(who, method, path, body)).status, `${who.name} ${method} ${path}`).toBe(404);

    expect((await end(id)).body.hold).toMatchObject({ id, ended_at: expect.any(Number), ended_by: { id: w.admin.id } });
    expect((await end(id)).body).toMatchObject({ code: "not_found" });
    expect(await w.rows(`SELECT event, actor_id, target_user_id, workspace_id, payload FROM admin_events WHERE event LIKE 'hold%' ORDER BY rowid`)).toEqual(["hold_started", "hold_ended"]
      .map(event => ({ event, actor_id: w.admin.id, target_user_id: "", workspace_id: "", payload: JSON.stringify({ hold: id, scope: "locker" }) })));
  });

  it("needs a name, a reason and somebody or something to keep, never a My Locker, and no more than 20 at a time", async () => {
    const ask = (body: object) => w.signedIn(w.admin, "POST", "/holds", { name: "n", reason: "r", scope: "all", ...body });
    for (const [body, code] of [
      [{ name: " " }, "bad_name"], [{ name: "x".repeat(61) }, "bad_name"], [{ reason: "" }, "bad_reason"], [{ reason: 5 }, "bad_reason"], [{ scope: "note" }, "bad_scope"],
      [{ scope: "locker" }, "bad_target"], [{ scope: "locker", target: bo.personal }, "bad_target"], [{ scope: "person", target: "nobody" }, "bad_target"],
    ] as const) expect(await ask(body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code } });
    expect(await ids("holds")).toEqual([]);
    for (let i = 0; i < 20; i++) expect((await ask({})).status).toBe(201);
    expect(await ask({})).toMatchObject({ status: 409, body: { code: "too_many" } });
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'hold_started'`)).toHaveLength(20);
  });

  it("somebody who stops being the owner in between changes nothing and leaves no event", async () => {
    inTheGap(() => w.run(`UPDATE users SET role = 'member' WHERE id = ?`, w.admin.id));
    expect((await w.signedIn(w.admin, "POST", "/holds", { name: "n", reason: "r", scope: "all" })).status).toBe(400);
    expect(await ids("holds")).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'hold_started'`)).toEqual([]);
  });
});

describe("what it covers", () => {
  it.each([["the locker", () => ["locker", TEAM]], ["all shared lockers", () => ["all"]], ["the person who wrote it", () => ["person", bo.id]]] as const)("%s: the nightly purge and delete for good leave it", async (_, scope) => {
    await trashed("a", TEAM, bo.id);
    await trashed("mine", bo.personal, bo.id);
    const [s, target] = scope() as [string, string?];
    const id = await hold(s, target);

    expect(await forever(bo, "a")).toMatchObject({ status: 409, body: { ok: false, code: "on_hold", error: `${KEPT} It stays in the trash.` } });
    expect((await runNightlyCleanup(w.env)).purged).toBe(1);
    // My Locker is never covered, and what may not go keeps its history.
    expect(await ids("entries_trash")).toEqual(["a"]);
    expect(await ids("entry_versions", "entry_id")).toEqual(["a"]);

    await end(id);
    expect(await ids("entries_trash")).toEqual(["a"]); // ending deletes nothing by itself
    expect((await runNightlyCleanup(w.env)).purged).toBe(1);
    expect(await ids("entries_trash")).toEqual([]);
    expect(await ids("entry_versions", "entry_id")).toEqual([]);
  });

  it("a person's hold covers a note they only edited, and no other", async () => {
    await trashed("edited", TEAM, ada.id);
    await version("edited", 2, TEAM, bo.id);
    await trashed("other", TEAM, ada.id);
    await hold("person", bo.id);
    await runNightlyCleanup(w.env);
    expect(await ids("entries_trash")).toEqual(["edited"]);
  });

  it("a locker's hold covers no other locker, and My Locker's delete for good says nothing of holds", async () => {
    await trashed("a", OTHER, bo.id);
    await trashed("mine", bo.personal, bo.id);
    await hold("locker", TEAM);
    for (const id of ["a", "mine"]) expect((await forever(bo, id)).status).toBe(200);
    expect(await forever(bo, "mine")).toMatchObject({ status: 404 });
  });

  it("moving a connected app's notes: the answer says how many of the refused ones a hold keeps, and nothing without one", async () => {
    const id = await w.seed(w.admin, w.team, { source: "notion" });
    await w.env.OAUTH_KV.put("integrations:notion", JSON.stringify({
      provider: "notion", authKind: "token", credentials: { token: "t" }, config: { mirrorWorkspace: "personal" },
      status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: { p: { entryId: id, version: "1" } }, createdAt: 1, updatedAt: 1,
    }));
    const move = async () => (await w.rest(w.admin, "POST", "/integrations/notion/move", {})).body;
    const h = await hold("all");
    expect(await move()).toMatchObject({ ok: true, moved: 0, refused: 1, kept: 1 });
    expect(await w.rows(`SELECT workspace_id AS at FROM entries WHERE id = ?`, id)).toEqual([{ at: w.team }]);
    await end(h);
    const after = await move();
    expect(after).toMatchObject({ ok: true, moved: 1, refused: 0 });
    expect(after).not.toHaveProperty("kept");
  });

  it("two holds on one note: it stays until the last has ended", async () => {
    await trashed("a", TEAM, bo.id);
    const first = await hold("locker", TEAM), second = await hold("person", bo.id);
    await end(first);
    expect((await forever(bo, "a")).status).toBe(409);
    await end(second);
    expect((await forever(bo, "a")).status).toBe(200);
  });

  it("editing and the trash still work, and no earlier text is dropped", async () => {
    const id = await w.seed(bo, TEAM);
    for (let i = 1; i <= 30; i++) await version(id, i, TEAM, bo.id);
    const h = await hold("locker", TEAM);
    expect((await w.rest(bo, "POST", "/update", { id, content: "Another text for this note." })).status).toBe(200);
    expect((await w.rows(`SELECT 1 FROM entry_versions WHERE entry_id = ?`, id)).length).toBe(31);
    await end(h);
    await pruneStatement(w.env, id, 20).run();
    expect((await w.rows(`SELECT 1 FROM entry_versions WHERE entry_id = ?`, id)).length).toBeLessThanOrEqual(20);
    await hold("locker", TEAM);
    expect((await w.rest(bo, "POST", "/forget", { id })).status).toBe(200);
    expect(await ids("entries_trash")).toEqual([id]);
  });
});

describe("a note that does not fit the trash", () => {
  it("is refused, with its links and history, on every surface, and goes once the hold ends", async () => {
    const id = await w.seed(bo, TEAM, { content: "x".repeat(BIG) });
    const near = await w.seed(bo, TEAM);
    await version(id, 1, TEAM);
    await edge("e", id, near, TEAM);
    const h = await hold("locker", TEAM);
    const before = await w.stored();
    expect(await w.rest(bo, "POST", "/forget", { id })).toMatchObject({ status: 409, body: { code: "on_hold", error: `${KEPT} It is too large for the trash, so it stays where it is.` } });
    expect((await w.mcp(bo, "forget", { id })).text).toContain(KEPT);
    expect(await w.stored()).toBe(before);
    await end(h);
    expect((await w.rest(bo, "POST", "/forget", { id })).status).toBe(200);
    expect(await ids("entries")).toEqual([near]);
  });

  it("of a child stays, whichever of the two reasons is given, and so does what is in the trash", async () => {
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', 'x', 1)`);
    await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', 'x', 1, 1), (?, 'parent', 'x', 1, 1)`, bo.id, ada.id);
    const big = await w.seed(bo, TEAM, { content: "x".repeat(BIG) });
    const own = await w.seed(bo, bo.personal);
    await trashed("t", TEAM, bo.id); await trashed("mine", bo.personal, bo.id);
    await hold("person", bo.id);
    for (const [path, body] of [["/forget", { id: big }], ["/forget", { id: "t", permanent: true, confirm: "t", nonce: "n-t" }]] as const) {
      expect([403, 409]).toContain((await w.rest(bo, "POST", path, body)).status);
    }
    await runNightlyCleanup(w.env);
    expect(await ids("entries")).toEqual([big, own].sort());
    expect(await ids("entries_trash")).toEqual(["t"]); // "mine" was in the trash of a My Locker, which no hold covers
    // The parent sees and removes what is in the child's My Locker as before, and learns nothing of the hold.
    const at = `/family/people/${bo.id}`;
    const seen = [await w.signedIn(ada, "GET", `${at}/notes`), await w.signedIn(ada, "DELETE", `${at}/notes/${own}`), await w.signedIn(ada, "GET", `${at}/trash`), await w.signedIn(bo, "GET", "/family/me")];
    expect(seen.map(r => r.status)).toEqual([200, 200, 200, 200]);
    expect(seen[2].body.notes.map((n: { id: string }) => n.id)).toEqual([own]);
    expect(JSON.stringify(seen)).not.toMatch(/on_hold|being kept|Case 7/);
  });

  it("whose links do not fit is refused too, because those would be lost", async () => {
    const id = await w.seed(bo, TEAM), near = await w.seed(bo, TEAM);
    await edge("e", id, near, TEAM);
    await w.run(`UPDATE edges SET metadata = ?`, JSON.stringify({ x: "y".repeat(BIG) }));
    await hold("locker", TEAM);
    expect((await w.rest(bo, "POST", "/forget", { id })).status).toBe(409);
    expect(await ids("edges")).toEqual(["e"]);
    expect(await ids("entries_trash")).toEqual([]);
  });

  it("is left alone when an integration goes with its notes, while the rest of the page goes to the trash", async () => {
    const big = await w.seed(bo, TEAM, { source: "notion", content: "x".repeat(BIG) }), small = await w.seed(bo, TEAM, { source: "notion" });
    await version(big, 1, TEAM);
    const purge = async () => trashMirroredEntries(w.env, await w.as(bo), [big, small], { provider: "notion" });
    inTheGap(() => holdNow("all"));
    expect(await purge()).toMatchObject({ purged: 1, skipped: 1 });
    expect(await ids("entries")).toEqual([big]);
    expect(await ids("entries_trash")).toEqual([small]);
    expect(await ids("entry_versions", "entry_id")).toEqual([big]);
    expect(await w.rows(`SELECT entry_id FROM entry_events WHERE event = 'deleted' AND entry_id = ?`, big)).toEqual([]);
    await w.run(`UPDATE holds SET ended_at = 1`);
    expect(await purge()).toMatchObject({ purged: 1 });
    expect(await ids("entries")).toEqual([]);
  });
});

describe("a hold that starts halfway", () => {
  it("through the nightly purge: what is not gone yet stays whole, with its vectors", async () => {
    await trashed("a", TEAM);
    await trashed("b", OTHER);
    inTheGap(() => holdNow("locker", TEAM));
    expect((await runNightlyCleanup(w.env)).purged).toBe(1);
    expect(await ids("entries_trash")).toEqual(["a"]);
    expect(await ids("entry_versions", "entry_id")).toEqual(["a"]);
    expect(await w.rows(`SELECT entry_id FROM entry_events WHERE event = 'purged'`)).toEqual([{ entry_id: "b" }]);
    const dropped = (w.env.VECTORIZE.deleteByIds as unknown as ReturnType<typeof vi.fn>).mock.calls.flat(2);
    expect(dropped).not.toContain("v-a");
  });

  it("through delete for good: nothing of it is gone", async () => {
    await trashed("a", TEAM, bo.id);
    const before = await w.stored();
    inTheGap(() => holdNow("all"));
    expect((await forever(bo, "a")).status).toBe(409);
    expect(await w.stored()).toBe(before);
  });

  it("through a locker's deletion: it pauses, says so, is passed over at night, and goes on when the hold has ended", async () => {
    for (let i = 0; i <= TEAM_DELETE_CHUNK; i++) await w.seed(bo, TEAM);
    await trashed("t", TEAM, bo.id);
    expect((await deleteLocker()).status).toBe(202);
    const left = await w.rows(`SELECT id FROM entries WHERE workspace_id = ?`, TEAM);
    expect(left.length).toBeGreaterThan(0);
    const h = await hold("locker", TEAM);
    expect((await w.signedIn(w.admin, "GET", "/holds")).body.holds[0].deleting).toBe(true);
    const go = () => w.signedIn(ada, "POST", "/team/delete/continue", { team: TEAM });
    expect(await go()).toMatchObject({ status: 202, body: { status: "deleting", code: "on_hold", message: `${KEPT} What is left in the locker stays. Deleting goes on when that has ended.` } });
    await runNightlyCleanup(w.env);
    expect(await w.rows(`SELECT id FROM entries WHERE workspace_id = ?`, TEAM)).toEqual(left);
    await end(h);
    // The same when it is on what a person wrote there, or on all lockers. Not when that person wrote nothing there.
    for (const [scope, target, waits] of [["person", bo.id, true], ["all", undefined, true], ["person", w.admin.id, false]] as const) {
      const other = await hold(scope, target);
      expect((await w.signedIn(w.admin, "GET", "/holds")).body.holds.find((x: { id: string }) => x.id === other).deleting, scope).toBe(waits);
      await end(other);
      expect((await w.signedIn(w.admin, "GET", "/holds")).body.holds.some((x: { deleting: boolean }) => x.deleting)).toBe(false);
    }
    let res = await go();
    for (let i = 0; i < 5 && res.status === 202; i++) res = await go();
    expect(res).toMatchObject({ status: 200, body: { status: "deleted" } });
  });

  it("in the last step of a locker's deletion: the locker, its history and its skills stay", async () => {
    await version("gone-elsewhere", 1, TEAM);
    await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('s', ?, 'x', 1, 1)`, TEAM);
    await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('s', 1, 'd', 't', 'h', 'published', ?, 1)`, bo.id);
    inTheGap(() => holdNow("person", bo.id), 2); // the claim, the first read, and then the finish
    expect((await deleteLocker()).status).toBe(202);
    expect(await ids("skills")).toEqual(["s"]);
    expect(await ids("skill_versions", "skill_id")).toEqual(["s"]);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, TEAM)).toHaveLength(1);
  });
});

describe("a locker and a person", () => {
  it("a locker with anything under a hold in it cannot be deleted, whatever kind of hold", async () => {
    await trashed("a", TEAM, bo.id);
    for (const [scope, target] of [["locker", TEAM], ["all"], ["person", bo.id]] as const) {
      const h = await hold(scope, target);
      const before = await w.stored();
      expect(await deleteLocker(), scope).toMatchObject({ status: 409, body: { code: "on_hold", error: `${KEPT} The locker and everything in it stay. Nothing was moved or deleted.` } });
      expect(await w.stored()).toBe(before);
      await end(h);
    }
    await hold("person", ada.id);
    expect([200, 202]).toContain((await deleteLocker()).status); // Ada wrote nothing here
  });

  it("whoever may not see the locker learns nothing of the hold", async () => {
    await hold("locker", TEAM);
    expect((await w.signedIn(w.sam, "POST", "/team/delete", { team: TEAM, to: "authors", confirmName: "Design" })).status).toBe(404);
  });

  it("a person under a hold is not removed, and is still suspended", async () => {
    const own = await w.seed(bo);
    const h = await hold("person", bo.id);
    const remove = () => w.signedIn(w.admin, "POST", "/team/members/remove", { id: bo.id, userId: bo.id, confirm: bo.id });
    const res = await remove();
    expect(res, JSON.stringify(res.body)).toMatchObject({ status: 409, body: { code: "on_hold", error: `${KEPT} The person was not removed. You can suspend them instead.` } });
    expect(await ids("entries")).toEqual([own]);
    expect((await w.row(`SELECT removed_at FROM users WHERE id = ?`, bo.id)).removed_at ?? 0).toBe(0);
    await end(h);
    expect((await remove()).status).toBe(200);
    expect(await ids("entries")).toEqual([]);
  });

  it("removing somebody else keeps the whole history of a note under a hold, says it once, and finishes when the hold ends", async () => {
    const id = await w.seed(bo, TEAM);
    await version(id, 1, bo.personal, bo.id); // from before it was shared
    await version(id, 2, TEAM, bo.id);
    await w.seed(bo);
    const h = await hold("locker", TEAM);
    expect((await w.signedIn(w.admin, "POST", "/team/members/remove", { id: bo.id, userId: bo.id, confirm: bo.id })).status).toBe(200);
    expect(await ids("entries")).toEqual([id]); // My Locker is gone
    expect(await w.rows(`SELECT seq FROM entry_versions WHERE entry_id = ? ORDER BY seq`, id)).toHaveLength(2);
    const told = () => w.rows(`SELECT 1 FROM admin_events WHERE event = 'member_removed'`);
    expect(await told()).toHaveLength(1);
    expect((await runNightlyCleanup(w.env)).removalResumed).toBe(false);
    await end(h);
    expect((await runNightlyCleanup(w.env)).removalResumed).toBe(true);
    expect(await told()).toHaveLength(1);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, bo.personal)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM entry_versions WHERE workspace_id = ?`, bo.personal)).toEqual([]);
  });
});

describe("moving a note", () => {
  const share = (id: string, body: object) => w.signedIn(bo, "POST", "/share", { id, ...body });

  it("out from under a hold is refused, also when the hold starts in between, and changes nothing", async () => {
    const id = await w.seed(bo, TEAM);
    const h = await hold("locker", TEAM);
    const before = await w.stored();
    for (const body of [{ workspace: "personal" }, { workspace: "company", team: OTHER }]) {
      expect(await share(id, body), JSON.stringify(body)).toMatchObject({ status: 409, body: { code: "on_hold", error: `${KEPT} It stays in the locker it is in.` } });
    }
    expect((await w.mcp(bo, "share", { id, workspace: "personal" })).text).toContain(KEPT);
    expect(await w.stored()).toBe(before);
    await end(h);
    inTheGap(() => holdNow("locker", TEAM));
    expect((await share(id, { workspace: "personal" })).status).toBe(409);
    expect((await w.row(`SELECT workspace_id FROM entries WHERE id = ?`, id)).workspace_id).toBe(TEAM);
  });

  it("to another shared locker is fine when it stays covered, and into a held locker it becomes covered", async () => {
    const a = await w.seed(bo, TEAM), b = await w.seed(bo, OTHER);
    const h = await hold("all");
    expect((await share(a, { workspace: "company", team: OTHER })).status).toBe(200);
    await end(h);
    await hold("locker", TEAM);
    expect((await share(b, { workspace: "company", team: TEAM })).status).toBe(200);
    expect((await share(b, { workspace: "personal" })).status).toBe(409);
  });
});

describe("links and skills", () => {
  it("a link of a kept note is not taken off", async () => {
    const a = await w.seed(bo, TEAM), b = await w.seed(bo, TEAM);
    await edge("e", a, b, TEAM);
    const h = await hold("locker", TEAM);
    const unlink = () => w.rest(bo, "POST", "/unlink", { source_id: a, target_id: b });
    expect(await unlink()).toMatchObject({ status: 409, body: { code: "on_hold", error: `${KEPT} The link stays.` } });
    expect((await w.mcp(bo, "unlink", { source_id: a, target_id: b })).text).toContain(KEPT);
    await end(h);
    expect((await unlink()).status).toBe(200);
    expect(await ids("edges")).toEqual([]);
  });

  it("a draft in a shared locker is not discarded, one in My Locker is", async () => {
    const draft = async (locker: object) => (await w.signedIn(bo, "POST", "/skills", { locker, name: "weekly", description: "How we write it.", text: "Write it.", action: "draft" })).body;
    const shared = await draft({ kind: "team", team_id: TEAM }), own = await draft({ kind: "personal" });
    await hold("person", bo.id);
    const discard = async (id: string) => w.signedIn(bo, "DELETE", `/skills/${id}/draft`, { hash: (await w.row(`SELECT hash FROM skill_versions WHERE skill_id = ?`, id)).hash });
    expect(await discard(shared.id)).toMatchObject({ status: 409, body: { code: "on_hold", error: `${KEPT} The draft stays.` } });
    expect((await discard(own.id)).status).toBe(200);
    expect(await ids("skill_versions", "skill_id")).toEqual([shared.id]);
  });
});

describe("what it costs", () => {
  it("50,000 notes under a hold in the trash are read once a night, and one that may go still does", async () => {
    await w.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 50000)
      INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason)
      SELECT 'k' || i, ?, '', 'c', '{}', '[]', '[]', 1, '', 'rest', 'forget' FROM n`, TEAM);
    await trashed("free", OTHER);
    await holdNow("locker", TEAM);
    const reads = vi.spyOn(w.env.DB, "prepare");
    const res = await runNightlyCleanup(w.env);
    expect(res.purged).toBe(1);
    expect(reads.mock.calls.filter(([sql]) => sql.includes("AS n\n       FROM entries_trash t")).length).toBeLessThanOrEqual(2);
    expect((await w.row(`SELECT COUNT(*) AS n FROM entries_trash`)).n).toBe(50000);
  });

  it("without a hold: no statement more than before for a delete that works", async () => {
    const id = await w.seed(bo, TEAM);
    await trashed("a", TEAM, bo.id, Date.now());
    const prepare = vi.spyOn(w.env.DB, "prepare");
    await w.rest(bo, "POST", "/forget", { id });
    expect((await forever(bo, "a")).status).toBe(200);
    expect(prepare.mock.calls.map(([sql]) => sql).filter(sql => /^\s*SELECT[\s\S]*FROM json_each\(\?1\) j WHERE/.test(sql))).toEqual([]);
  });
});
