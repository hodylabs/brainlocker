import type { Env } from "../env";
import { json } from "../lib/http";
import { organizationSettings } from "../lib/organization-settings";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { allowed, mayChangeSettings } from "../routes/settings";
import { parseWarnings, WARNING_KINDS, WARNINGS_SQL, type WarningKind, type WarningSettings } from "./known";

const bad = (error: string, code: string) => json({ ok: false, error, code }, 400);
const read = async (env: Env): Promise<WarningSettings> =>
  parseWarnings((await env.DB.prepare(`SELECT ${WARNINGS_SQL} AS value`).first<{ value: string | null }>())?.value);

/** `access_log`: "reading" finds nothing while the log of who reads and searches is off. */
const answer = async (env: Env, settings: WarningSettings, canChange: boolean) => json({
  ok: true, can_change: canChange, on: !!settings.on, access_log: (await organizationSettings(env)).ACCESS_LOG === "on",
  kinds: WARNING_KINDS.map((kind) => ({ kind, on: !!settings.kinds[kind] })),
});

/** The owner changes the warnings, admins see them, and nobody else learns that this is here. */
export async function handleWarningsRoutes(request: Request, url: URL, env: Env): Promise<Response | null> {
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /warnings": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      return answer(env, await read(env), await mayChangeSettings(request, env, auth));
    }
    case "PATCH /warnings": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const body: { on?: unknown; kinds?: unknown } | null = await request.json<any>().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) return bad("Invalid JSON", "bad_json");
      const { on, kinds } = body;
      if (on === undefined && kinds === undefined) return bad("Send on, kinds or both", "nothing_to_change");
      if (on !== undefined && typeof on !== "boolean") return bad("on must be true or false", "bad_on");
      if (kinds !== undefined && !(Array.isArray(kinds) && kinds.every((kind) => WARNING_KINDS.includes(kind)))) {
        return bad(`kinds must be a list of: ${WARNING_KINDS.join(", ")}`, "bad_kinds");
      }
      const next = changed(await read(env), on, kinds as WarningKind[] | undefined);
      return (await save(env, auth.userId, next)) ? answer(env, next, true) : new Response("Not found", { status: 404 });
    }
    default:
      return null;
  }
}

/** What was on stays on from its own moment, so saving again loses nothing that has not been looked at yet. */
function changed(before: WarningSettings, on = !!before.on, kinds = WARNING_KINDS.filter((kind) => before.kinds[kind])): WarningSettings {
  const now = Date.now();
  return { on: on ? before.on || now : 0, kinds: Object.fromEntries(WARNING_KINDS.filter((kind) => kinds.includes(kind)).map((kind) => [kind, before.kinds[kind] ?? now])) };
}

/** The setting and its line in the activity log in one transaction, or false when the person is not the owner any more. */
async function save(env: Env, ownerId: string, settings: WarningSettings): Promise<boolean> {
  const value = JSON.stringify(settings);
  const now = Date.now();
  const [saved] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'WARNINGS', ?2, ?1, ?3 WHERE ?1 = ${OWNER_ID_SQL}
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at RETURNING name`,
    ).bind(ownerId, value, now),
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?2, ?1, '', '', 'warnings_set', json_object('kinds', json(?3)), ?4 WHERE ?1 = ${OWNER_ID_SQL}`,
    ).bind(ownerId, crypto.randomUUID(), JSON.stringify(settings.on ? Object.keys(settings.kinds) : []), now),
    // What was counted for a kind that is off now: turned on again it starts at nothing, and the hourly run deletes old counts only while warnings are on.
    env.DB.prepare(`DELETE FROM warning_signs WHERE ?1 = ${OWNER_ID_SQL} AND kind NOT IN (SELECT value FROM json_each(?2))`)
      .bind(ownerId, JSON.stringify(settings.on ? Object.keys(settings.kinds) : [])),
  ]);
  return !!saved.results?.length;
}
