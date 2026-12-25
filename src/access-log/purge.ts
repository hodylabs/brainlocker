import type { Env } from "../env";
import { ORGANIZATION_DEFAULTS } from "../lib/organization-settings";

// shortcut: 500 rows an hour, 12,000 a day, so a free plan keeps most of its daily writes. Raise it for an install that logs more than that.
export const PURGE_BATCH = 500;

const DAY_MS = 86_400_000;
/** The shortest ACCESS_LOG_DAYS. */
const MIN_DAYS = 7;

/** Whether there may be something to delete. ?1 is now. Read with the notices that are due (src/notify/outbox.ts). */
export const OLD_ACCESS_EVENTS_SQL = `EXISTS (SELECT 1 FROM access_events WHERE created_at < ?1 - ${MIN_DAYS * DAY_MS})`;

/** Deletes rows older than ACCESS_LOG_DAYS, a bounded number a run. Also while the log is off, so what it kept still goes on time. */
export async function purgeAccessLog(env: Env, budget: { oldAccessEvents?: boolean }): Promise<void> {
  if (budget.oldAccessEvents === false) return;
  // The days are read in the same statement: the hour that also syncs has room for one more, not two.
  await env.DB.prepare(
    // hold: not asked: a hold keeps notes. Who read them is kept for ACCESS_LOG_DAYS, also what people did in My Locker
    `DELETE FROM access_events WHERE id IN (SELECT id FROM access_events WHERE created_at < ?1 - ${DAY_MS} * COALESCE(
       (SELECT CAST(value AS INTEGER) FROM sign_in_state WHERE name = 'ACCESS_LOG_DAYS' AND CAST(value AS INTEGER) BETWEEN 7 AND 730), ?2)
     ORDER BY created_at LIMIT ${PURGE_BATCH})`,
  ).bind(Date.now(), ORGANIZATION_DEFAULTS.ACCESS_LOG_DAYS).run();
}
