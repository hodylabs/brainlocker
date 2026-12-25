/**
 * Settings saved from the dashboard, read by everything that used Cloudflare secrets: single sign-on end to end
 * with the real OAuth library, email through Resend, and the export and git backup, which must carry neither a
 * saved value nor the key.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// vitest.setup.ts swaps the OAuth library for a pass-through; sign-in needs the real one.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { DEFAULTS, type Config } from "../../src/config";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { sendEmail } from "../../src/notify/email";
import { readSignInPolicy } from "../../src/oauth/policy";
import { cleanupSignIns } from "../../src/lib/session";
import { resetSettingsKeyCache, saveSetting } from "../../src/settings/secrets";
import { makeMemoryKV, makeTestEnv, dropSettingsKey } from "../helpers/make-env";
import { makeFakeOidc, OIDC_ENV, type FakeOidc, type Person } from "../helpers/fake-oidc";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { run as runBackup } from "../../integrations/git-backup/backup.mjs";

const ORIGIN = "https://brain.example";
const DANA: Person = { sub: "dana-sub", name: "Dana P", email: "dana@example.test" };
const RESEND_KEY = "re_saved_resend_key_value";
const SMTP2GO_KEY = "api-saved-smtp2go-key-value";

let sqlite: SqliteD1;
let env: Env;
let pending: Promise<unknown>[];
let companyId: string;
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  resetSettingsKeyCache();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV() as any;
  const get = kv.get;
  // The OAuth library passes options as an object.
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv });
  await initializeDatabase(env);
  companyId = (await ensureTenantBootstrap(env)).companyWorkspaceId;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  await Promise.all(pending);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sqlite.close();
});

const saveOidc = async () => {
  for (const [name, value] of Object.entries(OIDC_ENV)) await saveSetting(env, name, value, "u-owner");
};

class Browser {
  cookies = new Map<string, string>();
  async go(method: string, url: string, init: { headers?: Record<string, string>; body?: BodyInit } = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await worker.fetch(new Request(new URL(url, ORIGIN), { method, headers, body: init.body, redirect: "manual" }), env, ctx);
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split("; ");
      const at = pair.indexOf("=");
      if (attributes.includes("Max-Age=0")) this.cookies.delete(pair.slice(0, at));
      else this.cookies.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  }
  async signIn(provider: FakeOidc, start: string, person: Person): Promise<Response> {
    const res = await this.go("GET", start);
    expect(res.status).toBe(302);
    return this.go("GET", provider.signIn(res.headers.get("Location")!, person).href);
  }
  async me(): Promise<string | number> {
    const res = await this.go("GET", "/team/me", { headers: { "X-SB-Session": "1" } });
    return res.status === 200 ? ((await res.json()) as any).profile.userId : res.status;
  }
}

describe("single sign-on saved from the dashboard", () => {
  it("works end to end with no Cloudflare secret: invite, link, session, and signing in again", async () => {
    await saveOidc();
    const provider = await makeFakeOidc();
    provider.install();
    const { token: adaToken } = await createMember(env, { name: "Ada", role: "admin" });
    const { member: dana } = await createMember(env, { name: "Dana", role: "member", email: DANA.email });
    const made = await worker.fetch(new Request(`${ORIGIN}/team/members/invite`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${adaToken}` }, body: JSON.stringify({ id: dana.userId }),
    }), env, ctx);
    expect(made.status).toBe(201);
    const browser = new Browser();
    const page = await browser.signIn(provider, ((await made.json()) as any).link, DANA);
    expect(page.status).toBe(200);
    const confirm = (await page.text()).match(/name="confirm" value="([^"]+)"/)![1];
    const done = await browser.go("POST", "/sign-in/confirm", { body: new URLSearchParams({ confirm }) });
    expect([done.status, done.headers.get("Location")]).toEqual([302, "/#signed-in"]);
    expect(await browser.me()).toBe(dana.userId);
    // The token request carried the saved client secret, so the fake provider accepted it.
    expect(provider.requests.some((r) => r.url.endsWith("/token"))).toBe(true);

    const again = new Browser();
    const res = await again.signIn(provider, "/sign-in/start?return=dashboard", DANA);
    expect([res.status, res.headers.get("Location")]).toEqual([302, "/"]);
    expect(await again.me()).toBe(dana.userId);
  });

  it("with the KV key gone, sign-in reads as not set up: a 404 and a 401, never a 500", async () => {
    await saveOidc();
    const provider = await makeFakeOidc();
    provider.install();
    await dropSettingsKey(env.OAUTH_KV);
    resetSettingsKeyCache();
    await env.DB.prepare(`UPDATE app_settings_key SET created_at = 0`).run();
    expect((await new Browser().go("GET", "/sign-in/start?return=dashboard")).status).toBe(404);
    const cookied = new Browser();
    cookied.cookies.set("__Host-sb_session", "whatever");
    expect(await cookied.me()).toBe(401);
  });

  it("a saved value whose key is gone still counts as set up, so unreadable sign-in rules fail closed", async () => {
    await saveOidc();
    await dropSettingsKey(env.OAUTH_KV);
    env.OAUTH_KV.get = (async () => { throw new Error("KV down"); }) as any;
    expect(await readSignInPolicy(env)).toBeNull();
  });

  it("the night's sign-in cleanup costs one batch, and never reads the saved settings", async () => {
    await saveOidc();
    resetSettingsKeyCache();
    const kvGets = vi.spyOn(env.OAUTH_KV, "get");
    const cost = async (e: Env) => {
      const [d1, kv] = [sqlite.issued.length, kvGets.mock.calls.length];
      await cleanupSignIns(e, 100_000);
      return { d1: sqlite.issued.length - d1, kv: kvGets.mock.calls.length - kv };
    };
    expect(await cost(env)).toEqual({ d1: 1, kv: 0 });
    expect(await cost({ ...env, ...OIDC_ENV } as Env)).toEqual({ d1: 1, kv: 0 });
  });
});

describe("email with a saved key", () => {
  it("Resend sends with the saved key, and the status no longer names it as missing", async () => {
    await saveSetting(env, "RESEND_API_KEY", RESEND_KEY, "u-owner");
    const fetchSpy = vi.fn(async () => Response.json({ id: "sent-1" }));
    vi.stubGlobal("fetch", fetchSpy);
    const config = { ...DEFAULTS, EMAIL_PROVIDER: "resend", EMAIL_FROM: "Brain Locker <brain@example.com>" } as Config;
    expect(await sendEmail(env, config, { to: "dana@example.com", subject: "Hi", text: "t", html: "<p>t</p>", id: "m1" })).toEqual({ ok: true });
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect((init.headers as Record<string, string>).Authorization === `Bearer ${RESEND_KEY}`).toBe(true);

    const { token } = await createMember(env, { name: "Ada", role: "admin" });
    const res = await worker.fetch(new Request(`${ORIGIN}/notifications/email`, { headers: { Authorization: `Bearer ${token}` } }), env, ctx);
    expect(((await res.json()) as any).missing).toEqual({ resend: null, smtp2go: "SMTP2GO_API_KEY", cloudflare: "EMAIL" });
  });
});

describe("export and git backup", () => {
  it("carry no saved value and not the key", async () => {
    await saveOidc();
    await saveSetting(env, "RESEND_API_KEY", RESEND_KEY, "u-owner");
    await saveSetting(env, "SMTP2GO_API_KEY", SMTP2GO_KEY, "u-owner");
    const stored = JSON.parse((await env.OAUTH_KV.get("settings:key:v1"))!) as { id: string; key: string };
    const secrets = [OIDC_ENV.OIDC_CLIENT_SECRET, RESEND_KEY, SMTP2GO_KEY, stored.key];
    const leaks = (text: string) => secrets.filter((s) => text.includes(s)).length;

    const { token: adaToken } = await createMember(env, { name: "Ada", role: "admin" });
    const ask = (path: string, token: string, method = "GET", body?: unknown) => worker.fetch(new Request(`${ORIGIN}${path}`, {
      method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, ctx);
    const owner = await ask("/export", env.AUTH_TOKEN!);
    expect(owner.status).toBe(200);
    const ownerText = await owner.text();
    expect(leaks(ownerText)).toBe(0);
    expect(ownerText.includes("app_secrets")).toBe(false);

    const made = (await (await ask("/export-tokens", adaToken, "POST", { name: "drill", teams: [companyId] })).json()) as any;
    const out = mkdtempSync(join(tmpdir(), "sb-settings-"));
    try {
      const result = await runBackup(
        { SB_URL: ORIGIN, SB_EXPORT_TOKEN: made.token, OUT_DIR: out },
        (url: URL, init: RequestInit) => worker.fetch(new Request(url, init), env, ctx),
      );
      expect(result.code).toBe(0);
      const files: string[] = [];
      const walk = (dir: string) => {
        for (const name of readdirSync(dir)) {
          const path = join(dir, name);
          if (statSync(path).isDirectory()) walk(path); else files.push(path);
        }
      };
      walk(out);
      expect(files.length).toBeGreaterThan(0);
      expect(files.reduce((n, f) => n + leaks(readFileSync(f, "utf8")), 0)).toBe(0);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
