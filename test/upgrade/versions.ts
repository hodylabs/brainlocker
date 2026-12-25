/**
 * Several versions of the Worker on one database and one KV, in workerd. Each is the bundle that `wrangler deploy` would
 * upload. Not `wrangler dev`: Workers AI and Vectorize have no local version there.
 */
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Miniflare } from "miniflare";
import { unstable_readConfig as readConfig } from "wrangler";
import { Authenticator } from "../helpers/fake-authenticator";

/** Holds one folder for each version, as `wrangler deploy --dry-run --outdir` writes it. */
export const WORK = process.env.UPGRADE_WORK ?? "";
export const ORIGIN = "https://brain.example", OFFICE = "203.0.113.5";
export const SETUP_CODE = "S".repeat(40), OWNER_TOKEN = "owner-token-of-this-test";
const root = resolve(import.meta.dirname, "../..");
const VERIFIER = "v".repeat(64);
const file = (path: string) => readFileSync(path, "utf8");

export interface Bill { calls: number; statements: number; written: number; read: number; sql: string[]; failed: string[] }
export interface Answer { status: number; headers: Headers; text: string; body: any }
export type Cut = { slow?: number; at?: number; match?: string; after?: boolean; dead?: boolean } | null;

/** Starts the named versions (`v050b`: a second copy of v050) on the state in `state`, or on a copy of `from`. */
export async function open(names: string[], state: string, from?: string, vars: Record<string, string> = {}) {
  const dir = join(tmpdir(), state);
  if (from) { mkdirSync(dir, { recursive: true }); cpSync(join(tmpdir(), from), dir, { recursive: true }); }
  const config = readConfig({ config: join(root, "wrangler.jsonc") }, { hideWarnings: true });
  const outside = "outside";
  const mf = new Miniflare({
    host: "127.0.0.1", port: 0, d1Persist: join(dir, "d1"), kvPersist: join(dir, "kv"),
    workers: [
      ...names.map((name) => {
        const bundle = join(WORK, name.slice(0, 4), "index.js");
        if (!existsSync(bundle)) throw new Error(`No bundle at ${bundle}`);
        return {
          name, modulesRoot: "/", modules: [
            { type: "ESModule" as const, path: "/entry.mjs", contents: file(join(root, "test/upgrade/entry.mjs")) },
            { type: "ESModule" as const, path: "/index.js", contents: file(bundle) },
          ],
          compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
          d1Databases: { DB: "brain" }, kvNamespaces: { OAUTH_KV: "brain" },
          serviceBindings: { AI: { name: outside, entrypoint: "AI" }, VECTORIZE: { name: outside, entrypoint: "Vectorize" } },
          outboundService: { name: outside, entrypoint: "Internet" },
          bindings: { AUTH_TOKEN: OWNER_TOKEN, SETUP_CODE, NOTIFY_KEY: "k".repeat(43), ...vars },
        };
      }),
      {
        name: outside, modulesRoot: "/", modules: [
          { type: "ESModule" as const, path: "/outside.mjs", contents: file(join(root, "test/upgrade/outside.mjs")) },
          { type: "ESModule" as const, path: "/ai.mjs", contents: file(join(root, "scripts/smoke/stubs/ai.mjs")) },
        ],
        compatibilityDate: "2026-01-01", d1Databases: { VECTORS: "vectors" },
      },
    ],
  } as any);
  await mf.ready;
  const db = await mf.getD1Database("DB", names[0]);
  const vectors = await mf.getD1Database("VECTORS", outside);
  const version = async (name: string) => {
    const worker = await mf.getWorker(name) as any;
    const send = async (method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> => {
      const { Origin, ...rest } = headers;
      // What a Worker throws, Cloudflare answers with its own page: "error 1101".
      let res: any;
      try { res = await worker.fetch(new URL(path, ORIGIN).href, { method, headers: { "CF-Connecting-IP": OFFICE, ...(Origin && { "X-Test-Origin": Origin }), ...rest }, body, redirect: "manual" }); }
      catch (e) { return { status: 1101, headers: new Headers(), text: String(e), body: null }; }
      const text = await res.text(), data = text.split("\n").find((l: string) => l.startsWith("data: "))?.slice(6) ?? text;
      let parsed: any = null;
      try { parsed = JSON.parse(data); } catch { /* not JSON */ }
      return { status: res.status, headers: res.headers, text, body: parsed };
    };
    return {
      name, send,
      bill: async () => (await send("GET", "/__bill")).body as Bill,
      cut: (cut: Cut) => send("POST", "/__cut", {}, JSON.stringify(cut)),
      cron: async (cron: string) => { const r = await worker.scheduled({ cron, scheduledTime: new Date() }); return r.outcome as string; },
    };
  };
  const on: Record<string, Awaited<ReturnType<typeof version>>> = {};
  for (const name of names) on[name] = await version(name);
  return {
    on, mf, db,
    rows: async <T = any>(sql: string, ...args: unknown[]) => (await db.prepare(sql).bind(...args).all<T>()).results,
    sent: async () => (await vectors.prepare("SELECT url, body FROM sent ORDER BY rowid").all<{ url: string; body: string }>().catch(() => ({ results: [] }))).results,
    /** Each call to the search model since `since`, with its texts. */
    embedded: async (since: number) => (await vectors.prepare("SELECT texts FROM embedded WHERE at >= ? ORDER BY rowid").bind(since).all<{ texts: string }>().catch(() => ({ results: [] }))).results.map((r) => JSON.parse(r.texts) as string[]),
    close: () => mf.dispose(),
  };
}
export type Install = Awaited<ReturnType<typeof open>>;
export type Version = Install["on"][string];

export function must<T extends Answer>(got: T, what = ""): T {
  if (got.status >= 400) throw new Error(`${what} ${got.status} ${got.text.slice(0, 400)}`);
  return got;
}

/** How somebody signs in. All of it is text, so an install can be left and opened again with another version. */
export interface Who { id: string; name: string; token?: string; cookie?: string; key?: string; access?: string; refresh?: string; client?: string }

/** A request from the dashboard, by session cookie if there is one. */
export const as = (v: Version, who: Who, method: string, path: string, body?: unknown) => v.send(method, path, {
  ...(who.cookie ? { Cookie: who.cookie } : { Authorization: `Bearer ${who.token}` }), "X-SB-Session": "1", Origin: ORIGIN, "Content-Type": "application/json",
}, body === undefined ? undefined : JSON.stringify(body));
export const bearer = (v: Version, token: string, method: string, path: string, body?: unknown) =>
  v.send(method, path, { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body === undefined ? undefined : JSON.stringify(body));

const cookiesOf = (a: Answer) => (a.headers as any).getSetCookie().map((c: string) => c.split(";")[0]).filter((c: string) => !c.endsWith("=")).join("; ");
const dashboard = { Origin: ORIGIN, "X-SB-Session": "1", "Content-Type": "application/json" };

/** Makes a passkey: with the setup code, or with an invite. */
export async function enrol(v: Version, device: Authenticator, by: { code?: string; invite?: string }) {
  const path = by.code ? ["/setup/start", "/setup/finish"] : ["/sign-in/passkey/new", "/sign-in/passkey/save"];
  const { options } = must(await v.send("POST", path[0], dashboard, JSON.stringify(by)), path[0]).body;
  return cookiesOf(must(await v.send("POST", path[1], dashboard, JSON.stringify({ ...by, name: "Laptop", response: device.create(options) })), path[1]));
}
export async function signIn(v: Version, device: Authenticator): Promise<Answer & { cookie: string }> {
  const start = must(await v.send("POST", "/sign-in/passkey/start", dashboard, "{}"));
  const end = await v.send("POST", "/sign-in/passkey/finish", { ...dashboard, Cookie: cookiesOf(start) }, JSON.stringify({ response: device.get(start.body.options) }));
  return { ...end, cookie: cookiesOf(end) };
}

/** Goes to the provider and back as a browser does, and agrees on the page after that. `from`: a path here, or the answer that names the provider's page. */
export async function throughProvider(v: Version, from: string | Answer, sub: string, confirmAt = v): Promise<Answer & { cookie: string }> {
  const start = typeof from === "string" ? await v.send("GET", from) : from;
  const there = start.headers.get("Location") ?? start.body?.url;
  if (!there) return { ...start, cookie: "" };
  const at = new URL(there).searchParams;
  const code = JSON.stringify({ sub, email: `${sub}@example.test`, nonce: at.get("nonce"), aud: at.get("client_id") });
  // Google comes back to a path of its own.
  return agree(confirmAt, await v.send("GET", `${new URL(at.get("redirect_uri")!).pathname}?${form({ code, state: at.get("state")! })}`, { Cookie: cookiesOf(start) }));
}

/** Presses the button on the page before an app is connected or a sign-in linked, if this is that page. */
export async function agree(v: Version, page: Answer): Promise<Answer & { cookie: string }> {
  const secret = /name="confirm" value="([^"]+)"/.exec(page.text)?.[1];
  if (!secret) return { ...page, cookie: cookiesOf(page) };
  const end = await v.send("POST", "/sign-in/confirm", { ...FORM, Origin: ORIGIN, Cookie: cookiesOf(page) }, form({ confirm: secret }));
  return { ...end, cookie: cookiesOf(end) };
}

/** Asks for a code by email and types it, for the dashboard or for an app (`query`). `null`: no mail came. */
export async function withCode(at: Install, v: Version, email: string, query = "", confirmAt = v): Promise<(Answer & { cookie: string }) | null> {
  const ask = query && `?return=oauth&${query}`, before = (await at.sent()).length;
  const asked = must(await v.send("POST", `/sign-in/code${ask}`, { ...FORM, ...somewhere() }, form({ email })), "asking for a code");
  const code = await mailedCode(at, before);
  return code ? agree(confirmAt, must(await v.send("POST", `/sign-in/code/check${ask}`, { ...FORM, ...somewhere(), Cookie: cookiesOf(asked) }, form({ code })), "the code")) : null;
}
/** The code in a mail sent after the first `before`. It is sent behind the answer, so it may take a moment. */
export async function mailedCode(at: Install, before: number): Promise<string | null> {
  for (let i = 0; i < 20; i++) {
    for (const m of (await at.sent()).slice(before)) { const code = m.url.includes("resend") && /^(\d{8})\n/.exec(JSON.parse(m.body).text)?.[1]; if (code) return code; }
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}
/** Another address each time: only so many codes may be asked for from one. */
let place = 0;
const somewhere = () => ({ "CF-Connecting-IP": `198.51.100.${++place % 250}` });

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
/** Connects an AI app, as Claude does: approved with a passkey, with single sign-on (`device` is the name there), as `device` does it, or with the person's token where those still work. */
export async function connect(v: Version, who: Who, device?: Authenticator | string | ((query: string) => Promise<Answer>), name = "Claude", redirect_uri = "https://claude.ai/api/mcp/auth_callback") {
  const client = must(await v.send("POST", "/oauth/register", { "Content-Type": "application/json" }, JSON.stringify({ redirect_uris: [redirect_uri], client_name: name, token_endpoint_auth_method: "none" }))).body.client_id as string;
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))).toString("base64url");
  const query = form({ response_type: "code", client_id: client, redirect_uri, state: "s", scope: "read", code_challenge: challenge, code_challenge_method: "S256" });
  let approved: Answer;
  if (typeof device === "string") approved = must(await throughProvider(v, `/sign-in/start?return=oauth&${query}`, device));
  else if (typeof device === "function") approved = must(await device(query));
  else if (device) {
    const start = must(await v.send("POST", "/sign-in/passkey/start", dashboard, "{}"));
    const page = must(await v.send("POST", `/sign-in/passkey/tool?${query}`, { ...FORM, Origin: ORIGIN, Cookie: cookiesOf(start) }, form({ response: JSON.stringify(device.get(start.body.options)) })));
    approved = must(await v.send("POST", "/sign-in/confirm", { ...FORM, Origin: ORIGIN, Cookie: cookiesOf(page) }, form({ confirm: /name="confirm" value="([^"]+)"/.exec(page.text)![1] })));
  } else approved = must(await v.send("POST", `/oauth/authorize?${query}`, FORM, form({ password: who.token! })));
  const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
  const { access_token: access, refresh_token: refresh } = must(await v.send("POST", "/oauth/token", FORM, form({ client_id: client, grant_type: "authorization_code", code, redirect_uri, code_verifier: VERIFIER }))).body;
  return { client, access, refresh };
}
export const refresh = (v: Version, app: { client: string; refresh: string }) =>
  v.send("POST", "/oauth/token", FORM, form({ client_id: app.client, grant_type: "refresh_token", refresh_token: app.refresh }));
export const mcp = (v: Version, token: string, method: string, params: unknown = {}) => v.send("POST", "/mcp", {
  Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
}, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
export const tool = (v: Version, token: string, name: string, args: unknown = {}) => mcp(v, token, "tools/call", { name, arguments: args });
