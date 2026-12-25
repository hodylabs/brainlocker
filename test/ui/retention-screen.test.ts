/** Settings > Security > Keep notes for a set time. The answers have the shapes of src/retention/routes.ts. */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const DAY = 86_400_000;
type Handle = (r: Sent) => Reply | undefined | Promise<Reply | undefined>;
async function boot(o: { who?: "owner" | "admin"; handle?: Handle; locale?: "it"; none?: boolean } = {}) {
  const who = o.who ?? "owner";
  const lockers = o.none ? [] : [
    { id: "ws-all", name: "Quillberry <b>", days: null as number | null, starts_at: null as number | null },
    { id: "ws-shop", name: "Shop", days: 365, starts_at: Date.now() - DAY },
    { id: "x');alert(1)//", name: "Field", days: 90, starts_at: Date.now() + 5 * DAY },
  ];
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", settingsOwner: who === "owner" } } };
      if (r.path === "/health") return { body: { ok: true, team: true } };
      if (r.path === "/config") return { body: { ok: true, config: {}, defaults: {} } };
      if (r.path === "/retention" && r.method === "POST") return { body: { ok: true, changed: true, locker: { ...lockers.find((l) => l.id === r.body.team)!, days: r.body.days, starts_at: r.body.days && Date.now() + 7 * DAY } } };
      if (r.path === "/retention") return { body: { ok: true, can_change: who === "owner", min_days: 30, max_days: 3650, wait_days: 7, per_night: 400, lockers } };
      if (r.path === "/retention/preview") return { body: { ok: true, team: "x", days: 1, would_go: 42 } };
      return { body: { ok: true } };
    },
  });
  await d.ctx.openSettings("security");
  for (let i = 0; i < 4; i++) await settle();
  const type = (days: string) => { d.el("retention-days").value = days; d.ctx.changeRetentionDays(); };
  const writes = () => d.sent.filter((r) => r.path === "/retention" && r.method !== "GET").map((r) => r.body);
  const asked = () => d.sent.filter((r) => r.path === "/retention/preview").map((r) => r.url.split("?")[1]);
  const line = () => /id="org-line-retention"[^]*?summary( org-warn)?">([^<]*)</.exec(d.el("security-lines").innerHTML)?.[2];
  return { ...d, type, writes, asked, line, preview: () => d.el("retention-preview").textContent, button: () => d.el("retention-save").textContent };
}

describe("keep notes for a set time", () => {
  it("lists each shared locker with Off or its days, and only its number in what a click runs", async () => {
    const d = await boot();
    const html = d.el("retention-list").innerHTML;
    for (const text of ["Quillberry &lt;b&gt;", ">Off<", ">365 days<", ">90 days<", "from "]) expect(html).toContain(text);
    expect([...html.matchAll(/data-onclick="([^"]*)"/g)].map((m: string[]) => m[1])).toEqual([0, 1, 2].map((i) => `openRetentionForm(${i})`));
    expect(d.line()).toBe("2 lockers");
  });

  it("counts first, says what happens, and saves only that number", async () => {
    const d = await boot();
    d.ctx.openRetentionForm(0);
    d.type("180");
    expect(d.button()).toBe("See what would go");
    await d.ctx.submitRetention();
    expect([d.asked(), d.writes()]).toEqual([["team=ws-all&days=180"], []]);
    expect(d.preview()).toMatch(/^42 notes would go now\. The first ones go in 7 days, on .*trash first.*Open tasks/);
    expect(d.button()).toBe("Save");
    d.type("90"); // another number: the count is not for this one
    expect([d.preview(), d.button()]).toEqual(["", "See what would go"]);
    await d.ctx.submitRetention();
    expect(d.writes()).toEqual([]);
    await d.ctx.submitRetention();
    expect(d.writes()).toEqual([{ team: "ws-all", days: 90 }]);
    expect([d.line(), d.el("retention-form").hidden, d.toasts.at(-1)?.message]).toEqual(["3 lockers", true, "Saved"]);
  });

  it("saves nothing without an answer to the count, or with an answer that has no number", async () => {
    for (const reply of [{ status: 500, body: {} }, { body: { ok: true } }]) {
      const d = await boot({ handle: (r) => (r.path === "/retention/preview" ? reply : undefined) });
      d.ctx.openRetentionForm(0);
      d.type("180");
      await d.ctx.submitRetention();
      await d.ctx.submitRetention();
      expect([d.writes(), d.el("retention-error").hidden, d.button()]).toEqual([[], false, "See what would go"]);
    }
  });

  it("a count that comes late never stands beside another number", async () => {
    let go = () => {};
    const d = await boot({ handle: (r) => (r.path === "/retention/preview" ? new Promise((done) => { go = () => done({ body: { ok: true, would_go: 1 } }); }) : undefined) });
    d.ctx.openRetentionForm(0);
    d.type("3000");
    const first = d.ctx.submitRetention();
    await settle();
    d.type("30");
    go();
    await first;
    expect([d.preview(), d.button(), d.writes()]).toEqual(["", "See what would go", []]);
  });

  it("takes whole days from 30 to 3650", async () => {
    const d = await boot();
    d.ctx.openRetentionForm(0);
    for (const wrong of ["", "29", "3651", "45.5"]) {
      d.type(wrong);
      await d.ctx.submitRetention();
      expect(d.el("retention-error").textContent).toBe("Type a whole number from 30 to 3650.");
    }
    expect(d.asked()).toEqual([]);
  });

  it("says that a longer time does not start the 7 days again", async () => {
    const d = await boot();
    d.ctx.openRetentionForm(1);
    d.type("700");
    await d.ctx.submitRetention();
    expect(d.preview()).toContain("It goes on each night, as now.");
    d.ctx.openRetentionForm(2);
    d.type("700");
    await d.ctx.submitRetention();
    expect(d.preview()).toMatch(/The first ones go on /);
  });

  it("turns off without a count, and offers that only where it is on", async () => {
    const d = await boot();
    d.ctx.openRetentionForm(0);
    expect(d.el("retention-off").hidden).toBe(true);
    d.ctx.openRetentionForm(1);
    expect(d.el("retention-off").hidden).toBe(false);
    await d.ctx.saveRetention(null);
    expect([d.writes(), d.line()]).toEqual([[{ team: "ws-shop", days: null }], "1 locker"]);
  });

  it("an admin reads it, a failed read says so, and nothing stays for the next person", async () => {
    const admin = await boot({ who: "admin" });
    admin.ctx.openRetentionForm(0);
    expect([admin.el("retention-form").hidden, /onclick/.test(admin.el("retention-list").innerHTML), admin.line()]).toEqual([true, false, "2 lockers"]);
    const failed = await boot({ handle: (r) => (r.path === "/retention" ? { status: 500, body: {} } : undefined) });
    expect([failed.line(), failed.el("retention-note").hidden]).toEqual(["Could not be read", false]);
    const d = await boot({ locale: "it" });
    d.ctx.openRetentionForm(1);
    d.ctx.forgetOrganization();
    expect([d.el("retention-list").innerHTML, d.el("retention-days").value, d.el("retention-locker").textContent, d.el("retention-form").hidden]).toEqual(["", "", "", true]);
  });
});
