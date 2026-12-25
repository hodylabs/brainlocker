/**
 * A bucket that speaks as much of the S3 API as a backup needs: PUT, and nothing else. It works the signature out itself,
 * from AWS's description and with node's crypto, so it agrees with src/backup/storage.ts only when both are right.
 */
import { createHash, createHmac } from "node:crypto";

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const mac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** null when the request is signed right, else what S3 would call it. */
export function wrongSignature(request: { method: string; url: string; headers: Record<string, string>; body?: Uint8Array }, keys: { keyId: string; secret: string }): string | null {
  const at = request.url.indexOf("/", 8);
  const host = request.url.slice(8, at);
  // As sent, never through new URL(), which would tidy it.
  const [path, query = ""] = request.url.slice(at).split("?");
  const headers = Object.fromEntries(Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const [, credential, names, signature] = /^AWS4-HMAC-SHA256 Credential=([^,]+), ?SignedHeaders=([^,]+), ?Signature=([0-9a-f]{64})$/.exec(headers.authorization ?? "") ?? [];
  if (!credential) return "MissingSecurityHeader";
  const [keyId, day, region, service, end] = credential.split("/");
  if (keyId !== keys.keyId) return "InvalidAccessKeyId";
  const time = headers["x-amz-date"];
  if (service !== "s3" || end !== "aws4_request" || !time?.startsWith(day)) return "AuthorizationHeaderMalformed";
  const signedNames = names.split(";");
  if (!["host", ...Object.keys(headers).filter(h => h.startsWith("x-amz-") || h === "content-type")].every(h => signedNames.includes(h))) return "AccessDenied";
  if (headers["x-amz-content-sha256"] !== sha(request.body ?? "")) return "XAmzContentSHA256Mismatch";
  const canonical = [request.method, path, query && query.split("&").map(p => (p.includes("=") ? p : `${p}=`)).sort().join("&"),
    ...signedNames.map(h => `${h}:${h === "host" ? host : headers[h]}`), "", names, headers["x-amz-content-sha256"]].join("\n");
  const key = mac(mac(mac(mac(`AWS4${keys.secret}`, day), region), "s3"), "aws4_request");
  return mac(key, ["AWS4-HMAC-SHA256", time, `${day}/${region}/s3/aws4_request`, sha(canonical)].join("\n")).toString("hex") === signature ? null : "SignatureDoesNotMatch";
}

export class FakeBucket {
  files = new Map<string, Uint8Array>();
  /** Every request, refused ones too. */
  asked: { method: string; url: string; status: number }[] = [];
  /** Answers in place of the bucket, once or for as long as it is set. */
  answer: ((name: string) => Response | Promise<Response> | undefined) | null = null;
  /** Runs after a file is stored and before the answer goes back. */
  stored: ((name: string) => void | Promise<void>) | null = null;
  constructor(public host: string, public bucket: string, public keys: { keyId: string; secret: string }) {}

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    const done = (response: Response) => { this.asked.push({ method, url, status: response.status }); return response; };
    const start = `https://${this.host}/${this.bucket}/`;
    if (!url.startsWith(start)) return done(new Response("<Code>NoSuchBucket</Code>", { status: 404 }));
    const name = decodeURIComponent(url.slice(start.length));
    const other = await this.answer?.(name);
    if (other) return done(other);
    const body = init.body as Uint8Array;
    const headers = init.headers as Record<string, string>;
    const wrong = wrongSignature({ method, url, headers, body }, this.keys);
    if (wrong) return done(new Response(`<Code>${wrong}</Code>`, { status: 403 }));
    if (Math.abs(Date.parse(headers["x-amz-date"].replace(/^(....)(..)(..T..)(..)(..Z)$/, "$1-$2-$3:$4:$5")) - Date.now()) > 15 * 60_000) return done(new Response("<Code>RequestTimeTooSkewed</Code>", { status: 403 }));
    // A key that may only write.
    if (method !== "PUT" || init.redirect !== "manual" || !init.signal) return done(new Response("<Code>AccessDenied</Code>", { status: 403 }));
    this.files.set(name, new Uint8Array(body));
    await this.stored?.(name);
    return done(new Response(null, { status: 200 }));
  };

  text = (name: string) => new TextDecoder().decode(this.files.get(name));
  json = (name: string) => JSON.parse(this.text(name));
  sha256 = (name: string) => sha(this.files.get(name)!);
  all = () => [...this.files.keys()].map(this.text).join("\n");
}
