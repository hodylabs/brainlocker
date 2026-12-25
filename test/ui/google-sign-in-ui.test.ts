/** Signing in with Google in the dashboard: the button, its page in Settings > Sign-in, and linking one's own account. */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Answer, type Dashboard, type Reply, type Sent } from "./_dashboard-harness";

const NAMES = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
const CALLBACK = `${ORIGIN}/sign-in/google/callback`;
const saved = (names: string[]) => names.map((name) => ({ name, source: "saved", updatedBy: null, updatedAt: 1 }));
const NOT_LINKED = { linked: false, label: null, linkedAt: null };
const LINKED = { linked: true, label: "dana@example.test", linkedAt: Date.UTC(2026, 11, 3, 12), google: true };

const card = (d: Dashboard) => ["auth-sso", "auth-passkey", "auth-google"].filter((id) => d.el(id).style.display !== "none");
const main = (d: Dashboard) => ["auth-sso", "auth-passkey", "auth-google"].filter((id) => d.el(id).classList.contains("btn-primary"));

describe("the sign-in screen", () => {
  const options = (body: object): Answer => (r) => (r.path === "/sign-in/options" ? { body } : { status: 401, body: { ok: false, code: "invalid_token" } });

  it("shows each way that is on, the first as the main one, and the token form behind its link", async () => {
    for (const [body, shown] of [
      [{ google: true }, ["auth-google"]],
      [{ oidc: true, google: true }, ["auth-sso", "auth-google"]],
      [{ oidc: true }, ["auth-sso"]],
      // The browser of the tests has no passkeys.
      [{ passkeys: true, google: true }, ["auth-google"]],
      [{ google: "yes" }, []],
    ] as const) {
      const d = await bootDashboard({ answer: options(body) });
      expect([body, card(d), main(d)]).toEqual([body, shown, shown.slice(0, 1)]);
      expect(d.el("auth-form").style.display).toBe(shown.length ? "none" : "");
    }
    expect(HTML).toMatch(/<a [^>]*id="auth-google"[^>]*href="\/sign-in\/google\/start"/);
  });

  it("with tokens off, Google alone is a way in: nothing says that nobody can sign in", async () => {
    const d = await bootDashboard({ answer: options({ google: true, tokens: false }) });
    expect([d.el("auth-setup").hidden, d.el("auth-no-passkeys").hidden, d.el("auth-no-way").hidden, d.run("nobodyCanSignIn")]).toEqual([true, true, false, false]);
  });

  it("is not single sign-on", async () => {
    expect((await bootDashboard({ answer: options({ google: true }) })).run("SINGLE_SIGN_ON")).toBe(false);
  });
});

type Who = "owner" | "admin" | "member";
type State = { rows?: any[]; google?: boolean; sso?: boolean; signIn?: object; token?: boolean; locale?: "en" | "it"; url?: string; config?: object; clipboard?: (t: string) => unknown; handle?: (r: Sent) => Reply | undefined };

async function signedIn(who: Who, o: State = {}) {
  const rows = o.rows ?? [];
  const offered = { singleSignOn: !!o.sso, googleSignIn: !!o.google };
  const signIn = o.google || o.sso ? { signIn: o.signIn ?? NOT_LINKED } : {};
  const id = `usr-${who}`;
  return bootDashboard({
    locale: o.locale, clipboard: o.clipboard,
    stored: o.token || o.url ? { sb_url: o.url ?? ORIGIN, sb_token: "tok" } : {},
    answer: (sent) => {
      // A dashboard may talk to a Worker at another address.
      const r = { ...sent, path: new URL(sent.url).pathname };
      const special = o.handle?.(r);
      if (special) return special;
      if (r.path === "/sign-in/options") return { body: { google: true } };
      if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: rows } };
      if (r.path.startsWith("/settings/secrets/")) {
        const name = r.path.split("/").at(-1)!;
        const at = rows.findIndex((x) => x.name === name);
        if (at >= 0) rows.splice(at, 1);
        if (r.method === "PUT") rows.push({ ...saved([name])[0], ...(name === "GOOGLE_CLIENT_ID" && { value: r.body.value }) });
        offered.googleSignIn = rows.filter((x) => NAMES.includes(x.name)).length === 2;
        return { body: { ok: true, settings: rows } };
      }
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: id, name: "Dana", owner: who === "owner", settingsOwner: who === "owner", ...(offered.googleSignIn || offered.singleSignOn ? { ...offered, signIn: o.signIn ?? NOT_LINKED } : {}) } } };
      if (r.path === "/team/members") return who === "member" ? { status: 403, body: { ok: false } } : { body: { ok: true, you: id, ownerId: "usr-owner", ...offered, members: [{ userId: id, name: "Dana", role: "admin", passkeys: 1, ...signIn }] } };
      if (r.path === "/team/roster") return { body: { ok: true, admin: false, you: id, members: [{ userId: id, name: "Dana", role: "member" }], teams: [] } };
      if (r.path === "/config") return { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, TOKEN_SIGN_IN: "on", ...o.config } } };
      return { body: { ok: true } };
    },
  });
}
async function googlePage(who: Who, o: State = {}) {
  const d = await signedIn(who, o);
  await d.ctx.openSettings("sign-in", "google");
  await settle();
  await settle();
  return d;
}
const line = (d: Dashboard) => /id="org-line-google"[^]*?summary[^>]*>([^<]*)</.exec(d.el("sign-in-lines").innerHTML)?.[1];

describe("Settings > Sign-in > Google", () => {
  it("shows the address to add, exactly, and copies it", async () => {
    const copied: string[] = [];
    const d = await googlePage("owner", { clipboard: (t) => void copied.push(t) });
    expect([d.el("org-page-google").hidden, d.el("settings-google-callback").textContent, d.el("settings-google-also").hidden]).toEqual([false, CALLBACK, true]);
    await d.ctx.copyGoogleCallback();
    expect(copied).toEqual([CALLBACK]);
    // The one of single sign-on stays what it was.
    expect(d.el("settings-callback").textContent).toBe(`${ORIGIN}/sign-in/callback`);
  });

  it("names the Worker's own address too when the dashboard is on another one", async () => {
    const copied: string[] = [];
    const d = await googlePage("owner", { clipboard: (t) => void copied.push(t) });
    d.run('WORKER_URL = "https://worker.example"; renderSettingsValues()');
    expect([d.el("settings-google-also").hidden, d.el("settings-google-callback-other").textContent]).toEqual([false, "https://worker.example/sign-in/google/callback"]);
    await d.ctx.copyGoogleCallback(true);
    expect(copied).toEqual(["https://worker.example/sign-in/google/callback"]);
  });

  it("saves both values, never one alone, shows only the client ID, and then offers to link", async () => {
    const d = await googlePage("owner");
    expect([line(d), d.el("settings-google-link").hidden, d.el("settings-google-save").hidden]).toEqual(["Off", true, false]);
    d.el("settings-field-GOOGLE_CLIENT_ID").value = "client-1";
    await d.ctx.saveGoogleSetup();
    expect([d.el("settings-google-error").textContent, d.sent.filter((r) => r.method === "PUT")]).toEqual(["Fill in every empty field before saving.", []]);
    d.el("settings-field-GOOGLE_CLIENT_SECRET").value = "s3cret";
    await d.ctx.saveGoogleSetup();
    await settle();
    expect(d.sent.filter((r) => r.method === "PUT").map((r) => [r.path, r.body])).toEqual([
      ["/settings/secrets/GOOGLE_CLIENT_ID", { value: "client-1" }], ["/settings/secrets/GOOGLE_CLIENT_SECRET", { value: "s3cret" }],
    ]);
    expect([d.el("settings-state-GOOGLE_CLIENT_ID").textContent, d.el("settings-state-GOOGLE_CLIENT_SECRET").textContent]).toEqual(["client-1", expect.stringMatching(/^Set on /)]);
    expect([d.el("settings-field-GOOGLE_CLIENT_SECRET").value, line(d), d.el("settings-google-link").hidden, d.run("SINGLE_SIGN_ON")]).toEqual(["", "Set up", false, false]);
  });

  it("has a Save button only while there is a field to fill in", async () => {
    const d = await googlePage("owner", { rows: saved(NAMES), google: true });
    expect([d.el("settings-google-save").hidden, d.el("settings-signin-save").hidden]).toEqual([true, false]);
    d.ctx.replaceSettingValue("GOOGLE_CLIENT_SECRET");
    expect(d.el("settings-google-save").hidden).toBe(false);
  });

  it("asks before clearing, and says what stops", async () => {
    const d = await googlePage("owner", { rows: saved(NAMES), google: true });
    d.ctx.clearSettingValue("GOOGLE_CLIENT_SECRET");
    expect(d.el("confirm-body").textContent).toContain("Nobody can sign in with Google any more");
    expect(d.sent.filter((r) => r.method === "DELETE")).toEqual([]);
    await d.confirm();
    await settle();
    expect(d.sent.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual(["/settings/secrets/GOOGLE_CLIENT_SECRET"]);
    expect([line(d), d.el("settings-google-link").hidden]).toEqual(["Not complete", true]);
  });

  it("an admin sees it and changes nothing; a member has no such line", async () => {
    const d = await googlePage("admin", { rows: saved(NAMES), google: true });
    expect([d.el("settings-google-actions").hidden, d.el("settings-google-readonly").hidden, d.el("settings-field-GOOGLE_CLIENT_SECRET").hidden, d.el("settings-clear-GOOGLE_CLIENT_ID").hidden]).toEqual([true, false, true, true]);
    expect(line(await googlePage("member", { google: true }))).toBeUndefined();
  });

  it("says when it is set up and still not in use", async () => {
    expect(line(await googlePage("owner", { rows: saved(NAMES), google: true }))).toBe("Set up");
    expect(line(await googlePage("owner", { rows: saved(NAMES), config: { REQUIRE_SSO: "on" } }))).toBe("Set up, not in use");
    const sso = [...saved(["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]), { ...saved(["OIDC_ISSUER"])[0], value: "https://accounts.google.com" }];
    expect(line(await googlePage("owner", { rows: [...saved(NAMES), ...sso], sso: true }))).toBe("Set up, not in use");
    expect(line(await googlePage("owner", { rows: saved(NAMES), google: true, locale: "it" }))).toBe("Configurato");
  });
});

it("the activity log tells Google from single sign-on, in both languages", async () => {
  const said = (d: Dashboard, event: string, detail: object) => d.ctx.activityRow({ event, detail, actor: "Dana", at: 1 });
  const en = await googlePage("owner");
  expect(said(en, "sign_in_linked", { google: true })).toContain("Linked a Google account");
  expect(said(en, "sign_in_linked", { label: "x" })).toContain("Linked single sign-on");
  expect(said(en, "sign_in_sessions_ended", { name: "GOOGLE_CLIENT_ID" })).toContain("came in with Google");
  expect(said(en, "sign_in_sessions_ended", { name: "OIDC_ISSUER" })).toContain("out of single sign-on");
  expect(said(await googlePage("owner", { locale: "it" }), "sign_in_linked", { google: true })).toContain("Ha collegato un account Google");
});

describe("linking one's own Google account", () => {
  const BUTTON = 'id="person-google"';
  const own = async (who: Who, o: State = {}) => {
    const d = await signedIn(who, { google: true, ...o });
    await d.ctx.loadTeam();
    if (who !== "member") d.ctx.openPerson?.(`usr-${who}`);
    d.run(`personOpen = ${who === "member" ? "''" : `'usr-${who}'`}; renderPeople()`);
    return { d, html: d.el(who === "member" ? "team-member-view" : "people-one-body").innerHTML };
  };

  it("everybody signed in has the button on People until something is linked; a token shows none, the owner's excepted", async () => {
    for (const who of ["owner", "admin", "member"] as const) {
      expect([who, (await own(who)).html.includes(BUTTON)]).toEqual([who, true]);
      expect([who, (await own(who, { signIn: LINKED })).html.includes(BUTTON)]).toEqual([who, false]);
      expect([who, (await own(who, { google: false, sso: true })).html.includes(BUTTON)]).toEqual([who, false]);
      expect([who, (await own(who, { token: true })).html.includes(BUTTON)]).toEqual([who, who === "owner"]);
    }
  });

  it("somebody signed in with a code by email is not offered what the Worker refuses then", async () => {
    const { d, html } = await own("member");
    expect(html).toContain(BUTTON);
    d.run("document.body.classList.add('by-code'); renderPeople()");
    expect(d.el("team-member-view").innerHTML).not.toContain(BUTTON);
  });

  it("offers no invite to oneself, and no single sign-on, while there is only Google", async () => {
    for (const who of ["owner", "admin"] as const) {
      const { html } = await own(who);
      expect([html.includes("copySignInInvite"), html.includes("linkOwnSignIn")]).toEqual([false, false]);
    }
  });

  it("says Google, not single sign-on, with the label as text", async () => {
    for (const who of ["admin", "member"] as const) {
      const { html } = await own(who, { signIn: { ...LINKED, label: "<b>dana</b>" } });
      expect(html).toContain("Google · &lt;b&gt;dana&lt;/b&gt; · linked Dec 3, 2026");
      expect(html).not.toContain("ingle sign-on");
      expect((await own(who)).html).toContain("No Google account linked");
    }
  });

  it("asks the Worker, then goes where it says; a refusal is said in words", async () => {
    let answer: Reply = { body: { ok: true, url: "https://accounts.google.com/o/oauth2/v2/auth?x=1" } };
    const { d } = await own("member", { handle: (r) => (r.path === "/sign-in/google/link" ? answer : undefined) });
    await d.ctx.linkGoogle();
    expect(d.sent.filter((r) => r.path === "/sign-in/google/link").map((r) => [r.method, r.headers.get("X-SB-Session"), r.headers.get("Authorization")])).toEqual([["POST", "1", null]]);
    expect(d.run("window.location.href")).toBe("https://accounts.google.com/o/oauth2/v2/auth?x=1");
    for (const [status, code, words] of [[403, "sign_in_first", "You are signed in with a token"], [409, "already_linked", "already has a Google account linked"]] as const) {
      answer = { status, body: { ok: false, error: "x", code } };
      await d.ctx.linkGoogle();
      expect(d.toasts.at(-1)!.message).toContain(words);
    }
  });
});

describe("a Google link on the People screen", () => {
  it.each([["en", "not in use"], ["it", "non in uso"]] as const)("says when it is not in use (%s)", async (locale, words) => {
    // Google taken away, or single sign-on required: the link is still there and opens nothing.
    const text = async (google: boolean) => (await signedIn("owner", { google, sso: true, signIn: LINKED, locale })).run(`signInText(${JSON.stringify(LINKED)})`);
    expect(await text(true)).not.toContain(words);
    expect(await text(false)).toMatch(new RegExp(`^Google · dana@example\\.test · .* · ${words}$`));
  });
  it("says it too where the owner checks somebody before making them an admin", async () => {
    const d = await signedIn("owner", { google: false, sso: true });
    expect(JSON.stringify(d.run(`makeAdminFacts({ name: "Dana", signIn: ${JSON.stringify(LINKED)} }, [])`))).toContain("not in use");
  });
});
