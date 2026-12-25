import { unreadLockerSql } from "../lib/lockers";
import type { Env } from "../env";
import { DEFAULTS, type Config } from "../config";
import { CLASSIFY_MAX_TOKENS, LLM_MODEL } from "../constants";
import { readStreamText } from "../lib/ai";
import { AiPausedError, runLlm } from "../lib/ai-budget";
import { withKind, type MemoryKind } from "../memory/kind";
import { NOT_HELD_SQL } from "../quarantine/tags";
import { hasCapsuleTag } from "../tags/system";
import { getStatus, withStatus } from "../memory/status";

function normalizeKind(raw: unknown): MemoryKind | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase();
  if (/episod|event|decision|milestone|occurrence/.test(v)) return "episodic";
  if (/semantic|fact|preference|knowledge|belief/.test(v)) return "semantic";
  return null;
}

function parseClassification(text: string): { importance: number; canonical: boolean; kind: MemoryKind | null } {
  const obj = text.match(/\{[^{}]*\}/);
  if (obj) {
    try {
      const p = JSON.parse(obj[0]);
      return {
        importance: p.importance >= 1 && p.importance <= 5 ? p.importance : 3,
        canonical: p.canonical === true,
        kind: normalizeKind(p.kind),
      };
    } catch { /* fall through */ }
  }
  const imp = text.match(/"importance"\s*:\s*([1-5])/);
  const can = text.match(/"canonical"\s*:\s*(true|false)/i);
  const knd = text.match(/"kind"\s*:\s*"?([a-zA-Z]+)/);
  return {
    importance: imp ? parseInt(imp[1], 10) : 3,
    canonical: can ? can[1].toLowerCase() === "true" : false,
    kind: knd ? normalizeKind(knd[1]) : null,
  };
}

/** Throws AiPausedError when the daily AI limit says wait: the note stays unsorted, to be sorted later. */
export async function classifyEntry(content: string, env: Env, config: Readonly<Config> = DEFAULTS): Promise<{ importance: number; canonical: boolean; kind: MemoryKind | null }> {
  let text: string;
  try {
    const stream = await runLlm(env, config, "sorting", config.LLM_MODEL, {
      messages: [{ role: "user", content:
        `Classify this memory. Respond with ONLY one JSON object and nothing else — no prose, no markdown, no code fences.\n` +
        `{"importance": <1-5>, "canonical": <true|false>, "kind": "episodic"|"semantic"}\n` +
        `importance: 1=trivial, 3=useful context, 5=critical decision or goal.\n` +
        `canonical: true ONLY for a confirmed decision, durable fact, or stated permanent preference that should be authoritative (be conservative; false for anything tentative, one-off, or event-like).\n` +
        `kind: "episodic" for a specific event/decision/milestone that happened at a point in time; "semantic" for a general fact, preference, or piece of knowledge.\n\n` +
        `Memory: ${content.slice(0, 500)}`,
      }],
      max_tokens: CLASSIFY_MAX_TOKENS,
      stream: true,
    });
    text = await readStreamText(stream);
  } catch (e) {
    if (e instanceof AiPausedError) throw e;
    return { importance: 0, canonical: false, kind: null };
  }
  return parseClassification(text);
}

const logUnsorted = (e: unknown): void => {
  if (e instanceof AiPausedError) console.warn("Sorting a new note is waiting for the daily AI limit to reset");
  else console.error("Classification failed (non-fatal):", e);
};

function sortedTags(tags: string[], kind: MemoryKind | null, canonical: boolean): string[] {
  if (kind) tags = withKind(tags, kind);
  if (canonical && getStatus(tags) === null && !hasCapsuleTag(tags)) tags = withStatus(tags, "canonical");
  return tags;
}

/** The write half of classification, shared by both schedulers below. A note edited meanwhile keeps its place in the queue. */
async function applyClassification(
  entryId: string, content: string,
  env: Env,
  { importance, canonical, kind }: { importance: number; canonical: boolean; kind: MemoryKind | null },
): Promise<void> {
  // versioning: exempt: vector bookkeeping — importance is a ranking signal, not undoable content
  await env.DB.prepare(`UPDATE entries SET importance_score = ? WHERE id = ? AND content = ?`).bind(importance, entryId, content).run();
  if (!kind && !canonical) return;
  // scope-exempt: by-id: the entry this background pass was queued for
  const row = await env.DB.prepare(`SELECT tags FROM entries WHERE id = ?`).bind(entryId).first() as Record<string, any> | null;
  if (!row) return;
  const readTags: string = row.tags ?? "[]";
  const tags = sortedTags(JSON.parse(readTags), kind, canonical);
  // versioning: exempt: hygiene (T-0089.10), compare-and-set on the tags read and the text judged; a miss is skipped, not overwritten
  await env.DB.prepare(`UPDATE entries SET tags = ? WHERE id = ? AND tags = ? AND content = ?`).bind(JSON.stringify(tags), entryId, readTags, content).run();
}

export function scheduleClassifyAndTag(
  entryId: string,
  content: string,
  env: Env,
  ctx: ExecutionContext,
  config: Readonly<Config> = DEFAULTS,
): void {
  ctx.waitUntil(
    classifyEntry(content, env, config)
      .then(c => applyClassification(entryId, content, env, c))
      .catch(logUnsorted)
  );
}

/**
 * Classify, then infer edges with the kind that classification just produced.
 *
 * One `classifyEntry` call feeding both halves, not two: the kind an edge type
 * needs to gate on is the same kind the tagger writes, and asking twice would
 * add a model call per capture to learn something already known.
 *
 * Inference runs whatever classification did. A failed or unparseable
 * classification degrades to `kind: null`, which costs the capture its typed
 * edge and nothing else — the generic edge is still drawn. Losing the graph
 * write because the classifier was unavailable would be a much worse trade.
 */
export function classifyThenInfer(
  entryId: string,
  content: string,
  env: Env,
  ctx: ExecutionContext,
  config: Readonly<Config>,
  // Return value ignored (only .catch() below reads the promise), so a caller
  // like inferEdgesOnWrite returning a count rather than void still fits.
  infer: (kind: MemoryKind | null) => Promise<unknown>,
): void {
  ctx.waitUntil(
    classifyEntry(content, env, config)
      .then(async c => { await applyClassification(entryId, content, env, c); return c.kind; })
      .catch(e => { logUnsorted(e); return null; })
      .then(kind => infer(kind).catch(e => console.error("Edge inference failed (non-fatal):", e)))
  );
}

/** Small, because the free plan gives the whole nightly run 10 ms of CPU: one read, ten calls, two batches. */
const NIGHTLY_UNSORTED_LIMIT = 10;
/** Saved after so many, or a run that is ended on its way would ask about the same notes every night. */
const UNSORTED_AT_A_TIME = 5;
const NIGHTLY_UNSORTED_AGE_MS = 7 * 86_400_000;

/**
 * Sort recent notes that have neither a kind nor a status, newest first: saved while the daily AI limit
 * was reached, or their call failed. Our own digests and insights are left alone. Older ones are the backlog POST /classify-pending sorts on request.
 * Stops at the first refusal; what is left keeps its turn for a later night.
 */
export async function classifyRecentUnsorted(env: Env, config: () => Promise<Readonly<Config>>): Promise<number> {
  const { results } = await env.DB.prepare(
    // scope-exempt: cron: deployment-wide maintenance; each note is judged alone and only its own tags change
    `SELECT id, content, tags FROM entries
      WHERE created_at > ? AND tags NOT LIKE '%"status:%' AND tags NOT LIKE '%"kind:%'
        AND tags NOT LIKE '%"synthesized"%' AND tags NOT LIKE '%"auto-%' AND ${NOT_HELD_SQL}
        AND NOT ${unreadLockerSql("workspace_id")}
      ORDER BY created_at DESC LIMIT ${NIGHTLY_UNSORTED_LIMIT}`
  ).bind(Date.now() - NIGHTLY_UNSORTED_AGE_MS).all<{ id: string; content: string; tags: string }>();
  if (!results?.length) return 0;
  const cfg = await config();
  let sorted = 0;
  let writes: D1PreparedStatement[] = [];
  const save = async () => {
    if (writes.length) await env.DB.batch(writes);
    sorted += writes.length;
    writes = [];
  };
  for (const [i, row] of results.entries()) {
    if (i && i % UNSORTED_AT_A_TIME === 0) await save();
    let verdict: Awaited<ReturnType<typeof classifyEntry>>;
    try {
      verdict = await classifyEntry(row.content, env, cfg);
    } catch (e) {
      logUnsorted(e);
      break;
    }
    const { importance, canonical, kind } = verdict;
    if (!kind && !canonical) continue;
    // versioning: exempt: hygiene, compare-and-set on the tags read and the text judged; a miss is skipped, not overwritten
    writes.push(env.DB.prepare(`UPDATE entries SET importance_score = ?, tags = ? WHERE id = ? AND tags = ? AND content = ?`)
      .bind(importance, JSON.stringify(sortedTags(JSON.parse(row.tags), kind, canonical)), row.id, row.tags, row.content));
  }
  await save();
  return sorted;
}
