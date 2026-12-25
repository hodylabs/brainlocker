import { resolveConfig } from "../config";
import type { Env } from "../env";
import { hashToken } from "../lib/identity";
import { missingForEmail, sendEmail } from "../notify/email";
import { mayTest } from "../notify/outbox";
import { escapeHtml } from "../oauth/pages";
import { addressConfirmedSql } from "./address";
import { mayTellOldAddress, mayTellSignInAdded, mailReady } from "./codes";

/** Tells the address an account had until now: each once a minute at most, and five an hour for one account. No name in it, and never a reason to fail the change. */
export async function tellOldAddress(env: Env, userId: string, old: string, host: string): Promise<void> {
  try {
    const config = await resolveConfig(env);
    if (config.EMAIL_PROVIDER === "off" || (await missingForEmail(env))[config.EMAIL_PROVIDER as "resend" | "smtp2go" | "cloudflare"]) return;
    if (!(await mayTest(env, "email", `address:${userId}:${await hashToken(old.toLowerCase())}`)) || !(await mayTellOldAddress(env, userId))) return;
    const lines = [
      `The email address of your account in the Brain Locker at ${host} was changed. It was this one.`,
      "Mail about that account does not come here any more, and this address cannot sign in to it.",
      "If you did not expect this, tell the person who runs that Brain Locker.",
    ];
    const sent = await sendEmail(env, config, {
      to: old, subject: `Your email address was changed at ${host}`, id: crypto.randomUUID(), text: lines.join("\n\n"),
      html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
    });
    if (!sent.ok) console.error("The old address could not be told of a change:", sent.error);
  } catch (e) {
    console.error("The old address could not be told of a change:", e);
  }
}

const ADDED = {
  en: {
    passkey: "a passkey", google: "a Google account", sso: "single sign-on",
    subject: (host: string) => `A new way to sign in was added at ${host}`,
    lines: (what: string, host: string) => [
      `Your account in the Brain Locker at ${host} has a new way to sign in: ${what}.`,
      "If this was you, there is nothing to do.",
      "If it was not you, open your Brain Locker the way you always do, remove it, and tell the person who runs it.",
    ],
  },
  it: {
    passkey: "una passkey", google: "un account Google", sso: "il single sign-on",
    subject: (host: string) => `Un nuovo modo per accedere a ${host}`,
    lines: (what: string, host: string) => [
      `Il tuo account nel Brain Locker su ${host} ha un nuovo modo per accedere: ${what}.`,
      "Se sei stato tu, non devi fare niente.",
      "Se non sei stato tu, apri il tuo Brain Locker come fai di solito, toglilo e avvisa chi lo gestisce.",
    ],
  },
};
/**
 * Tells a person at their own confirmed address that a way to sign in was added to their account. Nobody else can be mailed with it, and
 * one account gets ten a day at most. No link in it, no name, and never a reason to fail the sign-in. The dashboard says it as well.
 */
export async function tellSignInAdded(env: Env, userId: string, way: "passkey" | "google" | "sso", host: string, italian: boolean): Promise<void> {
  try {
    const config = await resolveConfig(env);
    if (!(await mailReady(env, config))) return;
    const to = (await env.DB.prepare(`SELECT u.email FROM users u WHERE u.id = ? AND ${addressConfirmedSql("u")}`).bind(userId).first<{ email: string }>())?.email;
    if (!to || !(await mayTellSignInAdded(env, userId))) return;
    const words = ADDED[italian ? "it" : "en"];
    const lines = words.lines(words[way], host);
    const sent = await sendEmail(env, config, {
      to, subject: words.subject(host), id: crypto.randomUUID(), text: lines.join("\n\n"), html: lines.map((line) => `<p>${escapeHtml(line)}</p>`).join(""),
    });
    if (!sent.ok) console.error("A person could not be told of a new sign-in:", sent.error);
  } catch (e) {
    console.error("A person could not be told of a new sign-in:", e);
  }
}
