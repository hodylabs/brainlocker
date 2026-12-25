import { resolveConfig } from "../config";
import { tellSignInAdded } from "../email-codes/notice";
import { wantsItalian } from "../email-codes/words";
import type { Env } from "../env";
import { adminAuditEvent } from "../lib/admin-audit";
import { ensureIdentityReady } from "../lib/identity";
import { isFromDashboard } from "../lib/session";
import { besideSsoSql } from "../lib/sso-rules";
import { TeamAdminError } from "../lib/team-admin";
import { parseAuthorizeRequest } from "../oauth/authorize";
import { inviteWords } from "../oauth/invite-words";
import { inviteChoiceHtml } from "../oauth/pages";
import { GOOGLE_WAY } from "../oauth/ways";
import { readOidcConfig, ssoIssuerNow } from "../oidc/client";
import { readGoogleConfig } from "../oidc/google";
import { openConfirm, type AuthorizeRequest } from "../oidc/flow";
import { invitePageHtml, PASSKEY_PAGE_HEADERS, toolPageHtml } from "../passkeys/pages";
import {
  BAD_INVITE, clearChallenge, enroller, finishEnrolment, finishSignIn, invitedPerson, keeper, listPasskeys, MAX_NAME, passkeyPerson,
  type Enroller, REFUSED, removePasskey, renamePasskey, startEnrolment, startSignIn, SWITCHED_OFF, whyNoPasskeys,
} from "../passkeys/store";
import { refuseSecrets } from "../secrets/guard";
import { noteSign } from "../warnings/signs";
import { errorPage, jsonReply, page, redirect, signInAs, toolConfirmHtml } from "./sign-in";

export const passkeyPage = (html: string) => new Response(html, { headers: { ...PASSKEY_PAGE_HEADERS, "Content-Type": "text/html; charset=utf-8" } });

/** Who may add a passkey: not somebody who has single sign-on where the owner allows none beside it. One that exists is refused at each use. */
async function adder(...from: Parameters<typeof enroller>): Promise<Enroller> {
  const who = await enroller(...from);
  if (!(await from[1].DB.prepare(`SELECT 1 WHERE ${besideSsoSql("passkey", "?1", "?2")}`).bind(who.userId, await ssoIssuerNow(from[1])).first())) {
    throw new TeamAdminError(403, "Your organization allows only single sign-on for your account.", "not_beside_sso");
  }
  return who;
}

export async function handlePasskeyRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (!url.pathname.startsWith("/sign-in/passkey")) return null;
  const route = `${request.method} ${url.pathname}`;
  try {
    switch (route) {
      case "GET /sign-in/passkey": return await ceremonyPage(request, url, env);
      case "POST /sign-in/passkey/tool": return await connectTool(request, env);
      case "GET /sign-in/passkey/list": {
        const userId = await keeper(request, env);
        const closed = await whyNoPasskeys(env);
        const mayAdd = await adder(request, env, null).then(() => true, (e) => { if (e instanceof TeamAdminError) return false; throw e; });
        return jsonReply({ ok: true, passkeys: await listPasskeys(env, userId), mayAdd, allowed: !closed, ...(closed === SWITCHED_OFF && { switchedOff: true }) });
      }
      case "POST /sign-in/passkey/start": {
        const { options, cookie } = await startSignIn(ours(request), env);
        return jsonReply({ ok: true, options }, 200, [cookie]);
      }
      case "POST /sign-in/passkey/finish": {
        const person = await finishSignIn(ours(request), env, (await bodyOf(request)).response);
        const session = person && await signInAs(request, env, person.userId, person.passkeyId);
        if (!session) await noteSign(env, "failed_sign_ins");
        return session ? jsonReply({ ok: true }, 200, [clearChallenge(), session]) : jsonReply({ ok: false, error: REFUSED }, 401, [clearChallenge()]);
      }
      case "POST /sign-in/passkey/new": {
        const who = await adder(ours(request), env, (await bodyOf(request)).invite);
        return jsonReply({ ok: true, options: await startEnrolment(request, env, who) });
      }
      case "POST /sign-in/passkey/save": {
        const body = await bodyOf(ours(request));
        const name = await nameOf(env, body.name ?? "Passkey");
        // Asked again: what let them start may have ended since.
        const who = await adder(request, env, body.invite);
        const { id } = await finishEnrolment(request, env, who, body.response, name);
        ctx.waitUntil(tellSignInAdded(env, who.userId, "passkey", url.host, wantsItalian(request)));
        // Someone with a session keeps it. The others go on with this passkey, not with what let them add it.
        const session = who.by === "session" ? null : await signInAs(request, env, who.userId, id);
        return jsonReply({ ok: true, id }, 201, [session ?? undefined]);
      }
      case "POST /sign-in/passkey/rename": {
        const userId = await keeper(request, env, true);
        const body = await bodyOf(request);
        const name = await nameOf(env, body.name);
        return await renamePasskey(env, userId, String(body.id ?? ""), name) ? jsonReply({ ok: true, name }) : notFound();
      }
      case "POST /sign-in/passkey/remove": {
        const userId = await keeper(request, env, true);
        const removed = await removePasskey(request, env, userId, String((await bodyOf(request)).id ?? ""));
        if (!removed) return notFound();
        const { name, ...tools } = removed;
        adminAuditEvent(env, ctx, { actorId: userId, targetUserId: userId, event: "passkey_removed", payload: { name } });
        return jsonReply({ ok: true, ...tools });
      }
      default: return null;
    }
  } catch (e) {
    if (e instanceof TeamAdminError) return jsonReply({ ok: false, error: e.message, code: e.code }, e.status);
    throw e;
  }
}

const notFound = () => jsonReply({ ok: false, error: "No passkey found with that ID" }, 404);

export function ours(request: Request): Request {
  if (!isFromDashboard(request)) throw new TeamAdminError(403, "This request did not come from your dashboard");
  return request;
}

export async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new TeamAdminError(400, "Invalid JSON");
  return body as Record<string, unknown>;
}

export async function nameOf(env: Env, value: unknown): Promise<string> {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > MAX_NAME) throw new TeamAdminError(400, `A name of 1 to ${MAX_NAME} characters is required`);
  refuseSecrets(await resolveConfig(env), name);
  return name;
}

/** Parsed again from the address, never taken ready-made from the browser. A page that says what is wrong otherwise. */
export async function toolOf(request: Request, env: Env): Promise<AuthorizeRequest | Response> {
  const tool = await parseAuthorizeRequest(request, env);
  if (tool instanceof Response) return page(await tool.text(), tool.status);
  return tool;
}

/** The page behind an invite link, or on the way to connecting an AI tool. Opening it changes nothing. */
async function ceremonyPage(request: Request, url: URL, env: Env): Promise<Response> {
  await ensureIdentityReady(env);
  const invite = url.searchParams.get("invite");
  // An invite made before single sign-on was set up: it is for linking that now.
  if (invite && (await readOidcConfig(env))) return redirect(`/sign-in/start?invite=${encodeURIComponent(invite)}`);
  const closed = await whyNoPasskeys(env);
  const google = invite && (await readGoogleConfig(env));
  if (closed && !google) return errorPage(closed, 403);
  if (invite) {
    const person = await invitedPerson(env, invite);
    if (!person) return errorPage(BAD_INVITE, 403);
    const words = inviteWords(request);
    const ways = google ? [{ ...GOOGLE_WAY, label: words.google }] : [];
    return closed ? page(inviteChoiceHtml(words, person.name, !!person.child, ways, invite), 200) : passkeyPage(invitePageHtml(words, person.name, !!person.child, invite, ways));
  }
  if (url.searchParams.get("return") !== "oauth") return redirect("/");
  const tool = await toolOf(request, env);
  if (tool instanceof Response) return tool;
  const query = new URLSearchParams(url.searchParams);
  query.delete("return");
  return passkeyPage(toolPageHtml(query));
}

/** The passkey only says who this is. The tool gets nothing until the person agrees on the confirm page. */
async function connectTool(request: Request, env: Env): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const response = await Promise.resolve(String(form?.get("response") ?? "")).then(JSON.parse).catch(() => null);
  const person = await finishSignIn(request, env, response);
  const account = person && await passkeyPerson(env, person.passkeyId);
  if (!account) {
    await noteSign(env, "failed_sign_ins");
    return errorPage(REFUSED, 401, [clearChallenge()]);
  }
  const tool = await toolOf(request, env);
  if (tool instanceof Response) return tool;
  const next = await openConfirm(env, { purpose: { for: "oauth", request: tool }, passkeyId: person.passkeyId, issuer: "", clientId: "", subject: "", label: "" });
  return page(await toolConfirmHtml(env, tool, account.name, next.secret), 200, [clearChallenge(), next.cookie]);
}
