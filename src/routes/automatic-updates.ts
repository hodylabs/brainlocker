import { initializeDatabase } from "../db/init";
import type { Env } from "../env";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { json } from "../lib/http";
import { requireOwner } from "../lib/identity";

/**
 * Automatic updates: the owner's switch, off by default, and the question that the workflow in their GitHub copy asks once a
 * day (integrations/easy-update/github.yml). Nothing here updates anything, and there is no token for GitHub or Cloudflare.
 * People keep the workflow they pasted, so the address and the answer "on" of the first route have to stay.
 * The name of that copy is kept only so that Settings can link to it. Nothing here ever sends a request there.
 */
const DAY_MS = 86_400_000;
/** OWNER/REPO as GitHub allows it (an underscore only in accounts a company manages). public/js/automatic-updates.js has the same rule. */
const COPY = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

interface State { on: boolean; lastAsked: number | null; copy: string | null; added: boolean }

async function readState(env: Env): Promise<State> {
  await initializeDatabase(env);
  const { results } = await env.DB.prepare(`SELECT name, value, updated_at AS at FROM sign_in_state WHERE name IN ('AUTOMATIC_UPDATES', 'AUTOMATIC_UPDATES_ASKED', 'UPDATE_COPY')`)
    .all<{ name: string; value: string; at: number }>();
  const row = (name: string) => results?.find((r) => r.name === name);
  // "OWNER/REPO", then " added" once the owner has said that the button is there.
  const [copy, added] = (row("UPDATE_COPY")?.value ?? "").split(" ");
  return { on: row("AUTOMATIC_UPDATES")?.value === "on", lastAsked: row("AUTOMATIC_UPDATES_ASKED")?.at ?? null, copy: copy || null, added: added === "added" };
}

/** GET /automatic-updates, open to anybody: the word "on" or "off" and nothing else. A stranger who asks causes one write a day at most. */
async function answer(env: Env, ctx: ExecutionContext): Promise<Response> {
  let on = false;
  try {
    const state = await readState(env);
    on = state.on;
    const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
    // Also while it is off, so that the owner can see that the file works before they turn it on.
    if ((state.lastAsked ?? 0) < today) {
      ctx.waitUntil(env.DB.prepare(
        `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('AUTOMATIC_UPDATES_ASKED', '', '', ?1)
         ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at WHERE updated_at < ?2`,
      ).bind(Date.now(), today).run().catch((e: unknown) => console.error("Automatic updates: the day of the question was not saved (non-fatal):", e)));
    }
  } catch (e) {
    console.error("Automatic updates: the setting could not be read, so the answer is off:", e);
  }
  return new Response(on ? "on" : "off", { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

export async function handleAutomaticUpdatesRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/automatic-updates" && request.method === "GET") {
    return answer(env, ctx);
  }

  if (url.pathname === "/automatic-updates/status" && request.method === "GET") {
    const auth = await requireOwner(request, env);
    return auth instanceof Response ? auth : json({ ok: true, ...(await readState(env)) });
  }

  if (url.pathname === "/automatic-updates/switch" && request.method === "POST") {
    const auth = await requireOwner(request, env);
    if (auth instanceof Response) return auth;
    const body = await request.json<{ on?: unknown } | null>().catch(() => null);
    if (typeof body?.on !== "boolean") return json({ ok: false, error: "on must be true or false" }, 400);
    const value = body.on ? "on" : "off";
    await initializeDatabase(env);
    // Writes nothing when it already is so. No row is off.
    await env.DB.batch([env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'AUTOMATIC_UPDATES', ?1, ?2, ?3
        WHERE ?1 = 'on' OR EXISTS (SELECT 1 FROM sign_in_state WHERE name = 'AUTOMATIC_UPDATES')
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
        WHERE value <> excluded.value`,
    ).bind(value, auth.userId, Date.now()), adminEventStatement(env, { actorId: auth.userId, event: `automatic_updates_${value}` }, IF_CHANGED)]);
    return json({ ok: true, ...(await readState(env)) });
  }

  if (url.pathname === "/automatic-updates/copy" && request.method === "POST") {
    const auth = await requireOwner(request, env);
    if (auth instanceof Response) return auth;
    const body = await request.json<{ copy?: unknown; added?: unknown } | null>().catch(() => null);
    if (typeof body?.copy !== "string" || !COPY.test(body.copy) || body.copy.toLowerCase() === "hodylabs/brainlocker" || typeof body.added !== "boolean") {
      return json({ ok: false, error: "copy must be OWNER/REPO of your own copy, and added true or false" }, 400);
    }
    const before = await readState(env);
    await env.DB.batch([env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('UPDATE_COPY', ?1, ?2, ?3)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(body.added ? `${body.copy} added` : body.copy, auth.userId, Date.now()),
    // The address itself is not for everybody who reads the log.
    ...(before.copy !== body.copy ? [adminEventStatement(env, { actorId: auth.userId, event: "update_copy_saved" })] : [])]);
    return json({ ok: true, ...(await readState(env)) });
  }

  return null;
}
