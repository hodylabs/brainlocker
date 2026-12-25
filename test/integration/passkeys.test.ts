/**
 * Passkeys end to end: the real Worker, the real OAuth library, real SQLite, and a device that signs for real.
 * OIDC is off unless a test sets it, because a passkey has to be enough on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { FULL_VERSION, type Env } from "../../src/env";
import { createSession } from "../../src/lib/session";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { resetSpentCodesKept } from "../../src/passkeys/setup";
import { keeper, removePasskey } from "../../src/passkeys/store";
import { resetOidcDiscovery } from "../../src/oidc/client";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { Authenticator, type Lie } from "../helpers/fake-authenticator";
import { makeFakeOidc, OIDC_ENV } from "../helpers/fake-oidc";
import { damageSettingsKey, makeMemoryKV, makeTestEnv, dropSettingsKey, isSettingsKey } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const TOOL_REDIRECT = "https://tool.example/callback";
const VERIFIER = "v".repeat(64);
const DASHBOARD = { Origin: ORIGIN, "X-SB-Session": "1", "Content-Type": "application/json" };

interface Member { id: string; token: string }
let sqlite: SqliteD1;
let env: Env;
let owner: Member;
let ada: Member;
let dana: Member;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  resetSettingsKeyCache();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv });
  await initializeDatabase(env);
  owner = { id: (await ensureTenantBootstrap(env)).ownerUserId, token: env.AUTH_TOKEN! };
  const person = async (name: string, role: "admin" | "member") => {
    const made = await createMember(env, { name, role, email: `${name}@example.test` });
    return { id: made.member.userId, token: made.token };
  };
  ada = await person("ada", "admin");
  dana = await person("dana", "member");
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(async () => {
  await Promise.all(pending);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sqlite.close();
});

const rows = async <T = any>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<T>()).results;
const passkeys = (id: string) => rows(`SELECT * FROM passkeys WHERE user_id = ?`, id);
const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
const events = async () => { await Promise.all(pending); return rows(`SELECT event, actor_id, target_user_id, payload FROM admin_events WHERE event LIKE 'passkey%' OR event LIKE 'sign_in%' ORDER BY rowid`); };

class Browser {
  cookies = new Map<string, string>();
  constructor(readonly origin = ORIGIN) {}

  async go(method: string, path: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await worker.fetch(new Request(new URL(path, this.origin), { method, headers, body: init.body, redirect: "manual" }), env, ctx);
    for (const line of res.headers.getSetCookie()) {
      expect(line).toMatch(/^__Host-[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
      const pair = line.split("; ")[0];
      const at = pair.indexOf("=");
      if (line.endsWith("Max-Age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }

  /** What the dashboard's script does: JSON, marked as ours, with a token if it holds one. */
  async post(path: string, body: unknown = {}, token?: string) {
    const res = await this.go("POST", path, { headers: { ...DASHBOARD, Origin: this.origin, ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  }

  async enrol(device: Authenticator, by: { token?: string; invite?: string; name?: string } = {}, lie?: Lie) {
    const { status, body } = await this.post("/sign-in/passkey/new", { invite: by.invite }, by.token);
    if (status !== 200) return { status, body };
    return this.post("/sign-in/passkey/save", { invite: by.invite, name: by.name, response: device.create(body.options, lie) }, by.token);
  }

  async signIn(device: Authenticator, lie?: Lie) {
    const { status, body } = await this.post("/sign-in/passkey/start");
    return status === 200 ? this.post("/sign-in/passkey/finish", { response: device.get(body.options, lie) }) : { status, body };
  }

  async me(): Promise<string | number> {
    const res = await this.go("GET", "/team/me", { headers: { "X-SB-Session": "1" } });
    return res.status === 200 ? ((await res.json()) as any).profile.userId : res.status;
  }
}

async function api(method: string, path: string, token: string, body?: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }),
  }), env, ctx);
  return { status: res.status, body: (await res.json()) as any };
}
const inviteOf = (link: string) => new URL(link).searchParams.get("invite")!;
async function invited(who: Member, by = owner) {
  const { status, body } = await api("POST", "/team/members/invite", by.token, { id: who.id });
  expect(status).toBe(201);
  return inviteOf(body.link);
}
async function ownerWithPasskey() {
  const [browser, device] = [new Browser(), new Authenticator(ORIGIN)];
  expect((await browser.enrol(device, { token: owner.token })).status).toBe(201);
  return { browser, device };
}
async function memberWithPasskey(who = dana) {
  const [browser, device] = [new Browser(), new Authenticator(ORIGIN)];
  expect((await browser.enrol(device, { invite: await invited(who) })).status).toBe(201);
  return { browser, device };
}

async function tool() {
  const made = await worker.fetch(new Request(`${ORIGIN}/oauth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [TOOL_REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" }),
  }), env, ctx);
  const { client_id } = (await made.json()) as any;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  return { client_id, query: new URLSearchParams({
    response_type: "code", client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read",
    code_challenge: Buffer.from(digest).toString("base64url"), code_challenge_method: "S256",
  }) };
}
/** Signs in for a tool and stops at the page that asks whether to connect it. */
async function askedToConnect(device: Authenticator, browser = new Browser(), from?: Awaited<ReturnType<typeof tool>>) {
  const { client_id, query } = from ?? await tool();
  const { body } = await browser.post("/sign-in/passkey/start");
  const page = await browser.go("POST", `/sign-in/passkey/tool?${query}`, { body: new URLSearchParams({ response: JSON.stringify(device.get(body.options)) }) });
  return { client_id, query, browser, page, html: await page.text() };
}
const agree = (browser: Browser, html: string) =>
  browser.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm: html.match(/name="confirm" value="([^"]+)"/)![1] }) });
async function connectedTool(device: Authenticator) {
  const { client_id, browser, html } = await askedToConnect(device);
  const res = await agree(browser, html);
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("Location")!).searchParams.get("code")!;
  const tokens = await worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id, grant_type: "authorization_code", code, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER }),
  }), env, ctx);
  return ((await tokens.json()) as any).access_token as string;
}
async function mcp(token: string): Promise<number> {
  const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env, ctx);
  await res.text();
  return res.status;
}

describe("a new install with no identity provider", () => {
  it("goes from the setup password to a passkey, and signs in with that alone from then on", async () => {
    const stranger = new Browser();
    expect((await stranger.go("GET", "/sign-in/options")).status).toBe(404);
    const { browser, device } = await ownerWithPasskey();
    expect(await browser.me()).toBe(owner.id);
    expect(await (await stranger.go("GET", "/sign-in/options")).json()).toEqual({ tokens: true, passkeys: true });

    const phone = new Browser();
    expect(await phone.signIn(device)).toEqual({ status: 200, body: { ok: true } });
    expect(await phone.me()).toBe(owner.id);
    expect((await rows(`SELECT method FROM sessions`)).map((s) => s.method)).toEqual(["passkey", "passkey"]);
    expect((await phone.go("POST", "/sign-in/out", { headers: DASHBOARD })).status).toBe(200);
    expect(await phone.me()).toBe(401);
    expect(await events()).toEqual([{ event: "passkey_added", actor_id: owner.id, target_user_id: owner.id, payload: `{"name":"Passkey"}` }]);
  });

  it("asks for a verified person, this host and no attestation, and names no one's passkey to a stranger", async () => {
    await ownerWithPasskey();
    const added = (await new Browser().post("/sign-in/passkey/new", {}, owner.token)).body.options;
    expect(added).toMatchObject({ rp: { id: "brain.example" }, attestation: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" } });
    expect(added.pubKeyCredParams.map((p: any) => p.alg)).toEqual([-8, -7, -257]);
    expect(added.excludeCredentials).toHaveLength(1);
    const asked = (await new Browser().post("/sign-in/passkey/start")).body.options;
    expect(asked).toMatchObject({ rpId: "brain.example", userVerification: "required" });
    expect(asked.allowCredentials ?? []).toEqual([]);
  });

  it("stores only transports it knows, and nothing for a stranger who starts or fails to sign in", async () => {
    const { device } = await ownerWithPasskey();
    expect((await passkeys(owner.id))[0]).toMatchObject({ rp_id: "brain.example", transports: `["internal"]`, credential_id: device.id });
    const before = await rows(`SELECT * FROM sign_in_attempts`);
    const stranger = new Browser();
    expect((await stranger.signIn(new Authenticator(ORIGIN))).status).toBe(401);
    expect((await stranger.post("/sign-in/passkey/finish", { response: "x" })).status).toBe(401);
    expect((await stranger.post("/sign-in/passkey/finish", { response: null })).status).toBe(401);
    expect(await rows(`SELECT * FROM sign_in_attempts`)).toEqual(before);
  });
});

describe("who may add one", () => {
  it("not a token alone: a member's, an admin's, or the owner's stored one after a reset", async () => {
    const { body } = await api("POST", "/team/members/token", owner.token, { id: owner.id });
    for (const token of [dana.token, ada.token, body.token]) {
      expect((await new Browser().enrol(new Authenticator(ORIGIN), { token })).status).toBe(403);
    }
    expect((await new Browser().enrol(new Authenticator(ORIGIN))).status).toBe(401);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { token: "wrong" })).status).toBe(401);
    expect(await rows(`SELECT 1 FROM passkeys`)).toEqual([]);
    expect(await rows(`SELECT 1 FROM sign_in_attempts`)).toEqual([]);
    // The owner's own password still may.
    await ownerWithPasskey();
  });

  it("a member with an invite, once, and then with the session that gave them", async () => {
    const invite = await invited(dana, ada);
    const page = await new Browser().go("GET", `/sign-in/passkey?invite=${invite}`);
    expect(await page.text()).toContain("dana");
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const browser = new Browser();
    expect((await browser.enrol(new Authenticator(ORIGIN), { invite })).status).toBe(201);
    expect(await browser.me()).toBe(dana.id);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite })).status).toBe(403);
    expect((await new Browser().go("GET", `/sign-in/passkey?invite=${invite}`)).status).toBe(403);

    const sessions = await rows(`SELECT id_hash FROM sessions`);
    expect((await browser.enrol(new Authenticator(ORIGIN), { name: "Laptop" })).status).toBe(201);
    expect(await rows(`SELECT id_hash FROM sessions`)).toEqual(sessions);
    expect((await passkeys(dana.id)).map((k) => k.name)).toEqual(["Passkey", "Laptop"]);
    expect((await events()).filter((e) => e.event === "passkey_added").map((e) => JSON.parse(e.payload))).toEqual([{ name: "Passkey", invitedBy: ada.id }, { name: "Laptop" }]);
  });

  it("a person invited as a child sees that on the page, and is one once the passkey is made", async () => {
    await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', ?, 1)`).bind(owner.id).run();
    await env.DB.prepare(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, by_invite) VALUES (?, 'child', ?, 1, 1)`).bind(dana.id, owner.id).run();
    const confirmed = async () => (await env.DB.prepare(`SELECT confirmed_at FROM family_members`).first<{ confirmed_at: number | null }>())!.confirmed_at;
    const invite = await invited(dana);
    expect(await (await new Browser().go("GET", `/sign-in/passkey?invite=${invite}`)).text()).toContain("Child account");
    expect(await (await new Browser().go("GET", `/sign-in/passkey?invite=${await invited(ada)}`)).text()).not.toContain("Child account");
    expect(await confirmed()).toBeNull();
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite })).status).toBe(201);
    expect(await confirmed()).toBeGreaterThan(1);
  });

  it("nobody through an invite that expired, was replaced, or is for the owner or the admin who asks", async () => {
    const first = await invited(dana);
    const second = await invited(dana);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: first })).status).toBe(403);
    expect((await api("POST", "/team/members/invite", ada.token, { id: ada.id })).status).toBe(403);
    expect((await api("POST", "/team/members/invite", ada.token, { id: owner.id })).status).toBe(403);
    expect((await api("POST", "/team/members/invite", owner.token, { id: owner.id })).status).toBe(403);
    expect((await api("POST", "/team/members/invite", dana.token, { id: ada.id })).status).toBe(403);
    later(8 * 86_400_000);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: second })).status).toBe(403);
  });

  it("refuses an invite for someone who has a passkey, so that an admin cannot add their own beside it", async () => {
    await memberWithPasskey();
    expect((await api("POST", "/team/members/invite", ada.token, { id: dana.id })).status).toBe(409);
  });

  it("only what the challenge was made for: another person, a second use and a late answer all fail", async () => {
    const { browser } = await memberWithPasskey();
    const device = new Authenticator(ORIGIN);
    const { body } = await new Browser().post("/sign-in/passkey/new", {}, owner.token);
    const response = device.create(body.options);
    expect((await browser.post("/sign-in/passkey/save", { response })).status).toBe(400);
    // Trying it as someone else used the challenge up.
    expect((await new Browser().post("/sign-in/passkey/save", { response }, owner.token)).status).toBe(400);
    const again = (await new Browser().post("/sign-in/passkey/new", {}, owner.token)).body.options;
    later(6 * 60_000);
    expect((await new Browser().post("/sign-in/passkey/save", { response: device.create(again) }, owner.token)).status).toBe(400);
    expect(await passkeys(owner.id)).toEqual([]);
  });

  it("and only while what let them start still holds", async () => {
    const { browser } = await memberWithPasskey();
    const { body } = await browser.post("/sign-in/passkey/new");
    await api("POST", "/team/members/suspend", owner.token, { id: dana.id });
    expect((await browser.post("/sign-in/passkey/save", { response: new Authenticator(ORIGIN).create(body.options) })).status).toBe(401);
    expect(await passkeys(dana.id)).toEqual([]);
  });

  it("no more than ten, no credential twice, and no name that is empty, long or a key", async () => {
    const { browser, device } = await ownerWithPasskey();
    expect((await browser.enrol(device)).status).toBe(409);
    for (const name of ["  ", "x".repeat(61), 7]) expect((await browser.enrol(new Authenticator(ORIGIN), { name: name as string })).status).toBe(400);
    const key = "sk_" + "live_" + "4eC39HqLyjWDarjtT1zdp7dc";
    expect((await browser.enrol(new Authenticator(ORIGIN), { name: key })).status).toBeGreaterThanOrEqual(400);
    for (let i = 0; i < 9; i++) expect((await browser.enrol(new Authenticator(ORIGIN))).status).toBe(201);
    expect((await browser.enrol(new Authenticator(ORIGIN))).status).toBe(409);
    expect(await passkeys(owner.id)).toHaveLength(10);
  });

  it.each<[string, Lie]>([
    ["no verified person", { verified: false }], ["another origin", { origin: "https://evil.example" }], ["another host's key", { rpId: "evil.example" }], ["another challenge", { challenge: "AAAA" }],
  ])("not with %s", async (_what, lie) => {
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { token: owner.token }, lie)).status).toBe(400);
    expect(await passkeys(owner.id)).toEqual([]);
  });

  it("not from another site, which cannot add our header", async () => {
    const { browser } = await ownerWithPasskey();
    for (const path of ["start", "finish", "new", "save", "rename", "remove"]) {
      for (const headers of [{ Origin: ORIGIN }, { Origin: "https://evil.example", "X-SB-Session": "1" }] as Record<string, string>[]) {
        expect([path, (await browser.go("POST", `/sign-in/passkey/${path}`, { headers, body: "{}" })).status]).toEqual([path, 403]);
      }
    }
  });
});

describe("signing in", () => {
  it.each<[string, Lie]>([
    ["no verified person", { verified: false }], ["another origin", { origin: "https://evil.example" }], ["another host's key", { rpId: "evil.example" }],
    ["another challenge", { challenge: "AAAA" }], ["someone else's name on it", { userHandle: "usr-other" }],
  ])("is refused with %s, in the same words, and spends nothing", async (_what, lie) => {
    const { device } = await ownerWithPasskey();
    const browser = new Browser();
    const before = await rows(`SELECT * FROM sign_in_attempts`);
    expect(await browser.signIn(device, lie)).toEqual({ status: 401, body: { ok: false, error: "That passkey could not be used here. Try again." } });
    expect(await browser.me()).toBe(401);
    expect(await rows(`SELECT * FROM sign_in_attempts`)).toEqual(before);
  });

  it("answers one challenge once, only in the browser that asked, and only for five minutes", async () => {
    const { device } = await ownerWithPasskey();
    const browser = new Browser();
    const { options } = (await browser.post("/sign-in/passkey/start")).body;
    const cookies = new Map(browser.cookies);
    const response = device.get(options);
    expect((await new Browser().post("/sign-in/passkey/finish", { response })).status).toBe(401);
    expect((await browser.post("/sign-in/passkey/finish", { response })).status).toBe(200);
    const replay = new Browser();
    replay.cookies = new Map(cookies);
    expect((await replay.post("/sign-in/passkey/finish", { response })).status).toBe(401);
    const slow = new Browser();
    const late = (await slow.post("/sign-in/passkey/start")).body.options;
    later(6 * 60_000);
    expect((await slow.post("/sign-in/passkey/finish", { response: device.get(late) })).status).toBe(401);
  });

  it("notices a copied key by its counter", async () => {
    const { device } = await ownerWithPasskey();
    device.counter = 5;
    expect((await new Browser().signIn(device)).status).toBe(200);
    expect((await new Browser().signIn(device)).status).toBe(401);
    device.counter = 6;
    expect((await new Browser().signIn(device)).status).toBe(200);
    expect((await passkeys(owner.id))[0]).toMatchObject({ counter: 6, last_used_at: expect.any(Number) });
  });

  it("is only for the host the passkey was made on", async () => {
    const { device } = await ownerWithPasskey();
    const other = new Browser("https://other.example");
    expect((await other.go("GET", "/sign-in/options")).status).toBe(404);
    expect((await other.signIn(device, { origin: "https://other.example", rpId: "other.example" })).status).toBe(401);
  });

  it("says to wait while the sealing key is not readable, and never makes one for a stranger", async () => {
    expect((await new Browser().post("/sign-in/passkey/start")).status).toBe(503);
    expect(await rows(`SELECT 1 FROM app_settings_key`)).toEqual([]);
  });

  it("a passkey session counts without OIDC; one from an identity provider still does not", async () => {
    await env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 's', ?, 0)`).bind(OIDC_ENV.OIDC_ISSUER, dana.id).run();
    const { cookie } = (await createSession({ ...env, ...OIDC_ENV } as Env, dana.id, "oidc"))!; // from while it was set up
    const browser = new Browser();
    browser.cookies.set("__Host-sb_session", cookie.split(";")[0].split("=")[1]);
    expect(await browser.me()).toBe(401);
    expect(await createSession(env, dana.id, "passkey", "no-such-passkey")).toBeNull();
  });
});

describe("connecting an AI tool", () => {
  it("offers the passkey, asks before connecting, and the tool then works as that person", async () => {
    const { device } = await memberWithPasskey();
    const { query } = await tool();
    const login = await new Browser().go("GET", `/oauth/authorize?${query}`);
    const html = await login.text();
    expect(html).toContain("Sign in with a passkey");
    expect(html).not.toContain("single sign-on");
    expect(login.headers.get("x-frame-options")).toBe("DENY");
    expect(login.headers.get("content-security-policy")).not.toContain("script-src");
    const ceremony = await new Browser().go("GET", `/sign-in/passkey?return=oauth&${query}`);
    expect(await ceremony.text()).toContain("/js/passkey-page.js");
    const asked = await askedToConnect(device);
    expect(asked.html).toContain("tool.example");
    expect(asked.html).toContain("dana");
    expect(asked.page.headers.get("content-security-policy")).not.toContain("script-src");
    expect(await mcp(await connectedTool(device))).toBe(200);
    // The tool got no dashboard session out of it.
    expect(await asked.browser.me()).toBe(401);
  });

  it("connects nothing from a bad answer, a changed request, another browser or a second press", async () => {
    const { device } = await memberWithPasskey();
    const { query } = await tool();
    const none = await new Browser().go("POST", `/sign-in/passkey/tool?${query}`, { body: new URLSearchParams({ response: "{}" }) });
    expect(none.status).toBe(401);
    query.set("redirect_uri", "https://evil.example/");
    expect((await new Browser().go("GET", `/sign-in/passkey?return=oauth&${query}`)).status).toBe(400);
    const { browser, html } = await askedToConnect(device);
    expect((await agree(new Browser(), html)).status).toBe(400);
    expect((await agree(browser, html)).status).toBe(302);
    expect((await agree(browser, html)).status).toBe(400);
  });

  it("connects nothing when the passkey went, or REQUIRE_SSO came on, while the page was open", async () => {
    const { device } = await memberWithPasskey();
    const first = await askedToConnect(device);
    const second = await askedToConnect(device);
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    expect((await agree(first.browser, first.html)).status).not.toBe(302);
    await env.OAUTH_KV.delete("config:REQUIRE_SSO");
    await ownerWithPasskey(); // so that there still is a passkey here at all
    await env.DB.prepare(`DELETE FROM passkeys WHERE user_id = ?`).bind(dana.id).run();
    expect((await agree(second.browser, second.html)).status).toBe(403);
  });
});

describe("what ends a passkey", () => {
  /** Someone with a passkey, a session and a connected tool, all working. */
  async function settled(who: Member) {
    const { browser, device } = await (who === owner ? ownerWithPasskey() : memberWithPasskey(who));
    const access = await connectedTool(device);
    expect([await browser.me(), await mcp(access)]).toEqual([who.id, 200]);
    return { browser, device, access };
  }
  async function allGone(who: Member, { browser, device, access }: Awaited<ReturnType<typeof settled>>) {
    expect(await passkeys(who.id)).toEqual([]);
    expect(await browser.me()).toBe(401);
    expect(await mcp(access)).toBe(401);
    const signIn = await new Browser().signIn(device);
    expect(signIn.status).toBe(401);
  }

  it("suspending someone", async () => {
    const before = await settled(dana);
    expect((await api("POST", "/team/members/suspend", owner.token, { id: dana.id })).status).toBe(200);
    await allGone(dana, before);
    await api("POST", "/team/members/suspend", owner.token, { id: dana.id, suspended: false });
    await allGone(dana, before);
  });

  it("removing someone", async () => {
    const before = await settled(dana);
    expect((await api("POST", "/team/members/remove", owner.token, { id: dana.id, confirm: true })).status).toBe(200);
    await allGone(dana, before);
  });

  it("resetting a member's token", async () => {
    const before = await settled(dana);
    const { body } = await api("POST", "/team/members/token", ada.token, { id: dana.id });
    expect(body).toMatchObject({ unlinked: true, toolsDisconnected: 1 });
    await allGone(dana, before);
    expect((await events()).at(-1)).toMatchObject({ event: "sign_in_unlinked", actor_id: ada.id, target_user_id: dana.id, payload: `{"label":"","passkeys":1}` });
  });

  it("but not the owner's: an admin cannot reset their token, and a stored token from a reset gains nobody anything", async () => {
    const { browser, device, access } = await settled(owner);
    const refused = { status: 403, body: { ok: false, error: "Only the owner can change the owner's account.", code: "owner_protected" } };
    for (const path of ["token", "unlink", "invite"]) expect(await api("POST", `/team/members/${path}`, ada.token, { id: owner.id })).toEqual(refused);
    expect(await browser.me()).toBe(owner.id);
    const { body } = await api("POST", "/team/members/token", owner.token, { id: owner.id });
    expect(await passkeys(owner.id)).toHaveLength(1);
    expect(await browser.me()).toBe(401);
    expect(await mcp(access)).toBe(200);
    expect((await new Browser().signIn(device)).status).toBe(200);
    const intruder = new Browser();
    for (const [path, extra] of [["rename", { name: "Mine" }], ["remove", {}]] as const) {
      expect((await intruder.post(`/sign-in/passkey/${path}`, { id: (await passkeys(owner.id))[0].id, ...extra }, body.token)).status).toBe(403);
    }
    expect((await api("POST", "/team/members/unlink", ada.token, { id: owner.id })).status).toBe(403);
  });

  it("whoever became the owner since this isolate started counts as the owner: another admin ends nothing of theirs", async () => {
    const erin = await createMember(env, { name: "erin", role: "admin" });
    const { browser } = await memberWithPasskey(ada);
    await env.DB.prepare(`UPDATE users SET removed_at = 1 WHERE id = ?`).bind(owner.id).run();
    const asErin = (path: string) => api("POST", path, erin.token, { id: ada.id });
    expect((await asErin("/team/members/unlink")).status).toBe(403);
    expect((await asErin("/team/members/invite")).status).toBe(403);
    expect(await browser.me()).toBe(ada.id);
    expect(await asErin("/team/members/token")).toMatchObject({ status: 403, body: { code: "owner_protected" } });
    expect(await browser.me()).toBe(ada.id);
    expect(await passkeys(ada.id)).toHaveLength(1);
    // Their stored token is one an admin may have made, so it does not even list the owner's passkeys.
    const list = new Request(`${ORIGIN}/sign-in/passkeys`, { headers: { ...DASHBOARD, Authorization: `Bearer ${ada.token}` } });
    await expect(keeper(list, env)).rejects.toMatchObject({ status: 403 });
  });

  /** Makes ada the owner at the last moment: right before the first batch that has `sql` in it. */
  function adaBecomesOwnerBefore(sql: string) {
    const prepare = env.DB.prepare.bind(env.DB), batch = env.DB.batch.bind(env.DB);
    let due = false;
    vi.spyOn(env.DB, "prepare").mockImplementation((s: string) => { if (s.includes(sql)) due = true; return prepare(s); });
    vi.spyOn(env.DB, "batch").mockImplementation((async (statements: D1PreparedStatement[]) => {
      if (due) { due = false; await prepare(`UPDATE users SET role = 'admin' WHERE id = ?`).bind(ada.id).run(); await prepare(`UPDATE users SET removed_at = 1 WHERE id = ?`).bind(owner.id).run(); }
      return batch(statements);
    }) as typeof env.DB.batch);
  }

  it("an unlink that finds they became the owner meanwhile ends nothing, their AI tools included", async () => {
    const erin = await createMember(env, { name: "erin", role: "admin" });
    const { browser, access } = await settled(ada);
    // A member until then: how another admin signs in is not erin's to change in any case.
    await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(ada.id).run();
    adaBecomesOwnerBefore("DELETE FROM user_identities");
    expect(await api("POST", "/team/members/unlink", erin.token, { id: ada.id })).toMatchObject({ status: 403, body: { code: "owner_protected" } });
    expect([await browser.me(), await mcp(access), (await passkeys(ada.id)).length]).toEqual([ada.id, 200, 1]);
  });

  it("an invite does not save a passkey for someone who became the owner meanwhile", async () => {
    const invite = await invited(ada);
    adaBecomesOwnerBefore("INSERT INTO passkeys");
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite })).status).toBeGreaterThanOrEqual(400);
    expect(await rows(`SELECT 1 FROM users WHERE id = ? AND removed_at = 1`, owner.id)).toHaveLength(1); // it did happen in between
    expect(await passkeys(ada.id)).toEqual([]);
  });

  it("removing someone's sign-in", async () => {
    const before = await settled(dana);
    expect((await api("POST", "/team/members/unlink", ada.token, { id: dana.id })).body).toMatchObject({ unlinked: true, toolsDisconnected: 1 });
    await allGone(dana, before);
    expect((await api("POST", "/team/members/unlink", ada.token, { id: dana.id })).body).toMatchObject({ unlinked: false });
  });

  it("changing AUTH_TOKEN, for the owner and nobody else", async () => {
    const before = await settled(owner);
    const other = await settled(dana);
    later(60_000);
    resetDatabaseInit();
    env = { ...env, AUTH_TOKEN: "another-setup-password", DB: Object.create(sqlite.db as object) } as Env;
    await initializeDatabase(env);
    await ensureTenantBootstrap(env);
    await allGone(owner, before);
    expect([await other.browser.me(), await mcp(other.access)]).toEqual([dana.id, 200]);
  });

  it("account sync switching someone off", async () => {
    const before = await settled(dana);
    const { token } = (await api("POST", "/settings/scim", owner.token)).body;
    const res = await api("PATCH", `/scim/v2/Users/${dana.id}`, token, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value: false }] });
    expect(res.status).toBe(200);
    await allGone(dana, before);
  });

  it("removing just that one: its tools and every passkey session go, the other passkey stays", async () => {
    const { browser, device, access } = await settled(dana);
    const spare = new Authenticator(ORIGIN);
    expect((await browser.enrol(spare, { name: "Spare" })).status).toBe(201);
    const other = await connectedTool(spare);
    const [first, second] = await passkeys(dana.id);
    // Another person's is not found, whoever asks.
    expect((await new Browser().post("/sign-in/passkey/remove", { id: first.id }, owner.token)).status).toBe(404);
    expect((await browser.post("/sign-in/passkey/remove", { id: first.id })).body).toEqual({ ok: true, toolsDisconnected: 1, toolsFailed: false });
    expect([await browser.me(), await mcp(access), await mcp(other)]).toEqual([401, 401, 200]);
    expect((await new Browser().signIn(device)).status).toBe(401);
    expect((await new Browser().signIn(spare)).status).toBe(200);
    expect((await events()).at(-1)).toMatchObject({ event: "passkey_removed", actor_id: dana.id, payload: `{"name":"Passkey"}` });
    // With the token alone a person still sees their own, and changes nothing: an AI tool may hold the same one.
    const list = await new Browser().go("GET", "/sign-in/passkey/list", { headers: { "X-SB-Session": "1", Authorization: `Bearer ${dana.token}` } });
    expect(await list.json()).toMatchObject({ ok: true, mayAdd: false, allowed: true, passkeys: [{ id: second.id, name: "Spare", host: "brain.example" }] });
    for (const [what, change] of [["rename", { name: "Desk" }], ["remove", {}]] as const)
      expect((await new Browser().post(`/sign-in/passkey/${what}`, { id: second.id, ...change }, dana.token)).status).toBe(403);
    const again = new Browser();
    await again.signIn(spare);
    expect((await again.post("/sign-in/passkey/rename", { id: second.id, name: " Desk " })).body).toEqual({ ok: true, name: "Desk" });
  });

  it("a tool that was refused while passkeys were off stays ended when they are on again, also when nothing could be deleted", async () => {
    const { device } = await memberWithPasskey();
    const [asked, silent] = [await connectedTool(device), await connectedTool(device)];
    const put = (value: string) => env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('PASSKEY_SIGN_IN', ?1, '', 1) ON CONFLICT (name) DO UPDATE SET value = ?1`).bind(value).run();
    await put("off");
    const remove = (env.OAUTH_KV as any).delete;
    (env.OAUTH_KV as any).delete = async () => { throw new Error("KV is down"); };
    expect(await mcp(asked)).toBe(401);
    (env.OAUTH_KV as any).delete = remove;
    await put("on");
    // The one that asked for nothing meanwhile goes on, as docs/help/signing-in.md says.
    expect([await mcp(asked), await mcp(silent)]).toEqual([401, 200]);
    expect(await mcp(await connectedTool(device))).toBe(200);
  });

  it("a passkey is not saved with a session that ended while it was being checked", async () => {
    const { browser } = await memberWithPasskey();
    const batch = env.DB.batch.bind(env.DB);
    let ended = false;
    env.DB.batch = (async (list: any[]) => {
      if (!ended && list.some((s) => /INSERT INTO passkeys/.test(s.sourceSql?.() ?? ""))) {
        ended = true;
        await new Promise((r) => setTimeout(r, 5));
        await env.DB.prepare(`UPDATE sessions SET expires_at = MIN(expires_at, ?) WHERE user_id = ?`).bind(Date.now(), dana.id).run();
      }
      return batch(list);
    }) as any;
    expect((await browser.enrol(new Authenticator(ORIGIN))).status).toBe(409);
    expect([ended, (await passkeys(dana.id)).length]).toEqual([true, 1]);
  });

  it("a tool's grant written back after the passkey went still opens nothing", async () => {
    const { device, access } = await settled(dana);
    expect(device.userId).toBe(dana.id);
    // Only the row: as if disconnecting the tool had failed.
    await env.DB.prepare(`DELETE FROM passkeys WHERE user_id = ?`).bind(dana.id).run();
    expect(await mcp(access)).toBe(401);
  });
});

describe("next to single sign-on", () => {
  const withOidc = async () => {
    const provider = await makeFakeOidc();
    provider.install();
    resetOidcDiscovery();
    env = { ...env, ...OIDC_ENV } as Env;
  };

  it("REQUIRE_SSO turns passkeys off everywhere: sessions, tools, signing in, adding and inviting", async () => {
    const { browser, device } = await memberWithPasskey();
    const access = await connectedTool(device);
    const { browser: ownerBrowser } = await ownerWithPasskey();
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    expect([await browser.me(), await ownerBrowser.me(), await mcp(access)]).toEqual([401, 401, 401]);
    expect((await new Browser().signIn(device)).status).toBe(401);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { token: owner.token })).status).toBe(403);
    expect((await api("POST", "/team/members/invite", owner.token, { id: ada.id })).status).toBe(403);
    expect((await new Browser().go("GET", "/sign-in/options")).status).toBe(404);
    // A value that makes no sense was set by someone, so it counts as on.
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "maybe");
    expect((await new Browser().signIn(device)).status).toBe(401);
  });

  it("without it both work, the invite is for linking, and an old passkey invite is sent there", async () => {
    const { device } = await memberWithPasskey();
    const old = await invited(ada);
    await withOidc();
    expect(await (await new Browser().go("GET", "/sign-in/options")).json()).toEqual({ tokens: true, oidc: true, passkeys: true });
    expect((await new Browser().signIn(device)).status).toBe(200);
    expect((await api("POST", "/team/members/invite", owner.token, { id: ada.id })).body.link).toContain("/sign-in/start?invite=");
    const sent = await new Browser().go("GET", `/sign-in/passkey?invite=${old}`);
    expect(sent.headers.get("location")).toBe(`/sign-in/start?invite=${old}`);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: old })).status).toBe(403);
    const { query } = await tool();
    const html = await (await new Browser().go("GET", `/oauth/authorize?${query}`)).text();
    expect(html).toContain("single sign-on");
    expect(html).toContain("Sign in with a passkey");
  });

  it("nobody with a single sign-on link gets a passkey invite while its settings do not work, until the link is removed", async () => {
    await env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 's', ?, 0)`).bind(dana.id).run();
    env = { ...env, OIDC_ISSUER: OIDC_ENV.OIDC_ISSUER } as Env;
    expect((await api("POST", "/team/members/invite", ada.token, { id: dana.id })).status).toBe(409);
    expect((await api("POST", "/team/members/unlink", ada.token, { id: dana.id })).status).toBe(200);
    expect((await api("POST", "/team/members/invite", ada.token, { id: dana.id })).status).toBe(201);
  });

  it("nobody with a passkey gets an invite to link single sign-on, until it is removed", async () => {
    await memberWithPasskey();
    await withOidc();
    expect((await api("POST", "/team/members/invite", ada.token, { id: dana.id })).status).toBe(409);
    expect((await api("POST", "/team/members/unlink", ada.token, { id: dana.id })).status).toBe(200);
    expect((await api("POST", "/team/members/invite", ada.token, { id: dana.id })).status).toBe(201);
  });

  it("an invite for linking single sign-on never creates a passkey, even once its settings stop working", async () => {
    const plain = env;
    await withOidc();
    const link = await invited(dana);
    env = plain;
    resetOidcDiscovery();
    expect((await new Browser().go("GET", `/sign-in/passkey?invite=${link}`)).status).toBe(403);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: link })).status).toBe(403);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: `pk_${link}` })).status).toBe(403);
    expect(await passkeys(dana.id)).toEqual([]);
  });

  it("a passkey may approve what waits for a team only while no OIDC value is set", async () => {
    const { mayDecide } = await import("../../src/approvals/requests");
    const { approvalsPossible } = await import("../../src/oauth/sign-in-settings");
    const passkey = { auth: { via: "session", method: "passkey" } } as any;
    expect(await approvalsPossible(env)).toBe(false);
    await ownerWithPasskey();
    expect([await mayDecide(env, passkey), await approvalsPossible(env)]).toEqual([true, true]);
    expect(await mayDecide(env, { auth: { via: "token" } } as any)).toBe(false);
    // One value is enough: single sign-on half set up, or losing a setting, must not bring this back.
    const partly = { ...env, OIDC_ISSUER: "https://id.example" } as Env;
    expect([await mayDecide(partly, passkey), await approvalsPossible(partly)]).toEqual([false, false]);
    expect(await mayDecide(partly, { auth: { via: "session", method: "oidc" } } as any)).toBe(true);
  });
});

describe("emailing an invite", () => {
  const email = { id: "", email: "dana@example.test" };

  it("sends the link to the address on the account, with no name anyone chose, and returns it too", async () => {
    const sent: any[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return Response.json({ id: "1" }); }));
    env = { ...env, RESEND_API_KEY: "re_test" } as Env;
    await api("PATCH", "/config", owner.token, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "Brain Locker <brain@example.com>" });
    const { status, body } = await api("POST", "/team/members/invite", ada.token, { ...email, id: dana.id });
    expect([status, body.emailed]).toEqual([201, true]);
    expect(JSON.stringify(sent[0].to)).toContain("dana@example.test");
    for (const part of [sent[0].text, sent[0].html]) expect(part).toContain(body.link);
    expect(`${sent[0].text}${sent[0].subject}`).not.toMatch(/ada|dana\b(?!@)/);
    // Not the address the admin saw: whoever holds a member's token can change it.
    const other = await api("POST", "/team/members/invite", ada.token, { id: dana.id, email: "old@example.test" });
    expect(other.body).toMatchObject({ emailed: false, emailError: expect.stringContaining("not the one you saw") });
    expect(sent).toHaveLength(1);
    // One a minute; the link still comes back, and it is the one that works.
    const again = await api("POST", "/team/members/invite", ada.token, { ...email, id: dana.id });
    expect(again.body).toMatchObject({ emailed: false, emailError: expect.stringContaining("minute") });
    expect(sent).toHaveLength(1);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: inviteOf(again.body.link) })).status).toBe(201);
  });

  it("says why when it cannot, and the link can still be copied", async () => {
    const off = await api("POST", "/team/members/invite", ada.token, { ...email, id: dana.id });
    expect(off.body).toMatchObject({ emailed: false, emailError: expect.stringContaining("Email is off"), link: expect.any(String) });
    await api("PATCH", "/config", owner.token, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" });
    expect((await api("POST", "/team/members/invite", ada.token, { ...email, id: dana.id })).body.emailError).toContain("not ready");
    expect((await api("POST", "/team/members/invite", ada.token, { id: dana.id })).body).not.toHaveProperty("emailed");
    // A failure of our own must not lose the link: the one before it no longer works.
    const mail = vi.spyOn(await import("../../src/passkeys/invite-email"), "emailInvite").mockRejectedValueOnce(new Error("D1 is down"));
    const lost = await api("POST", "/team/members/invite", ada.token, { ...email, id: dana.id });
    expect([lost.status, lost.body.emailed, lost.body.emailError]).toEqual([201, false, "The email could not be sent"]);
    expect(mail).toHaveBeenCalledOnce();
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: inviteOf(lost.body.link) })).status).toBe(201);
  });
});

describe("the member list", () => {
  it("counts each person's passkeys, and says nothing of single sign-on without it", async () => {
    await memberWithPasskey();
    const { body } = await api("GET", "/team/members", ada.token);
    expect(body.ownerId).toBe(owner.id);
    expect(Object.fromEntries(body.members.map((m: any) => [m.name, m.passkeys]))).toMatchObject({ dana: 1, ada: 0 });
    expect(body.members.every((m: any) => !("signIn" in m))).toBe(true);
  });
});

/** A signed-in browser's own request, as the dashboard sends it. */
async function as(browser: Browser, method: string, path: string, body?: unknown) {
  const res = await browser.go(method, path, { headers: DASHBOARD, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as any };
}

describe("the owner's session does what took the password", () => {
  const OWNER_ONLY = { ok: false, error: "Only the owner can do this" };

  it.each([["GET", "/migration/estimate"], ["GET", "/migration/status"], ["POST", "/migration/reset"], ["POST", "/oauth/revoke-all"]])("%s %s", async (method, path) => {
    const { browser } = await ownerWithPasskey();
    expect((await as(browser, method, path)).status).toBe(200);
    // Not another admin's session or token, nor the owner's stored token after a reset, which someone else may hold.
    const { browser: admin } = await memberWithPasskey(ada);
    expect(await as(admin, method, path)).toEqual({ status: 403, body: OWNER_ONLY });
    const reset = (await api("POST", "/team/members/token", owner.token, { id: owner.id })).body.token;
    for (const token of [ada.token, dana.token, reset]) expect(await api(method, path, token)).toEqual({ status: 403, body: OWNER_ONLY });
    expect((await api(method, path, "wrong")).status).toBe(401);
    // Nor another site using the owner's cookie.
    expect((await browser.go(method, path, { headers: { Origin: "https://evil.example" } })).status).toBe(403);
  });
});

describe("a new person", () => {
  it("gets an invite with the answer that adds them, and it makes their passkey", async () => {
    const { status, body } = await api("POST", "/team/members", ada.token, { name: "Erin", email: "erin@x.test" });
    expect([status, body.invite.link]).toEqual([201, expect.stringMatching(/^https:\/\/brain\.example\/sign-in\/passkey\?invite=pk_/)]);
    expect(body.invite.expiresAt).toBeGreaterThan(Date.now());
    const browser = new Browser();
    expect((await browser.enrol(new Authenticator(ORIGIN), { invite: inviteOf(body.invite.link) })).status).toBe(201);
    expect(await browser.me()).toBe(body.member.userId);
    expect((await events())[0]).toMatchObject({ event: "sign_in_invited", actor_id: ada.id, target_user_id: body.member.userId });
  });

  it("is added all the same when no invite can be made", async () => {
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    const { status, body } = await api("POST", "/team/members", ada.token, { name: "Erin", email: "erin@x.test" });
    expect([status, body.invite, body.member.name]).toEqual([201, null, "Erin"]);
  });
});

// ── Token sign-in off, and the setup code ───────────────────────────────────

const OFF = { ok: false, error: "Token sign-in is off here. Sign in with a passkey, Google or single sign-on, or use a script key.", code: "tokens_off" };
const CODE = "one-time-setup-code-of-more-than-32-characters";
const CODE_2 = "another-setup-code-of-more-than-32-characters";
const CODE_REFUSED = { status: 403, body: { ok: false, error: expect.stringMatching(/does not work here\. If you have just set it .* up to two minutes .* try the same one again/) } };

/** A fresh isolate, as after a deploy. */
async function restart(secrets: Partial<Env> = {}) {
  later(60_000);
  resetDatabaseInit();
  env = { ...env, ...secrets, DB: Object.create(sqlite.db as object) } as Env;
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
}
const setTokens = (browser: Browser, value: unknown) => as(browser, "PATCH", "/config", { TOKEN_SIGN_IN: value });
const tokenSetting = () => rows(`SELECT value FROM sign_in_state WHERE name = 'TOKEN_SIGN_IN'`);
async function tokensTurnedOff() {
  const made = await ownerWithPasskey();
  expect((await setTokens(made.browser, "off")).status).toBe(200);
  return made;
}
/** Pastes a token on the page an AI tool opens. */
async function paste(password: string) {
  const { client_id, query } = await tool();
  const res = await new Browser().go("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password }) });
  return { client_id, res };
}
async function toolWithToken(password: string) {
  const { client_id, res } = await paste(password);
  expect(res.status).toBe(302);
  const ask = async (more: Record<string, string>) => (await (await worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, ...more }),
  }), env, ctx)).json()) as { access_token: string; refresh_token: string };
  const tokens = await ask({ grant_type: "authorization_code", code: new URL(res.headers.get("Location")!).searchParams.get("code")!, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER });
  return { ...tokens, refresh: () => ask({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }) };
}
async function setUp(device: Authenticator, code: unknown = CODE, more: Record<string, unknown> = {}, browser = new Browser()) {
  const started = await browser.post("/setup/start", { code });
  if (started.status !== 200) return { browser, ...started };
  return { browser, ...(await browser.post("/setup/finish", { code, response: device.create(started.body.options), ...more })) };
}
const sha256 = async (s: string) => Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))).toString("hex");
const spentCodes = async () => (await rows(`SELECT hash FROM setup_codes_used`)).length;
const adminEvents = async () => { await Promise.all(pending); return (await rows(`SELECT event FROM admin_events ORDER BY rowid`)).map((r) => r.event); };
/** Whatever token anybody holds, at every place one is taken, and the answer never says whether it was a good one. */
async function noTokenWorks(tokens: string[]) {
  for (const token of [...tokens, "never-a-token"]) {
    expect(await api("GET", "/team/me", token)).toEqual({ status: 401, body: OFF });
    expect(await api("POST", "/oauth/revoke-all", token)).toEqual({ status: 401, body: OFF });
    expect(await mcp(token)).toBe(401);
    const { res } = await paste(token);
    expect([res.status, res.headers.get("X-Frame-Options")]).toEqual([401, "DENY"]);
    const page = await res.text();
    expect(page).toContain(OFF.error);
    expect(page).not.toContain('type="password"');
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { token })).status).toBe(401);
  }
}

describe("token sign-in off", () => {
  it("is on until the owner turns it off, and then no token opens anything, with one answer for all", async () => {
    expect((await api("GET", "/config", dana.token)).body).toMatchObject({ config: { TOKEN_SIGN_IN: "on" }, defaults: { TOKEN_SIGN_IN: "on" } });
    const stored = (await api("POST", "/team/members/token", owner.token, { id: owner.id })).body.token;
    const { browser, device } = await tokensTurnedOff();
    await noTokenWorks([owner.token, stored, ada.token, dana.token]);
    expect((await as(browser, "GET", "/config")).body.config.TOKEN_SIGN_IN).toBe("off");
    expect(await (await new Browser().go("GET", "/sign-in/options")).json()).toEqual({ tokens: false, version: FULL_VERSION, passkeys: true });
    expect((await new Browser().signIn(device)).status).toBe(200);
    expect(await adminEvents()).toContain("token_sign_in_off");
  });

  it("Home saves a note as typed, and both kinds of Undo work, with only the session", async () => {
    const { browser } = await tokensTurnedOff();
    const typed = "Read https://example.org/guide#setup #launch #kind:semantic #status:canonical #standing:active #rolled-up";
    const saved = (await as(browser, "POST", "/capture", { content: typed, tags: [], source: "web-ui" })).body;
    expect(saved).toMatchObject({ ok: true, tags: ["launch"] });
    const now = async () => (await rows(`SELECT content FROM entries WHERE id = ?`, saved.id))[0]?.content;
    const kept = "Read https://example.org/guide#setup #kind:semantic #status:canonical #standing:active #rolled-up";
    expect(await now()).toBe(kept);
    expect((await as(browser, "POST", "/update", { id: saved.id, content: "Something else" })).status).toBe(200);
    expect((await as(browser, "POST", "/undo", { id: saved.id })).body).toMatchObject({ ok: true, status: "reverted" });
    expect(await now()).toBe(kept);
    expect((await as(browser, "POST", "/forget", { id: saved.id })).body).toMatchObject({ ok: true, trash: true });
    expect(await now()).toBeUndefined();
  });

  it("the owner rebuilds search from their session, and pressing it again or in a second window repeats nothing", async () => {
    const { browser: member } = await memberWithPasskey();
    const { browser } = await tokensTurnedOff();
    for (let i = 0; i < 30; i++) sqlite.seed({ id: `e${i}`, content: `body ${i}`, createdAt: i, vectorIds: [`old-${i}`] });
    const held = new Map<string, any>();
    env.VECTORIZE = {
      describe: async () => ({ dimensions: 512 }),
      upsert: async (vectors: any[]) => { for (const v of vectors) held.set(v.id, v); return {}; },
      getByIds: async (ids: string[]) => ids.flatMap((id) => held.get(id) ?? []),
      deleteByIds: async (ids: string[]) => { for (const id of ids) held.delete(id); return {}; },
    } as any;
    env.AI = { run: vi.fn(async (_model: string, input: any) => ({ data: input.input.map(() => new Array(512).fill(0.1)) })) } as any;
    const press = (who: Browser, start = true) => as(who, "POST", "/migration/reembed", { start });
    expect((await press(member)).status).toBe(403);
    expect((await as(browser, "GET", "/migration/status")).body).toMatchObject({ state: null, needed: "rebuild" });
    const first = (await press(browser)).body;
    expect(first).toMatchObject({ ok: true, done: false });
    // A reload finds where it was, and goes on from there.
    expect((await as(browser, "GET", "/migration/status")).body).toMatchObject({ state: { processed: first.processed, totalAtStart: 30 }, needed: "continue" });
    let last = (await press(browser)).body;
    while (!last.done) last = (await press(browser, false)).body;
    expect(held.size).toBe(30);
    expect(env.AI.run).toHaveBeenCalledTimes(30);
    expect((await press(browser)).status).toBe(409);
    expect((await as(browser, "GET", "/migration/status")).body.needed).toBeNull();
    expect(env.AI.run).toHaveBeenCalledTimes(30);
  });

  it("changes no stored token, and what is no token keeps working: script keys, sessions and connected tools, refreshed too", async () => {
    const connected = await toolWithToken(dana.token);
    const { browser } = await ownerWithPasskey();
    const key = (await as(browser, "POST", "/script-keys", { name: "Backup", scopes: ["read"], locker: "personal", expiresInDays: 30 })).body.key;
    const scim = (await as(browser, "POST", "/settings/scim")).body.token;
    const kept = async () => JSON.stringify([await rows(`SELECT id, token_hash FROM users`), await rows(`SELECT * FROM owner_secrets`)]);
    const before = await kept();
    expect((await setTokens(browser, "off")).status).toBe(200);
    expect(await browser.me()).toBe(owner.id);
    expect(await mcp(connected.access_token)).toBe(200);
    expect(await mcp((await connected.refresh()).access_token)).toBe(200);
    expect((await api("GET", "/scim/v2/Users", scim)).status).toBe(200);
    expect((await api("GET", "/list", key)).status).toBe(200);
    expect((await api("GET", "/health", key)).status).toBe(200);
    expect(await kept()).toBe(before);
    expect((await setTokens(browser, "on")).status).toBe(200);
    expect(await kept()).toBe(before);
    for (const { id, token } of [owner, ada, dana]) expect((await api("GET", "/team/me", token)).body.profile.userId).toBe(id);
  });

  it("holds on the retry too, when the first look at a token fails", async () => {
    await tokensTurnedOff();
    const batch = env.DB.batch.bind(env.DB);
    let failed = 0;
    vi.spyOn(env.DB, "batch").mockImplementation(((statements: any[]) => { failed++; return failed % 2 ? Promise.reject(new Error("D1 hiccup")) : batch(statements); }) as any);
    expect((await api("GET", "/team/me", dana.token)).status).toBe(401);
    expect(failed).toBeGreaterThan(0);
  });

  it("only the owner's own session moves the switch, either way", async () => {
    const { browser: admin } = await memberWithPasskey(ada);
    const stored = (await api("POST", "/team/members/token", owner.token, { id: owner.id })).body.token;
    const { browser } = await ownerWithPasskey();
    for (const token of [owner.token, stored, ada.token, dana.token]) expect((await api("PATCH", "/config", token, { TOKEN_SIGN_IN: "off" })).status).toBe(403);
    expect((await setTokens(admin, "off")).status).toBe(403);
    expect((await setTokens(browser, "maybe")).status).toBe(400);
    expect((await as(browser, "PATCH", "/config", { TOKEN_SIGN_IN: "off", LOCKER_WORDS: "family" })).status).toBe(400);
    expect(await tokenSetting()).toEqual([]);
    expect((await setTokens(browser, "off")).status).toBe(200);
    expect((await setTokens(admin, "on")).status).toBe(403);
    for (const who of [admin, browser]) expect((await as(who, "DELETE", "/config/TOKEN_SIGN_IN")).status).toBe(403);
    for (const [method, path] of [["GET", "/sign-in/token-status"], ["POST", "/sign-in/disconnect-token-tools"]]) expect((await as(admin, method, path)).status).toBe(403);
    // Nor may another admin take the owner's sessions away by resetting a token that opens nothing.
    expect((await as(admin, "POST", "/team/members/token", { id: owner.id })).status).toBe(403);
    expect(await browser.me()).toBe(owner.id);
    expect(await tokenSetting()).toEqual([{ value: "off" }]);
  });

  it("not from a session whose own way in is gone, or is for another host", async () => {
    const { browser } = await ownerWithPasskey();
    await env.DB.prepare(`UPDATE passkeys SET rp_id = 'old.example'`).run();
    expect((await setTokens(browser, "off")).status).toBe(409);
    expect((await as(browser, "GET", "/sign-in/token-status")).body).toMatchObject({ tokenSignIn: "on", canTurnOff: false, blockedReason: expect.stringContaining("Sign in on this address"), blockedCode: "sign_in_first" });
    await env.DB.prepare(`DELETE FROM passkeys`).run();
    expect((await setTokens(browser, "off")).status).toBe(409);
    expect(await tokenSetting()).toEqual([]);
  });

  it("the owner's last passkey stays, also when two removals arrive together; so does anybody else's", async () => {
    const { browser } = await tokensTurnedOff();
    const [only] = await passkeys(owner.id);
    expect((await browser.post("/sign-in/passkey/remove", { id: only.id })).status).toBe(409);
    expect((await browser.enrol(new Authenticator(ORIGIN), { name: "Spare" })).status).toBe(201);
    const both = await passkeys(owner.id);
    const ask = new Request(`${ORIGIN}/`);
    const answers = await Promise.allSettled(both.map((k) => removePasskey(ask, env, owner.id, k.id)));
    expect(answers.map((a) => a.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await passkeys(owner.id)).toHaveLength(1);
    await env.DB.prepare(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('d', 'c', ?, 'brain.example', 'k', 0, 'Phone', 1)`).bind(dana.id).run();
    await expect(removePasskey(ask, env, dana.id, "d")).rejects.toMatchObject({ status: 409, code: "your_last_way_in" });
    await env.DB.prepare(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('e', 'e', ?, 'brain.example', 'k', 0, 'Desk', 1)`).bind(dana.id).run();
    expect(await removePasskey(ask, env, dana.id, "d")).toMatchObject({ name: "Phone" });
  });

  it("a changed or deleted AUTH_TOKEN ends nothing and opens nothing", async () => {
    const connected = await toolWithToken(owner.token);
    const { browser, device } = await tokensTurnedOff();
    const kept = async () => JSON.stringify(await Promise.all(["users", "passkeys", "sessions", "export_tokens", "user_identities"].map((t) => rows(`SELECT * FROM ${t}`))));
    const before = await kept();
    for (const secret of ["changed-while-off", undefined]) {
      await restart({ AUTH_TOKEN: secret });
      expect(await kept()).toBe(before);
      await noTokenWorks([owner.token, "changed-while-off"]);
      expect([await browser.me(), await mcp(connected.access_token)]).toEqual([owner.id, 200]);
    }
    expect((await new Browser().signIn(device)).status).toBe(200);
  });

  it("an AUTH_TOKEN changed while tokens were off does not come back to life when they are on again", async () => {
    const { browser } = await tokensTurnedOff();
    await restart({ AUTH_TOKEN: "changed-while-off" });
    expect((await setTokens(browser, "on")).status).toBe(200);
    expect((await api("GET", "/team/me", owner.token)).status).toBe(401);
    expect((await api("GET", "/team/me", "changed-while-off")).body.profile.userId).toBe(owner.id);
    // Nothing else of theirs went, and a restart ends nothing afterwards.
    await restart();
    expect([await browser.me(), (await passkeys(owner.id)).length]).toEqual([owner.id, 1]);
    expect((await api("GET", "/team/me", owner.token)).status).toBe(401);
  });

  it("nor the token a reset left the owner, once AUTH_TOKEN was changed while tokens were off", async () => {
    const stored = (await api("POST", "/team/members/token", owner.token, { id: owner.id })).body.token;
    const { browser } = await tokensTurnedOff();
    await restart({ AUTH_TOKEN: "changed-while-off" });
    await setTokens(browser, "on");
    expect((await api("GET", "/team/me", stored)).status).toBe(401);
  });

  it("cannot be turned on while this Worker has no AUTH_TOKEN, or one that was replaced", async () => {
    const { browser } = await tokensTurnedOff();
    const old = env.AUTH_TOKEN;
    for (const secrets of [{ AUTH_TOKEN: undefined }, { AUTH_TOKEN: "changed-while-off" }, { AUTH_TOKEN: old }]) {
      await restart(secrets);
      if (secrets.AUTH_TOKEN === "changed-while-off") continue;
      expect((await as(browser, "GET", "/sign-in/token-status")).body).toMatchObject({ tokenSignIn: "off", canTurnOn: false, blockedReason: expect.stringContaining("AUTH_TOKEN"), blockedCode: "no_known_token" });
      expect((await setTokens(browser, "on")).status).toBe(409);
    }
    expect(await tokenSetting()).toEqual([{ value: "off" }]);
  });

  it("a new person and a reset get no token in any answer, and a reset still ends everything", async () => {
    const { browser } = await tokensTurnedOff();
    const added = await as(browser, "POST", "/team/members", { name: "Erin", email: "erin@x.test" });
    expect(added.body).toMatchObject({ ok: true, invite: { link: expect.any(String) } });
    expect(added.body).not.toHaveProperty("token");
    const [member, device] = [new Browser(), new Authenticator(ORIGIN)];
    expect((await member.enrol(device, { invite: inviteOf(added.body.invite.link) })).status).toBe(201);
    const reset = await as(browser, "POST", "/team/members/token", { id: added.body.member.userId });
    expect(reset.status).toBe(200);
    expect(reset.body).not.toHaveProperty("token");
    expect([await member.me(), (await new Browser().signIn(device)).status]).toEqual([401, 401]);
  });

  it("shows the owner who and what still depends on tokens, and disconnects those tools for good", async () => {
    const [danas, owners] = [await toolWithToken(dana.token), await toolWithToken(owner.token)];
    const { browser, device } = await tokensTurnedOff();
    const withPasskey = await connectedTool(device);
    const status = (await as(browser, "GET", "/sign-in/token-status")).body;
    expect(status).toMatchObject({ ok: true, tokenSignIn: "off", canTurnOff: false, canTurnOn: true, blockedReason: null, blockedCode: null, hasScriptKey: false, setupCodeUnused: false });
    expect(status.peopleWithoutWayIn).toEqual([{ id: ada.id, name: "ada" }, { id: dana.id, name: "dana" }]);
    expect(status.toolsApprovedWithToken).toEqual([1, 2].map(() => ({ id: expect.any(String), name: "Tool", approvedAt: expect.any(Number) })));
    expect(status.tokensUsedRecently.map((p: any) => p.id)).toContain(dana.id);
    later(2_000);
    expect((await as(browser, "POST", "/sign-in/disconnect-token-tools")).body).toEqual({ ok: true, toolsDisconnected: 2, toolsFailed: false });
    for (const t of [danas, owners]) expect(await mcp(t.access_token)).toBe(401);
    expect(await mcp(withPasskey)).toBe(200);
    expect((await as(browser, "GET", "/sign-in/token-status")).body.toolsApprovedWithToken).toEqual([]);
    expect(await adminEvents()).toContain("token_tools_disconnected");
    // One approved later is a new decision.
    later(2_000);
    await setTokens(browser, "on");
    expect(await mcp((await toolWithToken(dana.token)).access_token)).toBe(200);
  });

  it("a disconnected tool's stored right is worth nothing, even when deleting its connection failed", async () => {
    const connected = await toolWithToken(dana.token);
    const { browser } = await tokensTurnedOff();
    later(2_000);
    const del = vi.spyOn(env.OAUTH_KV, "delete").mockRejectedValue(new Error("KV is down"));
    expect((await as(browser, "POST", "/sign-in/disconnect-token-tools")).body).toMatchObject({ ok: true, toolsFailed: true });
    del.mockRestore();
    expect(await mcp(connected.access_token)).toBe(401);
    const again = await connected.refresh();
    expect(again.access_token).toBeTruthy();
    expect(await mcp(again.access_token)).toBe(401);
  });

  it("the tools are disconnected also when the activity log cannot be written, or nothing can", async () => {
    const { browser } = await ownerWithPasskey();
    for (const [table, answer] of [["admin_events", { toolsFailed: false }], ["sign_in_state", { toolsFailed: true }]] as const) {
      const connected = await toolWithToken(dana.token);
      later(2_000);
      await env.DB.prepare(`CREATE TRIGGER full BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'full'); END`).run();
      expect((await as(browser, "POST", "/sign-in/disconnect-token-tools")).body).toEqual({ ok: true, toolsDisconnected: 1, ...answer, logged: false });
      await env.DB.prepare(`DROP TRIGGER full`).run();
      expect(await mcp(connected.access_token), table).toBe(401);
    }
  });

  it("a tool approved while the others are being disconnected stays connected", async () => {
    const before = await toolWithToken(dana.token);
    const { browser } = await ownerWithPasskey();
    later(2_000);
    const list = env.OAUTH_KV.list.bind(env.OAUTH_KV);
    let after: { access_token: string } | undefined;
    const spy = vi.spyOn(env.OAUTH_KV, "list").mockImplementationOnce((async (options: any) => {
      spy.mockRestore();
      later(2_000);
      after = await toolWithToken(dana.token);
      return list(options);
    }) as any);
    expect((await as(browser, "POST", "/sign-in/disconnect-token-tools")).body).toEqual({ ok: true, toolsDisconnected: 1, toolsFailed: false });
    expect([await mcp(before.access_token), await mcp(after!.access_token)]).toEqual([401, 200]);
  });

  it("two disconnects at once: the one that is written last cannot move the moment back", async () => {
    const { browser } = await tokensTurnedOff();
    const cutoff = async () => (await rows(`SELECT value FROM sign_in_state WHERE name = 'TOKEN_TOOLS_CUTOFF'`))[0].value;
    await as(browser, "POST", "/sign-in/disconnect-token-tools");
    const newer = String(Date.now() + 60_000);
    await env.DB.prepare(`UPDATE sign_in_state SET value = ? WHERE name = 'TOKEN_TOOLS_CUTOFF'`).bind(newer).run();
    await as(browser, "POST", "/sign-in/disconnect-token-tools");
    expect(await cutoff()).toBe(newer);
  });
});

async function loseSettingsKey(how = dropSettingsKey) {
  await how(env.OAUTH_KV);
  await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
  resetSettingsKeyCache();
}

it("with the settings key gone and nothing saved with it, passkeys keep working: signing in makes a new key", async () => {
  const { device } = await tokensTurnedOff();
  await loseSettingsKey();
  expect((await new Browser().signIn(device)).status).toBe(200);
  // And after a setup code there is nothing left to do.
  await loseSettingsKey();
  await restart({ SETUP_CODE: CODE });
  const made = new Authenticator(ORIGIN);
  const { status, body } = await setUp(made, CODE);
  expect([status, body.keyMissing]).toEqual([200, undefined]);
  expect((await new Browser().signIn(made)).status).toBe(200);
});

it("asking to sign in again and again does not keep replacing the key, and a KV that cannot be read replaces nothing", async () => {
  await tokensTurnedOff();
  await loseSettingsKey();
  const kv = env.OAUTH_KV;
  const id = async () => (await rows(`SELECT id FROM app_settings_key`))[0].id;
  const lost = await id();
  /** Anybody, at an isolate of its own whose KV answers a read of the key like this. */
  const start = async (read: () => Promise<unknown>) => {
    resetSettingsKeyCache();
    env = { ...env, OAUTH_KV: { ...kv, get: (key: string, type?: any) => (isSettingsKey(key) ? read() : kv.get(key, type)) } as KVNamespace };
    return (await new Browser().post("/sign-in/passkey/start")).status;
  };
  const down = () => Promise.reject(new Error("KV timed out"));
  const nothing = () => Promise.resolve(null);

  expect(await start(down)).toBe(503);
  expect(await id()).toBe(lost);

  // The first of them replaces it. No other does while the new one may still be on its way.
  expect(await start(nothing)).toBe(200);
  const made = await id();
  expect(made).not.toBe(lost);
  for (let i = 0; i < 5; i++) expect(await start(nothing)).toBe(503);
  expect(await Promise.all([start(nothing), start(nothing), start(nothing)])).toEqual([503, 503, 503]);
  later(110_000);
  expect(await start(nothing)).toBe(503);
  expect(await id()).toBe(made);
});

it("without passkeys, asking to sign in never makes a key", async () => {
  await loseSettingsKey();
  expect((await new Browser().post("/sign-in/passkey/start")).status).toBe(503);
  expect(await env.OAUTH_KV.get("settings:key:v1")).toBeNull();
});

it.each([["gone", dropSettingsKey], ["damaged", damageSettingsKey]] as const)("with the settings key %s, a value saved with it and tokens off no passkey signs in, which says why, and a setup code still lets the owner in to reset it", async (_, how) => {
  const { device } = await tokensTurnedOff();
  await saveSetting(env, "RESEND_API_KEY", "a-saved-value", owner.id);
  await loseSettingsKey(how);
  const refused = await new Browser().post("/sign-in/passkey/start");
  expect([refused.status, refused.body.code]).toEqual([503, "key_lost"]);
  expect(refused.body.error).toMatch(/\/setup with a new setup code.*Reset saved keys/);
  expect(await rows(`SELECT created_at FROM app_settings_key`)).toEqual([{ created_at: 0 }]);
  await restart({ SETUP_CODE: CODE });
  resetSettingsKeyCache();
  const made = new Authenticator(ORIGIN);
  const { browser, status, body } = await setUp(made, CODE);
  expect([status, body.keyMissing, await browser.me()]).toEqual([200, true, owner.id]);
  expect((await as(browser, "POST", "/settings/secrets/reset-key")).status).toBe(200);
  for (const key of [device, made]) expect((await new Browser().signIn(key)).status).toBe(200);
});

it("taking an account back with tokens off ends every way in and everything made with it, and a new invite starts over", async () => {
  const byToken = await toolWithToken(dana.token);
  const { browser: member, device } = await memberWithPasskey(dana);
  const byPasskey = await connectedTool(device);
  const key = (await as(member, "POST", "/script-keys", { name: "Hers", scopes: ["read"], locker: "personal", expiresInDays: 30 })).body.key;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('backup', 'x', 'h', '["t"]', ?, 1)`).bind(dana.id),
    env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 's', ?, 1)`).bind(dana.id),
  ]);
  const { browser } = await tokensTurnedOff();
  const works = async () => [await member.me(), await mcp(byToken.access_token), await mcp(byPasskey), (await api("GET", "/list", key)).status];
  expect(await works()).toEqual([dana.id, 200, 200, 200]);
  expect((await as(browser, "POST", "/team/members/token", { id: dana.id })).status).toBe(200);
  expect(await works()).toEqual([401, 401, 401, 401]);
  expect((await new Browser().signIn(device)).status).toBe(401);
  expect([await rows(`SELECT 1 FROM user_identities`), await rows(`SELECT 1 FROM export_tokens WHERE created_by = ? AND revoked_at IS NULL`, dana.id)]).toEqual([[], []]);
  const again = new Browser();
  expect((await again.enrol(new Authenticator(ORIGIN), { invite: inviteOf((await as(browser, "POST", "/team/members/invite", { id: dana.id })).body.link) })).status).toBe(201);
  expect([await again.me(), await member.me()]).toEqual([dana.id, 401]);
});

describe("the setup code", () => {
  /** Out of everything: no passkey, no link, no session, and no token counts. */
  async function lockedOut() {
    const made = await tokensTurnedOff();
    await env.DB.batch(["passkeys", "user_identities", "sessions"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    return made;
  }

  it("brings back an owner who was suspended, in the same step that saves the passkey, and only them", async () => {
    await tokensTurnedOff();
    await env.DB.prepare(`UPDATE users SET suspended = 1`).run();
    await restart({ SETUP_CODE: CODE });
    const suspended = () => rows(`SELECT id FROM users WHERE suspended = 1 ORDER BY id`);
    // A code that is refused, or a passkey that is not saved, restores nobody.
    expect((await setUp(new Authenticator(ORIGIN), `${CODE}-wrong`)).status).toBe(403);
    const browser = new Browser();
    expect((await browser.post("/setup/start", { code: CODE })).status).toBe(200);
    expect((await browser.post("/setup/finish", { code: CODE, response: {} })).status).toBeGreaterThanOrEqual(400);
    expect(await suspended()).toContainEqual({ id: owner.id });
    const done = await setUp(new Authenticator(ORIGIN));
    expect([done.status, await done.browser.me()]).toEqual([200, owner.id]);
    expect(await suspended()).toEqual((await rows(`SELECT id FROM users WHERE id <> ? ORDER BY id`, owner.id)));
    await Promise.all(pending);
    expect(await rows(`SELECT actor_id, target_user_id FROM admin_events WHERE event = 'member_unsuspended'`)).toEqual([{ actor_id: owner.id, target_user_id: owner.id }]);
  });

  it("locked out of everything: without a code nobody gets in, with one the owner does, once", async () => {
    const { device: lost } = await lockedOut();
    await env.DB.prepare(`INSERT INTO entries (id, content, tags, source, created_at, workspace_id) SELECT 'n', 'kept', '[]', 'x', 1, workspace_id FROM memberships WHERE user_id = ? LIMIT 1`).bind(owner.id).run();
    await noTokenWorks([owner.token, ada.token]);
    expect((await new Browser().signIn(lost)).status).toBe(401);
    for (const code of ["", undefined, null, 5, "undefined", CODE]) expect(await new Browser().post("/setup/start", { code })).toEqual(CODE_REFUSED);

    await restart({ SETUP_CODE: CODE });
    const before = await rows(`SELECT id, name, role, token_hash FROM users ORDER BY id`);
    const device = new Authenticator(ORIGIN);
    const { browser, status, body } = await setUp(device);
    expect([status, body]).toEqual([200, { ok: true, id: (await passkeys(owner.id))[0].id }]);
    expect(await browser.me()).toBe(owner.id);
    expect(await rows(`SELECT id, name, role, token_hash FROM users ORDER BY id`)).toEqual(before);
    expect(await rows(`SELECT content FROM entries WHERE id = 'n'`)).toEqual([{ content: "kept" }]);
    for (const path of ["/migration/status", "/sign-in/token-status", "/settings/secrets"]) expect((await as(browser, "GET", path)).status, path).toBe(200);
    await browser.go("POST", "/sign-in/out", { headers: DASHBOARD });
    expect(await browser.me()).toBe(401);
    expect((await browser.signIn(device)).status).toBe(200);
    expect(await browser.me()).toBe(owner.id);

    // Spent for good: now, after a restart, and when an older value is put back.
    expect(await new Browser().post("/setup/start", { code: CODE })).toEqual(CODE_REFUSED);
    await restart();
    expect(await new Browser().post("/setup/start", { code: CODE })).toEqual(CODE_REFUSED);
    await env.DB.batch(["passkeys", "sessions"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
    await restart({ SETUP_CODE: CODE_2 });
    expect((await setUp(new Authenticator(ORIGIN), CODE_2)).status).toBe(200);
    await restart({ SETUP_CODE: CODE });
    expect(await new Browser().post("/setup/start", { code: CODE })).toEqual(CODE_REFUSED);
  });

  it("a passkey from the old address does not work on a new one, a code does", async () => {
    const { device } = await tokensTurnedOff();
    await restart({ SETUP_CODE: CODE });
    const moved = "https://moved.example";
    expect((await new Browser(moved).signIn(device)).status).toBe(401);
    const { browser, status } = await setUp(new Authenticator(moved), CODE, {}, new Browser(moved));
    expect([status, await browser.me()]).toEqual([200, owner.id]);
  });

  it("is for whoever is the owner now, and one started under another owner is refused", async () => {
    await restart({ SETUP_CODE: CODE });
    const [browser, device] = [new Browser(), new Authenticator(ORIGIN)];
    const { body } = await browser.post("/setup/start", { code: CODE });
    await env.DB.prepare(`UPDATE users SET removed_at = 1 WHERE id = ?`).bind(owner.id).run();
    expect((await browser.post("/setup/finish", { code: CODE, response: device.create(body.options) })).status).toBe(400);
    expect([await spentCodes(), await passkeys(ada.id)]).toEqual([0, []]);
    await restart();
    const now = await setUp(device);
    expect([now.status, await now.browser.me()]).toEqual([200, ada.id]);
  });

  it("two saves at once make one passkey, and one that was cancelled or answered wrong spends nothing", async () => {
    await restart({ SETUP_CODE: CODE });
    const browser = new Browser();
    expect((await browser.post("/setup/start", { code: CODE })).status).toBe(200);
    const wrong = (await browser.post("/setup/start", { code: CODE })).body.options;
    expect((await browser.post("/setup/finish", { code: CODE, endOthers: true, response: new Authenticator(ORIGIN).create(wrong, { origin: "https://evil.example" }) })).status).toBe(400);
    expect(await spentCodes()).toBe(0);
    const started = await Promise.all([1, 2].map(async () => (await new Browser().post("/setup/start", { code: CODE })).body.options));
    const saved = await Promise.all(started.map((options) => new Browser().post("/setup/finish", { code: CODE, response: new Authenticator(ORIGIN).create(options) })));
    expect(saved.map((s) => s.status).filter((s) => s === 200)).toHaveLength(1);
    expect([(await passkeys(owner.id)).length, await spentCodes(), (await keptCodes()).length]).toEqual([1, 1, 1]);
  });

  const keptCodes = async () => (await env.OAUTH_KV.list({ prefix: "setup-code-used:" })).keys.map((k) => k.name);
  /** What turning the database back to before the setup leaves: no used code, no passkey, and KV as it is now. */
  const turnBack = () => env.DB.batch(["setup_codes_used", "passkeys", "sessions"].map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
  /** Makes the first `times` calls of this kind that name a used code fail, and counts them all. */
  function failKV(method: "get" | "put", times: number) {
    const kv = env.OAUTH_KV as any;
    const real = kv[method];
    const calls: unknown[][] = [];
    kv[method] = async (key: string, ...rest: unknown[]) => {
      if (!key.startsWith("setup-code-used:")) return real(key, ...rest);
      calls.push([key, ...rest]);
      if (calls.length <= times) throw new Error("KV is down");
      return real(key, ...rest);
    };
    return { calls, stop: () => { kv[method] = real; } };
  }

  it("a used code stays used when the database is turned back, and a new one works", async () => {
    await restart({ SETUP_CODE: CODE });
    const put = failKV("put", 0);
    expect((await setUp(new Authenticator(ORIGIN))).status).toBe(200);
    // Its hash and never the code, and no end date.
    expect(put.calls).toEqual([[`setup-code-used:${await sha256(CODE)}`, expect.stringMatching(/^\d+$/)]]);
    // Signing out every AI tool cleans up in the same place.
    expect((await api("POST", "/oauth/revoke-all", owner.token)).status).toBe(200);
    await turnBack();
    await restart();
    expect(await spentCodes()).toBe(0);
    expect(await new Browser().post("/setup/start", { code: CODE })).toEqual(CODE_REFUSED);
    // Nor for a setup that had begun before.
    expect(await new Browser().post("/setup/finish", { code: CODE, response: {} })).toEqual(CODE_REFUSED);
    await restart({ SETUP_CODE: CODE_2 });
    expect((await setUp(new Authenticator(ORIGIN), CODE_2)).status).toBe(200);
  });

  it("lets nobody in while it cannot be read whether the code was used, and spends nothing", async () => {
    await restart({ SETUP_CODE: CODE });
    const [browser, device] = [new Browser(), new Authenticator(ORIGIN)];
    const notNow = { status: 503, body: { ok: false, error: expect.stringMatching(/Nothing was used up. Try again/) } };
    let down = failKV("get", Infinity);
    expect(await browser.post("/setup/start", { code: CODE })).toEqual(notNow);
    // A wrong code hears what it always hears, and asks for nothing.
    expect(await browser.post("/setup/start", { code: `${CODE}-wrong` })).toEqual(CODE_REFUSED);
    expect(down.calls).toHaveLength(1);
    down.stop();
    const { options } = (await browser.post("/setup/start", { code: CODE })).body;
    down = failKV("get", Infinity);
    const response = device.create(options);
    expect(await browser.post("/setup/finish", { code: CODE, response })).toEqual(notNow);
    expect([await passkeys(owner.id), await spentCodes(), await keptCodes()]).toEqual([[], 0, []]);
    down.stop();
    expect((await browser.post("/setup/finish", { code: CODE, response })).status).toBe(200);
  });

  it.each([["once: tries again", 1, 2, undefined], ["twice: says to delete the secret", 2, 2, true]])("the used code cannot be written down outside the database %s", async (_, times, tries, deleteCode) => {
    await restart({ SETUP_CODE: CODE });
    const put = failKV("put", times);
    const { browser, status, body } = await setUp(new Authenticator(ORIGIN));
    expect([status, body.deleteCode, put.calls.length, await browser.me()]).toEqual([200, deleteCode, tries, owner.id]);
    expect(await keptCodes()).toHaveLength(deleteCode ? 0 : 1);
    // The database refuses it either way.
    expect(await new Browser().post("/setup/start", { code: CODE })).toEqual(CODE_REFUSED);
  });

  it("writes down a code used before this version when the owner looks at the sign-in settings", async () => {
    await restart({ SETUP_CODE: CODE });
    const { browser } = await setUp(new Authenticator(ORIGIN));
    const [key] = await keptCodes();
    await env.OAUTH_KV.delete(key);
    const unused = async () => (await as(browser, "GET", "/sign-in/token-status")).body.setupCodeUnused;
    expect([await unused(), await keptCodes()]).toEqual([false, [key]]);
    // Once is enough, and with the database turned back it still counts as used.
    const put = failKV("put", 0);
    await env.DB.prepare(`DELETE FROM setup_codes_used`).run();
    expect([await unused(), put.calls]).toEqual([false, []]);
    // A code nobody used is not written down.
    env = { ...env, SETUP_CODE: CODE_2 } as Env;
    expect([await unused(), await keptCodes()]).toEqual([true, [key]]);
  });

  it("says in the sign-in settings that AUTH_TOKEN can be guessed, to the owner only, and never how long it is", async () => {
    await restart({ SETUP_CODE: CODE });
    const { browser } = await setUp(new Authenticator(ORIGIN));
    const status = async (AUTH_TOKEN: string | undefined) => { env = { ...env, AUTH_TOKEN } as Env; return (await as(browser, "GET", "/sign-in/token-status")).body; };
    const said: string[] = [];
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...args) => { said.push(args.join(" ")); });
    await env.DB.prepare(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TOKEN_SIGN_IN'`).run();
    const [five, most] = [await status("a1b2c"), await status("s".repeat(31))];
    expect(five.tokenShort).toBe(true);
    expect(most).toEqual(five);
    expect(JSON.stringify(five)).not.toContain("a1b2c");
    expect(said.join()).not.toMatch(/a1b2c|s{31}/);
    for (const fine of ["s".repeat(32), undefined]) expect((await status(fine)).tokenShort).toBe(false);
    await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_SIGN_IN', 'off', '', 0) ON CONFLICT (name) DO UPDATE SET value = 'off'`).run();
    expect((await status("a1b2c")).tokenShort).toBe(false);
    vi.restoreAllMocks();
  });

  it("says in the sign-in settings when a used code is still not written down outside the database", async () => {
    await restart({ SETUP_CODE: CODE });
    const { browser } = await setUp(new Authenticator(ORIGIN));
    await env.OAUTH_KV.delete((await keptCodes())[0]);
    const notKept = async () => (await as(browser, "GET", "/sign-in/token-status")).body.setupCodeNotKept;
    const put = failKV("put", Infinity);
    expect([await notKept(), await keptCodes()]).toEqual([true, []]);
    put.stop();
    expect([await notKept(), (await keptCodes()).length]).toEqual([false, 1]);
  });

  describe("codes used before this version", () => {
    const kept = [CODE, CODE_2].map(async (code) => `setup-code-used:${await sha256(code)}`);
    /** Any request at all, and what it leaves for afterwards. */
    const visit = async () => { expect((await new Browser().go("GET", "/setup")).status).toBe(200); await Promise.all(pending); };
    beforeEach(async () => {
      resetSpentCodesKept();
      await restart({ SETUP_CODE: CODE });
      await env.DB.batch(await Promise.all([CODE, CODE_2].map(async (code) => env.DB.prepare(`INSERT INTO setup_codes_used (hash, used_at, user_id) VALUES (?, 1, ?)`).bind(await sha256(code), owner.id))));
    });

    it("are written down once by the first request, and stay used when the database is turned back", async () => {
      await visit();
      expect((await keptCodes()).sort()).toEqual((await Promise.all(kept)).sort());
      const put = failKV("put", 0);
      resetSpentCodesKept(); // as in another isolate
      await visit();
      expect(put.calls).toEqual([]);
      await turnBack();
      await restart();
      expect(await new Browser().post("/setup/start", { code: CODE })).toEqual(CODE_REFUSED);
    });

    it("are tried again until it worked, and no request fails or says anything about them", async () => {
      const put = failKV("put", Infinity);
      await visit();
      expect(await keptCodes()).toEqual([]);
      put.stop();
      await visit(); // not at once again
      expect(await keptCodes()).toEqual([]);
      later(10 * 60_000);
      await visit();
      expect(await keptCodes()).toHaveLength(2);
    });

    it("keep no request waiting", async () => {
      const kv = env.OAUTH_KV as any;
      const get = kv.get;
      kv.get = (key: string, ...rest: unknown[]) => (key.startsWith("migration:setup-codes") ? new Promise(() => {}) : get(key, ...rest));
      expect((await new Browser().go("GET", "/setup")).status).toBe(200);
      kv.get = get;
      pending = [];
    });
  });

  it.each([["unset", undefined], ["empty", ""], ["too short", "x".repeat(31)], ["the same as AUTH_TOKEN", "a".repeat(40)]])("%s: never works", async (what, value) => {
    await restart({ SETUP_CODE: value, ...(what.startsWith("the same") && { AUTH_TOKEN: value }) });
    for (const code of [value, "", undefined]) expect(await new Browser().post("/setup/start", { code })).toEqual(CODE_REFUSED);
    expect(await rows(`SELECT * FROM sign_in_attempts`)).toEqual([]);
  });

  it("is no token anywhere, and is in no answer, address, log or audit event", async () => {
    await restart({ SETUP_CODE: CODE });
    expect((await api("GET", "/team/me", CODE)).status).toBe(401);
    expect(await mcp(CODE)).toBe(401);
    expect((await paste(CODE)).res.status).toBe(401);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { token: CODE })).status).toBe(401);
    expect((await new Browser().enrol(new Authenticator(ORIGIN), { invite: CODE })).status).toBe(403);
    const page = await new Browser().go("GET", "/setup");
    const html = await page.text();
    expect([page.status, page.headers.get("Referrer-Policy"), page.headers.get("X-Frame-Options")]).toEqual([200, expect.any(String), "DENY"]);
    const done = await setUp(new Authenticator(ORIGIN));
    const logged = JSON.stringify([console.log, console.warn, console.error].map((f) => vi.mocked(f).mock.calls));
    await Promise.all(pending);
    for (const text of [html, JSON.stringify(done.body), logged, JSON.stringify(await rows(`SELECT * FROM admin_events`)), JSON.stringify(await rows(`SELECT * FROM setup_codes_used`))]) expect(text).not.toContain(CODE);
    expect(await adminEvents()).toEqual(expect.arrayContaining(["setup_code_used", "passkey_added"]));
    // The page does not tell a stranger whether a code is set.
    const pages = await Promise.all([CODE_2, undefined].map(async (code) => { env = { ...env, SETUP_CODE: code } as Env; return (await new Browser().go("GET", "/setup")).text(); }));
    expect(pages[0]).toBe(pages[1]);
  });

  it("not from another site", async () => {
    await restart({ SETUP_CODE: CODE });
    for (const headers of [{ "Content-Type": "application/json" }, { ...DASHBOARD, Origin: "https://evil.example" }]) {
      for (const path of ["/setup/start", "/setup/finish"]) expect((await new Browser().go("POST", path, { headers, body: JSON.stringify({ code: CODE }) })).status).toBe(403);
    }
  });

  it("single sign-on required without a provider: the sign-in screens say that, and the ones of a new install do not", async () => {
    await tokensTurnedOff();
    const screens = async () => {
      const options = await new Browser().go("GET", "/sign-in/options");
      const { query } = await tool();
      return [options.status, await options.json(), await (await new Browser().go("GET", `/oauth/authorize?${query}`)).text()] as const;
    };
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    const [status, options, page] = await screens();
    expect([status, options]).toEqual([200, { tokens: false, version: FULL_VERSION, requireSso: true }]);
    expect(page).toContain("requires single sign-on, but it is not set up here");
    expect(page).not.toContain("Nobody can sign in on this address yet");

    await env.OAUTH_KV.delete("config:REQUIRE_SSO");
    await env.DB.prepare(`DELETE FROM passkeys`).run();
    const [, fresh, freshPage] = await screens();
    expect(fresh).toEqual({ tokens: false, version: FULL_VERSION });
    expect(freshPage).toContain("Nobody can sign in on this address yet");
  });

  it.each([["on, with the provider gone", "on"], ["nonsense", "maybe"]])("REQUIRE_SSO %s: it is turned off, and the passkey works", async (_, value) => {
    await lockedOut();
    await env.OAUTH_KV.put("config:REQUIRE_SSO", value);
    await restart({ SETUP_CODE: CODE });
    const { browser, status } = await setUp(new Authenticator(ORIGIN));
    expect([status, await browser.me(), await env.OAUTH_KV.get("config:REQUIRE_SSO")]).toEqual([200, owner.id, null]);
    expect(await adminEvents()).toEqual(expect.arrayContaining(["setup_code_sso_off", "setup_code_used"]));
  });

  it("a save that fails puts REQUIRE_SSO back on, unless the code was spent after all", async () => {
    await lockedOut();
    const sso = () => env.OAUTH_KV.get("config:REQUIRE_SSO");
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    await restart({ SETUP_CODE: CODE });
    const batch = env.DB.batch;
    const saving = (after: boolean) => {
      let tries = after ? 1 : 2; // it is tried once more without the lines in the activity log
      env.DB.batch = (async (statements: any[]) => {
        if (after) await batch.call(env.DB, statements);
        if (!--tries) env.DB.batch = batch;
        throw new Error("the connection to D1 was lost");
      }) as any;
    };
    const attempt = async (after: boolean) => {
      const browser = new Browser();
      const device = new Authenticator(ORIGIN);
      const { options } = (await browser.post("/setup/start", { code: CODE })).body;
      saving(after);
      await browser.post("/setup/finish", { code: CODE, response: device.create(options) }).catch(() => {});
      env.DB.batch = batch;
      return device;
    };
    await attempt(false);
    expect([await sso(), await spentCodes(), (await adminEvents()).includes("setup_code_sso_off")]).toEqual(["on", 0, false]);
    // Saved, but the answer never came: with single sign-on back on, nothing would let the owner in.
    const device = await attempt(true);
    expect([await sso(), await spentCodes(), (await adminEvents()).includes("setup_code_sso_off")]).toEqual([null, 1, true]);
    expect((await new Browser().signIn(device)).status).toBe(200);
  });

  it("a save that fails once is tried again, and what it turned off is in the activity log all the same", async () => {
    await lockedOut();
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    await restart({ SETUP_CODE: CODE });
    const browser = new Browser(), batch = env.DB.batch;
    const { options } = (await browser.post("/setup/start", { code: CODE })).body;
    env.DB.batch = (async () => { env.DB.batch = batch; throw new Error("the connection to D1 was lost"); }) as any;
    expect((await browser.post("/setup/finish", { code: CODE, response: new Authenticator(ORIGIN).create(options) })).status).toBe(200);
    expect([await env.OAUTH_KV.get("config:REQUIRE_SSO"), await spentCodes(), (await adminEvents()).filter((e: string) => e === "setup_code_sso_off").length]).toEqual([null, 1, 1]);
  });

  it("another setup that saves while REQUIRE_SSO is being put back leaves it off", async () => {
    await lockedOut();
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    await restart({ SETUP_CODE: CODE });
    const [batch, put] = [env.DB.batch, env.OAUTH_KV.put];
    const failing = new Browser();
    const { options } = (await failing.post("/setup/start", { code: CODE })).body;
    const device = new Authenticator(ORIGIN);
    let tries = 2;
    env.DB.batch = (async () => { if (!--tries) env.DB.batch = batch; throw new Error("the connection to D1 was lost"); }) as any;
    let status = 0;
    (env.OAUTH_KV as any).put = async (...args: unknown[]) => {
      env.OAUTH_KV.put = put;
      status = (await setUp(device)).status;
      return (put as any).apply(env.OAUTH_KV, args);
    };
    await failing.post("/setup/finish", { code: CODE, response: new Authenticator(ORIGIN).create(options) }).catch(() => {});
    expect([status, await env.OAUTH_KV.get("config:REQUIRE_SSO"), (await new Browser().signIn(device)).status]).toEqual([200, null, 200]);
  });

  it("KV that cannot be read or written: nothing is spent, and it works afterwards", async () => {
    await lockedOut();
    await env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    await restart({ SETUP_CODE: CODE, ...OIDC_ENV } as Partial<Env>);
    const get = env.OAUTH_KV.get;
    (env.OAUTH_KV as any).get = async (key: string, ...rest: unknown[]) => { if (key === "config:REQUIRE_SSO") throw new Error("KV is down"); return (get as any)(key, ...rest); };
    expect((await new Browser().post("/setup/start", { code: CODE })).status).toBe(503);
    (env.OAUTH_KV as any).get = get;
    const del = vi.spyOn(env.OAUTH_KV, "delete").mockRejectedValue(new Error("KV is down"));
    expect((await setUp(new Authenticator(ORIGIN))).status).toBe(503);
    del.mockRestore();
    expect([await spentCodes(), (await passkeys(owner.id)).length]).toEqual([0, 0]);
    const { browser, status } = await setUp(new Authenticator(ORIGIN));
    expect([status, await browser.me()]).toEqual([200, owner.id]);
  });

  it("ten passkeys: says why, and replaces them when asked to", async () => {
    const { browser } = await ownerWithPasskey();
    for (let i = 1; i < 10; i++) expect((await browser.enrol(new Authenticator(ORIGIN))).status).toBe(201);
    await restart({ SETUP_CODE: CODE });
    const refused = await setUp(new Authenticator(ORIGIN));
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("10 passkeys")]);
    expect([(await passkeys(owner.id)).length, await spentCodes()]).toEqual([10, 0]);
    const done = await setUp(new Authenticator(ORIGIN), CODE, { endOthers: true });
    expect([done.status, await done.browser.me(), (await passkeys(owner.id)).length]).toEqual([200, owner.id, 1]);
  });

  it.each(["https://idp.example", "google"])("ends everything else of the owner's when asked, exactly that, and nothing when not (a link at %s)", async (issuer) => {
    const [approved, danas] = [await toolWithToken(owner.token), await toolWithToken(dana.token)];
    const { browser: old, device } = await ownerWithPasskey();
    const { browser: member } = await memberWithPasskey(dana);
    const withPasskey = await connectedTool(device);
    const make = (b: Browser, name: string) => as(b, "POST", "/script-keys", { name, scopes: ["read"], locker: "personal", expiresInDays: 30 });
    const [key, hers] = [(await make(old, "Mine")).body.key, (await make(member, "Hers")).body.key];
    await env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 's', ?, 1)`).bind(issuer, owner.id).run();
    await as(old, "POST", "/team/members/invite", { id: ada.id });
    const works = async () => [await old.me(), await mcp(approved.access_token), await mcp(withPasskey), (await api("GET", "/list", key)).status,
      (await rows(`SELECT 1 FROM user_identities`)).length, (await rows(`SELECT 1 FROM sign_in_invites WHERE used_at IS NULL`)).length];
    const all = [owner.id, 200, 200, 200, 1, 1];
    expect(await works()).toEqual(all);

    await restart({ SETUP_CODE: CODE });
    expect((await setUp(new Authenticator(ORIGIN))).status).toBe(200);
    expect(await works()).toEqual(all);

    await restart({ SETUP_CODE: CODE_2 });
    const fresh = new Authenticator(ORIGIN);
    const { browser, status } = await setUp(fresh, CODE_2, { endOthers: true });
    expect(status).toBe(200);
    expect(await works()).toEqual([401, 401, 401, 401, 0, 0]);
    expect([await browser.me(), (await passkeys(owner.id)).length, (await new Browser().signIn(fresh)).status]).toEqual([owner.id, 1, 200]);
    expect([await member.me(), await mcp(danas.access_token), (await api("GET", "/list", hers)).status]).toEqual([dana.id, 200, 200]);
  });

  it("an AI tool being approved with the old token while everything else is ended does not stay connected", async () => {
    await ownerWithPasskey();
    await restart({ SETUP_CODE: CODE });
    vi.useRealTimers(); // the database has a clock of its own, which restart() does not move
    const aMoment = () => new Promise((done) => setTimeout(done, 5));
    const batch = env.DB.batch;
    let late: { access_token: string } | undefined;
    // Approved after the setup request began and before it saves, and its connection is not cleaned up either.
    env.DB.batch = (async (statements: any[]) => {
      if (statements.length < 8) return batch.call(env.DB, statements);
      env.DB.batch = batch;
      await aMoment();
      late = await toolWithToken(owner.token);
      expect(await mcp(late.access_token)).toBe(200);
      vi.spyOn(env.OAUTH_KV, "delete").mockRejectedValue(new Error("KV is down"));
      await aMoment();
      return batch.call(env.DB, statements);
    }) as any;
    await setUp(new Authenticator(ORIGIN), CODE, { endOthers: true });
    vi.restoreAllMocks();
    expect(late).toBeDefined();
    expect(await mcp(late!.access_token)).toBe(401);
  });

  /** Everything somebody with the owner's token can make to stay in, and whether each still opens something. */
  async function intruder() {
    const { browser, device } = await ownerWithPasskey();
    const [byToken, byPasskey] = [await toolWithToken(owner.token), await connectedTool(device)];
    const key = (await as(browser, "POST", "/script-keys", { name: "Theirs", scopes: ["read"], locker: "personal", expiresInDays: 30 })).body.key;
    await env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 'theirs', ?, 1)`).bind(owner.id).run();
    const stillIn = async () => ({
      session: await browser.me() === owner.id, passkey: (await new Browser().signIn(device)).status === 200, key: (await api("GET", "/list", key)).status === 200,
      link: (await rows(`SELECT 1 FROM user_identities`)).length === 1, toolByPasskey: await mcp(byPasskey) === 200, toolByToken: await mcp(byToken.access_token) === 200,
    });
    return { browser, byToken, stillIn };
  }
  const IN = { session: true, passkey: true, key: true, link: true, toolByPasskey: true, toolByToken: true };
  const OUT = { session: false, passkey: false, key: false, link: false, toolByPasskey: false, toolByToken: false };

  it("a stolen AUTH_TOKEN, and tokens turned off by the thief: changing it ends nothing, the code ends all of it", async () => {
    const stolen = owner.token;
    const { browser: thief, byToken, stillIn } = await intruder();
    expect((await setTokens(thief, "off")).status).toBe(200);
    const status = async (b: Browser) => (await as(b, "GET", "/sign-in/token-status")).body.secretChangedWhileOff;
    expect(await status(thief)).toBe(false);
    await restart({ AUTH_TOKEN: "changed-after-the-theft" });
    expect(await stillIn()).toEqual(IN);
    expect(await status(thief)).toBe(true);

    await restart({ SETUP_CODE: CODE });
    // Disconnecting fails, and the tool still has its connection to refresh: that must open nothing.
    const del = vi.spyOn(env.OAUTH_KV, "delete").mockImplementation(async (key) => { if (String(key).startsWith("grant:") || String(key).startsWith("token:")) throw new Error("KV is down"); });
    const { browser, status: saved } = await setUp(new Authenticator(ORIGIN), CODE, { endOthers: true });
    del.mockRestore();
    expect([saved, await browser.me()]).toEqual([200, owner.id]);
    expect(await stillIn()).toEqual(OUT);
    const refreshed = await byToken.refresh();
    expect(refreshed.access_token).toBeTruthy();
    expect(await mcp(refreshed.access_token)).toBe(401);
    expect(await status(browser)).toBe(false);

    // Neither value so far can come back. A new one can, and the stolen one stays dead beside it.
    expect((await setTokens(browser, "on")).status).toBe(409);
    await restart({ AUTH_TOKEN: "never-used-here-before" });
    expect((await setTokens(browser, "on")).status).toBe(200);
    for (const old of [stolen, "changed-after-the-theft"]) expect((await api("GET", "/team/me", old)).status).toBe(401);
    expect((await api("GET", "/team/me", "never-used-here-before")).body.profile.userId).toBe(owner.id);
    expect([await browser.me(), await stillIn()]).toEqual([owner.id, OUT]);
  });

  it("with tokens on, ending everything else ends the AUTH_TOKEN in use too, and a restart does not bring it back", async () => {
    const stored = (await api("POST", "/team/members/token", owner.token, { id: owner.id })).body.token;
    const { stillIn } = await intruder();
    await restart({ SETUP_CODE: CODE });
    const device = new Authenticator(ORIGIN);
    const { browser } = await setUp(device, CODE, { endOthers: true });
    for (let i = 0; i < 2; i++) {
      for (const token of [owner.token, stored]) {
        expect((await api("GET", "/team/me", token)).status).toBe(401);
        expect(await mcp(token)).toBe(401);
        expect((await paste(token)).res.status).toBe(401);
      }
      expect([await browser.me(), await stillIn()]).toEqual([owner.id, OUT]);
      expect((await api("GET", "/team/me", dana.token)).status).toBe(200);
      await restart();
    }
    // So it is no way in either: the new passkey is the last one, and stays although tokens are on.
    expect(await browser.post("/sign-in/passkey/remove", { id: (await passkeys(owner.id))[0].id })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    // The new value the page asks for opens the account and ends nothing: there is nothing left of before to end.
    await restart({ AUTH_TOKEN: "never-used-here-before" });
    expect((await api("GET", "/team/me", "never-used-here-before")).body.profile.userId).toBe(owner.id);
    expect([await browser.me(), (await new Browser().signIn(device)).status, await stillIn()]).toEqual([owner.id, 200, OUT]);
    // The one after that is a change like any other, and does.
    await restart({ AUTH_TOKEN: "changed-once-more" });
    expect([await browser.me(), await passkeys(owner.id)]).toEqual([401, []]);
    expect((await api("GET", "/team/me", "changed-once-more")).body.profile.userId).toBe(owner.id);
  });

  it("a save that fails leaves the AUTH_TOKEN as it was", async () => {
    await restart({ SETUP_CODE: CODE });
    const stored = () => rows(`SELECT token_hash FROM users WHERE id = ?`, owner.id);
    const before = await stored();
    const browser = new Browser();
    const { options } = (await browser.post("/setup/start", { code: CODE })).body;
    const taken = new Authenticator(ORIGIN);
    await memberWithPasskey(dana);
    await env.DB.prepare(`UPDATE passkeys SET credential_id = ?`).bind(taken.id).run();
    expect((await browser.post("/setup/finish", { code: CODE, endOthers: true, response: taken.create(options) })).status).toBe(409);
    expect((await api("GET", "/team/me", owner.token)).status).toBe(200);
    expect(await stored()).toEqual(before);
    expect([await spentCodes(), (await rows(`SELECT 1 FROM owner_secrets`)).length]).toEqual([0, 1]);
  });
});

describe("what a new install starts with", () => {
  const NEW_TOKEN = "a-first-auth-token";
  it.each([
    ["a setup code", { SETUP_CODE: CODE, AUTH_TOKEN: undefined }, false], ["both", { SETUP_CODE: CODE, AUTH_TOKEN: NEW_TOKEN }, false],
    ["neither", { SETUP_CODE: undefined, AUTH_TOKEN: undefined }, false], ["only AUTH_TOKEN", { SETUP_CODE: undefined, AUTH_TOKEN: NEW_TOKEN }, true],
    ["AUTH_TOKEN and a code that is too short", { SETUP_CODE: "short", AUTH_TOKEN: NEW_TOKEN }, true],
  ])("%s", async (_, secrets, tokens) => {
    sqlite.close();
    sqlite = makeSqliteD1();
    // Not restart(), which makes the owner: here this is the very first request of all.
    resetDatabaseInit();
    env = { ...env, ...secrets, DB: Object.create(sqlite.db as object) } as Env;
    const options = await new Browser().go("GET", "/sign-in/options");
    const id = (await ensureTenantBootstrap(env)).ownerUserId;
    expect((await api("GET", "/team/me", NEW_TOKEN)).status).toBe(tokens ? 200 : 401);
    if (tokens) return expect(options.status).toBe(404);
    expect(await options.json()).toEqual({ tokens: false, version: FULL_VERSION });
    const { query } = await tool();
    expect(await (await new Browser().go("GET", `/oauth/authorize?${query}`)).text()).toContain('href="/setup"');
    const done = await setUp(new Authenticator(ORIGIN));
    if (!secrets.SETUP_CODE) return expect(done.status).toBe(403);
    expect([done.status, await done.browser.me()]).toEqual([200, id]);
    // Tokens can be offered only where somebody knows one.
    expect((await as(done.browser, "GET", "/sign-in/token-status")).body).toMatchObject({ tokenSignIn: "off", canTurnOn: !!secrets.AUTH_TOKEN });
    expect((await setTokens(done.browser, "on")).status).toBe(secrets.AUTH_TOKEN ? 200 : 409);
  });
});

it.each([["alone", undefined], ["next to a setup code", CODE]])("an install from before the switch keeps its tokens: %s", async (_, code) => {
  // As the version before left it: an owner made from AUTH_TOKEN, and neither table.
  for (const table of ["sign_in_state", "setup_codes_used"]) await env.DB.prepare(`DROP TABLE ${table}`).run();
  // Not restart(), which gets the tables and the owner ready first: here this is the very first request.
  later(60_000);
  resetDatabaseInit();
  env = { ...env, SETUP_CODE: code, DB: Object.create(sqlite.db as object) } as Env;
  expect((await new Browser().go("GET", "/sign-in/options")).status).toBe(404);
  expect(await tokenSetting()).toEqual([]);
  for (const person of [owner, dana]) expect(await api("GET", "/team/me", person.token)).toMatchObject({ status: 200, body: { profile: { userId: person.id } } });
  expect((await toolWithToken(owner.token)).access_token).toBeTruthy();
});

describe("a person's connected AI apps", () => {
  const list = async (browser: Browser, headers: Record<string, string> = {}) => {
    const apps: any[] = [];
    let after = "";
    for (;;) {
      const res = await browser.go("GET", `/sign-in/apps?after=${encodeURIComponent(after)}`, { headers: { "X-SB-Session": "1", ...headers } });
      const body = (await res.json()) as any;
      if (res.status !== 200) return { status: res.status, code: body.code, apps };
      apps.push(...body.apps);
      if (!body.next) return { status: 200, apps };
      after = body.next;
    }
  };
  const end = (browser: Browser, id: unknown, token?: string) => browser.post("/sign-in/apps/disconnect", { id }, token);
  const ask = (body: Record<string, string>) => worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body),
  }), env, ctx).then(async (res) => ({ status: res.status, body: (await res.json()) as any }));
  /** Finishes connecting from the address the app was sent to. */
  const redeem = async (client_id: string, res: Response) => {
    expect(res.status).toBe(302);
    const { body } = await ask({ client_id, grant_type: "authorization_code", code: new URL(res.headers.get("Location")!).searchParams.get("code")!, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER });
    return { client_id, access: body.access_token as string, refresh: body.refresh_token as string, id: body.access_token.split(":")[1] as string };
  };
  const byPasskey = async (device: Authenticator, from?: Awaited<ReturnType<typeof tool>>) => {
    const { client_id, browser, html } = await askedToConnect(device, undefined, from);
    return redeem(client_id, await agree(browser, html));
  };
  const byToken = async (token: string) => {
    const { client_id, query } = await tool();
    const form = new FormData();
    form.set("password", token);
    return redeem(client_id, await worker.fetch(new Request(`${ORIGIN}/oauth/authorize?${query}`, { method: "POST", body: form }), env, ctx));
  };
  const refresh = (app: { client_id: string; refresh: string }) => ask({ client_id: app.client_id, grant_type: "refresh_token", refresh_token: app.refresh });

  it("lists each with its name, where it leads, and how it was approved", async () => {
    const { browser, device } = await ownerWithPasskey();
    const [one, two] = [await byPasskey(device), await byToken(owner.token)];
    const { apps } = await list(browser);
    expect(apps.map(({ connectedAt, ...app }) => { expect(Date.now() - connectedAt).toBeLessThan(60_000); return app; })).toEqual([
      { id: one.id, name: "Tool", site: "tool.example", approvedWith: "passkey", passkey: "Passkey" },
      { id: two.id, name: "Tool", site: "tool.example", approvedWith: "setup_password" },
    ]);
  });

  it("stops one at once, its refresh token too, and leaves the others and the passkey", async () => {
    const { browser, device } = await memberWithPasskey();
    const [gone, kept, withToken] = [await byPasskey(device), await byPasskey(device), await byToken(dana.token)];
    expect([await mcp(gone.access), await mcp(kept.access), await mcp(withToken.access)]).toEqual([200, 200, 200]);
    expect(await end(browser, gone.id)).toEqual({ status: 200, body: { ok: true } });
    expect(await mcp(gone.access)).toBe(401);
    expect(await refresh(gone)).toMatchObject({ status: 400, body: { error: "invalid_grant" } });
    expect([await mcp(kept.access), await mcp(withToken.access), (await refresh(kept)).status]).toEqual([200, 200, 200]);
    expect((await list(browser)).apps.map((a) => a.id).sort()).toEqual([kept.id, withToken.id].sort());
    expect(await passkeys(dana.id)).toHaveLength(1);
    await Promise.all(pending);
    expect(await rows(`SELECT actor_id, target_user_id, payload FROM admin_events WHERE event = 'app_disconnected'`)).toEqual([{ actor_id: dana.id, target_user_id: dana.id, payload: '{"name":"Tool"}' }]);
  });

  it.each(["passkey", "AUTH_TOKEN"])("is not undone by a refresh that was under way (%s)", async (how) => {
    const { browser, device } = await ownerWithPasskey();
    const app = how === "passkey" ? await byPasskey(device) : await byToken(owner.token);
    const kv = env.OAUTH_KV as any;
    const put = kv.put;
    kv.put = async (key: string, ...rest: unknown[]) => {
      if (key.startsWith("grant:")) { kv.put = put; expect((await end(browser, app.id)).status).toBe(200); }
      return put(key, ...rest);
    };
    const raced = await refresh(app);
    expect(raced.status).toBe(200); // it wrote the connection back
    expect((await kv.list({ prefix: "grant:" })).keys).toHaveLength(1);
    expect((await list(browser)).apps).toEqual([]);

    // Written "bearer" too, which the library takes and our own reading of the header does not.
    for (const scheme of ["bearer", "Bearer"]) {
      const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { Authorization: `${scheme} ${raced.body.access_token}` }, body: "{}" }), env, ctx);
      expect([scheme, res.status, res.headers.get("WWW-Authenticate")?.includes("invalid_token")]).toEqual([scheme, 401, true]);
    }
    // And the refusal took it away again, so the app cannot go on refreshing.
    expect((await kv.list({ prefix: "grant:" })).keys).toHaveLength(0);
    expect((await refresh({ client_id: app.client_id, refresh: raced.body.refresh_token })).status).toBe(400);
  });

  it.each([["was deleted", false], ["could not be deleted", true]])("approved again after a refusal, the same app works at once and goes on working (its old connection %s)", async (_, stays) => {
    const { browser, device } = await memberWithPasskey();
    const registered = await tool();
    const old = await byPasskey(device, registered);
    const passkeysAre = (value: string) => env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('PASSKEY_SIGN_IN', ?1, '', 1) ON CONFLICT (name) DO UPDATE SET value = ?1`).bind(value).run();
    await passkeysAre("off");
    const kv = env.OAUTH_KV as any, remove = kv.delete;
    if (stays) kv.delete = async () => { throw new Error("KV is down"); };
    expect(await mcp(old.access)).toBe(401);
    kv.delete = remove;
    expect((await kv.list({ prefix: "grant:" })).keys).toHaveLength(stays ? 1 : 0);
    await passkeysAre("on");

    const again = await byPasskey(device, registered);
    expect([again.client_id, again.id === old.id]).toEqual([old.client_id, false]);
    expect(await mcp(again.access)).toBe(200);
    // The old one asks once more, which must not end the new one.
    expect([await mcp(old.access), (await refresh(old)).status]).toEqual([401, 400]);
    const renewed = await refresh(again);
    expect([renewed.status, await mcp(renewed.body.access_token), await mcp(again.access)]).toEqual([200, 200, 200]);
    expect((await list(browser)).apps.map((a) => a.id)).toEqual([again.id]);
  });

  it.each([["with its way to sign in off too: ended, and it stays ended", true], ["by the rule alone: kept", false]])("an app the owner blocked asks, %s", async (_, off) => {
    const { device } = await memberWithPasskey();
    const registered = await tool();
    const app = await byPasskey(device, registered);
    const passkeysAre = (value: string) => env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('PASSKEY_SIGN_IN', ?1, '', 1) ON CONFLICT (name) DO UPDATE SET value = ?1`).bind(value).run();
    const rule = async (value: string) => expect((await api("PUT", "/app-rules", owner.token, { app: "tool.example", rule: value })).status).toBe(200);
    await rule("blocked");
    if (off) await passkeysAre("off");
    expect(await mcp(app.access)).toBe(off ? 401 : 403);
    await passkeysAre("on");
    await rule("allowed");
    expect(await mcp(app.access)).toBe(off ? 401 : 200);
    expect(await mcp((await byPasskey(device, registered)).access)).toBe(200);
  });

  it("stays disconnected when KV cannot delete it", async () => {
    const { browser, device } = await memberWithPasskey();
    const app = await byPasskey(device);
    (env.OAUTH_KV as any).delete = async () => { throw new Error("KV is down"); };
    expect((await end(browser, app.id)).status).toBe(200);
    expect(await mcp(app.access)).toBe(401);
    expect((await list(browser)).apps).toEqual([]);
  });

  it("is deleted also when the database takes no writes, and the answer says that it could come back", async () => {
    const { browser, device } = await memberWithPasskey();
    const [app, other] = [await byPasskey(device), await byPasskey(device)];
    await env.DB.prepare(`CREATE TRIGGER full BEFORE INSERT ON sign_in_state BEGIN SELECT RAISE(ABORT, 'full'); END`).run();
    expect(await end(browser, app.id)).toEqual({ status: 200, body: { ok: true, mayReturn: true } });
    expect([await mcp(app.access), (await refresh(app)).status, await mcp(other.access)]).toEqual([401, 400, 200]);
    expect((await list(browser)).apps.map((a) => a.id)).toEqual([other.id]);
    // With neither the row nor the deletion it is still connected, so it is no success.
    (env.OAUTH_KV as any).delete = async () => { throw new Error("KV is down"); };
    expect(await end(browser, other.id).then((r) => r.status, () => 500)).toBe(500);
    expect((await list(browser)).apps.map((a) => a.id)).toEqual([other.id]);
  });

  it("works for the person with the daily write limit used up", async () => {
    const { browser, device } = await memberWithPasskey();
    const app = await byPasskey(device);
    await Promise.all(pending);
    const [prepare, batch] = [env.DB.prepare.bind(env.DB), env.DB.batch.bind(env.DB)];
    const refused: string[] = [];
    const full = (sql: string) => async () => { refused.push(sql); throw new Error("D1_ERROR: Exceeded D1's free tier daily row write limit"); };
    env.DB.prepare = ((sql: string) => {
      if (!/\b(INSERT INTO|INSERT OR|UPDATE \w+ SET|DELETE FROM|REPLACE INTO)\b/.test(sql)) return prepare(sql);
      const no = full(sql), statement: any = { full: no, run: no, all: no, first: no, bind: () => statement };
      return statement;
    }) as any;
    env.DB.batch = ((all: any[]) => all.find((s) => s.full)?.full() ?? batch(all)) as any;
    expect(await end(browser, app.id)).toEqual({ status: 200, body: { ok: true, mayReturn: true } });
    await Promise.all(pending);
    expect(refused.some((sql) => sql.includes("sign_in_state"))).toBe(true);
    expect([await mcp(app.access), (await refresh(app)).status, (await list(browser)).apps]).toEqual([401, 400, []]);
  });

  it("can be connected again", async () => {
    const { browser, device } = await memberWithPasskey();
    const { client_id, query, browser: other, html } = await askedToConnect(device);
    const first = await redeem(client_id, await agree(other, html));
    await end(browser, first.id);
    const { body } = await other.post("/sign-in/passkey/start");
    const page = await other.go("POST", `/sign-in/passkey/tool?${query}`, { body: new URLSearchParams({ response: JSON.stringify(device.get(body.options)) }) });
    const again = await redeem(client_id, await agree(other, await page.text()));
    expect([await mcp(first.access), await mcp(again.access)]).toEqual([401, 200]);
    expect((await list(browser)).apps.map((a) => a.id)).toEqual([again.id]);
  });

  it("shows and ends nobody else's, not even for the owner or an admin", async () => {
    const [o, a, d] = [await ownerWithPasskey(), await memberWithPasskey(ada), await memberWithPasskey(dana)];
    const [ownersToken, danas] = [await byToken(owner.token), await byPasskey(d.device)];
    for (const [who, id] of [[o, danas.id], [a, danas.id], [a, ownersToken.id], [d, ownersToken.id], [d, `${owner.id}:${ownersToken.id}`], [d, "../x"], [d, ""], [d, null], [d, { id: 1 }]] as const) {
      expect(await end(who.browser, id)).toEqual({ status: 404, body: { ok: false, error: "No connected app found with that ID" } });
    }
    expect([await mcp(ownersToken.access), await mcp(danas.access)]).toEqual([200, 200]);
    expect((await list(o.browser)).apps.map((x) => x.id)).toEqual([ownersToken.id]);
    expect((await list(a.browser)).apps).toEqual([]);
    expect((await list(d.browser)).apps.map((x) => x.id)).toEqual([danas.id]);
    expect(await rows(`SELECT 1 FROM sign_in_state WHERE name LIKE 'APP_DISCONNECTED%'`)).toEqual([]);
  });

  it("keeps what an earlier owner approved with AUTH_TOKEN theirs, and gives one that does not say to the owner", async () => {
    const [o, a] = [await ownerWithPasskey(), await memberWithPasskey(ada)];
    const [says, silent] = [await byToken(owner.token), await byToken(owner.token)];
    const change = async (id: string, metadata: unknown) => {
      const grant = JSON.parse((await env.OAUTH_KV.get(`grant:owner:${id}`))!);
      await env.OAUTH_KV.put(`grant:owner:${id}`, JSON.stringify({ ...grant, metadata }));
    };
    await change(says.id, { approvedBy: ada.id });
    await change(silent.id, undefined);
    expect((await list(o.browser)).apps.map((x) => x.id)).toEqual([silent.id]);
    expect((await list(a.browser)).apps.map((x) => x.id)).toEqual([says.id]);
    expect((await end(o.browser, says.id)).status).toBe(404);
    expect((await end(o.browser, silent.id)).status).toBe(200);
  });

  it("answers only a signed-in person: no token, script key, AI app or other page", async () => {
    const { browser, device } = await ownerWithPasskey();
    const app = await byPasskey(device);
    const { body: key } = await browser.post("/script-keys", { name: "k", scopes: ["read", "write", "delete", "export"], locker: "all" });
    expect(key.key).toBeTruthy();
    for (const [what, token, status] of [["AUTH_TOKEN", owner.token, 403], ["a member's token", dana.token, 403], ["a script key", key.key, 401], ["an AI app", app.access, 401], ["nobody", "", 401]] as const) {
      const stranger = new Browser();
      expect([what, (await list(stranger, token ? { Authorization: `Bearer ${token}` } : {})).status]).toEqual([what, status]);
      expect([what, (await end(stranger, app.id, token)).status]).toEqual([what, status]);
    }
    // The cookie without the dashboard's own header is what another site could send.
    for (const [method, path] of [["GET", "/sign-in/apps"], ["POST", "/sign-in/apps/disconnect"]]) {
      expect((await browser.go(method, path, method === "POST" ? { body: JSON.stringify({ id: app.id }) } : {})).status).toBe(403);
    }
    expect(await mcp(app.access)).toBe(200);
  });

  it("reads one page a request", async () => {
    const { browser, device } = await memberWithPasskey();
    const app = await byPasskey(device);
    const kv = env.OAUTH_KV as any;
    const grant = JSON.parse(await kv.get(`grant:${dana.id}:${app.id}`));
    for (let i = 0; i < 119; i++) {
      const id = `g${String(i).padStart(3, "0")}`;
      // Each its own app: the most reads a page can need.
      await kv.put(`client:c-${id}`, JSON.stringify({ clientId: `c-${id}`, clientName: `App ${id}`, redirectUris: [TOOL_REDIRECT], tokenEndpointAuthMethod: "none" }));
      await kv.put(`grant:${dana.id}:${id}`, JSON.stringify({ ...grant, id, clientId: `c-${id}` }));
    }
    // As KV pages: the shared double gives everything at once.
    kv.list = async ({ prefix, limit = 1000, cursor = "0" }: any) => {
      const names = [...Array(119).keys()].map((i) => `grant:${dana.id}:g${String(i).padStart(3, "0")}`).concat(`grant:${dana.id}:${app.id}`).filter((n) => n.startsWith(prefix));
      const to = Number(cursor) + limit;
      return { keys: names.slice(Number(cursor), to).map((name) => ({ name })), list_complete: to >= names.length, cursor: String(to) };
    };
    const get = vi.spyOn(kv, "get");
    const first = (await (await browser.go("GET", "/sign-in/apps", { headers: { "X-SB-Session": "1" } })).json()) as any;
    expect([first.apps.length, first.next]).toEqual([50, "own:50"]);
    expect(first.apps[0].name).toBe("App g000");
    expect(get.mock.calls.length).toBeGreaterThan(99);
    expect(get.mock.calls.length).toBeLessThan(110);
    expect(new Set((await list(browser)).apps.map((a) => a.id)).size).toBe(120);
  });
});

describe("refusing an AI app on the page that asks", () => {
  const refuse = (browser: Browser, html: string) =>
    browser.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm: html.match(/name="confirm" value="([^"]+)"/)![1], refuse: "1" }) });

  it("tells the app, with its state, and creates nothing", async () => {
    const { device } = await memberWithPasskey();
    const { browser, page, html } = await askedToConnect(device);
    expect([page.headers.get("X-Frame-Options"), page.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'")]).toEqual(["DENY", true]);
    // Pressing Enter takes the first button; that one is Connect, as before.
    expect([...html.matchAll(/<button type="submit"[^>]*>([^<]+)</g)].map((m) => m[1])).toEqual(["Connect", "Refuse"]);
    expect(html).toContain("If not, press Refuse.");
    const res = await refuse(browser, html);
    const to = new URL(res.headers.get("Location")!);
    expect([res.status, to.origin + to.pathname, Object.fromEntries(to.searchParams)]).toEqual([302, TOOL_REDIRECT, { error: "access_denied", state: "s", iss: ORIGIN }]);
    expect((await (env.OAUTH_KV as any).list({ prefix: "grant:" })).keys).toEqual([]);
    // Used up: Connect on the same page does nothing any more.
    expect((await agree(browser, html)).status).toBe(400);
  });

  it("needs the page's secret and this browser's cookie, as Connect does", async () => {
    const { device } = await memberWithPasskey();
    const { browser, html } = await askedToConnect(device);
    expect((await refuse(new Browser(), html)).status).toBe(400);
    expect((await browser.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ refuse: "1" }) })).status).toBe(400);
    expect((await refuse(browser, html)).status).toBe(302);
  });

  it("still works once the passkey is gone", async () => {
    await ownerWithPasskey();
    const { device } = await memberWithPasskey();
    const { browser, html } = await askedToConnect(device);
    await env.DB.prepare(`DELETE FROM passkeys WHERE user_id = ?`).bind(dana.id).run();
    expect((await refuse(browser, html)).headers.get("Location")).toContain("error=access_denied");
  });
});

describe("somebody becomes an admin", () => {
  const promote = async (id: string) => {
    await env.DB.prepare(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`).bind(owner.id).run();
    return (await ownerWithPasskey()).browser.post("/team/members/role", { id, role: "admin" });
  };
  const opens = async (token: string) => [
    (await api("GET", "/team/me", token)).status, (await api("GET", "/team/members", token)).status,
    (await api("POST", "/capture", token, { content: "A note from a script" })).status, await mcp(token),
  ];

  it.each([["when they were added", false], ["by a reset", true]])("a token another admin was shown %s opens nothing any more, and what a passkey opened goes on", async (_when, reset) => {
    const made = await api("POST", "/team/members", ada.token, { name: "Finn", email: "finn@x.test" });
    const finn = { id: made.body.member.userId as string, token: made.body.token as string };
    if (reset) finn.token = (await api("POST", "/team/members/token", ada.token, { id: finn.id })).body.token;
    const { browser, device } = await memberWithPasskey(finn);
    const [byToken, byPasskey] = [await toolWithToken(finn.token), await connectedTool(device)];
    expect([await mcp(byToken.access_token), await mcp(byPasskey)]).toEqual([200, 200]);
    const personal = (await rows(`SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = ?`, finn.id))[0].id;
    await env.DB.prepare(`INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count) VALUES ('p', ?, 'h', '{}', 1, 0, 0)`).bind(personal).run();

    expect(await promote(finn.id)).toMatchObject({ status: 200, body: { changed: true, needs_invite: false } });
    expect(await opens(finn.token)).toEqual([401, 401, 401, 401]);
    expect([await mcp(byToken.access_token), await mcp(byPasskey)]).toEqual([401, 200]);
    expect(await browser.me()).toBe(finn.id);
    expect((await browser.go("GET", "/team/members", { headers: { "X-SB-Session": "1" } })).status).toBe(200);
    expect(await rows(`SELECT id FROM push_subscriptions`)).toEqual([]);
    expect(await rows(`SELECT value FROM sign_in_state WHERE name = ?`, `TOKEN_TOOLS_CUTOFF:${finn.id}`)).toHaveLength(1);
  });

  it("says that they need an invite when nothing else signs them in, and shows the owner the ways they have", async () => {
    expect(await promote(dana.id)).toMatchObject({ status: 200, body: { needs_invite: true } });
    const { browser } = await memberWithPasskey(dana);
    expect(await browser.me()).toBe(dana.id);
    const { created_at } = (await passkeys(dana.id))[0];
    const shown = (await api("GET", "/team/members", owner.token)).body.members.find((m: any) => m.userId === dana.id);
    expect(shown).toMatchObject({ passkeys: 1, passkeysAt: [created_at], email: "dana@example.test" });
  });

  it("changes nothing about the token of anybody it refuses", async () => {
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(dana.id).run();
    const before = await rows(`SELECT token_hash FROM users ORDER BY id`);
    expect((await promote(dana.id)).body.code).toBe("person_suspended");
    expect(await rows(`SELECT token_hash FROM users ORDER BY id`)).toEqual(before);
  });
});
