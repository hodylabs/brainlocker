/**
 * Settings, Lockers, and the rest of the page following it. The whole
 * dashboard runs, because the claims span modules: a switch in Settings,
 * GET /health, and the controls that come and go with it.
 *
 * The Worker here keeps the two switches and answers as docs/dashboard-architecture.md
 * says it does, so the page is only ever told one truth.
 */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";
import { lockersBody, type StubTeam } from "./_lockers-stub";

const ACME: StubTeam = { id: "ws-company", name: "Acme", memberCount: 23, root: true };
const EVIL: StubTeam = { id: "ws-evil", name: `<img src=x onerror=alert(1)> "Ops"`, memberCount: 4 };
const DESIGN: StubTeam = { id: "ws-design", name: "Design", memberCount: 6 };
/** Everything that exists only while there is another locker to name. */
const NAMING = ["home-layer-wrap", "layer-filter-wrap", "recall-layer-wrap"];

type World = { off: ("teams" | "company")[]; teams: StubTeam[]; words: "work" | "family"; goesTo: string; people: number; canChange: boolean; /** What GET /team/me says of an admin: the owner may change who it is used by. */ owner?: boolean; inside: object; answer?: (r: Sent) => Reply | undefined; /** Signed in with a cookie: the page holds no token. */ session?: boolean; /** GET /family. */ family?: Reply | Promise<Reply> };

async function page(over: Partial<World> = {}, locale?: "en" | "it") {
  const w: World = { off: [], teams: [ACME, DESIGN], words: "work", goesTo: "personal", people: 3, canChange: true, inside: { lockers: [], memories: 42, waiting: 0, integrations: [], defaults: 0 }, ...over };
  const state = () => ({ body: lockersBody(w.teams, w) });
  const people = () => Array.from({ length: w.people }, (_, i) => ({ userId: `u${i}`, name: `Person ${i}`, email: `p${i}@example.com`, role: i ? "member" : "admin", suspended: false, privateEntries: 0 }));
  const d = await bootDashboard({
    locale, stored: w.session ? {} : { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      const given = w.answer?.(r);
      if (given) return given;
      if (w.session && r.path === "/sign-in/options") return { body: { oidc: true } };
      if (w.session && r.path === "/team/me") return { body: { ok: true, profile: { userId: "u0", name: "Person 0", role: "admin" } } };
      if (w.owner !== undefined && r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (w.owner !== undefined && r.path === "/team/me") return { body: { ok: true, profile: { userId: "u0", name: "Person 0", role: "admin", settingsOwner: w.owner } } };
      if (r.path === "/health") return { body: { ok: true, vectorize: { ok: true }, team: w.teams.some((t) => !w.off.includes(t.root ? "company" : "teams")) } };
      if (r.path === "/lockers") return state();
      if (r.path === "/lockers/closing") return { body: { ok: true, ...w.inside } };
      if (r.path === "/lockers/switch") {
        w.off = w.off.filter((x) => x !== r.body.which);
        if (!r.body.on) w.off.push(r.body.which);
        return state();
      }
      if (r.path === "/lockers/default") {
        w.goesTo = r.body.id;
        return state();
      }
      if (r.path === "/family") return w.family ?? { body: { ok: true } };
      if (r.path === "/config") {
        if (r.method === "PATCH" && r.body.LOCKER_WORDS) w.words = r.body.LOCKER_WORDS;
        return { body: { ok: true, config: {} } };
      }
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: w.teams, admin: w.canChange } };
      if (r.path === "/team/members") return w.canChange ? { body: { ok: true, members: people(), you: "u0" } } : { status: 403, body: { ok: false } };
      if (["/list", "/activity"].includes(r.path)) return { body: [] };
      return { body: { ok: true } };
    },
  });
  await settle();
  return Object.assign(d, { w });
}
type Page = Awaited<ReturnType<typeof page>>;

const rows = (d: Page) => `${d.el("settings-lockers").innerHTML}${d.el("settings-lockers-teams").innerHTML}` as string;
/** The list as it is drawn, and under it the switch on the company locker's own page, which `open` opens. */
const drawn = (d: Page) => `${rows(d)}${d.el("team-one-switch").innerHTML}`;
const open = async (d: Page) => { d.ctx.openSettings("teams"); await settle(); d.ctx.openTeamPane("company"); await settle(); return drawn(d); };
const flip = async (d: Page, which: string, on: boolean) => { const done = d.ctx.switchLocker(which, on); await settle(); return done; };
const switches = (d: Page) => d.sent.filter((r) => r.path === "/lockers/switch").map((r) => r.body);
const checked = (html: string, which: string) => / checked/.test(new RegExp(`<input[^>]*id="locker-switch-${which}"[^>]*>`).exec(html)![0]);
const asking = (d: Page) => d.el("confirm-dialog").classList.contains("open");
const naming = (d: Page) => NAMING.map((id) => d.el(id).style.display !== "none");
const status = (d: Page) => d.el("settings-locker-status").textContent;

describe("Settings, Lockers", () => {
  it("lists My Locker, the team lockers under their switch, and the company locker, each with its people", async () => {
    const d = await page();
    const html = await open(d);
    const at = ["My Locker", "Always on.", "Company Locker", "23 people", "Team Lockers", "Design", "6 people", "New Team Locker"].map((x) => rows(d).indexOf(x));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect([checked(html, "teams"), checked(html, "company")]).toEqual([true, true]);
    for (const id of ["ws-design", "ws-company"]) expect(rows(d)).toContain(`data-onclick="openTeamPane('${id}')"`);
    // One switch in the list, for all Team Lockers. The company's is on its page.
    expect(rows(d).match(/type="checkbox"/g)).toHaveLength(1);
    expect(html).toContain('id="locker-switch-company" aria-label="Company Locker"');
  });

  it("somebody alone sees only My Locker, both switches off, and nothing about lockers anywhere else", async () => {
    const d = await page({ off: ["teams", "company"], people: 1, teams: [{ ...ACME, memberCount: 1 }] });
    const html = await open(d);
    expect([checked(html, "teams"), checked(html, "company")]).toEqual([false, false]);
    expect(html).toContain("For everyone you add");
    // Offered all the same: it asks about turning Team Lockers on first.
    expect(html).toContain(`id="locker-new"`);
    expect(naming(d)).toEqual([false, false, false]);
  });

  it("writes a name with HTML in it as text", async () => {
    const d = await page({ teams: [ACME, EVIL], goesTo: "ws-evil" });
    const html = await open(d);
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt; &quot;Ops&quot;");
    expect(d.el("settings-locker-default").innerHTML).not.toContain("<img");
    expect(d.el("home-layer").innerHTML).not.toContain("<img");
  });

  it("a member sees the lockers, cannot press a switch, and is told who can", async () => {
    const d = await page({ canChange: false });
    const html = await open(d);
    for (const which of ["teams", "company"]) expect(html).toMatch(new RegExp(`id="locker-switch-${which}"[^>]* disabled`));
    expect(html).not.toContain('id="locker-new"');
    expect(d.el("settings-lockers-admin").hidden).toBe(false);
    expect(d.el("settings-locker-words-row").hidden).toBe(true);
    expect(d.el("settings-locker-choices").hidden).toBe(false);
  });

  it("says it could not read the lockers, draws no switch, and offers to ask again", async () => {
    const d = await page({ answer: (r) => (r.path === "/lockers" ? { status: 500, body: { ok: false } } : undefined) });
    await open(d);
    expect(rows(d)).toBe("");
    expect(d.el("settings-lockers-failed").hidden).toBe(false);
    expect(d.el("settings-locker-choices").hidden).toBe(true);
    expect(HTML).toMatch(/id="settings-lockers-failed" role="alert"[\s\S]{0,300}data-onclick="loadTeams\(\)"/);
    d.w.answer = undefined;
    await d.ctx.loadTeams();
    expect(d.el("settings-lockers-failed").hidden).toBe(true);
    expect(d.el("settings-lockers").innerHTML).toContain("Company Locker");
  });

  it("announces what a change did, politely", () => {
    expect(HTML).toMatch(/id="settings-locker-status" role="status"/);
  });

  it("speaks Italian", async () => {
    const html = await open(await page({}, "it"));
    for (const part of ["Il mio Locker", "Locker aziendale"]) expect(html).toContain(part);
    expect(html).not.toMatch(/My Locker|Company Locker|Team Lockers/);
  });
});

describe("opening one", () => {
  it("needs no question, and everything that names a locker appears without a reload", async () => {
    const d = await page({ off: ["teams", "company"] });
    await open(d);
    expect(naming(d)).toEqual([false, false, false]);
    expect(await flip(d, "company", true)).toBe(true);
    expect(asking(d)).toBe(false);
    expect(switches(d)).toEqual([{ which: "company", on: true }]);
    expect(d.run("TEAM_MODE")).toBe(true);
    expect(naming(d)).toEqual([true, true, true]);
    expect(d.el("home-layer").innerHTML).toContain("Company Locker (all 23 people)");
    expect(status(d)).toBe("On now: Company Locker.");
    expect(d.reloads).toEqual([]);
  });

  it("the switches and the rest of the page agree in every state", async () => {
    for (const off of [[], ["teams"], ["company"], ["teams", "company"]] as World["off"][]) {
      const d = await page({ off });
      const html = await open(d);
      const on = { teams: !off.includes("teams"), company: !off.includes("company") };
      expect([checked(html, "teams"), checked(html, "company")]).toEqual([on.teams, on.company]);
      expect(naming(d)).toEqual(Array(3).fill(on.teams || on.company));
      for (const menu of ["home-layer", "layer-filter-recent", "recall-layer", "graph-layer"]) {
        const said = on.teams || on.company ? d.el(menu).innerHTML : "";
        expect([menu, said.includes("Design"), said.includes("Company Locker")]).toEqual([menu, on.teams, on.company]);
      }
    }
  });
});

describe("closing one", () => {
  const inside = { lockers: [{ id: "ws-design", name: "Design <b>", people: 6, memories: 40 }], memories: 42, waiting: 2, integrations: ["GitHub", "Notion"], defaults: 1 };

  it("first says what is inside, and sends nothing until they agree", async () => {
    const d = await page({ inside });
    await open(d);
    const done = d.ctx.switchLocker("teams", false);
    await settle();
    expect(d.sent.filter((r) => r.path === "/lockers/closing").map((r) => r.url)).toEqual([`${ORIGIN}/lockers/closing?which=teams`]);
    expect(d.el("confirm-title").textContent).toBe("Turn off Team Lockers?");
    expect(d.el("confirm-body").textContent.split("\n")).toEqual([
      "42 memories are inside and are kept.",
      "Design <b>: 40 memories, 6 people",
      "2 memories are in lockers you are not in.",
      "",
      "While it is off nobody can see or search what is inside, and nothing new goes in.",
      "Script keys and backup tokens for it stop working until it is on again.",
      "These apps save there and will pause: GitHub, Notion.",
      "2 memories wait for approval and will keep waiting.",
      "For 1 person new memories go there. They will go to My Locker instead.",
      "",
      "Turn it on again to open it as it was.",
    ]);
    expect(switches(d)).toEqual([]);
    await d.confirm();
    expect(await done).toBe(true);
    expect(switches(d)).toEqual([{ which: "teams", on: false }]);
    expect(checked(drawn(d), "teams")).toBe(false);
    expect(status(d)).toBe("Off now: Team Lockers. 42 memories are kept inside, and nothing new goes in. Turn it on again to open it.");
    expect(d.el("home-layer").innerHTML).not.toContain("Design");
  });

  it("walked away from, changes nothing: the switch goes back on and can be pressed again", async () => {
    const d = await page();
    await open(d);
    const done = d.ctx.switchLocker("company", false);
    await settle();
    d.ctx.closeConfirm();
    expect(await done).toBe(false);
    expect(switches(d)).toEqual([]);
    const html = drawn(d);
    expect(checked(html, "company")).toBe(true);
    expect(html).not.toMatch(/id="locker-switch-company"[^>]* disabled/);
    expect(d.el("locker-switch-company").focused).toBeGreaterThan(0);
  });

  it("does not close, or even ask, when what is inside cannot be read", async () => {
    const d = await page({ answer: (r) => (r.path === "/lockers/closing" ? { status: 500, body: { ok: false } } : undefined) });
    await open(d);
    expect(await flip(d, "company", false)).toBe(false);
    expect(asking(d)).toBe(false);
    expect(switches(d)).toEqual([]);
    expect(d.toasts.at(-1)!.message).toBe("Could not check what is inside, so it stays on: Company Locker. Try again in a moment.");
    expect(checked(drawn(d), "company")).toBe(true);
  });

  it("a refusal shows the server's words, and the switch stays where the server has it", async () => {
    const d = await page({ answer: (r) => (r.path === "/lockers/switch" ? { status: 403, body: { ok: false, error: "Only an admin can do that" } } : undefined) });
    await open(d);
    const done = d.ctx.switchLocker("company", false);
    await settle();
    await d.confirm();
    expect(await done).toBe(false);
    expect(d.toasts.at(-1)!.message).toBe("Only an admin can do that");
    expect(checked(drawn(d), "company")).toBe(true);
    expect(status(d)).toBe("");
    expect(asking(d)).toBe(false);
  });

  it("two presses ask one question", async () => {
    const d = await page();
    await open(d);
    void d.ctx.switchLocker("company", false);
    expect(await d.ctx.switchLocker("teams", false)).toBe(false);
    await settle();
    expect(d.sent.filter((r) => r.path === "/lockers/closing")).toHaveLength(1);
  });
});

describe("signed in with a cookie, with no token on the page", () => {
  it("reads the lockers, asks what is inside, switches, saves the default and saves a note, all as that session", async () => {
    const d = await page({ session: true });
    expect(await open(d)).toContain("Company Locker");
    const done = d.ctx.switchLocker("company", false);
    await settle();
    await d.confirm();
    expect(await done).toBe(true);
    const menu = d.el("settings-locker-default");
    menu.value = "team:ws-design";
    await d.ctx.setDefaultLocker(menu);
    d.el("home-field").value = "Remember the oven";
    d.ctx.lockHomeMode("remember");
    await d.ctx.submitHome();
    const mine = d.sent.filter((r) => /^\/(lockers|capture)/.test(r.path));
    expect([...new Set(mine.map((r) => r.path))].sort()).toEqual(["/capture", "/lockers", "/lockers/closing", "/lockers/default", "/lockers/switch"]);
    for (const r of mine) expect([r.path, r.headers.get("Authorization"), r.headers.get("X-SB-Session")]).toEqual([r.path, null, "1"]);
    expect(d.sent.find((r) => r.path === "/capture")!.body).toMatchObject({ workspace: "company", team: "ws-design" });
  });
});

describe("a list of memories that was refused", () => {
  it("says it could not load, and the lockers are still drawn", async () => {
    const d = await page({ answer: (r) => (r.path === "/list" ? { status: 500, body: { ok: false, error: "no" } } : undefined) });
    await d.ctx.loadRecent();
    expect(d.el("recent-list").innerHTML).toContain("ti-wifi-off");
    expect(d.run("Array.isArray(allEntries) && Array.isArray(renderedEntries)")).toBe(true);
    expect(await open(d)).toContain("Company Locker");
  });
});

describe("the other two choices", () => {
  it("New memories go to: offers the open lockers with who can see each, and the composer follows", async () => {
    const d = await page();
    await open(d);
    const menu = d.el("settings-locker-default");
    expect([...menu.innerHTML.matchAll(/>([^<]+)</g)].map((m: any) => m[1])).toEqual(["My Locker", "Company Locker (all 23 people)", "Design (6 people)"]);
    menu.value = "team:ws-design";
    await d.ctx.setDefaultLocker(menu);
    await settle();
    expect(d.sent.filter((r) => r.path === "/lockers/default").map((r) => r.body)).toEqual([{ id: "ws-design" }]);
    expect(d.el("home-layer").value).toBe("team:ws-design");
    expect(status(d)).toBe("Your new memories now go to Design.");
    menu.value = "personal";
    await d.ctx.setDefaultLocker(menu);
    expect(d.sent.filter((r) => r.path === "/lockers/default").at(-1)!.body).toEqual({ id: "personal" });
    expect(menu.focused).toBe(2);
  });

  it("a refused default goes back to the stored one, with the server's words", async () => {
    const d = await page({ answer: (r) => (r.path === "/lockers/default" ? { status: 409, body: { ok: false, code: "locker_closed", error: "Design is closed." } } : undefined) });
    await open(d);
    const menu = d.el("settings-locker-default");
    menu.value = "team:ws-design";
    await d.ctx.setDefaultLocker(menu);
    expect(menu.value).toBe("personal");
    expect(menu.disabled).toBe(false);
    expect(d.toasts.at(-1)!.message).toBe("Design is closed.");
  });

  it("an admin who is not the owner reads who it is used by, and that only the owner can change it", async () => {
    const d = await page({ owner: false, words: "family" });
    await open(d);
    expect(d.el("settings-locker-words-row").hidden).toBe(false);
    expect(d.el("settings-locker-words-wrap").hidden).toBe(true);
    expect([d.el("settings-locker-words-value").hidden, d.el("settings-locker-words-value").textContent]).toEqual([false, "A family"]);
    expect([d.el("settings-locker-words-owner").hidden, d.el("settings-locker-words-owner").textContent]).toEqual([false, "Only the owner can change this."]);
    expect(d.el("settings-locker-words-ends").hidden).toBe(true);
  });

  it("used by a family or a company: one setting of the owner's, and every name on the page changes", async () => {
    const d = await page({ owner: true });
    await open(d);
    expect(["-wrap", "-value", "-owner"].map((part) => d.el(`settings-locker-words${part}`).hidden)).toEqual([false, true, true]);
    // What a company ends is said to the owner of a family, and to nobody else.
    expect(d.el("settings-locker-words-ends").hidden).toBe(true);
    const menu = d.el("settings-locker-words");
    menu.value = "family";
    await d.ctx.setLockerWords(menu);
    await settle();
    expect(d.sent.filter((r) => r.method === "PATCH").map((r) => r.body)).toEqual([{ LOCKER_WORDS: "family" }]);
    const html = drawn(d);
    for (const part of ["Shared Lockers", "Family Locker", "New Shared Locker"]) expect(html).toContain(part);
    expect(html).not.toMatch(/Team Locker|Company Locker/);
    expect(d.el("home-layer").innerHTML).toContain("Family Locker (all 23 people)");
    expect(d.el("layer-filter-recent").innerHTML).toContain(">Family Locker<");
    expect(status(d)).toBe("Names changed.");
    expect(d.el("settings-locker-words-ends").hidden).toBe(false);
  });

  describe("a company instead of a family", () => {
    const people = (...kinds: (string | null)[]): Reply => ({ body: { ok: true, people: kinds.map((kind) => ({ kind })) } });
    const patches = (d: Page) => d.sent.filter((r) => r.method === "PATCH").map((r) => r.body);
    const choose = async (family: Reply) => {
      const d = await page({ owner: true, words: "family", family });
      await open(d);
      const menu = d.el("settings-locker-words");
      menu.value = "work";
      await d.ctx.setLockerWords(menu);
      await settle();
      return { d, menu };
    };

    it.each([["a parent", people(null, "parent")], ["a child, or who is asked to be one", people("child")], ["nobody knows, with a token", { status: 403, body: { ok: false, code: "sign_in_first" } }]] as [string, Reply][])("asks first: %s", async (_, family) => {
      const { d, menu } = await choose(family);
      expect([asking(d), menu.value, menu.disabled, patches(d)]).toEqual([true, "family", false, []]);
      expect(d.el("confirm-body").textContent).toBe("Family Controls ends at once. Nobody is a parent or a child any more, and parents can no longer open a child’s My Locker. If you go back to a family, you say again who is who, and a child who has an account is asked again.");
      d.ctx.closeConfirm();
      expect([menu.value, patches(d), menu.focused > 0]).toEqual(["family", [], true]);
      menu.value = "work";
      await d.ctx.setLockerWords(menu);
      await d.ctx.runConfirmAction();
      await settle();
      expect([asking(d), menu.value, patches(d)]).toEqual([false, "work", [{ LOCKER_WORDS: "work" }]]);
    });

    it("does not ask while nobody is marked", async () => {
      const { d, menu } = await choose(people(null, null));
      expect([asking(d), menu.value, patches(d)]).toEqual([false, "work", [{ LOCKER_WORDS: "work" }]]);
    });

    it("saves what was chosen, also when the menu was drawn again before the answer", async () => {
      let answer = (_: Reply) => {};
      const d = await page({ owner: true, words: "family", family: new Promise<Reply>((r) => { answer = r; }) });
      await open(d);
      const menu = d.el("settings-locker-words");
      menu.value = "work";
      const waits = d.ctx.setLockerWords(menu);
      d.ctx.renderLockerSettings();
      expect(menu.value).toBe("family");
      answer(people(null, null));
      await waits;
      expect(patches(d)).toEqual([{ LOCKER_WORDS: "work" }]);
    });

    it.each([["another page of Lockers", "openTeamPane"], ["another section", "showSettingsSection"]])("is not asked over %s, and the menu says what is saved", async (_name, go) => {
      let answer = (_: Reply) => {};
      const d = await page({ owner: true, words: "family", family: new Promise<Reply>((r) => { answer = r; }) });
      await open(d);
      const menu = d.el("settings-locker-words");
      menu.value = "work";
      const waits = d.ctx.setLockerWords(menu);
      d.ctx[go](go === "openTeamPane" ? "ws-design" : "general");
      answer(people("child"));
      await waits;
      expect([asking(d), patches(d), menu.value, menu.disabled]).toEqual([false, [], "family", false]);
    });

    it("somebody else who is here by the time of the answer is not asked", async () => {
      let answer = (_: Reply) => {};
      const d = await page({ owner: true, words: "family", family: new Promise<Reply>((r) => { answer = r; }) });
      await open(d);
      const menu = d.el("settings-locker-words");
      menu.value = "work";
      const waits = d.ctx.setLockerWords(menu);
      d.ctx.forgetOrganization();
      answer(people("child"));
      await waits;
      expect([asking(d), patches(d)]).toEqual([false, []]);
    });
  });
});

describe("several shared lockers and nothing chosen", () => {
  const saves = (d: Page) => d.sent.filter((r) => r.path === "/capture").map((r) => [r.body.workspace, r.body.team]);

  it("asks instead of guessing: nothing is preselected, sending explains, and one press saves there", async () => {
    const d = await page({ goesTo: "" });
    expect(d.el("home-layer").value).toBe("");
    expect(d.el("home-layer").innerHTML).toContain('<option value="">Choose a locker</option>');
    expect(d.el("home-layer-hint").textContent).toBe("Choose which locker to save to.");
    d.el("home-field").value = "Remember the oven";
    d.ctx.lockHomeMode("remember");
    await d.ctx.submitHome();
    expect(saves(d)).toEqual([]);
    expect(d.el("home-field").value).toBe("Remember the oven");
    const [why, offers] = d.el("home-more").children;
    expect(why.textContent).toBe("Choose which locker to save to.");
    expect(offers.children.map((b: any) => b.textContent)).toEqual(["Save to My Locker", "Save to Company Locker", "Save to Design"]);
    await offers.children[2].onclick();
    expect(saves(d)).toEqual([["company", "ws-design"]]);
  });

  it("Settings says what that means, and choosing one ends it", async () => {
    const d = await page({ goesTo: "" });
    await open(d);
    const menu = d.el("settings-locker-default");
    expect(menu.value).toBe("");
    expect(d.el("settings-locker-default-note").textContent).toContain("saving here asks each time");
    menu.value = "team:ws-design";
    await d.ctx.setDefaultLocker(menu);
    expect(menu.innerHTML).not.toContain("Choose a locker");
    expect(d.el("home-layer").value).toBe("team:ws-design");
  });

  it("a new project is asked about too", async () => {
    const d = await page({ goesTo: "" });
    d.ctx.renderProjectLocker();
    d.el("project-name").value = "Kitchen";
    await d.ctx.submitProject();
    expect(d.sent.filter((r) => r.path === "/projects" && r.method === "POST")).toEqual([]);
    expect(d.el("project-create-error").textContent).toBe("Choose which locker to save to.");
  });
});

describe("a default that turned out to be closed", () => {
  it("says the note went to My Locker instead, in the message and on the receipt", async () => {
    const d = await page({ off: ["teams", "company"], answer: (r) => (r.path === "/capture" ? { body: { ok: true, id: "e1", action: "stored", tags: [], fell_back_from: { id: "ws-design", name: "Design" } } } : undefined) });
    d.el("home-field").value = "Remember the oven";
    d.ctx.lockHomeMode("remember");
    await d.ctx.submitHome();
    const said = "Design is off, so this went to My Locker.";
    expect(d.toasts.at(-1)!.message).toBe(said);
    expect(d.el("home-more").children[0].innerHTML).toContain(said);
  });
});

describe("the People screen", () => {
  const shown = (d: Page) => d.el("team-locker-off").style.display !== "none";

  it("a second person opens nothing: it says so and offers to, and the notice goes once it is on", async () => {
    const d = await page({ off: ["teams", "company"], people: 2 });
    d.ctx.switchTab("team");
    await settle();
    expect(shown(d)).toBe(true);
    expect(d.el("team-locker-off-title").textContent).toBe("Company Locker: off");
    expect(d.el("team-locker-off-text").textContent).toContain("Nobody here shares anything yet.");
    expect(d.el("team-locker-off-open").textContent).toBe("Turn on: Company Locker");
    await d.ctx.openCompanyLocker();
    await settle();
    expect(switches(d)).toEqual([{ which: "company", on: true }]);
    expect(shown(d)).toBe(false);
    expect(d.el("team-page-title").focused).toBeGreaterThan(0);
    expect(d.toasts.at(-1)!.message).toBe("On now: Company Locker.");
  });

  it("keeps the record of what people did while every shared locker is off, and names what was switched", async () => {
    const d = await page({ off: ["teams", "company"], people: 2, answer: (r) => (r.path === "/team/activity" ? { body: { ok: true, events: [{ kind: "admin", event: "lockers_closed", actor: "Ada", at: 1, detail: { which: "teams" } }] } } : undefined) });
    await d.ctx.openSettings("activity");
    await settle();
    await settle();
    expect(d.el("team-activity").style.display).toBe("");
    expect(d.el("activity-list").innerHTML).toContain("Ada · Turned off lockers · Team Lockers");
  });

  it("is quiet for somebody alone, while it is on, and while nothing could be read", async () => {
    for (const over of [{ off: ["teams", "company"], people: 1 }, { off: [] }, { answer: (r: Sent) => (r.path === "/lockers" ? { status: 500, body: {} } : undefined) }] as Partial<World>[]) {
      const d = await page(over);
      d.ctx.switchTab("team");
      await settle();
      expect(shown(d)).toBe(false);
    }
  });
});

describe("a new team locker", () => {
  it("while they are off, asks to turn them on first, and only then shows the form", async () => {
    const d = await page({ off: ["teams"] });
    d.ctx.startNewLocker();
    expect(d.el("confirm-title").textContent).toBe("Team Lockers: off");
    expect(d.el("confirm-accept-btn").textContent).toBe("Turn on");
    expect(d.run("teamPicked")).not.toBe("create");
    await d.confirm();
    expect(switches(d)).toEqual([{ which: "teams", on: true }]);
    expect(d.run("teamPicked")).toBe("create");
    expect(asking(d)).toBe(false);
  });

  it("someone who may not turn them on is told whom to ask", async () => {
    const d = await page({ off: ["teams"], canChange: false });
    d.ctx.startNewLocker();
    expect(asking(d)).toBe(false);
    expect(d.toasts.at(-1)!.message).toBe("Off: Team Lockers. Ask an admin to turn them on.");
  });

  it("a 409 that still comes shows the server's words, and a created one asks for the lockers again", async () => {
    let refuse = true;
    const d = await page({ answer: (r) => (r.path === "/team/workspaces" && r.method === "POST" ? (refuse ? { status: 409, body: { ok: false, code: "lockers_off", error: "Team Lockers are off. Turn them on first." } } : { body: { ok: true, team: { id: "ws-new", name: "Sales" } } }) : undefined) });
    d.ctx.switchTab("team");
    await settle();
    d.ctx.startNewLocker();
    d.el("team-create-name").value = "Sales";
    await d.ctx.submitNewTeam();
    await settle();
    expect(d.el("team-create-error").textContent).toBe("Team Lockers are off. Turn them on first.");
    expect(d.el("team-create-name").value).toBe("Sales");
    refuse = false;
    const asked = d.sent.filter((r) => r.path === "/lockers").length;
    await d.ctx.submitNewTeam();
    await settle();
    expect(d.sent.filter((r) => r.path === "/lockers").length).toBeGreaterThan(asked);
  });
});

describe("an opened memory says which locker it is in", () => {
  const meta = (d: Page, entry: object) => { d.ctx.renderViewMeta({ id: "m1", source: "claude", ...entry }); return d.el("view-meta").innerHTML as string; };

  it("in the words of the list, with a hostile locker name escaped", async () => {
    const d = await page({ teams: [ACME, EVIL] });
    expect(meta(d, { workspace: "company", workspace_id: "ws-company", actor_name: "Ada L" })).toContain("Company Locker · Ada L");
    const evil = meta(d, { workspace: "company", workspace_id: "ws-evil", actor_name: "Ada L" });
    expect(evil).toContain("&lt;img");
    expect(evil).not.toContain("<img");
    expect(meta(d, { workspace: "personal" })).toContain("My Locker");
  });

  it("says nothing before the full memory is here, or when there is no other locker", async () => {
    const d = await page();
    expect(meta(d, {})).not.toContain("Locker");
    const alone = await page({ off: ["teams", "company"] });
    expect(meta(alone, { workspace: "personal" })).not.toContain("Locker");
  });
});

describe("the words", () => {
  /** Said about something that is not a locker. */
  const ALLOWED = /^..\.calendar\./;

  it("no text names a layer, an org, a personal or shared memory, or somebody's brain", async () => {
    const d = await page();
    const found: string[] = [];
    const walk = (node: any, path: string) => {
      if (node && typeof node === "object") for (const [k, v] of Object.entries(node)) walk(v, path ? `${path}.${k}` : k);
      else if (typeof node === "string" && !ALLOWED.test(path) && (WORDS.test(node) || (/^..\.settingsPage\./.test(path) && /\bteams?\b|\bpersonal[ei]?\b/i.test(node)))) found.push(`${path}: ${node}`);
    };
    const WORDS = /\b(your|this|the|shared|solo|team) brain\b(?! locker)|\bpersonal (memor|layer|workspace)|\bshared (memor|layer|with the team)|\blayers?\b(?!})|\borg(ani[sz]ation)?[ -](wide|default)|\b(tuo|questo) (brain|cervello)\b(?! locker)|\blivell[oi] (personal|condivis)|\bricord[oi] (personal|condivis)/i;
    walk(d.run("I18N_CATALOGS"), "");
    expect(found).toEqual([]);
  });
});
