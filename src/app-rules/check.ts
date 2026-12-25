/** The owner's rules for AI apps, on every call to /mcp. whyNotApproved (src/oauth/authorize.ts) asks before a new connection. */
import type { Env } from "../env";
import { json } from "../lib/http";
import type { Identity } from "../lib/identity";
import { appOf, NO_ADDRESS, ON_A_COMPUTER, type AppRule } from "./apps";

export const APP_BLOCKED = "The owner of this Brain Locker does not allow this app. Ask them if you need it.";
const CANNOT_TELL = "Brain Locker cannot tell which app this is right now, and there are rules for apps here. Try again in a moment.";
const DAY_MS = 86_400_000;

/** The app of connections that do not carry it themselves, by "holder:grantId". It never changes. */
const remembered = new Map<string, string>();

/** Where approving this connection led, for one made before approveTool kept it. Null when it cannot be read. */
async function appOfGrant(env: Env, grant: string): Promise<string | null> {
  const known = remembered.get(grant);
  if (known) return known;
  const stored = await env.OAUTH_KV.get<{ redirectUri?: string }>(`grant:${grant}`, { type: "json" }).catch(() => null);
  if (!stored) return null;
  // Never the app's own list of addresses: it holds several hosts (src/oauth/register.ts) and says nothing about this connection.
  const app = stored.redirectUri ? appOf(stored.redirectUri) : NO_ADDRESS;
  if (remembered.size >= 1000) remembered.clear();
  remembered.set(grant, app);
  return app;
}

/**
 * What this call may do: a response that refuses it, or whether it may only read. `made`: what the connection carries, and
 * which one it is. A plain token went through no approval, so it counts as an app on a computer.
 *
 * A blocked app gets no 401, and its connection is left alone: a 401 makes it drop the connection and sign in again, and
 * unblocking has to bring it back as it was.
 */
export async function applyAppRule(env: Env, ctx: ExecutionContext, auth: Identity, made: { app?: string; grant: string }): Promise<Response | { readOnly: boolean }> {
  const { apps } = auth;
  if (!apps) return { readOnly: false };
  const carried = auth.auth.via === "token" ? ON_A_COMPUTER : made.app;
  const find = async () => carried ?? (await appOfGrant(env, made.grant));
  let rule: AppRule | undefined;
  if (Object.keys(apps.rules).length) {
    const app = await find();
    if (app === null) return json({ ok: false, error: CANNOT_TELL }, 503);
    // Own keys only here and below: "constructor" can be the name of a computer in a network.
    rule = Object.hasOwn(apps.rules, app) ? apps.rules[app] : undefined;
    // Anything but the two known words is a damaged row, and the owner did want a rule there.
    if (rule !== undefined && rule !== "read-only") return json({ ok: false, error: APP_BLOCKED, code: "app_blocked" }, 403);
  }
  if (!carried || !isFresh(apps.used, carried)) {
    ctx.waitUntil(find().then((app) => noteUse(env, auth, app)).catch((e) => console.error("Noting that an app was used failed (non-fatal):", e)));
  }
  return { readOnly: rule !== undefined };
}

const isFresh = (used: Record<string, number>, app: string) => Object.hasOwn(used, app) && Date.now() - used[app] < DAY_MS;

/** For the owner's list: one row for each person and app, written at most once a day. */
async function noteUse(env: Env, auth: Identity, app: string | null): Promise<void> {
  if (app === null || isFresh(auth.apps?.used ?? {}, app)) return;
  await env.DB.prepare(
    `INSERT INTO app_use (user_id, app, last_used_at) VALUES (?, ?, ?) ON CONFLICT(user_id, app) DO UPDATE SET last_used_at = excluded.last_used_at`,
  ).bind(auth.userId, app, Date.now()).run();
}
