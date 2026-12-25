/**
 * Keys for scripts: named, limited to some routes and to one locker or all, always with an end date, and never
 * more than the person who made them has. Everything a key may not do has to fail here.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker, { resolveExternalToken } from "../../src/index";
import { defaultHandler } from "../../src/routes";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { scanAllRoutes } from "../helpers/route-scan";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember, rotateMemberToken, setMemberSuspended } from "../../src/lib/team-admin";
import { hashToken, resolveIdentityFromToken } from "../../src/lib/identity";
import { createScriptKey, MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON } from "../../src/lib/script-keys";
import { createExportToken } from "../../src/lib/export-tokens";
import type { Env } from "../../src/env";

const OWNER = "test-token";
const TEAM_B = "ws-team-b";
const TEAM_C = "ws-team-c";
const ORIGIN = "https://brain.example";
const DAY = 86_400_000;

let sqlite: SqliteD1;
let env: Env;
let waits: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
type Person = { userId: string; personal: string; token: string; session: string };
let ada: Person; // admin on company, B and C
let dana: Person; // member on company and B

const jsonOf = (res: Response) => res.json() as Promise<any>;
const rows = async (sql: string, ...args: unknown[]) => ((await sqlite.db.prepare(sql).bind(...args).all()) as { results: any[] }).results;
const run = (sql: string, ...args: unknown[]) => sqlite.db.prepare(sql).bind(...args).run();

const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) => worker.fetch(new Request(`${ORIGIN}${path}`, {
  method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
}), env, ctx);
const call = (method: string, path: string, token: string, body?: unknown) => send(method, path, { Authorization: `Bearer ${token}` }, body);
/** The same request from the dashboard of someone who signed in with a passkey. */
const asPerson = (who: Person, method: string, path: string, body?: unknown) =>
  send(method, path, { Cookie: `__Host-sb_session=${who.session}`, "X-SB-Session": "1", Origin: ORIGIN }, body);

async function person(name: string, role: "admin" | "member"): Promise<Person> {
  const { member, token } = await createMember(env, { name, role });
  const session = `session-of-${name}`;
  await run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'passkey', 1, ?)`, await hashToken(session), member.userId, Date.now() + 400 * DAY);
  await run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, member.userId, TEAM_B);
  return { userId: member.userId, personal: member.personalWorkspaceId, token, session };
}

async function makeKey(who: Person, input: Record<string, unknown> = {}): Promise<{ id: string; key: string; expiresAt: number }> {
  const res = await asPerson(who, "POST", "/script-keys", { name: "copier", ...input });
  expect(res.status, await res.clone().text()).toBe(201);
  return jsonOf(res);
}
const everything = { scopes: ["read", "write", "delete", "export"], locker: "all" };

const seed = (id: string, workspaceId: string, actorId = "", tags: string[] = [], content = `memory ${id}`) => run(
  `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, ?, 'test', 1000, 1000, '[]', ?, ?)`,
  id, content, JSON.stringify(tags), workspaceId, actorId,
);
const entry = async (id: string) => (await rows(`SELECT * FROM entries WHERE id = ?`, id))[0];

async function expectUnknown(res: Response, what?: string) {
  expect(res.status, what).toBe(401);
  expect(await jsonOf(res), what).toEqual({ ok: false, error: "Unauthorized", code: "invalid_token" });
}

beforeEach(async () => {
  resetDatabaseInit();
  waits = [];
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  for (const [id, name] of [[TEAM_B, "Platform"], [TEAM_C, "Finance"]]) await run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, name, Date.now() + 1000);
  ada = await person("Ada", "admin");
  dana = await person("Dana", "member");
  await run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, ada.userId, TEAM_C);
});

afterEach(async () => {
  await Promise.allSettled(waits);
  vi.restoreAllMocks();
  sqlite?.close();
});

describe("which routes a key reaches", () => {
  /** What each scope opens, spelled out: a change to the list in src has to be made here too. */
  const OPEN: Record<string, string[]> = {
    any: ["GET /health"],
    read: ["GET /recall", "POST /recall", "GET /list", "GET /count", "GET /brief", "GET /skills", "GET /skills/:id", "GET /skills/:id/export"],
    write: ["POST /capture", "POST /append", "POST /update", "POST /import", "POST /vectorize-pending"],
    delete: ["POST /forget"],
    export: ["GET /export"],
  };
  const pathOf = (route: string) => route.replace(":provider/:action", "notion/connect").replace(":id/:action", "x/approve").replace(/:(id|slug)/, "x").replace("/:item", "/y").replace("/:n", "/1").replace("/:seq", "/1").replaceAll("*", "x");
  const tryRoute = (route: string, key: string) => {
    const [method, path] = pathOf(route).split(" ");
    return call(method, path, key, method === "GET" || method === "HEAD" ? undefined : {});
  };
  // Pages and endpoints outside src/routes' own `if` checks, and one that does not exist.
  const OTHERS = ["GET /oauth/authorize", "POST /oauth/authorize", "POST /mcp", "GET /mcp", "GET /no-such-route", "POST /script-keys/", "PUT /capture", "HEAD /list", "OPTIONS /list"];

  it("opens exactly the listed routes, and answers every other as if the key did not exist", async () => {
    const { key } = await makeKey(ada, everything);
    const { found } = scanAllRoutes();
    const open = Object.values(OPEN).flat();
    expect(open.filter(r => !found.includes(r))).toEqual([]);
    expect(found.map(pathOf).filter(p => /[:*]/.test(p.replace(/urn:ietf:params:scim:schemas:core:2\.0:(User|Group)$/, "")))).toEqual([]);
    const reached: string[] = [];
    for (const route of [...new Set([...found, ...OTHERS])]) {
      const res = await tryRoute(route, key);
      if (res.status !== 401) reached.push(route);
      else if (!route.startsWith("HEAD") && !route.endsWith("/mcp")) await expectUnknown(res, route);
    }
    expect(reached.sort()).toEqual([...open].sort());
  });

  it("opens to each scope only its own", async () => {
    for (const scope of ["read", "write", "delete", "export"]) {
      const { key } = await makeKey(ada, { scopes: [scope] });
      for (const [needs, routes] of Object.entries(OPEN)) for (const route of routes) {
        const res = await tryRoute(route, key);
        if (needs === "any") expect(res.status, `${scope}: ${route}`).toBe(200); // the command line tool asks it whether a key works at all
        else if (needs === scope) expect(res.status, `${scope}: ${route}`).not.toBe(401);
        else await expectUnknown(res, `${scope}: ${route}`);
      }
    }
  });

  it("refuses before any handler runs, so a route added later is refused too", async () => {
    const { key } = await makeKey(ada, everything);
    const prepare = vi.spyOn(env.DB, "prepare");
    await expectUnknown(await defaultHandler.fetch(new Request(`${ORIGIN}/added-later`, { headers: { Authorization: `Bearer  ${key}` } }), env, ctx));
    expect(prepare).not.toHaveBeenCalled();
  });

  it("opens nothing to an AI tool, nor through the token form or next to someone's session", async () => {
    const { key } = await makeKey(ada, everything);
    expect(await resolveExternalToken({ token: key, request: new Request(ORIGIN), env }, `${ORIGIN}/mcp`)).toBeNull();
    expect(await resolveIdentityFromToken(key, env)).toBeNull();
    const both = { Authorization: `Bearer ${key}`, Cookie: `__Host-sb_session=${ada.session}`, "X-SB-Session": "1", Origin: ORIGIN };
    await expectUnknown(await send("GET", "/team/me", both));
    await expectUnknown(await send("POST", "/script-keys", both, { name: "second" }));
    // Typed into the page an AI tool opens, as a token would be.
    const { handleOAuthAuthorize } = await import("../../src/oauth/authorize");
    const approve = vi.fn();
    const oauth = { ...env, OAUTH_PROVIDER: { parseAuthRequest: async () => ({ clientId: "c", redirectUri: "https://x.example/cb", scope: [], state: "s" }), lookupClient: async () => ({ clientId: "c", redirectUris: ["https://x.example/cb"] }), completeAuthorization: approve } } as unknown as Env;
    const form = new URLSearchParams({ password: key, token: key });
    await handleOAuthAuthorize(new Request(`${ORIGIN}/oauth/authorize`, { method: "POST", body: form, headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN } }), oauth).catch(() => {});
    expect(approve).not.toHaveBeenCalled();
  });
});

describe("making a key", () => {
  it("gives the least by default, shows the key once and stores only its hash", async () => {
    const before = Date.now();
    const res = await asPerson(dana, "POST", "/script-keys", { name: "  hook  " });
    expect(res.status).toBe(201);
    const made = await jsonOf(res);
    expect(made.key).toMatch(/^sbk_[A-Za-z0-9_-]{43}$/);
    expect(made).toMatchObject({ ok: true, name: "hook", scopes: ["read"] });
    const [row] = await rows(`SELECT * FROM export_tokens`);
    expect(row).toMatchObject({ scopes: "read", locker: "personal", team_ids: "[]", created_by: dana.userId, token_hash: await hashToken(made.key), revoked_at: null, last_used_at: null });
    expect(row.expires_at - before).toBeGreaterThanOrEqual(90 * DAY);
    expect(row.expires_at - before).toBeLessThan(90 * DAY + 60_000);
    const list = await (await asPerson(dana, "GET", "/script-keys")).text();
    await Promise.all(waits);
    for (const text of [list, JSON.stringify(await rows(`SELECT * FROM admin_events`))]) {
      expect(text).toContain("hook");
      expect(text).not.toContain(made.key);
      expect(text).not.toContain(row.token_hash);
    }
  });

  it("refuses what it does not understand, and an end date past a year or none", async () => {
    for (const bad of [
      { name: "" }, { name: "x".repeat(61) }, { name: 4 }, { scopes: [] }, { scopes: ["admin"] }, { scopes: "read" }, { scopes: [["read"]] },
      { days: 0 }, { days: 366 }, { days: 1.5 }, { days: "90" }, { days: null, scopes: ["nope"] }, { locker: "" }, { locker: 5 },
    ]) expect((await asPerson(ada, "POST", "/script-keys", { name: "k", ...bad })).status, JSON.stringify(bad)).toBe(400);
    expect((await asPerson(ada, "POST", "/script-keys", null)).status).toBe(400);
    for (const locker of [TEAM_C, "ws-none", ada.personal]) expect((await asPerson(dana, "POST", "/script-keys", { name: "k", locker })).status).toBe(404);
    expect(await rows(`SELECT id FROM export_tokens`)).toEqual([]);
    expect((await makeKey(ada, { days: 365 })).expiresAt).toBeLessThanOrEqual(Date.now() + 365 * DAY);
  });

  it("needs a person: a session or the owner's password, never a member's or a stored admin token, or an export token", async () => {
    const { id } = await makeKey(ada);
    const exportToken = (await jsonOf(await asPerson(ada, "POST", "/export-tokens", { name: "b", teams: [TEAM_B] }))).token;
    for (const token of [ada.token, dana.token]) {
      expect((await call("POST", "/script-keys", token, { name: "k" })).status).toBe(403);
      expect((await call("POST", "/script-keys/revoke", token, { id })).status).toBe(403);
      expect((await jsonOf(await call("GET", "/script-keys", token))).can_change).toBe(false);
    }
    expect((await call("POST", "/script-keys", exportToken, { name: "k" })).status).toBe(401);
    expect((await rows(`SELECT revoked_at FROM export_tokens WHERE id = ?`, id))[0].revoked_at).toBeNull();
    expect((await jsonOf(await call("GET", "/script-keys", OWNER))).can_change).toBe(true);
    expect((await call("POST", "/script-keys", OWNER, { name: "k" })).status).toBe(201);
  });

  it("makes none when the session, the person or the team went between the check and the write", async () => {
    const identity = { ...(await resolveIdentityFromToken(dana.token, env))!, auth: { via: "session" as const } };
    const session = await hashToken(dana.session);
    const late = (input = {}) => createScriptKey(env, identity, { name: "late", ...input }, session);
    await run(`UPDATE users SET suspended = 1 WHERE id = ?`, dana.userId);
    await expect(late()).rejects.toMatchObject({ status: 409 });
    await run(`UPDATE users SET suspended = 0 WHERE id = ?`, dana.userId);
    await run(`UPDATE workspaces SET deleting = 'claim' WHERE id = ?`, TEAM_B);
    await expect(late({ locker: TEAM_B })).rejects.toMatchObject({ status: 409 });
    await run(`UPDATE workspaces SET deleting = '' WHERE id = ?`, TEAM_B);
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, dana.userId, TEAM_B);
    await expect(late({ locker: TEAM_B })).rejects.toMatchObject({ status: 409 });
    await run(`DELETE FROM sessions WHERE user_id = ?`, dana.userId);
    await expect(late()).rejects.toMatchObject({ status: 409 });
    expect(await rows(`SELECT id FROM export_tokens`)).toEqual([]);
  });

  it("holds the cap when many are made at once, and an ended key frees its place", async () => {
    const all = await Promise.all(Array.from({ length: MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON + 6 }, (_, i) => asPerson(dana, "POST", "/script-keys", { name: `k${i}` })));
    expect(all.filter(r => r.status === 201)).toHaveLength(MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON);
    expect(all.filter(r => r.status === 400)).toHaveLength(6);
    await makeKey(ada); // someone else's places are their own
    expect((await asPerson(dana, "POST", "/script-keys", { name: "k" })).status).toBe(400);
    const [{ id }, other] = await rows(`SELECT id FROM export_tokens WHERE created_by = ?`, dana.userId);
    expect((await asPerson(dana, "POST", "/script-keys/revoke", { id })).status).toBe(200);
    await makeKey(dana);
    await run(`UPDATE export_tokens SET expires_at = 1 WHERE id = ?`, other.id);
    await makeKey(dana);
  });
});

describe("a request under way when the owner's password is replaced", () => {
  it("makes neither a script key nor a backup token with the old one", async () => {
    const owner = (await resolveIdentityFromToken(OWNER, env))!;
    const old = await hashToken(OWNER);
    await createScriptKey(env, owner, { name: "before" }, old);
    // What a setup code does when it ends everything else: the newest password is nobody's, and the stored token another.
    await run(`INSERT INTO owner_secrets (hash, user_id, created_at) VALUES ('nobodys', '', ?)`, Date.now() + 1000);
    await run(`UPDATE users SET token_hash = 'nobodys' WHERE id = ?`, owner.userId);
    await expect(createScriptKey(env, owner, { name: "late" }, old)).rejects.toMatchObject({ status: 409 });
    await expect(createExportToken(env, owner, { name: "late", teamIds: [owner.companyWorkspaceIds[0]] }, old)).rejects.toMatchObject({ status: 401 });
    expect(await rows(`SELECT name FROM export_tokens`)).toEqual([{ name: "before" }]);
  });
});

describe("when a key stops", () => {
  const works = async (key: string) => (await call("GET", "/list", key)).status === 200;

  it("on its end date, at once when switched off, and without an end date never works", async () => {
    const { id, key, expiresAt } = await makeKey(dana);
    expect(await works(key)).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(expiresAt);
    await expectUnknown(await call("GET", "/list", key));
    vi.restoreAllMocks();
    await run(`UPDATE export_tokens SET expires_at = NULL WHERE id = ?`, id);
    await expectUnknown(await call("GET", "/list", key));
    await run(`UPDATE export_tokens SET expires_at = ? WHERE id = ?`, expiresAt, id);
    expect(await works(key)).toBe(true);
    await asPerson(dana, "POST", "/script-keys/revoke", { id });
    await expectUnknown(await call("GET", "/list", key));
    await expectUnknown(await call("GET", "/list", `sbk_${"a".repeat(43)}`));
  });

  it("when its person is suspended or removed, their token is reset, or the owner's password was replaced", async () => {
    const { key } = await makeKey(dana);
    await setMemberSuspended(env, ada.userId, dana.userId, true);
    await expectUnknown(await call("GET", "/list", key));
    await setMemberSuspended(env, ada.userId, dana.userId, false);
    expect(await works(key)).toBe(true);
    await run(`UPDATE users SET removed_at = 5 WHERE id = ?`, dana.userId);
    await expectUnknown(await call("GET", "/list", key));
    await run(`UPDATE users SET removed_at = NULL WHERE id = ?`, dana.userId);

    // Counted and recorded as a key, not as a backup token.
    const out = await jsonOf(await asPerson(ada, "POST", "/team/members/token", { id: dana.userId }));
    expect(out.scriptKeysRevoked).toBe(1);
    expect(out).not.toHaveProperty("exportTokensRevoked");
    await expectUnknown(await call("GET", "/list", key));
    await Promise.all(waits);
    expect(await rows(`SELECT actor_id, target_user_id, workspace_id FROM admin_events WHERE event = 'script_key_revoked'`)).toEqual([{ actor_id: ada.userId, target_user_id: dana.userId, workspace_id: "" }]);

    const owners = (await jsonOf(await call("POST", "/script-keys", OWNER, { name: "k" }))).key;
    expect(await works(owners)).toBe(true);
    resetDatabaseInit();
    env = { ...env, AUTH_TOKEN: "a-new-owner-password", DB: Object.create(sqlite.db as object) } as Env;
    expect((await call("GET", "/list", "a-new-owner-password")).status).toBe(200);
    await expectUnknown(await call("GET", "/list", owners));
  });

  it("when its person leaves its one team, or the team goes; it never widens to anything else", async () => {
    const { id, key } = await makeKey(dana, { locker: TEAM_B });
    await run(`UPDATE workspaces SET deleting = 'claim' WHERE id = ?`, TEAM_B);
    await expectUnknown(await call("GET", "/list", key));
    await run(`UPDATE workspaces SET deleting = '' WHERE id = ?`, TEAM_B);
    expect(await works(key)).toBe(true);
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, dana.userId, TEAM_B);
    await expectUnknown(await call("GET", "/list", key));
    await run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, dana.userId, TEAM_B);
    await run(`UPDATE export_tokens SET team_ids = '[]' WHERE id = ?`, id); // what deleting a team leaves
    await expectUnknown(await call("GET", "/list", key));
  });

  it("notes when it was last used, at most once an hour, and works when that note fails", async () => {
    const { id, key } = await makeKey(dana);
    const used = async () => (await rows(`SELECT last_used_at AS at FROM export_tokens WHERE id = ?`, id))[0].at;
    await call("GET", "/list", key);
    const first = await used();
    expect(first).toBeGreaterThan(0);
    await run(`UPDATE export_tokens SET last_used_at = ? WHERE id = ?`, first - 60_000, id);
    await call("GET", "/list", key);
    expect(await used()).toBe(first - 60_000);
    await run(`UPDATE export_tokens SET last_used_at = 5 WHERE id = ?`, id);
    await run(`CREATE TRIGGER no_stamp BEFORE UPDATE ON export_tokens BEGIN SELECT RAISE(ABORT, 'no'); END`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await works(key)).toBe(true);
  });
});

describe("what a key sees", () => {
  beforeEach(async () => {
    await seed("mine", ada.personal, ada.userId, [], "MARK-MINE");
    await seed("b", TEAM_B, ada.userId, [], "MARK-B");
    await seed("c", TEAM_C, ada.userId, [], "MARK-C");
    await seed("danas", dana.personal, dana.userId, [], "MARK-DANA");
    await seed("old", "", "", [], "MARK-OLD");
  });
  const seen = async (key: string, path: string) => {
    const res = await call("GET", path, key);
    expect(res.status, path).toBe(200);
    return [...new Set((await res.text()).match(/MARK-[A-Z]+/g) ?? [])].sort();
  };

  it("is its locker alone, on every reading route", async () => {
    for (const [locker, want] of [["personal", ["MARK-MINE"]], [TEAM_B, ["MARK-B"]], ["all", ["MARK-B", "MARK-C", "MARK-MINE"]]] as const) {
      const { key } = await makeKey(ada, { scopes: ["read", "export"], locker });
      for (const path of ["/list", "/export"]) expect(await seen(key, path), `${locker} ${path}`).toEqual(want);
      expect(await jsonOf(await call("GET", "/count", key)), locker).toEqual({ count: want.length });
      const recalled = await seen(key, "/recall?query=MARK");
      expect(recalled.filter(m => !(want as readonly string[]).includes(m)), locker).toEqual([]);
      const inBody = await call("POST", "/recall", key, { query: "MARK" });
      expect([inBody.status, [...new Set((await inBody.text()).match(/MARK-[A-Z]+/g) ?? [])].sort()], locker).toEqual([200, recalled]);
    }
  });

  it("cannot be widened by asking for another layer or team", async () => {
    const personal = (await makeKey(ada, { scopes: ["read", "export"] })).key;
    const teamB = (await makeKey(ada, { scopes: ["read", "export"], locker: TEAM_B })).key;
    for (const path of ["/list", "/export"]) {
      expect(await seen(personal, `${path}?workspace=company`)).toEqual([]);
      expect(await seen(teamB, `${path}?workspace=personal`)).toEqual([]);
      // A key for My Locker learns that it has no shared locker; a key for one learns nothing about another.
      expect((await call("GET", `${path}?workspace=company&team=${TEAM_C}`, personal)).status).toBe(403);
      expect((await call("GET", `${path}?workspace=company&team=${TEAM_C}`, teamB)).status).toBe(400);
    }
  });

  it("gives the session-start brief only, which keeps nothing", async () => {
    const { key } = await makeKey(ada);
    const put = vi.spyOn(env.OAUTH_KV, "put");
    const full = await jsonOf(await call("GET", "/brief", key));
    expect(Object.keys(full).sort()).toEqual(Object.keys(await jsonOf(await call("GET", "/brief?lean=1", key))).sort());
    expect(full).not.toHaveProperty("resurface");
    expect(put).not.toHaveBeenCalled();
  });
});

describe("what a key writes", () => {
  const save = (key: string, body: object = {}) => call("POST", "/capture", key, { content: `a note ${crypto.randomUUID()}`, ...body });

  it("lands in its locker, and cannot be sent anywhere else", async () => {
    const personal = (await makeKey(ada, { scopes: ["write"] })).key;
    const teamB = (await makeKey(ada, { scopes: ["write", "delete"], locker: TEAM_B })).key;
    const mine = await jsonOf(await save(personal));
    expect(await entry(mine.id)).toMatchObject({ workspace_id: ada.personal, actor_id: ada.userId });
    // Refused, not saved to My Locker without a word.
    for (const to of [{ workspace: "company" }, { workspace: "company", team: TEAM_B }]) {
      const refused = await save(personal, to);
      expect([refused.status, await jsonOf(refused)]).toEqual([403, { ok: false, code: "key_locker", error: "This key works with My Locker only, so it cannot use a shared locker." }]);
    }
    const shared = await jsonOf(await save(teamB));
    expect(await entry(shared.id)).toMatchObject({ workspace_id: TEAM_B, actor_id: ada.userId });
    expect((await save(teamB, { workspace: "personal" })).status).toBe(403);
    expect((await save(teamB, { workspace: "company", team: TEAM_C })).status).toBe(400);
    expect((await call("POST", "/import", teamB, { version: 3, entries: [{ id: "i", content: "x" }] })).status).toBe(403);
    expect((await call("POST", "/import?restore_teams=1", teamB, { version: 3, entries: [{ id: "i", content: "x", workspace_id: TEAM_B }] })).status).toBe(403);
    // A file that names a team stays personal for a personal key.
    expect((await call("POST", "/import?restore_teams=1", personal, { version: 3, entries: [{ id: "i", content: "x", workspace_id: TEAM_B }] })).status).toBe(200);
    expect((await entry("i")).workspace_id).toBe(ada.personal);

    for (const [key, id] of [[teamB, mine.id], [teamB, "none"]]) {
      expect((await call("POST", "/append", key, { id, addition: "x" })).status).toBe(404);
      expect((await call("POST", "/update", key, { id, content: "x" })).status).toBe(404);
      expect((await call("POST", "/forget", key, { id })).status).toBe(404);
    }
    expect((await call("POST", "/append", personal, { id: shared.id, addition: "x" })).status).toBe(404);
    expect(await rows(`SELECT id FROM entries WHERE workspace_id NOT IN (?, ?)`, ada.personal, TEAM_B)).toEqual([]);
  });

  it("changes only its person's own notes on a team, even when they are an admin", async () => {
    await seed("theirs", TEAM_B, dana.userId);
    await seed("own", TEAM_B, ada.userId);
    const { key } = await makeKey(ada, everything);
    expect((await call("POST", "/update", key, { id: "theirs", content: "x" })).status).toBe(403);
    expect((await call("POST", "/forget", key, { id: "theirs" })).status).toBe(403);
    expect((await call("POST", "/update", key, { id: "own", content: "changed by a key" })).status).toBe(200);
  });

  it("follows the team's rules as a contributor at most: a reviewed team still waits for a person", async () => {
    await run(`UPDATE workspaces SET share_mode = 'approval' WHERE id = ?`, TEAM_B);
    const all = (await makeKey(ada, everything)).key;
    const res = await save(all, { workspace: "company", team: TEAM_B });
    expect(res.status, await res.clone().text()).toBe(202);
    expect(await rows(`SELECT id FROM entries WHERE workspace_id = ?`, TEAM_B)).toEqual([]);
    const teamB = (await makeKey(ada, { scopes: ["write"], locker: TEAM_B })).key;
    expect((await save(teamB)).status).toBe(403);
    // A member of a team that limits who adds gains nothing by using a key.
    await run(`UPDATE workspaces SET share_mode = 'restricted' WHERE id = ?`, TEAM_B);
    expect((await save((await makeKey(dana, { scopes: ["write"], locker: TEAM_B })).key)).status).toBe(403);
    expect((await save(teamB)).status).toBe(200);
    // Taken off admin: the key made as one is a member's now.
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, ada.userId);
    expect((await save(teamB)).status).toBe(403);
  });

  it("cannot mark a note as trusted, make it an instruction, or change one unnoticed", async () => {
    const { key } = await makeKey(ada, everything);
    const trust = ["Status:Canonical ", "status:canonical", "capsule:core", " CAPSULE-SLOT:one", "plain"];
    const ids = ["import-1", (await jsonOf(await save(key, { tags: trust }))).id];
    await call("POST", "/import", key, { version: 3, entries: [{ id: "import-1", content: "x", tags: trust }] });
    await seed("updated", ada.personal, ada.userId, ["kind:semantic"]);
    expect((await call("POST", "/update", key, { id: "updated", content: "new", tags: trust })).status).toBe(200);
    for (const id of [...ids, "updated"]) {
      const { tags } = await entry(id);
      expect(tags, id).toContain("plain");
      expect(tags.toLowerCase(), id).not.toMatch(/canonical|capsule/);
    }
    expect((await save(key, { standing: true })).status).toBe(403);

    for (const [id, path, body] of [["t1", "/update", { content: "changed" }], ["t2", "/append", { addition: "more" }]] as const) {
      await seed(id, ada.personal, ada.userId, ["status:canonical"]);
      expect((await call("POST", path, key, { id, ...body })).status).toBe(200);
      expect((await entry(id)).tags).toContain("edited-canonical:");
    }
    // The person's own edit still gets no such mark.
    await seed("t3", ada.personal, ada.userId, ["status:canonical"]);
    expect((await asPerson(ada, "POST", "/update", { id: "t3", content: "changed" })).status).toBe(200);
    expect((await entry("t3")).tags).not.toContain("edited-canonical:");
  });

  it("a key that only saves is not told what is there: a repeat, a similar and a new note get the same answer", async () => {
    // AUTO_REWRITE_SIMILAR would name the note it merged into, and change one the key cannot read.
    expect((await call("PATCH", "/config", OWNER, { AUTO_REWRITE_SIMILAR: "on", NOTICE_CONTRADICTIONS: "on" })).status).toBe(200);
    const { key } = await makeKey(ada, { scopes: ["write"], locker: "personal" });
    const { key: reader } = await makeKey(ada, { scopes: ["read", "write"], locker: "personal", name: "reader" });
    await seed("known", ada.personal, ada.userId, [], "The spare key is with Sam");
    const asked: unknown[] = [];
    env.AI = { run: async (_model: string, input: any) => {
      if (!input?.messages) return { data: [new Array(512).fill(0.1)] };
      if (JSON.stringify(input.messages).includes("Similar existing memories")) asked.push(input);
      return new Response(`data: ${JSON.stringify({ response: '{"action":"replace","target_id":"known"}' })}\n\ndata: [DONE]\n\n`).body;
    } } as unknown as Ai;
    let score = 0.999;
    env.VECTORIZE.query = (async () => ({ matches: score ? [{ id: "known", score, metadata: { parentId: "known", workspace_id: ada.personal } }] : [], count: 1 })) as any;
    const save = async (content: string, by = key) => {
      const res = await call("POST", "/capture", by, { content, tags: ["home"] });
      await Promise.allSettled(waits);
      return { status: res.status, body: await jsonOf(res) };
    };

    const repeat = await save("The spare key is with Sam");
    const similar = await save("The spare key is with Pam");
    score = 0;
    const fresh = await save("Something else entirely");
    for (const answer of [repeat, similar, fresh]) {
      const kept = await entry(answer.body.id);
      expect(kept.workspace_id).toBe(ada.personal);
      expect(answer).toEqual({ status: 200, body: { ...fresh.body, id: kept.id } });
    }
    expect(asked).toEqual([]);
    expect((await entry("known")).content).toBe("The spare key is with Sam");
    // The person who reads them sees which one is the repeat.
    expect(JSON.parse((await entry(repeat.body.id)).tags)).toContain("duplicate-candidate");

    // Close, and not close enough to be called similar.
    score = 0.88;
    const kim = await save("The spare key is with Kim");
    expect(Object.keys(kim.body)).toEqual(Object.keys(fresh.body));
    // The pair waits for the night all the same.
    const pairOf = (id: string) => rows(`SELECT older_id FROM note_clashes WHERE newer_id = ?`, id);
    expect(await pairOf(kim.body.id)).toEqual([{ older_id: "known" }]);
    const tom = await save("The spare key is with Tom", reader);
    expect(tom.body.close_note).toMatchObject({ id: "known" });
    expect(await pairOf(tom.body.id)).toEqual([{ older_id: "known" }]);

    // A key that may read is told, as before.
    score = 0.999;
    expect((await save("The spare key is with Sam", reader)).body).toMatchObject({ ok: false, duplicate: true, matchId: "known" });
  });

  it("deletes to the trash, never forever", async () => {
    await seed("gone", ada.personal, ada.userId);
    const { key } = await makeKey(ada, { scopes: ["delete"] });
    expect((await call("POST", "/forget", key, { id: "gone" })).status).toBe(200);
    const [{ nonce }] = await rows(`SELECT nonce FROM entries_trash WHERE id = 'gone'`);
    expect((await call("POST", "/forget", key, { id: "gone", permanent: true, confirm: "gone", nonce })).status).toBe(403);
    expect(await rows(`SELECT id FROM entries_trash`)).toHaveLength(1);
  });

  it("a key that only saves cannot ask through an import which projects exist", async () => {
    const saves = (await makeKey(ada, { scopes: ["write"] })).key;
    const reads = (await makeKey(ada, { scopes: ["read", "write"] })).key;
    await run(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('there', ?, 'T', 1, 1), ('there-too', ?, 'T', 1, 1)`, ada.personal, ada.personal);
    const guess = async (key: string, id: string, name = "Guess") => jsonOf(await call("POST", "/import", key, { version: 3, entries: [], projects: [{ id, name }] }));
    expect(await guess(saves, "there")).toEqual(await guess(saves, "not-there"));
    expect(await guess(saves, "there")).toMatchObject({ projects_saved_or_present: 1, projects_failed: 0, results: [] });
    expect(await rows(`SELECT id FROM projects WHERE id = 'not-there'`)).toHaveLength(1);
    // Nor with a password in it, which is refused before anything is looked up.
    const secret = `AKIA${"ABCDEFGHIJKLMNOP"}`;
    const [known, unknown] = [await guess(saves, "there", secret), await guess(saves, "nowhere", secret)];
    expect(known.projects_skipped_credential).toBe(1);
    expect({ ...known, results: known.results.map((r: any) => ({ ...r, project_id: "" })) }).toEqual({ ...unknown, results: unknown.results.map((r: any) => ({ ...r, project_id: "" })) });
    // One that may read is told as before.
    expect(await guess(reads, "there-too")).toMatchObject({ projects_imported: 0, projects_skipped: 1 });
    expect(await guess(reads, "fresh")).toMatchObject({ projects_imported: 1, projects_skipped: 0, results: [{ project_id: "fresh", status: "imported" }] });
  });

  it("one key for My Locker runs everything the hourly note copier does", async () => {
    const { key } = await makeKey(ada, { scopes: ["write", "delete"] });
    await seed("team-pending", TEAM_B, ada.userId);
    await seed("dana-pending", dana.personal, dana.userId);
    const added = await jsonOf(await call("POST", "/import?limit=40", key, { version: 3, entries: [
      { id: "sync-1", content: "first", tags: ["claude-memory", "note"], source: "claude-memory", created_at: 1000, updated_at: 1000 },
      { id: "sync-2", content: "second", tags: ["vault", "kb"], source: "vault", created_at: 1000, updated_at: 1000 },
    ] }));
    expect(added.results.map((r: any) => r.status)).toEqual(["imported", "imported"]);
    expect((await call("POST", "/update", key, { id: "sync-1", content: "first, changed" })).status).toBe(200);
    expect((await call("POST", "/forget", key, { id: "sync-2" })).status).toBe(200);
    await run(`UPDATE entries SET vector_ids = '[]', created_at = 1000 WHERE id = 'sync-1'`);
    const res = await call("POST", "/vectorize-pending", key, {});
    expect(res.status).toBe(200);
    // Its own locker alone, in the work and in the count.
    expect(await jsonOf(res)).toMatchObject({ processed: 1, failed: 0, remaining: 0 });
    for (const id of ["team-pending", "dana-pending"]) expect((await entry(id)).vector_ids).toBe("[]");

    // An admin's chore: not for a member's key, nor for this one once they are no longer an admin.
    expect((await call("POST", "/vectorize-pending", (await makeKey(dana, { scopes: ["write"] })).key, {})).status).toBe(403);
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, ada.userId);
    expect((await call("POST", "/vectorize-pending", key, {})).status).toBe(403);
    // Without a key the chore still covers everyone.
    expect(await jsonOf(await call("POST", "/vectorize-pending", OWNER, {}))).toMatchObject({ processed: 2, remaining: 0 });
  });
});

describe("the list, and switching keys off", () => {
  it("a person sees their own; an admin sees and switches off anyone's, and is told no team they are not on", async () => {
    const mine = await makeKey(dana, { name: "dana key", locker: TEAM_B });
    const adas = await makeKey(ada, { name: "ada key", locker: TEAM_C });
    const list = async (who: Person) => (await jsonOf(await asPerson(who, "GET", "/script-keys"))).keys;
    expect(await list(dana)).toEqual([expect.objectContaining({ id: mine.id, name: "dana key", scopes: ["read"], locker: "team", team: "Platform", teamId: TEAM_B, mine: true, revokedAt: null })]);
    expect((await asPerson(dana, "POST", "/script-keys/revoke", { id: adas.id })).status).toBe(404);
    expect(await jsonOf(await asPerson(dana, "POST", "/script-keys/revoke", { id: adas.id }))).toEqual(await jsonOf(await asPerson(dana, "POST", "/script-keys/revoke", { id: "none" })));

    const bo = await person("Bo", "admin");
    await run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, bo.userId, TEAM_B);
    const all = await list(bo);
    // Whose it is by account, for an admin only: names can be the same.
    expect(all.filter((k: any) => !k.mine).every((k: any) => [ada.userId, dana.userId].includes(k.ownerId))).toBe(true);
    expect(all.filter((k: any) => k.mine).some((k: any) => "ownerId" in k)).toBe(false);
    expect(all.map((k: any) => [k.owner, k.team, k.teamId]).sort()).toEqual([["Ada", "", ""], ["Dana", "", ""]]);
    expect((await asPerson(bo, "POST", "/script-keys/revoke", { id: mine.id })).status).toBe(200);
    await expectUnknown(await call("GET", "/list", mine.key));
    // Twice is fine and is recorded once. The team's admins read of it, not one who is on another team.
    expect((await asPerson(bo, "POST", "/script-keys/revoke", { id: mine.id })).status).toBe(200);
    await Promise.all(waits);
    expect(await rows(`SELECT event, actor_id, target_user_id, workspace_id FROM admin_events WHERE event LIKE 'script_key_%' AND target_user_id = ? ORDER BY event`, dana.userId)).toEqual([
      { event: "script_key_created", actor_id: dana.userId, target_user_id: dana.userId, workspace_id: TEAM_B },
      { event: "script_key_revoked", actor_id: bo.userId, target_user_id: dana.userId, workspace_id: TEAM_B },
    ]);
    expect(await (await asPerson(bo, "GET", "/team/activity")).text()).not.toContain("dana key");
    expect(await (await asPerson(ada, "GET", "/team/activity")).text()).toContain("dana key");
    expect((await list(dana))[0].revokedAt).toBeGreaterThan(0);
  });

  it("export tokens and keys never appear in, or answer to, each other's routes", async () => {
    const { id, key } = await makeKey(ada, { scopes: ["export"] });
    const backup = await jsonOf(await asPerson(ada, "POST", "/export-tokens", { name: "backup", teams: [TEAM_B] }));
    expect((await jsonOf(await asPerson(ada, "GET", "/export-tokens"))).tokens.map((t: any) => t.id)).toEqual([backup.id]);
    expect((await jsonOf(await asPerson(ada, "GET", "/script-keys"))).keys.map((t: any) => t.id)).toEqual([id]);
    expect((await asPerson(ada, "POST", "/export-tokens/revoke", { id })).status).toBe(404);
    expect((await asPerson(ada, "POST", "/script-keys/revoke", { id: backup.id })).status).toBe(404);
    expect((await call("GET", "/export", key)).status).toBe(200);
    expect((await call("GET", "/export", backup.token)).status).toBe(200);
    // Keys do not take the places of backup tokens.
    await run(`UPDATE export_tokens SET created_by = 'x' WHERE id = ?`, backup.id);
    for (let i = 0; i < 9; i++) await makeKey(ada);
    for (let i = 0; i < 20; i++) expect((await asPerson(ada, "POST", "/export-tokens", { name: "b", teams: [TEAM_B] })).status).toBe(201);
    expect((await asPerson(ada, "POST", "/export-tokens", { name: "b", teams: [TEAM_B] })).status).toBe(400);
    // Resetting the token takes both, each counted as what it is.
    const { revokedExportTokens } = await rotateMemberToken(env, ada.userId, ada.userId);
    expect(revokedExportTokens.filter(t => t.scriptKey)).toHaveLength(10);
    expect(revokedExportTokens.filter(t => !t.scriptKey)).toHaveLength(20);
  });
});
