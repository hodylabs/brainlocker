/**
 * Signing in through an identity provider, end to end: the real Worker, the real OAuth library, real
 * SQLite, and a provider that checks what a real one checks. `Browser` below keeps cookies the way a
 * browser does, so "another browser" and "two tabs" mean what they say.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// vitest.setup.ts swaps the OAuth library for a pass-through; this file needs the real one.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { hashToken, type Identity } from "../../src/lib/identity";
import { createInvite } from "../../src/oidc/flow";
import { createMember } from "../../src/lib/team-admin";
import { createSession } from "../../src/lib/session";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { tokenSignInError, unlinkOwner, writeTokenSignIn } from "../../src/lib/token-sign-in";
import { removePasskey } from "../../src/passkeys/store";
import { saveSetting } from "../../src/settings/secrets";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { GOOGLE_ENV, makeFakeOidc, OIDC_ENV, type FakeOidc, type Person } from "../helpers/fake-oidc";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { resetOidcDiscovery } from "../../src/oidc/client";

const ORIGIN = "https://brain.example";
const NO_ACCOUNT = "No account here is linked to this sign-in. Ask an admin for an invite.";
const DANA: Person = { sub: "dana-sub", name: "Dana P", email: "dana@example.test" };
const ERIN: Person = { sub: "erin-sub", name: "Erin P" };
const TOOL_REDIRECT = "https://tool.example/callback";
const VERIFIER = "v".repeat(64);
/** SHA-256 of the authorize page without the OIDC settings. It names the tool that asks and where it leads. */
const PAGE_BEFORE = "dd0eb99487d7caaedeb2c7a534cba2086c5a14d3e8180e310220a00d4f1de83e";

interface Member { id: string; token: string }
let sqlite: SqliteD1;
let env: Env;
let provider: FakeOidc;
let owner: Member;
let admin: Member;
let dana: Member;
let erin: Member;
let pending: Promise<unknown>[];
let logged: ReturnType<typeof vi.spyOn>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  // Pages of two, as KV pages at its own choosing.
  const list = kv.list;
  kv.list = async (opts: { prefix?: string; cursor?: string }) => {
    const { keys } = await list(opts);
    const from = Number(opts.cursor ?? 0);
    const done = from + 2 >= keys.length;
    return { keys: keys.slice(from, from + 2), list_complete: done, ...(done ? {} : { cursor: String(from + 2) }) };
  };
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, ...OIDC_ENV });
  await initializeDatabase(env);
  owner = { id: (await ensureTenantBootstrap(env)).ownerUserId, token: env.AUTH_TOKEN! };
  const person = async (name: string, role: "admin" | "member", email?: string) => {
    const made = await createMember(env, { name, role, email });
    return { id: made.member.userId, token: made.token };
  };
  admin = await person("Ada", "admin");
  dana = await person("Dana", "member", DANA.email);
  erin = await person("Erin", "member");
  provider = await makeFakeOidc();
  provider.install();
  logged = (["log", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});
afterEach(async () => {
  await Promise.all(pending);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sqlite.close();
});

class Browser {
  cookies = new Map<string, string>();
  /** Every address this browser was sent to. */
  visited: string[] = [];

  async go(method: string, url: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
    const at = new URL(url, ORIGIN);
    this.visited.push(at.href);
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await worker.fetch(new Request(at, { method, headers, body: init.body, redirect: "manual" }), env, ctx);
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split("; ");
      // A browser drops a __Host- cookie that breaks any of these rules.
      expect(pair.startsWith("__Host-")).toBe(true);
      expect(attributes).toEqual(expect.arrayContaining(["Secure", "HttpOnly", "Path=/", "SameSite=Lax"]));
      expect(line).not.toMatch(/domain=/i);
      const at = pair.indexOf("=");
      if (attributes.includes("Max-Age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }

  get(url: string) { return this.go("GET", url); }

  /** Follows our redirect to the provider, signs in there, and returns the address it sends us back to. */
  async atProvider(start: string, person: Person): Promise<string> {
    const res = await this.get(start);
    expect(res.status).toBe(302);
    return provider.signIn(res.headers.get("Location")!, person).href;
  }

  async signIn(start: string, person: Person) { return this.get(await this.atProvider(start, person)); }

  /** Presses the button on our confirm page. */
  async agree(page: Response): Promise<Response> {
    expect(page.status).toBe(200);
    return this.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm: secretOf(await page.clone().text()) }) });
  }

  /** Who this browser is signed in as, or the status it gets instead. */
  async me(): Promise<string | number> {
    const res = await this.go("GET", "/team/me", { headers: { "X-SB-Session": "1" } });
    return res.status === 200 ? ((await res.json()) as any).profile.userId : res.status;
  }
}
const secretOf = (html: string) => html.match(/name="confirm" value="([^"]+)"/)![1];

async function api(path: string, token: string, body: unknown = {}, method = "POST") {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  }), env, ctx);
  return { status: res.status, body: (await res.json()) as any };
}
async function invite(id: string, token = admin.token): Promise<string> {
  const res = await api("/team/members/invite", token, { id });
  expect(res.status).toBe(201);
  return res.body.link;
}
const all = async <T>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<T>()).results;
const links = () => all<{ subject: string; user_id: string }>(`SELECT subject, user_id FROM user_identities ORDER BY subject`);
const unusedInvites = async () => (await all(`SELECT 1 FROM sign_in_invites WHERE used_at IS NULL`)).length;
async function grants(prefix = "grant:") {
  let [n, cursor] = [0, undefined as string | undefined];
  do {
    const page: any = await env.OAUTH_KV.list({ prefix, cursor });
    n += page.keys.length;
    cursor = page.cursor;
  } while (cursor);
  return n;
}
/** Connects a new tool as this browser's person, through the provider or with their token. */
async function connect(as: Person | Member) {
  const { client_id, query } = await tool();
  const browser = new Browser();
  const res = "sub" in as
    ? await browser.agree(await browser.signIn(`/sign-in/start?return=oauth&${query}`, as))
    : await browser.go("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password: as.token }) });
  expect(res.status).toBe(302);
  return { client_id, code: new URL(res.headers.get("Location")!).searchParams.get("code")! };
}
/** Connects a tool and takes its tokens, as the tool itself would. */
async function connectedTool(as: Person | Member) {
  const { client_id, code } = await connect(as);
  const ask = async (params: Record<string, string>) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, ...params }),
    }), env, ctx);
    expect(res.status).toBe(200);
    return (await res.json()) as { access_token: string; refresh_token: string };
  };
  const tokens = await ask({ grant_type: "authorization_code", code, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER });
  return { ...tokens, refresh: (refresh_token = tokens.refresh_token) => ask({ grant_type: "refresh_token", refresh_token }) };
}
async function mcp(token: string): Promise<number> {
  const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env, ctx);
  await res.text();
  return res.status;
}
const getAs = async (path: string, token: string) =>
  (await (await worker.fetch(new Request(`${ORIGIN}${path}`, { headers: { Authorization: `Bearer ${token}` } }), env, ctx)).json()) as any;
const used = () => all(`SELECT 1 FROM sign_in_attempts`);
const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
const tokenCalls = () => provider.requests.filter((r) => r.url.endsWith("/token")).length;
async function events() {
  await Promise.all(pending);
  return all<{ event: string; actor_id: string; target_user_id: string; payload: string }>(`SELECT * FROM admin_events WHERE event LIKE 'sign_in%' ORDER BY rowid`);
}
/** A browser signed in as someone linked through an invite. */
async function linked(person = dana, as = DANA) {
  const browser = new Browser();
  expect((await browser.agree(await browser.signIn(await invite(person.id, person === admin ? owner.token : admin.token), as))).status).toBe(302);
  return browser;
}
const linkOwner = (browser: Browser, token: string) =>
  browser.go("POST", "/sign-in/link", { headers: { Authorization: `Bearer ${token}` } });

/** Registers an AI tool and returns what it puts on its authorize address. */
async function tool(name = "Tool", redirect = TOOL_REDIRECT) {
  const res = await worker.fetch(new Request(`${ORIGIN}/oauth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: name, token_endpoint_auth_method: "none" }),
  }), env, ctx);
  const { client_id } = (await res.json()) as { client_id: string };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const query = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: redirect, state: "tool-state", scope: "read",
    code_challenge: challenge, code_challenge_method: "S256",
  });
  return { client_id, query };
}
const toolStart = async () => `/sign-in/start?return=oauth&${(await tool()).query}`;
const ssoForm = (html: string) => html.match(/<form action="\/sign-in\/start">([\s\S]*?)<\/form>/)![1];

describe("an invite", () => {
  it("links the sign-in, sets a session and is used", async () => {
    const browser = new Browser();
    const page = await browser.signIn(await invite(dana.id), DANA);
    expect(await links()).toEqual([]);
    expect(await page.clone().text()).toContain("Dana P");
    const done = await browser.agree(page);
    // Tells the dashboard to ask, in case this browser already holds someone's token.
    expect([done.status, done.headers.get("Location")]).toEqual([302, "/#signed-in"]);
    expect(await links()).toEqual([{ subject: "dana-sub", user_id: dana.id }]);
    expect(await unusedInvites()).toBe(0);
    expect(await browser.me()).toBe(dana.id);
    expect([...browser.cookies.keys()]).toEqual(["__Host-sb_session"]);
    expect((await events()).map((e) => [e.event, e.actor_id, e.target_user_id])).toEqual([
      ["sign_in_invited", admin.id, dana.id], ["sign_in_linked", dana.id, dana.id],
    ]);
    expect(JSON.parse((await events())[1].payload)).toEqual({ label: "dana@example.test", invitedBy: admin.id });
  });

  it("says Child account to a person invited as one, who is a child once they agreed", async () => {
    await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', ?, 1)`).bind(admin.id).run();
    await env.DB.prepare(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, by_invite) VALUES (?, 'child', ?, 1, 1)`).bind(dana.id, admin.id).run();
    const confirmed = async () => (await all<{ confirmed_at: number | null }>(`SELECT confirmed_at FROM family_members`))[0].confirmed_at;
    const browser = new Browser();
    const page = await browser.signIn(await invite(dana.id), DANA);
    expect(await page.clone().text()).toContain("Child account");
    expect(await confirmed()).toBeNull();
    expect((await browser.agree(page)).status).toBe(302);
    expect(await confirmed()).toBeGreaterThan(1);
  });

  it("links nothing for a form that says refuse", async () => {
    const browser = new Browser();
    const html = await (await browser.signIn(await invite(dana.id), DANA)).text();
    const confirm = html.match(/name="confirm" value="([^"]+)"/)![1];
    expect(html).not.toContain("Refuse");
    expect((await browser.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm, refuse: "1" }) })).status).toBe(400);
    expect(await links()).toEqual([]);
  });

  it("works once: refused again, and for a second person", async () => {
    const link = await invite(dana.id);
    const first = new Browser();
    await first.agree(await first.signIn(link, DANA));
    const again = await new Browser().get(link);
    expect(again.status).toBe(403);
    expect(await again.text()).toContain("not valid any more");
    expect(await links()).toHaveLength(1);
  });

  it("links one person when two finish with it at the same time", async () => {
    const link = await invite(dana.id);
    const [a, b] = [new Browser(), new Browser()];
    const pages = [await a.signIn(link, DANA), await b.signIn(link, ERIN)];
    const done = await Promise.all([a.agree(pages[0]), b.agree(pages[1])]);
    expect(done.map((r) => r.status).sort()).toEqual([302, 403]);
    expect(await links()).toHaveLength(1);
    expect(await all(`SELECT 1 FROM sessions`)).toHaveLength(1);
  });

  it("is refused after 7 days, at the start and at the last step", async () => {
    const link = await invite(dana.id);
    const [{ expires_at }] = await all<{ expires_at: number }>(`SELECT expires_at FROM sign_in_invites`);
    expect(Math.abs(expires_at - Date.now() - 7 * 86_400_000)).toBeLessThan(5000);
    const browser = new Browser();
    const page = await browser.signIn(link, DANA);
    await env.DB.prepare(`UPDATE sign_in_invites SET expires_at = ?`).bind(Date.now() - 1).run();
    expect((await browser.agree(page)).status).toBe(403);
    expect((await browser.get(link)).status).toBe(403);
    expect(await links()).toEqual([]);
  });

  it("is refused for someone already linked", async () => {
    await linked();
    const res = await api("/team/members/invite", admin.token, { id: dana.id });
    expect([res.status, res.body.code, res.body.error]).toEqual([409, "has_sign_in", "They already have a passkey, Google or single sign-on. Remove their sign-in first"]);
  });

  it("stays unused when the sign-in belongs to another person", async () => {
    await linked();
    const browser = new Browser();
    const res = await browser.agree(await browser.signIn(await invite(erin.id), DANA));
    expect(res.status).toBe(403);
    expect(await res.text()).not.toMatch(/another|already|Dana/i);
    expect(await links()).toEqual([{ subject: "dana-sub", user_id: dana.id }]);
    expect(await unusedInvites()).toBe(1);
    expect(await browser.me()).toBe(401);
  });

  it("keeps its secret out of the provider, the logs, the stored rows and the pages", async () => {
    const link = await invite(dana.id);
    const secret = new URL(link).searchParams.get("invite")!;
    const browser = new Browser();
    const page = await browser.signIn(link, DANA);
    const seen = [
      ...provider.requests.map((r) => r.url + String(r.init?.body ?? "")), ...browser.visited.slice(1), await page.clone().text(),
      JSON.stringify(await all(`SELECT * FROM sign_in_invites`)), JSON.stringify(await all(`SELECT * FROM sign_in_attempts`)),
      JSON.stringify(logged.flatMap((l) => l.mock.calls)),
    ].join("\n");
    expect(seen).not.toContain(secret);
    expect(seen).toContain(await hashToken(secret));
    await browser.agree(page);
    await events();
    expect(JSON.stringify(await all(`SELECT * FROM admin_events`))).not.toContain(secret);
  });

  it("a new one replaces the last, and an unknown person is a 404", async () => {
    const first = await invite(dana.id);
    const second = await invite(dana.id);
    expect((await new Browser().get(first)).status).toBe(403);
    expect((await new Browser().get(second)).status).toBe(302);
    expect((await api("/team/members/invite", admin.token, { id: "usr-none" })).status).toBe(404);
    expect((await api("/team/members/invite", admin.token)).status).toBe(400);
  });

  it("only an admin can make one", async () => {
    expect((await api("/team/members/invite", dana.token, { id: dana.id })).status).toBe(403);
    expect((await api("/team/members/invite", "wrong", { id: dana.id })).status).toBe(401);
  });

  it("nobody makes one for themselves, and one from an earlier version opens nothing at any step", async () => {
    expect(await api("/team/members/invite", admin.token, { id: admin.id })).toMatchObject({ status: 403, body: { code: "own_invite", error: "You cannot invite yourself. Ask the owner for an invite." } });
    expect(await unusedInvites()).toBe(0);
    const own = () => env.DB.prepare(`UPDATE sign_in_invites SET created_by = user_id`).run();
    for (const step of ["start", "callback", "confirm"]) {
      const [link, browser] = [await invite(admin.id, owner.token), new Browser()];
      if (step === "start") await own();
      let res = await browser.get(link);
      if (step !== "start") {
        const back = provider.signIn(res.headers.get("Location")!, DANA).href;
        if (step === "callback") await own();
        res = await browser.get(back);
      }
      if (step === "confirm") { await own(); res = await browser.agree(res); }
      expect(res.status, step).toBe(403);
      expect(await res.text(), step).toContain("or the owner if you are an admin yourself");
    }
    expect(await links()).toEqual([]);
    // The owner's does open.
    const browser = new Browser();
    expect((await browser.agree(await browser.signIn(await invite(admin.id, owner.token), DANA))).status).toBe(302);
    expect(await browser.me()).toBe(admin.id);
  });

  it("an admin's token does not remove their own sign-in, but still ends their AI tools once there is none", async () => {
    const browser = new Browser();
    await browser.agree(await browser.signIn(await invite(admin.id, owner.token), DANA));
    for (const tools of [undefined, "all"]) {
      expect(await api("/team/members/unlink", admin.token, { id: admin.id, tools })).toMatchObject({ status: 403, body: { code: "own_sign_in" } });
    }
    expect([await links(), await browser.me()]).toEqual([[{ subject: "dana-sub", user_id: admin.id }], admin.id]);
    expect((await browser.go("POST", "/team/members/unlink", { headers: { "X-SB-Session": "1", Origin: ORIGIN }, body: JSON.stringify({ id: admin.id }) })).status).toBe(200);
    expect(await links()).toEqual([]);
    expect(await api("/team/members/unlink", admin.token, { id: admin.id, tools: "all" })).toMatchObject({ status: 200, body: { unlinked: false } });
  });

  it("dies when the person it is for, or the admin who made it, is suspended", async () => {
    const forDana = await invite(dana.id);
    await api("/team/members/suspend", owner.token, { id: dana.id });
    expect((await api("/team/members/invite", owner.token, { id: dana.id })).status).toBe(409);
    await api("/team/members/suspend", owner.token, { id: dana.id, suspended: false });
    expect((await new Browser().get(forDana)).status).toBe(403);
    const byAda = await invite(erin.id);
    await api("/team/members/suspend", owner.token, { id: admin.id });
    expect((await new Browser().get(byAda)).status).toBe(403);
  });

  it("opened by someone it was not meant for names the account before anything is linked", async () => {
    // Login CSRF by invite: the victim would otherwise save into the attacker's account.
    const victim = new Browser();
    const page = await victim.signIn(await invite(erin.id), DANA);
    expect(await page.text()).toContain("Erin");
    expect(await links()).toEqual([]);
    expect(await victim.me()).toBe(401);
  });
});

describe("what the writes check for themselves", () => {
  it("one link per person: a second open invite cannot add another", async () => {
    const link = await invite(dana.id);
    const second = "a-second-open-invite";
    await env.DB.prepare(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) SELECT ?, user_id, created_by, expires_at FROM sign_in_invites`)
      .bind(await hashToken(second)).run();
    const [a, b] = [new Browser(), new Browser()];
    const pages = [await a.signIn(link, DANA), await b.signIn(`/sign-in/start?invite=${second}`, ERIN)];
    expect((await a.agree(pages[0])).status).toBe(302);
    expect((await b.agree(pages[1])).status).toBe(403);
    expect(await links()).toEqual([{ subject: "dana-sub", user_id: dana.id }]);
  });

  it("a person suspended while the confirm page was open is not linked", async () => {
    const browser = new Browser();
    const page = await browser.signIn(await invite(dana.id), DANA);
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(dana.id).run();
    expect((await browser.agree(page)).status).toBe(403);
    expect(await links()).toEqual([]);
  });

  /** Runs `change` after createInvite's own checks and before its insert. */
  const changeBeforeInsert = (sql: string, ...args: unknown[]) => {
    const batch = env.DB.batch.bind(env.DB);
    env.DB.batch = (async (statements: D1PreparedStatement[]) => {
      env.DB.batch = batch;
      await env.DB.prepare(sql).bind(...args).run();
      return batch(statements);
    }) as Env["DB"]["batch"];
  };

  it("an admin suspended in the middle of making an invite makes none", async () => {
    changeBeforeInsert(`UPDATE users SET suspended = 1 WHERE id = ?`, admin.id);
    await expect(createInvite(env, admin.id, dana.id)).rejects.toMatchObject({ status: 409 });
    expect(await unusedInvites()).toBe(0);
  });

  it("a person linked in the middle of making an invite gets none", async () => {
    changeBeforeInsert(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 's', ?, 0)`, env.OIDC_ISSUER, dana.id);
    await expect(createInvite(env, admin.id, dana.id)).rejects.toMatchObject({ status: 409 });
    expect(await unusedInvites()).toBe(0);
  });
});

describe("the owner", () => {
  async function ownerLinks() {
    const browser = new Browser();
    const start = await linkOwner(browser, owner.token);
    expect(start.status).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const done = await browser.agree(await browser.get(provider.signIn(url, { sub: "owner-sub" }).href));
    expect(done.status).toBe(302);
    return browser;
  }

  it.each(["before signing in at the provider", "on the confirm page"])("a link started with a password that is changed %s is refused", async (when) => {
    const browser = new Browser();
    const { url } = (await (await linkOwner(browser, owner.token)).json()) as { url: string };
    const change = () => env.DB.prepare(`INSERT INTO owner_secrets (hash, user_id, created_at) VALUES ('changed', ?, ?)`).bind(owner.id, Date.now() + 1).run();
    if (when.startsWith("before")) await change();
    const page = await browser.get(provider.signIn(url, { sub: "stranger" }).href);
    if (when.startsWith("on the")) {
      await change();
      expect((await browser.agree(page)).status).toBe(403);
    } else expect(page.status).toBe(403);
    expect(await links()).toEqual([]);
  });

  /** The owner's browser, signed in with a passkey. */
  async function ownerSession() {
    await env.DB.prepare(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, transports, name, created_at) VALUES ('key', 'key', ?, 'brain.example', '', 0, '[]', 'Key', 1)`).bind(owner.id).run();
    const { cookie } = (await createSession(env, owner.id, "passkey", "key"))!;
    const browser = new Browser();
    browser.cookies.set("__Host-sb_session", cookie.split(";")[0].split("=")[1]);
    return browser;
  }
  const FROM_DASHBOARD = { "X-SB-Session": "1", Origin: ORIGIN };

  it("links and unlinks their own from their session", async () => {
    const browser = await ownerSession();
    const start = await browser.go("POST", "/sign-in/link", { headers: FROM_DASHBOARD });
    const { url } = (await start.json()) as { url: string };
    expect((await browser.agree(await browser.get(provider.signIn(url, { sub: "owner-sub" }).href))).status).toBe(302);
    expect(await links()).toEqual([{ subject: "owner-sub", user_id: owner.id }]);
    const unlinked = await browser.go("POST", "/team/members/unlink", { headers: FROM_DASHBOARD, body: JSON.stringify({ id: owner.id }) });
    expect(await unlinked.json()).toMatchObject({ ok: true, unlinked: true });
    expect(await links()).toEqual([]);
  });

  it.each(["before signing in at the provider", "on the confirm page"])("a link started from a session that ends %s is refused", async (when) => {
    const browser = await ownerSession();
    const { url } = (await (await browser.go("POST", "/sign-in/link", { headers: FROM_DASHBOARD })).json()) as { url: string };
    const end = () => env.DB.prepare(`UPDATE sessions SET expires_at = 0`).run();
    if (when.startsWith("before")) await end();
    const page = await browser.get(provider.signIn(url, { sub: "stranger" }).href);
    if (when.startsWith("on the")) {
      await end();
      expect((await browser.agree(page)).status).toBe(403);
    } else expect(page.status).toBe(403);
    expect(await links()).toEqual([]);
  });

  it("another admin's session links nothing to the owner", async () => {
    const browser = await linked(admin, ERIN);
    const before = await links();
    // It is about their own account, which has one.
    const res = await browser.go("POST", "/sign-in/link", { headers: FROM_DASHBOARD });
    expect([res.status, (await res.json() as { code: string }).code]).toEqual([409, "already_linked"]);
    expect((await browser.go("POST", "/team/members/unlink", { headers: FROM_DASHBOARD, body: JSON.stringify({ id: owner.id }) })).status).toBe(403);
    expect(await links()).toEqual(before);
  });

  describe("with token sign-in off", () => {
    const send = async (browser: Browser, method: string, path: string, body?: unknown) => {
      const res = await browser.go(method, path, { headers: { ...FROM_DASHBOARD, "Content-Type": "application/json" }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const OWNER_SUB: Person = { sub: "owner-sub" };
    /** The owner signed in through the provider, with no passkey, and tokens off. */
    async function ownerThroughSso() {
      const browser = new Browser();
      const { url } = (await (await linkOwner(browser, owner.token)).json()) as { url: string };
      expect((await browser.agree(await browser.get(provider.signIn(url, OWNER_SUB).href))).status).toBe(302);
      const signedIn = new Browser();
      await signedIn.signIn("/sign-in/start", OWNER_SUB);
      expect(await signedIn.me()).toBe(owner.id);
      expect((await send(signedIn, "PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(200);
      return signedIn;
    }
    const addPasskey = () => env.DB.prepare(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, transports, name, created_at) VALUES ('key', 'key', ?, 'brain.example', '', 0, '[]', 'Key', 1)`).bind(owner.id).run();

    it("the owner's only link cannot be unlinked, nor the settings behind it removed or changed", async () => {
      const saved = { ...env };
      const browser = await ownerThroughSso();
      expect(await send(browser, "POST", "/team/members/unlink", { id: owner.id })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
      expect(await links()).toEqual([{ subject: "owner-sub", user_id: owner.id }]);
      // The same settings, saved in Settings instead of in Cloudflare.
      for (const name of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const) await saveSetting(env, name, saved[name], owner.id);
      env = { ...env, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined } as Env;
      expect(await browser.me()).toBe(owner.id);
      for (const name of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"]) expect((await send(browser, "DELETE", `/settings/secrets/${name}`)).status, name).toBe(409);
      expect((await send(browser, "PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://other.example" })).status).toBe(409);
      expect(await send(browser, "POST", "/settings/secrets/reset-key")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
      expect(await browser.me()).toBe(owner.id);
      // With a passkey that works here beside it, they may.
      await addPasskey();
      expect((await send(browser, "DELETE", "/settings/secrets/OIDC_CLIENT_ID")).status).toBe(200);
    });

    it("the link and the last passkey cannot both go, also when both removals arrive together", async () => {
      await ownerThroughSso();
      await addPasskey();
      const ask = new Request(`${ORIGIN}/`);
      const [unlinked, removed] = await Promise.allSettled([unlinkOwner(ask, env, owner.id), removePasskey(ask, env, owner.id, "key")]);
      expect([unlinked.status, removed.status].sort()).toEqual(["fulfilled", "rejected"]);
      expect((await links()).length + (await all(`SELECT 1 FROM passkeys`)).length).toBe(1);
    });

    // The second is what "Sign in with Google" files its links under, here while that is offered too.
    it.each(["https://other.example", "google"])("a link with another provider is no way in, so tokens stay on (%s)", async (issuer) => {
      Object.assign(env, GOOGLE_ENV);
      const browser = await ownerSession();
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 's', ?, 1)`).bind(issuer, owner.id),
        env.DB.prepare(`UPDATE sessions SET method = 'oidc'`),
      ]);
      await env.DB.prepare(`DELETE FROM passkeys`).run();
      // Its session does not count either, so the route never gets as far as asking. The rule itself, which the write asks again:
      expect(await browser.me()).toBe(401);
      expect((await send(browser, "PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(401);
      const ask = new Request(`${ORIGIN}/config`, { headers: { Cookie: [...browser.cookies].map(([k, v]) => `${k}=${v}`).join("; ") } });
      const asOwner = { userId: owner.id, auth: { via: "session", method: "oidc" } } as Identity;
      expect(await tokenSignInError(ask, env, asOwner, "off")).toMatchObject({ status: 409, code: issuer === "google" ? "sign_in_with_link" : "sign_in_first" });
      await expect(writeTokenSignIn(ask, env, "off", owner.id)).rejects.toMatchObject({ status: 409 });
    });

    it("the owner links single sign-on from their session", async () => {
      const browser = await ownerSession();
      expect((await send(browser, "PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(200);
      const { status, body } = await send(browser, "POST", "/sign-in/link");
      expect(status).toBe(200);
      expect((await browser.agree(await browser.get(provider.signIn(body.url, OWNER_SUB).href))).status).toBe(302);
      expect(await links()).toEqual([{ subject: "owner-sub", user_id: owner.id }]);
    });

    it("and not when somebody else is the owner by the time they come back", async () => {
      const browser = await ownerSession();
      const { body } = await send(browser, "POST", "/sign-in/link");
      const back = await browser.get(provider.signIn(body.url, OWNER_SUB).href);
      await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(owner.id).run();
      expect((await browser.agree(back)).status).not.toBe(302);
      expect(await links()).toEqual([]);
    });

    it("unlinking leaves the owner's passkeys", async () => {
      const browser = await ownerThroughSso();
      await addPasskey();
      expect((await send(browser, "POST", "/team/members/unlink", { id: owner.id })).body).toMatchObject({ ok: true, unlinked: true });
      expect([await links(), await all(`SELECT id FROM passkeys`), await browser.me()]).toEqual([[], [{ id: "key" }], 401]);
    });

    it("under REQUIRE_SSO a passkey is no way in: it neither turns tokens off nor lets the link go", async () => {
      const passkeySession = await ownerSession();
      await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
      expect((await send(passkeySession, "PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).not.toBe(200);
      expect(await all(`SELECT * FROM sign_in_state WHERE name NOT IN ('TEAM_LOCKERS', 'COMPANY_LOCKER')`)).toEqual([]);
      const browser = await ownerThroughSso();
      expect((await send(browser, "POST", "/team/members/unlink", { id: owner.id })).status).toBe(409);
      expect((await links()).length).toBe(1);
    });

    it("REQUIRE_SSO cannot be turned on over an owner who has only a passkey, whoever asks", async () => {
      const [browser, ada] = [await ownerSession(), await linked(admin, ERIN)];
      expect((await send(browser, "PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(200);
      for (const who of [ada, browser]) expect((await send(who, "PATCH", "/config", { REQUIRE_SSO: "on" })).status).toBe(400);
      expect(await env.OAUTH_KV.get("config:REQUIRE_SSO")).toBeNull();
    });

    it("REQUIRE_SSO stays off when the owner's sign-in is unlinked while it is being turned on", async () => {
      const browser = await ownerThroughSso();
      await addPasskey();
      const put = env.OAUTH_KV.put.bind(env.OAUTH_KV);
      vi.spyOn(env.OAUTH_KV, "put").mockImplementation((async (key: string, ...rest: any[]) => {
        if (key === "config:REQUIRE_SSO") await env.DB.prepare(`DELETE FROM user_identities`).run();
        return (put as any)(key, ...rest);
      }) as any);
      expect((await send(browser, "PATCH", "/config", { REQUIRE_SSO: "on" })).status).toBe(400);
      expect(await env.OAUTH_KV.get("config:REQUIRE_SSO")).toBeNull();
    });

    it("the owner's sign-in comes back when REQUIRE_SSO is turned on while it is being unlinked", async () => {
      await ownerThroughSso();
      await addPasskey();
      const before = await all(`SELECT * FROM user_identities`);
      const batch = env.DB.batch.bind(env.DB);
      vi.spyOn(env.DB, "batch").mockImplementationOnce((async (statements: any) => {
        await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
        return batch(statements);
      }) as any);
      await expect(unlinkOwner(new Request(`${ORIGIN}/`), env, owner.id)).rejects.toMatchObject({ status: 409, code: "last_way_in" });
      expect(await all(`SELECT * FROM user_identities`)).toEqual(before);
    });

    it("the setup code never goes to the provider, and works beside it", async () => {
      await ownerThroughSso();
      env = { ...env, SETUP_CODE: "one-time-setup-code-of-more-than-32-characters" } as Env;
      const page = await new Browser().get("/setup");
      expect([page.status, page.headers.get("Location")]).toEqual([200, null]);
      expect((await send(new Browser(), "POST", "/setup/start", { code: env.SETUP_CODE })).status).toBe(200);
    });
  });

  it("links their own sign-in with their token, no invite needed", async () => {
    const browser = await ownerLinks();
    expect(await links()).toEqual([{ subject: "owner-sub", user_id: owner.id }]);
    expect(await browser.me()).toBe(owner.id);
    expect((await linkOwner(new Browser(), owner.token)).status).toBe(409);
  });

  it("cannot be invited, linked or unlinked by an admin, even one holding a reset owner token", async () => {
    const reset = (await api("/team/members/token", owner.token, { id: owner.id })).body.token as string;
    for (const token of [admin.token, reset]) {
      expect((await api("/team/members/invite", token, { id: owner.id })).status).toBe(403);
      expect((await api("/team/members/unlink", token, { id: owner.id })).status).toBe(403);
      expect((await linkOwner(new Browser(), token)).status).toBe(403);
    }
    expect((await linkOwner(new Browser(), "wrong")).status).toBe(401);
    expect(await unusedInvites()).toBe(0);
    // Their own password still works for this, so they are not locked out.
    expect((await linkOwner(new Browser(), owner.token)).status).toBe(200);
  });

  it("is not reachable by an invite whose person became the owner since", async () => {
    const link = await invite(erin.id);
    const browser = new Browser();
    const page = await browser.signIn(link, ERIN);
    await env.DB.prepare(`UPDATE sign_in_invites SET user_id = ?`).bind(owner.id).run();
    expect((await browser.agree(page)).status).toBe(403);
    expect((await new Browser().get(link)).status).toBe(403);
    expect(await links()).toEqual([]);
  });

  // After the secret itself is changed the link is gone already: owner-secret-change.test.ts.
  it("can unlink their own with their password after a reset of their token", async () => {
    await ownerLinks();
    await api("/team/members/token", owner.token, { id: owner.id });
    expect((await api("/team/members/unlink", owner.token, { id: owner.id })).body).toMatchObject({ unlinked: true });
    expect(await links()).toEqual([]);
    expect((await events()).filter((e) => e.event === "sign_in_unlinked").map((e) => e.actor_id)).toEqual([owner.id]);
  });

  it("keeps their link and tools when they reset their token", async () => {
    await ownerLinks();
    await connect({ sub: "owner-sub" });
    const { body } = await api("/team/members/token", owner.token, { id: owner.id });
    expect(body.unlinked).toBeUndefined();
    expect(await links()).toHaveLength(1);
    expect(await grants()).toBe(1);
  });

  it("can unlink their own with their token", async () => {
    const browser = await ownerLinks();
    expect((await api("/team/members/unlink", owner.token, { id: owner.id })).body).toMatchObject({ ok: true, unlinked: true });
    expect(await browser.me()).toBe(401);
  });
});

describe("signing in to the dashboard", () => {
  it("a linked person gets a session and lands on /", async () => {
    await linked();
    const browser = new Browser();
    const res = await browser.signIn("/sign-in/start?return=dashboard", DANA);
    expect([res.status, res.headers.get("Location")]).toEqual([302, "/"]);
    expect(await browser.me()).toBe(dana.id);
  });

  it("an unlinked person is refused, even with a matching email, and no account is made", async () => {
    const people = (await all(`SELECT id FROM users`)).length;
    const browser = new Browser();
    const res = await browser.signIn("/sign-in/start?return=dashboard", DANA);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(NO_ACCOUNT);
    expect(await all(`SELECT id FROM users`)).toHaveLength(people);
    expect(await browser.me()).toBe(401);
  });

  it("counts as a failed sign-in while the owner is warned about those", async () => {
    await api("/warnings", owner.token, { on: true, kinds: ["failed_sign_ins"] }, "PATCH");
    expect((await new Browser().signIn("/sign-in/start?return=dashboard", DANA)).status).toBe(403);
    expect(await all(`SELECT kind, person_id, count FROM warning_signs`)).toEqual([{ kind: "failed_sign_ins", person_id: "", count: 1 }]);
  });

  it("a suspended person gets the very same page as a stranger", async () => {
    await linked();
    await api("/team/members/suspend", admin.token, { id: dana.id });
    const suspended = await new Browser().signIn("/sign-in/start", DANA);
    const stranger = await new Browser().signIn("/sign-in/start", { sub: "nobody" });
    expect(suspended.status).toBe(stranger.status);
    expect(await suspended.text()).toBe(await stranger.text());
  });

  it("the same subject at another issuer is another person", async () => {
    await linked();
    await env.DB.prepare(`UPDATE user_identities SET issuer = 'https://other.example.test'`).run();
    expect((await new Browser().signIn("/sign-in/start", DANA)).status).toBe(403);
  });

  it("two tabs started together both finish", async () => {
    await linked();
    const browser = new Browser();
    const back = [await browser.atProvider("/sign-in/start", DANA), await browser.atProvider("/sign-in/start", DANA)];
    expect((await browser.get(back[0])).status).toBe(302);
    expect((await browser.get(back[1])).status).toBe(302);
    expect(await browser.me()).toBe(dana.id);
  });

  it("only the two named return values work; another site's address is ignored", async () => {
    await linked();
    for (const target of ["https://evil.example/", "//evil.example", "/\\evil.example", "oauth2"]) {
      const res = await new Browser().signIn(`/sign-in/start?return=${encodeURIComponent(target)}`, DANA);
      expect(res.headers.get("Location")).toBe("/");
    }
  });

  it("comes back to the origin it was opened on, whatever a forwarding header says", async () => {
    for (const host of ["https://brain.example", "https://brain.someone.workers.dev"]) {
      const res = await new Browser().go("GET", `${host}/sign-in/start`, { headers: { "X-Forwarded-Host": "evil.example", Forwarded: "host=evil.example" } });
      expect(new URL(res.headers.get("Location")!).searchParams.get("redirect_uri")).toBe(`${host}/sign-in/callback`);
    }
  });

  it("signing out needs the dashboard's header and Origin, then ends the session", async () => {
    const browser = await linked();
    expect((await browser.go("POST", "/sign-in/out", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect(await browser.me()).toBe(dana.id);
    const kept = new Map(browser.cookies);
    expect((await browser.go("POST", "/sign-in/out", { headers: { Origin: ORIGIN, "X-SB-Session": "1" } })).status).toBe(200);
    expect(browser.cookies.size).toBe(0);
    browser.cookies = kept;
    expect(await browser.me()).toBe(401);
  });
});

describe("an attempt", () => {
  beforeEach(async () => { await linked(); });

  it("works once, at the same moment or later, even if the provider takes its code twice", async () => {
    provider.codesWorkOnce = false;
    const browser = new Browser();
    const back = await browser.atProvider("/sign-in/start", DANA);
    const kept = new Map(browser.cookies);
    const sessions = (await all(`SELECT 1 FROM sessions`)).length;
    const res = await Promise.all([browser.get(back), browser.get(back)]);
    expect(res.map((r) => r.status).sort()).toEqual([302, 400]);
    browser.cookies = kept;
    expect((await browser.get(back)).status).toBe(400);
    expect(await all(`SELECT 1 FROM sessions`)).toHaveLength(sessions + 1);
  });

  it("is refused after 10 minutes", async () => {
    const [early, late] = [new Browser(), new Browser()];
    const backs = [await early.atProvider("/sign-in/start", DANA), await late.atProvider("/sign-in/start", DANA)];
    later(590_000);
    provider.claims = (c) => ({ ...c, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 });
    expect((await early.get(backs[0])).status).toBe(302);
    later(11_000);
    const before = tokenCalls();
    expect((await late.get(backs[1])).status).toBe(400);
    expect(tokenCalls()).toBe(before);
  });

  it("costs the database one question at the start, whether single sign-on is on, and a stranger never causes a write", async () => {
    const forTool = await toolStart(); // registers the tool, which is counted
    const before = sqlite.issued.length;
    const written = async () => ((await sqlite.db.prepare(`SELECT total_changes() AS n`).first()) as { n: number }).n;
    const rows = await written();
    const browser = new Browser();
    const start = sqlite.issued.length;
    const back = await browser.atProvider("/sign-in/start", { sub: "nobody" });
    expect(sqlite.issued.slice(start)).toEqual([expect.stringContaining("FROM sign_in_state")]);
    expect((await browser.get(back)).status).toBe(403);
    await browser.get("/sign-in/callback?state=x&code=y");
    expect((await new Browser().signIn(forTool, { sub: "nobody" })).status).toBe(403);
    // The count of failed sign-ins asks in one statement whether that warning is on, and writes nothing while it is off.
    const others = sqlite.issued.slice(before).filter((s) => !/^\s*SELECT/i.test(s) && !(s.startsWith("INSERT INTO warning_signs") && s.includes("name = 'WARNINGS'")));
    expect(others).toEqual([]);
    expect(await written()).toBe(rows);
  });

  it("lives in a sealed cookie: nothing in it can be read or changed", async () => {
    const browser = new Browser();
    const back = await browser.atProvider("/sign-in/start", DANA);
    const [[name, value]] = [...browser.cookies];
    const nonce = new URL(provider.lastAuthorize).searchParams.get("nonce")!;
    for (const part of value.split(".")) expect(atob(part.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain(nonce);
    const at = value.length - 30;
    browser.cookies.set(name, value.slice(0, at) + (value[at] === "A" ? "B" : "A") + value.slice(at + 1));
    expect((await browser.get(back)).status).toBe(400);
    // Another deployment, or the same one after its client secret changed, cannot open it either.
    const other = new Browser();
    const otherBack = await other.atProvider("/sign-in/start", DANA);
    env = { ...env, OIDC_CLIENT_SECRET: "another-secret" } as Env;
    expect((await other.get(otherBack)).status).toBe(400);
  });

  it("keeps at most five unfinished ones in a browser, dropping the oldest", async () => {
    const browser = new Browser();
    const backs: string[] = [];
    for (let i = 0; i < 7; i++) backs.push(await browser.atProvider("/sign-in/start", DANA));
    expect(browser.cookies.size).toBe(5);
    expect((await browser.get(backs[0])).status).toBe(400);
    expect((await browser.get(backs[6])).status).toBe(302);
  });

  it("refuses an AI tool request too large for a cookie, with a page that says so", async () => {
    const { query } = await tool();
    query.set("state", "s".repeat(4000));
    const res = await new Browser().get(`/sign-in/start?return=oauth&${query}`);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("too large");
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("ends the session this browser already had", async () => {
    const browser = await linked(erin, ERIN);
    const old = new Map(browser.cookies);
    expect((await browser.signIn("/sign-in/start", DANA)).status).toBe(302);
    expect(await browser.me()).toBe(dana.id);
    browser.cookies = old;
    expect(await browser.me()).toBe(401);
  });

  it("is refused in a browser that did not start it, which does not spoil it for the one that did", async () => {
    const [attacker, victim] = [new Browser(), new Browser()];
    await victim.get("/sign-in/start");
    const back = await attacker.atProvider("/sign-in/start", DANA);
    expect((await victim.get(back)).status).toBe(400);
    expect(await victim.me()).toBe(401);
    expect((await attacker.get(back)).status).toBe(302);
  });

  it("is refused when its state is swapped or missing, or the answer names another provider", async () => {
    const browser = new Browser();
    const swapped = new URL(await browser.atProvider("/sign-in/start", DANA));
    swapped.searchParams.set("state", "x".repeat(43));
    expect((await browser.get(swapped.href)).status).toBe(400);
    swapped.searchParams.delete("state");
    expect((await browser.get(swapped.href)).status).toBe(400);
    const mixed = new URL(await browser.atProvider("/sign-in/start", DANA));
    mixed.searchParams.set("iss", "https://other.example.test");
    expect((await browser.get(mixed.href)).status).toBe(400);
    expect(await browser.me()).toBe(401);
  });

  it("refreshed on the confirm page says to go back to it, and that page still works", async () => {
    const browser = new Browser();
    const back = await browser.atProvider(await toolStart(), DANA);
    const page = await browser.get(back);
    expect(await (await browser.get(back)).text()).toContain("If you were already on the next step, go back to it.");
    expect((await browser.agree(page)).status).toBe(302);
  });

  it("needs the cookie's value, not only its presence, on the way back and on the confirm page", async () => {
    const browser = new Browser();
    const [a, b] = [await browser.atProvider("/sign-in/start", DANA), await browser.atProvider("/sign-in/start", DANA)];
    const [nameA, nameB] = [...browser.cookies.keys()];
    browser.cookies.set(nameA, browser.cookies.get(nameB)!);
    // With the second attempt's code too, everything matches except the state.
    const mixed = new URL(a);
    mixed.searchParams.set("code", new URL(b).searchParams.get("code")!);
    const before = tokenCalls();
    expect((await browser.get(mixed.href)).status).toBe(400);
    expect(tokenCalls()).toBe(before);
    expect((await browser.get(b)).status).toBe(302);
    const page = await browser.signIn(await toolStart(), DANA);
    const name = [...browser.cookies.keys()].find((n) => n.startsWith("__Host-sb_signin_"))!;
    browser.cookies.set(name, "x".repeat(43));
    expect((await browser.agree(page)).status).toBe(400);
    expect(await grants()).toBe(0);
  });

  it("cannot be taken for a confirm step, or a confirm step for it", async () => {
    const browser = new Browser();
    const back = new URL(await browser.atProvider(await toolStart(), DANA));
    const kept = new Map(browser.cookies);
    const page = await browser.get(back.href);
    const secret = secretOf(await page.clone().text());
    for (const [name, value] of kept) browser.cookies.set(name, value);
    expect((await browser.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm: back.searchParams.get("state")! }) })).status).toBe(400);
    const before = tokenCalls();
    expect((await browser.get(`/sign-in/callback?state=${secret}&code=c`)).status).toBe(400);
    expect(tokenCalls()).toBe(before);
  });

  it("is refused when the code came from another attempt", async () => {
    const browser = new Browser();
    const a = new URL(await browser.atProvider("/sign-in/start", DANA));
    const b = new URL(await browser.atProvider("/sign-in/start", ERIN));
    a.searchParams.set("code", b.searchParams.get("code")!);
    expect((await browser.get(a.href)).status).toBe(400);
  });

  it.each(["OIDC_ISSUER", "OIDC_CLIENT_ID"])("is refused when %s changed in between, on the way back and on the confirm page", async (name) => {
    const browser = new Browser();
    const back = await browser.atProvider("/sign-in/start", DANA);
    const page = await browser.signIn(await toolStart(), DANA);
    const invited = new Browser();
    const joining = await invited.signIn(`/sign-in/start?invite=${(await createInvite(env, admin.id, erin.id)).token}`, ERIN);
    const [before, linkedBefore] = [tokenCalls(), await links()];
    env = { ...env, [name]: "https://other.example.test" } as Env;
    // The new provider answers, so only our own check stands in the way.
    provider.metadata.issuer = env.OIDC_ISSUER;
    resetOidcDiscovery();
    expect((await browser.get(back)).status).toBe(400);
    expect((await browser.agree(page)).status).toBe(400);
    expect((await invited.agree(joining)).status).toBe(400);
    expect(await links()).toEqual(linkedBefore);
    expect(tokenCalls()).toBe(before);
    expect(await grants()).toBe(0);
  });

  it("is cleaned up at night, with every other kind, in one query", async () => {
    await new Browser().signIn(await toolStart(), DANA);
    for (const table of ["sign_in_attempts", "sign_in_invites", "sessions"]) await env.DB.prepare(`UPDATE ${table} SET expires_at = 1`).run();
    const cost = async (e: Env) => { const n = sqlite.issued.length; await runNightlyCleanup(e); return sqlite.issued.length - n; };
    // Off costs the one read of the saved settings that finds it off; on, the environment settles it and the cleanup is one batch.
    expect(await cost(env) - await cost({ ...env, OIDC_ISSUER: "" } as Env)).toBe(0);
    for (const table of ["sign_in_attempts", "sign_in_invites", "sessions"]) expect(await all(`SELECT 1 FROM ${table}`)).toEqual([]);
    expect(await links()).toHaveLength(1);
  });
});

describe("signing out and this browser's notifications", () => {
  it("removes the person's own device with the session; any other endpoint signs out all the same, with the same answer", async () => {
    const hash = async (endpoint: string) => hashToken(endpoint);
    const device = async (endpoint: string, workspaceId: string) => env.DB.prepare(
      `INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count) VALUES (?1, ?2, ?1, '{}', 0, 1, 0)`).bind(await hash(endpoint), workspaceId).run();
    const personal = async (id: string) => (await all(`SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = '${id}'`) as { id: string }[])[0].id;
    await device("https://push.example/hers", await personal(dana.id));
    await device("https://push.example/other", await personal(admin.id));
    const answers: string[] = [];
    for (const body of ["not json", "null", JSON.stringify({ endpoint: 5 }), JSON.stringify({ endpoint: "https://push.example/other" }), JSON.stringify({ endpoint: "https://push.example/unknown" }), JSON.stringify({ endpoint: "https://push.example/hers" })]) {
      const browser = new Browser();
      if (!(await all(`SELECT 1 FROM user_identities`)).length) await linked();
      await browser.signIn("/sign-in/start", DANA);
      expect(await browser.me()).toBe(dana.id);
      const res = await browser.go("POST", "/sign-in/out", { headers: { Origin: ORIGIN, "X-SB-Session": "1", "Content-Type": "application/json" }, body });
      answers.push(`${res.status} ${JSON.stringify(await res.json())}`);
      expect(await browser.me()).toBe(401);
      expect(await all(`SELECT id FROM push_subscriptions`)).toHaveLength(body.includes("/hers") ? 1 : 2);
    }
    expect(new Set(answers)).toEqual(new Set([`200 {"ok":true}`]));
    expect(await all(`SELECT id FROM push_subscriptions`)).toEqual([{ id: await hash("https://push.example/other") }]);
  });
});

describe("ending access", () => {
  it("unlinking ends the sessions in the same batch, and the sign-in stops working", async () => {
    const browser = await linked();
    const before = sqlite.batches.length;
    expect((await api("/team/members/unlink", admin.token, { id: dana.id })).body).toMatchObject({ ok: true, unlinked: true });
    const has = (batch: string[], sql: string) => batch.some((s) => s.includes(sql));
    expect(sqlite.batches.slice(before).some((b) => has(b, "DELETE FROM user_identities") && has(b, "UPDATE sessions"))).toBe(true);
    expect(await browser.me()).toBe(401);
    expect((await browser.signIn("/sign-in/start", DANA)).status).toBe(403);
    expect((await events()).at(-1)).toMatchObject({ event: "sign_in_unlinked", actor_id: admin.id, target_user_id: dana.id });
    expect((await api("/team/members/unlink", admin.token, { id: dana.id })).body).toMatchObject({ unlinked: false });
    expect((await api("/team/members/unlink", admin.token, { id: "usr-none" })).status).toBe(404);
    expect((await api("/team/members/unlink", erin.token, { id: dana.id })).status).toBe(403);
    await linked();
  });

  it("resetting a token ends the sessions, removes the link and the open invites, and says so", async () => {
    const browser = await linked();
    const before = sqlite.batches.length;
    const { body } = await api("/team/members/token", admin.token, { id: dana.id });
    expect(body).toMatchObject({ ok: true, unlinked: true });
    expect(body.token).toBeTruthy();
    expect(sqlite.batches.slice(before).some((b) => b.some((s) => s.includes("token_hash = ?")) && b.some((s) => s.includes("DELETE FROM user_identities")))).toBe(true);
    expect(await browser.me()).toBe(401);
    expect((await browser.signIn("/sign-in/start", DANA)).status).toBe(403);
    const last = (await events()).at(-1)!;
    expect(last).toMatchObject({ event: "sign_in_unlinked", actor_id: admin.id, target_user_id: dana.id });
    expect(JSON.parse(last.payload)).toEqual({ label: "dana@example.test" });
    const open = await invite(dana.id);
    expect((await api("/team/members/token", admin.token, { id: dana.id })).body.unlinked).toBe(false);
    expect((await new Browser().get(open)).status).toBe(403);
  });

  it.each([["unlink", 5, 1], ["token", 6, 0]])("%s disconnects the AI tools: an unlink those approved through single sign-on, a reset all", async (route, gone, left) => {
    await linked();
    await linked(erin, ERIN);
    await connect(dana);
    for (let i = 0; i < 5; i++) await connect(DANA);
    await connect(ERIN);
    expect(await grants(`grant:${dana.id}:`)).toBe(6);
    const { body } = await api(`/team/members/${route}`, admin.token, { id: dana.id });
    expect(body).toMatchObject({ unlinked: true, toolsDisconnected: gone, toolsFailed: false });
    expect(await grants(`grant:${dana.id}:`)).toBe(left);
    expect(await grants(`grant:${erin.id}:`)).toBe(1);
  });

  it("a reset stops a tool connected with the old token, and what is left can be cleared without a second reset", async () => {
    const [first, second] = [await connectedTool(dana), await connectedTool(dana)];
    expect(await mcp(first.access_token)).toBe(200);
    const remove = env.OAUTH_KV.delete.bind(env.OAUTH_KV);
    env.OAUTH_KV.delete = async () => { throw new Error("KV is down"); };
    expect((await api("/team/members/token", admin.token, { id: dana.id })).body).toMatchObject({ toolsFailed: true });
    // Its stored record is still there, and renewing it does not help either.
    expect(await mcp(first.access_token)).toBe(401);
    expect(await mcp((await first.refresh()).access_token)).toBe(401);
    env.OAUTH_KV.delete = remove;
    expect((await api("/team/members/unlink", admin.token, { id: dana.id, tools: "all" })).body).toMatchObject({ toolsDisconnected: 2, toolsFailed: false });
    expect([await mcp(first.access_token), await mcp(second.access_token)]).toEqual([401, 401]);
  });

  it("a reset of the owner's token keeps what they approved through their sign-in", async () => {
    const { ownerUserId } = await ensureTenantBootstrap(env);
    const browser = new Browser();
    const { url } = (await (await linkOwner(browser, env.AUTH_TOKEN!)).json()) as any;
    expect(url).toBeTruthy();
    await env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, ?, ?, 1)`).bind(env.OIDC_ISSUER, ERIN.sub, ownerUserId).run();
    await connect(ERIN);
    expect((await api("/team/members/token", env.AUTH_TOKEN!, { id: ownerUserId })).body).toMatchObject({ toolsDisconnected: 0, toolsFailed: false });
    expect(await grants(`grant:${ownerUserId}:`)).toBe(1);
  });

  it("says when a tool could not be disconnected, and doing it again finishes the job", async () => {
    await linked();
    await connect(DANA);
    const remove = env.OAUTH_KV.delete;
    env.OAUTH_KV.delete = async () => { throw new Error("KV is down"); };
    expect((await api("/team/members/unlink", admin.token, { id: dana.id })).body).toMatchObject({ unlinked: true, toolsDisconnected: 0, toolsFailed: true });
    env.OAUTH_KV.delete = remove;
    expect((await api("/team/members/unlink", admin.token, { id: dana.id })).body).toMatchObject({ unlinked: false, toolsDisconnected: 1, toolsFailed: false });
  });

  it("goes on to the next tool when one cannot be disconnected", async () => {
    await linked();
    for (let i = 0; i < 3; i++) await connect(DANA);
    const remove = env.OAUTH_KV.delete.bind(env.OAUTH_KV);
    let failed = false;
    env.OAUTH_KV.delete = async (key: string) => {
      if (!failed) { failed = true; throw new Error("KV is down"); }
      return remove(key);
    };
    expect((await api("/team/members/unlink", admin.token, { id: dana.id })).body).toMatchObject({ toolsDisconnected: 2, toolsFailed: true });
  });

  it("a token refresh under way cannot bring a disconnected tool back, and neither can linking again", async () => {
    await linked();
    const tool = await connectedTool(DANA);
    expect(await mcp(tool.access_token)).toBe(200);
    // The library reads the grant, the unlink lands, then the library writes the grant back.
    const get = env.OAUTH_KV.get as any;
    let answer: any;
    env.OAUTH_KV.get = (async (key: string, ...rest: unknown[]) => {
      const value = await get(key, ...rest);
      if (key.startsWith("grant:") && !answer) {
        answer = {};
        answer = (await api("/team/members/unlink", admin.token, { id: dana.id })).body;
      }
      return value;
    }) as any;
    const refreshed = await tool.refresh();
    expect(answer).toMatchObject({ unlinked: true, toolsFailed: false });
    expect(refreshed.access_token).toBeTruthy();
    expect(await grants()).toBe(1);
    expect(await mcp(refreshed.access_token)).toBe(401);
    await new Promise((r) => setTimeout(r, 2));
    await linked();
    expect(await mcp(refreshed.access_token)).toBe(401);
    expect(await mcp((await tool.refresh(refreshed.refresh_token)).access_token)).toBe(401);
    expect(await mcp((await connectedTool(DANA)).access_token)).toBe(200);
  });

  it("a tool approved while the person was being unlinked does not work", async () => {
    await linked();
    const put = env.OAUTH_KV.put as any;
    env.OAUTH_KV.put = async (key: string, ...rest: unknown[]) => {
      if (key.startsWith("grant:")) await env.DB.prepare(`DELETE FROM user_identities`).run();
      return put(key, ...rest);
    };
    expect(await mcp((await connectedTool(DANA)).access_token)).toBe(401);
  });

  it("a tool connected with a token works through a link, an unlink and a new link", async () => {
    const { access_token } = await connectedTool(dana);
    expect(await mcp(access_token)).toBe(200);
    await linked();
    expect(await mcp(access_token)).toBe(200);
    await api("/team/members/unlink", admin.token, { id: dana.id });
    expect(await mcp(access_token)).toBe(200);
  });

  it("removing someone frees their sign-in for a new account", async () => {
    const browser = await linked();
    await api("/team/members/remove", admin.token, { id: dana.id });
    expect(await browser.me()).toBe(401);
    expect(await links()).toEqual([]);
    const again = await createMember(env, { name: "Dana again" });
    await linked({ id: again.member.userId, token: again.token });
  });

  it("someone unlinked while the confirm page is open cannot finish", async () => {
    await linked();
    const browser = new Browser();
    const page = await browser.signIn(await toolStart(), DANA);
    await api("/team/members/unlink", admin.token, { id: dana.id });
    expect((await browser.agree(page)).status).toBe(403);
    expect(await grants()).toBe(0);
  });
});

describe("who is linked", () => {
  it("is in the admin's member list and the person's own profile, and nowhere while OIDC is off", async () => {
    await linked();
    await linked(erin, ERIN);
    const listed = async () => Object.fromEntries((await getAs("/team/members", admin.token)).members.map((m: any) => [m.name, m.signIn]));
    const members = await listed();
    expect(members.Dana).toEqual({ linked: true, label: "dana@example.test", linkedAt: expect.any(Number) });
    expect(members.Erin.label).toBe("Erin P");
    expect(members.Ada).toEqual({ linked: false, label: null, linkedAt: null });
    expect((await getAs("/team/members", admin.token)).ownerId).toBe(owner.id);
    expect((await getAs("/team/me", dana.token)).profile.signIn).toEqual(members.Dana);
    expect((await getAs("/team/me", admin.token)).profile.signIn).toEqual(members.Ada);
    expect(JSON.stringify(await getAs("/team/roster", erin.token))).not.toContain("dana@example.test");
    env = { ...env, OIDC_ISSUER: "" } as Env;
    expect(Object.values(await listed())).toEqual([undefined, undefined, undefined, undefined]);
    expect((await getAs("/team/me", dana.token)).profile).not.toHaveProperty("signIn");
  });

  it("says when the provider did not verify the email", async () => {
    provider.claims = (c) => ({ ...c, email_verified: "false" });
    await linked();
    provider.claims = (c) => ({ ...c, email_verified: true });
    await linked(erin, { ...ERIN, email: "erin@example.test" });
    const labels = (await all<{ label: string }>(`SELECT label FROM user_identities ORDER BY subject`)).map((r) => r.label);
    expect(labels).toEqual(["dana@example.test (unverified)", "erin@example.test"]);
  });

  it("comes from the provider, so it is cleaned and cut short, and the confirm page shows name and email", async () => {
    const browser = new Browser();
    const page = await browser.signIn(await invite(dana.id), { sub: "s", name: "Dana", email: `\u202e\n${"x".repeat(500)}@example.test` });
    const html = await page.clone().text();
    expect(html).toContain("Name: <strong>Dana</strong>");
    expect(html).toContain("Email: <strong>xxx");
    await browser.agree(page);
    const [{ label }] = await all<{ label: string }>(`SELECT label FROM user_identities`);
    expect(label).toBe("x".repeat(200));
  });
});

describe("connecting an AI tool", () => {
  it("gives the tool that person, and answers the request the tool made", async () => {
    await linked();
    const { client_id, query } = await tool();
    const browser = new Browser();
    const form = await (await browser.get(`/oauth/authorize?${query}`)).text();
    expect(form).toContain('name="password"');
    // What a browser submits for the single sign-on button's form.
    const fields = [...ssoForm(form).matchAll(/name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1], m[2].replace(/&amp;/g, "&")]);
    const page = await browser.signIn(`/sign-in/start?${new URLSearchParams(fields)}`, DANA);
    const html = await page.clone().text();
    for (const shown of ["Tool", "tool.example", "Dana"]) expect(html).toContain(shown);
    expect(await grants()).toBe(0);

    const back = new URL((await browser.agree(page)).headers.get("Location")!);
    expect(back.origin + back.pathname).toBe(TOOL_REDIRECT);
    expect(back.searchParams.get("state")).toBe("tool-state");
    const code = back.searchParams.get("code")!;
    expect(code.split(":")[0]).toBe(dana.id);
    const tokens = await worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: TOOL_REDIRECT, client_id, code_verifier: VERIFIER }),
    }), env, ctx);
    expect(tokens.status).toBe(200);
    expect(((await tokens.json()) as any).scope).toBe("read");
    // The tool gets a connection; this browser gets no dashboard session from it.
    expect(browser.cookies.size).toBe(0);
  });

  it("never happens without the person pressing the button", async () => {
    // Anyone can register a tool, and the provider may sign a person in without asking.
    await linked();
    const victim = new Browser();
    const { query } = await tool("<b>Evil</b>", "https://evil.example/cb");
    const page = await victim.signIn(`/sign-in/start?return=oauth&${query}`, DANA);
    const html = await page.clone().text();
    expect(html).toContain("&lt;b&gt;Evil&lt;/b&gt;");
    expect(html).not.toContain("<b>Evil");
    expect(html).toContain("evil.example");
    const confirm = secretOf(html);
    // Another browser holding the form's secret, and the right browser without it.
    expect((await new Browser().go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm }) })).status).toBe(400);
    expect((await victim.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm: "guess" }) })).status).toBe(400);
    expect((await victim.go("POST", "/sign-in/confirm", { body: "not a form" })).status).toBe(400);
    expect((await victim.get(`/sign-in/confirm?confirm=${confirm}`)).status).toBe(404);
    expect(await grants()).toBe(0);
    expect((await victim.agree(page)).status).toBe(302);
    expect((await victim.agree(page)).status).toBe(400);
  });

  it.each([
    ["https://claude.ai.evil.example/claude.ai/callback?x=claude.ai", "Sends you to: <strong>claude.ai.evil.example</strong>"],
    ["https://cl\u0430ude.ai/callback", "Sends you to: <strong>xn--clude-5ve.ai</strong>"],
    ["http://localhost:8787/callback", "Sends you to: <strong>localhost:8787</strong>"],
    ["cursor://anysphere.cursor-mcp/oauth/callback", "Sends you to: <strong>An app on this device (cursor)</strong>"],
  ])("shows where %s really goes, before anything the tool chose", async (redirect, shown) => {
    await linked();
    const { query } = await tool("claude.ai \u202eevil", redirect);
    const html = await (await new Browser().signIn(`/sign-in/start?return=oauth&${query}`, DANA)).text();
    expect(html).toContain(shown);
    expect(html).toContain("Calls itself: <strong>claude.ai evil</strong>");
    expect(html).toContain("chose its own name");
    const at = (text: string) => html.indexOf(text);
    expect([at("Sends you to"), at("Full address"), at("Calls itself")]).toEqual([at("Sends you to"), at("Full address"), at("Calls itself")].sort((a, b) => a - b));
    expect(html).not.toMatch(/[\u0430\u202e]/);
  });

  it("refuses an address with a user name or password in it", async () => {
    for (const redirect of ["https://claude.ai@evil.example/cb", "https://claude.ai:x@evil.example/cb"]) {
      const { query } = await tool("Tool", redirect);
      const res = await new Browser().get(`/sign-in/start?return=oauth&${query}`);
      expect(res.status).toBe(400);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(await res.text()).toContain("can hide where it really leads");
      // Neither does the token form: a good token gets the tool nothing.
      for (const [method, init] of [["GET", {}], ["POST", { body: new URLSearchParams({ password: dana.token }) }]] as const) {
        const page = await new Browser().go(method, `/oauth/authorize?${query}`, init);
        expect([method, page.status]).toEqual([method, 400]);
        const html = await page.text();
        expect(html).toContain("can hide where it really leads");
        expect(html).not.toContain('name="password"');
      }
      expect(await grants()).toBe(0);
    }
  });

  it.each([
    ["markup", '<img src=x onerror=alert(1)>"\'', "https://tool.example/cb?a=%22%3E&b='x'", ["tool.example", "&lt;img src=x onerror=alert(1)&gt;&quot;&#39;"]],
    ["look-alike letters and reversed text", "Cl\u0430ude\u202e", "https://cl\u0430ude.ai/cb", ["Sends you to: <strong>xn--", "Calls itself: <strong>Cl\u0430ude</strong>"]],
    ["an app on this device", "Cursor", "cursor://anysphere.cursor/cb", ["An app on this device (cursor)", "cursor://anysphere.cursor/cb"]],
  ])("the token form says which tool asks and where it leads, also after a wrong token: %s", async (_what, name, redirect, shown) => {
    const { query } = await tool(name, redirect);
    const open = await new Browser().get(`/oauth/authorize?${query}`);
    const wrong = await new Browser().go("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password: "wrong" }) });
    expect([open.status, wrong.status]).toEqual([200, 401]);
    for (const html of [await open.text(), await wrong.text()]) {
      for (const text of [...shown, "Only connect it if you just started this yourself", 'name="password"']) expect(html).toContain(text);
      expect(html).not.toMatch(/<img src=x|\u202e/);
      expect(html.match(/<strong>/g)).toHaveLength(3);
    }
  });

  it("is refused for an unlinked person, an unknown tool, and an address the tool did not register", async () => {
    expect(await (await new Browser().signIn(await toolStart(), DANA)).text()).toContain(NO_ACCOUNT);
    const { query } = await tool();
    for (const [key, value] of [["client_id", "unknown"], ["client_id", ""], ["redirect_uri", "https://evil.example/cb"], ["redirect_uri", ""]]) {
      const bad = new URLSearchParams(query);
      bad.set(key, value);
      expect((await new Browser().get(`/sign-in/start?return=oauth&${bad}`)).status).toBe(400);
    }
  });

  it("an authorize address cannot put an invite or another return behind the button", async () => {
    const { query } = await tool();
    const html = await (await new Browser().get(`/oauth/authorize?${query}&invite=abc&return=dashboard&x=${encodeURIComponent('"><script>')}`)).text();
    expect(ssoForm(html)).not.toContain('name="invite"');
    expect(ssoForm(html).match(/name="return"/g)).toHaveLength(1);
    expect(ssoForm(html)).toContain('name="return" value="oauth"');
    expect(html).not.toContain("<script>");
  });

  it("still takes a token on the same page", async () => {
    const { query } = await tool();
    const res = await new Browser().go("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password: dana.token }) });
    expect(new URL(res.headers.get("Location")!).searchParams.get("code")!.split(":")[0]).toBe(dana.id);
  });
});

describe("every sign-in page and redirect", () => {
  it("cannot be framed, cached or leak its address", async () => {
    await linked();
    const { query } = await tool();
    const browser = new Browser();
    const start = await browser.get(`/sign-in/start?return=oauth&${query}`);
    const confirm = await browser.get(provider.signIn(start.headers.get("Location")!, DANA).href);
    const asOwner = { Authorization: `Bearer ${owner.token}` };
    const responses = {
      authorize: await browser.get(`/oauth/authorize?${query}`),
      wrongToken: await browser.go("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password: "wrong" }) }),
      rightToken: await browser.go("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password: erin.token }) }),
      noTool: await browser.get("/oauth/authorize?client_id=x"),
      start,
      confirm,
      granted: await browser.agree(confirm),
      refused: await browser.get("/sign-in/callback?state=x&code=y"),
      badInvite: await browser.get("/sign-in/start?invite=x"),
      badTool: await browser.get("/sign-in/start?return=oauth&client_id=x"),
      stranger: await browser.signIn("/sign-in/start", ERIN),
      signedIn: await browser.signIn("/sign-in/start", DANA),
      options: await browser.get("/sign-in/options"),
      link: await browser.go("POST", "/sign-in/link", { headers: asOwner }),
      out: await browser.go("POST", "/sign-in/out", { headers: { Origin: ORIGIN, "X-SB-Session": "1" } }),
      invited: await browser.go("POST", "/team/members/invite", { headers: asOwner, body: JSON.stringify({ id: erin.id }) }),
    };
    for (const [name, { headers: h }] of Object.entries(responses)) {
      expect([name, h.get("Referrer-Policy"), h.get("Cache-Control"), h.get("X-Frame-Options")]).toEqual([name, "no-referrer", "no-store", "DENY"]);
      expect([name, h.get("Content-Security-Policy")]).toEqual([name, expect.stringContaining("frame-ancestors 'none'")]);
    }
  });

  it("shows nothing the provider sent on an error, and escapes the name on the confirm page", async () => {
    const browser = new Browser();
    const back = new URL(await browser.atProvider("/sign-in/start", DANA));
    back.searchParams.delete("code");
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("error_description", "<img src=x> call this number");
    const denied = await browser.get(back.href);
    expect(denied.status).toBe(400);
    expect(await denied.text()).not.toMatch(/call this number|access_denied/);
    expect(JSON.stringify(logged.flatMap((l) => l.mock.calls))).not.toContain("call this number");
    const page = await browser.signIn(await invite(dana.id), { sub: "s", name: "<img src=x onerror=alert(1)>" });
    const html = await page.text();
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain("<img src=x");
  });
});

describe("when the provider is down", () => {
  it("says so at the start and on the way back, and a token still works", async () => {
    await linked();
    const browser = new Browser();
    const back = await browser.atProvider("/sign-in/start", DANA);
    const before = (await used()).length;
    for (const path of ["/.well-known/openid-configuration", "/token"]) provider.override[path] = () => new Response("down", { status: 503 });
    const returned = await browser.get(back);
    resetOidcDiscovery();
    for (const res of [returned, await browser.get("/sign-in/start")]) {
      expect(res.status).toBe(503);
      expect(await res.text()).toContain("not answering");
    }
    const refusedLink = async () => {
      const res = await linkOwner(browser, owner.token);
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    expect(await refusedLink()).toEqual([503, "provider_unavailable"]);
    provider.override["/.well-known/openid-configuration"] = () => Response.json({ issuer: "https://other.example.test" });
    expect(await refusedLink()).toEqual([400, "provider_refused"]);
    expect((await api("/team/me/default-share", dana.token, { default: "company" })).status).toBe(200);
    expect(await used()).toHaveLength(before);
  });
});

describe("GET /sign-in/options", () => {
  it("says only that single sign-on is on, and does not exist while any setting is missing", async () => {
    expect(await (await new Browser().get("/sign-in/options")).json()).toEqual({ tokens: true, oidc: true });
    env = { ...env, OIDC_CLIENT_SECRET: "" } as Env;
    expect((await new Browser().get("/sign-in/options")).status).toBe(404);
  });
});

describe("with the OIDC settings absent", () => {
  it("the routes do not exist, no provider is asked, and the authorize page has the token form alone", async () => {
    const { query } = await tool();
    env = { ...env, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined } as Env;
    for (const [method, path] of [
      ["GET", "/sign-in/options"], ["GET", "/sign-in/start"], ["GET", "/sign-in/callback"], ["POST", "/sign-in/confirm"],
      ["POST", "/sign-in/link"],
    ]) {
      const res = await new Browser().go(method, path, { headers: { Authorization: `Bearer ${owner.token}` } });
      expect([path, res.status, await res.text(), [...res.headers]]).toEqual([path, 404, "Not found", [["content-type", "text/plain;charset=UTF-8"], ["strict-transport-security", "max-age=31536000"]]]);
    }
    expect(provider.requests).toEqual([]);
    const page = await new Browser().get(`/oauth/authorize?${query}`);
    expect(page.headers.get("X-Frame-Options")).toBe("DENY");
    expect(await hashToken(await page.text())).toBe(PAGE_BEFORE);
  });

  it("signing out still ends the session, so it does not come back when the settings are restored", async () => {
    const browser = await linked();
    const kept = new Map(browser.cookies);
    const on = env;
    env = { ...env, OIDC_ISSUER: undefined } as Env;
    expect((await browser.go("POST", "/sign-in/out", { headers: { Origin: "https://evil.example" } })).status).toBe(403);
    expect((await browser.go("POST", "/sign-in/out", { headers: { Origin: ORIGIN, "X-SB-Session": "1" } })).status).toBe(200);
    expect(browser.cookies.size).toBe(0);
    env = on;
    browser.cookies = kept;
    expect(await browser.me()).toBe(401);
  });
});
