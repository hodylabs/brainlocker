import { APPS_SELECT, appsFrom, type Apps } from "../app-rules/apps";
import type { Env } from "../env";
import { requireNetwork } from "../networks/check";
import { NETWORKS_SELECT } from "../networks/sql";
import { isAuthorized, isExampleToken, json, ownerSecret } from "./http";
import { isForAnotherPerson, isFromDashboard, sessionHash, sessionOf, type SessionMethod } from "./session";
import { GOOGLE_LINK, ssoIssuerNow } from "../oidc/client";
import { googleSetUp } from "../oidc/google";
import { passkeysAllowed } from "../oauth/sign-in-settings";
import { codeOpensSql } from "../email-codes/address";
import { refuseByCode } from "../email-codes/limits";
import { FAMILY_SQL } from "../family/sql";
import { ensureTenantBootstrap, isOwnerNow, OWNER_BY_SECRET_SQL } from "./tenancy";
import { KEY_HAS_NO_PERSONAL_LOCKER } from "./scope";
import { BESIDE_SSO_ROWS, domainSql, ruleCutoffRow, waysOffSql } from "./sso-rules";
import { METHOD_ROWS, TOKENS_ON_SQL, tokensOff, type Method } from "./token-setting";
import { ROOT_TEAM_SQL, teamClosedSql, type ClosedLocker } from "./lockers";
import { canAsk, hangsOnPermission, isOrgRole, type OrgRole } from "./permissions";
import { SCRIPT_KEY_PREFIX, scriptKeyScopeFor } from "./script-key-routes";
import { noteSign } from "../warnings/signs";
import { noteRefusal, refusedLately, type Refusal } from "./refused-lately";
import { rememberPlace } from "./guesses";
import { cappedForKey, teamRoleOf, toShareMode, toTeamRole, type ShareMode, type TeamRole } from "./team-policy";

/** Request identity resolved at the edge and passed into domain code. */
export interface Identity {
  userId: string;
  role: "admin" | "member";
  /** The role the owner gave them beside admin. Only when it counts: see ROLE_COUNTS, and never while a family uses this. `role` is member then. */
  orgRole?: OrgRole;
  personalWorkspaceId: string;
  /**
   * Every company workspace this user belongs to, oldest first.
   *
   * Ordered oldest first. Reads include all memberships; a write with no team named
   * goes to defaultTeamId, or the only team (see scopeWrite).
   */
  companyWorkspaceIds: string[];
  /** The same teams in the same order, with this person's stored role and the team's sharing mode (see team-policy.ts). */
  teams: { id: string; role: TeamRole; mode: ShareMode }[];
  /**
   * Those of companyWorkspaceIds that are closed (src/lib/lockers.ts). They stay in the list above, so that people, roles
   * and settings keep working: anything that reads or saves memories goes through src/lib/scope.ts, which leaves them out.
   */
  closedLockers?: ClosedLocker[];
  /** They are on a Team Locker and those are closed. The Company Locker is then not picked for them: more people read it. */
  teamsClosed?: boolean;
  /**
   * The member's capture-visibility override: "personal", "company", or ""
   * (inherit the org-level TEAM_DEFAULT_WORKSPACE config). Resolved with the
   * identity so the write path never needs a second lookup.
   */
  defaultShare: "personal" | "company" | "";
  /**
   * The company team this person's shared memories go to when they name none,
   * or "" when they have not chosen one. Only ever one of companyWorkspaceIds:
   * a stored value for a team they are no longer on reads as "".
   */
  defaultTeamId: string;
  /**
   * How this request signed in: a token, a dashboard session, a connection approved through OAuth, or a script key.
   * `method` is for a session, and "email" also for a connection approved with an emailed code. For those two and a key `role` is always member; `ownerIsAdmin` is for POST /vectorize-pending alone.
   */
  auth: { via: "token" | "session" | "grant" | "key"; method?: SessionMethod; /** For a connection approved by signing in: the provider of that link, or GOOGLE_LINK. */ issuer?: string; /** For a connection approved in a way that is switched off now. */ off?: true; /** For one approved through Google: only some domains are allowed, and which this account has is not known yet. */ domainUnknown?: true; /** Whether its way is off for them cannot be told now. */ offUnknown?: true; ownerIsAdmin?: boolean; saveOnly?: boolean };
  /** The owner's rules for AI apps and when this person used each (src/app-rules/). Only the reads that serve /mcp have it. */
  apps?: Apps;
  /** The networks the owner allows, as stored, when there is a list (src/networks/). resolveIdentity has already checked it. */
  networks?: string;
}

/**
 * SHA-256 hex of a bearer token. Tokens themselves are never stored — the same
 * property Cloudflare's write-only secret binding gives AUTH_TOKEN today.
 */
export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * `Authorization: Bearer <token>` and nothing else.
 *
 * The `?token=` query form the personal brain used to accept was removed in v3.
 * A URL is written down by infrastructure the deployment does not control:
 * browser history, proxy and CDN access logs, and the Referer header sent to
 * every third-party origin a page loads. A bearer token here grants full
 * read/write access to someone's memory, so it must not travel anywhere that
 * copies it by default. A header is not logged by any of those.
 *
 * The one reader of that header here. The OAuth library has its own for /mcp: "bearer" in any letters, then spaces or tabs. This one
 * takes all that it does, or a key could be tried there that nothing here has counted or refused (test/integration/guesses.test.ts).
 */
export function extractToken(request: Request): string | null {
  return /^Bearer[\t ]+(.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1].trim() || null;
}

// Aggregate company memberships into the single identity query. The personal
// workspace remains an inner join because it is required for authentication.
const COMPANY_WORKSPACES_SELECT =
  `GROUP_CONCAT(DISTINCT c.id || '@' || c.created_at || '@' || mc.role || '@' || c.share_mode) AS companyWorkspaces,` +
  ` (SELECT json_group_array(json_object('id', cw.id, 'name', cw.name, 'root', cw.id = ${ROOT_TEAM_SQL})) FROM memberships cm JOIN workspaces cw ON cw.id = cm.workspace_id` +
  ` WHERE cm.user_id = u.id AND cw.kind = 'company' AND ${teamClosedSql("cw.id")}) AS closedLockers, ${NETWORKS_SELECT}`;

const IDENTITY_FROM =
  ` FROM users u` +
  ` JOIN memberships mp ON mp.user_id = u.id` +
  ` JOIN workspaces p ON p.id = mp.workspace_id AND p.kind = 'personal'` +
  ` LEFT JOIN memberships mc ON mc.user_id = u.id` +
  ` LEFT JOIN workspaces c ON c.id = mc.workspace_id AND c.kind = 'company' AND c.deleting = ''`; // a team being deleted is nobody's

const IDENTITY_SQL =
  `SELECT u.id AS userId, u.role AS role, u.default_share AS defaultShare, u.default_team AS defaultTeam,` +
  ` p.id AS personalWorkspaceId, ${APPS_SELECT}, ${COMPANY_WORKSPACES_SELECT}` +
  IDENTITY_FROM +
  ` WHERE u.token_hash = ? AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0) AND ${TOKENS_ON_SQL}` +
  ` GROUP BY u.id`;

/** Maximum age before the informational last-used timestamp is refreshed. */
export const LAST_USED_THROTTLE_MS = 3_600_000;

// Keep the throttled informational write in the identity batch so it costs no
// additional D1 subrequest. The SQL predicates mirror IDENTITY_SQL.
const LAST_USED_UPDATE_SQL =
  `UPDATE users SET last_used_at = ?` +
  ` WHERE token_hash = ?` +
  ` AND suspended = 0 AND (removed_at IS NULL OR removed_at = 0) AND ${TOKENS_ON_SQL}` +
  ` AND (last_used_at IS NULL OR ? - last_used_at > ?)` +
  ` AND EXISTS (SELECT 1 FROM memberships mp` +
  ` JOIN workspaces p ON p.id = mp.workspace_id AND p.kind = 'personal'` +
  ` WHERE mp.user_id = users.id)`;

/** GOOGLE_LINK, which cannot be read while the modules load: client.ts imports this one in a circle. */
const GOOGLE = "google" satisfies typeof GOOGLE_LINK;

// Resolve identity after ensuring the v3 schema and tenancy rows exist.
const IDENTITY_BY_ID_SQL =
  `SELECT u.id AS userId, u.role AS role, u.default_share AS defaultShare, u.default_team AS defaultTeam,` +
  ` p.id AS personalWorkspaceId, ${COMPANY_WORKSPACES_SELECT},` +
  ` (SELECT x.created_at FROM user_identities x WHERE x.user_id = u.id AND x.issuer <> '${GOOGLE}') AS ssoAt,` +
  ` (SELECT x.issuer FROM user_identities x WHERE x.user_id = u.id AND x.issuer <> '${GOOGLE}') AS ssoIssuer,` +
  ` (SELECT x.created_at FROM user_identities x WHERE x.user_id = u.id AND x.issuer = '${GOOGLE}') AS googleAt,` +
  ` (SELECT ${domainSql("x.issuer", "x.hd", "x.user_id")} FROM user_identities x WHERE x.user_id = u.id AND x.issuer <> '${GOOGLE}') AS ssoDomain,` +
  ` (SELECT ${domainSql("x.issuer", "x.hd", "x.user_id")} FROM user_identities x WHERE x.user_id = u.id AND x.issuer = '${GOOGLE}') AS googleDomain,` +
  ` u.token_hash AS tokenHash, ${waysOffSql(Object.values(METHOD_ROWS), "u.id")} AS methodsOff,` +
  ` (SELECT MAX(CAST(value AS INTEGER)) FROM sign_in_state WHERE name IN ('TOKEN_TOOLS_CUTOFF', 'TOKEN_TOOLS_CUTOFF:' || u.id)) AS toolsCutoff` +
  IDENTITY_FROM +
  ` WHERE u.id = ? AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)` +
  ` GROUP BY u.id`;

const withApps = (sql: string) => sql.replace(" AS personalWorkspaceId,", ` AS personalWorkspaceId, ${APPS_SELECT},`);

// The same read for whoever AUTH_TOKEN belongs to: the newest one only (src/lib/tenancy.ts).
const identityByOwnerSecretSql = () => withApps(IDENTITY_BY_ID_SQL).replace("u.id = ?", `u.id = ${OWNER_BY_SECRET_SQL}`);

// And for a connection approved with AUTH_TOKEN: whoever approved it, or the brain's first admin for one from
// before that was recorded. Never simply the current owner, who may have taken over since.
const IDENTITY_OF_APPROVING_OWNER_SQL = IDENTITY_BY_ID_SQL.replace(
  "u.id = ?", "u.id = COALESCE(?, (SELECT f.id FROM users f WHERE f.role = 'admin' ORDER BY f.created_at, f.rowid LIMIT 1))",
);

// The same read keyed by a live session, so a session request costs one query too.
const IDENTITY_BY_SESSION_SQL = IDENTITY_BY_ID_SQL
  .replace("AS tokenHash,", `AS tokenHash, (SELECT method FROM sessions WHERE id_hash = ?1) AS method, ${FAMILY_SQL} AS family,`)
  .replace("u.id = ?", "u.id = (SELECT user_id FROM sessions WHERE id_hash = ?1 AND expires_at > ?2)");

// And for a script key that is on, in date and whose maker is still active. The rest is in resolveIdentityFromKey.
const IDENTITY_BY_KEY_SQL = IDENTITY_BY_ID_SQL
  .replace("AS tokenHash,", "AS tokenHash, k.id AS keyId, k.scopes AS scopes, k.locker AS locker, k.team_ids AS keyTeams, k.last_used_at AS keyUsedAt,")
  .replace(IDENTITY_FROM, IDENTITY_FROM.replace(" FROM users u", " FROM export_tokens k JOIN users u ON u.id = k.created_by"))
  .replace("u.id = ?", "k.token_hash = ?1 AND k.scopes <> '' AND k.revoked_at IS NULL AND k.expires_at > ?2");

// One connected app the person disconnected (src/oauth/connected-apps.ts). In the by-ID reads of a connection, so it costs no query.
const DISCONNECTED_APP = "APP_DISCONNECTED:";
/** The row that keeps `grant`, "holder:grantId", disconnected. A row and not only a deletion: a refresh under way writes the connection back. */
export const disconnectedAppRow = (grant: string) => `${DISCONNECTED_APP}${grant}`;
/** Which connection an access token of the OAuth library, holder:grantId:secret, belongs to. "" for any other token. */
export const grantOf = (token: string | null | undefined): string => {
  const parts = (token ?? "").split(":");
  return parts.length === 3 ? `${parts[0]}:${parts[1]}` : "";
};
const whileConnected = (sql: string) => withApps(sql).replace("AS tokenHash,", "AS tokenHash, (SELECT CAST(value AS INTEGER) FROM sign_in_state WHERE name = ? || u.id) AS ruleCutoff,").replace(" GROUP BY u.id", " AND NOT EXISTS (SELECT 1 FROM sign_in_state d WHERE d.name = ?) GROUP BY u.id");

/** Parse and order the packed `id@created_at@role@mode` list. Ids are `ws-<uuid>` and carry no "@". */
function parseTeams(packed: string | null | undefined): Identity["teams"] {
  if (!packed) return [];
  return packed
    .split(",")
    .map((part) => {
      const [id, createdAt, role, mode] = part.split("@");
      return { id, createdAt: Number(createdAt) || 0, role: toTeamRole(role), mode: toShareMode(mode) };
    })
    .filter((w) => w.id)
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map(({ id, role, mode }) => ({ id, role, mode }));
}

interface IdentityRow {
  userId: string;
  role: string;
  defaultShare: string | null;
  defaultTeam?: string | null;
  personalWorkspaceId: string;
  companyWorkspaces?: string | null;
  closedLockers?: string | null;
  /** Their link of single sign-on, and the one of "Sign in with Google". Only the by-ID read has them. */
  ssoAt?: number | null;
  ssoIssuer?: string | null;
  googleAt?: number | null;
  /** domainSql of each: null when the allowed domains say nothing against it. */
  ssoDomain?: "unknown" | "refused" | null;
  googleDomain?: "unknown" | "refused" | null;
  /** Their current token, for a connection approved with one. Only the by-ID read has it. */
  tokenHash?: string | null;
  /** Connections approved with a token up to this moment were disconnected by the owner. Only the by-ID read has it. */
  toolsCutoff?: number | null;
  /** Connections approved the same way up to this moment were refused by the owner's rules. Only the read of a connection has it. */
  ruleCutoff?: number | null;
  /** The rows of the ways to sign in that are off. Only the by-ID read has it. */
  methodsOff?: string | null;
  /** Whether a family uses this. Only the read by session has it. */
  family?: number | null;
  networks?: string | null;
  appRules?: string | null;
  appsUsed?: string | null;
  /** How the session was signed in. Only the by-session read has it. */
  method?: string;
}

function rowToIdentity(row: IdentityRow, auth: Identity["auth"]): Identity {
  const teams = parseTeams(row.companyWorkspaces);
  const companyWorkspaceIds = teams.map((t) => t.id);
  const apps = appsFrom(row);
  const closed = (JSON.parse(row.closedLockers ?? "[]") as (ClosedLocker & { root: number })[]).filter((c) => companyWorkspaceIds.includes(c.id));
  return {
    userId: row.userId,
    role: row.role === "admin" ? "admin" : "member",
    personalWorkspaceId: row.personalWorkspaceId,
    companyWorkspaceIds,
    teams,
    closedLockers: closed.map(({ id, name }) => ({ id, name })),
    ...(closed.some((c) => !c.root) && { teamsClosed: true }),
    defaultShare: row.defaultShare === "company" ? "company" : row.defaultShare === "personal" ? "personal" : "",
    // Leaving a team clears this in the same batch; the check covers any path that did not.
    defaultTeamId: row.defaultTeam && companyWorkspaceIds.includes(row.defaultTeam) ? row.defaultTeam : "",
    auth,
    ...(apps && { apps }),
    ...(row.networks != null && { networks: row.networks }),
  };
}

/** For a script key, and for what an emailed code opened: never an admin, never more than a contributor, so only their own things. */
const asMember = (who: Identity): Identity =>
  ({ ...who, role: "member", orgRole: undefined, teams: who.teams.map((t) => ({ ...t, role: cappedForKey(teamRoleOf(who, t.id)) })) });

export async function ensureIdentityReady(env: Env): Promise<void> {
  const { initializeDatabase } = await import("../db/init");
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
}

/** Resolve identity from a bearer token string (no Request wrapper). */
export async function resolveIdentityFromToken(token: string, env: Env): Promise<Identity | null> {
  // The example too when AUTH_TOKEN is another by now or gone: its hash may still be the owner's stored token.
  if (!token || isExampleToken(token)) return null;
  const identity = await resolveIdentityByTokenHash(token, env);
  if (identity || token !== ownerSecret(env)) return identity;
  // The owner's password, but their stored token is another, because an admin reset it.
  const owner = await env.DB.prepare(identityByOwnerSecretSql()).bind(await hashToken(token)).first<IdentityRow>();
  return owner ? rowToIdentity(owner, { via: "token" }) : null;
}

async function resolveIdentityByTokenHash(token: string, env: Env): Promise<Identity | null> {
  await ensureIdentityReady(env);
  const tokenHash = await hashToken(token);
  const now = Date.now();
  try {
    // Read and stamp together to stay within the D1 subrequest budget.
    const [read] = await env.DB.batch<IdentityRow>([
      env.DB.prepare(IDENTITY_SQL).bind(tokenHash),
      env.DB.prepare(LAST_USED_UPDATE_SQL).bind(now, tokenHash, now, LAST_USED_THROTTLE_MS),
    ]);
    const row = read?.results?.[0];
    return row ? rowToIdentity(row, { via: "token" }) : null;
  } catch (e) {
    // A last-used write must not make authentication fail; retry the read alone.
    console.error("identity batch failed, retrying the read alone (non-fatal):", e);
    const row = await env.DB.prepare(IDENTITY_SQL).bind(tokenHash).first<IdentityRow>();
    if (!row) return null;
    // Except the first ever: it says that somebody signed in, or a People manager could still invite another (src/people/manager.ts).
    if (await env.DB.prepare(`SELECT 1 FROM users WHERE id = ? AND never_signed_in = 1 AND last_used_at IS NULL`).bind(row.userId).first()) throw e;
    return rowToIdentity(row, { via: "token" });
  }
}

/** The owner, when the request carries AUTH_TOKEN itself and it is still theirs. Holding the string is not enough. */
export async function ownerByPassword(request: Request, env: Env): Promise<Identity | null> {
  const owner = isAuthorized(request, env) ? await resolveIdentityFromToken(ownerSecret(env) ?? "", env) : null;
  if (owner) requireNetwork(request, env, owner.networks);
  return owner;
}

/**
 * The passkey named by a connection approved through Google or with an emailed code. There is none like it, so 0.4.0 refuses the
 * connection. It would take the first for single sign-on, and give the second all rights of the person for as long as they are here.
 */
export const NO_PASSKEY = "none";

export const OWNER_ONLY = "Only the owner can do this";

/**
 * The owner, or the response to send: for what only they may run. Their own dashboard session, or AUTH_TOKEN itself. Never
 * their stored token: any admin can reset that and hold the new one, and must not turn it into something lasting.
 */
export async function requireOwner(request: Request, env: Env): Promise<Identity | Response> {
  const auth = (await ownerByPassword(request, env)) ?? (await requireIdentity(request, env));
  if (auth instanceof Response) return auth;
  const isOwner = isAuthorized(request, env) || (auth.auth.via === "session" && (await isOwnerNow(env, auth.userId)));
  return isOwner ? auth : json({ ok: false, error: OWNER_ONLY }, 403);
}

/**
 * Resolve a user id to a full Identity. "owner" stands for whoever approved a connection with AUTH_TOKEN,
 * named by `approvedBy` when the connection says so.
 *
 * `linkedAt` names the sign-in link a connection was approved through: it resolves only while that very
 * link stands. Deleting the grant is not enough to stop a tool, because a token refresh under way
 * writes back the grant it read. The same holds for `tokenHash`, the token a connection was approved with: a reset
 * ends it. One from before that was recorded has none, and only deleting its grant stops it. `passkeyId`: the
 * passkey it was approved with, which has to be there still and theirs. `signedInAt`: when it was approved, 0 for one
 * that does not say; a connection approved with a token has to be newer than the last time those were all disconnected.
 * `grant`: which connection it is (grantOf), refused once the person disconnected that one. `emailAt`: when the address was
 * confirmed whose code approved it. That confirmation has to stand, and codes have to be on for this person.
 */
export async function resolveIdentityByUserId(env: Env, userId: string, linkedAt?: number, approvedBy?: string, tokenHash?: string, passkeyId?: string, signedInAt?: number, grant = "", emailAt?: number): Promise<Identity | null> {
  if (!userId) return null;
  // approveTool writes both together only for "Sign in with Google", so each connection is held to a link of its own kind.
  const google = passkeyId === NO_PASSKEY && linkedAt !== undefined;
  if (passkeyId === NO_PASSKEY) passkeyId = undefined;
  await ensureIdentityReady(env);
  const by = emailAt !== undefined ? "email" : passkeyId ? "passkey" : linkedAt === undefined ? null : google ? "google" : "oidc";
  const cutoff = by ? ruleCutoffRow(by) : "";
  const row = await (userId === "owner"
    ? env.DB.prepare(whileConnected(IDENTITY_OF_APPROVING_OWNER_SQL)).bind(cutoff, approvedBy ?? null, disconnectedAppRow(grant))
    : env.DB.prepare(whileConnected(IDENTITY_BY_ID_SQL)).bind(cutoff, userId, disconnectedAppRow(grant))
  ).first<IdentityRow>();
  if (!row || (linkedAt !== undefined && (google ? row.googleAt : row.ssoAt) !== linkedAt) || (tokenHash && row.tokenHash !== tokenHash)) return null;
  if (signedInAt !== undefined && linkedAt === undefined && !passkeyId && emailAt === undefined && signedInAt <= (row.toolsCutoff ?? -1)) return null;
  if (passkeyId && !(await env.DB.prepare(`SELECT 1 FROM passkeys WHERE id = ? AND user_id = ?`).bind(passkeyId, row.userId).first())) return null;
  // The rules refused it once, whatever they say now (endRefused in src/lib/sso-rules.ts).
  const ended = (signedInAt ?? 0) <= (row.ruleCutoff ?? -1);
  if (emailAt !== undefined) {
    if (ended) return null;
    const stands = await env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ? AND u.email_confirmed_at = ? AND ${codeOpensSql("u", "?")}`).bind(row.userId, emailAt, await ssoIssuerNow(env)).first();
    return stands ? asMember(rowToIdentity(row, { via: "grant", method: "email" })) : null;
  }
  const domain = by === "google" ? row.googleDomain : by === "oidc" ? row.ssoDomain : null;
  const off = by && by !== "email" && (ended || domain === "refused" || (await isOff(env, row, by)));
  return rowToIdentity(row, {
    via: "grant", ...(linkedAt !== undefined && { issuer: google ? GOOGLE_LINK : row.ssoIssuer! }), ...(off && (off === "unknown" ? { offUnknown: true as const } : { off: true as const })),
    ...(domain === "unknown" && { domainUnknown: true as const }),
  });
}
/** Whether a way is off for this person: for everybody, or beside their single sign-on (src/lib/sso-rules.ts). "unknown" while its settings are incomplete: that lets nobody in, and is no reason to end something. */
async function isOff(env: Env, row: IdentityRow, method: Method): Promise<boolean | "unknown"> {
  const off = row.methodsOff?.split(",") ?? [];
  if (off.includes(METHOD_ROWS[method])) return true;
  if (method === "oidc" || !off.includes(BESIDE_SSO_ROWS[method])) return false;
  // Only for whoever has a link and such a rule against them: nobody else pays for reading which provider is set up.
  const sso = await ssoIssuerNow(env);
  return sso === null ? "unknown" : sso === row.ssoIssuer;
}

/** The ways in with which a role of the owner's counts: a person at the dashboard, by a passkey or single sign-on. Nothing else fills in `orgRole`. */
export const ROLE_COUNTS: Record<SessionMethod, boolean> = { passkey: true, oidc: true, google: false, email: false };

async function resolveIdentityFromSession(request: Request, env: Env): Promise<Identity | null> {
  const session = await sessionOf(request, env);
  if (!session || !isFromDashboard(request)) return null;
  await ensureIdentityReady(env);
  const row = await env.DB.prepare(IDENTITY_BY_SESSION_SQL).bind(session.hash, Date.now()).first<IdentityRow>();
  if (!row || isForAnotherPerson(request, row.userId)) return null;
  const method = await methodThatCounts(env, row, session);
  if (method !== "email") return method && { ...rowToIdentity(row, { via: "session", method }), ...(ROLE_COUNTS[method] && !row.family && isOrgRole(row.role) && { orgRole: row.role }) };
  refuseByCode(request);
  return asMember(rowToIdentity(row, { via: "session", method }));
}

/**
 * How a session came in, while that way in is still one. Judged now and not when it was opened: the owner may have changed
 * the provider since, switched this way off, or turned REQUIRE_SSO on, and none of a passkey, Google and an emailed code is single sign-on. `issuer`:
 * the one of single sign-on now, which their link has to be from. A kind not named here is refused.
 */
async function methodThatCounts(env: Env, row: IdentityRow, { hash, issuer }: { hash: string; issuer?: string }): Promise<SessionMethod | null> {
  if ((row.method === "oidc" || row.method === "google" || row.method === "passkey") && (await isOff(env, row, row.method))) return null;
  switch (row.method) {
    case "oidc": return issuer && row.ssoIssuer === issuer && !row.ssoDomain ? "oidc" : null;
    case "google": return row.googleAt != null && !row.googleDomain && (await googleSetUp(env)) ? "google" : null;
    case "passkey": return (await passkeysAllowed(env)) ? "passkey" : null;
    case "email": return (await passkeysAllowed(env)) && (await env.DB.prepare(
      `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ? AND s.created_at >= u.email_confirmed_at AND ${codeOpensSql("u", "?")}`,
    ).bind(hash, await ssoIssuerNow(env)).first()) ? "email" : null;
    default: return null;
  }
}

interface KeyRow extends IdentityRow { keyId: string; scopes: string; locker: string; keyTeams: string; keyUsedAt: number | null }

/**
 * The person who made a script key, cut down to what the key was given: never an admin, never more than a
 * contributor on a team, and only the key's locker. Read afresh on every use, so what they lose the key loses.
 * Null alike for a key that is unknown, off, out of date, for another locker, or without the scope this route needs.
 */
async function resolveIdentityFromKey(token: string, request: Request, env: Env): Promise<Identity | null> {
  const needs = scriptKeyScopeFor(request);
  if (!needs) return null;
  await ensureIdentityReady(env);
  const now = Date.now();
  const row = await env.DB.prepare(IDENTITY_BY_KEY_SQL).bind(await hashToken(token), now).first<KeyRow>();
  if (!row || (needs !== "any" && !row.scopes.split(",").includes(needs))) return null;

  const owner = rowToIdentity(row, { via: "key", ownerIsAdmin: row.role === "admin", saveOnly: !/read|export/.test(row.scopes) });
  const person = asMember(owner);
  const { teams } = person;
  let identity: Identity;
  if (row.locker === "all") {
    identity = person;
  } else if (row.locker === "personal") {
    identity = { ...person, companyWorkspaceIds: [], teams: [], closedLockers: [], defaultShare: "personal", defaultTeamId: "" };
  } else {
    // Its team alone, while they are on it and it is there. Deleting a team empties the list.
    const team = teams.find((t) => row.locker === "team" && t.id === (JSON.parse(row.keyTeams) as string[])[0]);
    if (!team) return null;
    identity = {
      ...person, personalWorkspaceId: KEY_HAS_NO_PERSONAL_LOCKER,
      companyWorkspaceIds: [team.id], teams: [team], closedLockers: person.closedLockers?.filter((c) => c.id === team.id), defaultShare: "company", defaultTeamId: team.id,
    };
  }
  if (row.keyUsedAt === null || now - row.keyUsedAt > LAST_USED_THROTTLE_MS) {
    try {
      await env.DB.prepare(`UPDATE export_tokens SET last_used_at = ? WHERE id = ?`).bind(now, row.keyId).run();
    } catch (e) {
      // Informational only: a failed stamp must never fail a script.
      console.error("script key last-used stamp failed (non-fatal):", e);
    }
  }
  return identity;
}

/**
 * For everything but /mcp. Throws a 403 where the owner does not allow the network this came from. That holds for a token
 * too: the dashboard can be signed in with one, and nobody can tell that from a script that has it. Not a null: that would
 * be a 401, and the dashboard would forget a sign-in that is good again on the next network.
 */
export async function resolveIdentity(request: Request, env: Env): Promise<Identity | null> {
  const token = extractToken(request);
  if (await refusedLately(request, token)) return null;
  const identity = await (token?.startsWith(SCRIPT_KEY_PREFIX) ? resolveIdentityFromKey(token, request, env)
    : token ? resolveIdentityFromToken(token, env) : resolveIdentityFromSession(request, env));
  if (identity) requireNetwork(request, env, identity.networks);
  if (identity) await rememberPlace(request, env, identity);
  if (identity?.orgRole) rolesUsed.set(request, identity.orgRole);
  else rolesUsed.delete(request);
  return identity;
}

/** The role each request was last answered with. */
const rolesUsed = new WeakMap<Request, OrgRole>();
/**
 * Whether the role this answer was put together with has ended or changed since, asked after everything was read. The answer is then
 * not sent, and the request is answered again (src/routes/index.ts). Only for a read: a write asks for the role in its own statement.
 */
export async function roleEnded(request: Request, env: Env): Promise<boolean> {
  const role = rolesUsed.get(request);
  return !!role && request.method === "GET" && hangsOnPermission(request) && (await resolveIdentity(request, env))?.orgRole !== role;
}

/**
 * MCP/OAuth edge resolver: bearer hash first, then OAuth grant props when the
 * access token is the provider's internal 3-part form (not stored in users).
 */
export async function resolveIdentityForRequest(
  request: Request,
  env: Env,
  oauthUserId?: string,
  linkedAt?: number,
  approvedBy?: string,
  tokenHash?: string,
  passkeyId?: string,
  signedInAt?: number,
  grant?: string,
  emailAt?: number,
): Promise<Identity | Response | null> {
  // The token alone, not resolveIdentity: a dashboard cookie must never open /mcp.
  const fromToken = await resolveIdentityFromToken(extractToken(request) ?? "", env);
  if (fromToken) return fromToken;
  // AUTH_TOKEN is no grant: if it resolved to nobody above, it opens nothing.
  return oauthUserId && !isAuthorized(request, env) ? resolveIdentityByUserId(env, oauthUserId, linkedAt, approvedBy, tokenHash, passkeyId, signedInAt, grant, emailAt) : null;
}

/**
 * Why a request failed to authenticate, for a client that has to say something
 * useful about it. `invalid_token` is the only one a caller who is not already
 * holding a real token can ever see — see classifyAuthFailure.
 */
export type AuthFailureCode = "invalid_token" | "suspended" | "removed";

/**
 * `invalid_token` keeps the exact string it has always had. Two suites assert it
 * verbatim (test/integration/auth.test.ts, test/ui/team-panel.test.ts) and,
 * more to the point, it is the answer every unauthenticated caller gets — it
 * must stay as uninformative as it was.
 */
const AUTH_FAILURE_MESSAGE: Record<AuthFailureCode, string> = {
  invalid_token: "Unauthorized",
  suspended: "Your account is suspended. Ask a team admin to restore it.",
  removed: "Your account has been removed from this team.",
};

/**
 * Told only to someone who sent the AUTH_TOKEN this Worker runs with, so it reveals nothing to anybody guessing.
 * Without it the owner sees a plain 401 for the very value they just set.
 */
export const AUTH_TOKEN_OPENS_NOBODY =
  "This is the AUTH_TOKEN this Brain Locker runs with, but it opens no account: it was replaced here before, or the owner it belonged to has left. " +
  "Set a value never used here before with `npx wrangler secret put AUTH_TOKEN`. Nothing is lost.";

/** Said to whoever sends the published example, before anything is looked up: the same whatever AUTH_TOKEN is, so it tells a stranger nothing. */
export const EXAMPLE_NO_LONGER_WORKS = "This is the published example value and no longer works. Set your own AUTH_TOKEN.";

const CLASSIFY_FAILURE_SQL = `SELECT suspended, removed_at FROM users WHERE token_hash = ?`;
const CLASSIFY_FAILURE_BY_ID_SQL = `SELECT suspended, removed_at FROM users WHERE id = ?`;

// Keyed by the hash of a cookie the caller holds, so it reveals no more than the token form does.
const CLASSIFY_FAILURE_BY_SESSION_SQL =
  `SELECT id, suspended, removed_at FROM users WHERE id = (SELECT user_id FROM sessions WHERE id_hash = ?)`;

/** Removal beats suspension; a row with neither flag failed for some other reason. */
function codeForRow(row: { suspended: number | null; removed_at: number | null } | null): AuthFailureCode {
  if (!row) return "invalid_token";
  // Removal is checked first: removeMember does not clear `suspended`, so a
  // member an admin suspended and then removed carries both flags, and removal
  // is the more final of the two facts.
  if (Number(row.removed_at)) return "removed";
  if (row.suspended) return "suspended";
  // Neither flag set — the identity failed for some other reason (no personal
  // workspace membership, say). Nothing actionable to report.
  return "invalid_token";
}

/**
 * Distinguish "your access was revoked" from "that is not a token", WITHOUT
 * turning the endpoint into an account-existence oracle.
 *
 * The whole property rests on the lookup key: this selects on `token_hash`, the
 * SHA-256 of the token the caller actually presented. Nobody can produce a hash
 * that collides with a member's token without holding that member's token, so a
 * caller who guessed wrong finds no row and is told `invalid_token` — bit for
 * bit the answer they got before this function existed. There is no id, name or
 * email predicate here, and there must never be one: any lookup by a value an
 * attacker can enumerate would leak exactly what this is careful not to.
 *
 * Runs on the failure path only. The happy path resolves through IDENTITY_SQL
 * and never reaches here, so authenticating still costs one query.
 */
async function classifyAuthFailure(token: string, env: Env): Promise<AuthFailureCode> {
  if (!token) return "invalid_token";
  const row = await env.DB.prepare(CLASSIFY_FAILURE_SQL)
    .bind(await hashToken(token))
    .first<{ suspended: number | null; removed_at: number | null }>();
  return codeForRow(row);
}

/**
 * The same classification for the MCP OAuth-grant path, where there is no bearer
 * token in `users` to hash — the credential is the provider's own access token
 * and the user id arrives out of the grant.
 *
 * Looking a user up by id is safe HERE and nowhere else: `userId` is not
 * caller-supplied. @cloudflare/workers-oauth-provider sets it from a grant it
 * has already decrypted out of KV, so reaching this line means the caller
 * already holds a valid grant for that exact user. It is never reachable from a
 * guessed id, which is why classifyAuthFailure above must keep hashing instead.
 */
async function classifyAuthFailureByUserId(userId: string, env: Env): Promise<AuthFailureCode> {
  if (!userId) return "invalid_token";
  const row = await env.DB.prepare(CLASSIFY_FAILURE_BY_ID_SQL)
    .bind(userId)
    .first<{ suspended: number | null; removed_at: number | null }>();
  return codeForRow(row);
}

/**
 * The 401 body every auth guard in this file returns. Shared so the three
 * surfaces (REST, MCP, and the legacy AUTH_TOKEN guard in http.ts) cannot drift
 * into different shapes.
 */
function authFailureResponse(code: AuthFailureCode): Response {
  return json({ ok: false, error: AUTH_FAILURE_MESSAGE[code], code }, 401);
}

/** Said to every token alike while they are off, so that it tells nobody whether theirs was ever a good one. Null when it does not apply. */
export const TOKENS_ARE_OFF = "Token sign-in is off here. Sign in with a passkey, Google or single sign-on, or use a script key.";
const refuseWhileOff = async (token: string, env: Env): Promise<Response | null> =>
  !token.startsWith(SCRIPT_KEY_PREFIX) && (await tokensOff(env)) ? json({ ok: false, error: TOKENS_ARE_OFF, code: "tokens_off" }, 401) : null;

/** The 401 for a token that is nobody's. */
function unknownToken(token: string | null | undefined, env: Env): Response {
  return token && token === ownerSecret(env)
    ? json({ ok: false, error: AUTH_TOKEN_OPENS_NOBODY, code: "secret_replaced" }, 401)
    : authFailureResponse("invalid_token");
}

async function whyRefused(token: string, env: Env): Promise<Response> {
  await noteSign(env, "failed_sign_ins");
  const off = await refuseWhileOff(token, env);
  if (off) return off;
  if (isExampleToken(token)) return json({ ok: false, error: EXAMPLE_NO_LONGER_WORKS, code: "example_token" }, 401);
  const code = await classifyAuthFailure(token, env);
  return code === "invalid_token" ? unknownToken(token, env) : authFailureResponse(code);
}

/** Classify the request's bearer token or session, skipping the query when there is neither. */
async function unauthorized(request: Request, env: Env): Promise<Response> {
  const token = extractToken(request);
  if (token) {
    const again = (await refusedLately(request, token))?.answer;
    if (again) return json({ ok: false, ...again }, 401);
    const res = await whyRefused(token, env);
    const { error, code } = await res.clone().json<Refusal>();
    await noteRefusal(request, token, { error, code });
    return res;
  }
  const session = await sessionHash(request, env);
  if (!session) return authFailureResponse("invalid_token");
  if (!isFromDashboard(request)) {
    return json({ ok: false, error: "This request did not come from your dashboard" }, 403);
  }
  const row = await env.DB.prepare(CLASSIFY_FAILURE_BY_SESSION_SQL).bind(session)
    .first<{ id: string; suspended: number | null; removed_at: number | null }>();
  return authFailureResponse(row && isForAnotherPerson(request, row.id) ? "invalid_token" : codeForRow(row));
}

/**
 * Resolves identity or returns the 401 Response to send back.
 * Used as `const auth = await requireIdentity(req, env); if (auth instanceof Response) return auth;`
 */
export async function requireIdentity(request: Request, env: Env): Promise<Identity | Response> {
  const identity = await resolveIdentity(request, env);
  if (identity) return identity;
  return unauthorized(request, env);
}

/**
 * requireIdentity's twin for surfaces that administer the deployment rather than
 * serve one member: team administration, the cross-workspace repair counts in
 * /stats, the bulk backfills behind /vectorize-pending and /classify-pending, and
 * the integration connections, which are one blob per provider for the whole
 * brain. A signed-in member gets 403 rather than the data.
 *
 * Which permission a route needs is in ./permissions.ts. A route that is not there, or not under one, is refused to everybody.
 *
 * It is a gate, not a scope. Routes behind it that return memory CONTENT still
 * scope to the caller's readable set — "admin" has never meant permission to read
 * a member's personal workspace anywhere else in this codebase, and the review
 * queues that once did are why that is worth saying twice.
 */
export async function requireAdmin(request: Request, env: Env): Promise<Identity | Response> {
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  if (!canAsk(auth, request)) return json({ ok: false, error: "Forbidden" }, 403);
  return auth;
}

/** MCP handler twin: also accepts OAuth grant props when the bearer is not in users. */
export async function requireIdentityForMcp(
  request: Request,
  env: Env,
  oauthUserId?: string,
  linkedAt?: number,
  approvedBy?: string,
  tokenHash?: string,
  passkeyId?: string,
  signedInAt?: number,
  grant?: string,
  emailAt?: number,
): Promise<Identity | Response> {
  const identity = await resolveIdentityForRequest(request, env, oauthUserId, linkedAt, approvedBy, tokenHash, passkeyId, signedInAt, grant, emailAt);
  if (identity && !(identity instanceof Response)) return identity;
  // Bearer first, matching the resolve order above: a member signing in with the
  // token an admin issued them is classified by hashing it, exactly as REST does.
  const token = extractToken(request);
  if (token) {
    const off = oauthUserId ? null : await refuseWhileOff(token, env);
    if (off) return off;
    const code = await classifyAuthFailure(token, env);
    if (code !== "invalid_token") return authFailureResponse(code);
  }
  // Then the grant. A browser-OAuth client's access token is the provider's own
  // opaque form and is not in `users`, so the hash above finds nothing and this
  // is the only thing that can tell a suspended member why their MCP client
  // stopped working.
  if (oauthUserId) return authFailureResponse(await classifyAuthFailureByUserId(oauthUserId, env));
  return authFailureResponse("invalid_token");
}
