import { cameWithCode, NOT_WITH_A_CODE } from "../email-codes/limits";
import type { Env } from "../env";
import { noteRead } from "../access-log/log";
import { exportedEdge, exportedEntry, exportedTeams, exportStatements } from "../entries/export";
import { noteSign } from "../warnings/signs";
import { importExportPayload, parseImportBody, parseImportLimit, parseImportOffset, teamPlacement } from "../entries/import";
import { initializeDatabase } from "../db/init";
import { json, readWorkspaceParam, readTeamQueryParam } from "../lib/http";
import { teamWrittenTo } from "../lib/team-admin";
import { requireIdentity, type Identity } from "../lib/identity";
import { exportTokenIdentity, hasExportTokenPrefix, resolveExportToken } from "../lib/export-tokens";
import { assertCanMutateEntry, getReadableEntry, FORBIDDEN_MSG } from "../lib/entry-access";
import { assertTeamWrite, editRefusal, stoppedModes, teamRefusal } from "../lib/team-policy";
import { lockerClosedSql } from "../lib/lockers";
import { assertKeyHasLocker, assertLockerOpen, isCompanyWorkspace, layerOf, lockerClosed, openTeams, scopeWhere, scopeWhereForRead, readTeamParam } from "../lib/scope";
import { readEntryTimeline } from "../memory/history";
import { loadHistory } from "../memory/versions";
import { buildEntryHistoryFromReads, readEntryVersion } from "../memory/history-view";
import { actorFields, lookupActorLabels } from "../lib/actors";
import { forgetEntry, TOO_LARGE_FOR_TRASH } from "../capture/lifecycle";
import { KEPT_UNDONE, keptMessage } from "../hold/condition";
import { deleteForever, getTrashedEntry, restoreEntry } from "../memory/trash";
import { decodeTrashCursor, listTrash } from "../memory/trash-list";
import { revertEntry, undoGroup, goneMessage, prunedMessage, restoredMessage, revertedMessage, unreadableMessage } from "../memory/undo";
import { mirrorUndoError } from "../integrations/mirror";
import { applyStatus } from "../capture/lifecycle";
import { moveEntry, restampVectorWorkspace, type ShareTarget } from "../capture/share";
import { pendingFor } from "../approvals/requests";
import { auditEvent } from "../lib/audit";
import { resolveConfig } from "../config";
import { STATUS_VALUES, type MemoryStatus } from "../memory/status";
import { parseSupersededBy, validitySummary } from "../recall/validity-view";
import { withoutTrustTags } from "../tags/system";
import { getTagVocabulary } from "../tags/vocabulary";
import { projectRowsOf } from "../projects/registry";
import { mayDecide } from "../approvals/requests";
import { exportedSkills, exportSkillsStatements } from "../skills/backup";
import { supersededBySql } from "../memory/validity";
import { confirmation } from "../secrets/sensitive";

/** Most entries GET /tags?counts=1 reads; matches the /projects counts cap. */
const TAG_COUNTS_SCAN_LIMIT = 5000;

export async function handleEntriesRoutes(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  // GET /count
  if (url.pathname === "/count" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const scope = scopeWhere(auth);
    const row = await env.DB.prepare(
      `SELECT COUNT(*) as count FROM entries WHERE ${scope.clause}`
    ).bind(...scope.bindings).first() as Record<string, any> | null;
    return json({ count: (row?.count as number) ?? 0 });
  }

  // GET /tags — the dashboard's filter dropdown, refetched on every page load.
  // Reads the same cache recall does (#288): the scan behind it costs 180,000 rows
  // on a 20,000-entry brain, and nothing here is worth that per navigation. Unlike
  // recall this route has no useful degraded answer, so a cold cache is scanned
  // inline rather than answered empty — see getTagVocabulary.
  if (url.pathname === "/tags" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const tags = await getTagVocabulary(env, ctx, auth);
    const counts = url.searchParams.get("counts");
    if (counts !== "1" && counts !== "true") return json(tags);

    // counts=1: the same tags with how many memories carry each. One bounded scan of
    // the caller's rows, tallied here; the cached vocabulary keeps the tag set and order.
    // A capped scan undercounts, so it says so in a header rather than the body shape.
    const scope = scopeWhere(auth);
    const { results } = await env.DB.prepare(
      `SELECT tags FROM entries WHERE ${scope.clause} LIMIT ${TAG_COUNTS_SCAN_LIMIT}`
    ).bind(...scope.bindings).all<{ tags: string }>();
    const tally = new Map<string, number>();
    for (const row of results) {
      let rowTags: unknown;
      try { rowTags = JSON.parse(row.tags); } catch { continue; }
      if (!Array.isArray(rowTags)) continue;
      for (const tag of new Set(rowTags)) {
        if (typeof tag === "string") tally.set(tag, (tally.get(tag) ?? 0) + 1);
      }
    }
    const response = json(tags.map(tag => ({ tag, count: tally.get(tag) ?? 0 })));
    if (results.length >= TAG_COUNTS_SCAN_LIMIT) response.headers.set("X-Counts-Approximate", "1");
    return response;
  }

  // GET /export — complete backup, entries oldest first: a restore inserts in this order and
  // rowids should follow time (the keyword AND tier reads the index newest-rowid-first).
  // POST /import re-sorts anyway, so files taken before this order still restore correctly.
  // Complete backup: every entry plus the edges, projects and skills tables. Single
  // unbounded SELECTs are acceptable here: D1 handles tens of thousands of rows in
  // one read and this route runs on explicit user action only. If response size
  // ever becomes a problem, add ?after= cursor support then, not now.
  if (url.pathname === "/export" && request.method === "GET") {
    // An export-only token (sbx_) is checked before requireIdentity and reads as a caller who
    // is on exactly the token's teams and has no personal memory. Not a token that resolves
    // is a 401 for the whole request, never a smaller export.
    const exportToken = hasExportTokenPrefix(request);
    let auth: Identity;
    if (exportToken) {
      const resolved = await resolveExportToken(request, env);
      if (!resolved) return json({ ok: false, error: "Unauthorized", code: "invalid_token" }, 401);
      auth = exportTokenIdentity(resolved.teamIds, resolved.closedLockers);
      // One closed locker refuses the whole export: a smaller file would look like a complete backup.
      for (const id of resolved.teamIds) assertLockerOpen(auth, id);
    } else {
      const who = await requireIdentity(request, env);
      if (who instanceof Response) return who;
      auth = who;
    }
    // A member's backup is their readable set — personal plus company — not the
    // whole deployment. Same unbounded-SELECT budget note as below applies.
    // ?workspace= and ?team= narrow it the way every other read route does.
    const layer = readWorkspaceParam(url);
    if (layer instanceof Response) return layer;
    if (exportToken && layer === "personal") return json({ ok: false, error: 'workspace must be "company"' }, 400);
    const team = readTeamQueryParam(url, auth, layer);
    if (team instanceof Response) return team;
    const readScope = { layer: exportToken ? "company" as const : layer, teamId: team };
    const scope = scopeWhereForRead(auth, readScope);

    // Texts of others that nobody approved yet: only for someone signed in who may decide about them, never for a token.
    const reviews = auth.auth.via === "session" && (await mayDecide(env, auth));

    // One batch, so one moment: a locker that closes and opens again while this runs is in all of it or in none.
    const [entryRead, edgeRead, projectRead, closedRead, skillRead, skillCount] = await env.DB.batch<Record<string, any>>([
      ...exportStatements(env, scope),
      env.DB.prepare(`SELECT w.id AS id, w.name AS name FROM json_each(?) j JOIN workspaces w ON w.id = j.value WHERE ${lockerClosedSql("w.id")}`)
        .bind(JSON.stringify(auth.companyWorkspaceIds)),
      ...exportSkillsStatements(env, auth, scopeWhereForRead(auth, readScope, "s.workspace_id"), exportToken, reviews),
    ]);
    const entryRows = entryRead.results ?? [], edgeRows = edgeRead.results ?? [], projectRows = projectRead.results ?? [];
    const closed = (closedRead.results ?? []) as { id: string; name: string }[];
    if (exportToken) {
      // One that was closed at that moment: refused as above, not a smaller backup. And the token must still be good.
      if (closed.length) throw lockerClosed(closed[0]);
      if (!(await resolveExportToken(request, env))) return json({ ok: false, error: "Unauthorized", code: "invalid_token" }, 401);
    }

    const entries = entryRows.map(exportedEntry);
    const edges = edgeRows.map(exportedEdge);
    // Every row says which workspace it came from; POST /import?restore_teams=1 reads it.
    // teams: the caller's own teams only (same list and order as GET /team/workspaces),
    // narrowed like the rows, so the file names nothing the caller cannot read.
    const projects = projectRowsOf(projectRows);
    const allTeams = layer === "personal" ? [] : await exportedTeams(env, openTeams(auth).filter(id => !closed.some(c => c.id === id)), auth.teams);
    const teams = allTeams.filter(t => !team || t.id === team);
    const skills = exportedSkills(skillRead.results ?? [], skillCount.results?.[0]?.n ?? 0);
    noteRead(auth, [...entryRows, ...skills.skills].map(r => ({ workspace_id: r.workspace_id })), { action: "exported" });
    // A key's own exports are not counted: a backup makes one every night, and the key itself was a warning when it was made.
    if (auth.auth.via !== "key" && !exportToken) {
      const shared = [...entryRows, ...skills.skills].filter(r => isCompanyWorkspace(auth, r.workspace_id)).length;
      if (shared) await noteSign(env, "export", auth.userId, shared);
    }
    return json({ ok: true, exported_at: Date.now(), version: 3, entries, edges, projects, ...skills, teams });
  }

  // POST /import — round-trip counterpart to GET /export (issue #217). Inserts by
  // export id (skip if exists), preserves created_at/updated_at/tags/source, defers
  // embedding via vector_ids=[] so POST /vectorize-pending can backfill without
  // burning the Workers AI quota in one request. Does NOT go through /capture.
  //
  // Paged positionally: one call examines entries[offset .. offset+limit), then —
  // once entries are exhausted — edges[edge_offset .. edge_offset+limit) and
  // projects[project_offset .. project_offset+limit), and skills from skill_offset, at
  // most ten a call. Clients resend the same file with the next_offset/next_edge_offset/
  // next_project_offset/next_skill_offset from the previous response until all four
  // remaining counts are 0. See importExportPayload for why
  // this is what keeps a large restore inside this codebase's self-imposed D1
  // query budget (well under the platform's real per-invocation ceiling).
  if (url.pathname === "/import" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    // Not left to ensureDbReady, which goes on after a failed pass: an import is often a freshly
    // deployed brain's first request, which is exactly when the schema ALTERs have
    // not run yet and every insert would fail on a missing column. Latched after
    // the first call, so this costs nothing in the steady state.
    await initializeDatabase(env);

    let body: unknown;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }

    const parsed = parseImportBody(body);
    if (!parsed.ok) return json({ ok: false, error: parsed.error }, 400);
    // A file goes to My Locker, or back to several teams: neither is a key's one team.
    assertKeyHasLocker(auth.personalWorkspaceId);
    if (auth.auth.via === "key") {
      for (const entry of parsed.payload.entries) if (Array.isArray(entry?.tags)) entry.tags = withoutTrustTags(entry.tags) as string[];
    }

    const limit = parseImportLimit(url.searchParams.get("limit"));
    const offset = parseImportOffset(url.searchParams.get("offset"));
    const edgeOffset = parseImportOffset(url.searchParams.get("edge_offset"));
    const projectOffset = parseImportOffset(url.searchParams.get("project_offset"));
    const skillOffset = parseImportOffset(url.searchParams.get("skill_offset"));
    // Only a person who is signed in writes a skill. With a token or a key the notes come back and the skills are counted.
    const skillsFor = auth.auth.via === "session" ? auth : undefined;
    // By default import lands in the caller's own personal workspace, never the
    // company layer: a restore is not a share, and the company layer is only
    // ever reached through POST /share ("move, not copy"). ?restore_teams=1 asks
    // for the file's team rows to go back to teams the caller is on; the person
    // importing is still the author. Checked here, before any write.
    const placement = teamPlacement(auth, url.searchParams.get("restore_teams") === "1", parsed.payload.team_map);
    if (!placement.ok) return json({ ok: false, error: placement.error }, 400);
    const { resolveWorkspace } = placement;
    if (resolveWorkspace) {
      // The whole file, not this page, so a refused restore writes nothing. A link has no row here:
      // `readable` below leaves out the teams this person may not add to.
      const named = [...parsed.payload.entries, ...(parsed.payload.projects ?? []), ...(skillsFor ? parsed.payload.skills ?? [] : [])].map((r) => (r as { workspace_id?: unknown } | null)?.workspace_id);
      for (const ws of new Set(named)) assertTeamWrite(auth, resolveWorkspace(typeof ws === "string" ? ws : undefined), "create");
    }
    const writeCtx = { workspaceId: auth.personalWorkspaceId, actorId: auth.userId };
    const summary = await importExportPayload(env, parsed.payload, {
      limit, offset, edgeOffset, projectOffset, skillOffset, skillsFor, writeCtx, ctx, hideExistingProjects: auth.auth.saveOnly,
      resolveWorkspace, stoppedModes: (ws) => stoppedModes(auth, ws), readable: placement.readable?.filter((ws) => teamRefusal(auth, ws, "link") === null),
    });
    return json(summary);
  }

  // POST /forget — delete-by-id, mirrors the MCP `forget` tool. With { permanent: true, confirm: id,
  // nonce } it is Delete forever (T-0089.4.7) instead: it acts only on the trash row with that nonce
  // (the trash view's row), never on a live memory, and is never offered as an MCP tool or parameter.
  if (url.pathname === "/forget" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { id?: string; permanent?: unknown; confirm?: unknown; nonce?: unknown };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (!body.id?.trim()) return json({ ok: false, error: "id is required" }, 400);
    const id = body.id.trim();

    if ("permanent" in body) {
      if (auth.auth.via === "key") return json({ ok: false, error: "A key can move a memory to the trash. Deleting it forever takes a person." }, 403);
      if (cameWithCode(auth.auth)) return json({ ok: false, error: NOT_WITH_A_CODE, code: "code_not_enough" }, 403);
      if (body.permanent !== true) return json({ ok: false, error: "permanent must be true" }, 400);
      if (body.confirm !== id) return json({ ok: false, error: "confirm must equal id" }, 400);
      const nonce = body.nonce;
      if (typeof nonce !== "string" || nonce === "") {
        return json({ ok: false, error: "nonce is required: Delete forever works on a trash row only. Forget the memory first, then delete it from the trash." }, 400);
      }

      const trashed = await getTrashedEntry(env, auth, id);
      if (!trashed || trashed.nonce !== nonce) return json({ ok: false, error: `No trashed entry found with ID: ${id}`, code: "already_gone" }, 404);
      const denied = assertCanMutateEntry(auth, trashed);
      if (denied) return json({ ok: false, error: denied.message, code: "forbidden" }, 403);

      const result = await deleteForever(env, id, { actorId: auth.userId, channel: "rest" }, trashed.workspace_id, nonce);
      if (result.status === "on_hold") return json({ ok: false, error: keptMessage(KEPT_UNDONE.forever), code: "on_hold" }, 409);
      if (result.status === "not_allowed") return json({ ok: false, error: "This account cannot delete notes for good. They stay in the trash.", code: "not_allowed" }, 403);
      if (result.status === "not_found") return json({ ok: false, error: `No trashed entry found with ID: ${id}`, code: "already_gone" }, 404);
      return json({ ok: true, id, permanent: true, deletedVectors: result.deletedVectors });
    }

    const row = await getReadableEntry(env, auth, id);
    if (!row) return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);
    const denied = assertCanMutateEntry(auth, row);
    if (denied) return json({ ok: false, error: denied.message, code: "forbidden" }, 403);

    const cfg = await resolveConfig(env);
    const result = await forgetEntry(id, env, { actorId: auth.userId, channel: "rest" }, { reason: "forget", config: cfg, trashOnly: cameWithCode(auth.auth) }, row.workspace_id as string, ctx);

    if (result.status === "on_hold") return json({ ok: false, error: keptMessage(KEPT_UNDONE.forget), code: "on_hold" }, 409);
    if (result.status === "not_found") {
      return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);
    }
    if (result.status === "not_allowed") return json({ ok: false, error: TOO_LARGE_FOR_TRASH, code: "not_allowed" }, 403);

    // Round 4 re-review MINOR: the tier-3 case (not trashed) already has its own reliable
    // life-end marker, written in forgetEntry's own batch (trashManyStatements) -- this
    // fire-and-forget richer event would only duplicate it, so it is skipped for that case alone.
    if (result.trashed) {
      auditEvent(env, ctx, {
        entryId: id, actorId: auth.userId, event: "deleted",
        payload: { deletedVectors: result.vectorCount, channel: "rest", trash: result.trashed, reason: "forget", ...(result.edgesDropped ? { edgesDropped: true } : {}) },
      });
    }
    return json({ ok: true, id, deletedVectors: result.vectorCount, trash: result.trashed, retention_days: cfg.TRASH_RETENTION_DAYS, validity: result.validity });
  }

  // POST /restore — bring a memory back from the trash, with its links and index.
  if (url.pathname === "/restore" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { id?: string; nonce?: unknown; confirm_sensitive?: unknown };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (!body.id?.trim()) return json({ ok: false, error: "id is required" }, 400);
    const id = body.id.trim();
    const nonce = optionalNonce(body);
    if (nonce === null) return json({ ok: false, error: "nonce must be a non-empty string" }, 400);

    const trashed = await getTrashedEntry(env, auth, id);
    // With a nonce, only that exact trash row: a stale view never restores a row that replaced it.
    if (!trashed || (nonce !== undefined && trashed.nonce !== nonce)) return json({ ok: false, error: `No trashed entry found with ID: ${id}`, code: "already_gone" }, 404);
    const denied = assertCanMutateEntry(auth, trashed);
    if (denied) return json({ ok: false, error: denied.message, code: "forbidden" }, 403);
    assertTeamWrite(auth, trashed.workspace_id, "restore");

    const cfg = await resolveConfig(env);
    const result = await restoreEntry(env, trashed, { actorId: auth.userId, channel: "rest", confirmSensitive: confirmation(body.confirm_sensitive) }, cfg, ctx);
    if (result.status === "not_found") return json({ ok: false, error: `No trashed entry found with ID: ${id}`, code: "already_gone" }, 404);
    if (result.status === "conflict") return json({ ok: false, error: `An entry with ID ${id} already exists`, code: "id_taken" }, 409);
    if (result.status === "reembed_failed") return json({ ok: false, error: "Could not restore: re-indexing failed. Try again." }, 502);

    auditEvent(env, ctx, {
      entryId: id, actorId: auth.userId, event: "restored",
      payload: { channel: "rest", edgesRestored: result.edgesRestored, trashedReason: result.trashedReason },
    });
    return json({ ok: true, id, edgesRestored: result.edgesRestored, vectorCount: result.vectorCount, validity: result.validity });
  }

  // GET /trash (BE-2, T-0101.2.1, contract 4.3) — the dashboard trash view's page reader.
  // Q10: listTrash already narrows to what the reader can restore.
  if (url.pathname === "/trash" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    const limitParam = url.searchParams.get("limit");
    let limit = 20;
    if (limitParam !== null) {
      const parsed = Number(limitParam);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        return json({ ok: false, error: "limit must be an integer between 1 and 50" }, 400);
      }
      limit = parsed;
    }

    const cursorParam = url.searchParams.get("cursor") ?? undefined;
    if (cursorParam !== undefined && decodeTrashCursor(cursorParam) === null) {
      return json({ ok: false, error: "cursor is invalid" }, 400);
    }

    const layerParam = url.searchParams.get("layer") ?? undefined;
    if (layerParam !== undefined && layerParam !== "personal" && layerParam !== "company") {
      return json({ ok: false, error: 'layer must be "personal" or "company"' }, 400);
    }

    const cfg = await resolveConfig(env);
    const { items, nextCursor } = await listTrash(env, auth, {
      limit, cursor: cursorParam, layer: layerParam as "personal" | "company" | undefined, config: cfg,
    });
    return json({ ok: true, retention_days: cfg.TRASH_RETENTION_DAYS, items, next_cursor: nextCursor });
  }

  // POST /undo — reverse the most recent change to a memory (or a specific earlier version, with
  // to_version), or restore it from the trash when nothing live remains. Mirrors the MCP `undo`
  // tool; both call revertEntry, so REST and MCP undo leave identical rows and versions.
  if (url.pathname === "/undo" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { id?: string; to_version?: unknown; nonce?: unknown; group?: unknown; confirm_sensitive?: unknown };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    // Reviewer MAJOR (server.ts's MCP undo had the same gap): a body naming both a single id and
    // a group is ambiguous about which write the caller wants; refused before any read.
    if (body.group !== undefined) return json({ ok: false, error: "Pass either id or group (POST /undo/group), not both." }, 400);
    if (!body.id?.trim()) return json({ ok: false, error: "id is required" }, 400);
    const id = body.id.trim();
    const nonce = optionalNonce(body);
    if (nonce === null) return json({ ok: false, error: "nonce must be a non-empty string" }, 400);

    let toVersion: number | undefined;
    if (body.to_version !== undefined) {
      if (typeof body.to_version !== "number" || !Number.isInteger(body.to_version) || body.to_version < 1) {
        return json({ ok: false, error: "to_version must be a positive integer" }, 400);
      }
      toVersion = body.to_version;
    }

    // The workspace THIS call's own scoped read authorizes (Class 1): a live row's, or — undo of a
    // forget — a trashed row's. revertEntry reads the row again moments later on its own; pinning
    // its CAS guard to what this read found is what keeps an unshare in that gap from landing (the
    // same reason forgetEntry, updateEntryContent and appendToEntry all take this same parameter).
    // No permission check here: revertEntry's own canRevert applies rule (b) (a member's own newest
    // change on a company row), which assertCanMutateEntry alone would wrongly refuse.
    const liveRow = await getReadableEntry(env, auth, id, "id, workspace_id");
    const trashedRow = liveRow ? null : await getTrashedEntry(env, auth, id);
    const authorizedWorkspaceId = (liveRow?.workspace_id ?? trashedRow?.workspace_id) as string | undefined;

    const cfg = await resolveConfig(env);
    const result = await revertEntry(env, auth, id, { actorId: auth.userId, channel: "rest", confirmSensitive: confirmation(body.confirm_sensitive) }, cfg, toVersion, authorizedWorkspaceId ?? "", nonce, ctx);

    switch (result.status) {
      case "reverted":
        return json({
          ok: true, id, status: "reverted", targetSeq: result.targetSeq, message: revertedMessage(id, result), validity: result.validity,
          ...(result.recreatedIncomingId ? { recreatedIncomingId: result.recreatedIncomingId } : {}),
          ...(result.incomingTruncated ? { incomingTruncated: true } : {}),
          ...(result.keptIncoming ? { keptIncoming: result.keptIncoming } : {}),
          ...(result.deferredIncoming ? { deferredIncoming: result.deferredIncoming } : {}),
        });
      case "restored":
        return json({
          ok: true, id, status: "restored", message: restoredMessage(id, result), validity: result.validity,
          ...(result.mirrorSource ? { mirrorWarning: true } : {}),
        });
      // 5.6: 200 { ok, result: "released", id } — REST and MCP release leave identical rows except channel.
      case "released":
        return json({ ok: true, id, result: "released", message: `Released entry ${id}. It is back in recall.` });
      case "no_change":
        return json({ ok: true, id, status: "no_change", changed: false, message: `Entry ${id} already matches that version; nothing changed.` });
      // A hidden version reads exactly like one that never existed (D-SH): never reveals whether
      // history predating a share exists.
      case "unreadable":
        return json({ ok: false, error: unreadableMessage(id) }, 404);
      case "pruned":
        return json({ ok: false, error: prunedMessage(id, toVersion!, result.oldestKept, cfg.VERSION_KEEP), oldestKept: result.oldestKept, code: "version_gone" }, 404);
      case "not_found":
        if (result.gone) return json({ ok: false, error: goneMessage(id, result.gone, cfg.TRASH_RETENTION_DAYS), gone: result.gone, code: "memory_gone" }, 404);
        return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);
      case "forbidden":
        return json({ ok: false, error: FORBIDDEN_MSG, code: "forbidden" }, 403);
      case "mirrored":
        return json({ ok: false, error: mirrorUndoError(result.source), code: "synced_note" }, 409);
      case "stale":
        return json({ ok: false, error: "Entry changed after you looked at it; check history and try again.", code: "changed" }, 409);
      case "nothing_to_undo":
        return json({ ok: false, error: `Entry ${id} has no recorded changes to undo.`, code: "nothing_to_undo" }, 409);
      case "reembed_failed":
        return json({ ok: false, error: "Couldn't update: search did not update. The memory is unchanged. Try again.", code: "search_unavailable" }, 500);
    }
  }

  // POST /undo/group — "undo all" or "release all" a burst the brief's changes line grouped
  // (5.9). Kept separate from POST /undo above, so contract 4.4 (T-0089.6.6) is untouched.
  // Membership is re-derived from the reader's own scope on every call, never trusted from the
  // client (undoGroup, src/memory/undo.ts). Each call reverts at most UNDO_GROUP_PAGE memories;
  // the caller loops while remaining > 0, the same pattern as POST /vectorize-pending.
  if (url.pathname === "/undo/group" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { group?: unknown; id?: unknown };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (body.id !== undefined) return json({ ok: false, error: "Pass either id (POST /undo) or group, not both." }, 400);
    if (typeof body.group !== "string" || !body.group.trim()) return json({ ok: false, error: "group is required" }, 400);

    const cfg = await resolveConfig(env);
    const result = await undoGroup(env, auth, body.group.trim(), { actorId: auth.userId, channel: "rest" }, cfg, ctx);
    if (!result) return json({ ok: false, error: "Invalid or unreadable group" }, 404);

    return json({ ok: true, results: result.results, done: result.done, remaining: result.remaining, group: result.group });
  }

  // GET /entry — one full row by id, for the dashboard graph view's tap-to-open
  // (/graph ships 80-char labels only; fattening it with full content would bloat
  // every graph load to serve a per-tap need). Dashboard-only, no MCP twin.
  if (url.pathname === "/entry" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    const id = url.searchParams.get("id")?.trim();
    if (!id) return json({ ok: false, error: "id is required" }, 400);

    // Everything the brain knows about one memory, in the one row read it was
    // already doing. The dashboard's detail view shows what the pipeline
    // decided — importance, how often this was recalled, whether it has ever
    // lost a contradiction — and none of it was reachable before v2.3.
    // Scoped like the list above it: an id outside the caller's readable set
    // reads as a missing entry rather than someone else's memory.
    const scope = scopeWhere(auth);
    // validity: any: GET /entry is a listing/detail view, not a current-facts answer (5.9)
    // scope-checked: the superseded_by subquery pins its closer `s` to entries.workspace_id — the outer row's own, already scoped by the caller's clause above
    const row = await env.DB.prepare(
      `SELECT id, content, tags, source, created_at, COALESCE(updated_at, created_at) AS last_updated,
              importance_score, recall_count, contradiction_wins, contradiction_losses, vector_ids,
              workspace_id, actor_id, when_at, when_kind, when_source, valid_from, valid_until,
              ${supersededBySql("entries")} AS superseded_by_json
       FROM entries WHERE id = ? AND ${scope.clause}`
    ).bind(id, ...scope.bindings).first() as Record<string, any> | null;
    if (!row) return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);

    noteRead(auth, [row]);

    let vectorIds: unknown[] = [];
    try { vectorIds = JSON.parse(row.vector_ids ?? "[]"); } catch { vectorIds = []; }

    // BE-7 (T-0101.1.1): history's versions read is the ONE new statement /entry gains. The events
    // read below is the SAME one `timeline` always made — chain.rows' own actor ids just ride along
    // as extraLabelActorIds, so the one `users` lookup that call already does covers version actors
    // too, and buildEntryHistoryFromReads never reads entry_events or users a second time.
    const config = await resolveConfig(env);
    const chain = await loadHistory(env, auth, { id: row.id as string, content: row.content as string }, config.VERSION_KEEP);
    const timelineResult = await readEntryTimeline(
      env, id, auth, String(row.actor_id ?? ""), undefined, false, String(row.workspace_id ?? ""), chain.rows.map(r => r.actor_id),
      String(row.source ?? ""),
    );
    const { timeline, labelMap } = timelineResult;
    const history = await buildEntryHistoryFromReads(env, auth, {
      id: row.id as string, workspace_id: String(row.workspace_id ?? ""), actor_id: String(row.actor_id ?? ""),
      content: row.content as string, created_at: row.created_at as number, valid_until: row.valid_until as number | null,
    }, config, chain, timelineResult);
    const layer = layerOf(auth, row.workspace_id);
    const actor = actorFields(String(row.actor_id ?? ""), labelMap, {
      viewerId: auth.userId,
      source: row.source as string,
    });
    const tags = JSON.parse(row.tags ?? "[]");
    const validity = validitySummary({
      createdAt: row.created_at as number,
      validFrom: row.valid_from as number | null | undefined,
      validUntil: row.valid_until as number | null | undefined,
      tags,
      supersededBy: parseSupersededBy(row.superseded_by_json as string | null | undefined),
    });

    return json({
      ok: true,
      entry: {
        id: row.id,
        content: row.content,
        tags,
        source: row.source,
        created_at: row.created_at,
        updated_at: row.last_updated ?? row.created_at,
        importance_score: row.importance_score ?? 0,
        recall_count: row.recall_count ?? 0,
        contradiction_wins: row.contradiction_wins ?? 0,
        contradiction_losses: row.contradiction_losses ?? 0,
        // Whether recall can see it at all — the dashboard already surfaces
        // "not indexed" in lists, and the detail view should agree.
        indexed: Array.isArray(vectorIds) && vectorIds.length > 0,
        when_at: row.when_at ?? null,
        when_kind: row.when_kind ?? null,
        when_source: row.when_source ?? null,
        workspace: layer, ...(auth.companyWorkspaceIds.length > 1 && { workspace_id: row.workspace_id }),
        ...actor,
        valid_from: validity.validFrom,
        valid_from_stated: validity.validFromStated,
        valid_until: validity.validUntil,
        validity_state: validity.validityState,
        superseded_by: validity.supersededBy,
        retracted_source: validity.retractedSource,
        // Whether this caller may edit or forget it, answered by the very
        // predicate the mutation routes enforce with — so the dashboard stops
        // offering an action it will be refused for. One flag rather than two
        // because the server checks edit and delete through the same guard
        // (assertCanEditContent is a re-export of assertCanMutateEntry), and two
        // flags that can never disagree are one flag. Both columns are already
        // in the SELECT above: no extra query.
        can_edit: assertCanMutateEntry(auth, {
          workspace_id: String(row.workspace_id ?? ""),
          actor_id: String(row.actor_id ?? ""),
        }) === null,
        ...editRefusal(auth, row.workspace_id),
        timeline,
        history,
      },
    });
  }

  // GET /entry/version — the full text, tags and status of one visible version, for the
  // dashboard's "Show all" on a history row (contract 4.2, BE-8, T-0101.1.1).
  if (url.pathname === "/entry/version" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    const id = url.searchParams.get("id")?.trim();
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    const seqParam = url.searchParams.get("seq");
    const seq = seqParam === null ? NaN : Number(seqParam);
    if (!Number.isInteger(seq) || seq < 1) return json({ ok: false, error: "seq must be a positive integer" }, 400);

    const config = await resolveConfig(env);
    const result = await readEntryVersion(env, auth, id, seq, config);
    if (!result.ok) {
      const messages: Record<typeof result.reason, string> = {
        pruned: `Version ${seq} of entry ${id} is no longer kept (only the last ${config.VERSION_KEEP} changes are). The oldest kept is version ${result.oldestKept}.`,
        not_visible: `No version ${seq} of entry ${id} is visible to you.`,
        no_version: `Entry ${id} has no version ${seq}.`,
      };
      return json({
        ok: false, error: messages[result.reason], reason: result.reason, code: "version_gone",
        ...(result.reason === "pruned" ? { oldest_kept: result.oldestKept } : {}),
      }, 404);
    }
    return json({
      ok: true, id: result.id, seq: result.seq, content: result.content, tags: result.tags,
      status: result.status, held: result.held, at: result.at, reason: result.reason, channel: result.channel,
      client: result.client, actor_name: result.actor_name,
    });
  }

  // POST /share — move an entry between the caller's personal and the company
  // workspace (the two-layer visibility model). MOVE semantics: one canonical
  // row, edges follow it, audited. Mirrors the MCP `share` tool.
  if (url.pathname === "/share" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { id?: string; workspace?: string; team?: unknown; confirm_sensitive?: unknown };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (!body.id?.trim()) return json({ ok: false, error: "id is required" }, 400);
    if (body.workspace !== undefined && body.workspace !== "personal" && body.workspace !== "company") {
      return json({ ok: false, error: 'workspace must be "personal" or "company"' }, 400);
    }
    const target = (body.workspace ?? "company") as ShareTarget;
    const teamRead = readTeamParam(body.team, auth, target);
    if (teamRead.error) return json({ ok: false, error: teamRead.error }, 400);

    const id = body.id.trim();
    const result = await moveEntry(id, target, env, auth, { actorId: auth.userId, channel: "rest", confirmSensitive: confirmation(body.confirm_sensitive) }, teamRead.teamId, ctx);

    if (result.status === "not_found") {
      return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);
    }
    if (result.status === "forbidden") {
      return json({ ok: false, error: "Only the entry's author or an admin can move it out of this locker", code: "forbidden" }, 403);
    }
    if (result.status === "conflict") {
      return json({ ok: false, error: "Entry changed while saving, try again", code: "changed" }, 409);
    }
    if (result.status === "on_hold") return json({ ok: false, error: keptMessage(KEPT_UNDONE.move), code: "on_hold" }, 409);
    if (result.status === "pending") {
      const pending = await pendingFor(env, result.requestId, result.workspaceId);
      return json({ ok: true, id, status: "pending", pending, message: `It is waiting for approval to join ${pending.team.name}. It stays in My Locker until then.` }, 202);
    }
    // Additive, and only for someone on several teams.
    const landedIn = target === "company" ? await teamWrittenTo(env, auth, result.workspaceId) : undefined;
    const teamField = landedIn ? { team: landedIn } : {};
    if (result.status === "no_change") {
      return json({ ok: true, id, status: "no_change", ...teamField });
    }

    // The shared/unshared event is written inside moveEntry's own batch (M5): no separate audit here.
    // Before the response: the D1 move is already committed, so a Vectorize outage here can only
    // cost this cosmetic ranking follow-up, never the state change itself.
    ctx.waitUntil(restampVectorWorkspace(env, result.vectorIds, result.workspaceId));
    return json({ ok: true, id, status: result.status, workspaceId: result.workspaceId, fromWorkspaceId: result.fromWorkspaceId, ...teamField });
  }

  // POST /status — set lifecycle status, mirrors the MCP `set_status` tool
  if (url.pathname === "/status" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { id?: string; status?: string };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (!body.id?.trim()) return json({ ok: false, error: "id is required" }, 400);
    if (!(STATUS_VALUES as readonly string[]).includes(body.status ?? "")) {
      return json({ ok: false, error: `status must be one of: ${STATUS_VALUES.join(", ")}` }, 400);
    }

    const id = body.id.trim();
    const status = body.status as MemoryStatus;
    const row = await getReadableEntry(env, auth, id);
    if (!row) return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);
    const denied = assertCanMutateEntry(auth, row);
    if (denied) return json({ ok: false, error: denied.message, code: "forbidden" }, 403);
    assertTeamWrite(auth, row.workspace_id, "status");

    const result = await applyStatus(id, status, env, { actorId: auth.userId, channel: "rest" }, await resolveConfig(env), row.workspace_id as string, ctx);

    if (result.status === "not_found") {
      return json({ ok: false, error: `No memory found with ID: ${id}`, code: "memory_gone" }, 404);
    }
    if (result.status === "reembed_failed") {
      return json({ ok: false, error: "Could not change the status: re-indexing failed. Nothing changed. Try again.", code: "search_unavailable" }, 502);
    }

    auditEvent(env, ctx, { id: result.eventId, entryId: id, actorId: auth.userId, event: "status_changed", payload: { status, channel: "rest" } });
    return json({ ok: true, id, status, indexed: result.indexed, validity: result.validity });
  }

  return null;
}

/** An optional trash-row nonce: undefined when absent, null when present but not a non-empty string. */
function optionalNonce(body: { nonce?: unknown }): string | undefined | null {
  if (!("nonce" in body) || body.nonce === undefined) return undefined;
  return typeof body.nonce === "string" && body.nonce !== "" ? body.nonce : null;
}
