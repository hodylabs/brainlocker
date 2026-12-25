import { escapeHtml, oauthPageHtml } from "../oauth/pages";
import type { Words } from "./words";

/** `query`: an AI app's request, which goes along from page to page and is read again from the address each time. */
const pageHtml = (words: Words, body: string, query: string, error = "", hint = words.noMail) => oauthPageHtml(`Brain Locker: ${words.title}`, `
    <h1>${escapeHtml(words.title)}</h1>
    ${error ? `<p class="auth-error" id="code-error" role="alert" style="margin:0 0 14px">${escapeHtml(error)}</p>` : ""}
    ${body}
    ${hint && `<p class="auth-hint">${escapeHtml(hint)}</p>`}
    <a class="auth-hint" href="${query ? escapeHtml(`/oauth/authorize?${query}`) : "/"}">${escapeHtml(words.others)}</a>`, words.lang);

const actionOf = (path: string, words: Words, query: string) => escapeHtml(`${path}?${query ? `return=oauth&${query}` : `lang=${words.lang}`}`);
const field = (label: string, id: string, attributes: string, error: string) => `<label class="auth-hint" for="${id}" style="max-width:none;text-align:left">${escapeHtml(label)}</label>
      <input id="${id}" name="${id}" required autofocus ${attributes}${error ? ' aria-invalid="true" aria-describedby="code-error"' : ""} />`;

export const askPageHtml = (words: Words, query: string, error = "") => pageHtml(words, `<p>${escapeHtml(words.about)}</p>
    <form method="POST" action="${actionOf("/sign-in/code", words, query)}">
      ${field(words.email, "email", 'type="email" autocomplete="email" maxlength="254"', error)}
      <button type="submit">${escapeHtml(words.send)}</button>
    </form>`, query, error);

export const codePageHtml = (words: Words, query: string, error = "") => pageHtml(words, `<p>${escapeHtml(words.sent)}</p>
    <form method="POST" action="${actionOf("/sign-in/code/check", words, query)}">
      ${field(words.code, "code", 'type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="20" spellcheck="false"', error)}
      <button type="submit">${escapeHtml(words.signIn)}</button>
    </form>
    <p style="margin-bottom:14px"><a class="auth-hint" href="${actionOf("/sign-in/code", words, query)}">${escapeHtml(words.again)}</a></p>`, query, error);

export const nothingPageHtml = (words: Words, query: string, why: string) => pageHtml(words, `<p>${escapeHtml(why)}</p>`, query, "", "");
