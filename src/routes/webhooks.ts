import type { Env } from "../env";
import { resolveConfig } from "../config";
import { json } from "../lib/http";
import { requireIdentity } from "../lib/identity";
import { assertCanManageTeam, listTeamWorkspaces } from "../lib/team-admin";
import { addWebhook, listWebhooks, removeWebhook, testWebhook } from "../notify/team-webhooks";
import { WEBHOOK_FORMATS, type WebhookFormat } from "../notify/webhooks";
import { refuseSecrets } from "../secrets/guard";

const TEAM_NEEDED = { ok: false, error: "team is required" };

/** A team's webhooks, for its owners (a deployment admin on it counts as one). A TeamAdminError becomes its own status in src/index.ts. */
export async function handleWebhookRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  // GET /team/webhooks?team=<id>. `ready` is always true now: without NOTIFY_KEY the box makes its own key.
  if (url.pathname === "/team/webhooks" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const team = url.searchParams.get("team")?.trim();
    if (!team) return json(TEAM_NEEDED, 400);
    assertCanManageTeam(auth, team);
    return json({ ok: true, ready: true, webhooks: await listWebhooks(env, team) });
  }

  // POST /team/webhooks { team, format, url, name? }
  if (url.pathname === "/team/webhooks" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    let body: { team?: unknown; format?: unknown; url?: unknown; name?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const team = typeof body?.team === "string" ? body.team.trim() : "";
    if (!team) return json(TEAM_NEEDED, 400);
    assertCanManageTeam(auth, team);
    const format = body?.format as WebhookFormat;
    if (!WEBHOOK_FORMATS.includes(format)) return json({ ok: false, error: `format must be one of: ${WEBHOOK_FORMATS.join(", ")}` }, 400);
    const address = typeof body?.url === "string" ? body.url.trim() : "";
    if (!address) return json({ ok: false, error: "url is required: the webhook's address" }, 400);
    const name = typeof body?.name === "string" ? body.name : "";
    refuseSecrets(await resolveConfig(env), name);
    const { webhook, signingKey } = await addWebhook(env, team, auth.userId, { format, name, url: address });
    return json({ ok: true, webhook, ...(signingKey ? { signing_key: signingKey } : {}) }, 201);
  }

  // DELETE /team/webhooks?team=<id>&id=<webhook>
  if (url.pathname === "/team/webhooks" && request.method === "DELETE") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const team = url.searchParams.get("team")?.trim();
    if (!team) return json(TEAM_NEEDED, 400);
    assertCanManageTeam(auth, team);
    const id = url.searchParams.get("id")?.trim() ?? "";
    await removeWebhook(env, team, auth.userId, id);
    return json({ ok: true });
  }

  // POST /team/webhooks/test { team, id }: sends one message now, and answers with what came back.
  if (url.pathname === "/team/webhooks/test" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    let body: { team?: unknown; id?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const team = typeof body?.team === "string" ? body.team.trim() : "";
    if (!team) return json(TEAM_NEEDED, 400);
    assertCanManageTeam(auth, team);
    const [named] = await listTeamWorkspaces(env, [team]);
    const result = await testWebhook(env, team, named?.name ?? "", typeof body?.id === "string" ? body.id : "");
    return result.ok ? json({ ok: true }) : json({ ok: false, error: result.error, code: "test_failed" }, 502);
  }

  return null;
}
