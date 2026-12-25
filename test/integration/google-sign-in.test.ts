/**
 * Signing in with Google beside single sign-on, end to end: the real Worker, the real OAuth library, real SQLite, and a
 * Google shaped like its own discovery document (test/helpers/fake-oidc.ts). What both providers share is in
 * oidc-sign-in.test.ts; here is what keeps them apart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// vitest.setup.ts swaps the OAuth library for a pass-through; this file needs the real one.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import { mayDecide } from "../../src/approvals/requests";
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { createSession } from "../../src/lib/session";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { GOOGLE_ENV, isGoogle, makeFakeGoogle, makeFakeOidc, OIDC_ENV, type FakeOidc, type Person } from "../helpers/fake-oidc";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const GOOGLE = "https://accounts.google.com";
const DANA: Person = { sub: "1234567890", name: "Dana P", email: "dana@example.test" };
const TOOL_REDIRECT = "https://tool.example/callback";
const VERIFIER = "v".repeat(64);

interface Member { id: string; token: string }
let sqlite: SqliteD1;
let env: Env;
let google: FakeOidc;
let provider: FakeOidc;
let owner: Member;
let admin: Member;
let dana: Member;
let erin: Member;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, ...GOOGLE_ENV });
  await initializeDatabase(env);
  owner = { id: (await ensureTenantBootstrap(env)).ownerUserId, token: env.AUTH_TOKEN! };
  const person = async (name: string, role: "admin" | "member", email?: string) => {
    const made = await createMember(env, { name, role, email });
    return { id: made.member.userId, token: made.token };
  };
  admin = await person("Ada", "admin");
  dana = await person("Dana", "member", DANA.email);
  erin = await person("Erin", "member");
  [google, provider] = [await makeFakeGoogle(), await makeFakeOidc()];
  provider.install();
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => (isGoogle(input) ? google : provider).fetch(input, init)));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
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

  async go(method: string, url: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await worker.fetch(new Request(new URL(url, ORIGIN), { method, headers, body: init.body, redirect: "manual" }), env, ctx);
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split("; ")[0];
      const at = pair.indexOf("=");
      if (line.includes("Max-Age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }
  get(url: string) { return this.go("GET", url); }
  async atProvider(start: string, person: Person, at = google): Promise<string> {
    const res = await this.get(start);
    expect(res.status).toBe(302);
    return at.signIn(res.headers.get("Location")!, person).href;
  }
  async signIn(start: string, person: Person, at = google) { return this.get(await this.atProvider(start, person, at)); }
  async agree(page: Response, more: Record<string, string> = {}): Promise<Response> {
    expect(page.status).toBe(200);
    const confirm = (await page.clone().text()).match(/name="confirm" value="([^"]+)"/)![1];
    return this.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm, ...more }) });
  }
  async me(): Promise<string | number> {
    const res = await this.go("GET", "/team/me", { headers: { "X-SB-Session": "1" } });
    return res.status === 200 ? ((await res.json()) as any).profile.userId : res.status;
  }
  /** What the dashboard sends with the session, and where Google sends the person back to. */
  async link(headers: Record<string, string> = { "X-SB-Session": "1", Origin: ORIGIN }) {
    const res = await this.go("POST", "/sign-in/google/link", { headers });
    return { status: res.status, body: (await res.json()) as any };
  }
}

async function api(method: string, path: string, token: string, body?: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, ...(body !== undefined && { body: JSON.stringify(body) }),
  }), env, ctx);
  return { status: res.status, body: (await res.json()) as any };
}
/** The invite of the link an admin copies, whatever page it leads to. */
async function invite(id: string): Promise<string> {
  const res = await api("POST", "/team/members/invite", admin.token, { id });
  expect(res.status).toBe(201);
  return new URL(res.body.link).searchParams.get("invite")!;
}
const START = "/sign-in/google/start";
const all = async <T>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<T>()).results;
/** What a link made with the button is filed under. Never an address, which single sign-on's always are. */
const BUTTON = "google";
const links = () => all<{ issuer: string; subject: string; user_id: string }>(`SELECT issuer, subject, user_id FROM user_identities ORDER BY issuer, subject`);
const sso = () => { env = { ...env, ...OIDC_ENV } as Env; };
const requireSso = (value: "on" | "off" = "on") => env.OAUTH_KV.put("config:REQUIRE_SSO", value);
/** Signed in through an invite. */
async function linked(person = dana, as = DANA) {
  const browser = new Browser();
  expect((await browser.agree(await browser.signIn(`${START}?invite=${await invite(person.id)}`, as))).status).toBe(302);
  return browser;
}
/** A browser signed in with a passkey's session, without the ceremony. */
async function withPasskey(id: string) {
  await env.DB.prepare(`INSERT INTO passkeys (id, credential_id, user_id, public_key, counter, rp_id, name, created_at) VALUES (?1, ?1, ?2, 'k', 0, 'brain.example', 'Key', 1)`).bind(`key-${id}`, id).run();
  const browser = new Browser();
  const { cookie } = (await createSession(env, id, "passkey", `key-${id}`))!;
  const pair = cookie.split("; ")[0];
  browser.cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
  return browser;
}
async function toolQuery() {
  const res = await worker.fetch(new Request(`${ORIGIN}/oauth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: [TOOL_REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" }),
  }), env, ctx);
  const { client_id } = (await res.json()) as { client_id: string };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  const code_challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { client_id, query: new URLSearchParams({ response_type: "code", client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read", code_challenge, code_challenge_method: "S256" }) };
}
/** Connects an AI tool as the person at the provider, and gives its access token. */
const connected = async (...how: Parameters<typeof connection>): Promise<string> => (await connection(...how)).access_token;
async function connection(as: Person, start = START, at = google) {
  const { client_id, query } = await toolQuery();
  const browser = new Browser();
  const res = await browser.agree(await browser.signIn(`${start}?return=oauth&${query}`, as, at));
  expect(res.status).toBe(302);
  const code = new URL(res.headers.get("Location")!).searchParams.get("code")!;
  const ask = async (params: Record<string, string>) => (await (await worker.fetch(new Request(`${ORIGIN}/oauth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, ...params }),
  }), env, ctx)).json()) as { access_token: string; refresh_token: string };
  const tokens = await ask({ grant_type: "authorization_code", code, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER });
  return { ...tokens, refresh: () => ask({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }) };
}
const mcp = async (token: string): Promise<number> => (await mcpAnswer(token)).status;
async function mcpAnswer(token: string): Promise<{ status: number; text: string }> {
  const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env, ctx);
  return { status: res.status, text: await res.text() };
}
const options = async () => { const res = await new Browser().get("/sign-in/options"); return res.status === 200 ? (await res.json()) as any : res.status; };

describe("what is sent to Google", () => {
  it("asks for the account to use and comes back to an address of its own", async () => {
    const at = new URL((await new Browser().get(START)).headers.get("Location")!);
    expect(at.origin + at.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(at.searchParams)).toMatchObject({
      client_id: "google-client", redirect_uri: `${ORIGIN}/sign-in/google/callback`, prompt: "select_account", code_challenge_method: "S256", response_type: "code",
    });
    expect(at.searchParams.get("scope")!.split(" ").sort()).toEqual(["email", "openid", "profile"]);
  });

  it("is off without both values, on every step", async () => {
    env = { ...env, GOOGLE_CLIENT_SECRET: undefined } as Env;
    for (const [method, path] of [["GET", START], ["GET", "/sign-in/google/callback?state=x&code=y"], ["POST", "/sign-in/google/link"]]) {
      expect((await new Browser().go(method, path)).status).toBe(404);
    }
    expect((await new Browser().link()).body.code).toBe("google_off");
    expect((await options()).google).toBeUndefined();
  });
});

describe("who gets in", () => {
  it("links through an invite, then signs that person in", async () => {
    expect(await (await linked()).me()).toBe(dana.id);
    expect(await links()).toEqual([{ issuer: BUTTON, subject: DANA.sub, user_id: dana.id }]);
    const again = new Browser();
    expect((await again.signIn(START, DANA)).headers.get("Location")).toBe("/");
    expect(await again.me()).toBe(dana.id);
    expect(await all(`SELECT DISTINCT method FROM sessions`)).toEqual([{ method: "google" }]);
    await Promise.all(pending);
    const [event] = await all<{ payload: string }>(`SELECT payload FROM admin_events WHERE event = 'sign_in_linked'`);
    expect(JSON.parse(event.payload)).toEqual({ label: DANA.email, google: true, invitedBy: admin.id });
  });

  it("never by email: a stranger with a member's verified address is refused and nothing is linked", async () => {
    expect((await new Browser().signIn(START, { ...DANA, email_verified: true } as Person)).status).toBe(403);
    expect(await links()).toEqual([]);
  });

  it("keeps the same number at two providers apart", async () => {
    sso();
    await linked();
    expect((await new Browser().signIn("/sign-in/start", DANA, provider)).status).toBe(403);
    const other = new Browser();
    expect((await other.agree(await other.signIn(`/sign-in/start?invite=${await invite(erin.id)}&chosen=1`, DANA, provider))).status).toBe(302);
    expect(await links()).toEqual([
      { issuer: BUTTON, subject: DANA.sub, user_id: dana.id }, { issuer: OIDC_ENV.OIDC_ISSUER, subject: DANA.sub, user_id: erin.id },
    ]);
    const back = new Browser();
    await back.signIn(START, DANA);
    expect(await back.me()).toBe(dana.id);
  });

  it("takes both names Google's documentation gives itself, as one person", async () => {
    await linked();
    google.claims = (c) => ({ ...c, iss: "accounts.google.com" });
    const browser = new Browser();
    expect((await browser.signIn(START, DANA)).status).toBe(302);
    expect(await browser.me()).toBe(dana.id);
    expect((await links()).map((l) => l.issuer)).toEqual([BUTTON]);
  });

  it.each([
    ["another issuer", { iss: "https://accounts.google.com.evil.example" }], ["a plain address", { iss: "http://accounts.google.com" }],
    ["another client", { aud: "someone-else" }], ["another nonce", { nonce: "x" }], ["an old token", { exp: 1 }],
  ])("refuses a token of %s", async (_what, wrong) => {
    await linked();
    google.claims = (c) => ({ ...c, ...wrong });
    expect((await new Browser().signIn(START, DANA)).status).toBe(400);
  });

  it("takes the short name from Google alone", async () => {
    sso();
    provider.claims = (c) => ({ ...c, iss: "accounts.google.com" });
    expect((await new Browser().signIn("/sign-in/start", DANA, provider)).status).toBe(400);
  });

  it("refuses an answer that does not name Google, or names another", async () => {
    await linked();
    for (const iss of [null, OIDC_ENV.OIDC_ISSUER]) {
      const browser = new Browser();
      const back = new URL(await browser.atProvider(START, DANA));
      if (iss) back.searchParams.set("iss", iss); else back.searchParams.delete("iss");
      expect((await browser.get(back.href)).status).toBe(400);
    }
  });

  it("does not take one provider's answer at the other's address", async () => {
    sso();
    const [a, b] = [new Browser(), new Browser()];
    const fromGoogle = (await a.atProvider(START, DANA)).replace("/google/callback", "/callback");
    const fromSso = (await b.atProvider("/sign-in/start", DANA, provider)).replace("/sign-in/callback", "/sign-in/google/callback");
    const calls = google.requests.length + provider.requests.length;
    expect([(await a.get(fromGoogle)).status, (await b.get(fromSso)).status]).toEqual([400, 400]);
    expect(google.requests.length + provider.requests.length).toBe(calls);
  });

  it("refuses a suspended and a removed person, and ends what they had open", async () => {
    const browser = await linked();
    await env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(dana.id).run();
    expect(await browser.me()).toBe(401);
    expect((await new Browser().signIn(START, DANA)).status).toBe(403);
    await env.DB.prepare(`UPDATE users SET suspended = 0, removed_at = 5 WHERE id = ?`).bind(dana.id).run();
    expect((await new Browser().signIn(START, DANA)).status).toBe(403);
  });

  it("opens no session when their link becomes one for single sign-on just before it is made", async () => {
    sso();
    await linked();
    const before = await all(`SELECT id_hash FROM sessions`);
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql: string) => {
      if (sql.startsWith("INSERT INTO sessions")) void prepare(`UPDATE user_identities SET issuer = ?`).bind(OIDC_ENV.OIDC_ISSUER).run();
      return prepare(sql);
    };
    const browser = new Browser();
    expect((await browser.signIn(START, DANA)).status).toBe(403);
    env.DB.prepare = prepare;
    expect((await links()).map((l) => l.issuer)).toEqual([OIDC_ENV.OIDC_ISSUER]);
    expect(await all(`SELECT id_hash FROM sessions`)).toEqual(before);
    expect(await browser.me()).toBe(401);
  });

  it("counts a refused stranger for the odd-activity warnings", async () => {
    await api("PATCH", "/warnings", owner.token, { on: true, kinds: ["failed_sign_ins"] });
    await new Browser().signIn(START, { sub: "stranger" });
    expect(await all(`SELECT kind, person_id, count FROM warning_signs`)).toEqual([{ kind: "failed_sign_ins", person_id: "", count: 1 }]);
  });

  it("is refused from a network the owner does not allow, on both steps", async () => {
    await linked();
    const browser = new Browser();
    const back = await browser.atProvider(START, DANA);
    await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', ?, ?, 1)`)
      .bind(JSON.stringify({ on: true, list: [{ cidr: "203.0.113.0/24", name: "Office" }] }), owner.id).run();
    (await import("../../src/networks/check")).forgetNetworks(env);
    expect((await new Browser().get(START)).status).toBe(403);
    expect((await browser.get(back)).status).toBe(403);
  });

  it("does not know a session of a kind it was never told of", async () => {
    const browser = await linked();
    await env.DB.prepare(`UPDATE sessions SET method = 'something'`).run();
    expect(await browser.me()).toBe(401);
  });
});

describe("an invite", () => {
  it("offers Google on the passkey page, and a choice beside single sign-on", async () => {
    const passkeys = await (await new Browser().get(`/sign-in/passkey?invite=${await invite(dana.id)}`)).text();
    expect(passkeys).toContain('action="/sign-in/google/start"');
    sso();
    const token = await invite(erin.id);
    const page = await (await new Browser().get(`/sign-in/start?invite=${token}`)).text();
    for (const part of ['action="/sign-in/start"', 'action="/sign-in/google/start"', "Erin", token]) expect(page).toContain(part);
    expect(await links()).toEqual([]);
  });

  it("speaks Italian where the browser does, up to the button that links", async () => {
    const italian = new Browser(), headers = { "Accept-Language": "it-IT,it;q=0.9" };
    const passkeys = await (await italian.go("GET", `/sign-in/passkey?invite=${await invite(dana.id)}`, { headers })).text();
    for (const part of ['<html lang="it">', "Crea la tua passkey", "Accedi con Google", "Account qui: <strong>Dana"]) expect(passkeys).toContain(part);
    sso();
    const token = await invite(erin.id);
    const choice = await (await italian.go("GET", `/sign-in/start?invite=${token}`, { headers })).text();
    for (const part of ['<html lang="it">', "Scegli come accedere", "Accedi con il single sign-on", "Accedi con Google"]) expect(choice).toContain(part);
    const back = await italian.go("GET", await italian.atProvider(`${START}?invite=${token}`, { sub: "e" }), { headers });
    const confirm = await back.clone().text();
    for (const part of ['<html lang="it">', "Collega il tuo accesso", "Nome: <strong>non indicato"]) expect(confirm).toContain(part);
    expect((await italian.agree(back)).status).toBe(302);
    expect(await links()).toHaveLength(1);
  });

  it("works once, for one person", async () => {
    const token = await invite(dana.id);
    const [first, second] = [new Browser(), new Browser()];
    const pages = [await first.signIn(`${START}?invite=${token}`, DANA), await second.signIn(`${START}?invite=${token}`, { sub: "other" })];
    expect([(await first.agree(pages[0])).status, (await second.agree(pages[1])).status]).toEqual([302, 403]);
    expect(await links()).toHaveLength(1);
    expect((await new Browser().get(`${START}?invite=${token}`)).status).toBe(403);
  });

  it("says Child account, and makes them one when they agree", async () => {
    await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', ?, 1)`).bind(admin.id).run();
    await env.DB.prepare(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, by_invite) VALUES (?, 'child', ?, 1, 1)`).bind(dana.id, admin.id).run();
    const token = await invite(dana.id);
    sso();
    expect(await (await new Browser().get(`/sign-in/start?invite=${token}`)).text()).toContain("Child account");
    const browser = new Browser();
    const page = await browser.signIn(`${START}?invite=${token}`, DANA);
    expect(await page.clone().text()).toContain("Child account");
    await browser.agree(page);
    expect((await all<{ confirmed_at: number }>(`SELECT confirmed_at FROM family_members`))[0].confirmed_at).toBeGreaterThan(1);
  });
});

describe("an invite somebody made for themselves", () => {
  it("from an earlier version opens neither Google nor single sign-on", async () => {
    sso();
    const token = await invite(dana.id);
    await env.DB.prepare(`UPDATE sign_in_invites SET created_by = user_id`).run();
    for (const start of [START, "/sign-in/start"]) expect((await new Browser().get(`${start}?invite=${token}`)).status, start).toBe(403);
    expect(await links()).toEqual([]);
  });

  it.each(["callback", "confirm"])("is refused at the %s step too, if it was swapped in after the start", async (step) => {
    const browser = new Browser();
    const back = await browser.atProvider(`${START}?invite=${await invite(dana.id)}`, DANA);
    const own = () => env.DB.prepare(`UPDATE sign_in_invites SET created_by = user_id`).run();
    if (step === "callback") {
      await own();
      expect((await browser.get(back)).status).toBe(403);
    } else {
      const page = await browser.get(back);
      await own();
      expect((await browser.agree(page)).status).toBe(403);
    }
    expect(await links()).toEqual([]);
  });
});

describe("adding it to one's own account", () => {
  it("takes the person's own session, and links only after they agree", async () => {
    const browser = await withPasskey(dana.id);
    const { status, body } = await browser.link();
    expect(status).toBe(200);
    const page = await browser.get(google.signIn(body.url, DANA).href);
    expect(await links()).toEqual([]);
    expect((await browser.agree(page)).status).toBe(302);
    expect(await links()).toEqual([{ issuer: BUTTON, subject: DANA.sub, user_id: dana.id }]);
    expect((await browser.link()).body.code).toBe("already_linked");
  });

  it("takes no member's token, an admin's or the owner's stored one included, and no request without the dashboard's mark", async () => {
    for (const { token } of [dana, admin]) {
      expect(await new Browser().link({ Authorization: `Bearer ${token}` })).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
    }
    const browser = await withPasskey(dana.id);
    for (const headers of [{}, { "X-SB-Session": "1", Origin: "https://evil.example" }] as Record<string, string>[]) {
      const refused = await browser.link(headers);
      expect([refused.status, refused.body.url, refused.body.error]).toEqual([403, undefined, "This request did not come from your dashboard"]);
    }
  });

  it("takes AUTH_TOKEN itself for the owner", async () => {
    const browser = new Browser();
    const { body } = await browser.link({ Authorization: `Bearer ${owner.token}` });
    await browser.agree(await browser.get(google.signIn(body.url, { sub: "owner" }).href));
    expect(await links()).toEqual([{ issuer: BUTTON, subject: "owner", user_id: owner.id }]);
  });

  it("links nothing once the session that started it has ended", async () => {
    const browser = await withPasskey(dana.id);
    const page = await browser.get(google.signIn((await browser.link()).body.url, DANA).href);
    await env.DB.prepare(`UPDATE sessions SET expires_at = 0`).run();
    expect((await browser.agree(page)).status).toBe(403);
    expect(await links()).toEqual([]);
  });

  it("cannot take a Google account somebody else here has", async () => {
    await linked();
    const browser = await withPasskey(erin.id);
    const page = await browser.get(google.signIn((await browser.link()).body.url, DANA).href);
    expect((await browser.agree(page)).status).toBe(403);
    expect(await links()).toHaveLength(1);
  });

  it("is ended by an admin's unlink, with the sessions and the AI tools approved through it", async () => {
    const browser = await linked();
    const token = await connected(DANA);
    expect(await mcp(token)).toBe(200);
    expect((await api("POST", "/team/members/unlink", admin.token, { id: dana.id })).status).toBe(200);
    expect(await browser.me()).toBe(401);
    expect(await mcp(token)).toBe(401);
    expect((await new Browser().signIn(START, DANA)).status).toBe(403);
  });
});

it("lets somebody approve for a team only while there is no single sign-on, like a passkey", async () => {
  const identity = { auth: { via: "session", method: "google" } } as Parameters<typeof mayDecide>[1];
  expect(await mayDecide(env, identity)).toBe(true);
  await sso();
  expect(await mayDecide(env, identity)).toBe(false);
});

describe("where single sign-on is required", () => {
  beforeEach(sso);

  it("does not count: not offered, not started, not finished, and what it opened stops", async () => {
    const browser = await linked();
    const token = await connected(DANA);
    const late = new Browser();
    const back = await late.atProvider(START, DANA);
    const confirming = new Browser();
    const page = await confirming.signIn(`${START}?invite=${await invite(erin.id)}`, { sub: "erin" });
    expect(await options()).toMatchObject({ oidc: true, google: true });
    await requireSso();
    expect(await options()).toMatchObject({ oidc: true, requireSso: true });
    expect((await options()).google).toBeUndefined();
    expect((await new Browser().get(START)).status).toBe(404);
    expect((await late.get(back)).status).toBe(404);
    expect((await confirming.agree(page)).status).toBe(400);
    expect(await browser.me()).toBe(401);
    expect(await mcp(token)).toBe(401);
    expect(await links()).toHaveLength(1);
  });

  it("cannot be turned on by an owner who only has Google", async () => {
    const browser = new Browser();
    const { body } = await browser.link({ Authorization: `Bearer ${owner.token}` });
    await browser.agree(await browser.get(google.signIn(body.url, { sub: "owner" }).href));
    expect((await api("PATCH", "/config", owner.token, { REQUIRE_SSO: "on" })).status).toBe(400);
  });

});

describe("when Google moves between the two places", () => {
  const googleAsSso = () => { env = { ...env, OIDC_ISSUER: GOOGLE, OIDC_CLIENT_ID: GOOGLE_ENV.GOOGLE_CLIENT_ID, OIDC_CLIENT_SECRET: GOOGLE_ENV.GOOGLE_CLIENT_SECRET } as Env; };

  it("to single sign-on: the button and all its steps go, and its links and sessions are not taken for single sign-on", async () => {
    const browser = await linked();
    const token = await connected(DANA);
    const late = new Browser();
    const back = await late.atProvider(START, DANA);
    const confirming = new Browser();
    const page = await confirming.signIn(`${START}?invite=${await invite(erin.id)}`, { sub: "erin" });
    const adding = await withPasskey(admin.id);
    googleAsSso();
    expect((await options()).google).toBeUndefined();
    expect((await new Browser().get(START)).status).toBe(404);
    expect((await late.get(back)).status).toBe(404);
    expect((await adding.link()).status).toBe(404);
    expect((await confirming.agree(page)).status).toBe(400);
    expect(await browser.me()).toBe(401);
    expect((await new Browser().signIn("/sign-in/start", DANA)).status).toBe(403);
    expect(await mcp(token)).toBe(200);
    await requireSso();
    expect(await mcp(token)).toBe(401);
    expect(await links()).toHaveLength(1);
    // The way across: an admin removes the old sign-in and sends an invite.
    expect((await api("POST", "/team/members/unlink", admin.token, { id: dana.id })).status).toBe(200);
    const again = new Browser();
    expect((await again.agree(await again.signIn(`/sign-in/start?invite=${await invite(dana.id)}`, DANA))).status).toBe(302);
    expect(await again.me()).toBe(dana.id);
    expect(await mcp(await connected(DANA, "/sign-in/start"))).toBe(200);
  });

  // The same client in both places, so the address to come back to is all that tells one from the other.
  it("does not finish in one place what was started in the other", async () => {
    const adding = await withPasskey(dana.id);
    const byButton = google.signIn((await adding.link()).body.url, DANA).href;
    googleAsSso();
    const invited = new Browser();
    const bySso = await invited.atProvider(`/sign-in/start?invite=${await invite(erin.id)}`, { sub: "erin" });
    expect((await adding.get(byButton.replace("/google/callback", "/callback"))).status).toBe(400);
    sso();
    expect((await invited.get(bySso.replace("/sign-in/callback", "/sign-in/google/callback"))).status).toBe(400);
    expect(await links()).toEqual([]);
  });

  it("from single sign-on: its links do not open the button, and work again once it is back", async () => {
    googleAsSso();
    const first = new Browser();
    expect((await first.agree(await first.signIn(`/sign-in/start?invite=${await invite(dana.id)}`, DANA))).status).toBe(302);
    await requireSso();
    const token = await connected(DANA, "/sign-in/start");
    expect([await first.me(), await mcp(token)]).toEqual([dana.id, 200]);
    // The owner moves on to another provider, and Google stays as the choice beside it.
    sso();
    expect([await first.me(), await mcp(token)]).toEqual([401, 401]);
    await requireSso("off");
    expect(await first.me()).toBe(401);
    expect((await options()).google).toBe(true);
    expect((await new Browser().signIn(START, DANA)).status).toBe(403);
    googleAsSso();
    expect((await new Browser().signIn("/sign-in/start", DANA)).status).toBe(302);
  });
});

describe("an AI tool", () => {
  it("is offered Google on its page, and connects as the person", async () => {
    await linked();
    const { query } = await toolQuery();
    const html = await (await new Browser().get(`/oauth/authorize?${query}`)).text();
    expect(html).toContain('action="/sign-in/google/start"');
    expect(html).not.toContain('action="/sign-in/start"');
    expect(await mcp(await connected(DANA))).toBe(200);
    const apps = await (await linkedAgain()).go("GET", "/sign-in/apps", { headers: { "X-SB-Session": "1" } });
    expect(((await apps.json()) as any).apps[0].approvedWith).toBe("google");
  });

  it("has to sign in again after the longest time allowed", async () => {
    await linked();
    const app = await connection(DANA);
    const longest = (days: string) => env.OAUTH_KV.put("config:MAX_SIGN_IN_AGE_DAYS", days);
    await longest("7");
    expect(await mcp(app.access_token)).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * 86_400_000);
    // A fresh token: the first one is over after an hour, whatever the rule says.
    const { access_token } = await app.refresh();
    await longest("0");
    expect(await mcp(access_token)).toBe(200);
    await longest("7");
    expect(await mcpAnswer(access_token)).toEqual({ status: 401, text: expect.stringContaining("signed in too long ago") });
  });
});
async function linkedAgain() {
  const browser = new Browser();
  await browser.signIn(START, DANA);
  return browser;
}

describe("the settings", () => {
  const put = (name: string, value: string) => api("PUT", `/settings/secrets/${name}`, owner.token, { value });
  const clear = (name: string) => api("DELETE", `/settings/secrets/${name}`, owner.token);
  beforeEach(async () => {
    env = { ...env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined } as Env;
    for (const [name, value] of Object.entries({ ...GOOGLE_ENV, ...OIDC_ENV })) expect((await put(name, value)).status).toBe(200);
  });

  it("are the owner's alone, and never give the secret back", async () => {
    const res = await worker.fetch(new Request(`${ORIGIN}/settings/secrets/GOOGLE_CLIENT_SECRET`, {
      method: "PUT", headers: { Authorization: `Bearer ${admin.token}` }, body: JSON.stringify({ value: "x" }),
    }), env, ctx);
    expect(res.status).toBe(404);
    const seen = await api("GET", "/settings/secrets", owner.token);
    expect(JSON.stringify(seen.body)).toContain("google-client");
    expect(JSON.stringify(seen.body)).not.toContain(GOOGLE_ENV.GOOGLE_CLIENT_SECRET);
    expect(JSON.stringify(await all(`SELECT * FROM app_secrets`))).not.toContain(GOOGLE_ENV.GOOGLE_CLIENT_SECRET);
  });

  it("end the sessions of the provider that goes, and no others", async () => {
    const byGoogle = await linked();
    const bySso = new Browser();
    await bySso.agree(await bySso.signIn(`/sign-in/start?invite=${await invite(erin.id)}&chosen=1`, { sub: "erin" }, provider));
    await clear("OIDC_ISSUER");
    expect([await byGoogle.me(), await bySso.me()]).toEqual([dana.id, 401]);
    await put("OIDC_ISSUER", OIDC_ENV.OIDC_ISSUER);
    await bySso.signIn("/sign-in/start", { sub: "erin" }, provider);
    await clear("GOOGLE_CLIENT_SECRET");
    expect([await byGoogle.me(), await bySso.me()]).toEqual([401, erin.id]);
    await put("GOOGLE_CLIENT_SECRET", GOOGLE_ENV.GOOGLE_CLIENT_SECRET);
    expect(await byGoogle.me()).toBe(401);
  });

  it("keep Google while it is the owner's last way in, and only then", async () => {
    const browser = new Browser();
    const { body } = await browser.link({ Authorization: `Bearer ${owner.token}` });
    await browser.agree(await browser.get(google.signIn(body.url, { sub: "owner" }).href));
    const mine = (method: string, path: string, value?: unknown) => browser.go(method, path, {
      headers: { "X-SB-Session": "1", Origin: ORIGIN, "Content-Type": "application/json" }, ...(value !== undefined && { body: JSON.stringify(value) }),
    });
    // A session through Google is enough to turn tokens off, as one through single sign-on is.
    expect((await mine("PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(200);
    expect((await mine("DELETE", "/settings/secrets/GOOGLE_CLIENT_ID")).status).toBe(409);
    expect((await mine("DELETE", "/settings/secrets/OIDC_ISSUER")).status).toBe(200);
    expect(await browser.me()).toBe(owner.id);
    // As the single sign-on provider Google would take the button away, and with it the owner's only way in.
    expect((await mine("PUT", "/settings/secrets/OIDC_ISSUER", { value: GOOGLE })).status).toBe(409);
    expect((await mine("PUT", "/settings/secrets/OIDC_ISSUER", { value: OIDC_ENV.OIDC_ISSUER })).status).toBe(200);
    expect((await mine("DELETE", "/settings/secrets/OIDC_CLIENT_ID")).status).toBe(200);
    await env.DB.prepare(`DELETE FROM app_secrets WHERE name = 'OIDC_ISSUER'`).run();
    env = { ...env, OIDC_ISSUER: GOOGLE } as Env;
    expect((await mine("PUT", "/settings/secrets/OIDC_CLIENT_ID", { value: "x" })).status).toBe(409);
    expect(await browser.me()).toBe(owner.id);
  });
});
