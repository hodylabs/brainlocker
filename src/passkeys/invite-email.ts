import { resolveConfig } from "../config";
import type { Env } from "../env";
import { invitedAsChildSql } from "../family/members";
import { escapeHtml } from "../oauth/pages";
import { missingForEmail, sendEmail } from "../notify/email";
import { mayTest } from "../notify/outbox";

type Emailed = { emailed: boolean; emailError?: string };

/**
 * Gets ready to send a sign-in invite to `confirmed`, the address the inviter saw, if it is still the one on the person's account: people
 * can change their own, and so can whoever holds their token. Says why not when it cannot, with a code. The text holds
 * no name anybody chose, so an admin's token cannot make this Brain Locker send words of its own.
 */
export async function inviteEmail(env: Env, userId: string, confirmed: string): Promise<{ no: string; code: string } | ((link: string, expiresAt: number) => Promise<Emailed>)> {
  const no = (no: string, code = "email_not_set_up") => ({ no, code });
  const config = await resolveConfig(env);
  if (config.EMAIL_PROVIDER === "off") return no("Email is off. Choose a provider in Settings, Notifications, Email settings");
  const person = await env.DB.prepare(`SELECT email, ${invitedAsChildSql("users.id")} AS child FROM users WHERE id = ?`).bind(userId).first<{ email: string | null; child: number }>();
  const to = person?.email;
  if (!to) return no("This person has no email address here", "no_address");
  if (to.toLowerCase() !== confirmed.trim().toLowerCase()) return no("Their email address is not the one you saw. Reload the page and check it", "address_changed");
  if ((await missingForEmail(env))[config.EMAIL_PROVIDER as "resend" | "smtp2go" | "cloudflare"]) return no("The email provider is not ready");
  if (!(await mayTest(env, "email", `invite:${userId}`))) return no("An invite was emailed less than a minute ago", "invited_just_now");
  return async (link, expiresAt) => {
    const { host } = new URL(link);
    const until = new Date(expiresAt).toISOString().slice(0, 10);
    const lines = [
      `You were invited to sign in to the Brain Locker at ${host}.${person.child ? " It is a child account." : ""}`,
      `The link works once, until ${until}. Whoever opens it first gets this account, so do not forward it.`,
      "If you did not expect this, ignore it.",
    ];
    const result = await sendEmail(env, config, {
      to, subject: `Your sign-in invite for ${host}`, id: crypto.randomUUID(),
      text: `${lines[0]}\n\n${link}\n\n${lines[1]} ${lines[2]}`,
      html: `<p>${escapeHtml(lines[0])}</p><p><a href="${escapeHtml(link)}">Open your invite</a></p><p>${escapeHtml(lines[1])} ${escapeHtml(lines[2])}</p>`,
    });
    return result.ok ? { emailed: true } : { emailed: false, emailError: result.error };
  };
}

/** For an admin, who has the link as well. */
export async function emailInvite(env: Env, userId: string, confirmed: string, link: string, expiresAt: number): Promise<Emailed> {
  const send = await inviteEmail(env, userId, confirmed);
  return typeof send === "function" ? send(link, expiresAt) : { emailed: false, emailError: send.no };
}
