/** The owner's rules for AI apps: which app a connection is, what a rule stops and how soon, and who may set one. The real Worker, OAuth library, MCP transport and SQLite. */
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
import worker from "../../src/index";
import { appNamed, appOf, appName } from "../../src/app-rules/apps";
import { applyAppRule } from "../../src/app-rules/check";
import { READ_TOOLS } from "../helpers/team-write-cases";
import { READING_TOOLS, refuseWrites } from "../../src/app-rules/tools";
import { hashToken, resolveIdentityByUserId, resolveIdentityFromToken } from "../../src/lib/identity";
import { createSession } from "../../src/lib/session";
import { createScriptKey } from "../../src/lib/script-keys";
import { makeFakeOidc, OIDC_ENV } from "../helpers/fake-oidc";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const ORIGIN = "https://brain.example";
const VERIFIER = "v".repeat(64);
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT = "https://chatgpt.com/connector/oauth/abc";
const LOCAL = "http://127.0.0.1:33418/callback";
const DAY = 86_400_000;
/** The tools that change something. A tool on neither list fails the test below: read what it does, then put it here or in READING_TOOLS. */
const WRITING_TOOLS = ["save_skill", "resolve", "remember", "append", "update", "set_status", "share", "forget", "undo", "link", "unlink"];

let w: NotifyWorld;
let owner: string;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const settle = async () => { for (let i = 0; i < pending.length; i++) await pending[i]; pending = []; };

beforeEach(async () => {
  pending = [];
  w = await makeNotifyWorld();
  owner = w.env.AUTH_TOKEN!;
  const kv = w.env.OAUTH_KV as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(async () => {
  await settle();
  vi.useRealTimers();
  vi.restoreAllMocks();
  await w.sqlite.close();
});

const send = async (method: string, path: string, init: RequestInit = {}) => {
  const res = await worker.fetch(new Request(new URL(path, ORIGIN), { method, redirect: "manual", ...init }), w.env, ctx);
  await settle();
  return res;
};
const api = (method: string, path: string, token = owner, body?: unknown) =>
  send(method, path, { headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const rule = async (app: unknown, value: unknown, token = owner) => {
  const res = await api("PUT", "/app-rules", token, { app, rule: value });
  return { status: res.status, ...((await res.json().catch(() => ({}))) as any) };
};
const list = async (token = owner) => ((await (await api("GET", "/app-rules", token)).json()) as any).apps as any[];
const events = async () => (await w.rows(`SELECT payload FROM admin_events WHERE event = 'app_rule_set' ORDER BY rowid`)).map((r) => JSON.parse(r.payload));

async function register(redirect_uris: string[], client_name = "Tool") {
  const res = await send("POST", "/oauth/register", {
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ redirect_uris, client_name, token_endpoint_auth_method: "none" }),
  });
  return ((await res.json()) as { client_id: string }).client_id;
}
async function approval(client_id: string, redirect_uri: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  const code_challenge = Buffer.from(digest).toString("base64url");
  return new URLSearchParams({ response_type: "code", client_id, redirect_uri, state: "s", scope: "read", code_challenge, code_challenge_method: "S256" });
}
const paste = (query: URLSearchParams, password: string) => send("POST", `/oauth/authorize?${query}`, { body: new URLSearchParams({ password }) });
/** A connected app: its access token, its grant, and a refresh as the app would do it. */
async function connect(token: string, redirect: string, client?: string) {
  const client_id = client ?? (await register([redirect]));
  const approved = await paste(await approval(client_id, redirect), token);
  expect(approved.status).toBe(302);
  const ask = async (params: Record<string, string>) => {
    const res = await send("POST", "/oauth/token", { body: new URLSearchParams({ client_id, ...params }) });
    return { status: res.status, ...((await res.json()) as { access_token: string; refresh_token: string }) };
  };
  const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
  const tokens = await ask({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: VERIFIER });
  expect(tokens.status).toBe(200);
  return { client_id, token: tokens.access_token, grant: tokens.access_token.split(":").slice(0, 2).join(":"), refresh: () => ask({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }) };
}
async function mcp(token: string, method = "tools/list", params?: unknown, batch = false) {
  const message = { jsonrpc: "2.0", id: 1, method, params };
  const res = await send("POST", "/mcp", {
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify(batch ? [message] : message),
  });
  const text = await res.text();
  const data = text.split("\n").find((l) => l.startsWith("data: "))?.slice(6) ?? text;
  let body: any = null;
  try { body = JSON.parse(data); } catch { /* not JSON */ }
  return { status: res.status, body, challenge: res.headers.get("WWW-Authenticate") };
}
const tool = async (token: string, name: string, args: unknown = {}, batch = false) => (await mcp(token, "tools/call", { name, arguments: args }, batch)).body;
const toolNames = async (token: string) => (await mcp(token)).body.result.tools.map((t: any) => t.name) as string[];
describe("which app it is", () => {
  it("is told by the host its sign-in goes back to, and by nothing that looks like it", () => {
    for (const [address, app] of [
      [CLAUDE, "claude.ai"], ["https://CLAUDE.ai:443/x", "claude.ai"], ["https://claude.ai./x", "claude.ai"], ["https://claude.ai.evil.example/x", "claude.ai.evil.example"],
      ["https://claude.ai@evil.example/x", "evil.example"], ["https://xn--clude-3ve.ai/", "xn--clude-3ve.ai"],
      [LOCAL, "@computer"], ["http://localhost/cb", "@computer"], ["http://app.localhost:1/cb", "@computer"], ["http://[::1]:9/cb", "@computer"], ["http://[::ffff:127.0.0.1]/", "@computer"], ["http://2130706433/", "@computer"],
      ["cursor://anysphere.cursor-retrieval/oauth/callback", "@computer"], ["com.example.app:/cb", "@computer"], ["https://localhost.example/cb", "localhost.example"],
      [undefined, "@unknown"], ["", "@unknown"],
    ] as const) expect([address, appOf(address)]).toEqual([address, app]);
    expect([appName("claude.ai"), appName("tool.example"), appName("constructor")]).toEqual(["Claude (Anthropic)", "tool.example", "constructor"]);
  });

  it("a rule names a clean host or one of the two groups", () => {
    for (const ok of ["claude.ai", "@computer", "@unknown", "[2001:db8::1]", " Tool.Example "]) expect(appNamed(ok)).toBe(ok.trim().toLowerCase());
    for (const bad of ["", "localhost", "127.0.0.1", "https://claude.ai", "claude.ai/x", "claude.ai:443", "a@b.example", "a b", "claude.ai.", "x".repeat(300), 5, null, {}]) expect([bad, appNamed(bad)]).toEqual([bad, null]);
  });
});

describe("with no rule", () => {
  it("every way in works, and a call runs no statement more than before", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    for (const token of [owner, w.dana.token, claude.token]) expect(new Set(await toolNames(token))).toEqual(new Set([...READING_TOOLS, ...WRITING_TOOLS]));
    const before = [w.sqlite.issued.length, vi.spyOn(w.env.OAUTH_KV, "get").mock.calls.length];
    await mcp(claude.token);
    const ours = w.sqlite.issued.slice(before[0]).filter((sql) => /app_use|APP_RULE/.test(sql));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toMatch(/AS personalWorkspaceId[\s\S]*FROM users u/);
    // The grant is read once, by the OAuth library.
    expect(vi.mocked(w.env.OAUTH_KV.get).mock.calls.filter(([key]) => String(key).startsWith("grant:")).length).toBeLessThanOrEqual(1);
  });
});

describe("somebody who was removed and came back", () => {
  it("their app from before gets 401, on its token and on a refresh", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    expect((await mcp(claude.token)).status).toBe(200);
    const { id } = (await w.rows(`SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, rowid LIMIT 1`))[0] as { id: string };
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`, id);
    Object.assign(w.env, OIDC_ENV); // Without single sign-on such a session counts for nothing.
    const Cookie = (await createSession(w.env, id, "oidc"))!.cookie.split(";")[0];
    const act = async (path: string, body: unknown) => {
      const res = await send("POST", path, { headers: { Cookie, "X-SB-Session": "1", Origin: ORIGIN, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(res.status, await res.clone().text()).toBe(200);
    };
    await act("/leavers/settings", { on: true });
    await act("/team/members/remove", { id: w.dana.userId });
    expect((await mcp(claude.token)).status).toBe(401);
    await act("/leavers/return", { id: w.dana.userId });
    expect((await mcp(claude.token)).status).toBe(401);
    expect((await claude.refresh()).status).toBe(400);
    expect((await w.env.OAUTH_KV.list({ prefix: `grant:${w.dana.userId}:` })).keys).toEqual([]);
  });
});

describe("blocked", () => {
  it("stops a connection at its next call for everybody, keeps it, and gives it back without a new sign-in", async () => {
    const [danas, adas, owners, other] = [await connect(w.dana.token, CLAUDE), await connect(w.ada.token, CLAUDE), await connect(owner, CLAUDE), await connect(w.dana.token, CHATGPT)];
    expect(await rule("claude.ai", "blocked")).toMatchObject({ status: 200 });
    for (const { token } of [danas, adas, owners]) {
      const refused = await mcp(token);
      expect(refused).toMatchObject({ status: 403, challenge: null, body: { ok: false, code: "app_blocked" } });
      expect(refused.body.error).toMatch(/owner of this Brain Locker does not allow this app/);
    }
    expect((await mcp(other.token)).status).toBe(200);
    const renewed = await danas.refresh();
    expect(renewed.status).toBe(200);
    expect((await mcp(renewed.access_token)).status).toBe(403);
    await rule("claude.ai", "allowed");
    expect((await mcp(renewed.access_token)).status).toBe(200);
    expect((await mcp(adas.token)).status).toBe(200);
  });

  it("an app's own token opens /mcp and nothing else, blocked or not", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    const asked = async () => {
      const seen: unknown[] = [];
      for (const [method, path] of [["GET", "/list"], ["GET", "/config"], ["GET", "/export"], ["GET", "/skills"], ["POST", "/capture"], ["GET", "/scim/v2/Users"], ["GET", "/siem/streams"]] as const) {
        const res = await send(method, path, { headers: { Authorization: `Bearer ${claude.token}`, "Content-Type": "application/json" }, ...(method === "POST" && { body: JSON.stringify({ content: "x" }) }) });
        seen.push([path, res.status]);
      }
      return seen;
    };
    const nothing = ["/list", "/config", "/export", "/skills", "/capture", "/scim/v2/Users", "/siem/streams"].map((path) => [path, 401]);
    expect(await asked()).toEqual(nothing);
    await rule("claude.ai", "blocked");
    expect(await asked()).toEqual(nothing);
  });

  it("refuses a new connection on the approval page, before and after the form is sent", async () => {
    const client = await register([CLAUDE, CHATGPT], "ChatGPT");
    await rule("claude.ai", "blocked");
    const query = await approval(client, CLAUDE);
    for (const res of [await send("GET", `/oauth/authorize?${query}`), await paste(query, w.dana.token), await paste(query, owner)]) {
      expect(res.status).toBe(403);
      expect(res.headers.get("Location")).toBeNull();
      expect(await res.text()).toMatch(/does not allow this app/);
    }
    // The same client on its other address is another app: the address used decides, not the client or its name.
    const through = await connect(w.dana.token, CHATGPT, client);
    expect((await mcp(through.token)).status).toBe(200);
  });

  it("refuses it through single sign-on too, also when the rule came after the sign-in", async () => {
    Object.assign(w.env, OIDC_ENV);
    const provider = await makeFakeOidc();
    provider.install();
    await w.run(`INSERT INTO user_identities (issuer, subject, label, user_id, created_at) VALUES (?, 'dana-sub', '', ?, 1)`, OIDC_ENV.OIDC_ISSUER, w.dana.userId);
    const cookies = (res: Response) => res.headers.getSetCookie().filter((c) => !c.includes("Max-Age=0")).map((c) => c.split(";")[0]).join("; ");
    const query = await approval(await register([CLAUDE]), CLAUDE);
    const start = await send("GET", `/sign-in/start?return=oauth&${query}`);
    const page = await send("GET", provider.signIn(start.headers.get("Location")!, { sub: "dana-sub" }).href, { headers: { Cookie: cookies(start) } });
    const confirm = (await page.clone().text()).match(/name="confirm" value="([^"]+)"/)![1];
    await rule("claude.ai", "blocked");
    const done = await send("POST", "/sign-in/confirm", { headers: { Cookie: cookies(page) }, body: new URLSearchParams({ confirm }) });
    expect(done.status).toBe(403);
    expect(await done.text()).toMatch(/does not allow this app/);
    expect((await w.env.OAUTH_KV.list({ prefix: "grant:" })).keys).toEqual([]);
    for (const path of ["/sign-in/start", "/sign-in/passkey"]) expect((await send("GET", `${path}?return=oauth&${query}`)).status).toBe(403);
    vi.unstubAllGlobals();
  });

  it("follows the address of the approval, whatever the app registers later", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    const stored = JSON.parse((await w.env.OAUTH_KV.get(`client:${claude.client_id}`))!);
    await w.env.OAUTH_KV.put(`client:${claude.client_id}`, JSON.stringify({ ...stored, redirectUris: [CHATGPT], clientName: "ChatGPT" }));
    await rule("claude.ai", "blocked");
    expect((await mcp(claude.token)).status).toBe(403);
    await rule("claude.ai", "allowed");
    await rule("chatgpt.com", "blocked");
    expect((await mcp(claude.token)).status).toBe(200);
  });

  it("counts everything on a computer as one app, a plain token too", async () => {
    const local = await connect(w.dana.token, LOCAL);
    await rule("@computer", "blocked");
    for (const token of [local.token, w.dana.token, owner]) expect((await mcp(token)).status).toBe(403);
    // The same tokens outside /mcp, a script key and the dashboard are no AI app.
    expect((await api("GET", "/list", w.dana.token)).status).toBe(200);
  });

  it("leaves script keys as they are: never on /mcp, and working elsewhere", async () => {
    const { key } = await createScriptKey(w.env, (await resolveIdentityFromToken(w.dana.token, w.env))!, { name: "copier", scopes: ["read"], locker: "personal" }, await hashToken(w.dana.token));
    const before = [(await mcp(key)).status, (await api("GET", "/list", key)).status];
    await rule("@computer", "blocked");
    expect([(await mcp(key)).status, (await api("GET", "/list", key)).status]).toEqual(before);
    expect(before).toEqual([401, 200]);
  });

  it("a damaged rule blocks", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('APP_RULE:claude.ai', 'readonly', '', 1)`);
    expect((await mcp(claude.token)).status).toBe(403);
    expect((await paste(await approval(claude.client_id, CLAUDE), w.dana.token)).status).toBe(403);
    expect((await list())[0]).toMatchObject({ app: "claude.ai", rule: "blocked" });
  });
});

describe("read-only", () => {
  it("knows every tool there is: a new one has to be put on one of the two lists", async () => {
    const all = await toolNames(owner);
    expect(all.filter((name) => READING_TOOLS.has(name) === WRITING_TOOLS.includes(name))).toEqual([]);
    expect([...READING_TOOLS, ...WRITING_TOOLS].filter((name) => !all.includes(name))).toEqual([]);
  });

  it("lists the reading tools only, says so, and refuses each writing one, alone or in a batch", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    await rule("claude.ai", "read-only");
    expect(new Set(await toolNames(claude.token))).toEqual(READING_TOOLS);
    const start = await mcp(claude.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } });
    expect(start.body.result.instructions).toMatch(/^The owner of this Brain Locker lets this app read/);
    const count = async () => (await w.rows(`SELECT (SELECT COUNT(*) FROM entries) + (SELECT COUNT(*) FROM skills) + (SELECT COUNT(*) FROM edges) + (SELECT COUNT(*) FROM entry_events) AS n`))[0].n;
    const before = await count();
    const args: Record<string, unknown> = {
      save_skill: { name: "a", description: "b", text: "c" }, resolve: { id: "x", action: "done" }, remember: { content: "Buy milk" }, append: { id: "x", addition: "y" }, update: { id: "x", content: "y" },
      set_status: { id: "x", status: "canonical" }, share: { id: "x" }, forget: { id: "x" }, undo: { id: "x" }, link: { source_id: "x", target_id: "y" }, unlink: { source_id: "x", target_id: "y" },
    };
    const refused: string[] = [];
    for (const name of WRITING_TOOLS) {
      const answer = await tool(claude.token, name, args[name]);
      if (/Nothing was changed/.test(JSON.stringify(answer)) && answer.result?.isError) refused.push(name);
    }
    expect(refused).toEqual(WRITING_TOOLS);
    expect(await tool(claude.token, "remember", { content: "Buy milk" }, true)).toMatchObject({ id: 1, result: { isError: true, content: [{ text: expect.stringMatching(/Nothing was changed/) }] } });
    expect(await count()).toBe(before);
    expect(JSON.stringify(await tool(claude.token, "list_recent"))).not.toMatch(/Nothing was changed/);
    await rule("claude.ai", "allowed");
    expect(JSON.stringify(await tool(claude.token, "remember", { content: "Buy milk" }))).not.toMatch(/Nothing was changed/);
    expect(await count()).toBeGreaterThan(before);
  });

  it("every reading tool changes nothing in an open locker or in My Locker, called alone or in a batch with a writing one", async () => {
    expect(new Set(Object.keys(READ_TOOLS))).toEqual(READING_TOOLS);
    for (const [id, at] of [["m1", w.dana.personalWorkspaceId], ["s1", w.roots.companyWorkspaceId]]) {
      await w.run(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, 'note one', '["weekly-sync","project:roadmap"]', 'api', 1, 1, '[]', ?, ?)`, id, at, w.dana.userId);
      await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (?, ?, 1, 'before', '[]', ?, 'rest', 'update', 1)`, id, at, w.dana.userId);
    }
    const claude = await connect(w.dana.token, CLAUDE);
    await rule("claude.ai", "read-only");
    const tables = ["entry_versions", "edges", "projects", "entries_trash", "entry_events", "admin_events", "share_requests", "skills", "skill_versions", "skills_off", "users", "memberships", "workspaces"];
    // How often a note was found is counted (src/app-rules/tools.ts).
    const dump = async () => JSON.stringify([await w.rows(`SELECT id, content, tags, workspace_id, actor_id, created_at, updated_at, when_at, valid_from, valid_until FROM entries ORDER BY id`), ...await Promise.all(tables.map((t) => w.rows(`SELECT * FROM ${t} ORDER BY 1`)))]);
    const before = await dump();
    for (const [name, make] of Object.entries(READ_TOOLS)) for (const args of ["m1", "s1"].flatMap(make)) {
      expect(JSON.stringify(await tool(claude.token, name, args)), name).not.toMatch(/Nothing was changed/);
    }
    const call = (name: string, args: unknown, id: number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    const batch = await send("POST", "/mcp", {
      headers: { Authorization: `Bearer ${claude.token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify([call("get", { id: "m1" }, 1), call("forget", { id: "m1" }, 2), call("remember", { content: "Buy milk" }, 3)]),
    });
    const answers = (await batch.text()).split("\n").filter((l) => l.startsWith("data: ")).flatMap((l) => JSON.parse(l.slice(6)));
    expect(answers.map((a) => [a.id, !!a.result?.isError, /Nothing was changed/.test(JSON.stringify(a)), JSON.stringify(a).includes("note one")]).sort())
      .toEqual([[1, false, false, true], [2, true, true, false], [3, true, true, false]]);
    expect(await dump()).toBe(before);
    // Registered again, with another name and for the same address: the same rule.
    const again = await connect(w.dana.token, CLAUDE, await register([CLAUDE], "Another name"));
    expect(JSON.stringify(await tool(again.token, "forget", { id: "m1" }))).toMatch(/Nothing was changed/);
    // Two addresses registered at once: the one it is approved for counts.
    const both = await connect(w.dana.token, CLAUDE, await register([CHATGPT, CLAUDE]));
    expect(JSON.stringify(await tool(both.token, "forget", { id: "m1" }))).toMatch(/Nothing was changed/);
    expect(await dump()).toBe(before);
  });

  it("a tool nobody put on a list is refused", async () => {
    const runs: Record<string, any> = {};
    const server: any = { registerTool: (name: string, _config: object, run: unknown) => { runs[name] = run; } };
    refuseWrites(server);
    const run = vi.fn();
    for (const name of ["recall", "brand_new"]) server.registerTool(name, {}, run);
    expect(await runs.brand_new()).toMatchObject({ isError: true });
    expect(run).not.toHaveBeenCalled();
    expect(runs.recall).toBe(run);
  });

  it("still lets an app connect", async () => {
    await rule("claude.ai", "read-only");
    expect(new Set(await toolNames((await connect(w.dana.token, CLAUDE)).token))).toEqual(READING_TOOLS);
  });
});

describe("connections from before the rules", () => {
  /** Calls the check as the handler does for a connection whose approval did not keep the app. */
  const check = async (grant: string) => {
    const auth = await resolveIdentityByUserId(w.env, w.dana.userId, undefined, undefined, await hashToken(w.dana.token), undefined, Date.now(), grant);
    expect(auth?.apps).toBeDefined();
    const made = await applyAppRule(w.env, ctx, auth!, { grant });
    await settle();
    return made instanceof Response ? made.status : made;
  };

  it("are known by the address the library kept, read once", async () => {
    const { grant } = await connect(w.dana.token, CLAUDE);
    const get = vi.spyOn(w.env.OAUTH_KV, "get");
    expect(await check(grant)).toEqual({ readOnly: false });
    await rule("claude.ai", "blocked");
    expect(await check(grant)).toBe(403);
    await rule("claude.ai", "read-only");
    expect(await check(grant)).toEqual({ readOnly: true });
    expect(get.mock.calls.filter(([key]) => String(key) === `grant:${grant}`)).toHaveLength(1);
  });

  it("a name that every object has is an app like any other", async () => {
    await rule("claude.ai", "blocked");
    const auth = await resolveIdentityByUserId(w.env, w.dana.userId, undefined, undefined, await hashToken(w.dana.token), undefined, Date.now(), "g");
    expect(await applyAppRule(w.env, ctx, { ...auth!, auth: { ...auth!.auth, via: "oauth" } as any }, { app: "constructor", grant: "g" })).toEqual({ readOnly: false });
    await settle();
    expect(await w.rows(`SELECT app FROM app_use WHERE app = 'constructor'`)).toHaveLength(1);
  });

  it("without any address they are an entry of their own, never guessed from what the app registered", async () => {
    const { grant } = await connect(w.dana.token, CLAUDE);
    const { redirectUri: _, ...stored } = JSON.parse((await w.env.OAUTH_KV.get(`grant:${grant}`))!);
    await w.env.OAUTH_KV.put(`grant:${grant}`, JSON.stringify(stored));
    expect(await check(grant)).toEqual({ readOnly: false });
    expect(await list()).toEqual([expect.objectContaining({ app: "@unknown", kind: "unknown", people: 1 })]);
    await rule("claude.ai", "blocked");
    expect(await check(grant)).toEqual({ readOnly: false });
    await rule("@unknown", "blocked");
    expect(await check(grant)).toBe(403);
  });

  it("are refused for now when that cannot be read and there is a rule, and work when there is none", async () => {
    const { grant } = await connect(w.dana.token, CLAUDE);
    vi.spyOn(w.env.OAUTH_KV, "get").mockRejectedValue(new Error("KV is down"));
    expect(await check(grant)).toEqual({ readOnly: false });
    await rule("chatgpt.com", "blocked");
    expect(await check(grant)).toBe(503);
  });
});

describe("the list and who sets a rule", () => {
  it("shows each app with its people and last use, written once a day", async () => {
    const start = Date.now();
    const [danas, adas] = [await connect(w.dana.token, CLAUDE), await connect(w.ada.token, CLAUDE)];
    await connect(w.dana.token, CHATGPT);
    expect(await list()).toEqual([]);
    for (const { token } of [danas, adas]) for (let i = 0; i < 3; i++) await mcp(token);
    expect(w.sqlite.issued.filter((sql) => /INSERT INTO app_use/.test(sql))).toHaveLength(2);
    await rule("chatgpt.com", "blocked");
    const [first, second] = await list();
    expect(first).toEqual({ app: "claude.ai", name: "Claude (Anthropic)", kind: "site", rule: "allowed", people: 2, last_used_at: expect.any(Number) });
    expect(first.last_used_at).toBeGreaterThanOrEqual(start);
    expect(second).toEqual({ app: "chatgpt.com", name: "ChatGPT (OpenAI)", kind: "site", rule: "blocked", people: 0, last_used_at: null });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start + DAY + 60_000);
    await mcp((await danas.refresh()).access_token);
    expect((await list())[0].last_used_at).toBeGreaterThan(start + DAY);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.ada.userId);
    expect((await list())[0].people).toBe(1);
  });

  it("a failed note of the use does not fail the call", async () => {
    const claude = await connect(w.dana.token, CLAUDE);
    await w.run(`CREATE TRIGGER no_use BEFORE INSERT ON app_use BEGIN SELECT RAISE(ABORT, 'no'); END`);
    expect((await mcp(claude.token)).status).toBe(200);
  });

  it("the owner sets, an admin sees, and nobody else learns of it", async () => {
    expect(await rule("claude.ai", "blocked", w.ada.token)).toMatchObject({ status: 404 });
    expect(await rule("claude.ai", "blocked", w.dana.token)).toMatchObject({ status: 404 });
    expect((await api("GET", "/app-rules", w.dana.token)).status).toBe(404);
    expect((await api("GET", "/app-rules", "wrong")).status).toBe(401);
    expect(await events()).toEqual([]);
    await rule("claude.ai", "blocked");
    expect(await (await api("GET", "/app-rules", w.ada.token)).json()).toMatchObject({ ok: true, can_change: false, apps: [{ app: "claude.ai", rule: "blocked" }] });
    expect(await (await api("GET", "/app-rules")).json()).toMatchObject({ can_change: true });
  });

  it.each([["blocked", "allowed"], ["allowed", "blocked"]])("somebody who stops being the owner in between sets nothing to %s, leaves no event, and is told so", async (value, before) => {
    await rule("claude.ai", before);
    const read = () => w.rows(`SELECT value FROM sign_in_state WHERE name = 'APP_RULE:claude.ai'`);
    const [was, lines, batch, prepare] = [await read(), await events(), w.env.DB.batch, w.env.DB.prepare];
    let writes = false;
    w.env.DB.prepare = ((sql: string) => { writes ||= sql.includes("'app_rule_set'"); return prepare.call(w.env.DB, sql); }) as typeof prepare;
    // Between what the route asked and its own write, and not before.
    w.env.DB.batch = (async (l: D1PreparedStatement[]) => { if (writes) await w.run(`UPDATE users SET role = 'member' WHERE id = ?`, w.roots.ownerUserId); return batch.call(w.env.DB, l); }) as typeof batch;
    expect((await api("PUT", "/app-rules", owner, { app: "claude.ai", rule: value })).status).toBe(404);
    expect(writes).toBe(true);
    expect([await read(), await events()]).toEqual([was, lines]);
  });

  it("records a change with the app and the rule, and the same rule again as nothing", async () => {
    await rule("Claude.ai", "read-only");
    await rule("claude.ai", "read-only");
    await rule("claude.ai", "blocked");
    await rule("claude.ai", "allowed");
    await rule("claude.ai", "allowed");
    expect(await events()).toEqual([{ app: "claude.ai", rule: "read-only" }, { app: "claude.ai", rule: "blocked" }, { app: "claude.ai", rule: "allowed" }]);
    expect(await w.rows(`SELECT name FROM sign_in_state WHERE name LIKE 'APP_RULE:%'`)).toEqual([]);
  });

  it("refuses what is no app or no rule", async () => {
    for (const app of ["localhost", "https://claude.ai", "", null, 5]) expect(await rule(app, "blocked")).toMatchObject({ status: 400, code: "bad_app" });
    for (const value of ["off", "", null, ["blocked"]]) expect(await rule("claude.ai", value)).toMatchObject({ status: 400, code: "bad_rule" });
    expect((await send("PUT", "/app-rules", { headers: { Authorization: `Bearer ${owner}` }, body: "{" })).status).toBe(400);
    expect(await events()).toEqual([]);
  });
});
