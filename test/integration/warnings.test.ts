/** Warnings about odd activity (src/warnings/): who may set them, what each kind finds and leaves alone, and what the owner is told. Real SQL. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
// The push library needs real keys of a device; what is sent is read here instead.
vi.mock("../../src/push/crypto", async (orig) => ({
  ...(await orig<typeof import("../../src/push/crypto")>()),
  encryptWebPush: vi.fn(async ({ plaintext }: { plaintext: Uint8Array }) => ({ body: plaintext })),
}));
vi.mock("../../src/push/vapid", async (orig) => ({
  ...(await orig<typeof import("../../src/push/vapid")>()),
  vapidAuthHeader: vi.fn(async () => "test"),
}));
import worker from "../../src/index";
import { DEFAULTS } from "../../src/config";
import { drainOutbox, enqueueNotice, type DrainBudget } from "../../src/notify/outbox";
import { describe as describe_ } from "../../src/notify/text";
import { sealWebhook } from "../../src/notify/webhooks";
import { runHourlyWork } from "../../src/runtime/hourly";
import { WARNING_KINDS, type WarningKind } from "../../src/warnings/known";
import { makeNotifyWorld, requestIn, subscribe, type NotifyWorld, type Person } from "../helpers/notify-env";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ORIGIN = "https://brain.example";
const NOW = Date.UTC(2026, 5, 10, 12, 30);
const LONG_AGO = NOW - 60 * DAY;

let w: NotifyWorld;
let owner: string;
let mails: { to: string[]; subject: string; text: string; html: string }[];
let hooks: string[];
let pending: Promise<unknown>[];
let n = 0;
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

const call = async (method: string, path: string, token = w.env.AUTH_TOKEN!, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { ...(token && { Authorization: `Bearer ${token}` }), "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), w.env, ctx);
  for (let i = 0; i < pending.length; i++) await pending[i];
  return res;
};
const set = async (body: unknown) => (await call("PATCH", "/warnings", undefined, body)).json() as Promise<any>;
/** On since long ago, so what a test writes with an earlier time counts. */
const onFor = (kinds: readonly WarningKind[] = WARNING_KINDS, since = LONG_AGO) => w.run(
  `INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('WARNINGS', ?, '', 1)`,
  JSON.stringify({ on: since, kinds: Object.fromEntries(kinds.map(kind => [kind, since])) }));
const hourly = async (budget: DrainBudget = { fetchesLeft: 50 }) => {
  await drainOutbox(w.env, budget);
  await runHourlyWork(w.env, ctx, DEFAULTS, budget);
};
const warned = async () => (await w.rows(`SELECT actor_id, target_user_id, workspace_id, payload FROM admin_events WHERE event = 'odd_activity' ORDER BY created_at, payload`))
  .map(r => ({ ...r, payload: JSON.parse(r.payload) }));
const found = async () => (await warned()).map(r => [r.payload.kind, r.target_user_id, r.payload.count]);

const reads = (who: Person, count: number, at = NOW - 60_000, words = "") => w.run(
  `INSERT INTO access_events (created_at, actor_id, action, channel, client, workspace_ids, entry_ids, words, count) VALUES (?, ?, 'searched', 'mcp', 'Claude', '["SECRET-LOCKER"]', '["SECRET-NOTE"]', ?, ?)`, at, who.userId, words, count);
const deletions = async (who: Person, count: number, at = (i: number) => NOW - 60_000 - i, payload: unknown = { channel: "api" }) => {
  for (let i = 0; i < count; i++) await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, 'SECRET-NOTE', ?, 'deleted', ?, ?)`, `d${++n}`, who.userId, JSON.stringify(payload), at(i));
};
const admin = (event: string, actor: string, target: string, payload: unknown, at = NOW - 60_000) => w.run(
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES (?, ?, ?, '', ?, ?, ?)`, `x${++n}`, actor, target, event, JSON.stringify(payload), at);
const signs = () => w.rows(`SELECT kind, person_id, count FROM warning_signs ORDER BY kind, person_id`);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(LONG_AGO);
  pending = [];
  w = await makeNotifyWorld({ RESEND_API_KEY: "re_x", NOTIFY_KEY: "k".repeat(43) });
  owner = w.roots.ownerUserId;
  vi.setSystemTime(NOW);
  const kv = w.env.OAUTH_KV as any;
  const get = kv.get;
  kv.get = (key: string, opts?: string | { type?: string }) => get(key, typeof opts === "object" ? opts?.type : opts);
  await kv.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" }));
  await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, owner);
  // Nothing is waiting, so the only notices are warnings.
  await w.run(`DELETE FROM share_requests`);
  mails = []; hooks = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    if (new URL(String(url)).host === "api.resend.com") mails.push(JSON.parse(String(init.body))); else hooks.push(String(url));
    return Response.json({ id: "x" });
  }));
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("the setting", () => {
  it("is off at first, and the first switch turns on every kind", async () => {
    expect(await (await call("GET", "/warnings")).json()).toEqual({
      ok: true, can_change: true, on: false, access_log: false, kinds: WARNING_KINDS.map(kind => ({ kind, on: true })),
    });
    expect(await set({ on: true })).toEqual({ ok: true, can_change: true, on: true, access_log: false, kinds: WARNING_KINDS.map(kind => ({ kind, on: true })) });
    const after = await set({ kinds: ["export", "deleting"] });
    expect(after.kinds.filter((k: any) => k.on).map((k: any) => k.kind)).toEqual(["deleting", "export"]);
    expect(await set({ on: false })).toMatchObject({ on: false, kinds: after.kinds });
    const events = await w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'warnings_set' ORDER BY rowid`);
    expect(events.map(e => [e.actor_id, JSON.parse(e.payload)])).toEqual([[owner, { kinds: [...WARNING_KINDS] }], [owner, { kinds: ["deleting", "export"] }], [owner, { kinds: [] }]]);
  });

  it("is the owner's: an admin only sees it, a member gets what an unknown path gets, and a stranger 401", async () => {
    expect(await (await call("GET", "/warnings", w.ada.token)).json()).toMatchObject({ ok: true, can_change: false, on: false });
    for (const [method, who] of [["PATCH", w.ada], ["PATCH", w.dana], ["GET", w.dana]] as const) {
      const res = await call(method, "/warnings", who.token, method === "PATCH" ? { on: true } : undefined);
      expect([res.status, await res.text()]).toEqual([404, "Not found"]);
    }
    expect((await call("PATCH", "/warnings", "nobody", { on: true })).status).toBe(401);
    expect(await w.rows(`SELECT 1 FROM sign_in_state WHERE name = 'WARNINGS'`)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'warnings_set'`)).toEqual([]);
  });

  it("says whether the log that reading needs is on", async () => {
    expect((await call("PATCH", "/config", undefined, { ACCESS_LOG: "on" })).status).toBe(200);
    expect(await (await call("GET", "/warnings")).json()).toMatchObject({ access_log: true });
  });

  it("forgets what was counted when all of it is turned off", async () => {
    await set({ on: true });
    await call("GET", "/list", "wrong");
    expect(await signs()).toHaveLength(1);
    await set({ on: false });
    expect(await signs()).toEqual([]);
  });

  it("forgets what was counted for one kind when that is turned off", async () => {
    await set({ on: true });
    await call("GET", "/list", "wrong");
    await w.run(`INSERT INTO warning_signs (kind, person_id, hour, at, count) VALUES ('export', 'x', 1, ?, 1)`, NOW);
    await set({ kinds: WARNING_KINDS.filter((kind) => kind !== "failed_sign_ins") });
    expect(await signs()).toEqual([{ kind: "export", person_id: "x", count: 1 }]);
  });

  it("refuses anything else", async () => {
    for (const [body, code] of [[[], "bad_json"], [null, "bad_json"], [{}, "nothing_to_change"], [{ on: 1 }, "bad_on"], [{ kinds: "export" }, "bad_kinds"], [{ kinds: ["other"] }, "bad_kinds"]] as const) {
      const res = await call("PATCH", "/warnings", undefined, body);
      expect([res.status, (await res.json() as any).code]).toEqual([400, code]);
    }
  });

  it("keeps the moment a kind was turned on when it is saved again", async () => {
    await set({ on: true, kinds: ["deleting"] });
    await set({ kinds: ["export"] });
    vi.setSystemTime(NOW + 2 * HOUR);
    await set({ on: true, kinds: ["export", "deleting"] });
    const [{ value }] = await w.rows(`SELECT value FROM sign_in_state WHERE name = 'WARNINGS'`);
    expect(JSON.parse(value)).toEqual({ on: NOW, kinds: { export: NOW, deleting: NOW + 2 * HOUR } });
  });
});

describe("while it is off", () => {
  it("counts nothing, warns about nothing, and costs the hourly run no statement of its own", async () => {
    await reads(w.dana, 5000); await deletions(w.dana, 60);
    await call("GET", "/list", "wrong-token");
    await call("GET", "/export");
    const batches = w.sqlite.batches.length, issued = w.sqlite.issued.length;
    await hourly();
    expect(w.sqlite.batches.slice(batches).flat().filter(s => /warning_signs|odd_activity/.test(s))).toEqual([]);
    expect(w.sqlite.issued.slice(issued).filter(s => /warning_signs|odd_activity|'WARNINGS'/.test(s))).toEqual([]);
    expect(await signs()).toEqual([]);
    expect(await warned()).toEqual([]);
  });

  it("nothing from before it was turned on is warned about", async () => {
    await deletions(w.dana, 60);
    await set({ on: true });
    vi.setSystemTime(NOW + HOUR);
    await hourly();
    expect(await warned()).toEqual([]);
  });

  it("a kind that is off stays silent while the others warn", async () => {
    await onFor(["deleting"]);
    await reads(w.dana, 5000); await deletions(w.dana, 60);
    await hourly();
    expect(await found()).toEqual([["deleting", w.dana.userId, 60]]);
  });
});

describe("reading far more than usual", () => {
  beforeEach(() => onFor(["reading"]));

  it("needs the fixed floor, in any 60 minutes and not by the clock", async () => {
    await reads(w.dana, 999);
    await hourly();
    expect(await warned()).toEqual([]);
    // 12:29 and 11:45 are in two hours by the clock.
    await reads(w.dana, 1, NOW - 45 * 60_000);
    await hourly();
    expect(await found()).toEqual([["reading", w.dana.userId, 1000]]);
  });

  it("does not add up what is more than an hour apart", async () => {
    await reads(w.dana, 600); await reads(w.dana, 600, NOW - 2 * HOUR);
    await hourly();
    expect(await warned()).toEqual([]);
  });

  it("leaves somebody alone who often reads that much, and compares each with their own hours only", async () => {
    for (const minutes of [0, 20]) await reads(w.dana, 200, NOW - 5 * DAY + minutes * 60_000);
    await reads(w.dana, 1200); await reads(w.ada, 1200);
    await hourly();
    expect(await found()).toEqual([["reading", w.ada.userId, 1200]]);
  });

  it("finds the one who does not among many who do", async () => {
    for (let i = 0; i < 12; i++) {
      const busy = { userId: `busy${i}` } as Person;
      await w.run(`INSERT INTO users (id, name, role, token_hash, created_at) VALUES (?1, ?1, 'member', ?1, 1)`, busy.userId);
      await reads(busy, 2000, NOW - 5 * DAY); await reads(busy, 3000);
    }
    await reads(w.dana, 1100);
    await hourly();
    expect(await found()).toEqual([["reading", w.dana.userId, 1100]]);
  });

  it("warns above three times their busiest hour, and forgets an hour older than 30 days", async () => {
    await reads(w.dana, 400, NOW - 5 * DAY); await reads(w.dana, 5000, NOW - 31 * DAY);
    await reads(w.dana, 1201);
    await hourly();
    expect(await found()).toEqual([["reading", w.dana.userId, 1201]]);
  });
});

describe("the other kinds", () => {
  it("many notes deleted in an hour, without what a sync removed", async () => {
    await onFor(["deleting"]);
    await deletions(w.dana, 24); await deletions(w.dana, 40, undefined, { channel: "system:mirror" });
    await deletions(w.ada, 30, i => NOW - i * 6 * 60_000);
    await hourly();
    expect(await warned()).toEqual([]);
    await deletions(w.dana, 1);
    await hourly();
    expect(await found()).toEqual([["deleting", w.dana.userId, 25]]);
  });

  it("an export of a shared locker, not one of My Locker alone", async () => {
    await onFor(["export"]);
    const note = (id: string, workspace: string) => w.run(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, 'NOTE-TEXT', '[]', 'api', 1, 1, '[]', ?, 'u')`, id, workspace);
    await note("mine", w.dana.personalWorkspaceId);
    expect((await call("GET", "/export", w.dana.token)).status).toBe(200);
    expect(await signs()).toEqual([]);
    await note("ours-1", w.roots.companyWorkspaceId); await note("ours-2", w.roots.companyWorkspaceId);
    expect((await call("GET", "/export", w.dana.token)).status).toBe(200);
    vi.setSystemTime(NOW + 60_000);
    await hourly();
    expect(await found()).toEqual([["export", w.dana.userId, 2]]);
  });

  it("not an export with a script key, whose making was the warning", async () => {
    await onFor(["export", "new_access"]);
    await w.run(`INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES ('ours', 'x', '[]', 'api', 1, 1, '[]', ?, 'u')`, w.roots.companyWorkspaceId);
    const made = await call("POST", "/script-keys", undefined, { name: "Backup", scopes: ["export"], locker: "all" });
    const body = await made.json() as any;
    expect(made.status, JSON.stringify(body)).toBeLessThan(300);
    const res = await call("GET", "/export", body.key);
    expect(res.status).toBe(200);
    expect(await signs()).toEqual([]);
    vi.setSystemTime(NOW + 60_000);
    await hourly();
    expect(await found()).toEqual([["new_access", owner, 1]]);
  });

  it("a child's deletions and new app are left to Family Controls only when the owner is told there, and a key never is", async () => {
    await onFor(["deleting", "new_access"]);
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 1)`);
    const mark = (userId: string, kind: string, at = 1) => w.run(`INSERT OR REPLACE INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, ?, ?, ?, ?)`, userId, kind, owner, at, at);
    const clear = () => w.run(`DELETE FROM admin_events WHERE event = 'odd_activity'`);
    await mark(w.dana.userId, "child");
    await mark(w.ada.userId, "parent");
    await deletions(w.dana, 30, undefined, { channel: "rest", reason: "forget" });
    await w.run(`INSERT INTO warning_signs (kind, person_id, hour, at, count) VALUES ('new_access', ?, 1, ?, 1)`, w.dana.userId, NOW - 60_000);

    await hourly();
    expect((await found()).sort()).toEqual([["deleting", w.dana.userId, 30], ["new_access", w.dana.userId, 1]]);

    // Family Controls said nothing of what happened before the owner was a parent, or the person a child.
    for (const [late, kind] of [[owner, "parent"], [w.dana.userId, "child"]]) {
      await clear();
      await mark(owner, "parent");
      await mark(late, kind, NOW - 1000);
      await hourly();
      expect((await found()).length).toBe(2);
      await mark(late, kind);
    }

    await clear();
    await hourly();
    expect(await found()).toEqual([]);

    // Nor of the notes that went with a connected app.
    await deletions(w.dana, 26, undefined, { channel: "rest", reason: "disconnect" });
    await hourly();
    expect(await found()).toEqual([["deleting", w.dana.userId, 26]]);
    await clear();
    await w.run(`DELETE FROM entry_events`);

    await admin("script_key_created", w.dana.userId, w.dana.userId, { tokenId: "k1" });
    await hourly();
    expect(await found()).toEqual([["new_access", w.dana.userId, 1]]);
  });

  it("a key made for two teams is one", async () => {
    await onFor(["new_access"]);
    for (const team of ["a", "b"]) await admin("export_token_created", w.ada.userId, "", { tokenId: "T1", team });
    await admin("export_token_created", w.ada.userId, "", { tokenId: "T2" });
    await hourly();
    expect(await found()).toEqual([["new_access", w.ada.userId, 2]]);
  });

  it("somebody made an admin, not a member", async () => {
    await onFor(["new_admin"]);
    for (const [name, role] of [["Eve", "admin"], ["Finn", "member"]]) expect((await call("POST", "/team/members", undefined, { name, role, email: `${name}@x.test` })).status).toBeLessThan(300);
    vi.setSystemTime(NOW + 60_000);
    await hourly();
    const [eve] = await w.rows(`SELECT id FROM users WHERE name = 'Eve'`);
    expect(await found()).toEqual([["new_admin", eve.id, 1]]);
  });

  it("somebody made an admin later, once, and nobody who stops being one", async () => {
    await onFor(["new_admin"]);
    await admin("member_made_admin", owner, w.ada.userId, {});
    await admin("member_admin_ended", owner, w.dana.userId, {});
    vi.setSystemTime(NOW + 60_000);
    await hourly();
    expect(await found()).toEqual([["new_admin", w.ada.userId, 1]]);
  });

  it("somebody given another role, and says which", async () => {
    await onFor(["new_admin"]);
    await admin("member_role_given", owner, w.ada.userId, { role: "auditor" });
    await admin("member_role_ended", owner, w.dana.userId, { role: "people" });
    vi.setSystemTime(NOW + 60_000);
    await hourly();
    expect(await found()).toEqual([["new_admin", w.ada.userId, 1]]);
    expect((await w.rows(`SELECT payload FROM admin_events WHERE event = 'odd_activity'`)).map((e) => JSON.parse(e.payload as string))).toEqual([{ kind: "new_admin", count: 1, role: "auditor" }]);
    const [{ payload }] = await w.rows(`SELECT payload FROM notification_outbox WHERE payload LIKE '%odd_activity%'`);
    expect(describe_(JSON.parse(payload as string))).toMatch(/^Ada.* was given the role Auditor \(/);
  });

  describe("a role and the admin right on one day are two warnings", () => {
    const given = { role: () => admin("member_role_given", owner, w.ada.userId, { role: "people" }), admin: () => admin("member_made_admin", owner, w.ada.userId, {}, NOW - 30_000) };
    const said = async () => (await w.rows(`SELECT payload FROM admin_events WHERE event = 'odd_activity'`)).map((e) => JSON.parse(e.payload as string).role ?? "admin").sort();
    it.each([["role", "admin"], ["admin", "role"]] as const)("%s first", async (first, second) => {
      await onFor(["new_admin"]);
      vi.setSystemTime(NOW + 60_000);
      await given[first](); await hourly();
      expect(await said()).toEqual([first === "role" ? "people" : "admin"]);
      await given[second](); await hourly(); await hourly();
      expect(await said()).toEqual(["admin", "people"]);
    });
    it("in the same hour, and one that an older version wrote was about an admin", async () => {
      await onFor(["new_admin"]);
      vi.setSystemTime(NOW + 60_000);
      await given.role(); await given.admin(); await hourly();
      expect(await said()).toEqual(["admin", "people"]);
      await w.run(`UPDATE admin_events SET payload = '{"kind":"new_admin","count":1}' WHERE event = 'odd_activity'`);
      await hourly();
      expect(await said()).toEqual(["admin", "admin", "people"]);
    });
  });
});

describe("a new AI app", () => {
  it("is counted for whoever approved it, and a wrong token on that page as a failed sign-in", async () => {
    await onFor(["new_access", "failed_sign_ins"]);
    const redirect = "https://tool.example/callback";
    const { client_id } = await (await call("POST", "/oauth/register", "", { redirect_uris: [redirect], client_name: "Claude", token_endpoint_auth_method: "none" })).json() as any;
    const q = new URLSearchParams({ response_type: "code", client_id, redirect_uri: redirect, state: "s", code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256" });
    const approve = (password: string) => {
      const form = new FormData();
      form.set("password", password);
      return worker.fetch(new Request(`${ORIGIN}/oauth/authorize?${q}`, { method: "POST", body: form }), w.env, ctx);
    };
    expect((await approve("wrong")).status).toBe(401);
    expect((await approve(w.dana.token)).status).toBe(302);
    expect(await signs()).toEqual([{ kind: "failed_sign_ins", person_id: "", count: 1 }, { kind: "new_access", person_id: w.dana.userId, count: 1 }]);
    vi.setSystemTime(NOW + 60_000);
    await hourly();
    expect(await found()).toEqual([["new_access", w.dana.userId, 1]]);
  });
});

describe("failed sign-ins", () => {
  beforeEach(() => onFor(["failed_sign_ins"]));

  it("are counted at every door, and a good sign-in, no sign-in and an app's old token are not", async () => {
    const page = { Origin: ORIGIN, "X-SB-Session": "1" };
    expect((await call("GET", "/list", "wrong")).status).toBe(401);
    expect((await call("POST", "/mcp", "wrong", {})).status).toBe(401);
    expect((await call("POST", "/sign-in/passkey/finish", "", { response: null }, page)).status).toBe(401);
    expect((await call("POST", "/setup/start", "", { code: "x".repeat(40) }, page)).status).toBe(403);
    expect(await signs()).toEqual([{ kind: "failed_sign_ins", person_id: "", count: 4 }]);
    expect((await call("GET", "/list")).status).toBe(200);
    expect((await call("GET", "/list", "")).status).toBe(401);
    expect((await call("POST", "/mcp", "user:grant:secret", {})).status).toBe(401);
    expect((await signs())[0].count).toBe(4);
  });

  it("warn from 50 within an hour, name nobody, and write no more than 200 times an hour", async () => {
    for (let i = 0; i < 49; i++) await call("GET", "/list", `wrong-${i}`);
    await hourly();
    expect(await warned()).toEqual([]);
    for (let i = 0; i < 160; i++) await call("GET", "/list", `wrong-${i}`);
    expect(await signs()).toEqual([{ kind: "failed_sign_ins", person_id: "", count: 200 }]);
    expect(JSON.stringify(await w.rows(`SELECT * FROM warning_signs`))).not.toContain("wrong");
    await hourly();
    expect(await found()).toEqual([["failed_sign_ins", "", 200]]);
    expect(mails.map(m => m.text).join()).toContain("Signing in failed 200 times or more within an hour");
  });

  it("are forgotten after a day", async () => {
    await call("GET", "/list", "wrong");
    vi.setSystemTime(NOW + DAY + 60_000);
    await hourly();
    expect(await signs()).toEqual([]);
  });

  it("go by the setting as it is saved, also in an isolate that has asked before", async () => {
    // Saved elsewhere: this isolate is not told.
    const elsewhere = (on: number) => w.run(`UPDATE sign_in_state SET value = json_set(value, '$.on', ?) WHERE name = 'WARNINGS'`, on);
    await call("GET", "/list", "wrong");
    await elsewhere(0);
    await call("GET", "/list", "wrong");
    expect((await signs())[0].count).toBe(1);
    await elsewhere(NOW);
    await call("GET", "/list", "wrong");
    expect((await signs())[0].count).toBe(2);
  });

  it("cost one statement and write nothing while the warnings, or this one, are off or the row cannot be read", async () => {
    const wrong = async () => {
      w.sqlite.issued.length = 0;
      expect((await call("GET", "/list", "wrong")).status).toBe(401);
      return w.sqlite.issued.filter(s => /warning_signs|'WARNINGS'/.test(s)).length;
    };
    await onFor(["export"]);
    expect(await wrong()).toBe(1);
    await onFor(["failed_sign_ins"], 0);
    expect(await wrong()).toBe(1);
    await w.run(`UPDATE sign_in_state SET value = '{"on":' WHERE name = 'WARNINGS'`);
    expect(await wrong()).toBe(1);
    await w.run(`DELETE FROM sign_in_state WHERE name = 'WARNINGS'`);
    expect(await wrong()).toBe(1);
    expect(await signs()).toEqual([]);
  });

  it("a count that cannot be saved changes no answer", async () => {
    await w.run(`DROP TABLE warning_signs`);
    expect((await call("GET", "/list", "wrong")).status).toBe(401);
  });
});

describe("the warning", () => {
  it("goes to the owner alone, in the same hour: who, what, how many and when, and nothing about a note or a locker", async () => {
    await onFor();
    await w.run(`UPDATE users SET name = 'Dana <img src=x>' WHERE id = ?`, w.dana.userId);
    await w.run(`INSERT INTO access_events (created_at, actor_id, action, channel, client, workspace_ids, entry_ids, words, count) VALUES (?, ?, 'searched', 'mcp', 'Claude', '[]', '[]', 'SECRET-WORDS', 1500)`, NOW - 60_000, w.dana.userId);
    await deletions(w.dana, 30);
    await hourly();
    expect(await warned()).toEqual([
      { actor_id: "", target_user_id: w.dana.userId, workspace_id: "", payload: { kind: "deleting", count: 30 } },
      { actor_id: "", target_user_id: w.dana.userId, workspace_id: "", payload: { kind: "reading", count: 1500 } },
    ]);
    expect(mails.map(m => [m.to, m.subject])).toEqual(Array(2).fill([["owner@example.com"], "Odd activity in Brain Locker"]));
    const text = mails.map(m => m.text).sort().join("\n");
    expect(text).toContain("deleted 30 notes within an hour (2026-06-10 12:29 UTC)");
    expect(text).toContain("read, searched or exported 1500 notes within an hour, far more than they usually do (2026-06-10 12:29 UTC)");
    expect(mails.map(m => m.html).join()).not.toContain("<img src=x");
    const everything = JSON.stringify([mails, await warned(), await w.rows(`SELECT * FROM notification_outbox`)]);
    expect(everything).not.toMatch(/SECRET/);
  });

  it("reaches the owner's device, and nobody else's", async () => {
    await onFor(["deleting"]);
    await w.run(`UPDATE users SET email = NULL WHERE id = ?`, owner);
    const [own] = await w.rows(`SELECT m.workspace_id AS id FROM memberships m JOIN workspaces p ON p.id = m.workspace_id WHERE m.user_id = ? AND p.kind = 'personal'`, owner);
    await subscribe(w, "owner-phone", own.id); await subscribe(w, "ada-phone", w.ada.personalWorkspaceId);
    await deletions(w.dana, 30);
    await hourly();
    expect(hooks).toEqual(["https://push.example/owner-phone"]);
    expect(mails).toEqual([]);
  });

  it("is in the activity log as the dashboard reads it", async () => {
    await onFor(["deleting", "failed_sign_ins"]);
    await deletions(w.dana, 30);
    for (let i = 0; i < 50; i++) await call("GET", "/list", "wrong");
    await hourly();
    const { events, rows } = await (await call("GET", "/team/activity?limit=50&offset=0")).json() as any;
    const odd = (events ?? rows).filter((r: any) => r.event === "odd_activity");
    expect(odd).toHaveLength(2);
    expect(odd).toEqual(expect.arrayContaining([
      expect.objectContaining({ actor: null, subject: "Dana", detail: { kind: "deleting", count: 30 } }),
      expect.objectContaining({ actor: null, subject: null, detail: { kind: "failed_sign_ins", count: 50 } }),
    ]));
  });

  it("never goes to a team's webhook, which does get a waiting request", async () => {
    await onFor(["deleting"]);
    const team = w.roots.companyWorkspaceId;
    const sealed = await sealWebhook(w.env, "h1", { url: "https://hooks.example.com/x", signingKey: "S" });
    await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES ('h1', ?, 'generic', ?, ?, ?, ?, 1)`,
      team, sealed.url_sealed, sealed.url_hint, sealed.signing_key_sealed, w.ada.userId);
    await deletions(w.dana, 30);
    await hourly();
    expect(await w.rows(`SELECT DISTINCT channel FROM notification_outbox WHERE dedupe_key LIKE '%odd_activity%' OR payload LIKE '%odd_activity%' ORDER BY channel`)).toEqual([{ channel: "email" }, { channel: "fanout" }]);
    expect(hooks).toEqual([]);
    await requestIn(w, team);
    await enqueueNotice(w.env, { type: "approval_waiting", teamId: team, teamName: "Company", count: 1, requesterName: "Dana", url: "" }, { teamId: team });
    await hourly();
    expect(hooks).toEqual(["https://hooks.example.com/x"]);
  });

  it("comes at most once a day for one kind and person, also when two runs meet", async () => {
    await onFor(["deleting"]);
    await deletions(w.dana, 30);
    await Promise.all([hourly(), hourly()]);
    await hourly();
    for (const hours of [1, 5, 23]) {
      vi.setSystemTime(NOW + hours * HOUR);
      await deletions(w.dana, 30, i => Date.now() - 1000 - i);
      await hourly();
    }
    expect(await warned()).toHaveLength(1);
    expect(mails).toHaveLength(1);
    await deletions(w.ada, 30, i => Date.now() - 1000 - i);
    await hourly();
    expect((await found()).map(f => f[1]).sort()).toEqual([w.ada.userId, w.dana.userId].sort());
    vi.setSystemTime(NOW + 25 * HOUR);
    await deletions(w.dana, 30, i => Date.now() - 1000 - i);
    await hourly();
    expect(await warned()).toHaveLength(3);
  });

  it("is found by the next run when one or two did not happen", async () => {
    await onFor(["deleting"]);
    await deletions(w.dana, 30, i => NOW - 2.5 * HOUR - i);
    await hourly();
    expect(await warned()).toHaveLength(1);
  });

  it("is written ten at a time, and the rest with the next run", async () => {
    await onFor(["new_admin"]);
    for (let i = 0; i < 12; i++) {
      await w.run(`INSERT INTO users (id, name, token_hash, role, created_at) VALUES (?, ?, ?, 'admin', 1)`, `p${i}`, `P${i}`, `h${i}`);
      await admin("member_created", owner, `p${i}`, { role: "admin" });
    }
    await hourly();
    expect(await warned()).toHaveLength(10);
    await hourly();
    expect(await warned()).toHaveLength(12);
  });

  it("takes a few statements, however many people there are, and leaves the other hourly parts alone when it fails", async () => {
    await onFor();
    for (const who of [w.ada, w.dana]) { await reads(who, 2000); await deletions(who, 30); }
    const budget: DrainBudget = { fetchesLeft: 0 };
    await drainOutbox(w.env, budget);
    w.sqlite.issued.length = 0;
    await runHourlyWork(w.env, ctx, DEFAULTS, budget);
    // A batch is one of them.
    expect(w.sqlite.issued.length).toBeLessThanOrEqual(12);
    expect(await warned()).toHaveLength(4);
    await w.run(`DROP TABLE warning_signs`);
    await expect(hourly()).resolves.toBeUndefined();
  });
});
