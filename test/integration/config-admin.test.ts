/**
 * Deployment config writes are admin-only; members may still read GET /config.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { CONFIG_KEY } from "../../src/config";
import { organizationSettings, savedOrganizationSettings } from "../../src/lib/organization-settings";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<any>) => {} } as ExecutionContext;
const ADMIN = "test-token";

describe("config admin gate", () => {
  let sqlite: SqliteD1;
  let env: Env;
  let memberToken = "";

  beforeEach(async () => {
    resetDatabaseInit();
    sqlite = makeSqliteD1();
    env = makeTestEnv(undefined, {
      DB: sqlite.db as unknown as Env["DB"],
      OAUTH_KV: makeMemoryKV(),
    });
    await initializeDatabase(env);
    await ensureTenantBootstrap(env);
    const bob = await createMember(env, { name: "Bob" });
    memberToken = bob.token;
  });

  afterEach(() => sqlite.close());

  it("lets members read GET /config", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/config", { headers: { Authorization: `Bearer ${memberToken}` } }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
  });

  it("forbids members from PATCH /config", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${memberToken}` },
        body: JSON.stringify({ MMR_LAMBDA: 0.42 }),
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("forbids members from DELETE /config/:key", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/config/MMR_LAMBDA", {
        method: "DELETE",
        headers: { Authorization: `Bearer ${memberToken}` },
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(403);
  });

  it("lets admin PATCH /config", async () => {
    const res = await worker.fetch(
      new Request("http://localhost/config", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN}` },
        body: JSON.stringify({ MMR_LAMBDA: 0.42 }),
      }),
      env,
      ctx,
    );
    expect(res.status).toBe(200);
  });

  describe("settings about logging people and shared lockers", () => {
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const pending: Promise<unknown>[] = [];
      const res = await worker.fetch(new Request(`http://localhost${path}`, {
        method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined,
      }), env, { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as ExecutionContext);
      await Promise.all(pending);
      return res;
    };
    const events = async () => (await env.DB.prepare(
      `SELECT event, payload FROM admin_events WHERE event LIKE 'access_log_%' OR event = 'sensitive_check_set' ORDER BY rowid`).all<{ event: string; payload: string }>())
      .results.map((e) => [e.event, JSON.parse(e.payload)]);
    let adminToken = "";
    beforeEach(async () => {
      const ann = await createMember(env, { name: "Ann", role: "admin" });
      adminToken = ann.token;
    });

    it("an admin who is not the owner cannot change or reset them, and nothing is recorded", async () => {
      expect((await call(adminToken, "PATCH", "/config", { MMR_LAMBDA: 0.42 })).status).toBe(200);
      for (const patch of [{ ACCESS_LOG: "on" }, { ACCESS_LOG_WORDS: "on" }, { ACCESS_LOG_DAYS: 7 }, { SENSITIVE_CHECK: "off" }]) {
        const res = await call(adminToken, "PATCH", "/config", patch);
        expect([res.status, ((await res.json()) as any).code]).toEqual([403, "owner_only"]);
      }
      expect((await call(adminToken, "PATCH", "/config", { MMR_LAMBDA: 0.5, SENSITIVE_CHECK: "off" })).status).toBe(400);
      for (const key of ["ACCESS_LOG", "ACCESS_LOG_WORDS", "ACCESS_LOG_DAYS", "SENSITIVE_CHECK"]) expect((await call(adminToken, "DELETE", `/config/${key}`)).status).toBe(403);
      const { config } = (await (await call(ADMIN, "GET", "/config")).json()) as any;
      expect([config.ACCESS_LOG, config.SENSITIVE_CHECK, config.MMR_LAMBDA]).toEqual(["off", "off", 0.42]);
      expect(await events()).toEqual([]);
    });

    it("only the owner says whether a family or a company uses this, and can switch back", async () => {
      expect((await call(adminToken, "PATCH", "/config", { LOCKER_WORDS: "family" })).status).toBe(403);
      expect((await call(adminToken, "PATCH", "/config", { MMR_LAMBDA: 0.5, LOCKER_WORDS: "family" })).status).toBe(400);
      expect((await call(adminToken, "DELETE", "/config/LOCKER_WORDS")).status).toBe(403);
      const words = async () => {
        const [config, lockers] = await Promise.all(["/config", "/lockers"].map(async (path) => (await (await call(ADMIN, "GET", path)).json()) as any));
        expect(lockers.words).toBe(config.config.LOCKER_WORDS);
        return lockers.words;
      };
      const recorded = async () => (await env.DB.prepare(`SELECT payload FROM admin_events WHERE event = 'used_by_set' ORDER BY rowid`).all<{ payload: string }>()).results.map((e) => JSON.parse(e.payload).by);
      expect([await words(), await recorded()]).toEqual(["work", []]);

      // Saved under 0.3.0: counts until the owner chooses, and an admin's save keeps it.
      await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ LOCKER_WORDS: "family" }));
      expect(await words()).toBe("family");
      expect((await call(adminToken, "PATCH", "/config", { MMR_LAMBDA: 0.42 })).status).toBe(200);
      expect(await words()).toBe("family");

      // From then on the old value never comes back, a reset included.
      expect((await call(ADMIN, "DELETE", "/config/LOCKER_WORDS")).status).toBe(200);
      expect(await words()).toBe("work");
      for (const next of ["family", "work"]) {
        expect((await call(ADMIN, "PATCH", "/config", { LOCKER_WORDS: next })).status).toBe(200);
        expect(await words()).toBe(next);
      }
      expect(JSON.parse((await env.OAUTH_KV.get(CONFIG_KEY))!).LOCKER_WORDS).toBe("family");
      expect(await recorded()).toEqual(["company", "family", "company"]);
    });

    it("an admin's save, made while the settings store still shows the old values, does not undo the owner's", async () => {
      await call(ADMIN, "PATCH", "/config", { MMR_LAMBDA: 0.41 });
      const stale = await env.OAUTH_KV.get(CONFIG_KEY);
      await call(ADMIN, "PATCH", "/config", { ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on" });
      await call(ADMIN, "PATCH", "/config", { SENSITIVE_CHECK: "block" });
      await env.OAUTH_KV.put(CONFIG_KEY, stale!);
      expect((await call(adminToken, "PATCH", "/config", { MMR_LAMBDA: 0.42 })).status).toBe(200);
      expect(await organizationSettings(env)).toEqual({ ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on", ACCESS_LOG_DAYS: 90, SENSITIVE_CHECK: "block" });
    });

    it("is read once a minute at most, and a damaged check blocks", async () => {
      const db = env.DB;
      let reads = 0;
      const counting = { ...env, DB: { prepare: (sql: string) => { reads++; return db.prepare(sql); } } } as unknown as Env;
      await organizationSettings(counting);
      await organizationSettings(counting);
      expect(reads).toBe(1);
      await db.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SENSITIVE_CHECK', 'wran', '', 0), ('ACCESS_LOG', 'yes', '', 0)`).run();
      expect(await savedOrganizationSettings(env)).toEqual({ SENSITIVE_CHECK: "block" });
    });

    it("the owner can, and every change and reset is in the activity log", async () => {
      expect((await call(ADMIN, "PATCH", "/config", { ACCESS_LOG: "on", ACCESS_LOG_DAYS: 30 })).status).toBe(200);
      expect((await call(ADMIN, "DELETE", "/config/ACCESS_LOG_DAYS")).status).toBe(200);
      expect((await call(ADMIN, "DELETE", "/config/ACCESS_LOG")).status).toBe(200);
      expect((await call(ADMIN, "PATCH", "/config", { SENSITIVE_CHECK: "block" })).status).toBe(200);
      expect((await call(ADMIN, "PATCH", "/config", { SENSITIVE_CHECK: "maybe" })).status).toBe(400);
      expect(await events()).toEqual([
        ["access_log_on", { words: false, days: 30 }],
        ["access_log_on", { words: false, days: 90 }],
        ["access_log_off", { words: false, days: 90 }],
        ["sensitive_check_set", { mode: "block" }],
      ]);
    });
  });
});
