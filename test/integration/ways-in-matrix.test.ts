/**
 * The four ways in beside one another: a passkey, single sign-on, Google and an emailed code, each with a person who has only that
 * one. What each does alone is in its own file; here is that none is taken for another. The real Worker, the real OAuth library,
 * a real SQLite, a device that signs, two providers and a mailbox.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import { mayDecide } from "../../src/approvals/requests";
import { writeOverrides } from "../../src/config";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import type { Identity } from "../../src/lib/identity";
import { createSession, type SessionMethod } from "../../src/lib/session";
import { createMember, setMemberSuspended } from "../../src/lib/team-admin";
import { hashToken } from "../../src/lib/identity";
import { linkSignIn } from "../../src/oidc/flow";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { mayReview } from "../../src/skills/service";
import { Authenticator } from "../helpers/fake-authenticator";
import { GOOGLE_ENV, isGoogle, ISSUER, makeFakeGoogle, makeFakeOidc, OIDC_ENV, type FakeOidc } from "../helpers/fake-oidc";
import { dropSettingsKey, makeMemoryKV } from "../helpers/make-env";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const ORIGIN = "https://brain.example", OFFICE = "203.0.113.7", TOOL_REDIRECT = "https://tool.example/callback", VERIFIER = "v".repeat(64);
const DASHBOARD = { Origin: ORIGIN, "X-SB-Session": "1", "Content-Type": "application/json" };
const WAYS = ["passkey", "sso", "google", "code"] as const;
type Way = (typeof WAYS)[number];

let w: NotifyWorld;
let owner: string;
let google: FakeOidc;
let provider: FakeOidc;
let mails: { to: string[]; text: string }[];
let pending: Promise<unknown>[];
let device: Authenticator;
/** The person with only this way in. */
let who: Record<Way, string>;
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const settled = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
const set = (more: Partial<Env>) => { w.env = { ...w.env, ...more } as Env; };
const emailOf = (way: string) => `${way}@example.com`;
const confirmed = (id: string, email: string) => w.run(`UPDATE users SET email = ?1, email_confirmed = ?1, email_confirmed_at = 5 WHERE id = ?2`, email, id);
const linked = (id: string, issuer: string, subject: string) => w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, ?, 'x', ?, 7)`, issuer, subject, id);

beforeEach(async () => {
  [pending, mails] = [[], []];
  resetSettingsKeyCache();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  w = await makeNotifyWorld({ RESEND_API_KEY: "re_test", OAUTH_KV: kv, ...OIDC_ENV, ...GOOGLE_ENV } as any);
  owner = w.roots.ownerUserId;
  [google, provider] = [await makeFakeGoogle(), await makeFakeOidc()];
  provider.install();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.resend.com/")) { mails.push(JSON.parse(init!.body as string)); return Response.json({ id: "x" }); }
    return (isGoogle(input) ? google : provider).fetch(input, init);
  }));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await writeOverrides(w.env, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" });
  who = {} as Record<Way, string>;
  for (const way of WAYS) who[way] = (await createMember(w.env, { name: way, email: emailOf(way) })).member.userId;
  expect((await codes(true)).status).toBe(200);
  await linked(who.sso, ISSUER, "sso");
  await linked(who.google, "google", "google");
  await confirmed(who.code, emailOf("code"));
  device = new Authenticator(ORIGIN);
  // Its first passkey is made in a session of its own: with single sign-on set up an invite is for that.
  await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('first', 'first', ?, 'brain.example', 'k', 0, 'Key', 1)`, who.passkey);
  const b = await holding(who.passkey, "passkey", "first");
  const { options } = (await b.api("POST", "/sign-in/passkey/new", {})).body;
  expect((await b.api("POST", "/sign-in/passkey/save", { response: device.create(options) })).status).toBe(201);
});
afterEach(async () => { await settled(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.sqlite.close(); });

class Browser {
  cookies = new Map<string, string>();
  async go(method: string, url: string, body?: BodyInit, headers: Record<string, string> = {}) {
    const all = new Headers({ "CF-Connecting-IP": OFFICE, ...headers });
    if (this.cookies.size) all.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await worker.fetch(new Request(new URL(url, ORIGIN), { method, headers: all, body, redirect: "manual" }), w.env, ctx);
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split("; ")[0], at = pair.indexOf("=");
      if (line.includes("Max-Age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await res.text();
    await settled();
    return { status: res.status, text, at: res.headers.get("Location") ?? "" };
  }
  async api(method: string, path: string, body?: unknown, token?: string) {
    const r = await this.go(method, path, body === undefined ? undefined : JSON.stringify(body), { ...DASHBOARD, ...(token && { Authorization: `Bearer ${token}` }) });
    return { status: r.status, body: (() => { try { return JSON.parse(r.text); } catch { return r.text; } })() };
  }
  me = async (): Promise<string | number> => { const r = await this.api("GET", "/team/me"); return r.status === 200 ? r.body.profile.userId : r.status; };
}
/** One of the switches of the ways in, by whoever has AUTH_TOKEN. */
const flip = async (name: string, ...values: ("off" | "on")[]) => { for (const value of values) expect((await new Browser().api("PATCH", "/config", { [name]: value }, "test-token")).status).toBe(200); };
const codes = (on: boolean, admins = false) => new Browser().api("PUT", "/sign-in/codes", { on, admins }, "test-token");
/** A browser with a session of this kind, as the Worker makes it. */
async function holding(id: string, method: SessionMethod, opened?: string | number) {
  const made = await createSession(w.env, id, method, opened);
  if (!made) throw new Error(`no session for ${method}`);
  const b = new Browser(), pair = made.cookie.split("; ")[0], at = pair.indexOf("=");
  b.cookies.set(pair.slice(0, at), pair.slice(at + 1));
  return b;
}

/** Signs in this way from the start, for the dashboard or for an app (`query`), and says where it ended. */
async function signIn(way: Way, query = "", b = new Browser()) {
  const ask = query && `?return=oauth&${query}`;
  if (way === "passkey") {
    const start = await b.api("POST", "/sign-in/passkey/start", {});
    if (start.status !== 200) return { b, status: start.status, text: "", at: "" };
    const response = device.get(start.body.options);
    return { b, ...(query ? await b.go("POST", `/sign-in/passkey/tool?${query}`, new URLSearchParams({ response: JSON.stringify(response) })) : { ...(await b.go("POST", "/sign-in/passkey/finish", JSON.stringify({ response }), DASHBOARD)) }) };
  }
  if (way === "code") {
    const before = mails.length;
    await b.go("POST", `/sign-in/code${ask}`, new URLSearchParams({ email: emailOf("code") }));
    // No mail: whatever somebody types.
    const code = mails.length > before ? /^(\d{8})\n/.exec(mails.at(-1)!.text)![1] : "12345678";
    return { b, ...(await b.go("POST", `/sign-in/code/check${ask}`, new URLSearchParams({ code }))) };
  }
  const start = await b.go("GET", `/sign-in/${way === "google" ? "google/" : ""}start${ask}`);
  if (start.status !== 302) return { b, ...start };
  return { b, ...(await b.go("GET", (way === "google" ? google : provider).signIn(start.at, { sub: way, email: emailOf(way) }).href)) };
}
async function connect(way: Way): Promise<string> {
  const made = await new Browser().api("POST", "/oauth/register", { redirect_uris: [TOOL_REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" });
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))).toString("base64url");
  const { b, text } = await signIn(way, String(new URLSearchParams({ response_type: "code", client_id: made.body.client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read", code_challenge: challenge, code_challenge_method: "S256" })));
  const done = await b.go("POST", "/sign-in/confirm", new URLSearchParams({ confirm: /name="confirm" value="([^"]+)"/.exec(text)![1] }));
  const grant = new URLSearchParams({ client_id: made.body.client_id, grant_type: "authorization_code", code: new URL(done.at).searchParams.get("code")!, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER });
  return JSON.parse((await b.go("POST", "/oauth/token", grant)).text).access_token;
}
const mcp = async (token: string) => (await new Browser().go("POST", "/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` })).status;

const everybody = (value: string): Record<Way, string> => ({ passkey: value, sso: value, google: value, code: value });
const OPEN = everybody("+++");
const requireSso = () => w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
const each = async (change: (id: string) => Promise<unknown>) => { for (const way of WAYS) await change(who[way]); };
const child = async (id: string) => {
  await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0) ON CONFLICT(name) DO UPDATE SET value = 'family'`);
  await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', ?, 1, 2)`, id, owner);
};
const admins = () => each((id) => w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, id));
const elsewhere = { OIDC_ISSUER: "https://id.other.test" } as Partial<Env>;

/**
 * After the change, for each way: the session from before, the AI app from before, and signing in anew. "+" works, "-" does not, and "?" is
 * a 503: nobody can tell now, and the app keeps its connection. A session ends within a day, whatever the rules for apps say.
 */
const MATRIX: [string, () => unknown, Record<Way, string>][] = [
  ["nothing changed", () => {}, OPEN],
  ["single sign-on required", requireSso, { ...everybody("---"), sso: "+++" }],
  ["suspended", () => each((id) => setMemberSuspended(w.env, owner, id, true)), everybody("---")],
  ["a child in a family", () => each(child), { ...OPEN, code: "---" }],
  ["made an admin, with codes for members", admins, { ...OPEN, code: "---" }],
  ["made an admin, with codes for admins too", async () => { await admins(); await codes(true, true); }, OPEN],
  ["another network", () => new Browser().api("PUT", "/networks", { on: true, networks: [{ range: "198.51.100.0/24", note: "" }] }, "test-token").then(async (r) => {
    // Whoever turns it on has to be inside, so the rule is made from here and then moved.
    if (r.status !== 200) {
      expect((await new Browser().api("PUT", "/networks", { on: true, networks: [{ range: "203.0.113.0/24", note: "" }] }, "test-token")).status).toBe(200);
      await w.run(`UPDATE sign_in_state SET value = replace(value, '203.0.113.', '198.51.100.')`);
    }
    // Allowed networks are for signing in and the dashboard. An AI app calls from its maker's network (src/networks/check.ts).
  }), everybody("-+-")],
  ["the provider changed", () => set(elsewhere), { ...OPEN, sso: "-+-" }],
  ["the provider changed, single sign-on required", async () => { set(elsewhere); await requireSso(); }, everybody("---")],
  ["the provider's address spelled in another way, single sign-on required", async () => { set({ OIDC_ISSUER: `${ISSUER}/` }); await requireSso(); }, { ...everybody("---"), sso: "-?-" }],
  ["the provider gone", () => set({ OIDC_CLIENT_SECRET: "" }), { ...OPEN, sso: "-+-" }],
  ["the provider gone, single sign-on required", async () => { set({ OIDC_CLIENT_SECRET: "" }); await requireSso(); }, { ...everybody("---"), sso: "-?-" }],
  ["Google taken away", () => set({ GOOGLE_CLIENT_SECRET: "" }), { ...OPEN, google: "-+-" }],
  // The app too, as with single sign-on required: it is refused at its next request, and disconnected.
  ["passkeys switched off", () => flip("PASSKEY_SIGN_IN", "off"), { ...OPEN, passkey: "---" }],
  ["Google switched off", () => flip("GOOGLE_SIGN_IN", "off"), { ...OPEN, google: "---" }],
  ["single sign-on switched off", () => flip("SSO_SIGN_IN", "off"), { ...OPEN, sso: "---" }],
  ["all three switched off and on again", async () => { for (const name of ["PASSKEY_SIGN_IN", "GOOGLE_SIGN_IN", "SSO_SIGN_IN"]) await flip(name, "off", "on"); }, { ...everybody("-++"), code: "+++" }],
  ["single sign-on switched off, with Google itself as its provider", async () => { set({ OIDC_ISSUER: "https://accounts.google.com" }); await flip("SSO_SIGN_IN", "off"); }, { ...OPEN, sso: "---", google: "-+-" }],
  ["codes turned off", () => codes(false), { ...OPEN, code: "---" }],
  ["another address", () => each((id) => w.run(`UPDATE users SET email = 'new-' || email WHERE id = ?`, id)), { ...OPEN, code: "---" }],
  ["their sign-in removed", () => each((id) => new Browser().api("POST", "/team/members/unlink", { id }, "test-token")), everybody("---")],
  ["eight days later, with seven allowed", async () => {
    await w.env.OAUTH_KV.put("config:MAX_SIGN_IN_AGE_DAYS", "7");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 8 * 86_400_000);
  }, everybody("--+")],
];

describe("each way in, after", () => {
  it.each(MATRIX)("%s", async (_, change, expected) => {
    const before = {} as Record<Way, { b: Browser; app: string }>;
    for (const way of WAYS) {
      before[way] = { b: (await signIn(way)).b, app: await connect(way) };
      expect([way, await before[way].b.me(), await mcp(before[way].app)]).toEqual([way, who[way], 200]);
    }
    await change();
    const seen = {} as Record<Way, string>;
    for (const way of WAYS) {
      const app = await mcp(before[way].app);
      seen[way] = [(await before[way].b.me()) === who[way] ? "+" : "-", app === 200 ? "+" : app === 503 ? "?" : "-", (await (await signIn(way)).b.me()) === who[way] ? "+" : "-"].join("");
    }
    expect(seen).toEqual(expected);
  });

  it("the owner has every way but the code, whatever is switched on", async () => {
    await codes(true, true);
    for (const table of ["passkeys", "user_identities"]) await w.run(`UPDATE ${table} SET user_id = ? WHERE ${table === "passkeys" ? "id <> 'first'" : "subject = 'google'"}`, owner);
    device.userId = owner;
    await w.run(`UPDATE users SET email = NULL, email_confirmed = '' WHERE id = ?`, who.code);
    await confirmed(owner, emailOf("code"));
    for (const way of ["passkey", "google"] as const) expect(await (await signIn(way)).b.me()).toBe(owner);
    await w.run(`DELETE FROM user_identities WHERE subject = 'sso'`);
    await w.run(`UPDATE user_identities SET issuer = ?, subject = 'sso' WHERE user_id = ?`, ISSUER, owner);
    expect(await (await signIn("sso")).b.me()).toBe(owner);
    expect(await (await signIn("code")).b.me()).toBe(401);
    expect(mails).toEqual([]);
  });
});

/** The owner takes over the ways of the others: the device, and the account at each provider. */
const ownerHas = async (...ways: Way[]) => {
  await w.run(`DELETE FROM passkeys WHERE id = 'first'`);
  if (ways.includes("passkey")) { await w.run(`UPDATE passkeys SET user_id = ?`, owner); device.userId = owner; }
  for (const way of ["sso", "google"] as const) if (ways.includes(way)) await w.run(`UPDATE user_identities SET user_id = ? WHERE subject = ?`, owner, way);
};
const saveGoogle = async (secret: string) => {
  set({ GOOGLE_CLIENT_ID: undefined, GOOGLE_CLIENT_SECRET: undefined });
  await saveSetting(w.env, "GOOGLE_CLIENT_ID", GOOGLE_ENV.GOOGLE_CLIENT_ID, owner);
  await saveSetting(w.env, "GOOGLE_CLIENT_SECRET", secret, owner);
};
const WRONG = "a-secret-the-provider-does-not-know-xxxxxxxx";
const patch = async (b: Browser, name: string, value: string) => { const { status, body } = await b.api("PATCH", "/config", { [name]: value }); return [status, body.code]; };
/** Lets this person, who has only that way, move the switches, and signs them in. */
const adminBy = async (way: Way) => { await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, who[way]); await flip("ADMINS_CHANGE_SIGN_IN", "on"); return (await signIn(way)).b; };

/** An admin the owner does not let move the switches. */
const plainAdmin = async (way: Way) => { await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, who[way]); return (await signIn(way)).b; };

describe("a provider that refuses is no way in for the owner", () => {
  /** Its secret is wrong, or right again. */
  const secretOf = { sso: async (ok: boolean) => set({ OIDC_CLIENT_SECRET: ok ? OIDC_ENV.OIDC_CLIENT_SECRET : WRONG }), google: (ok: boolean) => saveGoogle(ok ? GOOGLE_ENV.GOOGLE_CLIENT_SECRET : WRONG) };
  it.each(["sso", "google"] as const)("%s: passkeys stay on until the owner came in with it, and then go off", async (way) => {
    await ownerHas("passkey", way);
    await secretOf[way](false);
    const me = (await signIn("passkey")).b;
    expect(await patch(me, "TOKEN_SIGN_IN", "off")).toEqual([200, undefined]);
    expect(await patch(me, "PASSKEY_SIGN_IN", "off")).toEqual([409, "sign_in_with_link"]);
    expect(await (await signIn(way)).b.me()).toBe(401);
    expect(await (await signIn("passkey")).b.me()).toBe(owner);
    // What the refusal says to do.
    await secretOf[way](true);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1000);
    const again = (await signIn(way)).b;
    expect(await again.me()).toBe(owner);
    expect(await patch(again, "PASSKEY_SIGN_IN", "off")).toEqual([200, undefined]);
    expect(await (await signIn(way)).b.me()).toBe(owner);
    // And now it is the last one.
    expect(await patch(again, way === "sso" ? "SSO_SIGN_IN" : "GOOGLE_SIGN_IN", "off")).toEqual([409, "last_way_in"]);
  });
  it("a session from before the secret was changed proves nothing about the new one", async () => {
    await ownerHas("passkey", "google");
    await saveGoogle(GOOGLE_ENV.GOOGLE_CLIENT_SECRET);
    const me = (await signIn("google")).b;
    expect(await patch(me, "TOKEN_SIGN_IN", "off")).toEqual([200, undefined]);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 1000);
    expect((await me.api("PUT", "/settings/secrets/GOOGLE_CLIENT_SECRET", { value: WRONG })).status).toBe(200);
    expect(await me.me()).toBe(owner);
    expect(await patch(me, "PASSKEY_SIGN_IN", "off")).toEqual([409, "sign_in_with_link"]);
  });
  /** Its values come from Settings, not from Cloudflare. */
  const saved = { google: () => saveGoogle(GOOGLE_ENV.GOOGLE_CLIENT_SECRET), sso: async () => {
    set({ OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined });
    for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(w.env, name as "OIDC_ISSUER", value as string, owner);
  } };
  const secretPath = { google: "/settings/secrets/GOOGLE_CLIENT_SECRET", sso: "/settings/secrets/OIDC_CLIENT_SECRET" };
  const aSecondLater = () => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 1000); };
  it.each(["sso", "google"] as const)("%s: tokens stay on for a session from before its secret was changed, until the owner came in again", async (way) => {
    await saved[way]();
    await ownerHas(way);
    const me = (await signIn(way)).b;
    aSecondLater();
    expect((await me.api("PUT", secretPath[way], { value: WRONG })).status).toBe(200);
    expect(await patch(me, "TOKEN_SIGN_IN", "off")).toEqual([409, "sign_in_with_link"]);
    expect((await me.api("GET", "/sign-in/token-status")).body).toMatchObject({ canTurnOff: false, blockedCode: "sign_in_with_link" });
    expect((await new Browser().api("PUT", secretPath[way], { value: { sso: OIDC_ENV.OIDC_CLIENT_SECRET, google: GOOGLE_ENV.GOOGLE_CLIENT_SECRET }[way] }, "test-token")).status).toBe(200);
    vi.setSystemTime(Date.now() + 1000);
    expect(await patch((await signIn(way)).b, "TOKEN_SIGN_IN", "off")).toEqual([200, undefined]);
  });
  it("the last passkey stays while tokens are off and the link is not proven", async () => {
    await saveGoogle(WRONG);
    await ownerHas("passkey", "google");
    const me = (await signIn("passkey")).b;
    expect(await patch(me, "TOKEN_SIGN_IN", "off")).toEqual([200, undefined]);
    const [{ id }] = await w.rows(`SELECT id FROM passkeys WHERE user_id = ?`, owner);
    expect(await me.api("POST", "/sign-in/passkey/remove", { id })).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
    expect(await (await signIn("passkey")).b.me()).toBe(owner);
  });
  it.each(["sso", "google"] as const)("%s: Settings knows that it is the owner's only way in, and saves new values all the same", async (way) => {
    await saved[way]();
    await ownerHas(way);
    const me = (await signIn(way)).b, only = async (b = me) => (await b.api("GET", "/settings/secrets")).body.onlyWayIn;
    expect(await only()).toBeNull(); // AUTH_TOKEN
    expect(await patch(me, "TOKEN_SIGN_IN", "off")).toEqual([200, undefined]);
    const provider = way === "sso" ? "oidc" : "google";
    expect(await only()).toBe(provider);
    expect((await me.api("PUT", secretPath[way], { value: WRONG })).body).toMatchObject({ ok: true, onlyWayIn: provider });
    expect(await only(await plainAdmin("passkey"))).toBeNull(); // the owner's to know
    await w.run(`UPDATE passkeys SET user_id = ?`, owner);
    expect(await only()).toBeNull();
  });
  it("no admin requires single sign-on over a passkey that is all the owner surely has, whoever turned tokens off", async () => {
    await saved.sso();
    await ownerHas("sso", "passkey");
    await saveSetting(w.env, "OIDC_CLIENT_SECRET", WRONG, owner);
    const admin = await plainAdmin("google"), me = (await signIn("passkey")).b;
    expect(await patch(me, "TOKEN_SIGN_IN", "off")).toEqual([200, undefined]);
    expect(await patch(admin, "REQUIRE_SSO", "on")).toEqual([409, "owner_requires_sso"]);
    expect(await (await signIn("passkey")).b.me()).toBe(owner);
  });
  it("a setup code works with single sign-on required and a log that cannot be written", async () => {
    const code = "setup-code-".padEnd(43, "x");
    set({ SETUP_CODE: code });
    await ownerHas("sso");
    await requireSso();
    await w.run(`CREATE TRIGGER no_line BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'the log is full'); END`);
    const b = new Browser(), made = new Authenticator(ORIGIN);
    const { options } = (await b.api("POST", "/setup/start", { code })).body;
    expect((await b.api("POST", "/setup/finish", { code, response: made.create(options) })).status).toBe(200);
    expect(await b.me()).toBe(owner);
    expect(await w.env.OAUTH_KV.get("config:REQUIRE_SSO")).not.toBe("on");
  });
  it.each([[["TOKEN_SIGN_IN", "PASSKEY_SIGN_IN"]], [["PASSKEY_SIGN_IN", "TOKEN_SIGN_IN"]]])("an admin cannot leave them with it: %s", async ([first, second]) => {
    await saveGoogle(WRONG);
    await ownerHas("passkey", "google");
    await signIn("passkey");
    const admin = await adminBy("sso");
    expect(await patch(admin, first, "off")).toEqual([200, undefined]);
    expect(await patch(admin, second, "off")).toEqual([409, "last_way_in"]);
    expect(await patch(admin, "GOOGLE_SIGN_IN", "off")).toEqual([200, undefined]);
    const left = first === "TOKEN_SIGN_IN" ? await (await signIn("passkey")).b.me() : (await new Browser().api("GET", "/team/me", undefined, "test-token")).body.profile.userId;
    expect(left).toBe(owner);
  });
});

describe("an admin on another address of the install", () => {
  const at = async (host: string, b: Browser, name: string) => {
    const cookie = [...b.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await worker.fetch(new Request(`${host}/config`, { method: "PATCH", headers: { ...DASHBOARD, Origin: host, Cookie: cookie, "CF-Connecting-IP": OFFICE }, body: JSON.stringify({ [name]: "off" }) }), w.env, ctx);
    await settled();
    return [res.status, ((await res.json()) as any).code];
  };
  const DAYS = 86_400_000;
  it("cannot count an old passkey of the owner's there", async () => {
    await ownerHas("sso");
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at, last_used_at) VALUES ('old', 'old', ?, 'old.example', 'k', 0, 'Old', 1, ?)`, owner, Date.now() - 31 * DAYS);
    const admin = await adminBy("google");
    for (const host of ["https://old.example", ORIGIN]) expect([host, await at(host, admin, "TOKEN_SIGN_IN")]).toEqual([host, [409, "last_way_in"]]);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_SIGN_IN', 'off', '', 1)`);
    for (const host of ["https://old.example", ORIGIN]) expect([host, await at(host, admin, "SSO_SIGN_IN")]).toEqual([host, [409, "last_way_in"]]);
    expect(await (await signIn("sso")).b.me()).toBe(owner);
  });
  it("can go by one that the owner signs in with where the admin is", async () => {
    await ownerHas("passkey", "sso");
    await w.run(`UPDATE passkeys SET created_at = 1`);
    const admin = await adminBy("google");
    expect(await at(ORIGIN, admin, "TOKEN_SIGN_IN")).toEqual([409, "last_way_in"]);
    expect(await (await signIn("passkey")).b.me()).toBe(owner);
    expect(await at("https://old.example", admin, "TOKEN_SIGN_IN")).toEqual([409, "last_way_in"]);
    expect(await at(ORIGIN, admin, "TOKEN_SIGN_IN")).toEqual([200, undefined]);
  });
});

describe("what the help says about a way that is off", () => {
  it.each(["sso", "google", "passkey"] as const)("%s: whoever has only that cannot be invited until their sign-in is removed, or gets in once it is on again", async (way) => {
    const name = { sso: "SSO_SIGN_IN", google: "GOOGLE_SIGN_IN", passkey: "PASSKEY_SIGN_IN" }[way];
    const as = (path: string) => new Browser().api("POST", `/team/members/${path}`, { id: who[way] }, "test-token");
    await flip(name, "off");
    expect((await as("invite")).status).toBe(409);
    await flip(name, "on");
    expect(await (await signIn(way)).b.me()).toBe(who[way]);
    await flip(name, "off");
    expect((await as("unlink")).status).toBe(200);
    expect((await as("invite")).status).toBe(201);
    expect((await w.rows(`SELECT user_id FROM passkeys WHERE user_id = ?1 UNION ALL SELECT user_id FROM user_identities WHERE user_id = ?1`, who[way])).length).toBe(0);
  });
  it("an AI app that asked while its way was off works again with codes, and has to be connected again with the others", async () => {
    const found: Record<string, number> = {};
    for (const way of WAYS) {
      const app = await connect(way);
      const turn = (on: boolean) => (way === "code" ? codes(on) : flip({ sso: "SSO_SIGN_IN", google: "GOOGLE_SIGN_IN", passkey: "PASSKEY_SIGN_IN" }[way], on ? "on" : "off"));
      await turn(false);
      expect(await mcp(app), way).toBe(401);
      await turn(true);
      found[way] = await mcp(app);
    }
    expect(found).toEqual({ passkey: 401, sso: 401, google: 401, code: 200 });
  });
  it("an invite for single sign-on, or a sign-in half way, says that it is off, and nothing is there before it is set up", async () => {
    const id = (await createMember(w.env, { name: "new", email: "new@example.com" })).member.userId;
    const { link } = (await new Browser().api("POST", "/team/members/invite", { id }, "test-token")).body;
    const path = link.replace(ORIGIN, "");
    expect(path).toMatch(/^\/sign-in\/start\?invite=/);
    const b = new Browser(), { at } = await b.go("GET", "/sign-in/start");
    await flip("SSO_SIGN_IN", "off");
    for (const [who, to] of [[new Browser(), path], [b, provider.signIn(at, { sub: "sso", email: emailOf("sso") }).href]] as const) {
      const page = await who.go("GET", to);
      expect([page.status, page.text.includes("<html"), page.text.includes("single sign-on is off here")]).toEqual([404, true, true]);
      expect(await who.me()).toBe(401);
    }
    set({ OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined });
    expect((await new Browser().go("GET", path)).text).not.toContain("single sign-on is off here");
  });
});

it("the owner's own AI app moves no switch", async () => {
  await w.run(`UPDATE passkeys SET user_id = ? WHERE id <> 'first'`, owner);
  device.userId = owner;
  const app = await connect("passkey");
  expect(await mcp(app)).toBe(200);
  const before = await w.rows(`SELECT name, value FROM sign_in_state ORDER BY name`);
  for (const name of ["PASSKEY_SIGN_IN", "GOOGLE_SIGN_IN", "SSO_SIGN_IN", "TOKEN_SIGN_IN", "ADMINS_CHANGE_SIGN_IN"])
    for (const value of ["on", "off"]) expect([name, (await new Browser().api("PATCH", "/config", { [name]: value }, app)).status]).toEqual([name, 401]);
  for (const on of [true, false]) expect((await new Browser().api("PUT", "/sign-in/codes", { on, admins: false }, app)).status).toBe(401);
  expect(await w.rows(`SELECT name, value FROM sign_in_state ORDER BY name`)).toEqual(before);
});

describe("a role of the owner's", () => {
  // Every way somebody can be somebody here. A new one belongs in this list, with whether the role counts.
  const COUNTS = { passkey: true, sso: true, google: false, code: false, "app by passkey": false, "app by sso": false, "app by google": false, "app by code": false, "app by token": false, token: false, "script key": false };
  /** The dashboard's list, an admin's route and the identity itself, for one request. */
  const seen = async (b: Browser, token?: string) => {
    const me = await b.api("GET", "/team/me", undefined, token);
    return [me.body?.profile?.can?.includes("people.see") ?? false, (await b.api("GET", "/team/members", undefined, token)).status === 200];
  };
  it.each(["auditor", "people"] as const)("%s counts signed in with a passkey or single sign-on, and nowhere else", async (role) => {
    // What it may do comes later. Which ways in it counts for is settled here, over the real routes.
    const { ROLE_MAY } = await import("../../src/lib/permissions");
    const before = ROLE_MAY[role];
    ROLE_MAY[role] = ["people.see"];
    try {
      const found: Record<string, boolean> = {};
      const apps = {} as Record<Way, string>;
      for (const way of WAYS) apps[way] = await connect(way);
      const token = "a-stored-token-of-theirs";
      await w.run(`UPDATE users SET token_hash = ? WHERE id = ?`, await hashToken(token), who.passkey);
      const { key } = (await (await signIn("passkey")).b.api("POST", "/script-keys", { name: "k", scopes: ["read"], locker: "all" })).body;
      expect(key).toBeTruthy();
      await each((id) => w.run(`UPDATE users SET role = ? WHERE id = ?`, role, id));
      await codes(true, true); // codes for admins too, so that this one still signs in
      for (const way of WAYS) {
        const { b } = await signIn(way);
        expect(await b.me(), way).toBe(who[way]);
        const [list, route] = await seen(b);
        expect(route, way).toBe(list);
        found[way] = list;
        // An app is asked for its Identity: no route of the table answers one.
        const { resolveIdentityByUserId } = await import("../../src/lib/identity");
        expect(await mcp(apps[way]), way).toBe(200);
        const [{ at }] = await w.rows(`SELECT email_confirmed_at AS at FROM users WHERE id = ?`, who[way]) as { at: number }[];
        const identity = await (way === "passkey" ? resolveIdentityByUserId(w.env, who[way], undefined, undefined, undefined, ((await w.rows(`SELECT id FROM passkeys WHERE id <> 'first'`))[0].id) as string)
          : way === "code" ? resolveIdentityByUserId(w.env, who[way], undefined, undefined, undefined, undefined, undefined, undefined, at) : resolveIdentityByUserId(w.env, who[way], 7, undefined, undefined, way === "google" ? "none" : undefined));
        expect(identity!.role).toBe("member");
        found[`app by ${way}`] = !!identity!.orgRole;
      }
      const { resolveIdentityByUserId } = await import("../../src/lib/identity");
      found["app by token"] = !!(await resolveIdentityByUserId(w.env, who.passkey, undefined, undefined, await hashToken(token)))!.orgRole;
      const b = new Browser();
      expect((await b.api("GET", "/team/me", undefined, token)).body.profile.userId).toBe(who.passkey);
      const byToken = await seen(b, token);
      expect(byToken).toEqual([false, false]);
      found.token = byToken[0];
      expect((await b.api("GET", "/count", undefined, key)).status).toBe(200);
      found["script key"] = (await seen(b, key)).some(Boolean);
      expect(found).toEqual(COUNTS);
    } finally { ROLE_MAY[role] = before; }
  });
  it("gives nothing when this version does not know it", async () => {
    await w.run(`UPDATE users SET role = 'chief' WHERE id = ?`, who.sso);
    const { body } = await (await signIn("sso")).b.api("GET", "/team/me");
    expect(body.profile).toMatchObject({ role: "chief", can: [] });
  });
  it("is told in /team/me beside what an admin and a member may do", async () => {
    const can = async (token: string) => (await new Browser().api("GET", "/team/me", undefined, token)).body.profile.can;
    expect(await can("test-token")).toEqual(["logs", "settings.see", "people.see", "people.manage", "run"]);
    const { b } = await signIn("sso");
    expect((await b.api("GET", "/team/me")).body.profile.can).toEqual([]);
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, who.code);
    await codes(true, true);
    expect((await (await signIn("code")).b.api("GET", "/team/me")).body.profile).toMatchObject({ role: "member", can: [] });
  });
});

describe("a code is no link", () => {
  /** A row no route makes, as if one had. */
  const forged = async (id: string) => {
    await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'email', ?, ?)`, await hashToken("forged"), id, Date.now(), Date.now() + 60_000);
    const b = new Browser();
    b.cookies.set("__Host-sb_session", "forged");
    return b;
  };
  it("neither links Google nor single sign-on to an account, by the route or by the write itself", async () => {
    const { b } = await signIn("code");
    expect(await b.me()).toBe(who.code);
    for (const path of ["/sign-in/google/link", "/sign-in/link", "/sign-in/passkey/new"]) expect(await b.api("POST", path, {}), path).toMatchObject({ status: 403, body: { code: "code_not_enough" } });
    const step = (sessionHash: string) => ({ purpose: { for: "self" as const, sessionHash }, issuer: "google", clientId: "x", subject: "new", label: "", google: true as const });
    const [{ id_hash }] = await w.rows(`SELECT id_hash FROM sessions WHERE user_id = ? AND method = 'email'`, who.code);
    expect(await linkSignIn(w.env, step(id_hash as string))).toBeNull();
    const strong = await holding(who.passkey, "passkey", "first");
    expect(await linkSignIn(w.env, step(await hashToken(strong.cookies.get("__Host-sb_session")!)))).toEqual({ userId: who.passkey });
  });
  it("does not turn tokens off, nor count as a way in where that is asked", async () => {
    const off = (b: Browser) => b.api("PATCH", "/config", { TOKEN_SIGN_IN: "off" });
    await linked(owner, "google", "boss");
    const b = await forged(owner);
    expect((await off(b)).status).not.toBe(200);
    expect(await w.rows(`SELECT value FROM sign_in_state WHERE name = 'TOKEN_SIGN_IN' AND value = 'off'`)).toEqual([]);
    const mine = await holding(owner, "google");
    const { body } = await mine.api("GET", "/sign-in/token-status");
    // They could sign in with one today, but the switch may be turned off tomorrow.
    expect(JSON.stringify(body)).toContain('"code"');
    expect(JSON.stringify(body)).not.toMatch(/"(passkey|sso|google)"/);
    expect((await off(mine)).status).toBe(200);
  });
  // What 0.4.0 looks a session up by is the hash of the whole cookie. What it does with an app is in test/upgrade.
  it("leaves nothing that an older version takes for single sign-on, and neither does Google", async () => {
    for (const way of WAYS) {
      const { b } = await signIn(way), cookie = b.cookies.get("__Host-sb_session")!;
      const rows = (await w.rows(`SELECT id_hash FROM sessions WHERE user_id = ?`, who[way])).map((r) => r.id_hash as string);
      const newer = way === "google" || way === "code";
      expect([way, rows.includes(await hashToken(cookie))]).toEqual([way, !newer]);
      if (!newer) continue;
      for (const row of rows) expect(row).not.toMatch(/^[0-9a-f]{64}$/); // no hash of any cookie
      for (const edited of [cookie.slice(2), rows[0], rows[0].slice(2)]) { b.cookies.set("__Host-sb_session", edited); expect(await b.me(), way).toBe(401); }
      b.cookies.set("__Host-sb_session", cookie);
      expect((await b.api("POST", "/sign-in/out", {})).status).toBe(200);
      expect(await w.rows(`SELECT 1 FROM sessions WHERE id_hash = ?`, rows[0])).toEqual([]);
    }
  });
  it("opens nobody's invite", async () => {
    await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, ?)`, await hashToken("the-invite"), who.code, w.ada.userId, Date.now() + 60_000);
    const b = new Browser();
    await b.go("POST", "/sign-in/code?invite=the-invite", new URLSearchParams({ email: emailOf("code") }));
    await b.go("POST", "/sign-in/code/check?invite=the-invite", new URLSearchParams({ code: /^(\d{8})\n/.exec(mails.at(-1)!.text)![1] }));
    expect(await w.rows(`SELECT used_at FROM sign_in_invites`)).toEqual([{ used_at: null }]);
    expect(await w.rows(`SELECT 1 FROM user_identities WHERE user_id = ?`, who.code)).toEqual([]);
  });
  it("is an admin nowhere the dashboard asks, so no admin's control is offered, and with a passkey the same person is one", async () => {
    await codes(true, true);
    await confirmed(w.ada.userId, "ada@example.com");
    const says = async (b: Browser) => Promise.all(["/health", "/team/roster", "/team/workspaces", "/integrations"].map(async (path) => (await b.api("GET", path)).body.admin));
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk-ada', 'pk-ada', ?, 'brain.example', 'k', 0, 'Key', 1)`, w.ada.userId);
    expect(await says(await holding(w.ada.userId, "passkey", "pk-ada"))).toEqual([true, true, true, true]);
    const b = await holding(w.ada.userId, "email", 5);
    expect(await b.me()).toBe(w.ada.userId);
    expect(await says(b)).toEqual([false, false, false, false]);
  });
  it("decides nothing for others, while Google does like a passkey, and neither does beside single sign-on", async () => {
    const may = async () => Promise.all((["oidc", "passkey", "google", "email"] as const).map(async (method) => {
      const identity = { auth: { via: "session", method } } as Identity;
      return [method, await mayDecide(w.env, identity), await mayReview(w.env, identity)];
    }));
    expect(await may()).toEqual([["oidc", true, true], ["passkey", false, false], ["google", false, false], ["email", false, false]]);
    set({ OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "" });
    expect(await may()).toEqual([["oidc", true, true], ["passkey", true, true], ["google", true, true], ["email", false, false]]);
  });
});

describe("somebody with Google linked and an address here", () => {
  const same = { sub: "stranger", email: emailOf("code") };
  it("an address from Google confirms nothing: not at the link, and not at a sign-in", async () => {
    const { b } = await signIn("google");
    expect(await b.me()).toBe(who.google);
    expect(await w.rows(`SELECT email_confirmed AS c FROM users WHERE id = ?`, who.google)).toEqual([{ c: "" }]);
    await b.go("POST", "/sign-in/code", new URLSearchParams({ email: emailOf("google") }));
    expect(mails).toEqual([]);
  });
  it("a confirmed address does not let in a Google account that has it", async () => {
    const b = new Browser();
    const start = await b.go("GET", "/sign-in/google/start");
    expect((await b.go("GET", google.signIn(start.at, same).href)).status).toBe(403);
    expect(await b.me()).toBe(401);
  });
  it("confirms the address themselves, and then each way goes on without the other", async () => {
    const { b } = await signIn("google");
    expect((await b.api("POST", "/sign-in/codes/address", {})).status).toBe(200);
    expect((await b.api("POST", "/sign-in/codes/confirm", { code: /^(\d{8})\n/.exec(mails.at(-1)!.text)![1] })).status).toBe(200);
    const withCode = new Browser();
    await withCode.go("POST", "/sign-in/code", new URLSearchParams({ email: emailOf("google") }));
    await withCode.go("POST", "/sign-in/code/check", new URLSearchParams({ code: /^(\d{8})\n/.exec(mails.at(-1)!.text)![1] }));
    const both = async () => [await b.me(), await withCode.me()].map((id) => id === who.google);
    expect(await both()).toEqual([true, true]);
    await codes(false);
    expect(await both()).toEqual([true, false]);
    await codes(true);
    set({ GOOGLE_CLIENT_SECRET: "" });
    expect((await (async () => {
      const c = new Browser();
      await c.go("POST", "/sign-in/code", new URLSearchParams({ email: emailOf("google") }));
      await c.go("POST", "/sign-in/code/check", new URLSearchParams({ code: /^(\d{8})\n/.exec(mails.at(-1)!.text)![1] }));
      return [await b.me(), await c.me()];
    })())).toEqual([401, who.google]);
    // An admin removing the sign-in takes both.
    expect((await new Browser().api("POST", "/team/members/unlink", { id: who.google }, "test-token")).status).toBe(200);
    expect(await w.rows(`SELECT email_confirmed AS c FROM users WHERE id = ?`, who.google)).toEqual([{ c: "" }]);
  });
});

describe("what is offered", () => {
  it("in one order for the dashboard and for an AI app: passkey, single sign-on, Google, code", async () => {
    expect((await new Browser().api("GET", "/sign-in/options")).body).toEqual({ tokens: true, oidc: true, passkeys: true, google: true, emailCodes: true });
    const made = await new Browser().api("POST", "/oauth/register", { redirect_uris: [TOOL_REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" });
    const html = async () => (await new Browser().go("GET", `/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: made.body.client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read", code_challenge: "c".repeat(43), code_challenge_method: "S256" })}`)).text;
    const ways = async () => [...(await html()).matchAll(/action="(\/sign-in\/[a-z/]+)"/g)].map((m) => m[1]);
    expect(await ways()).toEqual(["/sign-in/passkey", "/sign-in/start", "/sign-in/google/start", "/sign-in/code"]);
    await requireSso();
    expect(await ways()).toEqual(["/sign-in/start"]);
    expect((await new Browser().api("GET", "/sign-in/options")).body).toEqual({ tokens: true, oidc: true, requireSso: true });
  });
});

describe("whoever changes a way in, the owner still comes in", () => {
  const keyOf = async () => (await w.rows(`SELECT id FROM passkeys WHERE user_id = ? ORDER BY id`, owner))[0].id;
  const ownersPasskey = async () => {
    await w.run(`DELETE FROM passkeys WHERE id = 'first'`);
    await w.run(`UPDATE passkeys SET user_id = ?`, owner);
    device.userId = owner;
  };
  const ownersLink = (way: "google" | "sso") => w.run(`UPDATE user_identities SET user_id = ? WHERE subject = ?`, owner, way);
  const saveAll = async (values: Record<string, string>) => {
    set(Object.fromEntries(Object.keys(values).map((name) => [name, undefined])));
    for (const [name, value] of Object.entries(values)) await saveSetting(w.env, name, value, owner);
  };
  const refuses = (name: string) => saveSetting(w.env, name, "a-secret-the-provider-does-not-know-xxxxxxxxxx", owner);
  /** The owner came in with a setup code that ends everything else: TOKEN_SIGN_IN still says on, and AUTH_TOKEN opens nothing. */
  const afterSetup = async () => {
    const code = "setup-code-".padEnd(43, "x"), b = new Browser();
    set({ SETUP_CODE: code });
    await w.run(`DELETE FROM passkeys WHERE id = 'first'`);
    device = new Authenticator(ORIGIN);
    const { options } = (await b.api("POST", "/setup/start", { code })).body;
    expect((await b.api("POST", "/setup/finish", { code, response: device.create(options), endOthers: true })).status).toBe(200);
    expect((await new Browser().api("GET", "/team/me", undefined, "test-token")).status).toBe(401);
    expect((await b.api("GET", "/sign-in/token-status")).body.tokenSignIn).toBe("on");
    return b;
  };
  const byPasskey = async () => (await signIn("passkey")).b;

  it("the owner does not require single sign-on over a link that opens nothing, while tokens are off", async () => {
    await saveAll(OIDC_ENV);
    await ownersPasskey();
    await ownersLink("sso");
    await refuses("OIDC_CLIENT_SECRET");
    const b = await byPasskey();
    expect((await b.api("PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(200);
    expect(await b.api("PATCH", "/config", { REQUIRE_SSO: "on" })).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
    expect(await (await byPasskey()).me()).toBe(owner);
  });
  it("the last passkey stays while tokens are on and AUTH_TOKEN opens nothing, and their sign-in then goes without it", async () => {
    await saveAll(GOOGLE_ENV);
    const b = await afterSetup();
    await ownersLink("google");
    await refuses("GOOGLE_CLIENT_SECRET");
    expect(await b.api("POST", "/sign-in/passkey/remove", { id: await keyOf() })).toMatchObject({ status: 409, body: { code: "sign_in_with_link" } });
    expect((await b.api("POST", "/team/members/unlink", { id: owner })).body).toMatchObject({ ok: true, unlinked: true });
    expect(await (await byPasskey()).me()).toBe(owner);
  });
  it.each([true, false])("a passkey counts only while it can sign in: the settings key is lost, with values saved: %s", async (saved) => {
    await ownersPasskey();
    const b = await byPasskey();
    if (saved) await saveSetting(w.env, "RESEND_API_KEY", "re_saved_with_the_key", owner);
    await dropSettingsKey(w.env.OAUTH_KV);
    resetSettingsKeyCache();
    await w.run(`UPDATE app_settings_key SET created_at = 0`);
    const off = () => b.api("PATCH", "/config", { TOKEN_SIGN_IN: "off" });
    if (saved) {
      expect((await new Browser().api("POST", "/sign-in/passkey/start", {})).body.code).toBe("key_lost");
      expect((await off()).status).toBe(409);
      expect((await new Browser().api("GET", "/team/me", undefined, "test-token")).status).toBe(200);
      expect((await b.api("POST", "/settings/secrets/reset-key")).status).toBe(200);
    }
    // With nothing saved the next sign-in makes a new key by itself.
    expect((await off()).status).toBe(200);
    expect(await (await byPasskey()).me()).toBe(owner);
  });
  it("AUTH_TOKEN deleted in Cloudflare still opens the owner's account, and a new value ends the old one", async () => {
    const old = async () => (await new Browser().api("GET", "/team/me", undefined, "test-token")).status;
    expect(await old()).toBe(200);
    // A changed secret always comes with new instances, which a new object for the database stands for.
    const change = (AUTH_TOKEN?: string) => set({ AUTH_TOKEN, DB: Object.create(w.env.DB) });
    change();
    expect(await old()).toBe(200);
    change("another-token");
    expect((await new Browser().api("GET", "/team/me", undefined, "another-token")).status).toBe(200);
    expect(await old()).toBe(401);
  });
  it("a new token of their own takes nothing away then: it opens their account, and the passkey stays", async () => {
    const b = await afterSetup();
    const { status, body } = await b.api("POST", "/team/members/token", { id: owner });
    expect(status).toBe(200);
    expect((await new Browser().api("GET", "/team/me", undefined, body.token)).status).toBe(200);
    expect(await (await byPasskey()).me()).toBe(owner);
  });
  it("nor does an admin require single sign-on then", async () => {
    await saveAll(OIDC_ENV);
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, who.google);
    await afterSetup();
    await ownersLink("sso");
    await refuses("OIDC_CLIENT_SECRET");
    expect(await (await signIn("google")).b.api("PATCH", "/config", { REQUIRE_SSO: "on" })).toMatchObject({ status: 409, body: { code: "owner_requires_sso" } });
    expect(await (await byPasskey()).me()).toBe(owner);
  });
  it("whoever is signed in with a passkey is told to wait, not to sign in with one", async () => {
    await saveAll(OIDC_ENV);
    await ownersPasskey();
    await ownersLink("sso");
    const sso = (await signIn("sso")).b;
    for (const value of ["on", "off"]) expect((await sso.api("PATCH", "/config", { REQUIRE_SSO: value })).status).toBe(200);
    const b = await byPasskey();
    expect(await b.api("PATCH", "/config", { TOKEN_SIGN_IN: "off" })).toMatchObject({ status: 409, body: { code: "sso_required", error: expect.stringContaining("wait two minutes") } });
    expect((await b.api("GET", "/sign-in/token-status")).body).toMatchObject({ canTurnOff: false, blockedCode: "sso_required" });
  });
});
