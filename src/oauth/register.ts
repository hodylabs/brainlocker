import type { Env } from "../env";
import { initializeDatabase } from "../db/init";
import { nextMidnightUtcIso, retryAfterSeconds } from "../lib/daily-limit";
import { json } from "../lib/http";
import { showSubscriber } from "../networks/address";
import { addressOf } from "../networks/check";

// Cursor (and other MCP clients) may register different OAuth redirect URIs across
// versions. Accept every known callback so authorize does not fail after a client update.
export const CURSOR_MCP_REDIRECT_URIS = [
  "http://localhost:8787/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
];

/*
 * Anybody can register an app: that is how an AI app starts connecting, before anyone signs in. Each one is a KV write,
 * and Cloudflare's free plan has 1,000 of those a day for the whole account. A connected app needs two for every hour
 * it is used. So what strangers can take is limited, and what is left over is "no new AI apps until tomorrow".
 */
export const MAX_REGISTRATION_BYTES = 16 * 1024;
/** For the whole install, per UTC day. Apps register once for each new connection, so 100 people can connect two each. */
export const REGISTRATIONS_PER_DAY = 200;
/** An app nobody approved is forgotten after this, by KV itself. approveTool keeps the others for good (keepApprovedApp). */
export const UNAPPROVED_APP_SECONDS = 7 * 86_400;
const DAY_MS = 86_400_000;

const refuse = (status: number, error: string, error_description: string, retryAfter?: number): Response => {
  const res = json({ error, error_description }, status);
  if (retryAfter) {
    res.headers.set("Retry-After", String(retryAfter));
    res.headers.set("Access-Control-Expose-Headers", "Retry-After"); // for an app that registers from a browser page
  }
  return res;
};

/** The body, or null when it has more than `max` bytes. Counted while it arrives: Content-Length can be missing or wrong. */
export async function readBody(request: Request, max: number): Promise<string | null> {
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  const reader = request.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    bytes += part.value.byteLength;
    if (bytes > max) { await reader?.cancel(); return null; }
    text += decoder.decode(part.value, { stream: true });
  }
  return text + decoder.decode();
}

/** Takes one of today's places, or answers false. One statement, so two at once cannot both take the last; at the limit it writes nothing. */
async function takePlace(env: Env): Promise<boolean> {
  await initializeDatabase(env);
  const today = Math.floor(Date.now() / DAY_MS) * DAY_MS;
  const taken = await env.DB.prepare(
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('APPS_REGISTERED', '1', '', ?1)
     ON CONFLICT(name) DO UPDATE SET value = CASE WHEN updated_at < ?1 THEN '1' ELSE CAST(CAST(value AS INTEGER) + 1 AS TEXT) END, updated_at = MAX(updated_at, ?1)
      WHERE updated_at < ?1 OR CAST(value AS INTEGER) < ?2 RETURNING 1`,
  ).bind(today, REGISTRATIONS_PER_DAY).all();
  return !!taken.results?.length;
}

/** POST /oauth/register. `register` is the library's own handling of it. */
export async function registerApp(request: Request, env: Env, register: (request: Request, env: Env) => Promise<Response>): Promise<Response> {
  const text = await readBody(request, MAX_REGISTRATION_BYTES);
  if (text === null) return refuse(413, "invalid_request", "The registration is too large. It can be at most 16 KB.");
  let body: unknown;
  try { body = JSON.parse(text); } catch { /* the library says what is wrong with it, and stores nothing */ }
  const headers = new Headers(request.headers);
  headers.delete("Content-Length");
  const forward = (content: string, to: Env) => register(new Request(request.url, { method: "POST", headers, body: content }), to);
  if (!body || typeof body !== "object" || Array.isArray(body)) return forward(text, env);

  // Optional, and only a first line: it counts per Cloudflare location. The limit per day below holds without it.
  const at = addressOf(request);
  const near = await env.REGISTER_LIMIT?.limit({ key: at ? showSubscriber(at) : "" }).catch(() => null);
  if (near?.success === false) return refuse(429, "temporarily_unavailable", "Too many new AI apps from one address. Try again in a minute.", 60);
  if (!(await takePlace(env))) {
    return refuse(429, "temporarily_unavailable",
      `This Brain Locker accepts ${REGISTRATIONS_PER_DAY} new AI apps a day, and today's are used up. Apps that are already connected keep working. Try again after midnight UTC.`,
      retryAfterSeconds(nextMidnightUtcIso()));
  }

  headers.set("Content-Type", "application/json");
  const given = (body as { redirect_uris?: unknown }).redirect_uris;
  const redirect_uris = [...new Set([...(Array.isArray(given) ? given : []), ...CURSOR_MCP_REDIRECT_URIS])];
  // The library stores the app with this one put. Not its clientRegistrationTTL: that also tells the app that its secret
  // ends then, and a renewal could put the end back on an app that was approved meanwhile.
  const kv = {
    put: (key: string, value: string) => env.OAUTH_KV.put(key, value, { expirationTtl: UNAPPROVED_APP_SECONDS, metadata: { unapproved: true } }),
  } as unknown as KVNamespace;
  return forward(JSON.stringify({ ...body, redirect_uris }), { ...env, OAUTH_KV: kv });
}

/** Before a person's approval is stored: the app must not be forgotten while it has a connection. Throws when KV does, and then nothing is approved. */
export async function keepApprovedApp(env: Env, clientId: string): Promise<void> {
  const key = `client:${clientId}`;
  const { value, metadata } = await env.OAUTH_KV.getWithMetadata<{ unapproved?: boolean }>(key);
  if (value === null || !metadata?.unapproved) return;
  // KV takes one write a second for a key, and the registration was one: an approval right after it has to wait.
  for (const wait of [1100, 2200, 4400, 0]) {
    try {
      return await env.OAUTH_KV.put(key, value);
    } catch (e) {
      if (!wait || !/\b429\b/.test(String(e))) throw e;
      await new Promise((done) => setTimeout(done, wait));
    }
  }
}
