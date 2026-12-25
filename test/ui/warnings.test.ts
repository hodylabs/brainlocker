/** Settings > Security > Odd activity warnings (public/js/warnings.js): the owner changes them, admins read them. */
import { describe, expect, it } from "vitest";
import { WARNING_KINDS } from "../../src/warnings/known";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

type Who = "owner" | "admin" | "member";
const answer = (on: boolean, off: string[] = [], over = {}) => ({ ok: true, can_change: true, on, access_log: true, kinds: WARNING_KINDS.map((kind) => ({ kind, on: !off.includes(kind) })), ...over });

async function boot(who: Who, o: { state?: any; locale?: "en" | "it"; hash?: string; handle?: (r: Sent) => Reply | undefined | Promise<Reply | undefined> } = {}) {
  let state = o.state ?? answer(false);
  const d = await bootDashboard({
    locale: o.locale, hash: o.hash, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", owner: who === "owner", settingsOwner: who === "owner" } } };
      if (r.path === "/config") return { body: { ok: true, config: { ACCESS_LOG: "off" }, defaults: {} } };
      if (r.path === "/warnings" && r.method === "PATCH") {
        state = { ...state, ...(r.body.on !== undefined && { on: r.body.on }), ...(r.body.kinds && { kinds: WARNING_KINDS.map((kind) => ({ kind, on: r.body.kinds.includes(kind) })) }) };
      }
      if (r.path === "/warnings") return { body: state };
      return { body: { ok: true } };
    },
  });
  if (!o.hash) await d.ctx.openSettings("security", "warnings");
  await settle();
  await settle();
  return { ...d, sentWarnings: () => d.sent.filter((r) => r.path === "/warnings").map((r) => [r.method, r.body]) };
}
const line = (d: any) => /id="org-line-warnings"[^]*?summary( org-warn)?">([^<]*)</.exec(d.el("security-lines").innerHTML)?.slice(1).map((x) => x ?? "");
const checked = (d: any) => WARNING_KINDS.filter((kind) => d.el(`warn-${kind}`).checked);
const locked = (d: any) => ["warnings-toggle", ...WARNING_KINDS.map((kind) => `warn-${kind}`)].map((id) => d.el(id).disabled);

describe("odd activity warnings", () => {
  it("the line and the page while off: only the main switch", async () => {
    const d = await boot("owner");
    expect([line(d), d.el("org-page-warnings").hidden, d.el("org-title-warnings").focused]).toEqual([["", "Off"], false, 1]);
    expect([d.el("warnings-toggle").checked, d.el("warnings-toggle").disabled, d.el("warnings-kinds").hidden]).toEqual([false, false, true]);
  });

  it("turning them on sends only that, and shows the six kinds from the answer", async () => {
    const d = await boot("owner");
    await d.ctx.saveWarnings({ on: true }, "warnings-toggle");
    expect(d.sentWarnings()).toEqual([["GET", undefined], ["PATCH", { on: true }]]);
    expect([line(d), d.el("warnings-kinds").hidden, checked(d), d.el("warnings-toggle").focused]).toEqual([["", "On"], false, [...WARNING_KINDS], 1]);
  });

  it("one kind is sent with the others that are on, one change at a time", async () => {
    let go = () => {};
    const d = await boot("owner", { state: answer(true, ["export"]), handle: async (r) => { if (r.method === "PATCH") await new Promise<void>((done) => { go = done; }); return undefined; } });
    expect(checked(d)).not.toContain("export");
    const saving = d.ctx.saveWarningKind("reading", false);
    await settle();
    expect(locked(d)).toEqual(Array(7).fill(true));
    await d.ctx.saveWarningKind("deleting", false);
    go();
    await saving;
    const next = d.ctx.saveWarningKind("export", true);
    await settle();
    go();
    await next;
    expect(d.sentWarnings().slice(1)).toEqual([
      ["PATCH", { kinds: ["deleting", "new_access", "failed_sign_ins", "new_admin"] }],
      ["PATCH", { kinds: ["deleting", "new_access", "failed_sign_ins", "new_admin", "export"] }],
    ]);
    expect([checked(d), locked(d)]).toEqual([WARNING_KINDS.filter((k) => k !== "reading"), Array(7).fill(false)]);
  });

  it("says that reading needs the log only while the log is off, and leads there", async () => {
    expect((await boot("owner", { state: answer(true) })).el("warnings-need-log").hidden).toBe(true);
    const d = await boot("owner", { state: answer(true, [], { access_log: false }) });
    expect(d.el("warnings-need-log").hidden).toBe(false);
    await d.ctx.showSettingsSection("logs", "access");
    expect([d.el("org-page-access").hidden, d.el("org-title-access").focused]).toEqual([false, 1]);
  });

  it("a refusal puts the switch back and says why, and is gone when the page is opened again", async () => {
    const d = await boot("owner", { state: answer(true), handle: (r) => (r.method === "PATCH" ? { status: 404, body: "Not found" } : undefined) });
    d.el("warn-export").checked = false;
    await d.ctx.saveWarningKind("export", false);
    expect([d.el("warn-export").checked, d.el("warnings-error").textContent]).toEqual([true, d.ctx.t("team.oldPage")]);
    d.ctx.closeOrgPage("security");
    d.ctx.openOrgPage("security", "warnings");
    expect(d.el("warnings-error").textContent).toBe("");
  });

  it("an answer that cannot be read is said, and nothing can be changed", async () => {
    const d = await boot("owner", { handle: (r) => (r.path === "/warnings" ? { status: 500, body: {} } : undefined) });
    expect([line(d), d.el("warnings-error").textContent, locked(d)]).toEqual([[" org-warn", "Could not be read"], d.ctx.t("organization.unread"), Array(7).fill(true)]);
  });

  it("an admin reads them and changes nothing, a member does not learn of them", async () => {
    const d = await boot("admin", { state: answer(true, ["export"], { can_change: false }) });
    expect([line(d), checked(d).length, locked(d), d.el("security-owner-note").hidden]).toEqual([["", "On"], 5, Array(7).fill(true), false]);
    await d.ctx.saveWarnings({ on: false }, "warnings-toggle");
    await d.ctx.saveWarningKind("export", true);
    expect(d.sentWarnings()).toEqual([["GET", undefined]]);
    expect((await boot("member", { hash: "#settings/security/warnings" })).sentWarnings()).toEqual([]);
  });

  it("leaves nothing for the next person, also not from an answer that is still coming", async () => {
    let hold = false;
    let go = () => {};
    const d = await boot("owner", { state: answer(true), handle: async (r) => { if (hold && r.path === "/warnings") await new Promise<void>((done) => { go = done; }); return undefined; } });
    expect(checked(d)).toHaveLength(6);
    hold = true;
    const late = d.ctx.loadWarnings();
    await settle();
    d.ctx.forgetOrganization();
    go();
    await late;
    expect([checked(d), d.el("warnings-toggle").checked, d.run("warnings")]).toEqual([[], false, null]);
  });

  it("speaks Italian", async () => {
    const d = await boot("owner", { locale: "it", state: answer(true) });
    expect([line(d), d.ctx.t("warnings.title")]).toEqual([["", "Attivo"], "Avvisi di attività insolita"]);
  });
});
