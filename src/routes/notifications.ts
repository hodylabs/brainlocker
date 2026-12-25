import type { Env } from "../env";
import { json } from "../lib/http";
import { requireAdmin, requireIdentity } from "../lib/identity";
import { can } from "../lib/permissions";
import { resolveConfig } from "../config";
import { missingForEmail, sendEmail } from "../notify/email";
import { whyUnreadable } from "../settings/secrets";
import { teamRoleOf } from "../lib/team-policy";
import { listFailures, mayTest } from "../notify/outbox";

export async function handleNotificationsRoutes(
  request: Request,
  url: URL,
  env: Env,
  _ctx: ExecutionContext,
): Promise<Response | null> {
  // GET /notifications/failures: notices that were given up on, for the teams the caller owns. An admin owns every team they are on.
  if (url.pathname === "/notifications/failures" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const owned = auth.companyWorkspaceIds.filter(id => teamRoleOf(auth, id) === "owner");
    if (!owned.length && !can(auth, "run")) return json({ ok: false, error: "Forbidden" }, 403);
    return json({ ok: true, failures: await listFailures(env, owned) });
  }

  // GET and POST /notifications/me { email }: the caller's own choice. The body has no id field,
  // so a request cannot name anyone else.
  if (url.pathname === "/notifications/me" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const row = await env.DB.prepare(`SELECT email_notices AS wanted, email FROM users WHERE id = ?`).bind(auth.userId).first<{ wanted: number; email: string | null }>();
    // `available`: whether the choice means anything, so a client can leave it out where no email could reach them.
    return json({ ok: true, email: row?.wanted === 1, available: !!row?.email && (await resolveConfig(env)).EMAIL_PROVIDER !== "off" });
  }
  if (url.pathname === "/notifications/me" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    let body: { email?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const email = body?.email;
    if (typeof email !== "boolean") return json({ ok: false, error: "email must be true or false" }, 400);
    await env.DB.prepare(`UPDATE users SET email_notices = ? WHERE id = ?`).bind(email ? 1 : 0, auth.userId).run();
    return json({ ok: true, email });
  }

  // GET /notifications/email (admin): which secret or binding each provider still needs. The settings are in GET /config.
  if (url.pathname === "/notifications/email" && request.method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    return json({ ok: true, missing: await missingForEmail(env) });
  }

  // POST /notifications/email/test (admin): one message to the caller's own address. The body is ignored.
  if (url.pathname === "/notifications/email/test" && request.method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    return sendTestEmail(env, auth.userId);
  }

  return null;
}

/** One test message to this person's own address, at most one a minute. Every refusal comes before the minute is used. */
export async function sendTestEmail(env: Env, userId: string): Promise<Response> {
  const config = await resolveConfig(env);
  if (config.EMAIL_PROVIDER === "off") return json({ ok: false, error: "Email is off. Choose a provider first", code: "email_off" }, 400);
  const me = await env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(userId).first<{ email: string | null }>();
  if (!me?.email) return json({ ok: false, error: "Your account has no email address", code: "no_email" }, 400);
  const missing = (await missingForEmail(env))[config.EMAIL_PROVIDER as "resend" | "smtp2go" | "cloudflare"];
  if (missing) {
    const why = missing === "EMAIL" ? null : await whyUnreadable(env, missing as "RESEND_API_KEY" | "SMTP2GO_API_KEY");
    return json({ ok: false, error: `The email provider is not ready: ${why ?? `${missing} is not set`}`, code: "email_not_ready" }, 400);
  }
  if (!await mayTest(env, "email", userId)) return json({ ok: false, error: "Wait a minute before sending another test", code: "too_soon" }, 429);
  const text = "Email notices from your Brain Locker are working.";
  const result = await sendEmail(env, config, {
    to: me.email, subject: "Brain Locker test message", text, html: `<p>${text}</p>`, id: crypto.randomUUID(),
  });
  return result.ok ? json({ ok: true }) : json({ ok: false, error: result.error, code: "test_failed" }, 502);
}
