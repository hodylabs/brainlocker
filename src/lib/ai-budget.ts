import type { Env } from "../env";
import type { Config } from "../config";
import { json } from "./http";
import { nextMidnightUtcIso, retryAfterSeconds } from "./daily-limit";

/**
 * Counts the Workers AI neurons this Brain Locker uses, per UTC day and per job, and decides what
 * waits when the daily limit is near. Counting never depends on the limit being on. A call is counted
 * when it ends, so a few that start at the same moment can go slightly past the limit.
 *
 * Counts are estimates of our own use only: Cloudflare's allowance belongs to the account, and a
 * Worker cannot see what the account's other projects spent.
 */

/** Cloudflare gives every account this many neurons per UTC day, on both plans. */
export const FREE_DAILY_NEURONS = 10_000;
/** What the Workers Paid plan charges above the free neurons. */
export const USD_PER_1000_NEURONS = 0.011;
export const AI_USAGE_KEEP_DAYS = 90;

/**
 * Neurons per million tokens, [input, output]. Read 2026-12-22 from
 * https://developers.cloudflare.com/workers-ai/platform/pricing/ (page dated 2026-12-14).
 * Models from Chinese makers are left out on purpose: this project does not use them.
 */
const RATES: Record<string, readonly [number, number]> = {
  "@cf/google/embeddinggemma-2": [154, 0],
  "@cf/pfnet/plamo-embedding-1b": [1_689, 0],
  "@cf/openai/gpt-oss-20b": [18_182, 27_273],
  "@cf/openai/gpt-oss-120b": [31_818, 68_182],
  "@cf/meta/llama-4-scout-17b-16e-instruct": [24_545, 77_273],
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": [26_668, 204_805],
  "@cf/meta/llama-3.1-70b-instruct-fp8-fast": [26_668, 204_805],
  "@cf/meta/llama-3.1-8b-instruct-fp8-fast": [4_119, 34_868],
  "@cf/meta/llama-3.1-8b-instruct-fp8": [13_778, 26_128],
  "@cf/meta/llama-3.1-8b-instruct-awq": [11_161, 24_215],
  "@cf/meta/llama-3.1-8b-instruct": [25_608, 75_147],
  // Not on the pricing page; counted as the plain 8B model, the dearest of that family.
  "@cf/meta/llama-3.1-8b-instruct-fast": [25_608, 75_147],
  "@cf/meta/llama-3.2-1b-instruct": [2_457, 18_252],
  "@cf/meta/llama-3.2-3b-instruct": [4_625, 30_475],
  "@cf/meta/llama-3.2-11b-vision-instruct": [4_410, 61_493],
  "@cf/mistralai/mistral-small-3.1-24b-instruct": [31_876, 50_488],
  "@cf/mistral/mistral-7b-instruct-v0.1": [10_000, 17_300],
  "@cf/google/gemma-3-12b-it": [31_371, 50_560],
  "@cf/google/gemma-4-26b-a4b-it": [9_091, 27_273],
  "@cf/ibm-granite/granite-4.0-h-micro": [1_542, 10_158],
  "@cf/nvidia/nemotron-3-120b-a12b": [45_455, 136_364],
};
// A model with no known rate counts at the highest rate on that page for its kind, never as free.
const UNKNOWN_TEXT_RATE = [127_273, 606_061] as const;
const UNKNOWN_INPUT_ONLY_RATE = [18_582, 0] as const;

export const AI_JOBS = ["search", "ranking", "sorting", "insights", "contradictions", "chat"] as const;
/**
 * search: turning notes and queries into vectors. ranking: ordering results. sorting: kind, importance
 * and the duplicate check. insights: nightly digests, weekly insights, dates. contradictions: two notes that may disagree, at night. chat: what a person asked
 * for and is waiting on (chat, recall summary, a digest on demand).
 */
export type AiJob = (typeof AI_JOBS)[number];

/**
 * The share of the daily limit at which each job starts to wait, on the total used so far. Search is
 * never paused: it costs almost nothing, and saving and finding notes must keep working.
 */
const PAUSE_AT: Record<AiJob, number> = { search: Infinity, ranking: 0.8, sorting: 0.9, insights: 0.9, contradictions: 0.7, chat: 1 };
/** The nightly work runs just after the reset, so alone each may take this much and the rest stays for the day. */
const SHARE: Partial<Record<AiJob, number>> = { insights: 0.5, contradictions: 0.1 };

export interface AiPause {
  /** "limit": our own daily limit. "cloudflare": the account's allowance is used up. */
  by: "limit" | "cloudflare";
  resetsAt: string;
}

/** A model call that did not run because the day's AI units are used up. Nothing was decided: try again later. */
export class AiPausedError extends Error {
  constructor(readonly pause: AiPause) {
    super(aiPausedMessage(pause));
    this.name = "AiPausedError";
  }
}

export function aiPausedMessage(pause: AiPause): string {
  return pause.by === "limit"
    ? "Brain Locker has reached its daily AI limit, so this has to wait. It resets at midnight UTC. Saving and searching still work. An admin can change the limit in Settings."
    : "Cloudflare's free AI allowance for this account is used up for today, so this has to wait. It resets at midnight UTC. Saving still works, and search matches words.";
}

/** 429 with the same envelope as the daily database limit (src/lib/daily-limit.ts), under its own error code. */
export function aiPausedResponse(pause: AiPause, now: number = Date.now()): Response {
  const res = json({ ok: false, error: "ai_limit", limit: pause.by, resets_at: pause.resetsAt, message: aiPausedMessage(pause) }, 429);
  res.headers.set("Retry-After", String(retryAfterSeconds(pause.resetsAt, now)));
  return res;
}

/**
 * True when Cloudflare refused a call because the account's daily free neurons are used up. The errors
 * page (read 2026-12-22) lists it as 3036 with HTTP 429; 4006 is what older reports show. 3040 "out of
 * capacity" is also a 429 but passes in moments, so it is not this.
 */
export function isAiAllowanceError(e: unknown): boolean {
  const { message, code, cause } = (e ?? {}) as { message?: unknown; code?: unknown; cause?: unknown };
  // Not inside an ID that the text quotes: one random ID in 4,096 has "-4006-" in it.
  return /(?<![\w-])(3036|4006)(?![\w-])|daily free allocation/i.test(`${code ?? ""} ${message ?? e}`) || (!!cause && cause !== e && isAiAllowanceError(cause));
}

interface DayCounts { day: string; at: number; byJob: Map<string, number> }
interface Counter {
  /** Counted but not yet written, by "day|job". */
  pending: Map<string, number>;
  /** Being written right now: still used, so still held against the limit, for WRITE_MAX_MS at most. */
  writing: Set<{ since: number; units: Map<string, number> }>;
  /** Today's written counts as last read, kept a few seconds so a run of calls costs one read. */
  read: DayCounts | null;
  cleanedDay: string;
  /** Until when to take Cloudflare's own refusal as still standing. */
  refusedUntil: number;
}
// Per isolate, keyed on the database binding so two databases never share a count.
const counters = new WeakMap<object, Counter>();
const READ_CACHE_MS = 30_000;
// A request that dies mid-write never says so. Past this its write has either landed, and is in the next read, or never will.
const WRITE_MAX_MS = 60_000;
// Short, because an upgrade to the paid plan lifts the refusal at once.
const REFUSED_CACHE_MS = 5 * 60_000;

function counterOf(env: Env): Counter {
  const key = env.DB as unknown as object;
  let c = counters.get(key);
  if (!c) counters.set(key, c = { pending: new Map(), writing: new Set(), read: null, cleanedDay: "", refusedUntil: 0 });
  return c;
}

const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);
const DAY_MS = 86_400_000;

const utf8 = new TextEncoder();
/** About four bytes a token in English; other scripts take more bytes, so they count higher, not lower. */
const estimateTokens = (text: string): number => Math.ceil(utf8.encode(text).length / 4);
const tokenCount = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Count one finished model call. `usage` is what the provider returned (prompt_tokens,
 * completion_tokens), used when it is there; otherwise the texts are measured. In memory only: the
 * entry points write it after the response (flushAiUse). Never throws.
 */
export function countAiUse(env: Env, job: AiJob, model: string, input: readonly string[], usage?: unknown, output = ""): void {
  try {
    const [inRate, outRate] = RATES[model] ?? (job === "search" ? UNKNOWN_INPUT_ONLY_RATE : UNKNOWN_TEXT_RATE);
    const u = (usage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown };
    const inTokens = tokenCount(u.prompt_tokens) ?? input.reduce((sum, text) => sum + estimateTokens(text), 0);
    const outTokens = tokenCount(u.completion_tokens) ?? estimateTokens(output);
    const { pending } = counterOf(env);
    const key = `${utcDay(Date.now())}|${job}`;
    pending.set(key, (pending.get(key) ?? 0) + (inTokens * inRate + outTokens * outRate) / 1_000_000);
  } catch (e) {
    console.error("Counting AI use failed (non-fatal):", e);
  }
}

/** Write what was counted: one batch, one row per job. A failed write keeps the count for the next one. Never throws. */
export async function flushAiUse(env: Env): Promise<void> {
  const c = counterOf(env);
  if (!c.pending.size) return;
  const taken = c.pending;
  c.pending = new Map();
  const write = { since: Date.now(), units: taken };
  c.writing.add(write);
  try {
    const today = utcDay(Date.now());
    const statements = [...taken].map(([key, units]) => {
      const [day, job] = key.split("|");
      return env.DB.prepare(
        `INSERT INTO ai_usage (day, job, units) VALUES (?, ?, ?) ON CONFLICT(day, job) DO UPDATE SET units = units + excluded.units`,
      ).bind(day, job, units);
    });
    if (c.cleanedDay !== today) {
      statements.push(env.DB.prepare(`DELETE FROM ai_usage WHERE day < ?`).bind(utcDay(Date.now() - AI_USAGE_KEEP_DAYS * DAY_MS)));
    }
    await env.DB.batch(statements);
    c.cleanedDay = today;
    if (c.read) for (const [key, units] of taken) {
      const [day, job] = key.split("|");
      if (day === c.read.day) c.read.byJob.set(job, (c.read.byJob.get(job) ?? 0) + units);
    }
  } catch (e) {
    for (const [key, units] of taken) c.pending.set(key, (c.pending.get(key) ?? 0) + units);
    console.error("Saving the AI use count failed (kept for the next write):", e);
  } finally {
    c.writing.delete(write);
  }
}

/**
 * Write the count once everything this invocation handed to waitUntil has settled, so work done after
 * the response is counted too. Call it before the work starts; run the returned function last.
 */
export function flushAiUseAfter(env: Env, ctx: ExecutionContext): () => void {
  const running: Promise<unknown>[] = [];
  const waitUntil = ctx.waitUntil.bind(ctx);
  ctx.waitUntil = (promise: Promise<unknown>) => { running.push(promise); waitUntil(promise); };
  return () => waitUntil((async () => {
    // The list grows while this runs: work started by earlier work is waited for too.
    for (let i = 0; i < running.length; i++) await Promise.resolve(running[i]).catch(() => {});
    await flushAiUse(env);
  })());
}

/** The limit in force, or null when it is off. */
export const aiDailyLimit = (config: Readonly<Config>): number | null =>
  config.AI_DAILY_LIMIT === "on" && config.AI_DAILY_LIMIT_NEURONS > 0 ? config.AI_DAILY_LIMIT_NEURONS : null;

/** Whether `job` has to wait, and why. null means go ahead. Costs at most one small read every 30 seconds. */
export async function aiPause(env: Env, config: Readonly<Config>, job: AiJob): Promise<AiPause | null> {
  if (job === "search") return null;
  const now = Date.now();
  const c = counterOf(env);
  if (now < c.refusedUntil) return { by: "cloudflare", resetsAt: nextMidnightUtcIso(now) };
  const limit = aiDailyLimit(config);
  if (limit === null) return null;
  const pause: AiPause = { by: "limit", resetsAt: nextMidnightUtcIso(now) };
  const day = utcDay(now);
  if (!c.read || c.read.day !== day || now - c.read.at > READ_CACHE_MS) {
    try {
      const { results } = await env.DB.prepare(`SELECT job, units FROM ai_usage WHERE day = ?`).bind(day).all<{ job: string; units: number }>();
      c.read = { day, at: now, byJob: new Map((results ?? []).map(r => [r.job, Number(r.units) || 0])) };
    } catch (e) {
      // Use unknown: someone waiting is served, and work that can wait does.
      console.error("Reading the AI use count failed (non-fatal):", e);
      return job === "chat" ? null : pause;
    }
  }
  for (const write of c.writing) if (now - write.since > WRITE_MAX_MS) c.writing.delete(write);
  const usedBy = (j: AiJob) => [c.pending, ...[...c.writing].map(w => w.units)].reduce((sum, m) => sum + (m.get(`${day}|${j}`) ?? 0), c.read?.byJob.get(j) ?? 0);
  const used = AI_JOBS.reduce((sum, j) => sum + usedBy(j), 0);
  if (used >= limit * PAUSE_AT[job]) return pause;
  return usedBy(job) >= limit * (SHARE[job] ?? Infinity) ? pause : null;
}

/** The pause behind a caught error, or null when it is some other failure. Remembers a refusal by Cloudflare. */
export function aiPauseFrom(e: unknown, env: Env): AiPause | null {
  if (e instanceof AiPausedError) return e.pause;
  if (!isAiAllowanceError(e)) return null;
  const now = Date.now();
  const resetsAt = nextMidnightUtcIso(now);
  counterOf(env).refusedUntil = Math.min(now + REFUSED_CACHE_MS, Date.parse(resetsAt));
  return { by: "cloudflare", resetsAt };
}

export interface LlmInput { messages: { role: string; content: string }[]; max_tokens?: number; stream: true }

/**
 * The one way to call a text model: waits its turn (throws AiPausedError), runs, and counts what the
 * stream used once it ends or is cancelled. The bytes pass through unchanged. `onEnd` runs once counted.
 */
export async function runLlm(env: Env, config: Readonly<Config>, job: AiJob, model: string, input: LlmInput, onEnd?: () => void): Promise<ReadableStream> {
  const pause = await aiPause(env, config, job);
  if (pause) throw new AiPausedError(pause);
  let stream: ReadableStream;
  try {
    // Workers AI requires `as any` here: the SDK types don't cover all models
    stream = await env.AI.run(model as any, input as any) as unknown as ReadableStream;
  } catch (e) {
    const refused = aiPauseFrom(e, env);
    throw refused ? new AiPausedError(refused) : e;
  }
  return countedStream(stream, (usage, output) => {
    countAiUse(env, job, model, input.messages.map(m => m.content), usage, output);
    onEnd?.();
  });
}

/**
 * Cloudflare does not document whether the binding's stream carries `usage` (its changelog says the
 * OpenAI-style one ends with it), so any event that has it is used, and the text is kept to measure when
 * none does. Reasoning is billed as output, so it is measured too.
 */
function countedStream(source: ReadableStream, done: (usage: unknown, output: string) => void): ReadableStream {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let output = "";
  let usage: unknown;
  let finished = false;
  const readLine = (line: string) => {
    if (!line.startsWith("data:")) return;
    try {
      const d = JSON.parse(line.slice(5));
      if (d?.usage) usage = d.usage;
      const delta = d?.choices?.[0]?.delta;
      for (const text of [d?.response, delta?.content, delta?.reasoning ?? delta?.reasoning_content]) if (typeof text === "string") output += text;
    } catch { /* "[DONE]", or a line the reader reports itself */ }
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    if (buffer) readLine(buffer);
    done(usage, output);
  };
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done: ended, value } = await reader.read();
        if (ended) { finish(); controller.close(); return; }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        lines.forEach(readLine);
        controller.enqueue(value);
      } catch (e) {
        finish();
        controller.error(e);
      }
    },
    async cancel(reason) {
      finish();
      await reader.cancel(reason);
    },
  });
}

export interface AiUsageReport {
  limit: number | null;
  resets_at: string;
  free_daily: number;
  /** Rounded AI units, by job, for each window. `days` is how many days the average covers. */
  today: { total: number; by_job: Record<AiJob, number>; extra_usd: number };
  last_7: { total: number; per_day: number; by_job: Record<AiJob, number> };
  last_30: { total: number; per_day: number; by_job: Record<AiJob, number> };
}

/** Everything the Settings meter shows, from one read of at most 90 days times five jobs. */
export async function aiUsageReport(env: Env, config: Readonly<Config>, now: number = Date.now()): Promise<AiUsageReport> {
  await flushAiUse(env);
  const { results } = await env.DB.prepare(`SELECT day, job, units FROM ai_usage ORDER BY day`).all<{ day: string; job: string; units: number }>();
  const rows = results ?? [];
  // A new install averages over the days it has counted, not over days before it existed.
  const counted = rows.length ? Math.round((Date.parse(utcDay(now)) - Date.parse(rows[0].day)) / DAY_MS) + 1 : 1;
  const window = (days: number) => {
    const from = utcDay(now - (days - 1) * DAY_MS);
    const by = Object.fromEntries(AI_JOBS.map(j => [j, 0])) as Record<AiJob, number>;
    let total = 0;
    for (const r of rows) if (r.day >= from && Object.hasOwn(by, r.job)) { by[r.job as AiJob] += r.units; total += r.units; }
    for (const j of AI_JOBS) by[j] = Math.round(by[j]);
    return { exact: total, total: Math.round(total), per_day: Math.round(total / Math.max(1, Math.min(days, counted))), by_job: by };
  };
  const today = window(1);
  const { exact: _7, ...last_7 } = window(7);
  const { exact: _30, ...last_30 } = window(30);
  const extra = Math.max(0, today.exact - FREE_DAILY_NEURONS) / 1000 * USD_PER_1000_NEURONS;
  return {
    limit: aiDailyLimit(config),
    resets_at: nextMidnightUtcIso(now),
    free_daily: FREE_DAILY_NEURONS,
    today: { total: today.total, by_job: today.by_job, extra_usd: Math.round(extra * 10_000) / 10_000 },
    last_7,
    last_30,
  };
}
