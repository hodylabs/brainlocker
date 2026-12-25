import type { Env } from "../env";
import { isAuthorized, json } from "../lib/http";
import type { Identity } from "../lib/identity";
import { GOOGLE_LINK, oidcIntended, readOidcConfig } from "../oidc/client";
import { endRefusedApp } from "./connected-apps";
import { readSignInSetting, SIGN_IN_DEFAULTS, type SignInSettings } from "./sign-in-settings";

const DAY_MS = 86_400_000;
const NEEDS_SSO = "This Brain Locker needs single sign-on. Reconnect and sign in.";
/** REQUIRE_SSO is on but the OIDC settings were taken away since. */
export const SSO_NOT_SET_UP =
  "This Brain Locker needs single sign-on, but it is not set up right now. Ask the owner, who can set it up again or stop requiring it.";
const SSO_RESPELLED =
  "The address of this Brain Locker's sign-in provider was changed. Ask the owner to check the issuer address in Settings, Sign-in, Single sign-on.";
const WAY_IS_OFF = "The way to sign in that connected this app is or was not allowed here. Connect the app again.";
const GOOGLE_DOMAIN_UNKNOWN =
  "Only some Google accounts may be used here now. Sign in to the dashboard once with Google, then this app works again if yours is one of them.";
const TOO_OLD = "This connection was signed in too long ago. Reconnect and sign in.";

/** The settings could not be read or make no sense, so nobody can say whether a sign-in is required. */
export const POLICY_UNREADABLE =
  "This Brain Locker cannot check its sign-in settings right now. Try again in a moment. If it goes on, an admin has to set them again in Settings, Sign-in, Sign-in rules.";

/**
 * The settings for a sign-in decision, or null when the caller has to refuse because one may be on and
 * nobody can tell. One that only cannot be read counts as its default without OIDC, so that a KV failure
 * does not stop an install that never set any of this up. One that makes no sense was set by someone.
 */
export async function readSignInPolicy(env: Env): Promise<Pick<SignInSettings, "REQUIRE_SSO" | "MAX_SIGN_IN_AGE_DAYS"> | null> {
  const [sso, age] = await Promise.all([readSignInSetting(env, "REQUIRE_SSO"), readSignInSetting(env, "MAX_SIGN_IN_AGE_DAYS")]);
  for (const stored of [sso, age]) {
    // A saved OIDC value counts even when its key is gone: KV failing must not make this fall open.
    if ("problem" in stored && (stored.problem === "nonsense" || (await oidcIntended(env)))) return null;
  }
  return {
    REQUIRE_SSO: "value" in sso ? sso.value : SIGN_IN_DEFAULTS.REQUIRE_SSO,
    MAX_SIGN_IN_AGE_DAYS: "value" in age ? age.value : SIGN_IN_DEFAULTS.MAX_SIGN_IN_AGE_DAYS,
  };
}

/** What a connection says about its own approval. Written by approveTool, readable by nobody else. */
export interface ApprovalProps { userId?: string; linkedAt?: number; signedInAt?: number; approvedBy?: string; tokenHash?: string; passkeyId?: string; emailAt?: number; app?: string }

/**
 * The 401 for a request on /mcp that REQUIRE_SSO or MAX_SIGN_IN_AGE_DAYS does not allow, or whose way to sign in is off, or null.
 *
 * Judged on every request from the settings and what the connection carries. One that is refused (`grant`) is ended for good.
 */
export async function refuseBySignInPolicy(
  request: Request, env: Env, identity: Identity, props: ApprovalProps | undefined, grant: string,
): Promise<Response | null> {
  // AUTH_TOKEN itself, not the owner's identity: an admin may have reset the owner's stored token before only the owner could, and still hold it.
  if (isAuthorized(request, env)) return null;
  // No setting to read for this one, so nothing that cannot be read lets it through.
  if (identity.auth.off) return endConnection(request, env, grant, WAY_IS_OFF);
  // Not a 401: nobody knows yet that these are refused.
  if (identity.auth.offUnknown) return json({ ok: false, error: POLICY_UNREADABLE }, 503);
  if (identity.auth.domainUnknown) return json({ ok: false, error: GOOGLE_DOMAIN_UNKNOWN }, 503);
  const cfg = await readSignInPolicy(env);
  // Not a 401: the connection may be fine, and the tool must not drop it.
  if (!cfg) return json({ ok: false, error: POLICY_UNREADABLE }, 503);
  const isGrant = identity.auth.via === "grant";
  const age = Date.now() - Number(props?.signedInAt ?? Number.NaN);
  let error: string | undefined;
  // Only approving with AUTH_TOKEN stores a connection under "owner".
  if (cfg.REQUIRE_SSO === "on" && !(isGrant && props?.userId === "owner")) {
    const sso = await readOidcConfig(env);
    // Not a passkey, nor "Sign in with Google", nor a provider from before: REQUIRE_SSO is there so that leaving the provider
    // ends access here, and it knows nothing of those.
    const linkedAt = isGrant && props?.linkedAt !== undefined ? identity.auth.issuer : undefined;
    // Whether their provider is still the one cannot be told now, so the tool must not drop the connection.
    if (!sso && linkedAt && linkedAt !== GOOGLE_LINK) return json({ ok: false, error: SSO_NOT_SET_UP }, 503);
    if (!sso) error = SSO_NOT_SET_UP;
    else if (linkedAt !== sso.issuer) {
      // Only a slash or a capital apart: a slip in the setting, since a provider has one spelling. It opens nothing, and the tool keeps its connection until that is put right.
      if (linkedAt && spelling(linkedAt) === spelling(sso.issuer)) return json({ ok: false, error: SSO_RESPELLED }, 503);
      error = NEEDS_SSO;
    }
  }
  // Written so that a missing or unreadable date is too old.
  if (!error && isGrant && cfg.MAX_SIGN_IN_AGE_DAYS > 0 && !(age <= cfg.MAX_SIGN_IN_AGE_DAYS * DAY_MS)) error = TOO_OLD;
  if (!error) return null;
  return isGrant ? endConnection(request, env, grant, error) : signInAgain(request, error);
}

async function endConnection(request: Request, env: Env, grant: string, error: string): Promise<Response> {
  await endRefusedApp(env, grant);
  return signInAgain(request, error);
}

const spelling = (issuer: string) => issuer.replace(/\/+$/, "").toLowerCase();

/** The 401 with the OAuth library's own challenge, which is what makes an AI tool start its sign-in again. */
export function signInAgain(request: Request, error: string): Response {
  const res = json({ ok: false, error, code: "invalid_token" }, 401);
  const { origin, pathname } = new URL(request.url);
  res.headers.set("WWW-Authenticate", `Bearer realm="OAuth", resource_metadata="${origin}/.well-known/oauth-protected-resource${pathname}", error="invalid_token"`);
  return res;
}
