/**
 * Creating and managing lockers in Settings, Lockers: who sees which page of a locker, what each person may
 * do in one, what is sent, and what a refusal shows.
 *
 * The fake Worker below keeps its own teams, so "the screen shows what the server now says" is
 * something a test can tell apart from "the screen changed itself".
 */
import { describe, it, expect } from "vitest";
import { drain, setupProjects } from "./_projects-harness";

const SCRIPTS = [
  "public/utils.js", "public/js/i18n.js", "public/js/state.js", "public/js/toast.js", "public/js/coach.js",
  "public/js/confirm-sheet.js", "public/js/api.js", "public/js/teams.js", "public/js/ui-chat.js", "public/js/recall.js",
  "public/js/recent.js", "public/js/remember.js", "public/js/memory-crud.js", "public/js/patterns.js", "public/js/settings-panel.js", "public/js/settings-page.js", "public/js/lockers.js", "public/js/moves.js", "public/js/team.js", "public/js/people.js",
  "public/js/team-admin.js", "public/js/team-notices.js", "public/js/activity.js", "public/js/projects.js", "public/js/graph-canvas.js", "public/js/home.js",
  "public/js/nav.js",
];

type Person = { userId: string; name: string; role: string; admin: boolean };
type Team = { id: string; name: string; memberCount: number; role: string; mode: string; root?: boolean; people?: Person[] };
const person = (userId: string, name: string, role = "member", admin = false): Person => ({ userId, name, role, admin });
const team = (id: string, name: string, role: string, over: Partial<Team> = {}): Team => ({ id, name, memberCount: 3, role, mode: "open", ...over });
const account = (userId: string, name: string, over = {}) => ({ userId, name, email: `${name.toLowerCase()}@x.test`, role: "member", suspended: false, privateEntries: 0, ...over });

const COMPANY = () => team("ws-a", "Company", "owner", { root: true, people: [person("u1", "Ada", "owner", true), person("u2", "Bo")] });
const DESIGN = () => team("ws-b", "Design Team", "owner", { memberCount: 2, people: [person("u1", "Ada", "owner", true), person("u2", "Bo", "contributor")] });
const ACCOUNTS = [account("u1", "Ada", { role: "admin" }), account("u2", "Bo"), account("u3", "Cy"), account("u4", "Di", { suspended: true })];

type Opts = { admin?: boolean; teams?: Team[]; teamMode?: boolean; you?: string; routes?: Record<string, any>; accounts?: any[]; locale?: "en" | "it" };

function boot(o: Opts = {}) {
  const admin = o.admin ?? true;
  const you = o.you ?? (admin ? "u1" : "u2");
  const world = { teams: o.teams ?? [COMPANY(), DESIGN()], reads: [] as string[], failing: false };
  const refuse = { status: 403, body: { ok: false, error: "Forbidden" } };
  const h = setupProjects({
    teamMode: o.teamMode ?? true,
    lenient: true,
    scripts: SCRIPTS,
    extra: { autoResize() {}, refreshAll: async () => {}, renderFamilyAdd() {}, orgRead: async () => ({ ok: false, status: 404, data: {} }), orgRequest: async () => ({ ok: false, status: 404, data: {} }), holdList: () => "" },
    routes: {
      "GET /team/workspaces": (c: any) => {
        if (!c.stub) world.reads.push(String(c.query));
        if (world.failing) return { status: 500, body: {} };
        const withPeople = c.query.get("people") === "1";
        return { body: { ok: true, admin, teams: world.teams.map(({ people, ...rest }) => ({ ...rest, ...(withPeople && rest.role === "owner" ? { people } : {}) })) } };
      },
      "GET /team/members": admin ? { body: { ok: true, you, members: o.accounts ?? ACCOUNTS } } : refuse,
      "GET /team/roster": () => ({ body: { ok: true, admin: false, you, teams: world.teams, members: [{ userId: "u1", name: "Ada", role: "admin" }, { userId: "u2", name: "Bo", role: "member" }] } }),
      "GET /team/me": { body: { profile: { defaultShare: "personal", orgDefault: "personal", effectiveDefault: "personal", defaultTeamId: "" } } },
      "GET /team/activity": { body: { ok: true, events: [] } },
      "GET /config": { body: { config: {} } },
      "GET /projects": { body: { projects: [] } },
      "GET /list": { body: [] },
      ...o.routes,
    },
  });
  if (o.locale) h.ctx.initI18n(o.locale);
  return Object.assign(h, { world });
}

/** Sign in, then open Settings, Lockers. The people are read when a locker is opened by who runs it; here they already are. */
async function open(o: Opts = {}) {
  const h = boot(o);
  await h.ctx.loadTeamName();
  await h.ctx.loadTeam();
  await h.ctx.openSettings("teams");
  if (h.run("teamWorkspaces.some(ownsTeam)")) await h.ctx.readTeamPeople();
  await drain();
  await drain();
  return h;
}
const el = (h: any, id: string) => h.els.get(id);
const seen = (h: any, id: string) => el(h, id).style.display !== "none";
/** The list, the form for a new one, or the page of one, by its title and which of its pages. */
const where = (h: any) => (!el(h, "teams-list").hidden ? "list" : seen(h, "team-create-view") ? "create" : `${el(h, "team-one-title").textContent}: ${h.run("teamPart")}`);
const listed = (h: any) => [...`${el(h, "settings-lockers").innerHTML}${el(h, "settings-lockers-teams").innerHTML}`.matchAll(/<b>([^<]*)<\/b>|integration-category-name">([^<]*)</g)].map((m) => m[1] ?? m[2]);
/** The lines on a locker's page, by ID. */
const lines = (h: any) => [...el(h, "team-one-lines").innerHTML.matchAll(/ id="([^"]*)"/g)].map((m: any) => m[1]);
const posts = (h: any) => h.calls.filter((c: any) => c.method === "POST").map((c: any) => [c.path, c.body]);
const sheet = (h: any) => el(h, "confirm-dialog").classList.contains("open");
const peopleHtml = (h: any) => el(h, "team-one-people").innerHTML as string;

const MANAGE = ["team-line-people", "team-line-name", "team-line-hooks"];

describe("one locker, or somebody alone", () => {
  it("the list, a button for a new one, and nobody's names", async () => {
    const h = boot({ teams: [COMPANY()] });
    await h.ctx.loadTeamName();
    await h.ctx.loadTeam();
    await h.ctx.openSettings("teams");
    await drain();
    expect(where(h)).toBe("list");
    expect(listed(h)).toEqual(["My Locker", "Company Locker", "Team Lockers"]);
    expect(el(h, "settings-lockers-teams").innerHTML).toContain('id="locker-new"');
    // Who is in them is asked for only once a locker is opened.
    expect(new Set(h.world.reads)).toEqual(new Set([""]));
  });

  it("a member can open one to read about it, and cannot make one", async () => {
    const h = await open({ admin: false, teams: [team("ws-a", "Company", "member", { root: true })] });
    expect(el(h, "settings-lockers-teams").innerHTML).not.toContain("locker-new");
    h.ctx.openTeamPane("ws-a");
    expect([where(h), lines(h), seen(h, "team-one-settings")]).toEqual(["Company Locker: main", [], false]);
    expect(new Set(h.world.reads)).toEqual(new Set([""]));
  });

  it("somebody alone makes one, and can manage it although team mode is off", async () => {
    const h = await open({
      teams: [COMPANY()], teamMode: false, accounts: [ACCOUNTS[0]],
      routes: { "POST /team/workspaces": (c: any) => { h.world.teams.push(team("ws-n", c.body.name, "owner", { memberCount: 1, people: [person("u1", "Ada", "owner", true)] })); return { status: 201, body: { ok: true, team: { id: "ws-n", name: c.body.name, memberCount: 1 } } }; } },
    });
    h.ctx.openTeamPane("create");
    expect(where(h)).toBe("create");
    el(h, "team-create-name").value = " Studio ";
    await h.ctx.submitNewTeam();
    await drain();
    expect(posts(h)).toEqual([["/team/workspaces", { name: "Studio" }]]);
    expect(where(h)).toBe("Studio: main");
    expect(h.toastHtml()).toContain("Created: Studio");
    expect(h.run("hasOpenLockers()")).toBe(false);
    expect(el(h, "team-one-add-note").textContent).toContain("already in this locker");
  });

  it("Back from the form goes to the list", async () => {
    const h = await open({ teams: [COMPANY()] });
    h.ctx.openTeamPane("create");
    h.ctx.closeTeamPane();
    expect(where(h)).toBe("list");
  });
});

describe("who sees what with several lockers", () => {
  it("an admin: every locker they are in, each with its pages", async () => {
    const h = await open();
    expect(listed(h)).toEqual(["My Locker", "Company Locker", "Team Lockers", "Design Team"]);
    h.ctx.openTeamPane("ws-b");
    expect(lines(h)).toEqual([...MANAGE, "locker-merge-ws-b"]);
    expect(seen(h, "team-delete-btn")).toBe(true);
    // The company's is never merged or deleted, and its switch is here.
    h.ctx.openTeamPane("ws-a");
    expect(lines(h)).toEqual(MANAGE);
    expect(seen(h, "team-delete-btn")).toBe(false);
    expect(el(h, "team-one-switch").innerHTML).toContain('id="locker-switch-company"');
    h.ctx.openTeamPane("ws-b");
    expect(el(h, "team-one-switch").innerHTML).toBe("");
  });

  it("an owner who is not an admin: controls only for the locker they own", async () => {
    const teams = [team("ws-a", "Company", "member", { root: true }), { ...DESIGN(), people: [person("u2", "Bo", "owner"), person("u3", "Cy")] }];
    const h = await open({ admin: false, teams });
    h.ctx.openTeamPane("ws-a");
    expect([lines(h), seen(h, "team-one-settings"), seen(h, "team-delete-btn")]).toEqual([[], false, false]);
    expect(el(h, "team-one-role").textContent).toBe("Your role: Member. Adds memories when everyone can. In a locker that reviews first, sends them for approval. Otherwise only reads.");
    // None of its pages by address either.
    for (const part of ["people", "name", "hooks"]) {
      h.ctx.openTeamPane("ws-a", part);
      expect(where(h)).toBe("Company Locker: main");
    }
    h.ctx.openTeamPane("ws-b", "people");
    expect(where(h)).toBe("Design Team: people");
    expect(peopleHtml(h)).toContain("Cy");
    h.ctx.closeTeamPane();
    expect(seen(h, "team-one-settings")).toBe(true);
  });

  it("somebody who stops running a locker does not stay on a page that is for who does", async () => {
    const h = await open({ admin: false, teams: [{ ...DESIGN(), people: [person("u2", "Bo", "owner"), person("u3", "Cy")] }] });
    h.ctx.openTeamPane("ws-b", "people");
    h.world.teams[0].role = "member";
    await h.ctx.loadTeams();
    expect([where(h), el(h, "team-part-people").hidden, lines(h)]).toEqual(["Design Team: main", true, []]);
  });

  it("a member of several: what they may do there, no controls", async () => {
    const h = await open({ admin: false, teams: [team("ws-a", "Company", "member", { root: true }), team("ws-b", "Design Team", "contributor", { mode: "restricted" })] });
    h.ctx.openTeamPane("ws-b");
    expect(seen(h, "team-one-settings")).toBe(false);
    expect(el(h, "team-one-mode-hint").textContent).toContain("Contributors, approvers and owners");
    expect(el(h, "team-one-role").textContent).toContain("Contributor");
  });

  it("from ten lockers on there is a search, and a long list is shown whole only when asked", async () => {
    const some = (n: number) => [COMPANY(), ...Array.from({ length: n }, (_, i) => team(`ws-${i}`, `Room ${i}`, "owner", { people: [] }))];
    const few = await open({ teams: some(9) });
    expect([el(few, "locker-find").hidden, listed(few).length]).toEqual([true, 12]);
    const h = await open({ teams: some(40) });
    expect([el(h, "locker-find").hidden, listed(h).length]).toEqual([false, 3 + 8]);
    el(h, "locker-find").value = "room 39";
    h.ctx.renderLockerSettings();
    expect(listed(h).slice(3)).toEqual(["Room 39"]);
    el(h, "locker-find").value = "nothing";
    h.ctx.renderLockerSettings();
    expect(el(h, "settings-lockers-teams").innerHTML).toContain('role="status"');
    el(h, "locker-find").value = "";
    h.ctx.showAllLockers();
    expect(listed(h).length).toBe(43);
  });

  it("one place per locker: from a person's page it is the same page", async () => {
    const h = await open();
    h.ctx.closeSettings();
    h.ctx.openLocker("ws-b", "people");
    await drain();
    expect([el(h, "settings-sheet").classList.contains("open"), where(h)]).toEqual([true, "Design Team: people"]);
  });
});

describe("adding a person", () => {
  const made = { "POST /team/members": (c: any) => ({ status: 201, body: { ok: true, token: "tok-1", member: { userId: "u9", name: c.body.name, teamIds: [c.body.team] } } }) };
  async function add(h: any, name = "Eli") {
    el(h, "team-add-name").value = name;
    el(h, "team-add-email").value = "eli@example.test";
    await h.ctx.submitNewMember();
    await drain();
  }

  it("starts on no team, will not guess, and says where the person will be", async () => {
    const h = await open({ routes: made });
    h.ctx.openAddPerson();
    expect(seen(h, "team-add-team")).toBe(true);
    expect(el(h, "team-add-team").value).toBe("");
    expect(el(h, "team-add-note").textContent).toBe("Choose the locker the new person will be in.");
    await add(h);
    expect(posts(h)).toEqual([]);
    expect(el(h, "team-add-error").textContent).toBe("Choose the locker the new person will be in.");
    el(h, "team-add-team").value = "ws-b";
    h.ctx.renderTeamAddNote();
    expect(el(h, "team-add-note").textContent).toBe("The new person will be in Design Team.");
    await add(h);
    expect(posts(h)).toEqual([["/team/members", { name: "Eli", email: "eli@example.test", role: "member", team: "ws-b" }]]);
    expect(el(h, "team-token-team").textContent).toBe("Eli is in Design Team.");
  });

  it("starts on the team that was open last, and keeps a choice made since", async () => {
    const h = await open({ routes: made });
    h.ctx.openTeamPane("ws-b");
    h.ctx.openAddPerson();
    expect(el(h, "team-add-team").value).toBe("ws-b");
    el(h, "team-add-team").value = "ws-a";
    await h.ctx.loadTeam();
    await drain();
    expect(el(h, "team-add-team").value).toBe("ws-a");
  });

  it("with one team to choose from, it is chosen", async () => {
    const h = await open({ teams: [COMPANY()], accounts: [ACCOUNTS[0], account("u2", "Bo", { teamIds: [] })] });
    h.ctx.openAddPerson();
    expect(el(h, "team-add-team").value).toBe("ws-a");
  });

  it("a brain with one team sends and says what it did", async () => {
    const h = await open({ teams: [COMPANY()], routes: made });
    expect(seen(h, "team-add-team")).toBe(false);
    expect(seen(h, "team-add-note")).toBe(false);
    await add(h);
    expect(posts(h)).toEqual([["/team/members", { name: "Eli", email: "eli@example.test", role: "member" }]]);
    expect(el(h, "team-token-team").textContent).toBe("");
  });
});

describe("changing a team", () => {
  it("renames the chosen team, not the first, and every menu follows", async () => {
    const h = await open({ routes: { "POST /team/workspaces/rename": (c: any) => { h.world.teams.find((x) => x.id === c.body.id)!.name = c.body.name; return { body: { ok: true, ...c.body } }; } } });
    h.ctx.openTeamPane("ws-b");
    expect(el(h, "team-one-name").value).toBe("Design Team");
    el(h, "team-one-name").value = "Studio";
    await h.ctx.submitTeamRename();
    expect(posts(h)).toEqual([["/team/workspaces/rename", { id: "ws-b", name: "Studio" }]]);
    expect(el(h, "team-one-title").textContent).toBe("Studio");
    expect(el(h, "home-layer").innerHTML).toContain("Studio (2 people)");
    h.ctx.openTeamPane("ws-a", "name");
    el(h, "team-one-name").value = " Acme ";
    await h.ctx.submitTeamRename();
    expect(posts(h).at(-1)).toEqual(["/team/workspaces/rename", { id: "ws-a", name: "Acme" }]);
    expect(el(h, "sb-team-name").textContent).toBe("Acme");
    const sent = posts(h).length;
    el(h, "team-one-name").value = "   ";
    await h.ctx.submitTeamRename();
    expect([posts(h).length, el(h, "team-one-name-error").textContent]).toEqual([sent, "Give it a name first."]);
    expect(el(h, "layer-filter-recent").innerHTML).toContain(">Studio<");
  });

  it("an admin picks from the people with an account who are not on it and not suspended", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members": (c: any) => { h.world.teams[1].people!.push(person(c.body.id, "Cy")); h.world.teams[1].memberCount++; return { body: { ok: true, added: true } }; } } });
    h.ctx.openTeamPane("ws-b", "people");
    expect(seen(h, "team-one-person")).toBe(true);
    expect(seen(h, "team-one-email")).toBe(false);
    const html = el(h, "team-one-person").innerHTML;
    expect(html).toContain("Cy (cy@x.test)");
    for (const name of ["Ada", "Bo ", "Di"]) expect(html).not.toContain(name);
    await h.ctx.submitTeamPerson();
    expect(posts(h)).toEqual([]);
    expect(el(h, "team-one-add-error").textContent).toBe("Choose a person first.");
    el(h, "team-one-person").value = "u3";
    await h.ctx.submitTeamPerson();
    expect(posts(h)).toEqual([["/team/workspaces/members", { team: "ws-b", id: "u3" }]]);
    expect(peopleHtml(h)).toContain("Cy");
    expect(el(h, "settings-lockers-teams").innerHTML).toContain("3 people");
    expect(el(h, "home-layer").innerHTML).toContain("Design Team (3 people)");
    expect(el(h, "team-one-person").value).toBe("");
    expect(el(h, "team-one-add-error").textContent).toBe("");
  });

  it("an owner who is not an admin types an exact address, and sees why it was refused", async () => {
    const h = await open({
      admin: false, teams: [{ ...DESIGN(), people: [person("u2", "Bo", "owner")] }],
      routes: { "POST /team/workspaces/members": { status: 404, body: { ok: false, error: "No member found with that email" } } },
    });
    h.ctx.openTeamPane("ws-b", "people");
    expect(seen(h, "team-one-email")).toBe(true);
    expect(seen(h, "team-one-person")).toBe(false);
    el(h, "team-one-email").value = " cy@x.test ";
    await h.ctx.submitTeamPerson();
    expect(posts(h)).toEqual([["/team/workspaces/members", { team: "ws-b", email: "cy@x.test" }]]);
    expect(el(h, "team-one-add-error").textContent).toBe("No member found with that email");
    expect(el(h, "team-one-email").value).toBe(" cy@x.test ");
  });

  it("says when the person was already on it", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members": { body: { ok: true, added: false } } } });
    h.ctx.openTeamPane("ws-b");
    el(h, "team-one-person").value = "u3";
    await h.ctx.submitTeamPerson();
    expect(h.toastHtml()).toContain("Already in Design Team");
  });

  it("changes a role, says what each one means, and gives an admin no menu", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members/role": (c: any) => { h.world.teams[1].people![1].role = c.body.role; return { body: { ok: true } }; } } });
    h.ctx.openTeamPane("ws-b", "people");
    expect(peopleHtml(h)).not.toContain('id="team-role-u1"');
    expect(peopleHtml(h)).toContain('id="team-role-u2"');
    expect(peopleHtml(h)).toContain('aria-label="Role of Bo"');
    const roles = el(h, "team-one-roles").innerHTML;
    for (const word of ["Member", "Contributor", "Approver", "Owner", "manages the locker"]) expect(roles).toContain(word);
    const menu = { value: "approver", disabled: false };
    await h.ctx.setPersonTeamRole("u2", menu);
    expect(posts(h)).toEqual([["/team/workspaces/members/role", { team: "ws-b", id: "u2", role: "approver" }]]);
    expect(peopleHtml(h)).toContain('<option value="approver" selected>');
    expect(h.toastHtml()).toContain("Bo is now: Approver");
  });

  it("a refused role shows the server's words and goes back to what is stored", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members/role": { status: 400, body: { ok: false, error: "A team needs at least one owner or admin" } } } });
    h.ctx.openTeamPane("ws-b");
    const reads = h.world.reads.length;
    await h.ctx.setPersonTeamRole("u2", { value: "member", disabled: false });
    expect(h.toastHtml()).toContain("A team needs at least one owner or admin");
    expect(h.world.reads.length).toBe(reads + 1);
    expect(peopleHtml(h)).toContain('<option value="contributor" selected>');
  });

  it("an owner giving up their own role is asked first, and Cancel puts the menu back", async () => {
    const h = await open({
      admin: false, teams: [{ ...DESIGN(), people: [person("u2", "Bo", "owner"), person("u3", "Cy", "owner")] }],
      routes: { "POST /team/workspaces/members/role": (c: any) => { h.world.teams[0].role = c.body.role; return { body: { ok: true } }; } },
    });
    h.ctx.openTeamPane("ws-b", "people");
    const menu = { value: "member", disabled: false };
    await h.ctx.setPersonTeamRole("u2", menu);
    expect(posts(h)).toEqual([]);
    expect(el(h, "confirm-body").textContent).toContain("only another owner can make you one again");
    h.ctx.closeConfirm();
    expect(menu.value).toBe("owner");
    await h.ctx.setPersonTeamRole("u2", { value: "member", disabled: false });
    await h.ctx.runConfirmAction();
    await drain();
    expect(posts(h)).toHaveLength(1);
    expect(where(h)).toBe("Design Team: main");
  });

  it("offers only the modes that exist, names the one that is stored, and says what each does", async () => {
    const h = await open({ routes: { "POST /team/workspaces/mode": (c: any) => { h.world.teams[1].mode = c.body.mode; return { body: { ok: true } }; } } });
    h.ctx.openTeamPane("ws-b");
    const options = () => [...el(h, "team-one-mode").innerHTML.matchAll(/<option value="([^"]*)">([^<]*)</g)].map((m) => m[2]);
    expect(options()).toEqual(["Everyone", "Only contributors"]);
    expect(el(h, "team-one-mode").value).toBe("open");
    expect(el(h, "team-one-mode-hint").textContent).toBe("Everyone in this locker can add memories to it.");
    await h.ctx.setTeamShareMode({ value: "restricted", disabled: false });
    expect(posts(h)).toEqual([["/team/workspaces/mode", { team: "ws-b", mode: "restricted" }]]);
    expect(el(h, "team-one-mode").value).toBe("restricted");
    expect(el(h, "team-one-mode-hint").textContent).toContain("Members can read them");
    h.world.teams[1].mode = "approval";
    await h.ctx.loadTeams();
    expect(options()).toEqual(["Everyone", "Only contributors", "Reviewed first"]);
  });

  it("a refused mode shows the server's words", async () => {
    const h = await open({ routes: { "POST /team/workspaces/mode": { status: 400, body: { ok: false, error: "Approval is not available yet" } } } });
    h.ctx.openTeamPane("ws-b");
    await h.ctx.setTeamShareMode({ value: "approval", disabled: false });
    expect(h.toastHtml()).toContain("Approval is not available yet");
    expect(el(h, "team-one-mode").value).toBe("open");
  });

  it("removing asks first and says what stays; Cancel sends nothing", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members/remove": (c: any) => { h.world.teams[1].people = h.world.teams[1].people!.filter((p) => p.userId !== c.body.id); return { body: { ok: true } }; } } });
    h.ctx.openTeamPane("ws-b");
    expect(peopleHtml(h)).not.toContain("removeFromTeam('u1')");
    h.ctx.removeFromTeam("u2");
    expect(el(h, "confirm-title").textContent).toBe("Remove Bo from Design Team?");
    expect(el(h, "confirm-body").textContent).toContain("The memories they saved in it stay there");
    expect(el(h, "confirm-body").textContent).toContain("If their new memories went to it, those go to My Locker now.");
    h.ctx.closeConfirm();
    expect(posts(h)).toEqual([]);
    h.ctx.removeFromTeam("u2");
    await h.ctx.runConfirmAction();
    await drain();
    expect(posts(h)).toEqual([["/team/workspaces/members/remove", { team: "ws-b", id: "u2" }]]);
    expect(sheet(h)).toBe(false);
    expect(peopleHtml(h)).not.toContain("removeFromTeam('u2')");
    expect(h.toastHtml()).toContain("Bo is no longer in Design Team");
  });

  it("a refused removal shows the server's words, closes the sheet and reads the team again", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members/remove": { status: 404, body: { ok: false, error: "No team found with that ID" } } } });
    h.ctx.openTeamPane("ws-b");
    h.ctx.removeFromTeam("u2");
    h.world.teams.pop();
    await h.ctx.runConfirmAction();
    await drain();
    expect(h.toastHtml()).toContain("No team found with that ID");
    expect(sheet(h)).toBe(false);
    expect(where(h)).toBe("list");
  });

  it("leaving says to move memories out first, then moves on and reads the new default", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members/remove": () => { h.world.teams.pop(); return { body: { ok: true } }; } } });
    h.ctx.openTeamPane("ws-b");
    h.ctx.onHomeLayerChange("team:ws-b");
    const asked = () => h.calls.filter((c: any) => c.path === "/lockers").length;
    const before = asked();
    h.ctx.leaveTeam();
    expect(el(h, "confirm-title").textContent).toBe("Leave Design Team?");
    expect(el(h, "confirm-body").textContent).toContain("moved or deleted your own memories");
    await h.ctx.runConfirmAction();
    await drain();
    expect(posts(h)).toEqual([["/team/workspaces/members/remove", { team: "ws-b", id: "u1" }]]);
    expect(h.toastHtml()).toContain("You left Design Team");
    expect(h.run("homeTeam")).toBe("");
    expect(asked()).toBeGreaterThan(before);
  });

  /** Holds back the answer to one POST, to look at the screen while it is on its way. */
  function hold(h: any, path: string) {
    const real = h.ctx.fetch;
    let go: () => void = () => {};
    h.ctx.fetch = (url: string, init: any) => (init?.method === "POST" && url.endsWith(path) ? new Promise((done) => { go = () => done(real(url, init)); }) : real(url, init));
    return () => go();
  }

  it("each control is held down while its request runs, and released after", async () => {
    const h = await open({ routes: { "POST /team/workspaces/rename": { body: { ok: true } }, "POST /team/workspaces/members": { body: { ok: true, added: true } }, "POST /team/workspaces/mode": { body: { ok: true } }, "POST /team/workspaces/members/role": { body: { ok: true } } } });
    h.ctx.openTeamPane("ws-b");
    const menu: any = { value: "approver", disabled: false };
    const runs: [string, any, () => Promise<any>][] = [
      ["/rename", el(h, "team-one-name-btn"), () => h.ctx.submitTeamRename()],
      ["/members", el(h, "team-one-add-btn"), () => { el(h, "team-one-person").value = "u3"; return h.ctx.submitTeamPerson(); }],
      ["/mode", el(h, "team-one-mode"), () => h.ctx.setTeamShareMode(el(h, "team-one-mode"))],
      ["/role", menu, () => h.ctx.setPersonTeamRole("u2", menu)],
    ];
    for (const [path, control, run] of runs) {
      const go = hold(h, path);
      const done = run();
      await drain();
      expect(control.disabled, path).toBe(true);
      go();
      await done;
      expect(control.disabled, path).toBe(false);
    }
  });

  it("the answer for one team does not touch the form of another", async () => {
    const no = (error: string) => ({ status: 400, body: { ok: false, error } });
    const h = await open({ teams: [COMPANY(), DESIGN()], routes: { "POST /team/workspaces/rename": no("bad name"), "POST /team/workspaces/members": no("no such person"), "POST /team/workspaces/mode": no("bad mode") } });
    for (const [path, run, error] of [
      ["/rename", () => h.ctx.submitTeamRename(), "team-one-name-error"],
      ["/members", () => { el(h, "team-one-person").value = "u3"; return h.ctx.submitTeamPerson(); }, "team-one-add-error"],
    ] as const) {
      h.ctx.openTeamPane("ws-b");
      const go = hold(h, path);
      const done = run();
      await drain();
      h.ctx.openTeamPane("ws-a");
      el(h, "team-one-person").value = "u3";
      go();
      await done;
      expect(el(h, error).textContent, path).toBe("");
      expect(h.toastHtml(), path).toContain(path === "/rename" ? "bad name" : "no such person");
      expect(el(h, "team-one-person").value).toBe("u3");
      expect(el(h, "team-one-name").value).toBe("Company");
    }
  });

  it("nor does adding someone clear the person picked for another team", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members": { body: { ok: true, added: true } } } });
    h.ctx.openTeamPane("ws-b");
    el(h, "team-one-person").value = "u3";
    const go = hold(h, "/members");
    const done = h.ctx.submitTeamPerson();
    h.ctx.openTeamPane("ws-a");
    el(h, "team-one-person").value = "u3";
    go();
    await done;
    expect(el(h, "team-one-person").value).toBe("u3");
  });

  it("opening another team empties the form", async () => {
    const h = await open({ routes: { "POST /team/workspaces/rename": { status: 400, body: { ok: false, error: "bad name" } } } });
    h.ctx.openTeamPane("ws-b");
    el(h, "team-one-person").value = "u3";
    el(h, "team-one-email").value = "half@";
    await h.ctx.submitTeamRename();
    expect(el(h, "team-one-name-error").textContent).toBe("bad name");
    h.ctx.openTeamPane("ws-a");
    for (const id of ["team-one-name-error", "team-one-add-error"]) expect(el(h, id).textContent, id).toBe("");
    for (const id of ["team-one-person", "team-one-email"]) expect(el(h, id).value, id).toBe("");
  });

  it("Remove and Leave act on the team they asked about, whatever is open when they are confirmed", async () => {
    for (const act of ["removeFromTeam", "leaveTeam"]) {
      const h = await open({ routes: { "POST /team/workspaces/members/remove": { body: { ok: true } } } });
      h.ctx.openTeamPane("ws-b");
      h.ctx[act]("u2");
      h.run(`teamPicked = "ws-a"`);
      await h.ctx.runConfirmAction();
      expect((posts(h)[0] as any)[1].team, act).toBe("ws-b");
    }
  });

  it("making someone an owner, or no longer one, is asked first", async () => {
    const h = await open({ teams: [COMPANY(), { ...DESIGN(), people: [person("u1", "Ada", "owner", true), person("u2", "Bo", "owner"), person("u3", "Cy")] }], routes: { "POST /team/workspaces/members/role": { body: { ok: true } } } });
    h.ctx.openTeamPane("ws-b");
    const up = { value: "owner", disabled: false };
    await h.ctx.setPersonTeamRole("u3", up);
    expect(el(h, "confirm-title").textContent).toBe("Make Cy an owner of Design Team?");
    h.ctx.closeConfirm();
    expect(up.value).toBe("member");
    await h.ctx.setPersonTeamRole("u2", { value: "approver", disabled: false });
    expect(el(h, "confirm-title").textContent).toBe("Stop Bo managing Design Team?");
    expect(posts(h)).toEqual([]);
    await h.ctx.runConfirmAction();
    expect(posts(h)).toEqual([["/team/workspaces/members/role", { team: "ws-b", id: "u2", role: "approver" }]]);
  });

  it("adding or removing someone empties the author filter's list, and leaving reloads what is on screen", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members": { body: { ok: true, added: true } }, "POST /team/workspaces/members/remove": { body: { ok: true } } } });
    let reloads = 0;
    h.ctx.refreshAll = async () => { reloads++; };
    const known = () => h.run("memoryAuthors !== null");
    const fill = () => h.run(`memoryAuthors = { members: [], you: "u1" }`);
    h.ctx.openTeamPane("ws-b");
    fill();
    el(h, "team-one-person").value = "u3";
    await h.ctx.submitTeamPerson();
    expect(known()).toBe(false);
    fill();
    h.ctx.removeFromTeam("u2");
    await h.ctx.runConfirmAction();
    expect(known()).toBe(false);
    expect(reloads).toBe(0);
    fill();
    h.ctx.leaveTeam();
    await h.ctx.runConfirmAction();
    expect(known()).toBe(false);
    expect(reloads).toBe(1);
  });

  it("creating a team asks for the lockers again, because the first one can open Team Lockers by itself", async () => {
    const h = await open({ teams: [COMPANY()], routes: { "POST /team/workspaces": (c: any) => { h.world.teams.push(team("ws-n", c.body.name, "owner", { people: [] })); return { status: 201, body: { ok: true, team: { id: "ws-n", name: c.body.name } } }; } } });
    h.ctx.openTeamPane("create");
    el(h, "team-create-name").value = "Studio";
    const before = h.calls.filter((c: any) => c.path === "/lockers").length;
    await h.ctx.submitNewTeam();
    expect(h.calls.filter((c: any) => c.path === "/lockers").length).toBeGreaterThan(before);
  });

  it("a team made but not read back leaves the form open, empty", async () => {
    const h = await open({ routes: { "POST /team/workspaces": () => { h.world.failing = true; return { status: 201, body: { ok: true, team: { id: "ws-n", name: "Studio" } } }; } } });
    h.ctx.openTeamPane("create");
    el(h, "team-create-name").value = "Studio";
    await h.ctx.submitNewTeam();
    expect(where(h)).toBe("create");
    expect(el(h, "team-create-name").value).toBe("");
    expect(h.toastHtml()).toContain("Created: Studio");
    expect(h.toastHtml()).toContain("may be out of date");
  });

  it("a refused mode or role goes back even when the teams cannot be read again", async () => {
    const no = () => { h.world.failing = true; return { status: 400, body: { ok: false, error: "no" } }; };
    const h: any = await open({ routes: { "POST /team/workspaces/mode": () => no(), "POST /team/workspaces/members/role": () => no() } });
    h.ctx.openTeamPane("ws-b");
    el(h, "team-one-mode").value = "restricted";
    await h.ctx.setTeamShareMode(el(h, "team-one-mode"));
    expect(el(h, "team-one-mode").value).toBe("open");
    const menu = { value: "approver", disabled: false };
    await h.ctx.setPersonTeamRole("u2", menu);
    expect(menu.value).toBe("contributor");
  });

  it("leaving the company team shows the server's refusal", async () => {
    const h = await open({ admin: false, teams: [team("ws-a", "Company", "member", { root: true }), team("ws-b", "Design Team", "member")], routes: { "POST /team/workspaces/members/remove": { status: 400, body: { ok: false, error: "You cannot leave the company team. Ask an admin." } } } });
    h.ctx.openTeamPane("ws-a");
    h.ctx.leaveTeam();
    await h.ctx.runConfirmAction();
    await drain();
    expect(h.toastHtml()).toContain("You cannot leave the company team. Ask an admin.");
    expect(el(h, "team-one-title").textContent).toBe("Company Locker");
  });

  it("a refused create shows the server's words beside the field and keeps the name", async () => {
    const h = await open({ routes: { "POST /team/workspaces": { status: 400, body: { ok: false, error: "A person can be on at most 40 teams" } } } });
    h.ctx.openTeamPane("create");
    await h.ctx.submitNewTeam();
    expect(posts(h)).toEqual([]);
    expect(el(h, "team-create-error").textContent).toBe("Give it a name first.");
    el(h, "team-create-name").value = "Studio";
    await h.ctx.submitNewTeam();
    expect(el(h, "team-create-error").textContent).toBe("A person can be on at most 40 teams");
    expect(el(h, "team-create-name").value).toBe("Studio");
    expect(where(h)).toBe("create");
  });

  it("a request that never arrives says so and releases the button", async () => {
    const h = await open();
    h.ctx.openTeamPane("ws-b");
    el(h, "team-one-name").value = "Studio";
    await h.ctx.submitTeamRename();
    expect(el(h, "team-one-name-error").textContent).toBe("That did not work. Try again.");
    expect(el(h, "team-one-name-btn").disabled).toBe(false);
  });
});

describe("two people at once, and a page that has been open a while", () => {
  it("a first read of the people that fails offers to try again", async () => {
    const h = boot();
    await h.ctx.loadTeamName();
    h.world.failing = true;
    h.ctx.openLocker("ws-a", "people");
    await drain();
    await drain();
    expect(peopleHtml(h)).toContain("readTeamPeople()");
    expect(peopleHtml(h)).not.toContain("Loading");
    h.world.failing = false;
    await h.ctx.readTeamPeople();
    expect(peopleHtml(h)).toContain("Bo");
  });

  it("somebody who is not an admin gets a new list of people after a change to their own lockers", async () => {
    const roster = { "GET /team/roster": () => ({ body: { ok: true, admin: false, you: "u2", teams: [], members: people.map((p) => ({ userId: p, name: p, role: "member" })) } }) };
    let people = ["u2", "Cy"];
    const h = await open({ admin: false, teams: [team("ws-a", "Company", "member", { root: true }), { ...DESIGN(), people: [person("u2", "Bo", "owner")] }, team("ws-c", "IT", "member")], routes: { ...roster, "POST /team/workspaces/members": { body: { ok: true, added: true } }, "POST /team/workspaces/members/remove": () => { h.world.teams.pop(); people = ["u2"]; return { body: { ok: true } }; } } });
    h.ctx.openTeamPane("ws-b", "people");
    people = ["u2", "Cy", "Newcomer"];
    el(h, "team-one-email").value = "new@x.test";
    await h.ctx.submitTeamPerson();
    expect(el(h, "team-member-view").innerHTML).toContain("Newcomer");
    h.ctx.openTeamPane("ws-c");
    h.ctx.leaveTeam();
    await h.ctx.runConfirmAction();
    await drain();
    expect(el(h, "team-member-view").innerHTML).not.toContain("Newcomer");
  });

  it("the memories are read again when what they may do in a team has changed", async () => {
    const h = await open({ admin: false, teams: [team("ws-a", "Company", "member", { root: true }), team("ws-b", "Design Team", "member")], routes: { "GET /list": { body: [{ id: "m1", content: "x", tags: "[]" }] } } });
    await h.ctx.loadRecent();
    const lists = () => h.calls.filter((c: any) => c.path === "/list").length;
    const before = lists();
    await h.ctx.loadTeams();
    await drain();
    expect(lists()).toBe(before);
    h.world.teams[1].mode = "restricted";
    await h.ctx.loadTeams();
    await drain();
    expect(lists()).toBe(before + 1);
    h.world.teams[1].role = "contributor";
    await h.ctx.loadTeams();
    await drain();
    expect(lists()).toBe(before + 2);
  });

  it("every visit to the section reads the lockers again, with their people once somebody who runs one has opened it", async () => {
    const h = boot();
    await h.ctx.loadTeamName();
    await h.ctx.loadTeam();
    await h.ctx.openSettings("teams");
    await drain();
    expect(h.world.reads).not.toContain("people=1");
    h.ctx.openTeamPane("ws-a", "people");
    await drain();
    await drain();
    expect(h.world.reads.filter((q) => q === "people=1")).toHaveLength(1);
    h.world.teams[0].people!.push(person("u3", "Cy"));
    await h.ctx.showSettingsSection("general");
    await h.ctx.showSettingsSection("teams");
    await drain();
    expect(where(h)).toBe("list");
    h.ctx.openTeamPane("ws-a", "people");
    expect(peopleHtml(h)).toContain("Cy");
  });

  it("an older read that answers last is not mistaken for a failed one", async () => {
    const h = await open({ routes: { "POST /team/workspaces/mode": { body: { ok: true } } } });
    h.ctx.openTeamPane("ws-b");
    const real = h.ctx.fetch;
    const waiting: (() => void)[] = [];
    h.ctx.fetch = (url: string, init: any) => (url.includes("/team/workspaces?") ? new Promise((done) => waiting.push(() => done(real(url, init)))) : real(url, init));
    const change = h.ctx.setTeamShareMode({ value: "restricted", disabled: false });
    await drain();
    const newer = h.ctx.loadTeams();
    waiting[1]();
    await newer;
    waiting[0]();
    await change;
    expect(h.toastHtml()).toContain("Who can add memories is updated");
    expect(h.toastHtml()).not.toContain("out of date");
  });

  it("the team on screen goes away: it says so and shows the list", async () => {
    const h = await open();
    h.world.teams.push(team("ws-c", "IT", "owner", { people: [] }));
    await h.ctx.loadTeams();
    h.ctx.openTeamPane("ws-c");
    h.world.teams.pop();
    await h.ctx.loadTeams();
    expect(h.toastHtml()).toContain("You are no longer in this locker, so it is no longer selected: IT");
    expect(where(h)).toBe("list");
  });

  it("a read that fails keeps the teams and says the screen may be out of date", async () => {
    const h = await open({ routes: { "POST /team/workspaces/mode": { body: { ok: true } } } });
    h.ctx.openTeamPane("ws-b");
    h.world.failing = true;
    await h.ctx.setTeamShareMode({ value: "restricted", disabled: false });
    expect(h.toastHtml()).toContain("may be out of date");
    expect(where(h)).toBe("Design Team: main");
    expect(peopleHtml(h)).toContain("Bo");
  });

  it("so does one for a solo owner, and for the owner of one team", async () => {
    const solo = await open({ teamMode: false });
    const one = await open({ admin: false, teams: [{ ...DESIGN(), people: [person("u2", "Bo", "owner")] }] });
    for (const h of [solo, one]) {
      h.ctx.openTeamPane("ws-b");
      h.world.failing = true;
      await h.ctx.loadTeams();
      expect(where(h)).toBe("Design Team: main");
      expect(seen(h, "team-one-settings")).toBe(true);
    }
  });

  it("a name being typed survives the team list being read again", async () => {
    const h = await open();
    h.ctx.openTeamPane("ws-b");
    el(h, "team-one-name").value = "Half a na";
    await h.ctx.loadTeams();
    expect(el(h, "team-one-name").value).toBe("Half a na");
    h.ctx.openTeamPane("ws-a");
    expect(el(h, "team-one-name").value).toBe("Company");
  });
});

describe("keyboard, phone and names", () => {
  /** The harness counts focus() calls; this makes them move the focus, as a browser would. */
  function withFocus(h: any) {
    for (const node of h.els.values()) node.focus = () => { if (node.style.display !== "none") h.ctx.document.activeElement = node; };
    return () => h.ctx.document.activeElement?.id;
  }

  it("a locker opens in place of the list, and each step back ends where it started", async () => {
    const h = await open();
    const at = withFocus(h);
    // The harness does not parse what is drawn, so the lines need their elements.
    for (const id of ["locker-open-ws-b", "team-line-people"]) h.els.set(id, { id, style: {}, focus: () => { h.ctx.document.activeElement = { id }; } });
    h.ctx.openTeamPane("ws-b");
    expect([where(h), at()]).toEqual(["Design Team: main", "team-one-title"]);
    h.ctx.openTeamPane("ws-b", "people");
    expect([where(h), at(), el(h, "team-back-name").textContent]).toEqual(["Design Team: people", "team-one-people-title", "Design Team"]);
    h.ctx.closeTeamPane();
    expect([where(h), at(), el(h, "team-back-name").textContent]).toEqual(["Design Team: main", "team-line-people", "Lockers"]);
    h.ctx.closeTeamPane();
    expect([where(h), at()]).toEqual(["list", "locker-open-ws-b"]);
  });

  it("focus goes to the name field of a new team, and to the team once it exists", async () => {
    const h = await open({ routes: { "POST /team/workspaces": (c: any) => { h.world.teams.push(team("ws-n", c.body.name, "owner", { people: [] })); return { status: 201, body: { ok: true, team: { id: "ws-n", name: c.body.name } } }; } } });
    const at = withFocus(h);
    h.ctx.openTeamPane("create");
    expect(at()).toBe("team-create-name");
    el(h, "team-create-name").value = "Studio";
    await h.ctx.submitNewTeam();
    expect(at()).toBe("team-one-title");
  });

  it("focus goes to the team when the row it was on has gone", async () => {
    const h = await open({ routes: { "POST /team/workspaces/members/remove": { body: { ok: true } } } });
    h.ctx.openTeamPane("ws-b", "people");
    const at = withFocus(h);
    const button: any = { id: "team-off-u2", focus: () => { h.ctx.document.activeElement = button; } };
    button.focus();
    h.ctx.removeFromTeam("u2");
    await h.ctx.runConfirmAction();
    await drain();
    expect(at()).toBe("team-one-people-title");
  });

  it("names and addresses with HTML in them are text everywhere", async () => {
    const evil = "<img src=x onerror=1>";
    const h = await open({
      teams: [COMPANY(), { ...DESIGN(), name: evil, people: [person("u1", "Ada", "owner", true), person("u2", evil)] }],
      accounts: [...ACCOUNTS, account("u9", evil, { email: evil })],
    });
    h.ctx.openTeamPane("ws-b");
    for (const id of ["settings-lockers-teams", "team-one-people", "team-one-person"]) {
      expect(el(h, id).innerHTML, id).toContain("&lt;img");
      expect(el(h, id).innerHTML, id).not.toContain("<img");
    }
    expect(el(h, "team-one-title").textContent).toBe(evil);
  });

  it("a name with an apostrophe reads as written, also to a screen reader", async () => {
    const h = await open({ teams: [COMPANY(), { ...DESIGN(), people: [person("u2", "Pat O'Neil & Co")] }] });
    h.ctx.openTeamPane("ws-b");
    expect(peopleHtml(h)).toContain('aria-label="Role of Pat O&#39;Neil &amp; Co"');
    expect(peopleHtml(h)).not.toContain("\\'");
  });

  it("two teams with the same name are told apart", async () => {
    const h = await open({ teams: [team("ws-a", "Company", "owner"), { ...DESIGN(), name: "Company" }] });
    h.ctx.openTeamPane("ws-a");
    expect(el(h, "team-one-title").textContent).toBe("Company (3 people)");
  });

  it("speaks Italian", async () => {
    const h = await open({ locale: "it" });
    expect(listed(h)).toEqual(["Il mio Locker", "Locker aziendale", "Locker dei team", "Design Team"]);
    h.ctx.openTeamPane("ws-b");
    expect(el(h, "team-one-mode").innerHTML).toContain("Solo i collaboratori");
    expect(el(h, "team-one-roles").innerHTML).toContain("Revisore");
    h.ctx.removeFromTeam("u2");
    expect(el(h, "confirm-title").textContent).toBe("Togliere Bo da Design Team?");
  });
});
