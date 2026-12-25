import type { Env } from "../env";
import { resolveConfig } from "../config";
import { MAX_TEAMS_PER_PERSON, MERGE_UNDO_DAYS } from "../constants";
import { writeAdminEvent } from "../lib/admin-audit";
import type { Identity } from "../lib/identity";
import { endAccessOf } from "../lib/session";
import { closedMessage, ROOT_TEAM_SQL, teamClosedSql } from "../lib/lockers";
import { organizationSettings } from "../lib/organization-settings";
import { TEAM_DELETE_BUSY_MESSAGE } from "../lib/scope";
import { activeAdminSql, changedRows, createTeam, generateToken, TeamAdminError, teamOwnerSql } from "../lib/team-admin";
import { firstTeamBecomesDefaultSql } from "../lib/tenancy";
import { readMigration } from "../migration/embedding";
import { CHANGED_MESSAGE, installOwner, membersOf, oldNotes, reader, readersSql, seenOf, type Reader } from "../moves/merge";
import { DAY_MS } from "../retention/run";
import { refuseSecrets } from "../secrets/guard";
import { claimed, OURS } from "../teams/claim";
import { NOT_FOUND } from "../teams/delete";
import { persistPendingVectorDeletes, vectorIdsOf } from "../vectorize/batch";
import { LEAVERS_ON_SQL, UNTOUCHED } from "./kept";

/**
 * Turning the My Locker of somebody who was removed into a shared locker: a new one, or one there is. An admin decides, sees
 * counts and who will read it, and never a title or a text. The notes move by the claim and the drain a merge has (src/moves/),
 * and can be taken back for as long.
 */

const NONE = "No removed person's My Locker waits under that ID";
const TAKEN_MESSAGE = "This My Locker was turned into a shared locker already.";
const NO_PERSON = "Choose people who are active here.";

/** The one place that says whether this is offered: to a company, not to a family. */
export const usedByCompany = async (env: Env): Promise<boolean> =>
  ((await organizationSettings(env)).LOCKER_WORDS ?? (await resolveConfig(env)).LOCKER_WORDS) !== "family";

interface Kept { from_id: string; name: string; removed_at: number; notes: number; trash: number; skills: number }
const KEPT_COLUMNS =
  // scope-exempt: offboarding: how much a removed person's My Locker holds, no content
  // validity: any: every note counts, whatever its dates
  `leaver AS id, from_id, from_name AS name, moved_at AS removed_at, (SELECT COUNT(*) FROM entries WHERE workspace_id = from_id) AS notes,
   (SELECT COUNT(*) FROM entries_trash WHERE workspace_id = from_id) AS trash, (SELECT COUNT(*) FROM skills WHERE workspace_id = from_id) AS skills`;

/** The My Lockers nothing was made of yet. */
export async function listKept(env: Env) {
  const { results } = await env.DB.prepare(`SELECT ${KEPT_COLUMNS} FROM locker_moves WHERE ${UNTOUCHED} ORDER BY moved_at DESC, id`).all<Kept & { id: string }>();
  return (results ?? []).map(({ id, name, removed_at, notes }) => ({ id, name, removed_at, notes }));
}

async function keptOf(env: Env, id: string): Promise<Kept> {
  const row = await env.DB.prepare(`SELECT ${KEPT_COLUMNS}, ${UNTOUCHED} AS free FROM locker_moves WHERE state = 'kept' AND leaver = ?`).bind(id).first<Kept & { free: number }>();
  if (!row) throw new TeamAdminError(404, NONE);
  if (!row.free) throw new TeamAdminError(409, TAKEN_MESSAGE, "already_shared");
  return row;
}

/** A locker the admin manages, or any for the install's owner. */
const mayGiveTo = (who: string, to: string) => `(${installOwner(who)} OR ${teamOwnerSql(to, `= ${who}`)})`;
async function targetOf(env: Env, who: string, to: string) {
  const row = await env.DB.prepare(
    `SELECT b.name, b.deleting <> '' AS busy, b.retention_days, ${teamClosedSql("b.id")} AS closed, ${membersOf("?1")} AS people
       FROM workspaces b WHERE b.id = ?1 AND b.kind = 'company' AND ${mayGiveTo("?2", "?1")}`,
  ).bind(to, who).first<{ name: string; busy: number; retention_days: number; closed: number; people: string }>();
  if (!row) throw new TeamAdminError(404, NOT_FOUND);
  if (row.busy) throw new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
  if (row.closed) throw new TeamAdminError(409, closedMessage(row.name), "locker_closed");
  return row;
}

/** Active people of list ?`list` who have room for one more locker, as rows of `u`. */
const joinable = (list: string) =>
  `FROM users u WHERE u.id IN (SELECT value FROM json_each(${list})) AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
     AND (SELECT COUNT(*) FROM memberships c JOIN workspaces cw ON cw.id = c.workspace_id AND cw.kind = 'company' WHERE c.user_id = u.id) < ${MAX_TEAMS_PER_PERSON}`;
/** The named people, or why one of them cannot come. The admin is always one: whoever makes a locker is in it. */
async function peopleOf(env: Env, admin: string, named: string[]) {
  const ids = [...new Set([admin, ...named])];
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.name, u.role = 'admin' AS manages, 0 AS by_group, ${installOwner("u.id")} AS install_owner ${joinable("?1")} ORDER BY u.name, u.id`,
  ).bind(JSON.stringify(ids)).all<Reader>();
  if (results?.length !== ids.length) throw new TeamAdminError(400, `${NO_PERSON} One person can be in at most ${MAX_TEAMS_PER_PERSON} lockers.`, "person_unavailable");
  return { others: ids.slice(1), rows: results };
}

export interface ShareInput { id: string; to: string; name: string; people: string[]; seen: string }

/** Counts and who will read it. Writes nothing. Without `to` it is for a new locker for these people. */
export async function previewShare(env: Env, identity: Identity, input: Pick<ShareInput, "id" | "to" | "people">) {
  const kept = await keptOf(env, input.id);
  const target = input.to ? await targetOf(env, identity.userId, input.to) : null;
  const readers = target ? (await env.DB.prepare(readersSql("?1", "?2")).bind(input.to, kept.from_id).all<Reader>()).results ?? [] : (await peopleOf(env, identity.userId, input.people)).rows;
  return {
    ok: true, person: { id: input.id, name: kept.name, removed_at: kept.removed_at }, to: target && { id: input.to, name: target.name },
    ...(target && { seen: await seenOf({ from_people: "", to_people: target.people }) }), undo_days: MERGE_UNDO_DAYS,
    notes: kept.notes, stays: { trash: kept.trash, skills: kept.skills }, will_read: readers.map(reader),
    retention: target?.retention_days ? { days: target.retention_days, old: await oldNotes(env, kept.from_id, target.retention_days) } : null,
  };
}

/** Claims it, with the people of a new locker, or throws the TeamAdminError that says why not. The ID of the move. */
export async function claimShare(env: Env, identity: Identity, input: ShareInput): Promise<string> {
  const kept = await keptOf(env, input.id);
  const me = identity.userId;
  let to = input.to;
  let people: string[] = [];
  if (!to) {
    refuseSecrets(await resolveConfig(env), input.name);
    people = (await peopleOf(env, me, input.people)).others;
    // shortcut: a batch of its own, so an empty locker stays when the claim below loses a race; one batch if that ever happens to somebody.
    const made = await createTeam(env, me, input.name);
    to = made.id;
    await writeAdminEvent(env, { actorId: me, workspaceId: to, event: "team_created", payload: { teamId: to, name: made.name } });
  }
  const target = await targetOf(env, me, to);
  if (input.to && input.seen !== await seenOf({ from_people: "", to_people: target.people })) throw new TeamAdminError(409, CHANGED_MESSAGE, "changed");

  const id = crypto.randomUUID();
  const now = Date.now();
  /** ?1 the My Locker, ?2 the claim, ?3 the shared locker. */
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(kept.from_id, id, to, ...more);
  const named = JSON.stringify(people);
  const [, claim] = await env.DB.batch([
    // Every rule again inside the write, since the reads above can be stale by now.
    run(
      `INSERT INTO locker_moves (id, from_id, to_id, from_name, to_name, moved_by, moved_at, until, leaver)
       SELECT ?2, a.id, b.id, k.from_name, b.name, ?4, ?5, ?6, k.leaver FROM locker_moves k JOIN workspaces a ON a.id = k.from_id JOIN workspaces b ON b.id = ?3
        WHERE k.state = 'kept' AND k.leaver = ?7 AND a.id = ?1 AND a.deleting = '' AND b.kind = 'company' AND b.deleting = '' AND NOT ${teamClosedSql("b.id")}
          AND ${LEAVERS_ON_SQL} AND ${activeAdminSql("?4")} AND ${mayGiveTo("?4", "?3")} AND ${membersOf("?3")} = ?8
          AND (SELECT COUNT(*) ${joinable("?9")}) = json_array_length(?9)`,
      me, now, now + MERGE_UNDO_DAYS * DAY_MS, input.id, target.people, named,
    ),
    run(
      // scope-exempt: offboarding: how many notes are to move, no content
      // validity: any: every note moves, whatever its dates
      `UPDATE workspaces SET deleting = (SELECT json_object('to', 'team', 'as', 'merge', 'target', ?3, 'by', m.moved_by, 'at', m.moved_at, 'nonce', ?2, 'until', m.until, 'along', 1, 'leaver', 1,
                'left', (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1)) FROM locker_moves m WHERE m.id = ?2)
        WHERE id = ?1 AND deleting = '' AND EXISTS (SELECT 1 FROM locker_moves m WHERE m.id = ?2)`,
    ),
    // As when somebody is added to a second locker by hand (addTeamMember).
    run(firstTeamBecomesDefaultSql("users.id", "?3", `users.id IN (SELECT value FROM json_each(?4)) AND ${OURS}`), named),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), ?5, value, ?3, 'team_member_added', json_object('teamId', ?3, 'via', 'leaver'), ?6 FROM json_each(?4) WHERE ${OURS}`, named, me, now),
    run(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT value, ?3, ?5 FROM json_each(?4) WHERE ${OURS}`, named, now),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?4, ?5, ?6, ?3, 'leaver_locker_shared', json_object('from', ?6, 'teamId', ?3, 'people', json(${membersOf("?3")})), ?7 WHERE ${OURS}`, crypto.randomUUID(), me, input.id, now),
  ]);
  if (changedRows(claim)) return id;
  await keptOf(env, input.id);
  throw new TeamAdminError(409, CHANGED_MESSAGE, "changed");
}

/**
 * The person is here again: the account opens, and My Locker is theirs with whatever is in it. What was shared stays shared, and
 * can no longer be taken back. Nothing they had before works again, no sign-in, key or AI app; an admin invites them as anybody else.
 */
export async function giveBack(env: Env, identity: Identity, user: string): Promise<void> {
  const { tokenHash } = await generateToken();
  const now = Date.now();
  const locker = `(SELECT from_id FROM locker_moves WHERE state = 'kept' AND leaver = ?1)`;
  // A locker they were deleting or merging: notes of people who are gone would go to them again.
  const unfinished = `EXISTS (SELECT 1 FROM workspaces d WHERE ${claimed("d.deleting", "by")} = ?1 AND ${claimed("d.deleting", "rest")} IS NULL)`;
  const back = `EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.token_hash = ?2)`;
  const run = (sql: string, ...more: unknown[]) => env.DB.prepare(sql).bind(user, tokenHash, ...more);
  const waited = await env.DB.prepare(`SELECT from_id, moved_at FROM locker_moves WHERE state = 'kept' AND leaver = ?`).bind(user).first<{ from_id: string; moved_at: number }>();
  const again = waited && await indexAgain(env, waited).catch((e) => console.error("Indexing a returned My Locker again failed; it is not found by meaning until the next rebuild:", e));
  const [opened] = await env.DB.batch([
    run(`UPDATE users SET removed_at = NULL, token_hash = ?2, role = 'member', suspended = 0, default_share = '', email_confirmed = '' WHERE id = ?1 AND removed_at <> 0 AND ${activeAdminSql("?3")}
           AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ${locker} AND (w.deleting = '' OR ${claimed("w.deleting", "rest")} = 1)) AND NOT ${unfinished}`, identity.userId),
    // The removal did this too. An AI app approved with a token is refused by the time it was approved, since an old one does not say with which.
    ...endAccessOf(env, user, "u.token_hash = ?", tokenHash),
    run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'TOKEN_TOOLS_CUTOFF:' || ?1, CAST(?4 AS TEXT), ?3, ?4 WHERE ${back}
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
          WHERE CAST(excluded.value AS INTEGER) > CAST(sign_in_state.value AS INTEGER)`, identity.userId, now),
    run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, created_at) SELECT ?1, ${ROOT_TEAM_SQL}, ?3 WHERE ${back}`, now),
    run(`UPDATE locker_moves SET state = 'final', detail = '{}', until = MIN(until, ?3) WHERE leaver = ?1 AND state = 'moved' AND ${back}`, now),
    run(`UPDATE workspaces SET deleting = '' WHERE id = ${locker} AND ${back}`),
    run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) SELECT ?3, ?4, ?1, '', 'leaver_returned', '{}', ?5 WHERE ${back}`, crypto.randomUUID(), identity.userId, now),
    run(`DELETE FROM locker_moves WHERE leaver = ?1 AND state = 'kept' AND ${back}`),
    // Mail and notices from before the removal that had not left yet.
    run(`UPDATE notification_outbox SET status = 'dropped' WHERE channel = 'email' AND target = ?1 AND status = 'pending' AND ${back}`),
    run(`UPDATE notification_outbox SET target = json_set(target, '$.userIds', json((SELECT json_group_array(value) FROM json_each(target, '$.userIds') WHERE value <> ?1)))
          WHERE channel = 'fanout' AND status = 'pending' AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(target) THEN target ELSE '{}' END, '$.userIds') WHERE value = ?1) AND ${back}`),
    // scope-exempt: the My Locker that is just given back
    // versioning: exempt: vector bookkeeping, the nightly vectorize-pending pass indexes the row as it is
    ...(again ? [run(`UPDATE entries SET vector_ids = '[]' WHERE workspace_id = ?3 AND vector_ids <> '[]' AND ${back}`, again)] : []),
  ]);
  if (changedRows(opened)) return;
  await keptOf(env, user).catch((e) => { throw e instanceof TeamAdminError && e.code === "already_shared" ? new TeamAdminError(409, "The notes are still moving. Wait until that is done.", "team_busy") : e; });
  if (await env.DB.prepare(`SELECT 1 WHERE ${unfinished}`).bind(user).first()) throw new TeamAdminError(409, "A locker this person was deleting or merging is not done yet. Try again when it is.", "team_busy");
  throw new TeamAdminError(403, "Forbidden");
}

/**
 * The search index was built again while it waited, without its notes: they go the way of notes that are not indexed yet.
 * Queues the vectors they list, which the drain leaves alone as long as they list them. Returns the locker, if so.
 */
async function indexAgain(env: Env, waited: { from_id: string; moved_at: number }): Promise<string | null> {
  const rebuild = await readMigration(env);
  if (!rebuild || (rebuild.finishedAt ?? Infinity) < waited.moved_at) return null;
  const { results } = await env.DB.prepare(
    // scope-exempt: a My Locker that is given back: vector IDs only
    // validity: any: every note is indexed
    `SELECT id, vector_ids FROM entries WHERE workspace_id = ? AND vector_ids <> '[]'`,
  ).bind(waited.from_id).all<{ id: string; vector_ids: string }>();
  await persistPendingVectorDeletes(env, results.map((r) => ({ entryId: r.id, vectorIds: vectorIdsOf(r.vector_ids) })));
  return waited.from_id;
}

/** Nobody needs it: the nightly run deletes it, as it would have without this. */
export async function dropKept(env: Env, identity: Identity, user: string): Promise<void> {
  const [, dropped] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?2, ?1, '', 'leaver_locker_deleted', '{}', ?4 FROM locker_moves WHERE leaver = ?1 AND ${UNTOUCHED} AND ${activeAdminSql("?2")}`,
    ).bind(user, identity.userId, crypto.randomUUID(), Date.now()),
    env.DB.prepare(`DELETE FROM locker_moves WHERE leaver = ?1 AND ${UNTOUCHED} AND ${activeAdminSql("?2")}`).bind(user, identity.userId),
  ]);
  if (changedRows(dropped)) return;
  await keptOf(env, user);
  throw new TeamAdminError(403, "Forbidden");
}
