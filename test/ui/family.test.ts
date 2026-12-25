/**
 * Settings > Family Controls (public/js/family.js): who has it, what a parent sees of one child, what an answer to the
 * question does, and that nothing of one person stays on the page for the next. The Worker's side is test/integration/family.test.ts.
 */
import { describe, expect, it } from "vitest";
import { TOO_LARGE_FOR_TRASH } from "../../src/capture/lifecycle";
import { CHILD_QUESTION } from "../../src/family/members";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";
import { lockersBody } from "./_lockers-stub";

const TEAMS = [{ id: "ws-all", name: "Quillberry", memberCount: 4, root: true, role: "owner", mode: "open" }];
const EVIL = `<img src=x onerror=alert(1)>"'`;
const DAY = Date.UTC(2026, 11, 20, 12);
const P = "/family/people/usr-kim";
type Who = "owner" | "ownerParent" | "parent" | "child" | "asked" | "adult" | "token" | "askedToken";
const ME: Record<Who, Reply> = {
  owner: { body: { ok: true, owner: true, kind: null, question: null } },
  ownerParent: { body: { ok: true, owner: true, kind: "parent", question: null, open_to_parents: false } },
  parent: { body: { ok: true, owner: false, kind: "parent", question: null, open_to_parents: false } },
  child: { body: { ok: true, owner: false, kind: "child", question: null } },
  asked: { body: { ok: true, owner: false, kind: null, question: CHILD_QUESTION } },
  adult: { body: { ok: true, owner: false, kind: null, question: null } },
  token: { status: 403, body: { ok: false, code: "sign_in_first" } },
  askedToken: { status: 403, body: { ok: false, code: "sign_in_to_answer" } },
};
const person = (id: string, name: string, over = {}) => ({ id, name, owner: false, admin: false, kind: null, waiting: false, can_open: false, ...over });
const note = (id: string, preview: string) => ({ id, preview, more: false, tags: [], source: "claude", created_at: DAY, changed_at: DAY });

type World = { words: "work" | "family"; who: Who; people: any[]; may: { edit: boolean; remove: boolean }; earlier: boolean; read: number | null; content: string; tags: string[] };
async function boot(who: Who, o: Partial<World> & { hash?: string; first?: string | null; locale?: "en" | "it"; desktop?: boolean; handle?: (r: Sent) => Reply | undefined | Promise<Reply | undefined> } = {}) {
  const parent = who === "parent" || who === "ownerParent";
  const w: World = {
    words: "family", who, may: { edit: true, remove: true }, earlier: true, read: 3, content: "Maths on Monday", tags: ["school"],
    people: [
      person("usr-olga", "Olga", { owner: true, admin: true, kind: who === "ownerParent" ? "parent" : null }), person("usr-pat", "Pat", { kind: "parent" }),
      person("usr-kim", "Kim", { kind: "child", can_open: parent }), person("usr-ada", "Ada", { kind: "child", waiting: true }), person("usr-lee", "Lee", { kind: "parent", can_open: parent }),
      person("usr-max", "Max", { admin: true }),
    ],
    ...o,
  };
  const isOwner = who === "owner" || who === "ownerParent";
  const d = await bootDashboard({
    locale: o.locale, hash: o.hash, desktop: o.desktop, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      const at = new URL(r.url).searchParams;
      if (r.path === "/lockers") return { body: lockersBody(TEAMS, { words: w.words }) };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", owner: isOwner, settingsOwner: isOwner } } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: isOwner } };
      if (r.path === "/family/me") return ME[w.who];
      if (r.path === "/family") return { body: { ok: true, family: true, owner: isOwner, you: { id: isOwner ? "usr-olga" : "usr-pat", kind: parent ? "parent" : null, open_to_parents: false }, people: w.people } };
      if (r.method !== "GET") return { body: { ok: true, trash: true, retention_days: 14, people: w.people, name: "x" } };
      if (r.path === P) return { body: { ok: true, id: "usr-kim", name: "Kim", week: { saved: 4, changed: 1, deleted: 2, read: w.read } } };
      if (r.path === `${P}/notes`) return { body: { ok: true, ...(at.get("before") ? { notes: [note("n3", "Third")], next: null } : { notes: [note("n1", EVIL), note("n2", "Book list")], next: "c 2" }) } };
      if (/\/notes\/n\d$/.test(r.path)) return { body: { ok: true, note: { ...note("n1", ""), content: w.content, tags: w.tags, earlier: w.earlier, may: w.may } } };
      if (/\/versions$/.test(r.path)) return { body: { ok: true, ...(at.get("before") ? { versions: [{ seq: 1, until: DAY, by: "other" }], next: null } : { versions: [{ seq: 7, until: DAY, by: "child" }, { seq: 4, until: DAY, by: "you" }], next: "4" }) } };
      if (/\/versions\/\d$/.test(r.path)) return { body: { ok: true, version: { seq: 7, until: DAY, by: "child", content: EVIL, may: { bring_back: w.may.remove } } } };
      if (r.path === `${P}/skills` || r.path === "/family/people/usr-lee/skills") return { body: { ok: true, skills: [{ id: "s1", name: EVIL, description: "d", state: "published", changed_at: DAY, archived: false }] } };
      if (r.path === `${P}/skills/s1`) return { body: { ok: true, skill: { id: "s1", name: EVIL, description: EVIL, text: EVIL, version: 2, written_with: EVIL } } };
      if (r.path === `${P}/trash`) return { body: { ok: true, retention_days: 14, next: null, notes: [{ id: "t1", nonce: "nn", preview: EVIL, deleted_at: DAY, by: "child" }, { id: "t2", nonce: "mm", preview: "Two", deleted_at: DAY, by: "you" }] } };
      if (r.path === `${P}/apps`) return { body: { ok: true, next: null, apps: [{ id: "a1", name: EVIL, site: "claude.ai", connectedAt: Date.now() - 864e5, approvedWith: "passkey", last_used_at: null }] } };
      if (r.path === `${P}/activity`) return { body: { ok: true, next: null, reads: w.read !== null, events: [{ at: DAY, event: "created", app: EVIL, note_id: "n1", preview: EVIL, count: null }, { at: DAY, event: "searched", app: "Claude", note_id: null, preview: null, count: 2 }, { at: DAY, event: "moved", app: null, note_id: null, preview: null, count: null, locker: EVIL }, { at: DAY, event: "moved", app: null, note_id: null, preview: null, count: null, locker: "Company" }, { at: DAY, event: "moved", app: null, note_id: null, preview: null, count: null, locker: null }] } };
      return { body: { ok: true } };
    },
  });
  if (o.first !== null && !o.hash) await d.ctx.openSettings(o.first ?? "family");
  await settle();
  await settle();
  const body = () => d.el("family-body").innerHTML as string;
  const line = async (id: string | number) => {
    const call = new RegExp(`id="family-line-${id}" data-onclick="([^"]+)"`).exec(body())![1];
    d.run(call);
    await settle();
  };
  const press = async (id: string) => { d.run(new RegExp(`id="family-${id}"[^>]*? data-onclick="([^"]+)"`).exec(body())![1]); await settle(); };
  // The fake element keeps the rows of an earlier question, so the last one of a name is this one's.
  const rows = () => d.el("confirm-choices").children as any[];
  const notes = () => rows().map((r) => r.children[2].textContent).join(" ");
  const pick = (as: string) => rows().filter((r) => r.children[0].value === as).at(-1).children[0].onchange();
  return {
    ...d, w, body, line, press, notes, pick,
    title: () => d.el("family-title").textContent,
    error: () => (d.el("family-error").hidden ? "" : d.el("family-error").textContent),
    family: () => d.sent.filter((r) => r.path.startsWith("/family")),
    writes: () => d.sent.filter((r) => r.method !== "GET" && r.path.startsWith("/family")).map((r) => [r.method, r.path, r.body]),
    lines: () => [...body().matchAll(/id="family-line-([a-z0-9]+)"[^]*?category-name">([^<]*)<[^]*?category-summary">([^<]*)</g)].map((m) => m.slice(1, 4)),
  };
}
/** Nothing of a child is on the page or in memory. */
const empty = (d: Awaited<ReturnType<typeof boot>>) => {
  expect(d.body()).not.toMatch(/Kim|Maths|Book list|Third/);
  expect(d.run("[family, familyAt]")).toEqual([null, null]);
  expect(d.title()).toBe("Family Controls");
};

describe("who has it", () => {
  it.each([["owner", true], ["ownerParent", true], ["parent", true], ["token", true], ["child", false], ["asked", false], ["askedToken", false], ["adult", false]] as [Who, boolean][])("%s: %s", async (who, has) => {
    const d = await boot(who, { hash: "#family" });
    expect(d.el("settings-nav-family").hidden).toBe(!has);
    expect(d.el("settings-sheet").classList.contains("open")).toBe(has);
    // Somebody it is not for learns nothing: no question for the list, no text.
    if (!has) expect([d.family().map((r) => r.path), d.body()]).toEqual([["/family/me"], ""]);
  });

  it("ships hidden, and a company never asks", async () => {
    expect(HTML).toMatch(/id="settings-nav-family"[^>]* hidden>/);
    for (const id of ["family-question", "family-question-sign-in", "family-add-note"]) expect(HTML).toMatch(new RegExp(`id="${id}"[^>]* hidden>`));
    const d = await boot("owner", { words: "work", hash: "#family" });
    expect([d.family(), d.el("settings-nav-family").hidden, d.el("settings-sheet").classList.contains("open")]).toEqual([[], true, false]);
  });

  it("asks as a browser, or the Worker says there is nothing", async () => {
    const d = await boot("parent");
    await d.line(2);
    expect(d.family().length).toBeGreaterThan(2);
    for (const r of d.family()) expect([r.path, r.headers.get("X-SB-Session")]).toEqual([r.path, "1"]);
  });

  it("somebody in it when it becomes a company goes on to General", async () => {
    const d = await boot("parent");
    d.w.words = "work";
    await d.ctx.loadTeams();
    await settle();
    expect([d.run("settingsSectionShown()"), d.el("settings-nav-family").hidden, d.body()]).toEqual(["general", true, ""]);
    const alone = await boot("parent", { first: "general" });
    alone.ctx.closeSettings();
    alone.w.words = "work";
    await alone.ctx.loadTeams();
    expect(alone.el("settings-sheet").classList.contains("open")).toBe(false);
  });

  it("with a token it says how to sign in", async () => {
    const d = await boot("token");
    expect(d.body()).toContain("You are signed in with a token.");
    expect(d.body()).toMatch(/data-onclick="logout\(\)"[^]*data-onclick="showSettingsSection\('sign-in'\)"/);
    expect(d.family().map((r) => r.path)).toEqual(["/family/me"]);
  });
});

describe("the people", () => {
  it("the owner sees who is what; a parent sees only whom they can open", async () => {
    const d = await boot("owner");
    expect(d.lines()).toEqual([["0", "Olga (you)", "Neither"], ["1", "Pat", "Parent"], ["2", "Kim", "Child"], ["3", "Ada", "Waiting for their yes"], ["4", "Lee", "Parent"], ["5", "Max", "Neither"]]);
    const p = await boot("parent");
    expect(p.lines()).toEqual([["2", "Kim", "Child"], ["4", "Lee", "Parent"]]);
    expect(p.body()).not.toMatch(/Ada|Add a person/);
  });

  it("marking says what follows for each choice before it is made", async () => {
    const d = await boot("owner");
    d.w.people[5].admin = false;
    await d.ctx.loadFamily();
    await settle();
    await d.line(5);
    const sheet = d.notes();
    expect(sheet).toContain("They are told in full what parents can see and do. Nothing opens before their yes.");
    expect(sheet).toContain("What parents opened to each other closes, until each allows it again.");
    expect(d.writes()).toEqual([]);
    d.pick("child");
    await d.confirm();
    expect(d.writes()).toEqual([["PUT", "/family/people/usr-max", { as: "child" }]]);
    expect(d.toasts.at(-1)?.message).toBe("Max sees the question the next time they open Brain Locker.");
    expect(d.el("family-line-5").focused).toBeGreaterThan(0);
  });

  it("an admin is not offered as a child", async () => {
    const d = await boot("owner");
    await d.line(5);
    expect(d.notes()).not.toContain("Nothing opens before their yes");
    expect(d.el("confirm-body").textContent).toContain("Only a plain member can be a child account.");
  });

  it("a refusal is said, and somebody who is gone does not close the page", async () => {
    let status = 409;
    const d = await boot("owner", { handle: (r) => (r.method === "PUT" ? { status, body: { ok: false, code: "changed" } } : undefined) });
    await d.line(1);
    d.pick("none");
    await d.confirm();
    expect(d.error()).toBe("Something changed meanwhile. Try again.");
    status = 404;
    await d.line(1);
    d.pick("none");
    await d.confirm();
    expect([d.toasts.at(-1)?.message, d.lines().length, d.el("settings-nav-family").hidden]).toEqual(["That is not here any more.", 6, false]);
  });

  it("a parent lets the others in with a switch that says what it does", async () => {
    const d = await boot("parent");
    expect(d.body()).toContain("Every parent here can then read your notes and skills, but not change them.");
    expect(d.body()).toMatch(/id="family-open" aria-label="Let the other parents read my My Locker" aria-describedby="family-open-note"/);
    await d.ctx.setFamilyOpen({ checked: true });
    expect(d.writes()).toEqual([["POST", "/family/me/open", { on: true }]]);
    expect(d.body()).toContain(`id="family-open" checked`);
    expect((await boot("owner")).body()).not.toContain("family-open");
  });
});

describe("one child", () => {
  it("the week in one line, and a line for each list; back returns to the line", async () => {
    const d = await boot("parent");
    await d.line(2);
    expect(d.title()).toBe("Kim");
    expect(d.body()).toContain("Last 7 days, all lockers: 4 saved · 1 changed · 2 deleted · 3 read");
    expect(d.lines().map((l) => l[1])).toEqual(["Notes", "Skills", "Trash", "Connected apps", "Activity"]);
    expect(d.body()).toContain("It cannot see or stop what is typed into an AI app.");
    expect(d.body()).not.toContain("Reads and searches are not logged.");
    d.ctx.backFamily();
    expect([d.title(), d.el("family-line-2").focused, d.el("family-back").hidden]).toEqual(["Family Controls", 1, true]);
  });

  it("the week that had not come when a list was opened is there on the way back", async () => {
    let first = true;
    let go = () => {};
    const d = await boot("parent", { handle: (r) => { if (r.path !== P || !first) return undefined; first = false; return new Promise((done) => { go = () => done(undefined); }); } });
    await d.line(2);
    await d.line("notes");
    go();
    await settle();
    d.ctx.backFamily();
    await settle();
    expect([d.title(), d.body().includes("4 saved")]).toEqual(["Kim", true]);
    const asked = d.paths().filter((p) => p === P).length;
    await d.line("notes");
    d.ctx.backFamily();
    await settle();
    expect(d.paths().filter((p) => p === P).length).toBe(asked);
  });

  it("says when reads are not logged, and who can turn that on", async () => {
    const d = await boot("parent", { read: null });
    await d.line(2);
    expect(d.body()).toContain("The owner can turn on the read and search log in Logs &amp; SIEM.");
    expect(d.body()).not.toContain(" read<");
  });

  it("the owner who is a parent can mark from there", async () => {
    const d = await boot("ownerParent");
    await d.line(2);
    expect(d.lines().at(-1)).toEqual(["mark", "Parent or child", "Child"]);
    await d.line("mark");
    d.pick("none");
    await d.confirm();
    expect(d.writes()).toEqual([["PUT", P, { as: "none" }]]);
  });

  it("another parent who let you in: notes and skills, and no numbers", async () => {
    const d = await boot("parent");
    await d.line(4);
    expect(d.lines().map((l) => l[1])).toEqual(["Notes", "Skills"]);
    expect(d.body()).toContain("You can read this, but not change it.");
    expect(d.paths()).not.toContain("/family/people/usr-lee");
  });

  it("everything a child or an app wrote is text", async () => {
    const d = await boot("parent", { content: EVIL, tags: [EVIL] });
    d.w.people[2].name = EVIL;
    await d.ctx.loadFamily();
    await settle();
    const safe = () => { expect(d.body()).toContain("&lt;img"); expect(d.body()).not.toContain("<img"); };
    safe();
    await d.line(2);
    for (const list of ["notes", "skills", "trash", "apps", "activity"]) {
      await d.line(list);
      safe();
      if (list === "notes" || list === "skills") { await d.line(0); safe(); }
      if (list === "notes") { await d.press("edit"); safe(); d.ctx.cancelFamilyEdit(); }
      if (list === "notes" || list === "skills") d.ctx.backFamily();
      // Only a place in the list is ever in a handler.
      for (const [, call] of d.body().matchAll(/data-onclick="([^"]*)"/g)) expect(call).toMatch(/^[a-zA-Z]+\((\d+|'[a-z-]+')?\)$/);
      d.ctx.backFamily();
    }
  });

  it("shows more, and gives the keyboard to the first new line", async () => {
    const d = await boot("parent");
    await d.line(2);
    await d.line("notes");
    expect(d.lines().length).toBe(2);
    await d.press("more");
    expect(d.sent.at(-1)!.url).toContain("before=c%202");
    expect([d.lines().map((l) => l[1]).at(-1), d.el("family-line-2").focused > 0, d.body().includes("family-more")]).toEqual(["Third", true, false]);
  });

  it("a list that could not be read can be asked for again", async () => {
    let fail = true;
    const d = await boot("parent", { handle: (r) => (fail && r.path === `${P}/notes` ? { status: 500, body: {} } : undefined) });
    await d.line(2);
    await d.line("notes");
    expect(d.body()).toContain("This could not be read.");
    fail = false;
    await d.press("again");
    expect(d.lines().length).toBe(2);
  });
});

describe("what a child moved", () => {
  it("says to which locker, by the name it has in a family", async () => {
    const d = await boot("parent");
    await d.line(2);
    await d.line("activity");
    expect(d.body()).toContain("Moved a note to &lt;img");
    expect(d.body()).toContain(">Moved a note to Family Locker<");
    expect(d.body()).toContain(">Moved a note to a locker that is gone now<");
  });
});

describe("a child's note", () => {
  const open = async (o: Parameters<typeof boot>[1] = {}) => {
    const d = await boot("parent", o);
    await d.line(2);
    await d.line("notes");
    await d.line(0);
    return d;
  };

  it("opens, and is edited", async () => {
    const d = await open();
    expect(d.body()).toContain("Maths on Monday");
    await d.press("edit");
    d.el("family-text").value = "Maths on Tuesday";
    d.run("saveFamilyNote()");
    await settle();
    expect(d.writes()).toEqual([["PATCH", `${P}/notes/n1`, { content: "Maths on Tuesday" }]]);
    expect([d.body().includes("Maths on Tuesday"), d.body().includes("<textarea"), d.toasts.at(-1)?.message]).toEqual([true, false, "Note saved"]);
  });

  it.each([["another text", true], ["the same text", false]])("saved with %s: the line to its earlier versions is there: %s", async (_name, earlier) => {
    const d = await open({ earlier: false });
    expect(d.lines()).toEqual([]);
    await d.press("edit");
    d.el("family-text").value = "Maths on Tuesday";
    d.w.earlier = earlier;
    await d.ctx.saveFamilyNote();
    await settle();
    expect(d.lines().map((l) => l[0])).toEqual(earlier ? ["versions"] : []);
  });

  it("keeps what was typed when it was refused, and sends nothing empty", async () => {
    const d = await open({ handle: (r) => (r.method === "PATCH" ? { status: 413, body: { ok: false, code: "too_large" } } : undefined) });
    await d.press("edit");
    d.el("family-text").value = " ";
    await d.ctx.saveFamilyNote();
    expect([d.error(), d.writes()]).toEqual(["A note needs some text.", []]);
    d.el("family-text").value = "long";
    await d.ctx.saveFamilyNote();
    expect([d.error(), d.el("family-text").value, d.body().includes("<textarea")]).toEqual(["That is too long for one note.", "long", true]);
  });

  it("takes no typing while it is saved, and leaves a text that was opened since alone", async () => {
    for (const refused of [false, true]) {
      let go = () => {};
      const d = await open({ handle: (r) => (r.method === "PATCH" ? new Promise((done) => { go = () => done(refused ? { status: 413, body: { ok: false, code: "too_large" } } : { body: { ok: true } }); }) : undefined) });
      await d.press("edit");
      d.el("family-text").value = "First";
      const saving = d.ctx.saveFamilyNote();
      await settle();
      expect([d.el("family-text").readOnly, d.el("family-save").disabled]).toEqual([true, true]);
      d.ctx.cancelFamilyEdit();
      await d.press("edit");
      d.el("family-text").value = "Second";
      go();
      await saving;
      expect([d.run("!!familyAt.editing"), d.body().includes("<textarea"), d.el("family-text").readOnly, d.error()]).toEqual([true, true, false, ""]);
      expect(d.toasts.at(-1)?.message).toBe(refused ? "That is too long for one note." : "Note saved");
    }
  });

  it("Escape and Back leave the text, not the page", async () => {
    const d = await open();
    for (const leave of [() => d.ctx.familyEditKey({ key: "Escape", preventDefault() {}, stopPropagation() {} }), () => d.ctx.backFamily()]) {
      await d.press("edit");
      leave();
      expect([d.title(), d.body().includes("<textarea")]).toEqual(["Note", false]);
    }
  });

  it("shows its earlier versions behind one line, and brings one back", async () => {
    const d = await open();
    expect(d.lines()).toEqual([["versions", "Earlier versions", ""]]);
    await d.line("versions");
    expect([d.title(), d.el("family-back-name").textContent]).toEqual(["Earlier versions", "Note"]);
    expect(d.lines().map((l) => l[2])).toEqual(["Kim", "You"]);
    expect(d.lines()[0][1]).toMatch(/^Until \w/);
    await d.press("more");
    expect([d.sent.at(-1)!.path + new URL(d.sent.at(-1)!.url).search, d.lines().at(-1)![2]]).toEqual([`${P}/notes/n1/versions?before=4`, "Somebody else"]);
    await d.line(0);
    expect([d.title(), d.sent.at(-1)!.path, d.el("family-back-name").textContent]).toEqual(["Earlier version", `${P}/notes/n1/versions/7`, "Earlier versions"]);
    expect(d.body()).toContain("&lt;img");
    expect(d.body()).not.toContain("<img");
    expect(d.body()).toContain("Changed then by: Kim.");
    d.w.content = "What it said before";
    await d.press("version-back");
    expect(d.writes()).toEqual([["POST", `${P}/notes/n1/versions/7/restore`, undefined]]);
    expect([d.title(), d.body().includes("What it said before"), d.toasts.at(-1)?.message]).toEqual(["Note", true, "The earlier version is back"]);
    d.ctx.backFamily();
    expect(d.lines()[0][1]).toBe("What it said before");
  });

  it("each Back goes to the line that led on, and nothing of a version stays after leaving", async () => {
    const d = await open();
    await d.line("versions");
    await d.line(1);
    d.ctx.backFamily();
    expect([d.title(), d.el("family-line-1").focused > 0]).toEqual(["Earlier versions", true]);
    d.ctx.backFamily();
    expect([d.title(), d.el("family-line-versions").focused > 0]).toEqual(["Note", true]);
    await d.line("versions");
    await d.line(0);
    d.ctx.forgetFamily();
    empty(d);
    expect(d.body()).not.toContain("&lt;img");
  });

  it("a version that could not be brought back stays on screen; to read only, or without versions, nothing is offered", async () => {
    const d = await open({ handle: (r) => (r.method === "POST" ? { status: 409, body: { ok: false, code: "changed" } } : undefined) });
    await d.line("versions");
    await d.line(0);
    await d.press("version-back");
    expect([d.title(), d.error(), d.el("family-version-back").disabled]).toEqual(["Earlier version", "Something changed meanwhile. Try again.", false]);
    const reads = await open({ may: { edit: false, remove: false } });
    await reads.line("versions");
    await reads.line(0);
    expect([reads.body().includes("&lt;img"), reads.body().includes("family-version-back")]).toEqual([true, false]);
    expect((await open({ earlier: false })).lines()).toEqual([]);
  });

  it("goes to the trash after a question, and leaves the list", async () => {
    const d = await open();
    await d.press("delete");
    expect(d.writes()).toEqual([]);
    await d.confirm();
    expect([d.writes(), d.title(), d.lines().map((l) => l[1])]).toEqual([[["DELETE", `${P}/notes/n1`, undefined]], "Notes", ["Book list"]]);
  });

  it("does not promise the trash for certain, and says when a note was too large for it", async () => {
    const d = await open({ handle: (r) => (r.method === "DELETE" ? { body: { ok: true, trash: false, retention_days: 14 } } : undefined) });
    await d.press("delete");
    expect(d.el("confirm-body").textContent).toContain("If it is too large for the trash, it is deleted for good.");
    await d.confirm();
    expect(d.toasts.at(-1)?.message).toBe("It was too large for the trash, so it is deleted for good.");
  });

  it("a synced note says why it cannot be edited; somebody else's note offers nothing", async () => {
    const synced = await open({ may: { edit: false, remove: true } });
    expect(synced.body()).toContain("This note comes from a connected service, so change it there.");
    expect([synced.body().includes("family-edit"), synced.body().includes("family-delete")]).toEqual([false, true]);
    const other = await open({ may: { edit: false, remove: false } });
    expect(other.body()).toContain("You can read this, but not change it.");
    expect(other.body()).not.toMatch(/family-edit|family-delete/);
  });
});

describe("trash and apps", () => {
  it("brings a note back with the mark of that deletion", async () => {
    const d = await boot("parent");
    await d.line(2);
    await d.line("trash");
    expect(d.body()).toContain("Kim deleted it");
    expect(d.body()).toContain("You deleted it");
    await d.press("back-0");
    expect(d.writes()).toEqual([["POST", `${P}/trash/t1/restore`, { nonce: "nn" }]]);
    expect([d.body().includes("&lt;img"), d.body().includes("Two")]).toEqual([false, true]);
  });

  it("reads the second, empty part of the apps by itself, so no button leads to nothing", async () => {
    const d = await boot("parent", { handle: (r: any) => (r.path === `${P}/apps` && !new URL(r.url).searchParams.get("after") ? { body: { ok: true, next: "owner:", apps: [{ id: "a9", name: "Claude", site: "claude.ai", connectedAt: DAY, approvedWith: "passkey", last_used_at: null }] } } : undefined) } as any);
    await d.line(2);
    await d.line("apps");
    expect([d.body().includes("Claude"), d.body().includes("&lt;img"), d.body().includes("family-more")]).toEqual([true, true, false]);
  });

  it("speaks of 90 days without use only when it was connected that long ago", async () => {
    const d = await boot("parent");
    const row = (days: number) => d.ctx.familyAppRow({ id: "a", name: "Claude", site: "claude.ai", connectedAt: Date.now() - days * 864e5, last_used_at: null }, 0);
    expect([row(1), row(89)].every((r) => r.includes("no use seen yet"))).toBe(true);
    expect(row(91)).toContain("no use seen in 90 days");
  });

  it("says when a disconnected app could come back", async () => {
    const d = await boot("parent", { handle: (r: any) => (r.method === "DELETE" ? { body: { ok: true, name: "Claude", mayReturn: true } } : undefined) } as any);
    await d.line(2);
    await d.line("apps");
    d.ctx.askDisconnectFamilyApp(0);
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toContain("The app could come back");
  });

  it("disconnects an app only after a question", async () => {
    const d = await boot("parent");
    await d.line(2);
    await d.line("apps");
    expect(d.body()).toContain("no use seen yet");
    d.ctx.askDisconnectFamilyApp(0);
    expect(d.writes()).toEqual([]);
    expect(d.el("confirm-body").textContent).toContain("of Kim’s, until it is connected again. What it saved stays.");
    await d.confirm();
    expect([d.writes(), d.body().includes("No AI app is connected.")]).toEqual([[["DELETE", `${P}/apps/a1`, undefined]], true]);
  });
});

describe("nothing stays for the next one", () => {
  const onNote = async (o: Parameters<typeof boot>[1] = {}) => {
    const d = await boot("parent", o);
    await d.line(2);
    await d.line("notes");
    await d.line(0);
    return d;
  };
  const ways: [string, (d: any) => unknown][] = [
    ["another section", (d) => d.ctx.showSettingsSection("general")],
    ["closing Settings", (d) => d.ctx.closeSettings()],
    ["a sign-in that ended", (d) => d.ctx.hideSecrets()],
    ["the next person", (d) => d.ctx.startOver()],
    ["a company from now on", (d) => { d.w.words = "work"; return d.ctx.loadTeams(); }],
    ["no parent any more", (d) => { d.w.who = "adult"; return d.ctx.loadTeams(); }],
  ];
  it.each(ways)("%s, also with a text open", async (_name, leave) => {
    for (const editing of [false, true]) {
      const d = await onNote();
      if (editing) await d.press("edit");
      await leave(d);
      await settle();
      empty(d);
    }
  });

  it("a question about a child goes too, and the answer of the person before is not sent", async () => {
    const d = await boot("parent");
    await d.line(2);
    await d.line("apps");
    d.ctx.askDisconnectFamilyApp(0);
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(true);
    d.ctx.hideSecrets();
    expect([d.el("confirm-dialog").classList.contains("open"), d.el("confirm-body").textContent]).toEqual([false, ""]);
    await d.confirm();
    expect(d.writes()).toEqual([]);
  });

  it("an answer that comes late lands nowhere", async () => {
    let free = () => {};
    const wait = new Promise<void>((r) => { free = r; });
    const d = await boot("parent", { handle: async (r) => { if (r.path === `${P}/notes`) await wait; return undefined; } });
    await d.line(2);
    await d.line("notes");
    d.ctx.closeSettings();
    free();
    await settle();
    empty(d);
  });

  it("a child who is not there any more: said, and back to the list as it is now", async () => {
    let gone = false;
    const d = await boot("parent", { handle: (r) => (gone && r.path.startsWith(P) ? { status: 404, body: "Not found" } : undefined) });
    await d.line(2);
    gone = true;
    await d.line("notes");
    await settle();
    expect([d.toasts.at(-1)?.message, d.title()]).toEqual(["That is not here any more.", "Family Controls"]);
  });

  it("a text that is being typed stays when the note cannot be found, by this Worker or by an older one", async () => {
    let gone = false;
    const d = await onNote({ handle: (r) => (gone && r.method === "PATCH" ? { status: 404, body: "Not found" } : undefined) });
    await d.press("edit");
    d.el("family-text").value = "Half an hour of typing.";
    gone = true;
    await d.ctx.saveFamilyNote();
    expect([d.el("family-text").value, d.el("family-error").textContent, d.el("family-save").disabled])
      .toEqual(["Half an hour of typing.", "Nothing was changed. This page may be out of date: copy what you typed, then reload it.", false]);
  });

  it("its own item in the menu goes back to the start", async () => {
    const d = await onNote();
    await d.ctx.showSettingsSection("family");
    expect([d.title(), d.lines().length]).toEqual(["Family Controls", 2]);
  });

  it("the same person who signs in again finds the page, from its start", async () => {
    const d = await onNote();
    d.ctx.hideSecrets();
    await d.ctx.loadTeams();
    await settle();
    expect([d.title(), d.lines().length]).toEqual(["Family Controls", 2]);
  });
});

describe("the question", () => {
  const card = (html: string, id: string) => new RegExp(`<button class="([^"]*)" id="${id}"[^>]*>`).exec(html)!;

  it("is told in full, as the Worker words it", async () => {
    expect(HTML).toContain(`<p data-i18n="family.question">${CHILD_QUESTION}</p>`);
    const d = await boot("asked", { first: null });
    expect(d.run("t('family.question')")).toBe(CHILD_QUESTION);
    expect([d.el("family-question").hidden, d.el("family-question-sign-in").hidden]).toEqual([false, true]);
  });

  it("Yes and No weigh the same, and neither is picked", async () => {
    const [yes, no] = ["family-yes", "family-no"].map((id) => card(HTML, id));
    expect(yes[1]).toBe(no[1]);
    expect(yes[0] + no[0]).not.toMatch(/autofocus|primary|danger/);
    const d = await boot("asked", { first: null });
    expect([d.el("family-yes").focused, d.el("family-no").focused]).toEqual([0, 0]);
  });

  it.each([[true, "child", "You said yes. Yours is a child account now."], [false, "adult", "You said no. Nothing changed."]] as [boolean, Who, string][])("an answer is sent once and ends it: %s", async (yes, after, said) => {
    const d = await boot("asked", { first: null });
    d.w.who = after;
    await d.ctx.answerFamily(yes);
    expect([d.writes(), d.el("family-question").hidden, d.toasts.at(-1)?.message]).toEqual([[["POST", "/family/me/answer", { yes }]], true, said]);
    expect(d.el("settings-nav-family").hidden).toBe(true);
  });

  it("an answer that did not arrive leaves the question", async () => {
    const d = await boot("asked", { first: null, handle: (r) => (r.method === "POST" && r.path === "/family/me/answer" ? { status: 500, body: {} } : undefined) });
    await d.ctx.answerFamily(true);
    expect([d.el("family-question").hidden, d.el("family-question-error").hidden, d.el("family-yes").disabled]).toEqual([false, false, false]);
  });

  it("with a token it says that a question waits, and not which", async () => {
    const d = await boot("askedToken", { first: null });
    expect([d.el("family-question").hidden, d.el("family-question-sign-in").hidden]).toEqual([true, false]);
    for (const who of ["child", "parent", "owner", "token", "adult"] as Who[]) {
      const other = await boot(who, { first: null });
      expect([who, other.el("family-question").hidden, other.el("family-question-sign-in").hidden]).toEqual([who, true, true]);
    }
  });
});

describe("an account that cannot delete for good", () => {
  it.each([["en", "This is too large for the trash, and this account cannot delete anything for good."], ["it", "È troppo grande per il cestino, e questo account non può eliminare nulla per sempre."]] as const)("hears why its note stays: %s", async (locale, said) => {
    const d = await boot("child", { first: null, locale, handle: (r) => (r.path === "/forget" ? { status: 403, body: { ok: false, code: "not_allowed", error: TOO_LARGE_FOR_TRASH } } : undefined) });
    if (locale === "en") expect(said).toBe(TOO_LARGE_FOR_TRASH);
    d.run("pendingForgetId = 'n1'; allEntries = [{ id: 'n1' }]");
    await d.run("confirmForget(false, () => {})");
    expect([d.toasts.at(-1)?.message.endsWith(said), d.run("allEntries.length")]).toEqual([true, 1]);
  });
});

describe("a new person who is a child", () => {
  it("only the owner of a family is offered it, and it is sent as such", async () => {
    const d = await boot("owner", { first: null });
    expect(d.el("team-add-role").innerHTML).toContain(`<option value="child"`);
    d.el("team-add-role").value = "child";
    d.ctx.renderFamilyAddNote();
    expect(d.el("family-add-note").hidden).toBe(false);
    d.el("team-add-name").value = "Kit";
    d.el("team-add-email").value = "kit@quillberry.example";
    await d.ctx.submitNewMember();
    expect(d.sent.find((r) => r.method === "POST" && r.path === "/team/members")?.body).toMatchObject({ name: "Kit", role: "member", child: true });
    d.w.words = "work";
    await d.ctx.loadTeams();
    await settle();
    expect(d.el("team-add-role").innerHTML).not.toContain("child");
    expect((await boot("parent", { first: null })).el("team-add-role").innerHTML).not.toContain("child");
  });

  it("a refusal has its own sentence", async () => {
    const d = await boot("owner", { first: null, handle: (r) => (r.method === "POST" && r.path === "/team/members" ? { status: 409, body: { ok: false, code: "not_family" } } : undefined) });
    d.el("team-add-role").value = "child";
    d.el("team-add-name").value = "Kit";
    d.el("team-add-email").value = "kit@quillberry.example";
    await d.ctx.submitNewMember();
    expect(d.el("team-add-error").textContent).toContain("This is only for a family.");
  });
});
