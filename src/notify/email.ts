import type { Env } from "../env";
import { EMAIL_ADDRESS, EMAIL_SENDER, type Config } from "../config";
import { hashToken } from "../lib/identity";
import { escapeHtml } from "../oauth/pages";
import { getSetting, getSettings } from "../settings/secrets";
import { REQUEST_TIMEOUT_MS, requestLimits, resultOf } from "./request";
import { describe, plain, unlinked } from "./text";
import { isFamilyNotice, type Notice, type SendResult } from "./types";

/** `id` is the same on every try of one message, for providers that use it to send only once. */
export interface EmailMessage { to: string; subject: string; text: string; html: string; id: string }

const stop = (error: string): SendResult => ({ ok: false, retry: false, error });

/** The error names Resend documents. Any other value is dropped, so an answer cannot put a key or an address in our records. */
const RESEND_ERRORS = new Set([
  "validation_error", "missing_api_key", "restricted_api_key", "suspended_api_key", "invalid_permission", "not_found", "method_not_allowed",
  "invalid_idempotency_key", "invalid_idempotent_request", "concurrent_idempotent_requests", "missing_required_field", "invalid_parameter",
  "rate_limit_exceeded", "daily_quota_exceeded", "monthly_quota_exceeded", "application_error", "service_unavailable",
]);

interface Answer { status: number | null; body: any }

async function post(url: string, headers: Record<string, string>, body: unknown): Promise<Answer> {
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "brainlocker", ...headers },
      body: JSON.stringify(body),
      ...requestLimits(),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    // The error is dropped, not logged: it can hold what was sent.
    return { status: null, body: null };
  }
}

function failure(provider: string, { status }: Answer, code: string | null): SendResult {
  const result = resultOf(status);
  const error = status === null ? "No answer" : code ? `${code} (HTTP ${status})` : `HTTP ${status}`;
  return { ok: false, retry: !result.ok && result.retry, error: `${provider}: ${error}` };
}

async function sendWithResend(env: Env, from: string, message: EmailMessage): Promise<SendResult> {
  const apiKey = await getSetting(env, "RESEND_API_KEY");
  if (!apiKey) return stop("The RESEND_API_KEY secret is missing");
  const body = { from, to: [message.to], subject: message.subject, text: message.text, html: message.html };
  // Resend refuses a key it has seen with another body, so a changed sender or address makes a new key.
  const key = await hashToken(`${message.id}.${JSON.stringify(body)}`);
  const answer = await post("https://api.resend.com/emails", { Authorization: `Bearer ${apiKey}`, "Idempotency-Key": key }, body);
  const ok = answer.status !== null && resultOf(answer.status).ok;
  if (ok && typeof answer.body?.id === "string") return { ok: true };
  const name = RESEND_ERRORS.has(answer.body?.name) ? answer.body.name as string : null;
  const result = failure("Resend", answer, name);
  // Still sending the first try, or an answer we could not read: the key makes another try safe.
  if (!result.ok && (name === "concurrent_idempotent_requests" || (ok && !name))) return { ...result, retry: true };
  return result;
}

async function sendWithSmtp2go(env: Env, from: string, message: EmailMessage): Promise<SendResult> {
  const apiKey = await getSetting(env, "SMTP2GO_API_KEY");
  if (!apiKey) return stop("The SMTP2GO_API_KEY secret is missing");
  const answer = await post("https://api.smtp2go.com/v3/email/send",
    { "X-Smtp2go-Api-Key": apiKey },
    // fastaccept would answer before the message is accepted, without the counts checked below.
    { sender: from, to: [message.to], subject: message.subject, text_body: message.text, html_body: message.html, fastaccept: false });
  const data = answer.body?.data;
  const code = typeof data?.error_code === "string" && /^E_ApiResponseCodes\.[A-Z_]{1,60}$/.test(data.error_code) ? data.error_code as string : null;
  if (answer.status === null || !resultOf(answer.status).ok || code) return failure("SMTP2GO", answer, code);
  // No retry: it answered, and it has no way to recognise a message it already has.
  return data?.succeeded === 1 && data.failed === 0 ? { ok: true } : stop("SMTP2GO did not accept the message");
}

/** Codes that can clear up by themselves. The rest need someone to change something. */
const CLOUDFLARE_RETRIES = new Set(["E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR", "E_EMAIL_SENDING_NOT_READY"]);

async function sendWithCloudflare(env: Env, from: string, message: EmailMessage): Promise<SendResult> {
  if (!env.EMAIL) return stop("The EMAIL binding is missing");
  const [, name, email] = EMAIL_SENDER.exec(from)!;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      env.EMAIL.send({ from: name ? { name, email } : from, to: message.to, subject: message.subject, text: message.text, html: message.html }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), REQUEST_TIMEOUT_MS); }),
    ]);
    return { ok: true };
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string" && /^E_[A-Z_]{1,60}$/.test(code)) return { ok: false, retry: CLOUDFLARE_RETRIES.has(code), error: `Cloudflare: ${code}` };
    // A TypeError is how the binding refuses a malformed message.
    if (e instanceof TypeError) return stop("Cloudflare refused the message");
    return { ok: false, retry: true, error: "Cloudflare: No answer" };
  } finally {
    clearTimeout(timer);
  }
}

/** Sends through the one configured provider. A failure never moves to another. */
export async function sendEmail(env: Env, config: Readonly<Config>, message: EmailMessage): Promise<SendResult> {
  const provider = config.EMAIL_PROVIDER;
  if (provider === "off") return stop("Email is off");
  if (!EMAIL_SENDER.test(config.EMAIL_FROM)) return stop("The sender address is not set");
  if (!EMAIL_ADDRESS.test(message.to)) return stop("The recipient has no usable address");
  const safe = { ...message, subject: plain(message.subject) };
  switch (provider) {
    case "resend": return sendWithResend(env, config.EMAIL_FROM, safe);
    case "smtp2go": return sendWithSmtp2go(env, config.EMAIL_FROM, safe);
    case "cloudflare": return sendWithCloudflare(env, config.EMAIL_FROM, safe);
    default: return stop("That email provider is not known");
  }
}

/** What each provider still needs before it can send, by name. Null for one that is ready. */
export async function missingForEmail(env: Env) {
  const keys = await getSettings(env, ["RESEND_API_KEY", "SMTP2GO_API_KEY"]);
  return {
    resend: keys.RESEND_API_KEY ? null : "RESEND_API_KEY",
    smtp2go: keys.SMTP2GO_API_KEY ? null : "SMTP2GO_API_KEY",
    cloudflare: env.EMAIL ? null : "EMAIL",
  };
}

/** Enough to know a locker or a person by, in a subject that a mail app shows whole. The text has the full name. */
const MAX_SUBJECT_NAME = 40;
const inSubject = (value: string) => {
  const name = [...plain(value)];
  return unlinked(name.length > MAX_SUBJECT_NAME ? `${name.slice(0, MAX_SUBJECT_NAME - 1).join("").trimEnd()}…` : name.join(""));
};

const HOW_TO_STOP = "You can turn these emails off in the dashboard's menu, under Notifications.";

export function noticeEmail(notice: Notice): Pick<EmailMessage, "subject" | "text" | "html"> {
  const team = isFamilyNotice(notice) ? "" : inSubject(notice.teamName) || "your team";
  const subject = isFamilyNotice(notice)
    ? `Family Controls: ${notice.type === "family_weekly" ? "the week of" : "an alert about"} ${inSubject(notice.childName) || "your child"}`
    : notice.type === "odd_activity" ? "Odd activity in Brain Locker"
    : notice.type === "leavers_on" ? "What happens to My Locker when somebody is removed"
    : notice.type === "backup_failing" ? "The backup to your own storage is not working" : notice.type === "approval_result"
    ? `Your memory was ${notice.result === "approved" ? "approved" : "not approved"} for ${team}`
    : notice.type === "owner_visit" ? `The owner of this Brain Locker ${notice.some ? "got notes from" : notice.left ? "is no longer in" : "can now read"} ${team}`
    : notice.type === "retention_set" ? `How long notes are kept in ${team}`
    : `${notice.type === "approval_reminder" ? "Still waiting" : "Waiting"} for approval in ${team}`;
  return {
    subject: plain(subject),
    text: describe(notice, unlinked) + (notice.url ? `\n\n${notice.url}` : "") + `\n\n${HOW_TO_STOP}`,
    html: `<p>${describe(notice, (name) => escapeHtml(unlinked(name)))}</p>` + (notice.url ? `<p><a href="${escapeHtml(notice.url)}">Open the dashboard</a></p>` : "") + `<p>${HOW_TO_STOP}</p>`,
  };
}

/** The addresses of these people, by user ID: active, and not turned off by them. None while email is off. */
export async function loadAddresses(env: Env, config: Readonly<Config>, userIds: string[]): Promise<Map<string, string>> {
  if (config.EMAIL_PROVIDER === "off" || !userIds.length) return new Map();
  const { results } = await env.DB.prepare(
    `SELECT id, email FROM users WHERE id IN (SELECT value FROM json_each(?)) AND suspended = 0 AND (removed_at IS NULL OR removed_at = 0)
        AND email_notices = 1 AND COALESCE(email, '') <> ''`,
  ).bind(JSON.stringify(userIds)).all<{ id: string; email: string }>();
  return new Map((results ?? []).map(p => [p.id, p.email]));
}

export const sendEmailNotice = (env: Env, config: Readonly<Config>, address: string, notice: Notice, id: string): Promise<SendResult> =>
  sendEmail(env, config, { to: address, id, ...noticeEmail(notice) });
