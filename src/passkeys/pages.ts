import type { InviteWords } from "../oauth/invite-words";
import { escapeHtml, oauthPageHtml, SIGN_IN_HEADERS, wayHtml, type SignInWay } from "../oauth/pages";

/** The other sign-in pages run no script. A passkey needs one: ours only, talking to this Worker only. */
export const PASSKEY_PAGE_HEADERS = {
  ...SIGN_IN_HEADERS,
  "Content-Security-Policy": `${SIGN_IN_HEADERS["Content-Security-Policy"]}; script-src 'self'; connect-src 'self'`,
};

const SCRIPTS = `<script src="/js/passkey-ceremony.js"></script><script src="/js/passkey-page.js"></script>`;

/** Behind an invite link, with the `other` ways to take it. public/js/passkey-page.js does the work and takes the invite from the address. */
export const invitePageHtml = (words: InviteWords, name: string, child = false, invite = "", other: SignInWay[] = []): string => oauthPageHtml(`Brain Locker: ${words.passkey}`, `
    <h1>${words.passkey}</h1>
    <p>${words.passkeyAbout}</p>
    <p style="margin-bottom:12px;overflow-wrap:anywhere">${words.account}: <strong>${escapeHtml(name)}</strong></p>
    ${child ? `<p style="margin-bottom:12px">${words.kind}: <strong>${words.child}</strong></p>` : ""}
    <form id="passkey-form" data-step="invite"><button type="submit">${words.passkey}</button></form>
    ${other.length ? `<p class="auth-hint" style="margin:0 0 14px">${words.instead}</p>${other.map((way) => wayHtml(way, [["invite", invite]])).join("")}` : ""}
    <div class="auth-error" id="passkey-error" role="alert"></div>
    ${SCRIPTS}`, words.lang);

/** Before connecting an AI tool. The answer goes to /sign-in/passkey/tool with the tool's request, which is read again there. */
export const toolPageHtml = (query: URLSearchParams): string => oauthPageHtml("Brain Locker: sign in", `
    <h1>Sign in</h1>
    <p>Sign in with your passkey. You will see what is asking for access before anything is connected.</p>
    <form id="passkey-form" data-step="tool" method="POST" action="/sign-in/passkey/tool?${escapeHtml(query.toString())}">
      <input type="hidden" name="response" id="passkey-response" />
      <button type="submit">Sign in with a passkey</button>
    </form>
    <div class="auth-error" id="passkey-error" role="alert"></div>
    ${SCRIPTS}`);

/**
 * GET /setup: where the owner uses SETUP_CODE. It says the same whether one is set or not. The field has no name, so a
 * browser that runs no script cannot put the code in an address. `others`: there is something to end.
 */
export const setupPageHtml = (others: boolean): string => oauthPageHtml("Brain Locker: set up your sign-in", `
    <div id="setup-start" style="width:100%">
      <h1>Set up your sign-in</h1>
      <p style="margin:0 auto 16px">For the owner of this Brain Locker. Enter the value of the <strong>SETUP_CODE</strong> secret you set in Cloudflare. It makes one passkey on this device and signs you in.</p>
      <p style="margin:0 auto 16px"><strong>No code yet?</strong> Let your password manager make a random password of at least 32 characters. In the Cloudflare dashboard, open this Worker, then Settings &gt; Variables and Secrets, and add it as a secret named SETUP_CODE. Wait two minutes, then enter it here.</p>
      <p style="margin:0 auto 24px">If this Brain Locker requires single sign-on, that is turned off, so that your passkey works. Your notes, people and other settings stay as they are.</p>
      <form id="passkey-form" data-step="setup" method="POST" action="/setup">
        <label for="setup-code" class="auth-hint">Setup code</label>
        <input type="password" id="setup-code" autocomplete="off" required autofocus />
        ${others ? `<label class="auth-hint" style="display:flex;gap:10px;align-items:flex-start;text-align:left;padding:8px 0">
          <input type="checkbox" id="setup-end-others" style="width:20px;height:20px;flex:none" />
          <span><strong>Somebody else may have got in: end everything else of mine</strong>. Leave this off if you only lost a device. It ends my other passkeys, my link to single sign-on or Google, open sessions, invites I made, connected AI tools, export tokens and script keys, so jobs that use a script key stop until you give them a new one. The AUTH_TOKEN you have now stops working too: to use one again, set a value never used here before. Afterwards also check your people, webhooks and account sync, which stay.</span>
        </label>` : ""}
        <button type="submit">Create your passkey</button>
      </form>
      <div class="auth-error" id="passkey-error" role="alert"></div>
    </div>
    <div id="setup-done" style="width:100%" hidden>
      <h1 tabindex="-1" style="outline:none">You are signed in</h1>
      <button type="button" id="setup-open" style="margin-top:15px">Open Brain Locker</button>
      <p id="setup-wait" role="status" style="margin:12px auto 0"></p>
      <p id="setup-key-missing" style="margin:12px auto 0" hidden><strong>Passkeys cannot sign in yet</strong>, because the key that protects values saved here cannot be read. Do this before you sign out: open Settings &gt; Sign-in and choose <strong>Reset saved keys</strong>. Single sign-on and email values saved in Settings, team webhooks and connected apps then have to be entered or connected again.</p>
      <p id="setup-delete-code" style="margin:12px auto 0" hidden><strong>Now delete the SETUP_CODE secret</strong> in the Cloudflare dashboard: open this Worker, then Settings &gt; Variables and Secrets. The code is used up, but it would work again if the database were ever turned back to an earlier moment.</p>
      <p style="margin:12px auto 0">Next, add a passkey on a second device in Settings &gt; Sign-in &gt; Your passkeys.</p>
    </div>
    ${SCRIPTS}`);
