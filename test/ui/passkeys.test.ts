/** Passkeys in the dashboard: signing in, the offer after the setup password, Settings, inviting and the Team rows. */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Answer, type Dashboard } from "./_dashboard-harness";

const KEY = { id: "k1", name: "<b>Laptop</b>", host: "brain.example", createdAt: Date.UTC(2026, 8, 3, 12), lastUsedAt: null };
const OLGA = { userId: "olga", name: "Olga", role: "admin" };
const none: Answer = () => undefined;

/** A Worker with passkeys and no single sign-on, unless `handle` says otherwise. */
const worker = (handle: Answer = none): Answer => (req) => handle(req) ?? (
  req.path === "/sign-in/options" ? { body: { passkeys: true } }
    : req.path === "/team/me" ? (req.headers.has("Authorization") ? { body: { ok: true, profile: OLGA } } : { status: 401, body: {} })
      : req.path === "/sign-in/passkey/list" ? { body: { ok: true, mayAdd: true, allowed: true, passkeys: [] } }
        : /^\/sign-in\/passkey\/(start|new)$/.test(req.path) ? { body: { ok: true, options: { challenge: "c" } } }
          : { body: { ok: true } });

/** Gives the page a browser that can do passkeys. `fail` is the name of what the browser throws. */
function able(d: Dashboard, fail = "") {
  const answer = async () => {
    if (fail) throw Object.assign(new Error("browser words"), { name: fail });
    return { toJSON: () => ({ id: "cred" }) };
  };
  d.ctx.PublicKeyCredential = Object.assign(function () {}, { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o });
  d.ctx.navigator.credentials = { create: answer, get: answer };
}
async function boot(handle: Answer = none, more: { fail?: string; stored?: Record<string, string>; locale?: "en" | "it" } = {}) {
  let on = false;
  const d = await bootDashboard({ answer: (req) => (on || req.path !== "/sign-in/options" ? worker(handle)(req) : { status: 404, body: "Not found" }), stored: more.stored, locale: more.locale });
  able(d, more.fail);
  on = true;
  return d;
}
const posts = (d: Dashboard, path: string) => d.sent.filter((r) => r.method === "POST" && r.path === path);
async function connect(d: Dashboard) {
  d.el("auth-url").value = ORIGIN;
  d.el("auth-token").value = "setup password";
  await d.ctx.connect();
  await settle();
}
const signedIn = { stored: { sb_url: ORIGIN, sb_token: "tok" } };

describe("the sign-in screen", () => {
  it("puts the passkey first and the token behind a link", async () => {
    const d = await boot();
    await d.ctx.offerSingleSignOn();
    expect([d.el("auth-passkey").style.display, d.el("auth-sso").style.display, d.el("auth-form").style.display]).toEqual(["", "none", "none"]);
    expect(d.el("auth-owner-toggle").style.display).toBe("");
    d.ctx.toggleOwnerSignIn();
    expect(d.el("auth-form").style.display).toBe("");
  });

  it("closes the invite help with the token form", async () => {
    const d = await boot();
    await d.ctx.offerSingleSignOn();
    d.ctx.toggleOwnerSignIn();
    d.ctx.toggleInviteHelp();
    expect([d.el("auth-invite-help").style.display, d.el("auth-invite-toggle").textContent]).toEqual(["", "Hide"]);
    d.ctx.toggleOwnerSignIn();
    expect(d.el("auth-invite-help").style.display).toBe("none");
    expect(d.el("auth-invite-toggle").attrs.get("aria-expanded")).toBe("false");
    d.ctx.toggleOwnerSignIn();
    expect([d.el("auth-invite-help").style.display, d.el("auth-invite-toggle").textContent]).toEqual(["none", "I received an invite"]);
  });

  it("keeps the token form in a browser that cannot use passkeys", async () => {
    const d = await bootDashboard({ answer: worker() });
    expect([d.el("auth-passkey").style.display, d.el("auth-form").style.display]).toEqual(["none", ""]);
  });

  it("shows both with single sign-on, and the passkey comes first", async () => {
    const d = await boot((r) => (r.path === "/sign-in/options" ? { body: { oidc: true, passkeys: true } } : undefined));
    await d.ctx.offerSingleSignOn();
    expect([d.el("auth-passkey").style.display, d.el("auth-sso").style.display]).toEqual(["", ""]);
    expect(d.el("auth-passkey").classList.contains("btn-primary")).toBe(true);
    expect(d.el("auth-sso").classList.contains("btn-primary")).toBe(false);
  });

  it("signs in and opens the page anew", async () => {
    const d = await boot();
    await d.ctx.signInWithPasskey();
    expect(posts(d, "/sign-in/passkey/finish").map((r) => [r.body, r.headers.get("X-SB-Session")])).toEqual([[{ response: { id: "cred" } }, "1"]]);
    expect(d.reloads).toHaveLength(1);
  });

  it("says what went wrong in our words, or the Worker's, and stays", async () => {
    const cancelled = await boot(none, { fail: "NotAllowedError" });
    await cancelled.ctx.signInWithPasskey();
    expect(cancelled.el("auth-error").textContent).toBe("No passkey was used. Try again when you are ready.");
    const refused = await boot((r) => (r.path === "/sign-in/passkey/finish" ? { status: 401, body: { ok: false, error: "Refused here." } } : undefined));
    await refused.ctx.signInWithPasskey();
    expect(refused.el("auth-error").textContent).toBe("Refused here.");
    expect([cancelled.reloads, refused.reloads, refused.el("auth-passkey").disabled]).toEqual([[], [], false]);
  });
});

describe("after the setup password", () => {
  it("offers a passkey, and then keeps the password nowhere", async () => {
    const d = await boot();
    await connect(d);
    expect(d.local.get("sb_token")).toBe("setup password");
    expect(d.el("confirm-title").textContent).toBe("Create your passkey");
    await d.confirm();
    expect(posts(d, "/sign-in/passkey/save")[0].headers.get("Authorization")).toBe("Bearer setup password");
    expect([d.local.has("sb_token"), d.local.has("sb_url"), d.reloads.length]).toEqual([false, false, 1]);
  });

  it("keeps the password when no passkey was made", async () => {
    const d = await boot(none, { fail: "NotAllowedError" });
    await connect(d);
    await d.confirm();
    expect([d.local.get("sb_token"), d.reloads.length]).toEqual(["setup password", 0]);
    expect(d.toasts.at(-1)!.message).toContain("No passkey was used");
  });

  it("asks nothing once they signed out", async () => {
    const d = await boot(none, signedIn);
    const offered = d.ctx.offerFirstPasskey();
    d.run("AUTH_TOKEN = ''");
    await offered;
    expect(d.el("confirm-title").textContent).toBe("");
  });

  it.each([["someone's token", { mayAdd: false }], ["single sign-on required", { allowed: false }], ["a passkey already there", { passkeys: [KEY] }]])("asks nothing with %s", async (_what, over) => {
    const d = await boot((r) => (r.path === "/sign-in/passkey/list" ? { body: { ok: true, mayAdd: true, allowed: true, passkeys: [], ...over } } : undefined));
    await connect(d);
    expect(d.el("confirm-title").textContent).toBe("");
  });
});

describe("Settings > Sign-in", () => {
  const listing = (over: object = {}, handle: Answer = none): Answer => (r) => handle(r)
    ?? (r.path === "/sign-in/passkey/list" ? { body: { ok: true, mayAdd: true, allowed: true, passkeys: [KEY], ...over } } : undefined);
  const open = async (answer: Answer, more = {}) => {
    const d = await boot(answer, { ...signedIn, ...more });
    await d.ctx.loadPasskeys();
    return d;
  };

  it("lists each with its dates, its name escaped, and the host when it is another", async () => {
    const d = await open(listing({ passkeys: [KEY, { ...KEY, id: "k2", host: "old.example", lastUsedAt: KEY.createdAt }] }));
    const html = d.el("settings-passkeys-list").innerHTML;
    expect(html).toContain("&lt;b&gt;Laptop&lt;/b&gt;");
    expect(html).not.toContain("<b>");
    expect(html).toContain("Added Sep 3, 2026 · not used yet<");
    expect(html).toContain("last used Sep 3, 2026 · only for old.example");
    expect([d.el("settings-passkeys").hidden, d.el("settings-passkeys-add").hidden]).toEqual([false, false]);
  });

  it("is there for a member too, before anything only the owner may see", async () => {
    const d = await boot(listing({ mayAdd: false }, (r) => (r.path === "/settings/secrets" ? { status: 404, body: "Not found" } : undefined)), signedIn);
    await d.ctx.openSettings("sign-in");
    await settle();
    expect(d.el("settings-passkeys-list").innerHTML).toContain("Laptop");
    expect(d.el("settings-passkeys-note").textContent).toContain("ask an admin for a sign-in invite");
    expect(d.el("settings-passkeys-add").hidden).toBe(true);
  });

  it.each([
    [{ status: 403, body: { ok: false, error: "x" } }, "password this Brain Locker was set up with"],
    [{ body: { ok: true, mayAdd: false, allowed: false, passkeys: [] } }, "Single sign-on is required"],
    [{ status: 500, body: {} }, "could not be loaded"],
  ])("says why there is nothing to add", async (reply, said) => {
    const d = await open((r) => (r.path === "/sign-in/passkey/list" ? reply : undefined));
    expect(d.el("settings-passkeys-note").textContent).toContain(said);
    expect(d.el("settings-passkeys-add").hidden).toBe(true);
  });

  it("renames in place", async () => {
    const d = await open(listing());
    d.ctx.renamePasskey("k1");
    expect(d.el("settings-passkeys-list").innerHTML).toContain('id="passkey-name"');
    d.el("passkey-name").value = " Desk ";
    let stopped = 0;
    await d.ctx.passkeyNameKey({ key: "Enter", preventDefault() {}, stopPropagation: () => { stopped++; } });
    expect(posts(d, "/sign-in/passkey/rename").map((r) => r.body)).toEqual([{ id: "k1", name: "Desk" }]);
    d.ctx.renamePasskey("k1");
    d.ctx.passkeyNameKey({ key: "Escape", preventDefault() {}, stopPropagation: () => { stopped++; } });
    expect(stopped).toBe(2);
    expect(d.el("settings-passkeys-list").innerHTML).not.toContain('id="passkey-name"');
  });

  it("asks before removing, and says what goes with it", async () => {
    const d = await open(listing());
    d.ctx.removePasskey("k1");
    expect(d.el("confirm-body").textContent).toMatch(/AI tools you approved with it stop.*signed out, this browser included/);
    expect(posts(d, "/sign-in/passkey/remove")).toEqual([]);
    await d.confirm();
    expect(posts(d, "/sign-in/passkey/remove").map((r) => r.body)).toEqual([{ id: "k1" }]);
    expect(d.toasts.at(-1)!.message).toBe("Passkey removed");
  });

  it.each([["en", "This is your last way in. Make a passkey or connect single sign-on first."], ["it", "Questo è il tuo ultimo modo per entrare. Prima crea una passkey o collega il single sign-on."]] as const)("says that it is the last way in, in %s, and keeps it in the list", async (locale, said) => {
    const d = await open(listing({}, (r) => (r.path === "/sign-in/passkey/remove" ? { status: 409, body: { ok: false, error: "This is your last way in. Make a passkey or connect single sign-on first.", code: "your_last_way_in" } } : undefined)), { locale });
    d.ctx.removePasskey("k1");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toBe(said);
    expect(d.el("settings-passkeys-list").innerHTML).toContain("Laptop");
  });

  it("does not open the question while another change is being saved, and says so", async () => {
    const d = await open(listing());
    d.ctx.renamePasskey("k1");
    d.el("passkey-name").value = "Desk";
    const saving = d.ctx.savePasskeyName();
    d.ctx.removePasskey("k1");
    expect(d.el("confirm-title").textContent).toBe("");
    expect(d.toasts.at(-1)!.message).toContain("still being saved");
    await saving;
  });

  it("sends a token kept for another address nowhere, and says where to go", async () => {
    const d = await boot(listing(), { stored: { sb_url: "https://alias.example", sb_token: "tok" } });
    expect(d.sent.filter((r: any) => [...r.headers.values()].join(" ").includes("tok"))).toEqual([]);
    expect([d.run("AUTH_TOKEN"), d.el("auth-url").value, d.el("auth-error").textContent]).toEqual(["", "https://alias.example", "Open Brain Locker at that address: "]);
  });
});

describe("the Team screen without single sign-on", () => {
  const LINK = `${ORIGIN}/sign-in/passkey?invite=`;
  const members = [
    { ...OLGA, passkeys: 1 }, { userId: "ada", name: "Ada", role: "admin", passkeys: 0 },
    { userId: "bob", name: "Bob", role: "member", passkeys: 2, email: "bob@example.test" }, { userId: "cy", name: "Cy", role: "member", passkeys: 0, email: "cy@example.test" },
    { userId: "di", name: "Di", role: "member", passkeys: 0, suspended: true },
  ];
  const team = (reply: object = {}): Answer => {
    let n = 0;
    return (r) => (r.path === "/team/members" ? { body: { ok: true, you: "ada", ownerId: "olga", members } }
      : r.path === "/team/members/invite" ? { status: 201, body: { ok: true, link: LINK + ++n, expiresAt: KEY.createdAt, ...(r.body.email ? reply : {}) } } : undefined);
  };
  const open = async (answer: Answer) => {
    const d = await boot(answer, signedIn);
    await d.ctx.loadTeam();
    await settle();
    return d;
  };
  const row = (d: Dashboard, name: string): string => { d.ctx.openPerson(d.run("teamMembers").find((m: { name: string }) => m.name === name).userId); return d.el("people-one-body").innerHTML; };

  it("offers what fits each person, and never the owner's", async () => {
    const d = await open(team());
    expect(row(d, "Bob")).toContain("2 passkeys");
    expect(row(d, "Bob")).toContain("unlinkSignIn('bob')");
    expect(row(d, "Bob")).not.toContain("copySignInInvite");
    expect(row(d, "Cy")).toContain("copySignInInvite('cy')");
    expect(row(d, "Olga")).toContain("1 passkey<");
    for (const name of ["Olga", "Ada", "Di"]) expect(row(d, name)).not.toMatch(/unlinkSignIn|copySignInInvite|linkOwnSignIn/);
    expect(d.run("SINGLE_SIGN_ON")).toBe(false);
    await d.ctx.rotateTeamToken("bob");
    expect(d.el("confirm-body").textContent).toContain("also removes their passkeys and their link with Google or single sign-on");
  });

  it("emails the invite, and shows the link that now works", async () => {
    const d = await open(team({ emailed: true }));
    await d.ctx.copySignInInvite("cy");
    expect([d.el("team-sso-link").textContent, d.el("team-sso-email-btn").style.display]).toEqual([`${LINK}1`, ""]);
    await d.ctx.emailSignInInvite();
    expect(posts(d, "/team/members/invite").at(-1)!.body).toEqual({ id: "cy", email: "cy@example.test" });
    expect(d.el("team-sso-email-btn").textContent).toBe("Email it to cy@example.test");
    expect(d.el("team-sso-link").textContent).toBe(`${LINK}2`);
    expect(d.toasts.at(-1)!.message).toContain("sent to cy@example.test");
  });

  it("emails only the address on the button, whatever the list says by then, and makes one invite at a time", async () => {
    const d = await open(team({ emailed: true }));
    await d.ctx.copySignInInvite("cy");
    d.run(`teamMembers.find((m) => m.userId === "cy").email = "changed@example.test"`);
    const emailed = d.ctx.emailSignInInvite();
    await d.ctx.copySignInInvite("cy");
    await emailed;
    expect(posts(d, "/team/members/invite").map((r) => r.body)).toEqual([{ id: "cy" }, { id: "cy", email: "cy@example.test" }]);
  });

  it("leaves a newer invite on screen when the email answers late", async () => {
    const d = await open(team({ emailed: true }));
    await d.ctx.copySignInInvite("cy");
    const emailed = d.ctx.emailSignInInvite();
    d.run(`closeSignInInvite(); lastSignInFor = "cy"; showSignInInvite({ link: "newer", expiresAt: 1 }, "Cy")`);
    await emailed;
    expect(d.el("team-sso-link").textContent).toBe("newer");
  });

  it("has the age limit for AI tools, which counts for a passkey's too", async () => {
    const d = await open((r) => (r.path === "/config" ? { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0 } } } : team()(r)));
    await d.ctx.loadSignInSettings();
    expect(d.el("team-sign-in-settings").style.display).toBe("");
  });

  it("says why it was not emailed", async () => {
    const d = await open(team({ emailed: false, emailError: "Email is off." }));
    await d.ctx.copySignInInvite("cy");
    await d.ctx.emailSignInInvite();
    expect(d.toasts.at(-1)!.message).toContain("Email is off. Copy the link shown");
  });
});
