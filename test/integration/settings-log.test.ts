/** Every change of a setting that counts for everybody is in the activity log, or it does not happen. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { CONFIG_KEY, DEFAULTS, LOGGED_STRINGS } from "../../src/config";
import { SIGN_IN_DEFAULTS, writeSignInSetting } from "../../src/oauth/sign-in-settings";
import { createSession } from "../../src/lib/session";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
let ann: Person;
const changed = async () => (await w.rows(`SELECT actor_id AS who, payload FROM admin_events WHERE event = 'setting_changed' ORDER BY rowid`)).map((r) => [r.who, JSON.parse(r.payload)]);
const patch = (body: unknown, by: Person = w.admin) => w.rest(by, "PATCH", "/config", body);
const reset = (key: string, by: Person = w.admin) => w.rest(by, "DELETE", `/config/${key}`);
/** From now on the activity log takes nothing. */
const breakLog = () => w.run(`CREATE TRIGGER no_log BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'the log is full'); END`);

beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  w = await makeApprovalTeam();
  await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
  ann = await w.person("Ann");
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ann.id);
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

describe("the settings of /config", () => {
  it("one line for each that really changed: who, which, before and after", async () => {
    expect((await patch({ MMR_LAMBDA: 0.42, TIMEZONE: "Europe/Rome", RECENCY_FLOOR: DEFAULTS.RECENCY_FLOOR }, ann)).status).toBe(200);
    expect(await changed()).toEqual(expect.arrayContaining([
      [ann.id, { name: "MMR_LAMBDA", old: DEFAULTS.MMR_LAMBDA, new: 0.42 }], [ann.id, { name: "TIMEZONE", old: "UTC", new: "Europe/Rome" }],
    ]));
    await patch({ MMR_LAMBDA: 0.42 }); // the same again
    expect(await changed()).toHaveLength(2);
    expect((await reset("MMR_LAMBDA")).status).toBe(200);
    await reset("MMR_LAMBDA");
    expect((await changed()).slice(2)).toEqual([[w.admin.id, { name: "MMR_LAMBDA", old: 0.42, new: DEFAULTS.MMR_LAMBDA }]]);
    expect((await patch({ MMR_LAMBDA: 9 })).status).toBe(400);
    expect(await changed()).toHaveLength(3);
  });

  it("is on the Activity page's list, with its values", async () => {
    await patch({ MMR_LAMBDA: 0.42 });
    const { events, activity, rows } = (await w.rest(ann, "GET", "/team/activity?limit=50&offset=0")).body;
    expect(events ?? activity ?? rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: "setting_changed", actor: "Owner", detail: { name: "MMR_LAMBDA", old: DEFAULTS.MMR_LAMBDA, new: 0.42 } }),
    ]));
  });

  it("an address or free text is never in the line, only which setting it was", async () => {
    expect((await patch({ PUSH_CONTACT: "mailto:me@x.test", DASHBOARD_URL: "https://notes.x.test", EMAIL_FROM: "notes@x.test" })).status).toBe(200);
    await reset("EMAIL_FROM");
    expect((await changed()).map(([, p]) => p)).toEqual(expect.arrayContaining([{ name: "PUSH_CONTACT" }, { name: "DASHBOARD_URL" }, { name: "EMAIL_FROM" }]));
    expect(JSON.stringify(await w.rows(`SELECT * FROM admin_events`))).not.toContain("x.test");
  });

  it("a new setting that holds text has to be put in one of the two lists", () => {
    // A list or an object would have to be thought about first.
    expect(Object.values(DEFAULTS).filter((v) => !["string", "number", "boolean"].includes(typeof v))).toEqual([]);
    const texts = Object.entries(DEFAULTS).filter(([, v]) => typeof v === "string").map(([k]) => k);
    const named = ["PUSH_CONTACT", "DASHBOARD_URL", "EMAIL_FROM"]; // an address in each
    expect([...LOGGED_STRINGS, ...named].sort()).toEqual(texts.sort());
  });

  it("nothing is saved when the log cannot be written", async () => {
    await patch({ MMR_LAMBDA: 0.42 });
    const before = await w.env.OAUTH_KV.get(CONFIG_KEY);
    await breakLog();
    for (const res of [await patch({ TOP_K_DEFAULT: 7, TIMEZONE: "Europe/Rome" }), await patch({ TIMEZONE: "Europe/Rome" }), await reset("MMR_LAMBDA")]) {
      expect([400, 503]).toContain(res.status);
      expect(res.body.ok).toBe(false);
    }
    expect((await patch({ TIMEZONE: "Europe/Rome" })).status).toBe(503);
    expect(await w.env.OAUTH_KV.get(CONFIG_KEY)).toBe(before);
  });
});

describe("the sign-in settings", () => {
  it("turning REQUIRE_SSO off is on record, by PATCH and by DELETE", async () => {
    for (const off of [() => patch({ REQUIRE_SSO: "off" }), () => reset("REQUIRE_SSO")]) {
      await writeSignInSetting(w.env, "REQUIRE_SSO", "on");
      expect((await off()).status).toBe(200);
      expect((await changed()).at(-1)).toEqual([w.admin.id, { name: "REQUIRE_SSO", old: "on", new: "off" }]);
    }
    expect(await changed()).toHaveLength(2);
  });

  it("an old value that cannot be read is left out, not guessed", async () => {
    await w.env.OAUTH_KV.put("config:MAX_SIGN_IN_AGE_DAYS", "nonsense");
    expect((await patch({ MAX_SIGN_IN_AGE_DAYS: 7 })).status).toBe(200);
    expect(await changed()).toEqual([[w.admin.id, { name: "MAX_SIGN_IN_AGE_DAYS", new: 7 }]]);
  });

  it("the log says that a change could not be saved, and claims no value for it", async () => {
    const put = vi.spyOn(w.env.OAUTH_KV, "put").mockRejectedValue(new Error("down"));
    expect((await patch({ MAX_SIGN_IN_AGE_DAYS: 7 })).status).toBeGreaterThanOrEqual(500);
    put.mockRestore();
    const { MAX_SIGN_IN_AGE_DAYS: days } = SIGN_IN_DEFAULTS;
    expect((await changed()).map(([, p]) => p)).toEqual([{ name: "MAX_SIGN_IN_AGE_DAYS", old: days, new: 7 }, { name: "MAX_SIGN_IN_AGE_DAYS", new: "save failed" }]);
  });

  it("a failed save of what is on already is not recorded as off, while KV still shows the old value", async () => {
    await writeSignInSetting(w.env, "REQUIRE_SSO", "off");
    const put = vi.spyOn(w.env.OAUTH_KV, "delete").mockRejectedValue(new Error("down"));
    const get = w.env.OAUTH_KV.get;
    // Off is stored. This place still sees the "on" from before.
    (w.env.OAUTH_KV as any).get = async (key: string, ...more: unknown[]) => key === "config:REQUIRE_SSO" ? "on" : (get as any)(key, ...more);
    expect((await patch({ REQUIRE_SSO: "off" })).status).toBeGreaterThanOrEqual(500);
    put.mockRestore();
    expect((await changed()).map(([, p]) => p).filter(p => p.new === "on")).toEqual([]);
    expect((await changed()).at(-1)![1]).toEqual({ name: "REQUIRE_SSO", new: "save failed" });
  });

  it("stay as they are when the log cannot be written", async () => {
    await writeSignInSetting(w.env, "REQUIRE_SSO", "on");
    await breakLog();
    expect([(await patch({ REQUIRE_SSO: "off" })).status, (await reset("REQUIRE_SSO")).status]).toEqual([503, 503]);
    expect(await w.env.OAUTH_KV.get("config:REQUIRE_SSO")).toBe("on");
  });
});

describe("what is saved in the database lands together with its line, or not at all", () => {
  const TABLES = ["app_secrets", "sign_in_state", "scim_token", "workspaces", "team_webhooks"];
  // Without the day a license is needed from: any request may write that down.
  const state = async () => JSON.stringify(await Promise.all(TABLES.map((t) => w.rows(`SELECT * FROM ${t}${t === "sign_in_state" ? " WHERE name <> 'LICENSE_NEEDED_FROM'" : ""} ORDER BY 1`))));
  const owner = (method: string, path: string, body?: unknown) => w.signedIn(w.admin, method, path, body);
  const hook = async () => (await w.row(`SELECT id FROM team_webhooks`))?.id;
  const steps: [string, string, () => Promise<{ status: number }>][] = [
    ["setting_saved", "a saved setting", () => owner("PUT", "/settings/secrets/RESEND_API_KEY", { value: "re_abcdefgh12345678" })],
    ["setting_cleared", "a cleared setting", () => owner("DELETE", "/settings/secrets/RESEND_API_KEY")],
    ["lockers_closed", "a locker switch", () => owner("POST", "/lockers/switch", { which: "teams", on: false })],
    ["scim_token_created", "account sync on", () => owner("POST", "/settings/scim")],
    ["scim_token_revoked", "account sync off", () => owner("DELETE", "/settings/scim")],
    ["team_renamed", "a locker's name", () => owner("POST", "/team/workspaces/rename", { team: w.team, name: "Everyone" })],
    ["team_mode_set", "who may add to a locker", () => owner("POST", "/team/workspaces/mode", { team: w.team, mode: "open" })],
    ["team_webhook_added", "a webhook", () => owner("POST", "/team/webhooks", { team: w.team, format: "generic", url: "https://hooks.example.com/in" })],
    ["team_webhook_removed", "a webhook gone", async () => owner("DELETE", `/team/webhooks?team=${w.team}&id=${await hook()}`)],
    ["automatic_updates_on", "automatic updates", () => owner("POST", "/automatic-updates/switch", { on: true })],
    ["update_copy_saved", "the copy that updates", () => owner("POST", "/automatic-updates/copy", { copy: "somebody/brainlocker", added: false })],
  ];
  it("a switch that is already so writes no line", async () => {
    for (let i = 0; i < 2; i++) expect((await owner("POST", "/lockers/switch", { which: "teams", on: false })).status).toBe(200);
    expect(await w.rows(`SELECT payload FROM admin_events WHERE event = 'lockers_closed'`)).toEqual([{ payload: '{"which":"teams"}' }]);
  });

  it("each of them", async () => {
    for (const [event, name, does] of steps) {
      const before = await state();
      await breakLog();
      const refused = await does().then((r) => r.status, () => 500);
      expect([refused >= 400, await state()], `${name}: without a line`).toEqual([true, before]);
      await w.run(`DROP TRIGGER no_log`);
      const done = await does();
      expect(done.status, `${name}: ${JSON.stringify(done)}`).toBeLessThan(300);
      expect(await state(), name).not.toBe(before);
      expect(await w.rows(`SELECT actor_id AS who FROM admin_events WHERE event = ?`, event), name).toEqual([{ who: w.admin.id }]);
    }
  });
});

describe("what is kept in KV has its line first", () => {
  const owner = (method: string, path: string, body?: unknown) => w.signedIn(w.admin, method, path, body);
  const kv = async () => JSON.stringify([await w.env.OAUTH_KV.get("integrations:notion"), await w.env.OAUTH_KV.get("grant:u:g"), await w.env.OAUTH_KV.get("token:u:g:t"), await w.rows(`SELECT name, ciphertext FROM app_secrets ORDER BY name`)]);
  const log = () => w.rows(`SELECT actor_id AS who, workspace_id AS ws, event, payload FROM admin_events WHERE event LIKE 'integration%' OR event = 'all_apps_disconnected' ORDER BY rowid`);
  const connect = (more = {}) => owner("POST", "/integrations/notion/connect", { token: "ntn_abc", ...more });
  /** Whether it takes access away: then it goes ahead without its line, and says so. */
  const steps: [string, string, () => Promise<{ status: number; body: any }>, unknown, boolean?][] = [
    ["integration_connected", "a connect", () => connect(), { provider: "notion", mirrorWorkspace: "personal" }],
    ["integration_layer_changed", "another locker", () => owner("POST", "/integrations/notion/layer", { workspace: "company" }), { provider: "notion", from: "personal", to: "company" }],
    ["integration_disconnected", "a disconnect", () => owner("POST", "/integrations/notion/disconnect", {}), { provider: "notion" }, true],
    ["all_apps_disconnected", "every AI app", () => owner("POST", "/oauth/revoke-all"), {}, true],
  ];
  beforeEach(async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ object: "user", type: "bot", name: "B", bot: { workspace_name: "Acme" } }), { status: 200 })));
    await w.env.OAUTH_KV.put("grant:u:g", "{}");
    await w.env.OAUTH_KV.put("token:u:g:t", "{}");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("each of them, or it does not happen", async () => {
    for (const [event, name, does, payload, ends] of steps) {
      const [before, lines] = [await kv(), (await log()).length];
      if (!ends) {
        await breakLog();
        const refused = await does().then((r) => r.status, () => 500);
        expect([refused >= 500, await kv()], `${name}: without a line`).toEqual([true, before]);
        await w.run(`DROP TRIGGER no_log`);
      }
      const done = await does();
      expect(done.status, `${name}: ${JSON.stringify(done)}`).toBe(200);
      expect(done.body, name).not.toHaveProperty("logged");
      expect(await kv(), name).not.toBe(before);
      expect((await log()).slice(lines).map((r) => [r.who, r.event, JSON.parse(r.payload)]), name).toEqual([[w.admin.id, event, payload]]);
    }
  });

  it("a reconnect to another locker has both lines or none", async () => {
    await connect({ workspace: "company", team: w.team });
    const before = await kv();
    await w.run(`CREATE TRIGGER no_second BEFORE INSERT ON admin_events WHEN NEW.event = 'integration_layer_changed' BEGIN SELECT RAISE(ABORT, 'full'); END`);
    await connect({ workspace: "personal" }).catch(() => {});
    expect([await kv(), (await log()).length]).toEqual([before, 1]);
    await w.run(`DROP TRIGGER no_second`);
    expect((await connect({ workspace: "personal" })).status).toBe(200);
    expect((await log()).slice(1).map((r) => r.event)).toEqual(["integration_connected", "integration_layer_changed"]);
  });

  it("a connection that is gone at the second look is not given another locker, also when it is back at the write", async () => {
    await connect();
    const [before, lines] = [await kv(), (await log()).length], get = w.env.OAUTH_KV.get.bind(w.env.OAUTH_KV) as any;
    let looks = 0;
    const spy = vi.spyOn(w.env.OAUTH_KV, "get").mockImplementation((async (key: string, ...more: unknown[]) => (key === "integrations:notion" && ++looks === 2 ? null : get(key, ...more))) as any);
    expect(await owner("POST", "/integrations/notion/layer", { workspace: "company" })).toMatchObject({ status: 404, body: { code: "not_connected" } });
    spy.mockRestore();
    expect(looks).toBe(2);
    expect([await kv(), (await log()).length]).toEqual([before, lines]);
  });

  const other = async (more = {}) => { const now = JSON.parse((await w.env.OAUTH_KV.get("integrations:notion"))!); return JSON.stringify({ ...now, credentials: { token: "", secretId: "another" }, ...more }); };

  it("another connection made meanwhile is not given another locker, before the line or after it", async () => {
    const get = w.env.OAUTH_KV.get.bind(w.env.OAUTH_KV) as any;
    // The second look is the one before the line, the third and fourth are those of the write.
    for (const [at, lines] of [[2, 0], [3, 1], [4, 1]]) for (const account of ["the same account", "another account"]) {
      await connect();
      const [made, had] = [await other(account === "another account" ? { createdAt: 5 } : {}), (await log()).length];
      let looks = 0;
      const spy = vi.spyOn(w.env.OAUTH_KV, "get").mockImplementation((async (key: string, ...rest: unknown[]) => {
        if (key === "integrations:notion" && ++looks === at) await w.env.OAUTH_KV.put(key, made);
        return get(key, ...rest);
      }) as any);
      expect(await owner("POST", "/integrations/notion/layer", { workspace: "company" }), `look ${at}`).toMatchObject({ status: 409, body: { code: "changed" } });
      spy.mockRestore();
      expect([await w.env.OAUTH_KV.get("integrations:notion"), (await log()).length - had], `look ${at}`).toEqual([made, lines]);
    }
  });

  it("a record from before, whose secret moves with this very write, is still the same connection", async () => {
    await connect();
    await w.env.OAUTH_KV.put("integrations:notion", await other({ credentials: { token: "ntn_abc" }, updatedAt: Date.now() + 1000 }));
    expect(await owner("POST", "/integrations/notion/layer", { workspace: "company" })).toMatchObject({ status: 200, body: { changed: true } });
    const now = JSON.parse((await w.env.OAUTH_KV.get("integrations:notion"))!);
    expect([now.config.mirrorWorkspace, now.credentials.token, typeof now.credentials.secretId]).toEqual(["company", "", "string"]);
  });

  it("a disconnect leaves another connection that was made while the secret was removed, with its line or without", async () => {
    for (const full of [false, true]) {
      await connect();
      if (full) await breakLog();
      const made = await other(), db = w.env.DB as any, batch = db.batch;
      db.batch = async (all: { sourceSql?(): string }[]) => {
        const done = await batch.call(db, all);
        if (all.some((s) => s.sourceSql?.().includes("UPDATE app_secrets SET ciphertext = ''"))) await w.env.OAUTH_KV.put("integrations:notion", made);
        return done;
      };
      const res = await owner("POST", "/integrations/notion/disconnect", {});
      db.batch = batch;
      expect(res).toMatchObject({ status: 409, body: { ok: false, code: "changed" } });
      expect(res.body.logged, "says that the line is missing").toBe(full ? false : undefined);
      expect(await w.env.OAUTH_KV.get("integrations:notion")).toBe(made);
      expect(await w.rows(`SELECT name FROM app_secrets WHERE ciphertext <> ''`)).toEqual([]); // The one that was looked at is over.
    }
  });

  it("the line about every AI app comes first, and one that stayed or a run that was cut off gets a line of its own", async () => {
    const lines = async () => (await log()).map((r) => JSON.parse(r.payload));
    const remove = w.env.OAUTH_KV.delete.bind(w.env.OAUTH_KV);
    const spy = vi.spyOn(w.env.OAUTH_KV, "delete").mockImplementation(async (key: any) => { if (key === "grant:u:g") throw new Error("down"); return remove(key); });
    expect((await owner("POST", "/oauth/revoke-all")).body).toEqual({ ok: false, revoked: 1, failed: 1 });
    expect(await lines()).toEqual([{}, { incomplete: true }]);
    spy.mockRestore();
    const cut = vi.spyOn(w.env.OAUTH_KV, "list").mockRejectedValue(new Error("down"));
    expect((await owner("POST", "/oauth/revoke-all").catch(() => ({ status: 500 }))).status).toBe(500);
    cut.mockRestore();
    expect(await lines()).toEqual([{}, { incomplete: true }, {}, { incomplete: true }]);
    expect((await owner("POST", "/oauth/revoke-all")).body).toEqual({ ok: true, revoked: 1, failed: 0 });
    expect(await lines()).toHaveLength(5);
  });

  it("says which of the two went wrong, and why nothing was done", async () => {
    await connect();
    await breakLog();
    expect(await owner("POST", "/integrations/notion/layer", { workspace: "company" })).toMatchObject({ status: 503, body: { ok: false, code: "not_logged" } });
    await w.run(`CREATE TRIGGER no_wipe BEFORE UPDATE ON app_secrets BEGIN SELECT RAISE(ABORT, 'full'); END`);
    expect(await owner("POST", "/integrations/notion/disconnect", {})).toMatchObject({ status: 503, body: { ok: false, code: "still_connected" } });
  });

  it("taking access away does not wait for the log, and says that it is not in there", async () => {
    await connect();
    await breakLog();
    expect(await owner("POST", "/integrations/notion/disconnect", {})).toMatchObject({ status: 200, body: { ok: true, done: true, logged: false } });
    expect(await w.env.OAUTH_KV.get("integrations:notion")).toBeNull();
    expect(await w.rows(`SELECT name FROM app_secrets WHERE ciphertext <> ''`)).toEqual([]);
    expect(await owner("POST", "/oauth/revoke-all")).toEqual({ status: 200, body: { ok: true, revoked: 2, failed: 0, logged: false } });
    expect([await w.env.OAUTH_KV.get("grant:u:g"), await w.env.OAUTH_KV.get("token:u:g:t")]).toEqual([null, null]);
  });

  it("with every write refused, as when the daily limit is used up, the owner still disconnects the AI apps", async () => {
    // Signed in before it happens. From then on nothing at all can be written.
    await owner("GET", "/team/me");
    const session = `${(await createSession(w.env, w.admin.id, "oidc"))!.cookie.split(";")[0]}`;
    const [batch, prepare] = [w.env.DB.batch.bind(w.env.DB), w.env.DB.prepare.bind(w.env.DB)];
    const full = async () => { throw new Error("D1_ERROR: Exceeded D1's free tier daily row write limit"); };
    const writes = new WeakSet<object>();
    const wrap = (st: any): any => { writes.add(st); st.run = st.all = st.first = st.raw = full; const bind = st.bind?.bind(st); if (bind) st.bind = (...a: unknown[]) => wrap(bind(...a)); return st; };
    w.env.DB.prepare = ((sql: string) => (/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql) ? wrap(prepare(sql)) : prepare(sql))) as any;
    w.env.DB.batch = ((all: any[]) => (all.some((st) => writes.has(st)) ? full() : batch(all))) as any;
    const how: Record<string, Record<string, string>> = { session: { Cookie: session, "X-SB-Session": "1", Origin: "http://localhost" }, "the main token": { Authorization: `Bearer ${w.admin.token}` } };
    for (const [name, headers] of Object.entries(how)) {
      await w.env.OAUTH_KV.put("grant:u:g", "{}");
      await w.env.OAUTH_KV.put("token:u:g:t", "{}");
      expect(await w.send("POST", "/oauth/revoke-all", headers), name).toEqual({ status: 200, body: { ok: true, revoked: 2, failed: 0, logged: false } });
      // Without the saved moment a refresh under way could bring one back, so this one also says that it did not all work.
      expect(await w.send("POST", "/sign-in/disconnect-token-tools", headers), name).toMatchObject({ status: 200, body: { toolsFailed: true, logged: false } });
    }
  });

  it("no line for a change that was refused", async () => {
    await connect();
    const lines = (await log()).length;
    const ben = await w.person("Ben");
    for (const [path, body] of [["/oauth/revoke-all", undefined], ["/integrations/notion/layer", { workspace: "company" }], ["/integrations/notion/disconnect", {}], ["/integrations/notion/connect", { token: "x" }]] as const) {
      expect((await w.rest(ben, "POST", path, body)).status, path).toBe(403);
    }
    expect((await w.rest(ann, "POST", "/oauth/revoke-all")).status).toBe(403); // an admin who is not the owner
    await owner("POST", "/integrations/notion/layer", { workspace: "personal" }); // as it is
    expect((await log()).length).toBe(lines);
  });
});
