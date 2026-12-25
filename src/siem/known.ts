import type { Env } from "../env";

/** Whether a stream is on. The company lookup of a cold start reads it along (src/lib/tenancy.ts), so an install without one never pays a statement for it. */
export const STREAM_ON_SQL = `EXISTS (SELECT 1 FROM log_streams WHERE enabled = 1)`;

/** How long an isolate goes on with its answer. The hourly run does not ask it. */
const REMEMBER_MS = 3600_000;
const known = new WeakMap<object, { on: boolean; at: number }>();

export const rememberStreamOn = (env: Env, on: boolean): void => { known.set(env.DB, { on, at: Date.now() }); };
/** For the routes that add, switch or remove a stream. */
export const forgetStreamOn = (env: Env): void => { known.delete(env.DB); };

export async function isStreamOn(env: Env): Promise<boolean> {
  const last = known.get(env.DB);
  if (last && Date.now() - last.at < REMEMBER_MS) return last.on;
  const on = !!(await env.DB.prepare(`SELECT ${STREAM_ON_SQL} AS stream`).first<{ stream: number }>())?.stream;
  rememberStreamOn(env, on);
  return on;
}
