import type { Env } from "../env";
import { MAX_TEAMS_PER_PERSON } from "../constants";
import { firstTeamBecomesDefaultSql, OWNER_ID_SQL } from "../lib/tenancy";

/**
 * What linked directory groups mean for who is in a locker, decided inside the write. While a group is linked to a
 * locker its people are in it; `memberships.by_group` marks whom a group put there, and only they are ever taken out.
 * Run in the same batch as whatever changed, it does nothing when nothing needs doing.
 */

const COMPANY = "JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company'";

/** Whom to look at. ?1 is a JSON list of people, or a group: everybody in it and everybody a group put in its locker. */
const THESE_PEOPLE = "IN (SELECT value FROM json_each(?1))";
const OF_GROUP = `IN (SELECT user_id FROM scim_group_members WHERE group_id = ?1
    UNION SELECT fm.user_id FROM scim_groups fg JOIN memberships fm ON fm.workspace_id = fg.workspace_id AND fm.by_group = 1 WHERE fg.id = ?1)`;

/** Which account and which directory person belong together, as far as anybody can see: the address here, and the userName and externalId there. */
export const matchSql = (u: string, s: string) =>
  `json_array(lower(COALESCE(${u}.email, '')), lower(COALESCE(${s}.user_name, ${u}.email, '')), COALESCE(${s}.external_id, ''))`;
/**
 * This account is the directory's person for certain: the sync made it, or the owner confirmed it and nothing about it has changed since.
 * An account that was here first is matched by an address, and people choose their own.
 */
export const certainSql = (user: string) =>
  `EXISTS (SELECT 1 FROM scim_users c JOIN users cu ON cu.id = c.user_id WHERE c.user_id = ${user} AND c.trust IN ('sync', ${matchSql("cu", "c")}))`;

/**
 * The directory may name this account: not one that was here first and nobody confirmed, or whose confirmation is over. '' says nothing is
 * known, as of every account linked before this was kept: those go on as they were.
 */
export const mayNameSql = (user: string) =>
  `(${certainSql(user)} OR EXISTS (SELECT 1 FROM scim_users c WHERE c.user_id = ${user} AND c.trust = ''))`;

/**
 * For the batch of every write of an address, a userName or an externalId, after it and before the settling: a confirmation that does not
 * fit any more is over. certainSql alone would believe it again as soon as somebody puts the old address back.
 */
export const endConfirmation = (env: Env, userId: string): D1PreparedStatement =>
  env.DB.prepare(`UPDATE scim_users SET trust = 'ended' WHERE user_id = ?1 AND trust NOT IN ('sync', 'here', '', 'ended') AND NOT ${certainSql("?1")}`).bind(userId);

/** Some linked group with this person in it holds them in this locker. */
export const heldByGroupSql = (user: string, team: string) =>
  `(EXISTS (SELECT 1 FROM scim_group_members hm JOIN scim_groups hg ON hg.id = hm.group_id WHERE hm.user_id = ${user} AND hg.workspace_id = ${team}) AND ${certainSql(user)})`;

/**
 * Who comes in, as rows of person, team and group. Only plain members: never the owner, an admin (they would manage the locker, and a group makes
 * nobody an owner), somebody with another role, someone suspended or removed, someone who is there already, or past the limit of lockers per person, and nobody
 * whose account is not certain: `waiting` asks for those instead. `team` is the locker of group `g`, or for a preview the one it might get.
 */
const joiningSql = (who: string, team = "g.workspace_id", waiting = false) =>
  `SELECT person, team, grp FROM (
     SELECT u.id AS person, lw.id AS team, MIN(g.name) AS grp,
            ROW_NUMBER() OVER (PARTITION BY u.id ORDER BY lw.id) + (SELECT COUNT(*) FROM memberships m ${COMPANY} WHERE m.user_id = u.id) AS nth
       FROM users u CROSS JOIN scim_group_members gm ON gm.user_id = u.id CROSS JOIN scim_groups g ON g.id = gm.group_id
       JOIN workspaces lw ON lw.id = ${team} AND lw.kind = 'company' AND lw.deleting = ''
      WHERE u.id ${who} AND u.id <> ${OWNER_ID_SQL} AND u.role = 'member' AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
        AND ${waiting ? "NOT " : ""}${certainSql("u.id")}
        AND NOT EXISTS (SELECT 1 FROM memberships x WHERE x.user_id = u.id AND x.workspace_id = lw.id)
      GROUP BY u.id, lw.id) WHERE nth <= ${MAX_TEAMS_PER_PERSON}`;

/**
 * Somebody else who manages the locker of membership `m` and is not leaving it. teamOwnerSql (src/lib/team-admin.ts) asks this
 * about one person; here several can leave in one statement. Of admins who would all go, the one with the lowest ID counts as staying.
 */
const ANOTHER_MANAGES = `EXISTS (SELECT 1 FROM memberships om JOIN users o ON o.id = om.user_id
   WHERE om.workspace_id = m.workspace_id AND o.id <> m.user_id AND o.suspended = 0 AND (o.removed_at IS NULL OR o.removed_at = 0)
     AND (om.role = 'owner' OR (o.role = 'admin' AND (om.by_group = 0 OR ${heldByGroupSql("o.id", "om.workspace_id")} OR o.id < m.user_id))))`;
/**
 * Whether membership `m` of person `u` ends: a group put them there and none holds them now. An owner of the locker and the
 * install's owner stay. An admin manages every locker they are in, so they go only when another manager stays, and not by a suspension.
 * Nor does somebody with another role go by one: a group brings in only plain members, so nothing would bring them back.
 * A function, as OWNER_ID_SQL may not be there yet while this file loads: the two files import each other in a circle.
 */
const leavesSql = () => `(m.by_group = 1 AND m.role <> 'owner' AND m.user_id <> ${OWNER_ID_SQL}
  AND CASE WHEN u.role = 'admin' THEN u.suspended = 0 AND NOT ${heldByGroupSql("m.user_id", "m.workspace_id")} AND ${ANOTHER_MANAGES}
           ELSE (u.role = 'member' AND u.suspended <> 0) OR NOT ${heldByGroupSql("m.user_id", "m.workspace_id")} END)`;
const MEMBER = "memberships m JOIN users u ON u.id = m.user_id";

/**
 * Brings lockers in line for these people, or for everybody a group is about. `group` alone names the group in the
 * log for someone it no longer has. The last statement is the one that adds people. Eight statements for one person or a thousand.
 */
export function settleStatements(env: Env, { people, group = "" }: { people?: string[]; group?: string }): D1PreparedStatement[] {
  const who = people ? THESE_PEOPLE : OF_GROUP;
  const scope = people ? JSON.stringify(people) : group;
  const leaves = leavesSql();
  const leaving = `FROM ${MEMBER} WHERE m.user_id ${who} AND ${leaves}`;
  const joining = joiningSql(who);
  const stays = `FROM ${MEMBER} ${COMPANY} WHERE m.user_id = users.id AND NOT ${leaves}`;
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(scope, ...more);
  const audit = (event: string, person: string, team: string, name: string, from: string) =>
    `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
     SELECT lower(hex(randomblob(16))), '', ${person}, ${team}, '${event}', json_object('teamId', ${team}, 'via', 'scim', 'group', ${name}), ?2 ${from}`;
  const now = Date.now();
  return [
    // Out, by the rules of removeTeamMember (src/lib/team-admin.ts).
    run(audit("team_member_removed", "m.user_id", "m.workspace_id",
      `COALESCE((SELECT MIN(g.name) FROM scim_group_members gm JOIN scim_groups g ON g.id = gm.group_id WHERE gm.user_id = m.user_id AND g.workspace_id = m.workspace_id),
                (SELECT g.name FROM scim_groups g WHERE g.id = ?3), '')`, leaving), now, group),
    run(`UPDATE users SET default_share = 'personal' WHERE default_share <> 'personal' AND id IN (SELECT m.user_id ${leaving})
           AND (SELECT COUNT(*) ${stays}) = 1 AND NOT EXISTS (SELECT 1 ${stays} AND m.workspace_id = users.default_team)`),
    run(`UPDATE users SET default_team = '' WHERE default_team <> '' AND (id, default_team) IN (SELECT m.user_id, m.workspace_id ${leaving})`),
    run(`DELETE FROM memberships WHERE (user_id, workspace_id) IN (SELECT m.user_id, m.workspace_id ${leaving})`),
    // In, by the rules of addTeamMember. Nobody chose this for them, so on their first locker their saves stay personal.
    run(audit("team_member_added", "person", "team", "grp", `FROM (${joining})`), now),
    run(firstTeamBecomesDefaultSql("users.id", "''", `id IN (SELECT person FROM (${joining}))`)),
    run(`UPDATE users SET default_share = 'personal' WHERE default_share <> 'personal' AND id IN (SELECT person FROM (${joining}))
           AND NOT EXISTS (SELECT 1 FROM memberships m ${COMPANY} WHERE m.user_id = users.id)`),
    run(`INSERT INTO memberships (user_id, workspace_id, created_at, by_group) SELECT person, team, ?2, 1 FROM (${joining})`, now),
  ];
}

/** Who would come in if group ?1 were linked to locker ?2, for the question asked before linking. */
export const joiningIfLinkedSql = (waiting = false) => joiningSql("IN (SELECT user_id FROM scim_group_members WHERE group_id = ?1) AND g.id = ?1", "?2", waiting);
/** Whom a linked group would bring in if the owner confirmed them. */
export const waitingSql = () => joiningSql("IN (SELECT user_id FROM scim_group_members)", undefined, true);
