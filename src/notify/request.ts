import type { SendResult } from "./types";

export const REQUEST_TIMEOUT_MS = 5000;

/** Every outside request a notice makes: 5 seconds at most, and a redirect is an answer, not an instruction. */
export const requestLimits = (): RequestInit => ({ redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });

/** 2xx worked. 429, 5xx and no answer are worth another try; any other answer would be the same next time. */
export function resultOf(status: number | null): SendResult {
  if (status === null) return { ok: false, retry: true, error: "No answer" };
  if (status >= 200 && status < 300) return { ok: true };
  return { ok: false, retry: status === 429 || status >= 500, error: `HTTP ${status}` };
}

/** The answer as JSON, or null when it is something else, too long, or cut off. */
export async function readJson(res: Response, maxBytes = 256 * 1024): Promise<any> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      bytes += part.value.byteLength;
      if (bytes > maxBytes) { await reader.cancel(); return null; }
      body += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch { return null; }
}

/** Names reserved for, or habitually used on, private networks, and public services that answer with whatever private address the name spells. */
const INSIDE_NAME = /(^|\.)(localhost|local|internal|intranet|private|corp|home|lan|localdomain|home\.arpa|test|invalid|onion|nip\.io|sslip\.io|xip\.io|localtest\.me|lvh\.me)$/;

/** The URL parser has already lowercased the host and turned every spelling of an IPv4 address into four numbers. */
export const plainHost = (url: URL) => url.hostname.replace(/\.+$/, "");

/** Why this Worker will not send to an address a person entered, as the end of a sentence, or null. */
export function hostProblem(url: URL): string | null {
  const host = plainHost(url);
  if (host.startsWith("[") || /^[\d.]+$/.test(host)) return "needs a host name, not an IP address";
  return !host.includes(".") || INSIDE_NAME.test(host) ? "must be on the public internet" : null;
}
