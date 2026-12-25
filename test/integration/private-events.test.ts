/** What happened to a note while it was private stays its author's, in the places that list events of many notes. GET /entry is in history-events-visibility.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const B = "ws-other-team";
let w: ApprovalTeam;
let sam: Person;
let n = 0;
beforeEach(async () => {
  w = await makeApprovalTeam();
  sam = w.sam;
  await w.setMode("open");
  await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Other', ?)`, B, Date.now());
});
afterEach(() => w.close());

const event = (id: string, name: string, payload: object = {}, who = sam) =>
  w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`, `ev-${++n}`, id, who.id, name, JSON.stringify(payload), Date.now() - 1000 + n);
const held = (id: string, reason: string) => event(id, "held", { reasons: [reason], channel: "mcp" });
const join = (who: Person, team: string, role = "member") => w.run(`INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, ?, 0)`, team, who.id, role);
const move = async (id: string, body: object) => expect((await w.rest(sam, "POST", "/share", { id, ...body })).status).toBe(200);
const share = (id: string, team = w.team) => move(id, { team });

describe("what changed, in the brief", () => {
  const seenHeld = async (who: Person, query = "") => JSON.stringify((await w.rest(who, "GET", `/brief${query}`)).body.changes);

  it("tells others of a hold only from the time the note was theirs to read, and its author of all", async () => {
    const id = await w.seed(sam);
    await held(id, "burst");
    await share(id);
    expect(await seenHeld(sam)).toContain(id);
    expect(await seenHeld(w.eli)).not.toContain(id);
    expect(JSON.stringify((await w.rest(w.eli, "GET", "/brief?lean=1")).body)).not.toMatch(/"family":"held"/);
    await held(id, "instruction");
    expect(await seenHeld(w.eli)).toContain(id);
    // Taken back and shared again: the hold in the locker was before the note's last private time.
    await move(id, { workspace: "personal" });
    await share(id);
    expect(await seenHeld(w.eli)).not.toContain(id);
  });

  it("a note written in the locker, or moved from another one they read, keeps its hold", async () => {
    await join(w.eli, B); await join(sam, B);
    const [here, moved] = [await w.seed(sam, w.team), await w.seed(sam, B)];
    for (const id of [here, moved]) await held(id, "burst");
    await event(moved, "shared", { workspaceId: w.team, fromWorkspaceId: B });
    await w.run(`UPDATE entries SET workspace_id = ? WHERE id = ?`, w.team, moved);
    for (const id of [here, moved]) {
      expect(await seenHeld(w.eli)).toContain(id);
      expect(await seenHeld(w.eli, `?team=${w.team}`)).toContain(id);
    }
    expect(await seenHeld(w.gina)).not.toContain(moved);
  });
});

describe("a request to approve", () => {
  const queue = async () => (await w.signedIn(w.gina, "GET", "/approvals")).body.requests;
  beforeEach(() => w.setMode("approval"));

  it("warns that a private note was held, without the day it was released", async () => {
    const [released, plain] = [await w.seed(sam), await w.seed(sam)];
    await event(released, "released");
    for (const id of [released, plain]) expect((await w.rest(sam, "POST", "/share", { id, team: w.team })).status).toBe(202);
    expect((await queue()).map((r: any) => [r.released_before, r.released_at])).toEqual([[true, null], [false, null]]);
  });
});

describe("the activity log for admins", () => {
  const feed = async (who: Person, id: string) => (await w.rest(who, "GET", "/team/activity?limit=100")).body.events.filter((e: any) => e.entryId === id).map((e: any) => e.event);

  it("has every move in and out of their locker, and nothing of the private time in between", async () => {
    const id = await w.seed(sam);
    await event(id, "insight_dismissed");
    await share(id);
    await event(id, "insight_confirmed");
    await move(id, { workspace: "personal" });
    await event(id, "insight_dismissed");
    await share(id);
    expect(await feed(w.admin, id)).toEqual(["shared", "unshared", "shared"]);
  });

  it("has no move in and out of a locker they are not in", async () => {
    await join(sam, B);
    const id = await w.seed(sam);
    await share(id, B);
    await move(id, { workspace: "personal" });
    await share(id);
    expect(await feed(w.admin, id)).toEqual(["shared"]);
    // Whoever is in both sees both.
    await join(w.admin, B);
    expect(await feed(w.admin, id)).toEqual(["shared", "unshared", "shared"]);
  });

  it("keeps an admin's own note whole", async () => {
    const id = await w.seed(w.admin, w.team);
    await event(id, "insight_dismissed", {}, w.admin);
    await event(id, "shared", { workspaceId: w.team, fromWorkspaceId: "ws-gone" }, w.admin);
    expect(await feed(w.admin, id)).toEqual(["shared", "insight_dismissed"]);
  });
});
