/**
 * The one place a write asks "may this text be saved?". Every write path calls these before its first
 * database write, model call, embedding, log line or queue, so a refused value reaches none of them.
 * `off` is the only setting that skips the check; a missing or unknown value checks, never silently skips.
 */
import type { Config } from "../config";
import { detectSecret, SecretRefusedError, type SecretAction, type SecretKind } from "./detect";

/** Existing text re-read when an append joins it, so a key that straddles the join is seen. */
export const APPEND_TAIL_CHARS = 200;

/** The kind of the first credential in any of these, or null. Strings and arrays of strings; anything else is ignored. */
export function findSecret(cfg: Readonly<Config>, ...texts: unknown[]): SecretKind | null {
  if (cfg.SECRET_CHECK === "off") return null;
  for (const t of texts) {
    for (const s of Array.isArray(t) ? t : [t]) {
      if (typeof s !== "string") continue;
      const kind = detectSecret(s);
      if (kind) return kind;
    }
  }
  return null;
}

/**
 * A date's label as it may be written: none when it holds a key. A label quotes the text it was drawn from and
 * nobody can rewrite it, so a write that carries one leaves it out instead of refusing, and readers fall back to
 * the text. Every write that moves, restores or publishes a label goes through here.
 */
export const writableLabel = (cfg: Readonly<Config>, label: unknown): string | null =>
  typeof label === "string" && !findSecret(cfg, label) ? label : null;

/** Throws SecretRefusedError (kind only, never the value). */
export function refuseSecrets(cfg: Readonly<Config>, ...texts: unknown[]): void {
  const kind = findSecret(cfg, ...texts);
  if (kind) throw new SecretRefusedError(kind);
}

/** The same, worded for what was being attempted: a restore (undo, trash) or a share. */
export function refuseSecretsFor(cfg: Readonly<Config>, action: SecretAction, ...texts: unknown[]): void {
  const kind = findSecret(cfg, ...texts);
  if (kind) throw new SecretRefusedError(kind, action);
}

/**
 * An append checks the last APPEND_TAIL_CHARS of the old text followed by the text exactly as it will be stored
 * (the dated header and the addition), and ignores a match that sits entirely in the old text: a memory that
 * already holds a key still takes a clean append.
 */
export function refuseSecretInAppend(cfg: Readonly<Config>, existing: string, stored: string): void {
  if (cfg.SECRET_CHECK === "off") return;
  const tail = existing.slice(-APPEND_TAIL_CHARS);
  const kind = detectSecret(tail + stored, tail.length);
  if (kind) throw new SecretRefusedError(kind);
}
