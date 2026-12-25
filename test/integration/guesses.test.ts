/** Guessing AUTH_TOKEN (src/lib/guesses.ts): who is slowed, who never is, and that the answer gives nothing away. Through the whole Worker, with the real OAuth library. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker, { resolveExternalToken } from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { forgetGuesses, TOO_MANY_TRIES, TRIES, WAIT_MS } from "../../src/lib/guesses";
import { hashToken } from "../../src/lib/identity";
import { cleanupSignIns } from "../../src/lib/session";
import { forgetRefusals } from "../../src/lib/refused-lately";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { OAUTH_NO_EXPIRY_MIGRATION_KEY } from "../../src/oauth/no-expiry-migration";
import { SPENT_CODES_KEPT_KEY } from "../../src/passkeys/setup";
import { MANY_FAILED, WARNING_KINDS } from "../../src/warnings/known";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const [OFFICE, HOME, ELSEWHERE] = ["192.0.2.1", "198.51.100.7", "203.0.113.9"];
const SHORT = "blue-door";
const LONG = "k".repeat(16) + "Z9".repeat(16);
let sqlite: ReturnType<typeof makeSqliteD1>;
let env: Env;
let statements: number;
let kvUses: number;

async function start(secret: string | undefined, tokens = "on") {
  sqlite?.close();
  resetDatabaseInit();
  freshCopy();
  sqlite = makeSqliteD1();
  const db = sqlite.db as unknown as Env["DB"];
  const prepare = db.prepare.bind(db);
  db.prepare = (sql: string) => { statements++; return prepare(sql); };
  const kv = makeMemoryKV();
  const counted = Object.fromEntries((["get", "put", "list", "delete"] as const).map((name) => [name, (...args: any[]) => { kvUses++; return (kv as any)[name](...(name === "get" ? [args[0], args[1]?.type ?? args[1]] : args)); }]));
  env = makeTestEnv(undefined, { DB: db, AUTH_TOKEN: secret, OAUTH_KV: { ...kv, ...counted } as unknown as KVNamespace } as any);
  await kv.put(OAUTH_NO_EXPIRY_MIGRATION_KEY, "done");
  await kv.put(SPENT_CODES_KEPT_KEY, "done");
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  if (tokens === "off") await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_SIGN_IN', 'off', '', 0) ON CONFLICT (name) DO UPDATE SET value = 'off'`).run();
}
/** Another running copy of the Worker: it remembers nothing. */
const freshCopy = () => { forgetGuesses(); forgetRefusals(); };

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-25T18:00:00Z"));
  await start(SHORT);
});
afterEach(() => { vi.useRealTimers(); sqlite.close(); sqlite = undefined as any; });

async function ask(token: string, from: string | null = OFFICE, path = "/count", init: RequestInit = {}) {
  statements = kvUses = 0;
  const later: Promise<unknown>[] = [];
  const res = await worker.fetch(new Request(ORIGIN + path, { ...init, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(from && { "CF-Connecting-IP": from }), ...init.headers } }), env,
    { waitUntil: (p: Promise<unknown>) => later.push(p), passThroughOnException() {} } as unknown as ExecutionContext);
  await Promise.allSettled(later);
  return { status: res.status, wait: res.headers.get("Retry-After"), body: await res.text(), statements, kvUses };
}
const mcp = (token: string, from = OFFICE) => ask(token, from, "/mcp", {
  method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
/** The form an AI app opens, where a token can be typed. */
async function appForm() {
  const { client_id } = JSON.parse((await ask("", HOME, "/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "App", redirect_uris: ["https://app.example/cb"], token_endpoint_auth_method: "none" }) })).body);
  const query = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://app.example/cb", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "s" });
  return (password: string, from: string, headers = {}) => ask("", from, `/oauth/authorize?${query}`, { method: "POST", body: new URLSearchParams({ password }), headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers } });
}
let round = 0;
/** Somebody tries keys nobody has, as many as are looked at in a minute and one more. */
const guess = async (from = OFFICE, how: (token: string, from: string) => Promise<{ status: number }> = ask) => {
  round++;
  const got: number[] = [];
  for (let i = 0; i <= TRIES; i++) got.push((await how(`guess-${round}-${i}`, from)).status);
  return got;
};
const SLOWED = [...Array(TRIES).fill(401), 429];
const places = async () => (await env.DB.prepare(`SELECT name, value, updated_by FROM sign_in_state WHERE name LIKE 'OWNER_PLACE%'`).all()).results;

it("many different short keys from one place are refused unread after some, everywhere, for a minute", async () => {
  expect(await guess()).toEqual(SLOWED);
  for (const [how, path] of [["GET", "/list"], ["POST", "/capture"], ["GET", "/export"], ["GET", "/sign-in/token-status"], ["GET", "/scim/v2/Users"]] as const) {
    expect([path, await ask("another", OFFICE, path, { method: how })]).toMatchObject([path, { status: 429, wait: "60", body: JSON.stringify({ ok: false, error: TOO_MANY_TRIES, code: "too_many_tries" }, null, 2), kvUses: 0 }]);
  }
  expect((await mcp("another")).status).toBe(429);
  vi.advanceTimersByTime(WAIT_MS);
  expect((await ask("another")).status).toBe(401);
});

it("on /mcp alone too, and in the form an AI app opens", async () => {
  expect(await guess(OFFICE, mcp)).toEqual(SLOWED);
  const form = await appForm();
  expect(await guess(HOME, form)).toEqual(SLOWED);
  const [right, wrong] = [await form(SHORT, HOME), await form("wrong", HOME)];
  expect([right.status, right.wait, right.body]).toEqual([429, "60", wrong.body]);
  expect(right.body).toContain(TOO_MANY_TRIES);
});

/** Every way to write the header that the OAuth library reads a key from, and some it does not. */
const WRITTEN = ["bearer X", "BEARER X", "bEaReR X", "Bearer\tX", "Bearer \t  X", "bearer\t\tX", "Bearer X, Bearer other", "Basic X", "X"];
const wrote = (how: string, token: string) => ({ Authorization: how.replace("X", token) });

it("however the header is written: no spelling is tried more often than another", async () => {
  for (const [i, how] of WRITTEN.entries()) {
    const from = `192.0.2.${10 + i}`;
    const post = (token: string) => ask("", from, "/mcp", { method: "POST", headers: { ...wrote(how, token), "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    for (let n = 0; n <= TRIES; n++) await post(`spelled-${n}`);
    expect([how, (await post(SHORT)).status]).toEqual([how, /^bearer\s+X$/i.test(how) || how.startsWith("Bearer") ? 429 : 401]);
  }
});

it("every reader of the header takes the same key from it, on /mcp and everywhere else", async () => {
  for (const how of WRITTEN) {
    const init = { headers: wrote(how, SHORT) };
    const opens = /^bearer\s+X$/i.test(how) ? 200 : 401;
    expect([how, (await ask("", HOME, "/count", init)).status]).toEqual([how, opens]);
    expect([how, (await ask("", HOME, "/mcp", { method: "POST", headers: { ...init.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).status]).toEqual([how, opens]);
  }
});

it("what the OAuth library hands over is counted too, should it ever read a header that we do not", async () => {
  const request = new Request(`${ORIGIN}/mcp`, { headers: { Authorization: "Other form", "CF-Connecting-IP": OFFICE } });
  const hand = (token: string) => resolveExternalToken({ token, request, env }, `${ORIGIN}/mcp`);
  for (let i = 0; i < TRIES; i++) expect(await hand(`handed-${i}`)).toBeNull();
  expect(await hand(SHORT)).toBeNull();
  vi.advanceTimersByTime(WAIT_MS);
  expect(await hand(SHORT)).toMatchObject({ props: { via: "token" } });
});

it("on /mcp one request is one try, looks the key up once, and the last one that counts still gets in", async () => {
  await mcp(SHORT); // the first of a day writes the place down
  const usual = (await mcp(SHORT)).statements;
  forgetGuesses();
  await env.DB.prepare(`DELETE FROM sign_in_state WHERE name LIKE 'OWNER_PLACE%'`).run();
  for (let i = 1; i < TRIES; i++) expect((await mcp(`nearly-${i}`)).status).toBe(401);
  expect((await mcp(SHORT)).status).toBe(200);
  expect((await mcp(SHORT)).statements).toBe(usual);
  expect(usual).toBeLessThan(20);
});

it("no key counts from the address, a cookie or a body", async () => {
  for (const [path, init] of [[`/count?token=${SHORT}&access_token=${SHORT}`, {}], ["/count", { headers: { Cookie: `token=${SHORT}; __Host-sb_session=${SHORT}`, "X-SB-Session": "1", Origin: ORIGIN } }], ["/mcp", { method: "POST", body: new URLSearchParams({ access_token: SHORT }) }]] as [string, RequestInit][]) {
    expect([path, (await ask("", HOME, path, init)).status]).toEqual([path, 401]);
  }
});

it("counts tries that arrive at the same moment", async () => {
  const got = await Promise.all(Array.from({ length: TRIES * 5 }, (_, i) => ask(`at-once-${i}`)));
  expect(got.filter((r) => r.status === 401)).toHaveLength(TRIES);
});

it("one wrong key again and again is one try, and an IPv6 network is one place", async () => {
  for (let i = 0; i < TRIES * 3; i++) expect((await ask("old")).status).toBe(401);
  for (let i = 0; i < TRIES - 1; i++) expect((await ask(`v4-${i}`)).status).toBe(401);
  for (let i = 0; i < TRIES; i++) expect((await ask(`v6-${i}`, `2001:db8:1:2::${i + 1}`)).status).toBe(401);
  expect([(await ask("v6-x", "2001:db8:1:2:ffff::9")).status, (await ask("v6-x", "2001:db8:1:3::9")).status]).toEqual([429, 401]);
});

it("the owner gets in with a short token while somebody guesses at another address", async () => {
  await guess(ELSEWHERE);
  for (const how of [ask, mcp]) expect((await how(SHORT, HOME)).status).toBe(200);
});

it("and at the same address: at once where they used it before, also in another copy of the Worker", async () => {
  expect((await ask(SHORT)).status).toBe(200);
  freshCopy();
  expect(await guess()).toEqual(Array(TRIES + 1).fill(401));
  for (const how of [ask, mcp]) expect((await how(SHORT, OFFICE)).status).toBe(200);
  // For 90 days, and only there.
  expect(await guess(HOME)).toEqual(SLOWED);
  freshCopy();
  vi.advanceTimersByTime(91 * 86_400_000);
  expect(await guess()).toEqual(SLOWED);
});

it("but a page of another website in the owner's browser is slowed there, and nothing of the owner's is", async () => {
  const form = await appForm();
  expect((await ask(SHORT)).status).toBe(200);
  const page = (headers: Record<string, string>) => (token: string, from: string) => ask(token, from, "/count", { headers });
  const [theirs, hidden] = [{ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, { Origin: "null", "Sec-Fetch-Site": "cross-site" }];
  for (const headers of [theirs, hidden, { Origin: "https://evil.example" }, { Origin: "null" }, { Origin: "https://other.brain.example", "Sec-Fetch-Site": "same-site" }]) {
    forgetGuesses();
    expect([headers, await guess(OFFICE, page(headers))]).toEqual([headers, SLOWED]);
    expect([headers, (await form("another", OFFICE, headers)).status]).toEqual([headers, 429]);
    // While it goes on: scripts, the desktop app and AI apps send no Origin, the dashboard its own, and our form "null" (no-referrer).
    for (const own of [{}, { Origin: ORIGIN }] as Record<string, string>[]) expect([own, (await page(own)(SHORT, OFFICE)).status]).toEqual([own, 200]);
    expect((await mcp(SHORT)).status).toBe(200);
    expect((await form(SHORT, OFFICE, { Origin: "null", "Sec-Fetch-Site": "same-origin" })).status).toBe(302);
  }
});

it("the address that Workers of all Cloudflare customers share never becomes the owner's", async () => {
  const WORKERS = "2a06:98c0:3600::103";
  expect((await ask(SHORT, WORKERS)).status).toBe(200);
  expect(await places()).toEqual([]);
  freshCopy();
  expect(await guess(WORKERS)).toEqual(SLOWED);
});

it("and where they never used it after the minute, which starts with the first try and does not grow", async () => {
  await guess();
  expect((await ask(SHORT)).status).toBe(429);
  vi.advanceTimersByTime(WAIT_MS - 1);
  expect((await ask(SHORT)).status).toBe(429);
  vi.advanceTimersByTime(1);
  expect((await ask(SHORT)).status).toBe(200);
  expect(await guess()).toEqual(Array(TRIES + 1).fill(401));
  expect((await ask(SHORT)).status).toBe(200);
});

it("nobody with a key Brain Locker made, a session or an app's token is ever refused for it", async () => {
  const { member, token } = await createMember(env, { name: "Ada" });
  const key = JSON.parse((await ask(SHORT, HOME, "/script-keys", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Notes", scopes: ["read"], locker: "personal" }) })).body).key as string;
  await env.DB.prepare(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 1, ?)`).bind(await hashToken("session"), member.userId, Date.now() + 86_400_000).run();
  await guess();
  for (const good of [token, key]) expect((await ask(good)).status).toBe(200);
  expect((await mcp(token)).status).toBe(200);
  expect((await mcp("person:grant:" + "s".repeat(32))).status).toBe(401);
  expect((await ask("", OFFICE, "/count", { headers: { Cookie: "__Host-sb_session=session", "X-SB-Session": "1", Origin: ORIGIN } })).status).toBe(200);
  // A member's token makes no place the owner's.
  expect(await guess()).toContain(429);
  await start(LONG);
  await guess();
  expect((await ask(LONG)).status).toBe(200);
});

it("the answers are the same whether the real token is short, long or missing, and whether tokens are on, and for the right one", async () => {
  const seen: unknown[] = [];
  for (const [secret, tokens] of [[SHORT, "on"], [LONG, "on"], [undefined, "on"], [SHORT, "off"], [LONG, "off"]] as [string | undefined, string][]) {
    await start(secret, tokens);
    await guess();
    const { status, wait, body } = await ask("wrong");
    expect(await ask(SHORT)).toMatchObject({ status, wait, body });
    seen.push({ status, wait, body, mcp: (await mcp("wrong")).status });
  }
  expect(new Set(seen.map((x) => JSON.stringify(x))).size).toBe(1);
  // Nor does a place where the owner's token was used tell which kind it is.
  for (const secret of [SHORT, LONG]) {
    await start(secret);
    expect((await ask(secret)).status).toBe(200);
    expect(await guess()).toEqual(Array(TRIES + 1).fill(401));
  }
});

it("costs next to nothing, and the warning about failed sign-ins still gets its number", async () => {
  await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('WARNINGS', ?, '', 0)`).bind(JSON.stringify({ on: 1, kinds: Object.fromEntries(WARNING_KINDS.map((kind) => [kind, 1])) })).run();
  await guess();
  for (let i = 0; i < MANY_FAILED; i++) expect((await ask(`more-${i}`)).statements).toBeLessThanOrEqual(1);
  expect(await ask("last")).toMatchObject({ status: 429, statements: 0, kvUses: 0 });
  const { count } = (await env.DB.prepare(`SELECT count FROM warning_signs WHERE kind = 'failed_sign_ins'`).first<{ count: number }>())!;
  expect(count).toBeGreaterThanOrEqual(MANY_FAILED);
});

it("writes the owner's place down once a day at most, without the address or the token, and a new AUTH_TOKEN starts anew", async () => {
  await ask(SHORT);
  const [row, ...more] = await places() as { name: string }[];
  expect(more).toEqual([]);
  expect(row.name).toMatch(/^OWNER_PLACE:[0-9a-f]{64}$/);
  for (const plain of [OFFICE, SHORT, `${SHORT} `]) expect(row.name).not.toContain(await hashToken(plain === SHORT ? OFFICE : plain));
  const first = (await ask(SHORT)).statements;
  freshCopy();
  expect((await ask(SHORT)).statements).toBeGreaterThan(first);
  expect(await places()).toHaveLength(1);
  // An admin who is not the owner has no place, and wrong tokens make none.
  const { token } = await createMember(env, { name: "Eve", role: "admin" });
  await ask(token, HOME);
  await ask("wrong", HOME);
  expect(await places()).toHaveLength(1);
  (env as any).AUTH_TOKEN = "green-door";
  freshCopy();
  expect(await guess()).toEqual(SLOWED);
});

it("the first request after an update, which makes the new tables, leaves the place to the next one", async () => {
  await env.DB.prepare(`DROP TABLE warning_signs`).run();
  resetDatabaseInit();
  expect((await ask(SHORT)).status).toBe(200);
  expect(await places()).toEqual([]);
  expect((await ask(SHORT)).status).toBe(200);
  expect(await places()).toHaveLength(1);
});

it("the nightly clean-up drops a place after 90 days, and only that", async () => {
  await ask(SHORT);
  const others = async () => (await env.DB.prepare(`SELECT * FROM sign_in_state WHERE name NOT LIKE 'OWNER_PLACE%' ORDER BY name`).all()).results;
  await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('KEPT', 'on', '', 0)`).run();
  const before = await others();
  vi.advanceTimersByTime(89 * 86_400_000);
  await cleanupSignIns(env, 1000);
  expect(await places()).toHaveLength(1);
  vi.advanceTimersByTime(2 * 86_400_000);
  await cleanupSignIns(env, 1000);
  expect(await places()).toEqual([]);
  expect(await others()).toEqual(before);
});

it("a sign-in goes on when the place cannot be written down", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  await env.DB.prepare(`CREATE TRIGGER no_place BEFORE INSERT ON sign_in_state WHEN NEW.name LIKE 'OWNER_PLACE%' BEGIN SELECT RAISE(ABORT, 'full'); END`).run();
  expect((await ask(SHORT)).status).toBe(200);
  expect(await places()).toEqual([]);
  vi.restoreAllMocks();
});

it("on this computer, where no address is known, nobody is counted", async () => {
  for (let i = 0; i < TRIES * 2; i++) expect((await ask(`guess-${i}`, null)).status).toBe(401);
});
