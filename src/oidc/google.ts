/**
 * Signing in with Google, beside the one provider of the single sign-on settings. The flow is the same one
 * (src/oidc/flow.ts), with the issuer fixed here and an address of its own to come back to. Each install uses its own
 * Google client.
 *
 * It is not single sign-on: REQUIRE_SSO turns it off, like passkeys. An owner who wants Google to count as that enters it as
 * the provider there, and then this one is off: two buttons for one thing would help nobody. A link belongs to the one it was
 * made through (GOOGLE_LINK), so moving Google from one to the other takes a new link. Otherwise a link nobody at the company
 * asked for would become single sign-on by a change of settings.
 */
import type { Env } from "../env";
import { initializeDatabase } from "../db/init";
import { methodOff, methodsOffNow } from "../lib/token-setting";
import { passkeysAllowed } from "../oauth/sign-in-settings";
import { getSettings } from "../settings/secrets";
import { GOOGLE_ISSUER, oidcSetUp, type OidcConfig } from "./client";
import { signInStatuses, type SignInStatus } from "./flow";

export const GOOGLE_NAMES = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"] as const;

/** Null, meaning off, unless it can be used now and is not switched off. Every step asks this. */
export async function readGoogleConfig(env: Env): Promise<OidcConfig | null> {
  const config = await googleSetUp(env);
  if (!config) return null;
  await initializeDatabase(env);
  return (await methodOff(env, "google")) ? null : config;
}

/**
 * The same whether it is switched off or not. Null unless both values are there, sign-ins other than single sign-on are allowed, and that
 * is not Google itself: switching that one off does not open this one.
 */
export async function googleSetUp(env: Env): Promise<OidcConfig | null> {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = await getSettings(env, GOOGLE_NAMES);
  if (!clientId || !clientSecret || !(await passkeysAllowed(env)) || (await oidcSetUp(env))?.issuer === GOOGLE_ISSUER) return null;
  return { issuer: GOOGLE_ISSUER, clientId, clientSecret, google: true };
}

/** Everybody's sign-in as People shows it, or null while there is no provider, and which of the two are on offer. One that is only switched off keeps its links, and they can still be removed. */
export async function readSignIns(env: Env, userId?: string): Promise<{ singleSignOn: boolean; googleSignIn: boolean; signIns: Map<string, SignInStatus> | null; former?: Awaited<ReturnType<typeof signInStatuses>>["former"] }> {
  const { sso, google, setUp, issuer } = await readProviders(env);
  // Everybody's is for an admin, who sees a link left from a former provider also when none is set up now.
  const links = setUp || !userId ? await signInStatuses(env, issuer, userId) : null;
  return { singleSignOn: !!sso, googleSignIn: !!google, signIns: setUp ? links!.people : null, ...(!userId && { former: links!.former }) };
}

/** The providers somebody can sign in through now: single sign-on, Google, both or neither. `setUp`: there is one, though it may be switched off, and `issuer` is then the one of single sign-on, or "". */
export async function readProviders(env: Env): Promise<{ sso: OidcConfig | null; google: OidcConfig | null; setUp: boolean; issuer: string }> {
  const [sso, google] = await Promise.all([oidcSetUp(env), googleSetUp(env)]);
  if (!sso && !google) return { sso, google, setUp: false, issuer: "" };
  await initializeDatabase(env);
  const off = await methodsOffNow(env);
  return { sso: off("oidc") ? null : sso, google: off("google") ? null : google, setUp: true, issuer: sso?.issuer ?? "" };
}
