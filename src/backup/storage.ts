/**
 * The install's own storage: a bucket that speaks the S3 API (AWS S3, Cloudflare R2, Backblaze B2, Wasabi, or one's own server
 * on the public internet). It is only ever written to, with PUT: no list, read or delete, so a key that may only write is enough.
 */
import { TeamAdminError } from "../lib/team-admin";
import { hostProblem } from "../notify/request";
import { hmacSha256 } from "../push/crypto";

/** A part is up to a few megabytes, so it gets longer than a notice does. */
const UPLOAD_TIMEOUT_MS = 30_000;
const utf8 = new TextEncoder();

export interface Place { host: string; region: string; bucket: string; folder: string }
export interface Keys { keyId: string; secret: string }

export const hex = (bytes: ArrayBuffer | Uint8Array) => [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
export const sha256 = async (bytes: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", bytes));

/** AWS's own encoding: everything but the unreserved characters, as UTF-8. */
const encode = (text: string) => encodeURIComponent(text).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * AWS Signature Version 4 in the Authorization header: https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html
 * `path` is not encoded yet. Every header given is signed. Returns the headers to send, without Host, which fetch sets itself.
 */
export async function signed(
  request: { method: string; host: string; path: string; query?: Record<string, string>; headers?: Record<string, string>; bodyHash: string },
  region: string, { keyId, secret }: Keys, at: Date,
): Promise<{ url: string; headers: Record<string, string> }> {
  const time = at.toISOString().replace(/[-:]|\.\d+/g, "");
  const headers: Record<string, string> = { ...request.headers, "x-amz-content-sha256": request.bodyHash, "x-amz-date": time };
  const lines = Object.entries({ ...headers, host: request.host }).map(([name, value]) => [name.toLowerCase(), value.trim()]).sort(([a], [b]) => (a < b ? -1 : 1));
  const names = lines.map(([name]) => name).join(";");
  const path = request.path.split("/").map(encode).join("/");
  const query = Object.entries(request.query ?? {}).map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join("&");
  const canonical = [request.method, path, query, ...lines.map(([name, value]) => `${name}:${value}`), "", names, request.bodyHash].join("\n");

  const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`;
  let key = utf8.encode(`AWS4${secret}`) as Uint8Array;
  for (const part of scope.split("/")) key = await hmacSha256(key, utf8.encode(part));
  const signature = hex(await hmacSha256(key, utf8.encode(["AWS4-HMAC-SHA256", time, scope, await sha256(utf8.encode(canonical))].join("\n"))));
  return {
    url: `https://${request.host}${path}${query && `?${query}`}`,
    headers: { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope},SignedHeaders=${names},Signature=${signature}` },
  };
}

/** Writes one file and returns the status, or null without an answer. Neither the answer's text nor an error is kept: both can hold the address and the key ID. */
export async function put(place: Place, keys: Keys, name: string, body: Uint8Array, bodyHash: string): Promise<number | null> {
  // No If-None-Match, which Backblaze B2 refuses with a 501: what keeps an older backup is that every run has a folder of its own.
  const { url, headers } = await signed({
    method: "PUT", host: place.host, path: ["", place.bucket, ...(place.folder ? [place.folder] : []), name].join("/"),
    headers: { "Content-Type": name.endsWith(".json") ? "application/json" : name.endsWith(".enc") ? "application/octet-stream" : "text/plain" }, bodyHash,
  }, place.region, keys, new Date());
  try {
    const response = await fetch(url, { method: "PUT", headers, body, redirect: "manual", signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
    await response.body?.cancel().catch(() => {});
    return response.status;
  } catch {
    return null;
  }
}

const bad = (message: string, code: string) => new TeamAdminError(400, message, code);
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** The place from the form. Names keep to characters that mean the same in an address, a signature and every provider's rules. */
export function parsePlace(input: { endpoint?: unknown; region?: unknown; bucket?: unknown; folder?: unknown }): Place {
  const raw = text(input.endpoint);
  if (!raw) throw bad("Enter the endpoint of your storage", "endpoint_needed");
  let url: URL;
  // Some providers show it without the https://.
  try { url = new URL(raw.includes("://") ? raw : `https://${raw}`); } catch { throw bad("The endpoint is not a web address", "address_invalid"); }
  if (url.protocol !== "https:") throw bad("The endpoint must start with https://", "address_https");
  if (url.username || url.password) throw bad("The endpoint cannot contain a user name or password", "address_login");
  if (url.pathname !== "/" || url.search || url.hash) throw bad("Enter only the endpoint, without the bucket or anything else after the host name", "endpoint_only");
  const problem = hostProblem(url);
  if (problem) throw bad(`The endpoint ${problem}`, "address_private");

  const region = text(input.region) || (url.hostname.endsWith(".r2.cloudflarestorage.com") ? "auto" : "");
  if (!/^[A-Za-z0-9-]{1,40}$/.test(region)) throw bad("Enter the region of the bucket, for example us-east-1. For Cloudflare R2 it is auto", "region_needed");
  const bucket = text(input.bucket);
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{1,61}[A-Za-z0-9]$/.test(bucket) || bucket.includes("..")) throw bad("Enter the name of the bucket: 3 to 63 letters, digits, dots and hyphens", "bucket_name");
  const folder = text(input.folder).replace(/^\/+|\/+$/g, "");
  if (folder.length > 200 || (folder && !folder.split("/").every(part => /^[A-Za-z0-9._-]+$/.test(part) && !/^\.+$/.test(part)))) {
    throw bad("A folder name can have letters, digits, dots, hyphens and underscores, up to 200 characters, with / between folders", "folder_name");
  }
  return { host: url.host, region, bucket, folder };
}

/** Both keys, or null when neither was entered. */
export function parseKeys(input: { key_id?: unknown; secret_key?: unknown }): Keys | null {
  const keys = { keyId: text(input.key_id), secret: text(input.secret_key) };
  if (!keys.keyId && !keys.secret) return null;
  if (!/^[A-Za-z0-9_.@+=-]{1,200}$/.test(keys.keyId)) throw bad("Enter the key ID your storage gave you", "keys_needed");
  if (!/^[\x21-\x7e]{1,300}$/.test(keys.secret)) throw bad("Enter the secret key your storage gave you", "keys_needed");
  return keys;
}

/** What went wrong, in the few words that are stored. `http_` and a status, or one of these. */
const PROBLEMS: Record<string, string> = {
  no_answer: "The storage did not answer. Check the endpoint. Brain Locker tries again every hour",
  owner: "The person who set this up is not the owner any more. The owner has to set it up again",
  lockers: "The owner is not in every picked locker any more, or one was deleted. Pick the lockers again",
  closed: "A picked locker is closed. Open it, or pick the lockers again",
  keys: "The saved keys cannot be read any more. Enter the key ID and the secret key again",
  busy: "Other work used all of this hour's outside requests. Brain Locker tries again every hour",
  stopped: "Cloudflare stopped the backup several times before it could finish a part. On the free plan each run gets very little time. Brain Locker goes on trying with smaller parts",
  internal: "Something went wrong in Brain Locker. It tries again every hour",
};

export function problemText(code: string): string {
  const status = /^http_(\d{3})$/.exec(code)?.[1];
  if (!status) return PROBLEMS[code] ?? PROBLEMS.internal;
  const said = `(HTTP ${status})`;
  if (status === "401" || status === "403") return `The storage refused the key ${said}. Check the key ID, the secret key and the region, and that the key may write to this bucket`;
  if (status === "404") return `The storage does not know this bucket ${said}. Check the bucket's name and the endpoint`;
  if (status[0] === "3") return `The bucket is somewhere else ${said}. Check the endpoint and the region`;
  if (status === "429" || status[0] === "5") return `The storage has a problem ${said}. Brain Locker tries again every hour`;
  return `The storage refused the file ${said}. Check the region and the bucket's own rules`;
}

/** The same, as the code a screen says it by in its own language. */
export function problemCode(code: string): string {
  const status = /^http_(\d{3})$/.exec(code)?.[1];
  if (!status) return `storage_${code in PROBLEMS ? code : "internal"}`;
  if (status === "401" || status === "403") return "storage_key";
  if (status === "404") return "storage_bucket";
  if (status[0] === "3") return "storage_moved";
  return status === "429" || status[0] === "5" ? "storage_down" : "storage_refused";
}

export const problemOf = (status: number | null): string | null =>
  status === null ? "no_answer" : status >= 200 && status < 300 ? null : `http_${status}`;
