import type { Env } from "../env";
import { noteRead } from "../access-log/log";
import { resolveConfig } from "../config";
import { RECALL_MAX_TOP_K, LLM_MODEL, SEMANTIC_PAUSED_DETAIL, SEMANTIC_UNAVAILABLE_DETAIL } from "../constants";
import { buildEntryFilterQuery } from "../capture/entry";
import { compressTag } from "../compression/digest";
import { AiPausedError, aiPausedMessage, aiPausedResponse, runLlm } from "../lib/ai-budget";
import { CORS_HEADERS, intParam, json, readWorkspaceParam, readTeamQueryParam } from "../lib/http";
import { requireIdentity, type Identity } from "../lib/identity";
import { listTeamWorkspaces } from "../lib/team-admin";
import { assertTeamWrite, editRefusal, teamRefusal } from "../lib/team-policy";
import { assertCanMutateEntry } from "../lib/entry-access";
import { layerOf, scopeWhereForRead, readScopeWorkspaces } from "../lib/scope";
import { actorFields, lookupActorLabels, resolveActorFilter } from "../lib/actors";
import { KIND_VALUES, type MemoryKind } from "../memory/kind";
import { recallEntries } from "../recall/search";
import type { StandingFire } from "../recall/types";
import { readBody } from "../oauth/register";
import { readProjectParam } from "./project-param";
import { allowanceFor, snippetOf } from "../recall/snippet";
import { editedCanonicalAt } from "../quarantine/tags";
import { parseSupersededBy, validitySummary } from "../recall/validity-view";
import { parseValidityDate } from "../memory/validity";

/**
 * Add the caller's workspace predicate before ORDER BY and LIMIT.
 *
 * Finds the OUTER query's own WHERE/ORDER BY, not the first occurrence in the
 * string: buildEntryFilterQuery's superseded_by subquery (T-0089.2.1) carries
 * its own WHERE and ORDER BY, textually earlier, which a first-match
 * `.replace()` would splice the scope clause into instead — landing on a bare
 * `workspace_id` inside a subquery that joins `edges` and `entries`, where it
 * is ambiguous between the two. The outer " ORDER BY" is always the LAST one;
 * the subquery's own FROM clause is "FROM edges g JOIN entries s", never the
 * literal "FROM entries", so the last occurrence of that is always the outer one too.
 */
function scopeEntryFilterQuery(
  identity: Identity,
  q: { sql: string; bindings: unknown[] },
  layer?: "personal" | "company",
  teamId?: string,
): { sql: string; bindings: unknown[] } {
  const scope = scopeWhereForRead(identity, { layer, teamId });
  const orderByAt = q.sql.lastIndexOf(" ORDER BY");
  // scope-exempt: string search over q.sql, which buildEntryFilterQuery already produced and this function is about to scope; not a query of its own
  const fromEntriesAt = q.sql.lastIndexOf("FROM entries");
  const hasOuterWhere = q.sql.slice(fromEntriesAt, orderByAt).includes("WHERE");
  const sql = `${q.sql.slice(0, orderByAt)} ${hasOuterWhere ? "AND" : "WHERE"} ${scope.clause}${q.sql.slice(orderByAt)}`;
  return { sql, bindings: [...q.bindings.slice(0, -1), ...scope.bindings, ...q.bindings.slice(-1)] };
}

const standingJson = (identity: Identity, f: StandingFire) => ({
  id: f.id,
  content: f.content,
  created_at: f.createdAt,
  workspace: f.workspace,
  actor_name: f.actorName ?? null, ...(f.actorKind && { actor_kind: f.actorKind }),
  project: f.project,
  score: parseFloat((f.score * 100).toFixed(1)),
  ...(f.why ? { why: f.why } : {}), ...editRefusal(identity, f.workspaceId),
});

/** Cloudflare's limit for an address. A body has none, so without this a search could be far longer in one than it can be in a GET. */
const MAX_SEARCH_LENGTH = 16_384;

/** The body of POST /recall as the address of the same GET. What the request's own address says is not looked at. */
async function searchInBody(request: Request): Promise<URL | Response> {
  const tooLong = () => json({ ok: false, error: "The search is too long" }, 413);
  const text = await readBody(request, MAX_SEARCH_LENGTH);
  if (text === null) return tooLong();
  let body: unknown;
  try { body = JSON.parse(text); } catch { /* refused below */ }
  if (typeof body !== "object" || body === null) return json({ ok: false, error: "The body must be a JSON object" }, 400);
  const url = new URL("/recall", request.url);
  for (const [name, value] of Object.entries(body)) {
    if (value === null) continue;
    if (!["string", "number", "boolean"].includes(typeof value)) return json({ ok: false, error: `${name.slice(0, 40)} must be text, a number, true or false` }, 400);
    url.searchParams.set(name, String(value));
  }
  return url.href.length > MAX_SEARCH_LENGTH ? tooLong() : url;
}

export async function handleRecallRoutes(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  // GET /list
  if (url.pathname === "/list" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const identity = auth;
    // Floor of 0 as well as the cap: SQLite reads a negative LIMIT as no limit
    // at all, so `?n=-1` used to return the whole entries table.
    const n = intParam(url, "n", { fallback: 20, min: 0, max: 100 });
    if (n instanceof Response) return n;
    const tag = url.searchParams.get("tag")?.trim() || undefined;
    const after = intParam(url, "after");
    if (after instanceof Response) return after;
    const before = intParam(url, "before");
    if (before instanceof Response) return before;
    const workspace = readWorkspaceParam(url);
    if (workspace instanceof Response) return workspace;
    const team = readTeamQueryParam(url, identity, workspace);
    if (team instanceof Response) return team;
    // Who wrote it, as a filter. Resolved here rather than in the builder
    // because resolution needs the caller's identity: the value that reaches
    // SQL is always a user id from the caller's own roster, so `?actor=` can
    // narrow the scoped listing and can never reach outside it.
    const actorParam = url.searchParams.get("actor")?.trim();
    let actor: string | undefined;
    if (actorParam) {
      const resolved = await resolveActorFilter(env, identity, actorParam);
      if (!resolved.ok) return json({ ok: false, error: resolved.error }, 400);
      actor = resolved.actorId;
    }

    // Resolved among the same workspaces the entry read may see, so a slug that only
    // exists in a colleague's personal workspace is unknown here, never a silent empty list.
    const project = await readProjectParam(env, identity, url, { layer: workspace, teamId: team });
    if (project instanceof Response) return project;

    const { sql, bindings } = scopeEntryFilterQuery(identity, buildEntryFilterQuery({ n, tag, after, before, actor, project, waitingFor: identity.companyWorkspaceIds.length ? identity.userId : undefined }), workspace, team);
    const { results } = await env.DB.prepare(sql).bind(...bindings).all();
    const rows = results as Record<string, unknown>[];
    noteRead(identity, rows);
    // Each row reports its layer so the dashboard can badge cards and offer
    // share/unshare without knowing the caller's workspace ids itself.
    const companyRows = rows.filter((r) => layerOf(identity, r.workspace_id) === "company");
    const labelMap = await lookupActorLabels(
      env,
      companyRows.map((r) => String(r.actor_id ?? "")),
    );
    return json(rows.map((r) => {
      const layer = layerOf(identity, r.workspace_id);
      const { superseded_by_json, waiting_json, ...rest } = r as Record<string, unknown> & { superseded_by_json?: string | null; waiting_json?: string | null };
      const validity = validitySummary({
        createdAt: Number(r.created_at),
        validFrom: r.valid_from as number | null | undefined,
        validUntil: r.valid_until as number | null | undefined,
        tags: JSON.parse((r.tags as string) ?? "[]"),
        supersededBy: parseSupersededBy(superseded_by_json),
      });
      // actor_name is always present, null where there is no author to name —
      // the same contract GET /recall's results carry. It used to be added only
      // on company rows, which made the KEY's existence depend on whether the
      // page happened to contain a shared memory: on a personal brain it never
      // appeared at all, so a client could not tell "nobody wrote this" from
      // "this deployment does not report authors".
      return {
        ...rest,
        workspace: layer,
        valid_from: validity.validFrom,
        valid_from_stated: validity.validFromStated,
        valid_until: validity.validUntil,
        validity_state: validity.validityState,
        superseded_by: validity.supersededBy,
        retracted_source: validity.retractedSource,
        // The same answer GET /entry gives, from the same predicate the mutation
        // routes enforce with: a card the caller cannot edit says so before they
        // try. Computed for every row, not only company ones, so a client can
        // read a missing field as "old Worker" and a present `true` as a real
        // answer. workspace_id and actor_id are already in the projection —
        // layerOf reads the first and lookupActorLabels the second — so this
        // costs no query.
        can_edit: assertCanMutateEntry(identity, {
          workspace_id: String(r.workspace_id ?? ""),
          actor_id: String(r.actor_id ?? ""),
        }) === null,
        ...editRefusal(identity, r.workspace_id),
        ...(waiting_json ? { waiting: JSON.parse(waiting_json) } : {}),
        ...(layer === "company"
          ? actorFields(String(r.actor_id ?? ""), labelMap, {
              viewerId: identity.userId,
              source: String(r.source ?? ""),
            })
          : { actor_name: null }),
      };
    }));
  }

  // POST /recall: GET /recall with its parameters in the body, because an address ends up in logs. It becomes that request
  // here, so the two cannot differ in what they check, answer or note in the access log.
  let asking: Identity | undefined;
  if (url.pathname === "/recall" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const asked = await searchInBody(request);
    if (asked instanceof Response) return asked;
    url = asked;
    asking = auth;
  }

  // GET /recall: semantic search, mirrors the MCP `recall` tool
  if (asking || url.pathname === "/recall" && request.method === "GET") {
    const auth = asking ?? await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const identity = auth;

    const query = url.searchParams.get("query")?.trim();
    if (!query) return json({ ok: false, error: "query is required" }, 400);

    const topK = intParam(url, "topK", { fallback: 5, min: 1, max: RECALL_MAX_TOP_K });
    if (topK instanceof Response) return topK;
    const tag = url.searchParams.get("tag")?.trim() || undefined;
    const after = intParam(url, "after");
    if (after instanceof Response) return after;
    const before = intParam(url, "before");
    if (before instanceof Response) return before;
    const kindParam = url.searchParams.get("kind")?.trim();
    const kind = kindParam && (KIND_VALUES as readonly string[]).includes(kindParam) ? kindParam as MemoryKind : undefined;
    const hops = intParam(url, "hops", { fallback: 0, min: 0, max: 3 });
    if (hops instanceof Response) return hops;
    const workspace = readWorkspaceParam(url);
    if (workspace instanceof Response) return workspace;
    const team = readTeamQueryParam(url, identity, workspace);
    if (team instanceof Response) return team;
    // Long memories are shortened by default so API/CLI consumers get a bounded
    // payload. Renderers that show the whole memory (the dashboard) pass full=1.
    const full = ["1", "true", "yes"].includes((url.searchParams.get("full") ?? "").toLowerCase());

    // Off by default: `why` adds a structured trace to every result.
    const explain = ["1", "true", "yes"].includes((url.searchParams.get("explain") ?? "").toLowerCase());

    // Opt-out only: recallEntries already defaults synthesize to true (src/recall/search.ts), so
    // omitting this or passing anything else keeps every existing caller byte-identical. Hooks
    // that want recall without an LLM synthesis call (e.g. Cursor's per-prompt recall, R1 in
    // 20-free-tier-ledger.md) pass synthesize=false or synthesize=0.
    const synthesizeParam = url.searchParams.get("synthesize");
    const synthesize = synthesizeParam === "false" || synthesizeParam === "0" ? false : undefined;

    const project = await readProjectParam(env, identity, url, { layer: workspace, teamId: team });
    if (project instanceof Response) return project;

    const cfg = await resolveConfig(env);
    const asOfParam = url.searchParams.get("as_of")?.trim();
    let asOf: number | undefined;
    if (asOfParam) {
      if (after !== undefined || before !== undefined) return json({ ok: false, error: "Pass as_of, or after/before, not both." }, 400);
      const parsed = parseValidityDate(asOfParam, Date.now(), cfg.TIMEZONE, "end");
      if (typeof parsed !== "number") return json({ ok: false, error: parsed.error }, 400);
      asOf = parsed;
    }
    const { matches, insight, semanticUnavailable, semanticPause, insightPause, queryUsed, queryTokens, compoundStale, asOf: asOfHeader, standing, receipt } = await recallEntries({ query, topK, tag, after, before, kind, hops, project, explain, synthesize, channel: "rest" }, env, ctx, cfg, { identity, workspaceFilter: workspace, teamId: team, asOf });

    if (!matches.length) {
      return json({
        ok: true,
        results: [],
        query_used: queryUsed,
        semantic_unavailable: semanticUnavailable,
        ...(semanticPause ? { ai_paused: true, resets_at: semanticPause.resetsAt } : {}),
        receipt,
        ...(asOfHeader ? { as_of: { at: asOfHeader.at, not_recorded_before: asOfHeader.notRecordedBefore } } : {}),
        // A standing instruction can fire above zero results (spec 15 2.8 step 5).
        ...(standing?.length ? { standing: standing.map((f) => standingJson(identity, f)) } : {}),
        message: semanticUnavailable
          ? `Semantic search was unavailable or incomplete for this query, so only keyword and tag matches were considered. ${semanticPause ? SEMANTIC_PAUSED_DETAIL : SEMANTIC_UNAVAILABLE_DETAIL}`
          : "Nothing found matching that query.",
      });
    }

    return json({
      ok: true,
      query_used: queryUsed,
      compound_stale: compoundStale ?? null,
      receipt,
      ...(asOfHeader ? { as_of: { at: asOfHeader.at, not_recorded_before: asOfHeader.notRecordedBefore } } : {}),
      ...(standing?.length ? { standing: standing.map((f) => standingJson(identity, f)) } : {}),
      results: matches.map((m, i) => {
        const s = full
          ? { text: m.content, truncated: false, fullLength: (m.content ?? "").length }
          : snippetOf(m.content, allowanceFor(i, m.score, cfg), { queryTokens });
        return {
          id: m.id,
          content: s.text,
          truncated: s.truncated,
          full_length: s.fullLength,
          score: parseFloat((m.score * 100).toFixed(1)),
          tags: m.tags,
          source: m.source,
          created_at: m.createdAt,
          updated_at: m.updatedAt,
          stale_as_of: m.staleAsOf,
          updated: m.isUpdate,
          hop: m.hop,
          workspace: m.workspace ?? null, ...(identity.companyWorkspaceIds.length > 1 && { workspace_id: m.workspaceId ?? null }), ...editRefusal(identity, m.workspaceId),
          actor_name: m.workspace === "company" ? (m.actorName ?? null) : null, ...(m.actorIsYou && { actor_is_you: true }), ...(m.actorKind && { actor_kind: m.actorKind }),
          via_provenance: m.viaProvenance ?? null,
          via_type: m.viaType ?? null,
          linked_at: m.viaLinkedAt ?? null,
          related_to: m.viaFrom ?? null,
          similar: m.similar?.map(s => ({ id: s.id, created_at: s.createdAt })) ?? [],
          edited_canonical_at: editedCanonicalAt(m.tags),
          valid_from: m.validFrom,
          valid_from_stated: m.validFromStated,
          valid_until: m.validUntil,
          validity_state: m.validityState,
          superseded_by: m.supersededBy,
          retracted_source: m.retractedSource,
          ...(asOfHeader ? {
            as_of_text_changed_at: m.asOfTextChangedAt ?? null,
            status_at: m.statusAt ?? null,
            recorded_after_as_of: m.recordedAfterAsOf ?? false,
            retracted_belief: m.retractedBelief ? { retracted_at: m.retractedBelief.retractedAt, attached_to: m.retractedBelief.attachedTo } : null,
          } : {}),
          ...(explain ? { why: m.why ?? null } : {}),
        };
      }),
      insight: insight || null,
      ...(insightPause ? { insight_paused: aiPausedMessage(insightPause), resets_at: insightPause.resetsAt } : {}),
      semantic_unavailable: semanticUnavailable,
      ...(semanticPause ? {
        ai_paused: true,
        resets_at: semanticPause.resetsAt,
        message: `Semantic search was unavailable for this query, so only keyword and tag matches were considered. ${SEMANTIC_PAUSED_DETAIL}`,
      } : {}),
    });
  }

  // POST /chat
  if (url.pathname === "/chat" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    let body: { query?: string; memories?: string };
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    if (!body.query?.trim()) return json({ ok: false, error: "query is required" }, 400);

    // The memories arrive numbered, dated and attributed (see the client's
    // serializer in public/js/recall.js and the MCP tool's mirror of it), so
    // the model has everything it needs to be specific — it just has to be
    // asked. The previous prompt ended "Be concise", and on a brain holding
    // three days of dense decisions "What did I decide recently?" came back as
    // one sentence about an unrelated email: the top match, summarised, with
    // the other four sources ignored.
    const systemPrompt = `You are a personal memory assistant. Answer the user's question using ONLY the memories provided.

Draw on every memory that bears on the question, not only the closest match — a question about decisions or plans usually has several answers, and reporting one of them is a wrong answer.

Anchor claims in time. The memories are dated; say "On 12 March you decided…" rather than "you decided…". If two memories disagree, say so and lead with the more recent one.

When the answer has several parts, give them as short bullets rather than one crowded sentence.

Cite as you go with the memory's number in square brackets, like [2], matching the numbered list you were given. Cite every claim.

Even if the match scores are low, extract any relevant facts and answer directly. Never say you don't have enough information if the answer exists anywhere in the memories.

Be specific and complete. Concision means leaving out filler, never leaving out facts.`;

    const userMessage = `Question: ${body.query}\n\nRelevant memories:\n${body.memories}`;
    const cfg = await resolveConfig(env);

    // Held open until the answer has been read to its end, so what it used is written.
    let answered = () => {};
    const read = new Promise<void>(resolve => { answered = resolve; });
    let stream: ReadableStream;
    try {
      stream = await runLlm(env, cfg, "chat", cfg.LLM_MODEL, {
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage }
        ],
        stream: true,
      }, () => answered());
    } catch (e) {
      if (e instanceof AiPausedError) return aiPausedResponse(e.pause);
      throw e;
    }
    ctx.waitUntil(read);

    return new Response(stream, {
      headers: { "Content-Type": "text/event-stream", ...CORS_HEADERS },
    });
  }

  // GET /digest
  if (url.pathname === "/digest" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const identity = auth;
    const tag = url.searchParams.get("tag")?.trim() || undefined;
    const projectParam = url.searchParams.get("project")?.trim() || undefined;
    if (tag && projectParam) return json({ ok: false, error: "pass either tag or project, not both" }, 400);
    if (!tag && !projectParam) return json({ ok: false, error: "tag or project parameter is required" }, 400);
    const workspaceFilter = readWorkspaceParam(url);
    if (workspaceFilter instanceof Response) return workspaceFilter;
    const team = readTeamQueryParam(url, identity, workspaceFilter);
    if (team instanceof Response) return team;
    // A digest writes: it adds a memory and marks every source, teammates' included. Teams this
    // person may not edit are left out and named; nothing left is a 403, before any model call.
    const digestible = async (workspaceIds: string[]) => {
      const refused = workspaceIds.filter(ws => teamRefusal(identity, ws, "edit") !== null);
      if (refused.length && refused.length === workspaceIds.length) assertTeamWrite(identity, refused[0], "edit");
      const leftOut = (await listTeamWorkspaces(env, refused)).map(({ id, name }) => ({ id, name }));
      return {
        workspaceIds: workspaceIds.filter(ws => !refused.includes(ws)),
        note: leftOut.length ? { teams_left_out: leftOut, message: `Left out because they limit who can add: ${leftOut.map(x => x.name || "Unnamed team").join(", ")}.` } : {},
      };
    };

    const pausedAnswer = (e: unknown): Response => {
      if (e instanceof AiPausedError) return aiPausedResponse(e.pause);
      throw e;
    };

    if (projectParam) {
      const rows = await readProjectParam(env, identity, url, { layer: workspaceFilter, teamId: team });
      if (rows instanceof Response) return rows;
      if (!rows) return json({ ok: false, error: "tag or project parameter is required" }, 400);
      const slug = rows[0].id;
      // Only workspaces that actually hold the project are rolled up: the registry is
      // workspace-bound, so a slug tagged elsewhere is not this project.
      const { workspaceIds, note } = await digestible([...new Set(rows.map(r => r.workspace_id))]);
      const projectResult = await compressTag(`project:${slug}`, env, ctx, {
        workspaceIds,
        project: rows,
        askedFor: true,
      }).catch(pausedAnswer);
      if (projectResult instanceof Response) return projectResult;
      if (!projectResult.synthesizedId) {
        return json({ project: slug, error: "Could not create digest: the project may have fewer than 10 eligible entries, or it was recently compressed.", code: "digest_empty", source_count: projectResult.entriesUsed, ...note });
      }
      noteRead(identity, [{ id: projectResult.synthesizedId, workspace_id: projectResult.workspaceId }], { covered: workspaceIds });
      return json({ project: slug, synthesis: projectResult.text, entry_id: projectResult.synthesizedId, source_count: projectResult.entriesUsed, ...note });
    }

    const { workspaceIds, note } = await digestible(readScopeWorkspaces(identity, { layer: workspaceFilter, teamId: team }));
    const result = await compressTag(tag!, env, ctx, { workspaceIds, askedFor: true }).catch(pausedAnswer);
    if (result instanceof Response) return result;

    if (!result.synthesizedId) {
      return json({ tag, error: "Could not create digest: the tag may have fewer than 10 eligible entries, or it was recently compressed.", code: "digest_empty", source_count: result.entriesUsed, ...note });
    }

    noteRead(identity, [{ id: result.synthesizedId, workspace_id: result.workspaceId }], { covered: workspaceIds });
    return json({ tag, synthesis: result.text, entry_id: result.synthesizedId, source_count: result.entriesUsed, ...note });
  }

  return null;
}
