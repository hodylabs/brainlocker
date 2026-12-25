import type { Env } from "../env";
import { adminAuditEvent } from "../lib/admin-audit";
import { TeamAdminError } from "../lib/team-admin";
import { setupPageHtml } from "../passkeys/pages";
import { CODE_REFUSED, finishSetup, ownerHasOthers, startSetup } from "../passkeys/setup";
import { noteSign } from "../warnings/signs";
import { bodyOf, nameOf, ours, passkeyPage } from "./passkeys";
import { jsonReply, signInAs } from "./sign-in";

/** The owner's way in with a one-time code (src/passkeys/setup.ts). The code is only ever in a body, never in an address, an answer or a log. */
export async function handleSetupRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (!url.pathname.startsWith("/setup")) return null;
  const route = `${request.method} ${url.pathname}`;
  try {
    switch (route) {
      case "GET /setup": return passkeyPage(setupPageHtml(await ownerHasOthers(env)));
      case "POST /setup/start": return jsonReply({ ok: true, options: await startSetup(request, env, (await bodyOf(ours(request))).code) });
      case "POST /setup/finish": {
        const body = await bodyOf(ours(request));
        const name = await nameOf(env, body.name ?? "Passkey");
        const { userId, id, endedOthers, keyMissing, restored, deleteCode } = await finishSetup(request, env, body, name, (owner) =>
          adminAuditEvent(env, ctx, { actorId: owner, targetUserId: owner, event: "setup_code_sso_off" }));
        adminAuditEvent(env, ctx, { actorId: userId, targetUserId: userId, event: "setup_code_used", payload: { endedOthers } });
        if (restored) adminAuditEvent(env, ctx, { actorId: userId, targetUserId: userId, event: "member_unsuspended" });
        adminAuditEvent(env, ctx, { actorId: userId, targetUserId: userId, event: "passkey_added", payload: { name } });
        return jsonReply({ ok: true, id, ...(keyMissing && { keyMissing }), ...(deleteCode && { deleteCode }) }, 200, [(await signInAs(request, env, userId, id)) ?? undefined]);
      }
      default: return null;
    }
  } catch (e) {
    if (e instanceof TeamAdminError && e.message === CODE_REFUSED) await noteSign(env, "failed_sign_ins");
    if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, code: e.code }, e.status);
    throw e;
  }
}
