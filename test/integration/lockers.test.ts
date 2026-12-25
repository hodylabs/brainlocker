/**
 * The two locker switches: the first value they get, who changes them, what the four /lockers routes answer, and what waits
 * while a locker is closed. That a closed locker is closed on every path is test/integration/lockers-matrix.test.ts.
 *
 * They replaced the TEAM_MODE setting, which only hid controls in the dashboard. Its rules are here in their new form: people
 * who were removed do not count, an installation with several people is never switched off by an upgrade, and off means off.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV, makeVectorizeMock } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap, type TenantRoots } from "../../src/lib/tenancy";
import { createMember, removeMember, setMemberSuspended } from "../../src/lib/team-admin";
import { hashToken } from "../../src/lib/identity";
import { updateProject } from "../../src/projects/registry";
import { compressTag } from "../../src/compression/digest";
import { runWeeklyInsights } from "../../src/insight/weekly";
import { runWhenExtractPass } from "../../src/when/pass";
import { nextWorkspace } from "../../src/runtime/rotation";
import { ACCRUAL_CURSOR_KEY, runInsightAccrual } from "../../src/insight/candidates";
import { CONFIG_KEY, resolveConfig } from "../../src/config";
import type { Env } from "../../src/env";

const OWNER = "test-token";
const ORIGIN = "https://brain.example";
let sqlite: SqliteD1;
let env: Env;
let roots: TenantRoots;
let kvDown: boolean;
/** Runs when a model is asked, which is after a save chose its locker and before it writes. */
let whileThinking: (() => Promise<unknown>) | null;
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

const rows = async (sql: string, ...args: unknown[]) => ((await sqlite.db.prepare(sql).bind(...args).all()) as { results: any[] }).results;
const run = (sql: string, ...args: unknown[]) => sqlite.db.prepare(sql).bind(...args).run();
const send = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  await Promise.allSettled(pending.splice(0));
  return { status: res.status, body: await res.json() as any };
};
const api = (method: string, path: string, body?: unknown, token = OWNER) => send(method, path, { Authorization: `Bearer ${token}` }, body);
const turn = async (which: "teams" | "company", on: boolean) => expect((await api("POST", "/lockers/switch", { which, on })).status).toBe(200);
const switches = async () => Object.fromEntries((await rows(`SELECT name, value FROM sign_in_state WHERE name IN ('TEAM_LOCKERS', 'COMPANY_LOCKER')`)).map((r) => [r.name, r.value]));
const team = async (id: string, name: string, ...people: string[]) => {
  await run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, name, Date.now() + 1000);
  for (const who of people) await run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, who, id);
};
const memory = (id: string, workspace: string, tags: string[] = [], content = `memory ${id}`) =>
  run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, ?, 'test', 1000, '[]', ?, '')`, id, content, JSON.stringify(tags), workspace);

beforeEach(async () => {
  resetDatabaseInit();
  kvDown = false;
  whileThinking = null;
  sqlite = makeSqliteD1({ lockers: "unset" });
  const kv = makeMemoryKV();
  const get = kv.get.bind(kv) as (...args: any[]) => Promise<any>;
  kv.get = ((...args: any[]) => (kvDown ? Promise.reject(new Error("KV is down")) : get(...args))) as any;
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, VECTORIZE: makeVectorizeMock(),
    AI: { run: async (model: string) => {
      const now = whileThinking;
      whileThinking = null;
      await now?.();
      return model.includes("embeddinggemma") ? { data: [new Array(512).fill(0.1)] } : { response: '{"importance":2,"canonical":false,"kind":"semantic"}' };
    } } as unknown as Ai,
  });
});
afterEach(async () => { await Promise.allSettled(pending.splice(0)); sqlite.close(); vi.restoreAllMocks(); });

/** An installation from before the switches: nothing could be written yet. Then `arrange`, and the first request of this version. */
async function upgrade(arrange: () => unknown = () => {}) {
  vi.spyOn(console, "error").mockImplementation(() => {});
  kvDown = true;
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  expect(await switches()).toEqual({});
  await arrange();
  kvDown = false;
  await ensureTenantBootstrap(env);
  return switches();
}
const OFF = { TEAM_LOCKERS: "off", COMPANY_LOCKER: "off" };
const COMPANY = { TEAM_LOCKERS: "off", COMPANY_LOCKER: "on" };
const TEAMS = { TEAM_LOCKERS: "on", COMPANY_LOCKER: "off" };
const settle = async () => { await initializeDatabase(env); roots = await ensureTenantBootstrap(env); };

describe("the first value", () => {
  it("is off for both on a new installation, and /health says so", async () => {
    await settle();
    expect(await switches()).toEqual(OFF);
    expect((await api("GET", "/health")).body.team).toBe(false);
  });

  it.each<[string, () => unknown, Record<string, string>]>([
    ["somebody alone who never shared", () => {}, OFF],
    ["a second person", () => createMember(env, { name: "Bob" }), COMPANY],
    ["a suspended second person, who is still there", async () => setMemberSuspended(env, roots.ownerUserId, (await createMember(env, { name: "Bob" })).member.userId, true), COMPANY],
    ["a second person who was removed", async () => removeMember(env, roots.ownerUserId, (await createMember(env, { name: "Bob" })).member.userId), OFF],
    ["a shared memory", () => memory("m", roots.companyWorkspaceId), COMPANY],
    ["a personal memory", () => memory("m", roots.ownerPersonalWorkspaceId), OFF],
    ["a shared memory in the trash", () => run(`INSERT INTO entries_trash (id, workspace_id, content, row_json, deleted_at) VALUES ('t', ?, 'x', '{}', 1)`, roots.companyWorkspaceId), COMPANY],
    ["a request waiting to join it, whose memory is still in My Locker", async () => {
      await memory("m", roots.ownerPersonalWorkspaceId);
      await run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at) VALUES ('r', 'share', 'm', ?, ?, 'x', 'h', 1)`, roots.companyWorkspaceId, roots.ownerUserId);
    }, COMPANY],
    ["a shared project", () => run(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('p', ?, 'P', 1, 1)`, roots.companyWorkspaceId), COMPANY],
    ["a shared skill", () => run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('s', ?, 's', 1, 1)`, roots.companyWorkspaceId), COMPANY],
    ["TEAM_MODE on, before anyone is invited", () => env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ TEAM_MODE: "on" })), COMPANY],
    ["TEAM_MODE off, alone", () => env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ TEAM_MODE: "off" })), OFF],
    ["TEAM_MODE off with colleagues, which never took effect", async () => { await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ TEAM_MODE: "off" })); await createMember(env, { name: "Bob" }); }, COMPANY],
    ["a settings blob that is damaged", () => env.OAUTH_KV.put(CONFIG_KEY, "{not json"), OFF],
    ["a connected app that saves to it", () => env.OAUTH_KV.put("integrations:notion", JSON.stringify({ config: { mirrorWorkspace: "company" }, status: "connected" })), COMPANY],
    ["a team besides the company", () => team("ws-b", "Platform", roots.ownerUserId), TEAMS],
  ])("%s", async (_what, arrange, want) => {
    expect(await upgrade(arrange)).toEqual(want);
  });

  it("is not guessed while KV cannot be read: both count as open, and the next request writes it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    kvDown = true;
    await settle();
    await memory("m", roots.companyWorkspaceId);
    expect(await switches()).toEqual({});
    kvDown = false;
    await ensureTenantBootstrap(env);
    expect(await switches()).toEqual(COMPANY);
  });

  it("is written once by two first requests at the same time", async () => {
    await initializeDatabase(env);
    await Promise.all([ensureTenantBootstrap(env), ensureTenantBootstrap({ ...env })]);
    expect(await rows(`SELECT value, updated_by FROM sign_in_state WHERE name IN ('TEAM_LOCKERS', 'COMPANY_LOCKER')`)).toEqual([{ value: "off", updated_by: "" }, { value: "off", updated_by: "" }]);
  });

  it("stays: neither a new person nor a restart moves it, and TEAM_MODE is not read again", async () => {
    await settle();
    await createMember(env, { name: "Bob" });
    await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ TEAM_MODE: "on" }));
    // A new isolate: another object for the same database.
    env = { ...env, DB: Object.create(env.DB) };
    await ensureTenantBootstrap(env);
    expect(await switches()).toEqual(OFF);
    expect((await api("GET", "/health")).body.team).toBe(false);
  });
});

describe("POST /lockers/switch", () => {
  it("opens and closes, records who did it, and leaves everything inside where it is", async () => {
    await settle();
    expect((await api("POST", "/lockers/switch", { which: "company", on: true })).body.switches.company).toEqual({ on: true, canChange: true });
    await memory("m", roots.companyWorkspaceId);
    await turn("company", false);
    expect(await rows(`SELECT updated_by FROM sign_in_state WHERE name = 'COMPANY_LOCKER'`)).toEqual([{ updated_by: roots.ownerUserId }]);
    expect((await api("GET", "/entry?id=m")).status).toBe(404);
    expect(await rows(`SELECT id FROM entries`)).toEqual([{ id: "m" }]);
    await turn("company", true);
    expect((await api("GET", "/entry?id=m")).status).toBe(200);
    expect((await rows(`SELECT event FROM admin_events WHERE event LIKE 'lockers_%' ORDER BY created_at, rowid`)).map((r) => r.event)).toEqual(["lockers_opened", "lockers_closed", "lockers_opened"]);
  });

  it("closes with several people on it, because closing is real now", async () => {
    await upgrade(async () => { await createMember(env, { name: "Bob" }); await createMember(env, { name: "Carol" }); });
    await turn("company", false);
    expect((await api("GET", "/health")).body.team).toBe(false);
  });

  it("is for admins who are signed in or hold the owner's token", async () => {
    await settle();
    const member = await createMember(env, { name: "Bob" });
    const admin = await createMember(env, { name: "Ada", role: "admin" });
    const ask = { which: "company", on: true };
    expect((await send("POST", "/lockers/switch", {}, ask)).status).toBe(401);
    expect((await api("POST", "/lockers/switch", ask, member.token)).status).toBe(403);
    expect((await api("GET", "/lockers/closing?which=company", undefined, member.token)).status).toBe(403);
    // An access token of an admin is what a script holds, not a person at the dashboard.
    expect((await api("POST", "/lockers/switch", ask, admin.token)).status).toBe(403);
    expect((await api("GET", "/lockers", undefined, admin.token)).body.switches.company.canChange).toBe(false);
    expect(await switches()).toEqual(OFF);
    await run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 1, ?)`, await hashToken("s-ada"), admin.member.userId, Date.now() + 9e8);
    expect((await send("POST", "/lockers/switch", { Cookie: "__Host-sb_session=s-ada", "X-SB-Session": "1", Origin: ORIGIN }, ask)).status).toBe(200);
    expect(await switches()).toEqual(COMPANY);
  });

  it.each([{}, null, { which: "personal", on: false }, { which: "company" }, { which: "company", on: "off" }, { which: "__proto__", on: true }])("refuses %j", async (body) => {
    await settle();
    expect((await api("POST", "/lockers/switch", body)).status).toBe(400);
    expect(await switches()).toEqual(OFF);
  });
});

describe("PATCH /config", () => {
  it.each([{ TEAM_LOCKERS: "on" }, { COMPANY_LOCKER: "off" }, { TEAM_MODE: "on" }])("does not take %j, nor anything sent with it", async (patch) => {
    await settle();
    expect((await api("PATCH", "/config", { ...patch, MMR_LAMBDA: 0.42 })).status).toBe(400);
    expect(await env.OAUTH_KV.get(CONFIG_KEY)).toBeNull();
    expect(await switches()).toEqual(OFF);
  });

  it("shows the switches, does not reset them, and still saves other settings of several people", async () => {
    await upgrade(() => createMember(env, { name: "Bob" }));
    expect((await api("GET", "/config")).body.config).toMatchObject({ COMPANY_LOCKER: "on", TEAM_LOCKERS: "off", LOCKER_WORDS: "work" });
    expect((await api("DELETE", "/config/COMPANY_LOCKER")).status).toBe(400);
    expect((await api("PATCH", "/config", { MMR_LAMBDA: 0.42 })).status).toBe(200);
  });

  it("takes work or family for the words", async () => {
    await settle();
    expect((await api("PATCH", "/config", { LOCKER_WORDS: "club" })).status).toBe(400);
    expect((await api("PATCH", "/config", { LOCKER_WORDS: "family" })).status).toBe(200);
    expect((await api("GET", "/lockers")).body.words).toBe("family");
    await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ LOCKER_WORDS: "club" }));
    expect((await resolveConfig(env)).LOCKER_WORDS).toBe("work");
  });
});

describe("the first team", () => {
  const create = (name = "Platform") => api("POST", "/team/workspaces", { name });

  it("opens Team Lockers that nobody switched off, also after the last team was deleted", async () => {
    await settle();
    const made = await create();
    expect(made.status).toBeLessThan(300);
    expect(await switches()).toEqual(TEAMS);
    // Written by the first start still, so a person's choice stays recognisable.
    expect(await rows(`SELECT updated_by FROM sign_in_state WHERE name = 'TEAM_LOCKERS'`)).toEqual([{ updated_by: "" }]);
    await run(`DELETE FROM workspaces WHERE name = 'Platform'`);
    await run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'TEAM_LOCKERS'`);
    expect((await create()).status).toBeLessThan(300);
    expect(await switches()).toEqual(TEAMS);
  });

  it.each([["work", "Team Lockers"], ["family", "Shared Lockers"]])("is refused when a person switched them off (%s)", async (words, name) => {
    await settle();
    await api("PATCH", "/config", { LOCKER_WORDS: words });
    await turn("teams", true);
    await turn("teams", false);
    expect(await create()).toEqual({ status: 409, body: { ok: false, code: "lockers_off", error: `${name} are off. Turn them on first.` } });
    expect(await rows(`SELECT COUNT(*) AS n FROM workspaces WHERE kind = 'company'`)).toEqual([{ n: 1 }]);
    await turn("teams", true);
    expect((await create()).status).toBeLessThan(300);
  });
});

describe("GET /lockers and where a new memory goes", () => {
  let bob: { userId: string; token: string };
  beforeEach(async () => {
    await upgrade(async () => {
      const made = await createMember(env, { name: "Bob" });
      bob = { userId: made.member.userId, token: made.token };
      await team("ws-b", "Platform", bob.userId, roots.ownerUserId);
    });
    expect(await switches()).toEqual({ TEAM_LOCKERS: "on", COMPANY_LOCKER: "on" });
  });
  const mine = async () => (await api("GET", "/lockers", undefined, bob.token)).body;
  const save = (body: object = {}) => api("POST", "/capture", { content: `a note ${crypto.randomUUID()}`, ...body }, bob.token);
  const where = async (id: string) => (await rows(`SELECT workspace_id FROM entries WHERE id = ?`, id))[0]?.workspace_id;

  it("lists the caller's lockers, open and closed, and no one else's", async () => {
    await team("ws-c", "Secret", roots.ownerUserId);
    await turn("teams", false);
    const got = await mine();
    expect(got.lockers).toEqual([
      { id: "personal", kind: "personal", name: "", people: 1, open: true, canAdd: "yes" },
      { id: roots.companyWorkspaceId, kind: "company", name: "Company", people: 2, open: true, canAdd: "yes" },
      { id: "ws-b", kind: "team", name: "Platform", people: 2, open: false, canAdd: "yes" },
    ]);
    expect(got.switches).toEqual({ teams: { on: false, canChange: false }, company: { on: true, canChange: false } });
    expect(JSON.stringify(got)).not.toContain("Secret");
  });

  it("falls back to My Locker while the chosen default is closed, says so on the save, and goes back after", async () => {
    expect((await api("POST", "/lockers/default", { id: "ws-b" }, bob.token)).body.newGoesTo).toEqual({ id: "ws-b", setBy: "you" });
    expect(await where((await save()).body.id)).toBe("ws-b");
    await turn("teams", false);
    expect((await mine()).newGoesTo).toEqual({ id: "personal", setBy: "you", fellBackFrom: { id: "ws-b", name: "Platform" } });
    const saved = (await save()).body;
    expect(saved.fell_back_from).toEqual({ id: "ws-b", name: "Platform" });
    expect([roots.companyWorkspaceId, "ws-b"]).not.toContain(await where(saved.id));
    await turn("teams", true);
    expect(await where((await save()).body.id)).toBe("ws-b");
  });

  it("with Company off, a shared save goes to the one team that is open; with both off it is refused", async () => {
    await turn("company", false);
    expect(await where((await save({ workspace: "company" })).body.id)).toBe("ws-b");
    await turn("teams", false);
    const both = await save({ workspace: "company" });
    expect([both.status, both.body.code]).toEqual([409, "locker_closed"]);
    expect((await api("GET", "/health")).body.team).toBe(false);
    expect((await save()).status).toBe(200);
    expect((await api("GET", "/list", undefined, bob.token)).status).toBe(200);
  });

  it("with Team Lockers off, a shared save asks before it goes to the whole company", async () => {
    const root = roots.companyWorkspaceId;
    await turn("teams", false);
    const asked = await save({ workspace: "company" });
    expect([asked.status, asked.body.error]).toEqual([400, expect.stringContaining("Name one")]);
    expect((await api("GET", "/lockers", undefined, bob.token)).body.newGoesTo.id).toBe("personal");
    expect(await where((await save({ workspace: "company", team: root })).body.id)).toBe(root);
    expect((await api("POST", "/lockers/default", { id: root }, bob.token)).body.newGoesTo.id).toBe(root);
    expect(await where((await save({ workspace: "company" })).body.id)).toBe(root);
    // Somebody on no team has one place to share, as before.
    const eve = await createMember(env, { name: "Eve" });
    expect(await where((await api("POST", "/capture", { content: "a note by Eve", workspace: "company" }, eve.token)).body.id)).toBe(root);
  });

  it("does not make a closed or foreign locker the default", async () => {
    await team("ws-c", "Secret", roots.ownerUserId);
    expect((await api("POST", "/lockers/default", { id: "ws-c" }, bob.token)).status).toBe(400);
    await turn("teams", false);
    expect((await api("POST", "/lockers/default", { id: "ws-b" }, bob.token)).body.code).toBe("locker_closed");
    for (const id of [undefined, "", 7]) expect((await api("POST", "/lockers/default", { id }, bob.token)).status).toBe(400);
    expect(await rows(`SELECT default_team, default_share FROM users WHERE id = ?`, bob.userId)).toEqual([{ default_team: "", default_share: "" }]);
    expect((await api("POST", "/lockers/default", { id: "personal" }, bob.token)).body.newGoesTo).toEqual({ id: "personal", setBy: "you" });
  });

  it("GET /lockers/closing counts what closing affects, and names no locker the admin is not in", async () => {
    await team("ws-c", "Secret", bob.userId);
    for (const [id, where] of [["a", "ws-b"], ["b", "ws-b"], ["c", "ws-c"], ["d", roots.companyWorkspaceId]]) await memory(id, where);
    await api("POST", "/lockers/default", { id: "ws-b" }, bob.token);
    const admin = await createMember(env, { name: "Ada", role: "admin" });
    await run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, 'ws-b', 1)`, admin.member.userId);
    const ask = (which: string, token = OWNER) => api("GET", `/lockers/closing?which=${which}`, undefined, token);
    expect((await ask("teams")).body).toEqual({
      ok: true, memories: 3, waiting: 0, defaults: 1, integrations: [],
      lockers: [{ id: "ws-b", name: "Platform", people: 3, memories: 2 }, { id: "ws-c", name: "Secret", people: 1, memories: 1 }],
    });
    const seen = (await ask("teams", admin.token)).body;
    expect(seen.memories).toBe(3);
    expect(seen.lockers.map((l: any) => l.id)).toEqual(["ws-b"]);
    expect((await ask("company")).body).toMatchObject({ memories: 1, lockers: [{ id: roots.companyWorkspaceId }] });
    expect((await ask("everything")).status).toBe(400);
  });

  it("counts a person without a default only where their new shared memories really go: their one open locker", async () => {
    await run(`UPDATE users SET default_share = 'company' WHERE id = ?`, bob.userId);
    const defaults = async (which: string) => (await api("GET", `/lockers/closing?which=${which}`)).body.defaults;
    // On two open ones and no choice made: such a save is refused, so it goes to neither.
    expect((await save()).status).toBe(400);
    expect([await defaults("teams"), await defaults("company")]).toEqual([0, 0]);
    await turn("company", false);
    expect(await where((await save()).body.id)).toBe("ws-b");
    expect([await defaults("teams"), await defaults("company")]).toEqual([1, 0]);
    // With Team Lockers off nothing is picked for them, not even the one that is open.
    await turn("company", true);
    await turn("teams", false);
    expect((await save()).status).toBe(400);
    expect([await defaults("teams"), await defaults("company")]).toEqual([0, 0]);
  });

  it("a refusal says that the default chose the locker, also when it is the only one still open", async () => {
    await api("POST", "/lockers/default", { id: roots.companyWorkspaceId }, bob.token);
    await run(`UPDATE workspaces SET share_mode = 'restricted' WHERE id = ?`, roots.companyWorkspaceId);
    await turn("teams", false);
    const refused = await save({ workspace: "company" });
    expect([refused.status, refused.body.error]).toEqual([403, expect.stringContaining("chosen by your default")]);
    expect((await save({ workspace: "company", team: roots.companyWorkspaceId })).body.error).not.toContain("chosen by your default");
  });
});

describe("while a locker is closed", () => {
  let dana: { userId: string; token: string };
  beforeEach(async () => {
    await upgrade(async () => {
      const made = await createMember(env, { name: "Dana" });
      dana = { userId: made.member.userId, token: made.token };
    });
  });

  it("a save that started before it closed does not land after", async () => {
    whileThinking = () => turn("company", false);
    const late = await api("POST", "/capture", { content: "started while it was open", workspace: "company" }, dana.token);
    expect(whileThinking).toBeNull();
    expect([late.status, late.body.code]).toEqual([409, "locker_closed"]);
    expect(await rows(`SELECT id FROM entries`)).toEqual([]);
  });

  it("nor does an edit", async () => {
    await run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES ('m', 'as it was', '[]', 'test', 1000, '[]', ?, ?)`, roots.companyWorkspaceId, dana.userId);
    whileThinking = () => turn("company", false);
    const late = await api("POST", "/update", { id: "m", content: "changed" }, dana.token);
    expect(whileThinking).toBeNull();
    // The same answer as for any edit that was overtaken. Trying again finds nothing under that ID.
    expect(late).toEqual({ status: 409, body: { ok: false, error: "Entry changed while saving, try again", code: "changed" } });
    expect((await api("POST", "/update", { id: "m", content: "changed" }, dana.token)).status).toBe(404);
    expect(await rows(`SELECT content FROM entries`)).toEqual([{ content: "as it was" }]);
  });

  /** Answers like Workers AI: a vector, or a stream of text. The first question that `asks` recognises runs `now`. */
  const model = (asks: string, answer: string, now: () => Promise<unknown>) => {
    let asked = false;
    env = { ...env, AI: { run: async (_model: string, opts: any) => {
      if (!opts?.messages) return { data: [new Array(512).fill(0.1)] };
      const mine = JSON.stringify(opts.messages).includes(asks);
      if (mine && !asked) { asked = true; await now(); }
      return new Response(`data: ${JSON.stringify({ response: mine ? answer : "3" })}\n\ndata: [DONE]\n\n`).body;
    } } as unknown as Ai };
    return () => asked;
  };

  // Each with a run where nothing closes, so the empty result is known to come from the closing.
  it.each([[false, 1], [true, 0]])("nor does a digest (closed meanwhile: %s), and its sources are not marked", async (closes, digests) => {
    for (let i = 0; i < 12; i++) await memory(`d${i}`, roots.companyWorkspaceId, ["roadmap"], `A decision about the roadmap, number ${i}, with enough words to be worth a digest.`);
    const asked = model("roadmap, number", "A digest of the roadmap decisions that is long enough to be kept as a memory.", async () => { if (closes) await turn("company", false); });
    await compressTag("roadmap", env, ctx, { workspaceIds: [roots.companyWorkspaceId], askedFor: true });
    expect(asked()).toBe(true);
    expect(await rows(`SELECT id FROM entries WHERE tags LIKE '%"synthesized"%'`)).toHaveLength(digests);
    expect((await rows(`SELECT id FROM entries WHERE tags LIKE '%rolled-up%'`)).length > 0).toBe(!closes);
  });

  it.each([[false, 1, "used"], [true, 0, "pending"]])("nor does a weekly insight (closed meanwhile: %s), and its pair stays unused", async (closes, insights, status) => {
    await memory("a", roots.companyWorkspaceId, ["pricing"], "Decision: price tier 0 flat at nine dollars a month for predictable billing.");
    await memory("b", roots.companyWorkspaceId, ["pricing"], "Decision: move tier 0 to usage-based billing instead of flat pricing.");
    await run(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, signal, status, created_at) VALUES ('c', 'a', 'b', 0.87, 9000000000, 10, 'vector', 'pending', 1)`);
    await run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e', 'a', 'b', 'relates_to', 0.9, 'inferred', '{}', 1, 1, ?)`, roots.companyWorkspaceId);
    const asked = model("Memory A:", '{"insight": true, "shape": "contradiction", "text": "You priced this tier at nine dollars flat, then moved it entirely to usage-based billing.", "relationship": "caused_by", "source": "B", "target": "A"}', async () => { if (closes) await turn("company", false); });
    await runWeeklyInsights(env, ctx, { onlyWorkspaceIds: [roots.companyWorkspaceId] });
    expect(asked()).toBe(true);
    expect(await rows(`SELECT id FROM entries WHERE id NOT IN ('a', 'b')`)).toHaveLength(insights);
    expect(await rows(`SELECT status FROM insight_candidates`)).toEqual([{ status }]);
    // The guess goes only when the typed link that replaces it is there.
    expect((await rows(`SELECT type FROM edges WHERE type = 'relates_to' AND provenance = 'inferred'`)).length).toBe(closes ? 1 : 0);
  });

  /** Runs `now` once, just before the first statement that matches goes to the database. */
  const before = (matches: RegExp, now: () => Promise<unknown>) => {
    const db = env.DB;
    let done = false;
    const first = async () => { if (!done) { done = true; await now(); } };
    const wrap = (statement: any, hit: boolean): any => new Proxy(statement, { get: (on, key) => {
      if (key === "raw_") return on;
      if (key === "hit_") return hit;
      if (key === "bind") return (...args: unknown[]) => wrap(on.bind(...args), hit);
      if (hit && (key === "all" || key === "first" || key === "run")) return async (...args: unknown[]) => { await first(); return on[key](...args); };
      return typeof on[key] === "function" ? on[key].bind(on) : on[key];
    } });
    env = { ...env, DB: {
      prepare: (sql: string) => wrap(db.prepare(sql), matches.test(sql)),
      batch: async (list: any[]) => { if (list.some((s) => s.hit_)) await first(); return db.batch(list.map((s) => s.raw_ ?? s)); },
    } as unknown as Env["DB"] };
    return () => done;
  };
  /** Closes the Company Locker as another request would, past the wrapped database. */
  const close = () => run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'COMPANY_LOCKER'`);
  const open = () => run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'COMPANY_LOCKER'`);

  /** The Company Locker with two memories, a link and a project in it. */
  const filled = async () => {
    await memory("a", roots.companyWorkspaceId);
    await memory("b", roots.companyWorkspaceId);
    await run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e', 'a', 'b', 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, roots.companyWorkspaceId);
    await run(`INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at) VALUES ('p', ?, 'P', '', '[]', 'active', 1, 1)`, roots.companyWorkspaceId);
  };
  const size = (body: any) => [body.entries.length, body.edges.length, body.projects.length];
  /** Every read of the export, whichever is asked first. */
  const EXPORT_READS = [/last_updated, recall_count/, /WITH mine/, /aliases, status, created_at, updated_at FROM projects/];

  it.each(EXPORT_READS.map((r) => [r]))("an export has all of a locker or none of it, when it closes before %s", async (read) => {
    await filled();
    expect(size((await api("GET", "/export", undefined, dana.token)).body)).toEqual([2, 1, 1]);
    const closed = before(read, close);
    const { body } = await api("GET", "/export", undefined, dana.token);
    expect(size(body)).toEqual([0, 0, 0]);
    expect(body.teams).toEqual([]); // The file does not say that it holds this locker.
    expect(closed()).toBe(true);
  });

  it.each(EXPORT_READS.map((r) => [r]))("a backup is refused, not made smaller, when it closes before %s and opens again", async (read) => {
    await filled();
    const made = await api("POST", "/export-tokens", { name: "nightly", teams: [roots.companyWorkspaceId] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(size((await api("GET", "/export", undefined, made.body.token)).body)).toEqual([2, 1, 1]);
    // Open again before the token is looked at for the second time.
    const closed = before(read, close);
    const db = env.DB;
    env = { ...env, DB: { prepare: (sql: string) => db.prepare(sql), batch: async (list: any[]) => {
      const out = await db.batch(list);
      if (closed()) await open();
      return out;
    } } as unknown as Env["DB"] };
    const late = await api("GET", "/export", undefined, made.body.token);
    expect(closed()).toBe(true);
    expect([late.status, late.body.code]).toEqual([409, "locker_closed"]);
  });

  it("a memory cannot be moved out of it by a request that began before", async () => {
    await run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES ('m', 'shared', '[]', 'test', 1000, '[]', ?, ?)`, roots.companyWorkspaceId, dana.userId);
    const closed = before(/^UPDATE entries SET workspace_id = \? WHERE id = \?/, close);
    const late = await api("POST", "/share", { id: "m", workspace: "personal" }, dana.token);
    expect(closed()).toBe(true);
    expect([late.status, late.body.ok]).toEqual([409, false]);
    expect(await rows(`SELECT workspace_id FROM entries`)).toEqual([{ workspace_id: roots.companyWorkspaceId }]);
    expect(await rows(`SELECT 1 FROM entry_events WHERE event = 'unshared'`)).toEqual([]);
  });

  it("a digest that comes to it after it closed does not read its memories", async () => {
    for (let i = 0; i < 12; i++) await memory(`d${i}`, roots.companyWorkspaceId, ["roadmap"], `A decision about the roadmap, number ${i}, with enough words to be worth a digest.`);
    const asked = model("roadmap, number", "A digest.", async () => {});
    const closed = before(/AS row_version FROM entries/, close);
    await compressTag("roadmap", env, ctx, { workspaceIds: [roots.companyWorkspaceId], askedFor: true });
    expect([closed(), asked()]).toEqual([true, false]);
  });

  it("a project change that was not written is not reported as saved, even when it opened again", async () => {
    await run(`INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at) VALUES ('p', ?, 'P', '', '[]', 'active', 1, 1)`, roots.companyWorkspaceId);
    before(/^UPDATE projects SET/, close);
    const reopened = before(/w\.name AS name FROM workspaces w WHERE w\.id = \? AND/, () => run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'COMPANY_LOCKER'`));
    const late = await updateProject(env.DB, roots.companyWorkspaceId, "p", { name: "Q" }).catch((e) => e);
    expect(reopened()).toBe(true);
    expect(late.status).toBe(409);
  });

  describe("a restore of a project into it", () => {
    const INSERT = /^INSERT INTO projects/;
    const restore = async () => (await api("POST", "/import?restore_teams=1", { version: 3, entries: [], projects: [{ id: "p", name: "P", workspace_id: roots.companyWorkspaceId }] })).body;
    const counts = (body: any) => [body.projects_imported, body.projects_skipped, body.projects_failed];

    it.each([["still closed", "locker_closed"], ["open again", "insert_error"]])("that did not land is a failure, not a success (%s)", async (state, reason) => {
      const closed = before(INSERT, close);
      if (state === "open again") before(/w\.share_mode AS mode/, () => run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'COMPANY_LOCKER'`));
      const body = await restore();
      expect(closed()).toBe(true);
      expect(counts(body)).toEqual([0, 0, 1]);
      expect(body.results).toEqual([{ project_id: "p", status: "failed", reason, detail: expect.any(String) }]);
      expect(await rows(`SELECT id FROM projects`)).toEqual([]);
    });

    it("that lost to the same project being made meanwhile is a skip", async () => {
      const made = before(INSERT, () => run(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('p', ?, 'Theirs', 1, 1)`, roots.companyWorkspaceId));
      expect(counts(await restore())).toEqual([0, 1, 0]);
      expect(made()).toBe(true);
      expect(await rows(`SELECT name FROM projects`)).toEqual([{ name: "Theirs" }]);
    });
  });

  describe("the insight pass", () => {
    const position = async () => JSON.parse((await env.OAUTH_KV.get(ACCRUAL_CURSOR_KEY))!).id;
    const note = (id: string, workspace: string, at: number, vectors = "[]") =>
      run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, '[]', 'test', ?, ?, ?, '')`, id, `${id}: a decision about the pricing model, long enough to be looked at by this pass.`, at, vectors, workspace);

    it.each([["with something to compare", '["v"]'], ["with nothing to compare", "[]"]])("does not move past it when it opened while the pass was running (%s)", async (_what, vectors) => {
      await note("early", roots.companyWorkspaceId, 1000);
      await runInsightAccrual(env, ctx);
      await note("shared", roots.companyWorkspaceId, 2000);
      await turn("company", false);
      await note("own", roots.ownerPersonalWorkspaceId, 3000, vectors);
      const pass = env;
      // After the pass chose its memories, and before it writes how far it got.
      let opened = false;
      const open = async (out: any) => { if (!opened) { opened = true; await turn("company", true); } return out; };
      const chooses = (sql: string) => /importance_score, vector_ids, workspace_id/.test(sql);
      const wrap = (statement: any): any => new Proxy(statement, { get: (on, key) => {
        if (key === "raw_") return on;
        if (key === "bind") return (...args: unknown[]) => wrap(on.bind(...args));
        if (key === "all") return async () => open(await on.all());
        return typeof on[key] === "function" ? on[key].bind(on) : on[key];
      } });
      const DB = {
        prepare: (sql: string) => (chooses(sql) ? wrap(pass.DB.prepare(sql)) : pass.DB.prepare(sql)),
        batch: async (list: any[]) => {
          const out = await pass.DB.batch(list.map((s) => s.raw_ ?? s));
          return list.some((s) => s.raw_) ? open(out) : out;
        },
      } as unknown as Env["DB"];
      await runInsightAccrual({ ...pass, DB, VECTORIZE: { getByIds: async (ids: string[]) => ids.map((id) => ({ id, values: [1] })), query: async () => ({ matches: [] }) } as any }, ctx);
      expect(opened).toBe(true);
      expect(await position()).toBe("early");
      await runInsightAccrual(env, ctx);
      expect(await position()).toBe("own");
    });

    it("comes back to it even when closing could not note the place", async () => {
      await note("early", roots.companyWorkspaceId, 1000);
      await runInsightAccrual(env, ctx);
      await note("shared", roots.companyWorkspaceId, 2000);
      const put = env.OAUTH_KV.put.bind(env.OAUTH_KV);
      const failing = async (now: () => Promise<unknown>) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        env.OAUTH_KV.put = (async (key: string, ...rest: any[]) => { if (key.startsWith(`${ACCRUAL_CURSOR_KEY}:`)) throw new Error("KV is down"); return (put as any)(key, ...rest); }) as any;
        await now();
        env.OAUTH_KV.put = put;
      };
      await failing(() => turn("company", false));
      expect(await env.OAUTH_KV.get(`${ACCRUAL_CURSOR_KEY}:company`)).toBeNull();
      await note("own", roots.ownerPersonalWorkspaceId, 3000);
      // A pass that cannot note it either stays where it is.
      await failing(() => runInsightAccrual(env, ctx));
      expect(await position()).toBe("early");
      await runInsightAccrual(env, ctx);
      expect(await position()).toBe("own");
      await turn("company", true);
      expect(await position()).toBe("early");
    });

    it("comes back to it when a pass finished just before it opened", async () => {
      await note("early", roots.companyWorkspaceId, 1000);
      await runInsightAccrual(env, ctx);
      await note("shared", roots.companyWorkspaceId, 2000);
      await turn("company", false);
      await note("own", roots.ownerPersonalWorkspaceId, 3000);
      const pass = env;
      const ran = before(/INSERT INTO sign_in_state/, () => runInsightAccrual(pass, ctx));
      await turn("company", true);
      expect(ran()).toBe(true);
      expect(await position()).toBe("early");
    });

    it("notes nothing for a locker nobody closed: it held nothing, and its first opening starts nothing over", async () => {
      await run(`UPDATE sign_in_state SET value = 'off', updated_by = ''`);
      await note("own", roots.ownerPersonalWorkspaceId, 3000);
      await runInsightAccrual(env, ctx);
      expect(await env.OAUTH_KV.get(`${ACCRUAL_CURSOR_KEY}:company`)).toBeNull();
      await turn("company", true);
      expect(await position()).toBe("own");
    });
  });

  it("opening it again after its place in the insight pass could not be restored tries once more", async () => {
    const task = (id: string, workspace: string, at: number) =>
      run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, '[]', 'test', ?, '[]', ?, '')`, id, id, at, workspace);
    const position = async () => JSON.parse((await env.OAUTH_KV.get(ACCRUAL_CURSOR_KEY))!).id;
    await task("early", roots.companyWorkspaceId, 1000);
    await runInsightAccrual(env, ctx);
    await task("shared", roots.companyWorkspaceId, 2000);
    await turn("company", false);
    await task("own", roots.ownerPersonalWorkspaceId, 3000);
    await runInsightAccrual(env, ctx);
    const put = env.OAUTH_KV.put.bind(env.OAUTH_KV);
    const failing = async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      env.OAUTH_KV.put = (async (key: string, ...rest: any[]) => { if (key === ACCRUAL_CURSOR_KEY) throw new Error("KV is down"); return (put as any)(key, ...rest); }) as any;
      await turn("company", true);
      env.OAUTH_KV.put = put;
      expect(await position()).toBe("own");
    };
    await failing();
    await turn("company", true);
    expect(await position()).toBe("early");
    // The same by closing and opening: the place that was kept first is the one that counts.
    await turn("company", false);
    await runInsightAccrual(env, ctx);
    await failing();
    await turn("company", false);
    await turn("company", true);
    expect(await position()).toBe("early");
  });

  it("its memories get their turn at the nightly passes after it opens, and nothing is asked of the model twice", async () => {
    const asked: string[] = [];
    env.AI = { run: async (_model: string, input: any) => {
      asked.push(/Memory:\n(.*)/.exec(input.messages[0].content)![1]);
      return new Response(`data: {"response":"{\\"is_commitment\\": false}"}\n\ndata: [DONE]\n\n`).body;
    } } as unknown as Ai;
    const night = async () => runWhenExtractPass(env, ctx, await nextWorkspace(env));
    const position = async () => JSON.parse((await env.OAUTH_KV.get(ACCRUAL_CURSOR_KEY))!).id;
    const task = (id: string, workspace: string, at: number) =>
      run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, '["task"]', 'test', ?, '[]', ?, '')`, id, id, at, workspace);
    await task("early", roots.companyWorkspaceId, 1000);
    await night();
    await runInsightAccrual(env, ctx);
    await task("shared", roots.companyWorkspaceId, 2000);
    await turn("company", false);
    await task("own", roots.ownerPersonalWorkspaceId, 3000);
    for (let i = 0; i < 2; i++) { await night(); await runInsightAccrual(env, ctx); }
    expect(asked).toEqual(["early", "own"]);
    expect(await position()).toBe("own");

    await turn("company", true);
    expect(await position()).toBe("early");
    for (let i = 0; i < 3; i++) await night();
    expect(asked).toEqual(["early", "own", "shared"]);
    // Opening what is open already takes nothing back.
    await runInsightAccrual(env, ctx);
    await turn("company", true);
    expect(await position()).toBe("own");
  });

  it("a night that cannot read which locker is next leaves the when pass out, instead of reading them all from an old position", async () => {
    env.AI = { run: async () => { throw new Error("AI down"); } } as unknown as Ai;
    await run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES ('t', 'Call the plumber tomorrow', '["task","kind:task","status:draft"]', 'test', 1000, '["t"]', ?, '')`, roots.ownerPersonalWorkspaceId);
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql: string) => { if (sql.includes("FROM maintenance_cursor")) throw new Error("D1 down"); return prepare(sql); };
    const jobs: Promise<unknown>[] = [];
    await worker.scheduled({ cron: "0 1 * * *", scheduledTime: Date.now() } as any, env, { waitUntil: (p: Promise<unknown>) => jobs.push(p) } as any);
    await Promise.allSettled(jobs);
    expect(await env.OAUTH_KV.get("when:cursor")).toBeNull();
  });

  it("requests for approval wait: they cannot be decided or lost, and go on when it opens", async () => {
    await run(`UPDATE workspaces SET share_mode = 'approval' WHERE id = ?`, roots.companyWorkspaceId);
    // Deciding needs a person who signed in, not the token.
    await run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 1, ?)`, await hashToken("s-owner"), roots.ownerUserId, Date.now() + 9e8);
    const decide = (method: string, path: string, body?: unknown) => send(method, path, { Cookie: "__Host-sb_session=s-owner", "X-SB-Session": "1", Origin: ORIGIN }, body);
    const asked = await api("POST", "/capture", { content: "please add this", workspace: "company" }, dana.token);
    expect(asked.body.pending, JSON.stringify(asked.body)).toBeTruthy();
    const waiting = () => rows(`SELECT * FROM share_requests`);
    const queue = async () => (await decide("GET", "/approvals")).body.requests;
    const kept = await waiting();
    const [{ id, version }] = await queue();
    expect(kept).toMatchObject([{ id, status: "pending" }]);
    await turn("company", false);
    expect(await queue()).toEqual([]);
    for (const action of ["approve", "reject"]) expect((await decide("POST", `/approvals/${id}/${action}`, { version, reason: "no" })).status).toBeGreaterThanOrEqual(400);
    expect(await waiting()).toEqual(kept);
    await turn("company", true);
    expect(await queue()).toHaveLength(1);
    expect((await decide("POST", `/approvals/${id}/approve`, { version })).status).toBe(200);
  });

  it("an export token for it is refused, and works again after", async () => {
    await memory("m", roots.companyWorkspaceId);
    const token = (await api("POST", "/export-tokens", { name: "backup", teams: [roots.companyWorkspaceId] })).body.token;
    const read = () => api("GET", "/export", undefined, token);
    expect((await read()).body.entries).toHaveLength(1);
    await turn("company", false);
    expect(await read()).toMatchObject({ status: 409, body: { code: "locker_closed" } });
    await turn("company", true);
    expect((await read()).body.entries).toHaveLength(1);
  });
});
