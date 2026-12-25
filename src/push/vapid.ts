/**
 * One VAPID (RFC 8292) P-256 key pair for the whole deployment, made on first need, NOT per workspace. Self-hosted
 * zero-config is the point: there is nothing to configure, and every subscriber shares one application-server identity.
 *
 * The pair is sealed in D1 beside the saved settings, whose key is in KV (src/settings/secrets.ts). KV holds the public
 * half alone. Up to 0.6.0 it held both in the clear; such a pair moves at its next use, so every device keeps working.
 * An older version finds no private half there and sends nothing. It must not find the entry gone: it would then make a
 * new pair, and every device would have to turn notifications on again.
 */
import type { Env } from "../env";
import { resolveConfig } from "../config";
import { madeOnce } from "../settings/secrets";
import { fromBase64Url, toBase64Url } from "./base64url";
import { signVapidJwt } from "./crypto";

const VAPID_KV_KEY = "push:vapid";
/** Recorded the first time a real Request proves this deployment's own origin — see recordPushOrigin below. */
const PUSH_ORIGIN_KV_KEY = "push:origin";

interface StoredVapidKeys {
  publicKey: string;
  privateKey: string;
}

export interface VapidKeys {
  publicKeyRaw: Uint8Array;
  privateKeyRaw: Uint8Array;
}

async function generate(): Promise<StoredVapidKeys> {
  // `as CryptoKeyPair`: the ECDSA overload of generateKey is otherwise
  // ambiguous with the symmetric-algorithm one in this project's lib target.
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
  ) as CryptoKeyPair;
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey) as ArrayBuffer);
  const privateJwk = (await crypto.subtle.exportKey("jwk", keyPair.privateKey)) as JsonWebKey;
  return { publicKey: toBase64Url(publicKeyRaw), privateKey: privateJwk.d! };
}

/**
 * Every message asks for the pair, so an isolate keeps it for a minute, and a failure too: one run sends to many devices.
 * Longer, and it would sign with an old one after the settings key was reset. A result, not a promise: that belongs to its request.
 */
const KEEP_MS = 60_000;
const kept = new WeakMap<object, { keys?: VapidKeys; error?: unknown; until: number }>();

/** `fresh` for a device that subscribes: with a pair from before a reset it would never get a message. */
export async function getOrCreateVapidKeys(env: Env, fresh = false): Promise<VapidKeys> {
  const here = kept.get(env.OAUTH_KV);
  if (!fresh && here && here.until > Date.now()) {
    if (here.keys) return here.keys;
    throw here.error;
  }
  const keep = (what: { keys: VapidKeys } | { error: unknown }) => kept.set(env.OAUTH_KV, { ...what, until: Date.now() + KEEP_MS });
  try {
    const keys = await load(env);
    keep({ keys });
    return keys;
  } catch (error) {
    keep({ error });
    throw error;
  }
}

async function load(env: Env): Promise<VapidKeys> {
  const inKv = JSON.parse((await env.OAUTH_KV.get(VAPID_KV_KEY)) ?? "null") as Partial<StoredVapidKeys> | null;
  const plain = inKv?.publicKey && inKv.privateKey ? (inKv as StoredVapidKeys) : null;
  let pair: StoredVapidKeys;
  try {
    pair = JSON.parse(await madeOnce(env, VAPID_KV_KEY, async () => JSON.stringify(plain ?? await generate()))) as StoredVapidKeys;
  } catch (e) {
    // It cannot be sealed just now: notifications go on, and the next use tries again.
    if (!plain) throw e;
    pair = plain;
  }
  if (pair !== plain && (inKv?.privateKey || inKv?.publicKey !== pair.publicKey)) {
    await env.OAUTH_KV.put(VAPID_KV_KEY, JSON.stringify({ publicKey: pair.publicKey }))
      .catch(() => console.error("The notification key could not be taken out of KV; the next use tries again"));
  }
  return { publicKeyRaw: fromBase64Url(pair.publicKey), privateKeyRaw: fromBase64Url(pair.privateKey) };
}

/**
 * Records the origin this Worker is reached at, the moment a real Request
 * proves it — POST /push/subscribe is the one push route that has one.
 * Nothing else in this codebase names its own deployment URL; a cron-driven
 * send has no Request to ask, which is exactly why this is captured ahead of
 * time rather than derived when a message actually goes out.
 */
export async function recordPushOrigin(env: Env, origin: string): Promise<void> {
  await env.OAUTH_KV.put(PUSH_ORIGIN_KV_KEY, origin);
}

export function readPushOrigin(env: Env): Promise<string | null> {
  return env.OAUTH_KV.get(PUSH_ORIGIN_KV_KEY);
}

/**
 * config.PUSH_CONTACT when the deployment has set one, else the origin
 * recorded at subscribe time, else undefined — an omitted VAPID `sub` is
 * valid (RFC 8292 section 2 makes it optional); there is nothing honest to
 * invent once neither is known. Never a fixed placeholder: this used to
 * default to `mailto:push@brainlocker.local`, which Apple's push service
 * (web.push.apple.com) rejects outright with 403 BadJwtToken, silently
 * losing every Safari/iOS subscriber. The identical JWT with either a real
 * mailto or an https origin as `sub` is accepted.
 */
async function resolveVapidSubject(env: Env): Promise<string | undefined> {
  const config = await resolveConfig(env);
  if (config.PUSH_CONTACT) return config.PUSH_CONTACT;
  return (await readPushOrigin(env)) ?? undefined;
}

/** `Authorization: vapid t=<jwt>, k=<public key>` (RFC 8292 section 4), audience derived from the endpoint being called. */
export async function vapidAuthHeader(env: Env, endpoint: string): Promise<string> {
  const keys = await getOrCreateVapidKeys(env);
  const jwt = await signVapidJwt({
    audience: new URL(endpoint).origin,
    subject: await resolveVapidSubject(env),
    publicKeyRaw: keys.publicKeyRaw,
    privateKeyRaw: keys.privateKeyRaw,
  });
  return `vapid t=${jwt}, k=${toBase64Url(keys.publicKeyRaw)}`;
}
