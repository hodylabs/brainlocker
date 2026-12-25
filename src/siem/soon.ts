/**
 * Delivery right after a request that wrote an event. Events are written in a dozen places, some as raw SQL, so this notices
 * the statement and not the caller. A request that wrote none asks the database nothing.
 */
import type { Env } from "../env";
import { deliverStreams } from "./deliver";
import { isStreamOn } from "./known";

const WRITES_EVENT = /\bINTO\s+(admin|entry|access)_events\b/;
/** Three streams at two requests each. */
const FETCHES = 6;

const seen = new WeakMap<object, { events: number }>();

/** Counted on env.DB itself, as src/db/fts-write-guard.ts patches it: other modules remember that object. */
function watch(env: Env): { events: number } {
  let state = seen.get(env.DB);
  if (!state) {
    const counted = state = { events: 0 };
    seen.set(env.DB, counted);
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = (sql: string) => {
      if (WRITES_EVENT.test(sql)) counted.events++;
      return prepare(sql);
    };
  }
  return state;
}

/** Call it before the work starts, and the function it returns last. Events are written after the answer, so it waits for all of that first. */
export function deliverAfter(env: Env, ctx: ExecutionContext): () => void {
  const state = watch(env);
  const before = state.events;
  const running: Promise<unknown>[] = [];
  const waitUntil = ctx.waitUntil.bind(ctx);
  ctx.waitUntil = (promise: Promise<unknown>) => { running.push(promise); waitUntil(promise); };
  return () => waitUntil((async () => {
    for (let i = 0; i < running.length; i++) await Promise.resolve(running[i]).catch(() => {});
    if (state.events === before) return;
    if (await isStreamOn(env)) await deliverStreams(env, { fetchesLeft: FETCHES }, true);
  })().catch(e => console.error("Sending the activity log failed (non-fatal):", e)));
}
