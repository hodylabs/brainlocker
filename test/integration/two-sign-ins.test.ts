/**
 * One person with Google and single sign-on at the same time, what a business allows beside single sign-on, an address for every account,
 * and the mail when a sign-in is added. Written as somebody who wants in would go about it. The real Worker, the real OAuth library, a real
 * SQLite, two providers and a mailbox.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import { writeOverrides } from "../../src/config";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { resolveIdentityByUserId } from "../../src/lib/identity";
import { createSession, type SessionMethod } from "../../src/lib/session";
import { removePasskey } from "../../src/passkeys/store";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { Authenticator } from "../helpers/fake-authenticator";
import { GOOGLE_ENV, isGoogle, ISSUER, makeFakeGoogle, makeFakeOidc, OIDC_ENV, type FakeOidc, type Person } from "../helpers/fake-oidc";
import { makeMemoryKV, dropSettingsKey } from "../helpers/make-env";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const ORIGIN = "https://brain.example", TOOL_REDIRECT = "https://tool.example/callback", VERIFIER = "v".repeat(64), OWNER_TOKEN = "test-token";
const DASHBOARD = { Origin: ORIGIN, "X-SB-Session": "1", "Content-Type": "application/json" };
type Link = "sso" | "google";
/** Two accounts at the providers. The domain is the one Google signs; the address says another on purpose. */
const WORK: Person = { sub: "dana-work", email: "dana@example.com" };
const GMAIL: Person & { hd?: string } = { sub: "dana-google", email: "dana@example.com" };

let w: NotifyWorld, owner: string, dana: string, ada: string;
let google: FakeOidc, provider: FakeOidc;
/** What Google signs as the Workspace domain, by account. */
let hd: Record<string, unknown>;
let mails: { to: string[]; subject: string; text: string; html: string }[];
let mailBroken: boolean;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const settled = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
const set = (more: Partial<Env>) => { w.env = { ...w.env, ...more } as Env; };
const confirmed = (id: string, email: string) => w.run(`UPDATE users SET email = ?1, email_confirmed = ?1, email_confirmed_at = 5 WHERE id = ?2`, email, id);
const link = (id: string, way: Link, subject: string, at = way === "sso" ? 7 : 8) =>
  w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, ?, 'x', ?, ?)`, way === "sso" ? ISSUER : "google", subject, id, at);
const links = (id: string) => w.rows(`SELECT issuer, subject FROM user_identities WHERE user_id = ? ORDER BY issuer`, id);
const passkey = (id: string, key = `key-${id}`) =>
  w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'brain.example', 'k', 0, 'Key', 1)`, key, id);
const both = async (id = dana) => { await link(id, "sso", WORK.sub); await link(id, "google", GMAIL.sub); };

beforeEach(async () => {
  [pending, mails, mailBroken, hd] = [[], [], false, {}];
  resetSettingsKeyCache();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  w = await makeNotifyWorld({ RESEND_API_KEY: "re_test", OAUTH_KV: kv, ...OIDC_ENV, ...GOOGLE_ENV } as any);
  [owner, dana, ada] = [w.roots.ownerUserId, w.dana.userId, w.ada.userId];
  [google, provider] = [await makeFakeGoogle(), await makeFakeOidc()];
  google.claims = (c) => (c.sub as string in hd ? { ...c, hd: hd[c.sub as string] } : c);
  provider.install();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.resend.com/")) {
      if (mailBroken) throw new Error("no mail today");
      mails.push(JSON.parse(init!.body as string));
      return Response.json({ id: "x" });
    }
    return (isGoogle(input) ? google : provider).fetch(input, init);
  }));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await writeOverrides(w.env, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" });
});
afterEach(async () => { await settled(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.sqlite.close(); });

class Browser {
  cookies = new Map<string, string>();
  constructor(private language = "en") {}
  async go(method: string, url: string, body?: BodyInit, headers: Record<string, string> = {}) {
    const all = new Headers({ "CF-Connecting-IP": "203.0.113.7", "Accept-Language": this.language, ...headers });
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
const asOwner = (method: string, path: string, body?: unknown) => new Browser().api(method, path, body, OWNER_TOKEN);
/** A browser with a session of this kind, as the Worker makes it. */
async function holding(id: string, method: SessionMethod, opened?: string | number, b = new Browser()) {
  const made = await createSession(w.env, id, method, opened);
  if (!made) throw new Error(`no session for ${method}`);
  const pair = made.cookie.split("; ")[0], at = pair.indexOf("=");
  b.cookies.set(pair.slice(0, at), pair.slice(at + 1));
  return b;
}
const startOf = (way: Link) => (way === "google" ? "/sign-in/google/start" : "/sign-in/start");
const personOf = (way: Link) => (way === "google" ? GMAIL : WORK);
const at = (way: Link) => (way === "google" ? google : provider);
async function signIn(way: Link, as = personOf(way), query = "", b = new Browser()) {
  const start = await b.go("GET", `${startOf(way)}${query && `?return=oauth&${query}`}`);
  return start.status === 302 ? { b, ...(await b.go("GET", at(way).signIn(start.at, as).href)) } : { b, ...start };
}
const agree = (b: Browser, page: { text: string }) => b.go("POST", "/sign-in/confirm", new URLSearchParams({ confirm: /name="confirm" value="([^"]+)"/.exec(page.text)?.[1] ?? "" }));
const LINK = { google: "/sign-in/google/link", sso: "/sign-in/link" };
/** Adds it with the button of the dashboard, up to the page that asks. */
async function adding(b: Browser, way: Link, as = personOf(way)) {
  const asked = await b.api("POST", LINK[way], {});
  if (asked.status !== 200) return { ...asked, text: "" };
  return b.go("GET", at(way).signIn(asked.body.url, as).href);
}
const add = async (b: Browser, way: Link, as = personOf(way)) => agree(b, await adding(b, way, as));
async function connect(way: Link, as = personOf(way), meanwhile = async () => {}): Promise<string> {
  const made = await new Browser().api("POST", "/oauth/register", { redirect_uris: [TOOL_REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" });
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))).toString("base64url");
  const page = await signIn(way, as, String(new URLSearchParams({ response_type: "code", client_id: made.body.client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read", code_challenge: challenge, code_challenge_method: "S256" })));
  await meanwhile();
  const done = await agree(page.b, page);
  const grant = new URLSearchParams({ client_id: made.body.client_id, grant_type: "authorization_code", code: new URL(done.at).searchParams.get("code")!, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER });
  return JSON.parse((await page.b.go("POST", "/oauth/token", grant)).text).access_token;
}
const mcp = async (token: string) => (await new Browser().go("POST", "/mcp", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` })).status;
const rule = async (body: object) => expect(await asOwner("PATCH", "/sign-in/rules", body)).toMatchObject({ status: 200, body: { ok: true } });

const withoutWayIn = async (id: string) => (await asOwner("GET", "/sign-in/token-status")).body.peopleWithoutWayIn.some((p: any) => p.id === id);

describe("two links on one account", () => {
  it.each([["google", "sso"], ["sso", "google"]] as const)("somebody with %s adds %s, and both lead to the same account", async (first, second) => {
    await link(dana, first, personOf(first).sub);
    const { b } = await signIn(first);
    expect((await add(b, second)).status).toBe(302);
    expect(await links(dana)).toHaveLength(2);
    for (const way of [first, second]) expect([way, await (await signIn(way)).b.me()]).toEqual([way, dana]);
    const { signIn: seen } = (await b.api("GET", "/team/me")).body.profile;
    // The label of the one that was here first is the one it was made with.
    const label = (way: Link) => (way === first ? "x" : personOf(way).email);
    expect(seen).toMatchObject({ linked: true, label: label("sso"), alsoGoogle: { label: label("google") } });
  });

  it("one of each: a second Google or a second single sign-on is refused, also when two are added at once", async () => {
    await both();
    const { b } = await signIn("sso");
    for (const way of ["google", "sso"] as const) expect(await b.api("POST", LINK[way], {})).toMatchObject({ status: 409, body: { code: "already_linked" } });
    await w.run(`DELETE FROM user_identities WHERE issuer = 'google'`);
    const [one, two] = [await adding(b, "google", { sub: "one" }), await adding(b, "google", { sub: "two" })];
    // Each page waits in a cookie of its own browser, so the first goes on in a copy.
    const answers = [await agree(b, two), await agree(b, one)];
    expect(answers.filter((r) => r.status === 302)).toHaveLength(1);
    expect((await links(dana)).filter((l) => l.issuer === "google")).toHaveLength(1);
    // And the table itself has the last word.
    await expect(link(dana, "google", "three", 99)).rejects.toThrow(/UNIQUE/);
    await expect(w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES ('https://other.example', 's', 'x', ?, 98)`, dana)).rejects.toThrow(/UNIQUE/);
  });

  it("two links never share a moment, by which 0.5.0 tells them apart", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await link(dana, "sso", WORK.sub, Date.now());
    const { b } = await signIn("sso");
    expect((await add(b, "google")).status).toBe(302);
    const moments = (await w.rows(`SELECT created_at AS at FROM user_identities WHERE user_id = ?`, dana)).map((r) => r.at);
    expect(new Set(moments).size).toBe(2);
  });

  it("an invite is refused for somebody who has Google only: a second way in is theirs to add, not an admin's to give", async () => {
    await link(dana, "google", GMAIL.sub);
    expect(await asOwner("POST", "/team/members/invite", { id: dana })).toMatchObject({ status: 409, body: { code: "has_sign_in" } });
  });
});

describe("taking over an account", () => {
  it("an invite that is still open adds nothing to an account that has a sign-in by now", async () => {
    const { body } = await asOwner("POST", "/team/members/invite", { id: dana });
    const invite = new URL(body.invite?.link ?? body.link).searchParams.get("invite")!;
    const open = async (b = new Browser()) => {
      const start = await b.go("GET", `/sign-in/google/start?invite=${invite}`);
      return { b, page: await b.go("GET", google.signIn(start.at, { sub: "found-the-link" }).href) };
    };
    const { b, page } = await open();
    expect(page.text).toContain('name="confirm"');
    await link(dana, "sso", WORK.sub, Date.now());
    expect((await agree(b, page)).status).toBe(403);
    expect(await b.me()).toBe(401);
    expect(await links(dana)).toEqual([{ issuer: ISSUER, subject: WORK.sub }]);
  });

  it("an equal address links, joins and opens nothing", async () => {
    await confirmed(dana, "dana@example.com");
    const before = JSON.stringify(await w.rows(`SELECT * FROM users ORDER BY id`));
    for (const way of ["google", "sso"] as const) {
      const { status, b } = await signIn(way, { sub: `stranger-${way}`, email: "dana@example.com" });
      expect([way, status, await b.me()]).toEqual([way, 403, 401]);
    }
    expect(await w.rows(`SELECT 1 FROM user_identities`)).toEqual([]);
    expect(JSON.stringify(await w.rows(`SELECT * FROM users ORDER BY id`))).toBe(before);
    expect(mails).toEqual([]);
  });

  it("another address moves no link: the person still gets in, and who holds the old or the new address does not", async () => {
    await both();
    await confirmed(dana, "dana@example.com");
    const open = [await holding(dana, "google"), await holding(dana, "oidc")];
    expect((await asOwner("POST", "/team/profile", { id: dana, email: "new@example.com" })).status).toBe(200);
    for (const b of open) expect(await b.me()).toBe(dana);
    for (const way of ["google", "sso"] as const) {
      const { b } = await signIn(way); // the provider still says the old address
      expect([way, await b.me()]).toEqual([way, dana]);
      for (const email of ["dana@example.com", "new@example.com"]) {
        const stranger = await signIn(way, { sub: `stranger-${way}-${email}`, email });
        expect([way, email, stranger.status, await stranger.b.me()]).toEqual([way, email, 403, 401]);
      }
    }
    expect(await links(dana)).toEqual([{ issuer: "google", subject: GMAIL.sub }, { issuer: ISSUER, subject: WORK.sub }].sort((a, b) => (a.issuer < b.issuer ? -1 : 1)));
    expect(await w.rows(`SELECT 1 FROM user_identities WHERE user_id <> ?`, dana)).toEqual([]);
  });

  it("nothing is linked with a session that ended while the link was being made", async () => {
    await link(dana, "google", GMAIL.sub);
    const { b } = await signIn("google");
    const page = await adding(b, "sso");
    const batch = w.env.DB.batch;
    let ended = false;
    w.env.DB.batch = (async (list: any[]) => {
      if (!ended && list.some((s) => /INSERT INTO user_identities/.test(s.sourceSql?.() ?? ""))) {
        ended = true;
        await new Promise((r) => setTimeout(r, 5));
        await w.run(`UPDATE sessions SET expires_at = MIN(expires_at, ?) WHERE user_id = ?`, Date.now(), dana);
      }
      return batch.call(w.env.DB, list);
    }) as typeof batch;
    expect((await agree(b, page)).status).toBe(403);
    w.env.DB.batch = batch;
    expect([ended, await links(dana)]).toEqual([true, [{ issuer: "google", subject: GMAIL.sub }]]);
  });

  it("somebody else's Google or single sign-on stays theirs", async () => {
    await both(ada);
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`);
    for (const way of ["google", "sso"] as const) {
      expect([way, (await add(b, way)).status]).toEqual([way, 403]);
      expect(await (await signIn(way)).b.me()).toBe(ada);
    }
    expect(await links(dana)).toEqual([]);
  });

  it("no token adds one or removes one: whoever has it would have a lasting way in", async () => {
    await link(dana, "google", GMAIL.sub);
    const key = `key-${dana}`; await passkey(dana);
    const { key: script } = (await (await holding(dana, "passkey", key)).api("POST", "/script-keys", { name: "k", scopes: ["read"], locker: "all" })).body;
    const app = await connect("google");
    for (const token of [w.dana.token, script, app]) {
      for (const [path, body] of [["/sign-in/link", {}], ["/sign-in/google/link", {}], ["/sign-in/remove-one", { way: "google" }]] as const) {
        const { status } = await new Browser().api("POST", path, body, token);
        expect([path, status >= 401 && status <= 403]).toEqual([path, true]);
      }
    }
    expect(await links(dana)).toHaveLength(1);
  });

  it("a sign-in begun by one person is not finished for another", async () => {
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    const page = await adding(b, "google", { sub: "whose" });
    expect(page.status).toBe(200);
    // They sign out, and somebody else signs in at the same browser, whose cookie still has the page.
    await b.api("POST", "/sign-in/out", {});
    await passkey(ada);
    await holding(ada, "passkey", `key-${ada}`, b);
    expect((await agree(b, page)).status).toBe(403);
    expect([await links(ada), await links(dana)]).toEqual([[], [{ issuer: ISSUER, subject: WORK.sub }]]);
    // And a page opened here is nothing in another browser.
    const again = await adding(b, "google", { sub: "whose" });
    expect((await agree(await holding(dana, "oidc"), again)).status).toBe(400);
    expect(await links(dana)).toHaveLength(1);
  });

  it("another site cannot start it", async () => {
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    for (const headers of [{ Origin: "https://evil.example", "X-SB-Session": "1" }, { Origin: ORIGIN }, {}] as Record<string, string>[]) {
      for (const [path, body] of [["/sign-in/google/link", "{}"], ["/sign-in/remove-one", '{"way":"google"}']]) {
        const { status } = await b.go("POST", path, body, { "Content-Type": "application/json", ...headers });
        expect([path, status === 401 || status === 403]).toEqual([path, true]);
      }
    }
  });
});

describe("removing one", () => {
  it("ends what came through it and nothing else", async () => {
    await both();
    await confirmed(dana, "dana@example.com");
    const [sso, goog] = [(await signIn("sso")).b, (await signIn("google")).b];
    const apps = { sso: await connect("sso"), google: await connect("google") };
    expect([await mcp(apps.sso), await mcp(apps.google)]).toEqual([200, 200]);
    expect(await sso.api("POST", "/sign-in/remove-one", { way: "google" })).toMatchObject({ status: 200, body: { ok: true } });
    expect(await links(dana)).toEqual([{ issuer: ISSUER, subject: WORK.sub }]);
    expect([await sso.me(), await goog.me(), await mcp(apps.sso), await mcp(apps.google)]).toEqual([dana, 401, 200, 401]);
    expect((await signIn("google")).status).toBe(403);
    // Not an admin's unlink: the address they confirmed stays theirs.
    expect((await w.rows(`SELECT email_confirmed AS at FROM users WHERE id = ?`, dana))[0].at).toBe("dana@example.com");
    // Linked again it is another link: neither the session nor the app of the old one comes back.
    expect((await add(sso, "google")).status).toBe(302);
    expect([await goog.me(), await mcp(apps.google)]).toEqual([401, 401]);
    const [line] = await w.rows(`SELECT actor_id AS actor, payload FROM admin_events WHERE event = 'sign_in_unlinked'`);
    expect({ ...line, payload: JSON.parse(line.payload) }).toEqual({ actor: dana, payload: { label: "x", google: true } });
  });

  it("an AI app belongs to the link it was approved through, and never goes on with the other one", async () => {
    await both();
    const apps = [await connect("sso"), await connect("google")];
    await w.run(`UPDATE user_identities SET created_at = 15 - created_at WHERE user_id = ?`, dana); // each has the other's moment now
    for (const app of apps) expect(await mcp(app)).toBe(401);
  });

  it("nobody takes their own single sign-on away, and with it the rules for people who have it", async () => {
    await both();
    const { b } = await signIn("google");
    expect(await b.api("POST", "/sign-in/remove-one", { way: "sso" })).toMatchObject({ status: 403, body: { code: "sso_by_admin" } });
    expect(await links(dana)).toHaveLength(2);
    for (const way of [undefined, "passkey", "both"]) expect((await b.api("POST", "/sign-in/remove-one", { way })).status).toBe(400);
  });

  it("the owner removes either while another way in stays, and never the last one", async () => {
    await both(owner);
    const b = (await signIn("sso")).b;
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_SIGN_IN', 'off', '', 0) ON CONFLICT (name) DO UPDATE SET value = 'off'`);
    await w.run(`UPDATE users SET token_hash = 'x' WHERE id = ?`, owner);
    expect((await b.api("POST", "/sign-in/remove-one", { way: "google" })).status).toBe(200);
    expect(await b.api("POST", "/sign-in/remove-one", { way: "sso" })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
    expect(await links(owner)).toEqual([{ issuer: ISSUER, subject: WORK.sub }]);
  });

  describe("the owner with both, and neither a token nor a passkey", () => {
    const other = { google: "sso", sso: "google" } as const, SWITCH = { google: "GOOGLE_SIGN_IN", sso: "SSO_SIGN_IN" };
    const signOff = (name: string) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?1, 'off', '', 0) ON CONFLICT (name) DO UPDATE SET value = 'off'`, name);
    const saved = async () => {
      set(Object.fromEntries([...Object.keys(OIDC_ENV), ...Object.keys(GOOGLE_ENV)].map((k) => [k, undefined])));
      for (const [k, v] of Object.entries({ ...OIDC_ENV, ...GOOGLE_ENV })) await saveSetting(w.env, k as "OIDC_ISSUER", v as string, owner);
      await w.run(`UPDATE app_secrets SET updated_at = 1`);
    };
    beforeEach(async () => { await both(owner); await signOff("TOKEN_SIGN_IN"); });
    const last = { status: 409, body: { code: "sign_in_with_link" } };

    it.each(["google", "sso"] as const)("signed in with %s: what goes is never that one, whichever way it would go", async (way) => {
      await saved();
      const b = (await signIn(way)).b;
      expect(await b.me()).toBe(owner);
      // The other one may be broken, and nobody has seen it work.
      expect(await b.api("PATCH", "/config", { [SWITCH[way]]: "off" })).toMatchObject(last);
      expect(await b.api("POST", "/sign-in/remove-one", { way })).toMatchObject(last);
      expect(await b.api("DELETE", `/settings/secrets/${way === "google" ? "GOOGLE" : "OIDC"}_CLIENT_SECRET`)).toMatchObject(last);
      expect([await b.me(), (await links(owner)).length, (await w.rows(`SELECT 1 FROM app_secrets WHERE name GLOB '*_CLIENT_SECRET'`)).length]).toEqual([owner, 2, 2]);
      // The other way round this very session is the proof.
      expect((await b.api("DELETE", `/settings/secrets/${way === "google" ? "OIDC" : "GOOGLE"}_CLIENT_SECRET`)).status).toBe(200);
      expect(await b.me()).toBe(owner);
    });
    it.each(["google", "sso"] as const)("signed in with %s: the other one is switched off, or removed, and then this is the last", async (way) => {
      const b = (await signIn(way)).b;
      expect((await b.api("PATCH", "/config", { [SWITCH[other[way]]]: "off" })).status).toBe(200);
      expect((await b.api("POST", "/sign-in/remove-one", { way: other[way] })).status).toBe(200);
      expect(await b.api("POST", "/sign-in/remove-one", { way })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
      expect(await (await signIn(way)).b.me()).toBe(owner);
    });
    it("a session from before the provider's saved values changed is no proof for removing the other", async () => {
      await saved();
      const b = (await signIn("google")).b;
      await w.run(`UPDATE app_secrets SET updated_at = ? WHERE name = 'GOOGLE_CLIENT_SECRET'`, Date.now() + 1000);
      expect(await b.api("POST", "/sign-in/remove-one", { way: "sso" })).toMatchObject(last);
      expect(await links(owner)).toHaveLength(2);
    });
    it.each(["google", "sso"] as const)("signed in with %s, tokens can go off", async (way) => {
      await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TOKEN_SIGN_IN'`);
      const b = (await signIn(way)).b;
      expect((await b.api("PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(200);
      expect(await b.me()).toBe(owner);
    });
    it("single sign-on stays when it is required at the same moment", async () => {
      await passkey(owner);
      const b = (await signIn("google")).b;
      await w.run(`INSERT INTO admin_events (id, created_at, actor_id, event, payload) VALUES ('r', ?, ?, 'setting_changed', '{"name":"REQUIRE_SSO","old":"off","new":"on"}')`, Date.now(), owner);
      expect(await b.api("POST", "/sign-in/remove-one", { way: "sso" })).toMatchObject({ status: 409, body: { code: "sso_required" } });
      expect(await links(owner)).toHaveLength(2);
      // Nor Google: for two minutes the passkey does not count, and nobody has seen single sign-on work.
      expect(await b.api("POST", "/sign-in/remove-one", { way: "google" })).toMatchObject({ status: 409, body: { code: "sso_required" } });
    });
    it("removing everything puts both back when single sign-on is required meanwhile", async () => {
      await passkey(owner);
      await w.run(`UPDATE user_identities SET hd = 'corp.test' WHERE issuer = 'google'`);
      const before = await w.rows(`SELECT * FROM user_identities ORDER BY issuer`);
      const batch = w.env.DB.batch.bind(w.env.DB);
      let done = false;
      vi.spyOn(w.env.DB, "batch").mockImplementation((async (all: D1PreparedStatement[]) => {
        const result = await batch(all);
        if (!done && !(await w.rows(`SELECT 1 FROM user_identities`)).length) { done = true; await w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on"); }
        return result;
      }) as any);
      const b = await holding(owner, "passkey", `key-${owner}`);
      expect(await b.api("POST", "/team/members/unlink", { id: owner })).toMatchObject({ status: 409, body: { code: "last_way_in" } });
      expect([done, await w.rows(`SELECT * FROM user_identities ORDER BY issuer`)]).toEqual([true, before]);
    });
    it("a passkey is enough for any of them, and is not removed while nobody has seen the link that stays work", async () => {
      await passkey(owner);
      const b = await holding(owner, "passkey", `key-${owner}`);
      expect((await b.api("POST", "/sign-in/remove-one", { way: "sso" })).status).toBe(200);
      expect(await b.api("POST", "/sign-in/passkey/remove", { id: `key-${owner}` })).toMatchObject(last);
      const google = (await signIn("google")).b;
      expect((await google.api("POST", "/sign-in/passkey/remove", { id: `key-${owner}` })).status).toBe(200);
      expect(await links(owner)).toHaveLength(1);
    });
  });

  it("an admin's removal leaves no door open: both links, passkeys, sessions, apps and a page that was open", async () => {
    await both();
    await passkey(dana);
    await confirmed(dana, "dana@example.com");
    const browsers = [(await signIn("sso")).b, (await signIn("google")).b, await holding(dana, "passkey", `key-${dana}`)];
    const apps = [await connect("sso"), await connect("google")];
    await w.run(`DELETE FROM user_identities WHERE user_id = ? AND issuer = 'google'`, dana); // so that one can be on its way
    const waiting = await adding(browsers[0], "google", { sub: "a new one" });
    expect(waiting.status).toBe(200);
    await link(dana, "google", GMAIL.sub);
    expect((await asOwner("POST", "/team/members/unlink", { id: dana })).status).toBe(200);
    expect([await links(dana), await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, dana)]).toEqual([[], []]);
    expect((await agree(browsers[0], waiting)).status).toBe(403);
    for (const b of browsers) expect(await b.me()).toBe(401);
    for (const app of apps) expect(await mcp(app)).toBe(401);
    for (const way of ["sso", "google"] as const) expect((await signIn(way)).status).toBe(403);
    expect(await links(dana)).toEqual([]);
  });
});

describe("what people who have single sign-on may also use", () => {
  /** The browser, the app and a new sign-in of Google. */
  const google3 = async (b: Browser, app: string) => [await b.me(), await mcp(app), await (await signIn("google")).b.me()];

  it("Google off: not with an old session, an AI app from before, a new sign-in or a new link; and not for the others", async () => {
    await both();
    await link(ada, "google", "ada-google", 9);
    const [b, app] = [(await signIn("google")).b, await connect("google")];
    const adas = { b: (await signIn("google", { sub: "ada-google" })).b, app: await connect("google", { sub: "ada-google" }) };
    expect(await google3(b, app)).toEqual([dana, 200, dana]);
    await rule({ google: false });
    expect(await google3(b, app)).toEqual([401, 401, 401]);
    // Somebody without single sign-on has only this, and the rule is not about them.
    expect([await adas.b.me(), await mcp(adas.app)]).toEqual([ada, 200]);
    // With single sign-on they go on, and do not get Google back by removing the link and adding it again.
    const { b: sso } = await signIn("sso");
    expect(await sso.me()).toBe(dana);
    expect((await sso.api("POST", "/sign-in/remove-one", { way: "google" })).status).toBe(200);
    expect(await sso.api("POST", LINK.google, {})).toMatchObject({ status: 403, body: { code: "not_beside_sso" } });
    // Allowed again, what was ended stays ended.
    await rule({ google: true });
    expect(await b.me()).toBe(401);
  });

  it("holds for a session that was not ended with it, as one an older version made meanwhile", async () => {
    await both();
    await passkey(dana);
    const all = [await holding(dana, "google"), await holding(dana, "passkey", `key-${dana}`), await holding(dana, "oidc")];
    const now = async () => { await w.run(`UPDATE sessions SET expires_at = ?`, Date.now() + 60_000); return Promise.all(all.map((b) => b.me())); };
    expect(await now()).toEqual([dana, dana, dana]);
    await rule({ google: false });
    expect(await now()).toEqual([401, dana, dana]);
    expect(await createSession(w.env, dana, "google")).toBeNull();
    await rule({ passkey: false });
    expect(await now()).toEqual([401, 401, dana]);
    for (const way of ["google", "passkey"]) await rule({ [way]: true });
    expect(await createSession(w.env, dana, "google")).not.toBeNull();
    await rule({ google_domains: ["corp.test"] });
    expect(await now()).toEqual([401, dana, dana]);
    expect(await createSession(w.env, dana, "google")).toBeNull();
  });

  it("also holds while the rule comes between the page and the button", async () => {
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    const page = await adding(b, "google");
    await rule({ google: false });
    expect((await agree(b, page)).status).toBe(403);
    expect(await links(dana)).toHaveLength(1);
  });

  it("nor while single sign-on is switched off, or set up in part and nobody can tell for whom", async () => {
    await both();
    const app = await connect("google");
    await rule({ google: false });
    await asOwner("PATCH", "/config", { SSO_SIGN_IN: "off" });
    expect([await mcp(app), await (await signIn("google")).b.me()]).toEqual([401, 401]);
    set({ OIDC_CLIENT_SECRET: "" } as Partial<Env>);
    expect(await (await signIn("google")).b.me()).toBe(401);
  });

  it("an app waits while nobody can tell which provider is set up, and is not disconnected by that", async () => {
    await link(dana, "google", GMAIL.sub);
    await rule({ google: false });
    const app = await connect("google");
    set({ OIDC_CLIENT_SECRET: "" } as Partial<Env>);
    // The rule is for people with single sign-on, so nobody else waits.
    expect(await mcp(app)).toBe(200);
    // Linked to a provider from before, so the rule is not about them either, once that can be told.
    await w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES ('https://before.example', 'dana', 'x', ?, 7)`, dana);
    expect(await mcp(app)).toBe(503);
    expect(await w.rows(`SELECT 1 FROM sign_in_state WHERE name LIKE 'APP_DISCONNECTED:%'`)).toEqual([]);
    set(OIDC_ENV);
    expect(await mcp(app)).toBe(200);
  });

  it("passkeys off: the session ends and none is added", async () => {
    await link(dana, "sso", WORK.sub);
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`);
    expect((await b.api("GET", "/sign-in/passkey/list")).body.mayAdd).toBe(true);
    await rule({ passkey: false });
    expect(await b.me()).toBe(401);
    expect(await createSession(w.env, dana, "passkey", `key-${dana}`)).toBeNull();
    const { b: sso } = await signIn("sso");
    expect((await sso.api("GET", "/sign-in/passkey/list")).body.mayAdd).toBe(false);
    expect(await sso.api("POST", "/sign-in/passkey/new", {})).toMatchObject({ status: 403, body: { code: "not_beside_sso" } });
    // Allowed again, the session from before stays ended.
    await rule({ passkey: true });
    expect(await b.me()).toBe(401);
    expect(await (await holding(dana, "passkey", `key-${dana}`)).me()).toBe(dana);
  });

  it("codes off: no code is sent, and a session of one ends", async () => {
    expect((await asOwner("PUT", "/sign-in/codes", { on: true, admins: false })).status).toBe(200);
    await link(dana, "sso", WORK.sub);
    await confirmed(dana, "dana@example.com");
    const ask = () => new Browser().go("POST", "/sign-in/code", new URLSearchParams({ email: "dana@example.com" }));
    await ask();
    expect(mails).toHaveLength(1);
    const b = await holding(dana, "email", 5);
    expect(await b.me()).toBe(dana);
    await rule({ email: false });
    expect(await b.me()).toBe(401);
    await ask();
    expect(mails).toHaveLength(1);
  });

  it("never the owner, whom one wrong rule would shut out", async () => {
    await both(owner);
    await passkey(owner);
    const b = [(await signIn("google")).b, await holding(owner, "passkey", `key-${owner}`)];
    for (const way of ["google", "passkey", "email"]) await rule({ [way]: false });
    await rule({ google_domains: ["corp.test"] });
    for (const one of b) expect(await one.me()).toBe(owner);
    expect(await (await signIn("google")).b.me()).toBe(owner);
  });

  it("with single sign-on required, Google opens nothing whatever these say", async () => {
    await both();
    const b = (await signIn("google")).b;
    await w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
    expect([await b.me(), await (await signIn("google")).b.me(), await (await signIn("sso")).b.me()]).toEqual([401, 401, dana]);
  });
});

describe("a link to a provider from before", () => {
  const FORMER = "https://id.former.test";
  const former = (id: string) => w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, 'old', 'x', ?, 7)`, FORMER, id);
  const shown = async () => (await asOwner("GET", "/team/members")).body.members.find((m: { userId: string }) => m.userId === dana).signIn;

  it.each(["passkey", "google"] as const)("binds nobody to the rules: %s", async (way) => {
    await former(dana);
    await passkey(dana);
    await link(dana, "google", GMAIL.sub, 9);
    await rule({ [way]: false });
    expect(await createSession(w.env, dana, way, way === "passkey" ? `key-${dana}` : undefined)).not.toBeNull();
    const app = way === "google" && await connect("google");
    if (app) expect(await mcp(app)).toBe(200);
    // And one to the provider of now does.
    await w.run(`UPDATE user_identities SET issuer = ? WHERE issuer = ?`, ISSUER, FORMER);
    expect(await createSession(w.env, dana, way, way === "passkey" ? `key-${dana}` : undefined)).toBeNull();
    if (app) expect(await mcp(app)).toBe(401);
  });

  it("a new one takes its place, and no session from before comes with it", async () => {
    await former(dana);
    await passkey(dana);
    await w.run(`UPDATE user_identities SET issuer = ?, subject = 'dana-old' WHERE user_id = ?`, ISSUER, dana);
    const old = await holding(dana, "oidc");
    await w.run(`UPDATE user_identities SET issuer = ?, subject = 'old' WHERE user_id = ?`, FORMER, dana);
    expect(await old.me()).toBe(401);
    expect((await add(await holding(dana, "passkey", `key-${dana}`), "sso")).status).toBe(302);
    expect(await links(dana)).toEqual([{ issuer: ISSUER, subject: WORK.sub }]);
    expect(await old.me()).toBe(401);
    expect(await (await signIn("sso")).b.me()).toBe(dana);
    // One of now is still not replaced.
    expect((await adding(await holding(dana, "passkey", `key-${dana}`), "sso")).status).toBe(409);
  });

  it("stays theirs until then, and works again when the provider comes back", async () => {
    await former(dana);
    await passkey(ada);
    set({ OIDC_ISSUER: FORMER } as Partial<Env>);
    const there = await makeFakeOidc({ issuer: FORMER });
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => there.fetch(input, init)));
    const b = await holding(ada, "passkey", `key-${ada}`);
    const asked = await b.api("POST", LINK.sso, {});
    const page = await b.go("GET", there.signIn(asked.body.url, { sub: "old", email: "a@example.com" }).href);
    expect((await agree(b, page)).status).toBe(403);
    expect(await links(ada)).toEqual([]);
    const start = await b.go("GET", "/sign-in/start");
    await b.go("GET", there.signIn(start.at, { sub: "old", email: "a@example.com" }).href);
    expect(await b.me()).toBe(dana);
  });

  it("is no way in on People, so an admin can invite them, and Google they have still counts as one", async () => {
    await former(dana);
    expect((await shown()).linked).toBe(false);
    const { status, body } = await asOwner("POST", "/team/members/invite", { id: dana });
    expect(status).toBe(201);
    const invite = new URL(body.invite?.link ?? body.link).searchParams.get("invite")!;
    const b = new Browser();
    const start = await b.go("GET", `/sign-in/start?invite=${invite}&chosen`);
    expect((await agree(b, await b.go("GET", provider.signIn(start.at, WORK).href))).status).toBe(302);
    expect(await links(dana)).toEqual([{ issuer: ISSUER, subject: WORK.sub }]);
    await former(ada);
    await link(ada, "google", "ada-google");
    expect((await asOwner("POST", "/team/members/invite", { id: ada })).status).toBe(409);
  });
});

describe("Google only from some domains", () => {
  const only = (...google_domains: string[]) => rule({ google_domains });

  it("goes by the domain Google signed, never by the text of the address", async () => {
    await link(dana, "google", GMAIL.sub);
    await only("corp.test", "lab.test");
    const tries: [unknown, string, boolean][] = [
      ["corp.test", "somebody@elsewhere.test", true], ["CORP.test", "x@y.test", true],
      [undefined, "dana@corp.test", false], ["", "dana@corp.test", false], ["other.test", "dana@corp.test", false],
      ["evil-corp.test", "dana@corp.test", false], ["corp.test.evil.test", "dana@corp.test", false], ["sub.corp.test", "dana@corp.test", false],
      ["corp.test,lab.test", "dana@corp.test", false], ["orp.test", "dana@corp.test", false], ["corp.tes", "dana@corp.test", false], ["%", "dana@corp.test", false], [["corp.test"], "dana@corp.test", false], [true, "dana@corp.test", false],
    ];
    for (const [domain, email, opens] of tries) {
      if (domain === undefined) delete hd[GMAIL.sub]; else hd[GMAIL.sub] = domain;
      const { b, status } = await signIn("google", { sub: GMAIL.sub, email });
      expect([domain, status, await b.me()]).toEqual([domain, opens ? 302 : 403, opens ? dana : 401]);
    }
  });

  it("ends at once what came from another one, and an app of an account nobody has asked yet waits", async () => {
    await link(dana, "google", GMAIL.sub);
    await link(ada, "google", "ada-google", 9);
    hd["ada-google"] = "other.test";
    const [danas, adas] = [await connect("google"), await connect("google", { sub: "ada-google" })];
    const adasBrowser = (await signIn("google", { sub: "ada-google" })).b;
    // As after an update: a link from before it, with a session.
    await w.run(`UPDATE user_identities SET hd = NULL WHERE user_id = ?`, dana);
    const danasBrowser = await holding(dana, "google");
    await only("corp.test");
    expect([await adasBrowser.me(), await mcp(adas), await danasBrowser.me(), await mcp(danas)]).toEqual([401, 401, 401, 503]);
    // Signing in once says which it is, and the app goes on or not.
    hd[GMAIL.sub] = "corp.test";
    expect(await (await signIn("google")).b.me()).toBe(dana);
    expect(await mcp(danas)).toBe(200);
    hd[GMAIL.sub] = "gone.test";
    expect((await signIn("google")).status).toBe(403);
    expect(await mcp(danas)).toBe(401);
  });

  it("asks before it links, too", async () => {
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    await only("corp.test");
    expect((await adding(b, "google")).status).toBe(403);
    hd[GMAIL.sub] = "corp.test";
    const page = await adding(b, "google");
    expect(page.status).toBe(200);
    await only("other.test");
    expect((await agree(b, page)).status).toBe(403);
    expect(await links(dana)).toHaveLength(1);
  });
});

describe("Google only from some domains, where there is no single sign-on at all", () => {
  const only = (...google_domains: string[]) => rule({ google_domains });
  const outside = async (...domains: string[]) => (await asOwner("GET", `/sign-in/methods?google_domains=${encodeURIComponent(domains.join(","))}`)).body.outside;
  const none = { people: 0, only_google: 0, names: [] };
  beforeEach(() => set({ OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "" } as Partial<Env>));

  it("signing in, a session and an AI app from before, and connecting a new one", async () => {
    expect((await asOwner("GET", "/sign-in/methods")).body).toMatchObject({ sso: { set_up: false }, google: { set_up: true }, rules: { google_domains: [] } });
    await link(dana, "google", GMAIL.sub);
    hd[GMAIL.sub] = "other.test";
    const [app, { b }] = [await connect("google"), await signIn("google")];
    expect([await mcp(app), await b.me()]).toEqual([200, dana]);
    await only("corp.test");
    expect([await mcp(app), await b.me(), (await signIn("google")).status, await createSession(w.env, dana, "google")]).toEqual([401, 401, 403, null]);
    hd[GMAIL.sub] = "corp.test";
    expect(await (await signIn("google")).b.me()).toBe(dana);
    expect(await mcp(await connect("google"))).toBe(200);
  });

  it("an AI app: refused at the page, and one agreed to on a page from before the domains opens nothing", async () => {
    await link(dana, "google", GMAIL.sub);
    hd[GMAIL.sub] = "other.test";
    const token = await connect("google", GMAIL, () => only("corp.test"));
    expect(token && await mcp(token)).toBe(401);
    const made = await new Browser().api("POST", "/oauth/register", { redirect_uris: [TOOL_REDIRECT], client_name: "Tool", token_endpoint_auth_method: "none" });
    const page = await signIn("google", GMAIL, String(new URLSearchParams({ response_type: "code", client_id: made.body.client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read", code_challenge: "c".repeat(43), code_challenge_method: "S256" })));
    expect([page.status, page.text.includes('name="confirm"')]).toEqual([403, false]);
  });

  it("linking one's own, before the page and between the page and the button", async () => {
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`);
    await only("corp.test");
    expect((await adding(b, "google")).status).toBe(403);
    hd[GMAIL.sub] = "corp.test";
    const page = await adding(b, "google");
    await only("lab.test");
    expect((await agree(b, page)).status).toBe(403);
    expect(await links(dana)).toEqual([]);
    await only("corp.test");
    await add(b, "google");
    expect(await links(dana)).toHaveLength(1);
  });

  it("an invite: refused from elsewhere, also when the domains come after the page, and still good for the right account", async () => {
    const made = await asOwner("POST", "/team/members/invite", { id: dana });
    const invite = new URL(made.body.link).searchParams.get("invite")!;
    const open = async (b = new Browser()) => ({ b, page: await b.go("GET", google.signIn((await b.go("GET", `/sign-in/google/start?invite=${encodeURIComponent(invite)}`)).at, GMAIL).href) });
    const early = await open();
    expect(early.page.status).toBe(200);
    await only("corp.test");
    expect((await agree(early.b, early.page)).status).toBe(403);
    expect((await open()).page.status).toBe(403);
    expect(await links(dana)).toEqual([]);
    hd[GMAIL.sub] = "corp.test";
    const right = await open();
    expect((await agree(right.b, right.page)).status).toBeLessThan(400);
    expect(await links(dana)).toHaveLength(1);
  });

  it("never the owner, who signs in, links and keeps an app with any account", async () => {
    await link(owner, "google", GMAIL.sub);
    hd[GMAIL.sub] = "other.test";
    const [app, { b }] = [await connect("google"), await signIn("google")];
    expect(await outside("corp.test")).toEqual({ refused: none, unknown: none });
    await only("corp.test");
    expect([await mcp(app), await b.me(), await (await signIn("google")).b.me()]).toEqual([200, owner, owner]);
    await w.run(`DELETE FROM user_identities WHERE user_id = ?`, owner);
    await passkey(owner);
    await add(await holding(owner, "passkey", `key-${owner}`), "google");
    expect(await links(owner)).toHaveLength(1);
  });

  it("says before it is saved whom it shuts out, and saves nothing by that", async () => {
    await link(dana, "google", GMAIL.sub);
    await link(ada, "google", "ada-google", 9);
    const names = Object.fromEntries((await w.rows(`SELECT id, name FROM users`)).map((r) => [r.id, r.name]));
    const domain = (id: string, value: string | null) => w.run(`UPDATE user_identities SET hd = ? WHERE user_id = ?`, value, id);
    await domain(dana, "other.test"); // Ada's is not known yet, as after an update.
    expect(await outside("corp.test")).toEqual({ refused: { people: 1, only_google: 1, names: [names[dana]] }, unknown: { people: 1, only_google: 1, names: [names[ada]] } });
    // With a passkey that works on this address there is another way, with one of another address there is not.
    await passkey(dana);
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('far', 'far', ?, 'far.example', 'k', 0, 'Key', 1)`, ada);
    expect(await outside("corp.test")).toMatchObject({ refused: { people: 1, only_google: 0, names: [] }, unknown: { people: 1, only_google: 1 } });
    expect((await asOwner("PATCH", "/config", { PASSKEY_SIGN_IN: "off" })).status).toBe(200);
    expect((await outside("corp.test")).refused.only_google).toBe(1);
    await domain(ada, "");
    expect(await outside(" @Other.test ")).toEqual({ refused: { people: 1, only_google: 1, names: [names[ada]] }, unknown: none });
    // Whoever is suspended does not count, and what is saved now changes nothing in the answer.
    await only("lab.test");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, ada);
    expect(await outside("other.test")).toEqual({ refused: none, unknown: none });
    expect((await asOwner("GET", "/sign-in/methods")).body).toMatchObject({ rules: { google_domains: ["lab.test"] } });
    expect((await asOwner("GET", "/sign-in/methods")).body.outside).toBeUndefined();
  });

  it("names people only to whoever may save the domains, and refuses what is no domain", async () => {
    await link(dana, "google", GMAIL.sub);
    await passkey(ada);
    const admin = await holding(ada, "passkey", `key-${ada}`);
    const ask = async (b: Browser, query = "?google_domains=corp.test") => b.api("GET", `/sign-in/methods${query}`);
    const read = await ask(admin);
    expect([read.status, read.body.may, read.body.outside]).toEqual([200, null, undefined]);
    expect((await asOwner("PATCH", "/config", { ADMINS_CHANGE_SIGN_IN: "on" })).status).toBe(200);
    expect((await ask(admin)).body.outside.unknown.people).toBe(1);
    for (const wrong of ["corp", "*.corp.test", "corp.test,'"]) expect(await ask(admin, `?google_domains=${encodeURIComponent(wrong)}`)).toMatchObject({ status: 400, body: { code: "bad_domains" } });
    expect((await ask(new Browser())).status).toBe(401);
  });

  it("whoever could come in only with Google from elsewhere is not counted as having Google", async () => {
    await link(dana, "google", GMAIL.sub);
    await w.run(`UPDATE user_identities SET hd = 'other.test' WHERE user_id = ?`, dana);
    await passkey(dana);
    const only_way = async () => { const { passkey: p, google: g } = (await asOwner("GET", "/sign-in/methods")).body; return [p.only_way, g.only_way]; };
    expect(await only_way()).toEqual([0, 0]);
    await only("corp.test");
    expect(await only_way()).toEqual([1, 0]);
  });

  it("before tokens go off, whoever has only a way these rules refuse is named as having none", async () => {
    await link(dana, "google", GMAIL.sub);
    await w.run(`UPDATE user_identities SET hd = 'other.test' WHERE user_id = ?`, dana);
    expect(await withoutWayIn(dana)).toBe(false);
    await only("corp.test");
    expect(await withoutWayIn(dana)).toBe(true);
  });
});

describe("what a rule refused does not come back by itself", () => {
  const only = (...google_domains: string[]) => rule({ google_domains });
  const all = async (b: Browser, app: string) => [await b.me(), await mcp(app)];

  it.each(["passkey", "google"] as const)("before tokens go off, whoever has only a %s the rules beside single sign-on refuse is named as having none", async (way) => {
    await link(ada, "sso", "ada-work");
    await (way === "passkey" ? passkey(ada) : link(ada, "google", GMAIL.sub, Date.now()));
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SSO_SIGN_IN', 'off', '', 1)`);
    expect(await withoutWayIn(ada)).toBe(false);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, 'off', '', 1)`, way === "passkey" ? "SSO_ALSO_PASSKEY" : "SSO_ALSO_GOOGLE");
    expect(await withoutWayIn(ada)).toBe(true);
  });

  it("the moment until which connections have ended only moves on, also when two rules are saved at once", async () => {
    await both();
    const until = Date.now() + 60_000;
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('RULE_CUTOFF:google:' || ?, ?, '', 1)`, dana, String(until));
    await rule({ google: false });
    await rule({ google: true });
    expect(await w.rows(`SELECT value FROM sign_in_state WHERE name = 'RULE_CUTOFF:google:' || ?`, dana)).toEqual([{ value: String(until) }]);
  });

  it("one domain for another and back, also an AI app that made no call meanwhile", async () => {
    await link(dana, "google", GMAIL.sub);
    hd[GMAIL.sub] = "a.test";
    await only("a.test", "b.test");
    const [{ b }, app] = [await signIn("google"), await connect("google")];
    expect(await all(b, app)).toEqual([dana, 200]);
    await only("b.test", "c.test");
    await only("a.test");
    expect(await all(b, app)).toEqual([401, 401]);
    // Both made again work, and a rule that never refused them ends nothing.
    const [again, tool] = [(await signIn("google")).b, await connect("google")];
    await only("a.test", "b.test");
    await only();
    expect(await all(again, tool)).toEqual([dana, 200]);
  });

  it("Google beside single sign-on, already off when they linked single sign-on; the AI app too", async () => {
    await link(dana, "google", GMAIL.sub);
    const [{ b }, { b: other }, app] = [await signIn("google"), await signIn("google"), await connect("google")];
    await rule({ google: false });
    expect(await all(b, app)).toEqual([dana, 200]);
    await add(other, "sso");
    await rule({ google: true });
    expect(await all(b, app)).toEqual([401, 401]);
    expect(await mcp(await connect("google"))).toBe(200);
  });

  it("an app connected with a passkey", async () => {
    await link(dana, "sso", WORK.sub);
    await passkey(dana);
    const at = Date.now();
    const app = async (signedInAt: number) => (await resolveIdentityByUserId(w.env, dana, undefined, undefined, undefined, `key-${dana}`, signedInAt))?.auth.off;
    expect(await app(at)).toBeUndefined();
    await rule({ passkey: false });
    await rule({ passkey: true });
    expect([await app(at), await app(Date.now() + 5)]).toEqual([true, undefined]);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["no provider", async () => { for (const name of Object.keys(OIDC_ENV)) expect((await asOwner("DELETE", `/settings/secrets/${name}`)).status).toBe(200); }],
    ["another provider", async () => expect((await asOwner("PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://other.test" })).status).toBe(200)],
    ["all saved keys reset, and another provider entered", async () => {
      await w.run(`UPDATE app_settings_key SET created_at = 0`);
      await dropSettingsKey(w.env.OAUTH_KV);
      resetSettingsKeyCache();
      expect((await asOwner("POST", "/settings/secrets/reset-key")).status).toBe(200);
      for (const [name, value] of Object.entries({ ...OIDC_ENV, OIDC_ISSUER: "https://other.test" })) expect((await asOwner("PUT", `/settings/secrets/${name}`, { value })).status).toBe(200);
    }],
  ])("%s, while the rule stands", async (_, change) => {
    await both();
    const { b } = await signIn("google");
    const app = await connect("google");
    set({ OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "" } as Partial<Env>);
    for (const name of ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const) await saveSetting(w.env, name, OIDC_ENV[name], owner);
    expect(await all(b, app)).toEqual([dana, 200]);
    // As a version without the rules left it: refused, not ended.
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SSO_ALSO_GOOGLE', 'off', '', 1)`);
    expect(await b.me()).toBe(401);
    await change();
    expect(await all(b, app)).toEqual([401, 401]);
    expect(await (await signIn("google")).b.me()).toBe(dana);
  });

  it("they sign in with another domain, which is allowed", async () => {
    await link(dana, "google", GMAIL.sub);
    hd[GMAIL.sub] = "a.test";
    const [{ b }, app] = [await signIn("google"), await connect("google")];
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('GOOGLE_DOMAINS', 'b.test', '', 1)`);
    hd[GMAIL.sub] = "b.test";
    expect(await (await signIn("google")).b.me()).toBe(dana);
    expect(await all(b, app)).toEqual([401, 401]);
  });

  it("a domain Google has not said yet only waits", async () => {
    await link(dana, "google", GMAIL.sub);
    const [{ b }, app] = [await signIn("google"), await connect("google")];
    await w.run(`UPDATE user_identities SET hd = NULL WHERE user_id = ?`, dana);
    await only("a.test");
    expect(await all(b, app)).toEqual([401, 503]);
    await only();
    expect(await all(b, app)).toEqual([dana, 200]);
  });

  it("never what the owner has, and nobody's token", async () => {
    await link(owner, "google", "owner-google");
    await link(owner, "sso", "owner-work");
    const { b } = await signIn("google", { sub: "owner-google" });
    const app = await connect("google", { sub: "owner-google" });
    await rule({ google: false });
    await rule({ google: true });
    expect(await all(b, app)).toEqual([owner, 200]);
  });

  it("costs the same for 500 people as for one", async () => {
    const calls = async (body: object) => {
      let n = 0;
      const { batch, prepare } = w.env.DB;
      w.env.DB.batch = ((s: D1PreparedStatement[]) => { n += s.length; return batch.call(w.env.DB, s); }) as typeof batch;
      w.env.DB.prepare = ((sql: string) => { const s = prepare.call(w.env.DB, sql); for (const f of ["first", "all", "run"] as const) { const old = s[f].bind(s) as any; (s as any)[f] = (...a: unknown[]) => { n++; return old(...a); }; } return s; }) as typeof prepare;
      await rule(body);
      Object.assign(w.env.DB, { batch, prepare });
      return n;
    };
    await rule({ google: true }); // The first request of a day also writes down where the owner is (src/lib/guesses.ts).
    const few = await calls({ google: false });
    await rule({ google: true });
    for (let i = 0; i < 500; i++) {
      await w.run(`INSERT INTO users (id, name, email, role, token_hash, created_at) VALUES (?, ?, ?, 'member', ?, 1)`, `p${i}`, `P${i}`, `p${i}@example.com`, `t${i}`);
      await link(`p${i}`, "sso", `s${i}`);
      await link(`p${i}`, "google", `g${i}`, 9);
      await createSession(w.env, `p${i}`, "google");
    }
    const live = async () => Number((await w.rows(`SELECT COUNT(*) AS n FROM sessions WHERE method = 'google' AND expires_at > ?`, Date.now()))[0].n);
    expect(await live()).toBe(500);
    expect(await calls({ google: false })).toBe(few);
    expect(few).toBeLessThan(40);
    expect(await live()).toBe(0);
    expect((await w.rows(`SELECT COUNT(*) AS n FROM sign_in_state WHERE name LIKE 'RULE_CUTOFF:google:p%'`))[0].n).toBe(500);
  }, 60_000);
});

describe("Google only from some domains, where Google is the single sign-on", () => {
  const AS_SSO = { OIDC_ISSUER: "https://accounts.google.com", OIDC_CLIENT_ID: GOOGLE_ENV.GOOGLE_CLIENT_ID, OIDC_CLIENT_SECRET: GOOGLE_ENV.GOOGLE_CLIENT_SECRET };
  const only = (...google_domains: string[]) => rule({ google_domains });
  const linked = (id: string, sub: string) => w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES ('https://accounts.google.com', ?, 'x', ?, 7)`, sub, id);
  /** From an address on this site to the page Google sends the browser back to. */
  const through = async (path: string, as: Person = GMAIL, b = new Browser()) => {
    const start = await b.go("GET", path);
    return { b, ...(await b.go("GET", google.signIn(start.at, as).href)) };
  };
  beforeEach(() => set(AS_SSO as Partial<Env>));

  it.each([["alone", { GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" }], ["with the client of the button still there", {}]])("signing in and an old session, %s", async (_, more) => {
    set(more as Partial<Env>);
    await linked(dana, GMAIL.sub);
    hd[GMAIL.sub] = "other.test";
    const { b: before } = await through("/sign-in/start");
    expect(await before.me()).toBe(dana);
    await only("corp.test");
    expect(await before.me()).toBe(401);
    const { b, status, text } = await through("/sign-in/start");
    expect([status, await b.me()]).toEqual([403, 401]);
    expect(text).toContain("not from an organization");
    hd[GMAIL.sub] = "corp.test";
    expect(await (await through("/sign-in/start")).b.me()).toBe(dana);
  });

  it("a session made in the same moment, and an AI app", async () => {
    await linked(dana, GMAIL.sub);
    hd[GMAIL.sub] = "other.test";
    await through("/sign-in/start");
    await only("corp.test");
    expect(await createSession(w.env, dana, "oidc")).toBeNull();
    const made = async (at: number) => (await resolveIdentityByUserId(w.env, dana, 7, undefined, undefined, undefined, at))?.auth.off;
    expect(await made(Date.now() + 5)).toBe(true);
    await only("other.test");
    expect(await made(Date.now() + 5)).toBeUndefined();
  });

  it("linking one's own, and between the page and the button; an invite", async () => {
    await only("corp.test");
    await passkey(dana);
    const adds = async () => {
      const b = await holding(dana, "passkey", `key-${dana}`);
      const { body } = await b.api("POST", LINK.sso, {});
      return { b, page: await b.go("GET", google.signIn(body.url, GMAIL).href) };
    };
    hd[GMAIL.sub] = "other.test";
    expect((await adds()).page.status).toBe(403);
    hd[GMAIL.sub] = "corp.test";
    const { b, page } = await adds();
    await only("later.test");
    expect((await agree(b, page)).status).toBe(403);
    expect(await links(dana)).toEqual([]);
    const { body } = await asOwner("POST", "/team/members/invite", { id: ada });
    const invite = new URL(body.invite?.link ?? body.link).searchParams.get("invite")!;
    expect((await through(`/sign-in/start?invite=${invite}`)).status).toBe(403);
    hd[GMAIL.sub] = "later.test";
    const good = await through(`/sign-in/start?invite=${invite}`);
    expect((await agree(good.b, good)).status).toBe(302);
    expect(await w.rows(`SELECT hd FROM user_identities WHERE user_id = ?`, ada)).toEqual([{ hd: "later.test" }]);
  });

  it("never the owner, and it says before whom it shuts out", async () => {
    await linked(owner, "owner-google");
    await linked(dana, GMAIL.sub);
    hd[GMAIL.sub] = "other.test";
    await through("/sign-in/start");
    const { body } = await asOwner("GET", "/sign-in/methods?google_domains=corp.test");
    expect(body.outside.refused).toMatchObject({ people: 1, only_google: 1 });
    expect(body.sso.is_google).toBe(true);
    await only("corp.test");
    expect(await (await through("/sign-in/start", { sub: "owner-google", email: "o@example.com" })).b.me()).toBe(owner);
  });

  it("another provider's sign-ins have nothing to do with it", async () => {
    set(OIDC_ENV as Partial<Env>);
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    await only("corp.test");
    expect([await b.me(), await (await signIn("sso")).b.me()]).toEqual([dana, dana]);
    expect((await asOwner("GET", "/sign-in/methods?google_domains=corp.test")).body.sso.is_google).toBeUndefined();
  });
});

describe("the owner's rules", () => {
  const rules = async () => (await asOwner("GET", "/sign-in/methods")).body.rules;
  const DEFAULT = { passkey: true, google: true, email: true, google_domains: [] };

  it("allow everything until somebody says otherwise, and are saved one at a time in small letters", async () => {
    expect(await rules()).toEqual(DEFAULT);
    expect(await w.rows(`SELECT name FROM sign_in_state WHERE name LIKE 'SSO_ALSO%' OR name = 'GOOGLE_DOMAINS'`)).toEqual([]);
    await rule({ google_domains: ["@Corp.Test", " lab.test ", "corp.test"] });
    await rule({ email: false });
    expect(await rules()).toEqual({ ...DEFAULT, email: false, google_domains: ["corp.test", "lab.test"] });
    const lines = (await w.rows(`SELECT payload FROM admin_events WHERE event = 'setting_changed' ORDER BY rowid`)).map((r) => JSON.parse(r.payload));
    expect(lines.slice(-2)).toEqual([{ name: "GOOGLE_DOMAINS", old: "", new: "corp.test,lab.test" }, { name: "SSO_ALSO_CODES", old: "on", new: "off" }]);
  });

  it("take nothing that is not one of them", async () => {
    for (const [body, code] of [[{}, "bad_rule"], [{ google: "off" }, "bad_rule"], [{ google: false, email: false }, "bad_rule"], [{ sso: false }, "bad_rule"], [{ __proto__: null, toString: true }, "bad_rule"],
      [{ google_domains: "corp.test" }, "bad_domains"], [{ google_domains: [1] }, "bad_domains"], [{ google_domains: ["corp"] }, "bad_domains"], [{ google_domains: ["a.test,b.test"] }, "bad_domains"],
      [{ google_domains: ["*.corp.test"] }, "bad_domains"], [{ google_domains: Array.from({ length: 21 }, (_, i) => `d${i}.test`) }, "too_many_domains"]] as const) {
      expect(await asOwner("PATCH", "/sign-in/rules", body), JSON.stringify(body)).toMatchObject({ status: 400, body: { code } });
    }
    expect(await rules()).toEqual(DEFAULT);
  });

  it("are the owner's, and an admin's only while the owner lets them, asked again in the write", async () => {
    await passkey(ada); await passkey(dana);
    const [admin, member] = [await holding(ada, "passkey", `key-${ada}`), await holding(dana, "passkey", `key-${dana}`)];
    const change = (b: Browser, token?: string) => b.api("PATCH", "/sign-in/rules", { google: false }, token).then((r) => r.status);
    expect([await change(admin), await change(member), await change(new Browser()), await change(new Browser(), w.ada.token)]).toEqual([404, 404, 401, 404]);
    const { writeSsoRule } = await import("../../src/lib/sso-rule-settings");
    await expect(writeSsoRule(w.env, ada, { google: false })).rejects.toMatchObject({ status: 403, code: "owner_only" });
    expect(await rules()).toEqual(DEFAULT);
    expect((await asOwner("PATCH", "/config", { ADMINS_CHANGE_SIGN_IN: "on" })).status).toBe(200);
    expect([await change(admin), await change(member), await change(new Browser(), w.ada.token)]).toEqual([200, 404, 404]);
    await w.run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'ADMINS_CHANGE_SIGN_IN'`);
    await expect(writeSsoRule(w.env, ada, { google: true })).rejects.toMatchObject({ code: "owner_only" });
    expect((await rules()).google).toBe(false);
  });

  it("nobody loosens one that was changed meanwhile", async () => {
    await rule({ google_domains: ["corp.test"] });
    const { writeSsoRule } = await import("../../src/lib/sso-rule-settings");
    const db = w.env.DB;
    let changed = false;
    const env = { ...w.env, DB: new Proxy(db, { get: (t, k) => (k === "batch" ? async (all: any) => {
      if (!changed) { changed = true; await w.run(`UPDATE sign_in_state SET value = 'lab.test' WHERE name = 'GOOGLE_DOMAINS'`); }
      return t.batch(all);
    } : typeof (t as any)[k] === "function" ? (t as any)[k].bind(t) : (t as any)[k]) }) } as Env;
    await expect(writeSsoRule(env, owner, { google_domains: ["corp.test", "more.test"] })).rejects.toMatchObject({ status: 409, code: "changed" });
    expect((await rules()).google_domains).toEqual(["lab.test"]);
  });

  it("with an activity log that cannot be written: a stricter one is saved and says so, a looser one is not", async () => {
    await rule({ passkey: false });
    await w.run(`CREATE TRIGGER no_line BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'full'); END`);
    expect(await asOwner("PATCH", "/sign-in/rules", { google: false })).toMatchObject({ status: 200, body: { logged: false } });
    expect(await asOwner("PATCH", "/sign-in/rules", { google_domains: ["corp.test"] })).toMatchObject({ status: 200, body: { logged: false } });
    for (const looser of [{ passkey: true }, { google_domains: ["corp.test", "lab.test"] }, { google_domains: ["lab.test"] }, { google_domains: [] }]) {
      expect((await asOwner("PATCH", "/sign-in/rules", looser)).status, JSON.stringify(looser)).toBeGreaterThanOrEqual(400);
    }
    expect(await rules()).toEqual({ passkey: false, google: false, email: true, google_domains: ["corp.test"] });
  });
});

describe("an address for every account", () => {
  it("is needed to add somebody, and nothing is written without one", async () => {
    const before = await w.rows(`SELECT COUNT(*) AS n FROM users`);
    for (const email of [undefined, null, "", "  "]) expect(await asOwner("POST", "/team/members", { name: "New", email }), String(email)).toMatchObject({ status: 400, body: { code: "email_required" } });
    expect(await w.rows(`SELECT COUNT(*) AS n FROM users`)).toEqual(before);
    expect((await asOwner("POST", "/team/members", { name: "New", email: "new@example.com" })).status).toBe(201);
  });

  it("whoever has none from before signs in and works as always, is asked for one, and admins see it", async () => {
    await both();
    await w.run(`UPDATE users SET email = NULL WHERE id = ?`, dana);
    const { b } = await signIn("sso");
    expect((await b.api("GET", "/team/me")).body.profile).toMatchObject({ email: null, emailConfirmed: false });
    expect((await b.api("GET", "/count")).status).toBe(200);
    expect((await asOwner("GET", "/team/members")).body.members.find((m: any) => m.userId === dana)).toMatchObject({ email: null, emailConfirmed: false });
    expect((await b.api("POST", "/team/profile", { email: "me@example.com" })).status).toBe(200);
    // Typed, not proven.
    expect((await b.api("GET", "/team/me")).body.profile).toMatchObject({ email: "me@example.com", emailConfirmed: false });
    expect(await b.api("POST", "/team/profile", { email: "" })).toMatchObject({ status: 400, body: { code: "email_required" } });
    expect((await b.api("GET", "/team/me")).body.profile.email).toBe("me@example.com");
  });

  it("a child may be without one", async () => {
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0) ON CONFLICT(name) DO UPDATE SET value = 'family'`);
    await passkey(owner);
    const b = await holding(owner, "passkey", `key-${owner}`);
    expect((await b.api("POST", "/team/members", { name: "Kit", child: true })).status).toBe(201);
    const kit = (await b.api("GET", "/team/members")).body.members.find((m: any) => m.name === "Kit");
    expect(kit).toMatchObject({ email: null, child: true });
    expect((await b.api("POST", "/team/profile", { id: kit.userId, email: "kit@example.com" })).status).toBe(200);
    expect((await b.api("POST", "/team/profile", { id: kit.userId, email: "" })).status).toBe(200);
  });

  it("one address is one account's: somebody who takes another's is refused and learns nothing more", async () => {
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    expect((await b.api("POST", "/team/profile", { email: "ADA@example.com" })).status).toBe(409);
  });
});

describe("the mail when a sign-in is added", () => {
  const strong = async () => { await passkey(dana); return holding(dana, "passkey", `key-${dana}`); };

  it.each([["en", "google", "a Google account", "A new way to sign in was added"], ["it", "sso", "il single sign-on", "Un nuovo modo per accedere"]] as const)("goes to the person's own confirmed address, without a link (%s)", async (language, way, what, subject) => {
    await confirmed(dana, "dana@example.com");
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`, new Browser(language));
    expect((await add(b, way, { sub: "mine", email: "somebody@else.test" })).status).toBe(302);
    expect(mails).toHaveLength(1);
    expect(mails[0].to).toEqual(["dana@example.com"]);
    expect(mails[0].subject).toContain(subject);
    expect(mails[0].text).toContain(what);
    expect(mails[0].text + mails[0].html).not.toMatch(/https?:|href|<a|sign-in\/|Dana|somebody@/);
  });

  it("also for a passkey", async () => {
    await confirmed(dana, "dana@example.com");
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    const { options } = (await b.api("POST", "/sign-in/passkey/new", {})).body;
    expect((await b.api("POST", "/sign-in/passkey/save", { name: "Phone", response: new Authenticator(ORIGIN).create(options) })).status).toBe(201);
    expect(mails.map((m) => m.to)).toEqual([["dana@example.com"]]);
    expect(mails[0].text).toContain("passkey");
    expect(mails[0].text + mails[0].html).not.toMatch(/https?:|href|Phone/);
  });

  it("not to an address nobody confirmed, and the dashboard says it either way", async () => {
    const b = await strong();
    expect((await add(b, "google")).status).toBe(302);
    expect(mails).toEqual([]);
    expect((await b.api("GET", "/team/me")).body.profile.newSignIn).toMatchObject({ way: "google" });
    // Whose only way it is knows: they have just accepted an invite.
    await w.run(`DELETE FROM passkeys`);
    expect((await (await signIn("google")).b.api("GET", "/team/me")).body.profile.newSignIn).toBeUndefined();
  });

  it("is no way to send many: five in an hour to one person, however often it is added and removed", async () => {
    await confirmed(dana, "dana@example.com");
    await link(dana, "sso", WORK.sub);
    const { b } = await signIn("sso");
    for (let i = 0; i < 8; i++) {
      expect((await add(b, "google", { sub: `g${i}` })).status).toBe(302);
      await holding(dana, "oidc", undefined, b);
      expect((await b.api("POST", "/sign-in/remove-one", { way: "google" })).status).toBe(200);
    }
    expect(mails).toHaveLength(5);
    expect(new Set(mails.flatMap((m) => m.to))).toEqual(new Set(["dana@example.com"]));
  });

  it.each([["the mail fails", () => { mailBroken = true; }], ["mail is not set up", () => writeOverrides(w.env, { EMAIL_PROVIDER: "off" })]])("%s, and the sign-in is added all the same", async (_, broken) => {
    await confirmed(dana, "dana@example.com");
    const b = await strong();
    await broken();
    expect((await add(b, "google")).status).toBe(302);
    expect([mails, await b.me(), (await links(dana)).length]).toEqual([[], dana, 1]);
  });
});

// Somebody else, Eve, accepts an invite to dana's account, which has a link to a provider that was not set up when the invite was made.
describe("an accepted invite ends every way in from before", () => {
  type Way = "google" | "sso" | "passkey";
  const EVE: Person = { sub: "eve", email: "eve@example.com" };
  const OTHER = "https://new.example.test";
  const FORMER = { ...OIDC_ENV }, NONE = { OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "" }, NEW = { ...OIDC_ENV, OIDC_ISSUER: OTHER };
  let fresh: FakeOidc;
  beforeEach(async () => {
    fresh = await makeFakeOidc({ issuer: OTHER });
    const before = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith(OTHER) ? fresh.fetch(input as any, init) : before(input as any, init);
    }));
  });
  const during = (way: Way) => (way === "sso" ? NEW : NONE);
  const invite = async (id = dana) => {
    const r = await asOwner("POST", "/team/members/invite", { id });
    return { ...r, secret: r.body?.link ? new URL(r.body.link).searchParams.get("invite")! : "" };
  };
  /** Up to the button. */
  async function opening(way: Way, secret: string, as = EVE, b = new Browser()) {
    if (way === "passkey") {
      const begun = await b.api("POST", "/sign-in/passkey/new", { invite: secret });
      const device = new Authenticator(ORIGIN);
      return { b, status: begun.status, body: begun.body, press: async () => begun.status !== 200 ? begun.status : (await b.api("POST", "/sign-in/passkey/save", { invite: secret, response: device.create(begun.body.options) })).status };
    }
    const start = await b.go("GET", way === "google" ? `/sign-in/google/start?invite=${secret}` : `/sign-in/start?invite=${secret}&chosen=1`);
    if (start.status !== 302) return { b, status: start.status, body: start.text, press: async () => start.status };
    const page = await b.go("GET", (way === "google" ? google : fresh).signIn(start.at, as).href);
    return { b, status: page.status, body: page.text, press: async () => (await agree(b, page)).status };
  }
  const taken = (s: number) => s === 302 || s === 201;
  const oldLink = async (id = dana) => (await w.rows(`SELECT 1 FROM user_identities WHERE user_id = ? AND issuer = ?`, id, ISSUER)).length;
  /** The former provider is set again: does it open dana's account? */
  const opensAgain = async () => { set(FORMER as any); return (await (await signIn("sso")).b.me()) === dana; };

  describe.each(["google", "passkey", "sso"] as Way[])("accepted with %s", (way) => {
    beforeEach(async () => { await link(dana, "sso", WORK.sub); await link(ada, "sso", "ada-work"); });

    it("A: the old link is gone, others stay, the former provider opens nothing, nor does what it opened", async () => {
      const old = (await signIn("sso")).b, ai = await connect("sso");
      expect([await old.me(), await mcp(ai)]).toEqual([dana, 200]);
      set(during(way) as any);
      const i = await invite(); expect(i.status).toBe(201);
      const o = await opening(way, i.secret); expect(taken(await o.press())).toBe(true);
      expect(await o.b.me()).toBe(dana);
      expect({ old: await oldLink(), ada: await oldLink(ada) }).toEqual({ old: 0, ada: 1 });
      expect(await opensAgain()).toBe(false);
      expect([await old.me(), await mcp(ai)]).toEqual([401, 401]);
    });
    it("B: opened, not pressed: nothing changes", async () => {
      set(during(way) as any); const i = await invite(); await opening(way, i.secret);
      expect(await oldLink()).toBe(1); expect(await opensAgain()).toBe(true);
    });
    it("C: the former one set again before the invite is opened: not two people in one account", async () => {
      set(during(way) as any); const i = await invite(); set(FORMER as any);
      const o = await opening(way, i.secret), pressed = await o.press(), again = await opensAgain();
      expect(taken(pressed) && again).toBe(false); if (!taken(pressed)) expect(again).toBe(true);
    });
    it("D: set again between page and button", async () => {
      set(during(way) as any); const i = await invite(), o = await opening(way, i.secret); set(FORMER as any);
      const pressed = await o.press(), again = await opensAgain();
      expect(taken(pressed) && again).toBe(false); if (!taken(pressed)) expect(again).toBe(true);
    });
    it("E: set again but switched off, then accepted, then switched on", async () => {
      set(during(way) as any); const i = await invite(); set(FORMER as any);
      await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SSO_SIGN_IN', 'off', 'x', 1)`);
      const o = await opening(way, i.secret), pressed = await o.press();
      await w.run(`DELETE FROM sign_in_state WHERE name = 'SSO_SIGN_IN'`);
      const again = await opensAgain();
      expect(taken(pressed) && again).toBe(false);
    });
    it("F: the invite is spent by somebody else already: the second changes nothing", async () => {
      set(during(way) as any); const i = await invite();
      const [first, second] = [await opening(way, i.secret), await opening(way, i.secret, { sub: "mallory", email: "m@example.com" })];
      expect(taken(await first.press())).toBe(true);
      const now = [await links(dana), (await w.rows(`SELECT id FROM passkeys WHERE user_id = ?`, dana)).length];
      expect(taken(await second.press())).toBe(false);
      expect([await links(dana), (await w.rows(`SELECT id FROM passkeys WHERE user_id = ?`, dana)).length]).toEqual(now);
    });
    it("G: two at once: one gets in, the old link is gone", async () => {
      set(during(way) as any); const i = await invite();
      const [first, second] = [await opening(way, i.secret), await opening(way, i.secret, { sub: "mallory", email: "m@example.com" })];
      const done = await Promise.all([first.press(), second.press()]);
      expect(done.filter(taken)).toHaveLength(1); expect(await oldLink()).toBe(0);
      expect((await links(dana)).length + (await w.rows(`SELECT id FROM passkeys WHERE user_id = ?`, dana)).length).toBe(1);
    });
    it.each([["spent", "used_at = 1"], ["over", "expires_at = 1"], ["made by themselves", "created_by = user_id"]])("H: an invite that is %s takes no link away", async (_n, sql) => {
      set(during(way) as any); const i = await invite(), o = await opening(way, i.secret); await w.run(`UPDATE sign_in_invites SET ${sql}`);
      expect(taken(await o.press())).toBe(false); expect(await oldLink()).toBe(1);
    });
    it.each([["suspended", "suspended = 1"], ["removed", "removed_at = 5"]])("I: %s meanwhile: refused, and the link stays", async (_n, sql) => {
      set(during(way) as any); const i = await invite(), o = await opening(way, i.secret); await w.run(`UPDATE users SET ${sql} WHERE id = ?`, dana);
      expect(taken(await o.press())).toBe(false); expect(await oldLink()).toBe(1);
    });
    it("J: a sign-in that is somebody else's: refused, both links stay", async () => {
      if (way === "passkey") return;
      set(during(way) as any); await w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, 'eve', 'x', ?, 9)`, way === "google" ? "google" : OTHER, owner);
      const i = await invite(), o = await opening(way, i.secret);
      expect(taken(await o.press())).toBe(false); expect([await oldLink(), await links(owner)]).toEqual([1, [{ issuer: way === "google" ? "google" : OTHER, subject: "eve" }]]);
    });
    it("K: a session of the former one is over at once", async () => {
      await signIn("sso");
      set(during(way) as any); const i = await invite(), o = await opening(way, i.secret); expect(taken(await o.press())).toBe(true);
      const live = await w.rows(`SELECT method FROM sessions WHERE user_id = ? AND expires_at > ?`, dana, Date.now());
      expect(live.filter((s: any) => s.method === "oidc")).toHaveLength(way === "sso" ? 1 : 0);
    });
    it("L: after it, whoever had the former link can be linked elsewhere, and the new holder can still link single sign-on", async () => {
      if (way === "sso") return;
      set(during(way) as any); const i = await invite(), o = await opening(way, i.secret); await o.press(); set(FORMER as any);
      const asked = await add(o.b, "sso", EVE); expect(asked.status).toBe(302); expect((await links(dana)).filter((l: any) => l.issuer === ISSUER)).toEqual([{ issuer: ISSUER, subject: "eve" }]);
    });
  });
  it("M: Google of a domain that is not allowed: refused at the page and at the button, link stays", async () => {
    await link(dana, "sso", WORK.sub); set(NONE as any); hd.eve = "a.test"; const i = await invite(), o = await opening("google", i.secret);
    await rule({ google_domains: ["b.test"] }); expect(taken(await o.press())).toBe(false); expect(await oldLink()).toBe(1);
    expect((await opening("google", i.secret)).status).toBe(403); expect(await oldLink()).toBe(1);
  });
  it("N: the person themselves adds Google or a passkey while the former provider is not set: their own link is theirs", async () => {
    await both(); await passkey(dana); set(NONE as any);
    const b = await holding(dana, "passkey", `key-${dana}`), begun = await b.api("POST", "/sign-in/passkey/new", {});
    expect((await b.api("POST", "/sign-in/passkey/save", { response: new Authenticator(ORIGIN).create(begun.body.options) })).status).toBe(201);
    expect([await links(dana), await w.rows(`SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?`, dana)]).toEqual([[{ issuer: "google", subject: GMAIL.sub }, { issuer: ISSUER, subject: WORK.sub }], [{ n: 2 }]]);
  });
  it("O: the log line cannot be written, or the batch fails half way: nothing is half done", async () => {
    await link(dana, "sso", WORK.sub); set(NONE as any); const i = await invite(), o = await opening("google", i.secret);
    await w.run(`CREATE TRIGGER stop_it BEFORE UPDATE ON sign_in_invites BEGIN SELECT RAISE(ABORT, 'no'); END`);
    await o.press().catch(() => 0); await w.run(`DROP TRIGGER stop_it`);
    expect([await oldLink(), await links(dana)]).toEqual([1, [{ issuer: ISSUER, subject: WORK.sub }]]);
  });

  // The rule: accepting an invite clears every earlier sign-in of the account in the same batch; only the new one stays.
  const keysOf = async (id = dana) => (await w.rows(`SELECT id FROM passkeys WHERE user_id = ? ORDER BY id`, id)).map((r: any) => r.id);
  describe.each(["google", "passkey", "sso"] as Way[])("the rule, accepted with %s", (way) => {
    /** An open invite, and meanwhile the account has everything: a current and a former link, Google (not if that is the way), a passkey. */
    const full = async () => {
      set(during(way) as any); const i = await invite(); expect(i.status).toBe(201);
      await w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, 'dana-now', 'x', ?, 7)`, way === "sso" ? OTHER : ISSUER, dana);
      await link(dana, "google", GMAIL.sub); await passkey(dana); await passkey(ada); await link(ada, "google", "ada-g"); await w.run(`UPDATE passkeys SET rp_id = 'old.example' WHERE user_id = ?`, ada);
      return i;
    };
    it("P: everything earlier goes, sessions too, and nothing of anybody else", async () => {
      const i = await full();
      const by = { passkey: await holding(dana, "passkey", `key-${dana}`), google: await holding(dana, "google") }, adas = await holding(ada, "google");
      const o = await opening(way, i.secret);
      expect(taken(await o.press())).toBe(true);
      const keys = await keysOf();
      expect((await links(dana)).length + keys.length).toBe(1);
      expect(keys).not.toContain(`key-${dana}`);
      expect([await by.passkey.me(), await by.google.me(), await o.b.me()]).toEqual([401, 401, dana]);
      expect([await links(ada), await keysOf(ada), await adas.me()]).toEqual([[{ issuer: "google", subject: "ada-g" }], [`key-${ada}`], ada]);
    });
    it.each(["used_at = 1", "expires_at = 1", "created_by = user_id"])("Q: refused at the button (%s): nothing is cleared", async (sql) => {
      const i = await full(), before = [await links(dana), await keysOf()], o = await opening(way, i.secret); await w.run(`UPDATE sign_in_invites SET ${sql}`);
      expect(taken(await o.press())).toBe(false); expect([await links(dana), await keysOf()]).toEqual(before);
    });
    it.each(["suspended = 1", "removed_at = 5"])("R: %s: nothing is cleared", async (sql) => {
      const i = await full(), before = [await links(dana), await keysOf()], o = await opening(way, i.secret); await w.run(`UPDATE users SET ${sql} WHERE id = ?`, dana);
      expect(taken(await o.press())).toBe(false); expect([await links(dana), await keysOf()]).toEqual(before);
    });
    it("S: who became the owner meanwhile: nothing is cleared", async () => {
      const i = await full(), before = [await links(dana), await keysOf()], o = await opening(way, i.secret);
      await w.run(`UPDATE users SET role = 'admin', created_at = -5 WHERE id = ?`, dana);
      expect(taken(await o.press())).toBe(false); expect([await links(dana), await keysOf()]).toEqual(before);
    });
    it("T: who became an admin meanwhile, invited by the owner: it still opens, and everything earlier goes", async () => {
      const i = await full(), o = await opening(way, i.secret); await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, dana);
      expect(taken(await o.press())).toBe(true);
      expect([(await links(dana)).length + (await keysOf()).length, await o.b.me()]).toEqual([1, dana]);
    });
    it("U: spent by one, pressed by another afterwards: the first keeps theirs", async () => {
      set(during(way) as any); await link(dana, "sso", WORK.sub); const i = await invite(), a = await opening(way, i.secret), b = await opening(way, i.secret, { sub: "mallory", email: "m@example.com" });
      expect(taken(await a.press())).toBe(true); expect(taken(await b.press())).toBe(false); expect(await a.b.me()).toBe(dana);
    });
    it("V: a sign-in already in use elsewhere: nothing is cleared on either side", async () => {
      if (way === "passkey") return;
      const i = await full(), before = [await links(dana), await keysOf()]; await w.run(`INSERT OR REPLACE INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, 'eve', 'x', ?, 9)`, way === "google" ? "google" : OTHER, owner);
      const o = await opening(way, i.secret); expect(taken(await o.press())).toBe(false); expect([await links(dana), await keysOf(), (await links(owner)).length]).toEqual([...before, 1]);
    });
    it("W: with the very sign-in the account has already: refused, and nothing is cleared", async () => {
      if (way === "passkey") return;
      const i = await full(), before = [await links(dana), await keysOf()], me = way === "google" ? GMAIL : { sub: "dana-now", email: "dana@example.com" }, o = await opening(way, i.secret, me as any), pressed = await o.press();
      expect(taken(pressed)).toBe(false);
      expect([await links(dana), await keysOf()]).toEqual(before);
    });
    it("X: somebody who had only codes by email and a token keeps both, with the confirmed address", async () => {
      await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('EMAIL_CODES', 'admins', 'x', 1)`); await confirmed(dana, "dana@example.com");
      set(during(way) as any); const i = await invite(), mail = await holding(dana, "email", 5), o = await opening(way, i.secret);
      expect(await mail.me()).toBe(dana);
      expect(taken(await o.press())).toBe(true);
      expect([await o.b.me(), await mail.me(), (await new Browser().api("GET", "/team/me", undefined, w.dana.token)).status]).toEqual([dana, dana, 200]);
      expect(await w.rows(`SELECT email_confirmed AS c FROM users WHERE id = ?`, dana)).toEqual([{ c: "dana@example.com" }]);
    });
  });
  it("Y: adding one's own, not by an invite, clears nothing", async () => {
    await passkey(dana); const b = await holding(dana, "passkey", `key-${dana}`); await add(b, "google"); await add(b, "sso");
    expect([(await links(dana)).length, (await keysOf()).length, await b.me()]).toEqual([2, 1, dana]);
  });

  it("devices and the confirmed address of whoever had it before go too, and nothing of somebody who only had codes", async () => {
    await link(dana, "sso", WORK.sub);
    for (const id of [dana, ada]) {
      await w.run(`UPDATE users SET email_confirmed = email, email_confirmed_at = 5 WHERE id = ?`, id);
      await w.run(`INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, created_at) SELECT ?, m.workspace_id, ?, '{}', 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal' WHERE m.user_id = ?`, `d-${id}`, id, id);
    }
    set(NONE as Partial<Env>);
    for (const id of [dana, ada]) expect(taken(await (await opening("google", (await invite(id)).secret, { sub: `new-${id}`, email: "n@example.com" })).press())).toBe(true);
    expect(await w.rows(`SELECT email_confirmed <> '' AS confirmed FROM users WHERE id IN (?, ?) ORDER BY id = ?`, dana, ada, ada)).toEqual([{ confirmed: 0 }, { confirmed: 1 }]);
    expect(await w.rows(`SELECT id FROM push_subscriptions`)).toEqual([{ id: `d-${ada}` }]);
  });

  it.each(["google", "passkey"] as Way[])("one made before the person got a way in themselves opens nothing: %s", async (way) => {
    set(NONE as Partial<Env>);
    const i = await invite();
    const o = await opening(way, i.secret);
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, transports, name, created_at) VALUES ('own', 'own', ?, 'brain.example', 'p', 0, '[]', 'x', ?)`, dana, Date.now());
    expect(taken(await o.press())).toBe(false);
    expect(await w.rows(`SELECT id FROM passkeys WHERE user_id = ?`, dana)).toEqual([{ id: "own" }]);
    expect(await links(dana)).toEqual([]);
  });

  it.each(["google", "passkey", "sso"] as Way[])("and says so at the page already, not only at the button: %s", async (way) => {
    set(during(way) as any);
    const i = await invite();
    expect((await opening(way, i.secret)).status).toBe(200);
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, transports, name, created_at) VALUES ('own', 'own', ?, 'brain.example', 'p', 0, '[]', 'x', ?)`, dana, Date.now());
    const o = await opening(way, i.secret);
    expect([o.status, JSON.stringify(o.body)]).toEqual([403, expect.stringMatching(/invite/i)]);
  });

  it("the owner's account is never opened by one", async () => {
    set(NONE as Partial<Env>);
    const i = await invite();
    const o = await opening("google", i.secret);
    await w.run(`UPDATE sign_in_invites SET user_id = ?`, owner);
    expect(taken(await o.press())).toBe(false);
    expect((await opening("passkey", i.secret)).status).toBe(403);
    expect(await links(owner)).toEqual([]);
  });

  it("an admin sees the link from before as one, and can remove it", async () => {
    await link(dana, "sso", WORK.sub);
    const seen = async () => (await asOwner("GET", "/team/members")).body.members.find((m: { userId: string }) => m.userId === dana);
    expect((await seen()).formerSignIn).toBeUndefined();
    set(NEW as Partial<Env>);
    expect(await seen()).toMatchObject({ signIn: { linked: false }, formerSignIn: { label: expect.any(String) } });
    // Without any provider too, but not while nobody can tell.
    set({ ...NONE, GOOGLE_CLIENT_ID: "", GOOGLE_CLIENT_SECRET: "" } as Partial<Env>);
    expect((await seen()).formerSignIn).toBeDefined();
    set({ ...FORMER, OIDC_CLIENT_SECRET: "" } as Partial<Env>);
    expect((await seen()).formerSignIn).toBeUndefined();
    set(NONE as Partial<Env>);
    expect((await asOwner("POST", "/team/members/unlink", { id: dana })).status).toBe(200);
    expect([(await seen()).formerSignIn, await opensAgain()]).toEqual([undefined, false]);
  });
});

describe("with an activity log that cannot be written, a way in is not added", () => {
  const noLog = () => w.run(`CREATE TRIGGER no_log BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'no log'); END`);
  const add2 = async (b: Browser, token?: string) => {
    const begun = await b.api("POST", "/sign-in/passkey/new", {}, token);
    return (await b.api("POST", "/sign-in/passkey/save", { response: new Authenticator(ORIGIN).create(begun.body.options) }, token)).status;
  };

  it.each(["google", "sso"] as const)("a link: %s", async (way) => {
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`);
    const page = await adding(b, way);
    await noLog();
    const done = await agree(b, page);
    expect(done.status).toBe(503);
    expect(done.text).toContain("activity log");
    expect(await links(dana)).toEqual([]);
  });

  it("a passkey, by somebody signed in; an invite is not spent", async () => {
    await link(dana, "google", GMAIL.sub);
    const { b } = await signIn("google");
    const i = await asOwner("POST", "/team/members/invite", { id: ada });
    const invited = new Browser(), start = await invited.go("GET", `/sign-in/start?invite=${new URL(i.body.link).searchParams.get("invite")}&chosen`);
    const page = await invited.go("GET", provider.signIn(start.at, WORK).href);
    await noLog();
    expect(await add2(b)).toBe(503);
    expect((await agree(invited, page)).status).toBe(503);
    expect([await w.rows(`SELECT id FROM passkeys`), await links(ada), await w.rows(`SELECT used_at FROM sign_in_invites`)]).toEqual([[], [], [{ used_at: null }]]);
  });

  it("but the owner's first one is, with AUTH_TOKEN, or a new install could have no way in", async () => {
    await noLog();
    expect(await add2(new Browser(), OWNER_TOKEN)).toBe(201);
    expect(await add2(new Browser(), OWNER_TOKEN)).toBe(503);
  });
});

describe("somebody's last way in", () => {
  const remove = (b: Browser) => b.api("POST", "/sign-in/remove-one", { way: "google" });

  it("cannot be removed by themselves, and an admin can still do it", async () => {
    await link(dana, "google", GMAIL.sub);
    const { b } = await signIn("google");
    expect(await remove(b)).toMatchObject({ status: 409, body: { code: "your_last_way_in" } });
    expect(await links(dana)).toHaveLength(1);
    expect((await b.api("GET", "/team/me")).status).toBe(200);
    expect((await asOwner("POST", "/team/members/unlink", { id: dana })).status).toBe(200);
    expect((await b.api("GET", "/team/me")).status).toBe(401);
  });

  it("a second one counts only while it works for them", async () => {
    await link(dana, "google", GMAIL.sub);
    const { b } = await signIn("google");
    const refused = async () => expect((await remove(b)).body.code).toBe("your_last_way_in");
    // Single sign-on: from a former provider, switched off, on.
    await w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES ('https://former.example', 'x', 'x', ?, 1)`, dana);
    await refused();
    await w.run(`UPDATE user_identities SET issuer = ? WHERE issuer = 'https://former.example'`, w.env.OIDC_ISSUER);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SSO_SIGN_IN', 'off', 'x', 1)`);
    await refused();
    // A passkey: of another address, switched off, not beside single sign-on, on.
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, transports, name, created_at) VALUES ('k', 'k', ?, 'other.example', 'p', 0, '[]', 'x', 1)`, dana);
    await refused();
    await w.run(`UPDATE passkeys SET rp_id = 'brain.example'`);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('PASSKEY_SIGN_IN', 'off', 'x', 1)`);
    await refused();
    await w.run(`UPDATE sign_in_state SET name = 'SSO_ALSO_PASSKEY' WHERE name = 'PASSKEY_SIGN_IN'`);
    await refused();
    await w.run(`DELETE FROM sign_in_state WHERE name = 'SSO_ALSO_PASSKEY'`);
    expect((await remove(b)).status).toBe(200);
    expect(await links(dana)).toHaveLength(1);
  });

  const drop = (b: Browser, id = `key-${dana}`) => b.api("POST", "/sign-in/passkey/remove", { id });
  const keys = async () => (await w.rows(`SELECT id FROM passkeys WHERE user_id = ? ORDER BY id`, dana)).map((k) => k.id);

  it("their only passkey: not by themselves, an admin can", async () => {
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`);
    expect(await drop(b)).toEqual({ status: 409, body: { ok: false, error: "This is your last way in. Make a passkey or connect single sign-on first.", code: "your_last_way_in" } });
    expect([await keys(), await b.me()]).toEqual([[`key-${dana}`], dana]);
    expect((await asOwner("POST", "/team/members/unlink", { id: dana })).status).toBe(200);
    expect([await keys(), await b.me()]).toEqual([[], 401]);
  });

  const signOff = (name: string) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, 'off', 'x', 1)`, name);
  const former = () => w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES ('https://former.example', 'x', 'x', ?, 1)`, dana);
  const codesOn = async () => { expect((await asOwner("PUT", "/sign-in/codes", { on: true, admins: false })).status).toBe(200); };
  const elsewhere = async () => { await passkey(dana, "second"); await w.run(`UPDATE passkeys SET rp_id = 'other.example' WHERE id = 'second'`); };
  it.each<[string, boolean, () => Promise<unknown>]>([
    ["another passkey", true, () => passkey(dana, "second")],
    ["a passkey of another address", false, elsewhere],
    ["somebody else's passkey", false, () => passkey(ada, "second")],
    ["Google", true, () => link(dana, "google", GMAIL.sub)],
    ["Google, switched off", false, async () => { await link(dana, "google", GMAIL.sub); await signOff("GOOGLE_SIGN_IN"); }],
    ["Google, of an organization that is not allowed", false, async () => { await rule({ google_domains: ["corp.test"] }); await link(dana, "google", GMAIL.sub); }],
    ["single sign-on", true, () => link(dana, "sso", WORK.sub)],
    ["single sign-on, switched off", false, async () => { await link(dana, "sso", WORK.sub); await signOff("SSO_SIGN_IN"); }],
    ["Google, not allowed beside single sign-on that is off", false, async () => { await both(); await signOff("SSO_SIGN_IN"); await signOff("SSO_ALSO_GOOGLE"); }],
    ["a former provider", false, former],
    ["codes, with a confirmed address", true, async () => { await codesOn(); await confirmed(dana, "dana@example.com"); }],
    ["codes, with no confirmed address", false, codesOn],
  ])("their last passkey beside %s goes: %s", async (_, goes, add) => {
    await passkey(dana);
    await add();
    const answer = await drop(await holding(dana, "passkey", `key-${dana}`));
    expect(answer).toMatchObject(goes ? { status: 200 } : { status: 409, body: { code: "your_last_way_in" } });
    expect((await keys()).includes(`key-${dana}`)).toBe(!goes);
  });

  it("two removals at the same moment leave one: two passkeys, or a passkey and Google", async () => {
    // Past the session, which the first removal ends.
    const go = (id: string) => removePasskey(new Request(ORIGIN), w.env, dana, id).then(() => 200, (e) => e.status);
    await passkey(dana, "one"); await passkey(dana, "two");
    expect((await Promise.all([go("one"), go("two")])).sort()).toEqual([200, 409]);
    const [left, ...none] = await keys();
    expect(none).toEqual([]);
    await link(dana, "google", GMAIL.sub);
    const { b } = await signIn("google");
    expect((await Promise.all([go(left), remove(b).then((r) => r.status)])).sort()).toEqual([200, 409]);
    expect((await keys()).length + (await links(dana)).length).toBe(1);
  });
});

describe("an address that is not text, or has a character nobody sees", () => {
  const UNSEEN = ["\u200b", "\u200e", "\u2060", "\u00ad", "\u3164", "\u2800", "\ufe0f", "\u0000", "\u0007", "\u{e0001}"];
  const all = () => w.rows(`SELECT id, email FROM users ORDER BY id`);

  it.each(["/team/profile", "/team/members"])("is refused, not an error: %s", async (path) => {
    const before = await all();
    for (const email of [7, ["dana@example.com"], { a: 1 }, true]) expect(await asOwner("POST", path, { id: dana, name: "Nora", email })).toMatchObject({ status: 400, body: { code: "email_invalid" } });
    expect(await all()).toEqual(before);
  });

  it("cannot make a taken address pass as a new one, from the screen, a person themselves or the account sync", async () => {
    await w.run(`UPDATE users SET email = 'boss@example.com' WHERE id = ?`, ada);
    await passkey(dana);
    const b = await holding(dana, "passkey", `key-${dana}`);
    const { token } = (await asOwner("POST", "/settings/scim")).body;
    const sync = (method: string, path: string, body: unknown) => new Browser().api(method, `/scim/v2${path}`, body, token);
    const before = await all();
    for (const c of UNSEEN) for (const email of [`boss@example.com${c}`, `bo${c}ss@example.com`]) {
      expect((await asOwner("POST", "/team/members", { name: "Nora", email })).status).toBe(400);
      expect((await asOwner("POST", "/team/profile", { id: dana, email })).status).toBe(400);
      expect((await b.api("POST", "/team/profile", { email })).status).toBe(400);
      expect((await sync("POST", "/Users", { userName: "nora", emails: [{ value: email }], active: true })).status).toBe(400);
      expect((await sync("POST", "/Users", { userName: email, active: true })).status).toBe(400);
    }
    // What a browser or a list leaves at the end goes, and the rest is the taken one.
    for (const c of [" ", "\n", "\u00a0", "\ufeff"]) expect((await asOwner("POST", "/team/members", { name: "Nora", email: `boss@example.com${c}` })).status).toBe(409);
    expect(await all()).toEqual(before);
    expect((await asOwner("POST", "/team/profile", { id: dana, email: "jörg@bücher.example" })).status).toBe(200);
  });
});

describe("Google domains with letters like ü", () => {
  it("are one domain, however the owner types it and Google says it", async () => {
    await link(dana, "google", GMAIL.sub);
    for (const [typed, said] of [["Bücher.example", "xn--bcher-kva.example"], ["xn--bcher-kva.example", "bücher.example"], ["bu\u0308cher.example", "BÜCHER.example"]]) {
      expect((await asOwner("PATCH", "/sign-in/rules", { google_domains: [typed] })).status).toBe(200);
      expect((await asOwner("GET", "/sign-in/methods")).body.rules.google_domains).toEqual(["xn--bcher-kva.example"]);
      hd = { [GMAIL.sub]: said };
      expect((await signIn("google")).status).toBe(302);
      hd = { [GMAIL.sub]: "bucher.example" };
      expect((await signIn("google")).status).toBe(403);
    }
  });

  it("are no way to write something else", async () => {
    for (const wrong of ["ü@corp.test", "corp.test/ü", "ü:1@corp.test", "corp.test?ü", "corp.test#ü", "corp.test\\ü", "ü", "１.２.３.４"]) {
      expect(await asOwner("PATCH", "/sign-in/rules", { google_domains: [wrong] })).toMatchObject({ status: 400, body: { code: "bad_domains" } });
    }
  });
});
