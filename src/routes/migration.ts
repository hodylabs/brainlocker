/**
 * Embedding-migration surface for the desktop app (#248).
 *
 * The app orchestrates a model change — create the new index, redeploy the
 * binding at it, rebuild every vector, verify, then drop the old index — because
 * only the app holds Cloudflare credentials. These routes are the parts that
 * have to run inside the Worker: reading D1 for the estimate, and re-embedding.
 *
 * For the owner only: their dashboard session, or AUTH_TOKEN itself.
 *
 * `POST /migration/reembed` does one bounded batch, and the caller loops until
 * it returns `done` or `stalled`: close to the shape of
 * `POST /vectorize-pending` and the integration syncs. One request cannot do the
 * whole rebuild: Workers cap subrequests per invocation, and a brain of a few
 * thousand entries needs thousands of model calls.
 */
import type { Env } from "../env";
import { json } from "../lib/http";
import { requireOwner } from "../lib/identity";
import { resolveConfig, useShippedSearchModel } from "../config";
import {
  claimRebuild,
  clearMigration,
  estimate,
  readMigration,
  rebuildConfig,
  rebuildNeeded,
  releaseRebuild,
  runBatch,
} from "../migration/embedding";

export async function handleMigrationRoutes(
  request: Request,
  url: URL,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  // GET /migration/estimate — what a rebuild would cost, before anything is
  // created. The app shows this first; the price should be known before
  // committing, not discovered during.
  if (url.pathname === "/migration/estimate" && request.method === "GET") {
    const auth = await requireOwner(request, env);
    if (auth instanceof Response) return auth;

    const cfg = await resolveConfig(env);
    const { entries, chunks } = await estimate(env);
    return json({
      ok: true,
      entries,
      // A lower bound — see the note on CHUNK_STRIDE. Named so the app can say
      // "at least" rather than implying precision it does not have.
      chunksAtLeast: chunks,
      model: cfg.EMBEDDING_MODEL,
    });
  }

  // GET /migration/status — the ledger. The app reads this to resume an
  // interrupted rebuild, and to tell the user where it got to.
  if (url.pathname === "/migration/status" && request.method === "GET") {
    const auth = await requireOwner(request, env);
    if (auth instanceof Response) return auth;

    const state = await readMigration(env);
    const cfg = await resolveConfig(env);
    return json({
      ok: true,
      // null means no rebuild has ever been started for this brain.
      state,
      // The model currently in force, so the app can spot a ledger left over
      // from a different target.
      model: cfg.EMBEDDING_MODEL,
      // For the dashboard's button. An index that does not answer offers nothing.
      needed: await rebuildConfig(env, cfg).then((to) => rebuildNeeded(env, to)).catch(() => null),
    });
  }

  // POST /migration/reembed: one bounded batch. `{ "start": true }` is the dashboard's button: it begins at the first
  // entry only when that is needed, so pressing it again, or in a second window, never repeats a rebuild.
  if (url.pathname === "/migration/reembed" && request.method === "POST") {
    const auth = await requireOwner(request, env);
    if (auth instanceof Response) return auth;

    const stored = await resolveConfig(env);
    const body = await request.json().catch(() => null) as { start?: unknown } | null;
    // The desktop app and scripts send no `start`. They choose the model themselves, sometimes before its index is in use.
    const cfg = typeof body?.start === "boolean" ? await rebuildConfig(env, stored, body?.start === true) : stored;
    const needed = body?.start === true ? await rebuildNeeded(env, cfg) : "continue";
    if (!needed) return json({ ok: false, error: "Search does not need rebuilding.", code: "not_needed" }, 409);
    const starts = needed === "rebuild";
    if (starts && !(await claimRebuild(env))) return json({ ok: false, running: true, error: "A rebuild has just been started. Try again in ten minutes.", code: "already_running" }, 409);
    try {
      if (cfg !== stored) {
        const dropped = await useShippedSearchModel(env, auth.userId);
        if (!dropped.ok) throw new Error(dropped.error);
      }
      return json({ ok: true, ...await runBatch(env, cfg, starts, auth.userId) });
    } catch (e) {
      if (starts) await releaseRebuild(env);
      throw e;
    }
  }

  // POST /migration/reset — forget the ledger so the next batch starts from the
  // beginning, for the desktop app and scripts, which have just switched to a new index.
  // Rebuilding is safe to repeat (each row's commit replaces its vector_ids under a
  // compare-and-set, and the replaced vectors are deleted), but costs model calls.
  if (url.pathname === "/migration/reset" && request.method === "POST") {
    const auth = await requireOwner(request, env);
    if (auth instanceof Response) return auth;

    await clearMigration(env);
    return json({ ok: true });
  }

  return null;
}
