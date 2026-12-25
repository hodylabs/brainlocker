/** Sign-in codes by email end to end: the real Worker, the real OAuth library, a real SQLite, and a stand-in for the mail service. */
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
vi.mock("agents/mcp", async () => {
  const dir = resolve(import.meta.dirname, "../../node_modules/agents/dist");
  const file = readdirSync(dir).find((f) => f.startsWith("handler-stateless-") && f.endsWith(".js"));
  if (!file) throw new Error("agents/dist/handler-stateless-*.js not found");
  const real = await import(/* @vite-ignore */ resolve(dir, file));
  const make = real.createStatelessMcpHandler ?? real.t;
  return { createLegacyMcpHandler: (server: unknown, opts?: unknown) => make(() => server, opts) };
});
import { mayDecide } from "../../src/approvals/requests";
import { textAtSql } from "../../src/memory/entry-columns";
import { writeOverrides } from "../../src/config";
import { newCode } from "../../src/email-codes/codes";
import { refuseByCode, WRITES_WITH_A_CODE } from "../../src/email-codes/limits";
import worker from "../../src/index";
import type { Identity } from "../../src/lib/identity";
import { createSession } from "../../src/lib/session";
import { createMember, rotateMemberToken, setMemberSuspended } from "../../src/lib/team-admin";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { mayReview } from "../../src/skills/service";
import { makeIdentity } from "../helpers/make-identity";
import { makeMemoryKV } from "../helpers/make-env";
import { scanAllRoutes } from "../helpers/route-scan";
import { makeNotifyWorld, type NotifyWorld, type Person } from "../helpers/notify-env";

const ORIGIN = "https://brain.example";
const TOOL_REDIRECT = "https://tool.example/callback";
const VERIFIER = "v".repeat(64);
let w: NotifyWorld;
let owner: string;
let pending: Promise<unknown>[];
let mails: { to: string[]; subject: string; text: string; html: string }[];
let mailWorks: boolean;
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const settled = async () => { while (pending.length) await Promise.all(pending.splice(0)); };

beforeEach(async () => {
  [pending, mails, mailWorks] = [[], [], true];
  resetSettingsKeyCache();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  w = await makeNotifyWorld({ RESEND_API_KEY: "re_test", OAUTH_KV: kv } as any);
  owner = w.roots.ownerUserId;
  vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
    mails.push(JSON.parse(init.body as string));
    return mailWorks ? Response.json({ id: "x" }) : Response.json({ name: "invalid_api_key" }, { status: 401 });
  }));
  await writeOverrides(w.env, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(async () => { await settled(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.sqlite.close(); });

const later = (ms: number) => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + ms); };
const confirmed = (id: string) => w.run(`UPDATE users SET email_confirmed = lower(email), email_confirmed_at = 5 WHERE id = ?`, id);
const stamp = async (id: string) => (await w.rows(`SELECT email_confirmed AS address, email_confirmed_at AS at FROM users WHERE id = ?`, id))[0];
const codeIn = (mail = mails.at(-1)) => /^(\d{8})\n/.exec(mail!.text)![1];
const otherThan = (code: string) => String((Number(code) + 1) % 100_000_000).padStart(8, "0");

class Browser {
  cookies = new Map<string, string>();
  constructor(readonly ip = "203.0.113.7") {}
  async go(method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) {
    const all = new Headers({ "CF-Connecting-IP": this.ip, ...headers });
    if (this.cookies.size) all.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: all, body, redirect: "manual" }), w.env, ctx);
    for (const line of res.headers.getSetCookie()) {
      expect(line).toMatch(/^__Host-[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
      const pair = line.split("; ")[0], at = pair.indexOf("=");
      if (line.endsWith("Max-Age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    const text = await res.text();
    await settled();
    return { status: res.status, text, headers: res.headers };
  }
  ask = (email: string, query = "") => this.go("POST", `/sign-in/code${query}`, new URLSearchParams({ email }));
  use = (code: string, query = "") => this.go("POST", `/sign-in/code/check${query}`, new URLSearchParams({ code }));
  async api(method: string, path: string, body?: unknown, token?: string) {
    const r = await this.go(method, path, body === undefined ? undefined : JSON.stringify(body), { Origin: ORIGIN, "X-SB-Session": "1", "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) });
    return { status: r.status, body: r.text ? (() => { try { return JSON.parse(r.text); } catch { return r.text; } })() : null };
  }
  me = async () => { const r = await this.api("GET", "/team/me"); return r.status === 200 ? r.body.profile.userId : r.status; };
}
const requireSso = () => w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on");
const api = (token: string, method: string, path: string, body?: unknown) => new Browser().api(method, path, body, token);
const turn = async (on: boolean, admins = false) => expect((await api("test-token", "PUT", "/sign-in/codes", { on, admins })).status).toBe(200);
/** On, with Dana's address confirmed. */
async function ready(...more: string[]) {
  await turn(true, more.length > 0);
  for (const id of [w.dana.userId, ...more]) await confirmed(id);
}
async function signedIn(who: Person = w.dana, email = "dana@example.com") {
  const b = new Browser();
  await b.ask(email);
  expect((await b.use(codeIn())).status).toBe(302);
  expect(await b.me()).toBe(who.userId);
  return b;
}
/** A browser signed in with a passkey, as far as the Worker can tell. */
async function byPasskey(id: string) {
  await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'brain.example', 'k', 0, 'Key', 1)`, `pk-${id}`, id);
  const b = new Browser();
  const cookie = (await createSession(w.env, id, "passkey", `pk-${id}`))!.cookie.split("; ")[0];
  b.cookies.set(cookie.slice(0, cookie.indexOf("=")), cookie.slice(cookie.indexOf("=") + 1));
  expect(await b.me()).toBe(id);
  return b;
}

describe("the owner's switch", () => {
  it("is off to begin with, and then nothing is asked, sent or said", async () => {
    await confirmed(w.dana.userId);
    const b = new Browser();
    for (const r of [await b.go("GET", "/sign-in/code"), await b.ask("dana@example.com"), await b.use("12345678")]) expect(r.status).toBe(404);
    expect((await b.go("GET", "/sign-in/options")).text).not.toContain("emailCodes");
    expect([mails, await w.rows(`SELECT 1 FROM sign_in_attempts`)]).toEqual([[], []]);
    expect((await api(w.dana.token, "GET", "/sign-in/codes")).body).toEqual({ ok: true, on: false });
  });
  it("is the owner's alone, needs working mail settings, and is in the activity log", async () => {
    for (const p of [w.ada, w.dana]) expect((await api(p.token, "PUT", "/sign-in/codes", { on: true, admins: true })).status).toBe(404);
    expect((await api("test-token", "PUT", "/sign-in/codes", { on: "yes" })).status).toBe(400);
    await writeOverrides(w.env, { EMAIL_PROVIDER: "off" });
    expect(await api("test-token", "PUT", "/sign-in/codes", { on: true, admins: false })).toMatchObject({ status: 409, body: { code: "email_not_ready" } });
    await writeOverrides(w.env, { EMAIL_PROVIDER: "resend" });
    w.env = { ...w.env, RESEND_API_KEY: "" } as any;
    expect((await api("test-token", "PUT", "/sign-in/codes", { on: true, admins: false })).status).toBe(409);
    w.env = { ...w.env, RESEND_API_KEY: "re_test" } as any;
    await turn(true);
    await turn(true);
    await turn(true, true);
    await turn(false);
    expect(await w.rows(`SELECT event, payload, actor_id FROM admin_events WHERE event LIKE 'email_codes%' ORDER BY rowid`)).toEqual([
      { event: "email_codes_on", payload: `{"admins":false}`, actor_id: owner }, { event: "email_codes_on", payload: `{"admins":true}`, actor_id: owner },
      { event: "email_codes_off", payload: `{"admins":false}`, actor_id: owner },
    ]);
    expect((await api(w.ada.token, "GET", "/sign-in/codes")).body.settings).toMatchObject({ can_change: false, mail_ready: true });
    expect((await api(w.dana.token, "GET", "/sign-in/codes")).body.settings).toBeUndefined();
  });
  it("ends what codes opened, and turning it on again does not bring the session back", async () => {
    await ready(w.ada.userId);
    const [dana, ada] = [await signedIn(), await signedIn(w.ada, "ada@example.com")];
    await turn(true, false);
    expect([await dana.me(), await ada.me()]).toEqual([w.dana.userId, 401]);
    await turn(true, true);
    expect(await ada.me()).toBe(401);
    await turn(false);
    expect(await dana.me()).toBe(401);
    await turn(true);
    expect(await dana.me()).toBe(401);
  });
  it("without mail the page says what to do, before it looks at any address, and other sessions go on", async () => {
    await ready();
    const passkey = await byPasskey(w.dana.userId);
    await writeOverrides(w.env, { EMAIL_PROVIDER: "off" });
    const b = new Browser();
    for (const r of [await b.go("GET", "/sign-in/code"), await b.ask("dana@example.com"), await b.ask("nobody@example.com")]) {
      expect(r.status).toBe(503);
      expect(r.text).toContain("Sign in another way");
    }
    expect([mails, await passkey.me(), (await b.go("GET", "/sign-in/options")).text.includes("emailCodes")]).toEqual([[], w.dana.userId, false]);
  });
});

describe("signing in with a code", () => {
  it("works once, in the browser that asked, with a new session, and the mail has no link", async () => {
    await ready();
    const [b, thief] = [new Browser(), new Browser()];
    expect((await b.go("GET", "/sign-in/options")).text).toMatch(/"emailCodes": ?true/);
    expect((await b.ask(" DANA@example.com ")).status).toBe(200);
    expect(mails.map((m) => m.to)).toEqual([["dana@example.com"]]);
    expect(JSON.stringify(mails)).not.toMatch(/https?:|href|Dana/);
    const code = codeIn();
    expect((await thief.use(code)).status).toBe(401);
    expect(await thief.me()).toBe(401);
    const asked = b.cookies.get("__Host-sb_code")!;
    const r = await b.use(`${code.slice(0, 4)} ${code.slice(4)}`);
    expect([r.status, r.headers.get("location"), await b.me()]).toEqual([302, "/#signed-in", w.dana.userId]);
    const again = new Browser();
    again.cookies.set("__Host-sb_code", asked);
    expect((await again.use(code)).status).toBe(401);
    expect(await w.rows(`SELECT method FROM sessions`)).toEqual([{ method: "email" }]);
  });
  it("one code, sent many times at once, opens one session", async () => {
    await ready();
    const b = new Browser();
    await b.ask("dana@example.com");
    const cookie = b.cookies.get("__Host-sb_code")!;
    const all = await Promise.all(Array.from({ length: 5 }, () => { const x = new Browser(); x.cookies.set("__Host-sb_code", cookie); return x.use(codeIn()); }));
    expect(all.filter((r) => r.status === 302)).toHaveLength(1);
  });
  it("keeps no code, no address and no secret of the browser in the database", async () => {
    await ready();
    const b = new Browser();
    await b.ask("dana@example.com");
    const kept = JSON.stringify(await w.rows(`SELECT * FROM sign_in_attempts`));
    for (const secret of [codeIn(), "dana@", "203.0.113", b.cookies.get("__Host-sb_code")!]) expect(kept).not.toContain(secret);
  });
  it("gives five tries, also at once, and then not even the right code works", async () => {
    await ready();
    const b = new Browser();
    await b.ask("dana@example.com");
    const [code, cookie] = [codeIn(), b.cookies.get("__Host-sb_code")!];
    expect((await Promise.all(Array.from({ length: 5 }, () => b.use(otherThan(code))))).every((r) => r.status === 401)).toBe(true);
    // The browser is told to forget it. One that does not gets no further.
    const kept = new Browser();
    kept.cookies.set("__Host-sb_code", cookie);
    expect((await kept.use(code)).status).toBe(401);
    expect((await w.rows(`SELECT 1 FROM sessions`))).toEqual([]);
  });
  it("is over after ten minutes, and when a newer one is asked for", async () => {
    await ready();
    const b = new Browser();
    await b.ask("dana@example.com");
    const first = codeIn();
    await b.ask("dana@example.com");
    expect((await b.use(first)).status).toBe(401);
    later(10 * 60_000 + 1);
    expect((await b.use(codeIn())).status).toBe(401);
    expect(await b.me()).toBe(401);
  });
  it("another site cannot make this browser ask or sign in", async () => {
    await ready();
    const r = await new Browser().go("POST", "/sign-in/code", new URLSearchParams({ email: "dana@example.com" }), { "Sec-Fetch-Site": "cross-site" });
    expect([r.status, mails]).toEqual([403, []]);
  });
  it("speaks Italian when asked", async () => {
    await ready();
    const r = await new Browser().ask("dana@example.com", "?lang=it");
    expect(r.text).toContain('<html lang="it">');
    expect(mails[0].subject).toContain("Il tuo codice");
  });
});

describe("whether an address is known", () => {
  it("cannot be read from the answer, the cookie, the number of statements, or the tries", async () => {
    await ready();
    const run = async (email: string, ip: string) => {
      const b = new Browser(ip);
      let statements = 0;
      const prepare = w.env.DB.prepare.bind(w.env.DB);
      // What runs after the answer is not in its time.
      const spy = vi.spyOn(w.env.DB, "prepare").mockImplementation((s: string) => { statements++; return prepare(s); });
      const res = await worker.fetch(new Request(`${ORIGIN}/sign-in/code`, { method: "POST", headers: { "CF-Connecting-IP": ip }, body: new URLSearchParams({ email }) }), w.env, { waitUntil() {}, passThroughOnException() {} } as any);
      spy.mockRestore();
      const cookie = res.headers.getSetCookie()[0].split("; ");
      b.cookies.set("__Host-sb_code", cookie[0].split("=")[1]);
      const tries = [];
      for (let i = 0; i < 6; i++) { const r = await b.use("00000000"); tries.push([r.status, r.text]); }
      return { status: res.status, text: await res.text(), attributes: cookie.slice(1), length: cookie[0].length, tries, statements };
    };
    await run("warm@example.com", "198.51.100.9");
    const [known, unknown, unconfirmed] = [await run("dana@example.com", "198.51.100.1"), await run("nobody@example.com", "198.51.100.2"), await run("ada@example.com", "198.51.100.3")];
    // The send itself starts after the answer is made; its statements are the only difference.
    const { statements: a, ...one } = known, { statements: b, ...two } = unknown, { statements: c, ...three } = unconfirmed;
    expect(two).toEqual(one);
    expect(three).toEqual(one);
    expect(b).toBe(c);
    expect(a).toBeGreaterThanOrEqual(b);
  });
});

describe("who can use one", () => {
  const sentTo = async (email: string, ip = "198.51.100.77") => { const before = mails.length; await new Browser(ip).ask(email); return mails.length > before; };
  it("nobody whose address is not confirmed, whoever wrote it there", async () => {
    await turn(true, true);
    expect(await sentTo("dana@example.com")).toBe(false);
    await confirmed(w.dana.userId);
    expect(await sentTo("dana@example.com")).toBe(true);
    // An admin points the account at a mailbox of their own.
    expect((await api(w.ada.token, "POST", "/team/profile", { id: w.dana.userId, email: "thief@example.com" })).status).toBe(200);
    mails = [];
    for (const [i, address] of ["thief@example.com", "dana@example.com"].entries()) expect(await sentTo(address, `198.51.100.${i}`)).toBe(false);
  });
  it("never the owner, and admins only with the second switch", async () => {
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, owner);
    for (const id of [owner, w.ada.userId]) await confirmed(id);
    await turn(true);
    expect([await sentTo("owner@example.com", "198.51.100.1"), await sentTo("ada@example.com", "198.51.100.2")]).toEqual([false, false]);
    await turn(true, true);
    expect([await sentTo("owner@example.com", "198.51.100.3"), await sentTo("ada@example.com", "198.51.100.4")]).toEqual([false, true]);
    expect(await createSession(w.env, owner, "email", 5)).toBeNull();
  });
  it("nobody suspended or removed, and what is open ends with it", async () => {
    await ready();
    const b = await signedIn();
    await setMemberSuspended(w.env, owner, w.dana.userId, true);
    expect([await b.me() === w.dana.userId, await sentTo("dana@example.com")]).toEqual([false, false]);
    await setMemberSuspended(w.env, owner, w.dana.userId, false);
    // Back, but the address has to be confirmed again.
    expect([await b.me() === w.dana.userId, await sentTo("dana@example.com", "198.51.100.5")]).toEqual([false, false]);
  });
  it("no child in a family, also while still asked", async () => {
    await ready();
    const b = await signedIn();
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0) ON CONFLICT(name) DO UPDATE SET value = 'family'`);
    await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', ?, 1, NULL)`, w.dana.userId, owner);
    expect([await b.me(), await sentTo("dana@example.com")]).toEqual([401, false]);
  });
  it("a change of the address, or a reset token, ends the session and a code on its way", async () => {
    await ready();
    const [open, waiting] = [await signedIn(), new Browser("198.51.100.8")];
    await waiting.ask("dana@example.com");
    const code = codeIn();
    await rotateMemberToken(w.env, w.dana.userId, owner);
    expect([(await waiting.use(code)).status, await open.me()]).toEqual([401, 401]);
    // Even a statement that forgets to end the confirmation changes nothing about that.
    await confirmed(w.dana.userId);
    const again = await signedIn();
    await w.run(`UPDATE users SET email = 'new@example.com' WHERE id = ?`, w.dana.userId);
    expect(await again.me()).toBe(401);
  });
  it("not while single sign-on is required", async () => {
    await ready();
    const b = await signedIn();
    await requireSso();
    expect([(await b.ask("dana@example.com")).status, await b.me()]).toEqual([503, 401]);
  });
  it("not from a network that is not allowed", async () => {
    await ready();
    expect((await new Browser("203.0.113.7").api("PUT", "/networks", { on: true, networks: [{ range: "203.0.113.0/24", note: "" }] }, "test-token")).status).toBe(200);
    const [outside, inside] = [new Browser("198.51.100.1"), new Browser("203.0.113.9")];
    for (const r of [await outside.go("GET", "/sign-in/code"), await outside.ask("dana@example.com"), await outside.use("12345678")]) expect(r.status).toBe(403);
    expect(mails).toEqual([]);
    expect((await inside.ask("dana@example.com")).status).toBe(200);
  });
});

describe("limits, kept in the database", () => {
  /** What everybody together asked for: in this hour, which has a minute left, and in this day, which has two hours left. */
  const together = (n: number, d: number) => w.run(`INSERT INTO sign_in_attempts (state_hash, payload, expires_at) VALUES ('codes.all', json_object('n', ?, 'h', ?, 'd', ?), ?)`, n, Date.now() + 60_000, d, Date.now() + 2 * 3_600_000);
  it("a client gets ten in a quarter of an hour, whatever the addresses, and an IPv6 network counts as one", async () => {
    await ready();
    for (let i = 0; i < 10; i++) expect((await new Browser(`2001:db8:1:2::${i + 1}`).ask(`x${i}@example.com`)).status).toBe(200);
    expect((await new Browser("2001:db8:1:2:ffff::1").ask("dana@example.com")).status).toBe(429);
    expect(mails).toEqual([]);
    expect((await new Browser("2001:db8:1:3::1").ask("dana@example.com")).status).toBe(200);
    later(15 * 60_000 + 1);
    expect((await new Browser("2001:db8:1:2::1").ask("dana@example.com")).status).toBe(200);
    expect(mails).toHaveLength(2);
  });
  it("one client cannot use up an address, a mailbox gets six an hour, and the answer never says so", async () => {
    await ready();
    const answers = new Set<string>();
    const ask = async (ip: string) => { const r = await new Browser(ip).ask("dana@example.com"); answers.add(`${r.status} ${r.text}`); };
    for (let i = 0; i < 8; i++) await ask("198.51.100.1");
    expect(mails).toHaveLength(3);
    for (let i = 2; i < 9; i++) await ask(`198.51.100.${i}`);
    expect([mails.length, answers.size]).toEqual([6, 1]);
    later(60 * 60_000 + 1);
    await ask("198.51.100.20");
    expect(mails).toHaveLength(7);
  });
  it("full counters end neither a code already sent nor another way in", async () => {
    await ready();
    const passkey = await byPasskey(w.dana.userId);
    const b = new Browser("198.51.100.50");
    await b.ask("dana@example.com");
    const code = codeIn();
    for (let i = 1; i < 12; i++) await new Browser(`198.51.100.${i}`).ask("dana@example.com");
    expect([(await b.use(code)).status, await passkey.me()]).toEqual([302, w.dana.userId]);
  });
  it("everybody together gets a hundred an hour", async () => {
    await ready();
    await together(100, 100);
    expect((await new Browser().ask("dana@example.com")).status).toBe(429);
    expect(mails).toEqual([]);
  });
  it("and after that a request from a new client leaves no row, until the hour is over", async () => {
    await ready();
    await together(100, 100);
    for (let i = 1; i < 6; i++) expect((await new Browser(`2001:db8:1:${i}::1`).ask("dana@example.com")).status).toBe(429);
    expect(await w.rows(`SELECT state_hash FROM sign_in_attempts`)).toEqual([{ state_hash: "codes.all" }]);
    later(60_001);
    expect((await new Browser("2001:db8:1:1::1").ask("dana@example.com")).status).toBe(200);
    expect(mails).toHaveLength(1);
  });
  it("a mailbox gets twenty a day, and then the answer and the statements are those of an unknown address", async () => {
    await ready();
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    const answers = new Set<string>();
    const ask = async (ip: string, email = "dana@example.com") => {
      const spy = vi.spyOn(w.env.DB, "prepare"), before = spy.mock.calls.length;
      const r = await new Browser(ip).ask(email);
      const statements = spy.mock.calls.length - before;
      spy.mockRestore();
      answers.add(`${r.status} ${r.text}`);
      return statements;
    };
    for (let hour = 0; hour < 5; hour++) {
      vi.setSystemTime(start + hour * 3_600_001);
      for (let i = 0; i < 8; i++) await ask(`198.51.100.${i}`);
      expect(mails).toHaveLength(Math.min(20, (hour + 1) * 6));
    }
    expect(await ask("198.51.100.30")).toBe(await ask("198.51.100.31", "nobody@example.com"));
    expect([mails.length, answers.size]).toEqual([20, 1]);
    vi.setSystemTime(start + 24 * 3_600_000 + 1);
    await ask("198.51.100.30");
    expect(mails).toHaveLength(21);
  });
  it("everybody together gets a thousand a day, the page does not say which limit it was, and no row is written after it", async () => {
    await ready();
    await together(5, 999);
    expect((await new Browser("198.51.100.1").ask("dana@example.com")).status).toBe(200);
    later(60_001);
    const rows = async () => (await w.rows(`SELECT state_hash FROM sign_in_attempts`)).length, before = await rows();
    const pages = new Set<string>();
    for (const [ip, email, lang] of [["198.51.100.2", "dana@example.com", "en"], ["198.51.100.3", "nobody@example.com", "en"]]) {
      const r = await new Browser(ip).ask(email, `?lang=${lang}`);
      expect(r.status).toBe(429);
      pages.add(r.text);
    }
    expect([mails.length, await rows(), pages.size]).toEqual([1, before, 1]);
    expect([...pages][0]).toContain("Too many codes were asked for. Try again later, or sign in another way.");
    expect((await new Browser("198.51.100.4").ask("dana@example.com", "?lang=it")).text).toContain("Riprova più tardi");
    later(2 * 3_600_000);
    expect((await new Browser("198.51.100.2").ask("dana@example.com")).status).toBe(200);
  });
  it("wrong codes count as failed sign-ins for the owner's warning", async () => {
    await ready();
    expect((await api("test-token", "PATCH", "/warnings", { on: true, kinds: ["failed_sign_ins"] })).status).toBe(200);
    const b = new Browser();
    await b.ask("dana@example.com");
    await b.use(otherThan(codeIn()));
    expect(await w.rows(`SELECT kind, person_id, count FROM warning_signs`)).toEqual([{ kind: "failed_sign_ins", person_id: "", count: 1 }]);
  });
});

describe("confirming one's own address", () => {
  it("takes a code from that mailbox, in the session that asked, and is in the log without the address", async () => {
    await turn(true);
    const b = await byPasskey(w.dana.userId);
    expect((await b.api("GET", "/sign-in/codes")).body.mine).toEqual({ address: "dana@example.com", confirmed: false, can: true, owner: false, signed_in: true });
    expect((await b.api("POST", "/sign-in/codes/address", {})).status).toBe(200);
    expect(mails.map((m) => m.to)).toEqual([["dana@example.com"]]);
    const code = codeIn();
    expect((await b.api("POST", "/sign-in/codes/confirm", { code: otherThan(code) })).body.code).toBe("wrong_code");
    expect((await b.api("POST", "/sign-in/codes/confirm", { code })).status).toBe(200);
    expect(await stamp(w.dana.userId)).toMatchObject({ address: "dana@example.com" });
    expect(await w.rows(`SELECT payload FROM admin_events WHERE event = 'address_confirmed'`)).not.toEqual(expect.arrayContaining([expect.objectContaining({ payload: expect.stringContaining("dana") })]));
    expect(await w.rows(`SELECT actor_id FROM admin_events WHERE event = 'address_confirmed'`)).toEqual([{ actor_id: w.dana.userId }]);
    expect((await b.api("POST", "/sign-in/codes/address", {})).body.code).toBe("already_confirmed");
    await signedIn();
  });
  it("a check still under way does not use up the newer code that was asked for meanwhile", async () => {
    await turn(true);
    const b = await byPasskey(w.dana.userId);
    await b.api("POST", "/sign-in/codes/address", {});
    const first = codeIn(), verify = crypto.subtle.verify.bind(crypto.subtle);
    const held = vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args: Parameters<typeof verify>) => {
      expect((await b.api("POST", "/sign-in/codes/address", {})).status).toBe(200);
      return verify(...args);
    });
    expect((await b.api("POST", "/sign-in/codes/confirm", { code: first })).body.code).toBe("code_over");
    expect(held).toHaveBeenCalled();
    expect((await stamp(w.dana.userId)).address).toBe("");
    expect(codeIn()).not.toBe(first);
    expect((await b.api("POST", "/sign-in/codes/confirm", { code: codeIn() })).status).toBe(200);
    expect((await b.api("POST", "/sign-in/codes/confirm", { code: codeIn() })).body.code).toBe("code_over");
  });
  it("a code for it does not sign in, nor the other way round", async () => {
    await ready();
    await w.run(`UPDATE users SET email_confirmed = '' WHERE id = ?`, w.dana.userId);
    const b = await byPasskey(w.dana.userId);
    await b.api("POST", "/sign-in/codes/address", {});
    const code = codeIn();
    const other = new Browser();
    await other.ask("dana@example.com");
    expect((await other.use(code)).status).toBe(401);
  });
  it("not with a token, nor for an address changed meanwhile, one two people have, or the owner", async () => {
    await turn(true, true);
    expect((await api(w.dana.token, "POST", "/sign-in/codes/address", {})).status).toBe(403);
    const b = await byPasskey(w.dana.userId);
    await b.api("POST", "/sign-in/codes/address", {});
    await w.run(`UPDATE users SET email = 'other@example.com' WHERE id = ?`, w.dana.userId);
    expect((await b.api("POST", "/sign-in/codes/confirm", { code: codeIn() })).status).toBe(410);
    await w.run(`UPDATE users SET email = 'ADA@example.com' WHERE id = ?`, w.dana.userId);
    expect((await b.api("POST", "/sign-in/codes/address", {})).body.code).toBe("not_for_you");
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, owner);
    expect((await (await byPasskey(owner)).api("POST", "/sign-in/codes/address", {})).body.code).toBe("not_for_you");
    expect(mails).toHaveLength(1);
  });
  it("five an hour for one person, and a failed send is said", async () => {
    await turn(true);
    const b = await byPasskey(w.dana.userId);
    mailWorks = false;
    expect((await b.api("POST", "/sign-in/codes/address", {})).status).toBe(503);
    expect((await api("test-token", "GET", "/sign-in/codes")).body.settings.failed_at).toBeGreaterThan(0);
    mailWorks = true;
    for (let i = 0; i < 4; i++) expect((await b.api("POST", "/sign-in/codes/address", {})).status).toBe(200);
    expect((await api("test-token", "GET", "/sign-in/codes")).body.settings.failed_at).toBeNull();
    expect((await b.api("POST", "/sign-in/codes/address", {})).status).toBe(429);
  });
});

/**
 * Every write route says whether a session from an emailed code may use it: it is on WRITES_WITH_A_CODE, or refused here, or no session
 * opens it. A new route is on none of them and fails, until somebody decides. Refused is what the Worker does with it anyway.
 */
const REFUSED: Record<string, string[]> = {
  "makes access that outlasts the session, or changes how somebody signs in": [
    "POST /sign-in/passkey/new", "POST /sign-in/passkey/save", "POST /sign-in/passkey/rename", "POST /sign-in/passkey/remove", "POST /script-keys", "POST /export-tokens", "POST /export-tokens/revoke",
    "POST /sign-in/codes/address", "POST /sign-in/codes/confirm", "POST /team/profile", "POST /sign-in/link", "POST /sign-in/google/link", "POST /sign-in/remove-one", "POST /sign-in/disconnect-token-tools", "POST /oauth/revoke-all"],
  "gives access to others, or takes it": [
    "POST /team/members", "POST /team/members/token", "POST /team/members/invite", "POST /team/members/remove", "POST /team/members/erase", "POST /team/members/role", "POST /team/members/suspend", "POST /team/members/let-in", "POST /team/members/unlink",
    "POST /team/members/default-share", "POST /team/members/default-team", "POST /team/workspaces", "POST /team/workspaces/members", "POST /team/workspaces/members/remove", "POST /team/workspaces/members/role",
    "POST /team/workspaces/mode", "POST /team/workspaces/rename", "POST /team/lockers/join", "POST /lockers/switch", "POST /settings/scim", "DELETE /settings/scim", "POST /settings/scim/groups/confirm", "PUT /settings/scim/groups/:id", "DELETE /settings/scim/groups/:id/link",
    "POST /leavers/settings", "POST /leavers/share", "POST /leavers/continue", "POST /leavers/undo", "POST /leavers/finish", "POST /leavers/return", "POST /moves", "POST /moves/continue", "POST /moves/undo", "POST /moves/finish"],
  "sends data out, also after the session": [
    "POST /team/webhooks", "DELETE /team/webhooks", "POST /team/webhooks/test", "POST /siem/streams", "PATCH /siem/streams/:id", "DELETE /siem/streams/:id", "POST /siem/streams/:id/test", "PUT /backup-storage", "DELETE /backup-storage",
    "POST /backup-storage/test", "POST /backup-storage/run", "POST /push/subscribe", "POST /push/run", "POST /push/test", "POST /integrations/:provider/connect", "POST /integrations/:provider/sync", "POST /integrations/:provider/disconnect",
    "POST /integrations/:provider/layer", "POST /integrations/:provider/move", "POST /settings/email/test", "POST /notifications/email/test", "POST /settings/sso/test", "POST /error-reports/test"],
  "changes rules or settings for everybody": [
    "PATCH /config", "DELETE /config/*", "PUT /settings/secrets/*", "DELETE /settings/secrets/*", "POST /settings/secrets/reset-key", "PUT /license", "PUT /networks", "PUT /app-rules", "PATCH /warnings", "PUT /sign-in/codes", "PATCH /sign-in/rules", "POST /holds", "POST /holds/:id/end",
    "POST /retention", "POST /automatic-updates/switch", "POST /automatic-updates/copy", "POST /vectorize-pending", "POST /classify-pending", "POST /insights/accrue", "POST /migration/reembed", "POST /migration/reset"],
  "decides for others, or for a family": [
    "POST /approvals/:id/approve", "POST /approvals/:id/reject", "POST /skills/:id/versions/:n/publish", "POST /skills/:id/versions/:n/approve", "POST /skills/:id/versions/:n/refuse", "POST /skills/:id/archive", "POST /skills/:id/restore",
    "PUT /family/people/:id", "POST /family/me/answer", "POST /family/me/open", "PATCH /family/people/:id/notes/:item", "DELETE /family/people/:id/notes/:item", "DELETE /family/people/:id/apps/:item",
    "POST /family/people/:id/notes/:item/versions/:seq/restore", "POST /family/people/:id/trash/:item/restore"],
  "deletes for good": ["DELETE /projects/:slug", "DELETE /skills/:id/draft", "POST /team/delete", "POST /team/delete/continue", "POST /leavers/delete"],
};
/** These look at a code, a passkey, a form of their own or the account sync token, never at who is signed in. */
const NO_SESSION = ["POST /setup/start", "POST /setup/finish", "POST /sign-in/code", "POST /sign-in/code/check", "POST /sign-in/confirm", "POST /sign-in/passkey/start", "POST /sign-in/passkey/finish", "POST /sign-in/passkey/tool"];
/** One path in the source, several things to do. */
const ACTIONS: Record<string, string[]> = { "POST /approvals/:id/:action": ["approve", "reject", "withdraw", "dismiss"], "POST /integrations/:provider/:action": ["connect", "sync", "disconnect", "layer", "move"] };
const refused = Object.values(REFUSED).flat();
const ask = (route: string): [string, string] => { const [method, path] = route.split(" "); return [method, path.replace(/:\w+|\*/g, "x")]; };

describe("what a session from a code may change", () => {
  it("every write route says so, once", () => {
    const writes = [...new Set(scanAllRoutes().found)].filter((r) => !/^GET |\/scim\/v2\//.test(r)).flatMap((r) => ACTIONS[r]?.map((a) => r.replace(":action", a)) ?? [r]);
    expect(writes.length).toBeGreaterThan(150);
    expect([...WRITES_WITH_A_CODE, ...refused, ...NO_SESSION].sort()).toEqual(writes.sort());
  });
  it("the Worker refuses the rest, also to an admin, and a route nobody listed", async () => {
    await ready(w.ada.userId);
    const b = await signedIn(w.ada, "ada@example.com");
    const before = await w.rows(`SELECT id, name, email, role FROM users`);
    const wrong: unknown[] = [];
    for (const route of refused) {
      const r = await b.api(...ask(route), {});
      if (r.status !== 403 || r.body?.code !== "code_not_enough") wrong.push([route, r.status, r.body?.code]);
    }
    // Without single sign-on and Google set up those addresses do not exist. With them: ways-in-matrix.test.ts.
    expect(wrong).toEqual([["POST /sign-in/link", 404, undefined], ["POST /sign-in/google/link", 404, "google_off"]]);
    for (const [method, path] of [["POST", "/new-thing"], ["PUT", "/projects/x"], ["POST", "/capture/x"], ["POST", "/x/capture"], ["PATCH", "/projects/x/y"], ["DELETE", "/capture"]]) {
      expect(() => refuseByCode(new Request(ORIGIN + path, { method })), `${method} ${path}`).toThrow("You signed in with a code");
    }
    expect(await w.rows(`SELECT id, name, email, role FROM users`)).toEqual(before);
    expect(await w.rows(`SELECT 1 FROM team_webhooks`)).toEqual([]);
  });
  it("and lets a member do everything on the list", async () => {
    await ready();
    const b = await signedIn();
    for (const route of WRITES_WITH_A_CODE) {
      if (route === "POST /sign-in/out") continue;
      expect([route, (await b.api(...ask(route), {})).body?.code], route).not.toEqual([route, "code_not_enough"]);
    }
    expect((await b.api("GET", "/team/me")).body.profile.byCode).toBe(true);
    const note = await b.api("POST", "/capture", { content: "Buy oat milk on Friday" });
    expect(note.status).toBe(200);
    expect((await b.api("POST", "/append", { id: note.body.id, addition: "and bread" })).status).toBe(200);
    expect((await b.api("POST", "/projects", { name: "Garden", slug: "garden" })).body.ok).toBe(true);
    expect((await b.api("POST", "/sign-in/out", {})).status).toBe(200);
    expect(await b.me()).toBe(401);
  });
  it("a note goes to the trash and stays there", async () => {
    await ready();
    const b = await signedIn();
    const { id } = (await b.api("POST", "/capture", { content: "An old thing" })).body;
    expect((await b.api("POST", "/forget", { id })).status).toBe(200);
    const [item] = (await b.api("GET", "/trash")).body.items;
    expect(item).toMatchObject({ id, can_restore: true, can_delete_forever: false });
    expect(await b.api("POST", "/forget", { id, permanent: true, confirm: id, nonce: item.nonce })).toMatchObject({ status: 403, body: { code: "code_not_enough" } });
    expect((await b.api("POST", "/restore", { id, nonce: item.nonce })).status).toBe(200);
  });
  it("nor does one go for good that is too large for the trash", async () => {
    await ready();
    const b = await signedIn();
    const { id } = (await b.api("POST", "/capture", { content: "A long thing" })).body;
    await w.run(`UPDATE entries SET content = ? WHERE id = ?`, "x".repeat(1_900_000), id);
    expect((await b.api("POST", "/forget", { id })).status).toBe(403);
    expect(await w.rows(`SELECT 1 FROM entries WHERE id = ?`, id)).toHaveLength(1);
  });
  it("a skill waits, and the page is told what is missing", async () => {
    await ready();
    const b = await signedIn();
    const made = await b.api("POST", "/skills", { locker: { kind: "personal" }, name: "tidy-notes", description: "Use when notes are untidy", text: "Sort them.", action: "draft" });
    expect([made.status, made.body.may?.archive, made.body.current ?? null]).toEqual([200, false, null]);
    // For a shared locker it waits, also when they are the only one who may approve there. In My Locker it is theirs alone, as a note is.
    await w.run(`UPDATE memberships SET role = CASE WHEN user_id = ?1 THEN 'approver' ELSE 'member' END WHERE workspace_id = ?2`, w.dana.userId, w.roots.companyWorkspaceId);
    await w.run(`DELETE FROM memberships WHERE workspace_id = ?1 AND user_id <> ?2`, w.roots.companyWorkspaceId, w.dana.userId);
    const publish = async (kind: string) => (await b.api("POST", "/skills", { locker: { kind }, name: "tidy-more", description: "Use when notes are untidy", text: "Sort them.", action: "publish" })).body;
    expect((await publish("personal")).state).toBe("published");
    expect((await publish("company")).current ?? null).toBeNull();
    expect(await w.rows(`SELECT s.workspace_id AS ws FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.state = 'published'`)).toEqual([{ ws: w.dana.personalWorkspaceId }]);
    expect((await b.api("GET", "/script-keys")).body.can_change).toBe(false);
    expect((await b.api("GET", "/sign-in/passkey/list")).body.mayAdd).toBe(false);
  });
});

/** What a route on the list does with somebody else's: a note of theirs in the shared locker, or a thing that is only theirs. */
const ON_ANOTHERS: Record<string, (id: string) => object> = {
  "POST /append": (id) => ({ id, addition: "more" }), "POST /update": (id) => ({ id, content: "Other words" }), "POST /status": (id) => ({ id, status: "deprecated" }),
  "POST /share": (id) => ({ id, workspace: "personal" }), "POST /forget": (id) => ({ id }), "POST /undo": (id) => ({ id }),
  "POST /due/clear": (id) => ({ id }), "POST /due/snooze": (id) => ({ id, until: "2099-01-01" }), "POST /stale/keep": (id) => ({ id }), "POST /standing/stop": (id) => ({ id }),
  "POST /loops/resolve": (id) => ({ id, action: "done" }), "POST /patterns/resolve": (id) => ({ id, action: "dismiss" }), "POST /decisions/outcome": (id) => ({ id, result: "good" }),
  "POST /restore": (id) => ({ id }), "POST /script-keys/revoke": (id) => ({ id }),
  "POST /contradictions/answer": (pair) => ({ id: parseInt(pair), answer: "newer", version: pair.split(":")[1] }),
};
/** Nothing here is somebody's object: it makes something new, is about the person alone, or any member of the locker may do it. */
const NOT_ABOUT_ANOTHERS = [
  "POST /capture", "POST /import", "POST /chat", "POST /recall", "POST /link", "POST /unlink", "POST /projects", "PATCH /projects/:slug", "POST /skills", "POST /skills/import/preview", "POST /skills/:id/versions", "POST /skills/:id/off", "POST /skills/:id/copy",
  "POST /team/me/default-share", "POST /team/me/default-team", "POST /lockers/default", "POST /notifications/me", "POST /push/check", "POST /push/unsubscribe", "POST /sign-in/out", "POST /resurface/dismiss",
  // By the person's ID in the statement, whatever their role; the group undo goes through the same check as POST /undo.
  "POST /approvals/:id/withdraw", "POST /approvals/:id/dismiss", "PUT /skills/:id/versions/:n", "POST /skills/:id/versions/:n/withdraw", "POST /sign-in/apps/disconnect", "POST /undo/group",
];

/** Where being an admin counts, so where it must not with a code. */
const MORE_FOR_AN_ADMIN = [
  "POST /append", "POST /update", "POST /status", "POST /share", "POST /forget", "POST /due/clear", "POST /stale/keep", "POST /standing/stop", "POST /loops/resolve", "POST /restore", "POST /script-keys/revoke",
  "POST /contradictions/answer",
];

describe("whose things a session from a code may change", () => {
  let n = 0;
  async function anothers(route: string, bob: string): Promise<string> {
    const id = `theirs-${++n}`;
    if (route === "POST /script-keys/revoke") {
      await w.run(`INSERT INTO export_tokens (id, token_hash, name, scopes, locker, team_ids, created_by, created_at, expires_at) VALUES (?1, ?1, 'Key', 'read', 'all', '[]', ?2, 1, ?3)`, id, bob, Date.now() + 1e9);
      return id;
    }
    await w.run(`INSERT INTO entries (id, content, tags, source, created_at, workspace_id, actor_id, when_at) VALUES (?1, 'Their words', '["kind:task","standing:active"]', 'api', ?2, ?3, ?4, ?2)`, id, Date.now(), w.roots.companyWorkspaceId, bob);
    if (route === "POST /contradictions/answer") {
      await w.run(`INSERT INTO entries (id, content, tags, source, created_at, workspace_id, actor_id) VALUES (?1, 'Their newer words', '[]', 'api', ?2, ?3, ?4)`, `${id}-newer`, Date.now(), w.roots.companyWorkspaceId, bob);
      await w.run(`INSERT INTO note_clashes (id, older_id, newer_id, queued_at, checked_at, verdict) VALUES (?1, ?2, ?3, 1, ?4, 'clash')`, n, id, `${id}-newer`, Date.now() + 1000);
      const [at] = await w.rows(`SELECT ${textAtSql("o.")} || '-' || ${textAtSql("n.")} AS version FROM entries o, entries n WHERE o.id = ?1 AND n.id = ?1 || '-newer'`, id);
      return `${n}:${at.version}`;
    }
    if (route === "POST /restore") expect((await (await byPasskeyOnce(bob)).api("POST", "/forget", { id })).status).toBe(200);
    return id;
  }
  const browsers = new Map<string, Browser>();
  const byPasskeyOnce = async (id: string) => browsers.get(id) ?? (browsers.set(id, await byPasskey(id)), browsers.get(id)!);

  it("every route on the list is looked at here", () => {
    expect([...Object.keys(ON_ANOTHERS), ...NOT_ABOUT_ANOTHERS].sort()).toEqual([...WRITES_WITH_A_CODE].sort());
  });
  it("an admin's gets exactly what a member's gets, on every one, and a passkey still gets an admin's rights", async () => {
    browsers.clear();
    await ready(w.ada.userId);
    const bob = (await createMember(w.env, { name: "Bob", email: "bob@example.com" })).member.userId;
    const [admin, member, full] = [await signedIn(w.ada, "ada@example.com"), await signedIn(), await byPasskeyOnce(w.ada.userId)];
    const more: string[] = [];
    for (const [route, body] of Object.entries(ON_ANOTHERS)) {
      const did = async (b: Browser) => {
        const id = await anothers(route, bob);
        const { status, body: said } = await b.api(...ask(route), body(id));
        return { status, error: String(said?.error ?? "").replaceAll(id, "ID"), left: (await w.rows(`SELECT content, tags, workspace_id FROM entries WHERE id = ?`, id)).length, off: (await w.rows(`SELECT revoked_at IS NOT NULL AS off FROM export_tokens WHERE id = ?`, id))[0]?.off };
      };
      const [asAdmin, asMember, asFull] = [await did(admin), await did(member), await did(full)];
      expect([route, asAdmin]).toEqual([route, asMember]);
      if (JSON.stringify(asFull) !== JSON.stringify(asMember)) { more.push(route); expect([route, asAdmin.status >= 400]).toEqual([route, true]); }
      if (route === "POST /script-keys/revoke") expect([asAdmin.status, asAdmin.off, asFull.off]).toEqual([404, 0, 1]);
    }
    expect(more).toEqual(MORE_FOR_AN_ADMIN);
  });
  it("one's own key still ends, and an admin works as a member of the locker", async () => {
    await ready(w.ada.userId);
    const b = await signedIn(w.ada, "ada@example.com");
    const id = await anothers("POST /script-keys/revoke", w.ada.userId);
    expect((await b.api("POST", "/script-keys/revoke", { id })).status).toBe(200);
    expect((await w.rows(`SELECT revoked_at FROM export_tokens WHERE id = ?`, id))[0].revoked_at).toBeGreaterThan(0);
    expect((await b.api("GET", "/team/me")).body.profile.role).toBe("member");
    expect((await b.api("GET", "/team/members")).status).toBe(403);
    expect((await b.api("POST", "/capture", { content: "For everybody", workspace: "company" })).status).toBe(200);
  });
});

describe("what a session from a code is not enough for", () => {
  it("anything that makes a lasting way in, or confirming an address", async () => {
    await ready(w.ada.userId);
    const b = await signedIn(w.ada, "ada@example.com");
    for (const [path, body] of [
      ["/sign-in/passkey/new", {}], ["/sign-in/passkey/rename", { id: "x", name: "y" }], ["/sign-in/passkey/remove", { id: "x" }], ["/script-keys", { name: "x" }], ["/export-tokens", { label: "x" }],
      ["/team/members", { name: "x" }], ["/team/members/token", { id: w.ada.userId }], ["/team/members/invite", { id: w.dana.userId }], ["/sign-in/codes/address", {}], ["/sign-in/codes/confirm", { code: "1" }],
    ] as const) expect([path, await b.api("POST", path, body)]).toMatchObject([path, { status: 403, body: { code: "code_not_enough" } }]);
    expect((await w.rows(`SELECT 1 FROM users`)).length).toBe(3);
  });
  it("approving a note, reviewing a skill, or a parent's own controls, which a passkey is enough for", async () => {
    await ready(w.ada.userId);
    const as = (method: "email" | "passkey") => ({ ...makeIdentity(), auth: { via: "session", method } }) as Identity;
    expect([await mayDecide(w.env, as("passkey")), await mayReview(w.env, as("passkey"))]).toEqual([true, true]);
    expect([await mayDecide(w.env, as("email")), await mayReview(w.env, as("email"))]).toEqual([false, false]);
    // Also where the owner lets tokens approve.
    await w.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on");
    expect([await mayDecide(w.env, { ...as("email"), auth: { via: "token" } } as Identity), await mayDecide(w.env, as("email"))]).toEqual([true, false]);
    const [code, passkey] = [await signedIn(), await byPasskey(w.dana.userId)];
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0) ON CONFLICT(name) DO UPDATE SET value = 'family'`);
    await w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'parent', ?, 1, 1)`, w.dana.userId, owner);
    expect((await passkey.api("GET", "/family")).status).toBe(200);
    expect(await code.api("GET", "/family")).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
  });
  it("nor an unknown kind of session for anything", async () => {
    await ready();
    const b = await signedIn();
    await w.run(`UPDATE sessions SET method = 'other'`);
    expect(await b.me()).toBe(401);
  });
});

describe("connecting an AI app", () => {
  async function tool(client_name = "Tool") {
    const made = await worker.fetch(new Request(`${ORIGIN}/oauth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris: [TOOL_REDIRECT], client_name, token_endpoint_auth_method: "none" }) }), w.env, ctx);
    const { client_id } = (await made.json()) as any;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
    return { client_id, query: new URLSearchParams({ response_type: "code", client_id, redirect_uri: TOOL_REDIRECT, state: "s", scope: "read", code_challenge: Buffer.from(digest).toString("base64url"), code_challenge_method: "S256" }) };
  }
  const mcp = async (token: string) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }), w.env, ctx);
    await res.text();
    return res.status;
  };
  async function connected(before?: () => Promise<unknown>, email = "dana@example.com") {
    const { client_id, query } = await tool();
    const b = new Browser();
    const login = await b.go("GET", `/oauth/authorize?${query}`);
    expect(login.text).toContain("Sign in with a code by email");
    await b.ask(email, `?return=oauth&${query}`);
    const asked = await b.use(codeIn(), `?return=oauth&${query}`);
    expect(asked.text).toContain("tool.example");
    // Not signed in to the dashboard by it, and nothing is connected before they say so.
    expect(await b.me()).toBe(401);
    const secret = /name="confirm" value="([^"]+)"/.exec(asked.text)![1];
    await before?.();
    const done = await b.go("POST", "/sign-in/confirm", new URLSearchParams({ confirm: secret }));
    const code = new URL(done.headers.get("location") ?? "https://x.example/").searchParams.get("code");
    if (!code) return { status: done.status };
    const tokens = await worker.fetch(new Request(`${ORIGIN}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id, grant_type: "authorization_code", code, redirect_uri: TOOL_REDIRECT, code_verifier: VERIFIER }) }), w.env, ctx);
    return { status: done.status, access: ((await tokens.json()) as any).access_token as string };
  }
  it("the mail says what the code opens and nothing the app chose, and the code opens only that", async () => {
    await ready();
    const { query } = await tool("Dashboard\nCall https://evil.example <b>now</b>");
    const b = new Browser(), forTool = `?return=oauth&${query}`;
    await b.ask("dana@example.com", forTool);
    const said = mails[0];
    expect(said.text).toContain("is your code to connect an AI app to the Brain Locker at brain.example.\n");
    expect(said.text).toContain("Nobody from Brain Locker and none of your admins ever asks you for this code");
    expect(JSON.stringify(said)).not.toMatch(/evil|tool\.example|https?:|<b>/);
    expect((await b.use(codeIn())).status).toBe(401);
    expect(await b.me()).toBe(401);
    expect((await b.use(codeIn(), forTool)).status).toBe(200);
    const d = new Browser("198.51.100.2");
    await d.ask("dana@example.com");
    expect(mails[1].text).toContain("is your code to open the dashboard of the Brain Locker at brain.example.\n");
    expect((await d.use(codeIn(), forTool)).status).toBe(401);
    expect((await d.use(codeIn())).status).toBe(302);
    await new Browser("198.51.100.3").ask("dana@example.com", `${forTool}&lang=it`);
    expect(mails[2].text).toContain("per collegare un’app di IA al Brain Locker su brain.example");
  });
  it("asks first, works, and is listed as approved with a code", async () => {
    await ready();
    const { access } = await connected();
    expect(await mcp(access!)).toBe(200);
    const b = await byPasskey(w.dana.userId);
    expect((await b.api("GET", "/sign-in/apps")).body.apps).toMatchObject([{ approvedWith: "email" }]);
    expect(await w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'app_connected_by_code'`)).toMatchObject([{ actor_id: w.dana.userId }]);
  });
  const forget = async (token: string, id: string) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "forget", arguments: { id } } }) }), w.env, ctx);
    const text = await res.text();
    await settled();
    return text;
  };
  const note = (id: string, by: Person, locker: string, content = "Words") => w.run(`INSERT INTO entries (id, content, tags, source, created_at, workspace_id, actor_id) VALUES (?, ?, '[]', 'api', ?, ?, ?)`, id, content, Date.now(), locker, by.userId);
  const kept = async (id: string) => [(await w.rows(`SELECT 1 FROM entries WHERE id = ?`, id)).length, (await w.rows(`SELECT 1 FROM entries_trash WHERE id = ?`, id)).length];
  it("such an app moves notes to the trash and never deletes for good, which other apps still do", async () => {
    await ready();
    const { access } = await connected();
    for (const id of ["small", "big", "big-2"]) await note(id, w.dana, w.dana.personalWorkspaceId, id === "small" ? "Words" : "x".repeat(1_900_000));
    await forget(access!, "small");
    expect(await kept("small")).toEqual([0, 1]);
    expect(await forget(access!, "big")).toContain("too large for the trash");
    expect(await kept("big")).toEqual([1, 0]);
    await forget(w.dana.token, "big-2");
    expect(await kept("big-2")).toEqual([0, 0]);
  });
  it("an admin's such app changes only the admin's own, and nobody disconnects somebody else's", async () => {
    await ready(w.ada.userId);
    const { access } = await connected(undefined, "ada@example.com");
    for (const id of ["one", "two"]) await note(id, w.dana, w.roots.companyWorkspaceId);
    await note("hers", w.ada, w.roots.companyWorkspaceId);
    await forget(access!, "one");
    expect(await kept("one")).toEqual([1, 0]);
    await forget(access!, "hers");
    expect(await kept("hers")).toEqual([0, 1]);
    await forget(w.ada.token, "two");
    expect(await kept("two")).toEqual([0, 1]);
    const danas = await connected();
    const strong = await byPasskey(w.dana.userId);
    const [{ id }] = (await strong.api("GET", "/sign-in/apps")).body.apps;
    expect((await (await signedIn(w.ada, "ada@example.com")).api("POST", "/sign-in/apps/disconnect", { id })).status).toBe(404);
    expect(await mcp(danas.access!)).toBe(200);
  });
  it("ends with the switch, the address, or a required single sign-on", async () => {
    await ready();
    const { access } = await connected();
    await turn(false);
    expect(await mcp(access!)).toBe(401);
    await turn(true);
    expect(await mcp(access!)).toBe(200);
    // Confirmed anew is not the confirmation that approved it.
    await w.run(`UPDATE users SET email_confirmed_at = 6 WHERE id = ?`, w.dana.userId);
    expect(await mcp(access!)).toBe(401);
    await w.run(`UPDATE users SET email_confirmed_at = 5 WHERE id = ?`, w.dana.userId);
    await requireSso();
    expect(await mcp(access!)).not.toBe(200);
  });
  it("is refused when codes were turned off before the last click", async () => {
    await ready();
    expect((await connected(() => turn(false))).access).toBeUndefined();
  });
});

describe("the code", () => {
  it("is eight digits, and no digit is likelier: what would tilt it is drawn again", () => {
    const drawn = [4_294_967_295, 4_200_000_000, 7];
    expect(newCode(() => drawn.shift()!)).toBe("00000007");
    expect(newCode(() => 4_199_999_999)).toBe("99999999");
    expect(newCode()).toMatch(/^\d{8}$/);
  });
});
