/**
 * Settings the owner saves from the dashboard (src/settings/secrets.ts): their status, saving and clearing one, and
 * a test of each. Saving, clearing, the tests and a key reset are the owner's alone, by AUTH_TOKEN itself or their
 * own session, with no sign-in gate on top: the owner token must always be able to set up or repair sign-in. The
 * owner's stored token is not enough, as an admin can reset it and hold the new one. Admins may read the status.
 * Everyone else gets the answer an unknown path gets. No route here ever returns a saved secret.
 */
import type { Env } from "../env";
import { mayBegin } from "../license/freeze";
import { companyOn } from "../license/state";
import { isAuthorized, json } from "../lib/http";
import { adminAuditEvent } from "../lib/admin-audit";
import { requireIdentity, type Identity } from "../lib/identity";
import { adminNeedOf, canAsk } from "../lib/permissions";
import { endRefused } from "../lib/sso-rules";
import { TeamAdminError } from "../lib/team-admin";
import { isOwnerNow } from "../lib/tenancy";
import { holds, mayAsAdmin, ownersOnlyProvider, ownerSurelyKeeps, whyKept, type Change } from "../lib/token-sign-in";
import { GOOGLE_ISSUER, ssoIssuerNow, testOidcSettings } from "../oidc/client";
import { GOOGLE_NAMES, readGoogleConfig } from "../oidc/google";
import { clearSetting, getSettings, resetSettingsKey, saveSetting, settingsState, type SettingName } from "../settings/secrets";
import { sendTestEmail } from "./notifications";

const PREFIX = "/settings/secrets/";
export const notFound = () => new Response("Not found", { status: 404 });

const SSO_NAMES: readonly string[] = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] satisfies SettingName[];
const GOOGLE: readonly string[] = GOOGLE_NAMES;

/**
 * Whether this caller may change the saved settings: the owner, by AUTH_TOKEN itself (the identity it resolved to is
 * the owner, as ownerByPassword checks, with no second read) or by their own dashboard session. GET /team/me reports
 * the same answer, so the forms open only for a caller these routes accept.
 */
export async function mayChangeSettings(request: Request, env: Env, auth: Identity): Promise<boolean> {
  if (!(await isOwnerNow(env, auth.userId))) return false;
  return auth.auth.via === "session" || (auth.auth.via === "token" && isAuthorized(request, env));
}

/**
 * Whether this caller may switch a way to sign in off and on: as whoever may change the settings, or as an admin the owner lets do it.
 * Keys, secrets and whether admins may stay with the first.
 */
export const maySwitchSignIn = async (request: Request, env: Env, auth: Identity): Promise<"settings" | "switches" | null> =>
  (await mayChangeSettings(request, env, auth)) ? "settings" : (await mayAsAdmin(env, auth)) ? "switches" : null;

/** For taking away the saved values of these providers, if any: the condition for the write, and the refusal while it does not hold. */
async function keepProviders(request: Request, env: Env, ownerId: string, leaving: (false | "oidc" | "google")[]) {
  const change: Change = { providers: leaving.filter((way) => way !== false) };
  if (!change.providers!.length) return { keep: undefined, refusal: async () => null };
  const keep = await ownerSurelyKeeps(request, env, change, ownerId);
  return { keep, refusal: async () => ((await holds(env, keep)) ? null : refused(await whyKept(request, env, change, ownerId))) };
}

/** The caller if they may do this, else the response to send: 401 without an identity, 404 for anyone else. src/lib/permissions.ts says whether admins may, or only the owner. */
export async function allowed(request: Request, env: Env): Promise<Identity | Response> {
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  // Seeing is also the owner's with their stored token, changing is not.
  if (adminNeedOf(request) && (canAsk(auth, request) || (await isOwnerNow(env, auth.userId)))) return auth;
  return (await mayChangeSettings(request, env, auth)) ? auth : notFound();
}

/** `onlyWayIn`: for the owner, whose form says what wrong new values would mean before they save. */
const statusReply = async (request: Request, env: Env, auth: Identity) =>
  json({ ok: true, ...(await settingsState(env)), onlyWayIn: (await mayChangeSettings(request, env, auth)) ? await ownersOnlyProvider(request, env, auth.userId) : null });

function auditSessionsEnded(env: Env, ctx: ExecutionContext, actorId: string, name: string, count: number): void {
  if (count) adminAuditEvent(env, ctx, { actorId, event: "sign_in_sessions_ended", payload: { name, count } });
}

/** Before the provider changes or goes: whom the rules for people with single sign-on bind changes with it, and what they refused must not come back. */
const beforeProviderChanges = async (env: Env) => { await env.DB.batch(endRefused(env, await ssoIssuerNow(env))); };

function refused(e: unknown): Response {
  if (!(e instanceof TeamAdminError)) throw e;
  const res = json({ ok: false, error: e.message, code: e.code }, e.status);
  // The settings key is not visible here yet: KV shows it within about a minute.
  if (e.status === 503) res.headers.set("Retry-After", "60");
  return res;
}

export async function handleSettingsRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/settings/secrets" && request.method === "GET") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    return statusReply(request, env, auth);
  }

  // POST /settings/secrets/reset-key: a new key when the recorded one is gone. Values saved before read stale.
  if (url.pathname === "/settings/secrets/reset-key" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const { settings } = await settingsState(env);
    const inUse = (names: readonly string[]) => settings.some((s) => names.includes(s.name) && s.source === "saved" && !s.stale);
    const { keep, refusal } = await keepProviders(request, env, auth.userId, [inUse(SSO_NAMES) && "oidc", inUse(GOOGLE) && "google"]);
    const kept = await refusal();
    if (kept) return kept;
    try {
      await resetSettingsKey(env, auth.userId, keep);
    } catch (e) {
      return (await refusal()) || refused(e);
    }
    return statusReply(request, env, auth);
  }

  // PUT /settings/secrets/:name { value }
  if (url.pathname.startsWith("/settings/secrets/") && request.method === "PUT") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    let body: { value?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const name = url.pathname.slice(PREFIX.length);
    // First set-up only: a secret that ran out can be replaced at any time.
    const wait = SSO_NAMES.includes(name) && !(await companyOn(env)).includes("sso") && await mayBegin(request, env, ctx, auth);
    if (wait) return wait;
    // A session from another issuer must not outlive the change. Unreadable before counts as changed; under a
    // Cloudflare secret the issuer in use does not change.
    const issuerBefore = name === "OIDC_ISSUER" ? (await settingsState(env)).settings.find((s) => s.name === name) : undefined;
    const endSessions = !!issuerBefore && issuerBefore.source !== "cloudflare" && !(issuerBefore.source === "saved" && issuerBefore.value === String(body?.value).trim());
    // Google as single sign-on turns the button of its own off, and an owner who linked with that would have no way in.
    const losesGoogle = SSO_NAMES.includes(name) && !!(await readGoogleConfig(env)) &&
      (name === "OIDC_ISSUER" ? String(body?.value).trim() : (await getSettings(env, ["OIDC_ISSUER"])).OIDC_ISSUER) === GOOGLE_ISSUER;
    const { keep, refusal } = await keepProviders(request, env, auth.userId, [endSessions && "oidc", losesGoogle && "google"]);
    const kept = await refusal();
    if (kept) return kept;
    if (SSO_NAMES.includes(name)) await beforeProviderChanges(env);
    let ended: number;
    try {
      // The sessions go in the same transaction as the value: never one without the other.
      ended = await saveSetting(env, name, body?.value, auth.userId, endSessions, keep);
    } catch (e) {
      return (await refusal()) || refused(e);
    }
    auditSessionsEnded(env, ctx, auth.userId, name, ended);
    return statusReply(request, env, auth);
  }

  // DELETE /settings/secrets/:name
  if (url.pathname.startsWith("/settings/secrets/") && request.method === "DELETE") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const name = url.pathname.slice(PREFIX.length);
    // Sign-in is off without it; the sessions it made must not come back when it is saved again, so they end in the
    // same transaction as the value. Under a Cloudflare secret only an unused copy goes, and nothing changes.
    const endSessions = !(env[name as SettingName] as string | undefined)?.trim() && (SSO_NAMES.includes(name) ? "oidc" : GOOGLE.includes(name) && "google");
    const { keep, refusal } = await keepProviders(request, env, auth.userId, [endSessions]);
    const kept = await refusal();
    if (kept) return kept;
    if (SSO_NAMES.includes(name)) await beforeProviderChanges(env);
    let cleared: { removed: boolean; ended: number };
    try {
      cleared = await clearSetting(env, name, auth.userId, endSessions, keep);
    } catch (e) {
      return refused(e);
    }
    const meanwhile = !cleared.removed && (await refusal());
    if (meanwhile) return meanwhile;
    auditSessionsEnded(env, ctx, auth.userId, name, cleared.ended);
    return statusReply(request, env, auth);
  }

  // POST /settings/sso/test: discovery against the issuer in use. Signs nobody in.
  if (url.pathname === "/settings/sso/test" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    return json(await testOidcSettings(env));
  }

  // POST /settings/email/test: one message to the owner's own address, with the provider chosen.
  if (url.pathname === "/settings/email/test" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    return sendTestEmail(env, auth.userId);
  }

  return null;
}
