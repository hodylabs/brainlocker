/**
 * Encrypted backup files. docs/reference.md ("An encrypted backup file") describes the whole format, and scripts/open-backup.mjs
 * and public/js/backup-key.js open one, so a change here is a new version number and changes there.
 *
 * A file is one line of JSON, a line break, and the AES-256-GCM output. The line, its break included, is authenticated with
 * the rest: it says which backup and which file this is, so a file put in another's place says so itself.
 */
import { TeamAdminError } from "../lib/team-admin";
import { hex } from "./storage";

export const ENCRYPTED = ".enc";
const KEY_BYTES = 32;
const utf8 = new TextEncoder();

export interface FileKey { id: string; aes: CryptoKey }

/**
 * 32 bytes, as 64 hex digits or as base64, and back as hex. Never a password: nothing here makes a guessable one slow to try.
 * Null when it is something else, or bytes that nobody drew at random.
 */
export function parseBackupKey(typed: string): string | null {
  const text = typed.replace(/\s/g, "");
  let key = "";
  if (/^[0-9a-f]{64}$/i.test(text)) key = text.toLowerCase();
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(text)) key = hex(Uint8Array.from(atob(text.replace("=", "").replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)));
  // 32 random bytes with fewer than 16 different ones come up less than once in a billion times.
  return key.length === 2 * KEY_BYTES && new Set(key.match(/../g)).size >= 16 ? key : null;
}

/** Both come out of the key one way, each for itself, so the ID that every file shows gives nothing away. */
export async function fileKey(key: string): Promise<FileKey> {
  const raw = Uint8Array.from(key.match(/../g)!, byte => parseInt(byte, 16));
  const root = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey", "deriveBits"]);
  const from = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode(info) });
  const [aes, id] = await Promise.all([
    crypto.subtle.deriveKey(from("brainlocker backup v1 files"), root, { name: "AES-GCM", length: 256 }, false, ["encrypt"]),
    crypto.subtle.deriveBits(from("brainlocker backup v1 key id"), root, 64),
  ]);
  return { id: hex(id), aes };
}

/** A new IV every time: a part that is sent again has the same name and can have other text. */
export async function encryptFile({ id, aes }: FileKey, backup: string, file: string, body: Uint8Array): Promise<Uint8Array> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const head = utf8.encode(`${JSON.stringify({ brainlocker_encrypted_backup: 1, cipher: "AES-256-GCM", key: id, iv: hex(iv), backup, file })}\n`);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: head }, aes, body);
  const out = new Uint8Array(head.byteLength + sealed.byteLength);
  out.set(head);
  out.set(new Uint8Array(sealed), head.byteLength);
  return out;
}

export function needBackupKey(): TeamAdminError {
  return new TeamAdminError(400, "Enter the key that encrypts the backup: 256 random bits, as 64 hex digits or as base64", "backup_key_needed");
}
