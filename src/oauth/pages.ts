import type { InviteWords } from "./invite-words";

const OAUTH_PAGE_STYLES = `
    @font-face { font-family: 'Host Grotesk'; src: url(/fonts/host-grotesk.woff2) format('woff2'); font-weight: 300 800; font-display: swap; }
    @font-face { font-family: 'DM Sans'; src: url(/fonts/dm-sans-400.ttf) format('truetype'); font-weight: 400; font-display: swap; }
    @font-face { font-family: 'DM Sans'; src: url(/fonts/dm-sans-500.ttf) format('truetype'); font-weight: 500; font-display: swap; }
    @font-face { font-family: 'DM Sans'; src: url(/fonts/dm-sans-600.ttf) format('truetype'); font-weight: 600; font-display: swap; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    :root {
      --bg: #faf9f7; --card: #ffffff;
      --ink: #1c1b19; --muted: #57534d; --line: #e3dfd9;
      --action: #b84e00; --action-hover: #963f00; --on-action: #ffffff;
      --focus: #b84e00; --danger: #b42318;
      --font-display: 'Host Grotesk', 'DM Sans', system-ui, sans-serif;
      --font-sans: 'Host Grotesk', 'DM Sans', system-ui, sans-serif;
      --ease: cubic-bezier(0.16, 1, 0.3, 1);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0e0e0d; --card: #161615;
        --ink: #f0ece5; --muted: #a8a299; --line: #3a3733;
        --action: #fd8d27; --action-hover: #ffa24d; --on-action: #1f1206;
        --focus: #fd8d27; --danger: #ff8a7a;
      }
    }
    body { padding: 16px; background: radial-gradient(circle, rgba(120, 48, 0, 0.34) 1px, transparent 1.5px) 0 0 / 9px 9px, radial-gradient(90% 70% at 50% 112%, #fff0cf 0, #ffc983 40%, rgba(253, 141, 39, 0) 100%), #fd8d27; font-family: var(--font-sans); color: var(--ink); min-height: 100vh; display: flex; align-items: center; justify-content: center; }
    .auth-card { width: 100%; max-width: 400px; padding: 40px 32px; background: var(--card); border-radius: 14px; box-shadow: 0 0 0 1px rgba(60, 25, 0, 0.3), 0 30px 60px -18px rgba(90, 35, 0, 0.6); display: flex; flex-direction: column; align-items: center; animation: fade-in 0.5s var(--ease); }
    @keyframes fade-in { from { opacity: 0; } to { opacity: 1; } }
    .brand-lockup { display: block; width: 216px; height: auto; margin-bottom: 28px; }
    h1 { font-family: var(--font-display); font-size: 24px; font-weight: 500; letter-spacing: -0.02em; margin-bottom: 9px; text-align: center; }
    p { font-size: 14px; color: var(--muted); margin-bottom: 18px; text-align: center; line-height: 1.6; max-width: 300px; }
    form { width: 100%; display: flex; flex-direction: column; gap: 11px; margin-bottom: 14px; }
    input { width: 100%; padding: 14px 16px; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; font-family: var(--font-sans); font-size: 15px; color: var(--ink); outline: none; transition: border-color 0.18s, box-shadow 0.18s; }
    input::placeholder { color: var(--muted); }
    button { width: 100%; height: 44px; display: flex; align-items: center; justify-content: center; background: var(--action); color: var(--on-action); border: none; border-radius: 7px; font-family: var(--font-sans); font-size: 15px; font-weight: 600; cursor: pointer; transition: background-color 0.15s var(--ease); }
    button:hover { background: var(--action-hover); }
    form + form button { background: none; color: var(--ink); border: 1px solid var(--muted); }
    form + form button:hover { background: var(--line); }
    button.google { background: #fff; color: #1f1f1f; border: 1px solid #747775; }
    button.google:hover { background: #f2f2f2; }
    .google::before { content: ''; width: 20px; height: 20px; margin-right: 10px; background: url(/google-g.png) center / 40px 40px; }
    :is(input, button):focus-visible { outline: 3px solid var(--focus); outline-offset: 4px; }
    input:focus-visible { outline-offset: 0; }
    .auth-error { font-size: 13px; color: var(--danger); text-align: center; margin-top: 10px; }
    .auth-error:empty { display: none; }
    .auth-hint { font-size: 13px; color: var(--muted); text-align: center; line-height: 1.55; max-width: 340px; }
    .auth-detail { font-size: 12px; color: var(--muted); text-align: center; margin-top: 14px; line-height: 1.45; max-width: 340px; }
    @media (max-width: 767px) {
      input { font-size: 16px; }
      a.auth-hint { display: inline-flex; align-items: center; min-height: 44px; }
    }
`;

export const OAUTH_BRAND_LOCKUP = `<picture>
      <source srcset="/brand-lockup-reverse.png" media="(prefers-color-scheme: dark)" />
      <img class="brand-lockup" src="/brand-lockup.png" alt="Brain Locker" width="216" height="22" />
    </picture>`;

// Ampersand first so the entities introduced below survive later passes.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** For every sign-in response: not framed (so no button can be pressed under another page), kept or leaked. */
export const SIGN_IN_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  // No form-action: it also governs the redirect after a form, which goes to the AI tool's own address.
  "Content-Security-Policy":
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

export function oauthPageHtml(title: string, body: string, lang = "en"): string {
  return `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
  <meta name="theme-color" content="#fd8d27" />
  <link rel="icon" type="image/svg+xml" href="/sb-mark-square.svg" />
  <title>${escapeHtml(title)}</title>
  <style>${OAUTH_PAGE_STYLES}</style>
</head>
<body>
  <div class="auth-card">
    ${OAUTH_BRAND_LOCKUP}
    ${body}
  </div>
</body>
</html>`;
}

/** What a person has to know before an AI tool gets their account. */
export const TOOL_ASKS = "This tool will be able to read and change everything this account can. It chose its own name, so check where it sends you. Only connect it if you just started this yourself.";
const TOOL_WARNING = `${TOOL_ASKS} If not, close this page: nothing is connected until you agree.`;

export type Facts = [string, string][];
const factsHtml = (facts: Facts) =>
  facts.map(([name, value]) => `<p style="margin-bottom:12px;overflow-wrap:anywhere">${escapeHtml(name)}: <strong>${escapeHtml(value)}</strong></p>`).join("\n    ");

// Hosted OAuth login page. Self-contained (no CDN) so auth works in any browser session.
// `tool` says which app asks and where it leads: a right token here approves it at once, without a confirm page.
// `ways` are the other ways to sign in (src/oauth/ways.ts), each sent the AI tool's `query`.
export function loginHtml(tool: Facts, error?: string, ways: SignInWay[] = [], query = new URLSearchParams()): string {
  return oauthPageHtml("Brain Locker", `
    <h1>Brain Locker</h1>
    <p>${TOOL_WARNING}</p>
    ${factsHtml(tool)}
    <p>Enter your Bearer token to connect to your Brain Locker. This is the password you chose when you set up Brain Locker.</p>
    <form method="POST">
      <input type="password" name="password" placeholder="Bearer token (your setup password)" autofocus autocomplete="current-password" />
      <button type="submit">Connect</button>
    </form>
    <div class="auth-error">${error ? escapeHtml(error) : ""}</div>
  ${toolWaysHtml(ways, query)}`);
}

/** The same page while token sign-in is off: only the ways that work, or where to begin when there is none yet. */
export function loginWithoutTokenHtml(error?: string, ways: SignInWay[] = [], query = new URLSearchParams(), onlySso = false): string {
  return oauthPageHtml("Brain Locker", `
    <h1>Brain Locker</h1>
    ${ways.length ? "<p>Sign in to connect this tool to your Brain Locker.</p>"
      : onlySso ? `<p>This Brain Locker requires single sign-on, but it is not set up here or cannot be read right now. The owner can get in with a new setup code, which turns that rule off: <a class="auth-hint" href="/setup">open the setup page</a>.</p>`
      : `<p>Nobody can sign in on this address yet. If this is your Brain Locker, <a class="auth-hint" href="/setup">open the setup page</a>.</p>`}
    ${toolWaysHtml(ways, query)}
    <div class="auth-error">${error ? escapeHtml(error) : ""}</div>`);
}

export interface SignInWay { action: string; label: string; /** Drawn as Google asks for. */ google?: true }

function toolWaysHtml(ways: SignInWay[], query: URLSearchParams): string {
  // `invite` and `return` mean something there, so the tool's address may not supply them.
  const fields = [...query].filter(([name]) => name !== "invite" && name !== "return");
  return ways.map((way) => wayHtml(way, [["return", "oauth"], ...fields])).join("");
}

export function wayHtml({ action, label, google }: SignInWay, fields: [string, string][]): string {
  return `<form action="${action}">
      ${fields.map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}" />`).join("\n      ")}
      <button type="submit"${google ? ' class="google"' : ""}>${label}</button>
    </form>
  `;
}

/** Behind an invite link, where there is more than one provider to choose from. */
export function inviteChoiceHtml(words: InviteWords, name: string, child: boolean, ways: SignInWay[], invite: string): string {
  return oauthPageHtml(`Brain Locker: ${words.choose}`, `
    <h1>${words.choose}</h1>
    <p>${words.chooseAbout}</p>
    ${factsHtml([[words.account, name], ...(child ? [[words.kind, words.child] as [string, string]] : [])])}
    ${ways.map((way) => wayHtml(way, [["invite", invite], ["chosen", "1"]])).join("")}`, words.lang);
}

export function signInErrorHtml(message: string): string {
  return oauthPageHtml("Brain Locker: sign-in", `
    <h1>Not signed in</h1>
    <p class="auth-hint">${escapeHtml(message)}</p>
    <a class="auth-hint" href="/">Open Brain Locker</a>
  `);
}

/** The page between signing in at the provider and anything happening here. Every value is escaped. */
export function confirmHtml(page: { title: string; text: string; facts: Facts; button: string; refuse?: string; secret: string; lang?: string }): string {
  return oauthPageHtml(`Brain Locker: ${page.title}`, `
    <h1>${escapeHtml(page.title)}</h1>
    <p>${escapeHtml(page.text)}</p>
    ${factsHtml(page.facts)}
    <form method="POST" action="/sign-in/confirm">
      <input type="hidden" name="confirm" value="${escapeHtml(page.secret)}" />
      <button type="submit">${escapeHtml(page.button)}</button>${page.refuse ? `
      <button type="submit" name="refuse" value="1" style="background:none;color:var(--ink);border:1px solid var(--muted)">${escapeHtml(page.refuse)}</button>` : ""}
    </form>
  `, page.lang);
}

export function authorizeErrorHtml(hint: string, detail?: string): string {
  const detailBlock = detail
    ? `<p class="auth-detail">${escapeHtml(detail)}</p>`
    : "";
  return oauthPageHtml("Brain Locker: sign-in error", `
    <h1>Could not start sign-in</h1>
    <p class="auth-hint">${escapeHtml(hint)}</p>
    ${detailBlock}
  `);
}

export function authorizeErrorHint(message: string): string {
  if (message.includes("Invalid client") || message.includes("clientId")) {
    return "Your MCP client has a stale OAuth registration. In Cursor: Settings → MCP → remove Brain Locker, add it again, then click Connect.";
  }
  if (message.includes("redirect URI")) {
    return "The redirect URI from your MCP client does not match its registration. Remove and re-add the MCP server in Cursor, then authenticate again.";
  }
  return "Open this page from your MCP client (Cursor, Claude, ChatGPT), not by typing the URL manually.";
}
