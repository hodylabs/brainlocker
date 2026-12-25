import type { Env } from "../env";
import type { Config } from "../config";
import { purgeAccessLog } from "../access-log/purge";
import { runBackup } from "../backup/run";
import type { DrainBudget } from "../notify/outbox";
import { licenseState } from "../license/state";
import { jobFailed, type JobName } from "../sentry/report";
import { deliverStreams } from "../siem/deliver";
import { warnAboutOddActivity } from "../warnings/check";
import { runNight } from "./night";

/** Runs a part on what is left without what is kept for the parts after it. */
export async function leaving(budget: DrainBudget, kept: number, run: () => Promise<unknown>): Promise<void> {
  budget.fetchesLeft -= kept;
  try {
    await run();
  } finally {
    budget.fetchesLeft += kept;
  }
}

/**
 * The hourly work that has no cron of its own: the free plan's five are taken. It runs after the sync, push and notices,
 * on what they left of the invocation's outside requests. One part failing never stops the next.
 */
export async function runHourlyWork(env: Env, ctx: ExecutionContext, cfg: Readonly<Config>, budget: DrainBudget): Promise<void> {
  const { streams = 0, backup = 0 } = budget.kept ?? {};
  const parts: [JobName, () => Promise<void>][] = [
    // First, so a warning is in the activity log that goes out right after it.
    ["odd activity warnings", () => leaving(budget, streams + backup, () => warnAboutOddActivity(env, budget))],
    ["activity log delivery", () => leaving(budget, backup, () => deliverStreams(env, budget))],
    ["access log cleanup", () => purgeAccessLog(env, budget)],
    // One part of a night that was ended halfway. It needs no outside requests of its own; one is for the report of an error.
    ["nightly maintenance", async () => {
      if (!budget.night) return;
      budget.fetchesLeft--;
      await runNight(env, ctx, budget.night);
    }],
    // Once a day, so the day a license is first needed is written down also when no admin opens the dashboard.
    ["license day", async () => { if (new Date().getUTCHours() === 5) await licenseState(env); }],
    // Last: on the free plan it can use up what is left of the run's time.
    ["storage backup", () => runBackup(env, budget)],
  ];
  for (const [name, run] of parts) {
    try {
      await run();
    } catch (e) {
      jobFailed(env, ctx, name, e);
      budget.fetchesLeft--; // the report is an outside request too
    }
  }
}
