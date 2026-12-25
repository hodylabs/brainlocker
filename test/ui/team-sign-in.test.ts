/** Single sign-on on the Team screen: who is linked, inviting, unlinking, and what a token reset takes with it. */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Answer, type Dashboard } from "./_dashboard-harness";

const LINKED = { linked: true, label: "bob@example.test", linkedAt: Date.UTC(2026, 8, 3, 12) };
const NOT_LINKED = { linked: false, label: null, linkedAt: null };
const person = (userId: string, name: string, signIn: object | undefined, over: object = {}) =>
  ({ userId, name, email: null, role: "member", suspended: false, privateEntries: 0, ...(signIn && { signIn }), ...over });
/** `null` is a Worker that does not offer single sign-on. */
const OWNER = (signIn: object | null = NOT_LINKED) => person("owner", "Olga", signIn ?? undefined, { role: "admin" });

/** An admin's Worker. `handle` answers the writes. */
function team(members: any[], you = "owner", handle: Answer = () => undefined): Answer {
  return (req) => {
    const special = handle(req);
    if (special) return special;
    const me = members.find((m) => m.userId === you);
    if (req.path === "/sign-in/options") return { body: { oidc: true } };
    if (req.path === "/team/me") return { body: { ok: true, profile: me } };
    if (req.path === "/team/members") return { body: { ok: true, members, you, ownerId: "owner" } };
    return { body: { ok: true } };
  };
}
const stored = { sb_url: ORIGIN, sb_token: "tok" };
const open = async (answer: Answer, more: object = { stored }): Promise<Dashboard> => {
  const d = await bootDashboard({ answer, ...more });
  await d.ctx.loadTeam();
  await settle();
  return d;
};
/** One person's page. */
const row = (d: Dashboard, name: string): string => { d.ctx.openPerson(d.run("teamMembers").find((m: { name: string }) => m.name === name).userId); return d.el("people-one-body").innerHTML; };
const sentTo = (d: Dashboard, path: string) => d.sent.filter((r) => r.path === path && r.method === "POST");
const body = (d: Dashboard) => d.el("confirm-body").textContent as string;

describe("token sign-in turned off in another tab", () => {
  it("draws the rows again, once, with what they offer then", async () => {
    const members = [OWNER(), person("bob", "Bob", NOT_LINKED)];
    let config: object = { TOKEN_SIGN_IN: "on" };
    const d = await open(team(members, "owner", (req) => (req.path === "/config" ? { body: { ok: true, config } } : undefined)));
    expect(row(d, "Bob")).toContain("Reset token");
    config = { TOKEN_SIGN_IN: "off" };
    const before = d.sent.filter((r) => r.path === "/config").length;
    await d.ctx.loadTeam();
    await settle();
    expect(row(d, "Bob")).not.toContain("Reset token");
    expect(d.sent.filter((r) => r.path === "/config").length - before).toBeLessThanOrEqual(4);
  });
});

describe("each person's row", () => {
  it("says whether a sign-in is linked, with its label and date, and offers the one thing that fits", async () => {
    const d = await open(team([OWNER(), person("bob", "Bob", LINKED), person("cy", "Cy", NOT_LINKED), person("di", "Di", { ...LINKED, label: null })]));
    expect(row(d, "Bob")).toContain("Single sign-on: bob@example.test, linked Sep 3, 2026");
    expect(row(d, "Cy")).toContain("No single sign-on linked");
    expect(row(d, "Di")).toContain("Single sign-on linked Sep 3, 2026");
    expect(row(d, "Bob")).toContain("unlinkSignIn('bob')");
    expect(row(d, "Bob")).not.toContain("copySignInInvite");
    expect(row(d, "Cy")).toContain("copySignInInvite('cy')");
    expect(row(d, "Cy")).not.toContain("unlinkSignIn");
  });

  it("escapes the label, which the provider chose", async () => {
    const d = await open(team([OWNER(), person("bob", "Bob", { ...LINKED, label: "<img src=x onerror=alert(1)>" })]));
    expect(row(d, "Bob")).toContain("&lt;img src=x");
    expect(row(d, "Bob")).not.toContain("<img");
  });

  it("offers no invite to someone suspended, who could not use it", async () => {
    const d = await open(team([OWNER(), person("cy", "Cy", NOT_LINKED, { suspended: true })]));
    expect(row(d, "Cy")).not.toContain("copySignInInvite");
  });

  it("is as it was while single sign-on is off", async () => {
    const d = await open(team([OWNER(null), person("bob", "Bob", undefined)]));
    expect(d.el("team-list").innerHTML).not.toMatch(/single sign-on|SignIn/i);
    await d.ctx.rotateTeamToken("bob");
    expect(body(d)).toBe("Issue a fresh sign-in token for Bob? Their current token stops working at once, and AI tools connected with it are disconnected.");
    const before = d.sent.length;
    await d.confirm();
    expect(d.sent.slice(before).map((r) => r.path)).toEqual(["/team/members/token"]);
  });

  it("an admin cannot invite themselves but reads whom to ask, and sees the owner's without a way to change it", async () => {
    const d = await open(team([OWNER(LINKED), person("ada", "Ada", NOT_LINKED, { role: "admin" })], "ada"));
    expect(row(d, "Ada")).not.toContain("copySignInInvite");
    expect(row(d, "Ada")).toContain("ask the owner for a sign-in invite.");
    expect(row(d, "Olga")).toContain("bob@example.test");
    expect(row(d, "Olga")).not.toMatch(/unlinkSignIn|copySignInInvite|linkOwnSignIn/);
    const unlinked = await open(team([OWNER(), person("ada", "Ada", NOT_LINKED, { role: "admin" })], "ada"));
    expect(row(unlinked, "Olga")).not.toMatch(/unlinkSignIn|copySignInInvite|linkOwnSignIn/);
  });

  it("an admin gets a reason in place of every button on the owner's row, and may only let a suspended owner back in", async () => {
    const admin = person("ada", "Ada", NOT_LINKED, { role: "admin" });
    const d = await open(team([OWNER(LINKED), admin, person("bob", "Bob", LINKED)], "ada"));
    expect(row(d, "Olga")).toContain("Only the owner can change this account.");
    expect(row(d, "Olga")).not.toContain("<button");
    expect(row(d, "Bob")).toMatch(/rotateTeamToken.*setTeamSuspended.*removeTeamMember/s);
    expect(row(d, "Bob")).not.toContain("Only the owner can");
    const out = await open(team([person("owner", "Olga", LINKED, { role: "admin", suspended: true }), admin], "ada"));
    expect(row(out, "Olga").match(/data-onclick="[^"(]*/g)).toEqual(['data-onclick="setTeamSuspended']);
    expect(row(out, "Olga")).toContain("setTeamSuspended('owner', false)");
    const own = await open(team([OWNER(LINKED), admin]));
    expect(row(own, "Ada")).toMatch(/rotateTeamToken.*setTeamSuspended.*removeTeamMember/s);
    expect(row(own, "Olga")).not.toContain("Only the owner can");
  });
});

describe("a sign-in invite", () => {
  const LINK = `${ORIGIN}/sign-in/start?invite=secret`;
  const inviting = team([OWNER(), person("cy", "Cy", NOT_LINKED)], "owner", (req) =>
    req.path === "/team/members/invite" ? { status: 201, body: { ok: true, id: "cy", link: LINK, expiresAt: Date.UTC(2026, 8, 10, 12) } } : undefined);

  it("is copied, and stays on screen until it is dismissed", async () => {
    const copied: string[] = [];
    const d = await open(inviting, { stored, clipboard: async (text: string) => { copied.push(text); } });
    await d.ctx.copySignInInvite("cy");
    await settle();
    expect(sentTo(d, "/team/members/invite").map((r) => r.body)).toEqual([{ id: "cy" }]);
    expect(copied).toEqual([LINK]);
    expect(d.el("team-sso-link").textContent).toBe(LINK);
    expect(d.el("team-sso-reveal").style.display).toBe("");
    expect(d.el("team-sso-note").textContent).toContain("only to Cy");
    expect(d.el("team-sso-note").textContent).toContain("Sep 10, 2026");
    expect(d.el("team-sso-copy-btn").textContent).toBe("Copied");
    d.ctx.closeSignInInvite();
    expect([d.el("team-sso-link").textContent, d.el("team-sso-reveal").style.display]).toEqual(["", "none"]);
  });

  it("says that a token from earlier stays, while tokens are on", async () => {
    const d = await open(inviting);
    const note = async (on: boolean) => {
      d.run(`setTokenSignIn(${on})`);
      await d.ctx.copySignInInvite("cy");
      await settle();
      return d.el("team-sso-note").textContent;
    };
    expect(await note(true)).toContain("A token they got earlier keeps working. To end it, choose Reset token first");
    expect(await note(false)).not.toContain("token");
  });

  it("does not say it was copied when the browser refused", async () => {
    const d = await open(inviting, { stored, clipboard: () => Promise.reject(new Error("no")) });
    await d.ctx.copySignInInvite("cy");
    await settle();
    expect(d.el("team-sso-link").textContent).toBe(LINK);
    expect(d.el("team-sso-copy-btn").textContent).toBe("Copy");
  });

  it("shows why there is none", async () => {
    const d = await open(team([OWNER(), person("cy", "Cy", NOT_LINKED)], "owner", (req) =>
      req.path === "/team/members/invite" ? { status: 409, body: { ok: false, error: "Unlink their current sign-in first" } } : undefined));
    await d.ctx.copySignInInvite("cy");
    expect(d.toasts.at(-1)!.message).toBe("Unlink their current sign-in first");
    expect(d.el("team-sso-reveal").style.display).toBe("none");
  });
});

describe("unlinking", () => {
  const members = () => [OWNER(), person("bob", "Bob", LINKED)];

  it("says first what stops, then does it and reads the list again", async () => {
    const list = members();
    const d = await open(team(list, "owner", (req) => {
      if (req.path !== "/team/members/unlink") return undefined;
      list[1] = person("bob", "Bob", NOT_LINKED);
      return { body: { ok: true, id: "bob", unlinked: true, toolsDisconnected: 1, toolsFailed: false } };
    }));
    d.ctx.unlinkSignIn("bob");
    expect(sentTo(d, "/team/members/unlink")).toEqual([]);
    for (const said of [/Bob/, /signed out/, /AI tools they approved through it stop/, /Their token still works for this dashboard, hooks and scripts/, /need a new invite/]) expect(body(d)).toMatch(said);
    await d.confirm();
    expect(sentTo(d, "/team/members/unlink").map((r) => r.body)).toEqual([{ id: "bob" }]);
    expect(row(d, "Bob")).toContain("No single sign-on linked");
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(false);
    expect(d.toasts.at(-1)!.message).toBe("Sign-in removed");
  });

  it("says when stored connections were left behind, and trying again finishes it", async () => {
    let failing = true;
    const d = await open(team(members(), "owner", (req) =>
      req.path === "/team/members/unlink" ? { body: { ok: true, id: "bob", unlinked: failing, toolsDisconnected: 0, toolsFailed: failing } } : undefined));
    d.ctx.unlinkSignIn("bob");
    await d.confirm();
    const warning = d.toasts.at(-1)!;
    expect(warning.message).toMatch(/no longer work.*could not be deleted/);
    expect(warning.action).toBe("Try again");
    await warning.onAction!();
    expect(d.toasts.at(-1)!.action).toBe("Try again");
    failing = false;
    await d.toasts.at(-1)!.onAction!();
    expect(sentTo(d, "/team/members/unlink")).toHaveLength(3);
    expect(d.toasts.at(-1)!.message).toBe("Stored connections deleted");
  });

  it("says so when it did not happen", async () => {
    const d = await open(team(members(), "owner", (req) => (req.path === "/team/members/unlink" ? { status: 500, body: {} } : undefined)));
    d.ctx.unlinkSignIn("bob");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toBe("That did not work. Try again.");
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(false);
  });
});

it("says that only the owner changes how another admin signs in, for all three", async () => {
  const no = (path: string) => (req: any) => (req.path === path ? { status: 403, body: { ok: false, error: "x", code: "admin_protected" } } : undefined);
  const words = "Only the owner can change this person’s sign-in or email address.";
  for (const [path, act] of [["/team/members/unlink", "unlinkSignIn"], ["/team/members/token", "rotateTeamToken"], ["/team/members/invite", "copySignInInvite"]]) {
    const d = await open(team([OWNER(), person("bob", "Bob", act === "copySignInInvite" ? NOT_LINKED : LINKED)], "owner", no(path)));
    const asked = d.ctx[act]("bob");
    if (act !== "copySignInInvite") await d.confirm();
    await asked;
    expect(d.toasts.at(-1)!.message, path).toBe(words);
  }
});

it.each([
  ["en", "A token cannot remove it.", "A token cannot remove it."],
  ["it", "A token cannot remove it.", "Con un token non puoi cambiare né rimuovere il tuo modo di accedere. Accedi alla dashboard con una passkey, con Google o con il single sign-on, oppure chiedi al proprietario."],
])("says why a token does not remove one's own sign-in (%s)", async (locale, error, words) => {
  const d = await open(team([OWNER(), person("ada", "Ada", LINKED, { role: "admin" })], "ada", (req) =>
    req.path === "/team/members/unlink" ? { status: 403, body: { ok: false, error, code: "own_sign_in" } } : undefined), { stored, locale });
  d.ctx.unlinkSignIn("ada");
  await d.confirm();
  expect(d.toasts.at(-1)!.message).toBe(words);
});

describe("resetting a token", () => {
  const reset = (list: any[], you: string, answer: object) => team(list, you, (req) => {
    if (req.path === "/team/members/token") return { body: { ok: true, id: "x", token: "new-token", ...answer } };
    if (req.path === "/team/members/unlink") return { body: { ok: true, unlinked: false, toolsDisconnected: 1, toolsFailed: false } };
    return undefined;
  });

  it("says that a linked person's single sign-on goes too, and warns when something was left behind", async () => {
    const d = await open(reset([OWNER(), person("bob", "Bob", LINKED)], "owner", { unlinked: true, toolsDisconnected: 0, toolsFailed: true }));
    d.ctx.rotateTeamToken("bob");
    expect(body(d)).toMatch(/fresh sign-in token for Bob.*also removes their passkeys and their link with Google or single sign-on.*signed out.*AI tools.*stop working.*new invite/s);
    await d.confirm();
    expect(d.el("team-token-value").textContent).toBe("new-token");
    expect(d.toasts.at(-1)!.action).toBe("Try again");
    await d.toasts.at(-1)!.onAction!();
    expect(sentTo(d, "/team/members/token")).toHaveLength(1);
    expect(sentTo(d, "/team/members/unlink").map((r) => r.body)).toEqual([{ id: "bob", tools: "all" }]);
  });

  it("warns by what the Worker did, not by what the list knew", async () => {
    const d = await open(reset([OWNER(), person("cy", "Cy", NOT_LINKED)], "owner", { unlinked: true, toolsDisconnected: 0, toolsFailed: true }));
    d.ctx.rotateTeamToken("cy");
    await d.confirm();
    expect(d.toasts.at(-1)!.action).toBe("Try again");
  });

  it("says nothing more for someone who has none linked", async () => {
    const d = await open(reset([OWNER(), person("cy", "Cy", NOT_LINKED)], "owner", { unlinked: false, toolsDisconnected: 0, toolsFailed: false }));
    d.ctx.rotateTeamToken("cy");
    expect(body(d)).not.toMatch(/single sign-on/);
  });
});

describe("the owner's own", () => {
  it("is linked from their row, with their token, by going to the address the Worker gives", async () => {
    const d = await open(team([OWNER()], "owner", (req) => (req.path === "/sign-in/link" ? { body: { ok: true, url: "https://idp.example/authorize?x=1" } } : undefined)));
    expect(row(d, "Olga")).toContain("linkOwnSignIn(");
    expect(row(d, "Olga")).not.toContain("copySignInInvite");
    await d.ctx.linkOwnSignIn();
    expect(sentTo(d, "/sign-in/link").map((r) => r.headers.get("Authorization"))).toEqual(["Bearer tok"]);
    expect(d.ctx.location.href).toBe("https://idp.example/authorize?x=1");
  });

  it("cannot be linked from a page on another address, whose cookies the sign-in would not find", async () => {
    const d = await open(team([OWNER()]));
    expect(row(d, "Olga")).toContain("linkOwnSignIn(");
    d.run('WORKER_URL = "https://brain2.example"');
    expect(row(d, "Olga")).not.toContain("linkOwnSignIn(");
  });

  it("says what is needed when the token is not the owner's password", async () => {
    const d = await open(team([OWNER()], "owner", (req) => (req.path === "/sign-in/link" ? { status: 403, body: { ok: false, error: "x" } } : undefined)));
    await d.ctx.linkOwnSignIn();
    expect(d.toasts.at(-1)!.message).toMatch(/password this Brain Locker was set up with/);
    expect(d.ctx.location.href).toBe(`${ORIGIN}/`);
  });

  it("is unlinked with the token, and in a session the row says that the password is needed", async () => {
    const withToken = await open(team([OWNER(LINKED)]));
    expect(row(withToken, "Olga")).toContain("unlinkSignIn('owner')");
    const withSession = await open(team([OWNER(LINKED)]), {});
    expect(withSession.run("AUTH_TOKEN === SESSION_AUTH")).toBe(true);
    expect(row(withSession, "Olga")).not.toContain("unlinkSignIn(");
    expect(row(withSession, "Olga")).toContain("password this Brain Locker was set up with");
  });
});

describe("a member's own screen", () => {
  const member = (signIn: object | undefined): Answer => (req) => {
    if (req.path === "/team/members") return { status: 403, body: { ok: false } };
    if (req.path === "/team/roster") return { body: { ok: true, admin: false, you: "bob", teams: [], members: [{ userId: "bob", name: "Bob", role: "member" }] } };
    if (req.path === "/team/me") return { body: { ok: true, profile: { userId: "bob", effectiveDefault: "personal", ...(signIn && { signIn }) } } };
    return { body: { ok: true } };
  };

  it("shows their linked sign-in, or who to ask", async () => {
    const linked = (await open(member({ ...LINKED, label: "<b>bob</b>" }))).el("team-member-view").innerHTML;
    expect(linked).toContain("Single sign-on: &lt;b&gt;bob&lt;/b&gt;, linked Sep 3, 2026");
    expect((await open(member(NOT_LINKED))).el("team-member-view").innerHTML).toContain("ask an admin for a sign-in invite");
    expect((await open(member(undefined))).el("team-member-view").innerHTML).not.toMatch(/single sign-on/i);
  });

  it("is in Italian too", async () => {
    const html = (await open(member(LINKED), { stored, locale: "it" })).el("team-member-view").innerHTML;
    expect(html).toContain("Il tuo single sign-on");
    expect(html).toContain("collegato il 3 set 2026");
  });
});

describe("the stricter settings", () => {
  /** The Worker's config, and what it refuses. */
  function settings(config: { REQUIRE_SSO: string; MAX_SIGN_IN_AGE_DAYS: number }, on = true, refuse = false): Answer {
    return team([OWNER(on ? LINKED : null)], "owner", (req) => {
      if (req.path !== "/config") return undefined;
      if (req.method === "PATCH" && refuse) return { status: 400, body: { ok: false, error: "x" } };
      if (req.method === "PATCH") Object.assign(config, req.body);
      return { body: { ok: true, config } };
    });
  }
  const DEFAULTS = () => ({ REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0 });
  const patches = (d: Dashboard) => d.sent.filter((r) => r.method === "PATCH").map((r) => r.body);

  it("moved from the Team screen to Settings, Sign-in, with their ids", () => {
    const at = (id: string) => HTML.indexOf(`id="${id}"`);
    for (const id of ["team-sign-in-settings", "team-require-sso", "team-require-sso-broken", "team-sign-in-unreadable", "team-sign-in-age"]) {
      expect([id, HTML.split(`id="${id}"`).length - 1]).toEqual([id, 1]);
      expect([id, at(id) > at("settings-section-sign-in") && at(id) < at("settings-section-teams")]).toEqual([id, true]);
    }
  });

  it("are on the admin's Sign-in section with what they do not cover, and not while single sign-on is off", async () => {
    const d = await open(settings(DEFAULTS()));
    expect(d.el("team-sign-in-settings").style.display).toBe("");
    expect([d.el("team-require-sso").value, d.el("team-sign-in-age").value]).toEqual(["off", "0"]);
    expect(d.el("team-sign-in-age").innerHTML).toMatch(/Never.*7 days.*365 days/s);
    expect(d.run("t('signIn.requireHint')")).toMatch(/token still signs in to this dashboard and still works for hooks and scripts.*admin’s token.*cannot turn this off/);
    expect((await open(settings(DEFAULTS(), false))).el("team-sign-in-settings").style.display).toBe("none");
  });

  it("are saved as the Worker takes them", async () => {
    const d = await open(settings(DEFAULTS()));
    await d.ctx.setSignInSetting("REQUIRE_SSO", "on");
    await d.ctx.setSignInSetting("MAX_SIGN_IN_AGE_DAYS", Number("30"));
    expect(patches(d)).toEqual([{ REQUIRE_SSO: "on" }, { MAX_SIGN_IN_AGE_DAYS: 30 }]);
    expect([d.el("team-require-sso").value, d.el("team-sign-in-age").value]).toEqual(["on", "30"]);
  });

  it("say what is missing when single sign-on cannot be required yet, and go back to what is stored", async () => {
    const d = await open(settings(DEFAULTS(), true, true));
    d.el("team-require-sso").value = "on";
    await d.ctx.setSignInSetting("REQUIRE_SSO", "on");
    expect(d.toasts.at(-1)!.message).toMatch(/link the owner’s own sign-in first/);
    expect(d.el("team-require-sso").value).toBe("off");
  });

  it("tell somebody signed in with a token that they have to sign in first, in their language", async () => {
    const usual = settings(DEFAULTS());
    const refused: Answer = (req) => (req.path === "/config" && req.method === "PATCH" ? { status: 403, body: { ok: false, code: "sign_in_first", error: "Sign in first." } } : usual(req));
    for (const [locale, words] of [["en", "Sign in first."], ["it", "Per farlo accedi prima con una passkey, con Google o con il single sign-on."]] as const) {
      const d = await open(refused, { locale });
      await d.ctx.setSignInSetting("MAX_SIGN_IN_AGE_DAYS", 30);
      expect([d.toasts.at(-1)!.message, d.el("team-sign-in-age").value]).toEqual([words, "0"]);
    }
  });

  it("say that only the owner can require it while AUTH_TOKEN does not sign them in", async () => {
    const usual = settings(DEFAULTS(), true);
    const d = await open((req) => (req.path === "/config" && req.method === "PATCH" ? { status: 409, body: { ok: false, code: "owner_requires_sso", error: "x" } } : usual(req)));
    await d.ctx.setSignInSetting("REQUIRE_SSO", "on");
    expect(d.toasts.at(-1)!.message).toContain("only the owner can require single sign-on");
  });
  it("say what the owner can do when it could lock them out", async () => {
    const usual = settings(DEFAULTS(), true);
    for (const [code, words] of [["sign_in_with_link", "Sign in once with it"], ["sso_required", "wait two minutes"]]) {
      const d = await open((req) => (req.path === "/config" && req.method === "PATCH" ? { status: 409, body: { ok: false, code, error: "x" } } : usual(req)));
      await d.ctx.setSignInSetting("REQUIRE_SSO", "on");
      expect(d.toasts.at(-1)!.message).toContain(words);
    }
  });

  it("go back to what was stored when neither saving nor reading works", async () => {
    let down = false;
    const usual = settings({ REQUIRE_SSO: "on", MAX_SIGN_IN_AGE_DAYS: 30 });
    const d = await open((req) => (down && req.path === "/config" ? undefined : usual(req)));
    down = true;
    d.el("team-require-sso").value = "off";
    d.el("team-sign-in-age").value = "0";
    await d.ctx.setSignInSetting("REQUIRE_SSO", "off");
    expect([d.el("team-require-sso").value, d.el("team-sign-in-age").value]).toEqual(["on", "30"]);
  });

  it("say so when one cannot be read, and show no value for it", async () => {
    for (const broken of [{ REQUIRE_SSO: null, MAX_SIGN_IN_AGE_DAYS: 0 }, { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: null }] as any[]) {
      const d = await open(settings(broken, false));
      expect([d.el("team-sign-in-settings").style.display, d.el("team-sign-in-unreadable").style.display]).toEqual(["", ""]);
      expect([d.el("team-require-sso").value, d.el("team-sign-in-age").value]).toEqual([broken.REQUIRE_SSO ?? "", broken.MAX_SIGN_IN_AGE_DAYS === null ? "" : "0"]);
    }
    expect((await open(settings(DEFAULTS()))).el("team-sign-in-unreadable").style.display).toBe("none");
  });

  it("decide what is said about tools connected with a token before an unlink", async () => {
    for (const [value, said] of [["off", /Their token, and AI tools connected with it, keep working/], ["on", /Their token still works for this dashboard, hooks and scripts/]] as const) {
      const d = await open(settings({ REQUIRE_SSO: value, MAX_SIGN_IN_AGE_DAYS: 0 }));
      d.ctx.unlinkSignIn("owner");
      expect(body(d)).toMatch(said);
    }
  });

  it("stay on the panel and explain themselves when single sign-on was taken away while it is required", async () => {
    const d = await open(settings({ REQUIRE_SSO: "on", MAX_SIGN_IN_AGE_DAYS: 0 }, false));
    expect(d.el("team-sign-in-settings").style.display).toBe("");
    expect(d.el("team-require-sso-broken").style.display).toBe("");
    expect((await open(settings({ REQUIRE_SSO: "on", MAX_SIGN_IN_AGE_DAYS: 0 }))).el("team-require-sso-broken").style.display).toBe("none");
  });

  it("cost the panel no request of their own", async () => {
    const d = await open(settings(DEFAULTS(), false));
    const before = d.sent.length;
    await d.ctx.loadTeam();
    await settle();
    expect(d.sent.slice(before).filter((r) => r.path === "/config")).toHaveLength(1);
  });
});
