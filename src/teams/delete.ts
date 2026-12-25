import { keptFromMovingBindings, keptFromMovingSql, keptInLockerSql, keptMessage, keptNoteSql, KEPT_UNDONE } from "../hold/condition";
import { teamClosedSql } from "../lib/lockers";
import type { Env } from "../env";
import { moveStatements, RESTAMP_PARENTS_PER_READ, restampVectors } from "../capture/share";
import { resolveConfig } from "../config";
import {
  MERGE_HISTORY_BYTES, MERGE_HISTORY_READS, VECTORIZE_DELETE_MAX_IDS_PER_CALL,
  TEAM_DELETE_CHUNK, TEAM_DELETE_CHUNK_SUBREQUESTS, TEAM_DELETE_TRASH_CHUNK, TEAM_DELETE_VERSION_ROWS, VECTORIZE_GET_BY_IDS_BATCH,
} from "../constants";
import { INTEGRATION_PROVIDERS, loadIntegration } from "../integrations";
import { nightSummaryKey } from "../runtime/night-summary";
import { resurfaceStateKey } from "../runtime/resurface-state";
import { standingKvKey, standingTouched } from "../standing/cache";
import { tagVocabularyKey } from "../tags/vocabulary";
import { findSecret, writableLabel } from "../secrets/guard";
import { findSensitive } from "../secrets/sensitive";
import { deleteEntryVectors, persistPendingVectorDeletes, queueVectorsAhead, vectorIdsOf } from "../vectorize/batch";
import { narrowMirrorTeam } from "../integrations/framework";
import type { Identity } from "../lib/identity";
import { organizationSettings } from "../lib/organization-settings";
import {
  assertLockerOpen, FOREIGN_TEAM_MESSAGE, MERGED_INTO_MESSAGE, TEAM_DELETE_BUSY_MESSAGE, TEAM_DELETE_INTEGRATION_MESSAGE, TEAM_DELETE_NAME_MESSAGE, TEAM_DELETE_ROOT_MESSAGE,
} from "../lib/scope";
import { changedRows, leavingTurnsPersonalSql, TeamAdminError, teamOwnerSql } from "../lib/team-admin";
import { onVisitSql } from "../lib/owner-visits";
import { teamRoleOf } from "../lib/team-policy";
import { bringAlong, historyFollows, historyRead, historyReturns, readHistory, release, reopen, rest, toReturn, twinReturns, twinsAmong, twinStatements, unparkEdits, type Checked, type ReturnRow } from "../moves/drain";
import { channelOf, claimed, keptClaimSql, OURS, wereInSql, type Claim } from "./claim";
import { ensureTenantBootstrap, OWNER_ID_SQL, type TenantRoots } from "../lib/tenancy";
import { assertSignedIn, visitNotice } from "../people/lockers";

/**
 * Deleting a team. The claim (here) takes the team out of every list and every write in one batch;
 * the memories are moved out afterwards.
 *
 * `workspaces.deleting` is '' or the claim, JSON { to, target, by, at, nonce }. The nonce is fresh per
 * claim and every statement after the first is guarded on it, the way removeMember keys its follow-up
 * on its own removed_at: a claim that lost a race changes nothing.
 *
 * The drain (drainTeamDeletion, below) then moves what the team holds a chunk at a time, re-reading
 * the team each chunk, and deletes the team once it holds nothing.
 *
 * Merging a locker into another (src/moves/) claims it the same way, with as: "merge", and the drain sends everything
 * there; the empty locker is deleted only after `until`. Undoing that is as: "undo", which drains the other way.
 */

export interface TeamDeletionRequest { team: string; to: string; target?: string; confirmName?: string }

export const NOT_FOUND = "No team found with that ID";

/** Each member of team ?1 saves personally where taking them off it would make them (removeTeamMember's rule). Before the memberships go. */
export const TURN_PERSONAL = `UPDATE users SET default_share = 'personal'
  WHERE id IN (SELECT user_id FROM memberships WHERE workspace_id = ?1) AND ${leavingTurnsPersonalSql("users.id", "?1")} AND ${OURS}`;

/** Claims a team for deletion, or throws the TeamAdminError that says why not. */
export async function claimTeamDeletion(env: Env, identity: Identity, input: TeamDeletionRequest): Promise<{ status: "claimed" }> {
  const roots = await ensureTenantBootstrap(env);
  const refused = await refusal(env, identity, roots, input);
  if (refused) throw refused;

  const { team, to } = input;
  const target = to === "team" ? input.target ?? "" : "";
  const nonce = crypto.randomUUID();
  const now = Date.now();
  // The owner can delete a locker they are not in. If its notes go into one they are in, they can read them from now on: whoever
  // was in it is told, as with a merge. If they go to their writers, some can still come to the owner: ownerGotNotes, below.
  if (identity.userId === roots.ownerUserId && !teamRoleOf(identity, team)) assertSignedIn(identity);
  const visit = crypto.randomUUID();
  const [claim] = await env.DB.batch([
    // Every rule again inside the write, since the reads above can be stale by now.
    env.DB.prepare(
      `UPDATE workspaces SET deleting = json_object('to', ?2, 'target', ?3, 'by', ?4, 'at', ?5, 'nonce', ?6,
          'people', json((SELECT json_group_array(user_id) FROM memberships WHERE workspace_id = ?1)))
        WHERE id = ?1 AND kind = 'company' AND deleting = '' AND name = ?7 AND id <> ?8 AND NOT ${keptInLockerSql("?1")}
          AND NOT EXISTS (SELECT 1 FROM workspaces t WHERE ${claimed("t.deleting", "target")} = ?1)
          AND (${teamOwnerSql("?1", "= ?4")}
               OR (?4 = ?9 AND EXISTS (SELECT 1 FROM users x WHERE x.id = ?4 AND x.role = 'admin' AND x.suspended = 0
                                         AND (x.removed_at IS NULL OR x.removed_at = 0))))
          AND (?2 = 'authors'
               OR (?3 <> ?1 AND EXISTS (SELECT 1 FROM workspaces t WHERE t.id = ?3 AND t.kind = 'company' AND t.deleting = '' AND NOT ${teamClosedSql("t.id")})
                   AND ${teamOwnerSql("?3", "= ?4")}))`,
    ).bind(team, to, target, identity.userId, now, nonce, input.confirmName, roots.companyWorkspaceId, roots.ownerUserId),
    ...(to === "team" ? [
      env.DB.prepare(
        `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?3, ?4, ?4, ?1, 'owner_joined_locker', json_object('teamId', ?1, 'via', 'delete', 'away', 1), ?5
          WHERE ?4 = ${OWNER_ID_SQL} AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ?4 AND workspace_id = ?1) AND ${OURS}`,
      ).bind(team, nonce, visit, identity.userId, now),
      await visitNotice(env, visit),
    ] : []),
    env.DB.prepare(TURN_PERSONAL).bind(team, nonce),
    env.DB.prepare(`DELETE FROM memberships WHERE workspace_id = ?1 AND ${OURS}`).bind(team, nonce),
    // Not setMemberDefaultTeam: that needs the membership the statement above just removed.
    env.DB.prepare(`UPDATE users SET default_team = '' WHERE default_team = ?1 AND ${OURS}`).bind(team, nonce),
    // As when the person who asked leaves the team (share_requests_team_leave in src/db/init.ts).
    env.DB.prepare(
      `UPDATE share_requests SET content = '', tag_changes = NULL, base_hash = '', decided_at = ?3, status = 'closed'
        WHERE team_id = ?1 AND status = 'pending' AND ${OURS}`,
    ).bind(team, nonce, now),
    // As revokeExportToken does. A row whose team_ids is not JSON is skipped, not allowed to fail the batch: the CASE
    // and not `json_valid(..) AND`, because SQLite does not promise to evaluate an AND left to right.
    env.DB.prepare(
      `UPDATE export_tokens SET revoked_at = ?3
        WHERE revoked_at IS NULL
          AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(export_tokens.team_ids) THEN export_tokens.team_ids ELSE '[]' END) WHERE value = ?1)
          AND ${OURS}`,
    ).bind(team, nonce, now),
    env.DB.prepare(
      `DELETE FROM notification_outbox WHERE CASE WHEN json_valid(payload) THEN json_extract(payload, '$.teamId') END = ?1 AND ${OURS}`,
    ).bind(team, nonce),
    env.DB.prepare(
      // scope-exempt: by-id: a count of the memories in the team being deleted, for the audit row; no content
      // validity: any: every memory in the team moves, whatever its dates
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?4, '', w.id, 'team_deleted',
              json_object('name', w.name, 'to', ?5, 'target', ?6, 'memories', (SELECT COUNT(*) FROM entries e WHERE e.workspace_id = w.id)), ?7
         FROM workspaces w WHERE w.id = ?1 AND ${claimed("w.deleting", "nonce")} = ?2`,
    ).bind(team, nonce, crypto.randomUUID(), identity.userId, to, target, now),
  ]);
  if (changedRows(claim)) return { status: "claimed" };
  // Something changed between the reads and the write: most often another claim landed first.
  throw (await refusal(env, identity, roots, input)) ?? new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
}

/** Why this claim cannot be made, read from the state now, or null. The claim's own write checks it all again. */
async function refusal(env: Env, identity: Identity, roots: TenantRoots, input: TeamDeletionRequest): Promise<TeamAdminError | null> {
  const { team, to, target, confirmName } = input;
  const row = await env.DB.prepare(
    `SELECT w.name, w.deleting, ${keptInLockerSql("w.id")} AS kept,
            ${claimed("w.deleting", "by")} AS deletedBy,
            EXISTS (SELECT 1 FROM workspaces t WHERE ${claimed("t.deleting", "target")} = w.id) AS targeted,
            EXISTS (SELECT 1 FROM workspaces t WHERE ${claimed("t.deleting", "target")} = w.id AND ${claimed("t.deleting", "rest")} = 1) AS mergedInto,
            EXISTS (SELECT 1 FROM workspaces t WHERE t.id = ?2 AND t.kind = 'company' AND t.deleting <> '') AS targetDeleting,
            (SELECT ${claimed("t.deleting", "by")} FROM workspaces t WHERE t.id = ?2 AND t.kind = 'company') AS targetDeletedBy
       FROM workspaces w WHERE w.id = ?1 AND w.kind = 'company'`,
  ).bind(team, to === "team" && typeof target === "string" ? target : "")
    .first<{ name: string; deleting: string; kept: number; deletedBy: string | null; targeted: number; mergedInto: number; targetDeleting: number; targetDeletedBy: string | null }>();
  // Who may see it: the owner, an owner of the team, or whoever claimed it (the claim took their membership).
  const owner = identity.userId === roots.ownerUserId;
  if (!row || !(owner || teamRoleOf(identity, team) === "owner" || row.deletedBy === identity.userId)) {
    return new TeamAdminError(404, NOT_FOUND);
  }
  if (team === roots.companyWorkspaceId) return new TeamAdminError(400, TEAM_DELETE_ROOT_MESSAGE, "root_locker");
  if (row.mergedInto) return new TeamAdminError(409, MERGED_INTO_MESSAGE, "merge_open");
  if (row.deleting || row.targeted) return new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
  if (row.kept) return new TeamAdminError(409, keptMessage(KEPT_UNDONE.locker), "on_hold");
  if (confirmName !== row.name) return new TeamAdminError(400, TEAM_DELETE_NAME_MESSAGE, "type_the_name");
  if (to !== "team" && to !== "authors") return new TeamAdminError(400, `to must be "team" or "authors"`);
  if (to === "team") {
    // Eligibility first, so nobody learns that a team they could not choose is being deleted. Its claim took the
    // memberships, so the one who claimed it counts as its owner here (as for the team itself, above).
    const mine = teamRoleOf(identity, target ?? "") === "owner" || (!!row.targetDeleting && row.targetDeletedBy === identity.userId);
    if (typeof target !== "string" || target === team || !mine) return new TeamAdminError(400, FOREIGN_TEAM_MESSAGE);
    if (row.targetDeleting) return new TeamAdminError(409, TEAM_DELETE_BUSY_MESSAGE, "team_busy");
    assertLockerOpen(identity, target);
  }
  // shortcut: KV has no transaction with D1, so this is read first and not re-checked by the claim. A mirror
  // pointed at the team in that window is not caught here; the drain must handle it if that ever matters.
  const providers = Object.values(INTEGRATION_PROVIDERS);
  const records = await Promise.all(providers.map((provider) => loadIntegration(env, provider.id)));
  const mirroring = providers.find((_, i) => narrowMirrorTeam(records[i]?.config) === team);
  return mirroring ? new TeamAdminError(409, TEAM_DELETE_INTEGRATION_MESSAGE.replace("{provider}", mirroring.name), "app_saves_here") : null;
}

// ── The drain ──

/** Rows a chunk writes, estimated the way cleanupMemberData does: an entry_events row is 6 with its indexes. */
const ROWS_PER_MEMORY = 20;
const ROWS_PER_TRASH_ROW = 6;
/** Rows one finish pass may write: two history passes of TEAM_DELETE_VERSION_ROWS, plus the small deletes. */
const FINISH_ROWS = 2 * TEAM_DELETE_VERSION_ROWS + 20;
/** Subrequests a chunk spends besides restamps: reads, the move batch, the owed notes, the vector fix-up, the finish. */
const CHUNK_OVERHEAD = 16;
/** And a chunk of a merge: the reads for doubled notes and their history, and queueing their vectors and taking them out. */
const MERGE_OVERHEAD = 10;

/**
 * Restamps a chunk's move batch made owed, kept in KV until done, so a stop between D1 and Vectorize is caught up.
 * One key per call, so one drainer never drops a note another still owes.
 */
const owedPrefix = (team: string) => `team-delete:restamp:${team}:`;
interface Owed { id: string; vectorIds: string; to: string }
const OWED_TTL_SECONDS = 30 * 24 * 3600;
const VECTORIZE_STUCK = "Vectorize was unavailable while restamping moved memories; a later call retries.";

const ACTIVE = (u: string) => `(${u}.removed_at IS NULL OR ${u}.removed_at = 0)`;
/** The personal workspace of the user that SQL `who` names, or NULL when they are removed or have none. */
const homeOf = (who: string) =>
  `(SELECT m.workspace_id FROM memberships m JOIN workspaces p ON p.id = m.workspace_id AND p.kind = 'personal'
     JOIN users u ON u.id = m.user_id AND ${ACTIVE("u")} WHERE m.user_id = ${who} LIMIT 1)`;
/** Nothing left in the team, and no legal hold on anything in it, as SQL over ?1 (team). */
// validity: any: a memory in the team keeps it from being deleted, whatever its dates
const EMPTY = `NOT EXISTS (SELECT 1 FROM entries WHERE workspace_id = ?1) AND NOT EXISTS (SELECT 1 FROM entries_trash WHERE workspace_id = ?1)
  AND NOT EXISTS (SELECT 1 FROM entry_versions WHERE workspace_id = ?1) AND NOT ${keptInLockerSql("?1")}`;

export interface DrainResult {
  done: boolean;
  /** Memories and trash rows still in the team. */
  remaining: number;
  /** Memories moved by this call; once done, every memory the deletion moved. */
  moved: number;
  rowsWritten: number;
  /** Set when Vectorize kept this call from finishing: why, and since when (ms) calls have been stuck on it. */
  stuck?: { lastError: string; stuckSince: number };
  /** Paused: a legal hold started after the claim. It goes on once the hold has ended. */
  kept?: true;
}

/** Where a leaver's claim on ?1 goes on: notes that stay in My Locker are passed by, not read again. NULL for any other claim. */
const afterSql = (key: string) => `(SELECT ${claimed("n.deleting", key)} FROM workspaces n WHERE n.id = ?1)`;
interface Head { deleting: string; kept: number; byHome: string | null; memories: number; trashed: number }
interface Row { id: string; created_at?: number; actor_id: string; home: string | null; vector_ids?: string; tags?: string | null; content?: string; source?: string | null; when_label?: string | null; changed?: number; size?: number; nonce?: string | null }
interface Dest { ws: string; user: string; event: "shared" | "unshared" }

/**
 * The SQL that finds one team waiting to be drained, for the nightly run to batch with its other probe.
 * ORDER BY id LIMIT 1: a team that can never progress delays every later one. Accepted; none is known to stall. One
 * that waits for a legal hold is left out.
 * A merge that has moved everything waits for its last day, unless a write that raced the claim left something behind. A
 * leaver's My Locker is claimed too (src/leavers/); what stays behind in that one is meant to.
 */
export const pendingTeamDeletionStatement = (env: Env) =>
  env.DB.prepare(
    // scope-exempt: team deletion: whether anything is left in a merged locker, no content
    // validity: any: every memory in the team moves, whatever its dates
    `SELECT w.id FROM workspaces w WHERE w.deleting <> '' AND NOT ${keptClaimSql("w")}
        AND (${claimed("w.deleting", "rest")} IS NULL OR ${claimed("w.deleting", "until")} <= ?1
             OR (${claimed("w.deleting", "leaver")} IS NULL AND (EXISTS (SELECT 1 FROM entries e WHERE e.workspace_id = w.id) OR EXISTS (SELECT 1 FROM entries_trash t WHERE t.workspace_id = w.id))))
      ORDER BY w.id LIMIT 1`,
  ).bind(Date.now());

/** One team whose deletion is under way, or null. */
export async function findPendingTeamDeletion(env: Env): Promise<string | null> {
  return (await pendingTeamDeletionStatement(env).first<{ id: string }>())?.id ?? null;
}

/** What is still to be moved: the memories and trash rows in the team. An undo and a leaver's claim do not empty it, so they count for themselves. */
export async function teamDeletionRemaining(env: Env, team: string): Promise<number> {
  const row = await env.DB.prepare(
    // scope-exempt: team deletion: a count of what is left in the team being drained, no content
    // validity: any: every memory in the team moves, whatever its dates
    `SELECT CASE WHEN EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ?1 AND (${claimed("w.deleting", "as")} = 'undo' OR ${claimed("w.deleting", "leaver")} = 1))
                 THEN (SELECT ${claimed("w.deleting", "left")} FROM workspaces w WHERE w.id = ?1)
                 ELSE (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1) + (SELECT COUNT(*) FROM entries_trash WHERE workspace_id = ?1) END AS n`,
  ).bind(team).first<{ n: number | null }>();
  return row?.n ?? 0;
}

/** Who claimed the team's deletion, under way or finished, or null when it is not being deleted. */
export async function teamDeletionClaimer(env: Env, team: string): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(
       (SELECT ${claimed("w.deleting", "by")} FROM workspaces w WHERE w.id = ?1 AND w.kind = 'company' AND ${claimed("w.deleting", "as")} IS NULL),
       (SELECT a.actor_id FROM admin_events a WHERE a.event = 'team_deleted' AND a.workspace_id = ?1
           AND NOT EXISTS (SELECT 1 FROM workspaces x WHERE x.id = ?1) LIMIT 1)) AS by`,
  ).bind(team).first<{ by: string | null }>();
  return row?.by ?? null;
}

/**
 * Moves what a claimed team holds to where the claim sends it, then deletes the team. Each chunk reads
 * the team as it is now, never a list from the start: a write that read its identity just before the
 * claim can still land in it. `chunks` (default 1) is how many chunks of memories this call moves.
 */
/**
 * The owner got notes of locker ?1 that no one here wrote, and was not in it: the log says so, and whoever was in it is told. In
 * the batch that moves them, after the moves, and once for each claim, whoever goes on with it. Not where the claim said already
 * that they can read all of it.
 */
const ownerGotNotes = async (env: Env, team: string, claim: Claim, roots: TenantRoots, ids: string[]): Promise<D1PreparedStatement[]> => {
  const id = `${claim.nonce}-notes`;
  return [
    env.DB.prepare(
      // scope-exempt: team deletion: whether these notes arrived in the owner's My Locker, no content
      // validity: any: a note that moved, whatever its dates
      `INSERT OR IGNORE INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?4, ?5, ?1, 'owner_got_notes', json_object('teamId', ?1), ?6
        WHERE ${OURS} AND NOT ${onVisitSql("?5", "?1")} AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = ?1 AND ?5 IN ${wereInSql("w")})
          AND (EXISTS (SELECT 1 FROM entries WHERE workspace_id = ?7 AND id IN (SELECT value FROM json_each(?8)))
               OR EXISTS (SELECT 1 FROM entries_trash WHERE workspace_id = ?7 AND id IN (SELECT value FROM json_each(?8))))`,
    ).bind(team, claim.nonce, id, claim.by, roots.ownerUserId, Date.now(), roots.ownerPersonalWorkspaceId, JSON.stringify(ids)),
    await visitNotice(env, id),
  ];
};

export async function drainTeamDeletion(
  env: Env, teamId: string, opts: { rowsLeft?: number; ctx?: ExecutionContext; chunks?: number; some?: (n: number) => number } = {},
): Promise<DrainResult> {
  const { some = (n) => n } = opts;
  const roots = await ensureTenantBootstrap(env);
  /** A Vectorize call threw somewhere in this call (settleOwed, a move chunk's restamp, or reconcile). */
  const settled = await settleOwed(env, teamId, some);
  let threw = settled.threw;
  if (settled.left) return { done: false, remaining: await teamDeletionRemaining(env, teamId), moved: 0, rowsWritten: 0 };
  let lastClaim: Claim | undefined;
  const owedKey = `${owedPrefix(teamId)}${crypto.randomUUID()}`;
  let cfg: Awaited<ReturnType<typeof resolveConfig>> | null = null;
  let rowsWritten = 0;
  let moved = 0;
  let remaining = 0;
  /** Subrequests the last move chunk left unspent, for a reconcile pass in the same call. */
  let spare = 0;
  for (let chunks = 0; ;) {
    const [headRes, memRes, trashRes] = await env.DB.batch([
      env.DB.prepare(
        // scope-exempt: team deletion: counts of the team being drained, which nobody can read any more
        // validity: any: every memory in the team moves, whatever its dates
        `SELECT w.deleting, ${keptClaimSql("w")} AS kept, ${homeOf(claimed("w.deleting", "by"))} AS byHome,
                COALESCE((SELECT n FROM entry_counts WHERE workspace_id = ?1), 0) AS memories,
                (SELECT COUNT(*) FROM entries_trash WHERE workspace_id = ?1) AS trashed
           FROM workspaces w WHERE w.id = ?1 AND w.deleting <> ''`,
      ).bind(teamId),
      env.DB.prepare(
        // scope-exempt: team deletion: the memories of the team being drained, each moved where the claim sends it
        // validity: any: every memory in the team moves, whatever its dates
        `SELECT e.id, e.created_at, e.actor_id, e.vector_ids, e.tags, e.content, e.source, e.when_label, COALESCE(e.updated_at, e.created_at) AS changed, octet_length(e.content) AS size, CASE WHEN e.actor_id = '' THEN NULL ELSE ${homeOf("e.actor_id")} END AS home
           FROM entries e WHERE e.workspace_id = ?1 AND (e.created_at, e.id) > (COALESCE(${afterSql("next[0]")}, -9e15), COALESCE(${afterSql("next[1]")}, ''))
          ORDER BY e.created_at, e.id LIMIT ?2`,
      ).bind(teamId, some(TEAM_DELETE_CHUNK)),
      env.DB.prepare(
        // scope-exempt: team deletion: the trash rows of the team being drained, each moved like a memory
        `SELECT t.id, t.actor_id, t.content, t.nonce, CASE WHEN json_valid(t.row_json) THEN json_extract(t.row_json, '$.tags') END AS tags, CASE WHEN json_valid(t.row_json) THEN json_extract(t.row_json, '$.source') END AS source, CASE WHEN t.actor_id = '' THEN NULL ELSE ${homeOf("t.actor_id")} END AS home
           FROM entries_trash t WHERE t.workspace_id = ?1 ORDER BY t.id LIMIT ?2`,
      ).bind(teamId, some(TEAM_DELETE_TRASH_CHUNK)),
    ]);
    const head = headRes.results?.[0] as Head | undefined;
    if (!head) return { done: true, remaining: 0, moved: (await finishedMoved(env, teamId)) ?? moved, rowsWritten };
    const claim = lastClaim = JSON.parse(head.deleting) as Claim;
    if (head.kept) return { done: false, remaining: claim.as === "undo" || claim.leaver ? claim.left ?? 0 : head.memories + head.trashed, moved, rowsWritten, kept: true };
    const merge = claim.as === "merge";
    const undo = claim.as === "undo";
    const leaver = claim.leaver === 1;
    /** An undo and a leaver's claim do not empty the locker, so they count for themselves. */
    const counted = undo || leaver;
    if ((merge || undo) && !claim.along) {
      await bringAlong(env, teamId, claim);
      remaining = undo ? claim.left ?? 0 : head.memories + head.trashed;
      if (++chunks >= (opts.chunks ?? 1)) break;
      continue;
    }
    // An undo empties nothing: it takes out of the other locker what the merge brought there, and what is here stays.
    const returning = undo ? await returnable(env, teamId, claim, some(TEAM_DELETE_CHUNK)) : null;
    const memories: Row[] = returning ? returning.filter((r) => r.live) : (memRes.results ?? []) as Row[];
    let trash: Row[] = returning ? returning.filter((r) => !r.live) : leaver ? [] : (trashRes.results ?? []) as Row[];
    /** The locker the notes leave. */
    const from = undo ? claim.target : teamId;
    remaining = counted ? claim.left ?? 0 : head.memories + head.trashed;

    if (!memories.length && !trash.length) {
      if (opts.rowsLeft !== undefined && rowsWritten + FINISH_ROWS > opts.rowsLeft) break;
      // A fresh chunk's subrequests, or what this call's move chunk left over when it has had its chunks.
      const fresh = chunks < (opts.chunks ?? 1);
      const rec = await reconcile(env, teamId, claim, fresh ? TEAM_DELETE_CHUNK_SUBREQUESTS - CHUNK_OVERHEAD : spare, fresh, some);
      rowsWritten += rec.rowsWritten;
      threw ||= rec.threw === true;
      spare = 0;
      if (!rec.done) {
        if (++chunks >= (opts.chunks ?? 1)) break;
        continue;
      }
      if (undo || (merge && (claim.until ?? 0) > Date.now())) {
        if (undo ? await reopen(env, teamId, claim) : claim.rest || await rest(env, teamId, claim)) return { done: true, remaining: 0, moved, rowsWritten };
        if (++chunks >= (opts.chunks ?? 1)) break;
        continue;
      }
      if (leaver) return { done: await release(env, teamId, claim), remaining: 0, moved, rowsWritten };
      const fin = await finish(env, teamId, claim);
      rowsWritten += FINISH_ROWS;
      if (fin.moved !== null) return { done: true, remaining: 0, moved: fin.moved, rowsWritten };
      // History past one pass, or a late arrival: the next chunk reads the team again.
      if (++chunks >= (opts.chunks ?? 1)) break;
      continue;
    }
    if (chunks >= (opts.chunks ?? 1)) break;
    const estimate = ROWS_PER_MEMORY * memories.length + ROWS_PER_TRASH_ROW * trash.length;
    if (opts.rowsLeft !== undefined && rowsWritten + estimate > opts.rowsLeft) break;

    // Gone authors' memories go to whoever claimed the deletion, or the owner once that admin is gone too.
    const fallback = head.byHome ? { ws: head.byHome, user: claim.by } : { ws: roots.ownerPersonalWorkspaceId, user: roots.ownerUserId };
    const home = (r: Row): Dest => r.home ? { ws: r.home, user: r.actor_id, event: "unshared" } : { ...fallback, event: "unshared" };
    // Into a team, a memory that holds a credential is not shown to more people: it goes back to its author, as
    // moveEntry would refuse to share it.
    const intoTeam = claim.to === "team" && !undo;
    if (intoTeam) cfg ??= await resolveConfig(env);
    // The same for a card number in mode block. In mode warn it moves: nobody is there to ask, and the locker it leaves was shared too.
    // Not a My Locker: there the person would have been asked first, and nobody but them has seen it.
    const sensitive = intoTeam ? (await organizationSettings(env)).SENSITIVE_CHECK : "off";
    const blocked = sensitive === "block" || (leaver && sensitive === "warn");
    const destOf = (r: Row): Dest => {
      if (undo) return { ws: teamId, user: "", event: leaver ? "unshared" : "shared" };
      if (!intoTeam) return home(r);
      let tags: unknown = [];
      try { tags = JSON.parse(r.tags ?? "[]"); } catch { /* checked on the text alone */ }
      return findSecret(cfg!, r.content, tags, r.source) || (blocked && findSensitive(r.content, tags, r.source)) ? home(r) : { ws: claim.target, user: "", event: "shared" };
    };
    // Checked again inside the write, never trusted from the read above: the claim is still this one, and the
    // destination is still a live team, or still the personal memory of someone not removed. Plain `?`, since
    // moveStatements appends these bindings after its own.
    const guard = (d: Dest) => ({
      sql: `EXISTS (SELECT 1 FROM workspaces g WHERE g.id = ? AND ${claimed("g.deleting", "nonce")} = ?) AND `
        + (undo ? "1" : d.user ? `${homeOf("?")} = ?` : `EXISTS (SELECT 1 FROM workspaces t WHERE t.id = ? AND t.kind = 'company' AND t.deleting = '')`),
      bindings: undo ? [teamId, claim.nonce] : d.user ? [teamId, claim.nonce, d.user, d.ws] : [teamId, claim.nonce, d.ws],
    });

    // And into a team only as it was checked: one that was changed since is left for the next chunk, which checks it again. The time
    // of its last change and its size stand for the text (as in buildGuardedSnapshotMany), which would be sent three times for each note.
    const asChecked = (r: Row, d: Dest, live: boolean) => !intoTeam || d.event !== "shared" ? guard(d) : {
      sql: `${guard(d).sql} AND ` + (live
        // scope-exempt: by-id: one note read above, in the locker being drained
        // validity: any: every note in it moves, whatever its dates
        ? `EXISTS (SELECT 1 FROM entries c WHERE c.id = ? AND COALESCE(c.updated_at, c.created_at) = ? AND octet_length(c.content) = ? AND c.tags IS ? AND c.source IS ? AND (c.when_label IS ? OR c.when_label IS NULL))`
        // scope-exempt: by-id: one trash row read above, in the locker being drained
        : `EXISTS (SELECT 1 FROM entries_trash c WHERE c.id = ? AND c.nonce IS ?)`),
      bindings: [...guard(d).bindings, r.id, ...(live ? [r.changed, r.size, r.tags ?? null, r.source ?? null, r.when_label ?? null] : [r.nonce ?? null])],
    };

    // The chunk shrinks to what its restamps can afford (one D1 read, and a getByIds and an upsert per 20 vectors,
    // each); always at least one memory, whose restamp, if it cannot be afforded, is redone the slow way below.
    let budget = TEAM_DELETE_CHUNK_SUBREQUESTS - CHUNK_OVERHEAD - (merge ? MERGE_OVERHEAD : 0);
    let chosen: Row[] = [];
    let passed: Row | undefined;
    let staying = 0;
    for (const r of memories) {
      if (leaver && merge && destOf(r).ws !== claim.target) { passed = r; staying++; continue; }
      const ids = vectorIdsOf(r.vector_ids);
      const cost = ids.length ? 1 + 2 * Math.ceil(ids.length / VECTORIZE_GET_BY_IDS_BATCH) : 0;
      if (chosen.length && cost > budget) break;
      chosen.push(passed = r);
      budget -= cost;
    }
    let history: Checked[] = [];
    if (merge && !leaver) {
      const all = [...chosen, ...trash];
      const arriving = all.filter((r) => destOf(r).ws === claim.target);
      const read = (part: Checked | undefined, notes: Row[]) => readHistory(env, from, part, notes, cfg!, blocked, some(MERGE_HISTORY_BYTES));
      const { checked, done } = await read(claim.hist, arriving);
      const fit = done < arriving.length ? all.indexOf(arriving[done]) : all.length;
      if (!fit) {
        // The first note alone has more than one read may bring: this chunk only reads on, and a later one moves it with all of it.
        let [part] = checked;
        for (let reads = some(MERGE_HISTORY_READS); ; [part] = (await read(part, arriving.slice(0, 1))).checked) {
          await historyRead(env, teamId, claim, part);
          rowsWritten++;
          if (!part[2] || !--reads) break;
        }
        if (++chunks >= (opts.chunks ?? 1)) break;
        continue;
      }
      history = checked.filter((c) => arriving.slice(0, done).some((r) => r.id === c[0]));
      trash = trash.slice(0, Math.max(0, fit - chosen.length));
      chosen = chosen.slice(0, fit);
    }
    const twins = merge && !leaver ? await twinsAmong(env, claim, chosen.filter((r) => destOf(r).ws === claim.target).map((r) => r.id)) : new Map<string, string>();
    const owed: Owed[] = chosen.filter((r) => vectorIdsOf(r.vector_ids).length).map((r) => ({ id: r.id, vectorIds: r.vector_ids!, to: destOf(r).ws }));
    // Expires, so a note no call could read never outlives the team; reconcile() covers its work from D1 anyway.
    if (owed.length) await env.OAUTH_KV.put(owedKey, JSON.stringify(owed), { expirationTtl: OWED_TTL_SECONDS });

    const channel = channelOf(claim);
    const statements: D1PreparedStatement[] = [];
    for (const r of chosen) {
      const d = destOf(r);
      // A date label that holds a key, which no team may be shown (writableLabel), is dropped on the way in, as moveEntry does.
      const dropLabel = !undo && d.event === "shared" && (writableLabel(cfg!, r.when_label) !== (r.when_label ?? null) || (blocked && !!findSensitive(r.when_label)));
      // Its history follows in finish() (to: "authors" only), not now: while the claim is pending no history becomes newly readable.
      statements.push(...moveStatements(env, { id: r.id, from, to: d.ws, event: d.event, change: { actorId: claim.by, channel }, dropLabel }, asChecked(r, d, true)));
    }
    for (const t of trash) {
      const d = destOf(t);
      const claimGuard = asChecked(t, d, false);
      const g = {
        sql: `${claimGuard.sql} AND NOT ${keptFromMovingSql("entries_trash")}`,
        bindings: [...claimGuard.bindings, ...keptFromMovingBindings(t.id, d.ws)],
      };
      // The same move event a memory gets, marked as a trash row (not counted as moved): with to: "authors" finish()
      // restamps the history by it, and the history view reads past it once the team is gone.
      // when_label is not label-checked on to: "team" (as a memory's is above): restoreTrashed drops a label that holds
      // a key (trash.ts), and nothing else returns a trash row's label to anyone.
      statements.push(env.DB.prepare(
        `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at)
         SELECT ?, t.id, ?, ?, json_object('workspaceId', ?, 'fromWorkspaceId', t.workspace_id, 'channel', ?, 'trash', 1), ?
           FROM entries_trash t WHERE t.id = ? AND t.workspace_id = ? AND (${g.sql})`,
      ).bind(crypto.randomUUID(), claim.by, d.event, d.ws, channel, Date.now(), t.id, from, ...g.bindings));
      // hold: asks (g)
      // Restore reads row_json, not the column, so both move. edges_json's copies of the team's edges too.
      statements.push(env.DB.prepare(
        `UPDATE entries_trash SET workspace_id = ?,
                row_json = CASE WHEN json_valid(row_json) THEN json_set(row_json, '$.workspace_id', ?) ELSE row_json END,
                edges_json = CASE WHEN json_valid(edges_json) THEN (SELECT json_group_array(json_replace(j.value, '$.workspace_id',
                    CASE WHEN json_extract(j.value, '$.workspace_id') = ? THEN ? ELSE json_extract(j.value, '$.workspace_id') END)) FROM json_each(edges_json) j) ELSE edges_json END
          WHERE id = ? AND workspace_id = ? AND (${g.sql})`,
      ).bind(d.ws, d.ws, from, d.ws, t.id, from, ...g.bindings));
    }
    /** Where the statements that take a doubled note out again end. */
    const gone = new Map<string, number>();
    let follows = -1;
    if (merge && leaver) {
      // As when a note is shared: what it said before stays in My Locker. Only once all of these moved, or one that did not would be passed by and lost.
      // validity: any: a note that did not move, whatever its dates
      statements.push(env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.next', json_array(?3, ?4), '$.left', MAX(0, ${claimed("deleting", "left")} - ?5)) WHERE id = ?1 AND ${OURS}
          AND (SELECT COUNT(*) FROM entries e WHERE e.workspace_id = ?1 AND e.id IN (SELECT value FROM json_each(?6))) = 0`)
        .bind(teamId, claim.nonce, passed!.created_at, passed!.id, chosen.length + staying, JSON.stringify(chosen.map((r) => r.id))));
    } else if (merge) {
      follows = statements.push(historyFollows(env, from, claim.target, history)) - 1;
      statements.push(unparkEdits(env, claim.target, chosen.map((r) => r.id).filter((id) => !twins.has(id))));
      // In the order they moved in: an undo goes back through it.
      for (const { id } of chosen) if (twins.has(id)) gone.set(id, statements.push(...twinStatements(env, from, claim, id, twins.get(id)!)) - 1);
    }
    if (returning) {
      statements.push(historyReturns(env, claim, teamId, returning.map((r) => r.id)), ...returning.filter((r) => r.reason === "merged").flatMap((r) => twinReturns(env, claim, teamId, r.id, r.nonce!)));
      statements.push(unparkEdits(env, teamId, returning.map((r) => r.id)));
      const last = returning[returning.length - 1];
      statements.push(env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.pos', json_array(?3, ?4), '$.left', MAX(0, ${claimed("deleting", "left")} - ?5)) WHERE id = ?1 AND ${OURS}`)
        .bind(teamId, claim.nonce, last.at, last.ev, returning.length));
    }
    const toOwner = undo || leaver ? [] : [...chosen, ...trash].filter((r) => !r.home && destOf(r).ws === roots.ownerPersonalWorkspaceId);
    if (toOwner.length) statements.push(...await ownerGotNotes(env, teamId, claim, roots, toOwner.map((r) => r.id)));
    // Queued before they go to the trash, as nothing looks for a doubled note's vectors there. The queue passes by one that stays.
    const queued = await queueVectorsAhead(env, chosen.filter((r) => gone.has(r.id)).map((r) => ({ entryId: r.id, vectorIds: vectorIdsOf(r.vector_ids) })));
    const results = await env.DB.batch(statements);
    // moveStatements' second statement (the entries UPDATE) says whether that memory moved; three per memory.
    const landed = chosen.filter((_, i) => changedRows(results[3 * i + 1]) > 0);
    moved += landed.length;
    remaining -= staying + landed.length + trash.filter((_, i) => changedRows(results[3 * chosen.length + 2 * i + 1]) > 0).length;
    rowsWritten += estimate + (follows < 0 ? 0 : changedRows(results[follows]));
    chunks++;

    // First, while nothing after the commit can stop it: a retry reads only what is still in the team, so it could
    // not find these destinations again.
    if (opts.ctx) {
      const touched = [...new Set([...landed, ...(returning ?? []).filter((r) => r.reason === "merged")].filter((r) => (r.tags ?? "").includes('"standing:active"')).map((r) => destOf(r).ws))];
      // Destinations only: a rebuild for the team itself would write standing:v1:<team> again after it is deleted.
      if (touched.length) standingTouched(env, opts.ctx, cfg ??= await resolveConfig(env), touched);
    }

    // Awaited, so a finished deletion never claims memories recall cannot find yet.
    // One that went to the trash because the other locker had it already: its vectors go, as when a note is forgotten.
    const doubled = landed.filter((r) => gone.has(r.id) && changedRows(results[gone.get(r.id)!]) > 0);
    try {
      const { done } = await deleteEntryVectors(env, doubled.map((r) => ({ entryId: r.id, vectorIds: vectorIdsOf(r.vector_ids) })), { maxIds: VECTORIZE_DELETE_MAX_IDS_PER_CALL });
      if (queued && done) await env.OAUTH_KV.delete(queued);
    } catch (e) {
      console.error("Deleting the vectors of doubled notes failed; the nightly run tries again (non-fatal):", e);
    }
    const landedIds = new Set(landed.filter((r) => !doubled.includes(r)).map((r) => r.id));
    // A Vectorize call that threw keeps the note: the next call's settleOwed retries it.
    const retry = await restampOwed(env, owed.filter((o) => landedIds.has(o.id)), budget >= 0);
    if (owed.length && !retry) await env.OAUTH_KV.delete(owedKey);
    threw ||= retry;
    spare = Math.max(0, budget);
  }
  const stuck = threw && lastClaim ? { lastError: VECTORIZE_STUCK, stuckSince: lastClaim.stuckSince ?? Date.now() } : undefined;
  // One D1 write, only when this call is stuck or clears what a stuck call left on the claim.
  if (lastClaim && (stuck || lastClaim.stuckSince !== undefined)) {
    await noteStuck(env, teamId, lastClaim.nonce, stuck);
    rowsWritten += 1;
  }
  return { done: false, remaining: Math.max(0, remaining), moved, rowsWritten, ...(stuck && { stuck }) };
}

/** Records on the claim that Vectorize kept a call from finishing, or clears that record once a call went through. */
async function noteStuck(env: Env, team: string, nonce: string, stuck: DrainResult["stuck"]): Promise<void> {
  // Diagnostic only: a failed write must not fail the drain call that already did its work.
  try {
    await (stuck
      ? env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.lastError', ?3, '$.stuckSince', ?4) WHERE id = ?1 AND ${OURS}`)
        .bind(team, nonce, stuck.lastError, stuck.stuckSince)
      : env.DB.prepare(`UPDATE workspaces SET deleting = json_remove(deleting, '$.lastError', '$.stuckSince') WHERE id = ?1 AND ${OURS}`)
        .bind(team, nonce)
    ).run();
  } catch (e) {
    console.error("Recording the team deletion's stuck state failed (non-fatal):", e);
  }
}

/** What an undo puts back next, as much as one call can restamp in the index (as the drain does below, always at least one), in order. */
async function returnable(env: Env, team: string, claim: Claim, limit: number): Promise<ReturnRow[]> {
  const rows = await toReturn(env, team, claim, limit);
  let budget = TEAM_DELETE_CHUNK_SUBREQUESTS - CHUNK_OVERHEAD;
  const end = rows.findIndex((r, i) => {
    const ids = r.live ? vectorIdsOf(r.vector_ids) : [];
    const cost = ids.length ? 1 + 2 * Math.ceil(ids.length / VECTORIZE_GET_BY_IDS_BATCH) : 0;
    if (i && cost > budget) return true;
    budget -= cost;
    return false;
  });
  return end < 0 ? rows : rows.slice(0, end);
}

/**
 * Restamps each moved memory's vectors with its new workspace. One that fails (or that the chunk could not
 * afford) goes the existing retry path: the old ids are queued for the pending-delete drain (vectorize/batch.ts), which
 * leaves them, and keeps them queued, while the row still lists them, and then its vector_ids is emptied, so the nightly vectorize-pending pass
 * re-embeds it under its new workspace and recall catches up. One whose Vectorize call threw is left as it is, for a retry
 * (returns true): an outage is not a reason to re-embed.
 */
async function restampOwed(env: Env, owed: Owed[], affordable: boolean): Promise<boolean> {
  const failed: Owed[] = [];
  let retry = false;
  for (const o of owed) {
    if (!affordable) { failed.push(o); continue; }
    const res = await restampVectors(env, vectorIdsOf(o.vectorIds).map((v): [string, string] => [v, o.to]));
    if (res.threw.size) retry = true;
    else if (res.failed.size) failed.push(o);
  }
  if (!failed.length) return retry;
  await persistPendingVectorDeletes(env, failed.map((o) => ({ entryId: o.id, vectorIds: vectorIdsOf(o.vectorIds) })));
  await env.DB.batch(failed.map((o) => env.DB.prepare(
    // versioning: exempt: vector bookkeeping, the nightly vectorize-pending pass re-embeds the row as it is
    // scope-exempt: by-id: a memory this drain just moved, still where it moved it and with the vectors it had
    `UPDATE entries SET vector_ids = '[]' WHERE id = ? AND workspace_id = ? AND vector_ids = ?`,
  ).bind(o.id, o.to, o.vectorIds)));
  return retry;
}

/**
 * Before the finish: every memory this deletion moved gets its vectors stamped with where it is now, read from D1
 * (its move events), not from the owed notes, which a finisher may not see yet (KV is eventually consistent) or
 * cannot read. Idempotent: a vector already stamped is not written again. A page per call within `allowance`
 * subrequests; the position is kept in the claim under its nonce. A late arrival's move event sorts after the
 * position, so the next empty pass reaches it. Returns done once every move event has been passed.
 */
async function reconcile(env: Env, team: string, claim: Claim, allowance: number, fresh: boolean, some: (n: number) => number): Promise<{ done: boolean; rowsWritten: number; threw?: boolean }> {
  const [at, id] = claim.rec ?? [0, ""];
  // The reset path's batch and queue write, and the position's write.
  const budget = allowance - 4;
  // What a page of memories with one vector each could cost at most: a parent read per RESTAMP_PARENTS_PER_READ,
  // a getByIds and an upsert per VECTORIZE_GET_BY_IDS_BATCH vectors, across every memory and workspace at once.
  const cost = (vectors: number, memories: number) =>
    Math.ceil(memories / RESTAMP_PARENTS_PER_READ) + 2 * Math.ceil(vectors / VECTORIZE_GET_BY_IDS_BATCH);
  let page = 1;
  while (cost(page + 1, page + 1) <= budget) page++;
  // A page can be 400 notes, far more than a chunk: once a chunk was too much, no more than that.
  if (some(TEAM_DELETE_CHUNK) < TEAM_DELETE_CHUNK) page = Math.min(page, some(TEAM_DELETE_CHUNK));
  const { results } = await env.DB.prepare(
    // scope-exempt: team deletion: memories this deletion moved, found by its own move events, restamped where they are
    // validity: any: a moved memory's vectors are restamped whatever its dates
    `SELECT x.created_at AS at, x.id AS ev, e.id, e.workspace_id, e.vector_ids FROM entry_events x JOIN entries e ON e.id = x.entry_id
      WHERE x.actor_id = ?2 AND x.created_at >= MAX(?3, ?4) AND (x.created_at > ?4 OR (x.created_at = ?4 AND x.id > ?5))
        AND x.event IN ('shared', 'unshared') AND json_extract(x.payload, '$.channel') = ?6
        AND json_extract(x.payload, '$.fromWorkspaceId') = ?1 AND json_extract(x.payload, '$.trash') IS NULL
        AND e.vector_ids <> '[]'
      ORDER BY x.created_at, x.id LIMIT ?7`,
  ).bind(claim.as === "undo" ? claim.target : team, claim.by, claim.at, at, id, channelOf(claim), page).all<{ at: number; ev: string; id: string; workspace_id: string; vector_ids: string }>();
  const rows = results ?? [];
  if (!rows.length) return { done: true, rowsWritten: 0 };
  const chosen: typeof rows = [];
  let vectors = 0;
  for (const r of rows) {
    const n = vectorIdsOf(r.vector_ids).length;
    if (cost(vectors + n, chosen.length + 1) > budget) break;
    chosen.push(r);
    vectors += n;
  }
  const owed = (rs: typeof rows): Owed[] => rs.map((r) => ({ id: r.id, vectorIds: r.vector_ids, to: r.workspace_id }));
  let slow: typeof rows;
  if (chosen.length) {
    // One pass over every chosen memory's vectors, each stamped with its own memory's workspace.
    const { failed, threw } = await restampVectors(env, chosen.flatMap((r) => vectorIdsOf(r.vector_ids).map((v): [string, string] => [v, r.workspace_id])));
    // Vectorize trouble: nothing is reset and the position stays, so a later pass retries the whole page.
    if (threw.size) return { done: false, rowsWritten: 0, threw: true };
    slow = chosen.filter((r) => vectorIdsOf(r.vector_ids).some((v) => failed.has(v)));
  } else if (fresh) {
    // One a whole fresh chunk cannot afford goes the slow way, as the move chunk does.
    chosen.push(rows[0]);
    slow = chosen;
  } else {
    return { done: false, rowsWritten: 0 };
  }
  // What could not be restamped is re-embedded where it is now (restampOwed's reset path).
  if (slow.length) await restampOwed(env, owed(slow), false);
  const last = chosen[chosen.length - 1];
  await env.DB.prepare(`UPDATE workspaces SET deleting = json_set(deleting, '$.rec', json_array(?3, ?4)) WHERE id = ?1 AND ${OURS}`)
    .bind(team, claim.nonce, last.at, last.ev).run();
  return { done: chosen.length === rows.length && rows.length < page, rowsWritten: 1 + slow.length };
}

/**
 * Restamps what a call owed when it stopped before Vectorize: only rows still where it sent them. A note any of
 * whose memories is still in the team belongs to a call whose move batch has not landed yet, and is kept.
 * `threw`: a Vectorize call did (its note is kept). `left`: once a chunk was too much for a run, no more than that is
 * settled in one, and what is left is written back, or every run would start on the whole note again and end in it.
 */
async function settleOwed(env: Env, team: string, some = (n: number) => n): Promise<{ threw: boolean; left: boolean }> {
  let threw = false;
  let budget = some(TEAM_DELETE_CHUNK) < TEAM_DELETE_CHUNK ? some(TEAM_DELETE_CHUNK) : Infinity;
  const { keys } = await env.OAUTH_KV.list({ prefix: owedPrefix(team) });
  for (const { name } of keys) {
    let raw: string | null;
    // A read that failed is not an empty note: it stays for a later call (and reconcile() covers its work from D1).
    try { raw = await env.OAUTH_KV.get(name); } catch { continue; }
    let owed: Owed[] = [];
    try { owed = JSON.parse(raw ?? "[]"); } catch { /* not JSON: nothing to settle */ }
    if (owed.length) {
      if (!budget) return { threw, left: true };
      const { results } = await env.DB.prepare(
        // scope-exempt: by-id: memories this drain moved, checked against where it moved them
        // validity: any: a moved memory's vectors are restamped whatever its dates
        `SELECT id, workspace_id, vector_ids FROM entries WHERE id IN (SELECT value FROM json_each(?))`,
      ).bind(JSON.stringify(owed.map((o) => o.id))).all<{ id: string; workspace_id: string; vector_ids: string }>();
      const now = new Map((results ?? []).map((r) => [r.id, r]));
      if (owed.some((o) => now.get(o.id)?.workspace_id === team)) continue;
      // A Vectorize call that threw keeps the note for a later call.
      const later = owed.slice(budget);
      if (await restampOwed(env, owed.slice(0, budget).filter((o) => now.get(o.id)?.workspace_id === o.to && now.get(o.id)?.vector_ids === o.vectorIds), true)) {
        threw = true;
        continue;
      }
      if (later.length) {
        await env.OAUTH_KV.put(name, JSON.stringify(later), { expirationTtl: OWED_TTL_SECONDS });
        return { threw, left: true };
      }
      budget -= owed.length;
    }
    await env.OAUTH_KV.delete(name);
  }
  return { threw, left: false };
}

/** The total a finished deletion moved, from its last audit row, or null when there is none. */
async function finishedMoved(env: Env, team: string): Promise<number | null> {
  const row = await env.DB.prepare(
    `SELECT json_extract(payload, '$.moved') AS moved FROM admin_events WHERE event = 'team_delete_finished' AND workspace_id = ? LIMIT 1`,
  ).bind(team).first<{ moved: number }>();
  return row ? Number(row.moved) : null;
}

/**
 * Once no memory or trash row is left: history the team stamped on memories it no longer holds, the projects,
 * then one batch that deletes everything else the team holds and the team itself, all guarded on the team being
 * empty. Returns the total moved when the team is gone, else null.
 *
 * History: with to: "authors" each moved memory's team-era versions follow it, so its author keeps their edits.
 * With to: "team" nothing is restamped, exactly like a normal move: the target team sees history from the move on,
 * never the deleted team's era (it may hold text someone edited out), so those versions are deleted.
 */
async function finish(env: Env, team: string, claim: Claim): Promise<{ moved: number | null; rowsWritten: number }> {
  const results = await env.DB.batch([
    env.DB.prepare(
      // scope-exempt: team deletion: history of memories this drain moved goes where the drain sent each one,
      // read from its own move event (by entry id), never from where the memory happens to be now
      // validity: any: history follows its memory, whatever its dates. hold: asks
      `UPDATE entry_versions SET workspace_id = (SELECT json_extract(x.payload, '$.workspaceId') FROM entry_events x
            WHERE x.entry_id = entry_versions.entry_id AND x.event IN ('shared', 'unshared')
              AND json_extract(x.payload, '$.channel') = ?3 AND json_extract(x.payload, '$.fromWorkspaceId') = ?1 LIMIT 1)
        WHERE ?4 = 'authors' AND id IN (SELECT v.id FROM entry_versions v WHERE v.workspace_id = ?1
            AND EXISTS (SELECT 1 FROM entry_events x WHERE x.entry_id = v.entry_id AND x.event IN ('shared', 'unshared')
              AND json_extract(x.payload, '$.channel') = ?3 AND json_extract(x.payload, '$.fromWorkspaceId') = ?1) AND NOT ${keptNoteSql("v.entry_id")} LIMIT ?2)`,
    ).bind(team, TEAM_DELETE_VERSION_ROWS, channelOf(claim), claim.to),
    // History the team stamped on memories this drain did not move (they left it earlier, or exist nowhere), and
    // with to: "team" on the ones it did move too. Deleted, never restamped: that would show the team's edits to the
    // memory's new readers. Up to the newest such row, oldest first, as member removal does, so no chain keeps a gap.
    env.DB.prepare(
      // scope-exempt: team deletion: history rows the team stamped, by the team's own id
      // validity: any: history goes with the team, whatever its memory's dates. hold: asks
      `DELETE FROM entry_versions WHERE id IN (
         SELECT v.id FROM entry_versions v
          WHERE v.entry_id IN (SELECT w.entry_id FROM entry_versions w WHERE w.workspace_id = ?1)
            AND v.seq <= (SELECT MAX(w.seq) FROM entry_versions w WHERE w.entry_id = v.entry_id AND w.workspace_id = ?1)
            AND (?4 <> 'authors' OR NOT EXISTS (SELECT 1 FROM entry_events x WHERE x.entry_id = v.entry_id AND x.event IN ('shared', 'unshared')
              AND json_extract(x.payload, '$.channel') = ?3 AND json_extract(x.payload, '$.fromWorkspaceId') = ?1))
            AND NOT ${keptNoteSql("v.entry_id")}
          ORDER BY v.seq LIMIT ?2)`,
    ).bind(team, TEAM_DELETE_VERSION_ROWS, channelOf(claim), claim.to),
    // Into a team: the same project id, unless the target already has one. Either way the team's own rows go.
    env.DB.prepare(
      `INSERT OR IGNORE INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at)
       SELECT id, ?3, name, description, aliases, status, created_at, updated_at FROM projects WHERE workspace_id = ?1 AND ?3 <> '' AND ${OURS}`,
    ).bind(team, claim.nonce, claim.to === "team" && !claim.as ? claim.target : ""),
    env.DB.prepare(`DELETE FROM projects WHERE workspace_id = ?1 AND ${OURS}`).bind(team, claim.nonce),
    // Anything a write that raced the claim could have added since.
    env.DB.prepare(`${TURN_PERSONAL} AND ${EMPTY}`).bind(team, claim.nonce),
    env.DB.prepare(`DELETE FROM memberships WHERE workspace_id = ?1 AND ${EMPTY} AND ${OURS}`).bind(team, claim.nonce),
    env.DB.prepare(`UPDATE users SET default_team = '' WHERE default_team = ?1 AND ${EMPTY} AND ${OURS}`).bind(team, claim.nonce),
    env.DB.prepare(
      // scope-exempt: team deletion: edges still stamped with the team once every memory has left it. hold: asks (EMPTY)
      `DELETE FROM edges WHERE workspace_id = ?1 AND ${EMPTY} AND ${OURS}`,
    ).bind(team, claim.nonce),
    env.DB.prepare(`DELETE FROM recall_log WHERE workspace_id = ?1 AND ${EMPTY} AND ${OURS}`).bind(team, claim.nonce),
    env.DB.prepare(`DELETE FROM entry_counts WHERE workspace_id = ?1 AND ${EMPTY} AND ${OURS}`).bind(team, claim.nonce),
    // The claim revoked these; the team's id comes out of their lists too.
    env.DB.prepare(
      `UPDATE export_tokens SET team_ids = (SELECT json_group_array(value) FROM json_each(export_tokens.team_ids) WHERE value <> ?1)
        WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(export_tokens.team_ids) THEN export_tokens.team_ids ELSE '[]' END) WHERE value = ?1)
          AND ${EMPTY} AND ${OURS}`,
    ).bind(team, claim.nonce),
    env.DB.prepare(
      // Counted once, here: every memory this deletion moved has exactly one move event out of the team.
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?4, '', ?1, 'team_delete_finished', json_object('moved', (SELECT COUNT(DISTINCT x.entry_id) FROM entry_events x
                WHERE x.event IN ('shared', 'unshared') AND json_extract(x.payload, '$.channel') = ?5
                  AND json_extract(x.payload, '$.fromWorkspaceId') = ?1 AND json_extract(x.payload, '$.trash') IS NULL)), ?6
        WHERE ${EMPTY} AND ${OURS}
       RETURNING json_extract(payload, '$.moved') AS moved`,
    ).bind(team, claim.nonce, crypto.randomUUID(), claim.by, channelOf(claim), Date.now()),
    env.DB.prepare(`DELETE FROM locker_move_twins WHERE move_id = ?2 AND ${EMPTY} AND ${OURS}`).bind(team, claim.nonce),
    // A merge that can no longer be undone: only its names and dates stay.
    env.DB.prepare(`UPDATE locker_moves SET state = 'final', detail = json_patch('{}', json_object('backup', json_extract(detail, '$.backup'))) WHERE id = ?2 AND ${EMPTY} AND ${OURS}`).bind(team, claim.nonce),
    // hold: asks (EMPTY), for the skills that go with the team too
    // Last: its triggers take the team's webhooks, approval requests and capsule revision with it.
    env.DB.prepare(`DELETE FROM workspaces WHERE id = ?1 AND ${EMPTY} AND ${claimed("deleting", "nonce")} = ?2`).bind(team, claim.nonce),
  ]);
  const rowsWritten = results.reduce((n, r) => n + changedRows(r), 0);
  if (!changedRows(results[results.length - 1])) return { moved: null, rowsWritten };
  // Every memory has left, so every owed note settles now; then the team's own keys go.
  await settleOwed(env, team);
  await Promise.all([standingKvKey(team), nightSummaryKey(team), resurfaceStateKey(team), tagVocabularyKey(team)]
    .map((key) => env.OAUTH_KV.delete(key)));
  const moved = (results[results.length - 4].results?.[0] as { moved?: number } | undefined)?.moved;
  return { moved: Number(moved ?? 0), rowsWritten };
}
