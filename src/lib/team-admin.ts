import { neverInSql, OFF_BY_ADMIN, WAITS } from "../license/waiting";
import type { Env } from "../env";
import { resolveConfig } from "../config";
import { keptHistorySql, keptMessage, keptNoteSql, keptPersonSql, KEPT_UNDONE } from "../hold/condition";
import { adminEventStatement, IF_CHANGED } from "./admin-audit";
import { hashToken } from "./identity";
import type { Identity } from "./identity";
import { addressConfirmedSql, oneMailboxSql, setAddressSql } from "../email-codes/address";
import { CHILD_ACCOUNT_SQL } from "../family/sql";
import { dropPasskeys, endAccessOf, endSessionsOf, endSignInsOf } from "./session"; import { unlinkedOf, type Unlinked } from "../oidc/flow";
import { onVisitSql, visitsOf, visitsSql, type OwnerVisit } from "./owner-visits";
import { ensureTenantBootstrap, firstTeamBecomesDefaultSql, isOwnerNow, OWNER_ID_SQL, type TenantRoots } from "./tenancy";
import { TOKENS_ON_SQL, tokensOff } from "./token-setting";
import {
  D1_MAX_BOUND_PARAMS, MAX_TEAMS_PER_PERSON, MEMBER_HISTORY_CHUNK, MEMBER_HISTORY_MAX_CHUNKS, MEMBER_HISTORY_SLICE,
} from "../constants";
import { deleteOrQueueEntryVectors, vectorIdsOf, type OwnedVectors } from "../vectorize/batch";
import { plain } from "../notify/text";
import { teamRoleOf, toTeamRole, type ShareMode, type TeamRole } from "./team-policy";
import { standingTouched } from "../standing/cache";
import { approvalsPossible } from "../oauth/sign-in-settings";
import { endConfirmation, settleStatements } from "../scim/settle";
import { keepStatements, keptForSharingSql, LEAVERS_ON_SQL, leavesMerges } from "../leavers/kept";

/** Team membership, workspace, and offboarding operations. */

export interface TeamMember {
  userId: string;
  name: string;
  email: string | null;
  /** Whether they confirmed that address with a code sent to it (src/email-codes/address.ts). Until then it is only what somebody typed. */
  emailConfirmed?: boolean;
  /** A child account in a family, or asked to be one: it may be without an address. */
  child?: true;
  role: "admin" | "member";
  suspended: boolean;
  /** The directory added them while new people waited for a license (src/license/waiting.ts). */
  waitsForLicense?: true;
  createdAt: number;
  /** When a token, passkey, connected app or sign-in was last seen here (LAST_SEEN_SQL), or null when nothing says so. Up to an hour old: LAST_USED_THROTTLE_MS in src/lib/identity.ts. */
  lastUsedAt: number | null;
  /** They signed in at least once, also when nobody can say when they last did. */
  seen: boolean;
  personalWorkspaceId: string;
  /** Entries living in the member's personal workspace. */
  privateEntries: number;
  /** Capture-visibility override: "personal", "company", or "" (inherit org default). */
  defaultShare: "personal" | "company" | "";
  /** Teams this person is on, limited to the ones the viewing admin is also on, in the admin's order. */
  teamIds: string[];
  /** The People manager who added them, by name, while they are in no shared locker at all. */
  addedBy?: string;
}

export async function generateToken(): Promise<{ token: string; tokenHash: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  // Base64url: safe in URLs, shell arguments and JSON without escaping.
  const token = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  return { token, tokenHash: await hashToken(token) };
}

/**
 * When each person was last seen, and whether they ever were. A session is gone some days after it ends, and a link or a confirmed
 * address says that somebody signed in once, not when they last did: those count for `seen` alone.
 * One read of each table, since sessions have no index by person. Five parts at most: D1 takes no more.
 */
const LAST_SEEN_SQL = `SELECT id, NULLIF(MAX(at), 0) AS at, MAX(seen) AS seen FROM (
      SELECT id, COALESCE(last_used_at, 0) AS at, last_used_at IS NOT NULL OR email_confirmed_at > 0 AS seen FROM users
      UNION ALL SELECT user_id, COALESCE(last_used_at, created_at), 1 FROM passkeys
      UNION ALL SELECT user_id, last_used_at, 1 FROM app_use
      UNION ALL SELECT user_id, created_at, 1 FROM sessions
      UNION ALL SELECT user_id, 0, 1 FROM user_identities) GROUP BY id`;

export async function listMembers(env: Env, visibleTeamIds: string[] = []): Promise<TeamMember[]> {
  const { results } = await env.DB.prepare(
    // scope-exempt: admin member list: the subselect counts rows in each member's OWN workspace (e.workspace_id = w.id) and yields a number, never content
    `WITH used AS (${LAST_SEEN_SQL}) SELECT u.id AS userId, u.name, u.email, ${addressConfirmedSql("u")} AS emailConfirmed, ${CHILD_ACCOUNT_SQL("u.id")} AS child, u.role, u.suspended, u.created_at AS createdAt,
            u.default_share AS defaultShare, used.at AS lastUsedAt, used.seen,
            w.id AS personalWorkspaceId,
            (SELECT COUNT(*) FROM entries e WHERE e.workspace_id = w.id) AS privateEntries,
            (SELECT b.name FROM users b WHERE b.id = u.added_by AND u.added_by <> '') AS addedBy,
            EXISTS (SELECT 1 FROM scim_users sy WHERE sy.user_id = u.id AND sy.suspended_by_sync = ${WAITS}) AS waits
     FROM users u
     JOIN memberships m ON m.user_id = u.id
     JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal'
     JOIN used ON used.id = u.id
     WHERE u.removed_at IS NULL OR u.removed_at = 0
     ORDER BY u.created_at ASC, u.id ASC`
  ).all<Omit<TeamMember, "teamIds" | "child" | "waitsForLicense"> & { defaultShare: string | null; child: number; waits: number }>();

  // One extra read, and none for a caller on no team. The ids travel as one JSON
  // parameter, so the list can never reach D1's bound-parameter limit.
  const teamsOf = new Map<string, Set<string>>();
  if (visibleTeamIds.length) {
    const { results: links } = await env.DB.prepare(
      `SELECT user_id AS userId, workspace_id AS workspaceId FROM memberships
        WHERE workspace_id IN (SELECT value FROM json_each(?))`,
    ).bind(JSON.stringify(visibleTeamIds)).all<{ userId: string; workspaceId: string }>();
    for (const l of links ?? []) {
      if (!teamsOf.has(l.userId)) teamsOf.set(l.userId, new Set());
      teamsOf.get(l.userId)!.add(l.workspaceId);
    }
  }
  return (results ?? []).map(({ addedBy, child, waits, ...r }) => ({
    ...r,
    emailConfirmed: !!r.emailConfirmed,
    ...(child && { child: true as const }),
    ...(addedBy && { addedBy }),
    ...(waits && { waitsForLicense: true as const }),
    teamIds: visibleTeamIds.filter((id) => teamsOf.get(r.userId)?.has(id)),
    suspended: !!r.suspended,
    // SQLite hands NULL back as null already; the coalesce is for D1's own
    // undefined-for-absent-column behaviour on a brain mid-migration.
    lastUsedAt: r.lastUsedAt ?? null,
    seen: !!r.seen,
    defaultShare: r.defaultShare === "company" ? "company" : r.defaultShare === "personal" ? "personal" : "",
  }));
}

/**
 * One person as a PEER may see them. Three fields, and the type is the
 * allowlist: everything on TeamMember above that is missing here is missing
 * deliberately.
 *   - `email`, `createdAt` and `lastUsedAt` are personal data about a colleague.
 *   - `privateEntries` counts rows in a workspace the caller cannot read, and a
 *     count is still a fact about someone's private memory.
 *   - `personalWorkspaceId` is a scoping key, so publishing it hands every
 *     member the identifier every other member's rows are keyed by.
 *   - `defaultShare` is a policy no peer has a say over.
 *   - `suspended` is an employment fact; see listRoster's WHERE.
 * `userId` stays because the client needs a stable key to mark "you".
 */
export interface RosterMember {
  userId: string;
  name: string;
  role: "admin" | "member";
}

/**
 * The people in the caller's own teams: names and roles, nothing else.
 *
 * The member-facing twin of listMembers. Two things make it safe to hand to a
 * non-admin, and both are properties of the query rather than of the caller:
 *
 * 1. The columns are named POSITIVELY. It is a three-column SELECT, not
 *    `u.*` with fields deleted afterwards — so a column added to `users`
 *    tomorrow (the next `lastUsedAt`) cannot appear here by default. Widening
 *    this list has to be a deliberate edit to this line, which is what
 *    test/integration/team-roster.test.ts's exhaustive key assertion pins.
 * 2. The set of PEOPLE is scoped through `memberships` to the workspace ids on
 *    the caller's resolved identity — never a bare `FROM users`. Constraint 1
 *    applies to people as much as to memories: on a deployment with two company
 *    workspaces, this join is the thing that stops one team's roster reaching
 *    the other.
 *
 * Suspended members are omitted rather than flagged. A suspended member cannot
 * authenticate, so they are not someone you can share with; and publishing the
 * flag would publish an employment fact only an admin has business knowing.
 * Admins keep the full picture — suspension included — through GET /team/members.
 *
 * DISTINCT because a colleague in two of the caller's teams is two membership
 * rows and one person.
 *
 * COLLATE NOCASE on the sort because SQLite's default BINARY collation orders
 * every uppercase letter before every lowercase one, so "alice" would come
 * after "Zoe" and a team with mixed-case names would read as unsorted. `u.id`
 * stays as the tiebreaker so two people with the same name still have a stable
 * order.
 */
export async function listRoster(env: Env, companyWorkspaceIds: string[]): Promise<RosterMember[]> {
  // A member of no team has no peers. Returning early also keeps the IN () list
  // from rendering empty, which SQLite rejects.
  if (!companyWorkspaceIds.length) return [];
  const placeholders = companyWorkspaceIds.map(() => "?").join(", ");
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT u.id AS userId, u.name AS name, u.role AS role
       FROM users u
       JOIN memberships m ON m.user_id = u.id
      WHERE m.workspace_id IN (${placeholders})
        AND u.suspended = 0
        AND (u.removed_at IS NULL OR u.removed_at = 0)
      ORDER BY u.name COLLATE NOCASE ASC, u.id ASC`,
  ).bind(...companyWorkspaceIds).all<{ userId: string; name: string | null; role: string }>();
  return (results ?? []).map((r) => ({
    userId: r.userId,
    name: r.name || "",
    // Narrowed rather than cast: the column is free text in SQLite, and an
    // unexpected value reading as "member" is the safe direction.
    role: r.role === "admin" ? "admin" : "member",
  }));
}

/**
 * Display names for ids that appear in an audit trail.
 *
 * NOT listRoster, and the difference is the whole point: listRoster excludes
 * suspended and removed people, and the two events an auditor most needs to
 * read are `member_suspended` and `member_removed`, whose subjects are
 * exactly those people. A trail that cannot name the person it is about is
 * not a trail.
 *
 * By-id, on ids that came out of admin_events / entry_events — the same
 * shape lookupActorLabels already uses — and it returns nothing but id and
 * name. It is reached only from GET /team/activity, which is requireAdmin,
 * and it publishes strictly less about a person than GET /team/members
 * already does on the same deployment.
 */
export async function lookupAuditNames(env: Env, ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter(Boolean))];
  // No ids, no statement. A feed whose every row carries an empty actor and an
  // empty subject — a solo brain's, typically — costs one subrequest, not two.
  // It also keeps `IN ()` from rendering empty, which SQLite rejects.
  if (!unique.length) return new Map();
  const names = new Map<string, string>();
  // Chunked against the platform's bound-parameter ceiling, the way every other
  // dynamic IN-list in src/ is (entries/import.ts, graph/traverse.ts,
  // insight/weekly.ts). The caller is GET /team/activity, whose `limit` is
  // admitted up to 100 and whose every admin row can carry TWO different people
  // — an actor and a subject — so one page can name up to 200 people. Unchunked
  // that is 200 bound parameters against a ceiling of 100: D1 rejects the
  // statement outright, and there is no try/catch between this line and the
  // platform, so the rejection is a 500 on every page of that team's compliance
  // feed rather than a degraded one. See the note at the route.
  //
  // Each id is bound ONCE, so the chunk is the whole ceiling rather than the
  // halved one the two-alias slice in insight/weekly.ts needs. That makes the
  // worst case two statements — two of the ~5 D1 calls this route spends of
  // its self-imposed ~50-call budget per invocation (the platform's real
  // ceiling is 1,000) — and the common case, a page naming a hundred people or
  // fewer, is the one statement it has always been.
  //
  // The maps are MERGED, not replaced: a person whose id lands in the second
  // chunk is named in the response exactly like one in the first.
  for (let i = 0; i < unique.length; i += D1_MAX_BOUND_PARAMS) {
    const chunk = unique.slice(i, i + D1_MAX_BOUND_PARAMS);
    const placeholders = chunk.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      // Removed and suspended rows are INCLUDED, unlike lookupActorLabels and
      // listRoster. See the doc comment: those are the subjects of the rows an
      // auditor came for.
      `SELECT id, name FROM users WHERE id IN (${placeholders})`,
    ).bind(...chunk).all<{ id: string; name: string | null }>();
    // A blank name is NOT an entry. Callers publish this as "a name or null" —
    // two states — and mapping a NULL or empty `users.name` to "" invents a
    // third that no consumer's contract admits: one written `actor ?? "System"`
    // renders an empty cell, one written `actor || "Removed account"` renders a
    // label, for the same row. Dropping the row makes the caller's `?? null`
    // produce the null it already documents.
    for (const r of results ?? []) if (r.name) names.set(r.id, r.name);
  }
  return names;
}

export class TeamAdminError extends Error {
  constructor(public status: number, message: string, /** For a screen that says it in its own language. */ public code?: string) {
    super(message);
  }
}

/** For anybody but the owner, admins included. Each write below holds the rule itself: ownership may move after a check made before it. */
export const ownerProtected = () => new TeamAdminError(403, "Only the owner can change the owner's account.", "owner_protected");
/** Why a write about `userId` changed nothing, when it is that they are the owner and `actorId` is not. */
async function refuseIfOwner(env: Env, userId: string, actorId: string): Promise<void> {
  if (userId !== actorId && (await isOwnerNow(env, userId))) throw ownerProtected();
}
/** Why a write changed nothing, when it is that `actorId` is no active admin any more. */
async function refuseIfNoAdmin(env: Env, actorId: string): Promise<void> {
  if (!(await env.DB.prepare(`SELECT ${activeAdminSql("?")} AS ok`).bind(actorId).first<{ ok: number }>())?.ok) throw new TeamAdminError(403, "Forbidden", "admin_only");
}

export function changedRows(result: D1Result<unknown>): number {
  const meta = result.meta as Record<string, number>;
  return meta.changes ?? meta.rows_written ?? 0;
}

/** Same cap the team-name field enforces (renameTeamWorkspace). */
export const MAX_MEMBER_NAME_LENGTH = 60;
/** RFC 5321 caps the forward-path at 254 octets. */
export const MAX_MEMBER_EMAIL_LENGTH = 254;
/** Loose: shape, not deliverability: something, an @, a dot. No character that nobody sees: somebody's address with one at the end would look like theirs and count as another. */
export const EMAIL_SHAPE = /^[^\s@\p{C}\p{DI}\u2800]+@[^\s@\p{C}\p{DI}\u2800]+\.[^\s@\p{C}\p{DI}\u2800]+$/u;
/** What a request sends as an address: text, null or nothing. */
export function assertEmailText(email: unknown): asserts email is string | null | undefined {
  if (email !== undefined && email !== null && typeof email !== "string") throw new TeamAdminError(400, "That does not look like an email address", "email_invalid");
}

/** Names are one line: they stand in mails, exports and what AI apps read, where a line break could pass for something else. */
function typedName(typed: string): string {
  const name = plain(typed);
  // Account sync takes it out instead (memberName, src/scim/people.ts): a refusal would stop the sync.
  if (name.includes("://")) throw new TeamAdminError(400, "A name cannot contain a web address. Take out the \"://\".", "name_has_link");
  return name;
}

function validateMemberName(typed: string): string {
  const name = typedName(typed);
  if (!name) throw new TeamAdminError(400, "name is required", "name_needed");
  if (name.length > MAX_MEMBER_NAME_LENGTH) {
    throw new TeamAdminError(400, `Member names are limited to ${MAX_MEMBER_NAME_LENGTH} characters`, "name_too_long");
  }
  return name;
}

function validateMemberEmail(email: string): string {
  if (email.length > MAX_MEMBER_EMAIL_LENGTH) {
    throw new TeamAdminError(400, `Email addresses are limited to ${MAX_MEMBER_EMAIL_LENGTH} characters`, "email_too_long");
  }
  if (!EMAIL_SHAPE.test(email)) {
    throw new TeamAdminError(400, "That does not look like an email address", "email_invalid");
  }
  return email;
}

/**
 * The one INSERT/UPDATE failure that is a member-visible refusal rather than a
 * fault: idx_users_email (db/schema.sql) said no. Both D1 and node:sqlite surface
 * SQLite's own message.
 */
function isUniqueEmailViolation(e: unknown): boolean {
  return /UNIQUE constraint failed: users\.email/i.test(String((e as { message?: string })?.message ?? e));
}

export async function createMember(
  env: Env,
  input: {
    name?: string; email?: string | null; role?: "admin" | "member";
    /** Join this company team instead of the oldest one; every write needs `actorId` to still be an active admin on it. */
    team?: { id: string; actorId: string };
    /** Instead of a team: a People manager adds them to no shared locker, if `may` holds in every write (src/people/manager.ts). */
    manager?: { id: string; may: string; args: unknown[] };
  },
  /** Statements that must land with the new person or not at all (the account sync's own row). */
  also: (userId: string) => D1PreparedStatement[] = () => [],
): Promise<{ member: TeamMember; token: string }> {
  const name = validateMemberName(input.name?.trim() ?? "");
  const role = input.role === "admin" ? "admin" : "member";
  const email = input.email?.trim() || null;
  if (email) validateMemberEmail(email);

  if (email) {
    // In any case: two spellings of one mailbox would leave neither of them a way in (src/email-codes/address.ts).
    const existing = await env.DB.prepare(`SELECT id FROM users WHERE lower(email) = lower(?)`).bind(email).first();
    if (existing) throw new TeamAdminError(409, "A member with that email already exists", "email_taken");
  }

  const now = Date.now();
  const userId = `usr-${crypto.randomUUID()}`;
  const workspaceId = `ws-${crypto.randomUUID()}`;
  const { manager } = input;
  const teamId = manager ? "" : input.team?.id
    ?? (await env.DB.prepare(
      `SELECT id FROM workspaces WHERE kind = 'company' ORDER BY created_at LIMIT 1`,
    ).first<{ id: string }>())?.id;
  if (!teamId && !manager) throw new TeamAdminError(500, "Deployment is not provisioned");

  // The caller may have lost their place since the route checked (the route always passes a
  // team, so the gate always applies; the ungated branch is for direct callers such as tests
  // and seed scripts), so each insert re-checks it and a refusal writes nothing at all.
  const { actorId } = input.team ?? {};
  const gate = manager ? ` WHERE ${manager.may}` : input.team
    ? ` WHERE ${activeAdminSql("?")} AND ${onTeamSql("?", "?")} AND EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND kind = 'company' AND deleting = '')${role === "admin" ? ` AND ? = ${OWNER_ID_SQL}` : ""}`
    : "";
  const gateArgs = manager ? manager.args : input.team ? [actorId, actorId, teamId, teamId, ...(role === "admin" ? [actorId] : [])] : [];

  const { token, tokenHash } = await generateToken();
  try {
    const written = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO users (id, name, email, role, token_hash, suspended, created_at, never_signed_in, added_by) SELECT ?, ?, ${oneMailboxSql("?3")}, ?, ?, 0, ?, 1, ?${gate}`,
      ).bind(userId, name, email, role, tokenHash, now, manager?.id ?? "", ...gateArgs),
      env.DB.prepare(`INSERT INTO workspaces (id, kind, name, created_at) SELECT ?, 'personal', ?, ?${gate}`).bind(workspaceId, name, now, ...gateArgs),
      env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?, ?, ?${gate}`).bind(userId, workspaceId, now, ...gateArgs),
      ...(teamId ? [env.DB.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?, ?, ?${gate}`).bind(userId, teamId, now, ...gateArgs)] : []),
      ...also(userId),
    ]);
    if (manager && !changedRows(written[0])) throw new TeamAdminError(403, "Forbidden", "role_ended");
    if (input.team && !changedRows(written[0])) throw role === "admin" && !(await isOwnerNow(env, input.team.actorId)) ? onlyOwnerAddsAdmins() : new TeamAdminError(404, "No team found with that ID", "locker_gone");
  } catch (e) {
    // The pre-check above is advisory: two concurrent POSTs can both pass it.
    // idx_users_email with oneMailboxSql, for other letters, is the real constraint, and the
    // race's loser surfaces here as the same 409 the winner's pre-check would have produced.
    if (isUniqueEmailViolation(e)) throw new TeamAdminError(409, "A member with that email already exists", "email_taken");
    throw e;
  }

  return {
    member: {
      userId, name, email, role, suspended: false, createdAt: now,
      lastUsedAt: null,
      seen: false,
      personalWorkspaceId: workspaceId, privateEntries: 0, defaultShare: "", teamIds: teamId ? [teamId] : [],
    },
    token,
  };
}

/**
 * Rotates a member's token; the previous one stops resolving immediately. A reset is how an admin takes an
 * account back, so in the same batch it also revokes the person's active export tokens and script keys, which would outlive
 * a stolen admin token, and removes the sign-in linked to them and their passkeys. Both are returned so the caller can record
 * them, and both are gated on the new hash being in place: a refused rotation changes nothing.
 * Only the owner (`actorId`) resets another admin's. Theirs only they do, and keep their link and passkeys. With token sign-in off they have no
 * token to take back, so not even they can: it would only sign them out.
 */
export async function rotateMemberToken(
  env: Env, userId: string, actorId = "",
): Promise<{ token: string; unlinked: Unlinked | null; revokedExportTokens: { id: string; name: string; teamIds: string[]; scriptKey: boolean }[] }> {
  const { token, tokenHash } = await generateToken();
  // Removed members are 404s, like every sibling write: a token minted for a tombstoned row
  // could never authenticate, and handing an admin a credential-shaped dead end invites sharing it.
  const [result, revoked, link, passkeys] = await env.DB.batch<{ id: string; name: string; teamIds: string; scopes: string; label: string }>([
    env.DB.prepare(
      `UPDATE users SET token_hash = ?, email_confirmed = '' WHERE id = ? AND (removed_at IS NULL OR removed_at = 0) AND (id <> ${OWNER_ID_SQL} OR (id = ? AND ${TOKENS_ON_SQL})) AND ${signInBySql("users", "?")} AND ${activeAdminSql("?")}`,
    ).bind(tokenHash, userId, actorId, actorId, actorId),
    env.DB.prepare(
      `UPDATE export_tokens SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND token_hash = ?)
       RETURNING id, name, team_ids AS teamIds, scopes`,
    ).bind(Date.now(), userId, userId, tokenHash),
    env.DB.prepare(
      `DELETE FROM user_identities WHERE user_id = ? AND user_id <> ${OWNER_ID_SQL}
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_identities.user_id AND u.token_hash = ?) RETURNING label`,
    ).bind(userId, tokenHash),
    dropPasskeys(env, userId, `u.token_hash = ? AND u.id <> ${OWNER_ID_SQL}`, tokenHash), ...endSessionsOf(env, userId, "u.token_hash = ?", tokenHash),
  ]);
  if (!changedRows(result)) {
    await refuseIfAdmin(env, userId, actorId);
    await refuseIfNoAdmin(env, actorId);
    if ((await tokensOff(env)) && (await isOwnerNow(env, userId))) throw new TeamAdminError(403, "Only the owner can do this");
    throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
  }
  return {
    token,
    unlinked: unlinkedOf(link, passkeys),
    // RETURNING hands back exactly the rows this statement revoked, so none is missed or uncounted.
    revokedExportTokens: (revoked?.results ?? []).map(t => ({ id: t.id, name: t.name, teamIds: JSON.parse(t.teamIds) as string[], scriptKey: t.scopes !== "" })),
  };
}

export async function setMemberSuspended(env: Env, actorId: string, userId: string, suspended: boolean): Promise<void> {
  if (userId === actorId && suspended) {
    throw new TeamAdminError(400, "You cannot suspend your own account", "own_account");
  }
  const value = suspended ? 1 : 0;
  // Keep the owner and last-admin checks inside the write. Concurrent updates are
  // serialized by D1, so the second writer sees the first writer's result.
  // Any admin may restore a member, and the owner: it takes nothing away. Everybody else comes back only by the owner.
  const [result] = await env.DB.batch([env.DB.prepare(
    `UPDATE users AS target
        SET suspended = ?, email_confirmed = ''
      WHERE target.id = ?
        AND (target.removed_at IS NULL OR target.removed_at = 0)
        AND CASE ? WHEN 0 THEN (target.id = ${OWNER_ID_SQL} OR ${signInBySql("target", "?")})
          ELSE (target.id <> ${OWNER_ID_SQL} AND (target.role != 'admin' OR EXISTS (
            SELECT 1 FROM users AS other
             WHERE other.id != target.id
               AND other.role = 'admin'
               AND other.suspended = 0
               AND (other.removed_at IS NULL OR other.removed_at = 0)
          ))) END
        AND ${activeAdminSql("?")}`,
  ).bind(value, userId, value, actorId, actorId), ...(suspended ? endSignInsOf(env, userId, `u.suspended = 1 AND u.id <> ${OWNER_ID_SQL} AND ${activeAdminSql("?")}`, actorId) : []), // an owner already suspended keeps their passkeys, and after a refused restore somebody is suspended too
    // An admin's decision stands: from here the account sync cannot lift this suspension.
    env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = CASE WHEN ? = 1 AND suspended_by_sync > 1 THEN ${OFF_BY_ADMIN} ELSE 0 END WHERE user_id = ? AND EXISTS (SELECT 1 FROM users u WHERE u.id = scim_users.user_id AND u.suspended = ?) AND ${activeAdminSql("?")}`)
      .bind(value, userId, value, actorId),
    // Out of the lockers a directory group put them in, or back into them.
    ...settleStatements(env, { people: [userId] })]);
  if (changedRows(result)) return;

  const target = await env.DB.prepare(
    `SELECT role, removed_at FROM users WHERE id = ?`,
  ).bind(userId).first<{ role: string; removed_at: number | null }>();
  if (!target || Number(target.removed_at)) {
    throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
  }
  if (suspended) await refuseIfOwner(env, userId, actorId);
  await refuseIfNoAdmin(env, actorId);
  if (!suspended && !(await isOwnerNow(env, actorId))) await refuseIfOwnersToRestore(env, userId, actorId);
  if (suspended && target.role === "admin") {
    throw new TeamAdminError(400, "Cannot suspend the last active admin", "last_admin");
  }
  throw new TeamAdminError(409, "Member state changed concurrently; try again", "changed");
}

/**
 * Sets one member's capture-visibility override. "inherit" clears it, falling
 * back to the org's TEAM_DEFAULT_WORKSPACE config. Existing rows are untouched:
 * this governs where NEW captures land.
 */
export async function setMemberDefaultShare(
  env: Env,
  userId: string,
  value: "personal" | "company" | "inherit",
  actorId = "",
): Promise<void> {
  const stored = value === "inherit" ? "" : value;
  // Removed members are 404s, like the sibling writes — a tombstone has no
  // capture policy left to set.
  const result = await env.DB.prepare(
    `UPDATE users SET default_share = ? WHERE id = ? AND (removed_at IS NULL OR removed_at = 0) AND (id = ? OR id <> ${OWNER_ID_SQL}) AND ${SELF_OR_ADMIN}`,
  ).bind(stored, userId, actorId, actorId, actorId).run();
  if (changedRows(result)) return;
  await refuseIfOwner(env, userId, actorId);
  if (userId !== actorId) await refuseIfNoAdmin(env, actorId);
  throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
}

/**
 * Soft offboarding: marks the member removed, deletes their personal workspace
 * and everything in it. Company-layer entries they authored STAY — they are the
 * team's shared memory now, and actor_id remains as history. The caller (route
 * layer) owns the confirmation UX; this function owns the guardrails:
 *   - you cannot remove yourself (suspending yourself is already blocked, and
 *     removal is strictly more final);
 *   - nobody can remove the owner;
 *   - the last active admin cannot be removed.
 * With leaver lockers on (src/leavers/) the personal workspace is kept instead, and `kept` says so.
 * `keep`: the admin was told it is kept, so nobody is removed once that is switched off.
 */
export async function removeMember(
  env: Env,
  actorId: string,
  userId: string,
  keep = false,
): Promise<RemovalProgress> {
  if (userId === actorId) {
    throw new TeamAdminError(400, "You cannot remove your own account", "own_account");
  }
  let target = await env.DB.prepare(
    `SELECT role, removed_at FROM users WHERE id = ?`,
  ).bind(userId).first<{ role: string; removed_at: number | null }>();
  if (!target) throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");

  if (!Number(target.removed_at)) {
    // Claim removal before cleanup. This atomic transition protects the admin
    // invariant; the idempotent cleanup below can be retried after a failure.
    const at = Date.now();
    const keeping = keepStatements(env, userId, actorId, at);
    const results = await env.DB.batch([env.DB.prepare(
      `UPDATE users AS target
          SET removed_at = ?, email_confirmed = ''
        WHERE target.id = ?
          AND target.id != ?
          AND target.id <> ${OWNER_ID_SQL}
          AND (target.removed_at IS NULL OR target.removed_at = 0)
          AND NOT ${keptPersonSql("target.id")}
          AND (
            target.role != 'admin'
            OR EXISTS (
              SELECT 1 FROM users AS other
               WHERE other.id != target.id
                 AND other.role = 'admin'
                 AND other.suspended = 0
                 AND (other.removed_at IS NULL OR other.removed_at = 0)
            )
          )
          ${keep ? `AND (${LEAVERS_ON_SQL} OR ${neverInSql("target.id")})` : ""}
          AND ${activeAdminSql("?")}`,
    ).bind(at, userId, actorId, actorId), ...endAccessOf(env, userId, "u.removed_at <> 0"), leavesMerges(env, userId),
      // Freed with the account, so the same sign-in can be linked again if the person comes back.
      env.DB.prepare(
        `DELETE FROM user_identities WHERE user_id = ? AND EXISTS (SELECT 1 FROM users u WHERE u.id = user_identities.user_id AND u.removed_at <> 0)`,
      ).bind(userId),
      ...keeping,
      env.DB.prepare(
        `DELETE FROM scim_users WHERE user_id = ? AND EXISTS (SELECT 1 FROM users u WHERE u.id = scim_users.user_id AND u.removed_at <> 0)`,
      ).bind(userId),
      env.DB.prepare(
        `DELETE FROM scim_group_members WHERE user_id = ? AND EXISTS (SELECT 1 FROM users u WHERE u.id = scim_group_members.user_id AND u.removed_at <> 0)`,
      ).bind(userId)]);
    if (changedRows(results[results.length - 2 - keeping.length])) return { done: true, removedEntries: 0, removedVectors: 0, kept: true };
    if (!changedRows(results[0])) {
      const now = await env.DB.prepare(
        `SELECT role, removed_at, ${keptPersonSql("users.id")} AS kept, (${LEAVERS_ON_SQL} OR ${neverInSql("users.id")}) AS keeps FROM users WHERE id = ?`,
      ).bind(userId).first<{ role: string; removed_at: number | null; kept: number; keeps: number }>();
      target = now;
      if (!target) throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
      if (!Number(target.removed_at)) { await refuseIfOwner(env, userId, actorId); await refuseIfNoAdmin(env, actorId); }
      if (!Number(target.removed_at) && now?.kept) throw new TeamAdminError(409, keptMessage(KEPT_UNDONE.person), "on_hold");
      if (!Number(target.removed_at) && keep && !now?.keeps) {
        throw new TeamAdminError(409, "Nobody was removed. Their My Locker may not be kept any more; look again.", "not_kept");
      }
      if (!Number(target.removed_at) && target.role === "admin") {
        throw new TeamAdminError(400, "Cannot remove the last active admin", "last_admin");
      }
      if (!Number(target.removed_at)) {
        throw new TeamAdminError(409, "Member state changed concurrently; try again", "changed");
      }
    }
  }

  const personal = await env.DB.prepare(
    `SELECT w.id AS wid FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal' WHERE m.user_id = ?1 AND NOT ${keptForSharingSql("?1")}`,
  ).bind(userId).first<{ wid: string }>();
  if (!personal) throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");

  return cleanupMemberData(env, userId, personal.wid, { by: actorId });
}

export interface RemovalProgress {
  /** Nothing was deleted: My Locker waits for an admin (src/leavers/), and the removal is recorded already. */
  kept?: true;
  /** False while history remains: the caller answers 202, and writes no audit yet. */
  done: boolean;
  removedEntries: number;
  /** Vectors deleted or queued for the nightly drain. Only those whose queue could not be written are left behind, and not counted. */
  removedVectors: number;
  /** Entry ids whose history is not fully cleaned yet (done: false only). */
  remaining?: number;
  /** Rows written by this call, for the nightly budget. */
  rowsWritten?: number;
  /**
   * True only for the specific done:false case where every history chunk is already clear and
   * the one thing left is a final batch too big for what `rowsLeft` has left this call (the
   * nightly resume, never the dashboard's unbounded call). Distinct from an ordinary done:false
   * (still working through history, making progress every night on its own): a removal whose
   * final batch alone exceeds the whole nightly budget stalls HERE forever on a brain where the
   * trash purge writes something every night, since `allowOversize` never sees a night to fire on
   * its own (T-0089.7.5) — the caller uses this flag to force one.
   */
  blockedByBudget?: boolean;
}

/**
 * A member's data cleanup, chain-safe and resumable. History goes first, in bounded bottom-up
 * chunks (so no chain is ever left with a gap or an orphan); only when none remains does the
 * one final batch delete the rows themselves, the trash rows, the membership and the workspace.
 * `rowsLeft` (the nightly resume) shrinks each chunk and defers a final batch that would not fit,
 * unless `allowOversize` (a night when the purge wrote nothing, or one the caller is forcing —
 * see `RemovalProgress.blockedByBudget`).
 */
export async function cleanupMemberData(
  env: Env,
  userId: string,
  personalWid: string,
  /** `by`: who asks. Without it the nightly run does, which goes on with what somebody began. `maxVectors`: how many are deleted here; the others are queued. */
  opts: { maxVectors?: number; rowsLeft?: number; allowOversize?: boolean; ctx?: ExecutionContext; by?: string } = {},
): Promise<RemovalProgress> {
  let rowsWritten = 0;
  const left = () => (opts.rowsLeft ?? Infinity) - rowsWritten;

  // Affected ids, collected once per call. A: rows and trash rows the member owns; B: entries whose
  // history carries the member's personal-era versions (shared out since), minus A.
  const idsA = new Set<string>();
  {
    const { results } = await env.DB.prepare(
      // scope-exempt: offboarding: ids in the removed member's own workspace
      `SELECT id FROM entries WHERE workspace_id = ?1 UNION SELECT id FROM entries_trash WHERE workspace_id = ?1`,
    ).bind(personalWid).all<{ id: string }>();
    for (const r of results ?? []) idsA.add(r.id);
  }
  const idsB: string[] = [];
  {
    const { results } = await env.DB.prepare(
      // scope-exempt: offboarding: versions stamped with the removed member's personal workspace
      `SELECT DISTINCT entry_id FROM entry_versions WHERE workspace_id = ?1`,
    ).bind(personalWid).all<{ entry_id: string }>();
    for (const r of results ?? []) if (!idsA.has(r.entry_id)) idsB.push(r.entry_id);
  }

  // Work units: slices of ids, each deleted a chunk at a time until it returns fewer than asked.
  type Unit = { kind: "A" | "B"; ids: string[] };
  const slices = (kind: "A" | "B", ids: string[]): Unit[] => {
    const out: Unit[] = [];
    for (let i = 0; i < ids.length; i += MEMBER_HISTORY_SLICE) out.push({ kind, ids: ids.slice(i, i + MEMBER_HISTORY_SLICE) });
    return out;
  };
  const units = [...slices("A", [...idsA]), ...slices("B", idsB)];
  let executions = 0;
  while (units.length && executions < MEMBER_HISTORY_MAX_CHUNKS) {
    const chunk = Math.min(MEMBER_HISTORY_CHUNK, Math.floor(left() / 2));
    if (chunk < 1) break;
    const unit = units[0];
    const res = unit.kind === "A"
      ? await env.DB.prepare(
        // scope-exempt: offboarding: oldest versions first of entries the removed member owns. hold: asks
        `DELETE FROM entry_versions WHERE id IN (
           SELECT v.id FROM entry_versions v WHERE v.entry_id IN (SELECT value FROM json_each(?1)) AND NOT ${keptNoteSql("v.entry_id")} ORDER BY v.seq LIMIT ?2)`,
      ).bind(JSON.stringify(unit.ids), chunk).run()
      : await env.DB.prepare(
        // scope-exempt: offboarding: versions up to the newest one stamped with the removed member's personal workspace, oldest first
        // hold: asks. What a shared note that is under one keeps from before it was shared waits, and so do the last two statements below
        `DELETE FROM entry_versions WHERE id IN (
           SELECT v.id FROM entry_versions v
            WHERE v.entry_id IN (SELECT value FROM json_each(?1))
              AND v.seq <= (SELECT MAX(w.seq) FROM entry_versions w WHERE w.entry_id = v.entry_id AND w.workspace_id = ?2)
              AND NOT ${keptNoteSql("v.entry_id")}
            ORDER BY v.seq LIMIT ?3)`,
      ).bind(JSON.stringify(unit.ids), personalWid, chunk).run();
    executions++;
    const n = changedRows(res);
    rowsWritten += 2 * n;
    if (n < chunk) units.shift();
  }
  if (units.length) {
    return { done: false, removedEntries: 0, removedVectors: 0, remaining: units.reduce((n, u) => n + u.ids.length, 0), rowsWritten };
  }

  const count = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1) AS entries,
            (SELECT COUNT(*) FROM entries_trash WHERE workspace_id = ?1) AS trashed,
            (SELECT COUNT(*) FROM edges WHERE workspace_id = ?1) AS edges,
            (SELECT COUNT(*) FROM entries WHERE workspace_id = ?1 AND instr(lower(tags), '"standing:active"') > 0) AS standing`,
  ).bind(personalWid).first<{ entries: number; trashed: number; edges: number; standing: number }>();
  const removedEntries = count?.entries ?? 0;
  // A final batch that would not fit the night's budget waits for a night when nothing else wrote,
  // unless it is the only thing left to do (the 3.7 route paid this cost at click time).
  // +6 per entries row and +6 per trashed row for their own life-end marker INSERT: one
  // entry_events row costs 6 rows written on this schema (the row, its own PK autoindex,
  // idx_entry_events_entry, idx_entry_events_created, idx_entry_events_actor, and
  // idx_entry_events_life_end -- R23 -- since a life-end marker always matches that last index's
  // own predicate).
  const estimate = 10 * removedEntries + 3 * (count?.trashed ?? 0) + 6 * (count?.edges ?? 0)
    + 6 * removedEntries + 6 * (count?.trashed ?? 0);
  if (opts.rowsLeft !== undefined && estimate > left() && !opts.allowOversize) {
    return { done: false, removedEntries: 0, removedVectors: 0, remaining: removedEntries + (count?.trashed ?? 0), rowsWritten, blockedByBudget: true };
  }

  // The vectors first: after the batch no row knows them any more, and a run can end in between. What a removed person had
  // is not searched, so it does not matter that the rows stay a little longer. What the trash lists is there no more, as a rule.
  const { results: vectorRows } = await env.DB.prepare(
    `SELECT id, vector_ids FROM entries WHERE workspace_id = ?1 AND vector_ids != '[]'
      UNION ALL SELECT id, vector_ids FROM entries_trash WHERE workspace_id = ?1 AND vector_ids != '[]'`,
  ).bind(personalWid).all<{ id: string; vector_ids: string }>();
  const owned: OwnedVectors[] = vectorRows.map((r) => ({ entryId: r.id, vectorIds: vectorIdsOf(r.vector_ids) }));
  const removedVectors = await deleteOrQueueEntryVectors(env, owned, { maxIds: opts.maxVectors });

  const offboardNow = Date.now();
  await env.DB.batch([
    // The counts, never the content. In the batch, because nothing finds the removal again after it. Once, also when a hold keeps
    // some of the history and the nightly run comes back for it.
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?1, ?2, u.id, '', 'member_removed', ?3, ?4 FROM users u
        WHERE u.id = ?5 AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = u.id AND m.workspace_id = ?6)
          AND NOT EXISTS (SELECT 1 FROM admin_events a WHERE a.event = 'member_removed' AND a.target_user_id = u.id AND a.created_at >= ABS(u.removed_at))`,
    ).bind(crypto.randomUUID(), opts.by ?? "", JSON.stringify({ removedEntries, removedVectors, ...(opts.by ? {} : { resumed: true }) }), offboardNow, userId, personalWid),
    // A version written between the chunks and here (a racing writer) must not outlive its entry.
    env.DB.prepare(
      // scope-exempt: offboarding: leftover versions of the removed member's rows and trash rows. hold: asks
      `DELETE FROM entry_versions WHERE entry_id IN (SELECT id FROM entries WHERE workspace_id = ?1 UNION SELECT id FROM entries_trash WHERE workspace_id = ?1)
         AND NOT ${keptNoteSql("entry_versions.entry_id")}`,
    ).bind(personalWid),
    // A life-end marker, in the SAME batch as the DELETE below -- a fire-and-forget write here
    // could be lost, leaking a removed member's history into whoever reuses the id later.
    env.DB.prepare(
      // scope-exempt: offboarding: one life-end marker per entry this batch's own DELETE removes
      `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), id, '', 'deleted',
                json_object('reason', 'offboarding', 'trash', json('false'), 'channel', 'system:offboarding'), ?2
           FROM entries WHERE workspace_id = ?1`,
    ).bind(personalWid, offboardNow),
    // Already trashed: the same life-end marker every retention purge writes.
    env.DB.prepare(
      // scope-exempt: offboarding: one life-end marker per trash row this batch's own DELETE removes
      `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at)
         SELECT lower(hex(randomblob(16))), id, '', 'purged',
                json_object('reason', 'offboarding', 'channel', 'system:offboarding'), ?2
           FROM entries_trash WHERE workspace_id = ?1`,
    ).bind(personalWid, offboardNow),
    // Edges before entries: the edge delete resolves endpoints through the
    // entries table, so it has to run while the rows still exist.
    env.DB.prepare(
      // scope-exempt: offboarding: deletes exactly the edges whose endpoints are in the removed member's workspace, per the two subselects
      // hold: not asked: My Locker, which no hold covers, and a link never joins two lockers
      `DELETE FROM edges WHERE source_id IN (SELECT id FROM entries WHERE workspace_id = ?) OR target_id IN (SELECT id FROM entries WHERE workspace_id = ?)`,
    ).bind(personalWid, personalWid),
    // versioning: hard-delete: member removal
    // validity: retraction-exempt: the member's own rows go together, closers and the rows they closed alike
    // hold: not asked: My Locker, which no hold covers
    env.DB.prepare(`DELETE FROM entries WHERE workspace_id = ?`).bind(personalWid),
    // hold: not asked: My Locker, which no hold covers
    env.DB.prepare(`DELETE FROM entries_trash WHERE workspace_id = ?`).bind(personalWid),
    // My Locker and its membership are what the nightly run finds a removal by, so they stay while a hold keeps some of its history.
    env.DB.prepare(`DELETE FROM memberships WHERE user_id = ?1 AND (workspace_id <> ?2 OR NOT ${keptHistorySql("?2")})`).bind(userId, personalWid),
    // hold: asks
    env.DB.prepare(`DELETE FROM workspaces WHERE id = ?1 AND NOT ${keptHistorySql("?1")}`).bind(personalWid),
  ]);

  // Bulk: once for the whole workspace, not per row (spec 15 2.6) — it no longer exists to narrow further.
  if (opts.ctx && (count?.standing ?? 0) > 0) standingTouched(env, opts.ctx, await resolveConfig(env), [personalWid]);
  return { done: true, removedEntries, removedVectors, rowsWritten: rowsWritten + estimate };
}

/**
 * The oldest removal still waiting on its history cleanup (the dashboard may never re-call
 * after a 202, and the roster hides removed members), for the nightly resume. `alongside` (and `also`) run in the
 * same batch, so they cost the night no query of their own; if one of them fails, the removal is looked for without
 * them, `failed` says why, and `also` is empty. One with nothing left but history that a hold keeps is
 * passed over until the hold has ended.
 */
export async function findPendingRemoval(
  env: Env, alongside: D1PreparedStatement, also: D1PreparedStatement[] = [],
): Promise<{ pending: { userId: string; personalWid: string } | null; alongside?: D1Result; also: D1Result[]; failed?: unknown }> {
  type Found = { user_id: string; wid: string };
  const removal = env.DB.prepare(
    // scope-exempt: offboarding: whether anything of a removed member is still to be deleted, no content
    // validity: any: a removal deletes every note of My Locker, whatever its dates
    `SELECT m.user_id AS user_id, m.workspace_id AS wid
       FROM memberships m
       JOIN users u ON u.id = m.user_id
       JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal'
      WHERE u.removed_at <> 0 AND NOT ${keptForSharingSql("u.id")} AND NOT (${keptHistorySql("w.id")}
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.workspace_id = w.id) AND NOT EXISTS (SELECT 1 FROM entries_trash t WHERE t.workspace_id = w.id)
        AND NOT EXISTS (SELECT 1 FROM entry_versions v WHERE v.workspace_id = w.id AND NOT ${keptNoteSql("v.entry_id")}))
      LIMIT 1`,
  );
  let failed: unknown;
  const [other, found, ...more] = await env.DB.batch<Found>([alongside, removal, ...also])
    .catch(async (e): Promise<(D1Result<Found> | undefined)[]> => { failed = e; return [undefined, await removal.all<Found>()]; });
  const row = found?.results?.[0];
  return { pending: row ? { userId: row.user_id, personalWid: row.wid } : null, alongside: other, also: more as D1Result[], failed };
}

/** Every account has an address, a child's apart. Asked where people add somebody or empty it: who has none from before keeps working. */
export const addressNeeded = () => new TeamAdminError(400, "An email address is needed.", "email_required");

/** Rename a member, or set their email. At least one of name or email must be supplied. Returns the address they had, if it was changed, and how many unused invites ended with it. */
export async function setMemberProfile(
  env: Env,
  userId: string,
  input: { name?: string; email?: string | null },
  actorId = "",
): Promise<{ oldAddress: string | null; invitesEnded: number }> {
  const name = input.name === undefined ? undefined : validateMemberName(input.name.trim());
  const email = input.email === undefined ? undefined : (input.email?.trim() || null);
  if (email) validateMemberEmail(email);
  if (name === undefined && email === undefined) {
    throw new TeamAdminError(400, "name or email is required");
  }
  if (email) {
    // Unlike the roster's exclusions this lookup deliberately INCLUDES removed
    // rows, matching idx_users_email, which covers tombstones too: the loser of
    // that race gets the friendly 409 here rather than the constraint's.
    const existing = await env.DB.prepare(
      `SELECT id FROM users WHERE lower(email) = lower(?) AND id != ?`,
    ).bind(email, userId).first();
    if (existing) throw new TeamAdminError(409, "A member with that email already exists", "email_taken");
  }

  const sets: string[] = [];
  const bindings: (string | null)[] = [];
  if (name !== undefined) { sets.push("name = ?"); bindings.push(name); }
  if (email !== undefined) { bindings.push(email); sets.push(setAddressSql(`?${bindings.length}`)); }
  const may = `id = ? AND (removed_at IS NULL OR removed_at = 0) AND (id = ? OR id <> ${OWNER_ID_SQL})${email !== undefined ? ` AND ${signInBySql("users", "?")}` : ""} AND ${SELF_OR_ADMIN}`;
  const mayArgs = [userId, actorId, ...(email !== undefined ? [actorId] : []), actorId, actorId];

  let before: D1Result<{ email: string | null }>;
  let ended: D1Result;
  let result: D1Result;
  try {
    [before, , ended, result] = await env.DB.batch<{ email: string | null }>([
      env.DB.prepare(`SELECT email FROM users WHERE id = ?`).bind(userId),
      // In the same batch, because the owner is shown who set an address last before they confirm it (src/scim/groups.ts). `self` separates
      // somebody's own change from administration, `email` says that the address is another one, not the same in other letters. Neither value is here: people type them.
      env.DB.prepare(
        `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?, ?, id, '', 'member_profile_updated', json_object('self', json(?), 'email', json(CASE WHEN ? = 1 AND lower(COALESCE(email, '')) <> lower(?) THEN 'true' ELSE 'false' END)), ?
           FROM users WHERE ${may}`,
      ).bind(crypto.randomUUID(), actorId, String(userId === actorId), email === undefined ? 0 : 1, email ?? "", Date.now(), ...mayArgs),
      // Before the change, which it compares with. An invite went to whoever had the old address.
      env.DB.prepare(
        `DELETE FROM sign_in_invites WHERE user_id = ? AND used_at IS NULL
           AND EXISTS (SELECT 1 FROM users WHERE ? = 1 AND lower(COALESCE(email, '')) <> lower(?) AND ${may}) RETURNING user_id`,
      ).bind(userId, email === undefined ? 0 : 1, email ?? "", ...mayArgs),
      env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE ${may}`).bind(...bindings, ...mayArgs),
      // Another address ends what the owner confirmed for directory groups.
      ...(email !== undefined ? [endConfirmation(env, userId), ...settleStatements(env, { people: [userId] })] : []),
    ]);
  } catch (e) {
    // Same story as createMember: the pre-check is advisory, the write rules.
    if (isUniqueEmailViolation(e)) throw new TeamAdminError(409, "A member with that email already exists", "email_taken");
    throw e;
  }
  if (changedRows(result)) {
    const old = before.results?.[0]?.email ?? null;
    return { oldAddress: email === undefined || old === email ? null : old, invitesEnded: ended.results?.length ?? 0 };
  }
  await refuseIfAdmin(env, userId, actorId);
  if (userId !== actorId) await refuseIfNoAdmin(env, actorId);
  throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
}

/** One company workspace, as members and admins both see it. */
export interface TeamWorkspace {
  id: string;
  name: string;
  memberCount: number;
  /** Requests there are the caller's to look at, or may be. Only when asked for with `reviewer`. */
  reviews?: true;
  /** The owner went into it without being added by the people there. For everybody in it. Only with `reviewer`, and only when there is one. */
  ownerVisits?: OwnerVisit[];
}

/**
 * The company workspaces a caller belongs to, oldest first — the same order
 * Identity.companyWorkspaceIds uses.
 *
 * Takes the ids from the resolved identity rather than querying memberships
 * again: the identity already resolved them, and re-deriving the caller's teams
 * from the request is how a scoping helper stops being the only place scoping
 * is decided.
 *
 * `reviewer` adds `reviews`: the team reviews what it is given, or a request left from when it did waits for
 * this person, or keeps the text of an edit of theirs. In this same statement, so a brain that never uses approvals pays no query for it.
 */
export async function listTeamWorkspaces(env: Env, workspaceIds: string[], reviewer?: Identity): Promise<TeamWorkspace[]> {
  if (!workspaceIds.length) return [];
  const placeholders = workspaceIds.map(() => "?").join(", ");
  const approves = JSON.stringify(reviewer ? workspaceIds.filter((id) => ["approver", "owner"].includes(teamRoleOf(reviewer, id) ?? "")) : []);
  const reviews = `, w.share_mode = 'approval' OR EXISTS (SELECT 1 FROM share_requests r WHERE r.team_id = w.id AND r.status = 'pending'
              AND (r.requester_id = ? OR w.id IN (SELECT value FROM json_each(?))))
              OR EXISTS (SELECT 1 FROM share_requests k WHERE k.requester_id = ? AND k.team_id = w.id AND k.status <> 'pending' AND k.content <> '') AS reviews, ${visitsSql("w.id")} AS visits`;
  const { results } = await env.DB.prepare(
    // COUNT over the USER, not the membership row: the join to users is
    // filtered to active people, so a suspended or removed member leaves a NULL
    // that COUNT skips. Counting m.user_id would have counted them anyway.
    `SELECT w.id AS id, w.name AS name, COUNT(DISTINCT u.id) AS memberCount${reviewer ? reviews : ""}
       FROM workspaces w
       LEFT JOIN memberships m ON m.workspace_id = w.id
       LEFT JOIN users u ON u.id = m.user_id
         AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
      WHERE w.id IN (${placeholders}) AND w.deleting = ''
      GROUP BY w.id`,
  ).bind(...(reviewer ? [reviewer.userId, approves, reviewer.userId] : []), ...workspaceIds).all<{ id: string; name: string; memberCount: number; reviews?: number; visits?: string }>();

  const byId = new Map((results ?? []).map((r) => [r.id, r]));
  // Ordered by the caller's own list, not by what the database returned.
  return workspaceIds.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    const ownerVisits = visitsOf(row.visits ?? "[]");
    return [{ id, name: row.name || "", memberCount: Number(row.memberCount) || 0, ...(row.reviews ? { reviews: true as const } : {}), ...(ownerVisits.length ? { ownerVisits } : {}) }];
  });
}

/**
 * The team a shared write landed in, for the reply. Only for someone on several teams, who
 * needs to be told which; with one team there is nothing to say and no query is run. The write
 * has already happened, so a failed lookup returns nothing instead of turning a save into an error.
 */
export async function teamWrittenTo(
  env: Env, identity: Identity, workspaceId: string,
): Promise<{ id: string; name: string } | undefined> {
  if (identity.companyWorkspaceIds.length < 2 || !identity.companyWorkspaceIds.includes(workspaceId)) return undefined;
  try {
    const [team] = await listTeamWorkspaces(env, [workspaceId]);
    return team ? { id: team.id, name: team.name } : undefined;
  } catch (e) {
    console.error("Team name lookup failed (non-fatal):", e);
    return undefined;
  }
}

function validateTeamName(name: string): string {
  const trimmed = typedName(name);
  if (!trimmed) throw new TeamAdminError(400, "Give the locker a name", "name_needed");
  if (trimmed.length > 60) throw new TeamAdminError(400, "Locker names are limited to 60 characters", "name_too_long");
  return trimmed;
}

/**
 * Create a team and put its creator on it. The workspace insert re-checks that the
 * caller is still an active admin and that the limit holds, so two requests at once
 * cannot both pass the limit and a suspended or removed caller creates nothing. A
 * refusal inserts nothing: the first insert changes no rows, and the membership
 * insert needs the workspace to exist.
 *
 * Only a person creates teams. If account sync ever does, nobody is there to answer the refusal below: it must then
 * create the team closed, and never open it by itself.
 */
export async function createTeam(env: Env, actorId: string, name: string): Promise<TeamWorkspace> {
  const trimmed = validateTeamName(name);
  const id = `ws-${crypto.randomUUID()}`;
  const now = Date.now();
  // The switch as the first start left it is turned on below by the team itself. A person's "off" is theirs to undo.
  const mayOpen = `NOT EXISTS (SELECT 1 FROM sign_in_state WHERE name = 'TEAM_LOCKERS' AND value = 'off' AND updated_by <> '')`;
  const underLimit = `(SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.user_id = ? AND w.kind = 'company') < ?`;
  const [, made, joined] = await env.DB.batch([
    // First, while the creator is still on their one team: it becomes their default.
    // Same refusals as the workspace insert below, so a refused create changes nothing.
    env.DB.prepare(
      firstTeamBecomesDefaultSql("?1", "?2",
        `${activeAdminSql("?1")} AND (SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
            WHERE m.user_id = ?1 AND w.kind = 'company') < ?3 AND ${mayOpen}`),
    ).bind(actorId, id, MAX_TEAMS_PER_PERSON),
    env.DB.prepare(
      `INSERT INTO workspaces (id, kind, name, created_at) SELECT ?, 'company', ?, ? WHERE ${activeAdminSql("?")} AND ${underLimit} AND ${mayOpen}`,
    ).bind(id, trimmed, now, actorId, actorId, MAX_TEAMS_PER_PERSON),
    env.DB.prepare(
      `INSERT INTO memberships (user_id, workspace_id, created_at, role)
       SELECT ?, ?, ?, 'owner' WHERE EXISTS (SELECT 1 FROM workspaces WHERE id = ?) AND ${underLimit}`,
    ).bind(actorId, id, now, id, actorId, MAX_TEAMS_PER_PERSON),
    env.DB.prepare(
      `UPDATE sign_in_state SET value = 'on', updated_at = ? WHERE name = 'TEAM_LOCKERS' AND value = 'off' AND updated_by = ''
         AND EXISTS (SELECT 1 FROM workspaces WHERE id = ?)`,
    ).bind(now, id),
  ]);
  if (!changedRows(made) || !changedRows(joined)) {
    // Told apart from the limit by a second read: both refusals insert nothing.
    const stillAdmin = await env.DB.prepare(`SELECT ${activeAdminSql("?")} AS ok`).bind(actorId).first<{ ok: number }>();
    if (!stillAdmin?.ok) throw new TeamAdminError(403, "Forbidden");
    const open = await env.DB.prepare(`SELECT ${mayOpen} AS ok, (SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS') AS words`).first<{ ok: number; words: string | null }>();
    if (!open?.ok) {
      const kind = (open?.words ?? (await resolveConfig(env)).LOCKER_WORDS) === "family" ? "Shared Lockers" : "Team Lockers";
      throw new TeamAdminError(409, `${kind} are off. Turn them on first.`, "lockers_off");
    }
    throw new TeamAdminError(400, `A person can be on at most ${MAX_TEAMS_PER_PERSON} teams`, "too_many_lockers");
  }
  return { id, name: trimmed, memberCount: 1 };
}

/** The one 404 for "not a team you can manage": unknown, personal, and not-yours read the same. */
export function assertOnTeam(identity: Identity, teamId: string): void {
  if (!identity.companyWorkspaceIds.includes(teamId)) throw new TeamAdminError(404, "No team found with that ID", "locker_gone");
}

/** Only a team's owners manage it. Someone not on the team gets the same 404 as for an unknown team. */
export function assertCanManageTeam(identity: Identity, teamId: string): void {
  assertOnTeam(identity, teamId);
  if (teamRoleOf(identity, teamId) !== "owner") throw new TeamAdminError(403, "Only a team owner can do that", "locker_owner_only");
}

/**
 * SQL for "the caller is an active admin", "the caller is on the team" and "an owner of
 * the team". The identity read at the start of a request can be stale, so the writes that
 * use them re-check inside the statement. Arguments are placeholders such as "?3".
 */
export const activeAdminSql = (actor: string) =>
  `EXISTS (SELECT 1 FROM users x WHERE x.id = ${actor} AND x.role = 'admin' AND x.suspended = 0
             AND (x.removed_at IS NULL OR x.removed_at = 0))`;
/** Their own account, or an active admin's change to somebody's. The actor is bound twice. */
const SELF_OR_ADMIN = `((users.id = ? AND users.suspended = 0) OR ${activeAdminSql("?")})`;
const onTeamSql = (actor: string, team: string) =>
  `EXISTS (SELECT 1 FROM memberships WHERE user_id = ${actor} AND workspace_id = ${team})`;
/** The one place an active deployment admin on the team counts as its owner. `who` is a comparison: "= ?3", or "<> ?2" for anyone else. */
export const teamOwnerSql = (team: string, who: string) =>
  `EXISTS (SELECT 1 FROM memberships om JOIN users o ON o.id = om.user_id
            WHERE om.workspace_id = ${team} AND o.id ${who} AND (o.role = 'admin' OR om.role = 'owner')
              AND o.suspended = 0 AND (o.removed_at IS NULL OR o.removed_at = 0))`;
/** Someone who manages the team remains without this person. True when they are not one of its owners now. */
const teamKeepsOwnerSql = (team: string, leaving: string) =>
  `(NOT ${teamOwnerSql(team, `= ${leaving}`)} OR ${teamOwnerSql(team, `<> ${leaving}`)})`;
const LAST_OWNER_MESSAGE = "A team needs at least one owner or admin";

/** A person's default team right now. For the audit trail only: the write re-checks everything itself. */
export async function memberDefaultTeam(env: Env, userId: string): Promise<string> {
  const row = await env.DB.prepare(`SELECT default_team AS team FROM users WHERE id = ?`).bind(userId).first<{ team: string | null }>();
  return row?.team ?? "";
}

/**
 * Set the team a person's shared memories go to, or clear it with "". The person must be
 * on the team, checked inside the write because they may have just left it.
 *
 * `actorId` is for an admin acting on someone else. It adds what the route cannot check
 * by reading first: the admin is still an active admin, and to set a team, still on it.
 * Clearing needs no more than that, and answers the same whatever the default was.
 */
export async function setMemberDefaultTeam(
  env: Env, userId: string, teamId: string, actorId?: string,
): Promise<void> {
  const clearing = teamId === "";
  const gate = actorId === undefined ? "1"
    : `(id = ?3 OR id <> ${OWNER_ID_SQL}) AND ${activeAdminSql("?3")}${clearing ? "" : ` AND ${onTeamSql("?3", "?1")}`}`;
  const result = await env.DB.prepare(
    `UPDATE users SET default_team = ?1 WHERE id = ?2 AND (removed_at IS NULL OR removed_at = 0)
       AND (?1 = '' OR EXISTS (SELECT 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company'
                                  WHERE m.user_id = ?2 AND m.workspace_id = ?1))
       AND ${gate}`,
  ).bind(teamId, userId, ...(actorId === undefined ? [] : [actorId])).run();
  if (changedRows(result)) return;
  if (actorId !== undefined) await refuseIfOwner(env, userId, actorId);
  throw new TeamAdminError(404, clearing ? `No member found with ID: ${userId}` : "No team found with that ID");
}

/**
 * Put a person on a team. One INSERT carries every rule (team exists and is a
 * company team, person exists and is not removed, not already on it, under the
 * limit), so two requests at once cannot both pass.
 *
 * Nobody asks the person first. So when a team owner who is not an admin adds someone who is
 * on no team, their saves are set to personal: sharing with that owner stays their own choice.
 */
export async function addTeamMember(
  env: Env, teamId: string, actorId: string, userId: string,
): Promise<{ added: boolean; defaultShare?: "personal" }> {
  // The caller must still own the team when the write runs. The deployment owner goes into one they are not in by ownerJoins (src/people/lockers.ts).
  const allowed = `${teamOwnerSql("?2", "= ?5")}
        AND EXISTS (SELECT 1 FROM workspaces WHERE id = ?2 AND kind = 'company' AND deleting = '')
        AND EXISTS (SELECT 1 FROM users WHERE id = ?1 AND suspended = 0 AND (removed_at IS NULL OR removed_at = 0))
        AND NOT EXISTS (SELECT 1 FROM memberships WHERE user_id = ?1 AND workspace_id = ?2)
        AND (SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id
              WHERE m.user_id = ?1 AND w.kind = 'company') < ?4`;
  const args = [userId, teamId, Date.now(), MAX_TEAMS_PER_PERSON, actorId];
  // The default is set first, while the person is still on one team, under the same
  // conditions as the insert: a refused add changes nothing.
  const [, kept, inserted] = await env.DB.batch([
    env.DB.prepare(firstTeamBecomesDefaultSql("?1", "?2", allowed)).bind(...args),
    env.DB.prepare(
      `UPDATE users SET default_share = 'personal' WHERE id = ?1 AND default_share <> 'personal' AND NOT ${activeAdminSql("?5")}
         AND NOT EXISTS (SELECT 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company' WHERE m.user_id = ?1)
         AND ${allowed}`,
    ).bind(...args),
    env.DB.prepare(
      `INSERT INTO memberships (user_id, workspace_id, created_at) SELECT ?1, ?2, ?3 WHERE ${allowed}`,
    ).bind(...args),
  ]);
  if (changedRows(inserted)) return { added: true, ...(changedRows(kept) ? { defaultShare: "personal" } : {}) };

  const why = await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM workspaces WHERE id = ?2 AND kind = 'company' AND deleting = '') AS team,
            EXISTS (SELECT 1 FROM users WHERE id = ?1 AND (removed_at IS NULL OR removed_at = 0)) AS person,
            EXISTS (SELECT 1 FROM users WHERE id = ?1 AND suspended <> 0) AS suspended,
            EXISTS (SELECT 1 FROM memberships WHERE user_id = ?1 AND workspace_id = ?2) AS member,
            ${teamOwnerSql("?2", "= ?3")} AS actorOn,
            ${activeAdminSql("?3")} AS actorAdmin`,
  ).bind(userId, teamId, actorId).first<{ team: number; person: number; suspended: number; member: number; actorOn: number; actorAdmin: number }>();
  if (!why?.team || !why.actorOn) throw new TeamAdminError(404, "No team found with that ID", "locker_gone");
  // Suspension is an admin's business: anyone else is told there is no such person.
  if (!why.person || (why.suspended && !why.actorAdmin)) throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
  if (why.suspended) throw new TeamAdminError(400, "That person is suspended. Restore their account before adding them to a team.", "person_suspended");
  if (why.member) return { added: false };
  throw new TeamAdminError(400, `A person can be on at most ${MAX_TEAMS_PER_PERSON} teams`, "too_many_lockers");
}

/**
 * As SQL over `users`: the person `user` names, leaving team `team`, should save personally from now on. With one
 * team left an unnamed shared save would go there; unless it is already their default, they never chose it.
 * Run before the membership goes. Team deletion (src/teams/delete.ts) applies it to every member at once.
 */
export const leavingTurnsPersonalSql = (user: string, team: string) =>
  `default_share <> 'personal'
     AND (SELECT COUNT(*) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company'
           WHERE m.user_id = ${user} AND m.workspace_id <> ${team}) = 1
     AND NOT EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ${user} AND m.workspace_id <> ${team} AND m.workspace_id = users.default_team)`;

/**
 * Take a person off a team. One DELETE, which also holds the last-owner rule, so
 * two owners removing each other at once cannot both succeed. Their memories in
 * the team stay: `workspace_id` and `actor_id` are untouched.
 *
 * Anyone may take themselves off a team, since an owner can add them without asking. Not off
 * the company team, which everyone on the brain shares.
 */
export async function removeTeamMember(
  env: Env, teamId: string, actorId: string, userId: string, roots: TenantRoots,
  visit: { id: string; notice: D1PreparedStatement[] } = { id: crypto.randomUUID(), notice: [] },
): Promise<{ visit: boolean }> {
  if (userId === roots.ownerUserId && teamId === roots.companyWorkspaceId) {
    throw new TeamAdminError(400, "The owner always belongs to the company team", "owner_stays");
  }
  const leaving = actorId === userId && teamId !== roots.companyWorkspaceId;
  // Unless they are leaving, the caller must still own the team when the write runs.
  const allowed = `${leaving ? onTeamSql("?3", "?1") : teamOwnerSql("?1", "= ?3")} AND ${teamKeepsOwnerSql("?1", "?2")}`;
  const [line, ...rest] = await env.DB.batch([
    // First, as what it says is gone afterwards, and in the batch, or it could land after they are back. The owner's visit ends in
    // the log as it began (src/lib/owner-visits.ts); anybody else's end is the ordinary line.
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT CASE WHEN x.visit THEN ?4 ELSE ?6 END, ?3, ?2, ?1, CASE WHEN x.visit THEN 'owner_left_locker' ELSE 'team_member_removed' END,
              CASE WHEN NOT x.visit AND EXISTS (SELECT 1 FROM users WHERE id = ?2 AND ${leavingTurnsPersonalSql("?2", "?1")})
                   THEN json_object('teamId', ?1, 'defaultShare', 'personal') ELSE json_object('teamId', ?1) END, ?5
         FROM (SELECT ${onVisitSql("?2", "?1")} AS visit) x WHERE ${onTeamSql("?2", "?1")} AND ${allowed}
       RETURNING event`,
    ).bind(teamId, userId, actorId, visit.id, Date.now(), crypto.randomUUID()),
    // The next two run in the same batch, before the membership and the default they read are gone. With one team
    // left, an unnamed shared save would go there. Unless it was already their default, they never chose
    // that (an owner may have added them), so their saves become personal.
    env.DB.prepare(
      `UPDATE users SET default_share = 'personal' WHERE id = ?2 AND ${leavingTurnsPersonalSql("?2", "?1")} AND ${onTeamSql("?2", "?1")}
         AND ${allowed}`,
    ).bind(teamId, userId, actorId),
    env.DB.prepare(
      `UPDATE users SET default_team = '' WHERE id = ?2 AND default_team = ?1
         AND ${onTeamSql("?2", "?1")} AND ${allowed}`,
    ).bind(teamId, userId, actorId),
    ...visit.notice,
    env.DB.prepare(`DELETE FROM memberships WHERE workspace_id = ?1 AND user_id = ?2 AND ${allowed}`).bind(teamId, userId, actorId),
  ]);
  if (changedRows(rest[rest.length - 1])) return { visit: (line.results?.[0] as { event?: string } | undefined)?.event === "owner_left_locker" };

  throw await whyPersonUnchanged(env, teamId, userId, actorId, leaving);
}

/** Why a write about a person on a team changed nothing: the caller, then the person, then the last-owner rule. */
async function whyPersonUnchanged(env: Env, teamId: string, userId: string, actorId: string, leaving = false): Promise<TeamAdminError> {
  const state = await env.DB.prepare(
    `SELECT ${leaving ? onTeamSql("?3", "?1") : teamOwnerSql("?1", "= ?3")} AS actorOn,
            EXISTS (SELECT 1 FROM memberships WHERE workspace_id = ?1 AND user_id = ?2) AS target`,
  ).bind(teamId, userId, actorId).first<{ actorOn: number; target: number }>();
  if (!state?.actorOn) return new TeamAdminError(404, "No team found with that ID", "locker_gone");
  if (!state.target) return new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
  return new TeamAdminError(400, LAST_OWNER_MESSAGE, "last_locker_owner");
}

/** Give a person on the team a role. The last owner can only step down while a deployment admin is on the team. */
export async function setTeamRole(env: Env, teamId: string, userId: string, role: TeamRole, actorId: string): Promise<void> {
  const result = await env.DB.prepare(
    `UPDATE memberships SET role = ?4 WHERE workspace_id = ?1 AND user_id = ?2 AND ${teamOwnerSql("?1", "= ?3")}
       AND (?4 = 'owner' OR ${activeAdminSql("?2")} OR ${teamKeepsOwnerSql("?1", "?2")})`,
  ).bind(teamId, userId, actorId, role).run();
  if (!changedRows(result)) throw await whyPersonUnchanged(env, teamId, userId, actorId);
}

/** Choose who may add to the team's shared memory. */
export async function setShareMode(env: Env, teamId: string, mode: ShareMode, actorId: string): Promise<void> {
  // Without either, nobody could approve and everything sent here would wait for good.
  if (mode === "approval" && !(await approvalsPossible(env))) {
    throw new TeamAdminError(400, "Set up single sign-on or create a passkey first, or let people approve with a token (APPROVALS_WITHOUT_SSO). Without one of them nobody could approve anything.", "approval_needs_sign_in");
  }
  const [result] = await env.DB.batch([env.DB.prepare(
    `UPDATE workspaces SET share_mode = ?3 WHERE id = ?1 AND kind = 'company' AND ${teamOwnerSql("?1", "= ?2")}`,
  ).bind(teamId, actorId, mode), adminEventStatement(env, { actorId, workspaceId: teamId, event: "team_mode_set", payload: { teamId, mode } }, IF_CHANGED)]);
  if (!changedRows(result)) throw new TeamAdminError(404, "No team found with that ID", "locker_gone");
}

/** For adding someone by their exact address. A removed account reads as nobody's, and so does a suspended one to a non-admin. */
export async function memberIdByEmail(env: Env, email: string, seesSuspended: boolean): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT id FROM users WHERE email = ? AND (suspended = 0 OR ?) AND (removed_at IS NULL OR removed_at = 0)`,
  ).bind(email, seesSuspended ? 1 : 0).first<{ id: string }>();
  if (!row) throw new TeamAdminError(404, "No member found with that email", "no_such_email");
  return row.id;
}

/** `admin`: a deployment admin, whose role reads as owner whatever is stored. */
export interface TeamPerson { userId: string; name: string; role: TeamRole; admin: boolean }

/**
 * Who is on each of these teams, with their role. The caller must own every team passed in.
 * Like listRoster, it names its columns (never an email) and leaves out suspended people.
 */
export async function listTeamPeople(env: Env, teamIds: string[]): Promise<Map<string, TeamPerson[]>> {
  const people = new Map<string, TeamPerson[]>(teamIds.map((id) => [id, []]));
  if (!teamIds.length) return people;
  const { results } = await env.DB.prepare(
    `SELECT m.workspace_id AS team, m.role AS role, u.id AS userId, u.name AS name, u.role AS deployment
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.workspace_id IN (SELECT value FROM json_each(?))
        AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
      ORDER BY u.name COLLATE NOCASE ASC, u.id ASC`,
  ).bind(JSON.stringify(teamIds)).all<{ team: string; role: string; userId: string; name: string | null; deployment: string }>();
  for (const r of results ?? []) {
    const admin = r.deployment === "admin";
    people.get(r.team)!.push({ userId: r.userId, name: r.name || "", role: admin ? "owner" : toTeamRole(r.role), admin });
  }
  return people;
}

/** Rename a team the caller owns. */
export async function renameTeamWorkspace(env: Env, workspaceId: string, name: string, actorId: string): Promise<string> {
  const trimmed = validateTeamName(name);
  // The only administration event whose subject is a workspace rather than a member.
  const [changed] = await env.DB.batch([env.DB.prepare(
    `UPDATE workspaces SET name = ?3 WHERE id = ?1 AND kind = 'company' AND ${teamOwnerSql("?1", "= ?2")}`,
  ).bind(workspaceId, actorId, trimmed), adminEventStatement(env, { actorId, workspaceId, event: "team_renamed", payload: { name: trimmed } }, IF_CHANGED)]);
  if (!changedRows(changed)) throw new TeamAdminError(404, "No team found with that ID", "locker_gone");
  return trimmed;
}

/** An admin adds members. Who becomes an admin, now or later (src/people/role.ts), is the owner's to say. */
export const onlyOwnerAddsAdmins = () =>
  new TeamAdminError(403, "Only the owner can add an admin, signed in to the dashboard or with AUTH_TOKEN. Add them as a member instead.", "admin_by_owner");

/**
 * Who may change how somebody signs in, and the address their invites go to: for an admin only they themselves and the owner, or ending an
 * admin would not be an end. The same for everybody else who is not a plain member, also with a role this version does not know.
 */
export const signInBySql = (user: string, actor: string) => `(${user}.role = 'member' OR ${actor} IN (${user}.id, ${OWNER_ID_SQL}))`;
/** The same before a write, and why one changed nothing. For an actor who is not the owner. */
export async function refuseIfAdmin(env: Env, userId: string, actorId: string): Promise<void> {
  await refuseIfOwner(env, userId, actorId);
  if (userId !== actorId && (await env.DB.prepare(`SELECT 1 FROM users WHERE id = ? AND role <> 'member' AND (removed_at IS NULL OR removed_at = 0)`).bind(userId).first())) {
    throw new TeamAdminError(403, "Only the owner can change how somebody else who is an admin or has another role signs in, or their email address.", "admin_protected");
  }
}
/** Whoever the owner gave more than a member has comes back only by the owner. Why a restore changed nothing, or is not tried. For an actor who is not the owner. */
export async function refuseIfOwnersToRestore(env: Env, userId: string, actorId: string): Promise<void> {
  if (userId !== actorId && await env.DB.prepare(`SELECT 1 FROM users WHERE id = ? AND id <> ${OWNER_ID_SQL} AND role <> 'member' AND (removed_at IS NULL OR removed_at = 0)`).bind(userId).first()) {
    throw new TeamAdminError(403, "Only the owner can restore somebody who is an admin or has another role.", "restore_by_owner");
  }
}
