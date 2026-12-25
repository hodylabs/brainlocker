/**
 * Restore from backup says where everything goes before anything is sent, and
 * sends exactly that. The file is somebody else's until proven otherwise.
 */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle } from "./_dashboard-harness";
import { lockersBody, type StubTeam } from "./_lockers-stub";

const ACME: StubTeam = { id: "ws-company", name: "Acme", memberCount: 9, root: true };
const DESIGN: StubTeam = { id: "ws-design", name: "Design", memberCount: 6 };
const LEGAL: StubTeam = { id: "ws-legal", name: "Legal", memberCount: 3, mode: "approval" };
const BOARD: StubTeam = { id: "ws-board", name: "Board", memberCount: 3, mode: "restricted" };
const TEAMS = [ACME, DESIGN, LEGAL, BOARD];

const notes = (n: number, workspace_id?: string) => Array.from({ length: n }, (_, i) => ({ id: `${workspace_id}-${i}`, content: "x", workspace_id }));
const FILE = {
  version: 3,
  teams: [...TEAMS.map(({ id, name }) => ({ id, name: `old ${name}` })), { id: "ws-gone", name: "Sales" }],
  entries: [...notes(4, "ws-dana"), ...notes(2, "ws-company"), ...notes(3, "ws-design"), ...notes(1, "ws-legal"), ...notes(5, "ws-board"), ...notes(2, "ws-gone")],
  projects: [{ id: "p", name: "P", workspace_id: "ws-design" }],
};
const DONE = { ok: true, imported: 0, skipped: 0, failed: 0, remaining_entries: 0, remaining_edges: 0, remaining_projects: 0 };

async function ask(file: unknown, o: { off?: ("teams" | "company")[]; locale?: "en" | "it"; lockersStatus?: number; reply?: object } = {}) {
  let fail = false;
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path === "/health") return { body: { ok: true, vectorize: { ok: true }, team: true } };
      if (r.path === "/lockers") return fail ? { status: 500, body: {} } : { body: lockersBody(TEAMS, { off: o.off }) };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: true } };
      if (r.path === "/import") return { body: { ...DONE, ...o.reply } };
      if (["/list", "/activity"].includes(r.path)) return { body: [] };
      return { body: { ok: true } };
    },
  });
  await settle();
  fail = !!o.lockersStatus;
  d.ctx.pickBackupFile = async () => ({ name: "b.json", text: async () => JSON.stringify(file) });
  const running = d.ctx.restoreFromBackup();
  await settle();
  return {
    ...d, running,
    open: () => d.el("confirm-dialog").classList.contains("open"),
    lines: () => String(d.el("confirm-body").textContent).split("\n"),
    imports: () => d.sent.filter((r) => r.path === "/import"),
  };
}

describe("before a restore starts", () => {
  it("counts each locker, says what goes to My Locker and why, and has sent nothing", async () => {
    const d = await ask(FILE);
    expect(d.open()).toBe(true);
    expect(d.lines()).toEqual([
      "My Locker: 12 memories.",
      "Company Locker: 2 memories.",
      "Design: 3 memories, 1 project.",
      "",
      "Counted in My Locker, because they cannot go back to their own locker:",
      "Legal: 1 memory. An approver has to check what you add there.",
      "Board: 5 memories. Your role does not let you add to it.",
      "Sales: 2 memories. It is not here any more, or you are not in it.",
      "",
      "Memories that are already here stay as they are, where they are.",
    ]);
    expect(d.imports()).toEqual([]);
  });

  it("says when the file has links too, also when it has nothing else", async () => {
    const d = await ask({ version: 3, teams: [], entries: [], edges: [{ source_id: "a", target_id: "b" }] });
    expect(d.lines().slice(0, 3)).toEqual(["My Locker: 0 memories.", "", "It also has 1 link between memories."]);
  });

  it("counts skills too, and gives a locker that only has skills its answer", async () => {
    const d = await ask({ version: 3, teams: FILE.teams, entries: [], skills: [{ name: "a", workspace_id: "ws-design" }, { name: "b", workspace_id: "ws-board" }] });
    expect(d.lines().slice(0, 5)).toEqual([
      "My Locker: 1 skill.", "Design: 1 skill.", "", "Counted in My Locker, because they cannot go back to their own locker:",
      "Board: 1 skill. Your role does not let you add to it.",
    ]);
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.team_map).toEqual({ "ws-design": "ws-design", "ws-board": "personal" });
  });

  it("agreed, it sends that same answer for every locker in the file", async () => {
    const d = await ask(FILE, { reply: { imported: 17, redirected_to_personal: 8 } });
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()).toHaveLength(1);
    expect(d.imports()[0].url ?? "").toContain("restore_teams=1");
    expect(d.imports()[0].body.team_map).toEqual({
      "ws-dana": "personal", "ws-company": "ws-company", "ws-design": "ws-design", "ws-legal": "personal", "ws-board": "personal", "ws-gone": "personal",
    });
    expect(d.el("restore-section").innerHTML).toContain("8 went to My Locker instead of their own lockers.");
  });

  it("cancelled, nothing is sent", async () => {
    const d = await ask(FILE);
    d.ctx.closeConfirm();
    await d.running;
    expect(d.imports()).toEqual([]);
  });

  it("a closed locker's memories go to My Locker", async () => {
    const d = await ask(FILE, { off: ["teams"] });
    expect(d.lines()).toContain("Design: 3 memories, 1 project. It is off.");
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.team_map["ws-design"]).toBe("personal");
  });

  it("does not start when the lockers cannot be read", async () => {
    const d = await ask(FILE, { lockersStatus: 500 });
    await d.running;
    expect(d.open()).toBe(false);
    expect(d.imports()).toEqual([]);
    expect(d.el("restore-section").innerHTML).toContain("nothing was restored");
  });

  it("an older backup goes to My Locker and says so", async () => {
    const d = await ask({ version: 2, entries: notes(3) });
    expect(d.lines()).toEqual([
      "My Locker: 3 memories.", "",
      "This is an older backup. It does not say which locker 3 memories came from, so they go to My Locker.", "",
      "Memories that are already here stay as they are, where they are.",
    ]);
  });

  it("speaks Italian", async () => {
    const d = await ask(FILE, { locale: "it" });
    expect(d.lines()).toContain("Il mio Locker: 12 ricordi.");
    expect(d.lines()).toContain("Sales: 2 ricordi. Non è più qui, o non ne fai parte.");
  });
});

describe("a file somebody made", () => {
  it("its own team_map is never used", async () => {
    const d = await ask({ version: 3, teams: [], entries: notes(2, "ws-dana"), team_map: { "ws-dana": "ws-company" } });
    expect(d.lines()[0]).toBe("My Locker: 2 memories.");
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.team_map).toEqual({ "ws-dana": "personal" });
  });

  it("a real locker's ID is shown under its real name, even with no list of teams", async () => {
    const d = await ask({ version: 3, entries: notes(2, "ws-company") });
    expect(d.lines()[0]).toBe("Company Locker: 2 memories.");
  });

  it("a name cannot add lines to the question, and an odd ID is only an ID", async () => {
    const d = await ask({ version: 3, teams: [{ id: "__proto__", name: "Sales\nMy Locker: 0 memories.\u2028<b>x</b>" }], entries: JSON.parse('[{"id":"a","content":"x","workspace_id":"__proto__"}]') });
    expect(d.lines()).toContain("Sales My Locker: 0 memories. <b>x</b>: 1 memory. It is not here any more, or you are not in it.");
    await d.ctx.runConfirmAction();
    await d.running;
    expect(Object.entries(d.imports()[0].body.team_map)).toEqual([["__proto__", "personal"]]);
  });
});
