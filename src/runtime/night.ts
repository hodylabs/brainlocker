import type { Env } from "../env";
import { classifyRecentUnsorted } from "../capture/classify";
import { COMPRESSION_MAX_TAGS_PER_RUN, runNightlyCompression } from "../compression/nightly";
import { RETIRE_DIGESTS_NIGHTLY, retireHiddenDigests } from "../compression/retire";
import { resolveConfig } from "../config";
import { runFtsMaintenance } from "../db/fts-backfill";
import { initializeDatabase } from "../db/init";
import { GRAPH_PASS_BACKFILL_LIMIT, runGraphPass } from "../graph/pass";
import { CLEANUP_STEPS, startCleanup, type CleanupRun } from "../memory/cleanup";
import { changesOf } from "../memory/versions";
import { jobFailed, type JobName } from "../sentry/report";
import { runStalenessPass, STALENESS_PASS_LIMIT } from "../staleness/pass";
import { runNightlyVectorizePending, VECTORIZE_PENDING_NIGHTLY_ROWS } from "../vectorize/pending";
import { runWhenExtractPass } from "../when/pass";
import { checkQueuedPairs, CONTRADICTIONS_PER_NIGHT } from "../contradictions/pairs";
import { recordNightSummary, RUN_MAX_MS, type NightSummary } from "./night-summary";
import { nextWorkspace } from "./rotation";

/**
 * The nightly maintenance, part by part. The free plan can end a run at any moment, or refuse its queries from some number
 * on, and a night with everything does not fit in one run there. So each part is written down before it starts, in one row
 * of sign_in_state ("NIGHT"), and the hourly runs go on from there, one part each. A run that nobody ends does all of them
 * in one go. When the night is done the row is gone, or keeps only the `shares`.
 */
interface Night {
  /** When it began. It makes every saved value a different one, which is what `save` compares. */
  began: number;
  part: number;
  starts: number;
  /** The one workspace the passes look at tonight (src/runtime/rotation.ts). Null: all of them. "" is a workspace too. */
  slice: string | null;
  /** Rows the clean-up has written, so that its parts stay within one night's number together. A part that was ended is not counted. */
  rows: number;
  counts: Omit<NightSummary, "ranAt">;
  /** After the clean-up of a new night: the pass an earlier night had got to. PARTS.length when it had no more. */
  resume?: number;
  /** By part, how much of its number it takes on, when that is not all: half after a run that did not get to its end, twice as much after one that did. */
  shares: Record<number, number>;
  /** How many parts there were when this was written: `part` and `shares` go by position. */
  parts: number;
}

const SMALLEST_SHARE = 1 / 64;
const some = (night: Night, n: number) => Math.max(1, Math.floor(n * (night.shares[night.part] ?? 1)));

/** insightsProposed stays 0: the insights have crons of their own. */
const NO_COUNTS: Night["counts"] = { digestsWritten: 0, linksInferred: 0, claimsFlagged: 0, insightsProposed: 0, whenExtracted: 0, whenJudged: 0, whenSkipped: 0 };

/** A part that was started this often and never got to its end lets the others go first, until the next night. */
const MAX_STARTS = 2;

/** The last one, when there: whether an optional part is switched on. It is then left for an hourly run, because with the others it would be too many queries for one run. */
type Job = [JobName, (env: Env, ctx: ExecutionContext, night: Night, cleanup: CleanupRun) => Promise<unknown>, string?, ((env: Env) => Promise<boolean>)?];

/** What has to happen first, what makes notes nicer to have last. Dates apart from the pass before them, which may be too much for one run. */
const PARTS: Job[] = [
  ...CLEANUP_STEPS.map((step): Job => ["nightly cleanup", async (_env, _ctx, night, cleanup) => {
    await step(cleanup);
    night.rows = cleanup.rows;
  }, "Nightly cleanup failed (non-fatal):"]),
  // Deferred indexing (rows left at vector_ids '[]', e.g. an undo past its inline re-embed budget): a small bounded slice each night, so none waits on a caller.
  ["nightly vectorize-pending", (env, _ctx, night) => runNightlyVectorizePending(env, () => resolveConfig(env), some(night, VECTORIZE_PENDING_NIGHTLY_ROWS)), "Nightly vectorize-pending failed (non-fatal):"],
  ["FTS maintenance", (env) => runFtsMaintenance(env)],
  // Notes saved while the daily AI limit was reached, or whose sorting call failed.
  ["sorting recent notes", (env) => classifyRecentUnsorted(env, () => resolveConfig(env)), "Sorting recent notes failed (non-fatal):"],
  ["staleness pass", async (env, ctx, night) => { night.counts.claimsFlagged = (await runStalenessPass(env, ctx, night.slice, some(night, STALENESS_PASS_LIMIT))).flagged; }],
  ["when-extraction pass", async (env, ctx, night) => {
    // Its position is kept per locker. A night without one would read all of them from an old position and ask again.
    if (night.slice === null) return;
    const { ok, whenExtracted, whenJudged, whenSkipped } = await runWhenExtractPass(env, ctx, night.slice);
    Object.assign(night.counts, { whenExtracted, whenJudged, whenSkipped });
    // It has already put its own position back. Said here only so that an outage can be seen.
    if (!ok) console.error("when-extraction pass: batch write failed, cursor not advanced (non-fatal)");
  }],
  ["graph pass", async (env, ctx, night) => { night.counts.linksInferred = (await runGraphPass(env, ctx, night.slice, some(night, GRAPH_PASS_BACKFILL_LIMIT))).inserted; }],
  // Before the digests: what it frees can go into one the same night.
  ["retiring hidden digests", (env, _ctx, night) => retireHiddenDigests(env, night.slice, some(night, RETIRE_DIGESTS_NIGHTLY))],
  ["nightly compression", async (env, ctx, night) => { night.counts.digestsWritten = (await runNightlyCompression(env, ctx, night.slice, some(night, COMPRESSION_MAX_TAGS_PER_RUN))).digestsWritten; }],
  // For all lockers, not only tonight's: a person who saves two notes that disagree should not wait for their locker's turn.
  ["notes that may disagree", (env, _ctx, night) => checkQueuedPairs(env, some(night, CONTRADICTIONS_PER_NIGHT)),
    undefined, async (env) => (await resolveConfig(env)).NOTICE_CONTRADICTIONS === "on"],
];

/** What was saved. Anything this version did not write itself is as if there were nothing: the clean-up must not wait for somebody to repair a row. */
function readPlace(saved: string): Night | { part?: undefined; shares: Night["shares"] } {
  const whole = (v: unknown, from: number, to: number) => Number.isInteger(v) && (v as number) >= from && (v as number) < to;
  try {
    const n = JSON.parse(saved);
    if (n.parts === PARTS.length && Object.values(n.shares).every((s) => typeof s === "number" && s >= SMALLEST_SHARE && s <= 1)
      && (n.part === undefined || (whole(n.part, 0, PARTS.length) && whole(n.starts, 0, MAX_STARTS + 1) && Number.isFinite(n.rows)
        && (n.slice === null || typeof n.slice === "string") && (n.resume === undefined || whole(n.resume, CLEANUP_STEPS.length, PARTS.length + 1))
        && Object.keys(NO_COUNTS).every((k) => Number.isFinite(n.counts[k]))))) return n;
  } catch { /* the same */ }
  return { shares: {} };
}

/**
 * Tonight's parts, from the first that is not done. With `waiting`, the saved night the hourly read found, only one of them.
 * Stops as soon as the place cannot be saved: then the queries are refused, and the part before it did not finish either.
 */
export async function runNight(env: Env, ctx: ExecutionContext, waiting?: string): Promise<void> {
  let saved = waiting ?? "";
  if (!waiting) {
    await initializeDatabase(env);
    const row = await env.DB.prepare(`SELECT value, updated_at AS at FROM sign_in_state WHERE name = 'NIGHT'`).first<{ value: string; at: number }>();
    if (row && row.at > Date.now() - RUN_MAX_MS) return;
    saved = row?.value ?? "";
  }
  const old = readPlace(saved);
  const night: Night = old.part !== undefined ? old : {
    began: Date.now(), part: 0, starts: 0, slice: await nextWorkspace(env), rows: 0, shares: old.shares, counts: { ...NO_COUNTS }, parts: PARTS.length,
  };
  // Only over the value this run knows: of two runs that read the same place, one goes on.
  const save = async () => {
    const value = JSON.stringify(night);
    const written = await env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NIGHT', ?1, '', ?2)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE sign_in_state.value = ?3`,
    ).bind(value, Date.now(), saved).run();
    saved = value;
    return changesOf(written) > 0;
  };
  const next = () => {
    night.part++;
    night.starts = 0;
    if (night.part === CLEANUP_STEPS.length) night.part = night.resume ?? night.part;
  };

  if (night.starts) night.shares[night.part] = Math.max(SMALLEST_SHARE, (night.shares[night.part] ?? 1) / 2);
  if (night.starts >= MAX_STARTS) next();
  // A new night while an earlier one is not done: the clean-up is due every night, and then the passes go on where they were.
  if (!waiting && night.part >= CLEANUP_STEPS.length) Object.assign(night, { began: Date.now(), resume: night.part, part: 0, starts: 0 });
  if (!waiting) night.rows = 0;
  const cleanup = startCleanup(env, ctx, night.rows, (n) => some(night, n));
  while (night.part < PARTS.length) {
    const [job, run, line, wanted] = PARTS[night.part];
    if (wanted && !waiting) {
      if (await wanted(env)) return void await save();
      next();
      continue;
    }
    night.starts++;
    if (!await save()) return;
    try {
      await run(env, ctx, night, cleanup);
    } catch (e) {
      jobFailed(env, ctx, job, e, ...(line ? [line] : []));
    }
    const share = (night.shares[night.part] ?? 1) * 2;
    if (share < 1) night.shares[night.part] = share;
    else delete night.shares[night.part];
    next();
    if (waiting && night.part < PARTS.length) {
      await save();
      return;
    }
  }
  if (night.slice !== null) await recordNightSummary(env, night.slice, night.counts);
  await (Object.keys(night.shares).length
    ? env.DB.prepare(`UPDATE sign_in_state SET value = ?, updated_at = ? WHERE name = 'NIGHT' AND value = ?`).bind(JSON.stringify({ parts: PARTS.length, shares: night.shares }), Date.now(), saved)
    : env.DB.prepare(`DELETE FROM sign_in_state WHERE name = 'NIGHT' AND value = ?`).bind(saved)).run();
}
