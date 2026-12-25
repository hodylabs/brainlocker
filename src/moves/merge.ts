import type { Env } from "../env";
import { MERGE_UNDO_DAYS } from "../constants";
import { keptInLockerSql, keptLockerSql, keptMessage, KEPT_UNDONE } from "../hold/condition";
import { INTEGRATION_PROVIDERS, loadIntegration } from "../integrations";
import { narrowMirrorTeam } from "../integrations/framework";
import type { Identity } from "../lib/identity";
import { closedMessage, teamClosedSql } from "../lib/lockers";
import { MERGED_INTO_MESSAGE, TEAM_DELETE_BUSY_MESSAGE } from "../lib/scope";
import { changedRows, leavingTurnsPersonalSql, TeamAdminError, teamOwnerSql } from "../lib/team-admin";
import { ensureTenantBootstrap, isOwnerNow, OWNER_ID_SQL } from "../lib/tenancy";
import { assertSignedIn, awayVisits, visitNotice } from "../people/lockers";
import { DAY_MS, oldNoteSql } from "../retention/run";
import { LEAVERS_ON_SQL } from "../leavers/kept";
import { claimed, OURS } from "../teams/claim";
import { NOT_FOUND } from "../teams/delete";
import { backupOfSql, inBackupSql, moveRequestsSql, peopleBack, remembered, rememberedRows, skillRenames, twinsSql, whatReturns } from "./drain";

/**
 * Merging a shared locker into another. The claim takes everybody out of the one, brings them into the other and writes down
 * what an undo needs (locker_moves), in one batch; drainTeamDeletion (src/teams/delete.ts) then moves the notes in steps. The
 * empty locker stays, closed, for MERGE_UNDO_DAYS, and is then deleted like any other.
 */

const ROOT_MESSAGE = "The locker everyone shares cannot be merged into another. Another one can be merged into it.";
const SAME_MESSAGE = "Choose two different lockers.";
export const CHANGED_MESSAGE = "Something about these lockers changed since you looked. Look again at what happens.";
/** Says nothing about a backup: they are not to learn that there is one. */
const ADMIN_MERGES_MESSAGE = "An admin has to merge these two lockers.";
const NOT_DONE_MESSAGE = "The notes are still moving. Wait until that is done.";
const TOO_LATE_MESSAGE = "This merge can no longer be undone.";
const LEAVERS_OFF_MESSAGE = "This is switched off, so notes that went back would be deleted. Switch it on first.";
const UNKNOWN_MERGE = "There is no such merge";

/** SQL: this person is the install's owner now. A function, because OWNER_ID_SQL may not be there yet while this file loads. */
export const installOwner = (who: string) => `${who} = ${OWNER_ID_SQL}`;
/** Whoever owns both lockers, or the install's owner. */
const mayMerge = (who: string, from: string, to: string) => `(${installOwner(who)} OR (${teamOwnerSql(from, `= ${who}`)} AND ${teamOwnerSql(to, `= ${who}`)}))`;
/** Who claimed a locker is no longer in it, and is still told that it is busy, not that there is none. */
const ownsOrClaimed = (w: string, who: string) => `(${teamOwnerSql(`${w}.id`, `= ${who}`)} OR ${claimed(`${w}.deleting`, "by")} IS ${who})`;
export const membersOf = (team: string) => `(SELECT json_group_array(user_id) FROM (SELECT user_id FROM memberships WHERE workspace_id = ${team} ORDER BY user_id))`;
const targetedSql = (team: string) => `EXISTS (SELECT 1 FROM workspaces t WHERE ${claimed("t.deleting", "target")} = ${team})`;

interface Pair { retention_days: number; from_name: string; to_name: string; from_people: string; to_people: string }

/** The two lockers, if this person may merge them and nothing stands against it; or the reason. The claim's own write checks it all again. */
async function pairOf(env: Env, who: string, from: string, to: string): Promise<Pair> {
  const roots = await ensureTenantBootstrap(env);
  const row = await env.DB.prepare(
    `SELECT a.name AS from_name, b.name AS to_name, ${membersOf("?1")} AS from_people, ${membersOf("?2")} AS to_people,
            ${mayMerge("?3", "?1", "?2")} OR (${ownsOrClaimed("a", "?3")} AND ${ownsOrClaimed("b", "?3")}) AS may, a.deleting <> '' OR b.deleting <> '' OR ${targetedSql("?1")} AS busy, ${keptInLockerSql("a.id")} AS kept, b.retention_days,
            EXISTS (SELECT 1 FROM workspaces t WHERE ${claimed("t.deleting", "target")} = ?1 AND ${claimed("t.deleting", "rest")} = 1) AS merged_into,
            ${teamClosedSql("a.id")} AS from_closed, ${teamClosedSql("b.id")} AS to_closed
       FROM workspaces a JOIN workspaces b ON b.id = ?2 AND b.kind = 'company' WHERE a.id = ?1 AND a.kind = 'company'`,
  ).bind(from, to, who).first<Pair & { may: number; busy: number; merged_into: number; kept: number; from_closed: number; to_closed: number }>();
  if (!row?.may) throw new TeamAdminError(404, NOT_FOUND);
  if (from === to) throw new TeamAdminError(400, SAME_MESSAGE, "same_locker");
  if (from === roots.companyWorkspaceId) throw new TeamAdminError(400, ROOT_MESSAGE, "root_locker");
  if (row.merged_into) throw new TeamAdminError(409, MERGED_INTO_MESSAGE, "merge_open");
  if (row.busy) throw new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
  if (row.kept) throw new TeamAdminError(409, keptMessage(KEPT_UNDONE.locker), "on_hold");
  if (row.from_closed || row.to_closed) throw new TeamAdminError(409, closedMessage(row.from_closed ? row.from_name : row.to_name), "locker_closed");
  return row;
}

/** What the person who merges has looked at: who is in the two lockers, and what becomes of the scheduled backup if they were told. */
export async function seenOf(p: Pick<Pair, "from_people" | "to_people">, backup: string | null = null): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${p.from_people}\n${p.to_people}${backup ? `\n${backup}` : ""}`));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Projects of ?1, each with the one of ?2 it becomes one with: the same short name, or else the same name. NULL when it comes along as it is. */
const projectsSql = (from: string, to: string) =>
  `FROM (SELECT a.id, a.name, a.aliases, COALESCE((SELECT b.id FROM projects b WHERE b.workspace_id = ${to} AND b.id = a.id),
                                             (SELECT MIN(b.id) FROM projects b WHERE b.workspace_id = ${to} AND lower(b.name) = lower(a.name))) AS into_id
      FROM projects a WHERE a.workspace_id = ${from})`;
const namesTeam = (team: string) => `EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(export_tokens.team_ids) THEN export_tokens.team_ids ELSE '[]' END) WHERE value = ${team})`;

/** SQL: without the merged locker something is left in the scheduled backup. The preview and the claim both ask this. */
const BACKUP_GOES_ON_SQL = "(my_locker = 1 OR json_array_length(team_ids) > 1)";
/** SQL: what becomes of the notes of `from` in the scheduled backup. No row: they are not in it. */
const backupGoesSql = (from: string, to: string) =>
  `SELECT CASE WHEN ${inBackupSql(to)} THEN 'moves' WHEN ${BACKUP_GOES_ON_SQL} THEN 'stops' ELSE 'ends' END AS goes FROM backup_storage WHERE ${inBackupSql(from)}`;
const seesBackup = (identity: Identity) => identity.role === "admin";
/** What an admin is told about the backup. Null for anybody else, who is refused when the notes would leave it. */
async function backupGoes(env: Env, identity: Identity, from: string, to: string) {
  const goes = (await env.DB.prepare(backupGoesSql("?1", "?2")).bind(from, to).first<{ goes: "moves" | "stops" | "ends" }>())?.goes ?? null;
  if (seesBackup(identity)) return goes;
  if (goes && goes !== "moves") throw new TeamAdminError(409, ADMIN_MERGES_MESSAGE, "admin_merges");
  return null;
}
export const oldNotes = async (env: Env, team: string, days: number) => (await env.DB.prepare(
  // scope-exempt: locker merge: a count in a locker the person merging manages, no content
  // validity: any: every note in the locker moves, whatever its dates
  `SELECT COUNT(*) AS n FROM entries e WHERE e.workspace_id = ? AND ${oldNoteSql(Date.now() - days * DAY_MS, Date.now())}`,
).bind(team).first<{ n: number }>())!.n;

/** People of locker `a` who are not in `b`. */
export const readersSql = (a: string, b: string) =>
  `SELECT u.id, u.name, m.role = 'owner' OR u.role = 'admin' AS manages, m.by_group, ${installOwner("u.id")} AS install_owner FROM memberships m JOIN users u ON u.id = m.user_id
    WHERE m.workspace_id = ${a} AND NOT EXISTS (SELECT 1 FROM memberships x WHERE x.user_id = m.user_id AND x.workspace_id = ${b}) ORDER BY u.name, u.id`;
export const reader = (r: Reader) => ({ id: r.id, name: r.name, manages: r.manages === 1, install_owner: r.install_owner === 1 });

/** What a merge would do. Writes nothing. */
export async function previewMerge(env: Env, identity: Identity, from: string, to: string) {
  const pair = await pairOf(env, identity.userId, from, to);
  const [counts, old, backup, ofFrom, ofTo, projects, groups, keys, renames, ...records] = await Promise.all([
    env.DB.prepare(
      // scope-exempt: locker merge: counts of a locker the person merging manages, no content
      // validity: any: every note in the locker moves, whatever its dates
      `SELECT (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1) AS notes, (SELECT COUNT(*) FROM (${twinsSql("?1", "?2")})) AS doubled,
              (SELECT COUNT(*) FROM entries_trash WHERE workspace_id = ?1) AS trash, (SELECT COUNT(*) FROM skills WHERE workspace_id = ?1) AS skills,
              (SELECT COUNT(*) FROM team_webhooks WHERE team_id = ?1) AS webhooks, (SELECT COUNT(*) FROM share_requests WHERE team_id = ?1 AND status = 'pending') AS requests,
              ${installOwner("?3")} OR EXISTS (SELECT 1 FROM memberships WHERE workspace_id IN (?1, ?2) AND user_id = ${OWNER_ID_SQL}) AS owner_there`,
    ).bind(from, to, identity.userId).first<{ notes: number; doubled: number; trash: number; skills: number; webhooks: number; requests: number; owner_there: number }>(),
    // As if they were not to start their time again: moving a note is an event on it, so none of them goes before the time is over once more.
    pair.retention_days ? oldNotes(env, from, pair.retention_days) : 0,
    backupGoes(env, identity, from, to),
    env.DB.prepare(readersSql("?2", "?1")).bind(from, to).all<Reader>(),
    env.DB.prepare(readersSql("?1", "?2")).bind(from, to).all<Reader>(),
    env.DB.prepare(`SELECT p.name, (SELECT b.name FROM projects b WHERE b.workspace_id = ?2 AND b.id = p.into_id) AS into_name ${projectsSql("?1", "?2")} p ORDER BY p.name`)
      .bind(from, to).all<{ name: string; into_name: string | null }>(),
    env.DB.prepare(`SELECT name FROM scim_groups WHERE workspace_id = ? ORDER BY name`).bind(from).all<{ name: string }>(),
    env.DB.prepare(
      `SELECT export_tokens.name, u.name AS person, export_tokens.scopes <> '' AS script FROM export_tokens LEFT JOIN users u ON u.id = export_tokens.created_by
        WHERE export_tokens.revoked_at IS NULL AND ${namesTeam("?1")} ORDER BY export_tokens.name`,
    ).bind(from).all<{ name: string; person: string | null; script: number }>(),
    skillRenames(env, from, to),
    ...Object.values(INTEGRATION_PROVIDERS).map((p) => loadIntegration(env, p.id)),
  ]);
  const all = projects.results ?? [];
  return {
    ok: true, from: { id: from, name: pair.from_name }, to: { id: to, name: pair.to_name }, seen: await seenOf(pair, backup), undo_days: MERGE_UNDO_DAYS,
    notes: counts!.notes, doubled: counts!.doubled, trash: counts!.trash, skills: counts!.skills, skills_renamed: renames.map((r) => ({ from: r.from, to: r.to })),
    projects: all.length, projects_joined: all.filter((p) => p.into_name !== null).map((p) => ({ name: p.name, into: p.into_name })),
    will_read_from: (ofFrom.results ?? []).map(reader), will_join: (ofTo.results ?? []).map((r) => ({ ...reader(r), by_group: r.by_group === 1 })),
    // An app saves as the install's owner, who has to be in the locker.
    apps: Object.values(INTEGRATION_PROVIDERS).filter((_, i) => narrowMirrorTeam(records[i]?.config) === from).map((p) => ({ name: p.name, stops: !counts!.owner_there })),
    keys_ended: (keys.results ?? []).map((k) => ({ name: k.name, person: k.person ?? "", kind: k.script ? "script" : "backup" })),
    groups: (groups.results ?? []).map((g) => g.name), webhooks: counts!.webhooks, requests: counts!.requests,
    retention: pair.retention_days ? { days: pair.retention_days, old } : null, backup,
  };
}
export interface Reader { id: string; name: string; manages: number; by_group: number; install_owner: number }

/** Claims the locker for a merge, or throws the TeamAdminError that says why not. `leave`: people of it who are not to come into the other one. */
export async function claimMerge(env: Env, identity: Identity, input: { from: string; to: string; leave: string[]; seen: string }): Promise<string> {
  const { from, to } = input;
  const pair = await pairOf(env, identity.userId, from, to);
  const backup = await backupGoes(env, identity, from, to);
  if (input.seen !== await seenOf(pair, backup)) throw new TeamAdminError(409, CHANGED_MESSAGE, "changed");
  const roots = await ensureTenantBootstrap(env);
  const id = crypto.randomUUID();
  const now = Date.now();
  const me = identity.userId;
  // The owner can merge lockers they are not in. If that lets them read what they could not, everybody there is told, as when they join:
  // who was in the other locker when they come along into it, or who was in this one, also who is left out, when they are in the other already.
  // The claim compares both lists again.
  const [inFrom, inOther] = [pair.from_people, pair.to_people].map((people) => (JSON.parse(people) as string[]).includes(me));
  const owner = await isOwnerNow(env, me);
  const visits = inFrom !== inOther && !(inFrom && input.leave.includes(me)) && owner;
  // Also when they are in neither: a note with a key in it and no writer here comes to them (ownerGotNotes in src/teams/delete.ts).
  if (visits || (owner && !inFrom)) assertSignedIn(identity);
  const visit = crypto.randomUUID();
  const list = (sql: string) => `json((SELECT json_group_array(${sql}))`;
  /** ?1 the locker, ?2 the claim, ?3 the other locker. */
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(from, id, to, ...more);
  const inTo = (who: string) => `EXISTS (SELECT 1 FROM memberships b WHERE b.user_id = ${who} AND b.workspace_id = ?3)`;
  const staysOut = `EXISTS (SELECT 1 FROM json_each(?7) l WHERE l.value = m.user_id)`;

  const [, claim] = await env.DB.batch([
    // Every rule again inside the write, since the reads above can be stale by now.
    run(
      `INSERT INTO locker_moves (id, from_id, to_id, from_name, to_name, moved_by, moved_at, until, detail)
       SELECT ?2, a.id, b.id, a.name, b.name, ?4, ?5, ?6, json_object(
           'people', ${list(`json_object('id', m.user_id, 'role', m.role, 'at', m.created_at, 'group', m.by_group, 'off', u.suspended <> 0, 'home', u.default_team = ?1)) FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?1`)},
           'joined', ${list(`m.user_id) FROM memberships m WHERE m.workspace_id = ?1 AND NOT ${inTo("m.user_id")} AND NOT ${staysOut}`)},
           'backup', (SELECT 1 FROM backup_storage WHERE ${inBackupSql("?1")}),
           'groups', ${list(`g.id) FROM scim_groups g WHERE g.workspace_id = ?1`)},
           'skills', ${list(`s.id) FROM skills s WHERE s.workspace_id = ?1`)},
           'projects', ${list(`p.id) ${projectsSql("?1", "?3")} p WHERE p.into_id IS NULL`)},
           'aliases', ${list(`json_object('id', n.id, 'alias', n.alias)) FROM (
               SELECT p.into_id AS id, 'project:' || p.id AS alias ${projectsSql("?1", "?3")} p WHERE p.into_id <> p.id
               UNION SELECT p.into_id, j.value ${projectsSql("?1", "?3")} p, json_each(CASE WHEN json_valid(p.aliases) THEN p.aliases ELSE '[]' END) j WHERE p.into_id IS NOT NULL) n
             WHERE NOT EXISTS (SELECT 1 FROM projects b, json_each(CASE WHEN json_valid(b.aliases) THEN b.aliases ELSE '[]' END) h WHERE b.workspace_id = ?3 AND b.id = n.id AND h.value = n.alias)`)},
           'requests', ${list(`r.id) FROM share_requests r WHERE r.team_id = ?1 AND r.status = 'pending' AND (${inTo("r.requester_id")}
               OR EXISTS (SELECT 1 FROM memberships m WHERE m.workspace_id = ?1 AND m.user_id = r.requester_id AND NOT ${staysOut}))`)})
         FROM workspaces a JOIN workspaces b ON b.id = ?3
        WHERE a.id = ?1 AND a.id <> b.id AND a.id <> ?8 AND a.kind = 'company' AND b.kind = 'company' AND a.deleting = '' AND b.deleting = '' AND NOT ${targetedSql("?1")} AND NOT ${keptInLockerSql("?1")}
          AND NOT ${teamClosedSql("a.id")} AND NOT ${teamClosedSql("b.id")} AND ${mayMerge("?4", "?1", "?3")}
          AND ${membersOf("?1")} = ?9 AND ${membersOf("?3")} = ?10 AND CASE WHEN ?11 THEN (${backupGoesSql("?1", "?3")}) IS ?12 ELSE COALESCE((${backupGoesSql("?1", "?3")}), 'moves') = 'moves' END`,
      identity.userId, now, now + MERGE_UNDO_DAYS * DAY_MS, JSON.stringify(input.leave), roots.companyWorkspaceId, pair.from_people, pair.to_people, seesBackup(identity) ? 1 : 0, backup,
    ),
    run(
      `UPDATE workspaces SET deleting = (SELECT json_object('to', 'team', 'as', 'merge', 'target', ?3, 'by', m.moved_by, 'at', m.moved_at, 'nonce', ?2, 'until', m.until) FROM locker_moves m WHERE m.id = ?2)
        WHERE id = ?1 AND deleting = '' AND EXISTS (SELECT 1 FROM locker_moves m WHERE m.id = ?2)`,
    ),
    run(`INSERT INTO locker_move_twins (move_id, entry_id, kept_id) SELECT ?2, d, k FROM (${twinsSql("?1", "?3")}) WHERE ${OURS}`),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), ?4, j.value, ?3, 'team_member_added', json_object('teamId', ?3, 'via', 'merge'), ?5 ${rememberedRows("joined")} j WHERE j.value <> ?6 AND ${OURS}`, me, now, visits ? me : ""),
    ...(visits ? [
      run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
           SELECT ?4, ?5, ?5, ?3, 'owner_joined_locker', json_patch(json_object('teamId', ?3, 'via', 'merge', 'merged', ?6), json_object('move', ?8)), ?7 WHERE ${OURS}`, visit, me, pair.from_name, now, inOther ? id : null),
      awayVisits(env, visit, inOther ? id : ""),
      await visitNotice(env, visit, inOther),
    ] : []),
    // Always room: they leave one locker for the other.
    run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, role, created_at) SELECT j.value, ?3, 'member', ?4 ${rememberedRows("joined")} j WHERE ${OURS}`, now),
    // The merged locker leaves the scheduled backup. The other one is in it only if somebody chose it: else its notes would go to a bucket nobody meant for them.
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?4, ?5, '', ?1, 'backup_locker_left', json_object('name', ?6, 'into', ?3, 'intoName', ?7, 'ends', NOT ${BACKUP_GOES_ON_SQL}), ?8 FROM backup_storage WHERE ${inBackupSql("?1")} AND NOT ${inBackupSql("?3")} AND ${OURS}`,
      crypto.randomUUID(), me, pair.from_name, pair.to_name, now),
    // The only one stays, so that the backup stops and says so by itself (src/backup/run.ts), and is never one of nothing.
    run(`${backupOfSql(`SELECT value FROM json_each(team_ids) WHERE value <> ?1`)} WHERE ${inBackupSql("?1")} AND ${BACKUP_GOES_ON_SQL} AND ${OURS}`, now),
    // Who is in the other one now saves there from here on. For the rest, as when they are taken off a team.
    run(`UPDATE users SET default_share = 'personal'
          WHERE id IN (SELECT user_id FROM memberships WHERE workspace_id = ?1) AND NOT ${inTo("users.id")} AND ${leavingTurnsPersonalSql("users.id", "?1")} AND ${OURS}`),
    run(`UPDATE users SET default_team = CASE WHEN ${inTo("users.id")} THEN ?3 ELSE '' END WHERE default_team = ?1 AND ${OURS}`),
    run(`${moveRequestsSql("?1", "?3", remembered("requests"))} AND ${OURS}`),
    run(`UPDATE share_requests SET content = '', tag_changes = NULL, base_hash = '', decided_at = ?4, status = 'closed' WHERE team_id = ?1 AND status = 'pending' AND ${OURS}`, now),
    env.DB.prepare(`DELETE FROM memberships WHERE workspace_id = ?1 AND ${OURS}`).bind(from, id),
    run(`INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at)
         SELECT id, ?3, name, description, aliases, status, created_at, updated_at FROM projects WHERE workspace_id = ?1 AND id IN ${remembered("projects")} AND ${OURS}`),
    run(`UPDATE projects SET aliases = (SELECT json_group_array(value) FROM (SELECT value FROM json_each(CASE WHEN json_valid(projects.aliases) THEN projects.aliases ELSE '[]' END)
             UNION ALL SELECT json_extract(j.value, '$.alias') ${rememberedRows("aliases")} j WHERE json_extract(j.value, '$.id') = projects.id))
          WHERE workspace_id = ?3 AND id IN (SELECT json_extract(j.value, '$.id') ${rememberedRows("aliases")} j) AND ${OURS}`),
    // Ended, not pointed at the other locker: whoever holds the key would read more than they were given.
    env.DB.prepare(`UPDATE export_tokens SET revoked_at = ?3 WHERE revoked_at IS NULL AND ${namesTeam("?1")} AND ${OURS}`).bind(from, id, now),
    env.DB.prepare(`DELETE FROM notification_outbox WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.teamId') END = ?1 AND ${OURS}`).bind(from, id),
    env.DB.prepare(`UPDATE locker_moves SET detail = json_set(detail, '$.doubled', (SELECT COUNT(*) FROM locker_move_twins WHERE move_id = ?2)) WHERE id = ?2 AND ${OURS}`).bind(from, id),
    env.DB.prepare(
      // scope-exempt: locker merge: a count for the audit row, no content
      // validity: any: every note in the locker moves, whatever its dates
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, m.moved_by, '', ?1, 'locker_merged', json_object('name', m.from_name, 'into', m.to_id, 'intoName', m.to_name,
                'notes', (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1), 'joined', json_array_length(m.detail, '$.joined')), m.moved_at
         FROM locker_moves m WHERE m.id = ?2 AND ${OURS}`,
    ).bind(from, id, crypto.randomUUID()),
  ]);
  if (changedRows(claim)) return id;
  // Something changed between the reads and the write: these two say what, or else it was the people or what an admin was told of the backup.
  await pairOf(env, identity.userId, from, to);
  await backupGoes(env, identity, from, to);
  throw new TeamAdminError(409, CHANGED_MESSAGE, "changed");
}

export interface MoveRow {
  id: string; from_id: string; to_id: string; from_name: string; to_name: string; moved_by: string; moved_at: number; until: number;
  state: "moving" | "moved" | "undoing" | "undone" | "final"; detail: string;
  /** The person, when it was the My Locker of somebody who was removed (src/leavers/). */
  leaver: string;
}

/** The merges this person made in a locker they still own, or all for the install's owner, newest first. With `leavers` those of removed people's My Lockers instead. */
export async function listMerges(env: Env, identity: Identity, id = "", leavers = false): Promise<MoveRow[]> {
  await ensureTenantBootstrap(env);
  const { results } = await env.DB.prepare(
    `SELECT m.*, EXISTS (SELECT 1 FROM workspaces a WHERE a.id = m.from_id) AS there FROM locker_moves m WHERE (?2 = '' OR m.id = ?2) AND m.state <> 'kept' AND (m.leaver <> '') = ?3 AND (${installOwner("?1")} OR (m.moved_by = ?1 AND ${teamOwnerSql("m.to_id", "= ?1")})) ORDER BY m.moved_at DESC LIMIT 50`,
  ).bind(identity.userId, id, leavers ? 1 : 0).all<MoveRow & { there: number }>();
  // An install that went back to 0.3.x for a while: that deletes a locker while it is merged, and its merge is over.
  return (results ?? []).map(({ there, ...m }) => there || m.state === "undone" ? m : { ...m, state: "final" });
}
export async function mergeOf(env: Env, identity: Identity, id: string, leavers = false): Promise<MoveRow> {
  const row = id ? (await listMerges(env, identity, id, leavers))[0] : undefined;
  if (!row) throw new TeamAdminError(404, UNKNOWN_MERGE);
  return row;
}

/** What the screens get about a merge. */
export function shownMerge(row: MoveRow) {
  const d = JSON.parse(row.detail) as { moved?: number; stayed?: number; doubled?: number; with_authors?: number; renamed?: Record<string, { from: string; to: string }>; result?: Record<string, number> };
  if (row.leaver) {
    const { back = 0, gone = 0, moved_on = 0 } = d.result ?? {};
    return {
      id: row.id, person: { id: row.leaver, name: row.from_name }, to: { id: row.to_id, name: row.to_name }, at: row.moved_at, until: row.until, state: row.state,
      can_undo: row.state === "moved" && row.until > Date.now(),
      ...(row.state === "moved" ? { moved: d.moved ?? 0, stayed: d.stayed ?? 0 } : {}), ...(row.state === "undone" ? { back, gone, moved_on } : {}),
    };
  }
  return {
    id: row.id, from: { id: row.from_id, name: row.from_name }, to: { id: row.to_id, name: row.to_name }, at: row.moved_at, until: row.until, state: row.state,
    can_undo: row.state === "moved" && row.until > Date.now(),
    ...(row.state === "moved" ? { moved: d.moved ?? 0, doubled: d.doubled ?? 0, with_authors: d.with_authors ?? 0, skills_renamed: Object.values(d.renamed ?? {}) } : {}),
    ...(row.state === "undone" ? d.result : {}),
  };
}

function assertOpen(row: MoveRow): void {
  if (row.state === "moving" || row.state === "undoing") throw new TeamAdminError(409, NOT_DONE_MESSAGE, "team_busy");
  if (row.state !== "moved" || row.until <= Date.now()) throw new TeamAdminError(409, TOO_LATE_MESSAGE, "too_late");
}

/** An undo would take the notes out of the other locker, so it waits for a legal hold on either of the two. The answer says until when. */
async function assertNotKept(env: Env, row: MoveRow): Promise<void> {
  const kept = row.leaver ? env.DB.prepare(`SELECT 1 WHERE ${keptInLockerSql("?1")}`).bind(row.to_id)
    : env.DB.prepare(`SELECT 1 WHERE ${keptLockerSql("?1")} OR ${keptLockerSql("?2")}`).bind(row.from_id, row.to_id);
  if (!(await kept.first())) return;
  throw new TeamAdminError(409, keptMessage(`The merge stays as it is. It can be undone until ${new Date(row.until).toISOString().slice(0, 10)}, if that has ended by then.`), "on_hold");
}

/** Where they would go back to is deleted at night while that is switched off. */
async function assertKeeps(env: Env, row: MoveRow): Promise<void> {
  if (row.leaver && !(await env.DB.prepare(`SELECT 1 WHERE ${LEAVERS_ON_SQL}`).first())) throw new TeamAdminError(409, LEAVERS_OFF_MESSAGE, "leavers_off");
}

/** What undoing it would put back, and what it cannot. */
export async function previewUndo(env: Env, row: MoveRow) {
  assertOpen(row);
  await assertNotKept(env, row);
  await assertKeeps(env, row);
  if (row.leaver) {
    const { back, gone, moved_on } = await whatReturns(env, row.from_id, row.to_id, row.moved_by, row.moved_at);
    return { ok: true, ...shownMerge(row), back, gone, moved_on };
  }
  const { people, joined } = JSON.parse(row.detail) as { people: unknown[]; joined: unknown[] };
  const back = (await env.DB.prepare(`SELECT COUNT(*) AS n ${peopleBack("?1", `c.workspace_id = ?2 AND c.user_id IN ${remembered("joined", "?1")}`)}`).bind(row.id, row.to_id).first<{ n: number }>())!.n;
  return { ok: true, ...shownMerge(row), ...await whatReturns(env, row.from_id, row.to_id, row.moved_by, row.moved_at), people_back: back, people_not_back: people.length - back, people_joined: joined.length };
}

/** Turns the resting claim round. The drain then takes the notes back and opens the locker again. */
export async function claimUndo(env: Env, identity: Identity, row: MoveRow): Promise<void> {
  assertOpen(row);
  await assertNotKept(env, row);
  await assertKeeps(env, row);
  const nonce = crypto.randomUUID();
  const now = Date.now();
  const returns = await whatReturns(env, row.from_id, row.to_id, row.moved_by, row.moved_at);
  const free = row.leaver ? `${LEAVERS_ON_SQL} AND NOT ${keptInLockerSql("?3")}` : `NOT ${keptLockerSql("?1")} AND NOT ${keptLockerSql("?3")} AND NOT ${teamClosedSql("?1")}`;
  const [claim] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE workspaces SET deleting = json_object('to', 'team', 'as', 'undo', 'target', ?3, 'by', ?4, 'at', ?5, 'nonce', ?2, 'move', ?6, 'movedBy', ?7, 'movedAt', ?8, 'left', ?9${row.leaver ? ", 'leaver', 1, 'along', 1" : ""})
        WHERE id = ?1 AND ${claimed("deleting", "nonce")} = ?6 AND ${claimed("deleting", "rest")} = 1 AND ${claimed("deleting", "until")} > ?5
          AND EXISTS (SELECT 1 FROM workspaces b WHERE b.id = ?3 AND b.deleting = '' AND NOT ${teamClosedSql("b.id")}) AND ${free}
          AND (${installOwner("?4")} OR (?4 = ?7 AND ${teamOwnerSql("?3", "= ?4")}))`,
    ).bind(row.from_id, nonce, row.to_id, identity.userId, now, row.id, row.moved_by, row.moved_at, returns.back),
    env.DB.prepare(`UPDATE locker_moves SET state = 'undoing', detail = json_set(detail, '$.result', json(?4)) WHERE id = ?3 AND ${OURS}`)
      .bind(row.from_id, nonce, row.id, JSON.stringify(returns)),
    env.DB.prepare(`${moveRequestsSql("?4", "?1", remembered("requests", "?3"))} AND ${OURS}`).bind(row.from_id, nonce, row.id, row.to_id),
  ]);
  if (changedRows(claim)) return;
  await assertNotKept(env, row);
  const closed = await env.DB.prepare(`SELECT name FROM workspaces w WHERE w.id IN (?1, ?2) AND w.kind = 'company' AND ${teamClosedSql("w.id")} LIMIT 1`)
    .bind(row.from_id, row.to_id).first<{ name: string }>();
  if (closed) throw new TeamAdminError(409, closedMessage(closed.name), "locker_closed");
  await assertKeeps(env, row);
  assertOpen(await mergeOf(env, identity, row.id, !!row.leaver));
  throw new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
}

/** Ends the time in which it can be undone. The drain then deletes the empty locker. */
export async function makeFinal(env: Env, row: MoveRow): Promise<void> {
  assertOpen(row);
  const now = Date.now();
  const [claim] = await env.DB.batch([
    env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.until', ?3) WHERE id = ?1 AND ${claimed("deleting", "nonce")} = ?2 AND ${claimed("deleting", "rest")} = 1${row.leaver ? "" : ` AND NOT ${keptInLockerSql("?1")}`}`)
      .bind(row.from_id, row.id, now),
    env.DB.prepare(`UPDATE locker_moves SET until = ?3 WHERE id = ?2 AND ${OURS}`).bind(row.from_id, row.id, now),
  ]);
  if (changedRows(claim)) return;
  if (!row.leaver && await env.DB.prepare(`SELECT 1 WHERE ${keptInLockerSql("?1")}`).bind(row.from_id).first()) throw new TeamAdminError(409, keptMessage(KEPT_UNDONE.locker), "on_hold");
  throw new TeamAdminError(409, NOT_DONE_MESSAGE, "team_busy");
}

/** Whether the drain still has work for this merge: its claim, or its undo's, holds the locker. */
export const heldBy = async (env: Env, row: MoveRow): Promise<boolean> => !!(await env.DB.prepare(
  `SELECT 1 FROM workspaces WHERE id = ?1 AND (${claimed("deleting", "nonce")} = ?2 OR ${claimed("deleting", "move")} = ?2)`,
).bind(row.from_id, row.id).first());
