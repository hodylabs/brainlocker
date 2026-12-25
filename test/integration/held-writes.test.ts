/**
 * Under a legal hold nothing anybody can do loses a text of a shared locker: every write there is (test/helpers/team-write-cases.ts),
 * then the ways around it, each followed by the night. What was there before is still there afterwards, live, in the trash or in the history.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { WRITE_CASES, type TeamFixture } from "../helpers/team-write-cases";

let w: ApprovalTeam;
let bo: Person;
const DAY = 86_400_000;

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  await w.setMode("open");
  await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'on', 'x', 1), ('COMPANY_LOCKER', 'on', 'x', 1)`);
  bo = await w.person("Bo");
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await w.close(); });

/** Each text a shared locker keeps, by note or skill. A text that is only in a My Locker is not kept. */
async function texts(): Promise<Set<string>> {
  const company = `(SELECT id FROM workspaces WHERE kind = 'company')`;
  const found = await w.rows<{ id: string; text: string }>(`
    SELECT id, content AS text FROM entries WHERE workspace_id IN ${company}
    UNION SELECT id, content FROM entries_trash WHERE workspace_id IN ${company}
    UNION SELECT v.entry_id, v.content FROM entry_versions v WHERE v.workspace_id IN ${company}
      AND (EXISTS (SELECT 1 FROM entries e WHERE e.id = v.entry_id AND e.workspace_id IN ${company}) OR EXISTS (SELECT 1 FROM entries_trash t WHERE t.id = v.entry_id AND t.workspace_id IN ${company}))
    UNION SELECT s.id, v.text FROM skills s JOIN skill_versions v ON v.skill_id = s.id WHERE s.workspace_id IN ${company}`);
  return new Set(found.map((r) => `${r.id}: ${r.text}`));
}
const hold = (scope: string, target = "") => w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h', 'n', 'r', ?, ?, 1, 'o')`, scope, target);
/** Forty days go by, with every nightly run that could still delete something. */
async function monthLater() {
  vi.useFakeTimers({ now: Date.now() + 40 * DAY, toFake: ["Date"] });
  for (let i = 0; i < 3; i++) await runNightlyCleanup(w.env);
}
async function expectAllKept(before: Set<string>) {
  expect(before.size).toBeGreaterThan(0);
  await monthLater();
  // An addition keeps the text it was added to.
  const now = [...(await texts())];
  expect([...before].filter((t) => !now.some((n) => n.startsWith(t)))).toEqual([]);
}
const fixture = (): TeamFixture => ({
  team: w.team,
  seed: (tags = [], extra = {}) => w.seed(bo, w.team, { tags: JSON.stringify(tags), ...extra }),
  seedPersonal: () => w.seed(bo),
  rest: async (method, path, body) => { const r = await w.rest(bo, method, path, body); return { ok: r.status < 400, status: r.status, text: JSON.stringify(r.body) }; },
  mcp: (tool, args) => w.mcp(bo, tool, args),
  get: (sql, ...args) => w.row(sql, ...args) as any,
  shareByDefault: async () => { await w.run(`UPDATE users SET default_share = 'company' WHERE id = ?`, bo.id); },
});

describe("under a hold", () => {
  it.each(WRITE_CASES)("$key: $name loses no text", async (c) => {
    const f = fixture();
    const x = await c.arrange?.(f);
    await w.seed(bo, w.team);
    await hold("all");
    const before = await texts();
    await c.act(f, x);
    await expectAllKept(before);
  });

  it("the same months without a hold do lose what was thrown away", async () => {
    const id = await w.seed(bo, w.team);
    const before = await texts();
    await w.rest(bo, "POST", "/forget", { id });
    await monthLater();
    expect([...before].filter((t) => t.startsWith(id))).toHaveLength(1);
    expect([...(await texts())].filter((t) => t.startsWith(id))).toEqual([]);
  });

  const nonce = async (id: string) => (await w.row(`SELECT nonce FROM entries_trash WHERE id = ?`, id))?.nonce;
  const AROUND: Record<string, (id: string) => Promise<unknown>> = {
    "sharing undone by the undo of the share": (id) => w.rest(bo, "POST", "/undo", { id }),
    "taken back, thrown away and deleted for good": async (id) => {
      await w.rest(bo, "POST", "/share", { id, workspace: "personal" });
      await w.rest(bo, "POST", "/forget", { id });
      await w.rest(bo, "POST", "/forget", { id, permanent: true, confirm: id, nonce: await nonce(id) });
    },
    "a file with the same ID, live and in the trash": async (id) => {
      const file = { version: 3, edges: [], projects: [], entries: [{ id, content: "Something else", tags: [], source: "api", created_at: 1000 }] };
      await w.rest(bo, "POST", "/import", file);
      await w.rest(bo, "POST", "/forget", { id });
      await w.rest(bo, "POST", "/import", file);
      await w.rest(bo, "POST", "/import?restore_teams=1", { ...file, teams: [{ id: w.team, name: "T" }], entries: [{ ...file.entries[0], workspace_id: w.team }] });
    },
    "sixty edits, more than the history keeps": async (id) => { for (let i = 0; i < 60; i++) await w.rest(bo, "POST", "/update", { id, content: `Edit ${i} of this note` }); },
    "thrown away and restored, over and over": async (id) => { for (let i = 0; i < 5; i++) { await w.rest(bo, "POST", "/forget", { id }); await w.rest(bo, "POST", "/restore", { id }); } },
    "a short retention": async (id) => {
      await w.signedIn(w.admin, "POST", "/retention", { team: w.team, days: 30 });
      await w.run(`UPDATE entries SET created_at = 1, updated_at = 1 WHERE id = ?`, id);
    },
    "its writer removed, with the notes": async () => { await w.signedIn(w.admin, "POST", "/team/members/remove", { id: bo.id }); await w.signedIn(w.admin, "POST", "/team/members/remove", { id: bo.id, notes: "delete" }); },
    "its writer leaving the locker": () => w.rest(bo, "POST", "/team/leave", { team: w.team }),
    "its writer made a child, and a parent deleting it": async (id) => {
      await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', 'x', 1)`);
      await w.run(`INSERT OR REPLACE INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', 'x', 1, 1), (?, 'parent', 'x', 1, 1)`, bo.id, w.gina.id);
      expect((await w.signedIn(w.gina, "GET", `/family/people/${bo.id}/notes`)).status).toBe(200);
      expect((await w.signedIn(w.gina, "DELETE", `/family/people/${bo.id}/notes/${id}`)).status).toBe(404);
      expect((await w.signedIn(w.gina, "PATCH", `/family/people/${bo.id}/notes/${id}`, { content: "Gone" })).status).toBe(404);
    },
  };
  for (const [scope, target] of [["all", () => ""], ["locker", () => w.team], ["person", () => bo.id]] as const) {
    it.each(Object.keys(AROUND))(`on ${scope}: %s`, async (name) => {
      const mine = await w.seed(bo, bo.personal, { content: "Written at home, then shared" });
      expect((await w.rest(bo, "POST", "/share", { id: mine, workspace: "company", team: w.team })).status).toBe(200);
      const edited = await w.seed(bo, w.team, { content: "The first text of this note" });
      expect((await w.rest(bo, "POST", "/update", { id: edited, content: "The second text of this note" })).status).toBe(200);
      await hold(scope, target());
      const before = await texts();
      for (const id of [mine, edited]) await AROUND[name](id);
      await expectAllKept(before);
    });
  }
});
