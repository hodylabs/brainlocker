import { lockerStillOpen, skipClosed } from "../lib/team-policy";
import { unreadLockerSql } from "../lib/lockers";
import type { Env } from "../env";
import { DEFAULTS, resolveConfig, type Config } from "../config";
import { captureEntry } from "../capture/entry";
import { DIGEST_MAX_TOKENS, LLM_MODEL, SYSTEM_SOURCE, VERSION_ROW_BUDGET_BYTES } from "../constants";
import { readStreamText } from "../lib/ai";
import { AiPausedError, runLlm } from "../lib/ai-budget";
import { tagLikePattern, tagLikeSql } from "../memory/tag-sql";
import { MAX_PROJECT_PATTERNS, expandProjectFilter, projectFilterSql } from "../projects/filter";
import type { ProjectRow } from "../projects/registry";
import { PROJECT_TAG_PREFIX } from "../tags/system";
import { excludeHeld } from "../quarantine/tags";
import { hiddenRetractedSql } from "../memory/retracted";
import {
  compressionEligibilitySql,
  isTopicTag,
} from "./eligibility";
import type { ChangeContext } from "../lib/audit";
import { notWaitingSql } from "../approvals/waiting";
import { guardedSnapshotManyStatement, pruneManyStatement, Params } from "../memory/versions";

/** Throws AiPausedError when the daily AI limit says wait, so a caller never reads it as "nothing to digest". */
export async function synthesizeDigest(
  tag: string,
  rows: { id: string; content: string }[],
  env: Env,
  config: Readonly<Config> = DEFAULTS,
  /** A project digest's display name; the key itself (project:<slug>) is never shown. */
  label?: string,
  /** "chat" when a person asked for this digest and is waiting, "insights" for the nightly run. */
  job: "chat" | "insights" = "insights",
): Promise<string> {
  if (!rows.length) return "";

  const memoriesList = rows
    .map((r, i) => `[${i + 1}] ${r.content.slice(0, 400)}`)
    .join("\n\n");

  const subject = label === undefined ? `tagged "${tag}"` : `in the project "${label}"`;
  const stateOf = label === undefined ? `"${tag}"` : `the project "${label}"`;
  const prompt = `You are a Brain Locker assistant. Based on these stored memories ${subject}, write a single cohesive paragraph describing the current state of this area — what has been done, decided, and is being worked toward. Write as one flowing paragraph, not a list.

Memories:
${memoriesList}

State of ${stateOf}:`;

  let digest = "";
  try {
    const stream = await runLlm(env, config, job, config.LLM_MODEL, {
      messages: [{ role: "user", content: prompt }],
      max_tokens: DIGEST_MAX_TOKENS,
      stream: true,
    });
    digest = await readStreamText(stream);
  } catch (e) {
    if (e instanceof AiPausedError) throw e;
    console.error("synthesizeDigest LLM call failed (non-fatal):", e);
  }

  return digest.trim();
}

/**
 * What marks the sources of a digest, for the batch that saves it: a digest without its marks would be made again from the same
 * notes the next night. Versioned: a rollup can be undone. A batch that fails saves neither, and the next night tries again.
 *
 * `landed` in it: the digest is there, with this text and under this topic, and `onlyIf` holds. A merge that lost its row wrote
 * nothing, and a merge keeps the tags of the note it changed: without this topic's tag nobody finds the digest under it.
 *
 * Both the mark's WHERE and the snapshot's guard are built from the same per-source identity check
 * (P3: a snapshot of a CAS-guarded write carries the same guard), so they cannot drift. A source
 * that moved workspace mid-run, or whose text changed mid-run, misses the mark AND the version — a
 * phantom rollup version, stamped with the wrong workspace or over text the digest never saw, would
 * give it a 0.4x recall penalty and bar it from every future digest.
 *
 * The guard is (workspace_id, rowVersion, byte length of content) — read at the same moment the
 * digest read the content, not the content itself: at the nightly cron's own worst case (50
 * sources, its own `LIMIT 50`, up to 1 MB each), binding full content twice per source (the
 * snapshot guard and the mark's WHERE, each its own statement) measured ~100 MB in one batch on
 * real workerd D1 — the cron's whole subrequest budget for a single tag (COMPRESSION_MAX_TAGS_PER_RUN's
 * own "about six" estimate, off by more than 15x at that size). `rowVersion` is
 * COALESCE(updated_at, created_at) (entries.updated_at is NULL until first edit — see
 * updated-at-coalesced.test.ts), computed once at read time; this narrows, rather than closes, the
 * race an exact-content guard would catch: an edit landing in the same millisecond and producing
 * text of the identical byte length would still slip through. The tuple list travels as one JSON
 * parameter regardless of source count, so the whole batch is 3 statements, not 2N+1 — the D1
 * bound-parameter cap (100 per statement) is also why: an OR-chain of per-source scalar guards
 * would need 2 placeholders per source and blow that cap on its own past ~50 sources.
 *
 * A request made while the digest was being written changes none of that, so it is asked about too.
 *
 * The mark itself bumps updated_at (below) for exactly this reason: every writer of
 * entries.content has to, or rowVersion stops tracking "last touched" for whoever reads it next,
 * and a same-length edit could then slip past this guard at any time, not only within the same
 * millisecond the narrowing above accepts. Audited elsewhere (mirror.ts's CAS update, store.ts's
 * updateEntryContent/appendToEntry, capture/entry.ts's contradiction-resolution writes) — all
 * already do; this was the one that did not, inherited unchanged from #278 through both adversary
 * rounds until now.
 */
export function rolledUpStatements(
  env: Env, sources: { id: string; content: string; rowVersion: number }[],
  digest: { id: string; content: string; tag: string; onlyIf?: (p: Params) => string }, workspaceId: string, config: Readonly<Config>,
): D1PreparedStatement[] {
  const digestId = digest.id;
  const note = `\n\n[Digest: ${digestId}]`;
  const change: ChangeContext = { actorId: "", channel: "system:digest" };
  const now = Date.now();

  // One too large for the mark's text stays unmarked, instead of failing the batch.
  const entries = sources.map(s => ({ id: s.id, rowVersion: s.rowVersion, contentBytes: new TextEncoder().encode(s.content).length }))
    .filter(e => e.contentBytes <= VERSION_ROW_BUDGET_BYTES);
  // validity: any: the digest this batch saves, by id in the locker of its sources, existence only
  const landed = (p: Params) => `EXISTS (SELECT 1 FROM entries d WHERE d.id = ${p.add(digestId)} AND d.workspace_id = ${p.add(workspaceId)} AND d.content = ${p.add(digest.content)}
    AND ${tagLikeSql(digest.tag, "d.tags").replace("?", () => p.add(tagLikePattern(digest.tag)))})${digest.onlyIf ? ` AND ${digest.onlyIf(p)}` : ""}`;
  const p = new Params();
  const notep = p.add(note);
  const nowp = p.add(now);
  const ws = p.add(workspaceId);
  const tuples = p.add(JSON.stringify(entries.map(e => [e.id, e.rowVersion, e.contentBytes])));
  // versioning: snapshot
  const mark = env.DB.prepare(
    `UPDATE entries SET tags = json_insert(tags, '$[#]', 'rolled-up'), content = content || ${notep}, updated_at = ${nowp}
     WHERE id IN (SELECT json_extract(k.value, '$[0]') FROM json_each(${tuples}) k) AND +workspace_id = ${ws}
       AND EXISTS (
         SELECT 1 FROM json_each(${tuples}) t
         WHERE json_extract(t.value, '$[0]') = entries.id
           AND json_extract(t.value, '$[1]') = COALESCE(entries.updated_at, entries.created_at)
           AND json_extract(t.value, '$[2]') = length(CAST(entries.content AS BLOB))
       ) AND ${notWaitingSql("entries")} AND NOT ${unreadLockerSql("entries.workspace_id")} AND ${landed(p)}`,
  ).bind(...p.values());
  return [
    guardedSnapshotManyStatement(env, { entries, workspaceId, reason: "rollup", content: { kind: "suffix" }, change, meta: { digestId }, now, guard: g => `${notWaitingSql("e")} AND NOT ${unreadLockerSql("e.workspace_id")} AND ${landed(g)}` }),
    mark,
    pruneManyStatement(env, entries.map(e => e.id), config.VERSION_KEEP),
  ];
}

/**
 * A digest held as a draft (it contradicted a memory a system job may not rewrite) that is still
 * LIVE in one workspace for one tag. Bound: workspace id, then the tag's LIKE pattern.
 *
 * The `instr(lower(tags), '"conflict-held"') > 0` predicate is what makes the partial index
 * idx_entries_conflict_held usable, so the check reads only held rows, never the workspace
 * (test/unit/compress-held-plan.test.ts). This per-tag form serves a manual digest; the nightly run
 * reads every workspace's held set once (heldDigestSet) and passes it in. It runs only on the path
 * that would otherwise pay for a model call, after the cooldown and the source count.
 *
 * It releases when the person acts on the draft: edits it (`user-edited`), confirms it (status
 * canonical), deprecates it, or forgets it (the row is gone). One hidden for a source that was wrong holds nothing back.
 */
export const heldDigestSql = (indexed: boolean, tag: string): string => `
  SELECT id FROM entries${indexed ? " INDEXED BY idx_entries_conflict_held" : ""}
  WHERE instr(lower(tags), '"conflict-held"') > 0
    AND workspace_id = ?
    AND ${tagLikeSql(tag)}
    AND tags NOT LIKE '%"user-edited"%'
    AND tags NOT LIKE '%"status:canonical"%'
    AND tags NOT LIKE '%"status:deprecated"%'
    AND NOT ${hiddenRetractedSql()}
  LIMIT 1`;

/**
 * Is a held draft for this tag still waiting on the person? Forced onto the partial index, which
 * SQLite will not otherwise pick over the workspace index; a brain that has not built it yet
 * (`no such index`) retries once without the hint, as GET /projects does.
 */
async function hasHeldDigest(env: Env, workspaceId: string, tag: string): Promise<boolean> {
  try {
    return Boolean(await env.DB.prepare(heldDigestSql(true, tag)).bind(workspaceId, tagLikePattern(tag)).first());
  } catch (e) {
    if (!/no such index: idx_entries_conflict_held/i.test(String((e as Error)?.message ?? e))) throw e;
    return Boolean(await env.DB.prepare(heldDigestSql(false, tag)).bind(workspaceId, tagLikePattern(tag)).first());
  }
}

/** The key `heldDigestSet` holds a (workspace, tag) pair under. */
export const heldKey = (workspaceId: string, tag: string): string => `${workspaceId}\u0000${tag}`;

/** Most held digests one read returns. A read that comes back full may be incomplete, so callers treat it as unknown. */
export const HELD_DIGESTS_READ_LIMIT = 500;

/**
 * The read behind `heldDigestSet`: the held digests that are still live, as (workspace, tags) rows.
 * `workspaceId` narrows it to that workspace's slice; null reads every workspace (the corpus-wide
 * cron scan). Bounded by HELD_DIGESTS_READ_LIMIT: a held digest is at most one per tag and workspace, but holds never expire on their own.
 * Exported so the nightly run can ride it in the batch it already sends for its candidates.
 */
export function prepareHeldDigests(env: Env, workspaceId: string | null, indexed = true): D1PreparedStatement {
  // scope-exempt: cron: held-draft existence read for the nightly rollup; the workspace slice, when the run has one, is in the predicate, and only (workspace, tag) names are used, never content
  const sql = `
    SELECT workspace_id, tags FROM entries${indexed ? " INDEXED BY idx_entries_conflict_held" : ""}
    WHERE instr(lower(tags), '"conflict-held"') > 0
      AND tags LIKE '%"synthesized"%'
      AND tags NOT LIKE '%"user-edited"%'
      AND tags NOT LIKE '%"status:canonical"%'
      AND tags NOT LIKE '%"status:deprecated"%'
      AND NOT ${hiddenRetractedSql()}${workspaceId === null ? "" : "\n      AND workspace_id = ?"}
    LIMIT ${HELD_DIGESTS_READ_LIMIT}`;
  return env.DB.prepare(sql).bind(...(workspaceId === null ? [] : [workspaceId]));
}

/** The set of `heldKey(workspace, tag)` for every tag on the rows prepareHeldDigests returned. */
export function heldSetFrom(rows: readonly Record<string, unknown>[] | undefined): Set<string> {
  const held = new Set<string>();
  for (const row of rows ?? []) {
    let tags: unknown;
    try { tags = JSON.parse(String(row.tags ?? "[]")); } catch { continue; }
    if (!Array.isArray(tags)) continue;
    for (const t of tags) if (typeof t === "string") held.add(heldKey(String(row.workspace_id ?? ""), t));
  }
  return held;
}

/** Same read on its own, with the index hint and the `no such index` retry of hasHeldDigest. */
export async function heldDigestSet(env: Env, workspaceId: string | null): Promise<Set<string>> {
  try {
    return heldSetFrom((await prepareHeldDigests(env, workspaceId, true).all<Record<string, unknown>>()).results);
  } catch (e) {
    if (!/no such index: idx_entries_conflict_held/i.test(String((e as Error)?.message ?? e))) throw e;
    return heldSetFrom((await prepareHeldDigests(env, workspaceId, false).all<Record<string, unknown>>()).results);
  }
}

export interface CompressTagOptions {
  /** A person asked and is waiting: counted as "chat", so the nightly share of the daily AI limit does not apply. */
  askedFor?: true;
  /**
   * The (workspace, tag) pairs with a live held digest, already read once for the whole run
   * (heldDigestSet). Absent, compressTag asks per tag, as a manual digest does.
   */
  heldDigests?: ReadonlySet<string>;
  /** When set, roll up only these workspaces (an empty list is none, never all) and scope the 24h cooldown per workspace. */
  workspaceIds?: string[];
  /**
   * Registry-driven project digest: `tag` is `project:<slug>`, and members are the entries
   * carrying that tag or any alias in these rows (all rows for the one slug). Each workspace
   * is rolled up with ITS OWN row only, so one workspace's aliases never reach another's
   * entries. The `project:` namespace is otherwise refused as a topic, so only a registry row
   * can open this door.
   */
  project?: readonly ProjectRow[];
}

export async function compressTag(
  tag: string,
  env: Env,
  ctx: ExecutionContext,
  opts?: CompressTagOptions,
): Promise<{ synthesizedId: string | null; entriesUsed: number; text: string; workspaceId?: string }> {
  // Reject bookkeeping tags before the configuration lookup. A project digest is the one
  // exception, and only when the key really is that project's own tag.
  const projectRows = opts?.project?.length ? opts.project : undefined;
  if (projectRows ? tag !== `${PROJECT_TAG_PREFIX}${projectRows[0].id}` : !isTopicTag(tag)) {
    return { synthesizedId: null, entriesUsed: 0, text: "" };
  }
  const cfg = await resolveConfig(env);

  // Select and summarize one workspace at a time so private memories cannot be
  // pooled into a digest visible from another workspace.
  const scoped = opts?.workspaceIds !== undefined;
  let workspaces: string[];
  if (scoped) {
    workspaces = opts!.workspaceIds!;
  } else {
    const { results: workspaceRows } = await env.DB.prepare(
      // scope-exempt: cron: workspace discovery for the partitioned rollup below; returns workspace ids, never a row's content
      `SELECT DISTINCT workspace_id FROM entries WHERE NOT ${unreadLockerSql("workspace_id")}`
    ).all();
    workspaces = (workspaceRows as { workspace_id?: string }[]).map(r => r.workspace_id ?? "");
    if (!workspaces.length) workspaces.push("");
  }

  let synthesizedId: string | null = null;
  let synthesizedIn: string | undefined;
  let entriesUsed = 0;
  let text = "";

  for (const workspaceId of workspaces) {
    // The rollup is destructive, so a project's filter is built from this workspace's row
    // alone; a workspace without a row has no such project.
    const workspaceRows = projectRows?.filter(r => r.workspace_id === workspaceId);
    if (workspaceRows) {
      if (!workspaceRows.length) continue;
      if (expandProjectFilter(workspaceRows).patterns.length > MAX_PROJECT_PATTERNS) {
        console.warn(`Skipping digest of a project: more than ${MAX_PROJECT_PATTERNS} tag patterns in workspace "${workspaceId}"`);
        continue;
      }
    }

    // The 24h cooldown stays corpus-wide on purpose for the nightly cron: it gates
    // repetition, not visibility, so checking it across workspaces can only ever
    // postpone a digest by a day — it never moves one user's content into another
    // user's row. Manual GET /digest passes workspaceIds and gets a per-workspace
    // check instead, so one member's recent rollup does not block another's.
    let recentSynth: { id?: string } | null;
    if (scoped) {
      recentSynth = await env.DB.prepare(`
        SELECT id FROM entries
        WHERE tags LIKE '%"synthesized"%'
          AND ${tagLikeSql(tag)}
          AND created_at > ?
          AND NOT ${hiddenRetractedSql()}
          AND workspace_id = ?
        LIMIT 1
      `).bind(tagLikePattern(tag), Date.now() - 86400000, workspaceId).first();
    } else {
      // scope-exempt: cron: corpus-wide 24h cooldown existence check — id only, never returned; couples tenants on tag name only, no content crosses
      recentSynth = await env.DB.prepare(`
        SELECT id FROM entries
        WHERE tags LIKE '%"synthesized"%'
          AND ${tagLikeSql(tag)}
          AND created_at > ?
          AND NOT ${hiddenRetractedSql()}
        LIMIT 1
      `).bind(tagLikePattern(tag), Date.now() - 86400000).first();
    }

    if (recentSynth) {
      continue;
    }


    const member = workspaceRows
      ? projectFilterSql(workspaceRows)
      : { clause: tagLikeSql(tag), bindings: [tagLikePattern(tag)] };
    // validity: current: a replaced memory is not digest source material (5.5)
    const { results: rawEntriesRead } = await env.DB.prepare(`
      SELECT id, content, tags, COALESCE(updated_at, created_at) AS row_version FROM entries
      WHERE ${member.clause}
        AND tags NOT LIKE '%"synthesized"%'
        AND tags NOT LIKE '%"auto-pattern"%'
        AND tags NOT LIKE '%"auto-insight"%'
        AND tags NOT LIKE '%"rolled-up"%'
        AND tags NOT LIKE '%"capsule:%'
        AND tags NOT LIKE '%"capsule-slot:%'
        AND ${compressionEligibilitySql("", cfg)}
        AND (valid_until IS NULL OR valid_until > ${Date.now()})
        AND workspace_id = ?
        AND NOT ${unreadLockerSql("workspace_id")}
        AND ${notWaitingSql("entries")}
      ORDER BY created_at DESC
      LIMIT 50
    `).bind(...member.bindings, Date.now() - cfg.COMPRESSION_MIN_AGE_MS, workspaceId).all();
    // Codex review class E (T-0089.4.2): a held row's content is unreviewed and must never reach
    // synthesizeDigest's prompt, whatever score or age otherwise qualifies it as source material.
    const rawEntries = excludeHeld(rawEntriesRead as { id: string; content: string; tags: string; row_version: number }[]);

    if (rawEntries.length < 10) {
      continue;
    }

    // A held draft for this tag is not retried every cycle: the same sources would be re-summarised,
    // and the model paid for, only to be held again. See heldDigestSql for when it releases.
    if (opts?.heldDigests ? opts.heldDigests.has(heldKey(workspaceId, tag)) : await hasHeldDigest(env, workspaceId, tag)) {
      continue;
    }

    const rows = rawEntries.map(r => ({ id: r.id as string, content: r.content as string, rowVersion: r.row_version as number }));
    const label = workspaceRows?.[0].name;
    let digestText: string;
    try {
      digestText = await synthesizeDigest(tag, rows, env, cfg, label, opts?.askedFor ? "chat" : "insights");
    } catch (e) {
      // A digest already written for an earlier workspace is still reported.
      if (e instanceof AiPausedError && synthesizedId) break;
      throw e;
    }
    if (!digestText) continue;

    const provenance = label === undefined ? `tagged "${tag}"` : `in project "${label}"`;
    const content = `[Synthesized from ${rows.length} entries ${provenance}]\n\n${digestText}`;
    // The digest inherits the partition's workspace and keeps actor "" — system-
    // authored, like every pre-team pipeline row. Not credential-checked (systemWrite): it is built from
    // memories already stored, so it can only hold a key that was already there.
    const result = await captureEntry(content, ["synthesized", tag], SYSTEM_SOURCE, env, ctx, cfg,
      { workspaceId, actorId: "", onlyIf: lockerStillOpen(workspaceId) }, undefined, {
        systemWrite: "digest", channel: "system:digest",
        alongside: (id, text, onlyIf) => rolledUpStatements(env, rows, { id, content: text, tag, onlyIf }, workspaceId, cfg),
      }).catch(skipClosed);
    // The locker closed while this ran: nothing was saved, and nothing is marked.
    if (!result) continue;

    // Only a blocked capture (or a t7_refused one — never reachable here, a system job
    // never passes Track 7 parameters) wrote nothing. Every other status (flagged,
    // contradiction, merged, replaced) left a row that holds these sources' digest, and
    // rolled them up onto it in the same batch.
    if (result.status === "blocked" || result.status === "t7_refused") {
      continue;
    }
    // A protected draft is not a live digest: rolling sources up onto it would penalise and
    // rewrite user memories for a summary recall never shows. The digest retries next cycle.
    if (result.status === "contradiction_protected") {
      continue;
    }

    // Merged into a note without this topic's tag: nothing was marked.
    if (result.status === "merged" || result.status === "replaced") {
      // validity: any: the row this capture just wrote, existence only
      const found = await env.DB.prepare(`SELECT 1 FROM entries WHERE id = ? AND workspace_id = ? AND ${tagLikeSql(tag)}`)
        .bind(result.id, workspaceId, tagLikePattern(tag)).first();
      if (!found) continue;
    }

    // First successful digest defines the returned text/id; counts accumulate across
    // workspaces so a caller still learns how much was compressed tonight.
    if (!synthesizedId) {
      synthesizedId = result.id;
      synthesizedIn = workspaceId;
      text = digestText;
    }
    entriesUsed += rows.length;
  }

  return { synthesizedId, entriesUsed, text, workspaceId: synthesizedIn };
}
