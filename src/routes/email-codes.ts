/** Signing in with an emailed code (src/email-codes/), for the dashboard and for an AI app, and Settings > Sign-in > Codes by email. */
import { EMAIL_ADDRESS, resolveConfig } from "../config";
import { EMAIL_CODES } from "../email-codes/address";
import {
  askForCode, askToConfirm, clearCode, codePerson, codesState, confirmAddress, EMAIL_CODES_FAILED, mailReady, isFormFromElsewhere, ownAddress, readSwitch, useCode, type Switch,
} from "../email-codes/codes";
import { cameWithCode, NOT_WITH_A_CODE } from "../email-codes/limits";
import { askPageHtml, codePageHtml, nothingPageHtml } from "../email-codes/pages";
import { wordsFor } from "../email-codes/words";
import type { Env } from "../env";
import { adminAuditEvent, adminEventStatement, IF_CHANGED, type AdminEvent } from "../lib/admin-audit";
import { requireIdentity, type Identity } from "../lib/identity";
import { can } from "../lib/permissions";
import { createSession, endSession, sessionHash } from "../lib/session";
import { TeamAdminError } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { changeEvenUnlogged, maySwitchSql, orNotLogged } from "../lib/token-sign-in";
import { signedInPerson } from "../oauth/connected-apps";
import { passkeysAllowed } from "../oauth/sign-in-settings";
import { openConfirm } from "../oidc/flow";
import { emailCodeKey } from "../settings/secrets";
import { noteSign } from "../warnings/signs";
import { bodyOf, ours, toolOf } from "./passkeys";
import { mayChangeSettings, maySwitchSignIn } from "./settings";
import { jsonReply, page, redirect, toolConfirmHtml } from "./sign-in";

export async function handleEmailCodeRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (!url.pathname.startsWith("/sign-in/code")) return null;
  try {
    switch (`${request.method} ${url.pathname}`) {
      case "GET /sign-in/code": return await signInPages(request, url, env, ctx, "show");
      case "POST /sign-in/code": return await signInPages(request, url, env, ctx, "send");
      case "POST /sign-in/code/check": return await signInPages(request, url, env, ctx, "use");
      case "GET /sign-in/codes": {
        const auth = await requireIdentity(ours(request), env);
        return auth instanceof Response ? auth : jsonReply(await stateFor(request, env, auth));
      }
      case "PUT /sign-in/codes": {
        const auth = await requireIdentity(ours(request), env);
        if (auth instanceof Response) return auth;
        const by = await maySwitchSignIn(request, env, auth);
        if (!by) return new Response("Not found", { status: 404 });
        const body = await bodyOf(request);
        if (typeof body.on !== "boolean" || typeof body.admins !== "boolean") throw new TeamAdminError(400, "on and admins must be true or false", "bad_switch");
        const { logged } = await save(env, auth, !body.on ? "off" : body.admins ? "admins" : "on", by === "settings");
        return jsonReply({ ...(await stateFor(request, env, auth)), ...(!logged && { logged }) });
      }
      case "POST /sign-in/codes/address": {
        const { userId, session } = await strongSession(request, env);
        await askToConfirm(request, env, userId, session, wordsFor(request));
        return jsonReply({ ok: true });
      }
      case "POST /sign-in/codes/confirm": {
        const { userId, session } = await strongSession(request, env);
        await confirmAddress(env, userId, session, digits((await bodyOf(request)).code));
        adminAuditEvent(env, ctx, { actorId: userId, targetUserId: userId, event: "address_confirmed" });
        return jsonReply({ ok: true });
      }
      default: return null;
    }
  } catch (e) {
    if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, ...(e.code && { code: e.code }) }, e.status);
    throw e;
  }
}

/** As people copy it, with spaces or a dash. */
const digits = (typed: unknown) => String(typed ?? "").slice(0, 40).replace(/[\s-]/g, "");

async function signInPages(request: Request, url: URL, env: Env, ctx: ExecutionContext, step: "show" | "send" | "use"): Promise<Response> {
  const words = wordsFor(request);
  if (isFormFromElsewhere(request)) return page(askPageHtml(words, ""), 403);
  const forTool = url.searchParams.get("return") === "oauth";
  const tool = forTool ? await toolOf(request, env) : null;
  if (tool instanceof Response) return tool;
  const opens = tool ? "app" : "dashboard";
  const passed = new URLSearchParams(url.searchParams);
  passed.delete("return");
  const query = forTool ? passed.toString() : "";
  // Before any address is looked at.
  const state = await codesState(env);
  if (state !== "ready") return page(nothingPageHtml(words, query, state === "off" ? words.off : words.notNow), state === "off" ? 404 : 503);
  if (step === "show") return page(askPageHtml(words, query), 200);
  const form = await request.formData().catch(() => null);

  if (step === "send") {
    const address = String(form?.get("email") ?? "").trim();
    if (address.length > 254 || !EMAIL_ADDRESS.test(address)) return page(askPageHtml(words, query, words.badAddress), 400);
    const asked = await askForCode(request, env, ctx, address, opens, words);
    if (asked === "not_now") return page(nothingPageHtml(words, query, words.notNow), 503);
    return asked === "busy" ? page(askPageHtml(words, query, words.busy), 429) : page(codePageHtml(words, query), 200, [asked.cookie]);
  }

  const used = await useCode(request, env, digits(form?.get("code")), opens);
  if (used === "not_now") return page(nothingPageHtml(words, query, words.notNow), 503);
  if (used === "wrong") {
    await noteSign(env, "failed_sign_ins");
    return page(codePageHtml(words, query, words.wrong), 401);
  }
  const over = () => page(askPageHtml(words, query, words.over), 401, [clearCode()]);
  if (used === "over") {
    await noteSign(env, "failed_sign_ins");
    return over();
  }
  if (tool) {
    const account = await codePerson(env, used);
    if (!account) return over();
    const next = await openConfirm(env, { purpose: { for: "oauth", request: tool }, email: used, issuer: "", clientId: "", subject: "", label: "" });
    return page(await toolConfirmHtml(env, tool, account.name, next.secret), 200, [clearCode(), next.cookie]);
  }
  const session = await createSession(env, used.user, "email", used.at);
  if (!session) return over();
  // In place of whichever one this browser had.
  await endSession(request, env);
  return redirect("/#signed-in", [clearCode(), session.cookie]);
}

/** Signed in at the dashboard with something better than a code: whoever reads a mailbox must not make it count for longer. */
async function strongSession(request: Request, env: Env): Promise<{ userId: string; session: string }> {
  const { userId, auth } = await signedInPerson(request, env);
  if (cameWithCode(auth)) throw new TeamAdminError(403, NOT_WITH_A_CODE, "code_not_enough");
  return { userId, session: (await sessionHash(request, env)) ?? "" };
}

/** What everybody may know, and for admins how the switches stand. */
async function stateFor(request: Request, env: Env, auth: Identity) {
  const value = await readSwitch(env);
  const mine = value === "off" ? {} : { mine: { ...(await ownAddress(env, auth.userId)), signed_in: auth.auth.via === "session" && !cameWithCode(auth.auth) } };
  if (!(await isAdminOrOwner(request, env, auth))) return { ok: true, on: value !== "off", ...mine };
  const failed = await env.DB.prepare(`SELECT updated_at AS at FROM sign_in_state WHERE name = '${EMAIL_CODES_FAILED}'`).first<{ at: number }>();
  return {
    ok: true, on: value !== "off", ...mine,
    settings: {
      admins: value === "admins", can_change: await mayChangeSettings(request, env, auth), mail_ready: await mailReady(env, await resolveConfig(env)),
      only_sso: !(await passkeysAllowed(env)), failed_at: failed?.at ?? null,
    },
  };
}
const isAdminOrOwner = async (request: Request, env: Env, auth: Identity) => can(auth, "settings.see") || (await mayChangeSettings(request, env, auth));

/**
 * The switch, its record and the end of the sessions it takes away, in one transaction and only while the person is the owner, or an
 * admin the owner lets do it. Such an admin turns codes off, or on for members: whether admins may use one stays with the owner. What
 * takes a way in away is done without its record too, and `logged` says so.
 */
async function save(env: Env, auth: Identity, value: Switch, byOwner: boolean): Promise<{ logged: boolean }> {
  const before = await readSwitch(env);
  if (before === value) return { logged: true };
  if (!byOwner && (value === "admins" || (before === "admins" && value === "on"))) throw new TeamAdminError(403, "Only the owner decides whether admins may use codes", "owner_only");
  if (value !== "off") {
    if (!(await mailReady(env, await resolveConfig(env)))) {
      throw new TeamAdminError(409, "Set up email first, in Settings, Notifications, Email settings", "email_not_ready");
    }
    await emailCodeKey(env, true);
  }
  const now = Date.now();
  const event: AdminEvent = { actorId: auth.userId, event: value === "off" ? "email_codes_off" : "email_codes_on", payload: { admins: value === "admins" } };
  // An admin's only over the value it was asked for: what the owner chose meanwhile is not theirs to undo.
  const change = env.DB.prepare(
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT '${EMAIL_CODES}', ?2, ?1, ?3
      WHERE ?1 = ${OWNER_ID_SQL} OR (${maySwitchSql("?1")} AND COALESCE((SELECT value FROM sign_in_state WHERE name = '${EMAIL_CODES}' AND value IN ('on', 'admins')), 'off') = ?4)
     ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at RETURNING 1`,
  ).bind(auth.userId, value, now, before);
  // They stop with the switch. Ended as well, so that turning it on again does not bring them back.
  const end = env.DB.prepare(
    `UPDATE sessions SET expires_at = ?1 WHERE method = 'email' AND expires_at > ?1 AND ${IF_CHANGED} AND (?2 = 'off' OR (?2 = 'on' AND user_id IN (SELECT id FROM users WHERE role <> 'member')))`,
  ).bind(now, value);
  const takesAway = value === "off" || before === "admins";
  const { changed, logged } = takesAway ? await changeEvenUnlogged(env, [change, end], event)
    : { changed: !!(await env.DB.batch([change, adminEventStatement(env, event, IF_CHANGED), end]).catch(orNotLogged))[0].results?.length, logged: true };
  if (!changed && (await readSwitch(env)) !== value) throw new TeamAdminError(409, "This changed meanwhile. Load the page again.", "changed");
  return { logged };
}
