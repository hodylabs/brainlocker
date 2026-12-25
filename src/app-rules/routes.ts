import type { Env } from "../env";
import { mayBegin } from "../license/freeze";
import { companyOn } from "../license/state";
import { json } from "../lib/http";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { allowed, mayChangeSettings, notFound } from "../routes/settings";
import { APP_RULE, appKind, appName, appNamed, type AppRule } from "./apps";

const RULES = ["allowed", "read-only", "blocked"];
const bad = (error: string, code: string) => json({ ok: false, error, code }, 400);

/** Every app somebody here used, and every one that has a rule. How many people, never who. */
async function listApps(env: Env) {
  const [used, rules] = await env.DB.batch<{ app: string; people: number; last: number; rule: AppRule }>([
    env.DB.prepare(
      `SELECT a.app, COUNT(*) AS people, MAX(a.last_used_at) AS last FROM app_use a
         JOIN users u ON u.id = a.user_id AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0) GROUP BY a.app ORDER BY last DESC, a.app`,
    ),
    env.DB.prepare(`SELECT substr(name, ${APP_RULE.length + 1}) AS app, value AS rule FROM sign_in_state WHERE name >= '${APP_RULE}' AND name < 'APP_RULE;' ORDER BY name`),
  ]);
  const ruled = new Map(rules.results.map((row) => [row.app, row.rule === "read-only" ? row.rule : "blocked"]));
  const seen = new Set(used.results.map((row) => row.app));
  const unused = rules.results.filter((row) => !seen.has(row.app)).map((row) => ({ app: row.app, people: 0, last: null }));
  return [...used.results, ...unused].map(({ app, people, last }) => ({ app, name: appName(app), kind: appKind(app), rule: ruled.get(app) ?? "allowed", people, last_used_at: last }));
}

/** The owner sets the rules, admins see them, and nobody else learns that this is here. */
export async function handleAppRulesRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname !== "/app-rules") return null;
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /app-rules": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      return json({ ok: true, can_change: await mayChangeSettings(request, env, auth), apps: await listApps(env) });
    }
    case "PUT /app-rules": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const body = await request.json<{ app?: unknown; rule?: unknown } | null>().catch(() => null);
      if (!body || typeof body !== "object") return bad("Invalid JSON", "bad_json");
      const app = appNamed(body.app);
      if (!app) return bad("app must be an app from the list, or the host its sign-in goes back to, like example.com", "bad_app");
      if (!RULES.includes(body.rule as string)) return bad(`rule must be one of: ${RULES.join(", ")}`, "bad_rule");
      const rule = body.rule as string;
      // With one rule set the feature is on, and every other rule may change.
      const wait = rule !== "allowed" && !(await companyOn(env)).includes("apps") && await mayBegin(request, env, ctx, auth);
      if (wait) return wait;
      const [name, byOwner] = [APP_RULE + app, `?1 = ${OWNER_ID_SQL}`];
      // The record first, while the old rule can still be read: the same rule again is no change.
      const [owner] = await env.DB.batch([
        env.DB.prepare(`SELECT 1 WHERE ${byOwner}`).bind(auth.userId),
        env.DB.prepare(
          `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
           SELECT ?2, ?1, '', '', 'app_rule_set', json_object('app', ?3, 'rule', ?4), ?5
            WHERE ${byOwner} AND COALESCE((SELECT value FROM sign_in_state WHERE name = ?6), 'allowed') <> ?4`,
        ).bind(auth.userId, crypto.randomUUID(), app, rule, Date.now(), name),
        rule === "allowed"
          ? env.DB.prepare(`DELETE FROM sign_in_state WHERE name = ?2 AND ${byOwner}`).bind(auth.userId, name)
          : env.DB.prepare(
            `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT ?2, ?3, ?1, ?4 WHERE ${byOwner}
             ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          ).bind(auth.userId, name, rule, Date.now()),
      ]);
      // Nothing was saved: this is not the owner any more.
      if (!owner.results.length) return notFound();
      return json({ ok: true, apps: await listApps(env) });
    }
    default:
      return null;
  }
}
