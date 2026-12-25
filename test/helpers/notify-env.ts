/** A real-SQLite deployment with a team, its owner and two more people, for the notification suites. */
import { openTestD1 } from "./open-test-d1";
import type { SqliteD1 } from "./sqlite-d1";
import { makeMemoryKV, makeTestEnv } from "./make-env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { forgetRefusals } from "../../src/lib/refused-lately";
import { ensureTenantBootstrap, type TenantRoots } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import type { Env } from "../../src/env";

export const TEAM_B = "ws-team-b";
export interface Person { userId: string; personalWorkspaceId: string; token: string }

export interface NotifyWorld {
  sqlite: SqliteD1;
  env: Env;
  roots: TenantRoots;
  /** A second admin, on the company team and not on TEAM_B. She and the owner are its approvers. */
  ada: Person;
  /** A member on the company team. */
  dana: Person;
  rows: (sql: string, ...args: unknown[]) => Promise<any[]>;
  run: (sql: string, ...args: unknown[]) => Promise<unknown>;
}

export async function makeNotifyWorld(overrides: Partial<Env> = {}): Promise<NotifyWorld> {
  resetDatabaseInit();
  forgetRefusals();
  const sqlite = await openTestD1();
  const env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV(), ...overrides });
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  const run = (sql: string, ...args: unknown[]) => sqlite.db.prepare(sql).bind(...args).run() as Promise<unknown>;
  const rows = async (sql: string, ...args: unknown[]) => (await sqlite.db.prepare(sql).bind(...args).all()).results as any[];
  const person = async (name: string): Promise<Person> => {
    const made = await createMember(env, { name, email: `${name.toLowerCase()}@example.com` });
    return { userId: made.member.userId, personalWorkspaceId: made.member.personalWorkspaceId, token: made.token };
  };
  const ada = await person("Ada");
  const dana = await person("Dana");
  await run(`UPDATE users SET role = 'admin' WHERE id = ?`, ada.userId);
  await run(`UPDATE memberships SET role = 'approver' WHERE workspace_id = ? AND user_id IN (?, ?)`, roots.companyWorkspaceId, ada.userId, roots.ownerUserId);
  await run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Platform', ?)`, TEAM_B, Date.now() + 1000);
  const w = { sqlite, env, roots, ada, dana, rows, run };
  for (const teamId of [roots.companyWorkspaceId, TEAM_B]) await requestIn(w, teamId);
  return w;
}

/** One request waiting in a team, from nobody in this world: a notice about a team where nothing waits is dropped. */
export const requestIn = (w: Pick<NotifyWorld, "run">, teamId: string) => w.run(
  `INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at) VALUES (?1, 'share', ?1, ?2, 'asker', 'x', 'h', 1)`, `waits-${teamId}`, teamId);

export function subscribe(w: NotifyWorld, id: string, workspaceId: string, contentFree = 0) {
  return w.run(
    `INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
    id, workspaceId, id,
    JSON.stringify({ endpoint: `https://push.example/${id}`, keys: { p256dh: "AA", auth: "AA" } }), contentFree, Date.now(),
  );
}
