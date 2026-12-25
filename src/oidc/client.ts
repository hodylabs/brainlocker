import { createRemoteJWKSet, customFetch, errors, jwtVerify, type JWTPayload } from "jose";
import type { Env } from "../env";
import { initializeDatabase } from "../db/init";
import { methodOff } from "../lib/token-setting";
import { anySettingPresent, getSettings, whyUnreadable } from "../settings/secrets";

/** A small OIDC client: authorization code flow with PKCE, for whichever provider the settings name. */

/** `google`: the fixed second provider (src/oidc/google.ts), not the one of the single sign-on settings. */
export interface OidcConfig { issuer: string; clientId: string; clientSecret: string; google?: true }

export const GOOGLE_ISSUER = "https://accounts.google.com";
/**
 * What a link made with "Sign in with Google" is filed under in user_identities, in place of an issuer. Single sign-on may be
 * Google too, and only its links count as that, so the two must not look alike. A provider's issuer is always an https address.
 */
export const GOOGLE_LINK = "google";
export const linkIssuer = (config: OidcConfig): string => (config.google ? GOOGLE_LINK : config.issuer);

/** Google's documentation allows its ID tokens to name it either way. Its discovery document and callback use the first alone. */
const issuersOf = (issuer: string) => (issuer === GOOGLE_ISSUER ? [GOOGLE_ISSUER, "accounts.google.com"] : issuer);

/** The message is safe to log: it never carries a code, a token or the client secret. */
export class OidcError extends Error {
  constructor(public code: "provider_unavailable" | "invalid_response", message: string) {
    super(message);
    this.name = "OidcError";
  }
}

const TIMEOUT_MS = 5000;
const CLOCK_TOLERANCE_SECONDS = 60;
// Public-key algorithms only: with a shared-secret one, anyone holding the client secret could sign.
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA", "Ed25519"];
const MAX_LABEL_LENGTH = 200;
/** A domain in small letters, as the hd claim and the owner's list have it. */
export const DOMAIN = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
/** `typed` as DOMAIN has it: one with letters like ü in the form the web uses for it (xn--). "" if it is not one. */
export function domainName(typed: string): string {
  let domain = typed.trim().toLowerCase();
  // Only letters, digits, dots and dashes go through the URL, so nothing in it can be read as another part of an address.
  if (/[^\x00-\x7f]/.test(domain) && /^[\p{L}\p{M}\p{N}.-]+$/u.test(domain)) {
    try { domain = new URL(`https://${domain}`).hostname; } catch { return ""; }
  }
  return DOMAIN.test(domain) ? domain : "";
}

export const OIDC_NAMES = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;

/** Null, meaning the feature is off, unless it is set up and not switched off. */
export async function readOidcConfig(env: Env): Promise<OidcConfig | null> {
  const config = await oidcSetUp(env);
  if (!config) return null;
  // With all three in Cloudflare nothing has read the database yet, and this can be the first request it gets.
  await initializeDatabase(env);
  return (await methodOff(env, "oidc")) ? null : config;
}

/** The same whether it is switched off or not. Null unless all three settings have a value: each a Cloudflare secret or saved from the dashboard. */
export async function oidcSetUp(env: Env): Promise<OidcConfig | null> {
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret } = await getSettings(env, OIDC_NAMES);
  return issuer && clientId && clientSecret ? { issuer, clientId, clientSecret } : null;
}

/**
 * Whether any of the three is there, a saved one counting even when its key is gone. A brain that lost one was
 * set up for single sign-on, so nothing that is only for brains without it may come back on because of that. Nor because it is
 * switched off for now.
 */
export const oidcIntended = (env: Env): Promise<boolean> => anySettingPresent(env, OIDC_NAMES);

/** The issuer whose links are single sign-on now, also while that is switched off, for src/lib/sso-rules.ts. "" when none is set up, null when one is and cannot be read. */
export async function ssoIssuerNow(env: Env): Promise<string | null> {
  return (await oidcSetUp(env))?.issuer ?? ((await oidcIntended(env)) ? null : "");
}

function httpsUrl(value: unknown, what: string): URL {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "https:") throw new OidcError("invalid_response", `The provider's ${what} is not an https address`);
  return url;
}

/** One request to the provider. Redirects are not followed: the code and secret go only where discovery said. */
async function callProvider(url: string, init: RequestInit = {}): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: "manual", signal: init.signal ?? AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new OidcError("provider_unavailable", "The provider did not answer");
  }
  if (res.status === 200) return res;
  // Its body is never read, so it is let go rather than left holding the connection.
  await res.body?.cancel().catch(() => {});
  if (res.status >= 500 || res.status === 429) throw new OidcError("provider_unavailable", `The provider answered ${res.status}`);
  throw new OidcError("invalid_response", `The provider answered ${res.status}`);
}

/** The body as text, refused once it passes `max` bytes, without reading the rest. */
async function readCapped(res: Response, max: number, what: string): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new OidcError("invalid_response", `The provider's ${what} is too large`);
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  chunks.reduce((at, c) => (all.set(c, at), at + c.byteLength), 0);
  return new TextDecoder().decode(all);
}

async function readObject(res: Response, what: string, max?: number): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = max === undefined ? await res.json() : JSON.parse(await readCapped(res, max, what));
  } catch (e) {
    if (e instanceof OidcError) throw e;
    if (e instanceof SyntaxError) throw new OidcError("invalid_response", `The provider's ${what} is not JSON`);
    throw new OidcError("provider_unavailable", "The provider stopped answering");
  }
  if (!body || typeof body !== "object") throw new OidcError("invalid_response", `The provider's ${what} is not an object`);
  return body as Record<string, unknown>;
}

const DISCOVERY_MS = 5 * 60_000;
/** Real discovery documents are a few KB. */
const MAX_DISCOVERY_BYTES = 64 * 1024;
// Anyone can start a sign-in, so starting one must not mean a request to the provider each time.
const discovered = new Map<string, { at: number; metadata: Record<string, unknown> }>();

/** Test seam: the document is kept per isolate. */
export function resetOidcDiscovery(): void {
  discovered.clear();
}

/** The provider's discovery document, fetched now. */
async function fetchDiscovery(configured: string): Promise<Record<string, unknown>> {
  const issuer = httpsUrl(configured, "issuer").href.replace(/\/$/, "");
  const metadata = await readObject(await callProvider(`${issuer}/.well-known/openid-configuration`), "discovery document", MAX_DISCOVERY_BYTES);
  if (metadata.issuer !== configured) {
    throw new OidcError("invalid_response", "The discovery document names a different issuer than OIDC_ISSUER");
  }
  return metadata;
}

async function discover(config: OidcConfig): Promise<Record<string, unknown>> {
  const kept = discovered.get(config.issuer);
  if (kept && Date.now() - kept.at < DISCOVERY_MS) return kept.metadata;
  const metadata = await fetchDiscovery(config.issuer);
  discovered.set(config.issuer, { at: Date.now(), metadata });
  return metadata;
}

/**
 * The settings page's check: discovery against the issuer in use, never cached, and which values are still missing.
 * It signs nobody in, and its error never carries the client secret.
 */
export async function testOidcSettings(env: Env): Promise<{ ok: true } | { ok: false; error: string }> {
  const { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret } = await getSettings(env, OIDC_NAMES);
  if (!issuer) return { ok: false, error: (await whyUnreadable(env, "OIDC_ISSUER", "The issuer address")) ?? "Add the issuer address first." };
  try {
    await fetchDiscovery(issuer);
  } catch (e) {
    if (!(e instanceof OidcError)) throw e;
    return {
      ok: false,
      error: e.code === "provider_unavailable"
        ? `The provider could not be reached (${e.message}). Check the issuer address and try again.`
        : `${e.message}. Check the issuer address.`,
    };
  }
  for (const [value, name, label] of [[clientId, "OIDC_CLIENT_ID", "The client ID"], [clientSecret, "OIDC_CLIENT_SECRET", "The client secret"]] as const) {
    const why = !value && await whyUnreadable(env, name, label);
    if (why) return { ok: false, error: `The provider answered, but: ${why}` };
  }
  const missing = [!clientId && "client ID", !clientSecret && "client secret"].filter(Boolean);
  if (missing.length) return { ok: false, error: `The provider answered, but the ${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} missing.` };
  return { ok: true };
}

async function codeChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function buildAuthorizeUrl(
  config: OidcConfig,
  attempt: { state: string; nonce: string; codeVerifier: string },
  redirectUri: string,
): Promise<string> {
  const url = httpsUrl((await discover(config)).authorization_endpoint, "sign-in address");
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri,
    scope: "openid profile email",
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: await codeChallenge(attempt.codeVerifier),
    code_challenge_method: "S256",
    // Families share browsers: without it Google signs in whoever used this one last.
    ...(config.google && { prompt: "select_account" }),
  })) url.searchParams.set(key, value);
  return url.href;
}

/** Text someone else chose, for display: no control characters, nothing that reorders what is around it, and short. */
export const label = (value: unknown): string | undefined =>
  (typeof value === "string"
    ? value.replace(/[\p{Cc}\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, "").trim().slice(0, MAX_LABEL_LENGTH) : "") || undefined;

/** `iss` is the callback's own parameter (RFC 9207). Name and email are for display, never for matching. */
export async function exchangeCode(
  config: OidcConfig,
  input: { code: string; codeVerifier: string; nonce: string; redirectUri: string; iss?: string | null },
): Promise<{ issuer: string; subject: string; name?: string; email?: string; hd?: string }> {
  const metadata = await discover(config);
  if (input.iss ? input.iss !== config.issuer : metadata.authorization_response_iss_parameter_supported === true) {
    throw new OidcError("invalid_response", "The callback does not name this provider");
  }
  const jwksUri = httpsUrl(metadata.jwks_uri, "key address");
  const tokenEndpoint = httpsUrl(metadata.token_endpoint, "token address");

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
    code_verifier: input.codeVerifier,
  });
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  const methods = metadata.token_endpoint_auth_methods_supported;
  if (Array.isArray(methods) && methods.includes("client_secret_post") && !methods.includes("client_secret_basic")) {
    body.set("client_id", config.clientId);
    body.set("client_secret", config.clientSecret);
  } else {
    // RFC 6749 2.3.1: each half is form-encoded before the two are joined.
    const form = (v: string) => new URLSearchParams({ v }).toString().slice(2);
    headers.Authorization = `Basic ${btoa(`${form(config.clientId)}:${form(config.clientSecret)}`)}`;
  }
  const tokens = await readObject(
    await callProvider(tokenEndpoint.href, { method: "POST", headers, body: body.toString() }), "token answer",
  );
  if (typeof tokens.id_token !== "string") throw new OidcError("invalid_response", "The token answer has no ID token");

  let claims: JWTPayload;
  try {
    // A new key set each time, so a rotated key works at once. The body is read here, not by jose, which
    // would report a key set that stopped halfway as a bad one.
    const keys = createRemoteJWKSet(jwksUri, {
      timeoutDuration: TIMEOUT_MS,
      [customFetch]: async (url, init) => Response.json(await readObject(await callProvider(url, init), "key set")),
    });
    claims = (await jwtVerify(tokens.id_token, keys, {
      issuer: issuersOf(config.issuer),
      audience: config.clientId,
      algorithms: ALGORITHMS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ["sub", "exp", "iat"],
    })).payload;
  } catch (e) {
    if (e instanceof OidcError) throw e;
    // Only jose's error code: its errors carry the token's claims.
    throw new OidcError("invalid_response", `The ID token was refused (${e instanceof errors.JOSEError ? e.code : "unreadable"})`);
  }
  if (claims.nonce !== input.nonce) throw new OidcError("invalid_response", "The ID token answers another sign-in");
  const { azp } = claims;
  if (azp === undefined ? Array.isArray(claims.aud) && claims.aud.length > 1 : azp !== config.clientId) {
    throw new OidcError("invalid_response", "The ID token was issued to another client");
  }
  if (typeof claims.sub !== "string" || !claims.sub) throw new OidcError("invalid_response", "The ID token names no subject");

  const name = label(claims.name);
  const given = label(claims.email);
  // Some providers let people type any address, and an admin reads this to know who was linked.
  const email = given && String(claims.email_verified) === "false" ? `${given} (unverified)` : given;
  // Google's own word for whose organization the account belongs to. Its address says nothing about that: anybody can have an account with any address.
  const hd = typeof claims.hd === "string" ? domainName(claims.hd) : "";
  return { issuer: linkIssuer(config), subject: claims.sub, ...(config.issuer === GOOGLE_ISSUER && { hd }), ...(name && { name }), ...(email && { email }) };
}
