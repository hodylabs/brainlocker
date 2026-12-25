import type { Env } from "../env";
import type { Identity } from "../lib/identity";
import { keptFromMovingBindings, keptFromMovingSql, noteKept } from "../hold/condition";
import { lockerClosedSql } from "../lib/lockers";
import { FOREIGN_TEAM_MESSAGE, isCompanyWorkspace, ScopeWriteError, scopeWhere, scopeWrite } from "../lib/scope";
import { assertTeamWrite, modeStillAllows, needsApproval, pickedByDefault, teamUnavailable } from "../lib/team-policy";
import { submitRequest } from "../approvals/requests";
import { VECTORIZE_GET_BY_IDS_BATCH } from "../constants";
import type { ChangeContext } from "../lib/audit";
import { changesOf } from "../memory/versions";
import { resolveConfig } from "../config";
import { standingTouched } from "../standing/cache";
import { isHeld } from "../quarantine/tags";
import { refuseSecretsFor, writableLabel } from "../secrets/guard";
import { findSensitive, labelIsSensitive, recordSavedAnyway, refuseSensitive, sensitiveMode, type SensitiveKind } from "../secrets/sensitive";

/** Move entries between personal and company workspaces; sharing is not a copy. */

export type ShareTarget = "personal" | "company";

export type ShareResult =
  /** savedSensitive: a background move in mode warn, and the memory holds a card number or the like. */
  | { status: "shared"; workspaceId: string; vectorIds: string[]; fromWorkspaceId: string; savedSensitive?: true }
  | { status: "unshared"; workspaceId: string; vectorIds: string[]; fromWorkspaceId: string }
  | { status: "no_change"; workspaceId: string; vectorIds: string[] }
  /** The team reviews what it is given: the memory stays where it is and a request waits (src/approvals/requests.ts). */
  | { status: "pending"; workspaceId: string; requestId: string }
  | { status: "not_found" }
  /** R3-2/T-0089.7.4: the row is still there, but it moved (or was forgotten and re-captured)
   * since this call's own read — the caller's authorization no longer describes it. A conflict
   * to retry, not the false success the unpinned UPDATE used to report. */
  | { status: "conflict" }
  /** The move would take it out from under a hold (src/hold/condition.ts). */
  | { status: "on_hold" }
  | { status: "forbidden" };

/**
 * The statements that move one memory between workspaces, for a batch. Everything after them reads results[1],
 * the move itself. `onlyIf` adds a condition to all three, for a batch whose own claim can be refused.
 */
export function moveStatements(
  env: Env, move: { id: string; from: string; to: string; event: "shared" | "unshared"; change: ChangeContext; dropLabel?: boolean },
  onlyIf: { sql: string; bindings: unknown[] } = { sql: "1", bindings: [] },
): D1PreparedStatement[] {
  const { id, from, to, event, change, dropLabel } = move;
  const when = `(${onlyIf.sql}) AND NOT ${keptFromMovingSql("entries")}`;
  const values = [...onlyIf.bindings, ...keptFromMovingBindings(id, to)];
  // The move event is written first, inside this same batch, reading the row's workspace as it
  // stands in this transaction (M5, L2), never the JavaScript read above, which a concurrent
  // move could have already overtaken. A move to the current workspace (raced there first)
  // writes no event. This is a deliberate exception to the fire-and-forget audit contract: the
  // event is load-bearing for shared-history visibility, so it commits or fails with the move.
  //
  // R3-2/T-0089.7.4: the entries and edges UPDATEs are now pinned to the workspace the caller's own
  // read found (`from`): an unpinned UPDATE used to move whatever workspace the row
  // happened to be in BY THE TIME THE BATCH RAN, not the one this caller was authorized against.
  // An admin's unshare of a company row could therefore take a member's memory that the member
  // had already made private again in the gap between the read and the batch, and a concurrent
  // forget of the row (or its re-capture under the same id) was reported as a successful move.
  // R4-C1: the event insert's guard must be the SAME pin as the UPDATE below it (e.workspace_id =
  // from), not `<> target`. Those two conditions only agree when the row can only have
  // moved TO the target since the read; if it moved to a THIRD workspace in the gap, the pinned
  // UPDATE correctly misses while `<> target` is still true, so the event fired for a move that
  // never happened. Sharing the exact pin makes all three statements hit or miss together.
  return [
    // scope-exempt: by-id: the row was read by the caller under its own scope
    env.DB.prepare(
      `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at)
       SELECT ?, e.id, ?, ?, json_object('workspaceId', ?, 'fromWorkspaceId', e.workspace_id, 'channel', ?), ?
         FROM entries e WHERE e.id = ? AND e.workspace_id = ? AND ${when}`
    ).bind(crypto.randomUUID(), change.actorId, event, to, change.channel, Date.now(), id, from, ...values),
    // versioning: exempt: a move changes location, not content, tags or a date. The label it may drop (writableLabel)
    // is one no undo could write back
    // hold: asks (when)
    env.DB.prepare(`UPDATE entries SET workspace_id = ?${dropLabel ? ", when_label = NULL" : ""} WHERE id = ? AND workspace_id = ? AND ${when}`)
      .bind(to, id, from, ...values),
    // Edges carry denormalized workspace metadata and must move with the entry, and only that
    // entry's own edges as of this same read, pinned the same way as the row itself.
    env.DB.prepare(`UPDATE edges SET workspace_id = ? WHERE (source_id = ? OR target_id = ?) AND workspace_id = ? AND ${when}`)
      .bind(to, id, id, from, ...values),
  ];
}

export async function moveEntry(
  id: string,
  target: ShareTarget,
  env: Env,
  identity: Identity,
  change: ChangeContext,
  team?: string,
  ctx?: ExecutionContext,
): Promise<ShareResult> {
  const scope = scopeWhere(identity);
  // A move into a team also reads the text, in this same statement, for the credential check below.
  const row = await env.DB.prepare(
    `SELECT id, workspace_id, actor_id, vector_ids, tags${target === "company" ? ", content, when_label, source" : ""} FROM entries WHERE id = ? AND ${scope.clause}`
  ).bind(id, ...scope.bindings).first<{ id: string; workspace_id: string; actor_id: string; vector_ids: string; tags: string; content?: string; when_label?: string | null; source?: string }>();
  if (!row) return { status: "not_found" };

  // Parse before moving the row so malformed metadata cannot fail after commit.
  let vectorIds: string[] = [];
  try { vectorIds = JSON.parse(row.vector_ids ?? "[]") as string[]; } catch { vectorIds = []; }

  // No team named and the memory is already in one of the caller's teams: it stays there, instead of
  // scopeWrite sending it to their default team. Same no_change shape as the check below.
  if (target === "company" && !team && isCompanyWorkspace(identity, row.workspace_id)) {
    return { status: "no_change", workspaceId: row.workspace_id, vectorIds };
  }

  // Admins un-share another person's entry into their own personal workspace.
  const targetWorkspaceId = scopeWrite(identity, target, target === "company" ? team : undefined);
  // Carries vectorIds/workspaceId like the moved branches do, so a caller can
  // repair a stale Vectorize stamp on an already-moved row by re-running.
  if (row.workspace_id === targetWorkspaceId) return { status: "no_change", workspaceId: targetWorkspaceId, vectorIds };

  if (isCompanyWorkspace(identity, row.workspace_id)) {
    const isActor = row.actor_id === identity.userId;
    if (!isActor && identity.role !== "admin") return { status: "forbidden" };
  }
  if (target === "company" && needsApproval(identity, targetWorkspaceId, "move_in")) {
    // A request points at a memory only its author can see, and one on another team is not that.
    if (row.workspace_id !== identity.personalWorkspaceId) {
      throw new ScopeWriteError(403, "This locker reviews changes. Move the memory back to My Locker first, then share it.");
    }
    const request = await submitRequest(env, ctx, identity, { kind: "share", entryId: id, teamId: targetWorkspaceId, channel: change.channel === "mcp" ? "mcp" : "rest", confirmSensitive: change.confirmSensitive });
    return { status: "pending", workspaceId: targetWorkspaceId, requestId: request.id };
  }
  if (target === "company") assertTeamWrite(identity, targetWorkspaceId, "move_in", pickedByDefault(identity, target, team));

  // Moving a memory that holds a key into a team shows it to more people, so it is refused. Taking one back to
  // personal narrows who sees it, and stays allowed. Before the batch, so nothing is written.
  let dropLabel = false;
  let confirmed: SensitiveKind | null = null;
  let savedSensitive = false;
  if (target === "company") {
    let tags: string[] = [];
    try { tags = JSON.parse(row.tags ?? "[]"); } catch { /* checked on the text alone */ }
    const cfg = await resolveConfig(env);
    refuseSecretsFor(cfg, "share", row.content, tags, row.source);
    const kind = findSensitive(row.content, tags, row.source);
    confirmed = await refuseSensitive(env, targetWorkspaceId, kind, change.confirmSensitive, "share");
    savedSensitive = change.confirmSensitive === "background" && await sensitiveMode(env, targetWorkspaceId, kind) === "warn";
    dropLabel = writableLabel(cfg, row.when_label) !== (row.when_label ?? null) || await labelIsSensitive(env, targetWorkspaceId, row.when_label);
  }

  const event = target === "company" ? "shared" : "unshared";
  const into = target === "company" ? modeStillAllows(identity, targetWorkspaceId) : undefined;
  // What goes into the locker is what was checked, all of it, not an edit that landed since. No label is as good: this very batch may drop it.
  // scope-exempt: by-id: the row read above under the caller's scope
  const asChecked = target === "company" ? " AND EXISTS (SELECT 1 FROM entries c WHERE c.id = ? AND c.content = ? AND c.tags IS ? AND c.source IS ? AND (c.when_label IS ? OR c.when_label IS NULL))" : "";
  // Nor out of a locker that closed since the read above.
  const results = await env.DB.batch(moveStatements(env, { id, from: row.workspace_id, to: targetWorkspaceId, event, change, dropLabel },
    { sql: `${into?.sql ?? "1"} AND NOT ${lockerClosedSql("?")}${asChecked}`, bindings: [...(into?.bindings ?? []), row.workspace_id, ...(asChecked ? [id, row.content, row.tags, row.source, row.when_label ?? null] : [])] }));

  if (changesOf(results[1]) === 0) {
    // The row moved, or was forgotten and possibly re-captured under the same id, since this
    // call's own read: nothing above committed. Distinguish gone from moved (R2-5's same
    // reasoning) rather than reporting either as the success the unpinned UPDATE used to.
    // R4-C2: re-read workspace_id (not just liveness) — a concurrent caller may have already
    // landed the row exactly where THIS caller asked (two tabs sharing the same memory). That is
    // success, not a conflict to retry, so it gets the same no_change shape the early-return
    // above uses, vector_ids parsed the same defensive way.
    // scope-exempt: by-id: liveness re-read for a row this call already read under its own scope
    const stillThere = await env.DB.prepare(`SELECT workspace_id, vector_ids FROM entries WHERE id = ?`)
      .bind(id).first<{ workspace_id: string; vector_ids: string }>();
    if (!stillThere) return { status: "not_found" };
    if (stillThere.workspace_id === targetWorkspaceId) {
      let sameVectorIds: string[] = [];
      try { sameVectorIds = JSON.parse(stillThere.vector_ids ?? "[]") as string[]; } catch { sameVectorIds = []; }
      return { status: "no_change", workspaceId: targetWorkspaceId, vectorIds: sameVectorIds };
    }
    // The target team was deleted (or claimed for deletion) or closed since this call read its identity: the guard refused it.
    const unavailable = target === "company" ? await teamUnavailable(env.DB, targetWorkspaceId) : null;
    if (unavailable) throw unavailable;
    return { status: stillThere.workspace_id === row.workspace_id && (await noteKept(env.DB, id)) ? "on_hold" : "conflict" };
  }

  await recordSavedAnyway(env, ctx, identity.userId, targetWorkspaceId, confirmed);
  if (ctx) {
    let tags: string[] = [];
    try { tags = JSON.parse(row.tags ?? "[]"); } catch { /* leave empty: an unparsable tags column touches nothing */ }
    // A move names BOTH workspaces (spec 15 2.6): the row left one and entered the other.
    if (tags.includes("standing:active")) standingTouched(env, ctx, await resolveConfig(env), [row.workspace_id, targetWorkspaceId]);
  }
  return { status: event, workspaceId: targetWorkspaceId, vectorIds, fromWorkspaceId: row.workspace_id, ...(savedSensitive ? { savedSensitive } : {}) };
}

/**
 * Best-effort metadata update; SQL remains the correctness boundary.
 * Never throws (per-chunk catch, not one catch around the whole loop, so one
 * bad chunk doesn't abort the rest) — /share's ctx.waitUntil path depends on
 * that. Returns whether every requested id was verifiably re-stamped (an id
 * the index no longer returns counts as a failure), for callers (the
 * #347 move route) that need to know rather than just fire-and-forget.
 */
export async function restampVectorWorkspace(env: Env, vectorIds: string[], workspaceId: string): Promise<{ ok: boolean }> {
  const { failed, threw } = await restampVectors(env, vectorIds.map(id => [id, workspaceId]));
  return { ok: !failed.size && !threw.size };
}

/** Parent rows restampVectors re-reads per D1 query: under D1's 100 bound parameters. */
export const RESTAMP_PARENTS_PER_READ = 90;

/**
 * restampVectorWorkspace for many vectors at once, each with its own target workspace (team deletion's reconcile):
 * getByIds and upsert in VECTORIZE_GET_BY_IDS_BATCH-sized calls across every target, one parent read per
 * RESTAMP_PARENTS_PER_READ memories. `failed`: ids the index does not hold, or whose memory is held (a re-embed is
 * the fix). `threw`: ids whose getByIds or upsert call threw (Vectorize trouble: retry later, change nothing).
 */
export async function restampVectors(env: Env, targets: [vectorId: string, workspaceId: string][]): Promise<{ failed: Set<string>; threw: Set<string> }> {
  const failed = new Set<string>();
  const threw = new Set<string>();
  const target = new Map(targets);
  const vectorIds = [...target.keys()];
  // Codex review class A (T-0089.4.2): this call is fire-and-forget, run after the D1 move
  // already committed, against vectorIds this call's caller read earlier — a hold that landed on
  // the row in that gap empties vector_ids in D1 and deletes its vectors separately, not
  // atomically, so a vector named here can still exist in Vectorize a moment after its row became
  // held. Re-stamping it would revive a held row's vector in the index, findable by a raw
  // similarity query even though D1 no longer lists it. A fresh read of each vector's owning row,
  // immediately before the upsert, is what upsertEntryVectors' own gate does for a new embed; this
  // is the same check for a re-stamp of an existing one — ONE combined read for every parent id
  // across every getByIds batch, not one per batch, so the #347 subrequest budget stays flat
  // regardless of how many vectors a move touches.
  const allVectors: VectorizeVector[] = [];
  for (let i = 0; i < vectorIds.length; i += VECTORIZE_GET_BY_IDS_BATCH) {
    const batch = vectorIds.slice(i, i + VECTORIZE_GET_BY_IDS_BATCH);
    if (!batch.length) continue;
    try {
      const vectors = await env.VECTORIZE.getByIds(batch);
      // Ids the index does not return CANNOT have been re-stamped; reporting
      // them ok let a move claim "searchable in the new layer" for an entry
      // nothing in the index points at (#355). Missing is a failure, not a skip.
      const found = new Set(vectors.map(v => v.id));
      for (const id of batch) if (!found.has(id)) failed.add(id);
      allVectors.push(...vectors);
    } catch (e) {
      console.error("Vectorize workspace re-stamp failed (non-fatal):", e);
      for (const id of batch) threw.add(id);
    }
  }
  const parentOf = (v: VectorizeVector) => String((v.metadata as any)?.parentId ?? "");
  const parentIds = [...new Set(allVectors.map(parentOf).filter(Boolean))];
  const heldParents = new Set<string>();
  const parentWorkspace = new Map<string, string>();
  for (let i = 0; i < parentIds.length; i += RESTAMP_PARENTS_PER_READ) {
    const ids = parentIds.slice(i, i + RESTAMP_PARENTS_PER_READ);
    // scope-exempt: by-id: re-checking rows this same request's own D1 move already authorized
    const { results } = await env.DB.prepare(
      `SELECT id, tags, workspace_id FROM entries WHERE id IN (${ids.map(() => "?").join(", ")})`
    ).bind(...ids).all<{ id: string; tags: string; workspace_id?: string }>();
    for (const r of results ?? []) {
      try { if (isHeld(JSON.parse(r.tags ?? "[]"))) heldParents.add(r.id); } catch { /* not held */ }
      if (r.workspace_id !== undefined) parentWorkspace.set(r.id, r.workspace_id);
    }
  }
  // Moved again since this restamp was owed: the newer move restamps it, and this one must not overwrite that.
  // shortcut: the read and the upsert are not atomic, so a move landing between them can still be overwritten; a
  // durable per-entry restamp queue would close it, if that is ever seen.
  const movedOn = (v: VectorizeVector) => parentWorkspace.has(parentOf(v)) && parentWorkspace.get(parentOf(v)) !== target.get(v.id);
  const current = allVectors.filter(v => !movedOn(v));
  for (const v of current) if (heldParents.has(parentOf(v))) failed.add(v.id);
  // Already stamped (a repeat restamp, as team deletion's reconcile makes): nothing to write.
  const stale = current.filter(v => !heldParents.has(parentOf(v)) && (v.metadata as any)?.workspace_id !== target.get(v.id));
  for (let i = 0; i < stale.length; i += VECTORIZE_GET_BY_IDS_BATCH) {
    const batch = stale.slice(i, i + VECTORIZE_GET_BY_IDS_BATCH);
    try {
      await env.VECTORIZE.upsert(
        batch.map(v => ({ ...v, metadata: { ...v.metadata, workspace_id: target.get(v.id)! } })),
      );
    } catch (e) {
      console.error("Vectorize workspace re-stamp failed (non-fatal):", e);
      for (const v of batch) threw.add(v.id);
    }
  }
  return { failed, threw };
}
