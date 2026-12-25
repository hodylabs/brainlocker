// Bindings come from the generated Cloudflare.Env (see `wrangler types`);
// VECTORIZE_GRACE_MS is widened from its generated literal default so tests
// and per-deploy vars can override it.
export interface Env extends Omit<Cloudflare.Env, keyof OptionalEnv>, OptionalEnv {}

// Left out of Cloudflare.Env above, because `wrangler types` also reads the names in a local .dev.vars.
interface OptionalEnv {
  VECTORIZE_GRACE_MS?: string;
  /** Optional secret. The owner's token, for an install that signs in with tokens (src/lib/tenancy.ts). */
  AUTH_TOKEN?: string;
  /** Optional secret. A one-time code that makes the owner a passkey at /setup (src/passkeys/setup.ts). */
  SETUP_CODE?: string;
  /** Optional. "off" stops the owner's list of allowed networks: the way back in when it is wrong (src/networks/check.ts). */
  ALLOWED_NETWORKS?: string;
  /** Optional secret. Seals team webhook addresses (src/notify/secret-box.ts). */
  NOTIFY_KEY?: string;
  /** Optional secrets, one per email provider (src/notify/email.ts). */
  RESEND_API_KEY?: string;
  SMTP2GO_API_KEY?: string;
  /** Where error reports go, if anywhere: this install's own Sentry project (src/sentry/). */
  SENTRY_DSN?: string;
  /** Optional send_email binding, for Cloudflare's own email sending. */
  EMAIL?: SendEmail;
  /** Optional ratelimits binding: new AI apps per address (src/oauth/register.ts). */
  REGISTER_LIMIT?: RateLimit;
  // OIDC sign-in, off unless all three are set (src/oidc/client.ts).
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  // Signing in with Google, beside that, off unless both are set (src/oidc/google.ts).
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
}

// The upstream release this is built on (docs/FORK.md), echoed as `version` by GET /health.
// The app version files carry this same number.
// Bump (semver) when the Worker changes; see installer/README "Worker versioning".
export const SB_VERSION = "4.2.4";

// Brain Locker's own version, bumped by hand for each release of ours. People and AI apps see
// both in one, ours first: 0.2.0.4.2.4 is Brain Locker 0.2.0 on upstream 4.2.4. The desktop
// app and the dashboard compare it to offer an update. Hooks compare `version` with upstream
// releases, so /health sends this one separately, as `product_version`.
export const BRAINLOCKER_VERSION = "0.6.0";
export const FULL_VERSION = `${BRAINLOCKER_VERSION}.${SB_VERSION}`;
