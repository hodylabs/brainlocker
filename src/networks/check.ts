/**
 * The networks the owner allows (src/networks/routes.ts), for people in a browser and for scripts. src/lib/identity.ts asks
 * here with what the identity read brought along, so a request that signs in with a session, a script key or a token costs
 * no statement more. AI apps on /mcp, export tokens, account sync and public pages never ask.
 */
import type { Env } from "../env";
import { ensureIdentityReady } from "../lib/identity";
import { TeamAdminError } from "../lib/team-admin";
import { covers, parseAddress, parseRange, show, type Address } from "./address";
import { NETWORKS } from "./sql";

export interface Networks { on: boolean; list: { range: string; note: string }[] }

/** A row that cannot be read counts as on with nothing allowed: the owner did save something. One damaged entry makes the list empty, and `on` stays as it is. */
export function networksFrom(saved: string | null | undefined): Networks {
  if (saved == null) return { on: false, list: [] };
  try {
    const { on, list } = JSON.parse(saved) as Networks;
    if (typeof on === "boolean" && Array.isArray(list)) return { on, list: list.every(n => typeof n?.range === "string" && typeof n.note === "string") ? list : [] };
  } catch { /* below */ }
  return { on: true, list: [] };
}

/** ALLOWED_NETWORKS=off in Cloudflare: the way back in for an owner whose address is not on the list any more. */
export const offByCloudflare = (env: Env): boolean => env.ALLOWED_NETWORKS?.trim().toLowerCase() === "off";

/** Cloudflare sets this header itself. No other one counts: anybody can send those. */
export const addressOf = (request: Request): Address | null => parseAddress(request.headers.get("CF-Connecting-IP")?.trim() ?? "");

export const isCovered = (list: Networks["list"], at: Address | null): boolean =>
  !!at && list.some(({ range }) => { const parsed = parseRange(String(range)); return !!parsed && covers(parsed, at); });

/** Why this request may not go on, or null. `saved`: the row as it is stored. */
export function networkRefusal(request: Request, env: Env, saved: string | null | undefined): string | null {
  if (saved == null || offByCloudflare(env)) return null;
  const { on, list } = networksFrom(saved);
  const at = addressOf(request);
  if (!on || isCovered(list, at)) return null;
  return `This Brain Locker can only be used from the networks its owner allows. Tell the owner the address you have now: ${at ? show(at) : "unknown"}`;
}

export function requireNetwork(request: Request, env: Env, saved: string | null | undefined): void {
  const refusal = networkRefusal(request, env, saved);
  if (refusal) throw new TeamAdminError(403, refusal, "network_not_allowed");
}

const REMEMBER_MS = 60_000;
const remembered = new WeakMap<object, { at: number; saved: string | null }>();
export const forgetNetworks = (env: Env) => remembered.delete(env.DB);

/** The row for a step that signs somebody in, before there is an identity to read it with. */
export async function savedNetworks(env: Env): Promise<string | null> {
  const known = remembered.get(env.DB);
  if (known && Date.now() - known.at < REMEMBER_MS) return known.saved;
  try {
    await ensureIdentityReady(env);
    const saved = (await env.DB.prepare(`SELECT value FROM sign_in_state WHERE name = '${NETWORKS}'`).first<{ value: string }>())?.value ?? null;
    remembered.set(env.DB, { at: Date.now(), saved });
    return saved;
  } catch (e) {
    // What this isolate knew last goes on. When it knows nothing the step goes on too: an install without a list must not
    // stop here, and whatever the step leads to is checked again, with the identity or in whyNotApproved (src/oauth/authorize.ts).
    console.error("Reading the allowed networks failed:", e);
    return known?.saved ?? null;
  }
}
