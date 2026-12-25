import { APP_RULE, appOf } from "../app-rules/apps";
import { APP_BLOCKED } from "../app-rules/check";
import type { Env } from "../env";
import { guessedTooOften, rememberPlace, TOO_MANY_TRIES, WAIT_MS } from "../lib/guesses";
import { isExampleToken, ownerSecret } from "../lib/http";
import { AUTH_TOKEN_OPENS_NOBODY, ensureIdentityReady, EXAMPLE_NO_LONGER_WORKS, hashToken, NO_PASSKEY, resolveIdentityFromToken, TOKENS_ARE_OFF } from "../lib/identity";
import { networkRefusal } from "../networks/check";
import { NETWORKS } from "../networks/sql";
import { tokensOff } from "../lib/token-setting";
import { label } from "../oidc/client";
import type { AuthorizeRequest } from "../oidc/flow";
import { authorizeErrorHint, authorizeErrorHtml, type Facts, loginHtml, loginWithoutTokenHtml, SIGN_IN_HEADERS, type SignInWay } from "./pages";
import { signInWays, SSO_WAY } from "./ways";
import { POLICY_UNREADABLE, readSignInPolicy, SSO_NOT_SET_UP } from "./policy";
import { keepApprovedApp } from "./register";
import { alertNewApp } from "../family/alerts";
import { passkeysAllowed } from "./sign-in-settings";
import { noteSign } from "../warnings/signs";

const HIDDEN_ADDRESS = "This app's address contains a user name, which can hide where it really leads. Nobody can judge such an address, so Brain Locker does not connect the app. Nothing was shared with it.";

/** The AI tool's request from the address's query, or the page that says what is wrong with it. */
export async function parseAuthorizeRequest(request: Request, env: Env): Promise<AuthorizeRequest | Response> {
  // Before the library, which refuses it too but cannot say why in plain words.
  const leadsTo = new URL(request.url).searchParams.get("redirect_uri") ?? "";
  if (URL.canParse(leadsTo) && !describeRedirect(leadsTo)) {
    return new Response(authorizeErrorHtml(HIDDEN_ADDRESS), { status: 400, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }
  let tool: AuthorizeRequest;
  try {
    // workers-oauth-provider mis-parses POST bodies; pass a URL-only GET clone
    // so parseAuthRequest reads the query params cleanly.
    const parseReq = request.method === "POST" ? new Request(request.url, { method: "GET" }) : request;
    tool = await (env as any).OAUTH_PROVIDER.parseAuthRequest(parseReq);
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    console.error("OAuth authorize parse failed:", detail);
    return new Response(authorizeErrorHtml(authorizeErrorHint(detail), detail), {
      status: 400, headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
  const refusal = await whyNotApproved(request, env, tool);
  if (!refusal) return tool;
  return new Response(authorizeErrorHtml(refusal), { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/** Why nobody may approve this app from here: the owner does not allow the network (src/networks/) or blocked the app (src/app-rules/). */
export async function whyNotApproved(request: Request, env: Env, tool: AuthorizeRequest): Promise<string | null> {
  await ensureIdentityReady(env);
  const rule = APP_RULE + appOf(tool.redirectUri);
  const { results } = await env.DB.prepare(`SELECT name, value FROM sign_in_state WHERE name IN (?, ?)`).bind(rule, NETWORKS).all<{ name: string; value: string }>();
  const saved = new Map(results.map((row) => [row.name, row.value]));
  return networkRefusal(request, env, saved.get(NETWORKS)) ?? (saved.has(rule) && saved.get(rule) !== "read-only" ? APP_BLOCKED : null);
}

/** Marks a connection approved through OIDC, so that unlinking the person can find it. Listed without decrypting anything. */
const OIDC_GRANT = { via: "oidc" } as const;
/** The same for one approved through Google. */
const GOOGLE_GRANT = { via: "google" } as const;
const BY_LINK: readonly (string | undefined)[] = [OIDC_GRANT.via, GOOGLE_GRANT.via];
export const GRANT_PAGE = 100;

/** The same for one approved with a passkey, naming it. */
const passkeyGrant = (id: string) => ({ via: "passkey", passkey: id });

/** And for one approved with an emailed code. */
const EMAIL_GRANT = { via: "email" } as const;

/** And for one approved with AUTH_TOKEN, whose connections are all kept under "owner": the person it was. */
const ownerGrant = (approvedBy: string) => ({ approvedBy });

/** Which of a person's connected AI tools: those approved by signing in, those connected with their token, both, through a provider alone (single sign-on or Google, "oidc" for either), or with one passkey. */
export type ToolsOf = "signIn" | "oidc" | "sso" | "google" | "token" | "all" | { passkey: string };

export function isOf(which: ToolsOf, made: { via?: string; passkey?: string } | undefined): boolean {
  if (which === "all") return true;
  if (which === "oidc") return BY_LINK.includes(made?.via);
  if (which === "sso") return made?.via === OIDC_GRANT.via;
  if (which === "google") return made?.via === GOOGLE_GRANT.via;
  if (typeof which === "object") return made?.passkey === which.passkey;
  return (BY_LINK.includes(made?.via) || made?.via === "passkey" || made?.via === EMAIL_GRANT.via) === (which === "signIn");
}

/**
 * Disconnects AI tools of `userId`. For those approved by signing in this is housekeeping: what stops them is the
 * link, the passkey or the token they name (resolveIdentityByUserId). One connected with a token before that was recorded
 * has nothing else to stop it. With `upTo` (ms) only those approved by then: a later approval is a new decision.
 */
export async function revokeTools(env: Env, userId: string, which: ToolsOf, upTo = Infinity): Promise<{ toolsDisconnected: number; toolsFailed: boolean }> {
  const provider = (env as any).OAUTH_PROVIDER;
  const ids: string[] = [];
  let toolsDisconnected = 0;
  let toolsFailed = false;
  const failed = (e: unknown) => {
    console.error("Disconnecting an AI tool failed:", e);
    toolsFailed = true;
  };
  try {
    let cursor: string | undefined;
    do {
      const page = await provider.listUserGrants(userId, { limit: GRANT_PAGE, cursor });
      // createdAt is in whole seconds, so one from the same second as `upTo` counts as later.
      for (const grant of page.items) if (isOf(which, grant.metadata) && !((grant.createdAt + 1) * 1000 > upTo)) ids.push(grant.id);
      cursor = page.cursor;
    } while (cursor);
  } catch (e) { failed(e); }
  for (const id of ids) {
    try {
      await provider.revokeGrant(id, userId);
      toolsDisconnected++;
    } catch (e) { failed(e); }
  }
  return { toolsDisconnected, toolsFailed };
}

/**
 * Where a tool's address really leads, for a person deciding whether to trust it, or null for one that
 * hides it behind a user name. The URL parser gives an international host name in its ASCII form, so a
 * look-alike letter shows as `xn--`.
 */
export function describeRedirect(redirectUri: string): { leadsTo: string; full: string } | null {
  const url = URL.canParse(redirectUri) ? new URL(redirectUri) : null;
  if (!url || url.username || url.password) return null;
  const web = url.protocol === "https:" || url.protocol === "http:";
  return { leadsTo: web ? url.host : `An app on this device (${url.protocol.slice(0, -1)})`, full: url.href };
}

/** Which tool asks and where approving it leads, for every page that approves one. The tool chose this text: escape it. */
export async function toolFacts(env: Env, tool: AuthorizeRequest): Promise<Facts> {
  const client = await (env as any).OAUTH_PROVIDER.lookupClient(tool.clientId);
  const redirect = describeRedirect(tool.redirectUri);
  return [
    ["Sends you to", redirect?.leadsTo ?? "An unknown address"], ["Full address", redirect?.full ?? "unknown"],
    ["Calls itself", label(client?.clientName) ?? "nothing"],
  ];
}

/**
 * Grants the tool access as `userId` and returns where to send the browser. `linkedAt` is for an
 * approval through OIDC, or Google (`google`): when the link it came through was made, which ties the connection to it.
 * `passkeyId` does the same for one approved with a passkey, and never sets `linkedAt`: it is not single sign-on.
 * `emailAt` for one approved with an emailed code: when the address was confirmed (src/email-codes/).
 * `app` is for the owner's rules for AI apps (src/app-rules/).
 * `signedInAt` is for MAX_SIGN_IN_AGE_DAYS, and a refresh keeps it.
 */
export async function approveTool(env: Env, oauthReq: AuthorizeRequest, userId: string, linkedAt?: number, by: { approvedBy?: string; tokenHash?: string; passkeyId?: string; emailAt?: number; signedInAt?: number } = {}, google = false): Promise<string> {
  // BE-5: the client's own registered name, read once at sign-in so every later
  // request carries it on ctx.props at no extra cost (src/mcp/client-label.ts,
  // resolveClientLabel's source 1). Absent entirely, not stored as "", when the
  // client registered without one: an empty prop and a missing prop must not
  // read the same to a caller checking `"clientName" in props`.
  const client = await (env as any).OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
  const clientName = client?.clientName;
  await keepApprovedApp(env, oauthReq.clientId);
  const { redirectTo } = await (env as any).OAUTH_PROVIDER.completeAuthorization({
    request: oauthReq,
    userId,
    scope: oauthReq.scope,
    ...(linkedAt !== undefined && { metadata: google ? GOOGLE_GRANT : OIDC_GRANT }),
    ...(by.passkeyId && { metadata: passkeyGrant(by.passkeyId) }),
    ...(by.emailAt !== undefined && { metadata: EMAIL_GRANT }),
    ...(by.approvedBy && { metadata: ownerGrant(by.approvedBy) }),
    props: { userId, clientId: oauthReq.clientId, app: appOf(oauthReq.redirectUri), signedInAt: Date.now(), ...(clientName ? { clientName } : {}), ...(linkedAt !== undefined && { linkedAt }), ...by, ...((google || by.emailAt !== undefined) && { passkeyId: NO_PASSKEY }) },
  });
  await alertNewApp(env, userId);
  await noteSign(env, "new_access", by.approvedBy ?? userId);
  return redirectTo;
}

export async function handleOAuthAuthorize(request: Request, env: Env): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const answer = await authorize(request, env, await signInWays(request, env), query, await tokensOff(env));
  const res = new Response(answer.body, answer);
  for (const [name, value] of Object.entries(SIGN_IN_HEADERS)) res.headers.set(name, value);
  return res;
}

async function authorize(request: Request, env: Env, ways: SignInWay[], query: URLSearchParams, off: boolean): Promise<Response> {
  const oauthReq = await parseAuthorizeRequest(request, env);
  if (oauthReq instanceof Response) return oauthReq;
  // Whatever was sent is not looked at: the same answer for a good token and a bad one.
  if (off) {
    const sent = request.method === "POST";
    if (sent) await noteSign(env, "failed_sign_ins");
    return new Response(loginWithoutTokenHtml(sent ? TOKENS_ARE_OFF : undefined, ways, query, !(await passkeysAllowed(env))), { status: sent ? 401 : 200, headers: { "Content-Type": "text/html" } });
  }
  const tool = await toolFacts(env, oauthReq);
  if (request.method === "POST") {
    const form = await request.formData();
    const password = String(form.get("password") ?? "").trim();
    if (await guessedTooOften(request, env, password)) {
      return new Response(loginHtml(tool, TOO_MANY_TRIES, ways, query), { status: 429, headers: { "Content-Type": "text/html", "Retry-After": String(WAIT_MS / 1000) } });
    }
    // Taken before the token is looked up: a setup code that replaces it meanwhile writes a later moment down, which refuses this.
    const signedInAt = Date.now();
    const identity = await resolveIdentityFromToken(password, env);
    if (!identity) {
      if (password) await noteSign(env, "failed_sign_ins");
      const why = isExampleToken(password) ? EXAMPLE_NO_LONGER_WORKS : password && password === ownerSecret(env) ? AUTH_TOKEN_OPENS_NOBODY : "Invalid token";
      return new Response(loginHtml(tool, why, ways, query), {
        status: 401, headers: { "Content-Type": "text/html" },
      });
    }
    await rememberPlace(request, env, identity);
    const asOwner = password === ownerSecret(env);
    if (!asOwner) {
      // /mcp refuses such a connection anyway (refuseBySignInPolicy). This is where the person can act on it.
      const policy = await readSignInPolicy(env);
      if (!policy) return new Response(loginHtml(tool, POLICY_UNREADABLE, ways, query), { status: 503, headers: { "Content-Type": "text/html" } });
      if (policy.REQUIRE_SSO === "on") {
        const error = ways.includes(SSO_WAY) ? "This Brain Locker needs single sign-on. Use the button below." : SSO_NOT_SET_UP;
        return new Response(loginHtml(tool, error, ways, query), { status: 403, headers: { "Content-Type": "text/html" } });
      }
    }
    // "owner" is where the library keeps connections approved with AUTH_TOKEN; the person is in the props.
    return Response.redirect(await approveTool(env, oauthReq, asOwner ? "owner" : identity.userId, undefined, asOwner ? { approvedBy: identity.userId, signedInAt } : { tokenHash: await hashToken(password), signedInAt }), 302);
  }
  return new Response(loginHtml(tool, undefined, ways, query), { headers: { "Content-Type": "text/html" } });
}
