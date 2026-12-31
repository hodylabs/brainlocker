import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BRAINLOCKER_VERSION, type Env } from "../env";
import { AiPausedError, isAiAllowanceError } from "../lib/ai-budget";
import { classifyD1DailyLimitError } from "../lib/daily-limit";
import { ScopeReadError, ScopeWriteError } from "../lib/scope";
import { TeamAdminError } from "../lib/team-admin";
import { requestLimits } from "../notify/request";
import { SecretRefusedError } from "../secrets/detect";
import { SensitiveWarningError } from "../secrets/sensitive";
import { getSetting } from "../settings/secrets";
import { parseDsn, type Dsn } from "./dsn";
import { envelope, errorEvent } from "./event";

/** Answers with a sentence of their own, on any path: nothing broke. */
const isKnownAnswer = (e: unknown) =>
  e instanceof TeamAdminError || e instanceof SecretRefusedError || e instanceof SensitiveWarningError || e instanceof ScopeWriteError || e instanceof ScopeReadError
  || e instanceof AiPausedError || !!classifyD1DailyLimitError(e) || isAiAllowanceError(e);

const PER_MINUTE = 10;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
// Per isolate, keyed on its KV binding, as in src/settings/secrets.ts: when it last reported, and until when Sentry asked for quiet.
const isolates = new WeakMap<object, { sent: number[]; quiet: { endpoint: string; until: number } | null }>();
const isolateOf = (env: Env) => {
  let state = isolates.get(env.OAUTH_KV);
  if (!state) isolates.set(env.OAUTH_KV, (state = { sent: [], quiet: null }));
  return state;
};

/** Takes one of this minute's reports. Counted before the setting is read, so a storm of errors costs ten reads a minute at most. */
export function mayReport(env: Env, now = Date.now()): boolean {
  const state = isolateOf(env);
  state.sent = state.sent.filter((at) => now - at < MINUTE_MS);
  return state.sent.length < PER_MINUTE && state.sent.push(now) > 0;
}

/** Posts one event. The status Sentry gave, or null for no answer: the error is dropped, as it can name the address. */
export async function sendEvent(env: Env, dsn: Dsn, event: object): Promise<{ id: string; status: number | null }> {
  const client = `brainlocker/${BRAINLOCKER_VERSION}`;
  const { id, body } = envelope(event);
  let response: Response;
  try {
    response = await fetch(dsn.endpoint, {
      method: "POST", body, ...requestLimits(),
      headers: {
        "Content-Type": "application/x-sentry-envelope", "User-Agent": client,
        "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=${client}, sentry_key=${dsn.key}`,
      },
    });
  } catch {
    return { id, status: null };
  }
  await response.body?.cancel().catch(() => {});
  if (response.status === 429) {
    const seconds = Number(response.headers.get("Retry-After")) || 60;
    isolateOf(env).quiet = { endpoint: dsn.endpoint, until: Date.now() + Math.min(Math.max(seconds, 1) * 1000, DAY_MS) };
  }
  return { id, status: response.status };
}

async function report(env: Env, e: unknown, where: string): Promise<void> {
  try {
    const saved = await getSetting(env, "SENTRY_DSN");
    if (!saved) return;
    const dsn = parseDsn(saved);
    const { quiet } = isolateOf(env);
    if (quiet?.endpoint === dsn.endpoint && Date.now() < quiet.until) return;
    const { status } = await sendEvent(env, dsn, errorEvent(e, where));
    if (status === null || status >= 300) console.error(`Error report not taken by Sentry (non-fatal): ${status === null ? "no answer" : `HTTP ${status}`}`);
  } catch {
    // Without the reason: it could quote the address or the error.
    console.error("Error report not sent (non-fatal)");
  }
}

/**
 * Tells the install's own Sentry about an error nobody handled, if the owner set one. After the answer, and never in its
 * way: it does not throw. The setting is read here, once there is an error, so a request without one pays nothing.
 */
export function reportError(env: Env, ctx: ExecutionContext, e: unknown, where: () => string): void {
  try {
    if (isKnownAnswer(e) || !mayReport(env)) return;
    ctx.waitUntil(report(env, e, where()));
  } catch {
    console.error("Error report not sent (non-fatal)");
  }
}

/** The scheduled jobs, by the names their reports carry. */
export type JobName =
  | "integration sync" | "push due items" | "notification retry" | "activity log delivery" | "access log cleanup" | "storage backup" | "odd activity warnings"
  | "insight accrual" | "weekly insights" | "team insights" | "family summary" | "nightly maintenance" | "nightly compression" | "retiring hidden digests" | "graph pass"
  | "staleness pass" | "when-extraction pass" | "FTS maintenance" | "nightly cleanup" | "nightly vectorize-pending" | "sorting recent notes" | "notes that may disagree" | "license day" | "license renewal";

/** A job, or a whole step of one, failed and the run goes on: logged, and reported by the job's name. `line` is what the log says before the error. */
export function jobFailed(env: Env, ctx: ExecutionContext | undefined, job: JobName, e: unknown, ...line: unknown[]): void {
  console.error(...(line.length ? line : [`${job} failed (non-fatal):`]), e);
  if (ctx) reportError(env, ctx, e, () => `scheduled: ${job}`);
}

/**
 * Reports what a tool throws, by the tool's name as registered. Here because the library answers with the error's text and
 * nobody sees the error after that. Thrown on as it was, so the AI app gets the same answer.
 */
export function reportToolErrors(server: McpServer, env: Env, ctx: ExecutionContext): void {
  const register = server.registerTool.bind(server) as (name: string, config: object, run: (...args: unknown[]) => unknown) => unknown;
  server.registerTool = ((name: string, config: object, run: (...args: unknown[]) => unknown) => register(name, config, async (...args) => {
    try {
      return await run(...args);
    } catch (e) {
      reportError(env, ctx, e, () => `MCP ${name}`);
      throw e;
    }
  })) as typeof server.registerTool;
}
