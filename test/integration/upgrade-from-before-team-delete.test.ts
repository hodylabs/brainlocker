/**
 * Upgrade path from the database the live deployment was created with, from before a team could be deleted.
 *
 * test/fixtures/schema-before-team-delete.sql is db/schema.sql frozen at that moment:
 * before workspaces.deleting (deleting a team), app_secrets and app_settings_key (settings saved from the dashboard).
 * The brain is seeded the way that code left it, with no deleting column to write, and then the current Worker's
 * first request does the upgrade. Every team write now checks `deleting = ''`, so each one is exercised after it.
 *
 * The fixture is schema.sql only. Columns and indexes init.ts added at runtime on that commit (when_at and friends)
 * are missing here, so this upgrade does strictly more work than the live one will.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { resetDatabaseInit } from "../../src/db/init";
import { TEAM_DELETE_CHUNK } from "../../src/constants";
import type { Env } from "../../src/env";
import { hashToken } from "../../src/lib/identity";
import { createSession } from "../../src/lib/session";
import { readSignInPolicy } from "../../src/oauth/policy";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { makeMemoryKV, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { makeSqliteD1, stripSqlComments, splitSchemaStatements, type SqliteD1 } from "../helpers/sqlite-d1";

const FIXTURE = resolve(import.meta.dirname, "../fixtures/schema-before-team-delete.sql");
const ORIGIN = "http://localhost";
const OWNER = "u-owner";
const BO = "u-bo";
const BO_TOKEN = "bo-member-token-old-brain";
const COMPANY = "ws-company";
const DESIGN = "ws-design";
const RESEND_KEY = "re_upgrade_saved_key_value";

let d1: SqliteD1;
let env: Env;
let pending: Promise<unknown>[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

const rows = async (sql: string, ...args: unknown[]) => ((await env.DB.prepare(sql).bind(...args).all()).results ?? []) as any[];

async function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
    method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);
  const text = await res.text();
  while (pending.length) await Promise.allSettled(pending.splice(0));
  return { status: res.status, body: text ? JSON.parse(text) : null };
}
const asToken = (token: string, method: string, path: string, body?: unknown) => send(method, path, { Authorization: `Bearer ${token}` }, body);
async function asOwnerSession(method: string, path: string, body?: unknown) {
  await env.DB.prepare(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`).bind(OWNER).run();
  const cookie = (await createSession(env, OWNER, "oidc"))!.cookie.split(";")[0];
  return send(method, path, { Cookie: cookie, "X-SB-Session": "1", Origin: ORIGIN }, body);
}

/** The old brain: an owner, a member, the company team, a second team, and memories in it. */
async function seedOldBrain(db: SqliteD1["db"], authToken: string): Promise<void> {
  const ownerHash = await hashToken(authToken);
  const boHash = await hashToken(BO_TOKEN);
  const at = 1_700_000_000_000;
  // No `deleting` in any INSERT: the column does not exist yet.
  for (const statement of splitSchemaStatements(`
    INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES
      ('${COMPANY}', 'company', 'Company', ${at}, 'open'),
      ('ws-owner', 'personal', 'Owner', ${at}, 'open'),
      ('ws-bo', 'personal', 'Bo', ${at + 1}, 'open'),
      ('${DESIGN}', 'company', 'Design', ${at + 2}, 'open');
    INSERT INTO users (id, name, role, token_hash, created_at) VALUES
      ('${OWNER}', 'Owner', 'admin', '${ownerHash}', ${at}),
      ('${BO}', 'Bo', 'member', '${boHash}', ${at + 1});
    INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES
      ('${OWNER}', 'ws-owner', 'member', ${at}),
      ('${OWNER}', '${COMPANY}', 'owner', ${at}),
      ('${BO}', 'ws-bo', 'member', ${at + 1}),
      ('${BO}', '${DESIGN}', 'member', ${at + 2});
    INSERT INTO owner_secrets (hash, user_id, created_at) VALUES ('${ownerHash}', '${OWNER}', ${at});
    INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES
      ('bo-private', 'Bo keeps the site visit checklist here', '[]', 'api', ${at}, '[]', 'ws-bo', '${BO}');
  `)) if (statement.trim()) void db.prepare(statement).run();
  // More than one drain chunk, so the deletion has to be continued.
  for (let i = 0; i <= TEAM_DELETE_CHUNK; i++) {
    db.prepare(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id)
      VALUES ('design-${i}', 'Design note ${i}', '[]', 'api', ${at + i}, '[]', '${DESIGN}', '${BO}')`).run();
  }
}

beforeEach(async () => {
  pending = [];
  resetDatabaseInit();
  resetSettingsKeyCache();
  d1 = makeSqliteD1({ schema: false });
  for (const statement of splitSchemaStatements(stripSqlComments(readFileSync(FIXTURE, "utf8")))) {
    if (statement.trim()) void d1.db.prepare(statement.trim()).run();
  }
  const answer = '{"importance":2,"canonical":false,"kind":"semantic"}';
  const ai = vi.fn().mockImplementation(async (model: string, o?: { stream?: boolean }) => {
    if (model.includes("embeddinggemma")) return { data: [new Array(512).fill(0.1)] };
    if (!o?.stream) return { response: answer };
    return new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(answer)}}\n\ndata: [DONE]\n\n`));
      c.close();
    } });
  });
  env = makeTestEnv(undefined, {
    DB: d1.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV(), AI: { run: ai } as unknown as Ai,
    VECTORIZE: makeVectorizeMock({
      query: vi.fn().mockResolvedValue({ matches: [] }) as any, upsert: vi.fn().mockResolvedValue({ mutationId: "m" }),
      insert: vi.fn().mockResolvedValue({ mutationId: "m" }), deleteByIds: vi.fn().mockResolvedValue({ mutationId: "m" }),
    }),
    ...OIDC_ENV,
  });
  await seedOldBrain(d1.db, env.AUTH_TOKEN!);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  while (pending.length) await Promise.allSettled(pending.splice(0));
  vi.restoreAllMocks();
  d1.close();
});

describe("upgrade from the database before a team could be deleted", () => {
  it("the fixture really is the old shape", async () => {
    const cols = (await rows(`SELECT name FROM pragma_table_info('workspaces')`)).map((c) => c.name);
    expect(cols).not.toContain("deleting");
    expect(await rows(`SELECT name FROM sqlite_master WHERE name IN ('app_secrets', 'app_settings_key')`)).toEqual([]);
  });

  it("the first request adds the new column and tables, and every team write works afterwards", async () => {
    // The first request this deployment will see: the member's own view of their teams.
    const me = await asToken(BO_TOKEN, "GET", "/team/workspaces");
    expect(me.status).toBe(200);
    expect(me.body.teams.map((t: { id: string }) => t.id)).toContain(DESIGN);

    const cols = await rows(`SELECT name, dflt_value FROM pragma_table_info('workspaces') WHERE name = 'deleting'`);
    expect(cols).toEqual([{ name: "deleting", dflt_value: "''" }]);
    expect((await rows(`SELECT id, deleting FROM workspaces WHERE deleting <> ''`))).toEqual([]);
    const tables = (await rows(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('app_secrets', 'app_settings_key') ORDER BY name`)).map((t) => t.name);
    expect(tables).toEqual(["app_secrets", "app_settings_key"]);

    // Saving a memory into the second team.
    const saved = await asToken(BO_TOKEN, "POST", "/capture", { content: "Kickoff for the library is Monday at nine", workspace: "company", team: DESIGN });
    expect(saved.status).toBe(200);
    const savedId = saved.body.id as string;
    expect((await rows(`SELECT workspace_id FROM entries WHERE id = ?`, savedId))[0].workspace_id).toBe(DESIGN);

    // Sharing an old personal memory into it.
    const shared = await asToken(BO_TOKEN, "POST", "/share", { id: "bo-private", workspace: "company", team: DESIGN });
    expect(shared.status).toBe(200);
    expect((await rows(`SELECT workspace_id FROM entries WHERE id = 'bo-private'`))[0].workspace_id).toBe(DESIGN);

    // Deleting it into the company team: the claim, then continue until it is drained.
    const inDesign = (await rows(`SELECT id FROM entries WHERE workspace_id = ? ORDER BY id`, DESIGN)).map((r) => r.id as string);
    expect(inDesign.length).toBeGreaterThan(TEAM_DELETE_CHUNK);
    let res = await asOwnerSession("POST", "/team/delete", { team: DESIGN, to: "team", target: COMPANY, confirmName: "Design" });
    expect(res).toMatchObject({ status: 202, body: { ok: true, status: "deleting" } });
    expect(JSON.parse((await rows(`SELECT deleting FROM workspaces WHERE id = ?`, DESIGN))[0].deleting)).toMatchObject({ to: "team", target: COMPANY });
    for (let i = 0; i < 10 && res.status === 202; i++) res = await asOwnerSession("POST", "/team/delete/continue", { team: DESIGN });
    expect(res).toMatchObject({ status: 200, body: { ok: true, status: "deleted", moved: inDesign.length } });
    const landed = await rows(`SELECT id, workspace_id FROM entries WHERE id IN (${inDesign.map(() => "?").join(",")})`, ...inDesign);
    expect(landed).toHaveLength(inDesign.length);
    expect(landed.every((r) => r.workspace_id === COMPANY)).toBe(true);
    expect(await rows(`SELECT 1 FROM memberships WHERE workspace_id = ?`, DESIGN)).toEqual([]);
    const ownerTeams = (await asToken(env.AUTH_TOKEN!, "GET", "/team/workspaces")).body.teams.map((t: { id: string }) => t.id);
    expect(ownerTeams).toContain(COMPANY);
    expect(ownerTeams).not.toContain(DESIGN);
  });

  it("the owner saves a setting with AUTH_TOKEN and reads it back, and sign-in policy still reads", async () => {
    const put = await asToken(env.AUTH_TOKEN!, "PUT", "/settings/secrets/RESEND_API_KEY", { value: RESEND_KEY });
    expect(put.status).toBe(200);
    expect(put.body.settings.find((s: any) => s.name === "RESEND_API_KEY")).toMatchObject({ source: "saved" });
    const status = await asToken(env.AUTH_TOKEN!, "GET", "/settings/secrets");
    expect(status.status).toBe(200);
    expect(status.body.settings.find((s: any) => s.name === "RESEND_API_KEY")).toMatchObject({ source: "saved" });
    expect(JSON.stringify(status.body)).not.toContain(RESEND_KEY);
    expect(await rows(`SELECT name FROM app_secrets`)).toEqual([{ name: "RESEND_API_KEY" }]);
    expect(await rows(`SELECT id FROM app_settings_key`)).toHaveLength(1);

    expect(await readSignInPolicy(env)).not.toBeNull();
    expect((await asToken(BO_TOKEN, "GET", "/team/me")).status).toBe(200);
  });
});
