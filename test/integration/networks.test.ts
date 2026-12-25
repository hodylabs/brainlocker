/** The networks the owner allows: whom the list stops, whom it never stops, and that the owner cannot lock themselves out. The real Worker, OAuth library, passkeys and SQLite. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { forgetNetworks } from "../../src/networks/check";
import { Authenticator } from "../helpers/fake-authenticator";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";
import { scanAllRoutes } from "../helpers/route-scan";

const ORIGIN = "https://brain.example";
const [OFFICE, HOME, V6] = ["203.0.113.5", "198.51.100.7", "2001:db8:1:2:aaaa::1"];
const LIST = [{ range: "203.0.113.0/24", note: "Office" }];
const VERIFIER = "v".repeat(64);
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const SETUP = "a-one-time-code-of-at-least-32-characters";

let w: NotifyWorld;
let owner: string;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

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
  await Promise.all(pending);
  vi.useRealTimers();
  vi.restoreAllMocks();
  await w.sqlite.close();
});

const send = (method: string, path: string, from: string | null, headers: Record<string, string> = {}, body?: BodyInit) =>
  worker.fetch(new Request(new URL(path, ORIGIN), { method, redirect: "manual", headers: { ...(from && { "CF-Connecting-IP": from }), ...headers }, body }), w.env, ctx);
const api = async (method: string, path: string, from: string | null, token = owner, body?: unknown) => {
  const res = await send(method, path, from, { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body === undefined ? undefined : JSON.stringify(body));
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
};
const put = (on: unknown, networks: unknown, from: string | null = OFFICE, token = owner) => api("PUT", "/networks", from, token, { on, networks });
const turnOn = async (list = LIST, from = OFFICE) => expect((await put(true, list, from)).status).toBe(200);
const events = async () => (await w.rows(`SELECT event, payload FROM admin_events WHERE event LIKE 'networks%' ORDER BY rowid`)).map((r) => [r.event, JSON.parse(r.payload)]);
const refusedFrom = (address: string) => ({ status: 403, body: { ok: false, code: "network_not_allowed", error: expect.stringMatching(new RegExp(`you have now: ${address.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}$`)) } });

/** Somebody's dashboard, signed in with a passkey. */
class Browser {
  cookie = "";
  readonly device = new Authenticator(ORIGIN);
  async post(path: string, from: string, body: unknown = {}, token?: string) {
    const res = await send("POST", path, from, { "X-SB-Session": "1", Origin: ORIGIN, "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }), ...(this.cookie && { Cookie: this.cookie }) }, JSON.stringify(body));
    for (const line of res.headers.getSetCookie()) if (line.startsWith("__Host-") && !line.includes("Max-Age=0")) this.cookie = [this.cookie, line.split(";")[0]].filter(Boolean).join("; ");
    return { status: res.status, body: (await res.json()) as any };
  }
  async enrol(from: string, by: { invite?: string; token?: string }) {
    const made = await this.post("/sign-in/passkey/new", from, { invite: by.invite }, by.token);
    return made.status === 200 ? this.post("/sign-in/passkey/save", from, { invite: by.invite, response: this.device.create(made.body.options) }, by.token) : made;
  }
  async me(from: string) {
    const res = await send("GET", "/team/me", from, { "X-SB-Session": "1", Cookie: this.cookie });
    return { status: res.status, body: (await res.json()) as any };
  }
}
async function danaInBrowser() {
  const { body } = await api("POST", "/team/members/invite", OFFICE, owner, { id: w.dana.userId });
  const browser = new Browser();
  expect((await browser.enrol(OFFICE, { invite: new URL(body.link).searchParams.get("invite")! })).status).toBe(201);
  expect((await browser.me(OFFICE)).status).toBe(200);
  return browser;
}
async function authorizeQuery(from: string | null) {
  const made = await send("POST", "/oauth/register", from, { "Content-Type": "application/json" }, JSON.stringify({ redirect_uris: [CLAUDE], client_name: "Claude", token_endpoint_auth_method: "none" }));
  const { client_id } = (await made.json()) as any;
  const code_challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER))).toString("base64url");
  return new URLSearchParams({ response_type: "code", client_id, redirect_uri: CLAUDE, state: "s", scope: "read", code_challenge, code_challenge_method: "S256" });
}

describe("while it is off", () => {
  it("every address and none works, a saved list too, and a request runs no statement more", async () => {
    const before = w.sqlite.issued.length;
    for (const from of [OFFICE, HOME, null, "nonsense"]) expect((await api("GET", "/list", from, w.dana.token)).status).toBe(200);
    // Only as a column of the identity read.
    expect(w.sqlite.issued.slice(before).filter((sql) => /'NETWORKS'/.test(sql) && !/FROM users u/.test(sql))).toEqual([]);
    expect((await put(false, LIST, HOME)).status).toBe(200);
    expect((await api("GET", "/list", HOME, w.dana.token)).status).toBe(200);
  });

  it("a sign-in step reads the list once a minute at most, and goes on when it cannot be read", async () => {
    const reads = () => w.sqlite.issued.filter((sql) => /^SELECT value FROM sign_in_state WHERE name = 'NETWORKS'/.test(sql)).length;
    await danaInBrowser();
    for (let i = 0; i < 3; i++) await new Browser().post("/sign-in/passkey/start", HOME);
    expect(reads()).toBe(1);
    forgetNetworks(w.env);
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { if (/^SELECT value FROM sign_in_state WHERE name = 'NETWORKS'/.test(sql)) throw new Error("D1 is down"); return prepare(sql); });
    expect((await new Browser().post("/sign-in/passkey/start", HOME)).status).toBe(200);
  });
});

describe("somebody who turns it on while the owner says a family uses this", () => {
  it("is told so, and nothing is saved; off can always be saved", async () => {
    const db = w.env.DB as any, batch = db.batch;
    db.batch = async (list: { sourceSql?(): string }[]) => {
      if (list.some((s) => /INSERT INTO sign_in_state[^]*NETWORKS/.test(s.sourceSql?.() ?? ""))) {
        db.batch = batch;
        await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 1)`);
      }
      return batch.call(db, list);
    };
    expect(await put(true, LIST)).toMatchObject({ status: 409, body: { code: "family_not_company" } });
    expect([await events(), await w.rows(`SELECT 1 FROM sign_in_state WHERE name = 'NETWORKS'`)]).toEqual([[], []]);
    expect((await put(false, LIST)).status).toBe(200);
    expect(await events()).toEqual([["networks_changed", { count: 1 }]]);
  });
});

describe("while it is on", () => {
  it("stops the dashboard elsewhere, says the address, and keeps the session for when they are back", async () => {
    const dana = await danaInBrowser();
    await turnOn();
    expect((await dana.me(OFFICE)).status).toBe(200);
    expect(await dana.me(HOME)).toEqual(refusedFrom(HOME));
    expect(await dana.me(V6)).toEqual(refusedFrom(V6));
    expect((await dana.me("::ffff:203.0.113.9")).status).toBe(200);
    expect((await dana.me(OFFICE)).status).toBe(200);
    // Signing out always works.
    expect((await dana.post("/sign-in/out", HOME)).status).toBe(200);
    expect((await dana.me(OFFICE)).status).toBe(401);
  });

  it("takes the address from CF-Connecting-IP and from nothing else", async () => {
    await turnOn();
    for (const header of ["X-Forwarded-For", "X-Real-IP", "True-Client-IP", "CF-Connecting-IPv6", "CF-Pseudo-IPv4", "Forwarded"]) {
      expect((await send("GET", "/list", HOME, { Authorization: `Bearer ${w.dana.token}`, [header]: OFFICE })).status).toBe(403);
      expect((await send("GET", "/list", null, { Authorization: `Bearer ${w.dana.token}`, [header]: OFFICE })).status).toBe(403);
    }
    for (const from of [null, "nonsense", `${OFFICE}, ${HOME}`]) expect(await api("GET", "/list", from, w.dana.token)).toEqual(refusedFrom("unknown"));
  });

  it("stops script keys and tokens, each only once it is a good one", async () => {
    const dana = await danaInBrowser();
    const key = (await dana.post("/script-keys", OFFICE, { name: "copier", scopes: ["read"], locker: "personal" })).body.key;
    await turnOn();
    for (const token of [key, w.dana.token, owner]) {
      expect((await api("GET", "/list", OFFICE, token)).status).toBe(200);
      expect(await api("GET", "/list", HOME, token)).toEqual(refusedFrom(HOME));
    }
    // Whoever has nothing learns nothing about the list.
    expect((await api("GET", "/list", HOME, "wrong")).status).toBe(401);
    expect((await api("GET", "/list", HOME, `${key}x`)).status).toBe(401);
  });

  it("stops every route there is, however its path is written, for the owner's token and a session, and changes nothing", async () => {
    const dana = await danaInBrowser();
    await turnOn();
    // Pages and steps that answer before anybody is known, and whether updates are on. The list stops the sign-in steps itself (below).
    const OPEN = /^\w+ \/(health|setup|sign-in|scim\/v2|oauth)\b|^GET \/automatic-updates$/;
    const pathOf = (r: string) => r.replace(":provider/:action", "notion/connect").replace(":id/:action", "x/approve").replace(/:[a-z]+/g, "1").replace("capsules/*", "capsules/core").replaceAll("*", "x");
    const routes = [...new Set(scanAllRoutes().found)];
    const dump = async () => JSON.stringify(await Promise.all(["entries", "entry_events", "admin_events", "users", "memberships", "workspaces", "sign_in_state", "export_tokens"].map((t) => w.rows(`SELECT * FROM ${t}`))));
    const before = await dump();
    const reached: string[] = [];
    for (const route of routes.filter((r) => !OPEN.test(r))) {
      const [method, path] = pathOf(route).split(" ");
      const body = method === "GET" || method === "HEAD" ? undefined : "{}";
      for (const written of [path, `${path}/`, `/${path}`, `${path};x`, path.replace(/^\/(\w)/, (_m, c: string) => `/%${c.charCodeAt(0).toString(16)}`), `${path}?CF-Connecting-IP=${OFFICE}`]) {
        for (const headers of [{ Authorization: `Bearer ${owner}` }, { Cookie: dana.cookie, "X-SB-Session": "1", Origin: ORIGIN }] as Record<string, string>[]) {
          const res = await worker.fetch(new Request(`${ORIGIN}${written}`, { method, redirect: "manual", headers: { "CF-Connecting-IP": HOME, "Content-Type": "application/json", ...headers }, body }), w.env, ctx);
          // Any other spelling is a path nobody knows, and so is Family Controls to a token.
          if (res.status !== 403 && ((written === path && !path.startsWith("/family")) || res.status !== 404)) reached.push(`${route} as ${written}: ${res.status}`);
        }
      }
    }
    expect(routes.length).toBeGreaterThan(150);
    expect(reached).toEqual([]);
    expect(await dump()).toBe(before);
  });

  it("never stops AI apps, export tokens, account sync or public pages", async () => {
    const query = await authorizeQuery(OFFICE);
    const approved = await send("POST", `/oauth/authorize?${query}`, OFFICE, {}, new URLSearchParams({ password: w.dana.token }));
    const code = new URL(approved.headers.get("Location")!).searchParams.get("code")!;
    const dana = await danaInBrowser();
    const exporting = await api("POST", "/export-tokens", OFFICE, owner, { name: "copy", teams: [w.roots.companyWorkspaceId] });
    expect(exporting.status, JSON.stringify(exporting.body)).toBe(201);
    await turnOn();
    const exchange = (params: Record<string, string>) => send("POST", "/oauth/token", HOME, {}, new URLSearchParams({ client_id: query.get("client_id")!, ...params }));
    const tokens = (await (await exchange({ grant_type: "authorization_code", code, redirect_uri: CLAUDE, code_verifier: VERIFIER })).json()) as any;
    const renewed = (await (await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json()) as any;
    for (const token of [tokens.access_token, renewed.access_token, w.dana.token]) {
      const res = await send("POST", "/mcp", HOME, { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      expect(res.status).toBe(200);
    }
    expect((await send("GET", "/export", HOME, { Authorization: `Bearer ${exporting.body.token}` })).status).toBe(200);
    for (const path of ["/health", "/sign-in/options", "/setup", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server"]) {
      const [there, here] = [await send("GET", path, HOME), await send("GET", path, OFFICE)];
      expect([path, there.status]).toEqual([path, here.status]);
      expect(there.status).not.toBe(403);
    }
    // Account sync answers for itself: a wrong token is a 401 from anywhere.
    expect((await send("GET", "/scim/v2/Users", HOME, { Authorization: "Bearer nope" })).status).toBe((await send("GET", "/scim/v2/Users", OFFICE, { Authorization: "Bearer nope" })).status);
    expect((await dana.me(HOME)).status).toBe(403);
  });

  it("stops approving an AI app, on the page and after the form is sent", async () => {
    await turnOn();
    const query = await authorizeQuery(HOME);
    for (const res of [
      await send("GET", `/oauth/authorize?${query}`, HOME), await send("POST", `/oauth/authorize?${query}`, HOME, {}, new URLSearchParams({ password: owner })),
      await send("GET", `/sign-in/passkey?return=oauth&${query}`, HOME),
    ]) {
      expect(res.status).toBe(403);
      expect(res.headers.get("Content-Type")).toMatch(/text\/html/);
      expect(await res.text()).toContain(HOME);
    }
    expect((await w.env.OAUTH_KV.list({ prefix: "grant:" })).keys).toEqual([]);
    expect((await send("GET", `/oauth/authorize?${query}`, OFFICE)).status).toBe(200);
  });

  it("an approval is refused rather than let through when the list cannot be read", async () => {
    await turnOn();
    const query = await authorizeQuery(HOME);
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { if (/^SELECT name, value FROM sign_in_state/.test(sql)) throw new Error("D1 is down"); return prepare(sql); });
    await expect(send("POST", `/oauth/authorize?${query}`, HOME, {}, new URLSearchParams({ password: owner }))).rejects.toThrow("D1 is down");
    expect((await w.env.OAUTH_KV.list({ prefix: "grant:" })).keys).toEqual([]);
  });

  it("stops signing in with a passkey, an invite or the setup code, and uses none of them up", async () => {
    const dana = await danaInBrowser();
    const { body } = await api("POST", "/team/members/invite", OFFICE, owner, { id: w.ada.userId });
    const invite = new URL(body.link).searchParams.get("invite")!;
    w.env.SETUP_CODE = SETUP;
    await turnOn();
    dana.cookie = "";
    for (const path of ["start", "finish", "new", "save"]) expect(await dana.post(`/sign-in/passkey/${path}`, HOME, { invite })).toEqual(refusedFrom(HOME));
    for (const path of ["start", "finish"]) expect(await dana.post(`/setup/${path}`, HOME, { code: SETUP })).toEqual(refusedFrom(HOME));
    expect((await send("GET", `/sign-in/passkey?invite=${invite}`, HOME)).status).toBe(403);
    for (const step of [["GET", "/sign-in/start"], ["GET", "/sign-in/callback"], ["POST", "/sign-in/confirm"], ["POST", "/sign-in/passkey/tool"]]) {
      expect([step, (await send(step[0]!, step[1]!, HOME)).status]).toEqual([step, 403]);
    }
    expect((await new Browser().enrol(OFFICE, { invite })).status).toBe(201);
    expect((await dana.post("/setup/start", OFFICE, { code: SETUP })).status).toBe(200);
  });

  it("a damaged entry in the list refuses, and does not break the answer", async () => {
    const save = (value: string) => w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', ?, '', 1)`, value);
    for (const entry of ["null", "7", '"x"', "{}", '{"range":7,"note":""}']) {
      await save(`{"on":true,"list":[${entry}]}`);
      expect(await api("GET", "/networks", OFFICE), entry).toMatchObject({ status: 403, body: { code: "network_not_allowed" } });
    }
    // Off can still be read, so it stays off.
    await save(`{"on":false,"list":[null]}`);
    expect(await api("GET", "/networks", OFFICE)).toMatchObject({ status: 200, body: { on: false, networks: [] } });
  });

  it("a damaged row refuses everybody, until Cloudflare turns it off", async () => {
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', '{"on":', '', 1)`);
    expect((await api("GET", "/networks", OFFICE)).status).toBe(403);
    w.env.ALLOWED_NETWORKS = " Off ";
    expect(await api("GET", "/networks", OFFICE)).toMatchObject({ status: 200, body: { on: true, networks: [], off_by_cloudflare: true } });
    await turnOn();
    delete w.env.ALLOWED_NETWORKS;
    expect((await api("GET", "/networks", OFFICE)).status).toBe(200);
  });
});

describe("the list", () => {
  it("cannot leave the owner out, in any way", async () => {
    for (const [list, from] of [[[], OFFICE], [LIST, HOME], [[{ range: "2001:db8:1:2::/64" }], OFFICE], [LIST, V6]] as const) {
      expect(await put(true, list, from)).toMatchObject({ status: 409, body: { code: "own_address_missing", address: from, error: expect.stringContaining(from) } });
    }
    for (const from of [null, "nonsense"]) expect(await put(true, LIST, from)).toMatchObject({ status: 409, body: { code: "own_address_missing", address: null } });
    expect(await events()).toEqual([]);
    await turnOn();
    expect((await put(true, [{ range: HOME }], OFFICE)).status).toBe(409);
    expect((await api("GET", "/list", OFFICE)).status).toBe(200);
    // Also while Cloudflare has it off: that may end at any moment.
    w.env.ALLOWED_NETWORKS = "off";
    expect((await put(true, LIST, HOME)).status).toBe(409);
  });

  it("ALLOWED_NETWORKS=off lets the owner back in to correct it, and no other value does", async () => {
    await turnOn();
    for (const value of ["", "on", "false"]) {
      w.env.ALLOWED_NETWORKS = value;
      expect((await api("GET", "/networks", HOME)).status).toBe(403);
    }
    w.env.ALLOWED_NETWORKS = "off";
    expect((await api("GET", "/networks", HOME)).body).toMatchObject({ on: true, off_by_cloudflare: true, address: HOME });
    expect((await send("GET", `/oauth/authorize?${await authorizeQuery(HOME)}`, HOME)).status).toBe(200);
    expect((await put(true, [...LIST, { range: HOME, note: "Home" }], HOME)).status).toBe(200);
    delete w.env.ALLOWED_NETWORKS;
    expect((await api("GET", "/networks", HOME)).status).toBe(200);
  });

  it("is kept in one way of writing, each range once, and overlaps are fine", async () => {
    const list = [{ range: "203.0.113.77/24", note: " Office\n " }, { range: "::ffff:203.0.113.0/120" }, { range: "203.0.113.5" }, { range: "2001:DB8:1:2:3::/64", note: null }];
    const saved = await put(true, list);
    expect(saved).toEqual({ status: 200, body: {
      ok: true, can_change: true, on: true, networks: [{ range: "203.0.113.0/24", note: "Office" }, { range: "203.0.113.5", note: "" }, { range: "2001:db8:1:2::/64", note: "" }],
      max: 50, address: OFFICE, suggested: OFFICE, off_by_cloudflare: false,
    } });
    expect((await api("GET", "/networks", V6)).body).toMatchObject({ address: V6, suggested: "2001:db8:1:2::/64" });
  });

  it("refuses what is no network, everything at once, too many and a key in a note", async () => {
    for (const range of ["", "office", "203.0.113.5/33", "fe80::1%eth0", 5, null]) expect(await put(false, [{ range }])).toMatchObject({ status: 400, body: { code: "bad_range" } });
    for (const range of ["0.0.0.0/0", "::/0", "::ffff:0:0/96", "10.1.2.3/0"]) expect(await put(true, [{ range }])).toMatchObject({ status: 400, body: { code: "bad_range", error: expect.stringMatching(/every address/) } });
    for (const networks of [undefined, {}, "203.0.113.5"]) expect(await put(false, networks)).toMatchObject({ status: 400, body: { code: "bad_networks" } });
    for (const on of [undefined, "on", 1]) expect(await put(on, LIST)).toMatchObject({ status: 400, body: { code: "bad_on" } });
    for (const note of ["x".repeat(101), 5]) expect(await put(false, [{ range: OFFICE, note }])).toMatchObject({ status: 400, body: { code: "bad_note" } });
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ range: `10.0.${i}.0/24` }));
    expect((await put(false, many(50))).status).toBe(200);
    expect((await put(false, [...many(50), ...many(50)])).status).toBe(200);
    expect(await put(false, many(51))).toMatchObject({ status: 400, body: { code: "too_many_networks" } });
    expect((await put(false, [{ range: OFFICE, note: `ghp_${"a1B2c3D4e5F6".repeat(3)}` }])).status).toBe(422);
  });

  it("records what changed, once, and no address", async () => {
    await put(false, LIST);
    await put(true, LIST);
    await put(true, LIST);
    await put(true, [...LIST, { range: HOME }]);
    await put(false, LIST);
    expect(await events()).toEqual([["networks_changed", { count: 1 }], ["networks_on", {}], ["networks_changed", { count: 2 }], ["networks_changed", { count: 1 }], ["networks_off", {}]]);
  });

  it.each([["on", false], ["off", true]])("somebody who stops being the owner in between turns it %s for nobody, leaves no event, and is told so", async (_, before) => {
    if (before) await turnOn();
    const [was, lines, batch] = [await w.rows(`SELECT value FROM sign_in_state WHERE name = 'NETWORKS'`), await events(), w.env.DB.batch];
    const prepare = w.env.DB.prepare;
    let writes = false;
    w.env.DB.prepare = ((sql: string) => { writes ||= /INSERT INTO sign_in_state[^]*'NETWORKS'/.test(sql); return prepare.call(w.env.DB, sql); }) as typeof prepare;
    // Between what the route asked and its own write, and not before.
    w.env.DB.batch = (async (l: D1PreparedStatement[]) => { if (writes) await w.run(`UPDATE users SET role = 'member' WHERE id = ?`, w.roots.ownerUserId); return batch.call(w.env.DB, l); }) as typeof batch;
    expect((await put(!before, LIST)).status).toBe(404);
    expect(writes).toBe(true);
    expect([await w.rows(`SELECT value FROM sign_in_state WHERE name = 'NETWORKS'`), await events()]).toEqual([was, lines]);
  });

  it("the owner changes it, an admin sees it, and nobody else learns of it", async () => {
    await turnOn();
    for (const { token } of [w.ada, w.dana]) expect((await put(false, [], OFFICE, token)).status).toBe(404);
    expect((await api("GET", "/networks", OFFICE, w.dana.token)).status).toBe(404);
    expect((await api("GET", "/networks", OFFICE, "wrong")).status).toBe(401);
    expect((await api("GET", "/networks", OFFICE, w.ada.token)).body).toMatchObject({ ok: true, can_change: false, on: true, networks: LIST });
    expect((await api("GET", "/config", OFFICE)).body.config).not.toHaveProperty("NETWORKS");
  });
});
