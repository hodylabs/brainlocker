/** What an Auditor finds: the screens of an admin that only show something, and nothing that changes anything. */
import { describe, expect, it } from "vitest";
import { lockersBody, type StubTeam } from "./_lockers-stub";
import { bootDashboard, ORIGIN, settle, type Dashboard } from "./_dashboard-harness";

const DAY = Date.UTC(2026, 0, 3, 12);
const COMPANY = { id: "ws-a", name: "Acme", memberCount: 3, root: true, role: "contributor" } as StubTeam;
/** As src/routes/admin.ts answers whoever has a role: no `teamIds`, `privateEntries`, `passkeysAt`. */
const account = (userId: string, name: string, role = "member", over = {}) => ({ userId, name, email: `${userId}@example.test`, role, suspended: false, lastUsedAt: DAY, passkeys: 1, signIn: { linked: false, label: null, linkedAt: null }, ...over });
const PEOPLE = [account("own", "Olga", "admin"), account("ada", "Ada", "admin"), account("aud", "Aud", "auditor"), account("bo", "Bo <i>", "member", { suspended: true })];
const row = (over: object) => ({ at: DAY, kind: "admin", event: "setting_saved", actor: "Ada", subject: null, entryId: null, title: null, locker: null, detail: {}, ...over });
const AUDITOR = ["logs", "settings.see", "people.see"];

async function open(can: string[] = AUDITOR, o: { locale?: "it"; events?: object[]; owner?: boolean } = {}) {
  const w: { can: string[]; wait?: Promise<void> } = { can };
  const may = (what: string) => w.can.includes(what);
  const no = { status: 403, body: { ok: false } };
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path === "/health") return { body: { ok: true, vectorize: { ok: true }, team: true, admin: may("run") } };
      if (r.path === "/sign-in/options") return { body: { oidc: true } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "aud", name: "Aud", settingsOwner: !!o.owner, singleSignOn: true, signIn: { linked: true, label: "aud@idp.test", linkedAt: DAY }, can: w.can } } };
      if (r.path === "/team/members") return may("people.see") ? { body: { ok: true, members: PEOPLE, you: "aud", ownerId: "own", singleSignOn: true, googleSignIn: false } } : no;
      if (r.path === "/team/roster") return { body: { ok: true, you: "aud", admin: may("run"), teams: [{ id: "ws-a", name: "Acme" }], members: PEOPLE.map(({ userId, name, role }) => ({ userId, name, role })) } };
      if (r.path === "/team/workspaces") return { body: { ok: true, admin: may("run"), teams: [COMPANY] } };
      if (r.path === "/lockers") return { body: lockersBody([COMPANY], { canChange: may("run") } as any) };
      if (r.path === "/config") return { body: { ok: true, config: { ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on", REQUIRE_SSO: "on", EMAIL_PROVIDER: "resend" }, defaults: {} } };
      if (r.path === "/team/activity") {
        const events = may("run") ? [row({ kind: "entry", event: "shared", entryId: "e1", title: "Secret plan" })] : o.events ?? [row({})];
        return (w.wait ?? Promise.resolve()).then(() => (may("logs") ? { body: { ok: true, limit: 50, offset: 0, events } } : no));
      }
      if (r.path === "/access-log") return may("logs") ? { body: { ok: true, next: null, events: [{ id: 1, at: DAY, person: { id: "bo", name: "Bo" }, action: "searched", channel: "mcp", app: "Claude", words: may("run") ? "secret words" : null, lockers: [{ id: "ws-f", name: "Finance" }], my_locker: true, notes: [], count: null }] } } : no;
      if (!may("settings.see")) return /settings|siem|holds|backup-storage|warnings|networks|app-rules|retention|error-reports/.test(r.path) ? { status: 404, body: "Not found" } : { body: { ok: true } };
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/siem/streams") return { body: { ok: true, can_change: false, max: 3, streams: [{ id: "s1", kind: "generic", name: "Collector", host: "collect.example.test", enabled: true, last_ok_at: DAY, failing_since: null, error: null }] } };
      if (r.path === "/siem/download") return { body: "a,b" };
      if (r.path === "/holds") return { body: { ok: true, can_change: false, open: 2 } };
      if (r.path === "/retention") return { body: { ok: true, can_change: false, min_days: 30, max_days: 3650, wait_days: 7, per_night: 400, lockers: [{ id: "ws-f", name: "Finance", days: null, starts_at: null }] } };
      if (r.path === "/backup-storage") return { body: { ok: true, on: true, host: "s3.example", region: "eu-1", bucket: "copies", folder: "", every: "day", lockers: [{ id: "ws-a", name: "Acme" }], other_lockers: 1, my_locker: true, saved_at: 1, next_at: Date.now() + 9e6, running: { started_at: DAY }, last: { at: DAY }, problem: null, missed: 0 } };
      if (r.path === "/leavers") return no;
      return { body: { ok: true } };
    },
  });
  await d.ctx.loadTeam();
  d.ctx.switchTab("team");
  await settle(); await settle();
  return Object.assign(d, { become: (next: string[]) => { w.can = next; }, hold: (wait?: Promise<void>) => { w.wait = wait; } });
}
const settings = async (d: Dashboard, section: string, page?: string) => { await d.ctx.openSettings(section, page); await settle(); await settle(); };
const lines = (d: Dashboard, section: string) => [...d.el(`${section}-lines`).innerHTML.matchAll(/id="org-line-([\w-]+)"/g)].map((m: any) => m[1]);
const asked = (d: Dashboard, path: string) => d.sent.filter((r) => r.path === path).length;

describe("People", () => {
  it("is the list of accounts with a page for each, without a button", async () => {
    const d = await open();
    const list = d.el("team-list").innerHTML;
    expect([d.run("teamView"), d.run("teamIsAdmin"), d.el("people-add-btn").style.display, d.el("team-member-view").innerHTML]).toEqual(["role", false, "none", ""]);
    for (const text of ["Olga", "Bo &lt;i&gt;", "suspended", "You can look at this. Admins add and remove people."]) expect(list).toContain(text);
    for (const { userId } of PEOPLE) {
      d.ctx.openPerson(userId);
      const page = d.el("people-one-body").innerHTML;
      expect(page).toContain(`${userId}@example.test`);
      for (const text of ["<button", "onclick", "undefined", "private", "Only the owner", "Lockers you are both in"]) expect(page).not.toContain(text);
    }
    d.ctx.openPerson("add");
    expect(d.run("personOpen")).toBe("");
  });

  it("goes back to names and roles at the next read once the role has ended, and nothing of it stays", async () => {
    const d = await open();
    d.ctx.openPerson("bo");
    d.become([]);
    await d.ctx.loadTeam();
    expect([d.run("teamView"), d.run("teamMembers.length"), d.el("team-list").innerHTML, d.el("people-one-body").innerHTML]).toEqual(["member", 0, "", ""]);
    expect(d.el("team-member-view").innerHTML).toContain("Olga");
    expect(d.el("settings-nav-activity").hidden).toBe(true);
  });

  it("a member asks for no list of accounts", async () => {
    const d = await open([]);
    expect([d.run("teamView"), asked(d, "/team/members")]).toEqual(["member", 0]);
  });
});

describe("Settings", () => {
  it("lists what they may look at, and not who left", async () => {
    const d = await open();
    await settings(d, "logs");
    expect([lines(d, "logs"), d.el("logs-owner-note").textContent, d.el("logs-owner-note").hidden]).toEqual([["siem", "access", "download", "errors"], "You can look at this. Only the owner can change it.", false]);
    expect([d.el("siem-list").innerHTML.includes("Collector"), d.el("siem-list").innerHTML.includes("<button"), d.el("siem-new").hidden]).toEqual([true, false, true]);
    await settings(d, "security");
    expect(lines(d, "security")).toEqual(["sensitive", "warnings", "apps", "networks", "holds", "retention"]);
    expect(asked(d, "/leavers")).toBe(0);
    // Read earlier, as an admin, in the same page.
    d.run("leavers = { available: true }; renderOrgLists()");
    expect(lines(d, "security")).not.toContain("leavers");
    for (const id of ["activity", "logs", "security"]) expect(d.el(`settings-nav-${id}`).hidden, id).toBe(false);
    for (const id of ["access-toggle", "access-words", "access-days", "sensitive-mode", "warnings-toggle", "networks-on"]) expect(d.el(id).disabled, id).toBe(true);
  });

  it("shows the sign-in rules as they are, for an admin to change", async () => {
    const d = await open();
    await settings(d, "sign-in", "rules");
    expect([d.el("team-require-sso").value, d.el("team-require-sso").disabled, d.el("team-sign-in-age").disabled]).toEqual(["on", true, true]);
    expect(d.el("sign-in-rules-note").textContent).toBe("You can look at this. Only the owner and admins can change it.");
    const admin = await open([...AUDITOR, "people.manage", "run"]);
    await settings(admin, "sign-in", "rules");
    expect([admin.el("team-require-sso").disabled, admin.el("sign-in-rules-note").hidden]).toEqual([false, true]);
  });

  it("says how many holds are open, and who can read more", async () => {
    const d = await open();
    await settings(d, "security", "holds");
    expect(d.el("security-lines").innerHTML).toMatch(/id="org-line-holds"[^]*?>2 open</);
    expect([d.el("holds-note").textContent, d.el("holds-note").hidden, d.el("holds-list").innerHTML, d.el("hold-new").hidden]).toEqual(["2 open. Only the owner and admins can read the names and the reasons.", false, "", true]);
  });

  it("says when the last backup was, and not how much is in it", async () => {
    const d = await open();
    await settings(d, "backup", "storage");
    const about = d.el("storage-about").innerHTML;
    for (const text of ["copies", "Last backup: ", "Running, started "]) expect(about).toContain(text);
    expect(about).not.toMatch(/\bnotes?\b|undefined/);
    for (const id of ["new", "test", "run", "change", "off"]) expect(d.el(`storage-${id}`).hidden, id).toBe(true);
  });

  it("offers the download, which an admin does not have", async () => {
    const d = await open();
    await settings(d, "logs", "download");
    expect(d.el("org-page-download").hidden).toBe(false);
    await d.ctx.downloadActivity();
    expect(asked(d, "/siem/download")).toBe(1);
    const admin = await open([...AUDITOR, "people.manage", "run"]);
    await settings(admin, "logs");
    expect(lines(admin, "logs")).toEqual(["siem", "access", "errors"]);
    expect(admin.el("logs-owner-note").textContent).toBe("Only the owner can change this.");
  });

  it("asks for nothing that only the owner or an admin gets", async () => {
    const OTHERS = ["/automatic-updates/status", "/sign-in/token-status", "/export-tokens"];
    const all = async (d: Dashboard) => { for (const section of ["general", "sign-in", "backup"]) await settings(d, section); return OTHERS.map((path) => asked(d, path)); };
    const d = await open();
    expect(await all(d)).toEqual([0, 0, 0]);
    expect(d.el("settings-backup-tokens").innerHTML).toContain("Only an admin can see the backup tokens.");
    expect([d.el("token-sign-in-select").disabled, lines(d, "sign-in").includes("tokens")]).toEqual([true, true]);
    expect(await all(await open([...AUDITOR, "people.manage", "run"]))).toEqual([0, 0, 1]); // An admin has the backup tokens.
    expect(await all(await open([...AUDITOR, "people.manage", "run"], { owner: true }))).toEqual([1, 1, 1]);
  });

  it("does not say that only the owner can change the download, where nothing is changed", async () => {
    const d = await open();
    const note = async (page: string) => { await settings(d, "logs", page); return d.el("logs-owner-note").hidden; };
    expect([await note("siem"), await note("download"), await note("access")]).toEqual([false, true, false]);
  });

  it("has no steps for setting up what they cannot set up", async () => {
    const hidden = async (d: Dashboard) => { await settings(d, "sign-in", "sso"); return ["settings-signin-steps", "settings-google-steps"].map((id) => d.el(id).hidden); };
    expect(await hidden(await open())).toEqual([true, true]);
    expect(await hidden(await open([...AUDITOR, "people.manage", "run"]))).toEqual([false, false]);
  });

  it("closes the log at the next look into Settings once the role has ended", async () => {
    const d = await open();
    await settings(d, "activity");
    expect(d.el("activity-list").innerHTML).toContain("Ada");
    d.become([]);
    await settings(d, "activity");
    await settle();
    expect([d.el("team-activity").style.display, d.el("settings-nav-activity").hidden, d.run("teamView"), d.run("teamMembers.length")]).toEqual(["none", true, "member", 0]);
  });

  it.each([["who changed what", (d: Dashboard) => d.ctx.loadTeamActivity()], ["who read and searched", (d: Dashboard) => d.ctx.loadAccessLog()]])("closes the log once a read of %s is refused because the role has ended", async (_, read) => {
    const d = await open();
    await settings(d, "activity");
    d.become([]);
    await read(d);
    await settle(); await settle();
    expect([d.el("team-activity").style.display, d.el("settings-nav-activity").hidden, d.el("settings-activity-member").hidden]).toEqual(["none", true, false]);
  });

  it("keeps no title of an admin who became an Auditor, also not from an answer that comes late", async () => {
    const d = await open([...AUDITOR, "people.manage", "run"]);
    await settings(d, "activity");
    const seen = () => [d.el("activity-list").innerHTML, d.run("JSON.stringify(activityRows)")].join();
    expect(seen()).toContain("Secret plan");
    let go = () => {};
    d.hold(new Promise((done) => { go = done; }));
    const late = d.ctx.loadTeamActivity();
    await settle();
    d.hold();
    d.become(AUDITOR);
    await d.ctx.loadTeam();
    await settle(); await settle();
    expect([d.run("teamView"), seen().includes("Secret plan"), seen().includes("Ada")]).toEqual(["role", false, true]);
    go();
    await late;
    await settle();
    expect([seen().includes("Secret plan"), seen().includes("Ada")]).toEqual([false, true]);
  });

  it("drops what an admin read as soon as the role is another, also while another section is open", async () => {
    const d = await open([...AUDITOR, "people.manage", "run"]);
    await settings(d, "activity");
    d.ctx.setActivityFilter("reads", d.el("activity-filter-reads"));
    await settle();
    d.ctx.setActivityFilter("all", d.el("activity-filter-all"));
    const kept = () => [d.el("activity-list").innerHTML, d.run("JSON.stringify(activityRows)"), d.el("access-list").innerHTML, d.run("JSON.stringify(accessRows)")].map((s) => /Secret plan|secret words/.test(s));
    expect(kept()).toEqual([true, true, true, true]);
    await settings(d, "general");
    d.become(AUDITOR);
    await d.ctx.loadTeam();
    await settle();
    expect([d.run("teamView"), d.run("settingsSectionShown()"), kept()]).toEqual(["role", "general", [false, false, false, false]]);
    await settings(d, "activity");
    expect(d.el("activity-list").innerHTML).toContain("Ada");
  });

  it("asks nothing more of an admin who became a member", async () => {
    const d = await open([...AUDITOR, "people.manage", "run"]);
    await settings(d, "general");
    d.become([]);
    const before = ["/team/members", "/team/roster"].map((path) => asked(d, path));
    await settings(d, "general");
    await settle();
    expect(["/team/members", "/team/roster"].map((path) => asked(d, path))).toEqual(before);
  });

  it("leaves the download, and says so, when the role ended meanwhile", async () => {
    const d = await open();
    await settings(d, "logs", "download");
    d.become([]);
    await d.ctx.downloadActivity();
    await settle();
    expect(d.run("settingsSectionShown()")).toBe("general");
    expect(d.toasts.at(-1)!.message).toBe("You cannot download the activity log any more.");
    expect([d.el("settings-nav-logs").hidden, d.el("settings-nav-activity").hidden]).toEqual([true, true]);
  });

  it("a member has none of these", async () => {
    const d = await open([]);
    await settings(d, "activity");
    for (const id of ["activity", "logs", "security"]) expect(d.el(`settings-nav-${id}`).hidden, id).toBe(true);
    expect(asked(d, "/team/activity") + asked(d, "/access-log")).toBe(0);
  });
});

describe("Activity", () => {
  const EVENTS = [
    row({ event: "logs_opened", actor: "Aud" }),
    row({ event: "skill_published", locker: "Finance <b>", detail: { teamId: "ws-f", version: 2 } }),
    row({ kind: "entry", event: "shared", actor: "Bo", locker: "Acme" }),
    ...["reading", "deleting", "export"].map((kind) => row({ event: "odd_activity", actor: null, subject: "Bo", detail: { kind } })),
    row({ event: "odd_activity", actor: null, subject: "Bo", detail: { kind: "failed_sign_ins", count: 51 } }),
  ];
  const shown = (d: Dashboard) => [...d.el("activity-list").innerHTML.matchAll(/activity-line">([^]*?)<\/div>/g)].map((m: any) => m[1]);

  it("names every locker, and no note and no number of notes", async () => {
    const d = await open(AUDITOR, { events: EVENTS });
    await settings(d, "activity");
    expect(d.el("team-activity").style.display).toBe("");
    expect(shown(d)).toEqual([
      "Aud · Opened the logs for the first time that day",
      "Ada · Published a skill · Finance &lt;b&gt;",
      "Bo · Moved a memory to another locker · Acme",
      "Brain Locker · Warned about odd activity · Bo · Read, searched or exported far more in an hour than usual",
      "Brain Locker · Warned about odd activity · Bo · Deleted many memories in an hour",
      "Brain Locker · Warned about odd activity · Bo · Exported shared lockers",
      "Brain Locker · Warned about odd activity · Bo · 51 failed sign-ins in an hour",
    ]);
  });

  it("has who read and searched", async () => {
    const d = await open();
    await settings(d, "activity");
    expect(d.el("activity-filter-reads").hidden).toBe(false);
    d.ctx.setActivityFilter("reads", d.el("activity-filter-reads"));
    await settle();
    expect(d.el("access-list").innerHTML).toContain("Bo · searched · My Locker, Finance</div>");
  });

  it("is said in Italian too", async () => {
    const d = await open(AUDITOR, { events: EVENTS, locale: "it" });
    await settings(d, "activity");
    expect(shown(d)[0]).toBe("Aud · Ha aperto i registri per la prima volta quel giorno");
    await settings(d, "logs");
    expect(d.el("logs-owner-note").textContent).toBe("Puoi consultare questa sezione. Solo il proprietario può modificarla.");
  });
});
