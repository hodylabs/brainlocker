/**
 * Where a stream goes, and each maker's format. What came back is told in our own words, a status and at most the maker's
 * error type: an answer's text can quote what we sent, and a failed fetch can name the address.
 */
import { TeamAdminError } from "../lib/team-admin";
import { requestLimits } from "../notify/request";
import { parseWebhookUrl, signWebhook } from "../notify/webhooks";
import { toBase64Url } from "../push/base64url";
import type { ActivityEvent } from "./events";

export const STREAM_KINDS = ["splunk", "sentinel", "elastic", "generic"] as const;
export type StreamKind = (typeof STREAM_KINDS)[number];

export type Target =
  | { kind: "splunk"; url: string; token: string }
  | { kind: "sentinel"; endpoint: string; tenant: string; app_id: string; secret: string; rule_id: string; stream: string }
  | { kind: "elastic"; url: string; api_key: string; index: string }
  | { kind: "generic"; url: string; signing_key: string };

/** `refused`: the other side does not take this key. `unreadable`: the saved target no longer opens. */
export interface Failure { code: "refused" | "no_answer" | "failed" | "unreadable"; status: number | null; type: string | null }

/** Outside requests for one delivery: Azure wants a fresh token first. */
export const fetchesFor = (kind: StreamKind): number => (kind === "sentinel" ? 2 : 1);

const MAX_ANSWER_BYTES = 256 * 1024;

/** Microsoft's own clouds: the endpoint's ending decides where the app signs in, so its secret goes nowhere else. */
const AZURE: Record<string, { login: string; audience: string }> = {
  com: { login: "login.microsoftonline.com", audience: "monitor.azure.com" },
  us: { login: "login.microsoftonline.us", audience: "monitor.azure.us" },
  cn: { login: "login.partner.microsoftonline.cn", audience: "monitor.azure.cn" },
};
const AZURE_HOST = /\.ingest\.monitor\.azure\.(com|us|cn)$/;

const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Goes into a header, so no space, line break or anything past ASCII. */
const HEADER_SAFE = /^[\x21-\x7e]{1,2000}$/;

/** Reads what the form sent. Throws a 400 that names the field and never repeats its value. */
export function parseTarget(kind: StreamKind, body: Record<string, unknown>): { target: Target; host: string } {
  const field = (name: string, shape: RegExp, hint: string): string => {
    const value = typeof body[name] === "string" ? (body[name] as string).trim() : "";
    if (!shape.test(value)) throw new TeamAdminError(400, `${name}: ${hint}`, `bad_${name}`);
    return value;
  };
  const address = (name: string): URL => {
    const url = parseWebhookUrl(field(name, /^.{1,2000}$/, "the address is missing or too long"));
    url.hash = "";
    return url;
  };
  switch (kind) {
    case "splunk": {
      const url = address("url");
      if (url.pathname === "/") url.pathname = "/services/collector/event";
      return { target: { kind, url: url.href, token: field("token", HEADER_SAFE, "copy the HEC token from Splunk") }, host: url.hostname };
    }
    case "sentinel": {
      const url = address("endpoint");
      if (!AZURE_HOST.test(url.hostname)) throw new TeamAdminError(400, "endpoint: it must be a logs ingestion endpoint, ending in ingest.monitor.azure.com", "bad_endpoint");
      return {
        target: {
          kind, endpoint: url.origin,
          tenant: field("tenant", GUID, "copy the Directory (tenant) ID"),
          app_id: field("app_id", GUID, "copy the Application (client) ID"),
          secret: field("secret", HEADER_SAFE, "copy the client secret's value"),
          rule_id: field("rule_id", /^dcr-[A-Za-z0-9]{1,64}$/, "copy the rule's immutable ID, which starts with dcr-"),
          stream: field("stream", /^[A-Za-z][A-Za-z0-9_-]{0,99}$/, "copy the stream name, such as Custom-BrainLocker_CL"),
        },
        host: url.hostname,
      };
    }
    case "elastic": {
      const url = address("url");
      const index = field("index", /^[a-z0-9][a-z0-9._-]{0,199}$/, "use lowercase letters, digits, dots, dashes and underscores");
      url.pathname = `${url.pathname.replace(/\/+$/, "")}/${index}/_bulk`;
      url.search = "?filter_path=errors,items.*.status,items.*.error.type";
      return { target: { kind, url: url.href, api_key: field("api_key", HEADER_SAFE, "copy the encoded API key"), index }, host: url.hostname };
    }
    case "generic": {
      const url = address("url");
      return { target: { kind, url: url.href, signing_key: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) }, host: url.hostname };
    }
  }
}

const lines = (rows: unknown[]) => rows.map(r => JSON.stringify(r)).join("\n") + "\n";
const failure = (code: Failure["code"], status: number | null, type: unknown = null): Failure =>
  ({ code, status, type: typeof type === "string" && /^[\w.]{1,60}$/.test(type) ? type : null });
const byStatus = (status: number, type?: unknown) => failure(status === 401 || status === 403 ? "refused" : "failed", status, type);

/** The answer as JSON, or null when it is something else, too long, or cut off. */
async function readJson(res: Response): Promise<any> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let body = "";
  let bytes = 0;
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      bytes += part.value.byteLength;
      if (bytes > MAX_ANSWER_BYTES) { await reader.cancel(); return null; }
      body += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch { return null; }
}

/** Sends one batch. null: all of it arrived. Anything less is a failure, and the whole batch goes again: every event has its own ID.
 * `mayGo` is asked right before each request. After a no nothing is sent, and the caller knows why. */
export async function sendEvents(target: Target, events: ActivityEvent[], mayGo: () => Promise<boolean> = async () => true): Promise<Failure | null> {
  const post = async (url: string, headers: Record<string, string>, body: string): Promise<Response | null> => {
    if (!await mayGo()) return null;
    try { return await fetch(url, { method: "POST", headers, body, ...requestLimits() }); } catch { return null; }
  };
  const noAnswer = failure("no_answer", null);

  switch (target.kind) {
    case "splunk": {
      const res = await post(target.url, { Authorization: `Splunk ${target.token}`, "Content-Type": "application/json" },
        lines(events.map(e => ({ time: Date.parse(e.at) / 1000, source: "brainlocker", sourcetype: "_json", event: e }))));
      if (!res) return noAnswer;
      const code = (await readJson(res))?.code;
      if (res.status === 200 && code === 0) return null;
      // 21 and 22: an invalid or disabled token, which newer versions answer with a 400.
      return code === 21 || code === 22 ? failure("refused", res.status) : byStatus(res.status);
    }
    case "sentinel": {
      const cloud = AZURE[AZURE_HOST.exec(new URL(target.endpoint).hostname)![1]];
      const signIn = await post(`https://${cloud.login}/${target.tenant}/oauth2/v2.0/token`, { "Content-Type": "application/x-www-form-urlencoded" },
        new URLSearchParams({ client_id: target.app_id, client_secret: target.secret, scope: `https://${cloud.audience}//.default`, grant_type: "client_credentials" }).toString());
      if (!signIn) return noAnswer;
      const answer = await readJson(signIn);
      const token = answer?.access_token;
      if (signIn.status !== 200 || typeof token !== "string" || !/^[\x21-\x7e]+$/.test(token)) {
        return signIn.status === 400 ? failure("refused", 400, answer?.error) : byStatus(signIn.status, answer?.error);
      }
      const res = await post(`${target.endpoint}/dataCollectionRules/${target.rule_id}/streams/${target.stream}?api-version=2023-01-01`,
        { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        // A Log Analytics table cannot have a column named `id`, and needs TimeGenerated.
        JSON.stringify(events.map(({ id, ...e }) => ({ TimeGenerated: e.at, EventId: id, ...e }))));
      if (!res) return noAnswer;
      await res.body?.cancel().catch(() => {});
      return res.status === 204 ? null : byStatus(res.status);
    }
    case "elastic": {
      const res = await post(target.url, { Authorization: `ApiKey ${target.api_key}`, "Content-Type": "application/x-ndjson" },
        // `create`, the one action a data stream takes. `detail` as text: its fields differ from event to event, and the
        // first one Elasticsearch sees would fix a type the next is refused for.
        lines(events.flatMap(e => [{ create: { _id: e.id } }, { "@timestamp": e.at, ...e, detail: JSON.stringify(e.detail) }])));
      if (!res) return noAnswer;
      const answer = await readJson(res);
      if (res.status !== 200) return byStatus(res.status);
      if (answer?.errors === false) return null;
      const items: { status?: number; error?: { type?: string } }[] | null = Array.isArray(answer?.items) ? answer.items.map((i: any) => i?.create ?? {}) : null;
      if (items?.length !== events.length) return failure("failed", 200);
      // 409: an earlier try already brought this one.
      const bad = items.find(i => !(Number(i.status) >= 200 && Number(i.status) < 300) && i.status !== 409);
      return bad ? byStatus(Number(bad.status) || 200, bad.error?.type) : null;
    }
    case "generic": {
      const body = lines(events);
      const timestamp = String(Math.floor(Date.now() / 1000));
      const res = await post(target.url, {
        "Content-Type": "application/x-ndjson", "X-SB-Timestamp": timestamp, "X-SB-Signature": await signWebhook(target.signing_key, timestamp, body),
      }, body);
      if (!res) return noAnswer;
      await res.body?.cancel().catch(() => {});
      return res.ok ? null : byStatus(res.status);
    }
  }
}
