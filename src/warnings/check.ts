/**
 * Warnings about odd activity: once an hour, on the records that are there already and the few counts of src/warnings/signs.ts.
 * It only tells the owner. It never blocks, signs out or slows anybody down.
 *
 * A warning is an entry in the activity log and a notice to the owner: the person, the kind, how many and when. Never a note,
 * a title, search words or which locker. The entry is also what holds the limit of one per kind and person a day.
 */
import type { Env } from "../env";
import { isChildSql } from "../family/sql";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { dashboardLink } from "../notify/link";
import { drainOutbox, noticeStatements, type DrainBudget } from "../notify/outbox";
import { WARNING_KINDS, type WarningKind } from "./known";

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
/** Each run looks back this far, so a run that did not happen loses nothing. What was warned about already is left out. */
const LOOK_BACK_MS = 3 * HOUR_MS;
/** Notes one person has to read, search or export within an hour before it is looked at any further. An AI app that searches all day stays under it. */
export const MANY_READ = 1000;
/** And it has to be more than this many times their own busiest hour of the last 30 days. */
export const TIMES_USUAL = 3;
const USUAL_MS = 30 * DAY_MS;
export const MANY_DELETED = 25;
/** A page opened with an old token asks about ten times at once, so a few of those are not many. */
export const MANY_FAILED = 50;
/** For one run. The rest come with the next one. */
const MAX_WARNINGS = 10;
/** So many busy readers are compared with their usual. More than are warned about, because most of them always read that much. */
const MAX_READERS = 200;

interface Odd { kind: WarningKind; person: string; name: string | null; count: number; at: number; /** For new_admin, when they were given another role than admin. */ role: string | null }

/** The most in any 60 minutes, for each person: an hour by the clock would cut a burst in two. `at` is the end of that hour. */
const busiest = (rows: string) =>
  `SELECT person, MAX(n) AS count, at FROM (
     SELECT person, at, SUM(n) OVER (PARTITION BY person ORDER BY at RANGE BETWEEN ${HOUR_MS - 1} PRECEDING AND CURRENT ROW) AS n FROM (${rows})
   ) GROUP BY person`;

// A search that found nothing is still one search.
const READ = `SELECT actor_id AS person, created_at AS at, MAX(count, 1) AS n FROM access_events`;

/** An owner who was a parent by then heard of a child's new app or deletion from Family Controls (src/family/alerts.ts), so not from here too. */
const notToldAsParent = (person: string, at: string) =>
  `NOT (${isChildSql(person)} AND EXISTS (SELECT 1 FROM family_members fo JOIN family_members fk ON fk.user_id = ${person} AND fk.confirmed_at <= ${at}
      WHERE fo.user_id = ${OWNER_ID_SQL} AND fo.kind = 'parent' AND fo.marked_at <= ${at}))`;

/** ?1: from when. A sync that removes what is gone at its source is not a person deleting. */
const FOUND: Record<WarningKind, string> = {
  reading: `${busiest(`${READ} WHERE created_at > ?1`)} HAVING MAX(n) >= ${MANY_READ}`,
  deleting: `${busiest(
    `SELECT actor_id AS person, created_at AS at, 1 AS n FROM entry_events WHERE created_at > ?1 AND event = 'deleted'
        AND COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.channel') END, '') NOT LIKE 'system:%' 
        AND (COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.reason') END, '') <> 'forget' OR ${notToldAsParent("actor_id", "created_at")})`)} HAVING MAX(n) >= ${MANY_DELETED}`,
  export: `SELECT person_id AS person, MAX(count) AS count, at FROM warning_signs WHERE kind = 'export' AND at > ?1 GROUP BY person_id`,
  // An export token is recorded once for each of its teams.
  new_access: `SELECT person, SUM(n) AS count, MAX(at) AS at FROM (
      SELECT person_id AS person, count AS n, at FROM warning_signs WHERE kind = 'new_access' AND at > ?1 AND ${notToldAsParent("person_id", "at")}
      UNION ALL
      SELECT actor_id, COUNT(DISTINCT COALESCE(json_extract(payload, '$.tokenId'), id)), MAX(created_at) FROM admin_events
       WHERE created_at > ?1 AND event IN ('script_key_created', 'export_token_created') GROUP BY actor_id
    ) GROUP BY person`,
  failed_sign_ins: `SELECT '' AS person, MAX(count) AS count, at FROM warning_signs WHERE kind = 'failed_sign_ins' AND at > ?1 HAVING MAX(count) >= ${MANY_FAILED}`,
  // Each role is a warning of its own, so that none hides that somebody became an admin.
  new_admin: `SELECT target_user_id AS person, 1 AS count, MAX(created_at) AS at, CASE event WHEN 'member_role_given' THEN json_extract(payload, '$.role') END AS role FROM admin_events
     WHERE created_at > ?1 AND (event IN ('member_made_admin', 'member_role_given') OR (event = 'member_created' AND json_extract(payload, '$.role') = 'admin')) GROUP BY target_user_id, role`,
};

/** ?2: a day ago. `role` is NULL for an admin, and in every warning from before there were other roles. */
const notToldToday = (kind: string, person: string, role: string) =>
  `NOT EXISTS (SELECT 1 FROM admin_events told WHERE told.created_at > ?2 AND told.event = 'odd_activity'
      AND told.target_user_id = ${person} AND json_extract(told.payload, '$.kind') = ${kind} AND json_extract(told.payload, '$.role') IS ${role})`;

/** Nothing while warnings are off: the read of the notices that are due has asked (src/notify/outbox.ts). */
export async function warnAboutOddActivity(env: Env, budget: DrainBudget): Promise<void> {
  const settings = budget.warnings;
  if (!settings?.on) return;
  const now = Date.now();
  const kinds = WARNING_KINDS.filter((kind) => settings.kinds[kind]);
  const [, ...found] = await env.DB.batch<any>([
    env.DB.prepare(`DELETE FROM warning_signs WHERE at < ?`).bind(now - DAY_MS),
    ...kinds.map((kind) => env.DB.prepare(
      // Whoever is not a person here, an export token or a sync, is left out. A failed sign-in is nobody's.
      `SELECT '${kind}' AS kind, f.person, u.name, f.count, f.at, ${kind === "new_admin" ? "f.role" : "NULL"} AS role FROM (${FOUND[kind]}) f LEFT JOIN users u ON u.id = f.person
        WHERE (u.id IS NOT NULL OR '${kind}' = 'failed_sign_ins') AND ${notToldToday(`'${kind}'`, "f.person", kind === "new_admin" ? "f.role" : "NULL")} ORDER BY f.count DESC LIMIT ${kind === "reading" ? MAX_READERS : MAX_WARNINGS}`,
    ).bind(Math.max(now - LOOK_BACK_MS, settings.on, settings.kinds[kind]!), now - DAY_MS)),
  ]);
  const odd = (await unusual(env, found.flatMap((read) => (read.results ?? []) as Odd[]))).slice(0, MAX_WARNINGS);
  if (!odd.length) return;

  const url = await dashboardLink(env);
  const written = await env.DB.batch(odd.flatMap(({ kind, person, name, count, at, role }) => {
    const id = crypto.randomUUID();
    return [
      // Asked again here: two runs at once must not both warn.
      env.DB.prepare(
        `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?3, '', ?4, '', 'odd_activity', CASE WHEN ?7 IS NULL THEN json_object('kind', ?5, 'count', ?6) ELSE json_object('kind', ?5, 'count', ?6, 'role', ?7) END, ?1 WHERE ${notToldToday("?5", "?4", "?7")} RETURNING id`,
      ).bind(now, now - DAY_MS, id, person, kind, count, role),
      ...noticeStatements(
        env, { type: "odd_activity", id, teamId: "", teamName: "", kind, personName: name ?? "", count, at, url, ...(role && { role }) }, { teamId: "" },
        { onlyIf: { sql: "EXISTS (SELECT 1 FROM admin_events WHERE id = ?)", bindings: [id] } },
      ),
    ];
  }));
  // The notices of this hour went out before this ran. A warning should not wait for the next.
  if (written.some((result) => result.results?.length)) await drainOutbox(env, budget);
}

/** Without the people who often read this much. */
// shortcut: reads 30 days of the access log for each busy person, every hour they are busy; keep each person's busiest hour in a table when an install's log grows past some 100,000 rows.
async function unusual(env: Env, odd: Odd[]): Promise<Odd[]> {
  const readers = odd.filter((o) => o.kind === "reading");
  if (!readers.length) return odd;
  const { results } = await env.DB.prepare(busiest(
    `SELECT a.actor_id AS person, a.created_at AS at, MAX(a.count, 1) AS n FROM json_each(?1) r JOIN access_events a ON a.actor_id = json_extract(r.value, '$.person')
        AND a.created_at > json_extract(r.value, '$.at') - ${USUAL_MS} AND a.created_at <= json_extract(r.value, '$.at') - ${HOUR_MS}`,
  )).bind(JSON.stringify(readers)).all<{ person: string; count: number }>();
  const usual = new Map(results.map((r) => [r.person, r.count]));
  return odd.filter((o) => o.kind !== "reading" || o.count > TIMES_USUAL * (usual.get(o.person) ?? 0));
}
