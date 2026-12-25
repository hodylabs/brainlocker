/**
 * One rule for every change that can take a way to sign in away from the owner (ownerSurelyKeeps in src/lib/token-sign-in.ts): after a yes
 * they get in, and after a no they would have been left with nothing that is sure, but for the reasons in REASONS. Every state of an install
 * times every change times everybody who can ask. What really opens is written down here on its own, knowing what the Worker cannot see:
 * whether a provider still takes its secret, and what KV will say in a minute. All of it goes to the statement on a real SQLite, and a part of
 * it through the real routes, where the owner then really comes in.
 * The routes are in owner-keeps-a-way-in.test.ts, and the statement, which takes the longest, in a file for each state of the token.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import type { Env } from "../../src/env";
import worker from "../../src/index";
import { createSession, type SessionMethod } from "../../src/lib/session";
import { holds, ONLY_SSO, ownerSurelyKeeps, type Change } from "../../src/lib/token-sign-in";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { GOOGLE_ENV, ISSUER, makeFakeOidc, OIDC_ENV } from "../helpers/fake-oidc";
import { makeMemoryKV } from "../helpers/make-env";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const ORIGIN = "https://brain.example", DAY = 86_400_000;
/** `ended`: a setup code ended AUTH_TOKEN, and TOKEN_SIGN_IN still says on. `gone` and `changed`: in Cloudflare, which nothing here is told. */
export const TOKEN = ["works", "off", "ended", "gone", "changed"] as const;
const PASSKEY = ["none", "here", "two", "old", "elsewhere"] as const;
/** A `dead` link has a provider that refuses the secret saved last. One person may have both. */
const LINK = ["none", "google", "google dead", "oidc", "oidc dead", "google+oidc", "google dead+oidc", "google+oidc dead", "google dead+oidc dead"] as const;
const OFF = ["", "passkey", "google", "oidc"] as const;
/** REQUIRE_SSO. `coming`: turned on just now, and KV still says off. `ended`: turned off again just now. */
const RULE = ["off", "on", "coming", "ended"] as const;
interface State { token: (typeof TOKEN)[number]; passkey: (typeof PASSKEY)[number]; link: (typeof LINK)[number]; off: (typeof OFF)[number]; rule: (typeof RULE)[number] }
const STATES: State[] = TOKEN.flatMap((token) => PASSKEY.flatMap((passkey) => LINK.flatMap((link) => OFF.flatMap((off) => RULE.map((rule) => ({ token, passkey, link, off, rule }))))));

const ASKERS = ["passkey", "google", "oidc", "token", "admin"] as const;
type Asker = (typeof ASKERS)[number];
type Ask = [method: string, path: string, body?: unknown];
/** What each takes, the request for it, and whether an admin may make that. */
const CHANGES: Record<string, { change: Change; ask?: Ask; admin?: true }> = {
  "tokens off": { change: { tokens: true }, ask: ["PATCH", "/config", { TOKEN_SIGN_IN: "off" }], admin: true },
  "passkeys off": { change: { ways: ["passkey"] }, ask: ["PATCH", "/config", { PASSKEY_SIGN_IN: "off" }], admin: true },
  "Google off": { change: { ways: ["google"] }, ask: ["PATCH", "/config", { GOOGLE_SIGN_IN: "off" }], admin: true },
  "single sign-on off": { change: { ways: ["oidc"] }, ask: ["PATCH", "/config", { SSO_SIGN_IN: "off" }], admin: true },
  "single sign-on required": { change: ONLY_SSO, ask: ["PATCH", "/config", { REQUIRE_SSO: "on" }], admin: true },
  "a passkey removed": { change: { passkey: "pk" }, ask: ["POST", "/sign-in/passkey/remove", { id: "pk" }] },
  "their Google removed": { change: { ways: ["google"] }, ask: ["POST", "/sign-in/remove-one", { way: "google" }] },
  "their single sign-on removed": { change: { ways: ["oidc"] }, ask: ["POST", "/sign-in/remove-one", { way: "sso" }] },
  "their sign-in ended": { change: { ways: ["oidc", "google"] }, ask: ["POST", "/team/members/unlink", { id: "me" }] },
  "their sign-in and passkeys ended": { change: { ways: ["passkey", "oidc", "google"] } }, // the same request while AUTH_TOKEN works
  "Google's secret deleted": { change: { providers: ["google"] }, ask: ["DELETE", "/settings/secrets/GOOGLE_CLIENT_SECRET"] },
  "single sign-on's secret deleted": { change: { providers: ["oidc"] }, ask: ["DELETE", "/settings/secrets/OIDC_CLIENT_SECRET"] },
  "another issuer": { change: { providers: ["oidc"] }, ask: ["PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://id.other.test" }] },
  "Google as the issuer": { change: { providers: ["oidc", "google"] }, ask: ["PUT", "/settings/secrets/OIDC_ISSUER", { value: "https://accounts.google.com" }] },
  "the settings key replaced": { change: { providers: ["oidc", "google"] } }, // needs a lost key: settings-routes.test.ts
};

/** Why a no is right although the owner would still get in. Every other no is a mistake. */
const REASONS = {
  unseen: "an admin cannot see whether the owner's link works",
  old: "nor whether a passkey not used for 30 days is still there",
  unproven: "only a session opened with a link shows that it works",
  elsewhere: "a passkey of another address does not open this one",
  minutes: "for two minutes after single sign-on was required nobody can tell whether it still is",
  required: "single sign-on stays on while it is required",
} as const;
type Reason = keyof typeof REASONS;
/** Why a yes is right although nothing opens: it takes nothing the owner has. */
const NOTHING_LOST = "saved values of a provider the owner has no link with, or none that is switched on";

type Kind = "google" | "oidc";
const linksOf = (s: State) => (s.link === "none" ? [] : s.link.split("+").map((l) => ({ kind: l.split(" ")[0] as Kind, dead: l.endsWith(" dead") })));
const has = (s: State, kind: Asker) => linksOf(s).some((l) => l.kind === kind);
/** What really opens after `change`, each with why it may not count for `asker`. */
function opens(s: State, { tokens, ways = [], passkey, providers = [] }: Change, asker: Asker): (Reason | "")[] {
  const required = s.rule === "on" || s.rule === "coming", minutes = s.rule === "ended" ? "minutes" : "";
  const goes = (way: "passkey" | "google" | "oidc") => s.off === way || ways.includes(way);
  const out: (Reason | "")[] = [];
  if (s.token === "works" && !tokens) out.push("");
  if (s.passkey !== "none" && !(passkey && s.passkey !== "two") && !goes("passkey") && !required) {
    out.push(s.passkey === "elsewhere" ? "elsewhere" : s.passkey === "old" && asker === "admin" ? "old" : minutes);
  }
  for (const { kind, dead } of linksOf(s)) if (!dead && !goes(kind) && !providers.includes(kind) && !(kind === "google" && required)) {
    out.push(asker === "admin" ? "unseen" : asker !== kind ? "unproven" : kind === "google" ? minutes : "");
  }
  return out;
}
/** What a yes may count on: a passkey of another address is a reason for a no and never a way in here. */
const opensHere = (s: State, change: Change, asker: Asker) => opens(s, change, asker).some((why) => why !== "elsewhere");
/** Whether somebody like that is signed in there at all. */
function present(s: State, asker: Asker): boolean {
  if (asker === "admin") return !(s.off === "oidc" && s.rule === "on");
  if (asker === "token") return s.token === "works";
  if (s.off === asker || (s.rule === "on" && asker !== "oidc")) return false;
  return asker === "passkey" ? s.passkey !== "none" && s.passkey !== "elsewhere" : has(s, asker);
}
function asked(s: State, name: string, asker: Asker): boolean {
  if (!present(s, asker) || (asker === "admin" && !CHANGES[name].admin)) return false;
  // AUTH_TOKEN itself never turns tokens off, and single sign-on is required only with the owner's link and while it is on.
  if (name === "tokens off") return asker !== "token" && s.token !== "off";
  if (s.off && name === { passkey: "passkeys off", google: "Google off", oidc: "single sign-on off" }[s.off]) return false; // it is already
  if (name === "a passkey removed") return asker !== "token" && s.passkey !== "none"; // only a session does that
  if (name === "their Google removed") return has(s, "google");
  if (name === "their single sign-on removed") return has(s, "oidc");
  if (name === "their sign-in ended" && !linksOf(s).length) return false;
  if (name === "single sign-on required") return has(s, "oidc") && s.off !== "oidc" && s.rule !== "on";
  return true;
}
/** Null when the answer is right, else what is wrong. `seen` collects the reasons that were needed. */
function wrong(s: State, name: string, asker: Asker, yes: boolean, seen: Set<string>, more: Reason | "" = ""): string | null {
  const { change } = CHANGES[name], left = opens(s, change, asker);
  const told = `${name}, asked by ${asker}, ${JSON.stringify(s)}`;
  if (yes) {
    if (opensHere(s, change, asker)) return null;
    if (change.providers && !linksOf(s).some(({ kind }) => s.off !== kind && change.providers!.includes(kind))) { seen.add(NOTHING_LOST); return null; }
    return `the owner is outside after: ${told}`;
  }
  if (more) { seen.add(more); return null; }
  if (left.includes("")) return `refused although the owner surely gets in: ${told}`;
  for (const reason of left) seen.add(reason);
  return null;
}

let w: NotifyWorld, owner: string, pending: Promise<unknown>[], born: number, secrets: any[], sessions: any[], cookies: Record<string, string>, hashes: Record<string, string>;
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  pending = [];
  resetSettingsKeyCache();
  const kv = makeMemoryKV() as any, get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  w = await makeNotifyWorld({ OAUTH_KV: kv } as Partial<Env>);
  owner = w.roots.ownerUserId;
  (await makeFakeOidc()).install();
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  for (const [name, value] of Object.entries({ ...OIDC_ENV, ...GOOGLE_ENV })) await saveSetting(w.env, name, value, owner);
  secrets = await w.rows(`SELECT * FROM app_secrets`);
  born = Date.now();
  cookies = {};
  await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk', 'pk', ?, 'brain.example', 'k', 0, 'Key', 1)`, owner);
  const open = async (as: string, user: string, method: SessionMethod) => { cookies[as] = (await createSession(w.env, user, method, "pk"))!.cookie.split("; ")[0]; };
  await open("passkey", owner, "passkey");
  for (const [as, user, issuer] of [["google", owner, "google"], ["oidc", owner, ISSUER], ["admin", w.ada.userId, ISSUER], ["admin by Google", w.dana.userId, "google"]] as const) {
    await w.run(`DELETE FROM user_identities WHERE user_id = ?`, user);
    await link(user, issuer);
    await open(as, user, issuer === "google" ? "google" : "oidc");
  }
  await w.run(`DELETE FROM user_identities WHERE user_id = ?`, owner);
  sessions = await w.rows(`SELECT * FROM sessions`);
  hashes = await w.rows(`SELECT hash FROM owner_secrets ORDER BY created_at DESC, rowid DESC LIMIT 1`).then(([row]) => row);
});
afterEach(async () => { await Promise.all(pending); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.sqlite.close(); });

const link = (user: string, issuer: string) => w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, ?, 'x', ?, 7)`, issuer, `s-${user}`, user);
const insert = (table: string, row: Record<string, unknown>) => w.run(`INSERT OR REPLACE INTO ${table} (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => "?")})`, ...Object.values(row));
const passkey = (id: string, host: string, used: number) =>
  w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at, last_used_at) VALUES (?1, ?1, ?2, ?3, 'k', 0, 'Key', 1, ?4)`, id, owner, host, used);
const put = (name: string, value: string) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?1, ?2, '', 1) ON CONFLICT (name) DO UPDATE SET value = ?2`, name, value);
const kv = (value: "off" | "on") => (value === "on" ? w.env.OAUTH_KV.put("config:REQUIRE_SSO", "on") : w.env.OAUTH_KV.delete("config:REQUIRE_SSO"));

async function build(s: State) {
  await w.run(`DELETE FROM passkeys WHERE user_id = ?`, owner);
  await w.run(`DELETE FROM user_identities WHERE user_id = ?`, owner);
  await w.run(`DELETE FROM admin_events`);
  await w.run(`DELETE FROM sign_in_state WHERE name IN ('TOKEN_SIGN_IN', 'PASSKEY_SIGN_IN', 'GOOGLE_SIGN_IN', 'SSO_SIGN_IN')`);
  await put("ADMINS_CHANGE_SIGN_IN", "on");
  await w.run(`DELETE FROM app_secrets`);
  const dead = linksOf(s).filter((l) => l.dead).map((l) => `${l.kind.toUpperCase()}_CLIENT_SECRET`);
  // The secret saved last is newer than the session the link once opened.
  for (const row of secrets) await insert("app_secrets", { ...row, updated_at: dead.includes(row.name) ? born + 1000 : row.updated_at });
  for (const row of sessions) await insert("sessions", row);
  await w.run(`UPDATE owner_secrets SET hash = ?`, s.token === "ended" ? "ended" : hashes.hash);
  (w.env as any).AUTH_TOKEN = s.token === "gone" ? undefined : s.token === "changed" ? "another-token" : "test-token";
  if (s.token === "off") await put("TOKEN_SIGN_IN", "off");
  if (s.passkey !== "none") await passkey("pk", s.passkey === "elsewhere" ? "old.example" : "brain.example", s.passkey === "old" ? born - 40 * DAY : born);
  if (s.passkey === "two") await passkey("pk2", "brain.example", born);
  for (const { kind } of linksOf(s)) await link(owner, kind === "google" ? "google" : ISSUER);
  if (s.off) await put({ passkey: "PASSKEY_SIGN_IN", google: "GOOGLE_SIGN_IN", oidc: "SSO_SIGN_IN" }[s.off], "off");
  await kv(s.rule === "on" ? "on" : "off");
  if (s.rule === "coming" || s.rule === "ended") {
    await w.run(`INSERT INTO admin_events (id, event, payload, created_at) VALUES ('rule', 'setting_changed', '{"name":"REQUIRE_SSO","old":"off","new":"on"}', ?)`, Date.now());
  }
}
/** An admin comes in with whatever is open. */
const headers = (s: State, asker: Asker): Record<string, string> =>
  asker === "token" ? { Authorization: "Bearer test-token" } : { Origin: ORIGIN, "X-SB-Session": "1", Cookie: cookies[asker === "admin" && s.off === "oidc" ? "admin by Google" : asker] };
const admin = (s: State) => (s.off === "oidc" ? w.dana.userId : w.ada.userId);

export const everyState = (token: (typeof TOKEN)[number]) => describe("the owner surely keeps a way in", () => {
  it(`in the statement of every change, for every state while the token is: ${token}`, async () => {
    const seen = new Set<string>(), mistakes: string[] = [];
    let count = 0;
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, w.dana.userId);
    for (const s of STATES.filter((x) => x.token === token)) {
      await build(s);
      for (const asker of ASKERS) {
        if (!present(s, asker)) continue;
        const request = new Request(`${ORIGIN}/`, { headers: headers(s, asker) });
        for (const [name, { change }] of Object.entries(CHANGES)) {
          if (!asked(s, name, asker)) continue;
          count++;
          const mistake = wrong(s, name, asker, await holds(w.env, await ownerSurelyKeeps(request, w.env, change, asker === "admin" ? admin(s) : owner)), seen);
          if (mistake) mistakes.push(mistake);
        }
      }
    }
    expect(mistakes.slice(0, 20)).toEqual([]);
    expect(count).toBeGreaterThan(2000);
    // Each reason is needed. "required" is the route's own, below.
    if (token !== "works") expect([...seen].sort()).toEqual([...Object.keys(REASONS).filter((r) => r !== "required"), NOTHING_LOST].sort());
  }, 600_000);
});

export const throughTheRoutes = () => describe("the owner surely keeps a way in", () => {
  it("through the routes, for a part of the same, and the owner then really comes in", async () => {
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, w.dana.userId);
    const all = STATES.flatMap((s) => ASKERS.flatMap((asker) => Object.keys(CHANGES).filter((name) => CHANGES[name].ask && asked(s, name, asker)).map((name) => ({ s, asker, name }))));
    // A step that shares no factor with the lists goes through every change, state and asker.
    const part = all.filter((_, i) => i % 37 === 0), mistakes: string[] = [], answers: Record<string, Set<number>> = {};
    const send = async (by: Record<string, string>, [method, path, body]: Ask) => {
      const res = await worker.fetch(new Request(ORIGIN + path, { method, headers: { "Content-Type": "application/json", ...by }, body: body === undefined ? undefined : JSON.stringify(body) }), w.env, ctx);
      const text = await res.text();
      await Promise.all(pending.splice(0));
      return { status: res.status, text };
    };
    for (const { s, asker, name } of part) {
      await build(s);
      const [method, path, body] = CHANGES[name].ask!;
      const { status, text } = await send(headers(s, asker), [method, path, path.endsWith("/unlink") ? { id: owner } : body]);
      (answers[name] ??= new Set()).add(status);
      if (status !== 200 && status !== 409) { mistakes.push(`${status} ${text.slice(0, 200)}: ${name}, asked by ${asker}, ${JSON.stringify(s)}`); continue; }
      const more = (name === "single sign-on off" || name === "their single sign-on removed") && s.rule !== "off" ? "required" : "";
      const mistake = wrong(s, name, asker, status === 200, new Set(), more);
      if (mistake) mistakes.push(`${mistake} ${text.slice(0, 200)}`);
      if (status !== 200 || !opensHere(s, CHANGES[name].change, asker)) continue;
      // What KV says once everybody sees it.
      if (s.rule === "coming") await kv("on");
      const ways = [(await send({ Authorization: "Bearer test-token" }, ["GET", "/team/me"])).status];
      for (const [kind, id] of [["passkey", "pk"], ["passkey", "pk2"], ["google"], ["oidc"]] as [SessionMethod, string?][]) {
        if (linksOf(s).some((l) => l.kind === kind && l.dead)) continue;
        const made = await createSession(w.env, owner, kind, id);
        if (made) ways.push((await send({ Origin: ORIGIN, "X-SB-Session": "1", Cookie: made.cookie.split("; ")[0] }, ["GET", "/team/me"])).status);
      }
      if (!ways.includes(200)) mistakes.push(`nothing opens (${ways}) after: ${name}, asked by ${asker}, ${JSON.stringify(s)}`);
    }
    expect(mistakes.slice(0, 20)).toEqual([]);
    expect(part.length).toBeGreaterThan(400);
    for (const [name, { ask }] of Object.entries(CHANGES)) if (ask) expect([name, [...(answers[name] ?? [])].sort()]).toEqual([name, [200, 409]]);
  }, 600_000);
});
