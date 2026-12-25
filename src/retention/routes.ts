import type { Env } from "../env";
import { mayBegin } from "../license/freeze";
import { json } from "../lib/http";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { dashboardLink } from "../notify/link";
import { noticeStatements, sendSoon } from "../notify/outbox";
import { allowed, mayChangeSettings } from "../routes/settings";
import { DAY_MS, oldNoteSql, RETENTION_NIGHTLY } from "./run";

/** How long each shared locker keeps its notes. The owner sets it, admins see it, and nobody else learns that it is here. */
const MIN_DAYS = 30;
const MAX_DAYS = 3650;
/** Between turning it on, or a shorter time, and the first note that goes. */
const WAIT_DAYS = 7;

interface LockerRow { id: string; name: string; retention_days: number; retention_from: number }
const COLUMNS = `w.id, w.name, w.retention_days, w.retention_from`;
const LIVE = `w.kind = 'company' AND w.deleting = ''`;
const shown = (w: LockerRow) => ({ id: w.id, name: w.name, days: w.retention_days || null, starts_at: w.retention_days ? w.retention_from : null });
const readLocker = (env: Env, id: string) => env.DB.prepare(`SELECT ${COLUMNS} FROM workspaces w WHERE w.id = ? AND ${LIVE}`).bind(id).first<LockerRow>();

const badDays = () => json({ ok: false, error: `days must be a whole number between ${MIN_DAYS} and ${MAX_DAYS}`, code: "bad_days" }, 400);
const noLocker = () => json({ ok: false, error: "There is no such shared locker", code: "not_found" }, 404);
const validDays = (days: unknown): days is number => typeof days === "number" && Number.isInteger(days) && days >= MIN_DAYS && days <= MAX_DAYS;

export async function handleRetentionRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/retention" && request.method === "GET") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    // An admin who is not the owner sees the lockers they are in, and those that have a time.
    const { results } = await env.DB.prepare(
      `SELECT ${COLUMNS} FROM workspaces w WHERE ${LIVE} AND (?1 = ${OWNER_ID_SQL} OR w.retention_days > 0
          OR EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = w.id AND m.user_id = ?1)) ORDER BY w.created_at, w.id`,
    ).bind(auth.userId).all<LockerRow>();
    return json({
      ok: true, can_change: await mayChangeSettings(request, env, auth), min_days: MIN_DAYS, max_days: MAX_DAYS, wait_days: WAIT_DAYS, per_night: RETENTION_NIGHTLY,
      lockers: (results ?? []).map(shown),
    });
  }

  // GET /retention/preview?team=<id>&days=<n>: how many notes would go now. Nothing is changed.
  if (url.pathname === "/retention/preview" && request.method === "GET") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const days = Number(url.searchParams.get("days") || NaN);
    if (!validDays(days)) return badDays();
    const locker = await readLocker(env, url.searchParams.get("team") ?? "");
    if (!locker) return noLocker();
    const now = Date.now();
    const row = await env.DB.prepare(
      // scope-checked: one shared locker, by its ID; the owner gets a count and nothing of a note
      // validity: any: a note goes when nobody changed it, whatever its dates
      `SELECT COUNT(*) AS n FROM entries e WHERE e.workspace_id = ? AND ${oldNoteSql(now - days * DAY_MS, now)}`,
    ).bind(locker.id).first<{ n: number }>();
    return json({ ok: true, team: locker.id, days, would_go: row?.n ?? 0 });
  }

  // POST /retention { team, days }, with days null to turn it off
  if (url.pathname === "/retention" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const body = await request.json().catch(() => null) as { team?: unknown; days?: unknown } | null;
    if (!body || typeof body !== "object") return json({ ok: false, error: "Invalid JSON", code: "bad_json" }, 400);
    if (body.days !== null && !validDays(body.days)) return badDays();
    const days = body.days ?? 0;
    const locker = await readLocker(env, typeof body.team === "string" ? body.team : "");
    if (!locker) return noLocker();
    const now = Date.now();
    const from = now + WAIT_DAYS * DAY_MS;
    const shorter = (n: string) => `(w.retention_days = 0 OR w.retention_days > ${n})`;
    /** Without `anew` only what is no new start: off, or a time that is no shorter than the one there. Asked in the write. */
    const save = async (anew: boolean) => {
      const goesOn = (n: string) => anew || !days ? "" : ` AND NOT ${shorter(n)}`;
      // The line in the log and the notice come first, because they ask what was set until now.
      const results = await env.DB.batch<{ id: string }>([
        env.DB.prepare(
          `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
           SELECT ?4, ?1, '', w.id, 'retention_set', json_object('teamId', w.id, 'days', CAST(?3 AS INTEGER)), ?5 FROM workspaces w
            WHERE w.id = ?2 AND ${LIVE} AND w.retention_days <> ?3 AND ?1 = ${OWNER_ID_SQL}${goesOn("?3")}`,
        ).bind(auth.userId, locker.id, days, crypto.randomUUID(), now),
        ...(days && anew ? noticeStatements(env, { type: "retention_set", teamId: locker.id, teamName: locker.name, days, from, url: await dashboardLink(env) }, { teamId: locker.id }, {
          onlyIf: {
            sql: `EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ? AND ${LIVE} AND ${shorter("?")} AND ? = ${OWNER_ID_SQL})`,
            bindings: [locker.id, days, auth.userId],
          },
        }) : []),
        env.DB.prepare(
          `UPDATE workspaces AS w SET retention_days = ?3, retention_from = CASE WHEN ?3 = 0 THEN 0 WHEN ${shorter("?3")} THEN ?4 ELSE w.retention_from END
            WHERE w.id = ?2 AND ${LIVE} AND w.retention_days <> ?3 AND ?1 = ${OWNER_ID_SQL}${goesOn("?3")} RETURNING id`,
        ).bind(auth.userId, locker.id, days, from),
      ]);
      return !!results[results.length - 1].results?.length;
    };
    let changed = await save(false), saved = await readLocker(env, locker.id);
    if (days && saved && (!saved.retention_days || days < saved.retention_days)) {
      const wait = await mayBegin(request, env, ctx, auth);
      if (wait) return wait;
      changed = (await save(true)) || changed;
      saved = await readLocker(env, locker.id);
    }
    if (changed) sendSoon(env, ctx);
    // Not changed and not what was asked for: the locker is going, or this is not the owner any more.
    if (!saved || saved.retention_days !== days) return noLocker();
    return json({ ok: true, changed, locker: shown(saved) });
  }
  return null;
}
