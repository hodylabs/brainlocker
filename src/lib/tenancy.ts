import type { Env } from "../env";
import { EXAMPLE_TOKEN, isExampleToken, ownerSecret } from "./http";
import { hashToken } from "./identity";
import { endSignInsOf } from "./session";
import { generateToken } from "./team-admin";
import { setupCode, TOKENS_ON_SQL } from "./token-setting";
import { rememberStreamOn, STREAM_ON_SQL } from "../siem/known";
import { lockersSettled, settleLockers, SWITCHES_WRITTEN_SQL } from "../lockers/switches";
import { ROOT_TEAM_SQL } from "./lockers";
import { onceInRequest } from "../runtime/in-request";
import { OWNER_FROM, OWNER_ID_SQL } from "./owner-sql";

export { OWNER_ID_SQL };

/**
 * Tenant bootstrap: makes the tenancy tables true on any database, old or new.
 *
 * Ensures the company workspace, owner identity, personal workspaces, and
 * legacy-row backfill exist on old and new databases alike.
 *
 * The finished answer is remembered per isolate, keyed on the DB binding (tests use many envs against one
 * module instance; keying on nothing would let env A's answer satisfy env B). One still being worked out is
 * shared only inside its own request (src/runtime/in-request.ts).
 */
const roots = new WeakMap<object, TenantRoots>();

export interface TenantRoots {
  companyWorkspaceId: string;
  ownerUserId: string;
  ownerPersonalWorkspaceId: string;
}

export async function ensureTenantBootstrap(env: Env): Promise<TenantRoots> {
  const tenants = await ensureTenants(env);
  await settleLockers(env);
  return tenants;
}

async function ensureTenants(env: Env): Promise<TenantRoots> {
  const known = roots.get(env.DB);
  if (known) return known;
  return onceInRequest(env, "tenants", async () => {
    // Another first request may write the same at the same moment. Whoever comes second breaks a constraint, which undoes
    // all of its batch, and then finds what the first one made.
    const made = await bootstrap(env).catch((e) => {
      if (/constraint failed/i.test(String(e?.message ?? e))) return bootstrap(env);
      throw e;
    });
    roots.set(env.DB, made);
    return made;
  });
}

/**
 * Someone on exactly one team who has no default and is about to join a second:
 * the team they are already on becomes their default. Session-end hooks save
 * without naming a team and drop a refused save, so a person who just grew a
 * second team would otherwise lose those saves until they chose.
 *
 * It must run BEFORE the membership insert (the count is of the teams they are on
 * now), in the same batch, with `allowed` repeating the insert's own conditions so
 * a refused insert leaves the default alone. A removed account is never touched.
 */
export const firstTeamBecomesDefaultSql = (user: string, joining: string, allowed: string) =>
  `UPDATE users SET default_team = (SELECT m.workspace_id FROM memberships m JOIN workspaces w
                                     ON w.id = m.workspace_id AND w.kind = 'company' WHERE m.user_id = ${user})
    WHERE id = ${user} AND default_team = '' AND (removed_at IS NULL OR removed_at = 0)
      AND (SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company'
            WHERE m.user_id = ${user}) = 1
      AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ${user} AND workspace_id = ${joining})
      AND ${allowed}`;

function id(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** The company, and with it whether the locker switches are written, which saves settleLockers a query on every start, and whether the activity log goes to a SIEM. */
async function findCompanyId(env: Env): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT ${ROOT_TEAM_SQL} AS id, ${SWITCHES_WRITTEN_SQL} AS switches, ${STREAM_ON_SQL} AS stream`,
  ).first<{ id: string | null; switches: number; stream: number }>();
  rememberStreamOn(env, !!row?.stream);
  if (row?.switches === 2) lockersSettled(env);
  return row?.id ?? null;
}

/** Whether this is the owner right now. For gates: the remembered answer can be someone who no longer is. */
export const isOwnerNow = async (env: Env, userId: string): Promise<boolean> => {
  await ensureTenantBootstrap(env);
  return !!(await env.DB.prepare(`SELECT 1 WHERE ? = ${OWNER_ID_SQL}`).bind(userId).first());
};

async function findOwner(env: Env): Promise<{ userId: string; personalWorkspaceId: string } | null> {
  const row = await env.DB.prepare(
    `SELECT u.id AS userId, w.id AS personalWorkspaceId${OWNER_FROM}`,
  ).first<{ userId: string; personalWorkspaceId: string }>();
  return row ?? null;
}

async function ownerHasPersonalWorkspace(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal'` +
    ` WHERE m.user_id = ? LIMIT 1`,
  )
    .bind(userId)
    .first();
  return row !== null;
}

/** The person an AUTH_TOKEN with this hash (bound to `?`) belongs to, as SQL. Only the newest one belongs to anybody, and none does while token sign-in is off. */
export const OWNER_BY_SECRET_SQL =
  `(SELECT s.user_id FROM (SELECT user_id, hash FROM owner_secrets ORDER BY created_at DESC, rowid DESC LIMIT 1) s WHERE s.hash = ? AND ${TOKENS_ON_SQL})`;

/**
 * Keeps track of whose password AUTH_TOKEN is (owner_secrets), so that identity resolution can ask that
 * instead of assuming it is the current owner's.
 *
 * - None set, or an empty one: nothing to do. It is not a change of password.
 * - The published example: the same. Only where none is recorded yet it is written down, so that the first real one
 *   counts as a change and ends what somebody made with the example.
 * - Seen before: nothing to do. If it is not the newest, an instance from before a change is still running,
 *   and it must not bring the old password back.
 * - A new one: the secret was changed, so it is the current owner's. If they already had the one before, it
 *   may have leaked, and whoever knew it could have made themselves a token, a sign-in or an export token
 *   with it: those end too. An owner who took over keeps theirs, they never shared the old password, and
 *   so does one who just ended everything with a setup code (the newest is then nobody's, src/passkeys/setup.ts).
 *   While token sign-in is off it opens nothing, so it is written down and ends nothing: turning tokens on again
 *   puts it in the old one's place (src/lib/token-sign-in.ts).
 * - None recorded yet, on a brain from before this table: it belongs to whoever holds it as their stored
 *   token, else to the brain's first admin. If that person has left it opens nothing until it is changed.
 */
async function ownerSecretStatements(env: Env, ownerId: string, ownerIsNew: boolean, now: number): Promise<D1PreparedStatement[]> {
  const example = isExampleToken(env.AUTH_TOKEN);
  if (example) console.error("AUTH_TOKEN counts as not set: it is the example value everybody can read on GitHub. Set a random value of your own with `npx wrangler secret put AUTH_TOKEN`, or on a new install a SETUP_CODE. Nothing is lost.");
  const secret = example ? EXAMPLE_TOKEN : ownerSecret(env);
  if (!secret) return [];
  const hash = await hashToken(secret);
  const record = env.DB.prepare(`INSERT INTO owner_secrets (hash, user_id, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).bind(hash, ownerId, now);
  if (ownerIsNew) return [record];
  const last = await env.DB.prepare(
    `SELECT user_id AS userId, hash = ?1 AS current, EXISTS (SELECT 1 FROM owner_secrets WHERE hash = ?1) AS seen, NOT ${TOKENS_ON_SQL} AS tokensOff FROM owner_secrets ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).bind(hash).first<{ userId: string; current: number; seen: number; tokensOff: number }>();
  if (last && example) return [];
  if (last?.seen) {
    if (!last.current && !last.tokensOff) console.error("This Worker runs with an AUTH_TOKEN that was replaced earlier, so it opens nothing. Set a value never used here before.");
    return [];
  }
  if (!last) {
    return [env.DB.prepare(
      `INSERT INTO owner_secrets (hash, user_id, created_at)
       SELECT ?1, COALESCE((SELECT id FROM users WHERE token_hash = ?1), (SELECT id FROM users WHERE role = 'admin' ORDER BY created_at, rowid LIMIT 1)), ?2
       ON CONFLICT DO NOTHING`,
    ).bind(hash, now)];
  }
  if (last.tokensOff) console.warn("AUTH_TOKEN was changed while token sign-in is off here, so it opens nothing and nothing was signed out.");
  if (last.userId !== ownerId) return [record];
  // Asked again in each statement: tokens may be turned off between the read above and this batch.
  return [
    // Fails when another request wrote this change down since: ending sign-ins twice could end one made in between.
    env.DB.prepare(`INSERT INTO owner_secrets (hash, user_id, created_at) VALUES (?, ?, ?)`).bind(hash, ownerId, now),
    env.DB.prepare(`UPDATE users SET token_hash = ? WHERE id = ? AND ${TOKENS_ON_SQL}`).bind(hash, ownerId),
    env.DB.prepare(`UPDATE export_tokens SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL AND ${TOKENS_ON_SQL}`).bind(now, ownerId),
    env.DB.prepare(`DELETE FROM user_identities WHERE user_id = ? AND ${TOKENS_ON_SQL}`).bind(ownerId),
    ...endSignInsOf(env, ownerId, TOKENS_ON_SQL),
  ];
}

/**
 * Each piece is idempotent so a partial cold start can be completed safely.
 */
async function bootstrap(env: Env): Promise<TenantRoots> {
  const now = Date.now();
  const statements: D1PreparedStatement[] = [];

  let companyId = await findCompanyId(env);
  if (!companyId) {
    companyId = id("ws");
    statements.push(
      env.DB.prepare(
        // kind is NOT NULL: fails when another request made the company since the read above.
        `INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, CASE WHEN EXISTS (SELECT 1 FROM workspaces WHERE kind = 'company') THEN NULL ELSE ? END, ?, ?)`,
      ).bind(companyId, "company", "Company", now),
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO maintenance_cursor (id, workspace_id, advanced_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
    ).bind(1, "", now),
  );

  let owner = await findOwner(env);
  let ownerIsNew = false;
  if (!owner) {
    const ownerId = id("usr");
    // The owner's token is whatever this deployment already guards itself with,
    // so AUTH_TOKEN keeps working unchanged and gains an identity it never had. Without one, a token nobody sees.
    const secret = ownerSecret(env);
    statements.push(
      env.DB.prepare(
        // role is NOT NULL: fails when another request made the owner since the read above.
        `INSERT INTO users (id, name, email, role, token_hash, suspended, created_at) VALUES (?, ?, ?, CASE WHEN ${OWNER_ID_SQL} IS NULL THEN ? END, ?, ?, ?)`,
      ).bind(ownerId, "Owner", null, "admin", secret ? await hashToken(secret) : (await generateToken()).tokenHash, 0, now),
    );
    owner = { userId: ownerId, personalWorkspaceId: "" };
    ownerIsNew = true;
    // Whoever has a setup code needs no token, and without an AUTH_TOKEN there is none anybody knows.
    if (setupCode(env) || !secret) {
      statements.push(env.DB.prepare(
        `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TOKEN_SIGN_IN', 'off', ?, ?) ON CONFLICT DO NOTHING`,
      ).bind(ownerId, now));
    }
  }

  if (ownerIsNew || !(await ownerHasPersonalWorkspace(env, owner.userId))) {
    const personalId = owner.personalWorkspaceId || id("ws");
    if (!owner.personalWorkspaceId) {
      statements.push(
        env.DB.prepare(
          `INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, ?, ?, ?)`,
        ).bind(personalId, "personal", "Owner", now),
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ? AND workspace_id = ?)`,
      ).bind(owner.userId, personalId, now, owner.userId, personalId),
    );
    owner.personalWorkspaceId = personalId;
  }

  // Ensure the owner belongs to the company workspace. A removed original owner is
  // replaced by the oldest admin, who may be on one private team: joining the company
  // makes it two, so the same default rule applies as on every other join. It is a
  // no-op for anyone already on the company team, so a cleared default stays cleared.
  if (!ownerIsNew) {
    statements.push(
      env.DB.prepare(firstTeamBecomesDefaultSql("?1", "?2", "1")).bind(owner.userId, companyId),
    );
  }
  statements.push(
    env.DB.prepare(
      `INSERT INTO memberships (user_id, workspace_id, created_at, role) SELECT ?, ?, ?, 'owner' WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ? AND workspace_id = ?)`,
    ).bind(owner.userId, companyId, now, owner.userId, companyId),
  );

  statements.push(...await ownerSecretStatements(env, owner.userId, ownerIsNew, now));

  // One-time legacy backfill for pre-team rows.
  statements.push(
    // versioning: exempt: one-time '' backfill, not a user or agent change
    // hold: not asked: rows from before there were lockers, and no hold can be on those
    env.DB.prepare(`UPDATE entries SET workspace_id = ? WHERE workspace_id = ''`).bind(owner.personalWorkspaceId),
    env.DB.prepare(`UPDATE edges SET workspace_id = ? WHERE workspace_id = ''`).bind(owner.personalWorkspaceId),
  );

  // Keep bootstrap writes in one D1 batch.
  await env.DB.batch(statements);
  return {
    companyWorkspaceId: companyId,
    ownerUserId: owner.userId,
    ownerPersonalWorkspaceId: owner.personalWorkspaceId,
  };
}
