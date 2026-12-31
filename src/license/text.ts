import { LIVE_LICENSE_KEYS } from "./keys";

/**
 * The license of a company for one deployment, as a text to paste. It is checked here and nowhere else. This app asks nobody
 * about it, unless an admin turned on that it fetches the next one (./renew.ts).
 *
 *   BL1.<key>.<content>.<signature>
 *
 * <key> names one of LIVE_LICENSE_KEYS, <content> is JSON in UTF-8 as base64url, and <signature> is Ed25519 over "BL1.<key>.<content>"
 * exactly as written, as base64url (both without "="). BL1 fixes the algorithm, so a text cannot choose another one.
 */
export const LICENSE_KINDS = ["yearly", "lifetime", "trial"] as const;
export type LicenseKind = (typeof LICENSE_KINDS)[number];
export interface License {
  /** "L-" and 6 to 20 capital letters or digits. */
  id: string;
  kind: LicenseKind;
  /** The deployment it is for (./deployment.ts). It counts nowhere else, which ./state.ts decides. */
  for: string;
  /** The company, 1 to 200 characters. Whoever has the text can read it. */
  to: string;
  /** The day it was made, YYYY-MM-DD. */
  from: string;
  /** The last day it counts, in UTC. Null for "lifetime" and for nothing else. */
  until: string | null;
}
/** "newer": made for a later version of this app. "unreadable": no license, a damaged one, or one that nobody we know has signed. */
export type LicenseProblem = "unreadable" | "newer";

/** "D-" and 16 of Crockford's 32 characters, which leave out I, L, O and U: 80 random bits. */
export const DEPLOYMENT_ID = /^D-[0-9A-HJKMNP-TV-Z]{16}$/;

const MAX_LENGTH = 2000;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Control characters, and those that turn the direction of writing: the name is shown to admins as it is. */
const HIDDEN = /[\p{Cc}\u2028-\u202e\u2066-\u2069]/u;

const isDay = (value: unknown): value is string =>
  typeof value === "string" && DAY.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

function bytes(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[\w-]+$/.test(text)) return null;
  try {
    return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** The signature first: nothing of the content is looked at before it is right. `keys` is a parameter for the tests only. */
export async function readLicense(pasted: string, keys: Readonly<Record<string, string>> = LIVE_LICENSE_KEYS): Promise<License | LicenseProblem> {
  if (pasted.length > MAX_LENGTH) return "unreadable";
  // A mail program may have broken the line.
  const text = pasted.replace(/\s+/g, "");
  if (/^BL([2-9]|[1-9]\d+)\./.test(text)) return "newer";
  const [version, name, content, signed, more] = text.split(".");
  const key = version === "BL1" && more === undefined && Object.hasOwn(keys, name) ? bytes(keys[name]) : null;
  const signature = bytes(signed ?? ""), body = bytes(content ?? "");
  if (key?.length !== 32 || signature?.length !== 64 || !body) return "unreadable";
  const verifier = await crypto.subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
  if (!(await crypto.subtle.verify("Ed25519", verifier, signature, new TextEncoder().encode(`${version}.${name}.${content}`)))) return "unreadable";
  let said: Partial<Record<keyof License, unknown>> | null;
  try {
    said = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return "unreadable";
  }
  const { id, kind, for: deployment, to, from, until = null } = said ?? {};
  if (typeof kind === "string" && !(LICENSE_KINDS as readonly string[]).includes(kind)) return "newer";
  if (typeof id !== "string" || !/^L-[A-Z0-9]{6,20}$/.test(id) || typeof kind !== "string" || !isDay(from)) return "unreadable";
  if (typeof deployment !== "string" || !DEPLOYMENT_ID.test(deployment)) return "unreadable";
  if (typeof to !== "string" || !to.trim() || to.length > 200 || HIDDEN.test(to)) return "unreadable";
  if (kind === "lifetime" ? until !== null : !isDay(until) || until < from) return "unreadable";
  return { id, kind: kind as LicenseKind, for: deployment, to: to.trim(), from, until: until as string | null };
}
