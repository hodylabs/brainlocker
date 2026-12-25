/**
 * Requests to put a memory in a team that reviews what it is given, or to change one already there.
 *
 * The memory itself stays where it is: a shared one in its author's personal memory, an edited one in
 * the team with its old text. Only the request holds the text to review, until it is decided. What an edit
 * proposed stays a while longer for its author when it was not approved (the table's CHECK), while the memory is
 * in that team and they are on it. Whatever else ends a request, such as new text, a move, a delete, or the author
 * leaving, does it through the triggers in db/schema.sql, in the same write.
 *
 * What is approved is what the approver saw: the queue returns a `version` over every column in
 * SEEN_COLUMNS and the text, approving sends it back, and the claim compares those same columns in SQL.
 */
import { cameWithCode } from "../email-codes/limits";
import { lockerClosedSql } from "../lib/lockers";
import { noteRead } from "../access-log/log";
import type { Env } from "../env";
import { resolveConfig, type Config } from "../config";
import { MAX_PENDING_PER_PERSON, MAX_PENDING_PER_TEAM, WRITE_CAS_ATTEMPTS } from "../constants";
import { appendSuffix, APPEND_SCORE_CONTEXT_CHARS, discardUpload, editedEntry, reembedOrDegrade, retireReplacedVectors, type StoredEntry } from "../capture/store";
import { moveStatements, restampVectorWorkspace } from "../capture/share";
import { inferEdgesOnWrite } from "../graph/edges";
import { neighborsFromVectorQuery } from "../graph/traverse";
import type { AdminEventName } from "../lib/admin-audit";
import type { ChangeContext } from "../lib/audit";
import { hashToken, type Identity } from "../lib/identity";
import { assertLockerOpen, FOREIGN_TEAM_MESSAGE, openTeams, scopeWhere, ScopeWriteError } from "../lib/scope";
import { changedRows, listTeamWorkspaces, TeamAdminError } from "../lib/team-admin";
import { teamRoleOf, teamUnavailable } from "../lib/team-policy";
import { tagsAfterAppend, withoutStaleAsOf } from "../memory/stale";
import { arrivedSql } from "../memory/history";
import { buildCasGuard, Params, pruneStatement, snapshotStatement } from "../memory/versions";
import { withVolatility, type Volatility } from "../memory/volatility";
import { dashboardLink } from "../notify/link";
import { noticeStatements, sendSoon } from "../notify/outbox";
import { approvalsPossible, passkeysMayApprove, tokensMayApprove } from "../oauth/sign-in-settings";
import { findUnseen } from "./unseen";
import { autoCreateProject } from "../projects/autocreate";
import { countMcpWritesInWindow } from "../quarantine/burst";
import { holdDecision } from "../quarantine/hold";
import { scoreWrite } from "../quarantine/score";
import { holdReasonPhrase, isHeld, notHeldSqlFor, NOT_HELD_SQL, type HoldReason } from "../quarantine/tags";
import { SecretRefusedError } from "../secrets/detect";
import { findSecret, refuseSecretInAppend, refuseSecrets, refuseSecretsFor, writableLabel } from "../secrets/guard";
import {
  findSensitive, labelIsSensitive, recordSavedAnyway, refuseSensitive, sensitiveInEdit, SensitiveWarningError, type SensitiveKind,
  type Confirmation,
} from "../secrets/sensitive";
import { standingTouched } from "../standing/cache";
import { isCapsuleTag, PROJECT_TAG_PREFIX, withUserEditMarker } from "../tags/system";
import { STANDING_TAG } from "../tags/t7";
import { rememberTags } from "../tags/vocabulary";

export type RequestStatus = "pending" | "approved" | "rejected" | "withdrawn" | "closed";
export type DecisionResult =
  | { status: "approved" | "rejected" | "withdrawn" }
  /** The memory is not what the approver saw. Look at it again, or it was withdrawn because its text changed. */
  | { status: "changed" }
  | { status: "dismissed" }
  | { status: "already_decided"; decision: RequestStatus }
  | { status: "not_found" };

export type NewRequest = { entryId: string; teamId: string; channel: "rest" | "mcp"; confirmSensitive?: Confirmation } & (
  | { kind: "share" }
  /** `content` is the whole new text, or with `append` only what is added. */
  | { kind: "edit"; content: string; append?: boolean; tags?: string[]; volatility?: Volatility }
);

/**
 * The links that go to the team with a shared memory, as one text to compare: those to a memory in a team, or to
 * one that waits for this team too. One to anything else stays out of sight, and an approver sees it when that
 * memory is shared. Reads `r` (the request) and `e` (its memory).
 */
// scope-exempt: by-id: the far ends of this memory's links. Only listRequests turns one into words, and only where the approver may read it
// validity: any: a link is part of what is shared, whatever the dates at its other end
const LINKS_SQL = `(SELECT json_group_array(json_array(id, type, from_this, other, place)) FROM (
    SELECT g.id, g.type, g.source_id = e.id AS from_this, o.id AS other, o.workspace_id AS place
      FROM edges g JOIN entries o ON o.id = CASE WHEN g.source_id = e.id THEN g.target_id ELSE g.source_id END
     WHERE (g.source_id = e.id OR g.target_id = e.id) AND o.id <> e.id
       AND (EXISTS (SELECT 1 FROM workspaces ow WHERE ow.id = o.workspace_id AND ow.kind = 'company')
         OR EXISTS (SELECT 1 FROM share_requests s WHERE s.entry_id = o.id AND s.status = 'pending' AND s.kind = 'share' AND s.team_id = r.team_id))
     ORDER BY g.id))`;
type Link = [id: string, type: string, fromThis: number, other: string, place: string];

/** The columns of a memory that change what it says or how far it reaches. The text is compared beside them. */
const SEEN_COLUMNS = [
  "tags", "source", "actor_id", "workspace_id", "when_at", "when_kind", "when_source", "when_label", "valid_from", "valid_until",
] as const;
type Seen = Record<(typeof SEEN_COLUMNS)[number], string | number | null>;
interface TagChanges { add: string[]; remove: string[] }

const MAX_REASON_CHARS = 1000;
const PAGE = 20;
/** How long a decided request stays, on its author's list and in the table. */
const DECIDED_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

const SIGN_IN_MESSAGE = "Sign in to the dashboard to approve";
const HELD_MESSAGE = "This memory is held. Release it first, then share it.";

const parseTags = (raw: unknown): string[] => {
  try { return JSON.parse(String(raw ?? "[]")) as string[]; } catch { return []; }
};

export const ACTIVE = (u: string) => `${u}.suspended = 0 AND (${u}.removed_at IS NULL OR ${u}.removed_at = 0)`;
/** The person may approve for the team now. In every sharing mode: an approver may add to the team in all of them. */
export const approverSql = (team: string, person: string) =>
  `EXISTS (SELECT 1 FROM memberships am JOIN users a ON a.id = am.user_id JOIN workspaces aw ON aw.id = am.workspace_id AND aw.kind = 'company'
            WHERE am.workspace_id = ${team} AND a.id = ${person} AND ${ACTIVE("a")} AND (a.role = 'admin' OR am.role IN ('approver', 'owner')))`;
/** The person who asked is active and still on the team. */
const requesterSql = (team: string, person: string) =>
  `EXISTS (SELECT 1 FROM memberships rm JOIN users ru ON ru.id = rm.user_id JOIN workspaces rw ON rw.id = rm.workspace_id AND rw.kind = 'company'
            WHERE rm.workspace_id = ${team} AND ru.id = ${person} AND ${ACTIVE("ru")})`;

/**
 * True only after this attempt's own decision landed: another approver's, or the same person's second
 * click, has another decision_id. Every later statement of a batch carries it, a notice's `onlyIf` too.
 */
export const landed = (id: string, decisionId: string): { sql: string; bindings: unknown[] } =>
  ({ sql: "EXISTS (SELECT 1 FROM share_requests WHERE id = ? AND decision_id = ?)", bindings: [id, decisionId] });

function recordStatement(
  env: Env, event: Extract<AdminEventName, `share_${string}`>, actorId: string, requestId: string, onlyIf: { sql: string; bindings: unknown[] },
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
     SELECT ?, ?, CASE WHEN r.requester_id = ? THEN '' ELSE r.requester_id END, r.team_id, ?, json_object('teamId', r.team_id, 'kind', r.kind), ?
       FROM share_requests r WHERE r.id = ? AND (${onlyIf.sql})`,
  ).bind(crypto.randomUUID(), actorId, actorId, event, Date.now(), requestId, ...onlyIf.bindings);
}

const notSendable = (reason: HoldReason) =>
  new TeamAdminError(400, `This cannot be approved as it is: ${holdReasonPhrase(reason)}. Change the text and try again.`, "text_held");

/**
 * Every text the team would get, when it is asked for and again when it is approved. Hidden characters are looked for
 * in all of it, whatever its length, the hold threshold, or an earlier release: an approver cannot judge what does not show.
 */
function refuseUnpublishable(cfg: Readonly<Config>, t: { kind: "share" | "edit"; live: string; text: string; others: (string | number | null)[] }): void {
  // An edit to a memory that already holds a key is not what put it there, the same as any other edit.
  if (t.kind === "share" || !findSecret(cfg, t.live)) refuseSecretsFor(cfg, "share", t.text, t.others);
  if (findUnseen([t.text, ...t.others].filter((s): s is string => typeof s === "string")).refused) throw notSendable("hidden");
}

/** As above, for card numbers and the like. An edit answers only for what the note (`live`) does not have yet. A label is not among them: one that quotes a number is left out. */
function sensitiveInRequest(kind: "share" | "edit", live: { text: string; tags: string[]; source: string | null }, text: string, tags: string[]): SensitiveKind | null {
  return kind === "share" ? findSensitive(text, live.source, tags) : sensitiveInEdit(live, text, tags);
}

// ── Asking ────────────────────────────────────────────────────────────────

/**
 * Saves a request, or throws and saves none. The caller has checked that the team wants one
 * (teamWriteDecision); this checks the memory, the text and the limits.
 */
export async function submitRequest(env: Env, ctx: ExecutionContext | undefined, identity: Identity, input: NewRequest, attempt = 1): Promise<{ id: string }> {
  const { kind, entryId, teamId, channel } = input;
  if (!identity.companyWorkspaceIds.includes(teamId)) throw new TeamAdminError(400, FOREIGN_TEAM_MESSAGE);
  assertLockerOpen(identity, teamId);
  // A share starts in the person's own personal memory; only the author changes one in the team.
  const workspaceId = kind === "share" ? identity.personalWorkspaceId : teamId;
  const gone = new TeamAdminError(404, `No memory found with ID: ${entryId}`, "memory_gone");
  // validity: any: the one memory being asked about, whatever its dates: the approver is shown them
  const row = await env.DB.prepare(`SELECT content, tags, source, actor_id, when_label, (SELECT name FROM users WHERE id = ?) AS requester, (SELECT name FROM workspaces WHERE id = ?) AS team
       FROM entries WHERE id = ? AND workspace_id = ?`)
    .bind(identity.userId, teamId, entryId, workspaceId)
    .first<{ content: string; tags: string; source: string; actor_id: string; when_label: string | null; requester: string | null; team: string | null }>();
  if (!row || (kind === "edit" && row.actor_id !== identity.userId)) throw gone;
  const liveTags = parseTags(row.tags);
  if (isHeld(liveTags)) throw new TeamAdminError(400, HELD_MESSAGE, "memory_held");

  const cfg = await resolveConfig(env);
  let text = row.content;
  let changes: TagChanges | null = null;
  let scored = { content: row.content, tags: liveTags };
  let nextTags = liveTags;
  if (input.kind === "edit") {
    if (input.append) {
      const suffix = appendSuffix(input.content);
      refuseSecretInAppend(cfg, row.content, suffix);
      text = row.content + suffix;
      nextTags = tagsAfterAppend(liveTags);
      if (input.volatility) nextTags = withVolatility(nextTags, input.volatility);
      scored = { content: row.content.slice(-APPEND_SCORE_CONTEXT_CHARS) + input.content, tags: nextTags };
    } else {
      refuseSecrets(cfg, input.content, input.tags);
      const edited = editedEntry(liveTags, input.content, input.tags, input.volatility);
      if (!edited.tags) throw new TeamAdminError(409, "Entry changed while saving, try again", "changed");
      text = edited.content;
      nextTags = edited.tags;
      scored = { content: text, tags: nextTags };
    }
    nextTags = withUserEditMarker(nextTags);
    changes = { add: nextTags.filter(t => !liveTags.includes(t)), remove: liveTags.filter(t => !nextTags.includes(t)) };
    if (text === row.content && !changes.add.length && !changes.remove.length) {
      throw new TeamAdminError(400, "That is already what the memory says, so there is nothing to approve.", "nothing_to_approve");
    }
  }
  refuseUnpublishable(cfg, { kind, live: row.content, text, others: [writableLabel(cfg, row.when_label), row.source, ...nextTags] });
  // Nothing is in the locker yet, so there is nothing to record: whoever approves it answers for themselves.
  await refuseSensitive(env, teamId, sensitiveInRequest(kind, { text: row.content, tags: liveTags, source: row.source }, text, nextTags), input.confirmSensitive, "share");

  const score = scoreWrite({
    ...scored, source: row.source, channel,
    kind: kind === "share" ? "create" : input.kind === "edit" && input.append ? "append" : "update",
    // A share writes no text, so it is not one more write of a burst.
    mcpWritesInWindow: kind === "edit" && channel === "mcp" ? await countMcpWritesInWindow(env, identity.userId, Date.now(), cfg.QUARANTINE_WRITE_BURST) : undefined,
    capsuleTagsChanged: !!changes && [...changes.add, ...changes.remove].some(isCapsuleTag),
  }, cfg);
  // A text too long to read whole was never really checked, so releasing it earlier does not count.
  if (score.partial) throw notSendable("too_long");
  const held = holdDecision(score);
  // A memory someone already read and released is not stopped twice for the same text: a later edit would have held it again.
  if (held.hold && !(kind === "share" && await wasReleased(env, entryId))) throw notSendable(held.reasons[0]);

  const id = crypto.randomUUID();
  const p = new Params();
  const person = p.add(identity.userId);
  const team = p.add(teamId);
  const insert = env.DB.prepare(
    // scope-exempt: by-id: the row read above, in the caller's personal workspace or in their team as its author
    // validity: any: the same row
    `INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, tag_changes, base_hash, status, created_at)
     SELECT ${p.add(id)}, ${p.add(kind)}, e.id, ${team}, ${person}, ${p.add(text)}, ${p.add(changes && JSON.stringify(changes))}, ${p.add(await hashToken(row.content))}, 'pending', ${p.add(Date.now())}
       FROM entries e
      WHERE e.id = ${p.add(entryId)} AND ${buildCasGuard(p, { workspace_id: workspaceId, content: row.content, tags: row.tags, source: row.source, when_label: row.when_label })} AND ${notHeldSqlFor("e")}
        AND NOT ${lockerClosedSql(team)}
        AND ${requesterSql(team, person)}
        AND (SELECT COUNT(*) FROM share_requests WHERE requester_id = ${person} AND status = 'pending') < ${p.add(MAX_PENDING_PER_PERSON)}
        AND (SELECT COUNT(*) FROM share_requests WHERE team_id = ${team} AND status = 'pending') < ${p.add(MAX_PENDING_PER_TEAM)}
     ON CONFLICT DO NOTHING`,
  ).bind(...p.values());
  const saved = { sql: "EXISTS (SELECT 1 FROM share_requests WHERE id = ?)", bindings: [id] };
  // Saved with the request, so a notice can neither be lost nor tell of one that was refused.
  const notice = noticeStatements(
    env, { type: "approval_waiting", teamId, teamName: row.team ?? "", count: 1, requesterName: row.requester ?? "", url: await dashboardLink(env, "#review") }, { teamId },
    { onlyIf: saved, queueWasEmpty: { sql: "(SELECT COUNT(*) FROM share_requests WHERE team_id = ? AND status = 'pending') = 1", bindings: [teamId] } },
  );
  const [inserted] = await env.DB.batch([insert, recordStatement(env, "share_requested", identity.userId, id, saved), ...notice]);
  if (changedRows(inserted)) {
    if (ctx) sendSoon(env, ctx);
    return { id };
  }

  const why = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM share_requests WHERE entry_id = ?1 AND status = 'pending') AS waiting,
            (SELECT COUNT(*) FROM share_requests WHERE requester_id = ?2 AND status = 'pending') AS mine,
            (SELECT COUNT(*) FROM share_requests WHERE team_id = ?3 AND status = 'pending') AS theirs`,
  ).bind(entryId, identity.userId, teamId).first<{ waiting: number; mine: number; theirs: number }>();
  const unavailable = await teamUnavailable(env.DB, teamId);
  if (unavailable) throw unavailable;
  if (why?.waiting) {
    throw new TeamAdminError(409, kind === "share"
      ? "This memory is already waiting for approval."
      : "A change to this memory is already waiting for approval. Withdraw it to send another.", "already_waiting");
  }
  if ((why?.mine ?? 0) >= MAX_PENDING_PER_PERSON) throw new TeamAdminError(429, `You already have ${MAX_PENDING_PER_PERSON} requests waiting. Withdraw some, or wait for an approver.`, "too_many_waiting");
  if ((why?.theirs ?? 0) >= MAX_PENDING_PER_TEAM) throw new TeamAdminError(429, "This locker already has too many requests waiting. Try again once an approver has been through them.", "locker_queue_full");
  // The app sorts a note just after it is saved, which changes its tags: look at it once more, with every check.
  if (attempt < WRITE_CAS_ATTEMPTS) return submitRequest(env, ctx, identity, input, attempt + 1);
  throw new TeamAdminError(409, "Entry changed while saving, try again", "changed");
}

/** A request and the team it waits for, as a reply names them. */
export interface Pending { id: string; team: { id: string; name: string } }

export async function pendingFor(env: Env, requestId: string, teamId: string): Promise<Pending> {
  const [team] = await listTeamWorkspaces(env, [teamId]);
  return { id: requestId, team: { id: teamId, name: team?.name || "Unnamed team" } };
}

/**
 * For a save already made in personal memory: the request, or why there is none. Either way the words that
 * say where the memory is, so no reply can call it shared.
 */
export async function sendSaved(
  env: Env, ctx: ExecutionContext, identity: Identity, saved: { entryId: string; teamId: string; channel: "rest" | "mcp"; held: boolean; confirmSensitive?: Confirmation },
): Promise<{ pending: Pending; message: string } | { notSent: string; notSentCode?: string; message: string }> {
  const { team } = await pendingFor(env, "", saved.teamId);
  let notSent = HELD_MESSAGE;
  let notSentCode: string | undefined = "memory_held";
  if (!saved.held) {
    try {
      const { id } = await submitRequest(env, ctx, identity, { kind: "share", ...saved });
      return { pending: { id, team }, message: `Saved to My Locker. It is waiting for approval to join ${team.name}.` };
    } catch (e) {
      console.error("A saved memory was not sent for approval:", e);
      notSent = e instanceof SensitiveWarningError ? e.forPerson : e instanceof TeamAdminError || e instanceof ScopeWriteError || e instanceof SecretRefusedError ? e.message : "Something went wrong. Share it again in a moment.";
      notSentCode = e instanceof SecretRefusedError && !("code" in e) ? "secret_refused" : (e as { code?: string }).code;
    }
  }
  return { notSent, notSentCode, message: `Saved to My Locker, but not sent for approval to ${team.name}: ${notSent}` };
}

/** An edit or an append to the author's own memory in a team that reviews changes. */
export async function sendEdit(
  env: Env, ctx: ExecutionContext, identity: Identity, row: { id: string; workspace_id: string },
  edit: { content: string; append?: boolean; tags?: string[]; volatility?: Volatility; confirmSensitive?: Confirmation }, channel: "rest" | "mcp",
): Promise<{ pending: Pending; message: string }> {
  const { id } = await submitRequest(env, ctx, identity, { kind: "edit", entryId: row.id, teamId: row.workspace_id, channel, ...edit });
  const pending = await pendingFor(env, id, row.workspace_id);
  return { pending, message: `Your change is waiting for approval in ${pending.team.name}. The memory stays as it is until then.` };
}

async function wasReleased(env: Env, entryId: string): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT 1 FROM entry_events WHERE entry_id = ? AND event = 'released' LIMIT 1`).bind(entryId).first());
}

// ── Reading ───────────────────────────────────────────────────────────────

interface PendingRow extends Seen {
  id: string; kind: "share" | "edit"; status: RequestStatus; entry_id: string; team_id: string; team_name: string | null;
  requester_id: string; requester: string | null; author: string | null; decided_by: string | null; created_at: number;
  written_at: number | null; proposed: string; tag_changes: string | null; base_hash: string;
  /** The memory as it is now. Null when it is gone. */
  live: string | null; vector_ids: string | null;
  /** LINKS_SQL, for a share. An edited memory is in the team already, with its links. */
  links: string | null;
  /** When someone last released it from a hold, so an approver knows it was once held. That day is only theirs to know when it was in the team already (reviewView). */
  released_at: number | null;
}

const PENDING_COLUMNS = `r.id, r.kind, r.status, r.entry_id, r.team_id, w.name AS team_name, r.requester_id, u.name AS requester, author.name AS author,
  r.decided_by, r.created_at, r.content AS proposed, r.tag_changes, r.base_hash, e.content AS live, e.created_at AS written_at, e.vector_ids,
  CASE WHEN r.kind = 'share' THEN ${LINKS_SQL} END AS links, (SELECT MAX(v.created_at) FROM entry_events v WHERE v.entry_id = r.entry_id AND v.event = 'released'
    AND (r.kind = 'share' OR v.rowid > ${arrivedSql("r.entry_id", "r.team_id")})) AS released_at, ${SEEN_COLUMNS.map(c => `e.${c}`).join(", ")}`;
// validity: any: a request shows the memory's dates, so one that has ended is the approver's to judge
// scope-exempt: by-id: joined to requests whose team the caller is checked to approve for, in each statement that uses it
const PENDING_FROM = `FROM share_requests r LEFT JOIN entries e ON e.id = r.entry_id LEFT JOIN workspaces w ON w.id = r.team_id
  LEFT JOIN users u ON u.id = r.requester_id LEFT JOIN users author ON author.id = e.actor_id`;

/** The memory's tags once this request is approved. Taken from the tags it has now, so a mark made since it was asked stays. */
function tagsAfter(row: PendingRow): { live: string[]; next: string[] } {
  const live = parseTags(row.tags);
  if (!row.tag_changes) return { live, next: live };
  const { add, remove } = JSON.parse(row.tag_changes) as TagChanges;
  const kept = withoutStaleAsOf(live).filter(t => !remove.includes(t));
  return { live, next: [...kept, ...add.filter(t => !kept.includes(t))] };
}

/** A date's label is drawn from the text, so new text leaves none and readers fall back to the text itself. */
const labelAfter = (cfg: Readonly<Config>, row: PendingRow) => (row.kind === "edit" && row.proposed !== row.live ? null : writableLabel(cfg, row.when_label));

const versionOf = (row: PendingRow): Promise<string> =>
  hashToken(JSON.stringify([row.id, row.proposed, row.tag_changes, row.live, row.links, row.released_at, ...SEEN_COLUMNS.map(c => row[c])]));

const linksOf = (row: PendingRow) => JSON.parse(row.links ?? "[]") as Link[];

/** The first line of each of these memories the person may read. A held one is nobody's to read yet. */
async function firstLines(env: Env, identity: Identity, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const scope = scopeWhere(identity);
  // validity: any: names a linked memory, whatever its dates
  const { results } = await env.DB.prepare(`SELECT id, substr(content, 1, 500) AS start FROM entries WHERE id IN (SELECT value FROM json_each(?)) AND ${scope.clause} AND ${NOT_HELD_SQL}`)
    .bind(JSON.stringify(ids), ...scope.bindings).all<{ id: string; start: string }>();
  return new Map((results ?? []).map(m => [m.id, m.start.trim().split("\n")[0].slice(0, 120)]));
}

async function reviewView(cfg: Readonly<Config>, row: PendingRow, names: Map<string, string>) {
  const { live, next } = tagsAfter(row);
  const label = labelAfter(cfg, row);
  const unseen = findUnseen([row.proposed, label ?? "", String(row.source), ...next]);
  return {
    id: row.id, kind: row.kind, team: { id: row.team_id, name: row.team_name ?? "" }, requester: row.requester ?? "", created_at: row.created_at,
    ...(row.actor_id !== row.requester_id ? { author: row.author ?? "" } : {}),
    text: row.proposed, tags: next,
    ...(row.kind === "edit" ? { old_text: row.live ?? "", tags_added: next.filter(t => !live.includes(t)), tags_removed: live.filter(t => !next.includes(t)) } : {}),
    source: row.source, written_at: row.written_at,
    when_at: row.when_at, when_kind: row.when_kind, when_label: label, when_source: row.when_source, valid_from: row.valid_from, valid_until: row.valid_until,
    // Both reach every member's AI tools without anyone asking for them.
    standing: next.includes(STANDING_TAG), capsule: next.some(isCapsuleTag),
    links: linksOf(row).map(([, type, fromThis, other]) => ({ type, from_this: !!fromThis, memory: names.get(other) ?? null })),
    released_at: row.kind === "edit" ? row.released_at : null,
    // Released while it was private: the approver is warned about the text, and the day stays the author's.
    released_before: row.kind === "share" && row.released_at !== null,
    // Characters that do not show: how many in all of it, and where in the text.
    unseen: unseen.count, unseen_at: unseen.at[0],
    version: await versionOf(row),
  };
}
export type ReviewView = Awaited<ReturnType<typeof reviewView>>;
export interface OwnView {
  id: string; kind: "share" | "edit"; status: RequestStatus; team: { id: string; name: string }; created_at: number; decided_at: number | null;
  memory_id: string; text: string | null; reason: string | null; decided_by: string | null;
  /** Withdrawn because the memory's text changed, not by the person. */
  edited?: true;
  /** `text` is what they proposed in an edit that was not approved. Nothing else holds it. */
  kept?: true;
}

/** Not those of a closed locker: what waits there keeps waiting, unseen, until it is open again. */
const teamsToApprove = (identity: Identity): string[] =>
  openTeams(identity).filter(id => ["approver", "owner"].includes(teamRoleOf(identity, id) ?? ""));

/** Whether this request came from someone who may decide: signed in through OIDC, or with a passkey or Google while no OIDC is set (never with an emailed code: an AI app may read the mail), or the setting lets a token do it. */
export async function mayDecide(env: Env, identity: Identity): Promise<boolean> {
  if (identity.auth.via === "session" && (identity.auth.method === "oidc" || ((identity.auth.method === "passkey" || identity.auth.method === "google") && (await passkeysMayApprove(env))))) return true;
  // That setting is about tokens. A code never decides, whatever it says.
  return !cameWithCode(identity.auth) && tokensMayApprove(env);
}

/**
 * "to_review": what the caller could approve right now, oldest first, with what each would publish. Someone who
 * could approve but is not signed in for it gets the number waiting and why, never the text: an AI tool may hold
 * the same token, and unreviewed text is what it must not read. "mine": the caller's own requests.
 */
export async function listRequests(env: Env, identity: Identity, view: "to_review"): Promise<{ requests: ReviewView[]; waiting: number; blocked?: "sign_in" | "not_set_up" }>;
export async function listRequests(env: Env, identity: Identity, view: "mine"): Promise<{ requests: OwnView[] }>;
export async function listRequests(
  env: Env, identity: Identity, view: "to_review" | "mine",
): Promise<{ requests: ReviewView[] | OwnView[]; waiting?: number; blocked?: "sign_in" | "not_set_up" }> {
  if (view === "mine") return { requests: await ownRequests(env, identity) };
  const waiting = (await countRequests(env, identity)).to_review;
  if (!waiting) return { requests: [], waiting };
  if (!(await mayDecide(env, identity))) return { requests: [], waiting, blocked: (await approvalsPossible(env)) ? "sign_in" : "not_set_up" };
  const { results } = await env.DB.prepare(
    // scope-exempt: by-id: only requests of teams this person approves for, checked in the statement
    `SELECT ${PENDING_COLUMNS} ${PENDING_FROM}
      WHERE r.status = 'pending' AND r.team_id IN (SELECT value FROM json_each(?1)) AND r.requester_id <> ?2 AND e.id IS NOT NULL AND ${approverSql("r.team_id", "?2")}
      ORDER BY r.created_at, r.id LIMIT ${PAGE}`,
  ).bind(JSON.stringify(teamsToApprove(identity)), identity.userId).all<PendingRow>();
  const rows = results ?? [];
  const names = await firstLines(env, identity, [...new Set(rows.flatMap(row => linksOf(row).map(l => l[3])))]);
  const cfg = await resolveConfig(env);
  // A note to share goes by the locker it would join, without its ID: until somebody approves it, it is in the author's My Locker.
  noteRead(identity, [
    ...rows.map(r => (r.kind === "edit" ? { id: r.entry_id, workspace_id: r.team_id } : { workspace_id: r.team_id })),
    ...rows.flatMap(linksOf).filter(l => names.has(l[3])).map(l => ({ id: l[3], workspace_id: l[4] })),
  ]);
  return { requests: await Promise.all(rows.map(row => reviewView(cfg, row, names))), waiting };
}

async function ownRequests(env: Env, identity: Identity): Promise<OwnView[]> {
  const scope = scopeWhere(identity, undefined, "e.workspace_id");
  const { results } = await env.DB.prepare(
    // scope-outer-join: every row is the caller's own request. The clause is in the ON, so a memory they can no longer read only empties `text`
    `SELECT r.id, r.kind, r.status, r.entry_id, r.team_id, e.workspace_id AS note_locker, w.name AS team_name, r.created_at, r.decided_at, r.reason, r.decided_by, d.name AS decider,
            r.status <> 'pending' AND r.content <> '' AND e.workspace_id = r.team_id AS kept,
            CASE WHEN r.kind = 'edit' AND ${lockerClosedSql("r.team_id")} THEN NULL WHEN r.status = 'pending' OR (r.content <> '' AND e.workspace_id = r.team_id) THEN r.content ELSE substr(e.content, 1, 300) END AS text
       FROM share_requests r LEFT JOIN workspaces w ON w.id = r.team_id LEFT JOIN users d ON d.id = r.decided_by
       LEFT JOIN entries e ON e.id = r.entry_id AND ${scope.clause}
      WHERE r.requester_id = ? AND (r.status = 'pending' OR r.decided_at > ?)
      ORDER BY r.status = 'pending' DESC, r.created_at DESC, r.id LIMIT 100`,
  ).bind(...scope.bindings, identity.userId, Date.now() - DECIDED_KEPT_MS).all<any>();
  noteRead(identity, (results ?? []).filter(r => r.text !== null).map(r => ({ id: r.entry_id, workspace_id: r.note_locker })), { covered: [identity.personalWorkspaceId] });
  return (results ?? []).map(r => ({
    id: r.id, kind: r.kind, status: r.status, team: { id: r.team_id, name: r.team_name ?? "" }, created_at: r.created_at, decided_at: r.decided_at,
    memory_id: r.entry_id, text: r.text, reason: r.reason, decided_by: r.decided_by === identity.userId ? null : r.decider,
    ...(r.status === "withdrawn" && r.decided_by === null ? { edited: true as const } : {}),
    ...(r.kept ? { kept: true as const } : {}),
  }));
}

/** For the number in the navigation: what the caller could approve, and how many of their own are still on their list. */
export async function countRequests(env: Env, identity: Identity): Promise<{ to_review: number; mine: number }> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM share_requests WHERE status = 'pending' AND team_id IN (SELECT value FROM json_each(?1)) AND requester_id <> ?2) AS to_review,
            (SELECT COUNT(*) FROM share_requests WHERE requester_id = ?2 AND (status = 'pending' OR decided_at > ?3)) AS mine`,
  ).bind(JSON.stringify(teamsToApprove(identity)), identity.userId, Date.now() - DECIDED_KEPT_MS).first<{ to_review: number; mine: number }>();
  return { to_review: row?.to_review ?? 0, mine: row?.mine ?? 0 };
}

// ── Deciding ──────────────────────────────────────────────────────────────

/** The request, for someone who may approve for its team now. Anyone else gets the answer an unknown ID gets. */
async function requestToDecide(env: Env, identity: Identity, id: string): Promise<PendingRow | null> {
  const row = await env.DB.prepare(
    // scope-exempt: by-id: only a request of a team this person approves for, checked in the statement
    `SELECT ${PENDING_COLUMNS} ${PENDING_FROM} WHERE r.id = ?1 AND ${approverSql("r.team_id", "?2")}`,
  ).bind(id, identity.userId).first<PendingRow>();
  if (row) assertLockerOpen(identity, row.team_id);
  // Whoever asked, and whoever wrote it when that is someone else.
  if (row && [row.requester_id, row.actor_id].includes(identity.userId)) throw new TeamAdminError(400, "Someone else has to approve this", "own_change");
  return row;
}

/** Why a decision did not land. A request withdrawn by nobody was withdrawn by its memory's new text. */
function outcome(row: { status: RequestStatus; decided_by: string | null } | null): DecisionResult {
  if (!row) return { status: "not_found" };
  if (row.status === "pending" || (row.status === "withdrawn" && row.decided_by === null)) return { status: "changed" };
  return { status: "already_decided", decision: row.status };
}

/** Tells the author, if this decision lands. Put it in the decision's own batch, after the decision. */
const resultNotice = async (env: Env, row: PendingRow, result: "approved" | "rejected", onlyIf: { sql: string; bindings: unknown[] }) => noticeStatements(
  env, { type: "approval_result", teamId: row.team_id, requestId: row.id, teamName: row.team_name ?? "", result, url: await dashboardLink(env, "#review") },
  { userIds: [row.requester_id] }, { onlyIf },
);

async function assertMayDecide(env: Env, identity: Identity): Promise<void> {
  if (!(await mayDecide(env, identity))) throw new TeamAdminError(403, SIGN_IN_MESSAGE, "sign_in");
}

/** `version` is the one the queue returned: what the approver was looking at. */
export async function approveRequest(env: Env, ctx: ExecutionContext, identity: Identity, id: string, version: string, confirmSensitive: Confirmation = false): Promise<DecisionResult> {
  await assertMayDecide(env, identity);
  if (!version) throw new TeamAdminError(400, "version is required: the one the queue returned with what you looked at");
  const row = await requestToDecide(env, identity, id);
  if (row?.status !== "pending" || row.live === null) return outcome(row);
  if ((await versionOf(row)) !== version || (await hashToken(row.live)) !== row.base_hash) return { status: "changed" };
  const { live, next } = tagsAfter(row);
  const cfg = await resolveConfig(env);
  // Again: the rules, or the setting, may be newer than the request.
  let label = labelAfter(cfg, row);
  refuseUnpublishable(cfg, { kind: row.kind, live: row.live, text: row.proposed, others: [label, row.source, ...next] });
  const confirmed = await refuseSensitive(env, row.team_id, sensitiveInRequest(row.kind, { text: row.live, tags: live, source: String(row.source) }, row.proposed, next), confirmSensitive, "share");
  if (await labelIsSensitive(env, row.team_id, label)) label = null;
  // Held since it was asked. Nothing here releases it, so the request ends as it would for a delete.
  if (isHeld(live)) {
    await env.DB.prepare(`UPDATE share_requests SET status = 'closed', content = '', tag_changes = NULL, base_hash = '', decided_at = ? WHERE id = ? AND status = 'pending'`).bind(Date.now(), id).run();
    return { status: "already_decided", decision: "closed" };
  }

  const decisionId = crypto.randomUUID();
  const mine = landed(id, decisionId);
  const record = [recordStatement(env, "share_approved", identity.userId, id, mine), ...await resultNotice(env, row, "approved", mine)];
  // The change is the author's own. Who let it through is in admin_events.
  const change: ChangeContext = { actorId: row.requester_id, channel: "rest" };
  const workspaceId = String(row.workspace_id);

  if (row.kind === "share") {
    const [claimed] = await env.DB.batch([
      claimStatement(env, identity, row, decisionId),
      ...moveStatements(env, { id: row.entry_id, from: workspaceId, to: row.team_id, event: "shared", change, dropLabel: label !== row.when_label }, mine),
      ...record,
    ]);
    if (!changedRows(claimed)) return outcome(await requestToDecide(env, identity, id));
    await recordSavedAnyway(env, ctx, identity.userId, row.team_id, confirmed);
    sendSoon(env, ctx);
    ctx.waitUntil(restampVectorWorkspace(env, parseTags(row.vector_ids), row.team_id));
    if (next.includes(STANDING_TAG)) standingTouched(env, ctx, cfg, [workspaceId, row.team_id]);
    const project = next.find(t => t.startsWith(PROJECT_TAG_PREFIX))?.slice(PROJECT_TAG_PREFIX.length);
    if (project) await autoCreateProject(env, ctx, { workspaceId: row.team_id, actorId: row.requester_id, slug: project });
    return { status: "approved" };
  }

  // An edit is searchable the moment it lands, so it is embedded first, like any other (updateEntryContent).
  let stored: StoredEntry | null;
  try {
    stored = await reembedOrDegrade(env, row.entry_id, row.proposed, next, String(row.source), cfg, { workspaceId: row.team_id, actorId: row.requester_id });
  } catch (e) {
    console.error("Approving an edit: re-embed failed, nothing changed:", e);
    throw new TeamAdminError(502, "Could not approve: search did not update. Nothing changed. Try again.", "search_unavailable");
  }
  const now = Date.now();
  const onlyMine = (p: Params) => `EXISTS (SELECT 1 FROM share_requests WHERE id = ${p.add(id)} AND decision_id = ${p.add(decisionId)})`;
  const casColumns = { workspace_id: row.team_id, vector_ids: row.vector_ids };
  const p = new Params();
  const [textIdx, tagsIdx, vectorsIdx, nowIdx, labelIdx] = [row.proposed, JSON.stringify(next), stored ? JSON.stringify(stored.vectorIds) : row.vector_ids, now, label].map(v => p.add(v));
  let claimed: D1Result;
  try {
    [claimed] = await env.DB.batch([
      claimStatement(env, identity, row, decisionId),
      snapshotStatement(env, {
        entryId: row.entry_id, reason: "update", change, content: { kind: "next", content: row.proposed }, nextTags: next,
        meta: { event_id: decisionId }, priorLengthUtf16: row.live.length, now, guard: onlyMine,
      }),
      // scope-exempt: by-id: the claim above compared this row's workspace, author, text and tags
      // versioning: snapshot
      env.DB.prepare(
        `UPDATE entries AS e SET content = ${textIdx}, tags = ${tagsIdx}, vector_ids = ${vectorsIdx}, when_label = ${labelIdx}, updated_at = MAX(${nowIdx}, COALESCE(e.updated_at, e.created_at) + 1)
          WHERE e.id = ${p.add(row.entry_id)} AND ${buildCasGuard(p, casColumns)} AND ${onlyMine(p)}`,
      ).bind(...p.values()),
      env.DB.prepare(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) SELECT ?, ?, ?, 'updated', '{"channel":"rest"}', ? WHERE ${mine.sql}`)
        .bind(decisionId, row.entry_id, row.requester_id, now, ...mine.bindings),
      ...record,
    ]);
  } catch (e) {
    await discardUpload(env, row.entry_id, stored?.vectorIds, true);
    throw e;
  }
  if (!changedRows(claimed)) {
    await discardUpload(env, row.entry_id, stored?.vectorIds);
    return outcome(await requestToDecide(env, identity, id));
  }
  await recordSavedAnyway(env, ctx, identity.userId, row.team_id, confirmed);
  if (live.includes(STANDING_TAG) || next.includes(STANDING_TAG)) {
    standingTouched(env, ctx, cfg, [row.team_id], stored?.values ? [{ id: row.entry_id, vector: stored.values }] : undefined);
  }
  sendSoon(env, ctx);
  ctx.waitUntil(afterEdit(env, row, next, stored, cfg.VERSION_KEEP));
  return { status: "approved" };
}

/** What follows an approved edit and may fail without undoing it. */
async function afterEdit(env: Env, row: PendingRow, tags: string[], stored: StoredEntry | null, keep: number): Promise<void> {
  try {
    await pruneStatement(env, row.entry_id, keep).run();
    await rememberTags(env, tags, row.team_id);
    if (!stored) return;
    await retireReplacedVectors(env, row.entry_id, parseTags(row.vector_ids), stored.vectorIds);
    if (stored.values) await inferEdgesOnWrite(row.entry_id, await neighborsFromVectorQuery(stored.values, env), env);
  } catch (e) {
    console.error("After an approved edit (non-fatal):", e);
  }
}

/**
 * Takes the request, only if everything the approver relied on still holds at this moment: it is pending, both
 * people still may, and the memory is where it was with exactly what was shown. Anything else in the batch
 * carries `landed`, so when this changes no row nothing else does either.
 */
function claimStatement(env: Env, identity: Identity, row: PendingRow, decisionId: string): D1PreparedStatement {
  const p = new Params();
  const me = p.add(identity.userId);
  const seen = buildCasGuard(p, Object.fromEntries(SEEN_COLUMNS.map(c => [c, row[c]])));
  const where = row.kind === "share"
    ? `e.content = r.content AND ${LINKS_SQL} = ${p.add(row.links)} AND EXISTS (SELECT 1 FROM memberships pm JOIN workspaces pw ON pw.id = pm.workspace_id AND pw.kind = 'personal'
          WHERE pm.user_id = r.requester_id AND pm.workspace_id = e.workspace_id)`
    : `e.content = ${p.add(row.live)} AND e.workspace_id = r.team_id AND e.actor_id = r.requester_id AND e.vector_ids = ${p.add(row.vector_ids)}`;
  return env.DB.prepare(
    // validity: any: its dates are among the columns compared
    // scope-exempt: by-id: the memory this request names, compared column by column with what the approver was shown
    `UPDATE share_requests AS r SET status = 'approved', content = '', tag_changes = NULL, base_hash = '', decided_by = ${me}, decided_at = ${p.add(Date.now())}, decision_id = ${p.add(decisionId)}
      WHERE r.id = ${p.add(row.id)} AND r.status = 'pending' AND r.content = ${p.add(row.proposed)} AND r.requester_id <> ${me}
        AND NOT ${lockerClosedSql("r.team_id")} AND ${approverSql("r.team_id", me)} AND ${requesterSql("r.team_id", "r.requester_id")}
        AND EXISTS (SELECT 1 FROM entries e WHERE e.id = r.entry_id AND e.actor_id <> ${me} AND ${seen} AND ${where})`,
  ).bind(...p.values());
}

export async function rejectRequest(env: Env, ctx: ExecutionContext, identity: Identity, id: string, reason: string): Promise<DecisionResult> {
  await assertMayDecide(env, identity);
  const why = reason.trim();
  if (!why) throw new TeamAdminError(400, "Say why, so the author knows what to change", "reason_needed");
  if (why.length > MAX_REASON_CHARS) throw new TeamAdminError(400, `Reasons are limited to ${MAX_REASON_CHARS} characters`, "reason_too_long");
  refuseSecrets(await resolveConfig(env), why);
  const row = await requestToDecide(env, identity, id);
  if (row?.status !== "pending") return outcome(row);
  const decisionId = crypto.randomUUID();
  const [done] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE share_requests AS r SET status = 'rejected', content = CASE WHEN r.kind = 'edit' THEN r.content ELSE '' END, tag_changes = NULL, base_hash = '', reason = ?1, decided_by = ?2, decided_at = ?3, decision_id = ?4
        WHERE r.id = ?5 AND r.status = 'pending' AND r.requester_id <> ?2 AND NOT ${lockerClosedSql("r.team_id")} AND ${approverSql("r.team_id", "?2")}`,
    ).bind(why, identity.userId, Date.now(), decisionId, id),
    recordStatement(env, "share_rejected", identity.userId, id, landed(id, decisionId)),
    ...await resultNotice(env, row, "rejected", landed(id, decisionId)),
  ]);
  if (!changedRows(done)) return outcome(await requestToDecide(env, identity, id));
  sendSoon(env, ctx);
  return { status: "rejected" };
}

/** The author's own, from anywhere they can write: taking it back shows nobody anything. */
export async function withdrawRequest(env: Env, ctx: ExecutionContext, identity: Identity, id: string): Promise<DecisionResult> {
  const decisionId = crypto.randomUUID();
  const [done] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE share_requests SET status = 'withdrawn', content = '', tag_changes = NULL, base_hash = '', decided_by = ?1, decided_at = ?2, decision_id = ?3
        WHERE id = ?4 AND requester_id = ?1 AND status = 'pending'`,
    ).bind(identity.userId, Date.now(), decisionId, id),
    recordStatement(env, "share_withdrawn", identity.userId, id, landed(id, decisionId)),
  ]);
  if (changedRows(done)) return { status: "withdrawn" };
  const row = await env.DB.prepare(`SELECT status FROM share_requests WHERE id = ? AND requester_id = ?`).bind(id, identity.userId).first<{ status: RequestStatus }>();
  return row ? { status: "already_decided", decision: row.status } : { status: "not_found" };
}

/** Takes an ended request off its author's list, and what it kept with it. */
export async function dismissRequest(env: Env, identity: Identity, id: string): Promise<DecisionResult> {
  const done = await env.DB.prepare(`DELETE FROM share_requests WHERE id = ? AND requester_id = ? AND status <> 'pending'`).bind(id, identity.userId).run();
  if (changedRows(done)) return { status: "dismissed" };
  const waiting = await env.DB.prepare(`SELECT 1 FROM share_requests WHERE id = ? AND requester_id = ?`).bind(id, identity.userId).first();
  if (waiting) throw new TeamAdminError(400, "This one is still waiting. Withdraw it instead.", "still_waiting");
  return { status: "not_found" };
}

/** Rows D1 writes to delete one: the row, its key and its index by requester. */
export const ROWS_PER_ENDED_REQUEST = 3;

/** For the nightly cleanup: what ended more than 30 days ago, one returned row for each deleted. */
export const deleteEndedStatement = (env: Env, limit: number): D1PreparedStatement => env.DB.prepare(
  `DELETE FROM share_requests WHERE id IN (SELECT id FROM share_requests WHERE status <> 'pending' AND decided_at <= ? LIMIT ?) RETURNING 1`,
).bind(Date.now() - DECIDED_KEPT_MS, limit);
