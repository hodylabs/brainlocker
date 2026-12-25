import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { fromBase64Url, toBase64Url } from "../../src/push/base64url";
import { getOrCreateVapidKeys, vapidAuthHeader, recordPushOrigin } from "../../src/push/vapid";
import { resetSettingsKey, resetSettingsKeyCache } from "../../src/settings/secrets";
import { dropSettingsKey, isSettingsKey, makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import type { Env } from "../../src/env";

async function jwtPayload(header: string): Promise<Record<string, unknown>> {
  const jwt = header.match(/^vapid t=([^,]+),/)![1];
  return JSON.parse(new TextDecoder().decode(fromBase64Url(jwt.split(".")[1])));
}

let sqlite: SqliteD1;
beforeEach(() => { resetDatabaseInit(); resetSettingsKeyCache(); sqlite = makeSqliteD1(); });
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await sqlite.close(); });

const envWith = (kv: KVNamespace): Env => makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv });
/** The same install seen from another isolate: the same store behind another binding. */
const elsewhere = (kv: KVNamespace): Env => envWith({ ...kv } as KVNamespace);
const both = (keys: { publicKeyRaw: Uint8Array; privateKeyRaw: Uint8Array }) => [[...keys.publicKeyRaw], [...keys.privateKeyRaw]];
const row = () => sqlite.db.prepare(`SELECT * FROM app_secrets WHERE name = 'push:vapid'`).first() as Promise<Record<string, unknown> | null>;
/** What versions up to 0.6.0 left in KV. */
const PLAIN = { publicKey: toBase64Url(new Uint8Array(65).fill(4)), privateKey: toBase64Url(new Uint8Array(32).fill(7)) };

describe("getOrCreateVapidKeys", () => {
  it("makes one pair on first use and gives the same one from then on, also in another isolate", async () => {
    const kv = makeMemoryKV();
    const keys = await getOrCreateVapidKeys(envWith(kv));
    expect(keys.publicKeyRaw).toHaveLength(65);
    expect(keys.publicKeyRaw[0]).toBe(0x04); // uncompressed point marker
    expect(keys.privateKeyRaw).toHaveLength(32);
    expect(both(await getOrCreateVapidKeys(envWith(kv)))).toEqual(both(keys));
    resetSettingsKeyCache();
    expect(both(await getOrCreateVapidKeys(elsewhere(kv)))).toEqual(both(keys));
  });

  it("KV has no private half: that is sealed in D1, for the whole install once", async () => {
    const kv = makeMemoryKV();
    const keys = await getOrCreateVapidKeys(envWith(kv));
    const names = (await kv.list()).keys.map(k => k.name);
    expect(names.filter(name => !isSettingsKey(name))).toEqual(["push:vapid"]);
    expect(JSON.parse((await kv.get("push:vapid"))!)).toEqual({ publicKey: toBase64Url(keys.publicKeyRaw) });
    expect(JSON.stringify(await row())).not.toContain(toBase64Url(keys.privateKeyRaw));
  });

  it("a pair from before moves as it is, so no device has to subscribe again", async () => {
    const kv = makeMemoryKV();
    await kv.put("push:vapid", JSON.stringify(PLAIN));
    for (const env of [envWith(kv), elsewhere(kv)]) {
      const keys = await getOrCreateVapidKeys(env);
      expect([keys.publicKeyRaw, keys.privateKeyRaw].map(toBase64Url)).toEqual([PLAIN.publicKey, PLAIN.privateKey]);
    }
    expect(JSON.parse((await kv.get("push:vapid"))!)).toEqual({ publicKey: PLAIN.publicKey });
    expect((await row())!.ciphertext).not.toContain(PLAIN.privateKey);
  });

  it("an older version finds no private half and cannot sign, and never sees the entry gone, for which it would make a new pair", async () => {
    const kv = makeMemoryKV();
    await getOrCreateVapidKeys(envWith(kv));
    const left = JSON.parse((await kv.get("push:vapid"))!);
    expect(() => fromBase64Url(left.privateKey)).toThrow();
  });

  it("KV failing to take the private half out does not stop a message, and the next isolate tries again", async () => {
    const kv = makeMemoryKV();
    await kv.put("push:vapid", JSON.stringify(PLAIN));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const put = (name: string, value: string) => (name === "push:vapid" ? Promise.reject(new Error("KV")) : kv.put(name, value));
    await getOrCreateVapidKeys(envWith({ ...kv, put } as KVNamespace));
    expect(await kv.get("push:vapid")).toContain(PLAIN.privateKey);
    await getOrCreateVapidKeys(elsewhere(kv));
    expect(await kv.get("push:vapid")).not.toContain(PLAIN.privateKey);
  });

  it("while it cannot be sealed, the pair from before goes on, and stays where it is", async () => {
    const kv = makeMemoryKV();
    await kv.put("push:vapid", JSON.stringify(PLAIN));
    // A settings key made elsewhere a moment ago, which KV does not show here yet.
    await sqlite.db.prepare(`INSERT INTO app_settings_key (id, created_at) VALUES ('made-elsewhere', ?)`).bind(Date.now()).run();
    expect(toBase64Url((await getOrCreateVapidKeys(envWith(kv))).privateKeyRaw)).toBe(PLAIN.privateKey);
    expect([await row(), await kv.get("push:vapid")]).toEqual([null, JSON.stringify(PLAIN)]);
  });

  it("costs four statements once for the install, one for each new isolate, and none for the next message", async () => {
    const kv = makeMemoryKV();
    const cost = async (env: Env) => { const before = sqlite.issued.length; await getOrCreateVapidKeys(env); return sqlite.issued.length - before; };
    await initializeDatabase(envWith(kv));
    const env = envWith(kv);
    expect([await cost(env), await cost(env), await cost(elsewhere(kv))]).toEqual([4, 0, 1]);
  });

  it.each([["not shown here yet", 0], ["lost", 10 * 60_000]])("with a settings key that is %s, a run to many devices asks once, not once for each", async (_what, later) => {
    const kv = makeMemoryKV();
    const env = envWith(kv);
    await initializeDatabase(env);
    await sqlite.db.prepare(`INSERT INTO app_settings_key (id, created_at) VALUES ('made-elsewhere', ?)`).bind(Date.now() - later).run();
    await sqlite.db.prepare(`INSERT INTO app_secrets (name, ciphertext, iv, key_id, updated_by, updated_at) VALUES ('push:vapid', 'x', 'x', 'made-elsewhere', '', 0)`).run();
    const before = sqlite.issued.length;
    const made = vi.spyOn(crypto.subtle, "generateKey");
    for (let i = 0; i < 12; i++) await expect(getOrCreateVapidKeys(env)).rejects.toMatchObject({ status: later ? 409 : 503 });
    expect(sqlite.issued.length - before).toBeLessThanOrEqual(5);
    expect(made.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("a device that subscribes right after the reset gets the new pair, not the one kept here", async () => {
    const kv = makeMemoryKV();
    const env = envWith(kv);
    const first = await getOrCreateVapidKeys(env);
    await sqlite.db.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    await dropSettingsKey(kv);
    resetSettingsKeyCache();
    await resetSettingsKey(env, "owner");
    const asked = await getOrCreateVapidKeys(env, true);
    expect(both(asked)).not.toEqual(both(first));
    // And this isolate signs with it from then on.
    expect(both(await getOrCreateVapidKeys(env))).toEqual(both(asked));
  });

  it("two isolates at once end with one pair", async () => {
    const kv = makeMemoryKV();
    const one = envWith(kv);
    await getOrCreateVapidKeys(one); // makes the settings key
    await sqlite.db.prepare(`DELETE FROM app_secrets`).run();
    await kv.delete("push:vapid");
    const [a, b] = await Promise.all([getOrCreateVapidKeys(elsewhere(kv)), getOrCreateVapidKeys(elsewhere(kv))]);
    expect(both(a)).toEqual(both(b));
  });

  it("a lost settings key never makes a new pair by itself; after the owner's reset there is one", async () => {
    const kv = makeMemoryKV();
    const first = await getOrCreateVapidKeys(envWith(kv));
    await dropSettingsKey(kv);
    resetSettingsKeyCache();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    await expect(getOrCreateVapidKeys(elsewhere(kv))).rejects.toMatchObject({ status: 409 });
    await resetSettingsKey(elsewhere(kv), "owner");
    expect(both(await getOrCreateVapidKeys(elsewhere(kv)))).not.toEqual(both(first));
  });
});

describe("vapidAuthHeader", () => {
  it("carries a vapid-scheme JWT and the public key, audience derived from the endpoint", async () => {
    const kv = makeMemoryKV();
    const env = envWith(kv);
    const keys = await getOrCreateVapidKeys(env);

    const header = await vapidAuthHeader(env, "https://push.example.com/some/subscription/id");

    expect(header).toMatch(/^vapid t=[^,]+, k=[^,]+$/);
    const match = header.match(/^vapid t=([^,]+), k=(.+)$/);
    expect(match).not.toBeNull();
    const [, jwt, publicKeyB64] = match!;
    expect(jwt.split(".")).toHaveLength(3);

      expect([...fromBase64Url(publicKeyB64)]).toEqual([...keys.publicKeyRaw]);

    const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(jwt.split(".")[1])));
    expect(payload.aud).toBe("https://push.example.com");
  });

  // Live-tested regression: Apple's push service (web.push.apple.com) returns
  // 403 {"reason":"BadJwtToken"} for a `sub` shaped like `mailto:*@*.local`,
  // silently losing every Safari/iOS subscriber, while FCM tolerated it. The
  // identical JWT with a real mailto or an https origin is accepted by both.
  describe("the JWT sub claim", () => {
    it("is never a *.local placeholder", async () => {
      const kv = makeMemoryKV();
      const header = await vapidAuthHeader(envWith(kv), "https://push.example.com/s1");
      const payload = await jwtPayload(header);
      expect(String(payload.sub ?? "")).not.toMatch(/\.local/);
    });

    it("is omitted (not a fabricated placeholder) when neither PUSH_CONTACT nor a recorded origin exists", async () => {
      const kv = makeMemoryKV();
      const header = await vapidAuthHeader(envWith(kv), "https://push.example.com/s1");
      const payload = await jwtPayload(header);
      expect(payload.sub).toBeUndefined();
    });

    it("defaults to the origin recorded at subscribe time (recordPushOrigin)", async () => {
      const kv = makeMemoryKV();
      const env = envWith(kv);
      await recordPushOrigin(env, "https://brain.example.com");

      const header = await vapidAuthHeader(env, "https://push.example.com/s1");
      const payload = await jwtPayload(header);
      expect(payload.sub).toBe("https://brain.example.com");
    });

    it("prefers config.PUSH_CONTACT over the recorded origin when both are set", async () => {
      const kv = makeMemoryKV();
      const env = envWith(kv);
      await recordPushOrigin(env, "https://brain.example.com");
      await kv.put("config:overrides", JSON.stringify({ PUSH_CONTACT: "mailto:owner@example.com" }));

      const header = await vapidAuthHeader(env, "https://push.example.com/s1");
      const payload = await jwtPayload(header);
      expect(payload.sub).toBe("mailto:owner@example.com");
    });
  });
});
