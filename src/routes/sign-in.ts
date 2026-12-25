import { authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import { FULL_VERSION, type Env } from "../env";
import { adminAuditEvent } from "../lib/admin-audit";
import { isAuthorized, json, ownerSecret } from "../lib/http";
import { codePerson, codesOffered } from "../email-codes/codes";
import { ensureIdentityReady, hashToken, OWNER_ONLY, ownerByPassword, requireAdmin, requireIdentity, requireOwner } from "../lib/identity";
import { keepsAWayIn, noNewRule, signInMethods } from "../lib/sign-in-methods";
import { createSession, endSession, isFromDashboard, sessionHash } from "../lib/session";
import { ownerProtected, refuseIfAdmin, signInBySql, TeamAdminError } from "../lib/team-admin";
import { isOwnerNow, OWNER_ID_SQL } from "../lib/tenancy";
import { methodOff, tokensOff } from "../lib/token-setting";
import { disconnectTokenTools, holds, ownerSurelyKeeps, tokenSignInStatus, unlinkOwner, whyKept, type Change } from "../lib/token-sign-in";
import { approveTool, parseAuthorizeRequest, toolFacts, whyNotApproved } from "../oauth/authorize";
import { disconnectApp, listConnectedApps, signedInPerson } from "../oauth/connected-apps";
import { inviteWords } from "../oauth/invite-words";
import { authorizeErrorHint, authorizeErrorHtml, confirmHtml, inviteChoiceHtml, SIGN_IN_HEADERS, signInErrorHtml, TOOL_ASKS } from "../oauth/pages";
import { GOOGLE_WAY, SSO_WAY } from "../oauth/ways";
import { passkeysAllowed, readSignInSetting } from "../oauth/sign-in-settings";
import { exchangeCode, GOOGLE_LINK, linkIssuer, OidcError, oidcSetUp, readOidcConfig, ssoIssuerNow, type OidcConfig } from "../oidc/client";
import { readGoogleConfig } from "../oidc/google";
import {
  claimConfirm, createInvite, finishUnlink, linkedPerson, linkSignIn, openAttempt, openConfirm, personToLink, RequestTooLargeError, startSignIn,
  unlinkOne, unlinkSignIn, useAttempt, whyNotGoogle, type AuthorizeRequest, type Purpose,
} from "../oidc/flow";
import { can } from "../lib/permissions";
import { besideSsoSql } from "../lib/sso-rules";
import { domainsOf, ssoRules, writeSsoRule } from "../lib/sso-rule-settings";
import { tellSignInAdded } from "../email-codes/notice";
import { wantsItalian } from "../email-codes/words";
import { inviteByEmail } from "../people/manager";
import { emailInvite, inviteEmail } from "../passkeys/invite-email";
import { keepOwnSignIn } from "./own-sign-in";
import { maySwitchSignIn } from "./settings";
import { NOT_ALLOWED, passkeyPerson, passkeysOffered, whyNoPasskeys } from "../passkeys/store";
import { noteSign } from "../warnings/signs";

const REFUSED = "This sign-in expired, was already used, or was started in another browser. Go back and start again. If you were already on the next step, go back to it.";
const NO_ACCOUNT = "No account here is linked to this sign-in. Ask an admin for an invite.";
const BAD_INVITE = "This invite is not valid any more. Ask an admin for a new one, or the owner if you are an admin yourself.";
const NOT_LINKED = "This sign-in could not be linked. Ask an admin for a new invite, or the owner if you are an admin yourself.";
const SSO_OFF = "Signing in with single sign-on is off here. Sign in another way. If you were invited, ask for a new invite.";
const GOOGLE_OFF = "Signing in with Google is off here. Sign in another way, or ask the owner.";
const SIGN_IN_FIRST = "A token cannot add a sign-in. Sign in with a passkey first, or ask an admin for a sign-in invite.";
const GOOGLE_REFUSED = {
  beside_sso: { code: "not_beside_sso", message: "You have single sign-on, and Google is not allowed beside it here. Sign in with single sign-on." },
  domain: { code: "google_domain", message: "This Google account is not from an organization that may sign in here. Use your work account, or ask the owner." },
};
const TOO_LARGE = "This tool's request is too large for this way to sign in. Go back and connect it another way.";
const PROVIDER_DOWN = "The sign-in service is not answering. Try again in a few minutes, or sign in another way.";
const PROVIDER_REFUSED = "The sign-in could not be completed. Try again, or sign in another way.";

type Cookies = (string | undefined)[];

/** Once no token signs in, the desktop app cannot read /health, and it must know the running version before it replaces it. */
const tokenAnswer = async (env: Env) => ((await tokensOff(env)) ? { tokens: false, version: FULL_VERSION } : { tokens: true });

function respond(body: string | null, status: number, headers: Record<string, string>, cookies: Cookies = []): Response {
  const all = new Headers({ ...SIGN_IN_HEADERS, ...headers });
  for (const cookie of cookies) if (cookie) all.append("Set-Cookie", cookie);
  return new Response(body, { status, headers: all });
}
export const page = (html: string, status: number, cookies?: Cookies) => respond(html, status, { "Content-Type": "text/html; charset=utf-8" }, cookies);
export const errorPage = (message: string, status: number, cookies?: Cookies) => page(signInErrorHtml(message), status, cookies);
export const redirect = (url: string, cookies?: Cookies) => respond(null, 302, { Location: url }, cookies);

export function jsonReply(data: unknown, status = 200, cookies: Cookies = []): Response {
  const res = json(data, status);
  for (const [name, value] of Object.entries(SIGN_IN_HEADERS)) res.headers.set(name, value);
  for (const cookie of cookies) if (cookie) res.headers.append("Set-Cookie", cookie);
  return res;
}

/** What to tell the person when the provider failed. An OidcError's message is ours, and holds no secret. */
function providerFailure(e: unknown): { message: string; status: number; code: string } {
  if (!(e instanceof OidcError)) throw e;
  console.error(`OIDC sign-in failed (${e.code}): ${e.message}`);
  return e.code === "provider_unavailable" ? { message: PROVIDER_DOWN, status: 503, code: "provider_unavailable" } : { message: PROVIDER_REFUSED, status: 400, code: "provider_refused" };
}

export async function handleSignInRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const route = `${request.method} ${url.pathname}`;
  // Every request passes here first: only these paths pay for reading the settings.
  if (!url.pathname.startsWith("/sign-in/") && !url.pathname.startsWith("/team/members/")) return null;
  // Signing out needs no OIDC settings, so it runs before their gate: a session still ends while they are incomplete.
  if (url.pathname === "/sign-in/out" && request.method === "POST") {
    if (!isFromDashboard(request)) return jsonReply({ ok: false, error: "This request did not come from your dashboard" }, 403);
    const { cookie, userId } = await endSession(request, env);
    // After the session is gone, so nothing here can keep it. One answer for every outcome.
    if (userId) await forgetDevice(request, env, userId).catch((e) => console.error("Signing out: the device was not forgotten (non-fatal):", e));
    return jsonReply({ ok: true }, 200, [cookie]);
  }
  // None of these needs OIDC: there are passkeys too.
  switch (route) {
    case "POST /team/members/invite":
    case "POST /team/members/unlink": return administer(request, url, env, ctx);
    case "GET /sign-in/apps":
      return forPerson(request, env, async (userId) => ({ ok: true, ...(await listConnectedApps(env, userId, url.searchParams.get("after") ?? "")) }));
    case "POST /sign-in/apps/disconnect":
      return forPerson(request, env, async (userId) => {
        const body = await request.json<{ id?: unknown } | null>().catch(() => null);
        const done = await disconnectApp(env, userId, body?.id);
        if (!done) throw new TeamAdminError(404, "No connected app found with that ID");
        adminAuditEvent(env, ctx, { actorId: userId, targetUserId: userId, event: "app_disconnected", payload: { name: done.name ?? "" } });
        return { ok: true, ...(done.mayReturn && { mayReturn: true }) };
      });
    // How each way stands and whether this person may switch it, for Settings > Sign-in.
    case "GET /sign-in/methods": {
      const auth = await requireAdmin(request, env);
      if (auth instanceof Response) return auth;
      const may = await maySwitchSignIn(request, env, auth);
      // Asked before the domains are saved, by whoever may save them: it names people.
      const wanted = may && url.searchParams.get("google_domains");
      try {
        return jsonReply({ ok: true, ...(await signInMethods(request, env, wanted ? domainsOf(wanted.split(",")) : "")), rules: await ssoRules(env), may });
      } catch (e) {
        if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, code: e.code }, e.status);
        throw e;
      }
    }
    case "PATCH /sign-in/rules": {
      const auth = await requireIdentity(request, env);
      if (auth instanceof Response) return auth;
      if (!(await maySwitchSignIn(request, env, auth))) return new Response("Not found", { status: 404 });
      try {
        const { logged } = await writeSsoRule(env, auth.userId, (await request.json<Record<string, unknown> | null>().catch(() => null)) ?? {});
        return jsonReply({ ok: true, rules: await ssoRules(env), ...(!logged && { logged }) });
      } catch (e) {
        if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, code: e.code }, e.status);
        throw e;
      }
    }
    case "GET /sign-in/token-status": {
      const auth = await requireOwner(request, env);
      return auth instanceof Response ? auth : jsonReply({ ok: true, ...(await tokenSignInStatus(request, env, auth.userId)) });
    }
    case "POST /sign-in/disconnect-token-tools": {
      const auth = await requireOwner(request, env);
      if (auth instanceof Response) return auth;
      const done = await disconnectTokenTools(env, auth.userId);
      return jsonReply({ ok: true, ...done });
    }
    case "GET /sign-in/google/start": return withGoogle(env, (google) => start(request, url, env, google), () => errorPage(GOOGLE_OFF, 404));
    case "GET /sign-in/google/callback": return withGoogle(env, (google) => callback(request, url, env, google), () => errorPage(GOOGLE_OFF, 404));
    case "POST /sign-in/remove-one": return removeOne(request, env, ctx);
    case "POST /sign-in/google/link": return withGoogle(env, (google) => linkToOwn(request, env, google), () => jsonReply({ ok: false, error: GOOGLE_OFF, code: "google_off" }, 404));
  }
  // This can be the first request a new install gets, and only making its owner writes down that it starts without tokens.
  if (route === "GET /sign-in/options") await ensureIdentityReady(env);
  const config = await readOidcConfig(env);
  // Read only by what offers it, so that nobody else pays for the question.
  const beside = async () => ({
    ...((await passkeysOffered(env, request)) && { passkeys: true }), ...((await readGoogleConfig(env)) && { google: true }), ...((await codesOffered(env)) && { emailCodes: true }),
  });
  // Off means these paths do not exist, so the dashboard reads a 404 from /sign-in/options as off. Two serve passkeys, Google and codes too.
  if (!config) {
    switch (route) {
      case "GET /sign-in/options": {
        const [answer, more] = [await tokenAnswer(env), await beside()];
        // Without tokens the screen has to hear that nothing is set up yet, so that it can say so.
        if (Object.keys(more).length || answer.tokens) return Object.keys(more).length ? jsonReply({ ...answer, ...more }) : null;
        // Or that what is there is refused, because only single sign-on may be used and there is none.
        return jsonReply({ ...answer, ...(!(await passkeysAllowed(env)) && { requireSso: true }) });
      }
      case "POST /sign-in/confirm": return (await passkeysOffered(env, request)) || (await readGoogleConfig(env)) || (await codesOffered(env)) ? confirm(request, env, ctx) : null;
      // Set up but switched off: an invite or a sign-in from before leads to these.
      case "GET /sign-in/start":
      case "GET /sign-in/callback": return (await methodOff(env, "oidc")) && (await oidcSetUp(env)) ? errorPage(SSO_OFF, 404) : null;
      default: return null;
    }
  }
  switch (route) {
    case "GET /sign-in/options": {
      // Only how the dashboard arranges its sign-in screen, so one that cannot be told is left out.
      const required = await readSignInSetting(env, "REQUIRE_SSO");
      return jsonReply({
        ...(await tokenAnswer(env)), oidc: true, ...(await beside()), ...("value" in required && required.value === "on" && { requireSso: true }),
      });
    }
    case "GET /sign-in/start": return start(request, url, env, config);
    case "GET /sign-in/callback": return callback(request, url, env, config);
    case "POST /sign-in/confirm": return confirm(request, env, ctx);
    case "POST /sign-in/link": return linkToOwn(request, env, config);
    default: return null;
  }
}

async function withGoogle(env: Env, on: (google: OidcConfig) => Promise<Response>, off: () => Response): Promise<Response> {
  const google = await readGoogleConfig(env);
  return google ? on(google) : off();
}

/** For the signed-in person's own connected AI apps: `answer` runs as them, or it says why not. */
async function forPerson(request: Request, env: Env, answer: (userId: string) => Promise<object>): Promise<Response> {
  try {
    return jsonReply(await answer((await signedInPerson(request, env)).userId));
  } catch (e) {
    if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, ...(e.code && { code: e.code }) }, e.status);
    throw e;
  }
}

/** The browser that signs out may name its push subscription, { endpoint }. It goes only if it is that person's own. */
async function forgetDevice(request: Request, env: Env, userId: string): Promise<void> {
  const body = await request.json<{ endpoint?: unknown } | null>().catch(() => null);
  if (typeof body?.endpoint !== "string") return;
  await env.DB.prepare(
    `DELETE FROM push_subscriptions WHERE endpoint_hash = ? AND workspace_id IN
       (SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE w.kind = 'personal' AND m.user_id = ?)`,
  ).bind(await hashToken(body.endpoint), userId).run();
}

/** A session for this person in place of whichever one the browser had, or null if they may not sign in (any more). */
export async function signInAs(request: Request, env: Env, userId: string, passkeyId?: string, google = false): Promise<string | null> {
  const session = await createSession(env, userId, passkeyId ? "passkey" : google ? "google" : "oidc", passkeyId);
  if (session) await endSession(request, env);
  return session?.cookie ?? null;
}

async function start(request: Request, url: URL, env: Env, config: OidcConfig): Promise<Response> {
  let purpose: Purpose = { for: "dashboard" };
  const invite = url.searchParams.get("invite");
  if (invite) {
    purpose = { for: "invite", inviteHash: await hashToken(invite) };
    await ensureIdentityReady(env);
    const person = await personToLink(env, purpose);
    if (!person) return errorPage(BAD_INVITE, 403);
    if (!config.google && !url.searchParams.has("chosen") && (await readGoogleConfig(env))) {
      const words = inviteWords(request);
      return page(inviteChoiceHtml(words, person.name, !!person.child, [{ ...SSO_WAY, label: words.sso }, { ...GOOGLE_WAY, label: words.google }], invite), 200);
    }
  } else if (url.searchParams.get("return") === "oauth") {
    // Parsed again from the address, never taken ready-made from the browser.
    const tool = await parseAuthorizeRequest(request, env);
    if (tool instanceof Response) return respond(await tool.text(), tool.status, Object.fromEntries(tool.headers));
    purpose = { for: "oauth", request: tool };
  }
  try {
    const { url: provider, cookies } = await startSignIn(request, config, purpose);
    return redirect(provider, cookies);
  } catch (e) {
    if (e instanceof RequestTooLargeError) return errorPage(TOO_LARGE, 400);
    const { message, status } = providerFailure(e);
    return errorPage(message, status);
  }
}

async function callback(request: Request, url: URL, env: Env, config: OidcConfig): Promise<Response> {
  const query = url.searchParams;
  const { attempt, clearCookie } = await openAttempt(request, config, query.get("state") ?? "");
  if (!attempt) return errorPage(REFUSED, 400, [clearCookie]);
  const code = query.get("code");
  if (!code) return errorPage(PROVIDER_REFUSED, 400, [clearCookie]);

  let person: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    person = await exchangeCode(config, {
      code, codeVerifier: attempt.codeVerifier, nonce: attempt.nonce, redirectUri: attempt.redirectUri, iss: query.get("iss"),
    });
  } catch (e) {
    const { message, status } = providerFailure(e);
    return errorPage(message, status, [clearCookie]);
  }
  const { issuer, subject } = person;
  const { purpose } = attempt;
  await ensureIdentityReady(env);
  const linking = purpose.for !== "dashboard" && purpose.for !== "oauth";
  const account: { id: string; name: string; child?: number } | null = linking ? await personToLink(env, purpose) : await linkedPerson(env, issuer, subject);
  if (!account) {
    if (!linking) await noteSign(env, "failed_sign_ins");
    return errorPage(linking ? NOT_LINKED : NO_ACCOUNT, 403, [clearCookie]);
  }
  if (!(await useAttempt(env, attempt.state))) return errorPage(REFUSED, 400, [clearCookie]);
  const refused = person.hd !== undefined && (await whyNotGoogle(env, account.id, issuer, subject, person.hd));
  if (refused) return errorPage(GOOGLE_REFUSED[refused].message, 403, [clearCookie]);

  if (purpose.for === "dashboard") {
    const session = await signInAs(request, env, account.id, undefined, config.google);
    return session ? redirect("/", [clearCookie, session]) : errorPage(NO_ACCOUNT, 403, [clearCookie]);
  }

  // The provider may have signed the person in without asking them anything, and anyone can send them a
  // link that starts this. So nothing is granted or linked until they press a button on our own page.
  const next = await openConfirm(env, { purpose, issuer, clientId: config.clientId, ...(config.google && { google: true }), ...(person.hd !== undefined && { hd: person.hd }), subject, label: person.email ?? person.name ?? "", ...(account.child && { child: true }) });
  let html: string;
  if (purpose.for === "oauth") {
    html = await toolConfirmHtml(env, purpose.request, account.name, next.secret);
  } else {
    // Back from the provider only the browser's own language is known.
    const words = inviteWords(request);
    html = confirmHtml({
      title: words.link, text: words.linkAbout,
      facts: [[words.name, person.name ?? words.notGiven], [words.email, person.email ?? words.notGiven], [words.account, account.name],
        ...(account.child ? [[words.kind, words.child] as [string, string]] : [])],
      button: words.linkButton, secret: next.secret, lang: words.lang,
    });
  }
  return page(html, 200, [clearCookie, next.cookie]);
}

/** What the person agrees to before an AI tool gets their account. */
export async function toolConfirmHtml(env: Env, tool: AuthorizeRequest, account: string, secret: string): Promise<string> {
  return confirmHtml({
    title: "Connect an AI tool",
    text: `${TOOL_ASKS} If not, press Refuse.`,
    facts: [...(await toolFacts(env, tool)), ["Account here", account]],
    button: "Connect", refuse: "Refuse", secret,
  });
}

/**
 * The button on the confirm page. The form's secret is what proves the request came from that page: with
 * Referrer-Policy: no-referrer a browser sends `Origin: null` here, so Origin cannot be the check.
 */
async function confirm(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  await ensureIdentityReady(env);
  const form = await request.formData().catch(() => null);
  const claimed = await claimConfirm(request, env, String(form?.get("confirm") ?? ""));
  if (!claimed) return errorPage(REFUSED, 400);
  const { step, clearCookie } = claimed;

  if (step.purpose.for === "oauth") {
    // The address was checked against the app's own list when the request was parsed, and came from our stored row, not from this form.
    if (form?.has("refuse")) return redirect(authorizationErrorRedirect(step.purpose.request, "access_denied"), [clearCookie]);
    // Asked again: the passkey or the confirmed address may be gone, passkeys off, or REQUIRE_SSO on, since this page was opened.
    const closed = step.passkeyId ? await whyNoPasskeys(env) : step.email && !(await passkeysAllowed(env)) ? NOT_ALLOWED : null;
    if (closed) return errorPage(closed, 403, [clearCookie]);
    const account: { id: string; linkedAt?: number } | null = step.email ? await codePerson(env, step.email) : step.passkeyId
      ? await passkeyPerson(env, step.passkeyId) : await linkedPerson(env, step.issuer, step.subject);
    if (!account) return errorPage(NO_ACCOUNT, 403, [clearCookie]);
    const refusal = await whyNotApproved(request, env, step.purpose.request);
    if (refusal) return page(authorizeErrorHtml(refusal), 403, [clearCookie]);
    try {
      const back = await approveTool(env, step.purpose.request, account.id, account.linkedAt, { passkeyId: step.passkeyId, emailAt: step.email?.at }, step.google);
      if (step.email) adminAuditEvent(env, ctx, { actorId: account.id, targetUserId: account.id, event: "app_connected_by_code" });
      return redirect(back, [clearCookie]);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      console.error("OAuth approval after sign-in failed:", detail);
      return page(authorizeErrorHtml(authorizeErrorHint(detail)), 400, [clearCookie]);
    }
  }

  // Only the page above has that button. Saying no must never link anything.
  if (form?.has("refuse")) return errorPage(NOT_LINKED, 400, [clearCookie]);
  const linked = await linkSignIn(env, step).catch((e) => { if (e instanceof TeamAdminError) return e; throw e; });
  if (linked instanceof TeamAdminError) return errorPage(linked.message, linked.status, [clearCookie]);
  if (!linked) return errorPage(NOT_LINKED, 403, [clearCookie]);
  const { userId } = linked;
  ctx.waitUntil(tellSignInAdded(env, userId, step.google ? "google" : "sso", new URL(request.url).host, wantsItalian(request)));
  const session = await signInAs(request, env, userId, undefined, step.google);
  // The mark makes the dashboard ask, when this browser already holds someone's token (js/auth.js).
  return session ? redirect("/#signed-in", [clearCookie, session]) : errorPage(NO_ACCOUNT, 403, [clearCookie]);
}

/**
 * Anybody may add Google or single sign-on to their own account, on the same terms as a passkey (enroller in src/passkeys/store.ts): signed
 * in here, or with AUTH_TOKEN itself. Never with another token, which would become a lasting sign-in for whoever holds it. A page load cannot
 * carry what proves who it is, so the dashboard asks here and then goes to `url` itself.
 */
async function linkToOwn(request: Request, env: Env, config: OidcConfig): Promise<Response> {
  await ensureIdentityReady(env);
  const owner = await ownerByPassword(request, env);
  if (owner) return linkOwn(request, env, config, owner.userId, { for: "owner", secretHash: await hashToken(ownerSecret(env)!) });
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  if (auth.auth.via !== "session") return jsonReply({ ok: false, error: SIGN_IN_FIRST, code: "sign_in_first" }, 403);
  // The owner's single sign-on is for whoever is the owner still when they come back.
  const session = (await sessionHash(request, env)) ?? "";
  return linkOwn(request, env, config, auth.userId, !config.google && (await isOwnerNow(env, auth.userId)) ? { for: "owner", sessionHash: session } : { for: "self", sessionHash: session });
}

async function linkOwn(request: Request, env: Env, config: OidcConfig, userId: string, purpose: Purpose): Promise<Response> {
  const now = (await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM user_identities WHERE user_id = ?1 AND issuer = ?2) AS linked, ${besideSsoSql("google", "?1", "?3")} AS beside`,
  ).bind(userId, linkIssuer(config), await ssoIssuerNow(env)).first<{ linked: number; beside: number }>())!;
  if (now.linked) return jsonReply({ ok: false, error: "Unlink your current sign-in first", code: "already_linked" }, 409);
  if (config.google && !now.beside) return jsonReply({ ok: false, error: GOOGLE_REFUSED.beside_sso.message, code: GOOGLE_REFUSED.beside_sso.code }, 403);
  try {
    const { url, cookies } = await startSignIn(request, config, purpose);
    return jsonReply({ ok: true, url }, 200, cookies);
  } catch (e) {
    const { message, status, code } = providerFailure(e);
    return jsonReply({ ok: false, error: message, code }, status);
  }
}

/**
 * Somebody takes away their own Google, or the owner their own single sign-on. The other link and the passkeys stay. Single sign-on of
 * anybody else is an admin's to remove: the owner's rules for people who have it (src/lib/sso-rules.ts) would end with it.
 */
async function removeOne(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  await ensureIdentityReady(env);
  const auth = (await ownerByPassword(request, env)) ?? (await requireIdentity(request, env));
  if (auth instanceof Response) return auth;
  if (auth.auth.via !== "session" && !isAuthorized(request, env)) return jsonReply({ ok: false, error: SIGN_IN_FIRST, code: "sign_in_first" }, 403);
  const body = await request.json<{ way?: unknown } | null>().catch(() => null);
  const way = body?.way;
  if (way !== "google" && way !== "sso") return jsonReply({ ok: false, error: 'way must be "google" or "sso"' }, 400);
  const isOwner = await isOwnerNow(env, auth.userId), gone: Change = { ways: [way === "google" ? "google" : "oidc"] };
  if (way === "sso" && !isOwner) return jsonReply({ ok: false, error: "Only an admin can remove your single sign-on.", code: "sso_by_admin" }, 403);
  // The owner keeps another way in that is sure to work, as with the switches. Anybody else one that is on and allowed for them.
  const left = isOwner ? null : await keepsAWayIn(request, env, auth.userId);
  const keep = left ? { sql: `user_id <> ${OWNER_ID_SQL} AND ${left.sql}`, args: left.args } : await ownerSurelyKeeps(request, env, gone, auth.userId);
  // Requiring single sign-on at the same moment counts on the link that goes, and refuses what stays.
  const rule = way === "sso" ? noNewRule() : { sql: "1", args: [] };
  const removed = await unlinkOne(env, auth.userId, way, { sql: `${keep.sql} AND ${rule.sql}`, args: [...keep.args, ...rule.args] });
  if (!removed && (await env.DB.prepare(`SELECT 1 FROM user_identities WHERE user_id = ? AND (issuer = '${GOOGLE_LINK}') = ?`).bind(auth.userId, way === "google" ? 1 : 0).first())) {
    if (!isOwner) return jsonReply({ ok: false, error: "This is your last way in. Make a passkey or connect single sign-on first.", code: "your_last_way_in" }, 409);
    const { message, code, status } = await whyKept(request, env, gone, auth.userId);
    return jsonReply({ ok: false, error: message, code }, status);
  }
  return jsonReply({ ok: true, ...(await finishUnlink(env, ctx, auth.userId, auth.userId, removed && { label: removed.label, passkeys: 0, ...(way === "google" && { google: true as const }) }, way)) });
}

/** Whether an invite is for making a passkey: while single sign-on is not set up, or off. Its page offers Google too, alone while passkeys are off. */
async function invitesToPasskey(env: Env): Promise<boolean> {
  const passkey = !(await readOidcConfig(env));
  const closed = passkey && (await whyNoPasskeys(env));
  if (closed && !(await readGoogleConfig(env))) throw new TeamAdminError(403, closed);
  return passkey;
}
const inviteLink = (origin: string, passkey: boolean, token: string) => `${origin}/sign-in/${passkey ? "passkey" : "start"}?invite=${token}`;

/** An invite as the link to pass on, recorded. */
export async function invitePerson(env: Env, ctx: ExecutionContext, origin: string, actorId: string, id: string): Promise<{ link: string; expiresAt: number }> {
  const passkey = await invitesToPasskey(env);
  const { token, expiresAt } = await createInvite(env, actorId, id, passkey);
  adminAuditEvent(env, ctx, { actorId, targetUserId: id, event: "sign_in_invited" });
  return { link: inviteLink(origin, passkey, token), expiresAt };
}

/** A People manager's: by email or not at all, and the answer has no link (src/people/manager.ts). */
async function inviteAsManager(request: Request, origin: string, env: Env, managerId: string, id: string, address: unknown): Promise<Response> {
  const email = typeof address === "string" ? address : "";
  const by = { id: managerId, session: (await sessionHash(request, env)) ?? "" };
  try {
    const passkey = await invitesToPasskey(env);
    await inviteByEmail(env, by, id, email, passkey, async () => {
      const send = await inviteEmail(env, id, email);
      if (typeof send !== "function") {
        // What to set up is for an admin to read.
        if (send.code === "email_not_set_up") throw new TeamAdminError(409, "Email is not set up here. Ask an admin to invite them.", "email_not_set_up");
        throw new TeamAdminError(409, send.no, send.code);
      }
      return async (token, expiresAt) => (await send(inviteLink(origin, passkey, token), expiresAt)).emailed;
    });
    return jsonReply({ ok: true, id, emailed: true }, 201);
  } catch (e) {
    if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, code: e.code }, e.status);
    throw e;
  }
}

async function administer(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  await ensureIdentityReady(env);
  // AUTH_TOKEN is the owner even when the stored hash is another: after a password change, or after a
  // reset of the owner's token. Without this the owner could not unlink a sign-in they no longer want.
  const auth = (await ownerByPassword(request, env)) ?? (await requireAdmin(request, env));
  if (auth instanceof Response) return auth;
  const actorId = auth.userId;
  // Their own session does as well. Their stored token alone does not: an admin may have reset it and hold the new one.
  const isOwner = isAuthorized(request, env) || (auth.auth.via === "session" && (await isOwnerNow(env, actorId)));
  let body: { id?: unknown; tools?: unknown; email?: unknown } | null;
  try { body = await request.json(); } catch { return jsonReply({ ok: false, error: "Invalid JSON" }, 400); }
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) return jsonReply({ ok: false, error: "id is required" }, 400);
  const inviting = url.pathname.endsWith("/invite");
  if (inviting && !can(auth, "run")) return inviteAsManager(request, url.origin, env, actorId, id, body?.email);
  const forOwner = await isOwnerNow(env, id);
  if (forOwner && !isOwner) { const { message, code, status } = ownerProtected(); return jsonReply({ ok: false, error: message, code }, status); }
  if (forOwner && inviting) return jsonReply({ ok: false, error: OWNER_ONLY }, 403);
  try {
    if (!isOwner) await refuseIfAdmin(env, id, actorId);
    if (inviting) {
      const { link, expiresAt } = await invitePerson(env, ctx, url.origin, actorId, id);
      // Returned once: only its hash is stored. Emailed or not, so that it can always be copied.
      return jsonReply({ ok: true, id, link, expiresAt, ...(typeof body?.email === "string" && (await emailInvite(env, id, body.email, link, expiresAt).catch((e) => {
        console.error("The invite was made but not emailed:", e);
        return { emailed: false, emailError: "The email could not be sent" };
      }))) }, 201);
    }
    // With nothing left to end, this only repeats disconnecting their AI tools.
    await keepOwnSignIn(request, env, auth, id);
    const all = body?.tools === "all" && "all";
    // It takes everything they have but AUTH_TOKEN, unless that does not open their account: then only the link.
    const everything: Change = { ways: ["passkey", "google", "oidc"] };
    const byToken = forOwner ? await ownerSurelyKeeps(request, env, everything, id) : null;
    if (byToken && !(await holds(env, byToken))) return jsonReply({ ok: true, id, ...(await finishUnlink(env, ctx, actorId, id, await unlinkOwner(request, env, id), all || "oidc")) });
    const removed = byToken ? await unlinkSignIn(env, id, byToken.sql, ...byToken.args) : await unlinkSignIn(env, id, `u.id <> ${OWNER_ID_SQL} AND ${signInBySql("u", "?")}`, actorId);
    // AUTH_TOKEN stopped opening their account meanwhile.
    if (!removed && byToken && !(await holds(env, byToken))) throw await whyKept(request, env, everything, id);
    // They became the owner or an admin meanwhile: nothing was removed, and their AI tools must stay too.
    if (!removed && !forOwner && (await isOwnerNow(env, id))) throw ownerProtected();
    if (!removed && !isOwner) await refuseIfAdmin(env, id, actorId);
    return jsonReply({ ok: true, id, ...(await finishUnlink(env, ctx, actorId, id, removed, all || "signIn")) });
  } catch (e) {
    if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, code: e.code }, e.status);
    throw e;
  }
}
