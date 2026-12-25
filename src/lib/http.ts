import type { Env } from "../env";
import { extractToken, type Identity } from "./identity";
import { readTeamParam } from "./scope";

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, If-None-Match",
  "Access-Control-Expose-Headers": "ETag, X-Counts-Approximate",
};

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

// X-SB-Session (src/lib/session.ts) is deliberately not in Access-Control-Allow-Headers above:
// another site's preflight for it has to fail.

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}

/**
 * A Set-Cookie value for a `__Host-` name, which browsers accept only with Secure, Path=/ and no
 * Domain. Lax, not Strict: the browser comes back from the identity provider with a top-level GET.
 */
export function hostCookie(name: `__Host-${string}`, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

/**
 * The ?workspace= layer filter shared by /list, /recall and /graph. Only narrows
 * the caller's readable set — "personal" and "company" both resolve from the
 * identity, so a caller can never name a workspace it does not belong to.
 */
export function readWorkspaceParam(url: URL): "personal" | "company" | undefined | Response {
  const raw = url.searchParams.get("workspace")?.trim();
  if (!raw) return undefined;
  if (raw !== "personal" && raw !== "company") {
    return json({ ok: false, error: 'workspace must be "personal" or "company"' }, 400);
  }
  return raw;
}

/**
 * The ?team= filter shared by read routes. Narrows to one company workspace
 * the caller belongs to — the same ids GET /team/workspaces and MCP list_teams
 * return. Only valid alone or with ?workspace=company.
 */
export function readTeamQueryParam(
  url: URL,
  identity: Identity,
  layer?: "personal" | "company",
): string | undefined | Response {
  const raw = url.searchParams.get("team");
  if (raw === null) return undefined;
  const result = readTeamParam(raw, identity, layer);
  if (result.error) return json({ ok: false, error: result.error }, 400);
  return result.teamId;
}

/** What upstream's setup form offered as AUTH_TOKEN up to its 4.2.5. Everybody can read it on GitHub, so it is nobody's password. */
export const EXAMPLE_TOKEN = "your_memorable_token_here";
export const isExampleToken = (token: string | undefined): boolean => token?.trim() === EXAMPLE_TOKEN;

/** AUTH_TOKEN, or null when there is none. An empty one or the example is none: it must never match a request, nor count as a changed password. */
export const ownerSecret = (env: Env): string | null => (env.AUTH_TOKEN?.trim() && !isExampleToken(env.AUTH_TOKEN) ? env.AUTH_TOKEN : null);

/**
 * Whether the request carries AUTH_TOKEN: `Authorization: Bearer <token>` and nothing else. That alone
 * proves nothing about who is asking, because the person who had it may have left: see ownerByPassword.
 *
 * The `?token=` query form was removed in v3 for the reason extractToken
 * (src/lib/identity.ts) gives — a URL is copied into browser history, proxy and
 * CDN access logs and outbound Referer headers, none of which a credential
 * should reach. It mattered most here: the two surfaces behind this guard are
 * the migration runner and OAuth revocation, so the token it compares is the
 * deployment-wide AUTH_TOKEN rather than one member's.
 */
export function isAuthorized(request: Request, env: Env): boolean {
  const secret = ownerSecret(env);
  return secret !== null && extractToken(request) === secret;
}

// Anchored so the whole value has to be an integer. parseInt stops at the first
// character it cannot use, which is how "7abc" became 7, "1e3" became 1 and
// "0x10" became 0 — each of them a value the caller never wrote, accepted
// silently. Whatever it could not salvage became NaN, and NaN survives every
// Math.min/Math.max clamp, so the bad value reached the database: bound as a
// LIMIT it is a D1 SQLITE_MISMATCH (an HTTP 500), and compared against
// created_at it matches nothing, so a malformed date filter reads to the caller
// as an empty brain rather than a bad request.
const INTEGER = /^[+-]?\d+$/;

/**
 * Reads an integer query parameter, or returns the 400 to send back.
 *
 * Malformed is rejected rather than defaulted, which is how every other bad
 * value on this surface is already treated (an unknown `type`, `status` or
 * `action` is a 400, as is any bad value on the config write path) and how the
 * MCP twins of these routes behave, since zod rejects a non-integer outright.
 * `after` and `before` have no default to fall back to either — defaulting them
 * would drop the filter and answer with more rows than were asked for, which is
 * wrong data wearing a 200, the one failure a caller cannot detect.
 *
 * Out of range is still clamped, not rejected: `?n=200` means "as many as
 * you'll give me" and has always been answered with 100.
 *
 * Only an absent parameter gets the default. A present one must parse, and that
 * includes the empty forms `?after=` and `?after` — for the same reason as
 * above, since defaulting them drops the filter. It also means `?n=$UNSET` from
 * a shell says so instead of quietly becoming 20. This is a deliberate
 * divergence from the string parameters beside these, where `?tag=` reads as
 * absent: an empty tag filter has one obvious meaning, an empty timestamp does
 * not.
 *
 * Used as `const n = intParam(url, "n", …); if (n instanceof Response) return n;`
 * This is the same early-return shape as requireIdentity's.
 */
export function intParam(url: URL, name: string, opts: { fallback: number; min?: number; max?: number }): number | Response;
export function intParam(url: URL, name: string, opts?: { min?: number; max?: number }): number | undefined | Response;
export function intParam(
  url: URL,
  name: string,
  opts: { fallback?: number; min?: number; max?: number } = {},
): number | undefined | Response {
  const raw = url.searchParams.get(name);
  if (raw === null) return opts.fallback;

  // An empty value falls through to the check below and is rejected: it is
  // present, so it has to parse.
  const text = raw.trim();
  const value = Number(text);
  if (!INTEGER.test(text) || !Number.isSafeInteger(value)) {
    return json({ ok: false, error: `${name} must be an integer` }, 400);
  }

  const floored = opts.min === undefined ? value : Math.max(opts.min, value);
  return opts.max === undefined ? floored : Math.min(opts.max, floored);
}
