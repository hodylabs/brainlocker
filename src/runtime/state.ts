import type { Env } from "../env";
import { initializeDatabase } from "../db/init";

let dbReady = false;

export function isDbReady(): boolean {
  return dbReady;
}

export function setDbReady(ready: boolean): void {
  dbReady = ready;
}

/** Awaited: the first request after an update must not read or write before the new columns and triggers are there. */
export async function ensureDbReady(ctx: ExecutionContext, env: Env): Promise<void> {
  if (dbReady) return;
  const ready = initializeDatabase(env)
    .then(() => { dbReady = true; })
    // Leave dbReady false so the next request tries again. Latching it after a failed
    // init would leave this isolate serving a database whose schema never got applied.
    .catch(() => { console.error("Database initialization failed; will retry"); });
  ctx.waitUntil(ready);
  await ready;
}
