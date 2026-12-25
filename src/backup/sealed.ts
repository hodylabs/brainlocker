/**
 * What `backup_storage.keys_sealed` holds: the storage's two keys and, when the files are encrypted, the key for that, sealed
 * together. With encryption the value begins with the ID of that key, and is bound to it. A version that knows no encryption
 * (up to 0.6.0) cannot open such a value: it says the keys cannot be read and sends nothing, instead of sending plain files.
 */
import type { Env } from "../env";
import { open, seal } from "../notify/secret-box";
import { fileKey } from "./encrypt";
import type { Keys } from "./storage";

export const SEALED_AS = "backup_storage:main:keys_sealed";
const WITH_KEY = /^e1:([0-9a-f]{16}):(.+)$/;

/** `backupKey`: 64 hex digits, or none while the files are not encrypted. */
export interface SavedKeys extends Keys { backupKey?: string }

/** The ID of the key the files are encrypted with, or null. Needs nothing opened. */
export const encryptedWith = (sealed: string): string | null => WITH_KEY.exec(sealed)?.[1] ?? null;

export async function sealKeys(env: Env, keys: SavedKeys, box: CryptoKey): Promise<string> {
  const text = JSON.stringify(keys);
  if (!keys.backupKey) return seal(env, text, SEALED_AS, box);
  const { id } = await fileKey(keys.backupKey);
  return `e1:${id}:${await seal(env, text, `${SEALED_AS}:${id}`, box)}`;
}

/** Throws like `open`. */
export async function openKeys(env: Env, sealed: string): Promise<SavedKeys> {
  const [, id, box] = WITH_KEY.exec(sealed) ?? [];
  return JSON.parse(await open(env, box ?? sealed, id ? `${SEALED_AS}:${id}` : SEALED_AS)) as SavedKeys;
}
