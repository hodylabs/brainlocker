/**
 * What the parents are told about a child: an alert, and a summary each week. Kinds and counts, never a note's text, title
 * or ID. Queued with the other notices (src/notify/outbox.ts), which asks again before it sends who the parents are.
 */
import { initializeDatabase } from "../db/init";
import type { Env } from "../env";
import type { AuditEventInput } from "../lib/audit";
import { REARM, sendSoon } from "../notify/outbox";
import { newPersonalKinds, type PersonalKind } from "./detect";
import { activityCountsSql, FAMILY_SQL, isChildSql } from "./sql";

export type AlertKind = PersonalKind | "app" | "deletions";

const HOUR_MS = 3_600_000;
const WEEK_MS = 7 * 24 * HOUR_MS;
/** An alert reads the note after the save, so by then it can say something newer. */
const SAME_MOMENT_MS = 10_000;
/** This many notes a child removed within an hour is worth telling. */
export const MANY_DELETIONS = 10;

/** One row for each child and kind, sent at most once an hour. Nothing is queued for somebody who is no child. */
const alertStatement = (env: Env, childId: string, what: AlertKind, count = 1): D1PreparedStatement => env.DB.prepare(
  `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at)
   SELECT 'family-' || ?1, 'family_alert:' || ?2 || ':' || ?3, 'fanout', '{}',
          json_object('type', 'family_alert', 'childId', ?2, 'childName', '', 'what', ?3, 'count', ?4, 'url', ''), 'pending', ?5, ?5
    WHERE ${isChildSql("?2")}
   ON CONFLICT(dedupe_key) ${REARM}, next_at = MAX(notification_outbox.next_at, excluded.next_at)`,
).bind(crypto.randomUUID(), childId, what, count, Date.now());

/** After a child connected an app. Costs one statement for each connection made, also where no family is. */
export async function alertNewApp(env: Env, userId: string): Promise<void> {
  // An app that is connected must not look refused because of this.
  await alertStatement(env, userId, "app").run().catch((e) => console.error("family alert failed (non-fatal):", e));
}

/** After writes the trail says a child made (src/lib/audit.ts). The save is done: this only reads it again. */
export async function watchChild(env: Env, ctx: Pick<ExecutionContext, "waitUntil">, events: AuditEventInput[]): Promise<void> {
  const childId = events[0].actorId;
  const saved = events.filter((e) => e.event !== "deleted").map((e) => e.entryId);
  const alerts = new Map<AlertKind, number>();
  if (saved.length) {
    const { results } = await env.DB.prepare(
      // scope-exempt: only My Locker of the person who made this write; just the kind of what is found leaves here
      // validity: any: what was just saved, whatever its dates
      // A new note said nothing before, and changes made at almost the same moment are looked at together: before the first of them.
      `SELECT e.content AS now, CASE WHEN e.id NOT IN (SELECT value FROM json_each(?3)) THEN (SELECT COALESCE(v.content, substr(COALESCE(
                (SELECT x.content FROM entry_versions x WHERE x.entry_id = e.id AND x.seq > v.seq AND x.content IS NOT NULL ORDER BY x.seq LIMIT 1), e.content), 1, v.prior_length))
                FROM entry_versions v WHERE v.entry_id = e.id ORDER BY v.created_at > ?4 DESC, CASE WHEN v.created_at > ?4 THEN v.seq ELSE -v.seq END LIMIT 1) END AS before
         FROM entries e JOIN workspaces w ON w.id = e.workspace_id AND w.kind = 'personal' JOIN memberships m ON m.workspace_id = w.id AND m.user_id = ?1
        WHERE e.id IN (SELECT value FROM json_each(?2))`,
    ).bind(childId, JSON.stringify(saved), JSON.stringify(events.filter((e) => e.event === "created").map((e) => e.entryId)), Date.now() - SAME_MOMENT_MS).all<{ now: string; before: string | null }>();
    for (const { now, before } of results ?? []) for (const kind of newPersonalKinds(before ?? "", now)) alerts.set(kind, 1);
  }
  if (events.some((e) => e.event === "deleted")) {
    const row = await env.DB.prepare(`SELECT COUNT(DISTINCT entry_id) AS n FROM entry_events WHERE actor_id = ? AND created_at > ? AND event = 'deleted'`)
      .bind(childId, Date.now() - HOUR_MS).first<{ n: number }>();
    if (row && row.n >= MANY_DELETIONS) alerts.set("deletions", row.n);
  }
  if (!alerts.size) return;
  await env.DB.batch([...alerts].map(([what, count]) => alertStatement(env, childId, what, count)));
  sendSoon(env, ctx);
}

/** One statement a week, which finds nothing where no family is. The hourly job sends what it queues. */
export async function queueWeeklySummaries(env: Env): Promise<void> {
  await initializeDatabase(env);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at)
     SELECT 'family-' || lower(hex(randomblob(16))), 'family_weekly:' || c.user_id || ':' || ?3, 'fanout', '{}',
            json_object('type', 'family_weekly', 'childId', c.user_id, 'childName', '', 'url', '', ${activityCountsSql("c.user_id", "?2")}), 'pending', ?1, ?1
       FROM family_members c WHERE c.kind = 'child' AND c.confirmed_at IS NOT NULL AND ${FAMILY_SQL}
     ON CONFLICT(dedupe_key) DO NOTHING`,
  ).bind(now, now - WEEK_MS, new Date(now).toISOString().slice(0, 10)).run();
}
