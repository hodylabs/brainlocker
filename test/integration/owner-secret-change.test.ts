/**
 * AUTH_TOKEN is a deployment secret, but it is one person's password. These tests change it, and the
 * owner, the way a deployment does (a new isolate with another secret), and ask who it opens.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// vitest.setup.ts swaps the OAuth library for a pass-through; this file needs the real one.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { resolveExportToken } from "../../src/lib/export-tokens";
import { hashToken, type Identity } from "../../src/lib/identity";
import { createMember, removeMember, rotateMemberToken } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { tokenSignInError } from "../../src/lib/token-sign-in";
import { mayChangeSettings } from "../../src/routes/settings";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const REDIRECT = "https://tool.example/callback";
const VERIFIER = "v".repeat(64);
const OLD = "old-owner-password";
const NEW = "new-owner-password";
const OIDC = { OIDC_ISSUER: "https://id.example", OIDC_CLIENT_ID: "client", OIDC_CLIENT_SECRET: "s".repeat(32) };

let sqlite: SqliteD1;
let env: Env;
let owner: string;
let ada: { id: string; token: string };
let clock = 0;
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

/** A fresh isolate, as after a deploy: nothing remembered, and perhaps another secret. */
async function restart(secret: string | undefined): Promise<Env> {
  vi.setSystemTime(Date.UTC(2026, 11, 17) + ++clock * 60_000);
  resetDatabaseInit();
  const fresh = { ...env, AUTH_TOKEN: secret, DB: Object.create(sqlite.db as object) } as Env;
  await initializeDatabase(fresh);
  await ensureTenantBootstrap(fresh);
  return fresh;
}
const rows = async (sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<any>()).results;
const send = (e: Env, method: string, path: string, init: RequestInit = {}) =>
  worker.fetch(new Request(new URL(path, ORIGIN), { method, redirect: "manual", ...init }), e, ctx);
const bearer = (token: string) => ({ Authorization: `Bearer ${token}`, "Content-Type": "application/json" });
async function rest(e: Env, token: string) {
  const res = await send(e, "GET", "/team/me", { headers: bearer(token) });
  return res.status === 200 ? ((await res.json()) as any).profile.userId : res.status;
}
async function mcp(e: Env, token: string) {
  const res = await send(e, "POST", "/mcp", {
    headers: { ...bearer(token), Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await res.text();
  return res.status;
}
async function tool(e: Env) {
  const made = await send(e, "POST", "/oauth/register", {
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" }),
  });
  const { client_id } = (await made.json()) as any;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "s", scope: "" });
  return { client_id, query };
}
/** Approves a tool on the sign-in page with this password: its access token, or the page's status when refused. */
async function approve(e: Env, password: string): Promise<string | number> {
  const { client_id, query } = await tool(e);
  const page = await send(e, "POST", `/oauth/authorize?${query}`, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }) });
  if (page.status !== 302) return page.status;
  const code = new URL(page.headers.get("Location")!).searchParams.get("code")!;
  const got = await send(e, "POST", "/oauth/token", {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER }),
  });
  return ((await got.json()) as any).access_token;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = 0;
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, AUTH_TOKEN: OLD });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  env = await restart(OLD);
  owner = (await ensureTenantBootstrap(env)).ownerUserId;
  vi.setSystemTime(Date.UTC(2026, 11, 17) + ++clock * 60_000);
  const made = await createMember(env, { name: "Ada", role: "admin" });
  ada = { id: made.member.userId, token: made.token };
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); sqlite.close(); });

describe("the secret is changed", () => {
  it("the old one stops and the new one works, on the API, for AI tools and on the sign-in page", async () => {
    const now = await restart(NEW);
    expect([await rest(now, OLD), await mcp(now, OLD), await approve(now, OLD)]).toEqual([401, 401, 401]);
    expect(await rest(now, NEW)).toBe(owner);
    expect(await mcp(now, NEW)).toBe(200);
    expect(await mcp(now, (await approve(now, NEW)) as string)).toBe(200);
  });

  it("ends what someone who knew the old one could have made with it", async () => {
    const { token: issued } = await rotateMemberToken(env, owner, owner);
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('x', 'x', 'h', '["t"]', ?, 1)`).bind(owner),
      env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 's', ?, 1)`).bind(owner),
      env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('c', ?, 'oidc', 1, 99999999999999)`).bind(owner),
    ]);
    const now = await restart(NEW);
    expect(await rest(now, issued)).toBe(401);
    expect(await rows(`SELECT id FROM export_tokens WHERE revoked_at IS NULL`)).toEqual([]);
    expect(await rows(`SELECT user_id FROM user_identities`)).toEqual([]);
    expect(await rows(`SELECT expires_at FROM sessions`)).toEqual([{ expires_at: 0 }]);
  });

  it("an export token made under the old one is refused on the very first request of a new instance", async () => {
    const { companyWorkspaceId } = await ensureTenantBootstrap(env);
    await env.DB.prepare(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('x', 'x', ?, ?, ?, 1)`)
      .bind(await hashToken("sbx_backup"), JSON.stringify([companyWorkspaceId]), owner).run();
    const backup = new Request(`${ORIGIN}/export`, { headers: bearer("sbx_backup") });
    expect(await resolveExportToken(backup, env)).toEqual({ teamIds: [companyWorkspaceId], closedLockers: [] });
    vi.setSystemTime(Date.UTC(2026, 11, 17) + ++clock * 60_000);
    // Not restart(), which would already have noticed the change.
    resetDatabaseInit();
    expect(await resolveExportToken(backup, { ...env, AUTH_TOKEN: NEW, DB: Object.create(sqlite.db as object) } as Env)).toBeNull();
  });

  it("an instance that still has the old one does not bring it back", async () => {
    await restart(NEW);
    const stale = await restart(OLD);
    expect([await rest(stale, OLD), await mcp(stale, OLD), await approve(stale, OLD)]).toEqual([401, 401, 401]);
    expect(await rest(await restart(NEW), NEW)).toBe(owner);
  });
});

describe("a secret that was used before is put back", () => {
  it("opens nobody, says why to whoever holds it and to nobody else, and a new one opens the owner's account", async () => {
    await restart(NEW);
    const log = vi.mocked(console.error);
    log.mockClear();
    const now = await restart(OLD);
    expect(log.mock.calls.join()).toContain("was replaced earlier");
    const said = async (method: string, path: string, token: string) => ((await (await send(now, method, path, { headers: bearer(token) })).json()) as any);
    for (const [method, path] of [["GET", "/team/me"], ["POST", "/oauth/revoke-all"]]) {
      expect((await said(method, path, OLD)).error, path).toContain("never used here before");
      expect(await said(method, path, "wrong"), path).toMatchObject({ error: "Unauthorized", code: "invalid_token" });
    }
    const { query } = await tool(now);
    const page = async (password: string) => (await send(now, "POST", `/oauth/authorize?${query}`, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }) })).text();
    expect(await page(OLD)).toContain("never used here before");
    expect(await page("wrong")).not.toContain("never used here before");
    expect(await rest(await restart("third-owner-password"), "third-owner-password")).toBe(owner);
  });
});

describe("the secret stays the same", () => {
  it("a restart changes nothing", async () => {
    const before = await rows(`SELECT * FROM users ORDER BY id`);
    const now = await restart(OLD);
    expect((await rows(`SELECT * FROM users ORDER BY id`)).map((u: any) => u.token_hash)).toEqual(before.map((u: any) => u.token_hash));
    expect(await rows(`SELECT user_id FROM owner_secrets`)).toEqual([{ user_id: owner }]);
    expect(await rest(now, OLD)).toBe(owner);
  });

  it("works beside the token a reset gave the owner", async () => {
    const { token: issued } = await rotateMemberToken(env, owner, owner);
    expect([await rest(env, OLD), await rest(env, issued)]).toEqual([owner, owner]);
    expect(await mcp(env, OLD)).toBe(200);
  });
});

/** One of everything an owner can lose to a changed secret. */
async function everythingOfTheOwner() {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('x', 'x', 'h', '["t"]', ?, 1)`).bind(owner),
    env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 's', ?, 1)`).bind(owner),
    env.DB.prepare(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('p', 'c', ?, 'brain.example', 'k', 0, 'Phone', 1)`).bind(owner),
    env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('c', ?, 'passkey', 1, 99999999999999)`).bind(owner),
    env.DB.prepare(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES ('v', ?, ?, 99999999999999)`).bind(ada.id, owner),
  ]);
}
/** Every table a changed secret writes to. */
const signInRows = async () => JSON.stringify(await Promise.all(
  ["users", "owner_secrets", "export_tokens", "user_identities", "passkeys", "sessions", "sign_in_invites"].map((t) => rows(`SELECT * FROM ${t} ORDER BY 1`)),
));

describe("the secret is the example upstream published", () => {
  const EXAMPLE = "your_memorable_token_here";
  const all = async (e: Env, token: string) => [await rest(e, token), await mcp(e, token), await approve(e, token)];
  // Both have run on it before: here, or on an upstream install that has just moved over and has no owner_secrets yet.
  it.each([["here", EXAMPLE, true], ["on upstream", EXAMPLE, false], ["with spaces", ` ${EXAMPLE} `, true]])("used before %s: opens nothing and says why, and a real one ends what was made with it", async (_, secret, recorded) => {
    await env.DB.prepare(`UPDATE users SET token_hash = ? WHERE id = ?`).bind(await hashToken(EXAMPLE), owner).run();
    await env.DB.prepare(`DELETE FROM owner_secrets`).run();
    if (recorded) await env.DB.prepare(`INSERT INTO owner_secrets (hash, user_id, created_at) VALUES (?, ?, 1)`).bind(await hashToken(EXAMPLE), owner).run();
    await everythingOfTheOwner();
    const log = vi.mocked(console.error);
    log.mockClear();
    const now = await restart(secret);
    expect(await all(now, EXAMPLE)).toEqual([401, 401, 401]);
    expect(log.mock.calls.join()).toContain("AUTH_TOKEN counts as not set");
    expect(await rows(`SELECT expires_at FROM sessions`)).toEqual([{ expires_at: 99999999999999 }]);
    const real = await restart(NEW);
    expect(await rest(real, NEW)).toBe(owner);
    expect(await all(real, EXAMPLE)).toEqual([401, 401, 401]);
    expect(await rows(`SELECT expires_at FROM sessions`)).toEqual([{ expires_at: 0 }]);
  });

  it("whoever types it is told so, in the same words whatever the real one is and whoever it was stored for", async () => {
    const told = async (e: Env) => {
      const { query } = await tool(e);
      const page = await send(e, "POST", `/oauth/authorize?${query}`, { headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password: EXAMPLE }) });
      const said = /This is the published example value[^<]*/.exec(await page.text())?.[0];
      const api = await send(e, "GET", "/team/me", { headers: bearer(EXAMPLE) });
      return [page.status, said, api.status, await api.json()];
    };
    const text = "This is the published example value and no longer works. Set your own AUTH_TOKEN.";
    const answer = [401, text, 401, { ok: false, error: text, code: "example_token" }];
    expect(await told(await restart(NEW))).toEqual(answer);
    expect(await told(await restart(EXAMPLE))).toEqual(answer);
    expect(await told(await restart(undefined))).toEqual(answer);
    // Not "suspended": that would say whose it was.
    await env.DB.prepare(`UPDATE users SET token_hash = ?, suspended = 1 WHERE id = ?`).bind(await hashToken(EXAMPLE), ada.id).run();
    expect(await told(await restart(NEW))).toEqual(answer);
  });

  it("counts as a guess like any other short key", async () => {
    const now = await restart(NEW);
    const from = async (token: string) => (await send(now, "GET", "/team/me", { headers: { ...bearer(token), "CF-Connecting-IP": "192.0.2.77" } })).status;
    for (let i = 0; i < 10; i++) expect(await from(`guess-${i}`)).toBe(401);
    expect(await from(EXAMPLE)).toBe(429);
  });

  it("put in place of a real one: ends nothing, as an empty one", async () => {
    await everythingOfTheOwner();
    const before = await signInRows();
    expect(await all(await restart(EXAMPLE), EXAMPLE)).toEqual([401, 401, 401]);
    expect(await rows(`SELECT hash FROM owner_secrets`)).toEqual([{ hash: await hashToken(OLD) }]);
    expect(await signInRows()).toBe(before);
  });
});

describe("the secret is missing", () => {
  it.each([["deleted", undefined], ["empty", ""], ["only spaces", "   "]])("%s: ends nothing, and is nobody's password", async (_, secret) => {
    await everythingOfTheOwner();
    const before = await signInRows();
    const now = await restart(secret);
    expect(await signInRows()).toBe(before);
    for (const guess of ["undefined", "null", "", "   ", String(secret)]) {
      expect([await rest(now, guess), await mcp(now, guess), await approve(now, guess)], guess).toEqual([401, 401, 401]);
      for (const path of ["/oauth/revoke-all", "/migration/reset"]) expect((await send(now, "POST", path, { headers: bearer(guess) })).status, path).toBe(401);
    }
    expect(await signInRows()).toBe(before);
    expect(await rest(now, ada.token)).toBe(ada.id);
  });

  it("a new brain without one starts, opens for nobody, and a first secret added later ends nothing", async () => {
    sqlite.close();
    sqlite = makeSqliteD1();
    const now = await restart(undefined);
    env = now;
    owner = (await ensureTenantBootstrap(now)).ownerUserId;
    const [{ token_hash }] = await rows(`SELECT token_hash FROM users`);
    for (const guess of ["undefined", "", "null"]) {
      expect(token_hash).not.toBe(await hashToken(guess));
      expect(await rest(now, guess), guess).toBe(401);
    }
    expect(await rows(`SELECT * FROM owner_secrets`)).toEqual([]);
    ada = { id: owner, token: "" };
    await everythingOfTheOwner();
    const kept = async () => JSON.stringify(await Promise.all(["users", "export_tokens", "user_identities", "passkeys", "sessions", "sign_in_invites"].map((t) => rows(`SELECT * FROM ${t}`))));
    const before = await kept();
    await restart(NEW);
    expect(await kept()).toBe(before);
    expect(await rows(`SELECT user_id FROM owner_secrets`)).toEqual([{ user_id: owner }]);
  });
});

describe("the owner leaves and another admin takes over", () => {
  async function leave() {
    const approved = (await approve(env, OLD)) as string;
    expect(await mcp(env, approved)).toBe(200);
    await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(owner).run(); // the owner cannot be removed
    while (!(await removeMember(env, ada.id, owner)).done) { /* a page at a time */ }
    return approved;
  }

  it("the secret they know opens nobody's account, before and after a restart, and their tools stop", async () => {
    const approved = await leave();
    for (const now of [env, await restart(OLD)]) {
      expect([await rest(now, OLD), await mcp(now, OLD), await approve(now, OLD)]).toEqual([401, 401, 401]);
      expect(await mcp(now, approved)).toBe(401);
      expect(await rest(now, ada.token)).toBe(ada.id);
    }
    expect((await ensureTenantBootstrap(await restart(OLD))).ownerUserId).toBe(ada.id);
  });

  it("they cannot link a sign-in of their own to the new owner, or run what only the owner may", async () => {
    await leave();
    const now = { ...(await restart(OLD)), ...OIDC } as Env;
    expect((await send(now, "POST", "/sign-in/link", { headers: bearer(OLD) })).status).toBe(401);
    for (const path of ["/oauth/revoke-all", "/migration/reset"]) expect((await send(now, "POST", path, { headers: bearer(OLD) })).status, path).toBe(401);
    expect((await send(now, "POST", "/team/members/unlink", { headers: bearer(OLD), body: JSON.stringify({ id: ada.id }) })).status).toBe(401);
  });

  it("an instance that remembers the one who left asks again who may change sign-in and settings", async () => {
    const may = async (userId: string) => {
      const auth = { userId, auth: { via: "session" } } as unknown as Identity;
      const asked = new Request(ORIGIN);
      return [(await tokenSignInError(asked, env, auth, "nonsense"))?.status, await mayChangeSettings(asked, env, auth)];
    };
    expect([await may(owner), await may(ada.id)]).toEqual([[400, true], [403, false]]);
    await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(owner).run();
    expect((await ensureTenantBootstrap(env)).ownerUserId).toBe(owner);
    expect([await may(owner), await may(ada.id)]).toEqual([[403, false], [400, true]]);
  });

  it("a secret changed while their data is still being deleted is the new owner's", async () => {
    await env.DB.prepare(`UPDATE users SET removed_at = 1 WHERE id = ?`).bind(owner).run();
    expect(await rest(await restart(NEW), NEW)).toBe(ada.id);
  });

  it("a changed secret is the new owner's everywhere, and their own token and sign-in stay", async () => {
    await leave();
    await restart(OLD);
    await env.DB.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 's', ?, 1)`).bind(ada.id).run();
    const now = await restart(NEW);
    expect([await rest(now, NEW), await rest(now, ada.token)]).toEqual([ada.id, ada.id]);
    expect(await mcp(now, NEW)).toBe(200);
    expect(await mcp(now, (await approve(now, NEW)) as string)).toBe(200);
    expect(await rest(now, OLD)).toBe(401);
    expect(await rows(`SELECT user_id FROM user_identities`)).toEqual([{ user_id: ada.id }]);
  });
});

describe("a brain from before the secret was recorded", () => {
  const forget = () => env.DB.prepare(`DELETE FROM owner_secrets`).run();

  it("records the owner and changes nothing", async () => {
    await forget();
    expect(await rest(await restart(OLD), OLD)).toBe(owner);
    expect(await rows(`SELECT user_id, hash FROM owner_secrets`)).toEqual([{ user_id: owner, hash: await hashToken(OLD) }]);
  });

  it("gives it to the one who left, not to the one who took over", async () => {
    await env.DB.prepare(`UPDATE users SET role = 'member' WHERE id = ?`).bind(owner).run(); // the owner cannot be removed
    while (!(await removeMember(env, ada.id, owner)).done) { /* a page at a time */ }
    await forget();
    const now = await restart(OLD);
    expect([await rest(now, OLD), await mcp(now, OLD), await approve(now, OLD)]).toEqual([401, 401, 401]);
    expect(await rest(await restart(NEW), NEW)).toBe(ada.id);
  });

  it("where the secret had already been changed once: works, and the next change is followed", async () => {
    await forget();
    const now = await restart(NEW);
    expect(await rest(now, NEW)).toBe(owner);
    const later = await restart("third-password");
    expect([await rest(later, OLD), await rest(later, NEW), await rest(later, "third-password")]).toEqual([401, 401, owner]);
  });
});
