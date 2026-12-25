/** The number of skills on Home: the ones the Skills page lists for this person, no more. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";

let w: ApprovalTeam;
beforeEach(async () => { for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {}); w = await makeApprovalTeam(); });
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

const skill = async (id: string, workspace: string, states: string[], archived: number | null = null) => {
  await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at, archived_at) VALUES (?, ?, ?, 1, 1, ?)`, id, workspace, id, archived);
  for (const [i, state] of states.entries()) await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES (?, ?, 'd', 't', 'h', ?, ?, 1)`, id, i + 1, state, w.sam.id);
};
const count = async (who: { token: string }, query = "") => (await w.rest(who, "GET", `/brief${query}`)).body.skills;

it("counts published, unarchived skills in the lockers they are in, once each", async () => {
  expect(await count(w.sam)).toBe(0);
  await skill("shared", w.team, ["replaced", "published", "draft"]);
  await skill("mine", w.sam.personal, ["published"]);
  await skill("draft-only", w.team, ["draft"]);
  await skill("old", w.team, ["published"], 5);
  await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-else', 'company', 'Else', 1)`);
  await skill("elsewhere", "ws-else", ["published"]);
  expect([await count(w.sam), await count(w.gina)]).toEqual([2, 1]);
  // The page and the tile say the same.
  expect((await w.rest(w.sam, "GET", "/skills")).body.skills.filter((s: any) => !s.archived_at && !s.archivedAt)).toHaveLength(2);
});
