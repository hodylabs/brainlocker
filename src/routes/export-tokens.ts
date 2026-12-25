import type { Env } from "../env";
import { isAuthorized, json, ownerSecret } from "../lib/http";
import { extractToken, hashToken, requireAdmin, type Identity } from "../lib/identity";
import { sessionHash } from "../lib/session";
import { adminAuditEvent } from "../lib/admin-audit";
import { ensureTenantBootstrap } from "../lib/tenancy";
import { TeamAdminError } from "../lib/team-admin";
import { createExportToken, listExportTokens, revokeExportToken } from "../lib/export-tokens";

type AuditEvent = "export_token_created" | "export_token_revoked";

/**
 * One audit row per team, each naming only that team. GET /team/activity reads one
 * workspace_id per event and shows it to admins on that team, so a single row for a token
 * on teams A and B would either hide from A's admin or show B to someone not on B.
 */
export function auditPerTeam(
  env: Env, ctx: ExecutionContext, actorId: string, event: AuditEvent,
  token: { id: string; name: string; teamIds: string[] },
): void {
  for (const teamId of token.teamIds) {
    adminAuditEvent(env, ctx, {
      actorId, workspaceId: teamId, event,
      payload: { tokenId: token.id, name: token.name, teamId },
    });
  }
}

export async function credentialOf(request: Request, env: Env, auth: Identity): Promise<string> {
  if (auth.auth.via === "session") return (await sessionHash(request, env)) ?? "";
  // AUTH_TOKEN signs the owner in even when an admin has reset their stored token.
  return hashToken((isAuthorized(request, env) ? ownerSecret(env) : extractToken(request)) ?? "");
}

export async function handleExportTokensRoutes(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  if (url.pathname !== "/export-tokens" && url.pathname !== "/export-tokens/revoke") return null;

  if (url.pathname === "/export-tokens" && request.method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    const isOwner = auth.userId === (await ensureTenantBootstrap(env)).ownerUserId;
    return json({ ok: true, tokens: await listExportTokens(env, auth, isOwner) });
  }

  if (url.pathname === "/export-tokens" && request.method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    let body: { name?: unknown; teams?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const teams = body?.teams;
    if (typeof body?.name !== "string") return json({ ok: false, error: "name is required" }, 400);
    if (!Array.isArray(teams) || !teams.every(t => typeof t === "string" && t.trim())) {
      return json({ ok: false, error: "teams must be a list of team IDs" }, 400);
    }
    try {
      const made = await createExportToken(env, auth, { name: body.name, teamIds: teams.map(t => t.trim()) }, await credentialOf(request, env, auth));
      auditPerTeam(env, ctx, auth.userId, "export_token_created", made);
      // The only time the value is ever shown. Only its hash is stored.
      return json({
        ok: true, id: made.id, token: made.token, name: made.name,
        teams: made.teamIds,
      }, 201);
    } catch (e) {
      if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
      throw e;
    }
  }

  if (url.pathname === "/export-tokens/revoke" && request.method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    let body: { id?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    try {
      const isOwner = auth.userId === (await ensureTenantBootstrap(env)).ownerUserId;
      const out = await revokeExportToken(env, auth, isOwner, id);
      if (out.revoked) auditPerTeam(env, ctx, auth.userId, "export_token_revoked", { id, name: out.name, teamIds: out.teamIds });
      return json({ ok: true, id });
    } catch (e) {
      if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
      throw e;
    }
  }

  return null;
}
