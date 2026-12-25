/**
 * The switches of the ways to sign in (src/lib/sign-in-methods.ts): who may move them, that the owner keeps a way in that works, also
 * with two changes at once, and what happens when the activity log or a setting cannot be written or read. What each does to a session,
 * an AI app and a new sign-in is in ways-in-matrix.test.ts. The real Worker and a real SQLite.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { hashToken } from "../../src/lib/identity";
import { createSession, type SessionMethod } from "../../src/lib/session";
import { writeSignInSwitch, type Switch } from "../../src/lib/sign-in-methods";
import { unlinkOwner, writeTokenSignIn } from "../../src/lib/token-sign-in";
import { removePasskey } from "../../src/passkeys/store";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { Authenticator } from "../helpers/fake-authenticator";
import { GOOGLE_ENV, ISSUER, makeFakeOidc, OIDC_ENV } from "../helpers/fake-oidc";
import { dropSettingsKey, makeMemoryKV } from "../helpers/make-env";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const ORIGIN = "https://brain.example", CODE = "setup-code-".padEnd(43, "x");
const [PASSKEY, GOOGLE, SSO, ADMINS] = ["PASSKEY_SIGN_IN", "GOOGLE_SIGN_IN", "SSO_SIGN_IN", "ADMINS_CHANGE_SIGN_IN"] as const;
const METHODS = [PASSKEY, GOOGLE, SSO] as const;
type Way = "passkey" | "google" | "oidc";
const ROW = { passkey: PASSKEY, google: GOOGLE, oidc: SSO } as const;

let w: NotifyWorld, owner: string, pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const page = () => new Request(`${ORIGIN}/`);
const breakLog = () => w.run(`CREATE TRIGGER no_line BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'the log is full'); END`);

beforeEach(async () => {
  pending = [];
  resetSettingsKeyCache();
  const kv = makeMemoryKV() as any, get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  w = await makeNotifyWorld({ OAUTH_KV: kv, ...OIDC_ENV, ...GOOGLE_ENV } as Partial<Env>);
  owner = w.roots.ownerUserId;
  (await makeFakeOidc()).install();
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(async () => { await Promise.all(pending); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.sqlite.close(); });

type Send = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
const send = async (headers: Record<string, string>, method: string, path: string, body?: unknown) => {
  const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }), w.env, ctx);
  const text = await res.text();
  await Promise.all(pending.splice(0));
  return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() };
};
const withToken = (token: string): Send => (...args) => send({ Authorization: `Bearer ${token}` }, ...args);
const secret = withToken("test-token");
const passkey = (id: string, user: string, host = "brain.example") =>
  w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, ?3, 'k', 0, 'Key', ?4)`, id, user, host, Date.now());
const link = (user: string, issuer: string) => w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, ?, 'x', ?, 7)`, issuer, `s-${user}`, user);
/** Gives this person that way in. */
const give = (user: string, way: Way) => (way === "passkey" ? passkey(`pk-${user}`, user) : link(user, way === "google" ? "google" : ISSUER));
const signedIn = async (user: string, method: SessionMethod): Promise<Send> => {
  const made = await createSession(w.env, user, method, method === "passkey" ? `pk-${user}` : method === "email" ? 5 : undefined);
  if (!made) throw new Error(`no session for ${method}`);
  return (...args) => send({ Origin: ORIGIN, "X-SB-Session": "1", Cookie: made.cookie.split("; ")[0] }, ...args);
};
const flip = (by: Send, name: string, value: string) => by("PATCH", "/config", { [name]: value });
const state = async () => Object.fromEntries((await w.rows(`SELECT name, value FROM sign_in_state WHERE name IN ('PASSKEY_SIGN_IN', 'GOOGLE_SIGN_IN', 'SSO_SIGN_IN', 'ADMINS_CHANGE_SIGN_IN', 'TOKEN_SIGN_IN', 'EMAIL_CODES')`)).map((r) => [r.name, r.value]));
const lines = async () => (await w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'setting_changed' ORDER BY rowid`)).map((r) => ({ by: r.actor_id, ...JSON.parse(r.payload) }));
/** As if somebody turned it off before. */
const put = (name: string, value: string) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?1, ?2, '', 1) ON CONFLICT (name) DO UPDATE SET value = ?2`, name, value);
const noTokens = () => put("TOKEN_SIGN_IN", "off");

describe("an install where nobody touched a switch", () => {
  it("has no row of them, shows every way as on, and admins may change none", async () => {
    await give(w.ada.userId, "oidc");
    expect(await state()).toEqual({});
    const { body } = await (await signedIn(w.ada.userId, "oidc"))("GET", "/sign-in/methods");
    expect(body).toMatchObject({ ok: true, passkey: { on: true }, google: { on: true, set_up: true }, sso: { on: true, set_up: true }, admins_may: false, may: null });
    const config = (await secret("GET", "/config")).body;
    expect(config.config).toMatchObject({ PASSKEY_SIGN_IN: "on", GOOGLE_SIGN_IN: "on", SSO_SIGN_IN: "on", ADMINS_CHANGE_SIGN_IN: "off" });
    for (const name of [...METHODS, ADMINS]) expect(config.overrides).not.toHaveProperty(name);
  });
  // The dashboard asks for this at each start, and the first request after an update has few statements to spare (test/upgrade).
  it("costs somebody's own profile one read while there is a provider, and none without one", async () => {
    const cost = async () => {
      const prepare = vi.spyOn(w.env.DB, "prepare");
      expect((await secret("GET", "/team/me")).status).toBe(200);
      const reads = prepare.mock.calls.filter(([sql]) => /^SELECT (1 FROM sign_in_state WHERE name = \?|\(SELECT group_concat\(sm\.name)/.test(sql)).length;
      prepare.mockRestore();
      return reads;
    };
    expect(await cost()).toBe(1);
    Object.assign(w.env, Object.fromEntries([...Object.keys(OIDC_ENV), ...Object.keys(GOOGLE_ENV)].map((name) => [name, undefined])));
    expect(await cost()).toBe(0);
  });
  it("a value that means nothing turns nothing off and lets no admin in", async () => {
    await give(owner, "passkey");
    for (const name of [...METHODS, ADMINS]) await put(name, "nonsense");
    expect((await (await signedIn(owner, "passkey"))("GET", "/team/me")).status).toBe(200);
    expect((await secret("GET", "/sign-in/methods")).body).toMatchObject({ passkey: { on: true }, google: { on: true }, sso: { on: true }, admins_may: false });
  });
});

describe("turning one off and on", () => {
  it.each(["passkey", "google", "oidc"] as const)("%s: is in the log, deletes nothing, ends its sessions for good, and the other ways stay", async (way) => {
    await give(w.ada.userId, way);
    await give(w.dana.userId, way === "passkey" ? "oidc" : "passkey");
    const [ada, dana] = [await signedIn(w.ada.userId, way), await signedIn(w.dana.userId, way === "passkey" ? "oidc" : "passkey")];
    const kept = async () => JSON.stringify([await w.rows(`SELECT * FROM passkeys`), await w.rows(`SELECT * FROM user_identities`), await w.rows(`SELECT * FROM app_secrets`)]);
    const before = await kept();
    expect(await flip(secret, ROW[way], "off")).toMatchObject({ status: 200, body: { ok: true, config: { [ROW[way]]: "off" } } });
    expect([(await ada("GET", "/team/me")).status, (await dana("GET", "/team/me")).status]).toEqual([401, 200]);
    // A search with everything in the body is no way around it.
    const search = async (by: Send) => (await by("POST", "/recall", { query: "note", synthesize: false })).status;
    expect([await search(ada), await search(dana)]).toEqual([401, 200]);
    expect(await search(secret)).toBe(200);
    await noTokens();
    expect(await search(secret)).toBe(401);
    await put("TOKEN_SIGN_IN", "on");
    // The write of a session asks as well, not only what comes before it.
    expect(await createSession(w.env, w.ada.userId, way, `pk-${w.ada.userId}`)).toBeNull();
    expect((await flip(secret, ROW[way], "off")).status).toBe(200); // already so
    expect((await flip(secret, ROW[way], "on")).status).toBe(200);
    expect((await ada("GET", "/team/me")).status).toBe(401);
    expect((await (await signedIn(w.ada.userId, way))("GET", "/team/me")).status).toBe(200);
    expect(await kept()).toBe(before);
    expect(await lines()).toEqual([{ by: owner, name: ROW[way], old: "on", new: "off" }, { by: owner, name: ROW[way], old: "off", new: "on" }]);
  });
  it("takes one at a time, a value it knows, and no DELETE", async () => {
    expect((await secret("PATCH", "/config", { [PASSKEY]: "off", [GOOGLE]: "off" })).status).toBe(400);
    for (const value of ["", "OFF", true, null, ["off"]]) expect((await secret("PATCH", "/config", { [PASSKEY]: value })).status).toBe(400);
    await put(PASSKEY, "off");
    expect((await secret("DELETE", `/config/${PASSKEY}`)).status).toBe(403);
    expect(await state()).toEqual({ [PASSKEY]: "off" });
  });
  it("a passkey is refused by name, also for making one", async () => {
    await give(w.dana.userId, "oidc");
    await put(PASSKEY, "off");
    const dana = await signedIn(w.dana.userId, "oidc");
    expect(await dana("POST", "/sign-in/passkey/new", {})).toMatchObject({ status: 403, body: { error: expect.stringContaining("off here") } });
    expect((await dana("GET", "/sign-in/passkey/list")).body).toMatchObject({ allowed: false, switchedOff: true });
  });
  it("an invite offers what is on: Google alone while passkeys are off, and nothing while both are", async () => {
    w.env = { ...w.env, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined } as Env;
    await put(PASSKEY, "off");
    const { status, body: { link: url } } = await secret("POST", "/team/members/invite", { id: w.dana.userId });
    expect(status).toBe(201);
    const path = new URL(url).pathname + new URL(url).search;
    const shown = (await send({}, "GET", path)).body as string;
    expect(shown).toContain('action="/sign-in/google/start"');
    expect(shown).not.toMatch(/passkey\.js|navigator\.credentials/);
    await put(GOOGLE, "off");
    expect((await send({}, "GET", path)).status).toBe(403);
    expect((await secret("POST", "/team/members/invite", { id: w.dana.userId })).status).toBe(403);
  });
  it("counts whose only way in each one is, the owner apart", async () => {
    await give(owner, "passkey");
    await give(w.ada.userId, "oidc");
    await give(w.dana.userId, "passkey");
    expect((await secret("GET", "/sign-in/methods")).body).toMatchObject({ passkey: { only_way: 1 }, sso: { only_way: 1 }, google: { only_way: 0 }, token: { only_way: 0 } });
    await passkey("second", w.ada.userId);
    expect((await secret("GET", "/sign-in/methods")).body).toMatchObject({ passkey: { only_way: 1 }, sso: { only_way: 0 } });
    // A way that is off is not another way.
    await put(PASSKEY, "off");
    expect((await secret("GET", "/sign-in/methods")).body).toMatchObject({ sso: { only_way: 1 } });
  });
  it("counts somebody whose only passkey is for another address too: turning passkeys off ends it there as well", async () => {
    await passkey("elsewhere", w.dana.userId, "old.example");
    expect((await secret("GET", "/sign-in/methods")).body).toMatchObject({ passkey: { only_way: 1 } });
  });
});

describe("the owner's last way in", () => {
  it("Google as single sign-on's own provider counts as single sign-on: signed in with it, passkeys may go", async () => {
    w.env = { ...w.env, OIDC_ISSUER: "https://accounts.google.com" } as Env;
    await give(owner, "passkey");
    await link(owner, "https://accounts.google.com");
    await noTokens();
    expect(await flip(await signedIn(owner, "passkey"), PASSKEY, "off")).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
    const me = await signedIn(owner, "oidc");
    expect((await flip(me, PASSKEY, "off")).status).toBe(200);
    expect(await flip(me, SSO, "off")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
  });
  it.each(["passkey", "google", "oidc"] as const)("%s stays on while tokens are off and they have nothing else that works here", async (way) => {
    await give(owner, way);
    await noTokens();
    // Neither of these is one: a passkey of another address, and somebody else's.
    if (way !== "passkey") await passkey("elsewhere", owner, "old.example");
    await give(w.dana.userId, way === "passkey" ? "oidc" : "passkey");
    const me = await signedIn(owner, way);
    expect(await flip(me, ROW[way], "off")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect((await me("GET", "/team/me")).status).toBe(200);
    expect(await state()).toEqual({ TOKEN_SIGN_IN: "off" });
    expect(await lines()).toEqual([]);
    // The others they do not have, so those may go.
    for (const other of METHODS.filter((name) => name !== ROW[way])) expect((await flip(me, other, "off")).status).toBe(200);
  });
  it("nor by an admin who may move the switches", async () => {
    await give(owner, "google");
    await give(w.ada.userId, "passkey");
    await noTokens();
    await put(ADMINS, "on");
    const ada = await signedIn(w.ada.userId, "passkey");
    expect(await flip(ada, GOOGLE, "off")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    // Her own, but the owner's link is no proof for her, whatever goes.
    expect(await flip(ada, PASSKEY, "off")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
  });
  it("tokens stay on while the owner's passkey is switched off", async () => {
    await give(owner, "passkey");
    await give(w.ada.userId, "oidc");
    await put(PASSKEY, "off");
    await put(ADMINS, "on");
    expect(await flip(await signedIn(w.ada.userId, "oidc"), "TOKEN_SIGN_IN", "off")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect(await state()).not.toHaveProperty("TOKEN_SIGN_IN");
  });
  it("a passkey is no way in for removing the link, or the link for removing the passkey, while its switch is off", async () => {
    await give(owner, "passkey");
    await give(owner, "oidc");
    await noTokens();
    await put(PASSKEY, "off");
    await expect(unlinkOwner(page(), w.env, owner)).rejects.toMatchObject({ code: "last_way_in" });
    await put(PASSKEY, "on");
    await put(SSO, "off");
    await expect(removePasskey(page(), w.env, owner, `pk-${owner}`)).rejects.toMatchObject({ code: "last_way_in" });
    // And with a second passkey that is off as well, neither.
    await passkey("two", owner);
    await put(PASSKEY, "off");
    await expect(removePasskey(page(), w.env, owner, "two")).rejects.toMatchObject({ code: "last_way_in" });
  });
  it("the keys of a provider stay while its link is the only way in that is on", async () => {
    w.env = { ...w.env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined } as Env;
    for (const [name, value] of Object.entries(GOOGLE_ENV)) await saveSetting(w.env, name as "GOOGLE_CLIENT_ID", value as string, owner);
    await give(owner, "passkey");
    await give(owner, "google");
    await noTokens();
    const me = await signedIn(owner, "google");
    await put(PASSKEY, "off");
    expect(await me("DELETE", "/settings/secrets/GOOGLE_CLIENT_SECRET")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    await put(PASSKEY, "on");
    expect((await me("DELETE", "/settings/secrets/GOOGLE_CLIENT_SECRET")).status).toBe(200);
  });
});

describe("two changes at the same moment", () => {
  let mine: Request;
  const off = (name: Switch) => writeSignInSwitch(mine, w.env, owner, name, "off");
  /** The owner's link, and the session they opened with it: only there it counts. */
  const comeWith = async (way: "google" | "oidc") => {
    await give(owner, way);
    mine = new Request(`${ORIGIN}/`, { headers: { Cookie: (await createSession(w.env, owner, way))!.cookie.split("; ")[0] } });
  };
  /** Runs `other` right before the first statement or batch that writes a switch, so after everything that was read for it. */
  const inBetween = (other: () => Promise<unknown>, at = /INTO sign_in_state/) => {
    const db = w.env.DB, batch = db.batch.bind(db);
    let asked = "", done = false;
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql: string) => { if (at.test(sql)) asked = sql; return prepare(sql); });
    vi.spyOn(db, "batch").mockImplementation((async (all: any) => { if (asked && !done) { done = true; await other(); } return batch(all); }) as any);
    return () => done;
  };
  /** The ways in that the owner could use now, tokens off. */
  const left = async () => {
    const now = await state(), ways: string[] = [];
    if (now[PASSKEY] !== "off" && (await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, owner)).length) ways.push("passkey");
    for (const { issuer } of await w.rows(`SELECT issuer FROM user_identities WHERE user_id = ?`, owner)) if (now[issuer === "google" ? GOOGLE : SSO] !== "off") ways.push(issuer);
    return ways;
  };
  beforeEach(async () => { mine = page(); await give(owner, "passkey"); await noTokens(); });

  it.each(["google", "oidc"] as const)("passkeys and %s cannot both go off", async (way) => {
    await comeWith(way);
    const ended = await Promise.allSettled([off(PASSKEY), off(ROW[way])]);
    expect(ended.map((e) => e.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(await left()).toHaveLength(1);
  });
  it.each([[PASSKEY, GOOGLE], [GOOGLE, PASSKEY]])("%s goes off after everything was read for %s", async (first, second) => {
    await comeWith("google");
    const ran = inBetween(() => put(first, "off"));
    await expect(off(second)).rejects.toMatchObject({ code: "last_way_in" });
    expect([ran(), (await left()).length]).toEqual([true, 1]);
  });
  it("the link is removed after everything was read for passkeys, and the other way round", async () => {
    await comeWith("oidc");
    const ran = inBetween(() => w.run(`DELETE FROM user_identities WHERE user_id = ?`, owner));
    await expect(off(PASSKEY)).rejects.toMatchObject({ code: "last_way_in" });
    expect(ran()).toBe(true);
    vi.mocked(w.env.DB.batch).mockRestore(); vi.mocked(w.env.DB.prepare).mockRestore();
    await give(owner, "oidc");
    const also = inBetween(() => put(PASSKEY, "off"), /DELETE FROM user_identities/);
    await expect(unlinkOwner(page(), w.env, owner)).rejects.toMatchObject({ code: "last_way_in" });
    expect([also(), await left()]).toEqual([true, [ISSUER]]);
  });
  it("the passkey is removed after everything was read for Google, and the other way round", async () => {
    await give(owner, "google");
    inBetween(() => w.run(`DELETE FROM passkeys WHERE user_id = ?`, owner));
    await expect(off(GOOGLE)).rejects.toMatchObject({ code: "last_way_in" });
    vi.mocked(w.env.DB.batch).mockRestore(); vi.mocked(w.env.DB.prepare).mockRestore();
    await give(owner, "passkey");
    const also = inBetween(() => put(GOOGLE, "off"), /UPDATE passkeys SET user_id/);
    await expect(removePasskey(page(), w.env, owner, `pk-${owner}`)).rejects.toMatchObject({ code: "last_way_in" });
    expect([also(), await left()]).toEqual([true, ["passkey"]]);
  });
  it("Google's secret is deleted after everything was read for passkeys, and the other way round", async () => {
    w.env = { ...w.env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined } as Env;
    for (const [name, value] of Object.entries(GOOGLE_ENV)) await saveSetting(w.env, name as "GOOGLE_CLIENT_ID", value as string, owner);
    await comeWith("google");
    const me = await signedIn(owner, "google");
    const [row] = await w.rows(`SELECT * FROM app_secrets WHERE name = 'GOOGLE_CLIENT_SECRET'`);
    const ran = inBetween(() => w.run(`DELETE FROM app_secrets WHERE name = 'GOOGLE_CLIENT_SECRET'`));
    await expect(off(PASSKEY)).rejects.toMatchObject({ status: 409 });
    expect([ran(), await left()]).toEqual([true, ["passkey", "google"]]);
    vi.mocked(w.env.DB.batch).mockRestore(); vi.mocked(w.env.DB.prepare).mockRestore();
    await w.run(`INSERT INTO app_secrets (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row));
    const also = inBetween(() => put(PASSKEY, "off"), /DELETE FROM app_secrets/);
    expect(await me("DELETE", "/settings/secrets/GOOGLE_CLIENT_SECRET")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect([also(), (await w.rows(`SELECT 1 FROM app_secrets WHERE name = 'GOOGLE_CLIENT_SECRET'`)).length]).toEqual([true, 1]);
    expect((await me("GET", "/team/me")).status).toBe(200);
  });
  it("AUTH_TOKEN stops working after the owner's sign-in was to end with it: everything stays", async () => {
    await give(owner, "google");
    await put("TOKEN_SIGN_IN", "on");
    const ran = inBetween(() => noTokens(), /DELETE FROM user_identities/);
    expect(await secret("POST", "/team/members/unlink", { id: owner })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect([ran(), await left()]).toEqual([true, ["passkey", "google"]]);
  });
  it("the passkey goes off after everything was read for another issuer: the one before stays", async () => {
    w.env = { ...w.env, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined } as Env;
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name as "OIDC_ISSUER", value, owner);
    await give(owner, "oidc");
    const me = await signedIn(owner, "oidc"), row = async () => w.rows(`SELECT iv FROM app_secrets WHERE name = 'OIDC_ISSUER'`), before = await row();
    const ran = inBetween(() => put(PASSKEY, "off"), /INTO app_secrets/);
    expect(await me("PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://id.other.test" })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect([ran(), await row(), (await me("GET", "/team/me")).status]).toEqual([true, before, 200]);
  });
  it("the settings key is lost and the passkey goes off after everything was read for a new key: no new key", async () => {
    w.env = { ...w.env, OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined } as Env;
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name as "OIDC_ISSUER", value, owner);
    await give(owner, "oidc");
    const me = await signedIn(owner, "oidc"), key = () => w.rows(`SELECT id FROM app_settings_key`), before = await key();
    await w.run(`UPDATE app_settings_key SET created_at = 0`);
    // Only this isolate still holds it, until the reset looks for it: that is the second look, after the question.
    let looks = 0;
    await dropSettingsKey(w.env.OAUTH_KV);
    const ran = inBetween(() => put(PASSKEY, "off"), /UPDATE app_settings_key/);
    const spy = vi.mocked(w.env.DB.prepare), prepare = spy.getMockImplementation()!;
    spy.mockImplementation((sql: string) => { if (/created_at AS at FROM app_settings_key/.test(sql) && ++looks === 2) resetSettingsKeyCache(); return prepare(sql); });
    expect(await me("POST", "/settings/secrets/reset-key")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect([ran(), await key()]).toEqual([true, before]);
  });
  it("Google's secret is deleted after everything was read for removing the passkey", async () => {
    w.env = { ...w.env, GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined } as Env;
    for (const [name, value] of Object.entries(GOOGLE_ENV)) await saveSetting(w.env, name as "GOOGLE_CLIENT_ID", value as string, owner);
    await give(owner, "google");
    const ran = inBetween(() => w.run(`DELETE FROM app_secrets WHERE name = 'GOOGLE_CLIENT_SECRET'`), /UPDATE passkeys SET user_id/);
    await expect(removePasskey(page(), w.env, owner, `pk-${owner}`)).rejects.toMatchObject({ code: "last_way_in" });
    expect([ran(), (await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, owner)).length]).toEqual([true, 1]);
  });
  it("the owner may remove their last passkey beside a link that is proven, or while AUTH_TOKEN opens their account, and any other one", async () => {
    await give(owner, "google");
    const me = await signedIn(owner, "passkey");
    const remove = (by: Send, id = `pk-${owner}`) => by("POST", "/sign-in/passkey/remove", { id });
    expect(await remove(me)).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
    expect(await left()).toEqual(["passkey", "google"]);
    await passkey("two", owner);
    await passkey("elsewhere", owner, "old.example");
    for (const id of ["two", "elsewhere"]) expect((await remove(await signedIn(owner, "passkey"), id)).status).toBe(200);
    // One that opens nothing now is no way in that could be lost.
    await put(PASSKEY, "off");
    await passkey("three", owner);
    expect((await remove(await signedIn(owner, "google"), "three")).status).toBe(200);
    await put(PASSKEY, "on");
    expect((await remove(await signedIn(owner, "google"))).status).toBe(200);
    await give(owner, "passkey");
    await put("TOKEN_SIGN_IN", "on");
    // On says nothing about AUTH_TOKEN, which may be gone.
    const env = w.env;
    w.env = { ...env, AUTH_TOKEN: "" } as Env;
    expect(await remove(await signedIn(owner, "passkey"))).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
    w.env = env;
    expect((await remove(await signedIn(owner, "passkey"))).status).toBe(200);
  });
  it("tokens and the only other way cannot both go off", async () => {
    await put("TOKEN_SIGN_IN", "on");
    await put(ADMINS, "on");
    const ran = inBetween(() => put(PASSKEY, "off"));
    await expect(writeTokenSignIn(page(), w.env, "off", w.ada.userId)).rejects.toMatchObject({ code: "last_way_in" });
    expect(ran()).toBe(true);
    vi.mocked(w.env.DB.batch).mockRestore(); vi.mocked(w.env.DB.prepare).mockRestore();
    await put(PASSKEY, "on");
    inBetween(() => noTokens());
    await expect(off(PASSKEY)).rejects.toMatchObject({ code: "last_way_in" });
  });
});

describe("REQUIRE_SSO and the switch of single sign-on", () => {
  beforeEach(async () => { await give(owner, "oidc"); });
  it("keeps it on while it is required, or while nobody can tell", async () => {
    await w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    expect(await flip(secret, SSO, "off")).toMatchObject({ status: 409, body: { code: "sso_required" } });
    await w.env.OAUTH_KV.put("config:REQUIRE_SSO", "maybe");
    expect(await flip(secret, SSO, "off")).toMatchObject({ status: 503, body: { code: "settings_unread" } });
    const get = w.env.OAUTH_KV.get;
    vi.spyOn(w.env.OAUTH_KV, "get").mockImplementation((async (key: string, ...rest: any[]) => { if (key === "config:REQUIRE_SSO") throw new Error("KV is down"); return (get as any)(key, ...rest); }) as any);
    expect(await flip(secret, SSO, "off")).toMatchObject({ status: 503, body: { code: "settings_unread" } });
    expect(await state()).toEqual({});
  });
  it("counts the line of two minutes, because KV can show the value before it", async () => {
    const me = await signedIn(owner, "oidc");
    expect((await flip(me, "REQUIRE_SSO", "on")).status).toBe(200);
    await w.env.OAUTH_KV.delete("config:REQUIRE_SSO"); // what another place still reads
    expect(await flip(me, SSO, "off")).toMatchObject({ status: 409, body: { code: "sso_required" } });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 121_000);
    expect((await flip(secret, SSO, "off")).status).toBe(200);
  });
  describe("after tokens went off", () => {
    let ada: Send, me: Send;
    beforeEach(async () => {
      await give(owner, "passkey");
      await give(w.ada.userId, "oidc");
      await put(ADMINS, "on");
      [ada, me] = [await signedIn(w.ada.userId, "oidc"), await signedIn(owner, "passkey")];
    });
    it("by an admin, no admin requires it, which would refuse the passkey that counted, but the owner may, signed in with it", async () => {
      expect((await flip(ada, "TOKEN_SIGN_IN", "off")).status).toBe(200);
      expect(await flip(ada, "REQUIRE_SSO", "on")).toMatchObject({ status: 409, body: { code: "owner_requires_sso" } });
      expect(await w.env.OAUTH_KV.get("config:REQUIRE_SSO")).toBeNull();
      expect(await lines()).toEqual([]); // never on, not even for a moment
      expect(await flip(me, "REQUIRE_SSO", "on")).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
      expect((await flip(await signedIn(owner, "oidc"), "REQUIRE_SSO", "on")).status).toBe(200);
    });
    it("by the owner, no admin requires it either, and one that is on already stays", async () => {
      expect((await flip(me, "TOKEN_SIGN_IN", "off")).status).toBe(200);
      expect(await flip(ada, "REQUIRE_SSO", "on")).toMatchObject({ status: 409, body: { code: "owner_requires_sso" } });
      expect(await lines()).toEqual([]);
      await w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
      expect((await ada("GET", "/config")).body).toMatchObject({ config: { REQUIRE_SSO: "on" } });
    });
    it("the owner's passkey does not turn tokens off right after an admin required it", async () => {
      expect((await flip(ada, "REQUIRE_SSO", "on")).status).toBe(200);
      await w.env.OAUTH_KV.delete("config:REQUIRE_SSO"); // what another place still reads
      expect(await flip(me, "TOKEN_SIGN_IN", "off")).toMatchObject({ status: 409, body: { code: "sso_required" } });
      expect(await state()).not.toHaveProperty("TOKEN_SIGN_IN");
    });
    it("at the same moment: whichever comes last sees the other", async () => {
      const write = w.env.OAUTH_KV.put.bind(w.env.OAUTH_KV);
      const kv = vi.spyOn(w.env.OAUTH_KV, "put").mockImplementation((async (key: string, ...rest: any[]) => {
        if (key === "config:REQUIRE_SSO") await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_SIGN_IN', 'off', ?, 1)`, w.ada.userId);
        return (write as any)(key, ...rest);
      }) as any);
      expect(await flip(ada, "REQUIRE_SSO", "on")).toMatchObject({ status: 409, body: { code: "owner_requires_sso" } });
      expect(await w.env.OAUTH_KV.get("config:REQUIRE_SSO")).toBeNull();
      kv.mockRestore();
      // Its line is there, and KV elsewhere still shows the value before it.
      await put("TOKEN_SIGN_IN", "on");
      expect(await flip(ada, "TOKEN_SIGN_IN", "off")).toMatchObject({ status: 409, body: { code: "sso_required" } });
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() + 121_000);
      expect((await flip(ada, "TOKEN_SIGN_IN", "off")).status).toBe(200);
    });
  });
  it("is not required over one that is off, nor over one that goes off meanwhile", async () => {
    await put(SSO, "off");
    expect((await flip(secret, "REQUIRE_SSO", "on")).status).toBe(400);
    await put(SSO, "on");
    const write = w.env.OAUTH_KV.put.bind(w.env.OAUTH_KV);
    vi.spyOn(w.env.OAUTH_KV, "put").mockImplementation((async (key: string, ...rest: any[]) => { if (key === "config:REQUIRE_SSO") await put(SSO, "off"); return (write as any)(key, ...rest); }) as any);
    expect((await flip(secret, "REQUIRE_SSO", "on")).status).toBe(400);
    expect(await w.env.OAUTH_KV.get("config:REQUIRE_SSO")).toBeNull();
  });
});

describe("who may move them", () => {
  const ALL = [PASSKEY, GOOGLE, SSO, "TOKEN_SIGN_IN", "EMAIL_CODES", ADMINS] as const;
  const move = (by: Send, name: (typeof ALL)[number], value: "off" | "on") => (name === "EMAIL_CODES" ? by("PUT", "/sign-in/codes", { on: value === "on", admins: false }) : flip(by, name, value));
  const stored = async (user: string, token: string) => { await w.run(`UPDATE users SET token_hash = ? WHERE id = ?`, await hashToken(token), user); return withToken(token); };
  /** Everybody who may not, whatever the owner allows admins. */
  const NEVER: Record<string, () => Promise<Send>> = {
    "nobody": async () => (...args) => send({}, ...args),
    "a member signed in": async () => { await give(w.dana.userId, "passkey"); return signedIn(w.dana.userId, "passkey"); },
    "an admin's token": async () => withToken(w.ada.token),
    "the owner's stored token, which an admin may have reset": () => stored(owner, "a-stored-token"),
    "a script key of an admin": async () => {
      await give(w.ada.userId, "passkey");
      const { status, body } = await (await signedIn(w.ada.userId, "passkey"))("POST", "/script-keys", { name: "k", scopes: ["read"], locker: "all" });
      expect([status, typeof body.key]).toEqual([201, "string"]);
      return withToken(body.key);
    },
    "an admin with an emailed code": async () => {
      await w.run(`UPDATE users SET email_confirmed = email, email_confirmed_at = 5 WHERE id = ?`, w.ada.userId);
      await put("EMAIL_CODES", "admins");
      return signedIn(w.ada.userId, "email");
    },
    "an Auditor": async () => { await give(w.ada.userId, "passkey"); await w.run(`UPDATE users SET role = 'auditor' WHERE id = ?`, w.ada.userId); return signedIn(w.ada.userId, "passkey"); },
    "a People manager": async () => { await give(w.ada.userId, "passkey"); await w.run(`UPDATE users SET role = 'people' WHERE id = ?`, w.ada.userId); return signedIn(w.ada.userId, "passkey"); },
  };
  describe.each(["off", "on"] as const)("while admins may is %s", (may) => {
    it.each(Object.keys(NEVER))("not %s, in either direction", async (who) => {
      await give(owner, "oidc");
      const by = await NEVER[who]();
      await put(ADMINS, may);
      for (const now of ["off", "on"] as const) {
        for (const name of [PASSKEY, GOOGLE, SSO].filter(() => who.includes("token") || who.includes("key"))) await put(name, now);
        const before = await state();
        for (const name of ALL) {
          const { status } = await move(by, name, now === "off" ? "on" : "off");
          expect([401, 403, 404], `${who} ${name}`).toContain(status);
        }
        expect(await state()).toEqual(before);
      }
    });
  });
  it("AUTH_TOKEN itself is the owner, as for the sign-in rules, but not while tokens are off", async () => {
    await give(owner, "passkey");
    for (const value of ["on", "off"]) expect((await flip(secret, "TOKEN_SIGN_IN", value)).status).toBe(403); // the exception (docs/reference.md)
    for (const [tokens, status] of [["off", 401], ["on", 200]] as const) {
      await put("TOKEN_SIGN_IN", tokens);
      for (const name of [ADMINS, GOOGLE]) for (const value of ["on", "off"]) expect([name, (await flip(secret, name, value)).status]).toEqual([name, status]);
    }
  });
  it("an admin moves none while the owner has not allowed it", async () => {
    await give(owner, "oidc");
    await give(w.ada.userId, "passkey");
    const ada = await signedIn(w.ada.userId, "passkey");
    for (const name of ALL) for (const value of ["off", "on"] as const) expect([403, 404], name).toContain((await move(ada, name, value)).status);
    expect(await state()).toEqual({});
    // What is open to admins today stays so.
    expect((await flip(ada, "REQUIRE_SSO", "off")).status).toBe(200);
  });
  it("an admin the owner allows moves the switches, and neither the permission, a secret nor codes for admins", async () => {
    await give(owner, "oidc");
    await give(owner, "passkey");
    await give(w.ada.userId, "passkey");
    const me = await signedIn(owner, "oidc");
    expect((await flip(me, ADMINS, "on")).status).toBe(200);
    const ada = await signedIn(w.ada.userId, "passkey");
    expect((await ada("GET", "/sign-in/methods")).body).toMatchObject({ admins_may: true, may: "switches" });
    for (const value of ["off", "on"] as const) for (const name of [GOOGLE, "TOKEN_SIGN_IN"]) expect([name, (await flip(ada, name, value)).status]).toEqual([name, 200]);
    expect((await w.rows(`SELECT updated_by FROM sign_in_state WHERE name = 'TOKEN_SIGN_IN'`))[0].updated_by).toBe(w.ada.userId);
    for (const value of ["off", "on"]) expect((await flip(ada, ADMINS, value)).status).toBe(403);
    expect((await ada("PUT", "/settings/secrets/GOOGLE_CLIENT_SECRET", { value: "x" })).status).toBe(404);
    expect((await ada("DELETE", "/settings/secrets/GOOGLE_CLIENT_SECRET")).status).toBe(404);
    expect((await ada("GET", "/sign-in/token-status")).status).not.toBe(200);
    await put("EMAIL_CODES", "admins");
    expect((await ada("PUT", "/sign-in/codes", { on: true, admins: false })).status).toBe(403);
    expect((await state()).EMAIL_CODES).toBe("admins");
    expect((await ada("PUT", "/sign-in/codes", { on: false, admins: false })).status).toBe(200);
    expect((await state()).EMAIL_CODES).toBe("off");
  });
  it("not an admin whose role or permission ended after the check, before the write", async () => {
    await give(owner, "oidc");
    for (const name of [PASSKEY, GOOGLE, SSO] as const) {
      for (const value of ["off", "on"] as const) {
        await put(name, value === "off" ? "on" : "off");
        // The permission is off: the write itself has to say no.
        await expect(writeSignInSwitch(page(), w.env, w.ada.userId, name, value)).rejects.toMatchObject({ status: 403 });
        await put(ADMINS, "on");
        await w.run(`UPDATE users SET role = 'member' WHERE id = ?`, w.ada.userId);
        await expect(writeSignInSwitch(page(), w.env, w.ada.userId, name, value)).rejects.toMatchObject({ status: 403 });
        await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, w.ada.userId);
        await put(ADMINS, "off");
      }
    }
    for (const value of ["off", "on"] as const) {
      await put("TOKEN_SIGN_IN", value === "off" ? "on" : "off");
      await expect(writeTokenSignIn(page(), w.env, value, w.ada.userId)).rejects.toMatchObject({ status: 409 });
    }
    await put(ADMINS, "off");
    await expect(writeSignInSwitch(page(), w.env, w.ada.userId, ADMINS, "on")).rejects.toMatchObject({ status: 403 });
    await put(ADMINS, "on"); // what lets them move the others does not let them move this one
    await expect(writeSignInSwitch(page(), w.env, w.ada.userId, ADMINS, "off")).rejects.toMatchObject({ status: 403 });
  });
  it("tokens come on again by an admin only while AUTH_TOKEN is the one from before", async () => {
    await give(owner, "oidc");
    await give(owner, "passkey");
    await give(w.ada.userId, "passkey");
    await put(ADMINS, "on");
    const ada = await signedIn(w.ada.userId, "passkey");
    expect((await flip(ada, "TOKEN_SIGN_IN", "off")).status).toBe(200);
    await w.run(`INSERT INTO owner_secrets (hash, user_id, created_at) VALUES (?, ?, ?)`, await hashToken("a-newer-secret"), owner, Date.now() + 1000);
    w.env = { ...w.env, AUTH_TOKEN: "a-newer-secret" } as Env;
    expect(await flip(ada, "TOKEN_SIGN_IN", "on")).toMatchObject({ status: 409, body: { code: "owner_turns_on" } });
    expect((await flip(await signedIn(owner, "oidc"), "TOKEN_SIGN_IN", "on")).status).toBe(200);
  });
});

describe("the activity log cannot be written", () => {
  it("off goes ahead and says so, on does not", async () => {
    await give(owner, "oidc");
    await give(w.dana.userId, "passkey");
    const [me, dana] = [await signedIn(owner, "oidc"), await signedIn(w.dana.userId, "passkey")];
    await put(ADMINS, "on");
    await put("EMAIL_CODES", "on");
    await breakLog();
    for (const name of [PASSKEY, GOOGLE, "TOKEN_SIGN_IN", ADMINS]) expect(await flip(me, name, "off"), name).toMatchObject({ status: 200, body: { ok: true, logged: false } });
    expect(await me("PUT", "/sign-in/codes", { on: false, admins: false })).toMatchObject({ status: 200, body: { logged: false } });
    expect((await dana("GET", "/team/me")).status).toBe(401);
    const all = { [PASSKEY]: "off", [GOOGLE]: "off", TOKEN_SIGN_IN: "off", [ADMINS]: "off", EMAIL_CODES: "off" };
    expect(await state()).toEqual(all);
    for (const name of [PASSKEY, GOOGLE, "TOKEN_SIGN_IN", ADMINS]) expect(await flip(me, name, "on"), name).toMatchObject({ status: 503, body: { code: "not_logged" } });
    expect(await state()).toEqual(all);
    // The second try asks the same questions.
    expect(await flip(me, SSO, "off")).toMatchObject({ status: 409, body: { code: "last_way_in" } });
  });
});

describe("a switch that cannot be read", () => {
  it("opens nothing and shuts nobody out for good", async () => {
    for (const way of ["passkey", "oidc"] as const) await give(way === "passkey" ? w.dana.userId : owner, way);
    const [me, dana] = [await signedIn(owner, "oidc"), await signedIn(w.dana.userId, "passkey")];
    await put(GOOGLE, "off");
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    const broken = vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { if (/sign_in_state/.test(sql)) throw new Error("D1 is down"); return prepare(sql); });
    for (const who of [me, dana]) expect((await who("GET", "/team/me").catch(() => ({ status: 500 }))).status).toBeGreaterThanOrEqual(400);
    for (const path of ["/sign-in/start", "/sign-in/google/start"]) expect((await send({}, "GET", path).catch(() => ({ status: 500 }))).status, path).toBeGreaterThanOrEqual(400);
    broken.mockRestore();
    for (const who of [me, dana]) expect((await who("GET", "/team/me")).status).toBe(200);
    expect((await send({}, "GET", "/sign-in/google/start")).status).toBe(404);
  });
  it.each([[false, false], [true, false], [true, true]])("a setup code is the way back, and turns passkeys on again (the activity log broken: %s, single sign-on required: %s)", async (broken, required) => {
    // What no route lets happen: everything off, and nothing left.
    for (const name of METHODS) await put(name, "off");
    await noTokens();
    w.env = { ...w.env, SETUP_CODE: CODE } as Env;
    if (required) await w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    if (broken) await breakLog();
    const device = new Authenticator(ORIGIN);
    const at = { Origin: ORIGIN, "X-SB-Session": "1" };
    const started = await worker.fetch(new Request(`${ORIGIN}/setup/start`, { method: "POST", headers: { ...at, "Content-Type": "application/json" }, body: JSON.stringify({ code: CODE }) }), w.env, ctx);
    expect(started.status).toBe(200);
    const cookie = started.headers.getSetCookie().map((c) => c.split("; ")[0]).join("; ");
    const done = await worker.fetch(new Request(`${ORIGIN}/setup/finish`, { method: "POST", headers: { ...at, Cookie: cookie, "Content-Type": "application/json" }, body: JSON.stringify({ code: CODE, response: device.create(((await started.json()) as any).options) }) }), w.env, ctx);
    expect(done.status).toBe(200);
    const session = done.headers.getSetCookie().map((c) => c.split("; ")[0]).join("; ");
    expect((await send({ ...at, Cookie: session }, "GET", "/team/me")).status).toBe(200);
    expect(await state()).toMatchObject({ [PASSKEY]: "on", [GOOGLE]: "off", [SSO]: "off" });
    expect(await lines()).toEqual(broken ? [] : [{ by: owner, name: PASSKEY, old: "off", new: "on" }]);
    expect(await w.rows(`SELECT 1 FROM setup_codes_used`)).toHaveLength(1);
  });
});
