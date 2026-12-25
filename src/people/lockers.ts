/**
 * The owner sees which shared lockers there are, and can go into one they are not in. There is no way in that the people there
 * do not see: this, the ordinary route for adding somebody, a merge (src/moves/merge.ts) and a deletion that moves the notes
 * into a locker they are in (src/teams/delete.ts) all write owner_joined_locker, in the batch that lets them in. That event is
 * the line in the locker (src/lib/owner-visits.ts), and a notice goes out with it.
 *
 * They come in as a plain member. An admin counts as an owner of every locker they are in (teamOwnerSql), so they can do more.
 */
import { liveSessionSql } from "../lib/live-session";
import { MAX_TEAMS_PER_PERSON } from "../constants";
import type { Env } from "../env";
import { isChildSql } from "../family/sql";
import { json } from "../lib/http";
import { requireIdentity, type Identity } from "../lib/identity";
import { closedMessage, ROOT_TEAM_SQL, teamClosedSql } from "../lib/lockers";
import { onVisitSql } from "../lib/owner-visits";
import { TEAM_DELETE_BUSY_MESSAGE } from "../lib/scope";
import { sessionHash } from "../lib/session";
import { activeAdminSql, changedRows, removeTeamMember, TeamAdminError } from "../lib/team-admin";
import { firstTeamBecomesDefaultSql, isOwnerNow, OWNER_ID_SQL, type TenantRoots } from "../lib/tenancy";
import { dashboardLink, safeLink } from "../notify/link";
import { sendSoon } from "../notify/outbox";
import { claimed, wereInSql } from "../teams/claim";

/**
 * The notice for visit event `id`, if that was written, and for those awayVisits() wrote with it; `awayOnly` leaves out the first.
 * It goes to who is in the locker, or was when it was merged away, as they are at this point of the batch. It names no team as
 * its own (teamId), so it still goes out when the locker is merged, deleted or closed right after.
 */
export const visitNotice = async (env: Env, id: string, awayOnly = false): Promise<D1PreparedStatement> => env.DB.prepare(
  `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at)
   SELECT lower(hex(randomblob(16))), 'owner_visit:' || a.id, 'fanout',
          json_object('userIds', json((SELECT json_group_array(id) FROM (
            SELECT m.user_id AS id FROM memberships m WHERE m.workspace_id = a.workspace_id
            UNION SELECT json_extract(p.value, '$.id') FROM locker_moves m, json_each(m.detail, '$.people') p
             WHERE m.id = json_extract(a.payload, '$.move') AND m.from_id = a.workspace_id
               AND NOT EXISTS (SELECT 1 FROM memberships b WHERE b.workspace_id = m.to_id AND b.user_id = json_extract(p.value, '$.id'))
            UNION SELECT u.id FROM users u WHERE a.event = 'owner_got_notes' AND u.id IN ${wereInSql("w")}) WHERE id <> a.target_user_id))),
          json_object('type', 'owner_visit', 'id', a.id, 'teamId', '', 'teamName', w.name, 'personName', COALESCE(o.name, ''), 'left', json(CASE a.event WHEN 'owner_left_locker' THEN 'true' ELSE 'false' END),
            'merged', COALESCE(json_extract(a.payload, '$.merged'), ''), 'away', json(CASE WHEN json_extract(a.payload, '$.away') = 1 THEN 'true' ELSE 'false' END),
            'some', json(CASE a.event WHEN 'owner_got_notes' THEN 'true' ELSE 'false' END), 'at', a.created_at, 'url', ?2),
          'pending', ?3, ?3
     FROM admin_events a JOIN workspaces w ON w.id = a.workspace_id LEFT JOIN users o ON o.id = a.target_user_id
    WHERE a.id ${awayOnly ? ">" : ">="} ?1 AND a.id < ?1 || ';'
   ON CONFLICT(dedupe_key) DO NOTHING`,
).bind(id, safeLink(await dashboardLink(env)), Date.now());

/**
 * The owner got into a locker by event `id`: so they can read what was merged into it and can still go back, too. Each of those
 * lockers they were not in gets a line of its own, for when it is there again (reopen() in src/moves/drain.ts writes its end).
 * `move`: only that merge.
 */
export const awayVisits = (env: Env, id: string, move = ""): D1PreparedStatement => env.DB.prepare(
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
   SELECT a.id || ':' || m.id, a.actor_id, a.target_user_id, m.from_id, a.event, json_object('teamId', m.from_id, 'via', 'merge', 'move', m.id, 'away', 1), a.created_at
     FROM admin_events a JOIN locker_moves m ON m.to_id = a.workspace_id AND m.leaver = '' AND m.state IN ('moving', 'moved', 'undoing') AND ?2 IN ('', m.id)
     JOIN workspaces w ON w.id = m.from_id AND w.kind = 'company' AND w.deleting <> ''
    WHERE a.id = ?1 AND NOT ${onVisitSql("a.target_user_id", "m.from_id")}
      AND NOT EXISTS (SELECT 1 FROM json_each(m.detail, '$.people') p WHERE json_extract(p.value, '$.id') = a.target_user_id)`,
).bind(id, move);

/** Not with AUTH_TOKEN either: an AI app or a script can hold it. */
export function assertSignedIn(auth: Identity): void {
  if (auth.auth.via !== "session") throw new TeamAdminError(403, "Sign in with a passkey, Google or single sign-on first.", "sign_in_first");
}

interface LockerRow { id: string; name: string; root: number; people: number; owners: string; mine: number; closed: number; deleting: number; merge: number }

/** Who is in charge and how many are in it. Nothing about what is in it, not even how much. */
async function allLockers(env: Env, owner: string) {
  const { results } = await env.DB.prepare(
    `SELECT w.id, w.name, w.id = ${ROOT_TEAM_SQL} AS root, ${teamClosedSql("w.id")} AS closed, w.deleting <> '' AS deleting,
            COALESCE(${claimed("w.deleting", "as")}, '') IN ('merge', 'undo') AS merge, COUNT(u.id) AS people, COALESCE(MAX(u.id = ?1), 0) AS mine,
            json_group_array(u.name) FILTER (WHERE u.id IS NOT NULL AND (u.role = 'admin' OR m.role = 'owner')) AS owners
       FROM workspaces w LEFT JOIN memberships m ON m.workspace_id = w.id
       LEFT JOIN users u ON u.id = m.user_id AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
      WHERE w.kind = 'company' AND ?1 = ${OWNER_ID_SQL}
      GROUP BY w.id ORDER BY root DESC, w.name COLLATE NOCASE, w.id`,
  ).bind(owner).all<LockerRow>();
  return (results ?? []).map((w) => ({
    id: w.id, name: w.name, root: w.root === 1, people: w.people, owners: (JSON.parse(w.owners) as (string | null)[]).map((n) => n ?? "").sort((a, b) => a.localeCompare(b)),
    mine: w.mine === 1, closed: w.closed === 1, busy: w.merge ? "merging" : w.deleting ? "deleting" : "",
  }));
}

/** False when they are in it already. Every rule is in the statements, so nothing that changes meanwhile lets anybody in. */
export async function ownerJoins(env: Env, owner: string, session: string, team: string): Promise<boolean> {
  const id = crypto.randomUUID();
  const now = Date.now();
  const allowed = `?1 = ${OWNER_ID_SQL} AND ${activeAdminSql("?1")}
    AND EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ?3 AND s.user_id = ?1 AND ${liveSessionSql("s", "?4")})
    AND EXISTS (SELECT 1 FROM workspaces t WHERE t.id = ?2 AND t.kind = 'company' AND t.deleting = '' AND NOT ${teamClosedSql("t.id")})
    AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ?1 AND workspace_id = ?2)
    AND (SELECT COUNT(*) FROM memberships c JOIN workspaces cw ON cw.id = c.workspace_id AND cw.kind = 'company' WHERE c.user_id = ?1) < ${MAX_TEAMS_PER_PERSON}`;
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(owner, team, session, now, ...more);
  const results = await env.DB.batch([
    run(firstTeamBecomesDefaultSql("?1", "?2", allowed)),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?5, ?1, ?1, ?2, 'owner_joined_locker', json_object('teamId', ?2), ?4 WHERE ${allowed}`, id),
    awayVisits(env, id),
    await visitNotice(env, id),
    run(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?1, ?2, ?4 WHERE ${allowed}`),
  ]);
  if (changedRows(results[results.length - 1])) return true;

  const w = await env.DB.prepare(
    `SELECT w.name, w.kind, w.deleting <> '' AS busy, ${teamClosedSql("w.id")} AS closed, ?1 = ${OWNER_ID_SQL} AS owner,
            EXISTS (SELECT 1 FROM memberships WHERE user_id = ?1 AND workspace_id = w.id) AS mine,
            EXISTS (SELECT 1 FROM memberships c WHERE c.workspace_id = w.id AND ${isChildSql("c.user_id")}) AS child,
            (SELECT COUNT(*) FROM memberships c JOIN workspaces cw ON cw.id = c.workspace_id AND cw.kind = 'company' WHERE c.user_id = ?1) >= ${MAX_TEAMS_PER_PERSON} AS full
       FROM workspaces w WHERE w.id = ?2`,
  ).bind(owner, team).first<{ name: string; kind: string; busy: number; closed: number; owner: number; mine: number; child: number; full: number }>();
  if (w && !w.owner) throw new TeamAdminError(409, "Something changed meanwhile. Reload the page and try again.", "changed");
  if (!w) throw new TeamAdminError(404, "There is no such shared locker", "not_found");
  if (w.kind !== "company" && w.child) throw new TeamAdminError(409, "This is the My Locker of a child. What parents can open is in Family Controls.", "child_locker");
  if (w.kind !== "company") throw new TeamAdminError(409, "This is a My Locker. Nobody can join one.", "personal_locker");
  if (w.mine) return false;
  if (w.busy) throw new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
  if (w.closed) throw new TeamAdminError(409, closedMessage(w.name), "locker_closed");
  if (w.full) throw new TeamAdminError(409, `A person can be in at most ${MAX_TEAMS_PER_PERSON} shared lockers. Leave one first.`, "too_many_lockers");
  throw new TeamAdminError(409, "Something changed meanwhile. Reload the page and try again.", "changed");
}

/** For both routes that do it. The caller has checked that this is the owner. */
export async function joinAsOwner(request: Request, env: Env, ctx: ExecutionContext, auth: Identity, team: string): Promise<boolean> {
  assertSignedIn(auth);
  const joined = await ownerJoins(env, auth.userId, (await sessionHash(request, env)) ?? "", team);
  if (joined) sendSoon(env, ctx);
  return joined;
}

/** Somebody leaves a locker or is taken out of it. The end of an owner's visit is told as its beginning was. */
export async function removeFromLocker(env: Env, ctx: ExecutionContext, team: string, actor: string, person: string, roots: TenantRoots): Promise<void> {
  const id = crypto.randomUUID();
  const { visit } = await removeTeamMember(env, team, actor, person, roots, { id, notice: [await visitNotice(env, id)] });
  if (visit) sendSoon(env, ctx);
}

/** The owner in the dashboard, or the refusal. Anybody else gets the answer an unknown path gets. */
async function ownerOnly(request: Request, env: Env): Promise<Response | Identity> {
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  if (!(await isOwnerNow(env, auth.userId))) return new Response("Not found", { status: 404 });
  assertSignedIn(auth);
  return auth;
}

/** GET /team/lockers/all and POST /team/lockers/join { id }. */
export async function handleAllLockersRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/team/lockers/all" && request.method === "GET") {
    const auth = await ownerOnly(request, env);
    return auth instanceof Response ? auth : json({ ok: true, lockers: await allLockers(env, auth.userId) });
  }
  if (url.pathname === "/team/lockers/join" && request.method === "POST") {
    const auth = await ownerOnly(request, env);
    if (auth instanceof Response) return auth;
    let body: { id?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    return json({ ok: true, joined: await joinAsOwner(request, env, ctx, auth, id) });
  }
  return null;
}
