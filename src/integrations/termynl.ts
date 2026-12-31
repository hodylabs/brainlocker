/**
 * Brain Locker: termynl provider (termynl.com, or a termynl somebody hosts themselves).
 *
 * Mirrors the docs and projects the connecting person can read. termynl is asked over MCP and signed in to with
 * OAuth, for reading only. Each sync asks for the complete list (`full`), so there is no saved place in a change
 * feed, and what the person can no longer read is gone from the list like a deleted doc.
 *
 * What is saved as the connection's secret is the JSON of a Grant. termynl's refresh token works once, and one that is
 * used twice ends the whole connection: renewAppSecret lets one run at a time spend it.
 */

import type { Env } from "../env";
import { hostProblem } from "../notify/request";
import { renewAppSecret } from "../settings/secrets";
import { SIGN_IN_ENDED } from "./app-secret";
import type { IntegrationProvider, SignInStart } from "./framework";
import { runPageSync, type NotionPageMeta } from "./notion";

/** One termynl: where one signs in, and where it is read. `site` is the address of one that somebody hosts themselves. */
interface Place { issuer: string; resource: string; site?: string }
const CLOUD: Place = { issuer: "https://api.termynl.com", resource: "https://mcp.termynl.com/mcp" };
/** Asked for by name: without it termynl grants writing too, and that ends after 90 days instead of a year. */
const SCOPE = "termynl:read";
const TIMEOUT_MS = 15_000;
const MAX_ANSWER_BYTES = 10_000_000;
const AGENT = "Brain-Locker/1.0 (+https://brainlocker.dev)";
const LIST_PAGE_SIZE = 500; // termynl's most
// Of the 50 outside requests a free-plan run has: these, one refresh, and one per synced item (5).
// shortcut: of more than 10,000 docs and projects the first are synced and nothing is removed here for being absent; keep the feed's cursor when somebody has that many.
const MAX_LISTING_REQUESTS = 20;
/** An access token lasts an hour. One that ends sooner than this is replaced before a sync. */
const FRESH_MS = 5 * 60_000;

interface Grant extends Place { client: string; refresh: string; access: string; until: number }

const BUSY = "termynl is busy or cannot be reached. The next sync tries again.";

/** `redirect: "manual"`: a redirect would take the token along to wherever it points. */
async function post(url: string, body: BodyInit, headers: Record<string, string> = {}): Promise<Response> {
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: { Accept: "application/json", "User-Agent": AGENT, ...headers },
    body,
  }).catch(() => { throw new Error(BUSY); });
  if (res.status === 429 || res.status >= 500) throw new Error(BUSY);
  return res;
}

/** An answer's text. Anybody's server can be asked, so it is read only up to a size that fits in memory. */
async function bodyOf(res: Response): Promise<string> {
  const reader = res.body?.getReader(), decoder = new TextDecoder();
  let said = "", size = 0;
  for (let part = await reader?.read(); part && !part.done; part = await reader!.read()) {
    size += part.value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader!.cancel().catch(() => {});
      throw new Error("termynl sent more than Brain Locker can read at once");
    }
    said += decoder.decode(part.value, { stream: true });
  }
  return said + decoder.decode();
}

/** An answer that should be JSON, or null. */
const jsonOf = async (res: Response) => { try { return JSON.parse(await bodyOf(res)) as Record<string, unknown> | null; } catch { return null; } };

const jsonBody = { "Content-Type": "application/json" };

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 2048;

// ─── Which termynl ────────────────────────────────────────────────────────────

/** The termynl at an address somebody typed. One's own says itself where to sign in (RFC 9728). Nothing secret is sent for this. */
async function placeOf(address: unknown): Promise<Place> {
  const typed = typeof address === "string" ? address.trim() : "";
  if (!typed) return CLOUD;
  let url: URL;
  try { url = new URL(typed.includes("://") ? typed : `https://${typed}`); } catch { throw new Error("That is not a web address"); }
  if (/^(.+\.)?termynl\.com$/.test(url.hostname)) return CLOUD;
  if (url.protocol !== "https:") throw new Error("The address of your termynl must start with https://");
  if (url.username || url.password) throw new Error("The address cannot contain a user name or password");
  const problem = hostProblem(url);
  if (problem) throw new Error(`The address of your termynl ${problem}`);

  const none = () => new Error(`No termynl was found at ${url.host}. Enter the address you open it at. It has to be reachable from the internet.`);
  const res = await fetch(`${url.origin}/.well-known/oauth-protected-resource/mcp`, {
    redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: "application/json", "User-Agent": AGENT },
  }).catch(() => { throw none(); });
  const said = res.status === 200 ? await jsonOf(res) : null;
  const issuer = Array.isArray(said?.authorization_servers) ? said.authorization_servers[0] : null;
  if (said?.resource_name !== "termynl" || !text(said.resource) || !text(issuer)) throw none();
  // The same server can have several names. Only the one it was set up with works, and is asked itself.
  if (said.resource !== `${url.origin}/mcp`) throw new Error(`This termynl goes by another address: ${said.resource.replace(/\/mcp$/, "").slice(0, 100)}. Enter that one.`);
  // The sign-in is at the same address, or at api. for one at mcp. (termynl's own two names). Otherwise any address could
  // send somebody to sign in at another termynl. Not "the same domain": two hosts under co.uk or github.io are strangers.
  const at = URL.canParse(issuer) ? new URL(issuer) : null;
  if (at?.protocol !== "https:" || at.origin !== issuer || hostProblem(at) || (at.host !== url.host && at.host !== url.host.replace(/^mcp\./, "api."))) throw none();
  return { issuer, resource: said.resource, site: url.origin };
}

// ─── Signing in ───────────────────────────────────────────────────────────────

/** Ends the access at termynl. Never throws: whatever called it goes on without. */
async function endGrant(secret: string): Promise<void> {
  try {
    const { client, refresh, issuer } = JSON.parse(secret) as Grant;
    await post(`${issuer}/oauth/revoke`, new URLSearchParams({ token: refresh, client_id: client }));
  } catch {
    // The secret is not in this error, and must not get into the log with it. Unused, the access ends after 30 days.
    console.error("The access at termynl was not ended there");
  }
}

async function tokens(at: Place, client: string, params: Record<string, string>): Promise<Grant> {
  const asked = Date.now();
  const res = await post(`${at.issuer}/oauth/token`, new URLSearchParams({ client_id: client, resource: at.resource, ...params }));
  const answer = await jsonOf(res);
  if (res.status === 400 && answer?.error === "invalid_grant") throw new Error(SIGN_IN_ENDED);
  if (res.status !== 200 || !text(answer?.access_token) || !text(answer.refresh_token) || typeof answer.expires_in !== "number") {
    throw new Error(`termynl did not accept the sign-in (${res.status})`);
  }
  const grant: Grant = { ...at, client, refresh: answer.refresh_token, access: answer.access_token, until: asked + answer.expires_in * 1000 };
  // More than reading was never asked for, and is not kept.
  if (answer.scope !== SCOPE) {
    await endGrant(JSON.stringify(grant));
    throw new Error(/admin/.test(String(answer.scope))
      ? 'Brain Locker only needs to read. Press Connect again, and untick "Allow admin actions" in termynl.'
      : "termynl gave another permission than reading. Connect again.");
  }
  return grant;
}

const random = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const redirectOf = (origin: string) => `${origin}/?connect=termynl`;

/** Registers this Brain Locker, whose address no other one has, and says where to send the browser. `keep` stays in it until it comes back. */
async function start(origin: string, address?: unknown): Promise<SignInStart> {
  const { issuer, resource, site } = await placeOf(address);
  const res = await post(`${issuer}/oauth/register`, JSON.stringify({
    client_name: "Brain Locker", redirect_uris: [redirectOf(origin)], token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  }), jsonBody);
  const client = (await jsonOf(res))?.client_id;
  if (res.status !== 201 || !text(client)) throw new Error(`termynl did not accept this address (${res.status})`);
  const state = random(), verifier = random();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const url = new URL(`${issuer}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code", client_id: client, redirect_uri: redirectOf(origin), scope: SCOPE, resource, state,
    code_challenge: btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""),
    code_challenge_method: "S256",
  }).toString();
  return { url: url.href, state, keep: { client, verifier, ...(site && { site }) } };
}

async function finish(input: string, origin: string): Promise<string> {
  let sent: Record<string, unknown> | null = null;
  try { sent = JSON.parse(input); } catch { /* said below */ }
  const { code, iss, client, verifier, site } = sent ?? {};
  if (!text(code) || !text(client) || !text(verifier)) throw new Error("Press Connect to sign in to termynl");
  // Asked again, not taken from the browser. RFC 9207: the answer has to be that termynl's own.
  const at = await placeOf(site);
  if (iss !== at.issuer) throw new Error("This answer did not come from termynl");
  return JSON.stringify(await tokens(at, client, { grant_type: "authorization_code", code, redirect_uri: redirectOf(origin), code_verifier: verifier }));
}

const isFresh = (grant: Grant) => grant.until - Date.now() > FRESH_MS;

/** What one sync reads with. */
type Access = Pick<Grant, "access" | "resource">;
async function accessOf(env: Env, secretId: string, secret: string): Promise<Access> {
  const saved = JSON.parse(secret) as Grant;
  if (isFresh(saved)) return saved;
  const renewed = await renewAppSecret(env, "termynl", secretId, async (current) => {
    const grant = JSON.parse(current) as Grant;
    // Another run was first.
    const { issuer, resource, site } = grant;
    return isFresh(grant) ? current : JSON.stringify(await tokens({ issuer, resource, ...(site && { site }) }, grant.client, { grant_type: "refresh_token", refresh_token: grant.refresh }));
  });
  return JSON.parse(renewed) as Grant;
}

// ─── Reading ──────────────────────────────────────────────────────────────────

/** What a tool answers, never an empty answer for a failed one. */
async function callTool({ access, resource }: Access, name: string, args: object): Promise<any> {
  const res = await post(resource, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    { ...jsonBody, Accept: "application/json, text/event-stream", Authorization: `Bearer ${access}`, "MCP-Protocol-Version": "2025-11-25" });
  if (res.status === 401) throw new Error(SIGN_IN_ENDED);
  if (res.status !== 200) throw new Error(`termynl error (${res.status})`);
  // MCP lets a server answer with a stream too. The answer is its last event.
  const sent = await bodyOf(res);
  const body = res.headers.get("Content-Type")?.startsWith("text/event-stream") ? sent.split("\n").filter((l) => l.startsWith("data:")).pop()?.slice(5) : sent;
  let answer: any = null;
  try { answer = JSON.parse(body ?? ""); } catch { /* said below */ }
  const said = answer?.result?.content?.[0]?.text;
  if (answer?.error || typeof said !== "string") throw new Error("termynl did not answer as expected");
  if (answer.result.isError) throw new Error(`termynl: ${said.replace(/^error: /, "").slice(0, 200)}`);
  try { return JSON.parse(said); } catch { throw new Error("termynl did not answer as expected"); }
}

async function accountOf(secret: string): Promise<string> {
  const grant = JSON.parse(secret) as Grant;
  const me = await callTool(grant, "get_me", {});
  const who = text(me?.email) ? me.email : me?.account;
  if (!text(who)) throw new Error("termynl did not say whose account this is. Try again later.");
  // Somebody can have several workspaces with one address.
  // shortcut: a workspace that was renamed counts as another one, so connecting again asks to disconnect first; use its id when get_me has one.
  const whose = text(me.workspace?.name) ? `${me.workspace.name} (${who})` : who;
  return grant.site ? `${whose}, ${new URL(grant.site).host}` : whose;
}

const PROJECTS_OFF = /projects are turned off/;

export async function termynlList(access: Access, kinds?: string[]): Promise<{ pages: NotionPageMeta[]; complete: boolean }> {
  const pages = new Map<string, NotionPageMeta>();
  let cursor: string | undefined;
  for (let i = 0; i < MAX_LISTING_REQUESTS; i++) {
    let answer: any;
    try {
      answer = await callTool(access, "list_changes", { full: true, limit: LIST_PAGE_SIZE, ...(kinds && { kinds }), ...(cursor && { cursor }) });
    } catch (e) {
      // A workspace that does not use projects still has docs. With docs off it stays an error, and every copy stays.
      if (!kinds && i === 0 && PROJECTS_OFF.test((e as Error).message)) return termynlList(access, ["doc"]);
      throw e;
    }
    const { changes, done } = answer ?? {};
    // Never read as an empty list: that would remove every copy.
    if (!Array.isArray(changes) || typeof done !== "boolean" || !text(answer.cursor)) throw new Error("termynl did not answer with a list");
    for (const c of changes) {
      if (!text(c?.id) || !text(c.version) || !["live", "archived", "deleted"].includes(c.state)) throw new Error("termynl did not answer with a list");
      // An item can come twice: the later one counts.
      pages.set(c.id, { id: c.id, lastEdited: c.version, title: text(c.title) ? c.title : "Untitled", url: text(c.url) ? c.url : "", archived: c.state !== "live" });
    }
    if (done) return { pages: [...pages.values()], complete: true };
    cursor = answer.cursor;
  }
  return { pages: [...pages.values()], complete: false };
}

export async function termynlText(access: Access, id: string): Promise<string> {
  const read = (format: string) => callTool(access, "get_item", { item: id, format });
  // An old body can hold something termynl cannot write as Markdown.
  const item = await read("markdown").catch((e: Error) => { if (/shown as Markdown/.test(e.message)) return read("text"); throw e; });
  const body = item?.body ?? item?.description;
  // Not an empty doc (""): saving that would wipe the copy.
  if (item?.id !== id || typeof body !== "string") throw new Error("termynl sent no text for this item");
  return body;
}

export const termynlProvider: IntegrationProvider = {
  id: "termynl",
  name: "termynl",
  category: "knowledge",
  connectHint:
    "Sign in to termynl and allow reading. Every doc and project you can read there is copied, also those of other people, and whoever can open the locker you choose can read the copies.",
  signIn: { start, finish, end: endGrant, selfHosted: true, siteOf: (secret) => (JSON.parse(secret) as Grant).site },
  validateToken: accountOf,
  sync: (env, store) => runPageSync(env, store, {
    id: "termynl", name: "termynl", list: termynlList, text: termynlText,
    open: (secret, record) => accessOf(env as Env, record.credentials.secretId!, secret),
  }),
};
