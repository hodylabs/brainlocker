/** What an old key that keeps trying costs, and whom it must never touch (src/lib/refused-lately.ts). Through the whole Worker, with the real OAuth library. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { hashToken } from "../../src/lib/identity";
import { forgetRefusals, MOST_REMEMBERED, REFUSALS, refusalsRemembered, REPEAT_MS } from "../../src/lib/refused-lately";
import { createMember, setMemberSuspended } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { OAUTH_NO_EXPIRY_MIGRATION_KEY } from "../../src/oauth/no-expiry-migration";
import { SPENT_CODES_KEPT_KEY } from "../../src/passkeys/setup";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const OFFICE = "192.0.2.1";
let sqlite: ReturnType<typeof makeSqliteD1>;
let env: Env;
let statements: number;
let kvReads: number;
let ownerId: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-24T18:00:00Z"));
  resetDatabaseInit();
  forgetRefusals();
  sqlite = makeSqliteD1();
  const db = sqlite.db as unknown as Env["DB"];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => { statements++; return prepare(sql); };
  const kv = makeMemoryKV();
  const get = kv.get as any;
  env = makeTestEnv(undefined, { DB: db, OAUTH_KV: { ...kv, get: (k: string, o?: any) => { kvReads++; return get(k, o?.type ?? o); } } as unknown as KVNamespace });
  await kv.put(OAUTH_NO_EXPIRY_MIGRATION_KEY, "done");
  await kv.put(SPENT_CODES_KEPT_KEY, "done");
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  ownerId = (await env.DB.prepare(`SELECT id FROM users WHERE token_hash = ?`).bind(await hashToken(env.AUTH_TOKEN!)).first<{ id: string }>())!.id;
});
afterEach(() => { vi.useRealTimers(); sqlite.close(); });

async function ask(token: string, path = "/count", init: RequestInit = {}) {
  statements = kvReads = 0;
  const later: Promise<unknown>[] = [];
  const res = await worker.fetch(new Request(ORIGIN + path, { ...init, headers: { ...(token && { Authorization: `Bearer ${token}` }), "CF-Connecting-IP": OFFICE, ...init.headers } }), env,
    { waitUntil: (p: Promise<unknown>) => later.push(p), passThroughOnException() {} } as unknown as ExecutionContext);
  await Promise.allSettled(later);
  return { status: res.status, challenge: res.headers.get("WWW-Authenticate"), body: await res.text(), statements, kvReads };
}
const askMcp = (token: string) => ask(token, "/mcp", {
  method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
/** The owner makes a key that may only read. */
const readKey = async () => JSON.parse((await ask(env.AUTH_TOKEN!, "/script-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Notes", scopes: ["read"], locker: "personal" }) })).body).key as string;
const often = async (n: number, one: () => Promise<{ status: number }>) => { for (let i = 0; i < n; i++) expect((await one()).status).toBe(401); };

it.each([["a token", "old-token"], ["a script key", "sbk_old"]])("%s that is refused again and again gets the same answer without the database, and is looked up once a minute", async (_what, token) => {
  const first = await ask(token);
  expect([first.status, first.statements > 0]).toEqual([401, true]);
  await often(REFUSALS - 2, () => ask(token));
  expect((await ask(token)).statements).toBeGreaterThan(0);
  expect(await ask(token)).toEqual({ ...first, statements: 0, kvReads: 0 });

  vi.advanceTimersByTime(REPEAT_MS);
  expect((await ask(token)).statements).toBeGreaterThan(0);
  expect((await ask(token)).statements).toBe(0);
});

it("says the same on /mcp, with what makes an AI app sign in again", async () => {
  const first = await askMcp("old-token");
  await often(REFUSALS - 1, () => askMcp("old-token"));
  const again = await askMcp("old-token");
  expect(again).toEqual({ ...first, statements: 0, kvReads: 0 });
  expect([again.status, again.challenge]).toEqual([401, expect.stringContaining("resource_metadata")]);
});

it("an app's own access token is always looked up: a new one can take a moment to arrive", async () => {
  await often(REFUSALS + 1, () => askMcp("person:grant:secret"));
  expect((await askMcp("person:grant:secret")).kvReads).toBeGreaterThan(0);
  expect(refusalsRemembered()).toBe(0);
});

it("starts again each hour, because failed sign-ins are counted by the hour and the warning needs its number", async () => {
  vi.setSystemTime(new Date("2026-12-24T18:59:50Z"));
  await often(REFUSALS, () => ask("old-token"));
  expect((await ask("old-token")).statements).toBe(0);
  vi.setSystemTime(new Date("2026-12-24T19:00:00Z"));
  for (let i = 0; i < REFUSALS; i++) expect((await ask("old-token")).statements).toBeGreaterThan(0);
  expect((await ask("old-token")).statements).toBe(0);
});

it("slow failures are never answered from memory", async () => {
  for (let i = 0; i < REFUSALS + 5; i++) {
    expect((await ask("old-token")).statements).toBeGreaterThan(0);
    vi.advanceTimersByTime(REPEAT_MS / 10);
  }
});

it("nobody at the same address is touched, whatever fails there", async () => {
  const { member, token } = await createMember(env, { name: "Ada" });
  const key = await readKey();
  await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 1, ?)`).bind(await hashToken("session"), member.userId, Date.now() + 86_400_000).run();
  await often(REFUSALS * 3, () => ask("old-token"));
  for (let i = 0; i < REFUSALS * 3; i++) expect((await ask(`guess-${i}`)).status).toBe(401);
  for (const good of [env.AUTH_TOKEN!, token, key]) expect((await ask(good)).status).toBe(200);
  expect((await ask("", "/count", { headers: { Cookie: "__Host-sb_session=session", "X-SB-Session": "1", Origin: ORIGIN } })).status).toBe(200);
  expect((await askMcp(env.AUTH_TOKEN!)).status).toBe(200);
  expect((await ask(token + "x")).status).toBe(401);
});

it("a script key that fails where it may not go still works where it may", async () => {
  const key = await readKey();
  await often(REFUSALS + 1, () => ask(key, "/capture", { method: "POST", body: JSON.stringify({ content: "x" }) }));
  expect((await ask(key)).status).toBe(200);
});

it("a restored person is back within a minute, and a suspended one keeps the message that says so", async () => {
  const { member, token } = await createMember(env, { name: "Ada" });
  await setMemberSuspended(env, ownerId, member.userId, true);
  await often(REFUSALS, () => ask(token));
  const told = await ask(token);
  expect([told.statements, JSON.parse(told.body).code]).toEqual([0, "suspended"]);
  await setMemberSuspended(env, ownerId, member.userId, false);
  vi.advanceTimersByTime(REPEAT_MS);
  expect((await ask(token)).status).toBe(200);
});

it("remembers a limited number, and no key itself", async () => {
  for (let i = 0; i < MOST_REMEMBERED + 5; i++) await ask(`guess-${i}`);
  expect(refusalsRemembered()).toBe(MOST_REMEMBERED);
});
