/** The settings routes (src/routes/settings.ts): who may read, save, clear and test, and what each leaves behind. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { createSession } from "../../src/lib/session";
import { readSignInSetting } from "../../src/oauth/sign-in-settings";
import { getSetting, KEY_LOST, KEY_PENDING, resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { CLIENT_ID, CLIENT_SECRET, ISSUER, OIDC_ENV } from "../helpers/fake-oidc";
import { dropSettingsKey, isSettingsKey } from "../helpers/make-env";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const RESEND_KEY = "re_route_saved_key_value";
let w: NotifyWorld;
let pending: Promise<unknown>[];
let fetchSpy: ReturnType<typeof vi.fn>;
const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} }) as unknown as ExecutionContext;

const call = async (method: string, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), w.env, ctx());
  await Promise.all(pending);
  return res;
};
const OWNER = () => w.env.AUTH_TOKEN!;
const events = () => w.rows(`SELECT actor_id, event, payload FROM admin_events WHERE event LIKE 'setting_%' ORDER BY created_at, rowid`);
const savedCount = async () => (await w.rows(`SELECT COUNT(*) AS n FROM app_secrets`))[0].n;
/** The owner's own dashboard session, as the sign-in flow makes it. */
const ownerSession = async () => {
  Object.assign(w.env, OIDC_ENV);
  await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 'owner-sub', ?, 0)`, w.roots.ownerUserId);
  return (await createSession(w.env, w.roots.ownerUserId, "oidc"))!.cookie.split(";")[0];
};

beforeEach(async () => {
  pending = [];
  resetSettingsKeyCache();
  w = await makeNotifyWorld();
  fetchSpy = vi.fn(async () => Response.json({ id: "sent" }));
  vi.stubGlobal("fetch", fetchSpy);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("who may do what", () => {
  it("the owner with AUTH_TOKEN on a fresh brain saves all three sign-in values; REQUIRE_SSO stays as it was", async () => {
    const before = await readSignInSetting(w.env, "REQUIRE_SSO");
    for (const [name, value] of Object.entries(OIDC_ENV)) {
      expect((await call("PUT", `/settings/secrets/${name}`, OWNER(), { value })).status).toBe(200);
    }
    expect(await getSetting(w.env, "OIDC_CLIENT_SECRET")).toBe(CLIENT_SECRET);
    expect(await readSignInSetting(w.env, "REQUIRE_SSO")).toEqual(before);
    const status = (await (await call("GET", "/settings/secrets", OWNER())).json()) as any;
    expect(status.settings.find((s: any) => s.name === "OIDC_ISSUER")).toMatchObject({ source: "saved", value: ISSUER });
    expect(status.settings.find((s: any) => s.name === "OIDC_CLIENT_ID")).toMatchObject({ source: "saved", value: CLIENT_ID });
    // The owner's token still works whatever is saved.
    expect((await call("GET", "/settings/secrets", OWNER())).status).toBe(200);
  });

  it("the owner's own signed-in session saves and clears, and /team/me says it may", async () => {
    const cookie = await ownerSession();
    const session = { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" };
    expect(((await (await call("GET", "/team/me", null, undefined, session)).json()) as any).profile.settingsOwner).toBe(true);
    expect((await call("PUT", "/settings/secrets/RESEND_API_KEY", null, { value: RESEND_KEY }, session)).status).toBe(200);
    expect((await call("DELETE", "/settings/secrets/RESEND_API_KEY", null, undefined, session)).status).toBe(200);
    expect(await savedCount()).toBe(0);
  });

  it("a cookie request without the session header, or from another site, is refused and saves nothing", async () => {
    const cookie = await ownerSession();
    expect((await call("PUT", "/settings/secrets/RESEND_API_KEY", null, { value: RESEND_KEY }, { Cookie: cookie, Origin: "http://localhost" })).status).toBe(403);
    expect((await call("PUT", "/settings/secrets/RESEND_API_KEY", null, { value: RESEND_KEY }, { Cookie: cookie, "X-SB-Session": "1", Origin: "https://evil.example" })).status).toBe(403);
    expect(await savedCount()).toBe(0);
  });

  it("an admin reads the status but gets 404 on every change and test, by token or session; nothing saved, nothing audited", async () => {
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, w.roots.ownerUserId);
    await w.run(`DELETE FROM admin_events`); // what saving that wrote
    expect((await call("GET", "/settings/secrets", w.ada.token)).status).toBe(200);
    Object.assign(w.env, OIDC_ENV);
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 'ada-sub', ?, 0)`, w.ada.userId);
    const cookie = (await createSession(w.env, w.ada.userId, "oidc"))!.cookie.split(";")[0];
    const session = { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" };
    for (const [token, headers] of [[w.ada.token, {}], [null, session]] as const) {
      expect((await call("PUT", "/settings/secrets/SMTP2GO_API_KEY", token, { value: "x-value" }, headers)).status).toBe(404);
      expect((await call("DELETE", "/settings/secrets/RESEND_API_KEY", token, undefined, headers)).status).toBe(404);
      expect((await call("POST", "/settings/sso/test", token, undefined, headers)).status).toBe(404);
      expect((await call("POST", "/settings/email/test", token, undefined, headers)).status).toBe(404);
    }
    expect(await savedCount()).toBe(1);
    expect(await events()).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a stored token of the owner's from a reset gets 404 on every change, test and reset; AUTH_TOKEN still works", async () => {
    const reset = (await (await call("POST", "/team/members/token", OWNER(), { id: w.roots.ownerUserId })).json()) as any;
    expect(reset.token).toEqual(expect.any(String));
    expect(reset.token).not.toBe(OWNER());
    for (const [method, path, body] of [
      ["PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://evil.example" }], ["DELETE", "/settings/secrets/RESEND_API_KEY"],
      ["POST", "/settings/sso/test"], ["POST", "/settings/email/test"], ["POST", "/settings/secrets/reset-key"],
    ] as const) {
      expect([path, (await call(method, path, reset.token, body)).status]).toEqual([path, 404]);
    }
    expect(await savedCount()).toBe(0);
    // It resolves as the owner, so it may still read the status; the forms stay closed for it.
    expect((await call("GET", "/settings/secrets", reset.token)).status).toBe(200);
    const asReset = ((await (await call("GET", "/team/me", reset.token)).json()) as any).profile;
    expect([asReset.owner, asReset.settingsOwner]).toEqual([true, false]);
    expect(((await (await call("GET", "/team/me", OWNER())).json()) as any).profile.settingsOwner).toBe(true);
    expect(((await (await call("GET", "/team/me", w.ada.token)).json()) as any).profile.settingsOwner).toBe(false);
    expect((await call("PUT", "/settings/secrets/RESEND_API_KEY", OWNER(), { value: RESEND_KEY })).status).toBe(200);
  });

  it("a member gets 404 on everything, the same text as a path that does not exist; no token gets 401", async () => {
    const unknown = await (await call("GET", "/settings/nothing-here", w.dana.token)).text();
    for (const [method, path, body] of [
      ["GET", "/settings/secrets"], ["PUT", "/settings/secrets/RESEND_API_KEY", { value: "x" }], ["DELETE", "/settings/secrets/RESEND_API_KEY"],
      ["POST", "/settings/sso/test"], ["POST", "/settings/email/test"], ["POST", "/settings/secrets/reset-key"],
    ] as const) {
      const res = await call(method, path, w.dana.token, body);
      expect([res.status, await res.text()]).toEqual([404, unknown]);
      expect((await call(method, path, "not-a-token", body)).status).toBe(401);
    }
    expect(await savedCount()).toBe(0);
  });
});

describe("saving and clearing", () => {
  it("refuses bad input with 400 and a reason, and saves nothing", async () => {
    const cases: [string, unknown, string][] = [
      ["AUTH_TOKEN", { value: "x" }, "cannot be saved here"],
      ["RESEND_API_KEY", { value: "   " }, "A value is required"],
      ["RESEND_API_KEY", { value: 42 }, "A value is required"],
      ["RESEND_API_KEY", { value: "x".repeat(4097) }, "4096"],
      ["OIDC_ISSUER", { value: "http://id.example" }, "https://"],
    ];
    for (const [name, body, says] of cases) {
      const res = await call("PUT", `/settings/secrets/${name}`, OWNER(), body);
      expect(res.status).toBe(400);
      expect(((await res.json()) as any).error).toContain(says);
    }
    const bad = await worker.fetch(new Request("http://localhost/settings/secrets/RESEND_API_KEY", {
      method: "PUT", headers: { Authorization: `Bearer ${OWNER()}` }, body: "{not json",
    }), w.env, ctx());
    expect(bad.status).toBe(400);
    expect((await call("DELETE", "/settings/secrets/AUTH_TOKEN", OWNER())).status).toBe(400);
    expect(await savedCount()).toBe(0);
    expect(await events()).toEqual([]);
  });

  it("audits a save and a clear by name only, never the value; clearing nothing audits nothing", async () => {
    const saved = await call("PUT", "/settings/secrets/RESEND_API_KEY", OWNER(), { value: RESEND_KEY });
    const savedText = await saved.text();
    expect(savedText.includes(RESEND_KEY)).toBe(false);
    expect(((JSON.parse(savedText)) as any).settings.find((s: any) => s.name === "RESEND_API_KEY")).toMatchObject({ source: "saved" });
    await call("DELETE", "/settings/secrets/RESEND_API_KEY", OWNER());
    await call("DELETE", "/settings/secrets/RESEND_API_KEY", OWNER());
    const rows = await events();
    expect(rows).toEqual([
      { actor_id: w.roots.ownerUserId, event: "setting_saved", payload: JSON.stringify({ name: "RESEND_API_KEY" }) },
      { actor_id: w.roots.ownerUserId, event: "setting_cleared", payload: JSON.stringify({ name: "RESEND_API_KEY" }) },
    ]);
    expect(JSON.stringify(rows).includes(RESEND_KEY)).toBe(false);
  });

  it("a key made moments ago and not visible here yet: 503 with the wait message and Retry-After, nothing audited", async () => {
    await saveSetting(w.env, "OIDC_ISSUER", ISSUER, "u");
    await w.run(`DELETE FROM admin_events`); // what saving that wrote
    resetSettingsKeyCache();
    const kv = w.env.OAUTH_KV;
    w.env.OAUTH_KV = { ...kv, get: (key: string, type?: any) => (isSettingsKey(key) ? Promise.resolve(null) : kv.get(key, type)) } as KVNamespace;
    const res = await call("PUT", "/settings/secrets/RESEND_API_KEY", OWNER(), { value: RESEND_KEY });
    expect([res.status, res.headers.get("Retry-After"), ((await res.json()) as any).error]).toEqual([503, "60", KEY_PENDING]);
    expect(await events()).toEqual([]);
  });
});

describe("what sign-in trusts changes: every session it made ends", () => {
  const sessions = async () => (await w.rows(`SELECT COUNT(*) AS n FROM sessions`))[0].n;
  const ended = () => w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'sign_in_sessions_ended' ORDER BY created_at, rowid`);
  const signedIn = async () => {
    await w.run(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 'owner-sub', ?, 0)`, w.roots.ownerUserId);
    await createSession(w.env, w.roots.ownerUserId, "oidc");
  };

  it("a new issuer ends them in the same request, audited; the same issuer again ends none", async () => {
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name, value, "u");
    await signedIn();
    expect((await call("PUT", "/settings/secrets/OIDC_ISSUER", OWNER(), { value: ` ${ISSUER} ` })).status).toBe(200);
    expect(await sessions()).toBe(1);
    expect((await call("PUT", "/settings/secrets/OIDC_CLIENT_ID", OWNER(), { value: "another-client" })).status).toBe(200);
    expect(await sessions()).toBe(1);
    expect(await ended()).toEqual([]);
    expect((await call("PUT", "/settings/secrets/OIDC_ISSUER", OWNER(), { value: "https://other-issuer.example" })).status).toBe(200);
    expect(await sessions()).toBe(0);
    expect(await ended()).toEqual([{ actor_id: w.roots.ownerUserId, payload: JSON.stringify({ name: "OIDC_ISSUER", count: 1 }) }]);
  });

  it("an owner on a session who saves a new issuer ends their own session too, so the dashboard saves the issuer last", async () => {
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name, value, "u");
    const cookie = await ownerSession();
    for (const name of Object.keys(OIDC_ENV)) (w.env as any)[name] = undefined;
    const session = { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" };
    expect((await call("PUT", "/settings/secrets/OIDC_ISSUER", null, { value: "https://other-issuer.example" }, session)).status).toBe(200);
    expect((await call("PUT", "/settings/secrets/OIDC_CLIENT_ID", null, { value: "client-2" }, session)).status).toBe(401);
  });

  it("if ending the sessions fails, the new issuer or the clear does not land either: one transaction", async () => {
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name, value, "u");
    await signedIn();
    await w.run(`CREATE TRIGGER refuse_session_end BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'refused'); END`);
    const failing = async (method: string, path: string, body?: unknown) => {
      const status = await call(method, path, OWNER(), body).then((r) => r.status, () => 500);
      expect([path, status >= 500]).toEqual([path, true]);
    };
    await failing("PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://other-issuer.example" });
    await failing("DELETE", "/settings/secrets/OIDC_CLIENT_SECRET");
    expect(await getSetting(w.env, "OIDC_ISSUER")).toBe(ISSUER);
    expect(await getSetting(w.env, "OIDC_CLIENT_SECRET")).toBe(CLIENT_SECRET);
    expect(await sessions()).toBe(1);
    expect(await ended()).toEqual([]);
    // Once it can, the same request ends them.
    await w.run(`DROP TRIGGER refuse_session_end`);
    expect((await call("PUT", "/settings/secrets/OIDC_ISSUER", OWNER(), { value: "https://other-issuer.example" })).status).toBe(200);
    expect(await sessions()).toBe(0);
  });

  it("a passkey session has nothing to do with the provider: setting it up or clearing it leaves the owner signed in", async () => {
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk', 'c', ?, 'localhost', 'k', 0, 'Laptop', 0)`, w.roots.ownerUserId);
    const cookie = (await createSession(w.env, w.roots.ownerUserId, "passkey", "pk"))!.cookie.split(";")[0];
    const session = { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" };
    expect((await call("PUT", "/settings/secrets/OIDC_ISSUER", null, { value: ISSUER }, session)).status).toBe(200);
    expect((await call("PUT", "/settings/secrets/OIDC_CLIENT_ID", null, { value: "client-2" }, session)).status).toBe(200);
    expect((await call("DELETE", "/settings/secrets/OIDC_ISSUER", null, undefined, session)).status).toBe(200);
    expect([await sessions(), await ended()]).toEqual([1, []]);
  });

  it.each([
    ["saved", "PUT", { value: "https://other-issuer.example" }],
    ["cleared", "DELETE", undefined],
  ] as const)("with both kinds of session open, single sign-on settings being %s ends only the ones it made", async (_what, method, body) => {
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name, value, "u");
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk', 'c', ?, 'localhost', 'k', 0, 'Laptop', 0)`, w.roots.ownerUserId);
    const cookie = (await createSession(w.env, w.roots.ownerUserId, "passkey", "pk"))!.cookie.split(";")[0];
    await signedIn();
    expect(await sessions()).toBe(2);
    const session = { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" };
    expect((await call(method, "/settings/secrets/OIDC_ISSUER", null, body, session)).status).toBe(200);
    expect(await w.rows(`SELECT method FROM sessions`)).toEqual([{ method: "passkey" }]);
    expect((await ended()).map((e: any) => JSON.parse(e.payload))).toEqual([{ name: "OIDC_ISSUER", count: 1 }]);
    expect((await call("GET", "/team/me", null, undefined, session)).status).toBe(200);
  });

  it("a first issuer, with nobody signed in, ends nothing and audits nothing", async () => {
    expect((await call("PUT", "/settings/secrets/OIDC_ISSUER", OWNER(), { value: ISSUER })).status).toBe(200);
    expect(await ended()).toEqual([]);
  });

  it("clearing any sign-in value ends them; clearing an email key or nothing ends none", async () => {
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name, value, "u");
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, "u");
    await signedIn();
    await call("DELETE", "/settings/secrets/RESEND_API_KEY", OWNER());
    await call("DELETE", "/settings/secrets/SMTP2GO_API_KEY", OWNER());
    expect(await sessions()).toBe(1);
    expect((await call("DELETE", "/settings/secrets/OIDC_CLIENT_SECRET", OWNER())).status).toBe(200);
    expect(await sessions()).toBe(0);
    expect(await ended()).toEqual([{ actor_id: w.roots.ownerUserId, payload: JSON.stringify({ name: "OIDC_CLIENT_SECRET", count: 1 }) }]);
  });
});

describe("POST /settings/secrets/reset-key", () => {
  const lose = async () => {
    await dropSettingsKey(w.env.OAUTH_KV);
    resetSettingsKeyCache();
    await w.run(`UPDATE app_settings_key SET created_at = 0`);
  };
  const resets = () => w.rows(`SELECT actor_id FROM admin_events WHERE event = 'settings_key_reset'`);

  it("with the key gone: a save says how to recover, the status says the key is missing, the owner resets it, audited", async () => {
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, "u");
    await lose();
    const refused = await call("PUT", "/settings/secrets/SMTP2GO_API_KEY", OWNER(), { value: "x-value" });
    expect([refused.status, ((await refused.json()) as any).error]).toEqual([409, KEY_LOST]);
    expect(((await (await call("GET", "/settings/secrets", OWNER())).json()) as any).keyMissing).toBe(true);
    expect((await call("POST", "/settings/secrets/reset-key", w.ada.token)).status).toBe(404);
    expect(await resets()).toEqual([]);

    const res = await call("POST", "/settings/secrets/reset-key", OWNER());
    const body = (await res.json()) as any;
    expect([res.status, body.keyMissing]).toEqual([200, false]);
    expect(body.settings.find((s: any) => s.name === "RESEND_API_KEY")).toMatchObject({ source: "saved", stale: true });
    expect(await resets()).toEqual([{ actor_id: w.roots.ownerUserId }]);
    expect((await call("PUT", "/settings/secrets/RESEND_API_KEY", OWNER(), { value: RESEND_KEY })).status).toBe(200);
    expect(await getSetting(w.env, "RESEND_API_KEY")).toBe(RESEND_KEY);
  });

  it("refuses while the key can be read, and audits nothing", async () => {
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, "u");
    expect((await call("POST", "/settings/secrets/reset-key", OWNER())).status).toBe(409);
    expect(await resets()).toEqual([]);
    expect(await getSetting(w.env, "RESEND_API_KEY")).toBe(RESEND_KEY);
  });
});

describe("POST /settings/sso/test", () => {
  const discovery = (issuer: string) => vi.fn(async () => Response.json({ issuer, authorization_endpoint: `${issuer}/authorize` }));

  it("ok when the provider answers for the saved issuer and both client values are there; never echoes the secret", async () => {
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name, value, "u");
    await w.run(`DELETE FROM admin_events`); // what saving that wrote
    const spy = discovery(ISSUER);
    vi.stubGlobal("fetch", spy);
    const res = await call("POST", "/settings/sso/test", OWNER());
    const text = await res.text();
    expect([res.status, JSON.parse(text)]).toEqual([200, { ok: true }]);
    expect(text.includes(CLIENT_SECRET)).toBe(false);
    expect((spy.mock.calls[0] as unknown[])[0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
    // Not cached: a second test asks again.
    await call("POST", "/settings/sso/test", OWNER());
    expect(spy).toHaveBeenCalledTimes(2);
    expect(await events()).toEqual([]);
  });

  it("uses a Cloudflare issuer over a saved one", async () => {
    await saveSetting(w.env, "OIDC_ISSUER", "https://saved.example", "u");
    Object.assign(w.env, OIDC_ENV);
    const spy = discovery(ISSUER);
    vi.stubGlobal("fetch", spy);
    expect(await (await call("POST", "/settings/sso/test", OWNER())).json()).toEqual({ ok: true });
    expect((spy.mock.calls[0] as unknown[])[0]).toBe(`${ISSUER}/.well-known/openid-configuration`);
  });

  it("says in plain words what is wrong: no issuer, unreachable, another issuer, missing client values", async () => {
    const error = async () => ((await (await call("POST", "/settings/sso/test", OWNER())).json()) as any);
    expect(await error()).toEqual({ ok: false, error: "Add the issuer address first." });
    expect(fetchSpy).not.toHaveBeenCalled();

    await saveSetting(w.env, "OIDC_ISSUER", ISSUER, "u");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("network down"); }));
    expect(await error()).toEqual({ ok: false, error: "The provider could not be reached (The provider did not answer). Check the issuer address and try again." });

    vi.stubGlobal("fetch", discovery("https://other.example"));
    expect(await error()).toEqual({ ok: false, error: "The discovery document names a different issuer than OIDC_ISSUER. Check the issuer address." });

    vi.stubGlobal("fetch", discovery(ISSUER));
    expect(await error()).toEqual({ ok: false, error: "The provider answered, but the client ID and client secret are missing." });
    await saveSetting(w.env, "OIDC_CLIENT_ID", CLIENT_ID, "u");
    expect(await error()).toEqual({ ok: false, error: "The provider answered, but the client secret is missing." });
  });
});

describe("POST /settings/email/test", () => {
  const useResend = () => w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" }));

  it("sends one message to the owner's own address with the saved key, then asks them to wait", async () => {
    await useResend();
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, w.roots.ownerUserId);
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, "u");
    expect((await call("POST", "/settings/email/test", OWNER(), { to: "someone@example.com" })).status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(JSON.parse(init.body as string).to).toEqual(["owner@example.com"]);
    expect((await call("POST", "/settings/email/test", OWNER())).status).toBe(429);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("refuses with a clear message when email is off, the owner has no address, or the provider is not ready; none of them uses up the minute", async () => {
    const error = async () => { const res = await call("POST", "/settings/email/test", OWNER()); return [res.status, ((await res.json()) as any).error]; };
    expect(await error()).toEqual([400, "Email is off. Choose a provider first"]);
    await useResend();
    expect(await error()).toEqual([400, "Your account has no email address"]);
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, w.roots.ownerUserId);
    expect(await error()).toEqual([400, "The email provider is not ready: RESEND_API_KEY is not set"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, "u");
    expect((await call("POST", "/settings/email/test", OWNER())).status).toBe(200);
  });
});

describe("a saved value that cannot be read is named as such, never as missing", () => {
  const kvDown = () => {
    const kv = w.env.OAUTH_KV;
    resetSettingsKeyCache();
    w.env.OAUTH_KV = { ...kv, get: async (key: string, type?: any) => { if (isSettingsKey(key)) throw new Error("KV down"); return kv.get(key, type); } } as KVNamespace;
  };
  const keyLost = async () => {
    await dropSettingsKey(w.env.OAUTH_KV);
    resetSettingsKeyCache();
    await w.run(`UPDATE app_settings_key SET created_at = 0`);
  };
  const ssoError = async () => ((await (await call("POST", "/settings/sso/test", OWNER())).json()) as any).error;
  const emailError = async () => ((await (await call("POST", "/settings/email/test", OWNER())).json()) as any).error;

  it("email test: a key KV cannot show right now, then a key that is gone", async () => {
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" }));
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, w.roots.ownerUserId);
    await saveSetting(w.env, "RESEND_API_KEY", RESEND_KEY, "u");
    const kv = w.env.OAUTH_KV;
    kvDown();
    expect(await emailError()).toBe("The email provider is not ready: RESEND_API_KEY is saved but cannot be read right now. Try again in a minute.");
    w.env.OAUTH_KV = kv;
    await keyLost();
    expect(await emailError()).toBe("The email provider is not ready: RESEND_API_KEY was saved with a key that no longer exists. Enter it again.");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sign-in test: a client secret KV cannot show right now, then one whose key is gone", async () => {
    await saveSetting(w.env, "OIDC_CLIENT_SECRET", CLIENT_SECRET, "u");
    Object.assign(w.env, { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ issuer: ISSUER })));
    const kv = w.env.OAUTH_KV;
    kvDown();
    expect(await ssoError()).toBe("The provider answered, but: The client secret is saved but cannot be read right now. Try again in a minute.");
    w.env.OAUTH_KV = kv;
    await keyLost();
    expect(await ssoError()).toBe("The provider answered, but: The client secret was saved with a key that no longer exists. Enter it again.");
  });

  it("sign-in test: a discovery document over 64 KB is refused in plain words; an error answer's body is let go", async () => {
    Object.assign(w.env, OIDC_ENV);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ issuer: ISSUER, padding: "x".repeat(70_000) })));
    expect(await ssoError()).toBe("The provider's discovery document is too large. Check the issuer address.");
    const body = new ReadableStream({ pull() {} });
    const cancel = vi.spyOn(body, "cancel");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status: 404 })));
    expect(await ssoError()).toBe("The provider answered 404. Check the issuer address.");
    expect(cancel).toHaveBeenCalled();
  });
});
