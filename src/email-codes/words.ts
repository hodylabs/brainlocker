/** The words of the sign-in pages for a code and of its mail. They are made by the Worker, without js/i18n.js, so both languages are here. */
import { escapeHtml } from "../oauth/pages";

const en = {
  lang: "en",
  title: "Sign in with a code", about: "Type the email address of your account. We send a code to it.", email: "Email address", send: "Send me a code",
  sent: "If that address can sign in here, a code is on its way. It works for 10 minutes, in this browser only.", code: "Code from the email", signIn: "Sign in",
  again: "Send a new code", others: "Other ways to sign in",
  noMail: "No email? Look in the spam folder. A code comes only if you confirmed your address here before. Otherwise sign in another way, or ask an admin for a new invite. The owner signs in with a passkey, single sign-on or the setup page.",
  badAddress: "Type an email address.", wrong: "That is not the code. Check it and try again.", over: "This code is used up or too old. Ask for a new one.",
  busy: "Too many codes were asked for. Try again later, or sign in another way.",
  notNow: "Codes cannot be sent right now. Sign in another way, or ask an admin for a new invite. The owner can use the setup page.",
  off: "Codes by email are not used here. Sign in another way.",
  mailDashboard: "is your code to open the dashboard of the Brain Locker at", mailApp: "is your code to connect an AI app to the Brain Locker at",
  mailConfirm: "is your code to confirm this address for the Brain Locker at", subject: "Your code for",
  mailRules: "It works once, for 10 minutes, and only where you asked for it. Nobody from Brain Locker and none of your admins ever asks you for this code: do not pass it on.",
  mailIgnore: "If you did not ask for it, ignore this email. Nobody gets in without the code.",
};
export type Words = typeof en;
const it: Words = {
  lang: "it",
  title: "Accedi con un codice", about: "Scrivi l’indirizzo email del tuo account. Ti inviamo un codice.", email: "Indirizzo email", send: "Inviami un codice",
  sent: "Se quell’indirizzo può accedere qui, un codice è in arrivo. Vale 10 minuti, solo in questo browser.", code: "Codice ricevuto per email", signIn: "Accedi",
  again: "Invia un nuovo codice", others: "Altri modi per accedere",
  noMail: "Nessuna email? Guarda nella posta indesiderata. Il codice arriva solo se hai già confermato qui il tuo indirizzo. Altrimenti accedi in un altro modo, o chiedi un nuovo invito a un amministratore. Il proprietario accede con una passkey, con il single sign-on o dalla pagina di configurazione.",
  badAddress: "Scrivi un indirizzo email.", wrong: "Il codice non è questo. Controllalo e riprova.", over: "Questo codice è già usato o scaduto. Chiedine uno nuovo.",
  busy: "Sono stati chiesti troppi codici. Riprova più tardi, o accedi in un altro modo.",
  notNow: "Al momento non si possono inviare codici. Accedi in un altro modo, o chiedi un nuovo invito a un amministratore. Il proprietario può usare la pagina di configurazione.",
  off: "Qui non si usano codici via email. Accedi in un altro modo.",
  mailDashboard: "è il tuo codice per aprire la dashboard del Brain Locker su", mailApp: "è il tuo codice per collegare un’app di IA al Brain Locker su",
  mailConfirm: "è il tuo codice per confermare questo indirizzo per il Brain Locker su", subject: "Il tuo codice per",
  mailRules: "Vale una volta sola, per 10 minuti, e solo dove l’hai chiesto. Nessuno di Brain Locker e nessun tuo amministratore ti chiederà mai questo codice: non darlo a nessuno.",
  mailIgnore: "Se non l’hai chiesto, ignora questa email. Senza il codice nessuno entra.",
};

/** The dashboard's own choice first (`lang` in the address), then the browser's. */
export function wantsItalian(request: Request): boolean {
  const wanted = new URL(request.url).searchParams.get("lang") ?? request.headers.get("Accept-Language") ?? "";
  return /^it\b/i.test(wanted.trim());
}
export const wordsFor = (request: Request): Words => (wantsItalian(request) ? it : en);

export type MailFor = "dashboard" | "app" | "confirm";

/** No link: programs that check mail open links, and nothing here signs anybody in by being opened. No name of the AI app: whoever registers one makes it up. */
export function codeMail(words: Words, why: MailFor, code: string, host: string): { subject: string; text: string; html: string } {
  const lines = [`${{ dashboard: words.mailDashboard, app: words.mailApp, confirm: words.mailConfirm }[why]} ${host}.`, words.mailRules, words.mailIgnore];
  return {
    subject: `${words.subject} ${host}`, text: `${code}\n${lines.join("\n\n")}`,
    html: `<p style="font-size:24px;letter-spacing:3px"><strong>${code}</strong></p>${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("")}`,
  };
}
