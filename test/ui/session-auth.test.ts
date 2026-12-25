/**
 * Signing in to the dashboard with single sign-on. The browser holds the session in a cookie no script
 * can read, so the page only knows it is signed in from the Worker's answers.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Answer, type Dashboard, type Reply, type Sent } from "./_dashboard-harness";

const DANA = { userId: "usr-dana", name: "Dana", role: "member", signIn: { linked: true, label: "dana@example.test", linkedAt: 1_760_000_000_000 } };
const UNAUTHORIZED = { status: 401, body: { ok: false, error: "Unauthorized", code: "invalid_token" } };
const EXPIRED = "Your access token is no longer valid. Sign in again with a current token.";

/** A Worker with single sign-on on. `signedIn` is whether this browser's cookie is good. */
function worker(state = { signedIn: true }, more: Answer = () => undefined): Answer {
  return (req) => {
    const special = more(req);
    if (special) return special;
    if (req.path === "/sign-in/options") return { body: { oidc: true } };
    if (!req.path) return { body: {} };
    if (!req.headers.has("Authorization") && !state.signedIn) return UNAUTHORIZED;
    if (req.path === "/team/me") return { body: { ok: true, profile: DANA } };
    if (req.path === "/sign-in/out") state.signedIn = false;
    return { body: { ok: true } };
  };
}
const off: Answer = (req) => (req.path.startsWith("/sign-in/") ? { status: 404, body: "Not found" } : { body: { ok: true } });
const signedIn = (d: Dashboard) => d.el("app").style.display === "flex" && d.el("auth-overlay").style.display === "none";
const ours = (d: Dashboard) => d.sent.filter((r) => r.path && r.path !== "/sign-in/options");

/** What every request of a session has to look like, wherever it goes. */
function expectSessionRequests(sent: Sent[]) {
  for (const r of sent) {
    expect([r.url, r.headers.get("Authorization")]).toEqual([r.url, null]);
    const here = r.path && r.path !== "/sign-in/options";
    expect([r.url, r.headers.get("X-SB-Session")]).toEqual([r.url, here ? "1" : null]);
  }
  // Everyone is asked once who they are; from then on each request says who this page is for.
  const named = sent.filter((r) => r.path && r.path !== "/sign-in/options").slice(1);
  for (const r of named) expect([r.url, r.headers.get("X-SB-User")]).toEqual([r.url, "usr-dana"]);
  for (const r of sent.filter((s) => !named.includes(s))) expect([r.url, r.headers.get("X-SB-User")]).toEqual([r.url, null]);
}

describe("while single sign-on is off", () => {
  it("the sign-in screen asks once, and shows and stores nothing new", async () => {
    const d = await bootDashboard({ answer: off });
    expect(d.paths()).toEqual(["/sign-in/options"]);
    expect([...d.sent[0].headers]).toEqual([]);
    expect(d.el("auth-sso").style.display).toBe("none");
    expect(d.el("auth-error").textContent).toBe("");
    expect(signedIn(d)).toBe(false);
    expect([...d.local.keys()].filter((k) => k.startsWith("sb_") && k !== "sb_memory_view")).toEqual([]);
  });

  it.each([
    ["a page instead of an answer", { body: "<!doctype html>" }],
    ["another answer", { body: { ok: true } }],
    ["a failure", { status: 500, body: { oidc: true } }],
    ["no connection", undefined],
  ])("%s means off", async (_name, reply) => {
    const d = await bootDashboard({ answer: () => reply });
    expect(d.paths()).toEqual(["/sign-in/options"]);
    expect(d.el("auth-sso").style.display).toBe("none");
  });

  it("someone with a stored token is not asked about, and their requests are passed on untouched", async () => {
    const d = await bootDashboard({ answer: off, stored: { sb_url: ORIGIN, sb_token: "tok" } });
    expect(signedIn(d)).toBe(true);
    expect(d.paths().filter((p) => p.startsWith("/sign-in"))).toEqual([]);
    for (const r of ours(d)) expect([r.headers.get("Authorization"), r.headers.get("X-SB-Session")]).toEqual(["Bearer tok", null]);
    const init = { headers: { Authorization: "Bearer tok" } };
    await d.ctx.fetch(`${ORIGIN}/list`, init);
    expect(d.raw.at(-1)![1]).toBe(init);
  });

  it("never sends a stored token to a stored address that is plain http to another machine", async () => {
    const d = await bootDashboard({ answer: off, stored: { sb_url: "http://brain.example", sb_token: "tok" } });
    expect(d.sent.filter((r) => r.headers.get("Authorization"))).toEqual([]);
    expect(signedIn(d)).toBe(false);
  });

  it("a page opened over plain http moves to https before it asks for anything; on this computer it stays", async () => {
    const d = await bootDashboard({ answer: off, stored: { sb_url: ORIGIN, sb_token: "tok" }, openedAt: "http://brain.example:8080", hash: "#trash" });
    expect([d.replaced, d.sent]).toEqual([["https://brain.example/#trash"], []]);
    for (const openedAt of ["http://localhost:8788", "http://127.0.0.1:8788", "http://brain.localhost"]) {
      expect((await bootDashboard({ answer: off, openedAt })).replaced, openedAt).toEqual([]);
    }
  });

  it("signing out with a token on the Worker's own address still ends any session there; its 404 counts as none", async () => {
    const d = await bootDashboard({ answer: off, stored: { sb_url: ORIGIN, sb_token: "tok" } });
    await d.ctx.logout();
    expect(d.reloads).toHaveLength(1);
    const out = d.sent.find((r) => r.path === "/sign-in/out")!;
    expect([out.url, out.headers.get("Authorization")]).toEqual([`${ORIGIN}/sign-in/out`, null]);
    expect(d.local.has("sb_token")).toBe(false);
    expect(d.el("auth-error").textContent).toBe("");
  });
});

describe("a session", () => {
  it("opens the dashboard without a stored token, on this site whatever address was stored, and stores none", async () => {
    const d = await bootDashboard({ answer: worker(), stored: { sb_url: "https://old.example" } });
    expect(signedIn(d)).toBe(true);
    expect(d.local.has("sb_token")).toBe(false);
    expect(d.run("WORKER_URL")).toBe(ORIGIN);
    expect(ours(d).length).toBeGreaterThan(5);
    expectSessionRequests(d.sent);
  });

  it("every screen, export and setting sends the header and never a token", async () => {
    const d = await bootDashboard({ answer: worker() });
    const before = d.sent.length;
    for (const code of [
      "openSettings()", "openSettings('upkeep')", "openSettingsSheet()", "openIntegrations()", "openTrashSheet()", "openPatternsSheet()", "openStaleSheet()", "openLoopsSheet()",
      "openDueSheet()", "openLedgerSheet()", "switchTab('memories')", "switchTab('projects')", "switchTab('team')", "setMemoryView('graph')",
      "exportMemories('json')", "saveProfileName()", "apiCapture('x', [])", "apiShare('e1', 'company')", "refreshAll()", "exportActivityCsv(document.getElementById('x'))",
    ]) {
      await Promise.resolve().then(() => d.run(code)).catch(() => {});
      await settle();
    }
    expect(new Set(d.sent.slice(before).map((r) => r.path)).size).toBeGreaterThan(12);
    expectSessionRequests(d.sent);
  });

  it("another site gets neither the header nor the stand-in for a token", async () => {
    const d = await bootDashboard({ answer: worker() });
    const marker = d.run("AUTH_TOKEN");
    for (const url of ["https://api.example/x", `${ORIGIN}.evil.test/list`, `${ORIGIN}-x.test/list`]) {
      await d.ctx.fetch(url, { headers: { Authorization: `Bearer ${marker}`, Accept: "a/b" } });
      expect([...d.sent.at(-1)!.headers]).toEqual([["accept", "a/b"]]);
      await d.ctx.fetch(url, { headers: { Authorization: "Bearer their-own" } });
      expect([...d.sent.at(-1)!.headers]).toEqual([["authorization", "Bearer their-own"]]);
    }
  });

  it("no real token can be mistaken for one", async () => {
    const d = await bootDashboard({ answer: off });
    const marker: string = d.run("SESSION_AUTH");
    expect(marker.trim()).not.toBe(marker);
    d.el("auth-url").value = ORIGIN;
    d.el("auth-token").value = marker;
    await d.ctx.connect();
    await settle();
    expect(d.sent.at(-1)!.headers.get("Authorization")).toBe(`Bearer ${marker.trim()}`);
  });

  it("that ends shows the sign-in screen with the message and the button", async () => {
    const state = { signedIn: true };
    const d = await bootDashboard({ answer: worker(state) });
    state.signedIn = false;
    await d.ctx.fetch(`${ORIGIN}/list`, { headers: { Authorization: `Bearer ${d.run("AUTH_TOKEN")}` } });
    await settle();
    expect(signedIn(d)).toBe(false);
    expect(d.el("auth-error").textContent).toBe("Your sign-in has ended. Sign in again.");
    expect(d.el("auth-sso").style.display).toBe("");
    expect(d.run("AUTH_TOKEN")).toBe("");
  });

  it("signing out ends it on the server and clears what is here", async () => {
    const state = { signedIn: true };
    const d = await bootDashboard({ answer: worker(state) });
    d.ctx.logout();
    await settle();
    const out = d.sent.filter((r) => r.path === "/sign-in/out");
    expect(out.map((r) => [r.method, r.headers.get("X-SB-Session"), r.headers.get("Authorization")])).toEqual([["POST", "1", null]]);
    expect(state.signedIn).toBe(false);
    expect(signedIn(d)).toBe(false);
    expect(d.run("AUTH_TOKEN")).toBe("");
    expect(d.el("auth-error").textContent).toBe("");
    expect(d.reloads).toHaveLength(1);
  });

  it("says so when the server could not be told", async () => {
    for (const reply of [undefined, { status: 500 }]) {
      const answer = worker();
      const d = await bootDashboard({ answer: (req) => (req.path === "/sign-in/out" ? reply : answer(req)) });
      d.ctx.logout();
      await settle();
      expect(signedIn(d)).toBe(false);
      expect(d.el("auth-error").textContent).toMatch(/may still be signed in/);
      // A reload would open the dashboard with the session that is still there.
      expect(d.reloads).toHaveLength(0);
      expect(d.el("auth-sso").style.display).toBe("");
    }
  });
});

describe("a page left open while someone else signs in to the same browser", () => {
  /** The cookie now belongs to Erin, and the Worker refuses a page that says it is Dana's. */
  async function switched(kept = new Map<string, string>()) {
    const state = { now: "usr-dana" };
    const usual = worker();
    const d = await bootDashboard({ kept, answer: (req) => {
      const says = req.headers.get("X-SB-User");
      return req.path && says && says !== state.now ? UNAUTHORIZED : usual(req);
    } });
    d.el("home-field").value = "half a thought";
    state.now = "usr-erin";
    return d;
  }

  it("goes to the sign-in screen at its next request, and the draft stays with its author", async () => {
    const kept = new Map<string, string>();
    const d = await switched(kept);
    await d.ctx.refreshAll();
    await settle();
    expect(signedIn(d)).toBe(false);
    expect(JSON.parse(kept.get("sb_draft")!)).toEqual({ user: "usr-dana", text: "half a thought" });
  });

  it("asks at once when the browser brings the page back as it was", async () => {
    const d = await switched();
    const before = d.sent.length;
    await d.fire("pageshow", { persisted: false });
    expect(d.sent).toHaveLength(before);
    await d.fire("pageshow", { persisted: true });
    expect(signedIn(d)).toBe(false);
  });

  it("with a token nothing is asked", async () => {
    const d = await bootDashboard({ answer: off, stored: { sb_url: ORIGIN, sb_token: "tok" } });
    const before = d.sent.length;
    await d.fire("pageshow", { persisted: true });
    expect(d.sent.slice(before).filter((r) => r.path === "/team/me")).toEqual([]);
  });
});

describe("the sign-in screen while single sign-on is on", () => {
  it("shows the button to someone with no session, and no error", async () => {
    const d = await bootDashboard({ answer: worker({ signedIn: false }) });
    expect(d.paths()).toEqual(["/sign-in/options", "/team/me"]);
    expect(d.el("auth-sso").style.display).toBe("");
    expect(d.el("auth-error").textContent).toBe("");
    expect(signedIn(d)).toBe(false);
    expect(HTML).toMatch(/<a [^>]*id="auth-sso"[^>]*href="\/sign-in\/start"/);
  });

  it.each([true, false])("stays out of sight until it is known whether they are signed in (%s)", async (yes) => {
    let answerSession = () => {};
    const usual = worker({ signedIn: yes });
    let asked = false;
    const d = await bootDashboard({ answer: (req) => {
      if (req.path !== "/team/me" || asked) return usual(req);
      asked = true;
      return new Promise((done) => { answerSession = () => done(usual(req) as Reply); });
    } });
    const hidden = () => d.el("auth-overlay").classList.contains("checking");
    expect([asked, hidden()]).toEqual([true, true]);
    answerSession();
    await settle();
    expect([hidden(), signedIn(d)]).toEqual([false, yes]);
  });

  it("shows the token form when there is no other way in", async () => {
    const d = await bootDashboard({ answer: off });
    expect(d.el("auth-overlay").classList.contains("checking")).toBe(false);
    expect(d.el("auth-form").style.display).toBe("");
  });

  it("still takes a token, and a token signs out of a session this browser also has", async () => {
    const d = await bootDashboard({ answer: worker({ signedIn: false }) });
    d.el("auth-url").value = ORIGIN;
    d.el("auth-token").value = "tok";
    await d.ctx.connect();
    await settle();
    expect(signedIn(d)).toBe(true);
    expect(d.local.get("sb_token")).toBe("tok");
    expect(d.sent.at(-1)!.headers.get("Authorization")).toBe("Bearer tok");
    d.ctx.logout();
    await settle();
    // Else a reload would sign them straight back in.
    expect(d.sent.filter((r) => r.path === "/sign-in/out").map((r) => r.headers.get("Authorization"))).toEqual([null]);
  });

  it("also when the token was used with another of the Worker's addresses, and even if the tab closes", async () => {
    const alias: Answer = (req) => (req.url.startsWith("https://alias.example/team/members")
      ? { body: { ok: true, you: "usr-olga", ownerId: "usr-olga", members: [{ userId: "usr-olga", name: "Olga", role: "admin", signIn: { linked: false, label: null, linkedAt: null } }] } } : { body: { ok: true } });
    const d = await bootDashboard({ answer: alias, stored: { sb_url: "https://alias.example", sb_token: "tok" } });
    await d.ctx.logout();
    const at = d.sent.findIndex((r) => r.path === "/sign-in/out");
    expect(d.sent[at].url).toBe(`${ORIGIN}/sign-in/out`);
    expect((d.raw[at][1] as { keepalive?: boolean }).keepalive).toBe(true);
  });

  it("someone who connects with a token while the page looks for a session keeps the token", async () => {
    let answerSession = (_: unknown) => {};
    const usual = worker();
    const d = await bootDashboard({ answer: (req) => (req.path === "/team/me" && !req.headers.has("Authorization")
      ? new Promise((done) => { answerSession = () => done({ body: { ok: true, profile: DANA } }); }) : usual(req)) });
    d.el("auth-url").value = ORIGIN;
    d.el("auth-token").value = "tok";
    await d.ctx.connect();
    answerSession(0);
    await settle();
    expect(d.run("AUTH_TOKEN")).toBe("tok");
    expect(d.sent.at(-1)!.headers.get("X-SB-Session")).toBeNull();
  });

  it("a token that stopped working brings the button back", async () => {
    const d = await bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "old" }, answer: (req) => (req.path === "/sign-in/options" ? { body: { oidc: true } } : UNAUTHORIZED) });
    await settle();
    expect(d.el("auth-error").textContent).toBe(EXPIRED);
    expect(d.el("auth-sso").style.display).toBe("");
  });

  it("has Italian words", async () => {
    const d = await bootDashboard({ answer: worker(), locale: "it" });
    expect(d.run("t('auth.sso')")).toBe("Accedi con il single sign-on");
  });
});

describe("the sign-in screen once single sign-on is set up", () => {
  const FORM = ["auth-subtitle", "auth-form"];
  const shown = (d: Dashboard, id: string) => d.el(id).style.display !== "none";
  const required: Answer = (req) => (req.path === "/sign-in/options" ? { body: { oidc: true, requireSso: true } } : UNAUTHORIZED);

  it("puts single sign-on first and the token form behind Owner sign-in", async () => {
    const d = await bootDashboard({ answer: required });
    expect(["auth-sso", "auth-owner-toggle"].map((id) => shown(d, id))).toEqual([true, true]);
    expect([...FORM, "auth-invite-toggle"].map((id) => shown(d, id))).toEqual([false, false, false]);
    expect(d.el("auth-sso").classList.contains("btn-primary")).toBe(true);
    expect(HTML.indexOf('id="auth-sso"')).toBeLessThan(HTML.indexOf('id="auth-owner-toggle"'));
    expect(HTML.indexOf('id="auth-owner-toggle"')).toBeLessThan(HTML.indexOf('id="auth-form"'));
    d.ctx.toggleOwnerSignIn();
    expect(FORM.map((id) => shown(d, id))).toEqual([true, true]);
    expect(d.el("auth-owner-toggle").attrs.get("aria-expanded")).toBe("true");
    expect(d.el("auth-token").focused).toBe(1);
    d.ctx.toggleOwnerSignIn();
    expect(FORM.map((id) => shown(d, id))).toEqual([false, false]);
  });

  it("is the same screen while it is not required, with the token and invite help behind a link", async () => {
    const d = await bootDashboard({ answer: worker({ signedIn: false }) });
    expect(["auth-sso", "auth-owner-toggle"].map((id) => shown(d, id))).toEqual([true, true]);
    expect(d.el("auth-owner-toggle").textContent).toBe("Use a token instead");
    expect([...FORM, "auth-invite-toggle"].map((id) => shown(d, id))).toEqual([false, false, false]);
    d.ctx.toggleOwnerSignIn();
    expect([...FORM, "auth-invite-toggle"].map((id) => shown(d, id))).toEqual([true, true, true]);
  });
});

describe("Undo after saving from Home", () => {
  it.each([
    ["merged", "/undo", "Undone"],
    ["replaced", "/undo", "Undone"],
    [undefined, "/forget", "Moved to the trash"],
  ])("a %s note goes to %s with the session and no token", async (action, path, told) => {
    const d = await bootDashboard({ answer: worker(undefined, (req) => {
      if (req.path === "/capture") return { body: { ok: true, id: "e1", action, tags: [] } };
      if (req.path === "/undo") return { body: { ok: true, status: "reverted" } };
      if (req.path === "/forget") return { body: { ok: true, trash: true } };
    }) });
    d.run("globalThis.toasts = []; showToast = (text, options) => { toasts.push({ text, options }) }");
    const toasts = d.run("toasts");
    d.el("home-field").value = "Decided to ship on Friday";
    await d.ctx.submitHome();
    const before = d.sent.length;
    await toasts.at(-1).options.onAction();
    const [undo] = d.sent.slice(before);
    expect([undo.path, undo.body, undo.headers.get("Authorization"), undo.headers.get("X-SB-Session"), undo.headers.get("X-SB-User")])
      .toEqual([path, { id: "e1" }, null, "1", "usr-dana"]);
    expect(toasts.at(-1).text).toBe(told);
  });
});

describe("what someone was typing when their session ended", () => {
  async function typedAndEnded(kept: Map<string, string>) {
    const state = { signedIn: true };
    const d = await bootDashboard({ answer: worker(state), kept });
    d.el("home-field").value = "half a thought";
    state.signedIn = false;
    await d.ctx.fetch(`${ORIGIN}/list`, {});
    await settle();
    return d;
  }

  it("is back in the composer after they sign in again, once", async () => {
    const kept = new Map<string, string>();
    await typedAndEnded(kept);
    expect((await bootDashboard({ answer: worker(), kept })).el("home-field").value).toBe("half a thought");
    expect((await bootDashboard({ answer: worker(), kept })).el("home-field").value).toBe("");
  });

  it("is never shown to someone else", async () => {
    const kept = new Map<string, string>();
    await typedAndEnded(kept);
    const erin = worker(undefined, (req) => (req.path === "/team/me" ? { body: { ok: true, profile: { ...DANA, userId: "usr-erin" } } } : undefined));
    expect((await bootDashboard({ answer: erin, kept })).el("home-field").value).toBe("");
    expect([...kept.values()].join()).not.toContain("half a thought");
  });

  it("is not kept after signing out", async () => {
    const kept = new Map<string, string>();
    const d = await bootDashboard({ answer: worker(), kept });
    d.el("home-field").value = "half a thought";
    await d.ctx.logout();
    expect(d.el("home-field").value).toBe("");
    expect([...kept.values()].join()).not.toContain("half a thought");
  });
});

describe("coming back from linking a sign-in, in a browser that holds a token", () => {
  const person = (userId: string, name: string) => ({ body: { ok: true, profile: { userId, name } } });
  const boot = (session: ReturnType<typeof person> | typeof UNAUTHORIZED, more: object = {}) => bootDashboard({
    hash: "#signed-in", stored: { sb_url: ORIGIN, sb_token: "tok" }, ...more,
    answer: (req) => {
      if (req.path === "/sign-in/options") return { body: { oidc: true } };
      if (req.path !== "/team/me") return { body: { ok: true } };
      return req.headers.has("Authorization") ? person("usr-olga", "Olga") : session;
    },
  });
  const asked = (d: Dashboard) => d.el("confirm-dialog").classList.contains("open");

  it("says who is who and lets the person change to the new sign-in", async () => {
    const d = await boot(person("usr-bob", "Bob"));
    expect([signedIn(d), asked(d), d.ctx.location.hash]).toEqual([true, true, ""]);
    expect(d.el("confirm-body").textContent).toMatch(/signed in as Bob.*already open as Olga/);
    expect(d.el("confirm-accept-btn").textContent).toBe("Continue as Bob");
    await d.confirm();
    expect([d.local.has("sb_token"), d.reloads.length]).toEqual([false, 1]);
    expect(d.paths()).not.toContain("/sign-in/out");
  });

  it("or stay, which ends the new session here", async () => {
    const d = await boot(person("usr-bob", "Bob"));
    d.ctx.closeConfirm();
    await settle();
    expect([signedIn(d), d.local.get("sb_token"), d.reloads.length]).toEqual([true, "tok", 0]);
    expect(d.paths().filter((p) => p === "/sign-in/out")).toHaveLength(1);
  });

  it("asks nothing when both are the same person, when there is no session, or in the desktop app", async () => {
    for (const [session, more] of [[person("usr-olga", "Olga"), {}], [UNAUTHORIZED, {}], [person("usr-bob", "Bob"), { desktop: true }]] as const) {
      const d = await boot(session, more);
      expect([signedIn(d), asked(d), d.local.get("sb_token")]).toEqual([true, false, "tok"]);
      expect(d.paths()).not.toContain("/sign-in/out");
    }
  });
});

describe("who may go on with a page that was already open", () => {
  /** Tokens by person. A token stops working once it is in `dead`. */
  async function page(more: { desktop?: boolean; noIds?: boolean } = {}) {
    const people: Record<string, string> = { "dana-1": "usr-dana", "dana-2": "usr-dana", "erin-1": "usr-erin" };
    const dead = new Set<string>();
    const kept = new Map<string, string>();
    const d = await bootDashboard({ kept, desktop: more.desktop, stored: { sb_url: ORIGIN, sb_token: "dana-1" }, answer: (req) => {
      if (req.path.startsWith("/sign-in/")) return { status: 404, body: "Not found" };
      const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
      if (!people[token] || dead.has(token)) return UNAUTHORIZED;
      if (more.noIds && /^\/team\//.test(req.path)) return { status: 404, body: "Not found" };
      if (req.path === "/team/me") return { body: { ok: true, profile: { userId: people[token] } } };
      if (req.path === "/team/members") return { body: { ok: true, you: people[token], members: [] } };
      return { body: { ok: true } };
    } });
    await settle();
    d.el("home-field").value = "half a thought";
    d.el("edit-textarea").value = "half an edit";
    dead.add("dana-1");
    await d.ctx.refreshAll();
    await settle();
    expect(signedIn(d)).toBe(false);
    const connect = async (token: string) => {
      d.el("auth-url").value = ORIGIN;
      d.el("auth-token").value = token;
      await d.ctx.connect();
      await settle();
    };
    const typed = () => [d.el("home-field").value, d.el("edit-textarea").value];
    return { d, kept, connect, typed };
  }

  it("the same person goes on where they were", async () => {
    const { d, connect, typed } = await page();
    await connect("dana-2");
    expect([signedIn(d), d.reloads.length, typed()]).toEqual([true, 0, ["half a thought", "half an edit"]]);
    expect(d.el("auth-connect").disabled).toBe(false);
  });

  it("another person gets a fresh page, signed in as themselves, with nothing typed left for it", async () => {
    const { d, kept, connect, typed } = await page();
    await connect("erin-1");
    expect([signedIn(d), d.reloads.length, typed()]).toEqual([false, 1, ["", ""]]);
    expect(d.local.get("sb_token")).toBe("erin-1");
    expect([...kept.values()].join()).not.toContain("half a thought");
  });

  it("someone who cannot be told apart counts as another person", async () => {
    const { d, connect, typed } = await page({ noIds: true });
    await connect("dana-2");
    expect([signedIn(d), d.reloads.length, typed()]).toEqual([false, 1, ["", ""]]);
  });

  it("after signing out, whoever comes next gets a fresh page, even after a failed sign-out", async () => {
    const answer = worker();
    const d = await bootDashboard({ answer: (req) => (req.path === "/sign-in/out" ? undefined : answer(req)) });
    await d.ctx.logout();
    expect(d.reloads).toHaveLength(0);
    d.el("auth-url").value = ORIGIN;
    d.el("auth-token").value = "tok";
    await d.ctx.connect();
    expect([signedIn(d), d.reloads.length]).toEqual([false, 1]);
  });

  it("a fresh page never reloads itself, whoever opens it", async () => {
    for (const opts of [{ answer: worker() }, { answer: worker({ signedIn: false }) }, { answer: off }, { answer: off, stored: { sb_url: ORIGIN, sb_token: "tok" } }]) {
      const d = await bootDashboard(opts);
      expect(d.reloads).toHaveLength(0);
    }
    const d = await bootDashboard({ answer: off });
    d.el("auth-url").value = ORIGIN;
    d.el("auth-token").value = "tok";
    await d.ctx.connect();
    expect([signedIn(d), d.reloads.length]).toEqual([true, 0]);
  });

  describe("the desktop app's window, which puts the app's own token back on every load", () => {
    /** The page as that window opens it: the app's script first, then ours, with what the tab kept. */
    const load = (kept: Map<string, string>) => bootDashboard({ answer: off, desktop: true, kept, stored: { sb_url: ORIGIN, sb_token: "apps-own" } });
    const token = (d: Dashboard) => [signedIn(d), d.run("AUTH_TOKEN"), d.local.get("sb_token")];

    it("opens anew after a sign-out, and stays signed out", async () => {
      const kept = new Map<string, string>();
      const d = await load(kept);
      expect(token(d)).toEqual([true, "apps-own", "apps-own"]);
      d.el("home-field").value = "half a thought";
      await d.ctx.logout();
      expect([signedIn(d), d.reloads.length, d.el("home-field").value]).toEqual([false, 1, ""]);
      const next = await load(kept);
      expect(token(next)).toEqual([false, "", undefined]);
      expect(next.raw.filter(([, init]) => JSON.stringify(init ?? {}).includes("apps-own"))).toEqual([]);
      // Only that once: the app opens its window, or sets a new token, as before.
      expect([...kept.keys()]).toEqual([]);
      expect(token(await load(kept))).toEqual([true, "apps-own", "apps-own"]);
    });

    it("opens anew for another person, signed in as them and not as the app's", async () => {
      const { d, kept, connect } = await page({ desktop: true });
      await connect("erin-1");
      expect([signedIn(d), d.reloads.length]).toEqual([false, 1]);
      expect(token(await load(kept))).toEqual([true, "erin-1", "erin-1"]);
      expect([...kept.values()].join()).not.toContain("erin-1");
    });

    it("stays as it is where nothing can be kept for the next load, which would sign the app's person in", async () => {
      const d = await load(new Map());
      d.run("sessionStorage.setItem = () => { throw new Error('blocked') }");
      await d.ctx.logout();
      expect([signedIn(d), d.reloads.length]).toEqual([false, 0]);
    });
  });

  it("the browser is asked not to put typed text back by itself", () => {
    for (const [tag] of HTML.matchAll(/<textarea\b[^>]*>/g)) expect(tag).toContain('autocomplete="off"');
  });

  it("a token or an invite on screen goes at once", async () => {
    for (const end of [(d: Dashboard) => d.ctx.logout(), (d: Dashboard) => d.ctx.sessionEnded("invalid_token")]) {
      const d = await bootDashboard({ answer: off, stored: { sb_url: ORIGIN, sb_token: "tok" } });
      d.ctx.showTeamToken("secret-token", "Bob", "");
      d.ctx.showSignInInvite({ link: "https://x/secret", expiresAt: 1 }, "Bob");
      await end(d);
      expect(["team-token-value", "team-sso-link"].map((id) => d.el(id).textContent)).toEqual(["", ""]);
    }
  });
});

it("the page uses AUTH_TOKEN only as a bearer token or to ask whether anyone is signed in", () => {
  const root = resolve(import.meta.dirname, "../../public");
  const files = [...readdirSync(resolve(root, "js")).map((f) => `js/${f}`), "utils.js", "sw.js", "credits.js"];
  const other = files.flatMap((f) => readFileSync(resolve(root, f), "utf8").split("\n")
    .map((line) => line.replace(/\/\/.*$|^\s*\*.*$/, ""))
    .filter((line) => /AUTH_TOKEN/.test(line.replace(/Authorization: `Bearer \$\{AUTH_TOKEN\}`/g, "").replace(/!AUTH_TOKEN\b/g, "")))
    .map((line) => `${f}: ${line.trim()}`));
  // Declared, assigned, or compared. Anything that shows, copies or links it would be a new line here.
  // Five texts name the Cloudflare secret, in plain quotes, which cannot hold the value.
  expect(other.filter((line) => !/AUTH_TOKEN = |teamsToken ={1,3} AUTH_TOKEN|AUTH_TOKEN [!=]== SESSION_AUTH|^js\/i18n\.js: (secretChanged|noKnownToken|ownerTurnsOn|adminsAbout|ownerLast): '[^']*',$/.test(line))).toEqual([]);
});
