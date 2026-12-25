import type { Env } from "../env";
import type { Identity } from "../lib/identity";
import { TeamAdminError } from "../lib/team-admin";
import { HAS_SIGN_IN } from "../oidc/flow";
import { isPerson } from "./script-keys";

/**
 * A token, app grant or script key does not take away or replace how its own person signs in: whoever stole one would lock them out
 * and stay. Every route that can do it to the actor's own account asks here, before it writes. Somebody with nothing but the token
 * loses nothing by it, and AUTH_TOKEN itself is the owner's way back. `when` is about the users row `u`: what the request would change.
 * test/integration/own-sign-in.ts tries every route.
 */
// shortcut: asked before the write, not in it; a passkey added in that same moment can go with a token reset.
export async function keepOwnSignIn(request: Request, env: Env, auth: Identity, id: string, when = "1", ...bindings: unknown[]): Promise<void> {
  if (id !== auth.userId || isPerson(request, env, auth)) return;
  // An open invite is one too: a reset deletes it, and it may be how they get rid of a stolen token.
  if (!(await env.DB.prepare(
    `SELECT 1 FROM users u WHERE u.id = ? AND ${when} AND (${HAS_SIGN_IN} OR u.email_confirmed <> ''
       OR EXISTS (SELECT 1 FROM sign_in_invites i WHERE i.user_id = u.id AND i.created_by <> u.id AND i.used_at IS NULL AND i.expires_at > ?))`,
  ).bind(id, ...bindings, Date.now()).first())) return;
  throw new TeamAdminError(403, "A token cannot change or end your own sign-in. Sign in to the dashboard with a passkey, Google or single sign-on, or ask the owner.", "own_sign_in");
}
