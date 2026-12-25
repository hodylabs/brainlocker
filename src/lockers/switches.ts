import type { Env } from "../env";
import { CONFIG_KEY } from "../config";
import { adminEventStatement } from "../lib/admin-audit";
import { type LockerSwitch, ROOT_TEAM_SQL, SWITCH_ROWS, teamClosedSql } from "../lib/lockers";
import { activeAdminSql } from "../lib/team-admin";
import { onceInRequest } from "../runtime/in-request";

/**
 * The two locker switches: their first value, reading them, changing them. How a closed locker is kept closed is
 * src/lib/lockers.ts (SQL) and src/lib/scope.ts (what a person may reach).
 */

/** Databases whose switches are known to be written. */
const settled = new WeakSet<object>();
export const lockersSettled = (env: Env): void => { settled.add(env.DB); };

/** How many of the two are written, as SQL. */
export const SWITCHES_WRITTEN_SQL = `(SELECT COUNT(*) FROM sign_in_state WHERE name IN ('TEAM_LOCKERS', 'COMPANY_LOCKER'))`;

/**
 * Gives both switches their first value, from what is in use now: a new installation, or one that is updated to this
 * version. An upgrade therefore hides nothing. After that only a person changes them, or the first team (createTeam).
 *
 * If KV cannot be read, nothing is written, because "off" would be a guess: both lockers count as open, and the next
 * request tries again.
 */
export function settleLockers(env: Env): Promise<void> {
  if (settled.has(env.DB)) return Promise.resolve();
  return onceInRequest(env, "lockers", async () => {
    try {
      const { n } = (await env.DB.prepare(`SELECT ${SWITCHES_WRITTEN_SQL} AS n`).first<{ n: number }>())!;
      if (n < 2) await writeFirstValues(env, await companyInUseByKv(env));
      lockersSettled(env);
    } catch (e) {
      console.error("The locker switches could not be set up. Shared lockers stay open until they are:", e);
    }
  });
}

/** What only KV knows: the setting these switches replace, and connected apps that save to the company locker. */
async function companyInUseByKv(env: Env): Promise<boolean> {
  const raw = await env.OAUTH_KV.get(CONFIG_KEY);
  let stored: unknown;
  // A blob that is damaged has no setting in it, as in resolveConfig.
  try { stored = raw && JSON.parse(raw); } catch { stored = null; }
  if ((stored as { TEAM_MODE?: unknown } | null)?.TEAM_MODE === "on") return true;
  // Loaded here, because the integrations load src/lib/identity.ts, which loads this file.
  const { INTEGRATION_PROVIDERS, loadIntegration } = await import("../integrations");
  const { narrowMirrorLayer, narrowMirrorTeam } = await import("../integrations/framework");
  const root = (await env.DB.prepare(`SELECT ${ROOT_TEAM_SQL} AS id`).first<{ id: string }>())?.id;
  const records = await Promise.all(Object.values(INTEGRATION_PROVIDERS).map((p) => loadIntegration(env, p.id)));
  return records.some((r) => narrowMirrorLayer(r?.config?.mirrorWorkspace) === "company" && (narrowMirrorTeam(r?.config) ?? root) === root);
}

/** One statement, so that what it counts and what it writes belong together. Whoever comes second changes nothing. */
async function writeFirstValues(env: Env, companyInUse: boolean): Promise<void> {
  await env.DB.prepare(
    // scope-exempt: whether the company locker holds anything, as yes or no; no content leaves the statement
    // validity: any: a memory that is out of date is still inside
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at)
     SELECT 'COMPANY_LOCKER', CASE WHEN ?1 = 1 OR (SELECT COUNT(*) FROM users WHERE removed_at IS NULL OR removed_at = 0) > 1
              OR EXISTS (SELECT 1 FROM entries WHERE workspace_id = ${ROOT_TEAM_SQL}) OR EXISTS (SELECT 1 FROM entries_trash WHERE workspace_id = ${ROOT_TEAM_SQL})
              OR EXISTS (SELECT 1 FROM projects WHERE workspace_id = ${ROOT_TEAM_SQL}) OR EXISTS (SELECT 1 FROM skills WHERE workspace_id = ${ROOT_TEAM_SQL})
              OR EXISTS (SELECT 1 FROM share_requests WHERE team_id = ${ROOT_TEAM_SQL} AND status = 'pending') THEN 'on' ELSE 'off' END, '', ?2
     UNION ALL
     SELECT 'TEAM_LOCKERS', CASE WHEN (SELECT COUNT(*) FROM workspaces WHERE kind = 'company') > 1 THEN 'on' ELSE 'off' END, '', ?2
      WHERE 1
     ON CONFLICT DO NOTHING`,
  ).bind(companyInUse ? 1 : 0, Date.now()).run();
}

/** Both switches (one that is not written yet counts as on), who the owner said uses this, if they did (src/lib/organization-settings.ts), and whether a removed person's My Locker is kept (src/leavers/). */
export async function readSwitches(env: Env): Promise<Record<LockerSwitch, boolean> & { words?: string; leavers: boolean }> {
  const { results } = await env.DB.prepare(`SELECT name, value FROM sign_in_state WHERE name IN ('TEAM_LOCKERS', 'COMPANY_LOCKER', 'LOCKER_WORDS', 'LEAVER_LOCKERS')`).all<{ name: string; value: string }>();
  const saved = (name: string) => results?.find((r) => r.name === name)?.value;
  return { teams: saved(SWITCH_ROWS.teams) !== "off", company: saved(SWITCH_ROWS.company) !== "off", words: saved("LOCKER_WORDS"), leavers: saved("LEAVER_LOCKERS") === "on" };
}

/** Whether any shared locker is open. GET /health answers it as `team`. */
export async function anySharedLockerOpen(env: Env): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT 1 FROM workspaces w WHERE w.kind = 'company' AND w.deleting = '' AND NOT ${teamClosedSql("w.id")} LIMIT 1`).first());
}

/**
 * Opens or closes the lockers of one kind. The person who asked is stored, so the automatic write above and createTeam
 * can never undo it. Returns whether anything changed, or null when they are no admin any more.
 */
export async function setSwitch(env: Env, actorId: string, which: LockerSwitch, on: boolean): Promise<boolean | null> {
  const name = SWITCH_ROWS[which];
  const value = on ? "on" : "off";
  const [before, , wrote] = await env.DB.batch<{ value: string }>([
    env.DB.prepare(`SELECT value FROM sign_in_state WHERE name = ?`).bind(name),
    adminEventStatement(env, { actorId, event: on ? "lockers_opened" : "lockers_closed", payload: { which } },
      `COALESCE((SELECT value FROM sign_in_state WHERE name = ?), 'on') <> ? AND ${activeAdminSql("?")}`, name, value, actorId),
    env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at)
       SELECT ?1, ?2, u.id, ?4 FROM users u WHERE u.id = ?3 AND u.role = 'admin' AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
       RETURNING value`,
    ).bind(name, value, actorId, Date.now()),
  ]);
  if (!wrote.results?.length) return null;
  return (before.results?.[0]?.value ?? "on") !== wrote.results[0].value;
}

/** Whether a team is one of this kind, as SQL. */
const ofKind = (which: LockerSwitch, id: string) => `${id} ${which === "company" ? "=" : "<>"} ${ROOT_TEAM_SQL}`;

/** What closing one kind affects, for the question asked before it. The totals are for everybody's, `lockers` only for the ones named in `visible`. */
export async function closingSummary(env: Env, which: LockerSwitch, visible: string[] | "all", orgDefault: string) {
  const [lockers, waiting, defaults] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      // scope-exempt: how many memories each locker holds, for the admin who is about to close them; no content
      // validity: any: every memory in the locker is closed, whatever its dates
      `SELECT w.id AS id, w.name AS name,
              (SELECT COUNT(*) FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = w.id AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)) AS people,
              (SELECT COUNT(*) FROM entries e WHERE e.workspace_id = w.id) AS memories
         FROM workspaces w WHERE w.kind = 'company' AND w.deleting = '' AND ${ofKind(which, "w.id")} ORDER BY w.created_at, w.id`,
    ),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM share_requests r WHERE r.status = 'pending' AND ${ofKind(which, "r.team_id")}`),
    // Whose new memories go there by default: their default team, or with none their only open one, as in scopeWrite: a closed Team Locker still counts there.
    env.DB.prepare(
      `SELECT COUNT(DISTINCT u.id) AS n FROM users u JOIN memberships m ON m.user_id = u.id JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company'
        WHERE (u.removed_at IS NULL OR u.removed_at = 0) AND CASE u.default_share WHEN '' THEN ?1 ELSE u.default_share END = 'company'
          AND (u.default_team = w.id OR (u.default_team = '' AND NOT ${teamClosedSql("w.id")} AND 1 =
                (SELECT COUNT(*) FROM memberships o JOIN workspaces ow ON ow.id = o.workspace_id
                  WHERE o.user_id = u.id AND ow.kind = 'company' AND ow.deleting = '' AND (ow.id <> ${ROOT_TEAM_SQL} OR NOT ${teamClosedSql("ow.id")}))))
          AND ${ofKind(which, "w.id")}`,
    ).bind(orgDefault),
  ]);
  const all = (lockers.results ?? []) as { id: string; name: string; people: number; memories: number }[];
  return {
    lockers: visible === "all" ? all : all.filter((l) => visible.includes(l.id)),
    memories: all.reduce((sum, l) => sum + l.memories, 0),
    waiting: Number(waiting.results?.[0]?.n ?? 0),
    defaults: Number(defaults.results?.[0]?.n ?? 0),
  };
}
