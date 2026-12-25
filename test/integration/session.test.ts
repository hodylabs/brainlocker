/**
 * Dashboard sessions, through the real Worker and real SQLite: a cookie is a second way to be
 * someone on the REST API, never on /mcp, and never a fallback for a token that did not resolve.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { NIGHTLY_CLEANUP_ROWS } from "../../src/constants";
import { requireIdentity, requireIdentityForMcp, type Identity } from "../../src/lib/identity";
import { cleanupSignIns, createSession, endSession } from "../../src/lib/session";
import { createMember, removeMember, rotateMemberToken, setMemberSuspended } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as ExecutionContext;
const ORIGIN = "http://localhost";
const DASHBOARD = { "X-SB-Session": "1", Origin: ORIGIN };

let sqlite: SqliteD1;
let env: Env;
let ownerId: string;
let dana: { id: string; token: string };

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV(), ...OIDC_ENV });
  await initializeDatabase(env);
  ownerId = (await ensureTenantBootstrap(env)).ownerUserId;
  const created = await createMember(env, { name: "Dana" });
  dana = { id: created.member.userId, token: created.token };
});
afterEach(() => { vi.restoreAllMocks(); sqlite.close(); });

/** Just the `name=value` a browser would send back. */
const sent = (setCookie: string) => setCookie.split(";")[0];
const link = (userId: string) =>
  env.DB.prepare(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`).bind(userId).run();
const signIn = async (userId = dana.id) => {
  await link(userId);
  return sent((await createSession(env, userId, "oidc"))!.cookie);
};

function request(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  return new Request(`${ORIGIN}${path}`, {
    method, headers: { "Content-Type": "application/json", ...(method === "GET" && { "X-SB-Session": "1" }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const call = (...args: Parameters<typeof request>) => worker.fetch(request(...args), env, ctx);
const codeOf = async (res: Response) => ((await res.json()) as { code?: string }).code;
const row = <T>(sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).first<T>();
const shareOf = async () => (await row<{ v: string }>(`SELECT default_share AS v FROM users WHERE id = ?`, dana.id))!.v;

describe("a session", () => {
  it("reads as the person, and says how they came in", async () => {
    const cookie = await signIn();
    const res = await call("GET", "/team/me", { Cookie: `theme=dark; ${cookie}` });
    expect(res.status).toBe(200);
    expect(((await res.json()) as any).profile.userId).toBe(dana.id);
    const identity = (await requireIdentity(request("GET", "/team/me", { Cookie: cookie }), env)) as Identity;
    expect(identity.auth).toEqual({ via: "session", method: "oidc" });
    expect(identity.companyWorkspaceIds).toHaveLength(1);
  });

  it("is a __Host- cookie for 24 hours, and only its hash is stored", async () => {
    await link(dana.id);
    const { cookie } = (await createSession(env, dana.id, "oidc"))!;
    const [pair, ...attributes] = cookie.split("; ");
    expect(pair.startsWith("__Host-sb_session=")).toBe(true);
    expect(attributes.sort()).toEqual(["HttpOnly", "Max-Age=86400", "Path=/", "SameSite=Lax", "Secure"]);
    const stored = (await row<Record<string, unknown>>(`SELECT * FROM sessions`))!;
    expect(JSON.stringify(stored)).not.toContain(pair.split("=")[1]);
    expect(Number(stored.expires_at) - Number(stored.created_at)).toBe(86_400_000);
  });

  it("is not made for someone suspended, or with no linked sign-in", async () => {
    expect(await createSession(env, dana.id, "oidc")).toBeNull();
    await link(dana.id);
    await setMemberSuspended(env, ownerId, dana.id, true);
    expect(await createSession(env, dana.id, "oidc")).toBeNull();
    expect(await row(`SELECT 1 FROM sessions`)).toBeNull();
  });

  it("through single sign-on counts only for the provider that is set up now, and is not made for another", async () => {
    const cookie = await signIn();
    const before = env;
    env = { ...env, OIDC_ISSUER: "https://new-idp.example" } as Env;
    expect((await call("GET", "/team/me", { Cookie: cookie })).status).toBe(401);
    expect(await createSession(env, dana.id, "oidc")).toBeNull();
    env = before;
    expect((await call("GET", "/team/me", { Cookie: cookie })).status).toBe(200);
  });

  it.each<[string, Record<string, string>]>([
    ["no header", { Origin: ORIGIN }],
    ["another site's Origin", { "X-SB-Session": "1", Origin: "https://evil.example" }],
    ["a sibling port's Origin", { "X-SB-Session": "1", Origin: "http://localhost:8080" }],
    ["no Origin", { "X-SB-Session": "1" }],
    ["an opaque Origin", { "X-SB-Session": "1", Origin: "null" }],
  ])("changes nothing with %s", async (_name, headers) => {
    const cookie = await signIn();
    const res = await call("POST", "/team/me/default-share", { Cookie: cookie, ...headers }, { default: "company" });
    expect(res.status).toBe(403);
    expect(await shareOf()).toBe("");
  });

  it("reads nothing without the header: a link can open a GET, and GET /digest rewrites memories", async () => {
    const cookie = await signIn();
    for (const headers of <Record<string, string>[]>[{ "X-SB-Session": "" }, { "X-SB-Session": "1", Origin: "https://evil.example" }]) {
      for (const path of ["/team/me", "/digest?tag=work"]) {
        expect((await call("GET", path, { Cookie: cookie, ...headers })).status).toBe(403);
      }
    }
  });

  it("changes something with the header and this site's Origin", async () => {
    const res = await call("POST", "/team/me/default-share", { Cookie: await signIn(), ...DASHBOARD }, { default: "company" });
    expect(res.status).toBe(200);
    expect(await shareOf()).toBe("company");
  });

  it("answers a page only as the person it was opened for, since tabs share the cookie", async () => {
    const cookie = await signIn();
    const erin = (await createMember(env, { name: "Erin" })).member.userId;
    expect((await call("GET", "/team/me", { Cookie: cookie, "X-SB-User": dana.id })).status).toBe(200);
    for (const [method, body] of [["GET", undefined], ["POST", { default: "company" }]] as const) {
      const res = await call(method, method === "GET" ? "/team/me" : "/team/me/default-share", { Cookie: cookie, ...DASHBOARD, "X-SB-User": erin }, body);
      expect([res.status, await codeOf(res)]).toEqual([401, "invalid_token"]);
    }
    expect(await shareOf()).toBe("");
    // Whoever holds the cookie now may be suspended. That is not the old page's business.
    await setMemberSuspended(env, ownerId, dana.id, true);
    expect(await codeOf(await call("GET", "/team/me", { Cookie: cookie, "X-SB-User": erin }))).toBe("invalid_token");
    expect(await codeOf(await call("GET", "/team/me", { Cookie: cookie, "X-SB-User": dana.id }))).toBe("suspended");
  });

  it("is never offered to other sites by the CORS headers", async () => {
    const res = await call("OPTIONS", "/team/me/default-share", { Origin: "https://evil.example" });
    expect(res.headers.get("Access-Control-Allow-Headers")).not.toMatch(/x-sb-session/i);
    expect(res.headers.has("Access-Control-Allow-Credentials")).toBe(false);
  });
});

describe("a token beside a session", () => {
  it("needs no header to change something, with or without a cookie", async () => {
    const res = await call("POST", "/team/me/default-share", { Authorization: `Bearer ${dana.token}` }, { default: "company" });
    expect(res.status).toBe(200);
    const both = await call("POST", "/team/me/default-share", { Authorization: `Bearer ${dana.token}`, Cookie: await signIn(ownerId) }, { default: "personal" });
    expect(both.status).toBe(200);
    expect(await shareOf()).toBe("personal");
  });

  it.each(["Bearer wrong", "Bearer ", "Basic abc", ""])("a bad Authorization header (%j) is refused, never swapped for the cookie", async (Authorization) => {
    const res = await call("GET", "/team/me", { Authorization, Cookie: await signIn() });
    expect(res.status).toBe(401);
    expect(await codeOf(res)).toBe("invalid_token");
  });

  it("says via token", async () => {
    const identity = (await requireIdentity(request("GET", "/", { Authorization: `Bearer ${dana.token}` }), env)) as Identity;
    expect(identity.auth).toEqual({ via: "token" });
  });
});

describe("when a session stops working", () => {
  it("after 24 hours", async () => {
    const cookie = await signIn();
    await env.DB.prepare(`UPDATE sessions SET expires_at = ?`).bind(Date.now() - 1).run();
    const res = await call("GET", "/team/me", { Cookie: cookie });
    expect([res.status, await codeOf(res)]).toEqual([401, "invalid_token"]);
  });

  it("after signing out, which clears the cookie", async () => {
    const cookie = await signIn();
    const other = await signIn();
    const out = await endSession(request("POST", "/sign-in/out", { Cookie: cookie }), env);
    expect(out.cookie).toMatch(/^__Host-sb_session=; .*Max-Age=0/);
    expect((await call("GET", "/team/me", { Cookie: cookie })).status).toBe(401);
    expect((await call("GET", "/team/me", { Cookie: other })).status).toBe(200);
  });

  it("when the person is suspended, and it stays ended after they are restored", async () => {
    const cookie = await signIn();
    const batches = sqlite.batches.length;
    await setMemberSuspended(env, ownerId, dana.id, true);
    expect(sqlite.batches.slice(batches).some((b) => b.some((s) => s.includes("suspended = ?")) && b.some((s) => s.includes("UPDATE sessions")))).toBe(true);
    const res = await call("GET", "/team/me", { Cookie: cookie });
    expect([res.status, await codeOf(res)]).toEqual([401, "suspended"]);
    await setMemberSuspended(env, ownerId, dana.id, false);
    expect((await call("GET", "/team/me", { Cookie: cookie })).status).toBe(401);
  });

  it("when the person is removed", async () => {
    const cookie = await signIn();
    await removeMember(env, ownerId, dana.id);
    const res = await call("GET", "/team/me", { Cookie: cookie });
    expect([res.status, await codeOf(res)]).toEqual([401, "removed"]);
    expect((await row<{ expires_at: number }>(`SELECT expires_at FROM sessions`))!.expires_at).toBe(0);
  });

  it("when their token is reset", async () => {
    const cookie = await signIn();
    const mine = await signIn(ownerId);
    await rotateMemberToken(env, dana.id, ownerId);
    expect((await call("GET", "/team/me", { Cookie: cookie })).status).toBe(401);
    expect((await call("GET", "/team/me", { Cookie: mine })).status).toBe(200);
  });

  it("and with it the devices registered for notifications, which a stolen token could have added", async () => {
    const register = async (userId: string) => env.DB.prepare(
      `INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, created_at)
       SELECT ?1, w.id, ?1, '{}', 0 FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = ?2`,
    ).bind(crypto.randomUUID(), userId).run();
    const devices = async () => (await row<{ n: number }>(`SELECT COUNT(*) AS n FROM push_subscriptions`))!.n;
    await register(ownerId);
    for (const end of [
      () => rotateMemberToken(env, dana.id, ownerId),
      () => setMemberSuspended(env, ownerId, dana.id, true),
      () => removeMember(env, ownerId, dana.id),
    ]) {
      await register(dana.id);
      expect(await devices()).toBe(2);
      await end();
      expect(await devices()).toBe(1);
    }
    await expect(setMemberSuspended(env, "someone", ownerId, true)).rejects.toMatchObject({ status: 403, code: "owner_protected" });
    expect(await devices()).toBe(1);
  });

  it("but not when the suspension or removal was refused", async () => {
    const mine = await signIn(ownerId);
    await expect(setMemberSuspended(env, "someone", ownerId, true)).rejects.toMatchObject({ status: 403, code: "owner_protected" });
    await expect(removeMember(env, "someone", ownerId)).rejects.toMatchObject({ status: 403, code: "owner_protected" });
    expect((await call("GET", "/team/me", { Cookie: mine })).status).toBe(200);
  });
});

describe("/mcp", () => {
  const post = (headers: Record<string, string>) =>
    request("POST", "/mcp", { Accept: "application/json, text/event-stream", ...headers }, { jsonrpc: "2.0", id: 1, method: "tools/list" });

  it("does not accept a cookie", async () => {
    const Cookie = await signIn();
    expect((await worker.fetch(post({ Cookie, ...DASHBOARD }), env, ctx)).status).toBe(401);
    // The provider refuses the request above before our code runs, so ask our own check as well.
    const direct = await requireIdentityForMcp(post({ Cookie, ...DASHBOARD }), env);
    expect((direct as Response).status).toBe(401);
  });

  it("says token for a token and grant for a connection made through OAuth", async () => {
    const via = async (Authorization: string, userId?: string) => ((await requireIdentityForMcp(post({ Authorization }), env, userId)) as Identity).auth;
    expect(await via(`Bearer ${dana.token}`, dana.id)).toEqual({ via: "token" });
    expect(await via(`Bearer ${env.AUTH_TOKEN}`, "owner")).toEqual({ via: "token" });
    expect(await via("Bearer a:b:c", dana.id)).toEqual({ via: "grant" });
    // The owner's password still works here after someone reset the owner's token; it is still a token.
    await rotateMemberToken(env, ownerId, ownerId);
    expect(await via(`Bearer ${env.AUTH_TOKEN}`, "owner")).toEqual({ via: "token" });
  });
});

describe("with the OIDC settings absent", () => {
  it("a cookie changes nothing about the answer; it alone pays for the reads that find sign-in off", async () => {
    const cookie = await signIn();
    const off = { ...env, OIDC_ISSUER: undefined } as Env;
    const ask = async (headers: Record<string, string>, method = "GET") => {
      const before = sqlite.issued.length;
      const res = await worker.fetch(request(method, "/team/me/default-share", headers, method === "GET" ? undefined : { default: "company" }), off, ctx);
      return { status: res.status, headers: [...res.headers], body: await res.text(), queries: sqlite.issued.length - before };
    };
    const [withCookie, without] = [await ask({ Cookie: cookie }, "POST"), await ask({}, "POST")];
    expect({ ...withCookie, queries: 0 }).toEqual({ ...without, queries: 0 });
    expect(withCookie.status).toBe(401);
    // The cookie is read before the saved settings, so a request without one never reads them (src/lib/session.ts sessionHash).
    // With one, twice two reads, the saved settings and whether it is a passkey's session: resolving it, then classifying the refusal (identity.ts unauthorized).
    expect([without.queries, withCookie.queries]).toEqual([0, 4]);
  });
});

describe("the cost of a token request", () => {
  it("is the same with the settings absent or present, cookie or none", async () => {
    const queries = async (e: Env, headers: Record<string, string>) => {
      const before = sqlite.issued.length;
      await requireIdentity(request("GET", "/team/me", { Authorization: `Bearer ${dana.token}`, ...headers }), e);
      return sqlite.issued.slice(before);
    };
    const off = { ...env, OIDC_ISSUER: undefined } as Env;
    expect(await queries(off, {})).toEqual(["BATCH"]);
    expect(await queries(env, { Cookie: await signIn() })).toEqual(["BATCH"]);
  });
});

describe("nightly cleanup", () => {
  const expire = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'oidc', 0, ?)`).bind(`old-${i}`, dana.id, i).run();
    }
  };
  const count = async () => (await row<{ n: number }>(`SELECT COUNT(*) AS n FROM sessions`))!.n;

  it("drops more than a day's expired sessions and keeps live ones, for one query", async () => {
    const cookie = await signIn();
    await expire(300);
    const nightCost = async (e: Env) => {
      const before = sqlite.issued.length;
      const { rowsWritten } = await runNightlyCleanup(e);
      expect(rowsWritten).toBeLessThanOrEqual(NIGHTLY_CLEANUP_ROWS);
      return { queries: sqlite.issued.length - before, rowsWritten };
    };
    // With OIDC off too: a passkey needs none, and leaves the same rows.
    const off = await nightCost({ ...env, OIDC_ISSUER: undefined } as Env);
    expect(off.rowsWritten).toBe(900);
    expect(await count()).toBe(1);
    await expire(300);
    expect(await nightCost(env)).toEqual(off);
    expect(await count()).toBe(1);
    expect((await call("GET", "/team/me", { Cookie: cookie })).status).toBe(200);
  });

  it("stays inside what the night has left", async () => {
    await expire(50);
    expect(await cleanupSignIns(env, 120)).toBe(30);
    expect(await count()).toBe(40);
    const before = sqlite.issued.length;
    expect(await cleanupSignIns(env, 8)).toBe(0);
    expect(sqlite.issued.length).toBe(before);
  });
});
