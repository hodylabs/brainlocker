import { cameWithCode } from "../email-codes/limits";
import type { Env } from "../env";
import { isAuthorized, json } from "../lib/http";
import { requireIdentity, type Identity } from "../lib/identity";
import { adminAuditEvent } from "../lib/admin-audit";
import { TeamAdminError } from "../lib/team-admin";
import { createScriptKey, listScriptKeys, revokeScriptKey, type ScriptKeyInput } from "../lib/script-keys";
import { credentialOf } from "./export-tokens";

const SIGN_IN_FIRST = "Sign in to the dashboard with a passkey, Google or single sign-on to make a key or switch one off.";

/**
 * Someone at the dashboard, or the owner's password. Never a member's token, nor a stored owner token an admin may
 * have reset: an AI tool can hold one, and a key would outlast it. A key itself never gets this far.
 */
export const isPerson = (request: Request, env: Env, auth: Identity): boolean =>
  auth.auth.via === "session" || (auth.auth.via === "token" && isAuthorized(request, env));

/** Under the team for a key to one team, so only its admins read the name. Any other is for every admin. */
export function auditScriptKey(
  env: Env, ctx: ExecutionContext, actorId: string, event: "script_key_created" | "script_key_revoked",
  key: { id: string; name: string; teamId: string; ownerId: string; scopes?: string[] },
): void {
  adminAuditEvent(env, ctx, {
    actorId, targetUserId: key.ownerId, workspaceId: key.teamId, event,
    payload: { keyId: key.id, name: key.name, ...(key.scopes ? { scopes: key.scopes } : {}) },
  });
}

export async function handleScriptKeysRoutes(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  if (url.pathname !== "/script-keys" && url.pathname !== "/script-keys/revoke") return null;

  if (url.pathname === "/script-keys" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    return json({ ok: true, keys: await listScriptKeys(env, auth), can_change: isPerson(request, env, auth) && !cameWithCode(auth.auth) });
  }

  if (url.pathname === "/script-keys" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    if (!isPerson(request, env, auth)) return json({ ok: false, error: SIGN_IN_FIRST, code: "sign_in_first" }, 403);
    let body: ScriptKeyInput | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    try {
      const { teamId, ...made } = await createScriptKey(env, auth, body ?? {}, await credentialOf(request, env, auth));
      auditScriptKey(env, ctx, auth.userId, "script_key_created", { ...made, teamId, ownerId: auth.userId });
      // The only time the key is ever shown. Only its hash is stored.
      return json({ ok: true, ...made }, 201);
    } catch (e) {
      if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
      throw e;
    }
  }

  if (url.pathname === "/script-keys/revoke" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    if (!isPerson(request, env, auth)) return json({ ok: false, error: SIGN_IN_FIRST, code: "sign_in_first" }, 403);
    let body: { id?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) return json({ ok: false, error: "id is required" }, 400);
    try {
      const off = await revokeScriptKey(env, auth, id);
      if (off) auditScriptKey(env, ctx, auth.userId, "script_key_revoked", off);
      return json({ ok: true, id });
    } catch (e) {
      if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
      throw e;
    }
  }

  return null;
}
