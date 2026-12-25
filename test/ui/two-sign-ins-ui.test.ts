/** Google and single sign-on on one account, the rules for people who have single sign-on, and an address for every account. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bootDashboard, settle, type Reply, type Sent } from "./_dashboard-harness";

const DAY = Date.UTC(2026, 10, 3, 12);
const SSO = { linked: true, label: "dana@corp.test", linkedAt: DAY };
const GOOGLE = { label: "dana@mail.test", linkedAt: DAY };
const BOTH = { ...SSO, alsoGoogle: GOOGLE };
const NOBODY = { people: 0, only_google: 0, names: [] as string[] };
const RULES = { passkey: true, google: true, email: true, google_domains: [] as string[] };

interface World { who?: "owner" | "admin" | "member"; locale?: "it"; signIn?: unknown; me?: object; others?: object[]; rules?: Partial<typeof RULES> | null; may?: unknown; sso?: { on: boolean; set_up: boolean }; google?: { on: boolean; set_up: boolean }; outside?: object; answer?: (r: Sent) => Reply | undefined }

async function boot(w: World = {}) {
  const who = w.who ?? "owner";
  const signIn = w.signIn ?? SSO;
  const rules = w.rules === null ? undefined : { ...RULES, ...w.rules };
  const way = { on: true, only_way: 0, set_up: true };
  const me = { userId: "dana", name: "Dana", email: "dana@corp.test", emailConfirmed: true, settingsOwner: who === "owner", singleSignOn: true, googleSignIn: true, signIn, can: who === "member" ? [] : ["run", "settings.see"], ...w.me };
  const members = [{ userId: "dana", name: "Dana", role: "admin", email: "dana@corp.test", emailConfirmed: true, signIn, teamIds: [] }, ...(w.others ?? [])];
  const d = await bootDashboard({
    locale: w.locale, stored: {},
    answer: (r) => {
      const special = w.answer?.(r);
      if (special) return special;
      if (r.path === "/sign-in/options") return { body: { oidc: true, google: true, passkeys: true, tokens: false } };
      if (r.path === "/team/me") return { body: { ok: true, profile: me } };
      if (r.path === "/team/members" && who === "member") return { status: 403, body: { ok: false } };
      if (r.path === "/team/members") return { body: { ok: true, you: "dana", ownerId: who === "owner" ? "dana" : "olga", singleSignOn: true, googleSignIn: true, members } };
      if (r.path === "/team/roster") return { body: { ok: true, admin: false, you: "dana", teams: [], members: [{ userId: "dana", name: "Dana", role: "member" }] } };
      if (r.path === "/sign-in/methods") return { body: { ok: true, may: w.may === undefined ? "settings" : w.may, admins_may: false, passkey: way, google: { ...way, ...w.google }, sso: { ...way, ...w.sso }, code: { only_way: 0 }, token: { only_way: 0 }, ...(rules && { rules }), ...(r.url.includes("google_domains=") && { outside: w.outside ?? { refused: NOBODY, unknown: NOBODY } }) } };
      if (r.path === "/sign-in/rules" && r.method === "PATCH") { Object.assign(rules!, r.body); return { body: { ok: true, rules } }; }
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/config") return { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, TOKEN_SIGN_IN: "off" } } };
      return { body: { ok: true } };
    },
  });
  d.run("AUTH_TOKEN = SESSION_AUTH");
  // Which every field of a browser has.
  for (const id of ["profile-email", "google-domains"]) d.el(id).defaultValue = "";
  await d.ctx.loadTeam();
  await settle();
  const writes = () => d.sent.filter((r) => r.method !== "GET").map((r) => [r.path, r.body]);
  const own = () => { d.ctx.openPerson("dana"); return d.el("people-one-body").innerHTML as string; };
  return { ...d, writes, own };
}
const buttons = (html: string) => [...html.matchAll(/<button[^>]*id="person-([^"]+)"/g)].map((m) => m[1]);

describe("two sign-ins on one account", () => {
  it("says both, and offers to add the missing one and to remove one", async () => {
    let html = (await boot({ signIn: BOTH })).own();
    expect(html).toContain("Single sign-on: dana@corp.test, linked Nov 3, 2026; Google · dana@mail.test · linked Nov 3, 2026");
    expect(buttons(html)).toEqual(expect.arrayContaining(["google-end", "sso-end"]));
    expect(buttons(html)).not.toEqual(expect.arrayContaining(["google"]));
    html = (await boot({ signIn: SSO })).own();
    expect(buttons(html)).toContain("google");
    expect(buttons(html)).not.toContain("sso-end");
    html = (await boot({ signIn: { linked: true, google: true, ...GOOGLE } })).own();
    expect(buttons(html)).toEqual(expect.arrayContaining(["sso", "google-end"]));
  });

  it("shows the owner one button to remove Google while tokens are off, and hides none that removes more", async () => {
    const only = { linked: true, google: true, ...GOOGLE };
    const ends = (html: string) => buttons(html).filter((id) => /sign-in|end/.test(id)).sort();
    expect(ends((await boot({ signIn: only })).own())).toEqual(["google-end"]);
    // An admin's, and the owner's with their password, takes their passkeys as well.
    expect(ends((await boot({ who: "admin", signIn: only })).own())).toEqual(["google-end", "sign-in"]);
    const password = await boot({ signIn: only });
    password.run('TOKEN_SIGN_IN = true; AUTH_TOKEN = "t"');
    expect(ends(password.own())).toEqual(["google-end", "sign-in"]);
    expect(buttons((await boot({ signIn: SSO })).own())).toContain("sign-in");
    // Opened from another address there is no button for Google alone, so the other one stays.
    const d = await boot({ signIn: only });
    d.run('WORKER_URL = "https://elsewhere.example"');
    expect(buttons(d.own()).filter((id) => /sign-in|end/.test(id))).toEqual(["sign-in"]);
  });

  it("sends the owner to their password only for what the page has no button for", async () => {
    const said = async (signIn: unknown, sso = true) => { const d = await boot({ signIn }); d.run(`TOKEN_SIGN_IN = true; SINGLE_SIGN_ON = ${sso}`); return d.own().includes(d.ctx.t("signIn.ownerNeedsPassword")); };
    expect([await said(SSO), await said(BOTH), await said({ linked: true, google: true, ...GOOGLE })]).toEqual([true, false, false]);
    // Without single sign-on there is only what is still linked with it.
    expect([await said(SSO, false), await said({ linked: true, google: true, ...GOOGLE }, false)]).toEqual([true, false]);
  });

  it("a member removes their own Google, never their single sign-on", async () => {
    const d = await boot({ who: "member", signIn: BOTH });
    const html = d.el("team-member-view").innerHTML;
    expect([html.includes("removeOneSignIn('google')"), html.includes("removeOneSignIn('sso')")]).toEqual([true, false]);
    d.ctx.removeOneSignIn("google");
    expect(d.el("confirm-body").textContent).toContain("Your other ways to sign in stay.");
    expect(d.writes()).toEqual([]);
    await d.confirm();
    expect(d.writes()).toEqual([["/sign-in/remove-one", { way: "google" }]]);
  });

  it("whoever came with a token gets no button, and one refusal is said in words", async () => {
    const d = await boot({ who: "member", signIn: BOTH, answer: (r) => (r.path === "/sign-in/remove-one" ? { status: 409, body: { ok: false, code: "last_way_in", error: "x" } } : undefined) });
    d.ctx.removeOneSignIn("google");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toBe(d.ctx.t("tokenSignIn.lastWayIn"));
    d.run("AUTH_TOKEN = 'tok'");
    expect(d.run(`ownSignInButtons(${JSON.stringify(BOTH)}, false)`)).toBe("");
  });

  it("the owner sees both before making somebody an admin", async () => {
    const d = await boot();
    const facts = JSON.stringify(d.run(`makeAdminFacts({ name: "Bo", email: "bo@x.test", emailConfirmed: false, signIn: ${JSON.stringify(BOTH)} }, [])`));
    for (const said of ["dana@corp.test", "dana@mail.test", "bo@x.test (not confirmed)"]) expect(facts).toContain(said);
  });
});

describe("the rules for people who have single sign-on", () => {
  const rulesPage = async (w: World = {}) => { const d = await boot(w); await d.ctx.openSettings("sign-in"); for (let i = 0; i < 5; i++) await settle(); return d; };

  it("shows what is allowed, asks before one goes off, and not before it goes on", async () => {
    const d = await rulesPage({ rules: { email: false } });
    expect(["passkey", "google", "email"].map((way) => [d.el(`sso-also-${way}`).checked, d.el(`sso-also-${way}`).disabled])).toEqual([[true, false], [true, false], [false, false]]);
    await d.ctx.switchSsoAlso("google", false);
    expect(d.el("confirm-body").textContent).toContain("The owner is not affected.");
    expect(d.writes()).toEqual([]);
    await d.confirm();
    await d.ctx.switchSsoAlso("email", true);
    expect(d.writes()).toEqual([["/sign-in/rules", { google: false }], ["/sign-in/rules", { email: true }]]);
    expect([d.el("sso-also-google").checked, d.el("sso-also-email").checked]).toEqual([false, true]);
  });

  it("is only there with single sign-on, or while a rule is in force without it, and says then who is stuck", async () => {
    const hidden = async (w: World) => { const d = await rulesPage(w); return [d.el("sso-rules").hidden, d.el("sso-rules-stuck").hidden]; };
    expect((await hidden({ sso: { on: true, set_up: false } }))[0]).toBe(true);
    expect((await hidden({ rules: null }))[0]).toBe(true);
    expect(await hidden({})).toEqual([false, true]);
    expect(await hidden({ sso: { on: true, set_up: false }, rules: { passkey: false } })).toEqual([false, false]);
    expect(await hidden({ sso: { on: false, set_up: true }, rules: { passkey: false } })).toEqual([false, false]);
  });

  it("whoever only reads it changes nothing", async () => {
    const d = await rulesPage({ who: "admin", may: null });
    expect(["sso-also-passkey", "sso-also-google", "sso-also-email", "google-domains", "google-domains-save"].map((id) => d.el(id).disabled)).toEqual([true, true, true, true, true]);
  });
});

describe("the domains of Google", () => {
  const page = async (w: World = {}) => { const d = await boot(w); await d.ctx.openSettings("sign-in", "google"); for (let i = 0; i < 5; i++) await settle(); return d; };
  const type = async (d: Awaited<ReturnType<typeof page>>, value: string) => { d.el("google-domains").value = value; await d.ctx.saveGoogleDomains(); };
  const NO_SSO = { on: true, set_up: false };

  it("are on the page of Google whenever Google is set up, also without single sign-on, and stay while some are in force", async () => {
    const hidden = async (w: World) => (await page(w)).el("google-domains-box").hidden;
    expect(await hidden({ sso: NO_SSO })).toBe(false);
    expect(await hidden({})).toBe(false);
    expect(await hidden({ sso: NO_SSO, google: { on: true, set_up: false } })).toBe(true);
    expect(await hidden({ google: { on: true, set_up: false }, rules: { google_domains: ["corp.test"] } })).toBe(false);
    expect(await hidden({ rules: null })).toBe(true);
    const html = readFileSync("public/index.html", "utf8");
    const at = html.indexOf('id="google-domains"');
    expect(at).toBeGreaterThan(0);
    expect(html).toContain('id="org-page-google"');
    expect([html.lastIndexOf('id="org-page-', at)]).toEqual([html.indexOf('id="org-page-google"')]);
    // Not a reason to show the rules of single sign-on.
    expect((await page({ sso: NO_SSO, rules: { google_domains: ["corp.test"] } })).el("sso-rules").hidden).toBe(true);
  });

  it("an admin whom the owner lets change them finds the field and saves, one who only reads finds it locked", async () => {
    let d = await page({ who: "admin", may: "switches", sso: NO_SSO });
    expect([d.el("org-page-google").hidden, d.el("google-domains-box").hidden, d.el("google-domains").disabled, d.el("google-domains-save").disabled]).toEqual([false, false, false, false]);
    expect(d.run(`ORG_PAGES.find((l) => l.id === "google").when()`)).toBe(true);
    await type(d, "corp.test");
    await d.confirm();
    expect(d.writes()).toEqual([["/sign-in/rules", { google_domains: ["corp.test"] }]]);
    d = await page({ who: "admin", may: null, sso: NO_SSO });
    expect([d.el("google-domains-box").hidden, d.el("google-domains").disabled, d.el("google-domains-save").disabled]).toEqual([false, true, true]);
  });

  it("are sent as they are typed, stay typed when they are refused, and clearing them asks nothing", async () => {
    const d = await page({ sso: NO_SSO, answer: (r) => (r.url.includes("google_domains=nope") ? { status: 400, body: { ok: false, code: "bad_domains", error: "x" } } : undefined) });
    await type(d, "nope");
    expect([d.toasts.at(-1)!.message, d.el("google-domains").value, d.writes()]).toEqual(["That is not a domain. Write it like example.com.", "nope", []]);
    await type(d, "corp.test, lab.test");
    expect(d.el("confirm-body").textContent).toContain("corp.test, lab.test");
    expect(d.el("confirm-body").textContent).toContain("Everybody who has Google linked now has an account from there.");
    expect(d.writes()).toEqual([]);
    await d.confirm();
    expect(d.writes().at(-1)).toEqual(["/sign-in/rules", { google_domains: ["corp.test", "lab.test"] }]);
    expect(d.el("google-domains").value).toBe("corp.test, lab.test");
    await type(d, "");
    expect(d.writes().at(-1)).toEqual(["/sign-in/rules", { google_domains: [] }]);
  });

  it("stay as they are typed while another rule is saved", async () => {
    const d = await page({ rules: { google_domains: ["corp.test"] } });
    d.el("google-domains").value = "corp.test, la";
    await d.ctx.saveSsoRule({ passkey: true }, "sso-also-passkey");
    expect(d.el("google-domains").value).toBe("corp.test, la");
  });

  it("say before saving whom they shut out, and who has no other way in", async () => {
    const outside = { refused: { people: 12, only_google: 11, names: ["Bo", "Cy"] }, unknown: { people: 1, only_google: 0, names: [] } };
    let d = await page({ sso: NO_SSO, outside });
    await type(d, "corp.test");
    let said = d.el("confirm-body").textContent;
    for (const part of ["12 people have a Google account from elsewhere", "No other way in here: Bo, Cy and 9 more.", "For 1 person Google has not said the domain yet.", "The owner is not affected."]) expect(said).toContain(part);
    expect(said).not.toContain("undefined");
    d = await page({ locale: "it", outside: { refused: { people: 1, only_google: 1, names: ["Bo"] }, unknown: NOBODY } });
    await type(d, "corp.test");
    said = d.el("confirm-body").textContent;
    expect(said).toContain("1 persona ha un account Google di un altro dominio");
    expect(said).toContain("Nessun altro modo di accedere qui: Bo.");
  });

  it("are not saved when nobody can say whom they shut out", async () => {
    const d = await page({ answer: (r) => (r.url.includes("google_domains=") ? { status: 500, body: { ok: false, error: "Try again" } } : undefined) });
    await type(d, "corp.test");
    expect([d.toasts.length > 0, d.writes(), d.el("google-domains").value]).toEqual([true, [], "corp.test"]);
  });
});

describe("an address for every account", () => {
  const none = { email: null, emailConfirmed: false };

  it("asks somebody who has none once, and blocks nothing", async () => {
    const d = await boot({ who: "member", me: none });
    expect(d.el("account-note").innerHTML).toContain("Add your email address");
    d.ctx.closeAccountNote("no-email-dana");
    expect(d.el("account-note").hidden).toBe(true);
    await d.ctx.loadTeam();
    expect(d.el("account-note").hidden).toBe(true);
  });

  it.each([["a child", { ...none, child: true }], ["whoever has one", {}], ["a code by email", { ...none, byCode: true }], ["an older Worker", { email: null, emailConfirmed: undefined }]])("does not ask: %s", async (_, me) => {
    expect((await boot({ who: "member", me })).el("account-note").hidden).toBe(true);
  });

  it("is saved in Settings > General, and an unconfirmed one is shown as such", async () => {
    const d = await boot({ who: "member", me: { email: "dana@corp.test", emailConfirmed: false } });
    await d.ctx.loadProfileName();
    expect([d.el("profile-email").value, d.el("profile-email-note").textContent]).toEqual(["dana@corp.test", "Not confirmed. It says where to reach you and proves nothing about who you are."]);
    d.el("profile-email").value = " new@corp.test ";
    await d.ctx.saveProfileEmail();
    expect(d.writes()).toEqual([["/team/profile", { email: "new@corp.test" }]]);
  });

  it("admins see who has none, and which one nobody confirmed", async () => {
    const person = (userId: string, more: object) => ({ userId, name: userId, role: "member", lastUsedAt: DAY, teamIds: [], ...more });
    const d = await boot({ others: [person("ann", none), person("bo", { email: "bo@x.test", emailConfirmed: false }), person("kit", { ...none, child: true })] });
    const line = (id: string) => new RegExp(`id="person-line-${id}"[^]*?summary[^>]*>([^<]*)<`).exec(d.el("team-list").innerHTML)?.[1];
    expect([line("ann"), line("bo"), line("kit")]).toEqual(["No email address", "", ""]);
    const facts = (id: string) => { d.ctx.openPerson(id); return d.el("people-one-body").innerHTML; };
    expect(facts("bo")).toContain("bo@x.test (not confirmed)");
    expect(facts("kit")).toContain("A child may be without one.");
  });
});

describe("a sign-in that was added", () => {
  it.each([[undefined, "a passkey", "If this was not you"], ["it", "una passkey", "Se non sei stato tu"]] as const)("is said on the dashboard until it is closed (%s)", async (locale, way, then) => {
    const d = await boot({ who: "member", locale, me: { newSignIn: { way: "passkey", at: DAY } } });
    expect(d.el("account-note").innerHTML).toContain(way);
    expect(d.el("account-note").innerHTML).toContain(then);
    d.ctx.closeAccountNote(`sign-in-dana-${DAY}`);
    expect(d.el("account-note").hidden).toBe(true);
  });

  it("is gone when somebody else is here", async () => {
    const d = await boot({ me: { newSignIn: { way: "google", at: DAY } } });
    d.ctx.forgetSignIn();
    expect([d.el("account-note").hidden, d.el("account-note").innerHTML, d.el("profile-email").value]).toEqual([true, "", ""]);
  });
});
