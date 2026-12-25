/** The ways to sign in that work now, in the order the pages list them, which is that of the dashboard (public/js/auth.js). One more way is one more entry here. */
import type { Env } from "../env";
import { codesOffered } from "../email-codes/codes";
import { readProviders } from "../oidc/google";
import { passkeysOffered } from "../passkeys/store";
import type { SignInWay } from "./pages";

export const SSO_WAY: SignInWay = { action: "/sign-in/start", label: "Sign in with single sign-on" };
export const GOOGLE_WAY: SignInWay = { action: "/sign-in/google/start", label: "Sign in with Google", google: true };
const PASSKEY_WAY: SignInWay = { action: "/sign-in/passkey", label: "Sign in with a passkey" };
const CODE_WAY: SignInWay = { action: "/sign-in/code", label: "Sign in with a code by email" };

export async function signInWays(request: Request, env: Env): Promise<SignInWay[]> {
  const [{ sso, google }, passkeys, codes] = await Promise.all([readProviders(env), passkeysOffered(env, request), codesOffered(env)]);
  return [...(passkeys ? [PASSKEY_WAY] : []), ...(sso ? [SSO_WAY] : []), ...(google ? [GOOGLE_WAY] : []), ...(codes ? [CODE_WAY] : [])];
}
