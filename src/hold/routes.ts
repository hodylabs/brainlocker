import { resolveConfig } from "../config";
import type { Env } from "../env";
import { wroteInSql } from "./condition";
import { json } from "../lib/http";
import { can } from "../lib/permissions";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { plain } from "../notify/text";
import { allowed, mayChangeSettings } from "../routes/settings";
import { refuseSecrets } from "../secrets/guard";

/**
 * Legal holds. The owner starts and ends them, admins see them, an Auditor sees how many are open, and nobody else learns that they are here. What one
 * keeps is in src/hold/condition.ts.
 */
type Scope = "locker" | "all" | "person";
const SCOPES: readonly Scope[] = ["locker", "all", "person"];
/** Every delete looks at each open hold, so there are not many. */
const MAX_OPEN = 20;
const MAX_NAME = 60;
const MAX_REASON = 500;
const END_PATH = /^\/holds\/([A-Za-z0-9-]{1,64})\/end$/;

interface HoldRow {
  id: string; name: string; reason: string; scope: Scope; target_id: string; target_name: string | null; deleting: number;
  started_at: number; started_by: string; started_by_name: string | null; ended_at: number | null; ended_by: string | null; ended_by_name: string | null;
}
const person = (id: string) => `(SELECT u.name FROM users u WHERE u.id = ${id})`;
const holdsSql = (where: string) =>
  `SELECT h.id, h.name, h.reason, h.scope, h.target_id, h.started_at, h.started_by, ${person("h.started_by")} AS started_by_name,
          h.ended_at, h.ended_by, ${person("h.ended_by")} AS ended_by_name,
          CASE h.scope WHEN 'person' THEN ${person("h.target_id")} WHEN 'locker' THEN (SELECT w.name FROM workspaces w WHERE w.id = h.target_id) END AS target_name,
          EXISTS (SELECT 1 FROM workspaces w WHERE h.ended_at IS NULL AND w.kind = 'company' AND w.deleting <> ''
            AND (h.scope = 'all' OR (h.scope = 'locker' AND w.id = h.target_id) OR (h.scope = 'person' AND ${wroteInSql("w.id")}))) AS deleting
     FROM holds h ${where}`;
const shown = (h: HoldRow) => ({
  id: h.id, name: h.name, reason: h.reason, scope: h.scope, target: h.scope === "all" ? null : { id: h.target_id, name: h.target_name },
  /** A locker that this hold covers something in was already being deleted: what is left of it stays now. */
  deleting: h.deleting === 1,
  started_at: h.started_at, started_by: { id: h.started_by, name: h.started_by_name },
  ended_at: h.ended_at, ended_by: h.ended_by ? { id: h.ended_by, name: h.ended_by_name } : null,
});

const bad = (error: string, code: string) => json({ ok: false, error, code }, 400);
const BY_OWNER = `?1 = ${OWNER_ID_SQL}`;
/** The activity log line of a hold, in the batch of its own change. Never the name, the reason or whom it is about: every admin reads this log. */
const record = (env: Env, actorId: string, id: string, event: "hold_started" | "hold_ended") => env.DB.prepare(
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
   SELECT ?3, ?1, '', '', ?4, json_object('hold', h.id, 'scope', h.scope), ?5 FROM holds h WHERE h.id = ?2 AND h.ended_at IS NULL AND ${BY_OWNER}`,
).bind(actorId, id, crypto.randomUUID(), event, Date.now());
const read = async (env: Env, id: string) => shown((await env.DB.prepare(holdsSql("WHERE h.id = ?")).bind(id).first<HoldRow>())!);

export async function handleHoldRoutes(request: Request, url: URL, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/holds" && request.method === "GET") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const change = await mayChangeSettings(request, env, auth);
    if (!change && !can(auth, "run")) {
      return json({ ok: true, can_change: false, open: (await env.DB.prepare(`SELECT COUNT(*) AS n FROM holds WHERE ended_at IS NULL`).first<{ n: number }>())!.n });
    }
    const { results } = await env.DB.prepare(holdsSql("ORDER BY h.ended_at IS NOT NULL, h.started_at DESC LIMIT 200")).all<HoldRow>();
    return json({ ok: true, can_change: change, max: MAX_OPEN, holds: (results ?? []).map(shown) });
  }

  // POST /holds { name, reason, scope: "locker" | "all" | "person", target }
  if (url.pathname === "/holds" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return bad("Invalid JSON", "bad_json");
    const words = (key: string) => plain(typeof body[key] === "string" ? body[key] as string : "").trim();
    const name = words("name"), reason = words("reason");
    if (!name || name.length > MAX_NAME) return bad(`A hold needs a name of at most ${MAX_NAME} characters`, "bad_name");
    if (!reason || reason.length > MAX_REASON) return bad(`A hold needs a reason of at most ${MAX_REASON} characters`, "bad_reason");
    const scope = body.scope as Scope;
    if (!SCOPES.includes(scope)) return bad(`scope must be one of: ${SCOPES.join(", ")}`, "bad_scope");
    const target = scope !== "all" && typeof body.target === "string" ? body.target.trim() : "";
    refuseSecrets(await resolveConfig(env), name, reason);
    const id = crypto.randomUUID();
    const [made] = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by)
         SELECT ?2, ?3, ?4, ?5, ?6, ?7, ?1
          WHERE ${BY_OWNER} AND (SELECT COUNT(*) FROM holds WHERE ended_at IS NULL) < ?8
            AND CASE ?5 WHEN 'all' THEN 1 WHEN 'locker' THEN EXISTS (SELECT 1 FROM workspaces WHERE id = ?6 AND kind = 'company')
                ELSE EXISTS (SELECT 1 FROM users WHERE id = ?6) END
         RETURNING id`,
      ).bind(auth.userId, id, name, reason, scope, target, Date.now(), MAX_OPEN),
      record(env, auth.userId, id, "hold_started"),
    ]);
    if (made.results?.length) return json({ ok: true, hold: await read(env, id) }, 201);
    const open = await env.DB.prepare(`SELECT COUNT(*) AS n FROM holds WHERE ended_at IS NULL`).first<{ n: number }>();
    if ((open?.n ?? 0) >= MAX_OPEN) return json({ ok: false, error: `There can be ${MAX_OPEN} holds at a time. End one first`, code: "too_many" }, 409);
    return bad(scope === "person" ? "There is no such person" : "There is no such shared locker", "bad_target");
  }

  // POST /holds/:id/end. Nothing is deleted by it: the usual cleanup goes on from now.
  const ending = END_PATH.exec(url.pathname);
  if (ending && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const [, ended] = await env.DB.batch([
      record(env, auth.userId, ending[1], "hold_ended"),
      env.DB.prepare(`UPDATE holds SET ended_at = ?3, ended_by = ?1 WHERE id = ?2 AND ended_at IS NULL AND ${BY_OWNER} RETURNING id`).bind(auth.userId, ending[1], Date.now()),
    ]);
    if (!ended.results?.length) return json({ ok: false, error: "There is no such hold, or it has ended already", code: "not_found" }, 404);
    return json({ ok: true, hold: await read(env, ending[1]) });
  }
  return null;
}
