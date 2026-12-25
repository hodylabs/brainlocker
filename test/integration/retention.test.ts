/**
 * Keeping the notes of a shared locker for a set time: who may set it, what goes to the trash, what stays, and what it
 * costs. Real SQL, and with EVAL_WORKERD=1 a real local D1, which has the limits on a statement that node:sqlite does not.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { endedAfter } from "../helpers/ended";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import type { Env } from "../../src/env";
import { resolveConfig } from "../../src/config";
import { dueLockersStatement, runRetention, type RetentionLocker } from "../../src/retention/run";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { notifySources } from "../../src/notify/sources";
import { drainOutbox, type DrainBudget } from "../../src/notify/outbox";
import { queueWeeklySummaries } from "../../src/family/alerts";
import { warnAboutOddActivity } from "../../src/warnings/check";
import { WARNING_KINDS } from "../../src/warnings/known";

const TEAM = "ws-design";
const OTHER = "ws-field";
const DAY = 86_400_000;
const ago = (days: number) => Date.now() - days * DAY;

const WORKERD = process.env.EVAL_WORKERD === "1";
let d1: Awaited<ReturnType<typeof openD1>> | null;
let w: ApprovalTeam;
let ada: Person; // owner of both lockers
let bo: Person; // member of Design

const patchable = (db: D1Database) => ({ prepare: (sql: string) => db.prepare(sql), batch: (l: D1PreparedStatement[]) => db.batch(l), exec: (sql: string) => db.exec(sql) }) as unknown as D1Database;
const set = (days: unknown, team = TEAM, who: Person = w.admin) => w.signedIn(who, "POST", "/retention", { team, days });
/** Set, and the 7 days are over. */
const keep = async (days: number, team = TEAM) => { expect((await set(days, team)).body.ok).toBe(true); await due(team); };
const due = (team = TEAM) => w.run(`UPDATE workspaces SET retention_from = 1 WHERE id = ?`, team);
const note = (id: string, extra: Record<string, unknown> = {}, team = TEAM) => w.seed(bo, team, { id, created_at: ago(200), ...extra });
const ids = async (table: string) => (await w.rows(`SELECT id FROM ${table} ORDER BY 1`)).map(r => r.id);
const events = (name: string) => w.rows(`SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = ? ORDER BY rowid`, name);
const night = () => runNightlyCleanup(w.env);
const count = async (sql: string, ...args: unknown[]) => (await w.row(`SELECT COUNT(*) AS n FROM ${sql}`, ...args)).n;
/** Changes the database after the batch that fills the trash was prepared, and before it runs. */
function beforeTheMove(change: () => Promise<unknown>) {
  const { batch, prepare } = w.env.DB;
  let filling = false;
  w.env.DB.prepare = ((sql: string) => { if (sql.includes("INSERT INTO entries_trash")) filling = true; return prepare.call(w.env.DB, sql); }) as typeof prepare;
  w.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
    if (filling) { Object.assign(w.env.DB, { batch, prepare }); await change(); }
    return batch.call(w.env.DB, statements);
  }) as typeof batch;
}

beforeEach(async () => {
  d1 = WORKERD ? await openD1("workerd") : null;
  w = await makeApprovalTeam(d1 ? { db: patchable(d1.db as unknown as Env["DB"]) } : {});
  for (const [id, name] of [[TEAM, "Design"], [OTHER, "Field"]]) await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, Date.now() + 1000);
  await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'on', 'x', 1), ('COMPANY_LOCKER', 'on', 'x', 1)`);
  ada = await w.person("Ada");
  bo = await w.person("Bo");
  for (const [who, team, role] of [[ada, TEAM, "owner"], [ada, OTHER, "owner"], [bo, TEAM, "member"]] as const) {
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, team, role);
  }
});
afterEach(async () => { await w.close(); await d1?.close(); });
afterAll(cleanTemp);

describe("the setting", () => {
  it("only the owner changes it, admins read it, and nobody else learns that it is here", async () => {
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ada.id);
    expect((await w.signedIn(w.admin, "GET", "/retention")).body).toMatchObject({ can_change: true, min_days: 30, max_days: 3650, wait_days: 7, per_night: 400 });
    expect((await set(365)).body).toMatchObject({ ok: true, changed: true, locker: { id: TEAM, name: "Design", days: 365 } });
    const seen = (await w.signedIn(ada, "GET", "/retention")).body;
    expect(seen.can_change).toBe(false);
    expect(seen.lockers.slice(-2)).toEqual([{ id: TEAM, name: "Design", days: 365, starts_at: expect.any(Number) }, { id: OTHER, name: "Field", days: null, starts_at: null }]
      .sort((a, b) => a.id < b.id ? -1 : 1));
    for (const [who, method, path] of [[bo, "GET", "/retention"], [bo, "POST", "/retention"], [ada, "POST", "/retention"], [bo, "GET", `/retention/preview?team=${TEAM}&days=30`], [ada, "GET", `/retention/preview?team=${TEAM}&days=30`]] as const) {
      expect((await w.signedIn(who, method, path, method === "POST" ? { team: TEAM, days: 30 } : undefined)).status, `${who.name} ${method} ${path}`).toBe(404);
    }
    expect(await events("retention_set")).toEqual([{ actor_id: w.admin.id, workspace_id: TEAM, payload: JSON.stringify({ teamId: TEAM, days: 365 }) }]);
  });

  it("takes 30 to 3650 days for a shared locker, never a My Locker or one being deleted", async () => {
    for (const days of [29, 3651, 30.5, "365", undefined, true]) expect(await set(days), String(days)).toMatchObject({ status: 400, body: { code: "bad_days" } });
    for (const team of [bo.personal, w.admin.personal, "nope", ""]) expect(await set(365, team), team).toMatchObject({ status: 404, body: { code: "not_found" } });
    await w.run(`UPDATE workspaces SET deleting = '{}' WHERE id = ?`, OTHER);
    expect((await set(365, OTHER)).status).toBe(404);
    expect(await count(`workspaces WHERE retention_days > 0`)).toBe(0);
    expect(await events("retention_set")).toEqual([]);
  });

  it("waits 7 days when it is turned on or shortened, not when it is made longer", async () => {
    const from = async () => (await w.row(`SELECT retention_from AS f FROM workspaces WHERE id = ?`, TEAM)).f;
    await set(365);
    expect(await from()).toBeGreaterThan(Date.now() + 7 * DAY - 60_000);
    await due();
    await set(400);
    expect(await from()).toBe(1);
    expect((await set(400)).body).toMatchObject({ ok: true, changed: false });
    expect(await from()).toBe(1);
    await set(100);
    expect(await from()).toBeGreaterThan(Date.now() + 7 * DAY - 60_000);
    expect((await set(null)).body.locker).toMatchObject({ days: null, starts_at: null });
    expect((await events("retention_set")).map(e => JSON.parse(e.payload).days)).toEqual([365, 400, 100, 0]);
  });

  it("somebody who stops being the owner in between changes nothing, and leaves no event and no notice", async () => {
    const batch = w.env.DB.batch;
    w.env.DB.batch = (async (l: D1PreparedStatement[]) => { w.env.DB.batch = batch; await w.run(`UPDATE users SET role = 'member' WHERE id = ?`, w.admin.id); return batch.call(w.env.DB, l); }) as typeof batch;
    expect((await set(365)).status).toBe(404);
    expect(await count(`workspaces WHERE retention_days > 0`)).toBe(0);
    expect(await events("retention_set")).toEqual([]);
    expect(await count(`notification_outbox`)).toBe(0);
  });

  it("says how many notes would go now, and moves none", async () => {
    await note("old"); await note("older", { created_at: ago(500) }); await note("canonical", { tags: '["status:canonical"]' });
    const preview = async (days: number) => (await w.signedIn(w.admin, "GET", `/retention/preview?team=${TEAM}&days=${days}`)).body;
    expect(await preview(100)).toEqual({ ok: true, team: TEAM, days: 100, would_go: 2 });
    expect((await preview(300)).would_go).toBe(1);
    expect(await preview(5)).toMatchObject({ code: "bad_days" });
    expect(await ids("entries_trash")).toEqual([]);
  });
});

describe("the nightly run", () => {
  it("moves the notes nobody changed for that long to the trash, whole, with one event for the locker", async () => {
    await keep(100);
    await note("a", { vector_ids: '["a-0"]' }); await note("b"); await note("fresh", { created_at: ago(99) }); await note("edited", { updated_at: ago(50) });
    await note("mine", {}, bo.personal); await note("elsewhere", {}, OTHER);
    await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e', 'a', 'fresh', 'relates_to', 0.5, 'explicit', '{}', 1, 1, ?)`, TEAM);
    await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES ('a', ?, 1, 'v1', '[]', '', 'rest', 'update', 1)`, TEAM);
    (w.env.VECTORIZE.getByIds as any) = vi.fn(async (asked: string[]) => asked.map(id => ({ id, metadata: { parentId: "a" } })));
    await night();
    expect(await ids("entries")).toEqual(["edited", "elsewhere", "fresh", "mine"]);
    expect(await w.rows(`SELECT id, reason, channel, deleted_by, json_array_length(edges_json) AS links FROM entries_trash ORDER BY id`)).toEqual([
      { id: "a", reason: "retention", channel: "system:retention", deleted_by: "", links: 1 }, { id: "b", reason: "retention", channel: "system:retention", deleted_by: "", links: 0 }]);
    expect(await count(`entry_versions WHERE entry_id = 'a'`)).toBe(1);
    expect(w.env.VECTORIZE.deleteByIds).toHaveBeenCalledWith(["a-0"]);
    expect(await events("retention_applied")).toEqual([{ actor_id: "", workspace_id: TEAM, payload: JSON.stringify({ teamId: TEAM, count: 2 }) }]);
    expect((await w.rows(`SELECT entry_id, event FROM entry_events ORDER BY entry_id`))).toEqual([{ entry_id: "a", event: "deleted" }, { entry_id: "b", event: "deleted" }]);
    await night();
    expect(await events("retention_applied")).toHaveLength(1);
  });

  it("moves nothing in the first 7 days, in a closed locker, in one being deleted, or when it is off again", async () => {
    await note("a");
    await set(100);
    await night();
    await due();
    await w.run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'TEAM_LOCKERS'`);
    await night();
    await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TEAM_LOCKERS'`);
    await w.run(`UPDATE workspaces SET deleting = '{"broken"' WHERE id = ?`, TEAM);
    expect((await w.env.DB.batch([(await import("../../src/retention/run")).dueLockersStatement(w.env)]))[0].results).toEqual([]);
    await w.run(`UPDATE workspaces SET deleting = '' WHERE id = ?`, TEAM);
    await set(null);
    await night();
    expect(await ids("entries")).toEqual(["a"]);
  });

  it("leaves out canonical notes, standing instructions, notes under a hold, every open task, and decisions with a date to come", async () => {
    await keep(100);
    const later = Date.now() + DAY;
    for (const [id, tags, extra] of [
      ["canonical", ["status:canonical"]], ["standing", ["standing:active"]],
      ["task", ["task"], { when_at: later }], ["task-late", ["task"], { when_at: ago(1) }], ["task-undated", ["task"], {}], ["decision", ["ledger:decision"], { when_at: later }],
    ] as const) await note(id, { tags: JSON.stringify(tags), ...extra });
    for (const [id, tags, extra] of [
      ["go-1", ["task", "task:done"], {}], ["go-2", ["task", "task:done"], { when_at: later }], ["go-4", ["ledger:decision"], { when_at: ago(1) }], ["go-5", ["idea"], { when_at: later }],
    ] as const) await note(id, { tags: JSON.stringify(tags), ...extra });
    await w.seed(ada, TEAM, { id: "held", created_at: ago(200) });
    await w.signedIn(w.admin, "POST", "/holds", { name: "n", reason: "r", scope: "person", target: ada.id });
    await night();
    expect(await ids("entries")).toEqual(["canonical", "decision", "held", "standing", "task", "task-late", "task-undated"]);
    expect(await ids("entries_trash")).toEqual(["go-1", "go-2", "go-4", "go-5"]);
  });

  it("a note taken back out of the trash, or shared into the locker, starts its time again", async () => {
    await keep(100);
    await note("back"); await note("shared", {}, bo.personal);
    await night();
    const [row] = await w.rows(`SELECT nonce FROM entries_trash WHERE id = 'back'`);
    expect((await w.rest(bo, "POST", "/restore", { id: "back", nonce: row.nonce })).status).toBe(200);
    expect((await w.rest(bo, "POST", "/share", { id: "shared", team: TEAM })).status).toBe(200);
    expect((await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = 'shared'`)).ws).toBe(TEAM);
    await night();
    expect(await ids("entries")).toEqual(["back", "shared"]);
  });

  it("a note imported with a date to come goes as one written on the day of the import", async () => {
    await keep(100);
    const future = Date.now() + 5000 * DAY;
    const at = (id: string, dates: object) => ({ id, content: `Imported ${id}`, tags: [], source: "api", workspace_id: TEAM, ...dates });
    const { body } = await w.rest(ada, "POST", "/import?restore_teams=1", { version: 3, edges: [], projects: [], teams: [{ id: TEAM, name: "Design" }],
      entries: [at("made", { created_at: future, updated_at: future }), at("changed", { created_at: ago(200), updated_at: future }), at("plain", { created_at: ago(200), updated_at: ago(200) })] });
    expect((await w.rows(`SELECT id FROM entries WHERE workspace_id = ? ORDER BY id`, TEAM)).map(r => r.id), JSON.stringify(body)).toEqual(["changed", "made", "plain"]);
    vi.useFakeTimers({ now: Date.now() + 101 * DAY, toFake: ["Date"] });
    try { await night(); } finally { vi.useRealTimers(); }
    expect(await ids("entries")).toEqual([]);
  });

  it("asks again in the write: a note edited, held or moved meanwhile stays, and so does everything when the setting changed", async () => {
    await keep(100);
    await note("a"); await note("b"); await note("c"); await note("d");
    beforeTheMove(async () => {
      await w.run(`UPDATE entries SET updated_at = ? WHERE id = 'a'`, Date.now());
      await w.run(`UPDATE entries SET workspace_id = ? WHERE id = 'b'`, bo.personal);
      await w.run(`UPDATE entries SET actor_id = ? WHERE id = 'c'`, ada.id);
      await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h', 'n', 'r', 'person', ?, 1, 'o')`, ada.id);
    });
    await night();
    expect(await ids("entries")).toEqual(["a", "b", "c"]);
    expect(JSON.parse((await events("retention_applied"))[0].payload).count).toBe(1);

    await note("e");
    beforeTheMove(() => w.run(`UPDATE workspaces SET retention_days = 3000 WHERE id = ?`, TEAM));
    await night();
    expect(await ids("entries")).toContain("e");
    expect(await events("retention_applied")).toHaveLength(1);
  });

  it("a live note whose old copy is still in the trash is never lost, and does not hold up the others", async () => {
    await keep(100);
    const copy = (id: string) => w.run(`INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason, nonce)
      VALUES (?, ?, '', 'old copy', '{}', '[]', '[]', ?, '', 'rest', 'forget', 'n')`, id, TEAM, Date.now());
    await note("a"); await note("b"); await note("c");
    await copy("a");
    // And one that gets such a copy, and is edited, between the read and the write.
    beforeTheMove(async () => { await copy("b"); await w.run(`UPDATE entries SET updated_at = ? WHERE id = 'b'`, Date.now()); });
    await night();
    expect(await ids("entries")).toEqual(["a", "b"]);
    expect(await w.rows(`SELECT id, reason FROM entries_trash ORDER BY id`)).toEqual([{ id: "a", reason: "forget" }, { id: "b", reason: "forget" }, { id: "c", reason: "retention" }]);
  });

  it("a note that a going one had replaced is current again, in one answer for the whole batch", async () => {
    await keep(100);
    const later = Date.now() + DAY;
    // "was" is an open task with a date to come once "now" is gone. Both are old, so both go in the same batch.
    await note("was", { tags: '["task"]', when_at: later, valid_until: 5 });
    await note("now", { valid_from: 5 });
    await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('s', 'now', 'was', 'supersedes', 1, 'explicit', '{}', 1, 1, ?)`, TEAM);
    await night();
    const live = await ids("entries"), trash = await ids("entries_trash");
    expect([...live, ...trash].sort()).toEqual(["now", "was"]);
    expect(trash).toContain("now");
  });

  it("a note too large for the trash with its links stays", async () => {
    await keep(100);
    await note("big", { content: "x".repeat(1_900_000) }); await note("small");
    await night();
    expect(await ids("entries")).toEqual(["big"]);
  });

  describe("notes that have to stay, as many as go in one night", () => {
    const run = async () => runRetention(w.env, (await dueLockersStatement(w.env).all<RetentionLocker>()).results, () => resolveConfig(w.env), 15_000, 2);
    const fill = async () => {
      await keep(100);
      for (const [i, id] of ["big1", "big2"].entries()) await note(id, { content: "x".repeat(1_900_000), created_at: ago(300 - i) });
      await note("small");
    };
    beforeEach(fill);

    it("the ones behind them go the next night, and later they are asked again", async () => {
      await run();
      expect(await ids("entries")).toEqual(["big1", "big2", "small"]);
      await run();
      expect(await ids("entries")).toEqual(["big1", "big2"]);
      await w.run(`UPDATE entries SET content = 'short' WHERE id = 'big1'`);
      await run();
      expect(await ids("entries")).toEqual(["big2"]);
    });

    it("wherever a run ends, the ones behind them go in the nights after it", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      for (let left = 0; ; left++) {
        // Each from the same start: the same notes, and no place kept from the run before.
        for (const table of ["entries", "entry_versions", "entry_events", "entries_trash", "admin_events"]) await w.run(`DELETE FROM ${table}`);
        await w.env.OAUTH_KV.delete(`retention:after:${TEAM}`);
        await fill();
        const { ended } = await endedAfter(w.env, left, async env => runRetention(env, (await dueLockersStatement(env).all<RetentionLocker>()).results, () => resolveConfig(env), 15_000, 2));
        for (let i = 0; i < 3; i++) await run();
        expect(await ids("entries"), `ended after ${left}`).toEqual(["big1", "big2"]);
        if (!ended) break;
      }
    }, 120_000);

    it.each(["not json", '{"at":"1","id":2}', "null"])("a place that cannot be read (%s) means from the first note", async (stored) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await w.env.OAUTH_KV.put(`retention:after:${TEAM}`, stored);
      await w.run(`UPDATE entries SET content = 'short' WHERE id = 'big1'`);
      await run();
      expect(await ids("entries")).toEqual(["big2", "small"]);
    });
  });
});

describe("beside the warnings and Family Controls", () => {
  it("what goes at night is nobody's deletion: no warning, no alert to parents, not in the weekly numbers, and one notice", async () => {
    await keep(100); // before it is a family, which cannot turn it on
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', 'x', 1), ('WARNINGS', ?, '', 1)`,
      JSON.stringify({ on: 1, kinds: Object.fromEntries(WARNING_KINDS.map(kind => [kind, 1])) }));
    await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', 'x', 1, 1), (?, 'parent', 'x', 1, 1)`, bo.id, ada.id);
    const hourly = async () => {
      const budget: DrainBudget = { fetchesLeft: 0 };
      await drainOutbox(w.env, budget);
      expect(budget.warnings?.on).toBeTruthy();
      await warnAboutOddActivity(w.env, budget);
    };
    const keys = async () => (await w.rows(`SELECT dedupe_key AS k FROM notification_outbox ORDER BY 1`)).map(r => r.k.split(":")[0]);
    for (let i = 0; i < 30; i++) await note(`n${i}`);
    await w.signedIn(w.admin, "POST", "/holds", { name: "n", reason: "r", scope: "locker", target: OTHER });
    await night();
    expect(await ids("entries_trash")).toHaveLength(30);
    await hourly();
    await queueWeeklySummaries(w.env);
    expect(await events("odd_activity")).toEqual([]);
    expect(await keys()).toEqual(["family_weekly", "retention_set"]);
    expect(JSON.parse((await w.row(`SELECT payload FROM notification_outbox WHERE dedupe_key LIKE 'family_weekly%'`)).payload)).toMatchObject({ deleted: 0, changed: 0 });
    // The same number by the person does warn, so the rest of this test asks the right thing.
    await w.run(`UPDATE entry_events SET actor_id = ?, payload = '{"channel":"rest"}'`, bo.id);
    await hourly();
    expect(await events("odd_activity")).toHaveLength(1);
  });
});

describe("the notice", () => {
  const queued = () => w.rows(`SELECT dedupe_key, target, payload FROM notification_outbox WHERE channel = 'fanout'`);

  it("goes once to everybody in the locker, not again when it is made longer or turned off", async () => {
    await set(365);
    const [row] = await queued();
    expect(row).toMatchObject({ dedupe_key: `retention_set:${TEAM}`, target: JSON.stringify({ teamId: TEAM }) });
    expect(JSON.parse(row.payload)).toMatchObject({ type: "retention_set", teamId: TEAM, days: 365 });
    const told = (await notifySources.retention(w.env, [TEAM, OTHER]));
    expect(told.get(TEAM)).toMatchObject({ teamName: "Design", days: 365 });
    expect(told.get(TEAM)!.people.sort()).toEqual([ada.id, bo.id].sort());
    expect(told.has(OTHER)).toBe(false);
    await w.run(`DELETE FROM notification_outbox`);
    await set(400); await set(null);
    expect(await queued()).toEqual([]);
    await set(400); await set(300);
    expect((await queued()).map(q => JSON.parse(q.payload).days)).toEqual([300]);
  });
});

describe("what it costs", () => {
  const many = (n: number, team: string, prefix: string) => w.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${n})
    INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) SELECT ? || i, 'c', '[]', 'api', i, '[]', ?, '' FROM n`, prefix, team);

  it("50,000 old notes go a bounded number a night, and the other locker has its turn the next night", async () => {
    await many(50_000, TEAM, "n");
    await many(10, OTHER, "f");
    await keep(100); await keep(100, OTHER);
    const calls = vi.spyOn(w.env.DB, "batch");
    const prepared = vi.spyOn(w.env.DB, "prepare");
    const res = await night();
    expect(res.rowsWritten).toBeLessThanOrEqual(15_000);
    const gone = await count(`entries_trash`);
    expect(gone).toBeGreaterThan(300);
    expect(gone).toBeLessThanOrEqual(400);
    expect(calls.mock.calls.length + prepared.mock.calls.filter(([sql]) => /ORDER BY e\.created_at, e\.id/.test(sql)).length).toBeLessThan(60);
    expect(await count(`entries_trash WHERE workspace_id = ?`, OTHER)).toBe(0);
    await night();
    expect(await count(`entries_trash WHERE workspace_id = ?`, OTHER)).toBe(10);
    // One event for each batch, in that batch: 50 notes at most.
    const told = await events("retention_applied");
    expect(told.map(e => e.workspace_id).filter((id, i, all) => id !== all[i - 1])).toEqual([TEAM, OTHER, TEAM]);
    expect(told.reduce((n, e) => n + JSON.parse(e.payload).count, 0)).toBe(await count(`entries_trash`));
    expect(Math.max(...told.map(e => JSON.parse(e.payload).count))).toBe(50);
  }, 120_000);

  it("a run in which nothing may go any more ends within the same bound", async () => {
    await many(50_000, TEAM, "n");
    await keep(100);
    const prepared = vi.spyOn(w.env.DB, "prepare"); // before the helper, which puts back what it found
    beforeTheMove(() => w.run(`UPDATE workspaces SET retention_days = 3000 WHERE id = ?`, TEAM));
    await night();
    expect(prepared.mock.calls.length).toBeLessThan(200);
    expect(await count(`entries_trash`)).toBe(0);
    expect(await events("retention_applied")).toEqual([]);
  }, 120_000);

  it.runIf(WORKERD)("one note writes no more rows than the budget counts", async () => {
    await many(50, TEAM, "n");
    await keep(100);
    let rows = 0;
    const batch = w.env.DB.batch;
    w.env.DB.batch = (async (l: D1PreparedStatement[]) => { const r = await batch.call(w.env.DB, l); rows += r.reduce((n, x) => n + ((x.meta as any).rows_written ?? 0), 0); return r; }) as typeof batch;
    await night();
    expect(await count(`entries_trash`)).toBe(50);
    expect(rows / 50).toBeLessThanOrEqual(30); // 13 for a plain note; the rest is for tags and links
  });
});
