/**
 * Settings, Sign-in and Notifications (plan 15, task 4): setting up single sign-on and the email keys from the
 * dashboard. The owner types values; an admin sees them read-only; anyone else sees neither. A saved secret never
 * comes back, and a field never starts with a value in it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Answer, type Dashboard, type Reply, type Sent } from "./_dashboard-harness";

const NAMES = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "RESEND_API_KEY", "SMTP2GO_API_KEY"];
const ISSUER = "https://login.example.test/tenant/v2.0";
const SAVED_AT = Date.UTC(2026, 11, 18, 12);
// The saved dates render in the host's zone: pinned, so a host far from UTC sees the same day.
const originalTz = process.env.TZ;
beforeAll(() => { process.env.TZ = "UTC"; });
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});
type Row = { source?: string; updatedBy?: string | null; updatedAt?: number | null; value?: string; stale?: true; unavailable?: true; shadowed?: true };
const status = (over: Record<string, Row> = {}) => NAMES.map((name) => ({ name, source: "none", updatedBy: null, updatedAt: null, ...over[name] }));
const saved = (over: Row = {}): Row => ({ source: "saved", updatedBy: "usr-owner", updatedAt: SAVED_AT, ...over });

/** A Worker for `who`. `rows` is the live status; a PUT or DELETE changes it as the real route would. */
function worker(who: "owner" | "admin" | "member", rows = status(), handle: (r: Sent) => Reply | Promise<Reply> | undefined = () => undefined): Answer {
  return (r) => {
    const special = handle(r);
    if (special) return special;
    if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: rows } };
    if (r.path.startsWith("/settings/secrets/")) {
      const name = r.path.slice("/settings/secrets/".length);
      const i = rows.findIndex((s) => s.name === name);
      rows[i] = r.method === "PUT"
        ? { ...rows[i], ...saved(), ...(name.startsWith("OIDC_CLIENT_ID") || name === "OIDC_ISSUER" ? { value: r.body.value } : {}) }
        : { name, source: "none", updatedBy: null, updatedAt: null };
      return { body: { ok: true, settings: rows } };
    }
    if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: who === "owner" ? "<b>Olga</b>" : "Ada", owner: who === "owner", settingsOwner: who === "owner" } } };
    // signIn only once all three are set, as the real route; without it the owner most needs the form.
    const ssoOn = rows.slice(0, 3).every((s) => s.source !== "none");
    if (r.path === "/team/members") return who === "member" ? { status: 403, body: { ok: false } } : { body: { ok: true, you: `usr-${who}`, ownerId: "usr-owner", members: [{ userId: "usr-owner", name: "Olga", role: "admin", ...(ssoOn && { signIn: { linked: false, label: null, linkedAt: null } }) }] } };
    if (r.path === "/config" && r.method === "GET") return { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, EMAIL_PROVIDER: "resend", EMAIL_FROM: "" }, defaults: {} } };
    if (r.path === "/notifications/email") return { body: { ok: true, missing: { resend: "RESEND_API_KEY", smtp2go: "SMTP2GO_API_KEY", cloudflare: null } } };
    return { body: { ok: true } };
  };
}

async function signIn(answer: Answer, more: { locale?: "en" | "it"; clipboard?: (t: string) => unknown } = {}): Promise<Dashboard> {
  const d = await bootDashboard({ answer, stored: { sb_url: ORIGIN, sb_token: "tok" }, ...more });
  await d.ctx.openSettings("sign-in");
  await settle();
  return d;
}
const puts = (d: Dashboard) => d.sent.filter((r) => r.method === "PUT").map((r) => [r.path, r.body]);
const type = (d: Dashboard, values: Record<string, string>) => { for (const [name, v] of Object.entries(values)) d.el(`settings-field-${name}`).value = v; };
const state = (d: Dashboard, name: string) => d.el(`settings-state-${name}`).textContent;
const open = (d: Dashboard, name: string) => ({
  field: d.el(`settings-field-${name}`).hidden === false,
  replace: d.el(`settings-replace-${name}`).hidden === false,
  clear: d.el(`settings-clear-${name}`).hidden === false,
});

describe("sign-in, as the owner", () => {
  it.each([["en", "you can only get in again with a setup code"], ["it", "solo con un codice di configurazione"]] as const)("the page of their only way in says so before they save, and saves: %s", async (locale, said) => {
    let only: string | null = "oidc";
    const rows = status({ OIDC_ISSUER: saved({ value: ISSUER }), OIDC_CLIENT_ID: saved({ value: "id" }), OIDC_CLIENT_SECRET: saved() });
    const usual = worker("owner", rows);
    const d = await signIn((r) => { const a = usual(r) as any; return r.path.startsWith("/settings/secrets") ? { body: { ...a.body, onlyWayIn: only } } : a; }, { locale });
    const note = (way: string) => { const el = d.el(`settings-${way}-only-way`); return el.hidden ? null : el.textContent; };
    expect(note("signin")).toContain(said);
    expect(note("google")).toBeNull();
    d.ctx.replaceSettingValue("OIDC_CLIENT_SECRET");
    type(d, { OIDC_CLIENT_SECRET: "new" });
    only = null;
    await d.ctx.saveSignInSetup();
    expect(puts(d)).toEqual([["/settings/secrets/OIDC_CLIENT_SECRET", { value: "new" }]]);
    expect(note("signin")).toBeNull();
  });
  it("nobody else is told that", async () => {
    const usual = worker("admin");
    const d = await signIn((r) => (r.path === "/settings/secrets" ? { body: { ok: true, settings: status(), onlyWayIn: "oidc" } } : usual(r)));
    expect(d.el("settings-signin-only-way").hidden).toBe(true);
  });

  it("with nothing set: three empty fields, the callback address to copy, Save and Test", async () => {
    const copied: string[] = [];
    const d = await signIn(worker("owner"), { clipboard: (t) => void copied.push(t) });
    for (const name of NAMES.slice(0, 3)) expect([name, open(d, name), d.el(`settings-field-${name}`).value]).toEqual([name, { field: true, replace: false, clear: false }, ""]);
    expect(d.el("settings-signin-actions").hidden).toBe(false);
    expect(d.el("settings-signin-readonly").hidden).toBe(true);
    expect(d.el("settings-callback").textContent).toBe(`${ORIGIN}/sign-in/callback`);
    d.ctx.copySettingsCallback();
    expect(copied).toEqual([`${ORIGIN}/sign-in/callback`]);
  });

  it("checks all three before sending any, then saves them one at a time and empties the fields", async () => {
    const d = await signIn(worker("owner"));
    type(d, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "client-1" });
    await d.ctx.saveSignInSetup();
    expect(d.el("settings-signin-error").textContent).toBe("Fill in every empty field before saving.");
    type(d, { OIDC_ISSUER: "http://login.example.test", OIDC_CLIENT_SECRET: "s3cret" });
    await d.ctx.saveSignInSetup();
    expect(d.el("settings-signin-error").textContent).toBe("The issuer address must start with https://");
    expect(puts(d)).toEqual([]);
    type(d, { OIDC_ISSUER: ` ${ISSUER} ` });
    await d.ctx.saveSignInSetup();
    // The issuer last: a new one ends every session, the owner's own too (src/routes/settings.ts).
    expect(puts(d)).toEqual([
      ["/settings/secrets/OIDC_CLIENT_ID", { value: "client-1" }],
      ["/settings/secrets/OIDC_CLIENT_SECRET", { value: "s3cret" }],
      ["/settings/secrets/OIDC_ISSUER", { value: ISSUER }],
    ]);
    for (const name of NAMES.slice(0, 3)) expect([name, d.el(`settings-field-${name}`).value, open(d, name).field]).toEqual([name, "", false]);
    expect([state(d, "OIDC_ISSUER"), state(d, "OIDC_CLIENT_ID")]).toEqual([ISSUER, "client-1"]);
    expect(d.el("settings-signin-error").hidden).toBe(true);
    expect(d.toasts.at(-1)!.message).toBe("Saved");
  });

  it("when one save fails, names it with the Worker's words, keeps its text, and says the others were saved", async () => {
    const d = await signIn(worker("owner", status(), (r) =>
      (r.method === "PUT" && r.path.endsWith("OIDC_CLIENT_ID") ? { status: 503, body: { ok: false, error: "Settings are still being saved. Try again in a minute." } } : undefined)));
    type(d, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "client-1", OIDC_CLIENT_SECRET: "s3cret" });
    await d.ctx.saveSignInSetup();
    expect(puts(d)).toHaveLength(3);
    expect(d.el("settings-signin-error").textContent).toBe("Client ID could not be saved: Settings are still being saved. Try again in a minute. The others were saved. Sign-in is not complete: approvals by token are paused until the missing value is saved or the others are cleared.");
    expect([d.el("settings-field-OIDC_CLIENT_ID").value, d.el("settings-field-OIDC_CLIENT_SECRET").value]).toEqual(["client-1", ""]);
    expect(open(d, "OIDC_CLIENT_ID").field).toBe(true);
  });

  it("once set: the issuer and client ID as text, the secret by who and when, with Replace and Clear", async () => {
    const d = await signIn(worker("owner", status({ OIDC_ISSUER: saved({ value: ISSUER }), OIDC_CLIENT_ID: saved({ value: "client-1" }), OIDC_CLIENT_SECRET: saved() })));
    expect([state(d, "OIDC_ISSUER"), state(d, "OIDC_CLIENT_ID")]).toEqual([ISSUER, "client-1"]);
    // Text, never markup: the name goes in with textContent.
    expect(state(d, "OIDC_CLIENT_SECRET")).toBe("Set by <b>Olga</b> on Dec 18, 2026");
    expect(d.el("settings-state-OIDC_CLIENT_SECRET").innerHTML).toBe("");
    for (const name of NAMES.slice(0, 3)) expect([name, open(d, name)]).toEqual([name, { field: false, replace: true, clear: true }]);
    d.ctx.replaceSettingValue("OIDC_CLIENT_SECRET");
    expect([open(d, "OIDC_CLIENT_SECRET"), d.el("settings-field-OIDC_CLIENT_SECRET").value]).toEqual([{ field: true, replace: false, clear: true }, ""]);
    // Replacing one leaves the others as they are: a blank replace is not required.
    type(d, { OIDC_CLIENT_SECRET: "new-secret" });
    await d.ctx.saveSignInSetup();
    expect(puts(d)).toEqual([["/settings/secrets/OIDC_CLIENT_SECRET", { value: "new-secret" }]]);
  });

  it("clears a value only after asking", async () => {
    const d = await signIn(worker("owner", status({ OIDC_CLIENT_SECRET: saved() })));
    d.ctx.clearSettingValue("OIDC_CLIENT_SECRET");
    expect(d.sent.filter((r) => r.method === "DELETE")).toEqual([]);
    expect(d.el("confirm-title").textContent).toBe("Clear Client secret?");
    expect(d.el("confirm-body").textContent).toContain("Single sign-on stops");
    await d.confirm();
    expect(d.sent.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/settings/secrets/OIDC_CLIENT_SECRET"]);
    expect(open(d, "OIDC_CLIENT_SECRET")).toEqual({ field: true, replace: false, clear: false });
  });

  it("shows a Cloudflare secret, a value whose key is gone, and one that cannot be checked", async () => {
    const d = await signIn(worker("owner", status({ OIDC_ISSUER: { source: "cloudflare" }, OIDC_CLIENT_ID: saved({ stale: true }), OIDC_CLIENT_SECRET: saved({ unavailable: true }) })));
    expect([state(d, "OIDC_ISSUER"), open(d, "OIDC_ISSUER")]).toEqual(["Set in Cloudflare", { field: false, replace: false, clear: false }]);
    expect([state(d, "OIDC_CLIENT_ID"), open(d, "OIDC_CLIENT_ID")]).toEqual(["Saved with a key that no longer exists. Enter it again.", { field: true, replace: false, clear: true }]);
    expect([state(d, "OIDC_CLIENT_SECRET"), open(d, "OIDC_CLIENT_SECRET")]).toEqual(["Could not check right now", { field: false, replace: true, clear: true }]);
  });

  it("never puts a secret in a field or on screen, even one the Worker sent by mistake", async () => {
    const d = await signIn(worker("owner", status({ OIDC_CLIENT_SECRET: saved({ value: "leaked-secret" }) })));
    d.ctx.replaceSettingValue("OIDC_CLIENT_SECRET");
    expect(d.el("settings-field-OIDC_CLIENT_SECRET").value).toBe("");
    expect(state(d, "OIDC_CLIENT_SECRET")).not.toContain("leaked-secret");
    for (const name of ["OIDC_CLIENT_SECRET", "RESEND_API_KEY", "SMTP2GO_API_KEY"]) {
      const tag = HTML.match(new RegExp(`<input[^>]*id="settings-field-${name}"[^>]*>`))![0];
      expect([name, /type="password"/.test(tag), /autocomplete="off"/.test(tag), /data-1p-ignore/.test(tag), /data-lpignore="true"/.test(tag), /\svalue=/.test(tag)]).toEqual([name, true, true, true, true, false]);
    }
  });

  it("forgets what was typed when the popup closes", async () => {
    const d = await signIn(worker("owner"));
    type(d, { OIDC_CLIENT_SECRET: "typed-not-saved" });
    d.ctx.closeSettings();
    expect(d.el("settings-field-OIDC_CLIENT_SECRET").value).toBe("");
  });

  it("Test sign-in asks the Worker and shows its answer as text", async () => {
    let answer: Reply = { body: { ok: false, error: "The provider could not be reached (<timeout>). Check the issuer address and try again." } };
    const d = await signIn(worker("owner", status(), (r) => (r.path === "/settings/sso/test" ? answer : undefined)));
    await d.ctx.testSignInSetup();
    expect(d.sent.filter((r) => r.path === "/settings/sso/test").map((r) => r.method)).toEqual(["POST"]);
    expect(d.el("settings-sso-result").textContent).toBe("The provider could not be reached (<timeout>). Check the issuer address and try again.");
    answer = { body: { ok: true } };
    await d.ctx.testSignInSetup();
    expect(d.el("settings-sso-result").textContent).toBe("Your provider answered, and the client ID and secret are saved. This does not check that the provider accepts them: sign in once to be sure.");
  });

  it("also shows the sign-in rules, read when the section opens, with the Team screen's guard", async () => {
    // Off and single sign-on not set up: hidden, as on the Team screen.
    const off = await signIn(worker("owner"));
    expect(off.el("team-sign-in-settings").style.display).toBe("none");
    const config = { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 30 }, defaults: {} } };
    const d = await signIn(worker("owner", status(), (r) => (r.path === "/config" && r.method === "GET" ? config : undefined)));
    const before = d.paths().filter((p) => p === "/config").length;
    await d.ctx.showSettingsSection("sign-in");
    expect(d.paths().filter((p) => p === "/config").length).toBe(before + 1);
    expect([d.el("team-sign-in-settings").style.display, d.el("team-sign-in-age").value]).toEqual(["", "30"]);
  });

  it("shows the sign-in rules as soon as all three are saved, and the warning as soon as one is cleared while required", async () => {
    const d = await signIn(worker("owner"));
    expect(d.el("team-sign-in-settings").style.display).toBe("none");
    type(d, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "client-1", OIDC_CLIENT_SECRET: "s3cret" });
    await d.ctx.saveSignInSetup();
    await settle();
    expect(d.el("team-sign-in-settings").style.display).toBe("");
    const required = { body: { ok: true, config: { REQUIRE_SSO: "on", MAX_SIGN_IN_AGE_DAYS: 0 }, defaults: {} } };
    const on = await signIn(worker("owner", status({ OIDC_ISSUER: saved({ value: ISSUER }), OIDC_CLIENT_ID: saved({ value: "client-1" }), OIDC_CLIENT_SECRET: saved() }),
      (r) => (r.path === "/config" && r.method === "GET" ? required : undefined)));
    await on.ctx.loadTeam();
    await settle();
    expect(on.el("team-require-sso-broken").style.display).toBe("none");
    on.ctx.clearSettingValue("OIDC_CLIENT_SECRET");
    expect(on.el("confirm-body").textContent).toMatch(/Single sign-on stops.*signed out.*owner’s password keeps working/);
    await on.confirm();
    expect(on.el("team-require-sso-broken").style.display).toBe("");
  });

  it("is in Italian too", async () => {
    const d = await signIn(worker("owner", status({ OIDC_ISSUER: { source: "cloudflare" } })), { locale: "it" });
    expect(state(d, "OIDC_ISSUER")).toBe("Impostato in Cloudflare");
  });
});

describe("who sees what", () => {
  it("an admin sees the status read-only, with no field and no button", async () => {
    const d = await signIn(worker("admin", status({ OIDC_ISSUER: saved({ value: ISSUER }), OIDC_CLIENT_SECRET: saved({ updatedBy: "usr-owner" }) })));
    expect(d.el("settings-signin-body").hidden).toBe(false);
    for (const id of ["settings-signin-readonly", "settings-notify-readonly"]) expect(d.el(id).textContent).toBe("Only the owner can change this.");
    expect(d.el("settings-signin-readonly").hidden).toBe(false);
    expect(d.el("settings-signin-actions").hidden).toBe(true);
    for (const name of NAMES.slice(0, 3)) expect([name, open(d, name)]).toEqual([name, { field: false, replace: false, clear: false }]);
    expect([state(d, "OIDC_ISSUER"), state(d, "OIDC_CLIENT_ID"), state(d, "OIDC_CLIENT_SECRET")]).toEqual([ISSUER, "Not set", "Set by Olga on Dec 18, 2026"]);
    await d.ctx.saveSignInSetup();
    expect(puts(d)).toEqual([]);
  });

  it("a member sees neither section's setup", async () => {
    const d = await signIn(worker("member"));
    expect([d.el("settings-signin-body").hidden, d.el("settings-signin-member").hidden]).toEqual([true, false]);
    await d.ctx.openSettings("notifications");
    await settle();
    expect(d.el("settings-notify-body").hidden).toBe(true);
    expect(d.paths()).not.toContain("/notifications/email");
  });
});

describe("notifications, as the owner", () => {
  const notifications = async (answer: Answer) => {
    const d = await bootDashboard({ answer, stored: { sb_url: ORIGIN, sb_token: "tok" } });
    await d.ctx.openSettings("notifications");
    await settle();
    return d;
  };

  it("saves the sender and the provider's key with one Save, and sends a test to the owner", async () => {
    const d = await notifications(worker("owner"));
    expect([d.el("settings-row-RESEND_API_KEY").hidden, open(d, "RESEND_API_KEY").field]).toEqual([false, true]);
    d.el("email-from").value = "Brain <brain@example.com>";
    type(d, { RESEND_API_KEY: "re_key" });
    await d.ctx.saveEmailSetup();
    expect(d.sent.filter((r) => r.method === "PATCH").map((r) => r.body)).toEqual([{ EMAIL_FROM: "Brain <brain@example.com>" }]);
    expect(puts(d)).toEqual([["/settings/secrets/RESEND_API_KEY", { value: "re_key" }]]);
    expect([d.el("settings-field-RESEND_API_KEY").value, state(d, "RESEND_API_KEY")]).toEqual(["", "Set by <b>Olga</b> on Dec 18, 2026"]);
    await d.ctx.testEmail();
    expect(d.sent.filter((r) => r.path === "/settings/email/test").map((r) => r.method)).toEqual(["POST"]);
    // An email key is not sign-in: no roster read, and its own wording.
    const rosterReads = d.paths().filter((p) => p === "/team/members").length;
    d.ctx.clearSettingValue("RESEND_API_KEY");
    expect(d.el("confirm-body").textContent).toBe("Anything that uses it stops working until a new value is saved.");
    await d.confirm();
    expect(d.paths().filter((p) => p === "/team/members").length).toBe(rosterReads);
  });

  it("has this device's browser notifications for everyone, and a way to the lockers, which hold the webhooks", async () => {
    const at = (id: string) => HTML.indexOf(`id="${id}"`);
    for (const id of ["notifications-toggle-btn", "notifications-content-free-toggle", "notifications-hint", "settings-webhooks-open"]) {
      expect([id, at(id) > at("notifications-list") && at(id) < at("notifications-page")]).toEqual([id, true]);
    }
    const d = await notifications(worker("member"));
    expect(d.el("notifications-toggle-btn").textContent).not.toBe("");
    expect(HTML).toMatch(/id="settings-webhooks-open"[^>]*data-onclick="showSettingsSection\('teams'\)"/);
  });
});

describe("review fixes", () => {
  const allSaved = () => status({ OIDC_ISSUER: saved({ value: ISSUER }), OIDC_CLIENT_ID: saved({ value: "client-1" }), OIDC_CLIENT_SECRET: saved() });

  it("a failed secret save empties its field, and only a partial sign-in says approvals are paused", async () => {
    const d = await signIn(worker("owner", status(), (r) => (r.method === "PUT" ? { status: 503, body: { ok: false, error: "Down." } } : undefined)));
    type(d, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "client-1", OIDC_CLIENT_SECRET: "s3cret" });
    await d.ctx.saveSignInSetup();
    expect([d.el("settings-field-OIDC_ISSUER").value, d.el("settings-field-OIDC_CLIENT_ID").value, d.el("settings-field-OIDC_CLIENT_SECRET").value]).toEqual([ISSUER, "client-1", ""]);
    // Nothing saved at all: sign-in is not half set up, so no pause is claimed.
    expect(d.el("settings-signin-error").textContent).toBe("Client ID, Client secret, Issuer address could not be saved: Down.");
  });

  it("forgets what was typed when another section is shown", async () => {
    const d = await signIn(worker("owner"));
    type(d, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_SECRET: "typed" });
    await d.ctx.showSettingsSection("sign-in");
    expect(d.el("settings-field-OIDC_CLIENT_SECRET").value).toBe("typed");
    await d.ctx.showSettingsSection("general");
    expect([d.el("settings-field-OIDC_ISSUER").value, d.el("settings-field-OIDC_CLIENT_SECRET").value]).toEqual(["", ""]);
    await d.ctx.showSettingsSection("notifications");
    await settle();
    d.el("email-from").value = "Typed <t@example.com>";
    type(d, { RESEND_API_KEY: "re_typed" });
    await d.ctx.showSettingsSection("sign-in");
    expect([d.el("email-from").value, d.el("settings-field-RESEND_API_KEY").value]).toEqual(["", ""]);
  });

  it("keeps the secret fields out of any form, and Enter in a field saves its group", async () => {
    const at = (id: string) => HTML.indexOf(`id="${id}"`);
    expect(HTML.slice(at("settings-section-sign-in"), HTML.indexOf('id="settings-section-', at("settings-section-sign-in") + 9))).not.toMatch(/<form\b/);
    const d = await signIn(worker("owner"));
    type(d, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "client-1", OIDC_CLIENT_SECRET: "s3cret" });
    let prevented = false;
    d.ctx.settingsEnterSaves({ key: "Enter", preventDefault: () => { prevented = true; } }, d.ctx.saveSignInSetup);
    await settle();
    expect([prevented, puts(d).length]).toEqual([true, 3]);
  });

  it("says it could not check, not that someone else owns this, when /team/me fails; the form stays closed", async () => {
    const d = await signIn(worker("owner", status(), (r) => (r.path === "/team/me" ? { status: 500, body: {} } : undefined)));
    expect(d.el("settings-signin-readonly").textContent).toBe("Could not check whether you are the owner. Try again in a moment.");
    expect([d.el("settings-signin-readonly").hidden, d.el("settings-signin-actions").hidden, open(d, "OIDC_CLIENT_SECRET").field]).toEqual([false, true, false]);
  });

  it("asks for a value when Save or Replace has nothing typed", async () => {
    const d = await signIn(worker("owner", allSaved()));
    await d.ctx.saveSignInSetup();
    expect(d.el("settings-signin-error").textContent).toBe("Type a value first.");
    d.ctx.replaceSettingValue("OIDC_CLIENT_SECRET");
    await d.ctx.saveSignInSetup();
    expect(d.el("settings-signin-error").textContent).toBe("Type a value first.");
    expect(puts(d)).toEqual([]);
  });

  it("does not put the old provider back while a new choice is being saved", async () => {
    let release: () => void = () => {};
    const held = new Promise<void>((r) => { release = r; });
    const d = await bootDashboard({
      stored: { sb_url: ORIGIN, sb_token: "tok" },
      answer: worker("owner", status(), (r) => (r.method === "PATCH" ? (held.then(() => ({ body: { ok: true, config: {} } })) as any) : undefined)),
    });
    await d.ctx.openSettings("notifications");
    await settle();
    expect(d.el("email-provider").value).toBe("resend");
    d.el("email-provider").value = "smtp2go";
    const saving = d.ctx.saveEmailProvider();
    await settle();
    d.ctx.renderSettingsBadges();
    expect(d.el("email-provider").value).toBe("smtp2go");
    release();
    await saving;
    expect([d.el("email-provider").value, d.el("settings-row-SMTP2GO_API_KEY").hidden]).toEqual(["smtp2go", false]);
  });

  it("shows the callback on the page's own address, and the Worker's too when it is another", async () => {
    const same = await signIn(worker("owner"));
    expect([same.el("settings-callback").textContent, same.el("settings-callback-also").hidden]).toEqual([`${ORIGIN}/sign-in/callback`, true]);
    const other = "https://brain2.example";
    const byPath = worker("owner");
    const d = await bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: (r) => byPath({ ...r, path: new URL(r.url).pathname }) });
    d.run(`WORKER_URL = "${other}"`);
    await d.ctx.openSettings("sign-in");
    await settle();
    expect(d.el("settings-callback").textContent).toBe(`${ORIGIN}/sign-in/callback`);
    expect(d.el("settings-callback-also").hidden).toBe(false);
    expect(d.el("settings-callback-also").textContent).toContain(`${other}/sign-in/callback`);
  });

  it("turns single sign-on off for the rest of the dashboard once a sign-in value is cleared", async () => {
    const d = await signIn(worker("owner", allSaved()));
    await d.ctx.loadTeam();
    expect(d.run("SINGLE_SIGN_ON")).toBe(true);
    d.ctx.clearSettingValue("OIDC_CLIENT_SECRET");
    await d.confirm();
    expect(d.run("SINGLE_SIGN_ON")).toBe(false);
  });
});

describe("final review fixes", () => {
  it("a token that resolves to the owner but is not AUTH_TOKEN (an admin reset it) opens no form", async () => {
    const d = await signIn(worker("owner", status(), (r) =>
      (r.path === "/team/me" ? { body: { ok: true, profile: { userId: "usr-owner", name: "Olga", owner: true, settingsOwner: false } } } : undefined)));
    expect(d.el("settings-signin-actions").hidden).toBe(true);
    expect(d.el("settings-signin-readonly").hidden).toBe(false);
    for (const name of NAMES.slice(0, 3)) expect([name, open(d, name).field]).toEqual([name, false]);
  });

  it("a Cloudflare secret with an unused saved copy says so, and Clear removes only the copy", async () => {
    const d = await signIn(worker("owner", status({ OIDC_ISSUER: { source: "cloudflare", shadowed: true } as Row, OIDC_CLIENT_ID: { source: "cloudflare" } })));
    expect([state(d, "OIDC_ISSUER"), open(d, "OIDC_ISSUER")]).toEqual(["Set in Cloudflare · Also saved here (not in use)", { field: false, replace: false, clear: true }]);
    expect([state(d, "OIDC_CLIENT_ID"), open(d, "OIDC_CLIENT_ID").clear]).toEqual(["Set in Cloudflare", false]);
    d.ctx.clearSettingValue("OIDC_ISSUER");
    expect(d.el("confirm-body").textContent).toBe("The value set in Cloudflare stays in use. Only the unused copy saved here is removed.");
    await d.confirm();
    expect(d.sent.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/settings/secrets/OIDC_ISSUER"]);
  });

  it("with the key gone, offers Reset saved keys to the owner only, and resets only after asking", async () => {
    const rows = status({ RESEND_API_KEY: saved({ stale: true }) });
    let missing = true;
    const handle = (r: Sent): Reply | undefined => {
      if (r.path === "/settings/secrets" && r.method === "GET") return { body: { ok: true, settings: rows, keyMissing: missing } };
      if (r.path === "/settings/secrets/reset-key") { missing = false; return { body: { ok: true, settings: rows, keyMissing: false } }; }
      return undefined;
    };
    const admin = await signIn(worker("admin", rows, handle));
    expect(admin.el("settings-key-reset").hidden).toBe(true);
    const fine = await signIn(worker("owner", status({ RESEND_API_KEY: saved({ stale: true }) })));
    expect(fine.el("settings-key-reset").hidden).toBe(true);

    const d = await signIn(worker("owner", rows, handle));
    expect(d.el("settings-key-reset").hidden).toBe(false);
    d.ctx.resetSettingsKeys();
    expect(d.sent.filter((r) => r.path === "/settings/secrets/reset-key")).toEqual([]);
    expect(d.el("confirm-title").textContent).toBe("Reset saved keys?");
    await d.confirm();
    expect(d.sent.filter((r) => r.path === "/settings/secrets/reset-key").map((r) => r.method)).toEqual(["POST"]);
    expect(d.el("settings-key-reset").hidden).toBe(true);
    expect(d.toasts.at(-1)!.message).toBe("Saved keys reset. Enter the saved values again.");
  });

  it("a status read that answers after a newer one is dropped, so it never puts back what was there before", async () => {
    let release: (r: Reply) => void = () => {};
    let first = true;
    const rows = status({ RESEND_API_KEY: saved() });
    const d = await bootDashboard({
      answer: worker("owner", rows, (r) => {
        if (r.path !== "/settings/secrets" || r.method !== "GET" || !first) return undefined;
        first = false;
        return new Promise<Reply>((done) => { release = done; });
      }),
      stored: { sb_url: ORIGIN, sb_token: "tok" },
    });
    void d.ctx.openSettings("notifications");
    await settle();
    d.ctx.closeSettings();
    await d.ctx.openSettings("notifications");
    await settle();
    expect(state(d, "RESEND_API_KEY")).toBe("Set by <b>Olga</b> on Dec 18, 2026");
    release({ body: { ok: true, settings: status() } });
    await settle();
    expect(state(d, "RESEND_API_KEY")).toBe("Set by <b>Olga</b> on Dec 18, 2026");
  });

  describe("email", () => {
    const notifications = async (answer: Answer) => {
      const d = await bootDashboard({ answer, stored: { sb_url: ORIGIN, sb_token: "tok" } });
      await d.ctx.openSettings("notifications");
      await settle();
      return d;
    };
    const held = () => {
      let release: () => void = () => {};
      const gate = (r: Sent): Reply | Promise<Reply> | undefined =>
        (r.method === "PATCH" ? new Promise<Reply>((done) => { release = () => done({ body: { ok: true } }); }) : undefined);
      return { gate, release: () => release() };
    };

    it("a key typed with a new sender is still saved when the section is left while the sender saves", async () => {
      const { gate, release } = held();
      const d = await notifications(worker("owner", status(), gate));
      d.el("email-from").value = "Brain <brain@example.com>";
      type(d, { RESEND_API_KEY: "re_key" });
      const saving = d.ctx.saveEmailSetup();
      await settle();
      d.ctx.forgetTypedSettings();
      release();
      await saving;
      expect(puts(d)).toEqual([["/settings/secrets/RESEND_API_KEY", { value: "re_key" }]]);
    });

    it("a new sender alone, with Replace open and nothing typed, is a finished save", async () => {
      const d = await notifications(worker("owner", status({ RESEND_API_KEY: saved() })));
      d.ctx.replaceSettingValue("RESEND_API_KEY");
      d.el("email-from").value = "Brain <brain@example.com>";
      await d.ctx.saveEmailSetup();
      expect(d.el("email-error").hidden).toBe(true);
      expect(puts(d)).toEqual([]);
    });

    it("the provider menu, Save and Test stay off while a provider change is on its way", async () => {
      const { gate, release } = held();
      const d = await notifications(worker("owner", status(), gate));
      d.el("email-provider").value = "smtp2go";
      const saving = d.ctx.saveEmailProvider();
      await settle();
      expect(["email-provider", "email-save", "email-test"].map((id) => d.el(id).disabled)).toEqual([true, true, true]);
      release();
      await saving;
      expect(["email-provider", "email-save", "email-test"].map((id) => d.el(id).disabled)).toEqual([false, false, false]);
    });

    it("the Set up badge goes by what the chosen provider needs", async () => {
      const provider = (name: string) => (r: Sent): Reply | undefined =>
        (r.path === "/config" && r.method === "GET" ? { body: { ok: true, config: { REQUIRE_SSO: "off", EMAIL_PROVIDER: name, EMAIL_FROM: "" }, defaults: {} } } : undefined);
      const cloudflare = await notifications(worker("owner", status(), provider("cloudflare")));
      expect(cloudflare.el("settings-badge-notifications").hidden).toBe(true);
      const smtp = await notifications(worker("owner", status({ RESEND_API_KEY: saved() }), provider("smtp2go")));
      expect(smtp.el("settings-badge-notifications").hidden).toBe(false);
      const resend = await notifications(worker("owner", status({ RESEND_API_KEY: saved() }), provider("resend")));
      expect(resend.el("settings-badge-notifications").hidden).toBe(true);
    });
  });
});
