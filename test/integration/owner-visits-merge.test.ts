/** A merge that lets the owner read a locker they were not in: the line in each locker, and who is told, also after an undo. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { describe as sentence } from "../../src/notify/text";
import { TEAM_DELETE_CHUNK } from "../../src/constants";
import { drainTeamDeletion } from "../../src/teams/delete";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let ann: Person; // runs Design
let bo: Person; // in Design
let cy: Person; // runs Field
let dee: Person; // in both
const DESIGN = "ws-design";
const FIELD = "ws-field";
const EXTRA = "ws-extra";

const locker = (id: string, name: string) => w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, Date.now() + 1000);
const put = (who: { id: string }, id: string, role = "member") => w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, id, role);
const post = (path: string, body: unknown, by: { id: string } = w.admin) => w.signedIn(by, "POST", path, body);
const finish = async (res: { status: number; body: any }) => {
  for (let i = 0; res.status === 202 && i < 40; i++) res = await post("/moves/continue", { id: res.body.id });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const merge = async (from: string, to: string, leave: { id: string }[] = []) =>
  finish(await post("/moves", { from, to, leave: leave.map((p) => p.id), seen: (await w.signedIn(w.admin, "GET", `/moves/preview?from=${from}&to=${to}`)).body.seen }));
const undo = async (id: string) => finish(await post("/moves/undo", { id }));
const join = async (id: string) => expect((await post("/team/lockers/join", { id })).body).toEqual({ ok: true, joined: true });
const out = (who: { id: string }, id: string) => post("/team/workspaces/members/remove", { team: id, id: who.id });
const visits = async (who: { id: string }, id: string) => (await w.signedIn(who, "GET", "/team/workspaces")).body.teams.find((t: any) => t.id === id)?.ownerVisits;
/** Of a locker, also while nobody is in it. */
const events = async (id: string) => (await w.rows(`SELECT event FROM admin_events WHERE workspace_id = ? AND event LIKE 'owner_%' ORDER BY rowid`, id)).map((r) => r.event);
/** What was queued since the last time, with the names of who it is for. */
let seen = 0;
const told = async () => {
  await w.flush();
  const rows = await w.rows(`SELECT target, payload FROM notification_outbox WHERE dedupe_key LIKE 'owner_visit:%' AND channel = 'fanout' ORDER BY rowid`);
  const names = new Map([[ann.id, "ann"], [bo.id, "bo"], [cy.id, "cy"], [dee.id, "dee"], [w.admin.id, "owner"], [w.sam.id, "sam"]]);
  return rows.slice(seen, (seen = rows.length)).map((r) => ({ to: JSON.parse(r.target).userIds.map((id: string) => names.get(id) ?? id).sort(), says: sentence(JSON.parse(r.payload)) }));
};

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  seen = 0;
  w = await makeApprovalTeam();
  await w.run(`UPDATE users SET created_at = created_at - 100000, name = 'Olga' WHERE id = ?`, w.admin.id);
  [ann, bo, cy, dee] = [await w.person("Ann"), await w.person("Bo"), await w.person("Cy"), await w.person("Dee")];
  await locker(DESIGN, "Design"); await locker(FIELD, "Field");
  await put(ann, DESIGN, "owner"); await put(bo, DESIGN); await put(dee, DESIGN);
  await put(cy, FIELD, "owner"); await put(dee, FIELD);
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

describe("the owner is only in the locker the notes go to", () => {
  beforeEach(() => put(w.admin, FIELD));

  it("tells everybody who was in the other one, once each, also who is left out, and not where it went", async () => {
    await merge(DESIGN, FIELD, [ann]);
    const all = await told();
    expect(all.map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
    expect(all[0].says).toMatch(/^Olga, the owner of this Brain Locker, can now read and change everything that was in Design \(.+ UTC\)\. Its notes are in another locker now\.$/);
    expect(all[0].says).not.toContain("Field");
    expect(await events(DESIGN)).toEqual(["owner_joined_locker"]);
    expect(await visits(bo, FIELD)).toMatchObject([{ name: "Olga", merged: "Design", leftAt: null }]);
    const { payload } = (await w.row(`SELECT payload FROM admin_events WHERE workspace_id = ? AND event = 'owner_joined_locker'`, DESIGN))!;
    for (const secret of [FIELD, "Field"]) expect(payload).not.toContain(secret);
  });

  it("tells them also when all of them are left out", async () => {
    await merge(DESIGN, FIELD, [ann, bo]);
    expect((await told()).map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
  });

  it("after an undo the line is in their locker, with its end, told once, and gone from the one the owner was in anyway", async () => {
    const { id } = await merge(DESIGN, FIELD, [ann]); await told();
    await undo(id);
    for (const who of [ann, bo, dee]) expect(await visits(who, DESIGN)).toEqual([{ name: "Olga", joinedAt: expect.any(Number), leftAt: expect.any(Number), merged: null, away: true }]);
    for (const who of [cy, dee, w.admin]) expect(await visits(who, FIELD)).toBeUndefined();
    expect(await events(DESIGN)).toEqual(["owner_joined_locker", "owner_left_locker"]);
    const all = await told();
    expect(all.map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
    expect(all[0].says).toMatch(/^The merge of Design into another locker was undone \(.+ UTC\)\. Olga, the owner of this Brain Locker, is not in Design\.$/);
    // The owner was added to Field as anybody, so leaving it is ordinary.
    expect((await out(w.admin, FIELD)).status).toBe(200);
    expect(await events(FIELD)).toEqual(["owner_joined_locker"]);
    // A second merge is a second time.
    await put(w.admin, FIELD); await merge(DESIGN, FIELD);
    expect((await told()).map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
  });

  it("after an undo, an earlier visit to the locker the owner was in goes on", async () => {
    await out(w.admin, FIELD); await join(FIELD); await told();
    const { id } = await merge(DESIGN, FIELD);
    expect(await visits(cy, FIELD)).toHaveLength(2);
    await undo(id);
    expect(await visits(cy, FIELD)).toMatchObject([{ leftAt: null, merged: null }]);
    await out(w.admin, FIELD);
    expect(await visits(cy, FIELD)).toMatchObject([{ leftAt: expect.any(Number) }]);
  });

  it("an undo ends it once, also when people changed meanwhile and the owner is out of the other locker", async () => {
    const { id } = await merge(DESIGN, FIELD, [ann]); await told();
    await out(bo, FIELD); await put(w.sam, FIELD); await out(w.admin, FIELD);
    await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, dee.id);
    await told();
    await undo(id);
    expect(await events(DESIGN)).toEqual(["owner_joined_locker", "owner_left_locker"]);
    expect((await visits(ann, DESIGN))[0]).toMatchObject({ away: true, leftAt: expect.any(Number) });
    const [end, ...more] = await told();
    expect(more).toEqual([]);
    expect(end.to).toContain("ann");
    expect(end.to).not.toContain("sam");
  });

  it("is still told when the merge is made final right away", async () => {
    const { id } = await merge(DESIGN, FIELD, [ann]);
    await finish(await post("/moves/finish", { id }));
    expect((await told()).map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
  });

  it("a merge that is refused writes and tells nothing", async () => {
    expect((await post("/moves", { from: DESIGN, to: FIELD, leave: [], seen: "old" })).status).toBe(409);
    expect(await events(DESIGN)).toEqual([]);
    expect(await told()).toEqual([]);
  });
});

describe("the owner is only in the locker that goes", () => {
  beforeEach(() => put(w.admin, DESIGN));

  it("tells who was in the other one, and an undo tells them it is over", async () => {
    const { id } = await merge(DESIGN, FIELD, [ann]);
    const [came, ...more] = await told();
    expect(more).toEqual([]);
    expect(came.to).toEqual(["cy", "dee"]);
    expect(came.says).toContain("merged Design into Field");
    expect(await events(DESIGN)).toEqual([]);
    await out(bo, FIELD);
    await undo(id);
    expect(await visits(cy, FIELD)).toMatchObject([{ merged: "Design", leftAt: expect.any(Number) }]);
    expect(await visits(ann, DESIGN)).toBeUndefined();
    expect((await told()).map((n) => n.to)).toEqual([["cy", "dee"]]);
  });

  it("tells nobody when the owner stays out", async () => {
    const { id } = await merge(DESIGN, FIELD, [w.admin]);
    await undo(id);
    expect([...await events(DESIGN), ...await events(FIELD), ...await told()]).toEqual([]);
  });
});

describe("the owner is in both, or in neither", () => {
  it("in both: nothing is new, with an undo after people changed and people left out", async () => {
    await put(w.admin, DESIGN); await put(w.admin, FIELD);
    const { id } = await merge(DESIGN, FIELD, [ann]);
    await out(bo, FIELD); await put(w.sam, FIELD);
    await undo(id);
    expect([...await events(DESIGN), ...await events(FIELD), ...await told()]).toEqual([]);
  });

  it("in neither: nothing is new, with an undo after people changed and people left out", async () => {
    const { id } = await merge(DESIGN, FIELD, [ann]);
    await out(bo, FIELD); await put(w.sam, FIELD);
    await undo(id);
    expect([...await events(DESIGN), ...await events(FIELD), ...await told()]).toEqual([]);
  });

  it("in neither, and joins afterwards: who was in the merged one is told as well, once each", async () => {
    const { id } = await merge(DESIGN, FIELD, [ann]); await told();
    await join(FIELD);
    const all = await told();
    expect(all.map((n) => n.to).sort()).toEqual([["ann"], ["bo", "cy", "dee"]]);
    expect(all.find((n) => n.to[0] === "ann")!.says).toContain("everything that was in Design");
    // Out and in again while it lasts: one line for Design.
    await out(w.admin, FIELD); await join(FIELD); await told();
    await undo(id);
    expect(await events(DESIGN)).toEqual(["owner_joined_locker", "owner_left_locker"]);
    expect(await visits(ann, DESIGN)).toMatchObject([{ away: true, leftAt: expect.any(Number) }]);
    expect((await told()).map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
    expect((await visits(cy, FIELD))[0]).toMatchObject({ leftAt: null });
  });

  it("in neither, and comes along with a third one: the same", async () => {
    await locker(EXTRA, "Extra"); await put(w.admin, EXTRA); await put(w.sam, EXTRA, "owner");
    await merge(DESIGN, FIELD, [ann]); await told();
    await merge(EXTRA, FIELD);
    expect((await told()).map((n) => n.to).sort()).toEqual([["ann"], ["bo", "cy", "dee"]]);
  });
});

describe("a locker that ends", () => {
  const remove = (to: string, target?: string, by: { id: string } = w.admin) => post("/team/delete", { team: DESIGN, to, target, confirmName: "Design" }, by);

  it("tells who was in it when the owner was not, and its notes go where the owner is", async () => {
    await put(w.admin, FIELD);
    expect((await remove("team", FIELD)).status).toBe(200);
    const all = await told();
    expect(all.map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
    expect(all[0].says).toMatch(/^Olga, the owner of this Brain Locker, can now read and change everything that was in Design \(.+ UTC\)\. Its notes are in another locker now\.$/);
    expect(await events(DESIGN)).toEqual(["owner_joined_locker"]);
    const [{ payload }] = await w.rows(`SELECT payload FROM admin_events WHERE event = 'owner_joined_locker'`);
    for (const secret of [FIELD, "Field"]) expect(payload).not.toContain(secret);
  });

  it("tells nobody when the owner was in it, when the notes go back to their writers, or when somebody else does it", async () => {
    await put(w.admin, DESIGN); await put(w.admin, FIELD);
    expect((await remove("team", FIELD)).status).toBe(200);
    expect(await told()).toEqual([]);
    for (const [to, target, by] of [["authors", undefined, w.admin], ["team", FIELD, ann]] as const) {
      await locker(DESIGN, "Design"); await put(ann, DESIGN, "owner"); await w.run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, 'owner')`, ann.id, FIELD);
      expect((await remove(to, target, by)).status).toBe(200);
      expect(await told()).toEqual([]);
    }
    expect(await events(DESIGN)).toEqual([]);
  });

  it("needs a sign-in for that, also where a token may approve", async () => {
    await w.close(); w = await makeApprovalTeam({ oidc: false });
    await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
    await w.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on");
    await locker(DESIGN, "Design"); await locker(FIELD, "Field"); await put(w.sam, DESIGN, "owner"); await put(w.admin, FIELD);
    const ask = () => w.rest(w.admin, "POST", "/team/delete", { team: DESIGN, to: "team", target: FIELD, confirmName: "Design" });
    expect(await ask()).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
    expect(await events(DESIGN)).toEqual([]);
    expect((await w.rest(w.admin, "POST", "/team/delete", { team: DESIGN, to: "authors", confirmName: "Design" })).body.code).toBe("sign_in_first");
    const { seen } = (await w.rest(w.admin, "GET", `/moves/preview?from=${DESIGN}&to=${FIELD}`)).body;
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, w.admin.id, FIELD);
    expect((await w.rest(w.admin, "POST", "/moves", { from: DESIGN, to: FIELD, leave: [], seen })).status).not.toBe(200);
    const again = (await w.rest(w.admin, "GET", `/moves/preview?from=${DESIGN}&to=${FIELD}`)).body.seen;
    expect((await w.rest(w.admin, "POST", "/moves", { from: DESIGN, to: FIELD, leave: [], seen: again })).body.code).toBe("sign_in_first");
    await put(w.admin, FIELD);
    // In it already, nothing new opens.
    await put(w.admin, DESIGN);
    expect((await ask()).status).toBe(200);
  });

  describe("notes without a current writer", () => {
    const got = /^Olga, the owner of this Brain Locker, got notes from Design that have no current writer \(.+ UTC\)\. That locker was merged or deleted\.$/;
    const names = async () => (await w.rows(`SELECT event FROM admin_events WHERE event IN ('owner_joined_locker', 'owner_got_notes') ORDER BY rowid`)).map((r) => r.event);

    it.each(["note", "trash"])("come to the owner who was not in the locker: told once (%s)", async (kind) => {
      const id = await w.seed(ann, DESIGN, { actor_id: "" });
      if (kind === "trash") {
        await w.run(`INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, deleted_at, deleted_by, reason) SELECT id, workspace_id, '', content, json_object('workspace_id', workspace_id), '[]', 1, '', 'forget' FROM entries WHERE id = ?`, id);
        await w.run(`DELETE FROM entries WHERE id = ?`, id);
      }
      expect((await remove("authors")).status).toBe(200);
      expect(await names()).toEqual(["owner_got_notes"]);
      const all = await told();
      expect(all.map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
      expect(all[0].says).toMatch(got);
    });

    it("tells nobody when every note has a writer, or when the owner was in it", async () => {
      await w.seed(ann, DESIGN);
      expect((await remove("authors")).status).toBe(200);
      await locker(DESIGN, "Design"); await put(ann, DESIGN, "owner"); await put(w.admin, DESIGN); await w.seed(ann, DESIGN, { actor_id: "" });
      expect((await remove("authors")).status).toBe(200);
      expect(await names()).toEqual([]);
      expect(await told()).toEqual([]);
    });

    it("tells it once when it goes on later, also for a writer, or whoever deleted it, who is removed in between", async () => {
      for (let i = 0; i < TEAM_DELETE_CHUNK + 2; i++) await w.seed(bo, DESIGN);
      const { status } = await remove("authors", undefined, ann);
      expect(status).toBe(202);
      expect(await names()).toEqual([]);
      await w.run(`UPDATE users SET removed_at = 5 WHERE id IN (?, ?)`, ann.id, bo.id);
      while (!(await drainTeamDeletion(w.env, DESIGN, { some: () => 1 })).done);
      await drainTeamDeletion(w.env, DESIGN);
      expect(await names()).toEqual(["owner_got_notes"]);
      expect((await told()).map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
    });

    it("the same for a note that a merge may not show to the other locker", async () => {
      await w.seed(ann, DESIGN, { actor_id: "", content: "token ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" });
      await merge(DESIGN, FIELD, [ann]);
      expect(await names()).toEqual(["owner_got_notes"]);
      const all = await told();
      expect(all.map((n) => n.to)).toEqual([["ann", "bo", "dee"]]);
      expect(all[0].says).toMatch(got);
    });
  });

  it("a deletion that is refused writes and tells nothing", async () => {
    expect((await remove("team", FIELD)).status).toBe(400);
    expect(await events(DESIGN)).toEqual([]);
    expect(await told()).toEqual([]);
  });

  it("does not take the notice about the owner with it", async () => {
    await locker(EXTRA, "Extra"); await put(w.admin, EXTRA);
    const queued = async () => (await w.rows(`SELECT status FROM notification_outbox WHERE dedupe_key LIKE 'owner_visit:%' AND channel = 'fanout'`)).length;
    await join(DESIGN);
    const res = await post("/team/delete", { team: DESIGN, to: "team", target: EXTRA, confirmName: "Design" });
    expect([200, 202]).toContain(res.status);
    expect(await queued()).toBe(1);
    await join(FIELD);
    await merge(FIELD, EXTRA);
    expect(await queued()).toBe(2);
    expect((await told()).map((n) => n.to)).toEqual([["ann", "bo", "dee"], ["cy", "dee"]]);
  });
});
