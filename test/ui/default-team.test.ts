/**
 * The locker a note filed under a project goes to. The control for a person's
 * own default is in Settings, Lockers (lockers.test.ts).
 */
import { describe, it, expect } from "vitest";
import { PROJECT_ROWS, drain, setupProjects } from "./_projects-harness";

const SCRIPTS = [
  "public/utils.js",
  "public/js/i18n.js",
  "public/js/state.js",
  "public/js/toast.js",
  "public/js/coach.js",
  "public/js/confirm-sheet.js",
  "public/js/api.js",
  "public/js/teams.js",
  "public/js/ui-chat.js",
  "public/js/recall.js",
  "public/js/recent.js",
  "public/js/remember.js",
  "public/js/memory-crud.js",
  "public/js/projects.js",
  "public/js/home.js",
  "public/js/nav.js",
];

const TEAMS = [
  { id: "ws-a", name: "Alpha" },
  { id: "ws-b", name: "Bravo <b>" },
];

const PROFILE = { ok: true, profile: { defaultShare: "", orgDefault: "personal", effectiveDefault: "personal", defaultTeamId: "" } };

type Over = Record<string, any>;

function boot(over: Over = {}, o: { teams?: typeof TEAMS } = {}) {
  const teams = o.teams ?? TEAMS;
  const h = setupProjects({
    teamMode: true,
    scripts: SCRIPTS,
    lenient: true,
    extra: { autoResize() {}, refreshAll: async () => {} },
    routes: {
      "GET /team/workspaces": { body: { ok: true, teams } },
      "GET /team/me": { body: PROFILE },
      "GET /projects": { body: { projects: [] } },
      ...over,
    },
  });
  return h;
}

describe("saving into a project that lives in another locker", () => {
  const rows = [
    { ...PROJECT_ROWS[0] },
    { ...PROJECT_ROWS[1], workspace_id: "ws-b", layer: "company" },
  ];
  const twin = [{ ...rows[1], workspace_id: "ws-a" }, { ...rows[1], workspace_id: "ws-b" }];
  const post = (h: any) => h.calls.find((c: any) => c.method === "POST" && c.path === "/capture");
  async function capture(h: any) {
    h.els.get("home-field").value = "Decided to ship on Friday";
    await h.ctx.submitHome();
  }
  async function pick(h: any, slug: string) {
    await h.ctx.loadComposerProjects();
    h.els.get("home-project").value = slug;
    h.ctx.onHomeProjectChange(slug);
  }
  const world = (projects = rows) => ({ "GET /projects": { body: { projects } }, "POST /capture": { body: { ok: true, id: "e1", tags: [] } } });

  it("sends the project's own team when the person is on several", async () => {
    const h = boot(world());
    await h.ctx.loadTeams();
    await pick(h, "trip-rome");
    await capture(h);
    expect(post(h).body.team).toBe("ws-b");
    expect(post(h).body.workspace).toBe("company");
  });

  it("sends it for a person on one team too", async () => {
    const h = boot(world(), { teams: [TEAMS[1]] });
    await h.ctx.loadTeams();
    await pick(h, "trip-rome");
    await capture(h);
    expect(post(h).body.team).toBe("ws-b");
  });

  const bodyOf = (h: any) => post(h).body;

  it("sends no team for a personal project", async () => {
    const h = boot(world());
    await pick(h, "website");
    await capture(h);
    expect("team" in post(h).body).toBe(false);
  });

  it("sends no team when the person deliberately chooses Personal", async () => {
    const h = boot(world());
    await pick(h, "trip-rome");
    h.ctx.onHomeLayerChange("personal");
    await capture(h);
    expect(post(h).body.workspace).toBe("personal");
    expect("team" in post(h).body).toBe(false);
  });

  it("sends no team when no project is chosen", async () => {
    const h = boot(world());
    await h.ctx.loadComposerProjects();
    await capture(h);
    expect("team" in post(h).body).toBe(false);
  });

  it("a restored project moves an unpicked menu, in view, and clearing it moves it back", async () => {
    const h = boot(world());
    await h.ctx.loadTeams();
    h.ctx.localStorage.setItem("sb-project-last", "trip-rome");
    await h.ctx.loadComposerProjects();
    expect(h.run("homeLayer")).toBe(null);
    expect(h.els.get("home-layer").value).toBe("team:ws-b");
    expect(h.els.get("home-layer-hint").textContent).toContain("Who can see it");
    h.els.get("home-project").value = "";
    h.ctx.onHomeProjectChange("");
    expect(h.els.get("home-layer").value).toBe("personal");
    await capture(h);
    expect(bodyOf(h).workspace).toBe("personal");
  });

  it("before anything has answered, a save waits, and goes where the page then says", async () => {
    const h = boot(world());
    h.run("TEAM_MODE = null");
    h.ctx.loadTeams();
    await h.ctx.loadComposerProjects();
    h.els.get("home-project").value = "trip-rome";
    await capture(h);
    expect(bodyOf(h)).toMatchObject({ workspace: "company", team: "ws-b", project: "trip-rome" });
  });

  it("with nothing shared open, a note names no locker", async () => {
    const h = boot(world());
    h.run("TEAM_MODE = false");
    await h.ctx.loadComposerProjects();
    h.els.get("home-project").value = "trip-rome";
    await capture(h);
    expect(bodyOf(h)).toEqual({ content: "Decided to ship on Friday", tags: [], source: "web-ui", project: "trip-rome" });
  });

  describe("the same project in several of their lockers", () => {
    it("goes to their default locker when it is in it", async () => {
      const h = boot({ ...world(twin), "GET /team/me": { body: { ok: true, profile: { effectiveDefault: "company", defaultTeamId: "ws-a" } } } });
      await h.ctx.loadTeams();
      await pick(h, "trip-rome");
      await capture(h);
      expect(post(h).body.team).toBe("ws-a");
    });

    it("with My Locker as the default, stays there and says what that means", async () => {
      const h = boot(world(twin));
      await h.ctx.loadTeams();
      await pick(h, "trip-rome");
      expect(h.els.get("home-layer-hint").textContent).toContain("lives in another locker");
      await capture(h);
      expect(post(h).body.workspace).toBe("personal");
      expect("team" in post(h).body).toBe(false);
    });
  });
});
