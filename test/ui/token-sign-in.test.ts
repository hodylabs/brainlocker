/** What the dashboard shows once tokens are off, the owner's switch for it, and that nothing changes while they are on. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Answer, type Dashboard } from "./_dashboard-harness";

const read = (rel: string) => readFileSync(resolve(import.meta.dirname, "../..", rel), "utf8");
const stored = { sb_url: ORIGIN, sb_token: "tok" };
const REFUSED = { status: 401, body: { ok: false, error: "x", code: "tokens_off" } };
const options = (body: object): Answer => (r) => (r.path === "/sign-in/options" ? { body } : { status: 401, body: { ok: false } });
const isOff = (d: Dashboard) => d.run("TOKEN_SIGN_IN") === false;
const hiddenParts = (d: Dashboard) => ["auth-setup", "auth-no-passkeys", "auth-no-way"].map((id) => d.el(id).hidden);
const posts = (d: Dashboard, path: string) => d.sent.filter((r) => r.path === path && r.method === "POST");

describe("the sign-in screen", () => {
  it("hides every token part through one attribute, and nothing without it", () => {
    for (const id of ["auth-owner-toggle", "auth-subtitle", "auth-form", "auth-invite-toggle", "auth-invite-help"]) {
      expect(HTML.match(new RegExp(`<[a-z]+[^>]*\\bid="${id}"[^>]*>`))![0], id).toContain('data-tokens="on"');
    }
    expect(read("public/css/main.css")).toMatch(
      /:root\[data-token-sign-in='off'\] \[data-tokens='on'\],\s*:root:not\(\[data-token-sign-in='off'\]\) \[data-tokens='off'\] \{\s*display: none !important;/,
    );
  });

  it.each([[{ oidc: true, passkeys: false }], [{ oidc: true, tokens: true }]])("stays as it was for %o", async (body) => {
    expect(isOff(await bootDashboard({ answer: options(body) }))).toBe(false);
  });

  it("points to the setup page while nobody has a way in", async () => {
    const d = await bootDashboard({ answer: options({ oidc: false, passkeys: false, tokens: false }) });
    expect(isOff(d)).toBe(true);
    expect(hiddenParts(d)).toEqual([false, true, true]);
    expect(d.replaced).toEqual(["/setup"]);
    expect(HTML).toMatch(/id="auth-setup-link" href="\/setup"/);
  });

  it("says that single sign-on is required but missing, not that nobody set up sign-in", async () => {
    const d = await bootDashboard({ answer: options({ tokens: false, requireSso: true }) });
    expect(hiddenParts(d)).toEqual([false, true, true]);
    expect(d.replaced).toEqual([]);
    expect(d.el("auth-setup-about").textContent).toMatch(/requires single sign-on, but it is not set up/);
    const plain = await bootDashboard({ answer: options({ tokens: false }) });
    expect(plain.el("auth-setup-about").textContent).toBe(""); // As the page has it.
    expect(HTML).toMatch(/id="auth-setup-about" data-i18n="auth.setupAbout">Nobody has set up sign-in here yet/);
  });

  it("says why no passkey can sign in when the key for saved values is lost", async () => {
    const d = await bootDashboard({ answer: options({ passkeys: true, tokens: false }) });
    expect(d.run("signInRefusal('key_lost')")).toMatch(/\/setup with a new setup code, then choose Reset saved keys/);
  });

  it("says so when this browser cannot use the passkeys that are there", async () => {
    const d = await bootDashboard({ answer: options({ oidc: false, passkeys: true, tokens: false }) });
    expect(hiddenParts(d)).toEqual([true, false, true]);
  });

  it("sends nobody to the setup page who is signed in, or could sign in", async () => {
    const me = { ok: true, profile: { userId: "u1", name: "Ada" } };
    const signedIn = await bootDashboard({ answer: (r) => (r.path === "/sign-in/options" ? { body: { tokens: false } } : r.path === "/team/me" ? { body: me } : { body: {} }) });
    expect(signedIn.run("AUTH_TOKEN === SESSION_AUTH")).toBe(true);
    const others = await Promise.all([{ passkeys: true, tokens: false }, { oidc: true, tokens: false }, { oidc: false, tokens: true }].map((body) => bootDashboard({ answer: options(body) })));
    for (const d of [signedIn, ...others]) expect(d.replaced).toEqual([]);
  });

  it("says who to ask beside a button that works", async () => {
    const d = await bootDashboard({ answer: options({ oidc: true, passkeys: false, tokens: false }) });
    expect(d.el("auth-sso").style.display).toBe("");
    expect(hiddenParts(d)).toEqual([true, true, false]);
  });
});

describe("a token this browser kept", () => {
  it("is dropped and the page opens again, once", async () => {
    const d = await bootDashboard({ answer: () => REFUSED, stored });
    expect(d.local.has("sb_token")).toBe(false);
    expect(d.reloads).toHaveLength(1);
    // What the reload finds: no token, so nothing is refused again.
    const again = await bootDashboard({ answer: options({ oidc: true, tokens: false }), stored: Object.fromEntries(d.local) });
    expect(again.reloads).toEqual([]);
    expect(again.el("auth-error").textContent).toBe("");
  });

  it("does not reload for ever when the browser will not let go of it", async () => {
    const d = await bootDashboard({ answer: (r) => (r.path === "/sign-in/options" ? { body: { oidc: true, tokens: false } } : undefined), stored });
    d.run("localStorage.removeItem = () => { throw new Error('blocked') }; AUTH_TOKEN = 'tok'; WORKER_URL = window.location.origin; sessionEnded('tokens_off')");
    await settle();
    expect(d.reloads).toEqual([]);
    expect(d.el("auth-error").textContent).toBe("Token sign-in is off here. Use another way to sign in.");
  });

  it("stays in the desktop app's window, which puts its own token back", async () => {
    const d = await bootDashboard({ answer: () => REFUSED, stored, desktop: true });
    expect(d.reloads).toEqual([]);
    expect(d.el("auth-error").textContent).toContain("Token sign-in is off here.");
  });
});

const STATUS = {
  ok: true, tokenSignIn: "on", canTurnOff: true, blockedReason: null, canTurnOn: true, hasScriptKey: false, setupCodeUnused: false,
  peopleWithoutWayIn: [{ id: "bob", name: "<b>Bob</b>" }], toolsApprovedWithToken: [{ id: "g1", name: "Claude", approvedAt: Date.UTC(2026, 8, 3, 12) }],
  tokensUsedRecently: [{ id: "bob", name: "Bob", lastUsedAt: Date.UTC(2026, 8, 3, 12) }],
};
describe("the owner's switch", () => {
  const open = async (over: object, handle: Answer = () => undefined, locale: "en" | "it" = "en") => {
    const status = { ...STATUS, ...over } as typeof STATUS;
    const d = await bootDashboard({ stored, locale, answer: (r) => {
      const special = handle(r);
      if (special) return special;
      if (r.path === "/config" && r.method === "PATCH") status.tokenSignIn = r.body.TOKEN_SIGN_IN;
      return { body: r.path === "/sign-in/token-status" ? status : { ok: true } };
    } });
    await d.ctx.loadTokenSignIn();
    return d;
  };
  const patches = (d: Dashboard) => d.sent.filter((r) => r.path === "/config" && r.method === "PATCH").map((r) => r.body);

  it("says who loses their way in, what still uses a token and the way back, before anything changes", async () => {
    const d = await open({});
    await d.ctx.changeTokenSignIn("off");
    const body = d.el("confirm-body").textContent;
    expect(body).toContain("1 person has no passkey, Google or single sign-on and cannot sign in any more: <b>Bob</b>.");
    expect(body).toContain("Tokens used in the last 30 days: Bob (Sep 3).");
    expect(body).toContain("There is no script key yet.");
    expect(body).toContain("keep their access until you disconnect them: Claude.");
    expect(body).toContain(`set a new secret named SETUP_CODE in your Cloudflare account and open ${ORIGIN}/setup.`);
    expect(body).not.toContain("AUTH_TOKEN");
    expect(patches(d)).toEqual([]);
  });

  it("turns tokens off, and disconnects the tools only when asked to", async () => {
    const d = await open({});
    await d.ctx.changeTokenSignIn("off");
    await d.confirm();
    expect(patches(d)).toEqual([{ TOKEN_SIGN_IN: "off" }]);
    expect(posts(d, "/sign-in/disconnect-token-tools")).toEqual([]);
    expect(isOff(d)).toBe(true);
    const both = await open({});
    await both.ctx.changeTokenSignIn("off");
    both.el("confirm-checkbox").checked = true;
    await both.confirm();
    expect(posts(both, "/sign-in/disconnect-token-tools")).toHaveLength(1);
  });

  it("keeps saying that tools may still have access until disconnecting them worked", async () => {
    let fails = true;
    const d = await open({}, (r) => (r.path === "/sign-in/disconnect-token-tools" && fails ? { status: 500, body: { ok: false } } : undefined));
    d.ctx.askDisconnectTokenTools();
    await d.confirm();
    const toast = d.toasts.at(-1)!;
    expect(toast.message).toContain("may still have access");
    fails = false;
    await toast.onAction!();
    expect(d.toasts.at(-1)!.message).toBe("AI tools disconnected");
  });

  it("says when it is done but not in the activity log", async () => {
    const d = await open({}, (r) => (r.path === "/sign-in/disconnect-token-tools" ? { status: 200, body: { ok: true, toolsFailed: false, logged: false } } : undefined));
    d.ctx.askDisconnectTokenTools();
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toContain("The activity log could not be written");
  });

  it("changes nothing when the Worker refuses", async () => {
    const d = await open({}, (r) => (r.method === "PATCH" ? { status: 409, body: { ok: false, error: "Not now." } } : undefined));
    await d.ctx.changeTokenSignIn("off");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toBe("Not now.");
    expect(isOff(d)).toBe(false);
    expect(d.el("token-sign-in-select").value).toBe("on");
  });

  it("cannot be used while the Worker says no, and says why", async () => {
    const d = await open({ canTurnOff: false, blockedReason: "Add a passkey first." });
    expect(d.el("token-sign-in-select").disabled).toBe(true);
    expect(d.el("token-sign-in-why").textContent).toBe("Add a passkey first.");
    await d.ctx.changeTokenSignIn("off");
    expect(d.el("confirm-title").textContent).toBe("");
  });

  const LAST = "This is the last way in that is sure to work for you. Add another one first.";
  it.each([
    ["sign_in_first", "en", "first sign in at this address as the owner"], ["sign_in_first", "it", "accedi prima a questo indirizzo"],
    ["a_newer_code", "it", "The Worker's own words."],
  ] as const)("says why in the reader's language, or in the Worker's words: %s, %s", async (blockedCode, locale, text) => {
    const d = await open({ canTurnOff: false, blockedCode, blockedReason: "The Worker's own words." }, undefined, locale);
    expect(d.el("token-sign-in-why").textContent).toContain(text);
  });

  it.each([["en", "has no AUTH_TOKEN that is yours"], ["it", "non ha un AUTH_TOKEN tuo"]] as const)("does the same for a refused change: %s", async (locale, text) => {
    const d = await open({ tokenSignIn: "off" }, (r) => (r.path === "/config" && r.method === "PATCH" ? { status: 409, body: { ok: false, error: "x", code: "no_known_token" } } : undefined), locale);
    await d.ctx.changeTokenSignIn("on");
    await d.confirm();
    expect(d.toasts.map((toast) => toast.message).join()).toContain(text);
  });

  it("explains the last way in wherever the Worker refuses to take it away", async () => {
    const refused = { status: 409, body: { ok: false, error: "x", code: "last_way_in" } };
    const d = await open({}, (r) => (/unlink|secrets\/|passkey\/remove/.test(r.path) && r.method !== "GET" ? refused : undefined));
    d.run("settingsIsOwner = () => true; teamMembers = [{ userId: 'o', name: 'Owner' }]; passkeyState = { passkeys: [{ id: 'k', name: 'Laptop' }] }");
    for (const act of ["unlinkSignIn('o')", "removePasskey('k')", "clearSettingValue('OIDC_ISSUER')"]) {
      d.toasts.length = 0;
      d.run(act);
      await d.confirm();
      expect(d.toasts.map((toast) => toast.message), act).toEqual([LAST]);
    }
  });

  it("tells another admin that only the owner can do this", async () => {
    const d = await open({}, (r) => (r.path === "/sign-in/token-status" ? { status: 403, body: { ok: false } } : undefined));
    expect(d.el("token-sign-in-select").disabled).toBe(true);
    expect(d.el("token-sign-in-why").textContent).toBe("Only the owner can do this.");
  });

  it("is gone with a Worker that has no such setting, and offers no way on where there never was a token", async () => {
    const old = await open({}, (r) => (r.path === "/sign-in/token-status" ? { status: 404, body: "Not found" } : undefined));
    expect(old.el("token-sign-in").hidden).toBe(true);
    const fresh = await open({ tokenSignIn: "off", canTurnOn: false, setupCodeUnused: true });
    expect(fresh.el("token-sign-in-row").hidden).toBe(true);
    expect(fresh.el("token-sign-in-setup-code").hidden).toBe(false);
  });

  it.each([["en", "delete the SETUP_CODE secret"], ["it", "elimina il segreto SETUP_CODE"]] as const)("says when a used setup code is not written down outside the database (%s)", async (locale, words) => {
    const note = async (over: object) => (await open(over, undefined, locale)).el("token-sign-in-setup-code-not-kept");
    expect((await note({})).hidden).toBe(true);
    expect((await note({ setupCodeNotKept: true })).hidden).toBe(false);
    expect((await open({}, undefined, locale)).run("t")("tokenSignIn.setupCodeNotKept")).toContain(words);
  });

  it.each([["en", "can be guessed", "random value"], ["it", "indovinare", "valore casuale"]] as const)("warns the owner of a short AUTH_TOKEN, with what to do, only when the Worker says so (%s)", async (locale, words, cure) => {
    const line = (d: { el: (id: string) => any }) => d.el("token-sign-in-short");
    expect(line(await open({}, undefined, locale)).hidden).toBe(true);
    const d = await open({ tokenShort: true }, undefined, locale);
    expect(line(d).hidden).toBe(false);
    for (const said of [words, cure]) expect(d.run("t")("tokenSignIn.short")).toContain(said);
    // Nothing is taken away from them.
    expect([d.el("token-sign-in-select").value, d.el("token-sign-in-select").disabled]).toEqual(["on", false]);
    expect(HTML).toMatch(/<p class="inline-error" id="token-sign-in-short" data-i18n="tokenSignIn.short" hidden>/);
  });

  it("says that a changed AUTH_TOKEN signed nobody out, only when the Worker reports it", async () => {
    // A Worker that does not send the field yet counts as false.
    expect((await open({ tokenSignIn: "off" })).el("token-sign-in-secret").hidden).toBe(true);
    expect((await open({ tokenSignIn: "off", secretChangedWhileOff: true })).el("token-sign-in-secret").hidden).toBe(false);
    // A hint: a first AUTH_TOKEN on an install without tokens counts as a change too.
    expect(HTML).toMatch(/<p class="digest-note" id="token-sign-in-secret"[^>]*data-i18n="tokenSignIn.secretChanged"/);
  });

  it("asks before turning tokens on again, in Italian too", async () => {
    const d = await open({ tokenSignIn: "off" }, undefined, "it");
    await d.ctx.changeTokenSignIn("on");
    expect(d.el("confirm-body").textContent).toContain("funzionano di nuovo");
    await d.confirm();
    expect(patches(d)).toEqual([{ TOKEN_SIGN_IN: "on" }]);
  });
});

describe("the Team screen with tokens off", () => {
  const INVITE = { link: `${ORIGIN}/sign-in/passkey?invite=1`, expiresAt: Date.UTC(2026, 8, 10) };
  const members = [
    { userId: "olga", name: "Olga", role: "admin", passkeys: 1 }, { userId: "ada", name: "Ada", role: "admin", passkeys: 1 },
    { userId: "bob", name: "Bob", role: "member", passkeys: 1, email: "bob@example.test" }, { userId: "di", name: "Di", role: "member", suspended: true },
  ];
  const open = async (handle: Answer = () => undefined) => {
    const d = await bootDashboard({ answer: (r) => handle(r)
      ?? (r.path === "/sign-in/options" ? { body: { oidc: false, passkeys: true, tokens: false } }
        : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "ada", name: "Ada" } } }
        : r.path === "/team/members" ? { body: { ok: true, you: "ada", ownerId: "olga", members } }
        : r.path === "/team/members/invite" ? { status: 201, body: { ok: true, ...INVITE } } : { body: { ok: true } }) });
    await d.ctx.loadTeam();
    await settle();
    return d;
  };
  const row = (d: Dashboard, name: string): string => { d.ctx.openPerson(d.run("teamMembers").find((m: { name: string }) => m.name === name).userId); return d.el("people-one-body").innerHTML; };

  it("gives a new person an invite, never a token", async () => {
    const d = await open((r) => (r.path === "/team/members" && r.method === "POST"
      ? { status: 201, body: { ok: true, member: { userId: "eve", name: "Eve", email: "eve@example.test" }, invite: INVITE } } : undefined));
    d.el("team-add-name").value = "Eve";
    d.el("team-add-email").value = "eve@example.test";
    await d.ctx.submitNewMember();
    await settle();
    expect(d.el("team-sso-link").textContent).toBe(INVITE.link);
    expect(d.el("team-sso-email-btn").textContent).toBe("Email it to eve@example.test");
    expect(d.el("team-token-value").textContent).toBe("");
  });

  it("takes an account back and invites again, and never offers that for the owner", async () => {
    const d = await open();
    expect(row(d, "Bob")).toContain("Take the account back and invite again");
    expect(row(d, "Olga")).not.toContain("rotateTeamToken");
    await d.ctx.rotateTeamToken("bob");
    expect(d.el("confirm-body").textContent).toContain("Bob is signed out everywhere.");
    expect(d.el("confirm-body").textContent).not.toMatch(/fresh sign-in token/);
    await d.confirm();
    expect(posts(d, "/team/members/token")).toHaveLength(1);
    expect(posts(d, "/team/members/invite").map((r) => r.body)).toEqual([{ id: "bob" }]);
    expect(d.el("team-sso-link").textContent).toBe(INVITE.link);
  });

  it("uses the invite the reset came with, and makes none for someone suspended", async () => {
    const d = await open((r) => (r.path === "/team/members/token" ? { body: { ok: true, ...(r.body.id === "bob" && { invite: INVITE }) } } : undefined));
    for (const id of ["bob", "di"]) {
      await d.ctx.rotateTeamToken(id);
      await d.confirm();
    }
    expect(d.el("team-sso-link").textContent).toBe(INVITE.link);
    expect(posts(d, "/team/members/invite")).toEqual([]);
  });

  it("names the event in the activity list without a token", async () => {
    const d = await open();
    expect(d.ctx.activityEventLabel("member_token_rotated")).toBe("Reset someone’s sign-in");
  });
});

describe("rebuilding search with only the session", () => {
  it("shows the owner the button on the first open of Settings, and lists Upkeep for it", async () => {
    let owner = true;
    const answer: Answer = (r) =>
      r.path === "/settings/secrets" ? { body: { ok: true, settings: [] } }
        : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "o", settingsOwner: owner } } }
          : r.path === "/migration/status" ? { body: { ok: true, state: null, needed: "rebuild" } }
            : r.path === "/sign-in/options" ? { body: { passkeys: true, tokens: false } }
              : { body: { ok: true } };
    const open = async () => {
      const d = await bootDashboard({ answer, stored });
      await d.ctx.openSettings("general");
      await settle();
      return [d.el("rebuild-section").style.display, d.el("rebuild-section").innerHTML.includes("runRebuild(this)"), d.el("settings-nav-upkeep").hidden];
    };
    expect(await open()).toEqual(["", true, false]);
    owner = false;
    expect((await open()).slice(0, 2)).toEqual(["none", false]);
  });
});
