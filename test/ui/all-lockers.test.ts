/** Settings, Lockers, "All shared lockers": the owner sees every shared locker, and can join one after a question. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { drain, setupProjects } from "./_projects-harness";

const SCRIPTS = [
  "public/utils.js", "public/js/i18n.js", "public/js/state.js", "public/js/toast.js", "public/js/coach.js",
  "public/js/confirm-sheet.js", "public/js/api.js", "public/js/teams.js", "public/js/ui-chat.js", "public/js/recall.js",
  "public/js/recent.js", "public/js/remember.js", "public/js/memory-crud.js", "public/js/patterns.js", "public/js/settings-panel.js", "public/js/settings-page.js", "public/js/lockers.js", "public/js/moves.js", "public/js/team.js", "public/js/people.js",
  "public/js/team-admin.js", "public/js/team-notices.js", "public/js/activity.js", "public/js/projects.js", "public/js/graph-canvas.js", "public/js/home.js",
  "public/js/nav.js",
];
const team = (id: string, name: string, over = {}) => ({ id, name, memberCount: 3, role: "owner", mode: "open", root: false, ...over });
const shared = (id: string, name: string, over = {}) => ({ id, name, root: false, people: 2, owners: ["Bo"], mine: false, closed: false, busy: "", ...over });
const ALL = () => [
  shared("ws-a", "Company", { root: true, people: 5, owners: ["Ada"], mine: true }),
  shared("ws-k", "Kitchen <b>\" x=\"1", { owners: ["Bo", "Cy"] }),
  shared("ws-o", "Old", { closed: true, owners: [], people: 1 }),
  shared("ws-m", "Merging", { busy: "merging" }),
  shared("ws-g", "Going", { busy: "deleting" }),
];

async function open(o: { owner?: boolean; all?: any; join?: any; teams?: any[]; locale?: "it" } = {}) {
  const world: any = { teams: o.teams ?? [team("ws-a", "Company", { root: true })], refreshed: 0 };
  const h: any = setupProjects({
    teamMode: true,
    lenient: true,
    scripts: SCRIPTS,
    extra: { autoResize() {}, refreshAll: async () => void world.refreshed++, renderFamilyAdd() {}, orgRead: async () => ({ ok: false, status: 404, data: {} }), orgRequest: async () => ({ ok: false, status: 404, data: {} }), holdList: () => "" },
    routes: {
      "GET /settings/secrets": { body: { ok: true, settings: [] } },
      "GET /team/me": { body: { profile: { settingsOwner: o.owner ?? true, defaultShare: "personal", orgDefault: "personal", effectiveDefault: "personal", defaultTeamId: "" } } },
      "GET /team/workspaces": () => ({ body: { ok: true, admin: true, teams: world.teams } }),
      "GET /team/members": { body: { ok: true, you: "u1", members: [] } },
      "GET /config": { body: { config: {} } },
      "GET /projects": { body: { projects: [] } },
      "GET /list": { body: [] },
      "GET /team/lockers/all": o.all ?? (() => ({ body: { ok: true, lockers: ALL() } })),
      "POST /team/lockers/join": o.join ?? (() => {
        world.teams = [...world.teams, team("ws-k", "Kitchen <b>\" x=\"1", { role: "member" })];
        return { body: { ok: true, joined: true } };
      }),
    },
  });
  if (o.locale) h.ctx.initI18n(o.locale);
  await h.ctx.loadTeamName();
  await h.ctx.loadTeam();
  await h.ctx.openSettings("teams");
  await drain();
  await drain();
  return Object.assign(h, { world });
}
const html = (h: any, id: string) => h.els.get(id)?.innerHTML ?? "";
const line = (h: any) => html(h, "settings-lockers-all");
const list = (h: any) => html(h, "all-lockers-list");
const asked = (h: any) => h.calls.filter((c: any) => c.path === "/team/lockers/all").length;
const joins = (h: any) => h.calls.filter((c: any) => c.path === "/team/lockers/join").map((c: any) => c.body);
const text = (h: any, id: string) => h.els.get(id).textContent;

describe("the line", () => {
  it("is there for the owner, with their number", async () => {
    const h = await open();
    expect(line(h)).toContain("All shared lockers");
    expect(line(h)).toContain('integration-category-summary">5<');
  });
  it("in a family it is not called like the Shared Lockers beside it", async () => {
    const h = await open();
    h.run("lockers.words = 'family'");
    h.run("if (!familyWords()) throw new Error('not a family')");
    h.ctx.renderLockerSettings();
    expect(line(h)).toContain("Family and Shared Lockers");
    h.ctx.openTeamPane("all");
    expect(text(h, "team-all-title")).toBe("Family and Shared Lockers");
  });
  it("an admin who is not the owner sees none, and nothing is asked", async () => {
    const h = await open({ owner: false });
    expect([line(h), asked(h)]).toEqual(["", 0]);
  });
  it("an older Worker, or one that fails, shows none", async () => {
    for (const status of [404, 500]) expect(line(await open({ all: { status, body: { ok: false } } }))).toBe("");
  });
  it("a read that fails later leaves what was read before", async () => {
    let status = 200;
    const h = await open({ all: () => ({ status, body: { ok: status === 200, lockers: ALL() } }) });
    status = 500;
    await h.ctx.loadAllLockers();
    expect(line(h)).toContain(">5<");
    status = 404;
    await h.ctx.loadAllLockers();
    expect(line(h)).toBe("");
  });
  it("with a sign-in token it leads to the hint to sign in", async () => {
    const h = await open({ all: { status: 403, body: { ok: false, code: "sign_in_first", error: "x" } } });
    expect(line(h)).toContain("All shared lockers");
    h.ctx.openTeamPane("all");
    expect(list(h)).toContain("Sign in with a passkey, Google or single sign-on first.");
    expect(list(h)).not.toContain("<button");
  });
  it("nothing of it stays for the next person, and a late answer is dropped", async () => {
    const h = await open();
    const late = h.ctx.loadAllLockers();
    h.ctx.forgetPeople();
    await late;
    expect(h.run("allLockers")).toBe(null);
  });
});

describe("the page", () => {
  it("says who runs each, opens the owner's own, and offers Join only where it can work", async () => {
    const h = await open();
    h.ctx.openTeamPane("all");
    expect(h.els.get("team-all-view").hidden).toBe(false);
    expect(list(h)).toContain("Kitchen &lt;b&gt;&quot; x=&quot;1<small>2 people · run by Bo, Cy</small>");
    expect(list(h)).toContain('aria-label="Join Kitchen &lt;b&gt;&quot; x=&quot;1"');
    expect(list(h)).toContain("nobody runs it");
    expect([...list(h).matchAll(/openFromAllLockers\('([^']*)'\)/g)].map((m) => m[1])).toEqual(["ws-a"]);
    expect([...list(h).matchAll(/askJoinLocker\((\d+)\)/g)].map((m) => m[1])).toEqual(["1"]);
    for (const why of [">off<", ">being merged<", ">being deleted<"]) expect(list(h).toLowerCase()).toContain(why);
  });
  it("has a search field from ten on, by name or by who runs it", async () => {
    const many = Array.from({ length: 10 }, (_, i) => shared(`ws-${i}`, `Locker ${i}`, { owners: [i === 7 ? "Greta" : "Bo"] }));
    const h = await open({ all: { body: { ok: true, lockers: many } } });
    h.ctx.openTeamPane("all");
    const field = h.els.get("all-lockers-find");
    expect(field.hidden).toBe(false);
    field.value = "greta";
    h.ctx.renderAllLockers();
    expect(list(h).match(/page-line--still/g)).toHaveLength(1);
    expect(list(h)).toContain("Locker 7");
  });
  it("a locker opened there leads back there, and then to Lockers", async () => {
    const h = await open();
    h.ctx.openTeamPane("all");
    h.ctx.openFromAllLockers("ws-a");
    expect([h.run("teamPicked"), text(h, "team-back-name")]).toEqual(["ws-a", "All shared lockers"]);
    h.ctx.closeTeamPane();
    expect([h.run("teamPicked"), text(h, "team-back-name")]).toEqual(["all", "Lockers"]);
    h.ctx.closeTeamPane();
    expect(h.run("teamPicked")).toBe("");
  });
});

describe("Join", () => {
  const ask = async (o: any = {}) => {
    const h = await open(o);
    h.ctx.openTeamPane("all");
    h.ctx.askJoinLocker(1);
    return h;
  };
  it("asks first, and says what the owner can do then and that everybody is told", async () => {
    const h = await ask();
    expect(joins(h)).toEqual([]);
    expect(text(h, "confirm-title")).toBe("Join Kitchen <b>\" x=\"1?");
    expect(text(h, "confirm-body")).toContain("read every memory in it, change, delete");
    expect(text(h, "confirm-body")).toContain("Everybody in it is told that you joined, and when. That cannot be switched off.");
  });
  it("then opens the locker's page and reads the notes again", async () => {
    const h = await ask();
    await h.ctx.runConfirmAction();
    await drain();
    expect(joins(h)).toEqual([{ id: "ws-k" }]);
    expect([h.run("teamPicked"), h.run("lockerFromAll")]).toEqual(["ws-k", true]);
    expect(h.world.refreshed).toBe(1);
    expect(h.toastHtml()).toContain("You are in Kitchen &lt;b&gt;");
  });
  it("says every refusal in the person's language and stays on the list", async () => {
    for (const [code, words] of Object.entries({
      sign_in_first: "Prima accedi con una passkey, con Google o con il single sign-on.",
      not_found: "Questo Locker non c’è più.",
      personal_locker: "Questo è “Il mio Locker” di una persona: non ci si può entrare.",
      child_locker: "Questo è “Il mio Locker” di una persona: non ci si può entrare.",
      locker_closed: "Questo Locker è disattivato. Prima attivalo.",
      team_busy: "Questo Locker viene unito o eliminato proprio ora.",
      too_many_lockers: "Sei già nel numero massimo di Locker per una persona. Prima esci da uno.",
      changed: "Nel frattempo qualcosa è cambiato. Ricontrolla e riprova.",
    })) {
      const h = await ask({ locale: "it", join: { status: 409, body: { ok: false, code, error: "SERVER WORDS" } } });
      await h.ctx.runConfirmAction();
      await drain();
      expect(h.run("teamPicked"), code).toBe("all");
      expect(h.toastHtml(), code).toContain(words);
      expect(h.toastHtml(), code).not.toContain("SERVER WORDS");
      expect(h.toastHtml(), code).not.toMatch(/lockers\.|person\./);
    }
  });
  it("an answer after somebody else signed in opens nothing", async () => {
    const h: any = await ask({ join: () => { h.ctx.forgetPeople(); return { body: { ok: true, joined: true } }; } });
    await h.ctx.runConfirmAction();
    expect(h.run("teamPicked")).toBe("");
    expect(h.world.refreshed).toBe(0);
  });
});

describe("the owner's visits on a locker's page", () => {
  it("every member sees who came, when, and that they left", async () => {
    const at = Date.UTC(2026, 11, 1, 12);
    const ownerVisits = [{ name: "Ada <i>", joinedAt: at, leftAt: null, merged: null }, { name: "Ada", joinedAt: at, leftAt: at + 864e5, merged: null }, { name: "Ada", joinedAt: at, leftAt: null, merged: "Returns" }, { name: "Ada", joinedAt: at, leftAt: at + 864e5, merged: null, away: true }];
    const h = await open({ owner: false, teams: [team("ws-a", "Company", { root: true }), team("ws-k", "Kitchen", { role: "member", ownerVisits })] });
    h.ctx.openTeamPane("ws-k");
    const said = html(h, "team-one-visits");
    expect(said.match(/<p /g)).toHaveLength(4);
    expect(said).toContain("Ada &lt;i&gt;, the owner of this Brain Locker, joined on ");
    expect(said).toContain(" and has not been in it since ");
    expect(said.indexOf("<details")).toBeGreaterThan(said.indexOf(" and has not been in it since "));
    expect(said).toContain("merged Returns into this one on ");
    expect(said).toContain(", could read this locker from ");
    expect(said).toContain(", while it was merged into another one.");
    h.ctx.openTeamPane("ws-a");
    expect(html(h, "team-one-visits")).toBe("");
  });
});

// A sentence beside a label squeezed the label to one letter per line. The harness has no layout, so this pins the rule.
it("a note in a sheet's choices is always under its label", () => {
  const css = readFileSync("public/css/main.css", "utf8");
  expect(css).toMatch(/\.confirm-choices \.confirm-check \{\s*display: grid;\s*grid-template-columns: auto 1fr;/);
  expect(css).toMatch(/\.confirm-choices \.confirm-check small \{\s*grid-column: 2;/);
  expect(css.match(/\.confirm-choices[^{]*\{[^}]*display: flex/)).toBe(null);
});
