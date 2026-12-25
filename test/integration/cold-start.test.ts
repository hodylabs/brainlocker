/**
 * First requests that reach a new isolate together. Cloudflare ends a request's I/O with the request, so when its client
 * hangs up, its promises never settle: another request waiting for one gets error 1101. Here "hung up" is a call that never
 * answers. Two database bindings over one SQLite stand for two isolates.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { hashToken } from "../../src/lib/identity";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { ensureOAuthNoExpiryMigration, resetOAuthNoExpiryMigrationLatch } from "../../src/oauth/no-expiry-migration";
import { probeReranker, resetRerankReadyMemo } from "../../src/recall/model-reranker";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { buildStandingCache, resetStandingIsolateState } from "../../src/standing/cache";
import { DEFAULTS } from "../../src/config";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { passagesOf, scoreReply } from "../helpers/rerank";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

const never = new Promise<never>(() => {});
/** What it gave, or "stuck" when it waits for something that never comes. */
const settled = <T>(work: Promise<T>) => Promise.race([work, new Promise<"stuck">((r) => setTimeout(r, 2000, "stuck"))]);
/** Time for the first of two to get to the call that hangs. */
const reachesIt = () => new Promise((r) => setTimeout(r, 50));
/** The same object for every request, whose first call of `method` that matches never answers. */
function hangsOnce<T extends object>(target: T, method: string, when: (...args: any[]) => boolean = () => true): T {
  let hung = false;
  const real = (target as any)[method].bind(target);
  (target as any)[method] = (...args: any[]) => (!hung && when(...args) ? ((hung = true), never) : real(...args));
  return target;
}
/** A database whose first statement with this text never answers. */
function hangsAt(DB: Env["DB"], text: string): Env["DB"] {
  const prepare = DB.prepare;
  let hung = false;
  (DB as any).prepare = (sql: string) => {
    if (hung || !sql.includes(text)) return prepare(sql);
    hung = true;
    return { bind: () => ({ all: () => never }) };
  };
  return DB;
}
const SCHEMA_PROBE = "sql AS definition";

let sqlite: SqliteD1;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const binding = () => ({ ...sqlite.db }) as unknown as Env["DB"];
const envOn = (DB: Env["DB"], more: Partial<Env> = {}) => makeTestEnv(undefined, { DB, OAUTH_KV: makeMemoryKV(), ...more });
const all = async (sql: string) => (await sqlite.db.prepare(sql).all()).results as any[];

beforeEach(() => {
  pending = [];
  resetDatabaseInit();
  resetSettingsKeyCache();
  resetStandingIsolateState();
  resetRerankReadyMemo();
  resetOAuthNoExpiryMigrationLatch();
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe("a request that ended takes nobody else down", () => {
  beforeEach(() => { sqlite = makeSqliteD1(); });

  it("the schema pass", async () => {
    const DB = hangsAt(binding(), SCHEMA_PROBE);
    void initializeDatabase(envOn(DB));
    expect(await settled(initializeDatabase(envOn(DB)))).toBeUndefined();
  });

  it("the tenant bootstrap", async () => {
    const DB = binding();
    await initializeDatabase(envOn(DB));
    hangsOnce(DB, "batch");
    void ensureTenantBootstrap(envOn(DB));
    await reachesIt();
    expect(await settled(ensureTenantBootstrap(envOn(DB)))).toMatchObject({ ownerUserId: expect.any(String) });
  });

  it("the first settings key", async () => {
    const DB = binding();
    await initializeDatabase(envOn(DB));
    hangsAt(DB, "INSERT INTO app_settings_key");
    const kv = makeMemoryKV();
    void saveSetting(envOn(DB, { OAUTH_KV: kv }), "RESEND_API_KEY", "a-value", "u");
    await reachesIt();
    expect(await settled(saveSetting(envOn(DB, { OAUTH_KV: kv }), "SMTP2GO_API_KEY", "b-value", "u"))).toBe(0);
  });

  it("a standing cache build", async () => {
    const DB = binding();
    await initializeDatabase(envOn(DB));
    const kv = hangsOnce(makeMemoryKV(), "get");
    void buildStandingCache(envOn(DB, { OAUTH_KV: kv }), DEFAULTS as any, "ws-a");
    expect(await settled(buildStandingCache(envOn(DB, { OAUTH_KV: kv }), DEFAULTS as any, "ws-a"))).toMatchObject({ items: [] });
  });

  it("the reranker's probe", async () => {
    const answer = async (_: string, input: unknown) => scoreReply(passagesOf(input).map((text) => (/reset a forgotten/.test(text) ? 10 : 0)));
    const DB = binding();
    const AI = hangsOnce({ run: answer }, "run") as unknown as Ai;
    void probeReranker(envOn(DB, { AI }));
    expect(await settled(probeReranker(envOn(DB, { AI })))).toMatchObject({ ok: true });
  });

  it("the rewrite of old connections, which others skip meanwhile", async () => {
    const OAUTH_KV = hangsOnce(makeMemoryKV(), "get");
    void ensureOAuthNoExpiryMigration(envOn(binding(), { OAUTH_KV }));
    expect(await settled(ensureOAuthNoExpiryMigration(envOn(binding(), { OAUTH_KV })))).toBeUndefined();
  });
});

describe("two first requests at once", () => {
  const open = (env: Env) => worker.fetch(new Request("https://brain.example/sign-in/options"), env, ctx);

  it.each([
    ["with a setup code", { AUTH_TOKEN: undefined, SETUP_CODE: "c".repeat(40) }],
    ["with an AUTH_TOKEN", { AUTH_TOKEN: "owner-secret-token" }],
  ])("on an empty database, %s: one owner, one shared workspace, and the password is the owner's", async (_, secrets) => {
    sqlite = makeSqliteD1({ schema: false });
    const OAUTH_KV = makeMemoryKV();
    const envs = [1, 2, 3].map(() => envOn(binding(), { OAUTH_KV, ...secrets } as Partial<Env>));
    const statuses = (await Promise.all(envs.map(open))).map((r) => r.status);
    await Promise.all(pending);
    expect(statuses.filter((s) => s >= 500)).toEqual([]);

    const users = await all(`SELECT id, role FROM users`);
    expect(users).toEqual([{ id: expect.any(String), role: "admin" }]);
    const kinds = await all(`SELECT kind FROM workspaces ORDER BY kind`);
    expect(kinds).toEqual([{ kind: "company" }, { kind: "personal" }]);
    expect(await all(`SELECT DISTINCT user_id FROM memberships`)).toEqual([{ user_id: users[0].id }]);
    expect(await all(`SELECT COUNT(*) AS n FROM memberships`)).toEqual([{ n: 2 }]);
    expect(await all(`SELECT hash, user_id FROM owner_secrets`))
      .toEqual(secrets.AUTH_TOKEN ? [{ hash: await hashToken(secrets.AUTH_TOKEN), user_id: users[0].id }] : []);
    // Each of them remembers the ones that are there, not what it tried to make.
    const roots = await Promise.all(envs.map((env) => ensureTenantBootstrap(env)));
    expect(new Set(roots.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(roots[0].ownerUserId).toBe(users[0].id);
  });

  it("a changed AUTH_TOKEN ends sign-ins once: one made after the first of them stays", async () => {
    sqlite = makeSqliteD1();
    const owner = (await ensureTenantBootstrap(envOn(binding(), { AUTH_TOKEN: "old-token" }))).ownerUserId;
    const slow = binding();
    const prepare = slow.prepare;
    let readIt!: () => void, goOn!: () => void;
    const hasRead = new Promise<void>((r) => { readIt = r; });
    const mayGoOn = new Promise<void>((r) => { goOn = r; });
    (slow as any).prepare = (sql: string) => {
      const statement = prepare(sql);
      if (!/AS tokensOff FROM owner_secrets/.test(sql)) return statement;
      const bind = statement.bind.bind(statement);
      (statement as any).bind = (...args: unknown[]) => {
        const bound = bind(...args);
        const first = bound.first.bind(bound);
        (bound as any).first = async () => { const row = await first(); readIt(); await mayGoOn; return row; };
        return bound;
      };
      return statement;
    };
    const second = ensureTenantBootstrap(envOn(slow, { AUTH_TOKEN: "new-token" }));
    await hasRead;
    await ensureTenantBootstrap(envOn(binding(), { AUTH_TOKEN: "new-token" }));
    await sqlite.db.prepare(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example', 's', ?, 1)`).bind(owner).run();
    goOn();
    await second;
    expect(await all(`SELECT subject FROM user_identities`)).toEqual([{ subject: "s" }]);
    expect(await all(`SELECT COUNT(*) AS n FROM owner_secrets`)).toEqual([{ n: 2 }]);
  });
});

describe("inside one request the work is shared", () => {
  const probes = () => sqlite.issued.filter((sql) => sql.includes(SCHEMA_PROBE)).length;
  const bootstraps = () => sqlite.batches.filter((batch) => batch.some((sql) => sql.startsWith("INSERT INTO maintenance_cursor"))).length;
  beforeEach(() => { sqlite = makeSqliteD1(); });

  it("a call from an AI tool: one schema check and one bootstrap, through the sign-in library and back", async () => {
    const res = await worker.fetch(new Request("https://brain.example/mcp", {
      method: "POST", headers: { Authorization: "Bearer owner-secret-token", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }), envOn(binding(), { AUTH_TOKEN: "owner-secret-token" }), ctx);
    expect(res.status).toBe(200);
    await Promise.all(pending);
    expect([probes(), bootstraps()]).toEqual([1, 1]);
  });

  it("the nightly jobs: one schema check, and two runs at once share nothing", async () => {
    const rawEnv = envOn(binding());
    await worker.scheduled({ cron: "0 3 * * *" } as ScheduledEvent, rawEnv, ctx);
    for (let n = -1; n !== pending.length;) { n = pending.length; await Promise.allSettled(pending); }
    expect(probes()).toBe(1);

    resetDatabaseInit();
    // The first run is cut off in its schema check; the second gets one of the same binding object.
    hangsAt(rawEnv.DB, SCHEMA_PROBE);
    pending = [];
    void worker.scheduled({ cron: "0 3 * * *" } as ScheduledEvent, rawEnv, ctx);
    await reachesIt();
    pending = [];
    await worker.scheduled({ cron: "0 3 * * *" } as ScheduledEvent, rawEnv, ctx);
    expect(await settled(pending[0].then(() => "finished"))).toBe("finished");
  });
});
