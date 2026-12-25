/** Deleting a team: a deletion nobody continues is finished by the nightly run. */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { TEAM_DELETE_CHUNK } from "../../src/constants";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { findPendingTeamDeletion } from "../../src/teams/delete";

const TEAM = "ws-design";

let w: ApprovalTeam;
let ada: Person;

beforeEach(async () => {
  w = await makeApprovalTeam();
  await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Design', ?)`, TEAM, Date.now() + 1000);
  ada = await w.person("Ada");
  await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, 'owner')`, ada.id, TEAM);
});

afterEach(async () => { await w.close(); });

describe("the nightly run", () => {
  it("finishes a deletion that was claimed and never continued", async () => {
    for (let i = 0; i < TEAM_DELETE_CHUNK + 2; i++) await w.seed(ada, TEAM);
    expect(await findPendingTeamDeletion(w.env)).toBeNull();
    const res = await w.signedIn(ada, "POST", "/team/delete", { team: TEAM, to: "authors", confirmName: "Design" });
    expect(res.status).toBe(202);
    expect(await findPendingTeamDeletion(w.env)).toBe(TEAM);

    await runNightlyCleanup(w.env, w.ctx);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, TEAM)).toEqual([]);
    expect((await w.row(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id = ?`, ada.personal)).n).toBe(TEAM_DELETE_CHUNK + 2);
    const finished = await w.row(`SELECT payload FROM admin_events WHERE event = 'team_delete_finished'`);
    expect(JSON.parse(finished.payload)).toEqual({ moved: TEAM_DELETE_CHUNK + 2 });
    expect(await findPendingTeamDeletion(w.env)).toBeNull();
  });
});
