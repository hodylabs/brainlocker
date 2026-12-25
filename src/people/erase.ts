/**
 * An admin erases the name and email address of somebody who was removed. A removal keeps both, so that the activity log says who
 * it is about; after this the log, and every other place that looks a name up by ID, says "Removed person 3". It cannot be undone.
 *
 * Erased: the users row, the names of their My Locker while that is being deleted or was shared, the label of a sign-in and the name
 * of a passkey in the log, and notices on their way or sent in the last 30 days. The number of the account, what was done when, and
 * their notes in shared lockers stay, with whatever name somebody typed in a note, a locker, a key or a hold.
 * What left before stays where it went: a SIEM, a mail, a chat, a saved copy (docs/reference.md).
 */
import type { Env } from "../env";
import { KEPT_UNDONE, keptMessage, keptNoteSql, keptPersonSql, keptSkillSql } from "../hold/condition";
import { keptForSharingSql } from "../leavers/kept";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { json } from "../lib/http";
import { activeAdminSql, changedRows, TeamAdminError } from "../lib/team-admin";
import { allowed } from "../routes/settings";

/** A row of sign_in_state with their number. The number is counted, not made from the ID, so it says nothing about the person. */
const ERASED = "ERASED:";
const isErased = (user: string) => `EXISTS (SELECT 1 FROM sign_in_state er WHERE er.name = '${ERASED}' || ${user})`;
const isRemoved = "u.removed_at <> 0";
const leaver = (id: string) => `${id} IN (SELECT id FROM users WHERE removed_at <> 0)`;

/**
 * A hold covers what this person wrote, or them: who wrote it is part of what is kept. The first line is for an install without
 * a hold, which reads nothing else.
 */
const heldSql = (user: string) =>
  // Lists that do not depend on the row, so that each table is read once for everybody asked about: none has an index on who wrote.
  // scope-exempt: only whether a hold covers something they wrote; nothing of it is returned
  // validity: any: a hold is on every note, whatever its dates
  `(EXISTS (SELECT 1 FROM holds WHERE ended_at IS NULL) AND (
     EXISTS (SELECT 1 FROM holds ha WHERE ha.ended_at IS NULL AND ha.scope = 'all')
     OR ${keptPersonSql(user)}
     OR ${user} IN (SELECT wn.actor_id FROM entries wn WHERE ${leaver("wn.actor_id")} AND ${keptNoteSql("wn.id")})
     OR ${user} IN (SELECT wt.actor_id FROM entries_trash wt WHERE ${leaver("wt.actor_id")} AND ${keptNoteSql("wt.id")})
     OR ${user} IN (SELECT wv.actor_id FROM entry_versions wv WHERE ${leaver("wv.actor_id")} AND ${keptNoteSql("wv.entry_id")})
     OR ${user} IN (SELECT ws.author_id FROM skill_versions ws JOIN skills wk ON wk.id = ws.skill_id WHERE ${leaver("ws.author_id")} AND ${keptSkillSql("wk")})))`;
/** Why not now, as the code of the refusal, or ''. */
const stopsSql = `CASE WHEN ${keptForSharingSql("u.id")} THEN 'locker_waits' WHEN ${heldSql("u.id")} THEN 'on_hold' ELSE '' END`;

/** For the People screen: how many there are to look at. */
export const namedRemoved = async (env: Env): Promise<number> =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM users u WHERE ${isRemoved} AND NOT ${isErased("u.id")}`).first<{ n: number }>())?.n ?? 0;

/** Those who were removed and still have a name here. `sync`: a company directory is connected, which adds whoever is still in it as somebody new. */
async function removedPeople(env: Env) {
  const [people, sync] = await env.DB.batch<Record<string, unknown>>([
    // shortcut: 200, those who can be erased first and then the newest; pages when somebody has more to look through at once.
    env.DB.prepare(`SELECT u.id, u.name, u.email, ABS(u.removed_at) AS removed_at, ${stopsSql} AS stops FROM users u
      WHERE ${isRemoved} AND NOT ${isErased("u.id")} ORDER BY stops <> '', ABS(u.removed_at) DESC, u.id LIMIT 200`),
    env.DB.prepare(`SELECT 1 FROM scim_token LIMIT 1`),
  ]);
  return { people: people.results, sync: sync.results.length > 0 };
}

/** Returns the name they have now. Every rule is in the first write, and nothing else runs without it. */
export async function erasePerson(env: Env, actorId: string, userId: string): Promise<string> {
  const erased = `EXISTS (SELECT 1 FROM sign_in_state er WHERE er.name = '${ERASED}' || ?1)`;
  const name = `(SELECT 'Removed person ' || er.value FROM sign_in_state er WHERE er.name = '${ERASED}' || ?1)`;
  const run = (sql: string) => env.DB.prepare(sql).bind(userId);
  /** A notice whose `field` names them. */
  const notice = (field: string, theirs: string) =>
    run(`UPDATE notification_outbox SET payload = json_set(payload, '$.${field}', ${name}) WHERE json_valid(payload) AND json_extract(payload, '$.${field}') <> '' AND ${theirs} AND ${erased}`);
  const [done] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at)
       SELECT '${ERASED}' || u.id, CAST((SELECT COALESCE(MAX(CAST(n.value AS INTEGER)), 0) + 1 FROM sign_in_state n WHERE n.name >= '${ERASED}' AND n.name < 'ERASED;') AS TEXT), ?2, ?3
         FROM users u WHERE u.id = ?1 AND ${isRemoved} AND ${activeAdminSql("?2")} AND NOT ${isErased("u.id")} AND ${stopsSql} = ''`,
    ).bind(userId, actorId, Date.now()),
    adminEventStatement(env, { actorId, targetUserId: userId, event: "member_erased" }, IF_CHANGED),
    notice("personName", `json_extract(payload, '$.id') IN (SELECT id FROM admin_events WHERE target_user_id = ?1)`),
    notice("childName", `json_extract(payload, '$.childId') = ?1`),
    // This one has no ID of a person, so it also takes names that nobody has any more: theirs from before they were renamed can be one.
    // Somebody else is then called this in a notice, which is no loss.
    notice("requesterName", `(json_extract(payload, '$.requesterName') = (SELECT name FROM users WHERE id = ?1)
        OR NOT EXISTS (SELECT 1 FROM users o WHERE o.name = json_extract(payload, '$.requesterName')))`),
    // That an address of theirs was told of a change: before 0.7.0 the address itself was in it (src/email-codes/notice.ts).
    run(`DELETE FROM notification_outbox WHERE dedupe_key >= 'email_test:address:' || ?1 || ':' AND dedupe_key < 'email_test:address:' || ?1 || ';' AND ${erased}`),
    // A code by email that was asked for holds the address until the night clears it away.
    run(`DELETE FROM sign_in_attempts WHERE json_valid(payload) AND json_extract(payload, '$.user') = ?1 AND ${erased}`),
    // hold: not asked: the first write of this batch asks, and without it this changes nothing
    run(`UPDATE admin_events SET payload = json_remove(payload, '$.label') WHERE target_user_id = ?1 AND event IN ('sign_in_linked', 'sign_in_unlinked') AND json_valid(payload) AND ${erased}`),
    // hold: not asked: as above
    run(`UPDATE admin_events SET payload = json_remove(payload, '$.name') WHERE target_user_id = ?1 AND event IN ('passkey_added', 'passkey_removed') AND json_valid(payload) AND ${erased}`),
    run(`UPDATE workspaces SET name = '' WHERE kind = 'personal' AND id IN (SELECT workspace_id FROM memberships WHERE user_id = ?1 UNION SELECT from_id FROM locker_moves WHERE leaver = ?1) AND ${erased}`),
    run(`UPDATE locker_moves SET from_name = ${name} WHERE leaver = ?1 AND ${erased}`),
    // The removal deletes these two now. One by an older version did not.
    run(`DELETE FROM scim_users WHERE user_id = ?1 AND ${erased}`),
    run(`DELETE FROM user_identities WHERE user_id = ?1 AND ${erased}`),
    run(`UPDATE users SET name = ${name}, email = NULL, email_confirmed = '', email_confirmed_at = 0 WHERE id = ?1 AND ${erased}`),
  ]);
  const now = await env.DB.prepare(
    `SELECT u.name, COALESCE(u.removed_at, 0) <> 0 AS removed, ${isErased("u.id")} AS erased, ${stopsSql} AS stops FROM users u WHERE u.id = ?1`,
  ).bind(userId).first<{ name: string; removed: number; erased: number; stops: string }>();
  if (!now) throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
  if (changedRows(done)) return now.name;
  if (!now.removed) throw new TeamAdminError(409, "This person was not removed. Only a removed person's name can be erased.", "not_removed");
  if (now.erased) throw new TeamAdminError(409, "This was done already.", "erased");
  if (now.stops === "locker_waits") throw new TeamAdminError(409, "Their My Locker waits for a decision. Decide about it first.", "locker_waits");
  if (now.stops) throw new TeamAdminError(409, keptMessage(KEPT_UNDONE.name), "on_hold");
  throw new TeamAdminError(403, "Forbidden");
}

/** The same people who may remove somebody (src/routes/admin.ts). Nobody else learns that this is here. */
export async function handleEraseRoutes(request: Request, url: URL, env: Env): Promise<Response | null> {
  if (url.pathname === "/team/members/removed" && request.method === "GET") {
    const auth = await allowed(request, env);
    return auth instanceof Response ? auth : json({ ok: true, ...(await removedPeople(env)) });
  }
  if (url.pathname === "/team/members/erase" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    let body: { id?: unknown } | null;
    try { body = await request.json(); } catch { body = null; }
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    try {
      return json({ ok: true, name: await erasePerson(env, auth.userId, id) });
    } catch (e) {
      if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
      throw e;
    }
  }
  return null;
}
