/** A team that reviews what it is given, with its people, over the real Worker and real SQLite. */
import { vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { resolveIdentityFromToken, type Identity } from "../../src/lib/identity";
import { createSession } from "../../src/lib/session";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { createMember } from "../../src/lib/team-admin";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { buildMcpServer } from "../../src/mcp/server";
import { OIDC_ENV } from "./fake-oidc";
import { makeMemoryKV, makeTestEnv, makeVectorizeMock } from "./make-env";
import { openTestD1 } from "./open-test-d1";

export interface Person { id: string; token: string; personal: string; name: string }
export interface Answer { status: number; body: any }

export const ADMIN = "test-token";
const ORIGIN = "http://localhost";

export async function makeApprovalTeam(opts: { oidc?: boolean; db?: Env["DB"] } = {}) {
  resetDatabaseInit();
  const sqlite = opts.db ? null : await openTestD1();
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
  const flush = async () => { while (pending.length) await Promise.allSettled(pending.splice(0)); };
  const query = vi.fn().mockResolvedValue({ matches: [] });
  const state = { ai: '{"importance":2,"canonical":false,"kind":"semantic"}' };
  const ai = vi.fn().mockImplementation(async (model: string, o?: { stream?: boolean }) => {
    if (model.includes("embeddinggemma")) return { data: [new Array(512).fill(0.1)] };
    if (!o?.stream) return { response: state.ai };
    return new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`data: {"response":${JSON.stringify(state.ai)}}\n\ndata: [DONE]\n\n`));
      c.close();
    } });
  });
  const env = makeTestEnv(undefined, {
    DB: opts.db ?? sqlite!.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV(), AI: { run: ai } as unknown as Ai,
    VECTORIZE: makeVectorizeMock({
      query: query as any, upsert: vi.fn().mockResolvedValue({ mutationId: "m" }), insert: vi.fn().mockResolvedValue({ mutationId: "m" }),
      deleteByIds: vi.fn().mockResolvedValue({ mutationId: "m" }),
    }),
    ...(opts.oidc === false ? {} : OIDC_ENV),
  });
  await initializeDatabase(env);
  // A database that was given may not have them yet. See openTestD1.
  if (opts.db) await env.DB.prepare(`INSERT OR IGNORE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('COMPANY_LOCKER', 'on', '', 0), ('TEAM_LOCKERS', 'on', '', 0)`).run();
  const roots = await ensureTenantBootstrap(env);
  const team = roots.companyWorkspaceId;

  const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
  const rows = async <T = any>(sql: string, ...args: unknown[]) => (await env.DB.prepare(sql).bind(...args).all<T>()).results ?? [];
  const row = async <T = any>(sql: string, ...args: unknown[]) => (await rows<T>(sql, ...args))[0];
  const setRole = (who: { id: string }, role: string, t = team) => run(`UPDATE memberships SET role = ? WHERE user_id = ? AND workspace_id = ?`, role, who.id, t);
  const setMode = (mode: string, t = team) => run(`UPDATE workspaces SET share_mode = ? WHERE id = ?`, mode, t);
  const person = async (name: string, role = "member"): Promise<Person> => {
    const made = await createMember(env, { name });
    await setRole({ id: made.member.userId }, role);
    return { id: made.member.userId, token: made.token, personal: made.member.personalWorkspaceId, name };
  };

  const sam = await person("Sam Cole");
  const gina = await person("Gina Park", "approver");
  const eli = await person("Eli Ross", "approver");
  await setMode("approval");

  let n = 0;
  const seed = async (who: Person, workspace = who.personal, extra: Record<string, unknown> = {}): Promise<string> => {
    const id = `mem-${++n}`;
    const cols = { id, content: `Note number ${n}`, tags: "[]", source: "test", created_at: 1_700_000_000_000, vector_ids: "[]", workspace_id: workspace, actor_id: who.id, ...extra };
    await run(`INSERT INTO entries (${Object.keys(cols).join(", ")}) VALUES (${Object.keys(cols).map(() => "?").join(", ")})`, ...Object.values(cols));
    return id;
  };

  /** The person, signed in on the dashboard through OIDC unless told otherwise. */
  const as = async (who: Person, auth: Identity["auth"] = { via: "session", method: "oidc" }): Promise<Identity> =>
    ({ ...(await resolveIdentityFromToken(who.token, env))!, auth });

  async function send(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Answer> {
    const res = await worker.fetch(new Request(`${ORIGIN}${path}`, {
      method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    }), env, ctx);
    const text = await res.text();
    await flush();
    return { status: res.status, body: !text ? null : /[/+]json/.test(res.headers.get("Content-Type") ?? "") ? JSON.parse(text) : text };
  }
  const rest = (who: { token: string }, method: string, path: string, body?: unknown) =>
    send(method, path, { Authorization: `Bearer ${who.token}` }, body);
  /** The same request from the dashboard, with a session made through OIDC, or with a passkey where no single sign-on is set up. */
  async function signedIn(who: { id: string }, method: string, path: string, body?: unknown): Promise<Answer> {
    if (env.OIDC_ISSUER) await run(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`, who.id);
    else await run(`INSERT OR IGNORE INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'localhost', 'k', 0, 'Laptop', 0)`, `pk-${who.id}`, who.id);
    const cookie = (await (env.OIDC_ISSUER ? createSession(env, who.id, "oidc") : createSession(env, who.id, "passkey", `pk-${who.id}`)))!.cookie.split(";")[0];
    return send(method, path, { Cookie: cookie, "X-SB-Session": "1", Origin: ORIGIN }, body);
  }
  async function mcp(who: { token: string }, tool: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> {
    const server = buildMcpServer(env, ctx, (await resolveIdentityFromToken(who.token, env))!);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "approvals", version: "1" });
    await Promise.all([client.connect(a), server.connect(b)]);
    const res = await client.callTool({ name: tool, arguments: args }) as { isError?: boolean; content: { text: string }[] };
    await client.close();
    await flush();
    return { ok: res.isError !== true, text: res.content.map(c => c.text).join("\n") };
  }

  /** Everything a refused write could have touched. */
  async function stored(): Promise<string> {
    const dump: unknown[] = [];
    for (const t of ["entries", "edges", "projects", "entries_trash", "entry_versions", "entry_events", "admin_events", "share_requests"]) {
      dump.push(await rows(`SELECT * FROM ${t} ORDER BY 1`));
    }
    return JSON.stringify(dump);
  }

  /** A family that chose it before 0.6.0, beside whatever is on: now it is refused beside single sign-on and other features for companies. */
  const family = async () => {
    await run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 1) ON CONFLICT(name) DO UPDATE SET value = 'family'`);
    await saveOrganizationSettings(env, roots.ownerUserId, { LOCKER_WORDS: "family" });
  };

  const admin: Person = { id: roots.ownerUserId, token: ADMIN, personal: roots.ownerPersonalWorkspaceId, name: "Owner" };
  return {
    env, ctx, flush, team, roots, sam, gina, eli, admin, run, rows, row, setRole, setMode, person, seed, family, as, send, rest, signedIn, mcp, stored, query, ai, state,
    close: async () => { await flush(); await sqlite?.close(); },
  };
}
export type ApprovalTeam = Awaited<ReturnType<typeof makeApprovalTeam>>;
