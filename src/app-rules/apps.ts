/**
 * Which AI app a connection belongs to, for the owner's rules (src/app-rules/routes.ts). Told by the host its sign-in went
 * back to, checked when it was approved, and never by the name an app gives itself. This file imports nothing that runs,
 * because src/lib/identity.ts builds its SQL from it when it loads.
 */

/** Everything that goes back to the person's own computer, or connects with a token: nobody can tell those apart. "@" is in no host name. */
export const ON_A_COMPUTER = "@computer";
/** Connections from before the OAuth library kept the address. */
export const NO_ADDRESS = "@unknown";

const LOOPBACK = /^(localhost|.+\.localhost|0\.0\.0\.0|127\.\d+\.\d+\.\d+|\[::1?\]|\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\])$/;

/** The host alone, so neither a port nor a trailing dot makes it another app. */
export function appOf(redirectUri: string | undefined): string {
  if (!redirectUri || !URL.canParse(redirectUri)) return NO_ADDRESS;
  const { protocol, hostname } = new URL(redirectUri);
  if (protocol !== "https:" && protocol !== "http:") return ON_A_COMPUTER;
  const host = hostname.replace(/\.$/, "");
  return LOOPBACK.test(host) ? ON_A_COMPUTER : host;
}

/** What the owner names in a rule, as it is kept, or null. */
export function appNamed(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value === ON_A_COMPUTER || value === NO_ADDRESS) return value;
  const host = value.trim().toLowerCase();
  return host.length <= 253 && /^[^/\\?#@:\s]+$|^\[[0-9a-f:.]+\]$/.test(host) && appOf(`https://${host}`) === host ? host : null;
}

/** Only hosts their makers name in their own instructions, and only the whole host: claude.ai.example.com is not Claude. */
const MAKERS: Record<string, string> = {
  "claude.ai": "Claude (Anthropic)", "claude.com": "Claude (Anthropic)", "chatgpt.com": "ChatGPT (OpenAI)", "www.cursor.com": "Cursor", "vscode.dev": "VS Code (Microsoft)",
};
export const appKind = (app: string) => (app === ON_A_COMPUTER ? "computer" : app === NO_ADDRESS ? "unknown" : "site");
export const appName = (app: string): string =>
  app === ON_A_COMPUTER ? "Apps on a computer" : app === NO_ADDRESS ? "Older connections without an address" : Object.hasOwn(MAKERS, app) ? MAKERS[app] : app;

export type AppRule = "read-only" | "blocked";
/** One row of sign_in_state for each app that has a rule. No row: allowed. */
export const APP_RULE = "APP_RULE:";

/** Every rule, and when the person `u` last used each app. In the reads of whoever is on /mcp, so it costs no statement. ";" comes after ":". */
export const APPS_SELECT =
  `(SELECT json_group_object(substr(r.name, ${APP_RULE.length + 1}), r.value) FROM sign_in_state r WHERE r.name >= '${APP_RULE}' AND r.name < 'APP_RULE;') AS appRules,` +
  ` (SELECT json_group_object(a.app, a.last_used_at) FROM app_use a WHERE a.user_id = u.id) AS appsUsed`;

export interface Apps { rules: Record<string, AppRule>; used: Record<string, number> }
export const appsFrom = (row: { appRules?: string | null; appsUsed?: string | null }): Apps | undefined =>
  row.appRules == null ? undefined : { rules: JSON.parse(row.appRules), used: JSON.parse(row.appsUsed ?? "{}") };
