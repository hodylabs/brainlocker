/**
 * Settings > Security > Legal hold, and what a person reads where a hold refused something. The answers have the shapes
 * of src/hold/routes.ts; the sentences are those of src/hold/condition.ts.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KEPT_UNDONE, keptMessage } from "../../src/hold/condition";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const hold = (over = {}) => ({
  id: "h1", name: "Case <7>", reason: "A dispute & more", scope: "locker", target: { id: "ws-shop", name: "Shop" }, deleting: false,
  started_at: Date.UTC(2026, 11, 1, 12), started_by: { id: "o", name: "Olga" }, ended_at: null as number | null, ended_by: null as object | null, ...over,
});
const ENDED = hold({ id: "h9", name: "Old one", ended_at: Date.UTC(2026, 11, 5, 12), ended_by: { id: "o", name: "Olga" } });
type Handle = (r: Sent) => Reply | undefined | Promise<Reply | undefined>;
async function boot(o: { who?: "owner" | "admin"; holds?: ReturnType<typeof hold>[]; handle?: Handle; locale?: "it" } = {}) {
  const who = o.who ?? "owner";
  const world = { holds: o.holds ?? [hold(), hold({ id: "x');alert(1)//", scope: "person", target: { id: "u2", name: null }, deleting: false }), ENDED] };
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", settingsOwner: who === "owner" } } };
      if (r.path === "/health") return { body: { ok: true, team: true } };
      if (r.path === "/config") return { body: { ok: true, config: {}, defaults: {} } };
      if (r.path === "/team/members") return { body: { ok: true, you: "o", members: [{ userId: "u2", name: "Bo <i>" }, { userId: "o", name: "Olga" }] } };
      if (r.path === "/retention") return { body: { ok: true, can_change: true, min_days: 30, max_days: 3650, wait_days: 7, per_night: 400, lockers: [{ id: "ws-shop", name: "Shop", days: null, starts_at: null }] } };
      if (r.path === "/holds" && r.method === "POST") { const made = hold({ id: "new", ...r.body, target: null }); world.holds.unshift(made); return { status: 201, body: { ok: true, hold: made } }; }
      if (r.path === "/holds") return { body: { ok: true, can_change: who === "owner", max: 20, holds: world.holds } };
      if (/^\/holds\/.+\/end$/.test(r.path)) { world.holds = [ENDED]; return { body: { ok: true, hold: ENDED } }; }
      return { body: { ok: true } };
    },
  });
  await d.ctx.openSettings("security");
  for (let i = 0; i < 4; i++) await settle();
  const writes = () => d.sent.filter((r) => r.path.startsWith("/holds") && r.method !== "GET").map((r) => [r.path, r.body]);
  const line = () => /id="org-line-holds"[^]*?summary( org-warn)?">([^<]*)</.exec(d.el("security-lines").innerHTML)?.[2];
  const fill = (v: Record<string, string>) => { for (const [k, x] of Object.entries(v)) { d.el(`hold-${k}`).value = x; if (k === "scope") d.ctx.syncHoldForm(); } };
  return { ...d, writes, line, fill, said: () => d.toasts.at(-1)?.message };
}

describe("legal hold", () => {
  it("shows the open ones with who, when and why, and the ended ones behind a line of their own", async () => {
    const d = await boot();
    const open = d.el("holds-list").innerHTML, ended = d.el("holds-ended-list").innerHTML;
    for (const text of ["Case &lt;7&gt;", "A dispute &amp; more", "Shop", "Started on Dec 1, 2026 by Olga.", "What somebody who was removed wrote in shared lockers"]) expect(open).toContain(text);
    expect(open).not.toContain("Old one");
    expect([d.line(), d.el("holds-ended-title").textContent, d.el("holds-ended").hidden]).toEqual(["2 open", "1 ended", false]);
    expect(ended).toContain("Ended on Dec 5, 2026 by Olga.");
    expect([...(open + ended).matchAll(/data-onclick="([^"]*)"/g)].map((m: string[]) => m[1])).toEqual(["endHold(0)", "endHold(1)"]);
  });

  it("says that a locker which was being deleted waits for the hold", async () => {
    const d = await boot({ holds: [hold({ deleting: true })] });
    expect(d.el("holds-list").innerHTML).toContain("A locker is being deleted. What is left of it waits until the hold ends.");
  });

  it("starts one: every field is needed, and a target only where there is one", async () => {
    const d = await boot({ holds: [] });
    expect([d.line(), d.el("hold-form").hidden, d.el("holds-ended").hidden]).toEqual(["None", true, true]);
    await d.ctx.openHoldForm();
    expect([d.el("hold-form").hidden, d.el("hold-new").hidden]).toEqual([false, true]);
    d.fill({ name: "Case 8", reason: "Asked for" });
    await d.ctx.startHold();
    expect([d.writes(), d.el("hold-error").textContent]).toEqual([[], "Fill in every empty field before saving."]);
    d.fill({ scope: "person" });
    expect(d.el("hold-target").innerHTML).toContain('<option value="u2">Bo &lt;i&gt;</option>');
    d.el("hold-error").textContent = "Fill in every empty field before saving.";
    d.ctx.changeHoldForm();
    expect(d.el("hold-error").textContent).toBe("Fill in every empty field before saving."); // it still asks for the person
    d.fill({ target: "u2" });
    d.ctx.changeHoldForm();
    expect([d.el("hold-error").textContent, d.el("hold-error").hidden]).toEqual(["", true]);
    await d.ctx.startHold();
    d.fill({});
    await d.ctx.openHoldForm();
    d.fill({ name: "All", reason: "Everything", scope: "all" });
    expect(d.el("hold-target-row").hidden).toBe(true);
    await d.ctx.startHold();
    expect(d.writes()).toEqual([["/holds", { name: "Case 8", reason: "Asked for", scope: "person", target: "u2" }], ["/holds", { name: "All", reason: "Everything", scope: "all" }]]);
    expect([d.line(), d.el("hold-form").hidden, d.el("hold-reason").value]).toEqual(["2 open", true, ""]);
  });

  it("ends one only after the question, which says that the usual cleanup goes on", async () => {
    const d = await boot();
    d.ctx.endHold(0);
    expect([d.el("confirm-title").textContent, d.el("confirm-body").textContent]).toEqual(["End Case <7>?", expect.stringContaining("the usual cleanup goes on")]);
    expect(d.writes()).toEqual([]);
    await d.ctx.runConfirmAction();
    expect([d.writes().map((x: any) => x[0]), d.line(), d.said()]).toEqual([["/holds/h1/end"], "None", "The hold has ended"]);
  });

  it("ended while there is still no room for another, the keyboard goes to the title", async () => {
    const d = await boot({ holds: [...Array(21)].map((_, i) => hold({ id: `h${i}` })), handle: (r) => (r.path === "/holds/h0/end" ? { status: 500, body: { ok: false, error: "No." } } : undefined) });
    d.ctx.endHold(0);
    const before = [d.el("hold-new").focused, d.el("org-title-holds").focused];
    await d.ctx.runConfirmAction();
    expect([d.el("hold-new").hidden, d.el("hold-new").focused, d.el("org-title-holds").focused]).toEqual([true, before[0], before[1] + 1]);
  });

  it("offers no more than the Worker takes", async () => {
    const d = await boot({ holds: Array.from({ length: 20 }, (_, i) => hold({ id: `h${i}` })) });
    expect([d.el("hold-new").hidden, d.el("holds-note").textContent]).toEqual([true, "There can be 20 holds at a time. End one to add another."]);
  });

  it("an admin reads them and changes none, a failed read says so, and nothing stays for the next person", async () => {
    const admin = await boot({ who: "admin" });
    await admin.ctx.openHoldForm();
    admin.ctx.endHold(0);
    expect([admin.el("hold-new").hidden, admin.el("hold-form").hidden, /<button/.test(admin.el("holds-list").innerHTML), admin.line()]).toEqual([true, true, false, "2 open"]);
    const failed = await boot({ handle: (r) => (r.path === "/holds" ? { status: 500, body: {} } : undefined) });
    expect([failed.line(), failed.el("holds-note").hidden, failed.el("hold-new").hidden]).toEqual(["Could not be read", false, true]);
    const d = await boot();
    await d.ctx.openHoldForm();
    d.fill({ name: "secret", reason: "secret" });
    d.ctx.forgetOrganization();
    expect([d.el("holds-list").innerHTML, d.el("holds-ended-list").innerHTML, d.el("hold-name").value, d.el("hold-reason").value, d.el("hold-target").innerHTML.includes("Shop")]).toEqual(["", "", "", "", false]);
  });
});

describe("what a hold refused", () => {
  const refuse = (path: string, undone: string): Handle => (r) => (r.path === path && r.method !== "GET" ? { status: 409, body: { ok: false, code: "on_hold", error: keptMessage(undone) } } : undefined);
  const STAYS = { forever: "keptForever", forget: "keptForget", move: "keptMove", unlink: "keptUnlink", locker: "keptLocker", rest: "keptRest", person: "keptPerson", name: "keptName", draft: "keptDraft" } as const;

  it("has the Worker's own words in English, and every one of them in Italian and at its place", async () => {
    const [en, it] = [await boot(), await boot({ locale: "it" })];
    const code = ["api", "home", "memory-crud", "skills", "team", "team-admin", "people"].map((f) => readFileSync(`public/js/${f}.js`, "utf8")).join("\n");
    expect(Object.keys(STAYS)).toEqual(Object.keys(KEPT_UNDONE));
    for (const [undone, key] of Object.entries(STAYS)) {
      expect(`${en.ctx.t("legalHold.kept")} ${en.ctx.t(`legalHold.${key}`)}`).toBe(keptMessage(KEPT_UNDONE[undone as keyof typeof KEPT_UNDONE]));
      expect(it.ctx.t(`legalHold.${key}`)).not.toBe(en.ctx.t(`legalHold.${key}`));
      expect(code, key).toContain(`t('legalHold.${key}')`);
    }
  });

  it("forgetting a note, moving it, and removing a person", async () => {
    const forget = await boot({ locale: "it", handle: refuse("/forget", KEPT_UNDONE.forget) });
    forget.ctx.openConfirm("n1");
    await forget.ctx.runConfirmAction();
    expect(forget.said()).toBe("Impossibile dimenticare: Per ora questo viene conservato. Chiedi al proprietario. È troppo grande per il cestino, quindi resta dov’è.");

    const move = await boot({ locale: "it", handle: refuse("/share", KEPT_UNDONE.move) });
    await move.ctx.moveEntry("n1", "ws-shop", "personal");
    expect(move.said()).toBe("Per ora questo viene conservato. Chiedi al proprietario. Resta nel Locker in cui si trova.");

    const person = await boot({ locale: "it", handle: refuse("/team/members/remove", KEPT_UNDONE.person) });
    await person.ctx.loadTeam();
    person.ctx.removeTeamMember("u2");
    await person.ctx.runConfirmAction();
    expect(person.said()).toBe("Per ora questo viene conservato. Chiedi al proprietario. La persona non è stata rimossa. Puoi invece sospenderla.");
  });

  it("deleting for good says so too, and not that the list was out of date", async () => {
    const d = await boot({ handle: refuse("/forget", KEPT_UNDONE.forever) });
    let conflicts = 0;
    d.ctx.openDeleteForeverConfirm("n1", null, { nonce: "x", onConflict: () => conflicts++ });
    await d.ctx.runConfirmAction();
    expect([conflicts, d.said()]).toEqual([0, `Could not delete: ${keptMessage(KEPT_UNDONE.forever)}`]);
  });
});
