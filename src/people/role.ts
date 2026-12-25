/**
 * The owner makes a person an admin, an Auditor or a People manager, or ends it. The role is read from the users row with every request,
 * so it counts from the next one on: an admin's in the dashboard, for AI apps and for script keys, the other two only for a person signed
 * in with a passkey or single sign-on (src/lib/identity.ts). A person has one of them. No role puts anybody in a locker or takes them out.
 *
 * Whoever added a member, or reset their sign-in, has seen their token. It must not become an admin's, or that of somebody with another role, so with the role their token
 * stops, and what it opened: AI apps, and notifications on a device, which do not say how they were turned on.
 *
 * Whoever stops being an admin keeps no way back to it: their backup tokens end, and so do the invites they made and nobody
 * used. What they set up for everybody (connected services, a merge, a webhook) is not theirs, and goes on.
 */
import { liveSessionSql } from "../lib/live-session";
import type { Env } from "../env";
import { FAMILY_SQL } from "../family/sql";
import { refusal } from "../license/freeze";
import { noteCompany } from "../license/used-by";
import { json } from "../lib/http";
import { requireIdentity } from "../lib/identity";
import { isOrgRole, type OrgRole } from "../lib/permissions";
import { sessionHash } from "../lib/session";
import { changedRows, generateToken, TeamAdminError, teamOwnerSql } from "../lib/team-admin";
import { isOwnerNow, OWNER_ID_SQL } from "../lib/tenancy";
import { keptForSharingSql } from "../leavers/kept";
import { usedByCompany } from "../leavers/share";
import { revokeTools } from "../oauth/authorize";
import { ssoIssuerNow } from "../oidc/client";
import { hasSignInSql } from "../oidc/flow";
import { auditPerTeam } from "../routes/export-tokens";
import { settleStatements } from "../scim/settle";

type Role = "member" | "admin" | OrgRole;
interface EndedToken { id: string; name: string; teamIds: string }
/** `invites`: open ones for them that ended. `made`: unused ones they had made for others. */
interface Changed { changed: boolean; madeOwner: { id: string; name: string }[]; tokens: EndedToken[]; invites: number; made: number; needsInvite: boolean }
const UNCHANGED: Changed = { changed: false, madeOwner: [], tokens: [], invites: 0, made: 0, needsInvite: false };

const here = "(u.removed_at IS NULL OR u.removed_at = 0)";
const isMarked = `fc.user_id = u.id AND fc.kind = 'child' AND ${FAMILY_SQL}`;
/** The owner is the admin whose account is the oldest (src/lib/tenancy.ts), so nobody may become one before them. */
const beforeOwner = `u.created_at <= (SELECT o.created_at FROM users o WHERE o.id = ${OWNER_ID_SQL})`;

/** Whether ?2, signed in with session ?3, may do this to ?1 now (?4). A role can be ended while somebody is suspended, but not given. Every statement asks it, and the one that changes the role is the last that can still say yes. */
const may = (role: Role) => `EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND ?2 = ${OWNER_ID_SQL} AND u.id <> ?2 AND ${here}
  AND EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ?3 AND s.user_id = ?2 AND ${liveSessionSql("s", "?4")}) AND u.role <> '${role}'
  ${role === "member" ? "" : `AND u.suspended = 0 AND NOT EXISTS (SELECT 1 FROM family_members fc WHERE ${isMarked})`}
  ${role === "admin" ? `AND NOT ${beforeOwner}` : ""} ${isOrgRole(role) ? `AND NOT ${FAMILY_SQL}` : ""})`;

const wasAdmin = "EXISTS (SELECT 1 FROM users a WHERE a.id = ?1 AND a.role = 'admin')";
/** Lockers this person manages only by being an admin, and that nobody else manages. */
const onlyTheirs = `m.user_id = ?1 AND m.role <> 'owner' AND ${wasAdmin} AND NOT ${teamOwnerSql("m.workspace_id", "<> ?1")}`;
const ONLY_THEIRS = `FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company' WHERE ${onlyTheirs}`;

/** In one batch: what they were ends, with what came with it, and what they are now starts from nothing anybody else could hold. */
export async function changeRole(env: Env, actorId: string, session: string, userId: string, role: Role): Promise<Changed> {
  const now = Date.now();
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(userId, actorId, session, now, ...more);
  // Also a family that 0.3.0 only kept in KV, which FAMILY_SQL does not see.
  const inFamily = isOrgRole(role) && !(await usedByCompany(env));
  // So that nothing at all runs for a refusal, the group statements neither.
  if (inFamily || !(await run(`SELECT 1 WHERE ${may(role)}`).first())) return whyNot(env, actorId, userId, role, inFamily);

  const log = "INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)";
  const steps = {
    given: run(`SELECT w.id, w.name ${ONLY_THEIRS} AND ${may(role)} ORDER BY w.name, w.id`),
    ended: run(`${log} SELECT ?5, ?2, ?1, '', CASE u.role WHEN 'admin' THEN 'member_admin_ended' ELSE 'member_role_ended' END,
                  CASE u.role WHEN 'admin' THEN '{}' ELSE json_object('role', u.role) END, ?4 FROM users u WHERE u.id = ?1 AND u.role <> 'member' AND ${may(role)}`, crypto.randomUUID()),
    ...(role !== "member" && { begun: run(`${log} SELECT ?5, ?2, ?1, '', ?6, ?7, ?4 WHERE ${may(role)}`,
      crypto.randomUUID(), ...(role === "admin" ? ["member_made_admin", "{}"] : ["member_role_given", JSON.stringify({ role })])) }),
    owners: run(`${log} SELECT lower(hex(randomblob(16))), ?2, ?1, w.id, 'team_role_set', json_object('teamId', w.id, 'role', 'owner'), ?4 ${ONLY_THEIRS} AND ${may(role)}`),
    owns: run(`UPDATE memberships SET role = 'owner' WHERE user_id = ?1 AND workspace_id IN (SELECT w.id ${ONLY_THEIRS}) AND ${may(role)}`),
    tokens: run(`UPDATE export_tokens SET revoked_at = ?4 WHERE created_by = ?1 AND scopes = '' AND revoked_at IS NULL AND ${wasAdmin} AND ${may(role)} RETURNING id, name, team_ids AS teamIds`),
    // Not a plain member's: a parent may have made one, for a child. One for themselves is counted below, if they start anew.
    made: run(`DELETE FROM sign_in_invites WHERE created_by = ?1 ${role === "member" ? "" : "AND user_id <> ?1"} AND used_at IS NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.role <> 'member') AND ${may(role)} RETURNING user_id`),
    ...(role !== "member" && startsAnew(run, role)),
    // In one statement: a new token by itself ends the confirmation of their address (address_confirmation_person in src/db/init.ts).
    role: role === "member" ? run(`UPDATE users SET role = ?5 WHERE id = ?1 AND ${may(role)}`, role)
      : run(`UPDATE users SET role = ?5, token_hash = ?6 WHERE id = ?1 AND ${may(role)}`, role, (await generateToken()).tokenHash), // nobody's
    unlinked: env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ? AND NOT ${hasSignInSql("?")}`).bind(userId, await ssoIssuerNow(env)),
  };
  const names = Object.keys(steps);
  // A linked directory group brings in plain members only. Now they are one.
  const results = await env.DB.batch<any>([...Object.values(steps), ...(role === "member" ? settleStatements(env, { people: [userId] }) : [])]);
  const of = (name: string) => results[names.indexOf(name)];
  if (!changedRows(of("role"))) return whyNot(env, actorId, userId, role, false);
  return {
    changed: true, madeOwner: of("given").results, tokens: of("tokens").results, made: of("made").results.length,
    invites: of("invites")?.results.length ?? 0, needsInvite: role !== "member" && !!of("unlinked").results.length,
  };
}

/** Whoever added a person, or invited them, may hold something that opens their account. None of it may open more now. */
const startsAnew = (run: (sql: string, ...more: unknown[]) => D1PreparedStatement, role: "admin" | OrgRole) => ({
  // Left from a time when a family used this. It would count again if one does.
  child: run(`DELETE FROM family_members WHERE user_id = ?1 AND kind = 'child' AND ${may(role)}`),
  // For a new admin the owner's own stays. For a role none does: whoever has one signs in already, or is invited anew.
  invites: run(`DELETE FROM sign_in_invites WHERE user_id = ?1 ${role === "admin" ? "AND created_by <> ?2" : ""} AND used_at IS NULL AND ${may(role)} RETURNING user_id`),
  tools: run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'TOKEN_TOOLS_CUTOFF:' || ?1, CAST(?4 AS TEXT), ?2, ?4 WHERE ${may(role)}
           ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
            WHERE CAST(excluded.value AS INTEGER) > CAST(sign_in_state.value AS INTEGER)`),
  push: run(`DELETE FROM push_subscriptions WHERE workspace_id IN
             (SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = ?1) AND ${may(role)}`),
  ...(isOrgRole(role) && { codes: run(`DELETE FROM sessions WHERE user_id = ?1 AND method = 'email' AND ${may(role)}`) }),
});

async function whyNot(env: Env, actorId: string, userId: string, role: Role, inFamily: boolean): Promise<Changed> {
  const u = await env.DB.prepare(
    `SELECT u.role, u.suspended, COALESCE(u.removed_at, 0) <> 0 AS removed, u.id = ${OWNER_ID_SQL} AS owner, ?2 = ${OWNER_ID_SQL} AS mine, ${keptForSharingSql("u.id")} AS waits,
            (SELECT CASE WHEN fc.confirmed_at IS NULL THEN 'asked' ELSE 'child' END FROM family_members fc WHERE ${isMarked}) AS child, ${beforeOwner} AS before
       FROM users u WHERE u.id = ?1`,
  ).bind(userId, actorId).first<{ role: string; suspended: number; removed: number; owner: number; mine: number; waits: number; child: string | null; before: number }>();
  if (!u) throw new TeamAdminError(404, `No member found with ID: ${userId}`);
  if (u.owner) throw new TeamAdminError(409, "The owner is always an admin.", "is_owner");
  if (u.mine) {
    // Before the other two: somebody whose My Locker waits is removed and suspended as well.
    if (u.waits) throw new TeamAdminError(409, "This person was removed, and their My Locker waits for a decision.", "locker_waits");
    if (u.removed) throw new TeamAdminError(409, "This person was removed.", "person_removed");
    if (u.suspended && role !== "member") throw new TeamAdminError(409, "This person is suspended. Restore them first.", "person_suspended");
    if (u.role === role) return UNCHANGED;
    if (inFamily) throw new TeamAdminError(409, "A family has parents and children instead of this role.", "roles_not_in_family");
    if (u.child === "child") throw new TeamAdminError(409, "A child account cannot be an admin or have another role.", "child_account");
    if (u.child) throw new TeamAdminError(409, "This person has been asked to be a child account. Take that back first.", "child_asked");
    if (u.before) throw new TeamAdminError(409, "This account is not newer than the owner's, so as an admin they could become the owner.", "before_owner");
  }
  throw new TeamAdminError(409, "Something changed meanwhile. Reload the page and try again.", "changed");
}

/** POST /team/members/role { id, role }. Anybody but the owner gets the answer an unknown path gets. */
export async function handlePeopleRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/team/members/role" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    if (!(await isOwnerNow(env, auth.userId))) return new Response("Not found", { status: 404 });
    // Not with AUTH_TOKEN either: an AI app or a script can hold it.
    if (auth.auth.via !== "session") throw new TeamAdminError(403, "Sign in with a passkey, Google or single sign-on first.", "sign_in_first");
    let body: { id?: unknown; role?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    const role = body?.role;
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    if (role !== "admin" && role !== "member" && !isOrgRole(role)) return json({ ok: false, error: 'role must be "member", "admin", "auditor" or "people"' }, 400);
    // mayBegin() in two halves: the change has its own refusals, and a family is one of them.
    const wait = isOrgRole(role) && await refusal(request, env, ctx);
    if (wait) return wait;
    const { changed, madeOwner, tokens, invites, made, needsInvite } = await changeRole(env, auth.userId, (await sessionHash(request, env)) ?? "", id, role);
    // Not needed for the license: with somebody in this role it is a company.
    if (changed && isOrgRole(role)) await noteCompany(env, auth);
    for (const t of tokens) auditPerTeam(env, ctx, auth.userId, "export_token_revoked", { ...t, teamIds: JSON.parse(t.teamIds) });
    // Housekeeping: they are refused already.
    if (changed && role !== "member") ctx.waitUntil(revokeTools(env, id, "token"));
    return json({ ok: true, id, role, changed, made_owner: madeOwner, backup_tokens_ended: tokens.length, invites_ended: role === "member" ? made : invites, made_invites_ended: made, needs_invite: needsInvite });
  }
  return null;
}
