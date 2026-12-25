/**
 * The two stricter settings, REQUIRE_SSO and MAX_SIGN_IN_AGE_DAYS, against the real Worker, the real
 * OAuth library and real SQLite. Both are judged on every request from what the connection carries.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// vitest.setup.ts swaps the OAuth library for a pass-through; this file needs the real one.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { CONFIG_KEY, resolveConfig } from "../../src/config";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { createSession } from "../../src/lib/session";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { apiHandler } from "../../src/mcp/handler";
import { makeFakeOidc, OIDC_ENV, type FakeOidc } from "../helpers/fake-oidc";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const REDIRECT = "https://tool.example/callback";
const VERIFIER = "v".repeat(64);
const DAY = 86_400_000;
const NEEDS_SSO = "This Brain Locker needs single sign-on. Reconnect and sign in.";
const TOO_OLD = "This connection was signed in too long ago. Reconnect and sign in.";

let sqlite: SqliteD1;
let env: Env;
let provider: FakeOidc;
let owner: string;
let admin: { id: string; token: string };
let dana: { id: string; token: string };
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, ...OIDC_ENV });
  await initializeDatabase(env);
  owner = (await ensureTenantBootstrap(env)).ownerUserId;
  const person = async (name: string, role: "admin" | "member") => {
    const made = await createMember(env, { name, role });
    return { id: made.member.userId, token: made.token };
  };
  admin = await person("Ada", "admin");
  dana = await person("Dana", "member");
  provider = await makeFakeOidc();
  provider.install();
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(async () => {
  await Promise.all(pending);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sqlite.close();
});

const send = (method: string, path: string, init: RequestInit = {}) => worker.fetch(new Request(new URL(path, ORIGIN), { method, redirect: "manual", ...init }), env, ctx);
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
/** Without OIDC, as after someone removed the three secrets. */
const unconfigure = () => { env = { ...env, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined } as Env; };
const link = (userId: string, subject: string, issuer = OIDC_ENV.OIDC_ISSUER) =>
  env.DB.prepare(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, ?, '', ?, ?)`).bind(issuer, subject, userId, Date.now()).run();
async function configure(patch: object, who: string | Record<string, string> = env.AUTH_TOKEN!) {
  const res = await send("PATCH", "/config", { headers: typeof who === "string" ? bearer(who) : { ...who, "Content-Type": "application/json" }, body: JSON.stringify(patch) });
  return { status: res.status, error: ((await res.json()) as any).error };
}
/** What the dashboard sends for somebody signed in through the provider. */
async function session(userId: string) {
  await link(userId, `${userId}-sub`);
  return { Cookie: (await createSession(env, userId, "oidc"))!.cookie.split(";")[0], "X-SB-Session": "1", Origin: ORIGIN };
}
async function requireSso() {
  await link(owner, "owner-sub");
  expect(await configure({ REQUIRE_SSO: "on" })).toEqual({ status: 200, error: undefined });
}
async function mcp(token: string) {
  const res = await send("POST", "/mcp", {
    headers: { ...bearer(token), Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const text = await res.text();
  return { status: res.status, error: res.status === 200 ? undefined : JSON.parse(text).error, challenge: res.headers.get("WWW-Authenticate") };
}

async function registerTool() {
  const res = await send("POST", "/oauth/register", {
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await res.json()) as { client_id: string };
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  const code_challenge = btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { client_id, query: new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, state: "s", scope: "read", code_challenge, code_challenge_method: "S256" }) };
}
const paste = (query: URLSearchParams, password: string) => send("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password }) });
/** Through the provider and our confirm page, with the cookies a browser would carry. */
async function throughProvider(query: URLSearchParams, sub: string) {
  const cookies = (res: Response) => res.headers.getSetCookie().filter((c) => !c.includes("Max-Age=0")).map((c) => c.split(";")[0]).join("; ");
  const start = await send("GET", `/sign-in/start?return=oauth&${query}`);
  const back = provider.signIn(start.headers.get("Location")!, { sub });
  const page = await send("GET", back.href, { headers: { Cookie: cookies(start) } });
  const confirm = (await page.clone().text()).match(/name="confirm" value="([^"]+)"/)![1];
  return send("POST", "/sign-in/confirm", { headers: { Cookie: cookies(page) }, body: new URLSearchParams({ confirm }) });
}
/** A connected tool: its access token, and a way to refresh it as the tool would. */
async function connect(how: { token: string } | { sub: string }) {
  const { client_id, query } = await registerTool();
  const approved = "token" in how ? await paste(query, how.token) : await throughProvider(query, how.sub);
  expect(approved.status).toBe(302);
  const ask = async (params: Record<string, string>) => {
    const res = await send("POST", "/oauth/token", { body: new URLSearchParams({ client_id, ...params }) });
    return { status: res.status, ...((await res.json()) as { access_token: string; refresh_token: string; error?: string }) };
  };
  const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
  const tokens = await ask({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, code_verifier: VERIFIER });
  return { ...tokens, refresh: (refresh_token = tokens.refresh_token) => ask({ grant_type: "refresh_token", refresh_token }) };
}
const grantKeys = async () => (await env.OAUTH_KV.list({ prefix: "grant:" })).keys.map((k) => k.name);

describe("with both settings as they ship", () => {
  it("every way in works as before, however old, and costs no extra query", async () => {
    await link(dana.id, "dana-sub");
    const [pasted, sso] = [await connect({ token: dana.token }), await connect({ sub: "dana-sub" })];
    for (const token of [env.AUTH_TOKEN!, dana.token, pasted.access_token, sso.access_token]) expect((await mcp(token)).status).toBe(200);
    later(1000 * DAY);
    const prepare = vi.spyOn(env.DB, "prepare");
    expect((await mcp((await pasted.refresh()).access_token)).status).toBe(200);
    // The token is no member's, then who the connection belongs to.
    expect(prepare.mock.calls.filter(([sql]) => /FROM users/.test(sql))).toHaveLength(2);
    expect(prepare.mock.calls.filter(([sql]) => /user_identities/.test(sql) && !/FROM users/.test(sql))).toHaveLength(0);
  });

  it("the sign-in options answer is unchanged", async () => {
    expect(await (await send("GET", "/sign-in/options")).json()).toEqual({ tokens: true, oidc: true });
  });
});

describe("turning REQUIRE_SSO on", () => {
  const REFUSED = { status: 400, error: "Set up single sign-on and link the owner's own sign-in before you require it." };

  it("is refused until OIDC is set up and the owner has linked, and then changes nothing in the same patch", async () => {
    expect(await configure({ REQUIRE_SSO: "on", MMR_LAMBDA: 0.5 })).toEqual(REFUSED);
    await link(dana.id, "dana-sub");
    expect(await configure({ REQUIRE_SSO: "on" })).toEqual(REFUSED);
    await link(owner, "owner-sub");
    const configured = env;
    unconfigure();
    expect(await configure({ REQUIRE_SSO: "on" })).toEqual(REFUSED);
    env = configured;
    const read = async () => ((await (await send("GET", "/config", { headers: bearer(env.AUTH_TOKEN!) })).json()) as any).config;
    expect(await read()).toMatchObject({ REQUIRE_SSO: "off", MMR_LAMBDA: 0.7 });
    expect((await configure({ REQUIRE_SSO: "on" })).status).toBe(200);
    expect(await read()).toMatchObject({ REQUIRE_SSO: "on" });
  });

  it.each(["on", "off"])("a second look that fails leaves it as it was (%s), and is not told as an owner without a sign-in", async (was) => {
    await link(owner, "owner-sub");
    expect((await configure({ REQUIRE_SSO: was })).status).toBe(200);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const prepare = env.DB.prepare.bind(env.DB);
    let looks = 0;
    const db = env.DB;
    env = { ...env, DB: { ...db, prepare: (sql: string) => {
      if (/SELECT 1 FROM user_identities WHERE user_id/.test(sql) && ++looks === 2) throw new Error("D1 is down");
      return prepare(sql);
    } } as any };
    expect(await configure({ REQUIRE_SSO: "on" })).toEqual({ status: 503, error: "The sign-in settings could not be saved. Check them and try again." });
    expect(looks).toBe(2);
    expect(((await (await send("GET", "/config", { headers: bearer(env.AUTH_TOKEN!) })).json()) as any).config.REQUIRE_SSO).toBe(was);
  });

  it.each([["off", "on"], ["on", "off"]])("a second look that fails keeps what another request saved meanwhile (was %s, saved %s)", async (was, saved) => {
    await link(owner, "owner-sub");
    expect((await configure({ REQUIRE_SSO: was })).status).toBe(200);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const whole = env;
    let looks = 0;
    env = { ...env, DB: { ...env.DB, prepare: (sql: string) => {
      const statement = whole.DB.prepare(sql);
      if (!/SELECT 1 FROM user_identities WHERE user_id/.test(sql) || ++looks !== 2) return statement;
      return { bind: () => ({ first: async () => {
        const mine = env;
        env = whole;
        expect((await configure({ REQUIRE_SSO: saved })).status).toBe(200);
        env = mine;
        throw new Error("D1 is down");
      } }) };
    } } as any };
    expect((await configure({ REQUIRE_SSO: "on" })).status).toBe(503);
    expect(looks).toBe(2);
    expect(((await (await send("GET", "/config", { headers: bearer(whole.AUTH_TOKEN!) })).json()) as any).config.REQUIRE_SSO).toBe(saved);
  });

  it("is not switched on while what it was cannot be read, because it could not be put back", async () => {
    await link(owner, "owner-sub");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const kv = env.OAUTH_KV;
    const put = vi.fn();
    env = { ...env, OAUTH_KV: new Proxy(kv, { get: (on: any, key) => key === "put" ? put
      : key === "get" ? (name: string, ...rest: unknown[]) => name === "config:REQUIRE_SSO" ? Promise.reject(new Error("KV is down")) : on.get(name, ...rest)
      : typeof on[key] === "function" ? on[key].bind(on) : on[key] }) };
    expect((await configure({ REQUIRE_SSO: "on" })).status).toBe(503);
    expect(put).not.toHaveBeenCalledWith("config:REQUIRE_SSO", expect.anything());
  });

  it("and every other sign-in setting, goes alone, so that a refusal never leaves half a change behind", async () => {
    await link(owner, "owner-sub");
    for (const [key, value] of [["REQUIRE_SSO", "on"], ["MAX_SIGN_IN_AGE_DAYS", 30]] as const) {
      expect(await configure({ MMR_LAMBDA: 0.5, [key]: value })).toEqual({ status: 400, error: `Change ${key} on its own` });
    }
    expect(((await (await send("GET", "/config", { headers: bearer(env.AUTH_TOKEN!) })).json()) as any).config).toMatchObject({ REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, MMR_LAMBDA: 0.7 });
  });

  it("does not count a link made at another provider, which no longer signs the owner in", async () => {
    await link(owner, "owner-sub", "https://old-idp.example");
    expect(await configure({ REQUIRE_SSO: "on" })).toEqual(REFUSED);
  });

  it("is an admin's to do, takes only on and off, and can always be undone", async () => {
    await link(owner, "owner-sub");
    expect((await configure({ REQUIRE_SSO: "on" }, dana.token)).status).toBe(403);
    for (const value of ["yes", "", true, "ON"]) expect((await configure({ REQUIRE_SSO: value })).status).toBe(400);
    expect((await configure({ REQUIRE_SSO: "on" })).status).toBe(200);
    unconfigure();
    expect((await configure({ REQUIRE_SSO: "off" })).status).toBe(200);
  });

  it("survives everything that can happen to the other settings", async () => {
    await requireSso();
    for (const damage of ["{ not json", "[]", "null", '"text"', JSON.stringify({ REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0 })]) {
      await env.OAUTH_KV.put(CONFIG_KEY, damage);
      expect((await mcp(dana.token)).error).toBe(NEEDS_SSO);
      expect((await configure({ MMR_LAMBDA: 0.5 })).status).toBe(200);
      expect((await mcp(dana.token)).error).toBe(NEEDS_SSO);
      expect(JSON.parse((await env.OAUTH_KV.get(CONFIG_KEY))!)).toEqual({ MMR_LAMBDA: 0.5 });
    }
  });

  it("costs no other request a KV read", async () => {
    const get = vi.spyOn(env.OAUTH_KV, "get");
    await resolveConfig(env);
    await send("GET", "/list", { headers: bearer(dana.token) });
    expect(get.mock.calls.map(([key]) => key).filter((key) => /SSO|SIGN_IN/.test(String(key)))).toEqual([]);
  });
});

describe("who changes a sign-in setting", () => {
  const VALUES = [["REQUIRE_SSO", "on", "off"], ["MAX_SIGN_IN_AGE_DAYS", "30", 7], ["APPROVALS_WITHOUT_SSO", "on", "off"]] as const;
  const both = async (key: string, value: unknown, headers: Record<string, string>) => {
    const answers = [await send("PATCH", "/config", { headers, body: JSON.stringify({ [key]: value }) }), await send("DELETE", `/config/${key}`, { headers })];
    return Promise.all(answers.map(async (res) => [res.status, ((await res.json()) as any).code]));
  };
  const lines = async () => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM admin_events WHERE event = 'setting_changed'`).first<{ n: number }>())!.n;

  it.each(VALUES)("%s: not an admin's token, nor an app an admin connected; an admin who is signed in does", async (key, was, value) => {
    const app = (await connect({ token: admin.token })).access_token;
    const signedIn = { ...(await session(admin.id)), "Content-Type": "application/json" };
    await env.OAUTH_KV.put(`config:${key}`, was);
    expect(await both(key, value, bearer(admin.token))).toEqual([[403, "sign_in_first"], [403, "sign_in_first"]]);
    expect((await both(key, value, bearer(app))).map(([status]) => status)).toEqual([401, 401]);
    expect([await env.OAUTH_KV.get(`config:${key}`), await lines()]).toEqual([was, 0]);
    expect((await both(key, value, signedIn)).map(([status]) => status)).toEqual([200, 200]);
    expect([await env.OAUTH_KV.get(`config:${key}`), await lines()]).toEqual([null, 2]);
  });

  it("an admin's token gets no sign-in of its own at the provider, and so changes no rule", async () => {
    await requireSso();
    const post = async (path: string, who = admin.token) => {
      const res = await send("POST", path, { headers: bearer(who), body: JSON.stringify({ id: admin.id }) });
      return [res.status, ((await res.json()) as any).code];
    };
    expect(await post("/team/members/invite")).toEqual([403, "own_invite"]);
    expect((await post("/sign-in/link"))[0]).toBe(403);
    expect((await configure({ REQUIRE_SSO: "off" }, admin.token)).status).toBe(403);
    expect(await env.OAUTH_KV.get("config:REQUIRE_SSO")).toBe("on");
    expect((await post("/team/members/invite", env.AUTH_TOKEN!))[0]).toBe(201);
    // An app they connected gets nowhere here.
    const app = (await connect({ token: env.AUTH_TOKEN! })).access_token;
    for (const path of ["token", "unlink", "suspend", "invite"]) expect((await post(`/team/members/${path}`, app))[0], path).toBe(401);
    expect((await post("/team/profile", app))[0]).toBe(401);
  });

  it.each(VALUES)("%s: an admin who stops being one while it is being saved changes nothing, and no line says so", async (key, was, value) => {
    const signedIn = { ...(await session(admin.id)), "Content-Type": "application/json" };
    await env.OAUTH_KV.put(`config:${key}`, was);
    const role = (to: string) => env.DB.prepare(`UPDATE users SET role = ? WHERE id = ?`).bind(to, admin.id).run();
    const kv = env.OAUTH_KV as any, get = kv.get;
    kv.get = async (name: string, ...rest: unknown[]) => { if (name === `config:${key}`) await role("member"); return get(name, ...rest); };
    for (const [method, path, body] of [["PATCH", "/config", JSON.stringify({ [key]: value })], ["DELETE", `/config/${key}`, undefined]] as const) {
      await role("admin");
      const res = await send(method, path, { headers: signedIn, body });
      expect([res.status, ((await res.json()) as any).code]).toEqual([403, "admin_only"]);
    }
    expect([await get(`config:${key}`), await lines()]).toEqual([was, 0]);
  });
});

describe("the owner's password, after the stored token is another", () => {
  const me = async (token: string) => {
    const res = await send("GET", "/team/me", { headers: bearer(token) });
    const body = (await res.json()) as any;
    return { status: res.status, id: body.profile?.userId, code: body.code };
  };
  const changes: [string, () => Promise<unknown>][] = [
    ["it was reset", () => send("POST", "/team/members/token", { headers: bearer(env.AUTH_TOKEN!), body: JSON.stringify({ id: owner }) })],
    ["the AUTH_TOKEN secret changed", async () => { env = { ...env, AUTH_TOKEN: "a-new-password", DB: Object.create(sqlite.db as object) } as Env; }],
  ];

  it.each(changes)("works on the API when %s, and can turn REQUIRE_SSO off with OIDC gone", async (_why, change) => {
    await requireSso();
    await change();
    unconfigure();
    expect(await me(env.AUTH_TOKEN!)).toMatchObject({ status: 200, id: owner });
    expect((await mcp(env.AUTH_TOKEN!)).status).toBe(200);
    expect((await configure({ REQUIRE_SSO: "off" })).status).toBe(200);
    expect((await mcp(dana.token)).status).toBe(200);
  });

  it("does not bring back a suspended or removed owner", async () => {
    await changes[0][1]();
    for (const column of ["suspended", "removed_at"]) {
      await env.DB.prepare(`UPDATE users SET ${column} = 1 WHERE id = ?`).bind(owner).run();
      expect([(await me(env.AUTH_TOKEN!)).status, (await mcp(env.AUTH_TOKEN!)).status]).toEqual([401, 401]);
      await env.DB.prepare(`UPDATE users SET ${column} = 0 WHERE id = ?`).bind(owner).run();
    }
  });

  it("does not open the next owner's account to someone who left with the password", async () => {
    await requireSso();
    await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(owner).run(); // no longer the owner, so they can be removed
    const removed = await send("POST", "/team/members/remove", { headers: bearer(admin.token), body: JSON.stringify({ id: owner }) });
    expect(removed.status).toBe(200);
    // Another isolate works out the owner afresh. Same database, so same rows.
    const { prepare, batch, exec } = env.DB as any;
    env = { ...env, DB: { prepare, batch, exec } } as any;
    expect((await ensureTenantBootstrap(env)).ownerUserId).toBe(admin.id);
    expect(await me(env.AUTH_TOKEN!)).toMatchObject({ status: 401, code: "removed" });
    // Nor once the secret is another one, which no row knows.
    const left = env.AUTH_TOKEN!;
    env = { ...env, AUTH_TOKEN: "a-new-password" } as Env;
    expect(await me(env.AUTH_TOKEN!)).toMatchObject({ status: 401, code: "secret_replaced" });
    expect((await me(left)).status).toBe(401);
    expect(await me(admin.token)).toMatchObject({ status: 200, id: admin.id });
    expect((await configure({ REQUIRE_SSO: "off" }, admin.token)).status).toBe(403);
    expect((await configure({ REQUIRE_SSO: "off" }, await session(admin.id))).status).toBe(200);
  });

  it("costs a query only then, and a wrong token none", async () => {
    const extraReads = async (token: string) => {
      const before = sqlite.issued.length;
      await me(token);
      return sqlite.issued.slice(before).filter((sql) => /AS toolsCutoff FROM users u/.test(sql)).length;
    };
    await me(env.AUTH_TOKEN!);
    expect([await extraReads(env.AUTH_TOKEN!), await extraReads(dana.token), await extraReads("wrong")]).toEqual([0, 0, 0]);
    await changes[0][1]();
    expect(await extraReads(env.AUTH_TOKEN!)).toBe(1);
  });
});

describe("with REQUIRE_SSO on", () => {
  it("a member or another admin cannot approve a tool with a token", async () => {
    await requireSso();
    const { query } = await registerTool();
    for (const { token } of [dana, admin]) {
      const res = await paste(query, token);
      expect(res.status).toBe(403);
      expect(await res.text()).toMatch(/needs single sign-on\. Use the button below[\s\S]*action="\/sign-in\/start"/);
    }
    expect((await paste(query, "wrong")).status).toBe(401);
    expect(await grantKeys()).toEqual([]);
  });

  it("a member's token on /mcp gets a 401 that tells a tool to sign in again", async () => {
    await requireSso();
    for (const { token } of [dana, admin]) {
      const res = await mcp(token);
      expect([res.status, res.error]).toEqual([401, NEEDS_SSO]);
      // The library's own form, which clients read to find where to sign in.
      const bare = (await mcp("nonsense")).challenge!;
      expect(res.challenge).toBe(bare);
      expect(bare).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    }
  });

  it("the owner's password works on /mcp and to approve a tool", async () => {
    await requireSso();
    expect((await mcp(env.AUTH_TOKEN!)).status).toBe(200);
    expect((await mcp((await connect({ token: env.AUTH_TOKEN! })).access_token)).status).toBe(200);
  });

  it("a stored token of the owner's from a reset does not get round it", async () => {
    await requireSso();
    const res = await send("POST", "/team/members/token", { headers: bearer(env.AUTH_TOKEN!), body: JSON.stringify({ id: owner }) });
    const { token } = (await res.json()) as { token: string };
    expect((await mcp(token)).error).toBe(NEEDS_SSO);
    expect((await paste((await registerTool()).query, token)).status).toBe(403);
    expect((await mcp(env.AUTH_TOKEN!)).status).toBe(200);
  });

  it("a member's token still works for hooks and scripts on the API", async () => {
    await requireSso();
    for (const path of ["/list", "/team/me", "/count"]) expect((await send("GET", path, { headers: bearer(dana.token) })).status).toBe(200);
  });

  it("a tool approved through single sign-on works; one approved with a token stops, and its refresh too", async () => {
    await link(dana.id, "dana-sub");
    const [pasted, sso] = [await connect({ token: dana.token }), await connect({ sub: "dana-sub" })];
    await requireSso();
    expect((await mcp(sso.access_token)).status).toBe(200);
    expect((await mcp(pasted.access_token)).error).toBe(NEEDS_SSO);
    expect((await pasted.refresh()).error).toBe("invalid_grant");
    expect((await mcp((await sso.refresh()).access_token)).status).toBe(200);
  });

  it("a tool approved through single sign-on stops when the provider is another one, and only waits while there is none", async () => {
    await link(dana.id, "dana-sub");
    const { access_token } = await connect({ sub: "dana-sub" });
    await requireSso();
    const configured = env;
    unconfigure();
    // Nobody can tell whose link that is. Not a 401, which would make the tool drop the connection.
    expect(await mcp(access_token)).toMatchObject({ status: 503, challenge: null });
    env = configured;
    expect((await mcp(access_token)).status).toBe(200);
    env = { ...env, OIDC_ISSUER: "https://new-idp.example" } as Env;
    expect((await mcp(access_token)).error).toBe(NEEDS_SSO);
  });

  it("a refresh that brings the connection back does not bring it in", async () => {
    const pasted = await connect({ token: dana.token });
    await requireSso();
    const [key] = await grantKeys();
    const saved = await env.OAUTH_KV.get(key);
    expect((await mcp(pasted.access_token)).status).toBe(401);
    expect(await grantKeys()).toEqual([]);
    await env.OAUTH_KV.put(key, saved!);
    const { access_token } = await pasted.refresh();
    expect(access_token).toBeTruthy();
    // Also not once the rule is gone: it was ended for good.
    expect(await mcp(access_token)).toMatchObject({ status: 401, error: "This app was disconnected. Connect it again to use it." });
  });

  it("the dashboard's sign-in screen is told", async () => {
    await requireSso();
    expect(await (await send("GET", "/sign-in/options")).json()).toEqual({ tokens: true, oidc: true, requireSso: true });
  });

  it.each([["REQUIRE_SSO"], ["MAX_SIGN_IN_AGE_DAYS"]])("while %s cannot be read, only the owner's password gets in, and no connection is dropped", async (broken) => {
    await requireSso();
    const kv = env.OAUTH_KV as any;
    const get = kv.get;
    kv.get = (key: string, ...rest: unknown[]) => { if (key === `config:${broken}`) throw new Error("KV down"); return get(key, ...rest); };
    const refused = await mcp(dana.token);
    expect(refused).toMatchObject({ status: 503, challenge: null });
    expect((await mcp(env.AUTH_TOKEN!)).status).toBe(200);
    const page = await paste((await registerTool()).query, dana.token);
    expect([page.status, await page.text()]).toEqual([503, expect.stringContaining("cannot check its sign-in settings right now")]);
    expect((await paste((await registerTool()).query, env.AUTH_TOKEN!)).status).toBe(302);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain(broken);
    // Without OIDC a setting that cannot be read counts as its default. The other one still stands.
    unconfigure();
    expect((await mcp(dana.token)).status).toBe(broken === "REQUIRE_SSO" ? 200 : 401);
  });

  it.each([["REQUIRE_SSO", "[]", "off"], ["REQUIRE_SSO", '{"on":true}', "on"], ["MAX_SIGN_IN_AGE_DAYS", "null", 0], ["MAX_SIGN_IN_AGE_DAYS", "-1", 30]])(
    "a stored %s of %s refuses members until it is set again, with or without OIDC", async (key, junk, value) => {
      await link(owner, "owner-sub");
      await env.OAUTH_KV.put(`config:${key}`, junk);
      expect((await mcp(dana.token)).status).toBe(503);
      const read = async () => (await (await send("GET", "/config", { headers: bearer(env.AUTH_TOKEN!) })).json()) as any;
      expect((await read()).config).toMatchObject({ [key]: null, MMR_LAMBDA: 0.7 });
      const configured = env;
      unconfigure();
      expect((await mcp(dana.token)).status).toBe(503);
      env = configured;
      expect((await configure({ [key]: value })).status).toBe(200);
      expect((await read()).config[key]).toBe(value);
      expect((await mcp(dana.token)).status).toBe(value === "on" ? 401 : 200);
    });

  it("is reported and reset like any other setting, with a real error when that fails", async () => {
    await requireSso();
    const config = async () => (await (await send("GET", "/config", { headers: bearer(dana.token) })).json()) as any;
    expect(await config()).toMatchObject({ config: { REQUIRE_SSO: "on", MAX_SIGN_IN_AGE_DAYS: 0 }, overrides: { REQUIRE_SSO: "on" }, defaults: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0 } });
    const reset = async (key: string, token = env.AUTH_TOKEN!) => {
      const res = await send("DELETE", `/config/${key}`, { headers: bearer(token) });
      return { status: res.status, body: (await res.json()) as any };
    };
    expect((await reset("REQUIRE_SSO", dana.token)).status).toBe(403);
    const kv = env.OAUTH_KV as any;
    const { delete: remove, put } = kv;
    kv.delete = kv.put = async () => { throw new Error("KV down"); };
    expect(await reset("REQUIRE_SSO")).toEqual({ status: 503, body: { ok: false, error: "REQUIRE_SSO could not be reset. Try again." } });
    expect(await configure({ REQUIRE_SSO: "off" })).toEqual({ status: 503, error: "The sign-in settings could not be saved. Check them and try again." });
    Object.assign(kv, { delete: remove, put });
    expect((await mcp(dana.token)).status).toBe(401);
    const done = await reset("REQUIRE_SSO");
    expect([done.status, done.body.config.REQUIRE_SSO]).toEqual([200, "off"]);
    expect((await config()).overrides).toEqual({});
    expect((await mcp(dana.token)).status).toBe(200);
  });

  it("with OIDC taken away since, the owner gets in and everyone else is told what is wrong", async () => {
    await link(dana.id, "dana-sub");
    const sso = await connect({ sub: "dana-sub" });
    await requireSso();
    unconfigure();
    expect((await mcp(env.AUTH_TOKEN!)).status).toBe(200);
    expect((await mcp((await connect({ token: env.AUTH_TOKEN! })).access_token)).status).toBe(200);
    expect((await mcp(dana.token)).error).toMatch(/needs single sign-on, but it is not set up.*Ask the owner/);
    const page = await paste((await registerTool()).query, dana.token);
    expect([page.status, await page.text()]).toEqual([403, expect.stringMatching(/not set up.*Ask the owner/)]);
    // One from single sign-on waits too, but keeps its connection: it works again when the same provider is back.
    expect(await mcp(sso.access_token)).toMatchObject({ status: 503, error: expect.stringMatching(/not set up.*Ask the owner/), challenge: null });
  });
});

describe("with a sign-in age limit", () => {
  it.each([["a token", true], ["single sign-on", false]])("a tool approved with %s works until then, and then asks to be connected again", async (_how, byToken) => {
    await link(dana.id, "dana-sub");
    expect((await configure({ MAX_SIGN_IN_AGE_DAYS: 7 })).status).toBe(200);
    const tool = await connect(byToken ? { token: dana.token } : { sub: "dana-sub" });
    expect((await mcp(tool.access_token)).status).toBe(200);
    later(6 * DAY);
    const sixth = await tool.refresh();
    expect((await mcp(sixth.access_token)).status).toBe(200);
    // Refreshing is not signing in: it does not start the count again.
    later(1.1 * DAY);
    const eighth = await tool.refresh(sixth.refresh_token);
    expect(eighth.status).toBe(200);
    const res = await mcp(eighth.access_token);
    expect([res.status, res.error]).toEqual([401, TOO_OLD]);
    expect(res.challenge).toContain('error="invalid_token"');
    expect((await tool.refresh(eighth.refresh_token)).error).toBe("invalid_grant");
    expect((await mcp((await connect({ token: dana.token })).access_token)).status).toBe(200);
  });

  it("covers the owner's connected tools, but never a token", async () => {
    const tool = await connect({ token: env.AUTH_TOKEN! });
    await configure({ MAX_SIGN_IN_AGE_DAYS: 1 });
    later(2 * DAY);
    expect((await mcp((await tool.refresh()).access_token)).error).toBe(TOO_OLD);
    expect((await mcp(env.AUTH_TOKEN!)).status).toBe(200);
    expect((await mcp(dana.token)).status).toBe(200);
  });

  it.each([[undefined], ["yesterday"], [Number.NaN]])("a connection whose recorded sign-in date is %s is refused, even if it cannot be cleared away", async (signedInAt) => {
    const call = async () => {
      const res = await apiHandler.fetch(
        new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { ...bearer(`${dana.id}:grant-1:secret`), Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }),
        env, { ...ctx, auth: { token: `${dana.id}:grant-1:secret` }, props: { userId: dana.id, clientId: "c", ...(signedInAt !== undefined && { signedInAt }) } } as any,
      );
      await res.clone().text();
      return res;
    };
    const revokeGrant = vi.fn().mockRejectedValue(new Error("KV is down"));
    env = { ...env, OAUTH_PROVIDER: { revokeGrant } } as any;
    expect((await call()).status).toBe(200);
    await configure({ MAX_SIGN_IN_AGE_DAYS: 365 });
    (env as any).OAUTH_PROVIDER = { revokeGrant };
    const res = await call();
    expect([res.status, ((await res.json()) as any).error]).toEqual([401, TOO_OLD]);
    expect(revokeGrant.mock.calls).toEqual([["grant-1", dana.id]]);
  });

  it("takes 0 to 365 whole days", async () => {
    for (const value of [-1, 366, 1.5, "7"]) expect((await configure({ MAX_SIGN_IN_AGE_DAYS: value })).status).toBe(400);
    for (const value of [365, 1, 0]) expect((await configure({ MAX_SIGN_IN_AGE_DAYS: value })).status).toBe(200);
  });
});
