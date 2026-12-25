/**
 * Picking a locker: where a note is saved, where a memory moves, and whose
 * memories are shown.
 *
 * Someone with only My Locker must not see any of it, so the first block is
 * about their screen and their requests.
 */
import { describe, it, expect } from "vitest";
import { drain, setupProjects } from "./_projects-harness";
import { lockersBody } from "./_lockers-stub";

const SCRIPTS = [
  "public/utils.js",
  "public/js/i18n.js",
  "public/js/state.js",
  "public/js/toast.js",
  "public/js/coach.js",
  "public/js/confirm-sheet.js",
  "public/js/sensitive-check.js",
  "public/js/api.js",
  "public/js/teams.js",
  "public/js/ui-chat.js",
  "public/js/recall.js",
  "public/js/recent.js",
  "public/js/remember.js",
  "public/js/memory-crud.js",
  "public/js/patterns.js",
  "public/js/team.js", "public/js/people.js", "public/js/team-admin.js",
  "public/js/projects.js",
  "public/js/graph-canvas.js",
  "public/js/home.js",
  "public/js/nav.js",
];

type Team = { id: string; name: string; memberCount: number };
const A: Team = { id: "ws-a", name: "Company", memberCount: 84 };
const B: Team = { id: "ws-b", name: "Design Team", memberCount: 6 };
const C: Team = { id: "ws-c", name: "IT", memberCount: 1 };
const project = (id: string, workspace_id: string, layer = "company") => ({ id, name: id.toUpperCase(), aliases: [], status: "active", workspace_id, layer });
const entry = (id: string, over: Record<string, any> = {}) => ({ id, content: `Memory ${id}`, tags: "[]", vector_ids: '["v"]', created_at: Date.now(), source: "web-ui", workspace: "personal", workspace_id: "me", ...over });

type Opts = { teams?: Team[]; def?: string; effective?: string; projects?: any[]; routes?: Record<string, any> };

function boot(o: Opts = {}) {
  const world = { teams: o.teams ?? [A, B, C], def: o.def ?? "ws-b", effective: o.effective ?? "company" };
  const h = setupProjects({
    teamMode: true,
    lenient: true,
    scripts: SCRIPTS,
    extra: { autoResize() {}, refreshAll: async () => {} },
    routes: {
      "GET /team/workspaces": () => ({ body: { ok: true, teams: world.teams } }),
      "GET /team/me": () => ({ body: { profile: { defaultShare: world.effective, orgDefault: "personal", effectiveDefault: world.effective, defaultTeamId: world.def } } }),
      "GET /team/roster": { body: { ok: true, members: [], you: "u1" } },
      "GET /projects": { body: { projects: o.projects ?? [] } },
      "GET /list": { body: [] },
      "GET /graph": { body: { ok: true, nodes: [], edges: [] } },
      "POST /recall": { body: { ok: true, results: [] } },
      "POST /capture": { body: { ok: true, id: "e1", tags: [] } },
      "POST /share": { body: { ok: true, status: "shared", fromWorkspaceId: "me" } },
      ...o.routes,
    },
  });
  return Object.assign(h, { world });
}

async function ready(o: Opts = {}) {
  const h = boot(o);
  await h.ctx.loadComposerProjects();
  await h.ctx.loadTeams();
  await drain();
  return h;
}
const el = (h: any, id: string) => h.els.get(id);
const bodies = (h: any, path: string) => h.calls.filter((c: any) => c.method === "POST" && c.path === path).map((c: any) => c.body);
const last = (h: any, path: string) => h.calls.filter((c: any) => c.path === path).pop();
async function save(h: any, text = "Moved the print server") {
  el(h, "home-field").value = text;
  await h.ctx.submitHome();
  await drain();
}
/** What the closed menu shows: the text of the option whose value is selected. */
function shown(h: any, id: string): string {
  const html = el(h, id).innerHTML as string;
  const hit = [...html.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].find((m) => m[1] === el(h, id).value);
  if (!hit) throw new Error(`#${id} has no option for "${el(h, id).value}"`);
  return hit[2];
}
function pickProject(h: any, slug: string) {
  el(h, "home-project").value = slug;
  h.ctx.onHomeProjectChange(slug);
}
const radios = (h: any) => el(h, "confirm-choices").children.map((row: any) => row.children[0]);
const rowText = (row: any) => row.children.slice(1).map((c: any) => c.textContent).join(" ");
const accept = (h: any) => el(h, "confirm-accept-btn");
function choose(h: any, value: string) {
  const r = radios(h).find((x: any) => x.value === value);
  r.checked = true;
  r.onchange();
}
const undo = (h: any) => h.appended.at(-1).querySelector(".app-toast-action");

describe("only My Locker, or one more", () => {
  for (const [name, teams, teamMode] of [["nothing shared is open", [B], false], ["the lists name no other locker", [], true]] as const) {
    it(`${name}: no Save to, no Move to, and nothing is said about lockers`, async () => {
      const h = await ready({ teams: teams as any, effective: "personal" });
      h.run(`TEAM_MODE = ${teamMode}; renderLockerParts()`);
      expect(el(h, "home-layer-wrap").style.display).toBe("none");
      expect(el(h, "home-layer-hint").style.display).toBe("none");
      expect(h.ctx.makeRecentCard(entry("m1")).innerHTML).not.toContain("share-btn");
      await save(h, "one");
      expect(bodies(h, "/capture")).toEqual([{ content: "one", tags: [], source: "web-ui", ...(teamMode ? { workspace: "personal" } : {}) }]);
    });
  }

  it("one other locker: every request names what the menu shows", async () => {
    const h = await ready({ teams: [B], effective: "personal" });
    await save(h, "one");
    h.ctx.onHomeLayerChange("team:ws-b");
    await save(h, "two");
    const base = { tags: [], source: "web-ui" };
    expect(bodies(h, "/capture")).toEqual([
      { content: "one", ...base, workspace: "personal" },
      { content: "two", ...base, workspace: "company", team: "ws-b" },
    ]);
    await h.ctx.openMove("m1", "personal");
    // One answer, so it is already chosen, and the sheet still asks.
    expect(accept(h).textContent).toBe("Move to Design Team");
    expect(accept(h).disabled).toBe(false);
    expect(bodies(h, "/share")).toEqual([]);
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share")).toEqual([{ id: "m1", workspace: "company", team: "ws-b" }]);
  });

  it("a save is not held up by lists that never answer, and a move does not claim there is nowhere to go", async () => {
    const h = boot({ teams: [B] });
    const real = h.ctx.fetch;
    h.ctx.fetch = (url: string, init: any) => (/workspaces$|lockers$/.test(url) ? new Promise(() => {}) : real(url, init));
    h.run("TEAM_MODE = false");
    h.ctx.loadTeams();
    await save(h, "solo");
    h.run("TEAM_MODE = true");
    h.ctx.setTimeout = (fn: () => void) => setTimeout(fn, 0);
    await save(h, "more");
    await drain();
    expect(bodies(h, "/capture").map((b: any) => [b.content, b.workspace])).toEqual([["solo", undefined], ["more", "personal"]]);
    h.run(`renderedEntries = ${JSON.stringify([entry("m1")])}; selectedMemoryIds.add("m1")`);
    await h.ctx.confirmBulkMove();
    expect(h.toastHtml()).toContain("Your lockers could not be read just now");
    expect(bodies(h, "/share")).toEqual([]);
  });
});

describe("the composer menu", () => {
  it("lists My Locker, then each locker, each shared one with who can see it, on the one their notes go to", async () => {
    const h = await ready();
    const labels = [...el(h, "home-layer").innerHTML.matchAll(/<option value="[^"]*">([^<]*)</g)].map((m: any) => m[1]);
    expect(labels).toEqual(["My Locker", "Company (84 people)", "Design Team (6 people)", "IT (only you)"]);
    expect(shown(h, "home-layer")).toBe("Design Team (6 people)");
    expect(el(h, "home-layer-hint").textContent).toBe("Who can see it: 6 people.");
    h.ctx.onHomeLayerChange("personal");
    expect(el(h, "home-layer-hint").textContent).toBe("");
  });

  it("a default that shares is sent by name, so what was shown is what is sent", async () => {
    const h = await ready();
    await save(h);
    expect(bodies(h, "/capture")[0]).toEqual({ content: "Moved the print server", tags: [], source: "web-ui", workspace: "company", team: "ws-b" });
  });

  it("My Locker is sent outright, also when the default changed elsewhere", async () => {
    const h = await ready({ effective: "personal" });
    expect(shown(h, "home-layer")).toBe("My Locker");
    h.world.effective = "company"; // this page still says My Locker
    await save(h);
    expect(bodies(h, "/capture")[0].workspace).toBe("personal");
    expect("team" in bodies(h, "/capture")[0]).toBe(false);
    expect(h.toastHtml()).toContain("Saved to My Locker");
  });

  it("a locker that takes nothing from this person is not offered, not even as their default", async () => {
    const h = await ready({ teams: [A, { ...B, role: "member", mode: "restricted" } as any] });
    expect(el(h, "home-layer").innerHTML).not.toContain("Design Team");
    expect(shown(h, "home-layer")).toBe("My Locker");
  });

  it("a default that is closed: My Locker, and the line under the menu says why", async () => {
    const h = await ready({ routes: { "GET /lockers": { body: lockersBody([A, B, C], { goesTo: "personal", fellBackFrom: { id: "ws-b", name: "Design Team" } }) } } });
    expect(shown(h, "home-layer")).toBe("My Locker");
    expect(el(h, "home-layer-hint").textContent).toBe("Design Team is off, so your new memories go to My Locker.");
  });

  it("a locker that closed meanwhile: the server's words, the text kept, and the menu read again", async () => {
    let shut = false;
    const h: any = await ready({ routes: {
      "GET /lockers": () => ({ body: lockersBody([A, B, C], { off: shut ? ["teams"] : [], goesTo: "personal" }) }),
      "POST /capture": () => { shut = true; return { status: 409, body: { ok: false, code: "locker_closed", error: "Design Team is closed. Ask <an admin> to open it." } }; },
    } });
    h.ctx.onHomeLayerChange("team:ws-b");
    await save(h);
    await drain();
    expect(el(h, "home-field").value).toBe("Moved the print server");
    expect(el(h, "home-more").innerHTML).toContain('role="alert">Design Team is closed. Ask &lt;an admin&gt; to open it.');
    expect(el(h, "home-layer-wrap").style.display).toBe("none");
    expect(h.run("homeTeam")).toBe("");
  });

  it("a picked team is sent, and the confirmation names it", async () => {
    const h = await ready({ routes: { "POST /capture": { body: { ok: true, id: "e1", tags: [], team: { id: "ws-c", name: "IT" } } } } });
    h.ctx.onHomeLayerChange("team:ws-c");
    expect(shown(h, "home-layer")).toBe("IT (only you)");
    await save(h);
    expect(bodies(h, "/capture")[0]).toMatchObject({ workspace: "company", team: "ws-c" });
    expect(h.toastHtml()).toContain("Saved to IT");
  });

  it("Personal is sent as personal", async () => {
    const h = await ready();
    h.ctx.onHomeLayerChange("personal");
    await save(h);
    expect(bodies(h, "/capture")[0].workspace).toBe("personal");
  });

  it("follows a new default at once", async () => {
    const h = await ready();
    h.world.def = "ws-c";
    await h.ctx.loadTeams();
    expect(shown(h, "home-layer")).toBe("IT (only you)");
    await save(h);
    expect(bodies(h, "/capture")[0].team).toBe("ws-c");
  });

  describe("in every loading order", () => {
    for (const order of [["loadComposerProjects", "loadTeams"], ["loadTeams", "loadComposerProjects"]]) {
      it(`${order.join(", ")}: the menu and the request agree`, async () => {
        const h = boot({ projects: [project("roof", "ws-c")] });
        h.ctx.localStorage.setItem("sb-project-last", "roof");
        for (const load of order) await h.ctx[load]();
        // The restored project is IT's, so the menu shows IT.
        expect(shown(h, "home-layer")).toBe("IT (only you)");
        await save(h);
        expect(bodies(h, "/capture")[0]).toMatchObject({ team: "ws-c", project: "roof" });
      });
    }

    it("a save pressed while the lockers are still loading waits for them", async () => {
      const h = boot();
      const loading = h.ctx.loadTeams();
      await save(h);
      await loading;
      expect(bodies(h, "/capture")[0].team).toBe("ws-b");
    });

    it("lockers that cannot be read: it says so, offers to ask again, and saves to My Locker", async () => {
      const h = await ready({ routes: { "GET /lockers": { status: 500, body: {} } } });
      expect(el(h, "home-layer-hint").innerHTML).toContain("Saving to My Locker. Your other lockers could not be read just now.");
      expect(el(h, "home-layer-hint").innerHTML).toContain('data-onclick="loadTeams()"');
      await save(h);
      expect(bodies(h, "/capture")[0].workspace).toBe("personal");
      expect(h.toastHtml()).toContain("Saved to My Locker");
    });
  });

  describe("with a project", () => {
    const projects = [project("roof", "ws-c"), project("diary", "me", "personal")];

    it("moves to the project's locker in view while nobody has picked one", async () => {
      const h = await ready({ projects });
      pickProject(h, "roof");
      expect(shown(h, "home-layer")).toBe("IT (only you)");
      await save(h);
      expect(bodies(h, "/capture")[0]).toMatchObject({ workspace: "company", team: "ws-c", project: "roof" });
    });

    it("a picked team wins: nothing is saved until the person chooses", async () => {
      const h = await ready({ projects });
      h.ctx.onHomeLayerChange("team:ws-b");
      pickProject(h, "roof");
      expect(shown(h, "home-layer")).toBe("Design Team (6 people)");
      expect(el(h, "home-layer-hint").textContent).toBe("ROOF is not in this locker: Design Team.");
      await save(h);
      expect(bodies(h, "/capture")).toHaveLength(0);
      const box = el(h, "home-more");
      expect(box.children[0].textContent).toContain("ROOF is not in this locker: Design Team.");
      expect(box.children[1].children.map((b: any) => b.textContent)).toEqual(["Save to IT", "Save to Design Team without the project"]);

      await box.children[1].children[0].onclick();
      expect(bodies(h, "/capture")[0]).toMatchObject({ workspace: "company", team: "ws-c", project: "roof" });
    });

    it("or is saved to the picked team without the project", async () => {
      const h = await ready({ projects });
      h.ctx.onHomeLayerChange("team:ws-b");
      pickProject(h, "roof");
      await save(h);
      await el(h, "home-more").children[1].children[1].onclick();
      expect(bodies(h, "/capture")[0]).toEqual({ content: "Moved the print server", tags: [], source: "web-ui", workspace: "company", team: "ws-b" });
    });

    it("a personal project is not quietly created in a picked team", async () => {
      const h = await ready({ projects });
      h.ctx.onHomeLayerChange("team:ws-b");
      pickProject(h, "diary");
      await save(h);
      expect(bodies(h, "/capture")).toHaveLength(0);
      expect(el(h, "home-more").children[1].children[0].textContent).toBe("Save to My Locker");
    });

    it("picking a team's project leaves a note the person made personal, personal", async () => {
      const h = await ready({ projects });
      h.ctx.onHomeLayerChange("personal");
      pickProject(h, "roof");
      expect(el(h, "home-layer-hint").textContent).toContain("ROOF lives in another locker, so this memory goes in a project with the same name in My Locker.");
      await save(h);
      expect(bodies(h, "/capture")[0].workspace).toBe("personal");
      expect("team" in bodies(h, "/capture")[0]).toBe(false);
    });

    it("a project in two of their lockers moves nothing: the menu stays, and both are offered", async () => {
      const h = await ready({ projects: [project("roof", "ws-a"), project("roof", "ws-c")] });
      pickProject(h, "roof");
      expect(shown(h, "home-layer")).toBe("Design Team (6 people)");
      await save(h);
      expect(bodies(h, "/capture")).toHaveLength(0);
      expect(el(h, "home-more").children[1].children.map((b: any) => b.textContent)).toEqual(["Save to Company", "Save to IT", "Save to Design Team without the project"]);
    });
  });
});

describe("moving one memory out of My Locker", () => {
  it("asks which locker, each with who can see it, and chooses none for them", async () => {
    const h = await ready();
    await h.ctx.openMove("m1", "personal");
    expect(bodies(h, "/share")).toHaveLength(0);
    expect(el(h, "confirm-dialog").classList.contains("open")).toBe(true);
    expect(el(h, "confirm-title").textContent).toBe("Move this memory");
    expect(el(h, "confirm-choices").children.map(rowText)).toEqual(["Company 84 people", "Design Team 6 people", "IT only you"]);
    expect(radios(h).some((r: any) => r.checked)).toBe(false);
    expect(accept(h).textContent).toBe("Choose a locker");
    expect(accept(h).disabled).toBe(true);
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share")).toHaveLength(0);
    choose(h, "ws-c");
    expect(accept(h).disabled).toBe(false);
    expect(accept(h).textContent).toBe("Move to IT");
  });

  it("never takes its team from the filter or the composer", async () => {
    const h = await ready({ def: "" });
    h.ctx.onHomeLayerChange("team:ws-a");
    h.ctx.onLayerFilterChange("team:ws-b");
    await drain();
    await h.ctx.openMove("m1", "personal");
    expect(radios(h).some((r: any) => r.checked)).toBe(false);
    expect(accept(h).disabled).toBe(true);
  });

  it("sends the team, names it in the toast, and Undo puts the memory back in My Locker", async () => {
    const h = await ready();
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-c");
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share")).toEqual([{ id: "m1", workspace: "company", team: "ws-c" }]);
    expect(h.toastHtml()).toContain("Moved to IT. Who can see it now: only you.");
    expect(el(h, "confirm-dialog").classList.contains("open")).toBe(false);
    await undo(h).onclick();
    expect(bodies(h, "/share")[1]).toEqual({ id: "m1", workspace: "personal" });
  });

  it("undoing a move from A to B sends A's ID", async () => {
    const h = await ready({ routes: { "POST /share": { body: { ok: true, status: "shared", fromWorkspaceId: "ws-a" } } } });
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    await undo(h).onclick();
    expect(bodies(h, "/share")).toEqual([
      { id: "m1", workspace: "company", team: "ws-b" },
      { id: "m1", workspace: "company", team: "ws-a" },
    ]);
  });

  it("offers no Undo when the memory was already there", async () => {
    const h = await ready({ routes: { "POST /share": { body: { ok: true, status: "no_change" } } } });
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("Moved to Design Team");
    expect(h.toastHtml()).not.toContain("app-toast-action");
  });

  it("holds the choices while the request runs", async () => {
    let held: any = null;
    const h: any = await ready({ routes: { "POST /share": () => {
      held = { disabled: el(h, "confirm-choices").disabled, tab: h.ctx.confirmFocusables().map((x: any) => x.id) };
      return { body: { ok: true, status: "shared", fromWorkspaceId: "me" } };
    } } });
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    expect(held).toEqual({ disabled: true, tab: ["confirm-cancel-btn"] });
  });

  it("shows the server's reason for a refusal, or that the team has gone", async () => {
    const h = await ready({ routes: { "POST /share": { status: 409, body: { ok: false, error: "Try again" } } } });
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("Try again");
    expect(el(h, "confirm-dialog").classList.contains("open")).toBe(false);
    h.world.teams = [A, C];
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("You are no longer in this locker: Design Team.");
  });

  it("a move to My Locker names no team, and Undo returns it to the locker it left", async () => {
    const h = await ready({ routes: { "POST /share": { body: { ok: true, status: "unshared", fromWorkspaceId: "ws-c" } } } });
    await h.ctx.moveEntry("m1", "ws-c", "personal");
    await undo(h).onclick();
    expect(bodies(h, "/share")).toEqual([{ id: "m1", workspace: "personal" }, { id: "m1", workspace: "company", team: "ws-c" }]);
  });

  it("waits for lockers that are still loading, rather than moving unasked", async () => {
    const h = boot();
    const loading = h.ctx.loadTeams();
    await h.ctx.openMove("m1", "personal");
    await loading;
    expect(bodies(h, "/share")).toHaveLength(0);
    expect(el(h, "confirm-dialog").classList.contains("open")).toBe(true);
  });

  it("the choices are gone from the next question, and Tab reaches them in this one", async () => {
    const h = await ready();
    await h.ctx.openMove("m1", "personal");
    expect(h.ctx.confirmFocusables().map((x: any) => x.value || x.id)).toEqual(["ws-a", "confirm-cancel-btn"]);
    h.ctx.closeConfirm();
    h.ctx.openConfirm("m1", null);
    expect(el(h, "confirm-choices").style.display).toBe("none");
    expect(radios(h)).toHaveLength(0);
    expect(accept(h).disabled).toBe(false);
  });

  it("a name with HTML in it is text, in the sheet and in every menu", async () => {
    const evil = { id: "ws-x", name: "<img onerror=1>", memberCount: 2 };
    const h = await ready({ teams: [evil, B], def: "ws-x" });
    for (const id of ["home-layer", "layer-filter-recent", "recall-layer", "graph-layer"]) {
      expect(el(h, id).innerHTML).toContain("&lt;img onerror=1&gt;");
      expect(el(h, id).innerHTML).not.toContain("<img");
    }
    await h.ctx.openMove("m1", "personal");
    expect(el(h, "confirm-choices").children[0].children[1].textContent).toBe("<img onerror=1>");
    choose(h, "ws-x");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).not.toContain("<img");
    expect(h.ctx.makeRecentCard(entry("m1", { workspace: "company", workspace_id: "ws-x" })).innerHTML).not.toContain("<img");
  });
});

describe("moving one memory out of another locker", () => {
  const shared = (over = {}) => entry("m1", { workspace: "company", workspace_id: "ws-b", can_edit: true, ...over });

  it("is offered to whoever may move it, and to nobody else", async () => {
    const h = await ready();
    const offered = (e: any) => h.ctx.makeRecentCard(e).innerHTML.includes("share-btn");
    expect(offered(shared())).toBe(true);
    expect(offered(shared({ can_edit: false }))).toBe(false);
    expect(offered(entry("m1", { can_edit: true }))).toBe(true);
  });

  it("asks which locker, without the one it is in, and says the first one loses it", async () => {
    const h = await ready();
    await h.ctx.openMove("m1", "ws-b");
    expect(el(h, "confirm-title").textContent).toBe("Move this memory");
    expect(el(h, "confirm-body").textContent).toContain("Design Team");
    expect(radios(h).map((r: any) => r.value)).toEqual(["personal", "ws-a", "ws-c"]);
    expect(accept(h).disabled).toBe(true);
    choose(h, "ws-c");
    expect(accept(h).textContent).toBe("Move to IT");
    expect(bodies(h, "/share")).toEqual([]);
  });

  it("sends the team once, names it, and Undo puts the memory back in the locker it left", async () => {
    const h = await ready({ routes: { "POST /share": { body: { ok: true, status: "shared", fromWorkspaceId: "ws-b" } } } });
    await h.ctx.openMove("m1", "ws-b");
    choose(h, "ws-c");
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share")).toEqual([{ id: "m1", workspace: "company", team: "ws-c" }]);
    expect(h.toastHtml()).toContain("Moved to IT");
    await undo(h).onclick();
    expect(bodies(h, "/share")[1]).toEqual({ id: "m1", workspace: "company", team: "ws-b" });
  });

  it("the card passes the team the memory is in", async () => {
    const h = await ready();
    const make = h.ctx.document.createElement;
    const card = make();
    const parts = new Map<string, any>();
    card.querySelector = (sel: string) => parts.get(sel) ?? (parts.set(sel, make()), parts.get(sel));
    h.ctx.document.createElement = () => card;
    h.ctx.makeRecentCard(shared());
    h.ctx.document.createElement = make;
    parts.get(".share-btn").onclick({ stopPropagation() {} });
    await drain();
    expect(el(h, "confirm-body").textContent).toContain("It leaves Design Team.");
    expect(radios(h).map((r: any) => r.value)).toEqual(["personal", "ws-a", "ws-c"]);
  });

  it("out of a team they may not add to: says it cannot come back, and offers no Undo", async () => {
    const h = await ready({ routes: { "POST /share": { body: { ok: true, status: "shared", fromWorkspaceId: "ws-b" } } } });
    await h.ctx.openMove("m1", "ws-b");
    expect(el(h, "confirm-body").textContent).toContain("You can undo this.");
    await h.ctx.openMove("m1", "ws-b", "refused");
    expect(el(h, "confirm-body").textContent).not.toContain("You can undo this.");
    expect(el(h, "confirm-body").textContent).toContain("You cannot move it back");
    choose(h, "ws-c");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("Moved to IT");
    expect(h.toastHtml()).not.toContain("app-toast-action");
    await h.ctx.moveEntry("m1", "ws-b", "personal", "refused");
    expect(h.toastHtml()).toContain("Moved to My Locker");
    expect(h.toastHtml()).not.toContain("app-toast-action");
  });

  it("leaves out lockers that would refuse it", async () => {
    const role = (t: Team, role: string, mode: string) => ({ ...t, role, mode });
    const h = await ready({ teams: [role(A, "member", "restricted"), role(B, "member", "open"), role(C, "contributor", "restricted")] });
    await h.ctx.openMove("m1", "ws-b");
    expect(radios(h).map((r: any) => r.value)).toEqual(["personal", "ws-c"]);
    h.ctx.closeConfirm();
    // One that reviews first takes a memory only out of My Locker, where it waits.
    h.world.teams = [role(A, "member", "restricted"), role(B, "member", "open"), role(C, "contributor", "approval")];
    await h.ctx.loadTeams();
    expect(h.run(`moveTargets("ws-b").join()`)).toBe("personal");
    expect(h.run(`moveTargets("personal").join()`)).toBe("ws-b,ws-c");
    for (const [r, mode, takes] of [["owner", "approval", true], ["approver", "restricted", true], ["member", "approval", false]] as const) {
      h.world.teams = [role(A, r, mode), B];
      await h.ctx.loadTeams();
      expect(h.run(`teamTakesMine("ws-a")`), `${r} ${mode}`).toBe(takes);
    }
  });

  it("a refusal shows the server's words", async () => {
    const h = await ready({ routes: { "POST /share": { status: 403, body: { ok: false, error: "This team limits who can add to it. Ask a team owner." } } } });
    await h.ctx.openMove("m1", "ws-b");
    choose(h, "ws-c");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("This team limits who can add to it");
  });

  it("an Undo after they have left the first team says where it went", async () => {
    const h = await ready({ routes: { "POST /share": { body: { ok: true, status: "shared", fromWorkspaceId: "ws-b" } } } });
    await h.ctx.openMove("m1", "ws-b");
    choose(h, "ws-c");
    await h.ctx.runConfirmAction();
    const button = undo(h);
    h.world.teams = [A, C];
    await h.ctx.loadTeams();
    await button.onclick();
    expect(bodies(h, "/share")[1]).toEqual({ id: "m1", workspace: "personal" });
    expect(h.toastHtml()).toContain("now in My Locker");
  });

  it("speaks Italian", async () => {
    const h = await ready();
    h.ctx.initI18n("it");
    await h.ctx.openMove("m1", "ws-b");
    choose(h, "ws-c");
    expect(accept(h).textContent).toBe("Sposta in: IT");
  });
});

describe("moving many", () => {
  const rows = [entry("m1"), entry("m2"), entry("m3", { workspace: "company", workspace_id: "ws-a" })];
  async function bulk(o: Opts = {}) {
    const h = await ready(o);
    h.run(`renderedEntries = ${JSON.stringify(rows)}; for (const e of renderedEntries) selectedMemoryIds.add(e.id)`);
    await h.ctx.confirmBulkMove();
    return h;
  }

  it("asks in the same sheet, offering every locker, because they are not all in one", async () => {
    const h = await bulk();
    expect(radios(h).map((r: any) => r.value)).toEqual(["personal", "ws-a", "ws-b", "ws-c"]);
    expect(accept(h).disabled).toBe(true);
    expect(el(h, "confirm-title").textContent).toBe("Move 3 memories");
    expect(el(h, "confirm-body").textContent).toContain("no longer will");
  });

  it("sends the team for each, names it, and Undo returns each to where it was", async () => {
    const h = await bulk({ routes: { "POST /share": (c: any) => ({ body: { ok: true, status: "shared", fromWorkspaceId: c.body.id === "m3" ? "ws-a" : "me" } }) } });
    choose(h, "ws-c");
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share").map((b: any) => b.team)).toEqual(["ws-c", "ws-c", "ws-c"]);
    expect(h.toastHtml()).toContain("3 moved to IT. Who can see them now: only you.");
    await undo(h).onclick();
    expect(bodies(h, "/share").slice(3)).toEqual([
      { id: "m1", workspace: "personal" },
      { id: "m2", workspace: "personal" },
      { id: "m3", workspace: "company", team: "ws-a" },
    ]);
  });

  it("says how many moved, which were refused, and why each was", async () => {
    const why: Record<string, any> = { m2: { status: 409, body: { ok: false, error: "Entry changed while saving" } }, m3: { status: 403, body: { ok: false, error: "Only the author can move it" } } };
    const h = await bulk({ routes: { "POST /share": (c: any) => why[c.body.id] ?? { body: { ok: true, status: "shared", fromWorkspaceId: "me" } } } });
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    const toast = h.toastHtml();
    expect(toast).toContain("1 moved to Design Team");
    expect(toast).toContain("“Memory m2”: Entry changed while saving");
    expect(toast).toContain("“Memory m3”: Only the author can move it");
    expect(h.run("[...selectedMemoryIds].join()")).toBe("m2,m3");
  });

  it("stops asking once the team has gone, and gives that as the reason", async () => {
    const h = await bulk({ routes: { "POST /share": { status: 400, body: { ok: false, error: "team must be one of yours" } } } });
    choose(h, "ws-b");
    h.world.teams = [A, C];
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share")).toHaveLength(1);
    expect(h.toastHtml()).toContain("You are no longer in this locker: Design Team");
  });
});

describe("the filter menu", () => {
  it("offers all lockers, My Locker, then each one, in all three places", async () => {
    const h = await ready();
    for (const id of ["layer-filter-recent", "recall-layer", "graph-layer"]) {
      const labels = [...el(h, id).innerHTML.matchAll(/<option value="[^"]*">([^<]*)</g)].map((m: any) => m[1]);
      expect(labels).toEqual(["All lockers", "My Locker", "Company", "Design Team", "IT"]);
      expect(shown(h, id)).toBe("All lockers");
    }
  });

  it("sends team= and nothing else for a locker; My Locker still sends the layer", async () => {
    const h = await ready();
    h.ctx.onLayerFilterChange("team:ws-b");
    await drain();
    expect(String(last(h, "/list").query)).toBe("n=50&team=ws-b");
    expect(el(h, "actor-filter-wrap").style.display).toBe("");
    h.ctx.onLayerFilterChange("personal");
    await drain();
    expect(String(last(h, "/list").query)).toBe("n=50&workspace=personal");
    h.ctx.onGraphLayerChange("team:ws-b");
    await drain();
    expect(String(last(h, "/graph").query)).toBe("team=ws-b");
    el(h, "recall-layer").value = "team:ws-b";
    await h.ctx.sendRecall("hosting");
    expect(last(h, "/recall").body.team).toBe("ws-b");
    expect(last(h, "/recall").body).not.toHaveProperty("workspace");
  });

  it("a card names its team and its author", async () => {
    const h = await ready();
    const html = h.ctx.makeRecentCard(entry("m1", { workspace: "company", workspace_id: "ws-b", actor_name: "Dana" })).innerHTML;
    expect(html).toContain("Design Team · Dana");
  });

  it("a search inside one team names it on each card", async () => {
    const h = await ready();
    const html = h.ctx.makeRecallCard({ id: "m1", content: "x", tags: [], score: 80, hop: 0, workspace: "company", workspace_id: "ws-b" }, 1).innerHTML;
    expect(html).toContain("Design Team");
  });

  it("a search across all teams names each result's own team, also from a Worker that does not say", async () => {
    const result = { id: "m1", content: "x", tags: [], score: 80, workspace: "company", created_at: 1 };
    const asked = async (row: any, layer: string) => {
      const h = await ready({ routes: { "POST /recall": { body: { ok: true, results: [row] } } } });
      const real = h.ctx.fetch;
      h.ctx.TextDecoder = TextDecoder;
      h.ctx.fetch = (url: string, init: any) => (url.endsWith("/chat") ? Promise.resolve({ ok: true, body: { getReader: () => ({ read: async () => ({ done: true }), releaseLock() {} }) } }) : real(url, init));
      h.run("var drawn = []; makeRecallCard = (e) => { drawn.push(e); return document.createElement('div') }");
      el(h, "recall-layer").value = layer;
      await h.ctx.sendRecall("hosting");
      return h.run("drawn[0].workspace_id");
    };
    expect(await asked({ ...result, workspace_id: "ws-c" }, "")).toBe("ws-c");
    expect(await asked(result, "team:ws-b")).toBe("ws-b");
  });

  it("a card drawn before the teams arrived is drawn again with its team", async () => {
    const h = boot({ routes: { "GET /list": { body: [entry("m1", { workspace: "company", workspace_id: "ws-b" })] } } });
    h.run(`currentTab = "memories"`);
    await h.ctx.loadRecent();
    await h.ctx.loadTeams();
    expect(el(h, "recent-list").children[0].children[0].children[0].innerHTML).toContain("Design Team");
  });
});

describe("two teams with the same name", () => {
  it("are told apart by their people, everywhere a name is shown", async () => {
    const twin = { id: "ws-d", name: "IT", memberCount: 9 };
    const h = await ready({ teams: [C, twin], def: "ws-d" });
    expect(el(h, "home-layer").innerHTML).toContain("IT (only you)");
    expect(el(h, "home-layer").innerHTML).toContain("IT (9 people)");
    expect(el(h, "layer-filter-recent").innerHTML).toContain("IT (9 people)");
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-d");
    expect(accept(h).textContent).toBe("Move to IT (9 people)");
  });

  it("and by their age when the people are the same too", async () => {
    const h = await ready({ teams: [B, { ...B, id: "ws-d" }], def: "" });
    expect(el(h, "home-layer").innerHTML).toContain("Design Team (6 people, 1 of 2, oldest first)");
    expect(el(h, "home-layer").innerHTML).toContain("Design Team (6 people, 2 of 2, oldest first)");
  });
});

describe("a team that goes away while the page is open", () => {
  const refused = { status: 400, body: { ok: false, error: "team must be one of yours" } };

  it("saving: the note is kept, the menu goes to My Locker, and it says so", async () => {
    const h = await ready({ routes: { "POST /capture": refused } });
    h.ctx.onHomeLayerChange("team:ws-c");
    h.world.teams = [A, B];
    await save(h);
    expect(el(h, "home-field").value).toBe("Moved the print server");
    expect(el(h, "home-more").innerHTML).toContain("You are no longer in this locker");
    expect(shown(h, "home-layer")).toBe("My Locker");
    expect(h.run("homeTeam")).toBe("");
    expect(h.run("homeLayer")).toBe("personal");
  });

  it("down to only My Locker: the menu goes, and the next note is saved there", async () => {
    const h = await ready({ routes: { "POST /capture": (c: any) => (c.body.team === "ws-c" ? refused : { body: { ok: true, id: "e1", tags: [] } }) } });
    h.ctx.onHomeLayerChange("team:ws-c");
    h.world.teams = [];
    await save(h);
    expect(el(h, "home-layer-wrap").style.display).toBe("none");
    await save(h);
    expect(bodies(h, "/capture")[1]).toEqual({ content: "Moved the print server", tags: [], source: "web-ui", workspace: "personal" });
  });

  it("Memories: goes back to all lockers, loads it, and says so", async () => {
    const h = await ready({ routes: { "GET /list": (c: any) => (c.query.get("team") === "ws-c" ? refused : { body: [entry("m1")] }) } });
    h.world.teams = [A, B];
    h.ctx.onLayerFilterChange("team:ws-c");
    await drain();
    await drain();
    expect(shown(h, "layer-filter-recent")).toBe("All lockers");
    expect(String(last(h, "/list").query)).toBe("n=50");
    expect(h.run("allEntries.length")).toBe(1);
    expect(h.toastHtml()).toContain("You are no longer in this locker");
  });

  it("the graph does the same", async () => {
    const h = await ready({ routes: { "GET /graph": (c: any) => (c.query.get("team") ? refused : { body: { ok: true, nodes: [], edges: [] } }) } });
    h.run(`memoryView = "graph"`);
    h.world.teams = [A, B];
    h.ctx.onGraphLayerChange("team:ws-c");
    await drain();
    await drain();
    expect(shown(h, "graph-layer")).toBe("All lockers");
    expect(String(last(h, "/graph").query)).toBe("");
    expect(h.toastHtml()).toContain("You are no longer in this locker");
  });

  it("search resets its menu and says why it failed", async () => {
    const h = await ready({ routes: { "POST /recall": refused } });
    el(h, "recall-layer").value = "team:ws-c";
    h.world.teams = [A, B];
    await h.ctx.sendRecall("hosting");
    expect(shown(h, "recall-layer")).toBe("All lockers");
    expect(h.toastHtml()).toContain("You are no longer in this locker");
  });

  it("a refusal that is not about the team changes no selection", async () => {
    const h = await ready({ routes: { "POST /recall": { status: 500, body: { ok: false } } } });
    el(h, "recall-layer").value = "team:ws-c";
    await h.ctx.sendRecall("hosting");
    expect(el(h, "recall-layer").value).toBe("team:ws-c");
    expect(h.toastHtml()).toBe("");
  });

  it("a list that cannot be read is not the same as being removed", async () => {
    const h = await ready();
    h.ctx.onHomeLayerChange("team:ws-c");
    const real = h.ctx.fetch;
    h.ctx.fetch = async () => { throw new Error("offline"); };
    await h.ctx.loadTeams();
    h.ctx.fetch = real;
    expect(shown(h, "home-layer")).toBe("IT (only you)");
  });

  it("a locker switched off elsewhere: every control on it goes back, once, and says it is off", async () => {
    let off: any[] = [];
    const h = await ready({ routes: { "GET /lockers": () => ({ body: lockersBody([{ ...A, root: true }, B, C], { off }) }), "GET /team/workspaces": { body: { ok: true, teams: [{ ...A, root: true }, B, C] } } } });
    h.ctx.onHomeLayerChange("team:ws-c");
    h.ctx.onLayerFilterChange("team:ws-c");
    await drain();
    off = ["teams"];
    await h.ctx.loadTeams();
    await drain();
    expect(shown(h, "layer-filter-recent")).toBe("All lockers");
    expect(shown(h, "home-layer")).toBe("My Locker");
    expect(el(h, "home-layer").innerHTML).not.toContain("IT");
    expect(h.toastHtml()).toContain("IT is off now, so it is no longer selected.");
  });

  it("the graph on screen is read again when a locker is switched off, with no locker picked", async () => {
    let off: any[] = [];
    const h = await ready({ routes: {
      "GET /lockers": () => ({ body: lockersBody([{ ...A, root: true }, B, C], { off }) }), "GET /team/workspaces": { body: { ok: true, teams: [{ ...A, root: true }, B, C] } },
      "GET /graph": { body: { ok: true, nodes: [], edges: [] } },
    } });
    h.run(`memoryView = "graph"`);
    const before = h.calls.filter((c: any) => c.path === "/graph").length;
    off = ["teams"];
    await h.ctx.loadTeams();
    await drain();
    expect(h.calls.filter((c: any) => c.path === "/graph").length).toBe(before + 1);
    await h.ctx.loadTeams();
    await drain();
    expect(h.calls.filter((c: any) => c.path === "/graph").length).toBe(before + 1);
  });

  it("another person signing in does not inherit the selection or read the old team's name", async () => {
    const h = await ready();
    h.ctx.onHomeLayerChange("team:ws-c");
    h.run(`AUTH_TOKEN = "someone-else"`);
    h.world.teams = [A, B];
    await h.ctx.loadTeams();
    expect(h.run("homeTeam")).toBe("");
    expect(h.run("homeLayer")).toBe("personal");
    expect(h.toastHtml()).toBe("");
  });
});

describe("in Italian", () => {
  it("the menus, the sheet and the toast are", async () => {
    const h = boot();
    h.run(`initI18n("it")`);
    await h.ctx.loadTeams();
    expect(el(h, "home-layer").innerHTML).toContain(">Il mio Locker<");
    expect(el(h, "home-layer-hint").textContent).toBe("Chi può vederlo: 6 persone.");
    expect(el(h, "layer-filter-recent").innerHTML).toContain(">Tutti i Locker<");
    await h.ctx.openMove("m1", "personal");
    choose(h, "ws-b");
    expect(accept(h).textContent).toBe("Sposta in: Design Team");
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("Spostato in: Design Team");
  });
});

/** A route whose answers the test releases itself, oldest request first. */
function gate(h: any, matches: (url: string) => boolean) {
  const waiting: { url: string; release: (body: any, status?: number) => void; fail: () => void }[] = [];
  const real = h.ctx.fetch;
  h.ctx.fetch = (url: string, init: any) =>
    !matches(url)
      ? real(url, init)
      : new Promise((resolve, reject) =>
          waiting.push({
            url,
            release: (body, status = 200) => resolve({ ok: status < 300, status, headers: { get: () => null }, json: async () => body }),
            fail: () => reject(new Error("offline")),
          }),
        );
  return waiting;
}

describe("a filter changed while an answer is on its way", () => {
  const mine = (id: string, ws: string) => entry(id, { workspace: "company", workspace_id: ws });

  it("Memories: the older team's answer is dropped, also when it fails", async () => {
    const h = await ready();
    const wait = gate(h, (u) => u.includes("/list"));
    h.ctx.onLayerFilterChange("team:ws-a");
    h.ctx.onLayerFilterChange("team:ws-b");
    h.ctx.onLayerFilterChange("team:ws-c");
    wait[2].release([mine("new", "ws-c")]);
    await drain();
    wait[0].release([mine("old", "ws-a")]);
    wait[1].fail();
    await drain();
    expect(h.run("allEntries.map((e) => e.id).join()")).toBe("new");
  });

  it("Memories: an older team's answer does not clear the project filter", async () => {
    const h = await ready({ projects: [project("roof", "ws-b")] });
    h.run(`selectedProject = "roof"`);
    const wait = gate(h, (u) => u.includes("/list"));
    h.ctx.onLayerFilterChange("team:ws-a");
    h.ctx.onLayerFilterChange("team:ws-b");
    wait[0].release({ ok: false, error: "unknown project" }, 404);
    await drain();
    expect(h.run("selectedProject")).toBe("roof");
    expect(wait).toHaveLength(2);
  });

  it("Memories: so is one for another author", async () => {
    const h = await ready();
    h.ctx.onLayerFilterChange("team:ws-a");
    await drain();
    const wait = gate(h, (u) => u.includes("/list"));
    h.ctx.onActorFilterChange("u1");
    h.ctx.onActorFilterChange("u2");
    const lists = wait.filter((w) => w.url.includes("actor="));
    lists[1].release([mine("new", "ws-a")]);
    await drain();
    lists[0].release([mine("old", "ws-a")]);
    await drain();
    expect(h.run("allEntries.map((e) => e.id).join()")).toBe("new");
  });

  it("the graph: the older team's answer is dropped", async () => {
    const h = await ready();
    const drawn: string[] = [];
    h.ctx.initGraphSim = (_c: any, nodes: any[]) => void drawn.push(nodes[0].id);
    const wait = gate(h, (u) => u.includes("/graph"));
    h.ctx.onGraphLayerChange("team:ws-a");
    h.ctx.onGraphLayerChange("team:ws-b");
    wait[1].release({ ok: true, nodes: [{ id: "new" }], edges: [] });
    await drain();
    wait[0].release({ ok: true, nodes: [{ id: "old" }], edges: [] });
    await drain();
    expect(drawn).toEqual(["new"]);
  });

  it("search: a question asked again in another team shows only that team's answer", async () => {
    const h = await ready();
    const wait = gate(h, (u) => u.includes("/recall"));
    const said: string[] = [];
    h.ctx.renderStandingFires = (_m: any, s: any) => void said.push(s);
    el(h, "recall-layer").value = "team:ws-a";
    const first = h.ctx.sendRecall("hosting");
    el(h, "recall-layer").value = "team:ws-b";
    const second = h.ctx.sendRecall("hosting");
    wait[1].release({ ok: true, results: [], standing: "from B" });
    wait[0].release({ ok: true, results: [], standing: "from A" });
    await Promise.all([first, second]);
    expect(said).toEqual(["from B"]);
  });

  it("search: a different question keeps its own answer", async () => {
    const h = await ready();
    const wait = gate(h, (u) => u.includes("/recall"));
    const said: string[] = [];
    h.ctx.renderStandingFires = (_m: any, s: any) => void said.push(s);
    const first = h.ctx.sendRecall("hosting");
    el(h, "recall-layer").value = "team:ws-b";
    const second = h.ctx.sendRecall("printers");
    wait[0].release({ ok: true, results: [], standing: "one" });
    wait[1].release({ ok: true, results: [], standing: "two" });
    await Promise.all([first, second]);
    expect(said).toEqual(["one", "two"]);
  });
});

describe("the composer while something is still on its way", () => {
  const projects = [project("roof", "ws-c"), project("wall", "ws-a")];
  const offers = (h: any) => el(h, "home-more").children[1]?.children ?? [];

  it("an offer saves to the team on its button, even when the menu says another", async () => {
    const h = await ready({ projects });
    h.ctx.onHomeLayerChange("team:ws-b");
    pickProject(h, "roof");
    await save(h);
    const without = offers(h)[1];
    expect(without.textContent).toBe("Save to Design Team without the project");
    h.ctx.onHomeLayerChange("team:ws-a");
    await without.onclick();
    expect(bodies(h, "/capture")).toEqual([{ content: "Moved the print server", tags: [], source: "web-ui", workspace: "company", team: "ws-b" }]);
  });

  for (const [name, change] of [
    ["the menu", (h: any) => h.ctx.onHomeLayerChange("team:ws-a")],
    ["the project", (h: any) => pickProject(h, "wall")],
  ] as const) {
    it(`the offers go when ${name} changes, and a later receipt stays`, async () => {
      const h = await ready({ projects });
      h.ctx.onHomeLayerChange("team:ws-b");
      pickProject(h, "roof");
      await save(h);
      expect(offers(h)).toHaveLength(2);
      change(h);
      expect(el(h, "home-more").children).toHaveLength(0);

      pickProject(h, "");
      await save(h);
      expect(el(h, "home-more").children).toHaveLength(1);
      h.ctx.onHomeLayerChange("personal");
      expect(el(h, "home-more").children).toHaveLength(1);
    });
  }

  it("an offer pressed while a save runs moves nothing", async () => {
    const h = await ready({ projects });
    h.ctx.onHomeLayerChange("team:ws-b");
    pickProject(h, "roof");
    await save(h);
    el(h, "home-field").disabled = true;
    await offers(h)[0].onclick();
    expect(h.run("homeTeam")).toBe("ws-b");
  });

  it("waits for a remembered project, and one that lives elsewhere moves nothing unseen: it asks", async () => {
    const h = boot({ projects });
    h.ctx.localStorage.setItem("sb-project-last", "roof");
    await h.ctx.loadTeams();
    const wait = gate(h, (u) => u.includes("/projects"));
    h.ctx.loadComposerProjects();
    el(h, "home-field").value = "Moved the print server";
    const saving = h.ctx.submitHome();
    await drain();
    expect(bodies(h, "/capture")).toHaveLength(0);
    wait[0].release({ projects });
    await saving;
    expect(bodies(h, "/capture")).toHaveLength(0);
    expect(offers(h).map((b: any) => b.textContent)).toEqual(["Save to IT", "Save to Design Team without the project"]);
    await offers(h)[0].onclick();
    expect(bodies(h, "/capture")[0]).toMatchObject({ project: "roof", team: "ws-c" });
    expect(wait).toHaveLength(1);
  });

  it("but not for ever, and not at all with nothing remembered", async () => {
    for (const o of [{ last: "roof" }, { last: "" }, { last: "", teams: [B] }] as { last: string; teams?: Team[] }[]) {
      const h = boot({ teams: o.teams });
      if (o.last) h.ctx.localStorage.setItem("sb-project-last", o.last);
      await h.ctx.loadTeams();
      gate(h, (u) => u.includes("/projects"));
      let waited = 0;
      h.ctx.setTimeout = (fn: () => void) => (waited++, setTimeout(fn, 0));
      await save(h);
      expect(bodies(h, "/capture")).toHaveLength(1);
      // The toast's own timer is one; a wait would be another.
      expect(waited).toBe(o.last ? 2 : 1);
    }
  });

  it("the menus are held with the field while a save runs, and released after", async () => {
    const h: any = await ready({ routes: { "POST /capture": () => {
      held = ["home-layer", "home-project", "home-field"].map((id) => el(h, id).disabled);
      return { body: { ok: true, id: "e1", tags: [] } };
    } } });
    let held: boolean[] = [];
    await save(h);
    expect(held).toEqual([true, true, true]);
    expect(["home-layer", "home-project", "home-field"].map((id) => el(h, id).disabled)).toEqual([false, false, false]);
  });

  it("a refused save shows the server's words, as text", async () => {
    const h = await ready({ teams: [B], projects: [project("roof", "ws-b")], routes: { "POST /capture": { status: 400, body: { ok: false, error: "Not <now>" } } } });
    pickProject(h, "roof");
    await save(h);
    expect(el(h, "home-more").innerHTML).toBe('<p class="inline-error">Not &lt;now&gt;</p>');
  });

  it("clearing a project goes back to their default when only the project had moved the menu", async () => {
    const h = await ready({ projects });
    pickProject(h, "roof");
    pickProject(h, "");
    expect(shown(h, "home-layer")).toBe("Design Team (6 people)");
    h.ctx.onHomeLayerChange("team:ws-a");
    pickProject(h, "wall");
    pickProject(h, "");
    expect(shown(h, "home-layer")).toBe("Company (84 people)");
  });

  it("a default they have left is no default", async () => {
    const h = await ready({ def: "ws-z" });
    expect(shown(h, "home-layer")).toBe("My Locker");
    await save(h);
    expect(bodies(h, "/capture")[0].workspace).toBe("personal");
  });
});

describe("lists that failed, or came late", () => {
  async function unread(o: Opts = {}) {
    const h = boot(o);
    const real = h.ctx.fetch;
    h.ctx.fetch = async (url: string, init: any) => (/workspaces$|lockers$/.test(url) ? { ok: false, status: 500, json: async () => ({}) } : real(url, init));
    await h.ctx.loadTeams();
    return { h, back: () => (h.ctx.fetch = real) };
  }

  it("are asked for again when a memory is moved, one or many, and then the sheet asks which locker", async () => {
    const one = await unread();
    one.back();
    await one.h.ctx.openMove("m1", "personal");
    expect(bodies(one.h, "/share")).toHaveLength(0);
    expect(radios(one.h)).toHaveLength(3);

    const many = await unread();
    many.back();
    many.h.run(`renderedEntries = ${JSON.stringify([entry("m1")])}; selectedMemoryIds.add("m1")`);
    await many.h.ctx.confirmBulkMove();
    expect(radios(many.h)).toHaveLength(3);
  });

  it("but not for a save the page said goes to My Locker, and not over and over", async () => {
    const { h } = await unread();
    let asked = 0;
    const failing = h.ctx.fetch;
    h.ctx.fetch = (url: string, init: any) => ((asked += url.endsWith("/lockers") ? 1 : 0), failing(url, init));
    await save(h);
    expect(asked).toBe(0);
    expect(bodies(h, "/capture")[0].workspace).toBe("personal");
    await h.ctx.openMove("m1", "personal");
    expect(asked).toBe(1);
    expect(h.toastHtml()).toContain("Your lockers could not be read just now");
    expect(bodies(h, "/share")).toEqual([]);
  });

  it("a save already shown to go to a locker they lost meanwhile is refused by the server, never moved unseen", async () => {
    const h = await ready({ routes: { "POST /capture": { status: 400, body: { ok: false, error: "team must be one of yours" } } } });
    h.ctx.onHomeLayerChange("team:ws-c");
    const wait = gate(h, (u) => u.endsWith("/team/workspaces"));
    h.ctx.loadTeams();
    h.ctx.loadTeams();
    wait[0].release({ teams: [A, B, C] });
    await drain();
    el(h, "home-field").value = "Moved the print server";
    const saving = h.ctx.submitHome();
    await drain();
    // It waits for the newest list, not for an older one that answers first.
    expect(bodies(h, "/capture")).toHaveLength(0);
    h.world.teams = [A, B];
    wait[1].release({ teams: [A, B] });
    await drain();
    wait[2]?.release({ teams: [A, B] });
    await saving;
    expect(bodies(h, "/capture").map((b: any) => b.team)).toEqual(["ws-c"]);
    expect(el(h, "home-field").value).toBe("Moved the print server");
  });

  it("an older list that answers last changes nothing", async () => {
    const h = await ready();
    const wait = gate(h, (u) => u.endsWith("/team/workspaces"));
    const ids = () => h.run("teamWorkspaces.map((x) => x.id).join()");
    h.ctx.loadTeams();
    h.ctx.loadTeams();
    wait[1].release({ teams: [A, B] });
    await drain();
    wait[0].release({ teams: [A, B, C] });
    await drain();
    expect(ids()).toBe("ws-a,ws-b");

    // The same when the newer one was asked for after a refusal.
    h.ctx.loadTeams();
    const still = h.ctx.stillOnTeam("ws-b");
    wait[3].release({ teams: [A] });
    expect(await still).toBe(false);
    wait[2].release({ teams: [A, B] });
    await drain();
    expect(ids()).toBe("ws-a");
  });
});

describe("moving, the rest", () => {
  const rows = [entry("m1"), entry("m2"), entry("m3", { workspace: "company", workspace_id: "ws-a" })];
  async function ask(target: string, o: Opts = {}) {
    const h = await ready(o);
    h.run(`renderedEntries = ${JSON.stringify(rows)}; for (const e of renderedEntries) selectedMemoryIds.add(e.id)`);
    await h.ctx.confirmBulkMove();
    choose(h, target);
    return h;
  }

  it("a move to My Locker sends no team", async () => {
    const h = await ask("personal");
    await h.ctx.runConfirmAction();
    expect(bodies(h, "/share")).toEqual(rows.map((r) => ({ id: r.id, workspace: "personal" })));
  });

  it("a request that never arrives keeps each reason with its own memory", async () => {
    const h = await ask("ws-b", { routes: { "POST /share": (c: any) => {
      if (c.body.id === "m1") throw new Error("offline");
      return c.body.id === "m2" ? { status: 403, body: { ok: false, error: "Not yours" } } : { body: { ok: true, status: "shared", fromWorkspaceId: "ws-a" } };
    } } });
    await h.ctx.runConfirmAction();
    expect(h.toastHtml()).toContain("“Memory m1”: That did not work. Try again.");
    expect(h.toastHtml()).toContain("“Memory m2”: Not yours");
    expect(h.toastHtml()).not.toContain("m3");
  });

  it("the choices and the button come back when an action throws", async () => {
    const h = await ready();
    h.ctx.openDangerConfirm({ title: "", body: "", ...h.ctx.lockerChoices(["ws-b"]), onConfirm: async () => { throw new Error("boom"); } });
    await expect(h.ctx.runConfirmAction()).rejects.toThrow("boom");
    expect(el(h, "confirm-choices").disabled).toBe(false);
    expect(accept(h).disabled).toBe(false);
  });

  it("an Undo that can only end in My Locker says so, one or many", async () => {
    const left = { "POST /share": { body: { ok: true, status: "unshared", fromWorkspaceId: "ws-gone" } } };
    const one = await ready({ routes: left });
    await one.ctx.moveEntry("m1", "ws-gone", "personal");
    await undo(one).onclick();
    expect(one.toastHtml()).toContain("1 is now in My Locker, because you are no longer in the locker it came from");

    const many = await ask("ws-b", { routes: left });
    await many.ctx.runConfirmAction();
    await undo(many).onclick();
    expect(many.toastHtml()).toContain("1 is now in My Locker");
  });

  it("an ordinary Undo does not", async () => {
    const h = await ask("ws-b");
    h.run(`renderedEntries = renderedEntries.slice(0, 2)`);
    h.ctx.closeConfirm();
    await h.ctx.confirmBulkMove();
    choose(h, "ws-b");
    await h.ctx.runConfirmAction();
    await undo(h).onclick();
    expect(h.toastHtml()).toContain("Undone");
    expect(h.toastHtml()).not.toContain("My Locker");
  });

  it("the message that keeps the text is announced", async () => {
    const h = await ready({ routes: { "POST /capture": { status: 400, body: { ok: false, error: "no" } } } });
    h.world.teams = [A, C];
    await save(h);
    expect(el(h, "home-more").innerHTML).toContain('role="alert">You are no longer in this locker');
  });
});

describe("what a team would refuse is not offered", () => {
  const why = "Your role in this locker";

  it("a search result: Append is held down on the card and in the sheet", async () => {
    const h = await ready();
    const parts = (over: any) => h.ctx.makeRecallCard({ id: "m1", content: "x", tags: [], score: 80, hop: 0, workspace: "company", ...over }, 1).querySelector(".card-action-btn");
    expect(parts({}).disabled).toBe(false);
    expect(parts({ edit_refusal: "no" }).disabled).toBe(true);
    expect(parts({ edit_refusal: "no" }).title).toContain(why);
    const row = { id: "m1", content: "x", tags: [], score: 80, workspace: "company", created_at: 1, edit_refusal: "no" };
    const s = await ready({ routes: { "POST /recall": { body: { ok: true, results: [row] } } } });
    const real = s.ctx.fetch;
    s.ctx.TextDecoder = TextDecoder;
    s.ctx.fetch = (url: string, init: any) => (url.endsWith("/chat") ? Promise.resolve({ ok: true, body: { getReader: () => ({ read: async () => ({ done: true }), releaseLock() {} }) } }) : real(url, init));
    s.run("var drawn = []; makeRecallCard = (e) => { drawn.push(e); return document.createElement('div') }");
    await s.ctx.sendRecall("hosting");
    expect(s.run("drawn[0].edit_refusal")).toBe("no");
  });

  it("a standing instruction: Stop is held down, and the sheet knows too", async () => {
    const h = await ready();
    const stop = (over: any) => h.ctx.makeStandingCard({ id: "s1", content: "x", created_at: 1, workspace: "company", ...over }).querySelector(".standing-card-stop");
    expect(stop({}).disabled).toBe(false);
    expect(stop({ edit_refusal: "no" }).disabled).toBe(true);
    expect(stop({ edit_refusal: "no" }).title).toContain(why);
  });

  it("Remove link is held down, whichever of the memory and its links arrives first", async () => {
    const h = await ready({ routes: { "GET /connections": { body: { ok: true, connections: [{ id: "m2", type: "relates_to", label: "x", content: "y" }] } }, "GET /entry": { status: 404, body: {} } } });
    const button = h.ctx.document.createElement();
    const row = { dataset: { id: "m2" }, querySelector: (sel: string) => (sel === ".related-unlink" ? button : h.ctx.document.createElement()) };
    const box: any = { style: {}, innerHTML: "", querySelectorAll: () => [row] };
    h.ctx.applyAuthorLock({ id: "m1", edit_refusal: "no" });
    await h.ctx.loadRelated("m1", box);
    expect(button.disabled).toBe(true);
    button.disabled = false;
    h.ctx.applyAuthorLock({ id: "m1" });
    await h.ctx.loadRelated("m1", box);
    expect(button.disabled).toBe(false);
    h.ctx.document.querySelectorAll = (sel: string) => (sel.includes("related-unlink") ? [button] : []);
    h.ctx.applyAuthorLock({ id: "m1", edit_refusal: "no" });
    expect(button.disabled).toBe(true);
  });

  it("the review queue: a limited team's insight cannot be ticked, alone or with Select all", async () => {
    const row = (id: string, ws: string) => ({ id, content: id, sources: [], workspace: "company", workspace_id: ws });
    const h = await ready({ teams: [{ ...A, role: "member", mode: "restricted" } as any, { ...B, role: "member", mode: "open" }], routes: { "GET /patterns": { body: { ok: true, total: 2, patterns: [row("p-a", "ws-a"), row("p-b", "ws-b")] } } } });
    expect(h.ctx.patternRow(row("p-a", "ws-a"))).toMatch(/<input[^>]*disabled[^>]*title="Your role/);
    expect(h.ctx.patternRow(row("p-b", "ws-b"))).not.toContain("disabled");
    await h.ctx.loadPatternQueue();
    const boxes = [{ disabled: true, checked: false }, { disabled: false, checked: false }];
    h.ctx.document.querySelectorAll = () => boxes;
    h.ctx.togglePatternSelectAll(true);
    expect(boxes.map((b) => b.checked)).toEqual([false, true]);
    expect(h.run("[...selectedPatterns].join()")).toBe("p-b");
    expect(el(h, "patterns-select-all").checked).toBe(true);
    // With one shared locker the Worker leaves the ID out, and it can only be that one.
    const one = await ready({ teams: [{ ...A, role: "member", mode: "restricted" } as any] });
    expect(one.ctx.patternRow({ ...row("p", ""), workspace_id: undefined })).toContain("disabled");
    expect(one.ctx.makeRecallCard({ id: "m1", content: "x", tags: [], score: 80, hop: 0, workspace: "company" }, 1).innerHTML).toContain("Company");
    expect(h.ctx.patternRow({ id: "q", content: "q", sources: [], workspace: "personal" })).not.toContain("disabled");
  });
});

describe("small things around the teams", () => {
  it("focus is on the card's menu button before the sheet takes it, for Move and Forget", async () => {
    const h = await ready();
    for (const item of [".share-btn", ".forget-btn"]) {
      const make = h.ctx.document.createElement;
      const card = make();
      const parts = new Map<string, any>();
      card.querySelector = (sel: string) => parts.get(sel) ?? (parts.set(sel, make()), parts.get(sel));
      const order: string[] = [];
      h.ctx.document.createElement = () => card;
      h.ctx.makeRecentCard(entry("m1"));
      h.ctx.document.createElement = make;
      parts.get(".overflow-btn").focus = () => order.push("menu button");
      el(h, "confirm-dialog").focus = () => order.push("sheet");
      parts.get(item).onclick({ stopPropagation() {} });
      await drain();
      expect(order).toEqual(["menu button", "sheet"]);
      h.ctx.closeConfirm();
    }
  });

  it("a renamed team is renamed in every menu and on the cards", async () => {
    const h: any = await ready({ routes: { "GET /list": { body: [entry("m1", { workspace: "company", workspace_id: "ws-a" })] } } });
    h.run(`currentTab = "memories"`);
    await h.ctx.loadRecent();
    h.world.teams = [{ ...A, name: "Studio" }, B, C];
    await h.ctx.loadTeams();
    expect(el(h, "home-layer").innerHTML).toContain("Studio (84 people)");
    expect(el(h, "layer-filter-recent").innerHTML).toContain(">Studio<");
    expect(el(h, "recent-list").children[0].children[0].children[0].innerHTML).toContain("Studio");
  });

  it("a card in the review queue names its team when the row says which", async () => {
    const h = await ready();
    const row = { id: "p1", content: "x", sources: [], workspace: "company" };
    expect(h.ctx.patternRow({ ...row, workspace_id: "ws-b" })).toContain("Design Team");
    expect(h.ctx.patternRow(row)).toContain("Another locker");
  });
});
