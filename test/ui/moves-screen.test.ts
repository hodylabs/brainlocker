/** Settings > Lockers > Merge, and Settings > Security > When somebody leaves. The answers have the shapes of src/moves and src/leavers. */
import { describe, expect, it } from "vitest";
import { lockersBody, type StubTeam } from "./_lockers-stub";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const DAY = 86_400_000;
const NOW = Date.now();
type Handle = (r: Sent) => Reply | undefined | Promise<Reply | undefined>;
const TEAMS: StubTeam[] = [
  { id: "ws-all", name: "Quillberry", root: true, memberCount: 4, role: "owner" },
  { id: "ws-shop", name: "Shop <b>", memberCount: 2, role: "owner" },
  { id: "ws-yard", name: "Yard", memberCount: 3, role: "owner" },
  { id: "ws-other", name: "Other", memberCount: 3, role: "member" },
];
const lockersWith = (kept?: boolean) => {
  const body = lockersBody(TEAMS);
  return { ...body, lockers: body.lockers.map((l) => (l.kind === "personal" && kept ? { ...l, keptIfRemoved: true } : l)) };
};
const PREVIEW = {
  ok: true, from: { id: "ws-shop", name: "Shop <b>" }, to: { id: "ws-yard", name: "Yard" }, seen: "s1", undo_days: 30, notes: 12, doubled: 1, trash: 0, skills: 0, skills_renamed: [],
  projects: 1, projects_joined: [{ name: "Till", into: "Till" }], will_read_from: [{ id: "u1", name: "Bram <i>", manages: true }], will_join: [{ id: "u2", name: "Suki" }, { id: "u3", name: "Tobin", by_group: true }],
  apps: [], keys_ended: [{ name: "till", person: "Suki", kind: "script" }], groups: [], webhooks: 0, requests: 0, retention: null, backup: null,
};
const merge = (more = {}) => ({ id: "m1", from: { id: "ws-shop", name: "Shop <b>" }, to: { id: "ws-yard", name: "Yard" }, at: NOW, until: NOW + 30 * DAY, state: "moved", can_undo: true, moved: 12, doubled: 1, with_authors: 0, skills_renamed: [], ...more });
const KEPT = [{ id: "p1", name: "Tobin <b>", removed_at: NOW - DAY, notes: 5 }, { id: "p2", name: "", removed_at: NOW, notes: 0 }];

async function boot(o: { section?: string; handle?: Handle; on?: boolean; kept?: unknown[]; available?: boolean; owner?: boolean; locale?: "it"; keptIfRemoved?: boolean; stored?: Record<string, string>; token?: boolean } = {}) {
  const state = { on: o.on ?? true, kept: o.kept ?? KEPT };
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok", ...o.stored },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "usr-me", name: "Olga", settingsOwner: o.owner ?? true } } };
      if (r.path === "/health") return { body: { ok: true, team: true } };
      if (r.path === "/config") return { body: { ok: true, config: {}, defaults: {} } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: true } };
      if (r.path === "/lockers") return { body: lockersWith(o.keptIfRemoved) };
      if (r.path === "/team/members") return { body: { ok: true, members: [{ userId: "usr-me", name: "Olga" }, { userId: "u1", name: "Bram" }, { userId: "u2", name: "Suki" }, { userId: "u3", name: "Gone", suspended: true }] } };
      if (r.path === "/moves" && r.method === "GET") return { body: { ok: true, moves: [] } };
      if (r.path === "/moves/preview") return { body: PREVIEW };
      if (r.path === "/leavers" || r.path === "/leavers/settings") {
        if (r.method === "POST") state.on = r.body.on;
        return { body: { ok: true, available: o.available ?? true, on: state.on, can_change: true, kept: state.kept, moves: [] } };
      }
      if (r.path === "/leavers/preview") return { body: { ok: true, person: KEPT[0], to: r.url.includes("to=") ? { id: "ws-yard", name: "Yard" } : null, seen: "s2", undo_days: 30, notes: 5, stays: { trash: 2, skills: 0 }, will_read: [{ id: "u1", name: "Bram" }], retention: null } };
      return { body: { ok: true } };
    },
  });
  d.run("moveWait = 0");
  if (!o.token) d.run("AUTH_TOKEN = SESSION_AUTH");
  await d.ctx.openSettings(o.section ?? "teams");
  for (let i = 0; i < 6; i++) await settle();
  const sent = (method: string, path: string) => d.sent.filter((r) => r.method === method && r.path === path);
  const text = (id: string) => d.el(id).innerHTML.replace(/<[^>]*>/g, "|");
  return { ...d, post: (path: string) => sent("POST", path).map((r) => r.body), get: (path: string) => sent("GET", path).map((r) => r.url.split("?")[1]), text, line: () => /id="org-line-leavers"[^]*?summary( org-warn)?">([^<]*)</.exec(d.el("security-lines").innerHTML)?.[2] };
}
const confirm = async (d: Awaited<ReturnType<typeof boot>>) => { await d.confirm(); for (let i = 0; i < 4; i++) await settle(); };

describe("merging two lockers", () => {
  it("is offered on a locker this person runs, never on the company's", async () => {
    const d = await boot();
    const offered = (id: string) => { d.ctx.openTeamPane(id); return d.el("team-one-lines").innerHTML.includes(`openMerge('${id}')`); };
    expect(["ws-all", "ws-shop", "ws-yard"].map(offered)).toEqual([false, true, true]);
    d.ctx.openMerge("ws-shop");
    expect([...d.el("merge-to").innerHTML.matchAll(/value="([^"]*)"/g)].map((m: string[]) => m[1])).toEqual(["", "ws-all", "ws-yard"]);
    expect([d.el("teams-list").hidden, d.el("teams-page").hidden]).toEqual([true, false]);
  });

  it("says what happens first, only what applies, and merges exactly that without the unticked people", async () => {
    let moves: unknown[] = [];
    const d = await boot({ handle: (r) => (r.path !== "/moves" ? undefined : r.method === "POST" ? { body: { ok: true, ...(moves = [merge()])[0] as object } } : { body: { ok: true, moves } }) });
    d.ctx.openMerge("ws-shop");
    await d.ctx.submitMerge();
    expect([d.el("merge-error").textContent, d.get("/moves/preview")]).toEqual(["Choose a locker", []]);
    d.el("merge-to").value = "ws-yard";
    d.ctx.changeMergeTarget();
    await d.ctx.submitMerge();
    expect([d.get("/moves/preview"), d.post("/moves")]).toEqual([["from=ws-shop&to=ws-yard"], []]);
    const said = d.text("merge-preview");
    for (const part of ["12 notes come along.", "1 of them is in Yard already", "Both have a project Till.", "Bram &lt;i&gt; (can manage lockers)", "Tobin (in it through a directory group)", "Script key till of Suki stops working.", "You can undo this until"]) expect(said).toContain(part);
    for (const part of ["trash", "webhook", "backup", "0 "]) expect(said).not.toContain(part);
    expect(d.el("merge-go").textContent).toBe("Merge Shop <b> into Yard");
    d.el("merge-join-0").checked = false;
    d.el("merge-join-1").checked = true;
    await d.ctx.submitMerge();
    expect(d.post("/moves")).toEqual([{ from: "ws-shop", to: "ws-yard", leave: ["u2"], seen: "s1" }]);
    expect([d.el("teams-page").hidden, d.toasts.at(-1)?.message]).toEqual([true, "Everything has moved"]);
    expect(d.text("settings-moves")).toContain("Shop &lt;b&gt; into Yard");
  });

  it("says what becomes of the scheduled backup, and nothing for a word it does not know", async () => {
    for (const [backup, says] of [["moves", /goes on with Yard/], ["stops", /are not in the scheduled backup any more/], ["ends", /The whole scheduled backup stops.*pick lockers in the backup settings/], ["later", null]] as const) {
      const d = await boot({ handle: (r) => (r.path === "/moves/preview" ? { body: { ...PREVIEW, backup } } : undefined) });
      d.ctx.openMerge("ws-shop");
      d.el("merge-to").value = "ws-yard";
      await d.ctx.submitMerge();
      expect(d.text("merge-preview")).toContain("12");
      if (says) expect(d.text("merge-preview")).toMatch(says); else expect(d.text("merge-preview")).not.toMatch(/backup/);
    }
  });

  it("another locker takes the preview away, also one that answers late", async () => {
    let go = () => {};
    const d = await boot({ handle: (r) => (r.path === "/moves/preview" ? new Promise((done) => { go = () => done({ body: PREVIEW }); }) : undefined) });
    d.ctx.openMerge("ws-shop");
    d.el("merge-to").value = "ws-yard";
    const asked = d.ctx.submitMerge();
    await settle();
    d.el("merge-to").value = "ws-all";
    d.ctx.changeMergeTarget();
    go();
    await asked;
    expect([d.el("merge-preview").innerHTML, d.el("merge-go").textContent]).toEqual(["", "See what happens"]);
  });

  it("has a sentence for every refusal, and asks again when somebody joined since", async () => {
    let reply: Reply = { status: 500, body: {} };
    const d = await boot({ handle: (r) => (r.path === "/moves" && r.method === "POST" ? reply : undefined) });
    const codes = { sign_in_first: /^For this, sign in/, changed: /lockers changed since/, locker_closed: /is off/, merge_open: /can still be undone/, team_busy: /still being moved/, on_hold: /being kept for now.*stay/, too_late: /no longer be undone/ };
    for (const [code, words] of Object.entries(codes)) {
      reply = { status: 409, body: { ok: false, error: "raw", code } };
      d.ctx.openMerge("ws-shop");
      d.el("merge-to").value = "ws-yard";
      await d.ctx.submitMerge();
      d.el("merge-join-0").checked = d.el("merge-join-1").checked = true;
      await d.ctx.submitMerge();
      expect(d.el("merge-error").textContent, code).toMatch(words);
      expect(d.el("merge-go").textContent === "See what happens", code).toBe(code === "changed");
    }
    reply = { status: 403, body: { ok: false, error: "raw" } };
    d.ctx.openMerge("ws-shop");
    d.el("merge-to").value = "ws-yard";
    await d.ctx.submitMerge();
    await d.ctx.submitMerge();
    expect(d.el("merge-error").textContent).toMatch(/^For this, sign in with single sign-on, or with a passkey/);
  });

  it("goes on by itself until it is done, also one it finds unfinished", async () => {
    let left = 3;
    const step = (): Reply => (--left > 0 ? { status: 202, body: { ok: true, ...merge({ state: "moving", can_undo: false }), left } } : { body: { ok: true, ...merge() } });
    const d = await boot({ handle: (r) => (r.path === "/moves/continue" ? step() : r.path === "/moves" ? { body: { ok: true, moves: [merge({ state: left > 0 ? "moving" : "moved", can_undo: left <= 0 })] } } : undefined) });
    for (let i = 0; i < 40 && left > 0; i++) await new Promise((done) => setTimeout(done, 5));
    for (let i = 0; i < 6; i++) await settle();
    expect(d.post("/moves/continue")).toEqual([{ id: "m1" }, { id: "m1" }, { id: "m1" }]);
    expect(d.text("settings-moves")).toContain("Can be undone until");
  });

  it("stops and says why when a legal hold starts, and does not ask on", async () => {
    const d = await boot({ handle: (r) => (r.path === "/moves/continue" ? { status: 202, body: { ok: true, ...merge({ state: "moving", can_undo: false }), left: 4, code: "on_hold", message: "raw" } } : r.path === "/moves" ? { body: { ok: true, moves: [merge({ state: "moving", can_undo: false })] } } : undefined) });
    await new Promise((done) => setTimeout(done, 30));
    expect(d.post("/moves/continue")).toHaveLength(1);
    expect(d.text("settings-moves")).toContain("This is being kept for now. Ask the owner. What has not moved yet");
  });

  it("says what comes back and what does not before it undoes, and makes final after a question", async () => {
    const undo = { ok: true, ...merge(), back: 11, with_authors: 1, gone: 0, moved_on: 2, people_back: 1, people_not_back: 0, people_joined: 0 };
    let now = merge();
    const d = await boot({ handle: (r) => (r.path === "/moves" ? { body: { ok: true, moves: [now] } } : r.path === "/moves/undo" ? { body: undo } : r.path === "/moves/finish" ? { body: { ok: true, ...(now = merge({ state: "final", can_undo: false })) } } : undefined) });
    await d.ctx.askUndoMove("/moves", 0);
    const body = d.el("confirm-body").textContent;
    for (const part of ["11 notes go back to Shop <b>.", "1 person is in", "2 notes were moved to another locker", "The last day to undo this is"]) expect(body).toContain(part);
    expect(body).not.toContain("deleted since");
    expect(d.post("/moves/undo")).toEqual([]);
    d.ctx.closeConfirm();
    d.ctx.askFinalMove("/moves", 0);
    await confirm(d);
    expect([d.post("/moves/finish"), d.el("settings-moves").innerHTML]).toEqual([[{ id: "m1" }], ""]);
  });
});

describe("signed in with a token", () => {
  // The Worker refuses each of these to a token, and still answers what only reads.
  const refuse: Handle = (r) => (r.method === "POST" && /^\/(moves|leavers)/.test(r.path) ? { status: 403, body: { ok: false, code: "sign_in_first", error: "Sign in" } } : undefined);
  const SAID = "For this, sign in with single sign-on, or with a passkey or Google if single sign-on is not set up here.";

  it("merging says to sign in before anything can be chosen", async () => {
    const d = await boot({ token: true, handle: refuse });
    d.ctx.openMerge("ws-shop");
    expect([d.el("merge-error").textContent, d.el("merge-error").hidden, d.el("merge-to").disabled, d.el("merge-go").disabled]).toEqual([SAID, false, true, true]);
    await d.ctx.submitMerge();
    expect([d.get("/moves/preview"), d.post("/moves")]).toEqual([[], []]);
    d.run("AUTH_TOKEN = SESSION_AUTH");
    d.ctx.openMerge("ws-shop");
    expect([d.el("merge-error").hidden, d.el("merge-to").disabled, d.el("merge-go").disabled]).toEqual([true, false, false]);
  });

  it("a merge and a shared My Locker say it where undoing and making final would be", async () => {
    const shared = merge({ id: "m2", person: KEPT[0] });
    const d = await boot({ token: true, section: "security", handle: (r) => refuse(r) ?? (r.path === "/moves" ? { body: { ok: true, moves: [merge()] } } : r.path === "/leavers" ? { body: { ok: true, available: true, on: true, can_change: true, kept: KEPT, moves: [shared] } } : undefined) });
    await d.ctx.loadMerges();
    for (const id of ["settings-moves", "leavers-moves"]) {
      expect(d.text(id), id).toContain(SAID);
      expect(d.el(id).innerHTML, id).not.toContain("<button");
    }
  });

  it("the page about removed people says it once at the switch and in each row, without buttons", async () => {
    const d = await boot({ token: true, section: "security", handle: refuse });
    expect([d.el("leavers-toggle").disabled, d.el("leavers-note").textContent, d.el("leavers-note").hidden]).toEqual([true, SAID, false]);
    expect(d.text("leavers-list")).toContain(SAID);
    expect(d.el("leavers-list").innerHTML).not.toContain("<button");
    expect(d.sent.filter((r) => r.method === "POST" && /^\/(moves|leavers)/.test(r.path))).toEqual([]);
  });

  it("a passkey where the Worker says it is not enough is told the same, and a Worker that says nothing about it is as before", async () => {
    const say = (may_change?: boolean): Handle => (r) => (r.path === "/moves" && r.method === "GET" ? { body: { ok: true, moves: [merge()], may_change } } : r.path === "/leavers" ? { body: { ok: true, available: true, on: true, can_change: true, kept: KEPT, moves: [merge({ id: "m2", person: KEPT[0] })], may_change } } : undefined);
    for (const [may, told] of [[false, true], [true, false], [undefined, false]] as const) {
      const d = await boot({ section: "security", handle: say(may) });
      d.ctx.openMerge("ws-shop"); // Open before the list was read.
      await d.ctx.loadMerges();
      expect([d.el("merge-go").disabled, d.el("merge-to").disabled, d.el("merge-error").textContent, d.el("leavers-toggle").disabled], String(may)).toEqual([told, told, told ? SAID : "", told]);
      for (const id of ["settings-moves", "leavers-moves", "leavers-list"]) expect([d.text(id).includes(SAID), d.el(id).innerHTML.includes("<button")], `${id} ${may}`).toEqual([told, !told]);
    }
  });

  it("a list that is read again leaves the merge that is being filled in alone", async () => {
    const d = await boot();
    d.ctx.openMerge("ws-shop");
    d.el("merge-to").value = "ws-yard";
    await d.ctx.submitMerge();
    await d.ctx.loadMerges();
    expect(d.run("!!mergeSeen")).toBe(true);
  });

  it("and with a session all of it is there", async () => {
    const d = await boot({ section: "security" });
    expect([d.el("leavers-toggle").disabled, d.el("leavers-list").innerHTML.includes("deleteLeaver(0)"), d.text("leavers-list").includes(SAID)]).toEqual([false, true, false]);
  });
});

describe("a merge and a sharing at once", () => {
  const moving = merge({ state: "moving", can_undo: false });
  const sharing = { ...merge({ id: "l1", state: "moving", can_undo: false }), person: KEPT[0] };
  it("both go on after a reload, also when one is done first", async () => {
    let done = false;
    const d = await boot({
      handle: (r) => (r.path === "/moves" ? { body: { ok: true, moves: [done ? merge() : moving] } } : r.path === "/leavers" ? { body: { ok: true, available: true, on: true, can_change: true, kept: [], moves: [sharing] } }
        : r.path === "/moves/continue" ? (done ? { body: { ok: true, ...merge() } } : { status: 500, body: { ok: false } })
          : r.path === "/leavers/continue" ? { status: 500, body: { ok: false } } : undefined),
    });
    await d.ctx.loadLeavers();
    for (let i = 0; i < 6; i++) await settle();
    const kept = () => (d.session.get("sb_moves") ?? "").split(" ").sort();
    expect(kept()).toEqual(["/leavers", "/moves"]);
    done = true;
    d.sent.length = 0;
    d.ctx.resumeMoves();
    for (let i = 0; i < 10; i++) await settle();
    expect(d.sent.filter((r) => r.method === "GET").map((r) => r.path)).toEqual(expect.arrayContaining(["/moves", "/leavers"]));
    expect(kept()).toEqual(["/leavers"]);
    d.ctx.forgetOrganization();
    expect(d.session.get("sb_moves")).toBeUndefined();
  });

  it.each([["the page of a locker", (d: any) => d.ctx.openTeamPane("ws-yard")], ["the merge page", (d: any) => d.ctx.openMerge("ws-shop")]])("the question about undoing does not open over %s", async (_name, go) => {
    let answer = (_: Reply) => {};
    const d = await boot({ handle: (r) => (r.path === "/moves" ? { body: { ok: true, moves: [merge()] } } : r.path === "/moves/undo" ? new Promise<Reply>((done) => { answer = done; }) : undefined) });
    const asking = d.ctx.askUndoMove("/moves", 0);
    await settle();
    go(d);
    answer({ body: { ok: true, ...merge(), back: 11, with_authors: 1, gone: 0, moved_on: 0, people_back: 0, people_not_back: 0, people_joined: 0 } });
    await asking;
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(false);
  });
});

/** The Worker's question: it is asked until the yes names everybody who waits. One more waits from the second time on. */
const WAITING = ['["k1"]', '["k1","k2"]'];
const untilNamed = (path: string, method: string): Handle => {
  let asked = 0;
  return (r) => {
    if (r.path !== path || r.method !== method || r.body.on) return undefined;
    const seen = WAITING[Math.min(asked++, 1)];
    return r.body.erase === seen ? undefined : { status: 409, body: { ok: false, code: "leavers_waiting", error: "raw", seen } };
  };
};

describe("when somebody leaves", () => {
  it("lists a name, a day and a number, and only its place in what a click runs", async () => {
    const d = await boot({ section: "security" });
    expect(d.line()).toBe("2 wait");
    const html = d.el("leavers-list").innerHTML;
    for (const part of ["Tobin &lt;b&gt;", "5 notes", "somebody who was removed", "0 notes"]) expect(html).toContain(part);
    expect([...html.matchAll(/data-onclick="([^"]*)"/g)].map((m: string[]) => m[1])).toEqual(["openLeaverShare(0, true)", "openLeaverShare(0, false)", "returnLeaver(0)", "deleteLeaver(0)", "returnLeaver(1)", "deleteLeaver(1)"]);
  });

  it("is no line in a family, and only the owner's switch works", async () => {
    expect((await boot({ section: "security", available: false, kept: [] })).line()).toBeUndefined();
    const admin = await boot({ section: "security", owner: false });
    expect([admin.line(), admin.el("leavers-toggle").disabled]).toEqual(["2 wait", true]);
    await admin.ctx.saveLeavers(false);
    expect(admin.post("/leavers/settings")).toEqual([]);
  });

  it("asks before turning off deletes what waits, with their number, and again when somebody else waits by then", async () => {
    const d = await boot({ section: "security", handle: untilNamed("/leavers/settings", "POST") });
    await d.ctx.saveLeavers(false);
    expect([d.post("/leavers/settings"), d.el("leavers-toggle").checked]).toEqual([[{ on: false }], true]);
    expect(d.el("confirm-body").textContent).toContain("The My Locker of 1 removed person is deleted for good.");
    await confirm(d);
    expect([d.post("/leavers/settings").slice(1), d.el("leavers-toggle").checked]).toEqual([[{ on: false, erase: WAITING[0] }], true]);
    expect([d.el("confirm-dialog").classList.contains("open"), d.el("confirm-body").textContent]).toEqual([true, expect.stringContaining("The My Lockers of 2 removed people are deleted for good.")]);
    await confirm(d);
    expect([d.post("/leavers/settings").slice(2), d.el("leavers-toggle").checked, d.el("confirm-dialog").classList.contains("open")]).toEqual([[{ on: false, erase: WAITING[1] }], false, false]);
  });

  it("shares in a new locker with the people who were ticked, after saying who will read", async () => {
    const d = await boot({ section: "security", handle: (r) => (r.path === "/leavers/share" ? { body: { ok: true, id: "l1", person: { id: "p1", name: "Tobin" }, to: { id: "ws-new", name: "From Tobin" }, at: NOW, until: NOW + DAY, state: "moved", can_undo: true, moved: 5, stayed: 1 } } : undefined) });
    await d.ctx.openLeaverShare(0, true);
    expect(d.text("leaver-people-list").replace(/\|+/g, "|")).toBe("|Bram|Suki|");
    await d.ctx.submitLeaverShare();
    expect(d.el("leaver-error").textContent).toBe("Give the new locker a name.");
    d.el("leaver-name").value = " From Tobin ";
    d.el("leaver-pick-0").checked = true;
    d.el("leaver-pick-1").checked = false;
    d.ctx.changeLeaverShare();
    await d.ctx.submitLeaverShare();
    expect([d.get("/leavers/preview"), d.post("/leavers/share")]).toEqual([["id=p1&people=u1"], []]);
    for (const part of ["5 notes come along.", "Bram", "2 notes in the trash"]) expect(d.text("leaver-preview")).toContain(part);
    expect(d.el("leaver-go").textContent).toBe("Share in From Tobin");
    await d.ctx.submitLeaverShare();
    expect(d.post("/leavers/share")).toEqual([{ id: "p1", name: "From Tobin", people: ["u1"] }]);
    expect([d.el("leaver-form").hidden, d.el("leavers-main").hidden]).toEqual([true, false]);
  });

  it("puts them into a locker with what was seen", async () => {
    const d = await boot({ section: "security", handle: (r) => (r.path === "/leavers/share" ? { status: 409, body: { ok: false, code: "already_shared", error: "raw" } } : undefined) });
    await d.ctx.openLeaverShare(0, false);
    d.el("leaver-to").value = "ws-yard";
    await d.ctx.submitLeaverShare();
    await d.ctx.submitLeaverShare();
    expect(d.post("/leavers/share")).toEqual([{ id: "p1", to: "ws-yard", seen: "s2" }]);
    expect(d.el("leaver-error").textContent).toBe("The notes of this person were shared already.");
  });

  it("brings back and deletes only after a question", async () => {
    const d = await boot({ section: "security" });
    d.ctx.returnLeaver(0);
    expect(d.post("/leavers/return")).toEqual([]);
    await confirm(d);
    expect(d.post("/leavers/return")).toEqual([{ id: "p1" }]);
    d.ctx.deleteLeaver(0);
    expect(d.el("confirm-body").textContent).toMatch(/^5 notes are deleted for good/);
    await confirm(d);
    expect(d.post("/leavers/delete")).toEqual([{ id: "p1" }]);
  });

  it("tells everybody on the line of My Locker, and whoever removes a person", async () => {
    const off = await boot();
    const on = await boot({ keptIfRemoved: true });
    expect(off.el("settings-lockers").innerHTML).not.toContain("If you are removed");
    expect(on.el("settings-lockers").innerHTML).toContain("If you are removed from here, an admin can share its notes with others or delete it.");
    for (const [d, words] of [[off, /deleted|erased|permanently/i], [on, /My Locker with 7 memories waits in Settings, Security, until an admin shares or deletes it/]] as const) {
      d.run(`teamMembers = [{ userId: "u1", name: "Bram", privateEntries: 7 }]`);
      await d.ctx.removeTeamMember("u1");
      expect(d.el("confirm-body").textContent).toMatch(words);
    }
    expect(off.el("confirm-body").textContent).not.toContain("waits");
  });
});

it("removes a person only on the terms the question named", async () => {
  for (const [keptIfRemoved, sent] of [[false, { id: "u1" }], [true, { id: "u1", keep: true }]] as const) {
    const d = await boot({ keptIfRemoved, handle: (r) => (r.path === "/team/members/remove" && r.body.keep ? { status: 409, body: { ok: false, code: "not_kept", error: "raw" } } : undefined) });
    d.run(`teamMembers = [{ userId: "u1", name: "Bram", privateEntries: 7 }]`);
    await d.ctx.removeTeamMember("u1");
    await confirm(d);
    expect(d.post("/team/members/remove")).toEqual([sent]);
    if (keptIfRemoved) expect(d.toasts.at(-1)?.message).toMatch(/^Nobody was removed/);
  }
});

describe("choosing a family while a My Locker waits", () => {
  it("asks first, sends back who was asked about, and asks again when somebody else waits by then", async () => {
    const d = await boot({ handle: untilNamed("/config", "PATCH") });
    const patches = () => d.sent.filter((r) => r.path === "/config" && r.method === "PATCH").map((r) => r.body);
    const select = d.el("settings-locker-words");
    select.value = "family";
    await d.ctx.saveLockerWords(select);
    expect([patches(), select.value, d.toasts, d.el("confirm-title").textContent]).toEqual([[{ LOCKER_WORDS: "family" }], "work", [], "Change to a family?"]);
    await confirm(d);
    expect([patches().slice(1), select.value, d.toasts, d.el("confirm-dialog").classList.contains("open"), d.el("confirm-body").textContent]).toEqual([[{ LOCKER_WORDS: "family", erase: WAITING[0] }], "work", [], true, expect.stringContaining("2 removed people")]);
    await confirm(d);
    expect([patches().slice(2), d.el("confirm-dialog").classList.contains("open")]).toEqual([[{ LOCKER_WORDS: "family", erase: WAITING[1] }], false]);
  });
});
