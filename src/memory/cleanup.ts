import { jobFailed } from "../sentry/report";
import type { Env } from "../env";
import { resolveConfig, type Config } from "../config";
import {
  MEMBER_REMOVAL_NIGHTLY_MAX, NIGHTLY_CLEANUP_ROWS, TEAM_DELETE_NIGHTLY_CHUNKS, TRASH_PURGE_BATCH_ROWS, TRASH_PURGE_NIGHTLY,
  TRASH_PURGE_NIGHTLY_MAX_BATCHES, TRASH_PURGE_NIGHTLY_ROWS, VECTORIZE_DELETE_MAX_IDS_PER_CALL,
} from "../constants";
import { deleteEndedStatement, ROWS_PER_ENDED_REQUEST } from "../approvals/requests";
import { cleanupSignIns } from "../lib/session";
import { cleanupMemberData, findPendingRemoval } from "../lib/team-admin";
import { dueLockersStatement, RETENTION_NIGHTLY, runRetention, type RetentionLocker } from "../retention/run";
import { drainTeamDeletion, pendingTeamDeletionStatement } from "../teams/delete";
import { drainPendingVectorDeletes } from "../vectorize/batch";
import { purgeTrash } from "./trash";

export interface NightlyCleanupResult {
  purged: number;
  /** Rows written by the purge, old requests for approval, the removal resume, the team deletion resume, the sign-in cleanup and the notes past their time together; never above NIGHTLY_CLEANUP_ROWS (bar one oversized final batch). */
  rowsWritten: number;
  removalResumed: boolean;
}

/**
 * The one pending removal `allowOversize` deferred (its own last-mile final batch alone did not
 * fit what the purge left of the night's budget) — keyed by userId, so a stale flag from an
 * already-finished removal cannot force oversize for an unrelated one that has not even tried the
 * ordinary path yet. KV, not D1: it costs nothing against the nightly's own execution pin.
 *
 * On an active brain the purge writes something every night, so `allowOversize: purgeRows === 0`
 * alone never fires again once a removal's final batch is bigger than what is left — the removal
 * waits forever, not just some nights (T-0089.7.5). This is its guaranteed slot: the night after a
 * removal is turned away at the size gate, it forces allowOversize regardless of what the purge
 * did, so the wait is at most one night, not indefinite.
 */
const REMOVAL_DEFERRED_KV_KEY = "cleanup:removal-deferred";

/** Requests for approval deleted a night. More than that many ended in one day is made up for on quieter nights. */
const ENDED_REQUESTS_NIGHTLY = 500;

/** Rows kept for the notes past their locker's time when there are lockers with such a time: about 40 notes. A removal or a deletion that is busy or fails every night would leave them none. On the fullest night (trash and ended requests) 2,300 are left for those two, and the last step of a locker's deletion needs 2,020. */
const RETENTION_ROWS_KEPT = 1200;

/** One night's clean-up, step by step. `rows` is what the steps wrote so far, also those of an earlier run of the same night (src/runtime/night.ts). */
export interface CleanupRun {
  env: Env;
  ctx?: ExecutionContext;
  rows: number;
  purged: number;
  removalResumed: boolean;
  /** How much of a number a step may take on: less for a step that did not get to its end before (src/runtime/night.ts). */
  some: (n: number) => number;
  /** Resolved only if a step finds something old enough to need it. */
  config: () => Promise<Readonly<Config>>;
  /** The locker being deleted and the lockers that keep notes for a set time, once read. */
  found?: { team: string | null; lockers: RetentionLocker[] };
}

export function startCleanup(env: Env, ctx?: ExecutionContext, rows = 0, some = (n: number) => n): CleanupRun {
  let cfg: Promise<Readonly<Config>> | null = null;
  return { env, ctx, rows, some, purged: 0, removalResumed: false, config: () => (cfg ??= resolveConfig(env)) };
}

const take = ([team, due]: D1Result[]) => ({
  team: (team?.results?.[0] as { id?: string } | undefined)?.id ?? null,
  lockers: (due?.results ?? []) as unknown as RetentionLocker[],
});
/** The removal reads these in the same call. Alone when that read failed, or when the removal was in an earlier run. */
const find = async (run: CleanupRun) =>
  run.found ??= await run.env.DB.batch([pendingTeamDeletionStatement(run.env), dueLockersStatement(run.env)]).then(take, () => ({ team: null, lockers: [] }));
/** Rows left for a step, without those kept for the notes past their time. */
const left = (run: CleanupRun) => NIGHTLY_CLEANUP_ROWS - run.rows - (run.found?.lockers.length ? RETENTION_ROWS_KEPT : 0);

async function trashStep(run: CleanupRun): Promise<void> {
  const { env, ctx } = run;
  // FX3 finding 2: finishes whatever was queued for deletion (a capped or failed delete here, in the
  // live member-removal route, or a team deletion's re-embed) before anything below queues more: one
  // KV list, plus the queued keys' own reads and writes when there are any. Never throws.
  await drainPendingVectorDeletes(env, run.some(VECTORIZE_DELETE_MAX_IDS_PER_CALL));

  try {
    let from: number | undefined;
    for (let i = 0; i < TRASH_PURGE_NIGHTLY_MAX_BATCHES; i++) {
      const r = await purgeTrash(env, run.config, {
        ceiling: run.some(TRASH_PURGE_NIGHTLY),
        rowTarget: TRASH_PURGE_BATCH_ROWS,
        rowsLeft: TRASH_PURGE_NIGHTLY_ROWS - run.rows,
        from,
      });
      from = r.from;
      run.purged += r.purged;
      run.rows += r.rowsWritten;
      // Stop at the first batch that read nothing, or that purged less than it read for a reason
      // OTHER than the row budget: a budget cut means more expired rows are still waiting, so the
      // loop must keep going (stopping here halved the spec's purge pacing, ADV-trash-8).
      if (r.read === 0 || (r.purged < r.read && r.trimmed === 0 && !r.budgetCut)) break;
    }
  } catch (e) {
    jobFailed(env, ctx, "nightly cleanup", e, "Trash purge failed (non-fatal):");
  }
}

async function removalStep(run: CleanupRun): Promise<void> {
  const { env, ctx } = run;
  let removalRows = 0;
  try {
    for (let n = 0; n < MEMBER_REMOVAL_NIGHTLY_MAX; n++) {
      const { pending, alongside, also, failed } = await findPendingRemoval(
        env, deleteEndedStatement(env, ENDED_REQUESTS_NIGHTLY), n === 0 ? [pendingTeamDeletionStatement(env), dueLockersStatement(env)] : [],
      );
      if (failed) jobFailed(env, ctx, "nightly cleanup", failed, "What is read with the pending removal failed (non-fatal):");
      // Without them the steps after this one read them on their own.
      if (also.length) run.found = take(also);
      run.rows += ROWS_PER_ENDED_REQUEST * (alongside?.results?.length ?? 0);
      if (!pending) break;
      run.removalResumed = true;
      let forceOversize = false;
      try { forceOversize = (await env.OAUTH_KV.get(REMOVAL_DEFERRED_KV_KEY)) === pending.userId; } catch (e) {
        console.error("Removal-deferred flag read failed (non-fatal):", e);
      }
      const res = await cleanupMemberData(env, pending.userId, pending.personalWid, {
        rowsLeft: left(run) + removalRows,
        maxVectors: run.some(VECTORIZE_DELETE_MAX_IDS_PER_CALL),
        allowOversize: run.rows === removalRows || forceOversize,
        ctx,
      });
      removalRows += res.rowsWritten ?? 0;
      run.rows += res.rowsWritten ?? 0;
      try {
        if (res.blockedByBudget) await env.OAUTH_KV.put(REMOVAL_DEFERRED_KV_KEY, pending.userId);
        else await env.OAUTH_KV.delete(REMOVAL_DEFERRED_KV_KEY);
      } catch (e) {
        console.error("Removal-deferred flag write failed (non-fatal):", e);
      }
      if (!res.done) break;
    }
  } catch (e) {
    jobFailed(env, ctx, "nightly cleanup", e, "Member removal resume failed (non-fatal):");
  }
}

/** One team deletion nobody continued (the dashboard was closed mid-drain), after member removal. */
async function teamStep(run: CleanupRun): Promise<void> {
  const { env, ctx } = run;
  const { team } = await find(run);
  if (!team) return;
  const rowsLeft = Math.max(0, left(run));
  try {
    run.rows += (await drainTeamDeletion(env, team, { rowsLeft, ctx, chunks: run.some(TEAM_DELETE_NIGHTLY_CHUNKS), some: run.some })).rowsWritten;
  } catch (e) {
    // It may have committed writes before it failed: count all it was allowed, so nothing after it overspends.
    run.rows += rowsLeft;
    jobFailed(env, ctx, "nightly cleanup", e, "Team deletion resume failed (non-fatal):");
  }
}

async function oldThingsStep(run: CleanupRun): Promise<void> {
  const { env, ctx } = run;
  const { lockers } = await find(run);
  try {
    run.rows += await cleanupSignIns(env, Math.max(0, left(run)));
  } catch (e) {
    jobFailed(env, ctx, "nightly cleanup", e, "Sign-in cleanup failed (non-fatal):");
  }

  // Last, with what is left and what was kept for it: nothing else waits for it, and what does not fit goes another night.
  if (lockers.length) {
    try {
      run.rows += await runRetention(env, lockers, run.config, NIGHTLY_CLEANUP_ROWS - run.rows, run.some(RETENTION_NIGHTLY));
    } catch (e) {
      jobFailed(env, ctx, "nightly cleanup", e, "Keeping notes for a set time failed (non-fatal):");
    }
  }
}

/**
 * The clean-up with one rows-written budget shared in order: the trash purge (at most
 * TRASH_PURGE_NIGHTLY_MAX_BATCHES batches, TRASH_PURGE_NIGHTLY_ROWS of the budget), then the
 * resume of one pending member removal, then of one team deletion, then the sign-in cleanup with the notes past their locker's time, with what is left. An
 * ordinary night costs three D1 executions: the purge's candidate read, the removal probe with the delete of old
 * requests for approval, the team deletion probe and the lockers that keep notes for a set time, and the read of the saved settings that tells the sign-in
 * cleanup whether single sign-on is on (src/lib/session.ts cleanupSignIns).
 */
export const CLEANUP_STEPS = [trashStep, removalStep, teamStep, oldThingsStep];

/** All steps in one go. */
export async function runNightlyCleanup(env: Env, ctx?: ExecutionContext): Promise<NightlyCleanupResult> {
  const run = startCleanup(env, ctx);
  for (const step of CLEANUP_STEPS) await step(run);
  return { purged: run.purged, rowsWritten: run.rows, removalResumed: run.removalResumed };
}
