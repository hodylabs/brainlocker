/** The owner's list of all shared lockers, and joining one: who may, what it says, and that everybody in the locker sees it. */
import { onVisitSql, visitsSql } from "../../src/lib/owner-visits";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { describe as sentence } from "../../src/notify/text";
import type { TeamNotice } from "../../src/notify/types";
import { ownerJoins, removeFromLocker } from "../../src/people/lockers";
import { rowsAfter } from "../../src/siem/events";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let ann: Person; // runs Design
let bo: Person; // a member of Design
let ada: Person; // an admin who is only in the Company Locker
const DESIGN = "ws-design";
const FIELD = "ws-field";
const LIST = "/team/lockers/all";
const JOIN = "/team/lockers/join";

const locker = (id: string, name: string) => w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, Date.now() + 1000);
const put = (who: { id: string }, id = DESIGN, role = "member") => w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, id, role);
const inside = async (who: { id: string } = w.admin, id = DESIGN) => w.row(`SELECT role FROM memberships WHERE user_id = ? AND workspace_id = ?`, who.id, id);
const join = (id: unknown = DESIGN, by: { id: string } = w.admin) => w.signedIn(by, "POST", JOIN, { id });
const leave = (who: { id: string } = w.admin, by = who, id = DESIGN) => w.signedIn(by, "POST", "/team/workspaces/members/remove", { team: id, id: who.id });
const visits = async (who: { id: string }, id = DESIGN) => (await w.signedIn(who, "GET", "/team/workspaces")).body.teams.find((t: any) => t.id === id)?.ownerVisits;
const events = (id = DESIGN) => w.rows(`SELECT event, actor_id AS by, target_user_id AS who, payload FROM admin_events WHERE workspace_id = ? ORDER BY rowid`, id);
const notices = async () => (await w.rows(`SELECT payload FROM notification_outbox WHERE dedupe_key LIKE 'owner_visit:%' AND channel = 'fanout' ORDER BY rowid`)).map((r) => JSON.parse(r.payload));
const kept = async () => JSON.stringify([
  await w.rows(`SELECT id, role, default_team, default_share FROM users ORDER BY id`), await w.rows(`SELECT * FROM memberships ORDER BY user_id, workspace_id`),
  await w.rows(`SELECT * FROM admin_events ORDER BY id`), await w.rows(`SELECT id FROM notification_outbox ORDER BY id`),
]);
const off = (name: "TEAM_LOCKERS" | "COMPANY_LOCKER") => w.run(`UPDATE sign_in_state SET value = 'off', updated_by = 'x' WHERE name = ?`, name);

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  await w.run(`UPDATE users SET created_at = created_at - 100000, name = 'Olga' WHERE id = ?`, w.admin.id);
  [ann, bo, ada] = [await w.person("Ann"), await w.person("Bo"), await w.person("Ada")];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ada.id);
  await locker(DESIGN, "Design");
  await put(ann, DESIGN, "owner"); await put(bo);
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

describe("who may", () => {
  it("is the owner, signed in, and nobody and nothing else", async () => {
    const key = (await w.rest(w.admin, "POST", "/script-keys", { name: "k", scopes: ["read", "write"], locker: "all" })).body.key;
    expect(key).toBeTruthy();
    const before = await kept();
    for (const [method, path, body] of [["GET", LIST, undefined], ["POST", JOIN, { id: DESIGN }]] as const) {
      for (const who of [ada, ann, bo]) {
        expect(await w.signedIn(who, method, path, body), `${who.name} ${path}`).toEqual({ status: 404, body: "Not found" });
        expect(await w.rest(who, method, path, body)).toEqual({ status: 404, body: "Not found" });
      }
      expect(await w.rest(w.admin, method, path, body)).toMatchObject({ status: 403, body: { ok: false, code: "sign_in_first" } });
      expect((await w.rest({ token: key }, method, path, body)).status).toBe(401);
      expect((await w.send(method, path, {}, body)).status).toBe(401);
    }
    expect(await kept()).toBe(before);
  });

  it("is asked again in the write itself", async () => {
    const session = async (who: { id: string }, expires = Date.now() + 60_000) => {
      const hash = crypto.randomUUID();
      await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 0, ?)`, hash, who.id, expires);
      return hash;
    };
    const before = await kept();
    await expect(ownerJoins(w.env, ada.id, await session(ada), DESIGN)).rejects.toMatchObject({ code: "changed" });
    await expect(ownerJoins(w.env, w.admin.id, await session(ada), DESIGN)).rejects.toMatchObject({ code: "changed" });
    await expect(ownerJoins(w.env, w.admin.id, await session(w.admin, 0), DESIGN)).rejects.toMatchObject({ code: "changed" });
    expect(await kept()).toBe(before);
    expect(await ownerJoins(w.env, w.admin.id, await session(w.admin), DESIGN)).toBe(true);
  });

  it("an admin sees a locker they are not in as before: not at all", async () => {
    expect(JSON.stringify((await w.signedIn(ada, "GET", "/team/workspaces?people=1")).body)).not.toContain("Design");
    expect((await w.signedIn(ada, "POST", "/team/workspaces/members", { team: DESIGN, id: ada.id })).status).toBe(404);
  });
});

describe("the list", () => {
  it("names every shared locker, who runs it and how it is, and says nothing about what is in it", async () => {
    await locker(FIELD, "Field");
    await locker("ws-gone", "Gone"); await locker("ws-into", "Into");
    await put(ada, FIELD); await put(w.admin, FIELD);
    await w.run(`UPDATE workspaces SET deleting = '{"to":"team"}' WHERE id = 'ws-gone'`);
    await w.run(`UPDATE workspaces SET deleting = '{"to":"team","as":"merge"}' WHERE id = 'ws-into'`);
    await w.seed(ann, DESIGN, { content: "nobody's business" });
    const gone = await w.person("Suspended"); await put(gone, DESIGN, "owner");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, gone.id);
    await off("COMPANY_LOCKER");
    const { status, body } = await w.signedIn(w.admin, "GET", LIST);
    expect(status).toBe(200);
    const root = body.lockers[0];
    expect(root).toMatchObject({ id: w.team, root: true, mine: true, closed: true, busy: "" });
    expect(body.lockers.slice(1)).toEqual([
      { id: DESIGN, name: "Design", root: false, people: 2, owners: ["Ann"], mine: false, closed: false, busy: "" },
      { id: FIELD, name: "Field", root: false, people: 2, owners: ["Ada", "Olga"], mine: true, closed: false, busy: "" },
      { id: "ws-gone", name: "Gone", root: false, people: 0, owners: [], mine: false, closed: false, busy: "deleting" },
      { id: "ws-into", name: "Into", root: false, people: 0, owners: [], mine: false, closed: false, busy: "merging" },
    ]);
    expect(JSON.stringify(body)).not.toMatch(/My Locker|business|notes/);
    for (const p of [ann, bo, w.admin]) expect(JSON.stringify(body)).not.toContain(p.personal);
  });

  it("takes one statement for the list itself, with 200 lockers", async () => {
    await w.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) INSERT INTO workspaces (id, kind, name, created_at) SELECT 'ws-n' || i, 'company', 'N' || i, 9e12 FROM n`);
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?, id, 0 FROM workspaces WHERE id LIKE 'ws-n%'`, bo.id);
    const prepared = vi.spyOn(w.env.DB, "prepare");
    // Refused for its body once it is clear who asks: what that takes is not the list.
    expect((await w.signedIn(w.admin, "POST", JOIN, {})).status).toBe(400);
    const who = prepared.mock.calls.splice(0).map(([sql]) => sql);
    expect((await w.signedIn(w.admin, "GET", LIST)).body.lockers).toHaveLength(202);
    expect(prepared.mock.calls.slice(0, who.length).map(([sql]) => sql)).toEqual(who);
    expect(prepared.mock.calls.slice(who.length).map(([sql]) => /AS mine/.test(sql))).toEqual([true]);
  });
});

describe("joining", () => {
  it("puts the owner in as a plain member, with an event of its own and no ordinary one", async () => {
    expect(await join()).toEqual({ status: 200, body: { ok: true, joined: true } });
    expect(await inside()).toEqual({ role: "member" });
    expect(await events()).toEqual([{ event: "owner_joined_locker", by: w.admin.id, who: w.admin.id, payload: JSON.stringify({ teamId: DESIGN }) }]);
    expect(await join()).toEqual({ status: 200, body: { ok: true, joined: false } });
    expect(await events()).toHaveLength(1);
    expect(await notices()).toHaveLength(1);
  });

  it("is refused for what is no open shared locker, each with its code, and changes nothing", async () => {
    const child = await w.person("Kid");
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0) ON CONFLICT(name) DO UPDATE SET value = 'family'`);
    await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', ?, 1, 1)`, child.id, w.admin.id);
    await locker("ws-gone", "Gone");
    await w.run(`UPDATE workspaces SET deleting = '{"to":"team"}' WHERE id = 'ws-gone'`);
    const before = await kept();
    expect((await join("")).status).toBe(400);
    expect((await join(7)).status).toBe(400);
    for (const [id, status, code] of [["nope", 404, "not_found"], [bo.personal, 409, "personal_locker"], [child.personal, 409, "child_locker"], ["ws-gone", 409, "team_busy"]] as const) {
      expect(await join(id), id).toMatchObject({ status, body: { ok: false, code, error: expect.any(String) } });
    }
    await off("TEAM_LOCKERS");
    expect(await join()).toMatchObject({ status: 409, body: { code: "locker_closed" } });
    expect(await kept()).toBe(before);
  });

  it("is refused past the most lockers one person can be in", async () => {
    await w.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 39) INSERT INTO workspaces (id, kind, name, created_at) SELECT 'ws-n' || i, 'company', 'N' || i, 9e12 FROM n`);
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?, id, 0 FROM workspaces WHERE id LIKE 'ws-n%'`, w.admin.id);
    expect(await join()).toMatchObject({ status: 409, body: { code: "too_many_lockers" } });
  });

  it("reads after it are logged as for everybody", async () => {
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('ACCESS_LOG', 'on', 'x', 1) ON CONFLICT(name) DO UPDATE SET value = 'on'`);
    const id = await w.seed(ann, DESIGN);
    expect((await w.signedIn(w.admin, "GET", `/entry?id=${id}`)).status).toBe(404);
    await join();
    expect((await w.signedIn(w.admin, "GET", `/entry?id=${id}`)).status).toBe(200);
    expect((await w.rows(`SELECT workspace_ids AS ws FROM access_events WHERE actor_id = ?`, w.admin.id)).some((r) => r.ws.includes(DESIGN))).toBe(true);
  });
});

describe("everybody in the locker is told", () => {
  it("in a line that stays there for every member, with who and when, and when the owner left", async () => {
    expect(await visits(bo)).toBeUndefined();
    const from = Date.now();
    await join();
    for (const who of [ann, bo, w.admin]) expect(await visits(who), who.id).toEqual([{ name: "Olga", joinedAt: expect.any(Number), leftAt: null, merged: null }]);
    expect((await visits(bo))[0].joinedAt).toBeGreaterThanOrEqual(from);
    expect((await leave()).status).toBe(200);
    expect(await visits(bo)).toEqual([{ name: "Olga", joinedAt: expect.any(Number), leftAt: expect.any(Number), merged: null }]);
    await join();
    expect((await visits(bo)).map((v: any) => v.leftAt === null)).toEqual([true, false]);
    // Somebody who comes later sees it too, and nobody outside does.
    await put(ada);
    expect(await visits(ada)).toHaveLength(2);
    expect(JSON.stringify((await w.signedIn(w.sam, "GET", "/team/workspaces")).body)).not.toContain("ownerVisits");
    for (let i = 0; i < 11; i++) { await leave(); await join(); }
    expect(await visits(bo)).toHaveLength(10);
  });

  it("with a notice for each time, to the others in the locker", async () => {
    await join(); await leave();
    const told = await notices();
    expect(told.map((n) => n.type)).toEqual(["owner_visit", "owner_visit"]);
    const [came, left] = told;
    expect(came).toMatchObject({ teamName: "Design", personName: "Olga", left: false, merged: "" });
    expect(left).toMatchObject({ left: true });
    const [{ target }] = await w.rows(`SELECT target FROM notification_outbox WHERE dedupe_key = 'owner_visit:' || ?`, came.id);
    expect(JSON.parse(target).userIds.sort()).toEqual([ann.id, bo.id].sort());
    expect(sentence(came as TeamNotice)).toMatch(/^Olga, the owner of this Brain Locker, joined Design \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\)\./);
    expect(sentence(left as TeamNotice)).toMatch(/^Olga, the owner of this Brain Locker, is no longer in Design \(/);
  });

  it("in the activity log of admins there, and in what goes to a security system", async () => {
    await put(ada); await join(); await leave();
    const feed = (await w.signedIn(ada, "GET", "/team/activity")).body.events.filter((e: any) => e.event.startsWith("owner_"));
    expect(feed.map((e: any) => [e.event, e.actor]).sort()).toEqual([["owner_joined_locker", "Olga"], ["owner_left_locker", "Olga"]]);
    const { results } = await rowsAfter(w.env, "admin", 0, 100).all<any>();
    expect(results.filter((r) => r.event.startsWith("owner_")).map((r) => [r.event, r.locker_name])).toEqual([["owner_joined_locker", "Design"], ["owner_left_locker", "Design"]]);
  });

  it("also when somebody else takes the owner out again", async () => {
    await join();
    expect((await leave(w.admin, ann)).status).toBe(200);
    expect((await events()).at(-1)).toMatchObject({ event: "owner_left_locker", by: ann.id, who: w.admin.id });
    expect((await visits(bo))[0].leftAt).toEqual(expect.any(Number));
  });

  it("a visit also ends with the ordinary line that version 0.3 wrote, and an ordinary return is not that visit", async () => {
    await join();
    const removed = (id: string, who: string, at: number) => w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES (?, ?, ?, ?, 'team_member_removed', '{}', ?)`, id, who, who, DESIGN, at);
    const at = Date.now() + 5;
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, w.admin.id, DESIGN);
    await removed("old", w.admin.id, at);
    // Many others who left take no place of a visit.
    for (let i = 0; i < 25; i++) await removed(`o${i}`, w.sam.id, at);
    expect(await visits(bo)).toEqual([{ name: "Olga", joinedAt: expect.any(Number), leftAt: at, merged: null }]);
    expect((await w.signedIn(ann, "POST", "/team/workspaces/members", { team: DESIGN, id: w.admin.id })).status).toBe(200);
    await leave();
    expect((await events()).at(-1)!.event).toBe("team_member_removed");
    expect(await visits(bo)).toMatchObject([{ leftAt: at }]);
    expect(await notices()).toHaveLength(1);
    const ends = (await w.rows(`EXPLAIN QUERY PLAN SELECT ${visitsSql("'x'")}`)).map((r) => r.detail).filter((d) => /^(SEARCH|SCAN) e\b/.test(d));
    expect(ends).toEqual([expect.stringContaining("idx_admin_events_owner_visits")]);
    for (const sql of [visitsSql("'x'"), onVisitSql("'y'", "'x'")]) {
      const plan = (await w.rows(`EXPLAIN QUERY PLAN SELECT ${sql}`)).map((r) => r.detail).filter((d) => /admin_events|\bv\b/.test(d));
      expect(plan.some((d) => d.includes("idx_admin_events_owner_visits"))).toBe(true);
      expect(plan.filter((d) => d.startsWith("SCAN admin_events"))).toEqual([]);
    }
  });

  it("an ordinary removal is in the log before the owner can come back, so it does not end the visit that follows", async () => {
    const add = () => w.signedIn(ann, "POST", "/team/workspaces/members", { team: DESIGN, id: w.admin.id });
    await add();
    // Whatever writes a log line on its own, after the removal, waits until the owner is in again.
    let go = () => {};
    const later = new Promise<void>((r) => { go = r; });
    const waiting: Promise<unknown>[] = [];
    let inBatch = false;
    const batch = async (all: D1PreparedStatement[]) => { inBatch = true; try { return await w.env.DB.batch(all); } finally { inBatch = false; } };
    const DB = new Proxy(w.env.DB, { get: (db, key) => key === "batch" ? batch : key !== "prepare" ? (typeof (db as any)[key] === "function" ? (db as any)[key].bind(db) : (db as any)[key]) : (sql: string) => {
      const st = db.prepare(sql);
      if (!sql.includes("INSERT INTO admin_events")) return st;
      const bind = st.bind.bind(st);
      st.bind = (...args: unknown[]) => { const b = bind(...args); const run = b.run.bind(b); b.run = (async () => { if (!inBatch) await later; return run(); }) as typeof b.run; return b; };
      return st;
    } });
    await removeFromLocker({ ...w.env, DB }, { waitUntil: (p: Promise<unknown>) => { waiting.push(p); } } as any, DESIGN, w.admin.id, w.admin.id, w.roots);
    await join();
    go(); await Promise.all(waiting);
    expect((await events()).map((e) => e.event).sort()).toEqual(["owner_joined_locker", "team_member_added", "team_member_removed"]);
    expect((await events()).at(-1)!.event).toBe("owner_joined_locker");
    const { results } = await rowsAfter(w.env, "admin", 0, 100).all<any>();
    expect(results.filter((r) => r.event === "team_member_removed").map((r) => [r.locker_name, r.subject_name])).toEqual([["Design", "Olga"]]);
    expect(await visits(bo)).toMatchObject([{ leftAt: null }]);
    await leave();
    expect((await events()).at(-1)!.event).toBe("owner_left_locker");
    expect(await visits(bo)).toMatchObject([{ leftAt: expect.any(Number) }]);
  });

  it("ordinary comings and goings of the owner push no visit off the page", async () => {
    await join(); await leave();
    const before = await visits(bo);
    for (let i = 0; i < 25; i++) {
      expect((await w.signedIn(ann, "POST", "/team/workspaces/members", { team: DESIGN, id: w.admin.id })).status).toBe(200);
      await leave();
    }
    expect((await events()).filter((e) => e.event === "team_member_removed")).toHaveLength(25);
    expect(await visits(bo)).toEqual(before);
    expect(before).toMatchObject([{ leftAt: expect.any(Number) }]);
  });

  it("not for an owner who was added by the people there, nor for anybody else who leaves", async () => {
    expect((await w.signedIn(ann, "POST", "/team/workspaces/members", { team: DESIGN, id: w.admin.id })).status).toBe(200);
    await leave(); await leave(bo);
    expect((await events()).map((e) => e.event)).toEqual(["team_member_added", "team_member_removed", "team_member_removed"]);
    expect(await notices()).toEqual([]);
  });
});

describe("every other way in", () => {
  it("adding themselves by the ordinary route is the same join, signed in only", async () => {
    const before = await kept();
    const add = { team: DESIGN, id: w.admin.id };
    expect(await w.rest(w.admin, "POST", "/team/workspaces/members", add)).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
    expect(await kept()).toBe(before);
    expect(await w.signedIn(w.admin, "POST", "/team/workspaces/members", add)).toEqual({ status: 200, body: { ok: true, added: true } });
    expect((await events()).map((e) => e.event)).toEqual(["owner_joined_locker"]);
    expect(await notices()).toHaveLength(1);
    expect(await w.rest(w.admin, "POST", "/team/workspaces/members", add)).toEqual({ status: 200, body: { ok: true, added: false } });
  });

  const finish = async (res: { status: number; body: any }) => {
    for (let i = 0; res.status === 202 && i < 40; i++) res = await w.signedIn(w.admin, "POST", "/moves/continue", { id: res.body.id });
    return res;
  };
  const merge = async (from: string, to: string, leaveOut: string[] = []) =>
    finish(await w.signedIn(w.admin, "POST", "/moves", { from, to, leave: leaveOut, seen: (await w.signedIn(w.admin, "GET", `/moves/preview?from=${from}&to=${to}`)).body.seen }));

  it("merging a locker they are in into one they are not in tells the people there", async () => {
    await locker(FIELD, "Field"); await put(w.admin, FIELD); await put(w.sam, FIELD);
    const res = await merge(FIELD, DESIGN);
    expect(res.status).toBe(200);
    expect((await events()).map((e) => [e.event, e.who]).sort()).toEqual([["owner_joined_locker", w.admin.id], ["team_member_added", w.sam.id]]);
    expect(await visits(bo)).toEqual([{ name: "Olga", joinedAt: expect.any(Number), leftAt: null, merged: "Field" }]);
    const [n] = await notices();
    expect(sentence(n as TeamNotice)).toContain("merged Field into Design");
    // Undone, the owner is out again, and that is told as well.
    expect((await finish(await w.signedIn(w.admin, "POST", "/moves/undo", { id: res.body.id }))).status).toBe(200);
    expect(await inside()).toBeUndefined();
    expect((await visits(bo))[0].leftAt).toEqual(expect.any(Number));
    expect(await notices()).toHaveLength(2);
  });

  it("merging a locker they are not in into one they are in tells everybody who is there then", async () => {
    await locker(FIELD, "Field"); await put(w.admin, FIELD); await put(w.sam, FIELD, "owner");
    expect((await merge(DESIGN, FIELD)).status).toBe(200);
    expect((await events(FIELD)).filter((e) => e.event === "owner_joined_locker")).toHaveLength(1);
    expect(await visits(bo, FIELD)).toMatchObject([{ merged: "Design", leftAt: null }]);
    expect(await notices()).toHaveLength(1);
    await leave(w.admin, w.admin, FIELD);
    expect(await visits(bo, FIELD)).toMatchObject([{ merged: "Design", leftAt: expect.any(Number) }]);
  });

  it("a merge into a locker they are visiting is told again, and leaving ends both lines", async () => {
    await locker(FIELD, "Field"); await put(w.sam, FIELD);
    await join();
    expect((await merge(FIELD, DESIGN)).status).toBe(200);
    expect((await visits(bo)).map((v: any) => [v.merged, v.leftAt])).toEqual([["Field", null], [null, null]]);
    await leave();
    expect((await visits(bo)).every((v: any) => v.leftAt > 0)).toBe(true);
  });

  it("a merge that opens nothing new to the owner is told as before", async () => {
    await locker(FIELD, "Field"); await put(w.admin, FIELD); await put(w.sam, FIELD);
    // Left out of it, so they are not in the other one afterwards.
    expect((await merge(FIELD, DESIGN, [w.admin.id])).status).toBe(200);
    await locker("ws-a", "A"); await locker("ws-b", "B"); await put(w.admin, "ws-a"); await put(w.admin, "ws-b");
    expect((await merge("ws-a", "ws-b")).status).toBe(200);
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event LIKE 'owner_%'`)).toEqual([]);
    expect(await notices()).toEqual([]);
  });

  it("a merge needs a sign-in, also where a token may approve and when it does not bring the owner in", async () => {
    await w.close();
    w = await makeApprovalTeam({ oidc: false });
    await w.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on");
    await locker(DESIGN, "Design"); await locker(FIELD, "Field"); await put(w.sam); await put(w.admin, FIELD);
    const { seen } = (await w.rest(w.admin, "GET", `/moves/preview?from=${FIELD}&to=${DESIGN}`)).body;
    const send = (leaveOut: string[]) => w.rest(w.admin, "POST", "/moves", { from: FIELD, to: DESIGN, leave: leaveOut, seen });
    for (const leave of [[], [w.admin.id]]) expect(await send(leave)).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
    expect(await inside()).toBeUndefined();
  });
});
