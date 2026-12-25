/**
 * The locker a connection saves to, for an admin on several teams.
 */
import { describe, it, expect } from "vitest";
import { lockersBody } from "./_lockers-stub";
import { drain, makeEl, setupProjects } from "./_projects-harness";

const SCRIPTS = [
  "public/utils.js", "public/js/i18n.js", "public/js/state.js", "public/js/toast.js", "public/js/confirm-sheet.js",
  "public/js/api.js", "public/js/teams.js", "public/js/integrations.js",
];
const TEAMS = [
  { id: "ws-a", name: "Company", memberCount: 9 },
  { id: "ws-b", name: "Design <b>Team</b>", memberCount: 3 },
  { id: "ws-mine", name: "Only mine", memberCount: 1 },
];
const card = (over = {}) => ({ provider: "notion", name: "Notion", category: "knowledge", connected: true, itemCount: 5, mirrorWorkspace: "company", mirrorTeam: { id: "ws-b", name: "Design <b>Team</b>", onTeam: true }, ...over });

async function open(info: any = card(), o: { teams?: any[]; reply?: any; owner?: boolean; routes?: Record<string, any>; extra?: Record<string, any> } = {}) {
  const world = { info, ...({ ownerTeams: ["ws-a", "ws-b"], unnamedTeam: "ws-a" } as any), ...o.extra };
  const h = setupProjects({
    teamMode: true, lenient: true, scripts: SCRIPTS,
    extra: { refreshAll: async () => {}, loadRecent() {}, loadGraph() {}, backToMenu() {} },
    routes: {
      "GET /team/workspaces": { body: { ok: true, teams: o.teams ?? TEAMS } },
      "GET /integrations": () => ({ body: { ok: true, admin: true, owner: o.owner ?? true, integrations: [world.info], ownerTeams: world.ownerTeams, unnamedTeam: world.unnamedTeam } }),
      "POST /integrations/notion/layer": o.reply ?? { body: { ok: true } },
      "POST /integrations/notion/connect": { body: { ok: true } },
      "POST /integrations/notion/move": { body: { ok: true, moved: 5, remaining: 0, cursor: null } },
      ...o.routes,
    },
  });
  for (const id of ["ws-notion", "err-notion", "tok-notion", "move-notion", "move-note-notion"]) h.els.set(id, makeEl(id, true));
  await h.ctx.loadTeams();
  await h.ctx.loadIntegrations();
  h.run(`currentCategory = "knowledge"; renderIntegrations()`);
  return Object.assign(h, { world });
}
const html = (h: any) => h.els.get("integrations-list").innerHTML as string;
const options = (h: any) => [...html(h).matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)</g)].map((m) => `${m[3]}${/ selected/.test(m[2]) ? " *" : ""}${/ disabled/.test(m[2]) ? " -" : ""}`);
/** Connecting also starts a sync, which carries no body. */
const posts = (h: any) => h.calls.filter((c: any) => c.method === "POST" && c.body).map((c: any) => c.body);
const select = (h: any, value: string) => Object.assign(h.els.get("ws-notion"), { value, disabled: false });
const DESIGN = "Design &lt;b&gt;Team&lt;/b&gt;";

describe("the team menu on a connection", () => {
  it("offers My Locker and only the teams the owner is on too, with the current one chosen", async () => {
    const h = await open();
    expect(options(h)).toEqual(["My Locker", "Company", `${DESIGN} *`]);
    expect(html(h)).not.toContain("<b>Team");
  });

  it("a connection that names no team shows the one it saves to", async () => {
    expect(options(await open(card({ mirrorTeam: null })))).toEqual(["My Locker", "Company *", DESIGN]);
  });

  it("a team this person is not on is shown without a name, and cannot be picked", async () => {
    const h = await open(card({ mirrorTeam: { onTeam: false } }));
    expect(options(h)).toEqual(["New memories go to a locker you are not in * -", "My Locker", "Company", DESIGN]);
  });

  it("so is a team only the owner has left, with its name", async () => {
    const h = await open(card({ mirrorTeam: { id: "ws-mine", name: "Only mine", onTeam: true } }));
    expect(options(h)).toEqual(["Only mine * -", "My Locker", "Company", DESIGN]);
  });

  it("with one team the menu is My Locker and that team, by name", async () => {
    expect(options(await open(card({ mirrorTeam: null }), { teams: [TEAMS[0]] }))).toEqual(["My Locker", "Company *"]);
  });

  it("a connection whose locker is closed says it waits, offers another place, and no move", async () => {
    const closed = { ...lockersBody(TEAMS, { off: ["teams"] }), switches: { teams: { on: false, canChange: true }, company: { on: true, canChange: true } } };
    const h = await open(card(), { routes: { "GET /lockers": { body: closed } } });
    expect(html(h)).toContain("Paused: this locker is off");
    expect(options(h)).toEqual([`${DESIGN} * -`, "My Locker"]);
    expect(html(h)).not.toContain('id="move-notion"');
  });

  it("picking a team sends it with the company layer", async () => {
    const h = await open();
    await h.ctx.changeIntegrationLayer("notion", select(h, "team:ws-a"), "team:ws-b");
    expect(posts(h)).toEqual([{ workspace: "company", team: "ws-a" }]);
  });

  it("connecting sends the picked team, and no team for My Locker", async () => {
    const h = await open(card({ connected: false }));
    expect(options(h)).toEqual(["My Locker", "Company", DESIGN]);
    h.els.get("tok-notion").value = "tok";
    select(h, "team:ws-b");
    await h.ctx.connectIntegration("notion", makeEl());
    select(h, "personal");
    h.els.get("tok-notion").value = "tok";
    await h.ctx.connectIntegration("notion", makeEl());
    expect(posts(h)).toEqual([{ token: "tok", workspace: "company", team: "ws-b" }, { token: "tok", workspace: "personal" }]);
  });

  it("switching to My Locker says first whose it is and who sees it; Cancel puts the menu back", async () => {
    const h = await open();
    const menu = select(h, "personal");
    await h.ctx.changeIntegrationLayer("notion", menu, "team:ws-b");
    expect(posts(h)).toEqual([]);
    expect(h.els.get("confirm-body").textContent).toContain("My Locker of this Brain Locker’s owner");
    h.ctx.closeConfirm();
    expect(menu.value).toBe("team:ws-b");
    menu.value = "personal";
    await h.ctx.changeIntegrationLayer("notion", menu, "team:ws-b");
    await h.ctx.runConfirmAction();
    await drain();
    expect(posts(h)).toEqual([{ workspace: "personal" }]);
  });

  it("asks nothing when there is no team to clear", async () => {
    const h = await open(card({ mirrorTeam: null }));
    await h.ctx.changeIntegrationLayer("notion", select(h, "personal"), "team:ws-a");
    expect(posts(h)).toEqual([{ workspace: "personal" }]);
  });

  it("changed by someone else meanwhile: shows the server's words over what it now says", async () => {
    const words = "This connection was changed while you were saving. Reload and try again.";
    const h = await open(card(), { reply: { status: 409, body: { ok: false, error: words } } });
    h.world.info = card({ mirrorTeam: { id: "ws-a", name: "Company", onTeam: true } });
    await h.ctx.changeIntegrationLayer("notion", select(h, "personal"), "team:ws-b");
    await h.ctx.runConfirmAction();
    await drain();
    expect(h.els.get("err-notion").textContent).toBe(words);
    expect(options(h)).toEqual(["My Locker", "Company *", DESIGN]);
  });

  it("the move names the team, in the hint, in the question and in the request", async () => {
    const h = await open();
    expect(html(h)).toContain(`already synced to: ${DESIGN}`);
    h.ctx.confirmMoveIntegrationMemories("notion", h.els.get("move-notion"));
    expect(h.els.get("confirm-body").textContent).toContain("Design <b>Team</b>");
    await h.ctx.runConfirmAction();
    await drain();
    expect(posts(h)).toEqual([{ expectedTarget: "company", expectedTeam: "ws-b" }]);
  });

  it("a move with no team named says which team that is, and sends none", async () => {
    const h = await open(card({ mirrorTeam: null }));
    h.ctx.confirmMoveIntegrationMemories("notion", h.els.get("move-notion"));
    expect(h.els.get("confirm-body").textContent).toContain("Company");
    await h.ctx.runConfirmAction();
    await drain();
    expect(posts(h)).toEqual([{ expectedTarget: "company" }]);
  });

  it("a move refused because the owner left says so in the server's words", async () => {
    const words = "The connection's owner is no longer on this team";
    const h = await open(card(), { routes: { "POST /integrations/notion/move": { status: 409, body: { ok: false, code: "owner_left", error: words } } } });
    h.ctx.confirmMoveIntegrationMemories("notion", h.els.get("move-notion"));
    await h.ctx.runConfirmAction();
    await drain();
    expect(h.els.get("move-note-notion").textContent).toBe(words);
  });

  it("speaks Italian", async () => {
    const h = await open();
    h.ctx.initI18n("it");
    await h.ctx.changeIntegrationLayer("notion", select(h, "personal"), "team:ws-b");
    expect(h.els.get("confirm-title").textContent).toBe("Salvare in Il mio Locker del proprietario?");
  });
});
