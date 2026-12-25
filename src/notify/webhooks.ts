import type { Env } from "../env";
import { TeamAdminError } from "../lib/team-admin";
import { hmacSha256 } from "../push/crypto";
import { hostProblem, plainHost, requestLimits, resultOf } from "./request";
import { open, openingKey, seal, sealingKey } from "./secret-box";
import { describe, plain, withoutLink } from "./text";
import type { SendResult, WebhookMessage } from "./types";

export const WEBHOOK_FORMATS = ["teams", "google_chat", "discord", "generic"] as const;
export type WebhookFormat = (typeof WEBHOOK_FORMATS)[number];

const SUPPRESS_EMBEDS = 1 << 2;
/** Discord may refuse a request that does not name its client this way. */
const DISCORD_USER_AGENT = "DiscordBot (https://github.com/hodylabs/brainlocker, 1.0)";
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);

/** A backslash is how Discord shows a formatting character as itself. The space after @ stops it reading as a mention. */
const discordName = (name: string) => name.replace(/[\\*_~`|[\]()<:]/g, "\\$&").replace(/@/g, `@${ZERO_WIDTH_SPACE}`);

/** Google Chat has no documented way to escape a character, so the ones that format, link or mention are swapped for lookalikes. */
const CHAT_LOOKALIKES: Record<string, string> = { "*": "∗", "_": "＿", "~": "∼", "`": "ˋ", "<": "‹", ">": "›", "://": ": //" };
const googleChatName = (name: string) => name.replace(/[*_~`<>]|:\/\//g, (c) => CHAT_LOOKALIKES[c]);

const withLink = (text: string, url: string) => url ? `${text}\n${url}` : text;

export function formatWebhook(format: WebhookFormat, notice: WebhookMessage): unknown {
  switch (format) {
    case "teams":
      return {
        type: "message",
        attachments: [{
          contentType: "application/vnd.microsoft.card.adaptive",
          contentUrl: null,
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.2",
            // A RichTextBlock, because a TextBlock would read Markdown in a name.
            body: [{ type: "RichTextBlock", inlines: [{ type: "TextRun", text: describe(notice, withoutLink) }] }],
            ...(notice.url ? { actions: [{ type: "Action.OpenUrl", title: "Open the dashboard", url: notice.url }] } : {}),
          },
        }],
      };
    case "google_chat":
      return { text: withLink(describe(notice, googleChatName), notice.url) };
    case "discord":
      return { content: withLink(describe(notice, discordName), notice.url), allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS };
    case "generic":
      return {
        ...notice, teamName: plain(notice.teamName), text: describe(notice),
        ...(notice.type === "approval_waiting" ? { requesterName: plain(notice.requesterName) } : {}),
      };
  }
}

/** Hex HMAC-SHA256 of `<timestamp>.<body>`. */
export async function signWebhook(key: string, timestamp: string, body: string): Promise<string> {
  const utf8 = new TextEncoder();
  const mac = await hmacSha256(utf8.encode(key), utf8.encode(`${timestamp}.${body}`));
  return [...mac].map(b => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The hosts each app gives its addresses on, so a pasted address goes to the app that was picked and nowhere else.
 * Teams: learn.microsoft.com/power-automate/ip-address-configuration, "When an HTTP request is received".
 */
const APP_HOSTS: Partial<Record<WebhookFormat, RegExp>> = {
  teams: /\.(api\.powerplatform\.com|api\.(gov|high)\.powerplatform\.microsoft\.us|api\.appsplatform\.us|api\.powerplatform\.partner\.microsoftonline\.cn|logic\.azure\.(com|us|cn))$/,
  google_chat: /^chat\.googleapis\.com$/,
  discord: /^((ptb|canary)\.)?discord(app)?\.com$/,
};

/**
 * A webhook address this Worker will post to: https, a public-looking host name, no IP address,
 * no user name, and one of the app's own hosts. It cannot know what the name resolves to; Cloudflare refuses private ranges
 * at connect time.
 */
export function parseWebhookUrl(raw: string, format: WebhookFormat = "generic"): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new TeamAdminError(400, "That is not a web address", "address_invalid"); }
  if (url.protocol !== "https:") throw new TeamAdminError(400, "The address must start with https://", "address_https");
  if (url.username || url.password) throw new TeamAdminError(400, "The address cannot contain a user name or password", "address_login");
  const problem = hostProblem(url);
  if (problem) throw new TeamAdminError(400, `The address ${problem}`, "address_private");
  const host = plainHost(url);
  if (APP_HOSTS[format]?.test(host) === false) throw new TeamAdminError(400, "That is not an address from the app you picked. Copy the webhook address again, or pick the right app", "wrong_app");
  return url;
}

/** The stored form of a webhook's two secrets, each bound to this row and its own column. For `key_id` see sealingKey. */
export async function sealWebhook(
  env: Env, id: string, secrets: { url: string; signingKey: string }, format?: WebhookFormat,
): Promise<{ url_sealed: string; url_hint: string; signing_key_sealed: string; key_id: string | null }> {
  const url = parseWebhookUrl(secrets.url, format);
  const { key, keyId } = await sealingKey(env);
  return {
    url_sealed: await seal(env, url.href, `${id}:url`, key),
    url_hint: url.hostname,
    signing_key_sealed: await seal(env, secrets.signingKey, `${id}:signing_key`, key),
    key_id: keyId,
  };
}

export interface Webhook { id: string; team_id: string; format: WebhookFormat; url_sealed: string; signing_key_sealed: string }

/** Webhooks by their own IDs, or all of these teams'. */
export async function loadWebhooks(env: Env, by: "id" | "team", ids: string[]): Promise<Webhook[]> {
  if (!ids.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT id, team_id, format, url_sealed, signing_key_sealed FROM team_webhooks
      WHERE ${by === "id" ? "id" : "team_id"} IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids)).all<Webhook>();
  return results ?? [];
}

/** Posts one notice. `deliveryId` is the same on every try, so a receiver can ignore a repeat. The answer's body is never read. */
export async function sendWebhook(env: Env, hook: Webhook, notice: WebhookMessage, deliveryId: string): Promise<SendResult> {
  const body = JSON.stringify(formatWebhook(hook.format, notice));
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-SB-Delivery": deliveryId };
  let url: URL;
  try {
    const key = await openingKey(env);
    url = parseWebhookUrl(await open(env, hook.url_sealed, `${hook.id}:url`, key), hook.format);
    if (hook.format === "generic") {
      const timestamp = String(Math.floor(Date.now() / 1000));
      headers["X-SB-Timestamp"] = timestamp;
      headers["X-SB-Signature"] = await signWebhook(await open(env, hook.signing_key_sealed, `${hook.id}:signing_key`, key), timestamp, body);
    }
  } catch (e) {
    // 503: the settings key is not visible here yet (src/settings/secrets.ts), so a later try can open it.
    if (e instanceof TeamAdminError) return { ok: false, retry: e.status === 503, error: e.message };
    throw e;
  }
  if (hook.format === "discord") headers["User-Agent"] = DISCORD_USER_AGENT;

  let response: Response;
  // The error is dropped, not logged: it can name the address.
  try { response = await fetch(url.href, { method: "POST", headers, body, ...requestLimits() }); } catch { return resultOf(null); }
  await response.body?.cancel().catch(() => {});
  return resultOf(response.status);
}
