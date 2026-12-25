/**
 * Seals a webhook's address and signing key with AES-GCM, so the database alone does not give
 * them away. `boundTo` names the row and column: a sealed value copied anywhere else does not open.
 */
import type { Env } from "../env";
import { TeamAdminError } from "../lib/team-admin";
import { fromBase64Url, toBase64Url } from "../push/base64url";
import { notifyKey, notifySealKey } from "../settings/secrets";

const IV_BYTES = 12;
const MIN_KEY_CHARS = 32;
const utf8 = new TextEncoder();
const UNREADABLE = "The saved webhook cannot be read. If NOTIFY_KEY changed or was removed, add the webhook again";

/** NOTIFY_KEY when set, else a key derived from the settings key (src/settings/secrets.ts). Only a seal makes that one. */
async function aesKey(key: CryptoKey | string | null): Promise<CryptoKey> {
  if (!key) throw new TeamAdminError(400, UNREADABLE);
  if (typeof key !== "string") return key;
  if (key.length < MIN_KEY_CHARS) throw new TeamAdminError(400, `The NOTIFY_KEY secret must be at least ${MIN_KEY_CHARS} characters`);
  // A hash turns a random secret of any length into a key. It would not protect a guessable one.
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode(key));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** One key for all of a row's values. Write them only while `keyId`, unless null, is still the recorded settings key. */
export async function sealingKey(env: Env): Promise<{ key: CryptoKey; keyId: string | null }> {
  const { key, id } = await notifySealKey(env);
  return { key: await aesKey(key), keyId: id };
}

export async function seal(env: Env, text: string, boundTo: string, key?: CryptoKey): Promise<string> {
  key ??= (await sealingKey(env)).key;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(boundTo) }, key, utf8.encode(text));
  return `${toBase64Url(iv)}.${toBase64Url(new Uint8Array(sealed))}`;
}

/** The key `open` uses: read once for several values (a delivery opens two), as each read is a D1 query. */
export const openingKey = (env: Env): Promise<CryptoKey> => notifyKey(env, false).then(aesKey);

export async function open(env: Env, sealed: string, boundTo: string, key?: CryptoKey): Promise<string> {
  key ??= await openingKey(env);
  try {
    const [iv, data] = sealed.split(".").map(fromBase64Url);
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(boundTo) }, key, data));
  } catch {
    throw new TeamAdminError(400, UNREADABLE);
  }
}
