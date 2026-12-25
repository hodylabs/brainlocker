/** Settings > Sign-in: a person's own connected AI apps (js/ai-apps.js). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Answer, type Dashboard } from "./_dashboard-harness";

const at = Date.UTC(2026, 8, 3, 12);
const EVIL = { id: "g1", name: `<img src=x onerror=alert(1)>`, site: "evil.example", connectedAt: at, approvedWith: "passkey", passkey: "<b>Laptop</b>" };
const PLAIN = { id: "g2", name: null, device: "cursor", connectedAt: at + 1, approvedWith: "sso" };
const bySession: Answer = (req) => (req.path === "/sign-in/options" ? { body: { passkeys: true } }
  : req.path === "/team/me" ? { body: { ok: true, profile: { userId: "olga", name: "Olga", role: "member" } } } : undefined);

/** `pages` are what GET /sign-in/apps answers, by the `after` it is asked with. */
async function boot(pages: Record<string, unknown>, more: { locale?: "en" | "it"; stored?: Record<string, string>; handle?: Answer } = {}) {
  const d = await bootDashboard({
    stored: more.stored, locale: more.locale,
    answer: (req) => more.handle?.(req) ?? bySession(req) ?? (req.path === "/sign-in/apps" && req.method === "GET"
      ? { body: { ok: true, ...(pages[new URL(req.url).searchParams.get("after") ?? ""] as object) } } : { body: { ok: true } }),
  });
  await settle();
  await d.ctx.loadAiApps();
  return d;
}
const list = (d: Dashboard) => d.el("settings-ai-apps-list").innerHTML as string;
const note = (d: Dashboard) => d.el("settings-ai-apps-note").textContent;
const asked = (d: Dashboard, method: string, path: string) => d.sent.filter((r) => r.method === method && r.path === path);

describe("connected AI apps", () => {
  it("reads every page, newest first, and shows an app's own words only as text", async () => {
    const d = await boot({ "": { apps: [EVIL], next: "owner:" }, "owner:": { apps: [PLAIN], next: null } });
    const html = list(d);
    expect(html).not.toMatch(/<img|<b>/);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("leads to evil.example");
    expect(html).toContain("approved with the passkey “&lt;b&gt;Laptop&lt;/b&gt;”");
    expect(html).toContain("App without a name");
    expect(html).toContain("an app on a device (cursor)");
    expect(html.indexOf("App without a name")).toBeLessThan(html.indexOf("evil.example"));
    expect(d.el("settings-ai-apps-note").hidden).toBe(true);
  });

  it("asks first, naming the app and where it leads, then disconnects that one and reads the list again", async () => {
    let left: unknown[] = [EVIL, PLAIN];
    const d = await boot({}, { handle: (req) => {
      if (req.path === "/sign-in/apps/disconnect") left = [PLAIN];
      return req.path === "/sign-in/apps" ? { body: { ok: true, apps: left, next: null } } : undefined;
    } });
    d.ctx.askDisconnectAiApp("g1");
    expect(d.el("confirm-body").textContent).toContain(`“${EVIL.name}” (leads to evil.example)`);
    expect(asked(d, "POST", "/sign-in/apps/disconnect")).toEqual([]);
    await d.confirm();
    expect(asked(d, "POST", "/sign-in/apps/disconnect").map((r) => r.body)).toEqual([{ id: "g1" }]);
    expect(d.toasts.at(-1)!.message).toBe("App disconnected");
    expect(list(d)).not.toContain("evil.example");
  });

  it.each([["en", "The app could come back"], ["it", "potrebbe tornare"]] as const)("says when it could come back (%s)", async (locale, text) => {
    const d = await boot({ "": { apps: [EVIL], next: null } }, { locale, handle: (req) => (req.path === "/sign-in/apps/disconnect" ? { body: { ok: true, mayReturn: true } } : undefined) });
    d.ctx.askDisconnectAiApp("g1");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toContain(text);
  });

  it("says when it did not work, and shows what is still connected", async () => {
    const d = await boot({ "": { apps: [EVIL], next: null } }, { handle: (req) => (req.path === "/sign-in/apps/disconnect" ? { status: 500, body: {} } : undefined) });
    d.ctx.askDisconnectAiApp("g1");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toContain("That did not work");
    expect(list(d)).toContain("evil.example");
  });

  it("tells none from a list that could not be read", async () => {
    expect(note(await boot({ "": { apps: [], next: null } }))).toBe("No AI app is connected.");
    const failed = await boot({}, { locale: "it", handle: (req) => (req.path === "/sign-in/apps" ? { status: 500, body: {} } : undefined) });
    expect(note(failed)).toContain("Non è stato possibile");
  });

  it("sends someone here with a token to sign in, and asks for nothing", async () => {
    const d = await boot({ "": { apps: [EVIL], next: null } }, { stored: { sb_url: ORIGIN, sb_token: "tok" } });
    expect(note(d)).toContain("Sign in with a passkey, Google or single sign-on");
    expect(asked(d, "GET", "/sign-in/apps")).toEqual([]);
  });
});

describe("Escape on the append and edit sheets", () => {
  const isOpen = (d: Dashboard, id: string) => d.el(id).classList.contains("open");
  const openEdit = (d: Dashboard) => { d.el("edit-textarea").setSelectionRange = () => {}; d.ctx.openEdit("m1", "A note", ["one", "two"]); };

  it("closes when nothing was typed, and otherwise asks and keeps the text", async () => {
    const d = await boot({});
    d.ctx.openAppend("m1", "A note");
    d.ctx.leaveAppend();
    expect(isOpen(d, "append-sheet")).toBe(false);

    d.ctx.openAppend("m1", "A note");
    d.el("append-textarea").value = "more";
    d.ctx.leaveAppend();
    expect([isOpen(d, "append-sheet"), isOpen(d, "confirm-dialog"), d.el("confirm-title").textContent]).toEqual([true, true, "Discard what you typed?"]);
    await d.confirm();
    expect([isOpen(d, "append-sheet"), isOpen(d, "confirm-dialog")]).toEqual([false, false]);
  });

  it("asks over the sheet, not behind it", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../../public/css/main.css"), "utf8");
    const layer = (id: string) => Math.max(...[...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((m) => new RegExp(`#${id}\\s*(,|$)`).test(m[1])).map((m) => Number(/z-index:\s*(\d+)/.exec(m[2])?.[1] ?? 0)));
    expect(layer("append-sheet")).toBeGreaterThan(0);
    expect(layer("confirm-dialog")).toBeGreaterThan(Math.max(layer("append-sheet"), layer("edit-sheet")));
  });

  it("counts a removed tag as a change, and leaves a save on its way alone", async () => {
    const d = await boot({});
    openEdit(d);
    d.ctx.leaveEdit();
    expect(isOpen(d, "edit-sheet")).toBe(false);

    openEdit(d);
    d.ctx.removeEditTag(0);
    d.el("edit-save-btn").disabled = true;
    d.ctx.leaveEdit();
    expect([isOpen(d, "edit-sheet"), isOpen(d, "confirm-dialog")]).toEqual([true, false]);
    d.el("edit-save-btn").disabled = false;
    d.ctx.leaveEdit();
    expect([isOpen(d, "edit-sheet"), isOpen(d, "confirm-dialog")]).toEqual([true, true]);
  });
});

describe("what the page says about lockers", () => {
  const COMPANY = { id: "co", root: true, name: "Company", memberCount: 2 };
  const words = async (over: { words?: string; open?: boolean; people?: number }) => {
    const d = await boot({});
    d.run("TEAM_MODE = true");
    d.ctx.setTeams([COMPANY, { id: "t1", name: "Kitchen", memberCount: 2 }], false, {
      words: over.words ?? "work", switches: { teams: {}, company: {} }, newGoesTo: { id: "personal" },
      lockers: [{ id: "personal", kind: "personal", open: true, people: 1 }, { id: "co", kind: "company", open: over.open ?? true, people: over.people ?? 2 }, { id: "t1", kind: "team", open: true, people: 2 }],
    });
    return d;
  };

  it("the header follows the family words while the company team has the name it was made with", async () => {
    expect((await words({})).el("sb-team-name").textContent).toBe("Company");
    expect((await words({ words: "family" })).el("sb-team-name").textContent).toBe("Family Locker");
    // Only that team: a Shared Locker somebody called "Company" keeps its name.
    const d = await words({ words: "family" });
    expect(d.run("teamWorkspaces = [{ id: 't1', name: 'Company', memberCount: 2 }]; teamLabel('t1')")).toBe("Company");
  });

  it("an empty list does not call it the first memory while a shared locker is off", async () => {
    const off = await words({ open: false });
    off.ctx.renderRecent([]);
    expect(off.el("recent-list").innerHTML).toContain("Memories in a locker that is off stay hidden");
    for (const d of [await words({}), await words({ open: false, people: 1 })]) {
      d.ctx.renderRecent([]);
      expect(d.el("recent-list").innerHTML).toContain("No memories yet");
    }
  });

  it("a member's People page says when their only shared locker is off", async () => {
    for (const [open, said] of [[true, "Its owners and admins add and remove people."], [false, "It is off now, so nobody can see what is inside."]] as const) {
      const d = await words({ open });
      d.run("teamWorkspaces = [teamWorkspaces[0]]; teamRosterTeams = [teamWorkspaces[0]]; renderTeamMember()");
      expect(d.el("team-member-view").innerHTML).toContain(said);
    }
  });

  it("an activity row names its locker, and only one this person is in", async () => {
    const d = await words({});
    const row = (event: string, detail: object, kind = "admin") => d.ctx.activityRow({ kind, event, detail, actor: "Ada", at, title: "x" }) as string;
    expect(row("team_member_added", { teamId: "t1" })).toContain("Kitchen");
    expect(row("team_created", { teamId: "gone", name: "<i>Garden" })).toContain("&lt;i&gt;Garden");
    expect(row("shared", { workspaceId: "t1" }, "entry")).toContain("Kitchen");
    expect(row("unshared", { workspaceId: "mine", fromWorkspaceId: "t1" }, "entry")).toContain("Kitchen");
    expect(row("team_member_added", { teamId: "other" })).not.toContain("other");
    // A name in another record is not a locker's.
    expect(row("app_disconnected", { name: "Tool" })).not.toContain("Tool");
  });
});
