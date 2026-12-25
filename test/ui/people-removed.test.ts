/** The page of people who were removed, with the question before a name and address are erased (js/people.js). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lockersBody } from "./_lockers-stub";
import { bootDashboard, ORIGIN, settle, type Dashboard } from "./_dashboard-harness";

const DAY = Date.UTC(2026, 0, 3, 12);
const EVIL = `<img src=x onerror=alert(1)>`;
const gone = (id: string, name: string, over: object = {}) => ({ id, name, email: `${id}@example.test`, removed_at: DAY, stops: "", ...over });

async function open(w: { gone?: any[]; sync?: boolean; count?: number; locale?: "en" | "it"; erase?: any; list?: any; stay?: boolean } = {}) {
  let people = w.gone ?? [gone("lea", "Lea"), gone("kim", "Kim", { stops: "on_hold", email: null }), gone("max", "Max", { stops: "locker_waits" })];
  const d = await bootDashboard({
    locale: w.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path === "/health") return { body: { ok: true, vectorize: { ok: true }, team: true } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "own", name: "Olga", settingsOwner: true } } };
      if (r.path === "/team/members") return { body: { ok: true, you: "own", ownerId: "own", removed: w.count ?? people.length, members: [{ userId: "own", name: "Olga", role: "admin", teamIds: [], lastUsedAt: DAY }] } };
      if (r.path === "/team/members/removed") return w.list ?? { body: { ok: true, people, sync: w.sync ?? false } };
      if (r.path === "/team/members/erase") {
        if (w.erase) return w.erase;
        people = people.filter((p) => p.id !== (r.body as any).id);
        return { body: { ok: true, name: "Removed person 4" } };
      }
      if (r.path === "/team/workspaces") return { body: { ok: true, admin: true, teams: [] } };
      if (r.path === "/lockers") return { body: lockersBody([], {} as any) };
      if (r.path === "/list") return { body: [] };
      return { body: { ok: true } };
    },
  });
  await d.ctx.loadTeam();
  d.ctx.switchTab("team");
  await settle();
  if (!w.stay) { d.ctx.openPerson("removed"); await settle(); }
  return d;
}
const body = (d: Dashboard): string => d.el("people-gone-body").innerHTML;
const posts = (d: Dashboard) => d.sent.filter((r) => r.path === "/team/members/erase").map((r) => r.body);
const facts = (d: Dashboard) => d.el("confirm-facts").children.map((c: any) => c.children.map((x: any) => x.textContent).join(": ")).join("\n");
const asked = (d: Dashboard) => d.el("confirm-dialog").classList.contains("open");
const erase = async (d: Dashboard) => { d.ctx.askErase(0); await d.ctx.runConfirmAction(); await settle(); await settle(); };

describe("removed people", () => {
  it("are one quiet line under the list, and only when there are some", async () => {
    const line = (d: Dashboard) => d.el("team-list").innerHTML.includes("openPerson('removed')");
    expect(line(await open({ stay: true }))).toBe(true);
    expect(line(await open({ stay: true, count: 0 }))).toBe(false);
  });

  it("each with the day, and either the button or why not", async () => {
    const d = await open();
    expect(d.el("people-gone").style.display).not.toBe("none");
    expect(d.el("team-list").style.display).toBe("none");
    expect(body(d)).toContain("lea@example.test · Removed on Jan 3, 2026");
    expect([...body(d).matchAll(/askErase\((\d)\)/g)].map((m) => m[1])).toEqual(["0"]);
    expect(body(d)).toContain(d.ctx.escHtml(d.ctx.t("legalHold.kept")));
    expect(body(d)).toContain(d.ctx.escHtml(d.ctx.t("peopleGone.waits")));
  });

  it("shows a name and an address as text", async () => {
    const d = await open({ gone: [gone("x", EVIL, { email: EVIL })] });
    expect(body(d)).not.toContain("<img");
  });

  it("says when they could not be read", async () => {
    const d = await open({ list: { status: 500, body: {} } });
    expect(body(d)).toContain(d.ctx.t("peopleGone.unread"));
  });
});

describe("erasing", () => {
  it("says what is lost and what stays, and does nothing until that is confirmed", async () => {
    const d = await open();
    d.ctx.askErase(0);
    expect(d.el("confirm-title").textContent).toContain("Lea");
    expect(d.el("confirm-body").textContent).toBe(d.ctx.t("peopleGone.body"));
    expect(facts(d)).toBe([`${d.ctx.t("peopleGone.staysTitle")}: ${d.ctx.t("peopleGone.stays")}`, `${d.ctx.t("peopleGone.outsideTitle")}: ${d.ctx.t("peopleGone.outside")}`].join("\n"));
    expect(d.el("confirm-more").href).toBe("/help/teams-and-approvals#erase-a-removed-persons-name");
    expect(readFileSync("public/help/teams-and-approvals.html", "utf8")).toContain('id="erase-a-removed-persons-name"');
    d.ctx.closeConfirm();
    expect(posts(d)).toEqual([]);
  });

  it("warns about the directory while account sync is on", async () => {
    const d = await open({ sync: true });
    d.ctx.askErase(0);
    expect(facts(d)).toContain(d.ctx.t("peopleGone.sync"));
  });

  it("erases that person, says their new name, and goes back to the list when nobody is left", async () => {
    const d = await open({ gone: [gone("lea", "Lea")] });
    await erase(d);
    expect(posts(d)).toEqual([{ id: "lea" }]);
    expect(d.toasts.at(-1)!.message).toContain("Removed person 4");
    expect(asked(d)).toBe(false);
    expect(d.el("team-list").innerHTML).not.toContain("openPerson('removed')");
    expect(d.el("people-gone").style.display).toBe("none");
  });

  it("puts the keyboard on the title of the page, not in the question that is closing", async () => {
    const d = await open();
    d.ctx.askErase(0);
    // A browser keeps the focus in the sheet until it has faded, when the button that opened it is gone.
    d.ctx.document.activeElement = { closest: (s: string) => (s === "#confirm-dialog:not(.open)" ? {} : null) };
    const before = d.el("people-gone-title").focused;
    d.ctx.keepPersonFocus();
    expect(d.el("people-gone-title").focused).toBe(before + 1);
  });

  it("says in the person's language why not", async () => {
    for (const [code, key] of [["on_hold", "legalHold.kept"], ["locker_waits", "peopleGone.waits"], ["erased", "peopleGone.errDone"], ["not_removed", "peopleGone.errHere"]]) {
      const d = await open({ locale: "it", erase: { status: 409, body: { ok: false, code, error: "x" } } });
      await erase(d);
      expect(d.toasts.at(-1)!.message, code).toContain(d.ctx.t(key));
    }
  });
});

describe("the name that stays", () => {
  it("is in the language of whoever looks, wherever it is shown", async () => {
    const d = await open({ locale: "it" });
    const name = "Removed person 12", it = d.ctx.t("peopleGone.name", { n: "12" });
    expect(it).not.toBe(name);
    expect(d.ctx.activityRow({ event: "member_removed", actor: name, subject: name, detail: {}, at: DAY }).split(it)).toHaveLength(3);
    expect(d.ctx.accessRow({ action: "read", person: { id: "x", name }, count: 1, at: DAY }, 0)).toContain(it);
    expect(d.run("holdPerson")({ name })).toBe(it);
    expect(d.run("personName")({ name })).toBe(it);
    d.ctx.renderPerson({ userId: "u9", name: "Zoe", role: "member", passkeys: 0, teamIds: [], addedBy: name });
    expect(d.el("people-one-body").innerHTML).toContain(it);
    // Only that exact form.
    for (const other of ["Removed person", "Removed person 1a", "Lea"]) expect(d.run("holdPerson")({ name: other })).toBe(other);
  });
});
