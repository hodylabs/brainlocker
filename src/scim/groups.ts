import { resolveConfig } from "../config";
import type { Env } from "../env";
import { closedMessage, teamClosedSql } from "../lib/lockers";
import { activeAdminSql, changedRows, TeamAdminError, teamOwnerSql } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { findSecret } from "../secrets/guard";
import { ScimError, type GroupChange, type GroupFilter } from "./request";
import { certainSql, heldByGroupSql, joiningIfLinkedSql, matchSql, settleStatements, waitingSql } from "./settle";

/**
 * Directory groups. The provider keeps their names and who is in them; that alone does nothing. The owner links one
 * to a locker that exists, and from then on src/scim/settle.ts keeps the locker in line. A sync never makes or deletes
 * a locker, never makes anybody an owner or admin, and never puts the install's owner anywhere.
 */
export interface Group { id: string; name: string; externalId: string | null; syncedAt: number; members?: { id: string; name: string }[] }

const COLUMNS = "g.id, g.name, g.external_id AS externalId, g.synced_at AS syncedAt";
const WHERE: Record<GroupFilter["by"], string> = { id: "g.id = ?1", displayName: "lower(g.name) = lower(?1)", externalId: "g.external_id = ?1" };
const missing = (id: string) => new ScimError(404, `No group with id ${id}`);

/** A page with the people in them is shorter: a group can have thousands. */
const PAGE_WITH_MEMBERS = 10;

/** Without the people in them, unless the provider asks: a page of big groups would be too much, and nobody who asks for one group gets less. */
export async function findGroups(env: Env, filter: GroupFilter | null, start: number, count: number, withMembers = false): Promise<{ total: number; groups: Group[] }> {
  if (withMembers) count = Math.min(count, PAGE_WITH_MEMBERS);
  const where = filter ? `WHERE ${WHERE[filter.by]}` : "";
  const args = filter ? [filter.value] : [];
  const [total, page] = await env.DB.batch<Group & { n: number }>([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM scim_groups g ${where}`).bind(...args),
    env.DB.prepare(`SELECT ${COLUMNS} FROM scim_groups g ${where} ORDER BY g.id LIMIT ?${args.length + 1} OFFSET ?${args.length + 2}`).bind(...args, count, start - 1),
  ]);
  if (withMembers && page.results.length) await addTheirMembers(env, page.results);
  return { total: total.results[0].n, groups: page.results };
}

async function addTheirMembers(env: Env, groups: Group[]): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT gm.group_id AS "group", u.id, u.name FROM scim_group_members gm JOIN users u ON u.id = gm.user_id
      WHERE gm.group_id IN (SELECT value FROM json_each(?)) AND u.id <> ${OWNER_ID_SQL} ORDER BY u.id`,
  ).bind(JSON.stringify(groups.map((g) => g.id))).all<{ group: string; id: string; name: string }>();
  for (const g of groups) g.members = results.filter((m) => m.group === g.id).map(({ id, name }) => ({ id, name }));
}

export async function getGroup(env: Env, id: string, withMembers: boolean): Promise<Group> {
  const group = await env.DB.prepare(`SELECT ${COLUMNS} FROM scim_groups g WHERE g.id = ?`).bind(id).first<Group>();
  if (!group) throw missing(id);
  if (withMembers) await addTheirMembers(env, [group]);
  return group;
}

/** Puts people in a group: those the sync can see. An ID nobody has is left out, because an error would stop the provider's whole sync. */
const addMembers = (env: Env, group: string, people: string[]) => env.DB.prepare(
  `INSERT OR IGNORE INTO scim_group_members (group_id, user_id)
   SELECT g.id, u.id FROM scim_groups g JOIN users u ON u.id IN (SELECT value FROM json_each(?2)) LEFT JOIN scim_users s ON s.user_id = u.id
    WHERE g.id = ?1 AND u.id <> ${OWNER_ID_SQL} AND (u.removed_at IS NULL OR u.removed_at = 0) AND s.deleted_at IS NULL`,
).bind(group, JSON.stringify(people));

async function assertName(env: Env, change: GroupChange): Promise<void> {
  if (findSecret(await resolveConfig(env), change.name, change.externalId ?? undefined)) {
    throw new ScimError(400, "One of these values looks like a password or key, so it was not saved", "invalidValue");
  }
}

/** Runs a batch that writes a group's name, which no other group may have, whatever its case. */
async function write(env: Env, statements: D1PreparedStatement[]): Promise<D1Result<unknown>[]> {
  try { return await env.DB.batch(statements); } catch (e) {
    if (!/UNIQUE constraint failed/i.test(String((e as { message?: string })?.message ?? e))) throw e;
    throw new ScimError(409, "There is a group with that name already", "uniqueness");
  }
}

export async function createGroup(env: Env, change: GroupChange): Promise<Group> {
  await assertName(env, change);
  const id = `grp-${crypto.randomUUID()}`;
  await write(env, [
    env.DB.prepare(`INSERT INTO scim_groups (id, external_id, name, synced_at) VALUES (?, ?, ?, ?)`).bind(id, change.externalId ?? null, change.name, Date.now()),
    ...(change.members?.on.length ? [addMembers(env, id, change.members.on)] : []),
  ]);
  return getGroup(env, id, true);
}

/** The group's name and people, and in the same batch what that means for the locker it is linked to. */
export async function changeGroup(env: Env, id: string, change: GroupChange): Promise<void> {
  await assertName(env, change);
  const { members } = change;
  const [found] = await write(env, [
    env.DB.prepare(`UPDATE scim_groups SET name = COALESCE(?2, name), external_id = CASE WHEN ?3 = 1 THEN ?4 ELSE external_id END, synced_at = ?5 WHERE id = ?1`)
      .bind(id, change.name ?? null, change.externalId === undefined ? 0 : 1, change.externalId ?? null, Date.now()),
    ...(members ? [
      env.DB.prepare(`DELETE FROM scim_group_members WHERE group_id = ?1 AND user_id ${members.all ? "NOT IN" : "IN"} (SELECT value FROM json_each(?2))`)
        .bind(id, JSON.stringify(members.all ? members.on : members.off)),
      addMembers(env, id, members.on),
      // shortcut: a whole new list looks at everybody in the group each time, some 50,000 rows read for 1,000 people. Compare the lists first if that costs too much.
      ...settleStatements(env, members.all ? { group: id } : { group: id, people: [...members.on, ...members.off] }),
    ] : []),
  ]);
  if (!changedRows(found)) throw missing(id);
}

/** A group's link as a row in the activity log, while `where` holds. */
const linkEvent = (env: Env, event: "group_linked" | "group_unlinked", actor: string, team: string, where: string, ...args: unknown[]) => env.DB.prepare(
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
   SELECT lower(hex(randomblob(16))), ?1, '', ${team}, '${event}', json_object('teamId', ${team}, 'group', g.name${actor ? "" : ", 'via', 'scim'"}), ?2
     FROM scim_groups g WHERE ${where}`,
).bind(actor, Date.now(), ...args);

export async function deleteGroup(env: Env, id: string): Promise<void> {
  const done = await env.DB.batch([
    linkEvent(env, "group_unlinked", "", "g.workspace_id", "g.id = ?3 AND g.workspace_id <> ''", id),
    env.DB.prepare(`DELETE FROM scim_group_members WHERE group_id = ?`).bind(id),
    ...settleStatements(env, { group: id }), // the link is still there: it says which locker
    env.DB.prepare(`DELETE FROM scim_groups WHERE id = ?`).bind(id),
  ]);
  if (!changedRows(done[done.length - 1])) throw missing(id);
}

// ── The owner's side ──

/** The admins, and whoever has another role, in a group who are not in the locker: a group never brings one in, so the owner adds them by hand. A JSON list of { id, name }. */
const adminsLeftOutSql = (group: string, team: string) =>
  `(SELECT json_group_array(json_object('id', id, 'name', name)) FROM (
      SELECT a.id, a.name FROM scim_group_members am JOIN users a ON a.id = am.user_id
       WHERE am.group_id = ${group} AND a.role <> 'member' AND a.suspended = 0 AND a.id <> ${OWNER_ID_SQL}
         AND NOT EXISTS (SELECT 1 FROM memberships x WHERE x.user_id = a.id AND x.workspace_id = ${team}) ORDER BY lower(a.name), a.id))`;

/** `admins`: those in the group whom the owner has to add by hand. Empty while there is no link, or when the locker is not named. */
export interface GroupLink { id: string; name: string; role: string; people: number; placed: number; syncedAt: number; locker: { id: string; name: string | null } | null; admins: { id: string; name: string }[] }

/** Every group and its link. `visible`: the lockers this person may know by name. */
export async function groupLinks(env: Env, visible: string[] | "all", id?: string): Promise<GroupLink[]> {
  const { results } = await env.DB.prepare(
    `SELECT g.id, g.name, g.role, g.synced_at AS syncedAt, w.id AS lockerId, w.name AS lockerName,
            (SELECT COUNT(*) FROM scim_group_members gm WHERE gm.group_id = g.id) AS people,
            (SELECT COUNT(*) FROM scim_group_members gm JOIN memberships m ON m.user_id = gm.user_id AND m.workspace_id = g.workspace_id AND m.by_group = 1
              WHERE gm.group_id = g.id) AS placed,
            CASE WHEN w.id IS NULL THEN '[]' ELSE ${adminsLeftOutSql("g.id", "w.id")} END AS admins
       FROM scim_groups g LEFT JOIN workspaces w ON w.id = g.workspace_id ${id === undefined ? "" : "WHERE g.id = ?"} ORDER BY lower(g.name)`,
  ).bind(...(id === undefined ? [] : [id])).all<Omit<GroupLink, "locker" | "admins"> & { lockerId: string | null; lockerName: string; admins: string }>();
  return results.map(({ lockerId, lockerName, admins, ...group }) => {
    const seen = lockerId !== null && (visible === "all" || visible.includes(lockerId));
    return { ...group, locker: lockerId === null ? null : { id: lockerId, name: seen ? lockerName : null }, admins: seen ? JSON.parse(admins) : [] };
  });
}

async function groupLink(env: Env, id: string): Promise<GroupLink> {
  const [group] = await groupLinks(env, "all", id);
  if (!group) throw new TeamAdminError(404, "No group found with that ID");
  return group;
}

/**
 * Linking adds people, so it asks what adding one asks: the owner, in charge of that locker. Closed or being deleted, a locker
 * cannot be linked. One that closes later keeps its link: a sync still adds people to it, and they see nothing there until it opens.
 */
const mayLinkSql = () => `EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ?3 AND w.kind = 'company' AND w.deleting = '' AND NOT ${teamClosedSql("w.id")})
  AND ?4 = ${OWNER_ID_SQL} AND ${teamOwnerSql("?3", "= ?4")} AND EXISTS (SELECT 1 FROM scim_token WHERE created_by = ?4)`;

async function lockerToLink(env: Env, ownerId: string, team: string): Promise<{ id: string; name: string }> {
  const row = await env.DB.prepare(
    `SELECT w.id, w.name, ${teamClosedSql("w.id")} AS closed, EXISTS (SELECT 1 FROM scim_token WHERE created_by = ?2) AS syncOn
       FROM workspaces w WHERE w.id = ?1 AND w.kind = 'company' AND w.deleting = '' AND ${teamOwnerSql("?1", "= ?2")}`,
  ).bind(team, ownerId).first<{ id: string; name: string; closed: number; syncOn: number }>();
  if (!row) throw new TeamAdminError(404, "No locker of yours found with that ID");
  if (row.closed) throw new TeamAdminError(409, closedMessage(row.name), "locker_closed");
  if (!row.syncOn) throw new TeamAdminError(409, "Account sync is off. Turn it on first", "sync_off");
  return { id: row.id, name: row.name };
}

/**
 * Somebody a group does not bring in before the owner confirms them. `since`: their account was here "before" the directory, nobody can
 * tell ("unknown"), or it is not what was confirmed any more ("changed"). `setBy`: who gave them this address, null when that is not
 * known. `seen` stands for what is shown here: a confirmation counts for that alone.
 */
export interface Waiting {
  id: string; name: string; address: string | null; directoryName: string | null; groups: string[]; since: "before" | "unknown" | "changed"; seen: string;
  setBy: { who: "self" | "directory" | "admin"; name: string | null; at: number } | null;
}

async function waitingAmong(env: Env, joining: string, ...args: string[]): Promise<Waiting[]> {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.name, u.email AS address, s.user_name AS directoryName, json_group_array(DISTINCT j.grp) AS groups, ${matchSql("u", "s")} AS seen,
            CASE WHEN s.user_id IS NULL OR s.trust = 'here' THEN 'before' WHEN s.trust = '' THEN 'unknown' ELSE 'changed' END AS since
       FROM (${joining}) j JOIN users u ON u.id = j.person LEFT JOIN scim_users s ON s.user_id = u.id GROUP BY u.id ORDER BY lower(u.name), u.id`,
  ).bind(...args).all<Omit<Waiting, "groups" | "setBy"> & { groups: string }>();
  if (!results.length) return [];
  // The payloads say only whether an address was set, never which. Older versions did not say it: after such a change nobody can tell.
  const { results: sets } = await env.DB.prepare(
    `SELECT e.target_user_id AS id, e.actor_id AS actor, a.name, e.created_at AS at,
            json_type(e.payload, '$.email') IS NULL AND e.event = 'member_profile_updated' AS unsure FROM admin_events e LEFT JOIN users a ON a.id = e.actor_id
      WHERE e.event IN ('member_profile_updated', 'member_created') AND e.target_user_id IN (SELECT value FROM json_each(?))
        AND COALESCE(json_extract(e.payload, '$.email'), json_extract(e.payload, '$.hasEmail'), 1) = 1 ORDER BY e.created_at, e.rowid`,
  ).bind(JSON.stringify(results.map((p) => p.id))).all<{ id: string; actor: string; name: string | null; at: number; unsure: number }>();
  const last = new Map(sets.map((e) => [e.id, e]));
  return results.map((p) => {
    const e = last.get(p.id);
    return { ...p, groups: JSON.parse(p.groups) as string[], setBy: e && !e.unsure ? { who: !e.actor ? "directory" : e.actor === p.id ? "self" : "admin", name: e.actor ? e.name : null, at: e.at } : null };
  });
}

export const waitingPeople = (env: Env): Promise<Waiting[]> => waitingAmong(env, waitingSql());

/** The owner says that this account is the directory's person, as `seen` shows both. If either has changed since, nothing happens. */
export async function confirmPerson(env: Env, ownerId: string, id: string, seen: string): Promise<{ added: number }> {
  let done: D1Result<unknown>[];
  try {
    done = await env.DB.batch([
      // Somebody the sync has not written yet gets their row now, so that a later change of their address does not make them match another person.
      env.DB.prepare(
        `INSERT INTO scim_users (user_id, user_name, external_id, profile, suspended_by_sync, synced_at, trust)
         SELECT u.id, COALESCE(s.user_name, u.email), s.external_id, COALESCE(s.profile, json_object('displayName', u.name, 'email', u.email)), 0, ?4, ${matchSql("u", "s")}
           FROM users u LEFT JOIN scim_users s ON s.user_id = u.id
          WHERE u.id = ?1 AND ${matchSql("u", "s")} = ?2 AND COALESCE(s.user_name, u.email, '') <> '' AND s.deleted_at IS NULL AND NOT ${certainSql("u.id")}
            AND u.id <> ${OWNER_ID_SQL} AND u.role = 'member' AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
            AND EXISTS (SELECT 1 FROM scim_group_members gm WHERE gm.user_id = u.id)
            AND ?3 = ${OWNER_ID_SQL} AND ${activeAdminSql("?3")}
         ON CONFLICT(user_id) DO UPDATE SET trust = excluded.trust`,
      ).bind(id, seen, ownerId, Date.now()),
      env.DB.prepare(
        `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), ?2, ?1, '', 'group_person_confirmed', '{}', ?3 WHERE changes() > 0`,
      ).bind(id, ownerId, Date.now()),
      ...settleStatements(env, { people: [id] }),
    ]);
  } catch (e) {
    if (!/UNIQUE constraint failed/i.test(String((e as { message?: string })?.message ?? e))) throw e;
    throw new TeamAdminError(409, "Someone else here has the same address. Change one of them first", "email_taken");
  }
  if (!changedRows(done[0])) throw new TeamAdminError(409, "This person was changed since you looked. Check them again", "person_changed");
  return { added: changedRows(done[done.length - 1]) };
}

/** Who would come in, by name, who waits for the owner, and why the others would not. Writes nothing. */
export async function previewLink(env: Env, ownerId: string, id: string, team: string) {
  const group = await groupLink(env, id);
  const locker = await lockerToLink(env, ownerId, team);
  const [adds, rest] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(`SELECT u.id, u.name FROM (${joiningIfLinkedSql()}) j JOIN users u ON u.id = j.person ORDER BY lower(u.name), u.id`).bind(id, team),
    env.DB.prepare(
      `SELECT COALESCE(SUM(here), 0) AS already, COALESCE(SUM(NOT here AND suspended <> 0), 0) AS suspended, COUNT(*) AS people,
              ${adminsLeftOutSql("?1", "?2")} AS admins
         FROM (SELECT u.suspended, EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.workspace_id = ?2) AS here
                 FROM scim_group_members gm JOIN users u ON u.id = gm.user_id WHERE gm.group_id = ?1)`,
    ).bind(id, team),
  ]);
  const people = adds.results as { id: string; name: string }[];
  const waiting = await waitingAmong(env, joiningIfLinkedSql(true), id, team);
  const { already, suspended, people: all, admins: left } = rest.results[0] as { already: number; suspended: number; people: number; admins: string };
  const admins = JSON.parse(left) as { id: string; name: string }[];
  return { group: { id: group.id, name: group.name }, locker, adds: people, waiting, admins, already, suspended, atLimit: all - people.length - admins.length - waiting.length - already - suspended, seesAllNotes: true };
}

/** Nobody loses a locker by an unlink: whom no other group holds there now counts as added by hand. How many is in the answer. */
const keepPeople = (env: Env, team: string) => env.DB.prepare(
  `UPDATE memberships SET by_group = 0 WHERE workspace_id = ?1 AND by_group = 1 AND NOT ${heldByGroupSql("memberships.user_id", "?1")}`,
).bind(team);

const moved = () => new TeamAdminError(409, "This group was changed by another request. Try again", "changed");

/** `stayed`: people the group's last locker keeps. */
export async function linkGroup(env: Env, ownerId: string, id: string, team: string): Promise<{ group: GroupLink; added: number; stayed: number }> {
  const before = (await groupLink(env, id)).locker?.id ?? "";
  await lockerToLink(env, ownerId, team);
  const settle = settleStatements(env, { group: id });
  if (before === team) {
    const done = await env.DB.batch(settle);
    return { group: await groupLink(env, id), added: changedRows(done[done.length - 1]), stayed: 0 };
  }
  const now = "g.id = ?5 AND g.workspace_id = ?6";
  const done = await env.DB.batch([
    linkEvent(env, "group_unlinked", ownerId, "g.workspace_id", `${now} AND ?6 <> '' AND ${mayLinkSql()}`, team, ownerId, id, before),
    linkEvent(env, "group_linked", ownerId, "?3", `${now} AND ${mayLinkSql()}`, team, ownerId, id, before),
    env.DB.prepare(`UPDATE scim_groups SET workspace_id = ?3, role = 'member' WHERE id = ?1 AND workspace_id = ?2 AND ${mayLinkSql()}`).bind(id, before, team, ownerId),
    keepPeople(env, before),
    ...settle,
  ]);
  if (!changedRows(done[2])) throw moved();
  return { group: await groupLink(env, id), added: changedRows(done[done.length - 1]), stayed: changedRows(done[3]) };
}

export async function unlinkGroup(env: Env, ownerId: string, id: string): Promise<{ group: GroupLink; stayed: number }> {
  const before = (await groupLink(env, id)).locker?.id ?? "";
  if (!before) return { group: await groupLink(env, id), stayed: 0 };
  const done = await env.DB.batch([
    linkEvent(env, "group_unlinked", ownerId, "g.workspace_id", "g.id = ?3 AND g.workspace_id = ?4", id, before),
    env.DB.prepare(`UPDATE scim_groups SET workspace_id = '' WHERE id = ? AND workspace_id = ?`).bind(id, before),
    keepPeople(env, before),
  ]);
  if (!changedRows(done[1])) throw moved();
  return { group: await groupLink(env, id), stayed: changedRows(done[2]) };
}

/** Ends every link with the sync, in its batch. The last statement counts who stays. */
export const endLinks = (env: Env, ownerId: string): D1PreparedStatement[] => [
  linkEvent(env, "group_unlinked", ownerId, "g.workspace_id", "g.workspace_id <> ''"),
  env.DB.prepare(`UPDATE scim_groups SET workspace_id = '' WHERE workspace_id <> ''`),
  env.DB.prepare(`UPDATE memberships SET by_group = 0 WHERE by_group = 1`),
];
