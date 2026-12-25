import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeSqliteD1 } from "../helpers/sqlite-d1";
import { damageSettingsKey, makeMemoryKV, makeTestEnv, dropSettingsKey, isSettingsKey } from "../helpers/make-env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { clearSetting, getSetting, KEY_CHANGED, KEY_LOST, KEY_PENDING, notifyKey, resetSettingsKey, resetSettingsKeyCache, saveSetting, settingsState, settingStatus } from "../../src/settings/secrets";
import type { Env } from "../../src/env";
import { sealWebhook, sendWebhook } from "../../src/notify/webhooks";

const VALUE = "re_live_value_123456";
let env: Env;
let issued: string[];

beforeEach(async () => {
  resetDatabaseInit();
  resetSettingsKeyCache();
  const sqlite = makeSqliteD1();
  issued = sqlite.issued;
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
});

const row = (name: string) => env.DB.prepare(`SELECT * FROM app_secrets WHERE name = ?`).bind(name).first<Record<string, unknown>>();
const keyRecord = async () => (await env.DB.prepare(`SELECT id, created_at FROM app_settings_key`).first<{ id: string; created_at: number }>())!;
/** Another isolate's view of the same KV: its own binding object, and the key hidden while `hide()` holds. */
const hiding = (kv: KVNamespace, hide: () => boolean): KVNamespace =>
  ({ ...kv, get: (key: string, type?: any) => (hide() && isSettingsKey(key) ? Promise.resolve(null) : kv.get(key, type)) }) as KVNamespace;
const statusOf = async (name: string) => (await settingStatus(env)).find((s) => s.name === name);

describe("settings store", () => {
  it("save then getSetting gives the value; the D1 row holds no plaintext", async () => {
    await saveSetting(env, "RESEND_API_KEY", `  ${VALUE} `, "u-owner");
    expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);
    const saved = await row("RESEND_API_KEY");
    expect(JSON.stringify(saved).includes(VALUE)).toBe(false);
    expect(saved).toMatchObject({ updated_by: "u-owner", key_id: expect.any(String) });
    expect(await statusOf("RESEND_API_KEY")).toEqual({ name: "RESEND_API_KEY", source: "saved", updatedBy: "u-owner", updatedAt: expect.any(Number) });
  });

  it("a Cloudflare secret of the same name wins, and the status says cloudflare and that an unused saved value is here too", async () => {
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u-owner");
    env = { ...env, RESEND_API_KEY: "from-cloudflare", SMTP2GO_API_KEY: "also-cloudflare" } as Env;
    expect(await getSetting(env, "RESEND_API_KEY")).toBe("from-cloudflare");
    expect(await statusOf("RESEND_API_KEY")).toEqual({ name: "RESEND_API_KEY", source: "cloudflare", updatedBy: null, updatedAt: null, shadowed: true });
    // Nothing saved under that name: no flag.
    expect(await statusOf("SMTP2GO_API_KEY")).toEqual({ name: "SMTP2GO_API_KEY", source: "cloudflare", updatedBy: null, updatedAt: null });
    expect(JSON.stringify(await settingStatus(env)).includes(VALUE)).toBe(false);
  });

  it("a key KV does not show yet, within two minutes of being made: undefined, not stale, and a save waits with a 503", async () => {
    await saveSetting(env, "OIDC_CLIENT_SECRET", VALUE, "u-owner");
    // A new isolate in a location KV has not reached yet.
    resetSettingsKeyCache();
    const missing = { ...env, OAUTH_KV: hiding(env.OAUTH_KV, () => true) } as Env;
    expect(await getSetting(missing, "OIDC_CLIENT_SECRET")).toBeUndefined();
    expect((await settingStatus(missing)).find((s) => s.name === "OIDC_CLIENT_SECRET")).toEqual({
      name: "OIDC_CLIENT_SECRET", source: "saved", updatedBy: "u-owner", updatedAt: expect.any(Number),
    });
    await expect(saveSetting(missing, "RESEND_API_KEY", "x-value", "u")).rejects.toMatchObject({ status: 503, message: KEY_PENDING });
    expect(await getSetting(env, "OIDC_CLIENT_SECRET")).toBe(VALUE);
  });

  it("a damaged key counts as gone and can be reset, while KV failing still decides nothing", async () => {
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u-owner");
    await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    const { id } = await keyRecord();
    const slot = `settings:key:v1:${id}`;
    const good = (await env.OAUTH_KV.get(slot))!;
    // The copy in the old place still opens it.
    await env.OAUTH_KV.put(slot, "{ nope");
    resetSettingsKeyCache();
    expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);

    await env.OAUTH_KV.put(slot, good);
    await damageSettingsKey(env.OAUTH_KV);
    resetSettingsKeyCache();
    const down = { ...env, OAUTH_KV: { ...env.OAUTH_KV, get: async () => { throw new Error("KV is down"); } } as unknown as KVNamespace } as Env;
    await expect(saveSetting(down, "SMTP2GO_API_KEY", "x-value", "u")).rejects.toThrow("KV is down");
    await expect(resetSettingsKey(down, "u")).rejects.toMatchObject({ status: 503 });
    expect((await keyRecord()).id).toBe(id);

    expect((await settingsState(env)).keyMissing).toBe(true);
    await resetSettingsKey(env, "u");
    expect((await keyRecord()).id).not.toBe(id);
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u-owner");
    expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);
  });

  it("a key gone for longer than that: reads are stale, a save is refused and replaces nothing; only the owner's reset makes a new key, guarded on the old id", async () => {
    await saveSetting(env, "OIDC_CLIENT_SECRET", VALUE, "u-owner");
    const old = await keyRecord();
    await dropSettingsKey(env.OAUTH_KV);
    resetSettingsKeyCache();
    await env.DB.prepare(`UPDATE app_settings_key SET created_at = ?`).bind(Date.now() - 121_000).run();
    expect(await getSetting(env, "OIDC_CLIENT_SECRET")).toBeUndefined();
    expect(await settingsState(env)).toMatchObject({ keyMissing: true, settings: expect.arrayContaining([expect.objectContaining({ name: "OIDC_CLIENT_SECRET", stale: true })]) });
    await expect(saveSetting(env, "RESEND_API_KEY", "new-value", "u")).rejects.toMatchObject({ status: 409, message: KEY_LOST });
    await expect(notifyKey(env)).rejects.toMatchObject({ status: 409, message: KEY_LOST });
    expect((await keyRecord()).id).toBe(old.id);
    expect(await env.OAUTH_KV.get("settings:key:v1")).toBeNull();
    expect(await row("RESEND_API_KEY")).toBeNull();

    await resetSettingsKey(env, "u");
    const now = await keyRecord();
    expect(now.id).not.toBe(old.id);
    expect(JSON.parse((await env.OAUTH_KV.get("settings:key:v1"))!).id).toBe(now.id);
    // The value saved before still needs entering again; the key is no longer missing.
    expect(await settingsState(env)).toMatchObject({ keyMissing: false, settings: expect.arrayContaining([expect.objectContaining({ name: "OIDC_CLIENT_SECRET", stale: true })]) });
    await saveSetting(env, "RESEND_API_KEY", "new-value", "u");
    expect(await getSetting(env, "RESEND_API_KEY")).toBe("new-value");
  });

  it("with nothing saved, a lost key still reads as missing, so the owner can reset it", async () => {
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
    await clearSetting(env, "RESEND_API_KEY", "u");
    await dropSettingsKey(env.OAUTH_KV);
    resetSettingsKeyCache();
    await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    expect(await settingsState(env)).toMatchObject({ keyMissing: true });
    await resetSettingsKey(env, "u");
    expect(await settingsState(env)).toMatchObject({ keyMissing: false });
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
    expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);
  });

  describe("a key gone for longer than that, with nothing saved", () => {
    const lose = async () => {
      await dropSettingsKey(env.OAUTH_KV);
      resetSettingsKeyCache();
      await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    };
    beforeEach(async () => {
      await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
      await clearSetting(env, "RESEND_API_KEY", "u");
    });

    it("the next save makes a new one by itself", async () => {
      const old = await keyRecord();
      await lose();
      await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
      resetSettingsKeyCache();
      expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);
      expect((await keyRecord()).id).not.toBe(old.id);
    });

    it("two at once make one: the other is asked to try again", async () => {
      await lose();
      const other = { ...env, OAUTH_KV: hiding(env.OAUTH_KV, () => true) } as Env;
      const done = await Promise.allSettled([saveSetting(env, "RESEND_API_KEY", VALUE, "u"), saveSetting(other, "SMTP2GO_API_KEY", VALUE, "u")]);
      expect(done.map((d) => (d.status === "fulfilled" ? "saved" : d.reason.message)).sort()).toEqual([KEY_PENDING, "saved"].sort());
      expect(JSON.parse((await env.OAUTH_KV.get("settings:key:v1"))!).id).toBe((await keyRecord()).id);
    });

    it("a write of the old key that lands only now takes nothing away from the new one", async () => {
      // The first key's writes do not arrive before the wait is over.
      await env.DB.prepare(`DELETE FROM app_settings_key`).run();
      await dropSettingsKey(env.OAUTH_KV);
      resetSettingsKeyCache();
      const late: (() => Promise<void>)[] = [];
      const slow = { ...env, OAUTH_KV: { ...env.OAUTH_KV, put: async (...args: [string, string]) => { late.push(() => env.OAUTH_KV.put(...args)); } } } as unknown as Env;
      await notifyKey(slow);
      const old = await keyRecord();
      await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
      resetSettingsKeyCache();

      await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
      expect((await keyRecord()).id).not.toBe(old.id);
      expect(late.length).toBeGreaterThan(0);
      for (const write of late) await write();
      resetSettingsKeyCache();
      expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);
      expect(await settingsState(env)).toMatchObject({ keyMissing: false });
    });

    it("KV that cannot be read replaces nothing", async () => {
      await lose();
      const old = await keyRecord();
      const failing = { ...env, OAUTH_KV: { ...env.OAUTH_KV, get: () => Promise.reject(new Error("KV down")) } } as unknown as Env;
      await expect(saveSetting(failing, "RESEND_API_KEY", VALUE, "u")).rejects.toThrow("KV down");
      expect(await keyRecord()).toEqual(old);
    });

    it("a team webhook counts as saved", async () => {
      await lose();
      const old = await keyRecord();
      await env.DB.prepare(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES ('w', 't', 'json', 'x', 'x', 'x', 'u', 1)`).run();
      await expect(saveSetting(env, "RESEND_API_KEY", VALUE, "u")).rejects.toMatchObject({ status: 409, message: KEY_LOST });
      expect(await keyRecord()).toEqual(old);
    });

    it("a log stream counts as saved", async () => {
      await lose();
      const old = await keyRecord();
      await env.DB.prepare(`INSERT INTO log_streams (id, kind, host, target_sealed, created_by, created_at) VALUES ('s', 'splunk', 'x', 'x', 'u', 1)`).run();
      await expect(saveSetting(env, "RESEND_API_KEY", VALUE, "u")).rejects.toMatchObject({ status: 409, message: KEY_LOST });
      expect(await keyRecord()).toEqual(old);
    });
  });

  it("a reset is refused while the key can be read, before anything was saved, and while a new key may still be on its way; none changes the key", async () => {
    await expect(resetSettingsKey(env, "u")).rejects.toMatchObject({ status: 409 });
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
    const before = await keyRecord();
    await expect(resetSettingsKey(env, "u")).rejects.toMatchObject({ status: 409 });
    resetSettingsKeyCache();
    const missing = { ...env, OAUTH_KV: hiding(env.OAUTH_KV, () => true) } as Env;
    await expect(resetSettingsKey(missing, "u")).rejects.toMatchObject({ status: 503, message: KEY_PENDING });
    expect(await keyRecord()).toEqual(before);
    expect(await getSetting(env, "RESEND_API_KEY")).toBe(VALUE);
  });

  it("a key from before keys had places of their own is still found, and costs one more read, once in each isolate", async () => {
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
    await env.OAUTH_KV.delete(`settings:key:v1:${(await keyRecord()).id}`);
    resetSettingsKeyCache();
    const reads: string[] = [];
    const kv = env.OAUTH_KV;
    const counted = { ...env, OAUTH_KV: { ...kv, get: (key: string, type?: any) => { reads.push(key); return kv.get(key, type); } } } as unknown as Env;
    for (let i = 0; i < 3; i++) expect(await getSetting(counted, "RESEND_API_KEY")).toBe(VALUE);
    expect(reads).toEqual([`settings:key:v1:${(await keyRecord()).id}`, "settings:key:v1"]);
  });

  it("a save sealed with a key that was reset before it was written is refused, and writes nothing", async () => {
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
    const db = env.DB;
    // The reset lands in another isolate between this save reading its key and writing its row.
    const racing = {
      ...env,
      DB: new Proxy(db, {
        get(target, prop) {
          if (prop !== "batch") { const v = (target as any)[prop]; return typeof v === "function" ? v.bind(target) : v; }
          return async (statements: D1PreparedStatement[]) => {
            await db.prepare(`UPDATE app_settings_key SET id = 'reset-elsewhere'`).run();
            return db.batch(statements);
          };
        },
      }),
    } as Env;
    await expect(saveSetting(racing, "SMTP2GO_API_KEY", "sealed-with-old", "u")).rejects.toMatchObject({ status: 409, message: KEY_CHANGED });
    expect(await row("SMTP2GO_API_KEY")).toBeNull();
    expect((await db.prepare(`SELECT payload FROM admin_events`).all()).results).toEqual([{ payload: '{"name":"RESEND_API_KEY"}' }]);
  });

  it("two first saves at once in two isolates: one key wins in D1, the loser writes nothing to KV and gets a 503, and its retry reads back", async () => {
    // Two isolates whose KV views have not seen each other's writes.
    const a = { ...env, OAUTH_KV: hiding(env.OAUTH_KV, () => false) } as Env;
    let blind = true;
    const b = { ...env, OAUTH_KV: hiding(env.OAUTH_KV, () => blind) } as Env;
    const results = await Promise.allSettled([saveSetting(a, "RESEND_API_KEY", "a-value", "u"), saveSetting(b, "SMTP2GO_API_KEY", "b-value", "u")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 503 } });
    const records = await env.DB.prepare(`SELECT id FROM app_settings_key`).all<{ id: string }>();
    expect(records.results).toHaveLength(1);
    expect(JSON.parse((await env.OAUTH_KV.get("settings:key:v1"))!).id).toBe(records.results[0].id);
    // KV catches up; whichever lost tries again.
    blind = false;
    const lost = results[0].status === "rejected" ? () => saveSetting(a, "RESEND_API_KEY", "a-value", "u") : () => saveSetting(b, "SMTP2GO_API_KEY", "b-value", "u");
    await lost();
    for (const isolate of [a, b]) {
      expect(await getSetting(isolate, "RESEND_API_KEY")).toBe("a-value");
      expect(await getSetting(isolate, "SMTP2GO_API_KEY")).toBe("b-value");
    }
  });

  it("two first saves at once in one isolate share one key, so both read back", async () => {
    await Promise.all([saveSetting(env, "RESEND_API_KEY", "a-value", "u"), saveSetting(env, "SMTP2GO_API_KEY", "b-value", "u")]);
    expect(await getSetting(env, "RESEND_API_KEY")).toBe("a-value");
    expect(await getSetting(env, "SMTP2GO_API_KEY")).toBe("b-value");
  });

  it("a sealed value moved to another name does not open", async () => {
    await saveSetting(env, "OIDC_CLIENT_SECRET", VALUE, "u");
    const saved = await row("OIDC_CLIENT_SECRET");
    await env.DB.prepare(`INSERT INTO app_secrets (name, ciphertext, iv, key_id, updated_by, updated_at) VALUES ('RESEND_API_KEY', ?, ?, ?, 'u', 1)`)
      .bind(saved!.ciphertext, saved!.iv, saved!.key_id).run();
    expect(await getSetting(env, "RESEND_API_KEY")).toBeUndefined();
  });

  it("the status shows the issuer and client ID values, never a secret", async () => {
    await saveSetting(env, "OIDC_ISSUER", "https://id.example", "u");
    await saveSetting(env, "OIDC_CLIENT_ID", "client-1", "u");
    await saveSetting(env, "OIDC_CLIENT_SECRET", VALUE, "u");
    const status = await settingStatus(env);
    expect(status.map((s) => s.name)).toEqual(["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESEND_API_KEY", "SMTP2GO_API_KEY", "SENTRY_DSN"]);
    expect(status[0].value).toBe("https://id.example");
    expect(status[1].value).toBe("client-1");
    expect(JSON.stringify(status).includes(VALUE)).toBe(false);
    expect(status[5]).toEqual({ name: "RESEND_API_KEY", source: "none", updatedBy: null, updatedAt: null });
  });

  it("refuses names it does not keep, empty and long values, and an issuer that is not https", async () => {
    await expect(saveSetting(env, "AUTH_TOKEN", "x", "u")).rejects.toMatchObject({ status: 400 });
    await expect(saveSetting(env, "RESEND_API_KEY", "   ", "u")).rejects.toThrow("A value is required");
    await expect(saveSetting(env, "RESEND_API_KEY", "x".repeat(4097), "u")).rejects.toThrow("4096");
    await expect(saveSetting(env, "OIDC_ISSUER", "http://id.example", "u")).rejects.toThrow("https://");
    expect(await env.DB.prepare(`SELECT COUNT(*) AS n FROM app_secrets`).first<{ n: number }>()).toEqual({ n: 0 });
  });

  it("clearSetting removes the value and says whether there was one", async () => {
    await saveSetting(env, "RESEND_API_KEY", VALUE, "u");
    expect(await clearSetting(env, "RESEND_API_KEY", "u")).toEqual({ removed: true, ended: 0 });
    expect(await clearSetting(env, "RESEND_API_KEY", "u")).toEqual({ removed: false, ended: 0 });
    expect(await getSetting(env, "RESEND_API_KEY")).toBeUndefined();
  });

  it("notifyKey: NOTIFY_KEY wins without touching KV; otherwise a derived key that is not the settings key", async () => {
    expect(await notifyKey({ NOTIFY_KEY: " k ".repeat(20) } as Env)).toBe(" k ".repeat(20).trim());
    expect(await notifyKey(env, false)).toBeNull();
    const derived = await notifyKey(env);
    expect(derived).toBeInstanceOf(CryptoKey);
    expect(await env.OAUTH_KV.get("settings:key:v1")).not.toBeNull();
    expect(await notifyKey(env, false)).toBe(derived);
  });

  it("KV failing is not a lost key: the status says unavailable, not stale, and reads are undefined", async () => {
    await saveSetting(env, "OIDC_CLIENT_SECRET", VALUE, "u-owner");
    await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    resetSettingsKeyCache();
    const down = { ...env, OAUTH_KV: { ...env.OAUTH_KV, get: async () => { throw new Error("KV down"); } } } as unknown as Env;
    expect(await getSetting(down, "OIDC_CLIENT_SECRET")).toBeUndefined();
    expect((await settingStatus(down)).find((s) => s.name === "OIDC_CLIENT_SECRET")).toEqual({
      name: "OIDC_CLIENT_SECRET", source: "saved", updatedBy: "u-owner", updatedAt: expect.any(Number), unavailable: true,
    });
  });

  it("a generic webhook delivery opens both its values with one read of the key record", async () => {
    const hook = { id: "h1", team_id: "t1", format: "generic" as const, ...await sealWebhook(env, "h1", { url: "https://hooks.example.com/x", signingKey: "s".repeat(32) }) };
    const sent = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    issued.length = 0;
    await sendWebhook(env, hook, { type: "test", teamId: "t1", teamName: "T", url: "" }, "d1");
    expect(issued.filter((sql) => sql.includes("app_settings_key"))).toHaveLength(1);
    expect(sent).toHaveBeenCalledTimes(1);
    sent.mockRestore();
  });

  it("a webhook delivery while a new key is not visible here yet is retried, not dropped", async () => {
    const hook = { id: "h1", team_id: "t1", format: "generic" as const, ...await sealWebhook(env, "h1", { url: "https://hooks.example.com/x", signingKey: "s".repeat(32) }) };
    resetSettingsKeyCache();
    const missing = { ...env, OAUTH_KV: hiding(env.OAUTH_KV, () => true) } as Env;
    const result = await sendWebhook(missing, hook, { type: "test", teamId: "t1", teamName: "T", url: "" }, "d1");
    expect(result).toEqual({ ok: false, retry: true, error: KEY_PENDING });
    // Once the window has passed, a key KV still does not show is lost: that one is not retried.
    await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    expect(await sendWebhook(missing, hook, { type: "test", teamId: "t1", teamName: "T", url: "" }, "d1")).toMatchObject({ ok: false, retry: false });
  });
});
