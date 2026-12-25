/**
 * Guessing AUTH_TOKEN. Every key Brain Locker makes is long and random. AUTH_TOKEN is the one its owner chooses, so it may be
 * short enough to guess, and this slows whoever tries many.
 *
 * The rules:
 *  - Only a key shorter than LONG_ENOUGH counts here, by what was sent. A longer one is always looked up, so nobody who has one, a
 *    session or an AI app's access token is refused because of a neighbour, whatever happens at their address.
 *  - One place (an IPv4 address, or the /64 of an IPv6 one) may try TRIES different short keys a minute. After that every further
 *    one gets the same 429, without being looked at, until the minute is over. The right one too: any other answer would be the hint
 *    a guesser waits for. It says nothing about whether tokens are on, or how long the real one is.
 *  - A place where the owner's token was accepted in the last REMEMBER_DAYS is never refused, so nobody there can keep them out.
 *    Except for what a page of another website sends, or any page the owner opens could guess from there.
 *    That is remembered for a long token as well, or the answer there would tell that theirs is short.
 *  - What is kept of such a place is a hash made with AUTH_TOKEN. A new AUTH_TOKEN forgets them all.
 *
 * A brake, not a wall: each running copy of the Worker counts by itself, many addresses are many places, and at a place the owner uses
 * nothing slows a guesser. Where the owner's short token was never accepted and somebody goes on guessing, it may have to wait as long
 * as they do. The cure is a long AUTH_TOKEN, or token sign-in off, and Settings > Sign-in says so (tokenShort in token-sign-in.ts).
 *
 * Cloudflare's rate limit binding is not used: its documents do not say that the free plan has it, it counts per Cloudflare location and
 * not exactly, and it cannot tell the owner from a neighbour either.
 */
import { madeTables } from "../db/init";
import type { Env } from "../env";
import { addressOf } from "../networks/check";
import { showSubscriber } from "../networks/address";
import { MANY_FAILED } from "../warnings/known";
import { noteSign } from "../warnings/signs";
import { json, ownerSecret } from "./http";
import { ensureIdentityReady, hashToken, type Identity } from "./identity";
import { OWNER_ID_SQL } from "./tenancy";
import { LONG_ENOUGH } from "./token-setting";

export const TRIES = 10;
export const WAIT_MS = 60_000;
const DAY_MS = 86_400_000;
export const REMEMBER_DAYS = 90;
const MOST_PLACES = 1000;
export const TOO_MANY_TRIES = "Too many different tokens were tried from your network. Wait a minute and try again.";

interface Place { since: number; keys: Set<string>; refused: number; owners?: boolean }
const places = new Map<string, Place>();
/** When this copy of the Worker last wrote a place of the owner's down. */
const written = new Map<string, number>();
export const forgetGuesses = () => { places.clear(); written.clear(); };

/**
 * Requests from the Workers of every Cloudflare customer come from one address, 2a06:98c0:3600::103, so it is never the owner's place:
 * https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip-in-worker-subrequests
 */
const EVERYBODYS_WORKERS = "2a06:98c0:3600::/64";

const placeOf = (request: Request): string | null => {
  const at = addressOf(request);
  return at && showSubscriber(at);
};
/** The row in sign_in_state, or null without an AUTH_TOKEN. */
const rowOf = async (env: Env, place: string): Promise<string | null> => {
  const secret = ownerSecret(env);
  return secret && `OWNER_PLACE:${await hashToken(`${secret} ${place}`)}`;
};
const roomFor = (map: Map<string, unknown>) => { if (map.size >= MOST_PLACES) map.delete(map.keys().next().value!); };

async function isOwners(env: Env, place: string): Promise<boolean> {
  const row = await rowOf(env, place);
  if (!row) return false;
  await ensureIdentityReady(env);
  return !!(await env.DB.prepare(`SELECT 1 FROM sign_in_state WHERE name = ? AND updated_at > ?`).bind(row, Date.now() - REMEMBER_DAYS * DAY_MS).first());
}

/**
 * Whether a page of another website sent this. A browser then always adds Origin, and scripts and apps send none. Our own form at
 * /oauth/authorize has "null" there (Referrer-Policy: no-referrer), and is known by Sec-Fetch-Site, which no page can set.
 */
function isFromAnotherSite(request: Request): boolean {
  const origin = request.headers.get("Origin");
  return !!origin && origin !== new URL(request.url).origin && request.headers.get("Sec-Fetch-Site") !== "same-origin";
}

/** Whether this key is not to be looked at now. Counted before the lookup, or many at the same moment would all pass. */
export async function guessedTooOften(request: Request, env: Env, token: string | null): Promise<boolean> {
  const at = token && token.length < LONG_ENOUGH ? placeOf(request) : null;
  if (!at) return false;
  const key = await hashToken(token!);
  let place = places.get(at);
  if (!place || Date.now() >= place.since + WAIT_MS) {
    places.delete(at);
    roomFor(places);
    places.set(at, place = { since: Date.now(), keys: new Set(), refused: 0 });
  }
  if (place.keys.has(key)) return false;
  if (place.keys.size < TRIES) {
    place.keys.add(key);
    return false;
  }
  if (!isFromAnotherSite(request) && (place.owners ??= await isOwners(env, at))) return false;
  // Still failed sign-ins, for the warning about those, which has its number after this many.
  if (place.refused++ < MANY_FAILED) await noteSign(env, "failed_sign_ins");
  return true;
}

export function tooManyTries(): Response {
  const res = json({ ok: false, error: TOO_MANY_TRIES, code: "too_many_tries" }, 429);
  res.headers.set("Retry-After", String(WAIT_MS / 1000));
  return res;
}

/** After a token was accepted: when it is the owner's, this place is remembered, about once a day. Never fails the sign-in. */
export async function rememberPlace(request: Request, env: Env, who: Identity): Promise<void> {
  const at = who.role === "admin" && who.auth.via === "token" ? placeOf(request) : null;
  if (!at || at === EVERYBODYS_WORKERS || madeTables.has(env)) return; // the next request does it
  try {
    const row = await rowOf(env, at);
    const now = Date.now();
    const name = `${row} ${who.userId}`;
    if (!row || now - (written.get(name) ?? 0) < DAY_MS) return;
    // Before it is written: a page that opens asks many times at once.
    roomFor(written);
    written.set(name, now);
    // cleanupSignIns (session.ts) drops old ones.
    await env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT ?1, '', ?2, ?3 WHERE ?2 = ${OWNER_ID_SQL}
       ON CONFLICT (name) DO UPDATE SET updated_at = excluded.updated_at WHERE updated_at <= ?3 - ${DAY_MS}`,
    ).bind(row, who.userId, now).run().catch((e) => { written.delete(name); throw e; });
  } catch (e) {
    console.error("The place where the owner's token was used could not be written down (non-fatal):", e);
  }
}
