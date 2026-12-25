/**
 * A person's own connected AI apps: what they see of them, and disconnecting one. Nobody sees or ends another person's
 * here, the owner included: an admin ends all of someone's with their sign-in (POST /team/members/unlink).
 */
import type { Env } from "../env";
import { disconnectedAppRow, requireIdentity, type Identity } from "../lib/identity";
import { isFromDashboard } from "../lib/session";
import { TeamAdminError } from "../lib/team-admin";
import { isOwnerNow } from "../lib/tenancy";
import { label } from "../oidc/client";
import { describeRedirect } from "./authorize";
import { signInAgain } from "./policy";

/** The parts of a stored connection used here. The library's summary of one has the same names. */
interface Grant { id: string; clientId: string; createdAt: number; redirectUri?: string; metadata?: { via?: string; passkey?: string; approvedBy?: string } }

export interface ConnectedApp {
  id: string;
  /** What the app calls itself: its own choice, so never proof of who it is. Null when it gave none. */
  name: string | null;
  /** Where approving it led, which it cannot make up: a site's address, or the scheme of an app on the device. Neither when unknown. */
  site?: string;
  device?: string;
  connectedAt: number;
  approvedWith: "sso" | "google" | "passkey" | "email" | "token" | "setup_password";
  /** The passkey's name, while it is there. */
  passkey?: string;
}

const NOT_SIGNED_IN = "Sign in with a passkey, Google or single sign-on to see and disconnect your AI apps.";
// One page a request: each connection is one KV read, and its app's name one more, so about 105 of the 1,000 a request may make.
const PAGE = 50;
const GRANT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The signed-in person. A token is not enough, AUTH_TOKEN included: an AI app or a script may hold the same one. */
export async function signedInPerson(request: Request, env: Env): Promise<Identity> {
  if (!isFromDashboard(request)) throw new TeamAdminError(403, "This request did not come from your dashboard");
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) throw new TeamAdminError(auth.status, "Unauthorized");
  if (auth.auth.via !== "session") throw new TeamAdminError(403, NOT_SIGNED_IN, "sign_in_first");
  return auth;
}

/**
 * Whether a connection kept under "owner", those approved with AUTH_TOKEN, is this person's. One from before that was
 * written down says it only in its encrypted part, so it counts as the current owner's, who sees it in Token sign-in too.
 */
const approvedBy = (grant: Grant, userId: string, isOwner: boolean) => (grant.metadata?.approvedBy ? grant.metadata.approvedBy === userId : isOwner);

/** One page of them, and where the next begins. A page can be empty and still have a next one. */
export async function listConnectedApps(env: Env, userId: string, after: string): Promise<{ apps: ConnectedApp[]; next: string | null }> {
  const provider = (env as any).OAUTH_PROVIDER;
  const [, holder, cursor] = /^(owner|own):(.*)$/s.exec(after) ?? ["", "own", ""];
  const page: { items: Grant[]; cursor?: string } = await provider.listUserGrants(holder === "owner" ? "owner" : userId, { limit: PAGE, ...(cursor && { cursor }) });
  const next = page.cursor ? `${holder}:${page.cursor}` : holder === "own" ? "owner:" : null;
  const isOwner = holder === "owner" && (await isOwnerNow(env, userId));
  const mine = page.items.filter((grant) => holder === "own" || approvedBy(grant, userId, isOwner));
  if (!mine.length) return { apps: [], next };
  const rowOf = (grant: Grant) => disconnectedAppRow(`${holder === "owner" ? "owner" : userId}:${grant.id}`);
  const [gone, keys] = await env.DB.batch<{ name: string; id: string }>([
    // A refresh can write one back, and KV can show a deleted one for a minute. Neither is connected.
    env.DB.prepare(`SELECT name FROM sign_in_state WHERE name IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(mine.map(rowOf))),
    env.DB.prepare(`SELECT id, name FROM passkeys WHERE user_id = ?`).bind(userId),
  ]);
  const disconnected = new Set(gone.results.map((row) => row.name));
  const passkeys = new Map(keys.results.map((key) => [key.id, key.name]));
  const names = new Map<string, Promise<string | null>>();
  const nameOf = (clientId: string) => {
    if (!names.has(clientId)) names.set(clientId, appName(env, clientId));
    return names.get(clientId)!;
  };
  const apps = await Promise.all(mine.filter((grant) => !disconnected.has(rowOf(grant))).map(async (grant): Promise<ConnectedApp> => {
    const { via, passkey } = grant.metadata ?? {};
    return {
      id: grant.id,
      name: await nameOf(grant.clientId),
      ...leadsTo(grant.redirectUri),
      connectedAt: grant.createdAt * 1000,
      approvedWith: holder === "owner" ? "setup_password" : via === "oidc" ? "sso" : via === "google" || via === "passkey" || via === "email" ? via : "token",
      ...(passkey && passkeys.has(passkey) && { passkey: passkeys.get(passkey) }),
    };
  }));
  return { apps, next };
}

function leadsTo(redirectUri = ""): Pick<ConnectedApp, "site" | "device"> {
  const known = describeRedirect(redirectUri);
  if (!known) return {};
  const { protocol, host } = new URL(known.full);
  return protocol === "https:" || protocol === "http:" ? { site: host } : { device: protocol.slice(0, -1) };
}

const appName = async (env: Env, clientId: string): Promise<string | null> => label((await (env as any).OAUTH_PROVIDER.lookupClient(clientId))?.clientName) ?? null;

/**
 * Disconnects one of this person's own, or null when they have none with that ID. The row is what stops it, on its next
 * request (resolveIdentityByUserId), also when a refresh under way writes the connection back. When the row cannot be
 * saved, the connection is deleted all the same, and `mayReturn` says that such a refresh could bring it back. `by` is somebody else only for a child's app (src/family/locker.ts). Deleting the connection makes its refresh token fail too, and tidies up.
 */
export async function disconnectApp(env: Env, userId: string, id: unknown, by = userId): Promise<{ name: string | null; mayReturn?: true } | null> {
  if (typeof id !== "string" || !GRANT_ID.test(id)) return null;
  let holder = userId;
  let grant = await env.OAUTH_KV.get<Grant>(`grant:${userId}:${id}`, { type: "json" });
  if (!grant) {
    grant = await env.OAUTH_KV.get<Grant>(`grant:owner:${id}`, { type: "json" });
    if (!grant || !approvedBy(grant, userId, await isOwnerNow(env, userId))) return null;
    holder = "owner";
  }
  let unsaved: unknown;
  await saveDisconnected(env, `${holder}:${id}`, by)
    .catch((e) => { console.error("Saving that an app is disconnected failed (its connection is deleted all the same):", e); unsaved = e ?? true; });
  const name = await appName(env, grant.clientId).catch(() => null);
  const cleared = await clearAway(env, `${holder}:${id}`);
  if (unsaved && !cleared) throw unsaved; // Neither worked: it is still connected.
  return { name, ...(unsaved ? { mayReturn: true as const } : {}) };
}

/** On /mcp, once a request was refused: the answer for a disconnected app, or null when that is not the reason. */
export async function refuseDisconnected(request: Request, env: Env, grant: string): Promise<Response | null> {
  if (!(await env.DB.prepare(`SELECT 1 FROM sign_in_state WHERE name = ?`).bind(disconnectedAppRow(grant)).first())) return null;
  // A refresh wrote it back. Without it the app's next refresh fails, and it asks the person instead of trying for ever.
  await clearAway(env, grant);
  return signInAgain(request, "This app was disconnected. Connect it again to use it.");
}

const saveDisconnected = (env: Env, grant: string, by: string) =>
  env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, '', ?, ?) ON CONFLICT DO NOTHING`).bind(disconnectedAppRow(grant), by, Date.now()).run();

/** Ends a connection the rules for signing in refused. For good, also when they allow it again: the row holds when deleting it fails or a refresh under way writes it back. */
export async function endRefusedApp(env: Env, grant: string): Promise<void> {
  await saveDisconnected(env, grant, "").catch((e) => console.error("Saving that a refused app is disconnected failed (it stays refused while the rule stands):", e));
  await clearAway(env, grant);
}

async function clearAway(env: Env, grant: string): Promise<boolean> {
  const [holder, id] = grant.split(":");
  try {
    await (env as any).OAUTH_PROVIDER.revokeGrant(id, holder);
    return true;
  } catch (e) {
    console.error("Deleting the connection of an app failed (it stays refused if it is saved as disconnected):", e);
    return false;
  }
}
