/** What a stranger can take by registering apps (src/oauth/register.ts), through the real library. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { OAUTH_NO_EXPIRY_MIGRATION_KEY } from "../../src/oauth/no-expiry-migration";
import { MAX_REGISTRATION_BYTES, REGISTRATIONS_PER_DAY } from "../../src/oauth/register";
import { SPENT_CODES_KEPT_KEY } from "../../src/passkeys/setup";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const ORIGIN = "https://brain.example";
const REDIRECT = "https://client.example/callback";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
let sqlite: ReturnType<typeof makeSqliteD1>;
let env: Env;
let puts: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-22T18:00:00Z"));
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV();
  // The library asks for JSON in an options object.
  const get = kv.get as any;
  puts = [];
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"],
    OAUTH_KV: { ...kv, get: (k: string, o?: any) => get(k, o?.type ?? o), put: (k: string, ...rest: [any]) => { puts.push(k); return kv.put(k, ...rest); } } as unknown as KVNamespace,
  });
  await kv.put(OAUTH_NO_EXPIRY_MIGRATION_KEY, "done");
  await kv.put(SPENT_CODES_KEPT_KEY, "done");
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  puts.length = 0;
});
afterEach(() => { vi.useRealTimers(); sqlite.close(); });

const send = (path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
  worker.fetch(new Request(ORIGIN + path, { method: body === undefined ? "GET" : "POST", body, headers, ...(body instanceof ReadableStream && { duplex: "half" }) } as RequestInit), env, ctx);
const app = (extra: object = {}) => JSON.stringify({ redirect_uris: [REDIRECT], client_name: "Claude", token_endpoint_auth_method: "none", ...extra });
const register = (body: BodyInit = app()) => send("/oauth/register", body);
const counted = async () => (await env.DB.prepare(`SELECT value FROM sign_in_state WHERE name = 'APPS_REGISTERED'`).first<{ value: string }>())?.value;

it("refuses a body over 16 KB by its real size, and stores and counts nothing", async () => {
  const fill = MAX_REGISTRATION_BYTES - app({ client_uri: "" }).length;
  const chunks = (text: string) => new Blob([text]).stream();
  const large = await register(chunks(app({ client_uri: "x".repeat(fill + 1) })));
  expect([large.status, ((await large.json()) as any).error]).toEqual([413, "invalid_request"]);
  const lying = await send("/oauth/register", chunks("é".repeat(MAX_REGISTRATION_BYTES / 2) + "x"), { "Content-Length": "10" });
  expect(lying.status).toBe(413);
  expect([puts, await counted()]).toEqual([[], undefined]);
  expect((await register(chunks(app({ client_name: "x".repeat(200) })))).status).toBe(201);
});

it("answers what is no registration without a place taken", async () => {
  for (const body of ["{ nope", "null", "[]", "5", ""]) expect([body, (await register(body)).status]).toEqual([body, 400]);
  expect([puts, await counted()]).toEqual([[], undefined]);
});

it("takes a fixed number a day, also when they come at once, then says when to try again and writes nothing more", async () => {
  const all = await Promise.all(Array.from({ length: REGISTRATIONS_PER_DAY + 5 }, () => register()));
  expect(all.filter((r) => r.status === 201)).toHaveLength(REGISTRATIONS_PER_DAY);
  const refused = all.filter((r) => r.status === 429);
  expect(refused).toHaveLength(5);
  expect(refused[0].headers.get("Retry-After")).toBe(String(6 * 3600));
  expect(refused[0].headers.get("Access-Control-Expose-Headers")).toContain("Retry-After");
  expect(((await refused[0].json()) as any).error_description).toMatch(/already connected keep working.*after midnight UTC/);
  expect([puts.length, await counted()]).toEqual([REGISTRATIONS_PER_DAY, String(REGISTRATIONS_PER_DAY)]);

  vi.setSystemTime(new Date("2026-12-23T00:00:01Z"));
  expect((await register()).status).toBe(201);
  expect(await counted()).toBe("1");
});

it("asks the limit per address first when there is one, and goes on without it when it fails", async () => {
  const limit = vi.fn(async (_: { key: string }) => ({ success: false }));
  env.REGISTER_LIMIT = { limit } as unknown as Env["REGISTER_LIMIT"];
  const res = await send("/oauth/register", app(), { "CF-Connecting-IP": "192.0.2.1" });
  expect([res.status, res.headers.get("Retry-After"), puts, await counted()]).toEqual([429, "60", [], undefined]);
  expect(limit).toHaveBeenCalledWith({ key: "192.0.2.1" });
  // Inside its /64 a home can take a new IPv6 address for every request.
  for (const at of ["2001:db8:1:2::5", "2001:DB8:1:2:ffff::9"]) await send("/oauth/register", app(), { "CF-Connecting-IP": at });
  expect(limit.mock.calls.slice(1)).toEqual([[{ key: "2001:db8:1:2::/64" }], [{ key: "2001:db8:1:2::/64" }]]);
  limit.mockRejectedValue(new Error("down"));
  expect((await register()).status).toBe(201);
});

it("nothing else a stranger can ask of the AI app sign-in writes to KV, an address as client id included", async () => {
  const { client_id } = (await (await register()).json()) as { client_id: string };
  puts.length = 0;
  for (const id of [client_id, "https://stranger.example/client.json"]) {
    const query = new URLSearchParams({ response_type: "code", client_id: id, redirect_uri: REDIRECT, code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    await send(`/oauth/authorize?${query}`);
    await send(`/oauth/authorize?${query}`, new URLSearchParams({ password: "wrong" }));
    for (const grant of [{ grant_type: "authorization_code", code: "a:b:c", redirect_uri: REDIRECT, code_verifier: "a".repeat(43) }, { grant_type: "refresh_token", refresh_token: "a:b:c" }]) {
      expect((await send("/oauth/token", new URLSearchParams([["client_id", id], ...Object.entries(grant)]))).status).toBeGreaterThanOrEqual(400);
    }
  }
  expect(puts).toEqual([]);
});
