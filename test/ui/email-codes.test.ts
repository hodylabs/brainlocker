/** Settings > Sign-in > Codes by email, and its button on the sign-in screen. The answers have the shapes of src/routes/email-codes.ts. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const MINE = { address: "dana@example.com", confirmed: false, can: true, signed_in: true };
const SETTINGS = { admins: false, can_change: true, mail_ready: true, only_sso: false, failed_at: null };
async function boot(o: { who?: "owner" | "admin" | "member"; locale?: "it"; state: object; handle?: (r: Sent) => Reply | undefined }) {
  const who = o.who ?? "member";
  const state: any = { ok: true, ...o.state };
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      const special = o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", settingsOwner: who === "owner" } } };
      if (r.path === "/health") return { body: { ok: true, team: true } };
      if (r.path === "/sign-in/codes") { if (r.method === "PUT") { state.on = r.body.on; state.settings = { ...state.settings, admins: r.body.admins }; } return { body: { ...state } }; }
      return { body: { ok: true } };
    },
  });
  await d.ctx.openSettings("sign-in");
  for (let i = 0; i < 4; i++) await settle();
  d.ctx.openOrgPage("sign-in", "email-codes");
  const line = () => new RegExp(`id="org-line-email-codes"[^]*?summary( org-warn)?">([^<]*)<`).exec(d.el("sign-in-lines").innerHTML)?.slice(1).map((x) => x ?? "");
  const writes = () => d.sent.filter((r) => r.method !== "GET" && r.path.startsWith("/sign-in/codes")).map((r) => [r.method, r.url.slice(ORIGIN.length), r.body]);
  return { ...d, state, line, writes };
}

describe("codes by email", () => {
  it("a member has no line for it while it is off, and the owner has", async () => {
    expect((await boot({ state: { on: false } })).line()).toBeUndefined();
    expect((await boot({ who: "owner", state: { on: false, settings: SETTINGS } })).line()).toEqual(["", "Off"]);
  });
  it("the owner turns it on, then admins too; an admin only sees it", async () => {
    const d = await boot({ who: "owner", state: { on: false, settings: SETTINGS } });
    expect([d.el("email-codes-on").disabled, d.el("email-codes-admins").disabled]).toEqual([false, true]);
    await d.ctx.switchEmailCodes(true);
    await d.ctx.switchEmailCodesAdmins(true);
    expect(d.writes()).toEqual([["PUT", "/sign-in/codes", { on: true, admins: false }], ["PUT", "/sign-in/codes", { on: true, admins: true }]]);
    expect(d.line()).toEqual(["", "On"]);
    const admin = await boot({ who: "admin", state: { on: true, settings: { ...SETTINGS, can_change: false } } });
    expect([admin.el("email-codes-on").checked, admin.el("email-codes-on").disabled]).toEqual([true, true]);
  });
  it("cannot be turned on without mail, but off, and says what to do", async () => {
    const off = await boot({ who: "owner", state: { on: false, settings: { ...SETTINGS, mail_ready: false } } });
    expect([off.el("email-codes-on").disabled, off.el("email-codes-mail").hidden, off.el("email-codes-note").textContent]).toEqual([true, false, "Set up email first. Codes cannot be sent without it."]);
    const on = await boot({ who: "owner", state: { on: true, settings: { ...SETTINGS, mail_ready: false } } });
    expect([on.el("email-codes-on").disabled, on.line()]).toEqual([false, [" org-warn", "Not working"]]);
  });
  it("tells the owner that codes are not for them, whatever their address", async () => {
    const d = await boot({ who: "owner", state: { on: true, settings: SETTINGS, mine: { ...MINE, address: null, can: false, owner: true } } });
    expect([d.el("email-codes-mine").textContent, d.el("email-codes-send").hidden]).toEqual(["The owner never signs in with a code. Use a passkey, Google or single sign-on.", true]);
  });
  it("a member confirms their address: a code, the field, then done", async () => {
    let good = false;
    const d = await boot({ state: { on: true, mine: MINE }, handle: (r) => (r.path === "/sign-in/codes/confirm" && !good ? { status: 400, body: { ok: false, code: "wrong_code", error: "x" } } : undefined) });
    expect([d.line(), d.el("email-codes-form").hidden, d.el("email-codes-switches").hidden]).toEqual([["", "Confirm your address"], true, true]);
    await d.ctx.sendAddressCode();
    expect([d.el("email-codes-form").hidden, d.el("email-codes-send").textContent]).toEqual([false, "Send a new code"]);
    d.el("email-codes-code").value = "12345678";
    await d.ctx.confirmAddressCode();
    expect([d.el("email-codes-error").textContent, d.el("email-codes-form").hidden]).toEqual(["That is not the code. Check it and try again.", false]);
    good = true;
    d.state.mine = { ...MINE, confirmed: true };
    await d.ctx.confirmAddressCode();
    expect([d.el("email-codes-form").hidden, d.el("email-codes-send").hidden, d.el("email-codes-mine").textContent]).toEqual([true, true, "dana@example.com is confirmed. You can sign in with a code sent to it."]);
    expect(d.writes().map((x) => x[1])).toEqual(["/sign-in/codes/address?lang=en", "/sign-in/codes/confirm", "/sign-in/codes/confirm"]);
  });
  it("offers no code to somebody signed in with a token or a code, in Italian too", async () => {
    const d = await boot({ locale: "it", state: { on: true, mine: { ...MINE, signed_in: false } } });
    expect([d.el("email-codes-send").hidden, d.el("email-codes-mine").textContent]).toEqual([true, expect.stringContaining("Accedi con una passkey")]);
  });
  it("the sign-in screen has a link to the Worker's own page, in the language in use, below a passkey", async () => {
    let on = false;
    const d = await bootDashboard({ locale: "it", answer: (r) => (r.path === "/sign-in/options" && on ? { body: { tokens: true, emailCodes: true } } : { status: 404, body: "Not found" }) });
    expect(d.el("auth-email").style.display).toBe("none");
    on = true;
    expect(await d.ctx.offerSingleSignOn()).toBe(true);
    expect([d.el("auth-email").style.display, d.el("auth-email").href, d.el("auth-passkey").style.display]).toEqual(["", "/sign-in/code?lang=it", "none"]);
  });
  it("a page opened with a code is marked, so that what it may not do is left out", async () => {
    const page = (byCode: boolean) => bootDashboard({ answer: (r) => (r.path === "/sign-in/options" ? { body: { passkeys: true, emailCodes: true } } : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "u", name: "Dana", ...(byCode && { byCode }) } } } : { body: { ok: true } }) });
    const marked = async (byCode: boolean) => {
      const d = await page(byCode);
      for (let i = 0; i < 4; i++) await settle();
      return d.ctx.document.body.classList.contains("by-code");
    };
    expect([await marked(true), await marked(false)]).toEqual([true, false]);
    const html = readFileSync("public/index.html", "utf8");
    for (const id of ["profile-group", "project-delete-btn", "people-add-btn", "settings-backup-open"]) expect(new RegExp(`<[^>]*not-by-code[^>]*id="${id}"|<[^>]*id="${id}"[^>]*not-by-code`).test(html), id).toBe(true);
    expect(html.match(/by-code-note/g)).toHaveLength(2);
  });
  it("what was read is gone with the person", async () => {
    const d = await boot({ state: { on: true, mine: MINE } });
    d.ctx.forgetEmailCodes();
    expect([d.el("email-codes-mine").textContent, d.line()]).toEqual(["", undefined]);
  });
});
