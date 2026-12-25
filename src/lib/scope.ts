import type { Identity } from "./identity";
import { closedMessage, type ClosedLocker } from "./lockers";

/**
 * The one place workspace scoping is spelled out. Every SQL statement whose rows
 * can reach a response goes through here; a domain module that finds itself
 * writing `FROM entries` with a bare string template is either missing a scope
 * clause (a cross-user leak waiting to ship) or is an internal by-id lookup whose
 * ids came from an already-scoped read.
 *
 * House rule: no unscoped corpus-wide query. Enforcement is this helper plus
 * the cross-user isolation suite (test/integration/team-isolation.test.ts), not
 * lint.
 */

export interface ScopeClause {
  clause: string;
  bindings: string[];
}

/** Keep the tenancy filter while making id-keyed reads use the entries primary key.
 * The plan relies on no sqlite_stat1: this project never runs ANALYZE. */
export function scopeWhereForIdRead(scope: ScopeClause): ScopeClause {
  return { clause: `+(${scope.clause})`, bindings: scope.bindings };
}

/**
 * The write-side twin of Identity: where a new entry row lands and who gets
 * stamped as its actor. Resolved from an Identity at the route/MCP edge and
 * threaded through the domain as this plain value, so no write path reads
 * request state itself.
 */
export interface WriteContext {
  workspaceId: string;
  actorId: string;
  /** What must still hold when a new memory is written (modeStillAllows in team-policy.ts). */
  onlyIf?: { sql: string; bindings: unknown[] };
}

/**
 * Pre-team single-owner semantics: both columns stay '' exactly as every row
 * written before v3 did. The default on every write-path parameter, which is
 * what keeps existing call sites compiling — and correct, until P2 threads a
 * resolved context from each surface.
 */
export const OWNER_WRITE_CONTEXT: WriteContext = { workspaceId: "", actorId: "" };

/** The caller's closed locker with this ID. */
const closedLocker = (identity: Pick<Identity, "closedLockers">, teamId: string): ClosedLocker | undefined =>
  identity.closedLockers?.find((c) => c.id === teamId);

/** The caller's teams whose locker is open, oldest first: the only ones to read or save memories in. */
export function openTeams(identity: Pick<Identity, "companyWorkspaceIds" | "closedLockers">): string[] {
  return identity.companyWorkspaceIds.filter((id) => !closedLocker(identity, id));
}

export function readableWorkspaces(identity: Identity): string[] {
  // A user may belong to more than one company workspace.
  const workspaces = [identity.personalWorkspaceId, ...openTeams(identity)];
  // Admins retain visibility into legacy/system rows.
  if (identity.role === "admin") workspaces.push("");
  return workspaces;
}

/**
 * The oldest team the caller is on, or "" when they are on none.
 *
 * Not where a person's own writes go: that is `scopeWrite`, which uses their default team.
 * This is for writes nobody is there to answer for, an integration saving into the
 * deployment owner's space, which is one connection and so cannot ask which team. The oldest one even while it is
 * closed: such a connection waits, and never moves on to another team by itself.
 */
export function primaryCompanyWorkspaceId(identity: Identity): string {
  return identity.companyWorkspaceIds[0] ?? "";
}

/** Whether a row's workspace is one of the caller's company layers. */
export function isCompanyWorkspace(identity: Identity, workspaceId: unknown): boolean {
  return typeof workspaceId === "string"
    && workspaceId !== ""
    && identity.companyWorkspaceIds.includes(workspaceId);
}

/**
 * Which layer a row is in, from the caller's point of view: their own personal
 * workspace, one of their company workspaces, or neither — legacy '' rows and
 * system-authored insights, and any workspace that is not theirs.
 *
 * ONE implementation, because six surfaces report this key and a row badged
 * "company" on the canvas and "system" in the review queue is the same row
 * described two ways. `undefined` identity means there is nobody for a row to
 * be personal or shared TO — the cron and unit callers of the graph walk — so
 * every row reads as "system" and no author lookup is owed.
 */
export function layerOf(identity: Identity | undefined, workspaceId: unknown): "personal" | "company" | "system" {
  if (!identity) return "system";
  if (workspaceId === identity.personalWorkspaceId) return "personal";
  return isCompanyWorkspace(identity, workspaceId) ? "company" : "system";
}

/**
 * The workspace ids a read should cover: the readable set, or just one layer of
 * it when the caller asked to scope ("personal" | "company"). Requesting a
 * single layer can only ever narrow — both ids come from the identity, so a
 * caller can never name a workspace it does not belong to.
 */
export function scopeWorkspaces(identity: Identity, only?: "personal" | "company"): string[] {
  if (only === "personal") return [identity.personalWorkspaceId];
  // A layer filter can only narrow the identity-derived set.
  const open = openTeams(identity);
  // Asked for the shared lockers, or by a key that has only one, and all are closed: say so instead of answering "nothing found".
  if (!open.length && (only === "company" || identity.personalWorkspaceId === KEY_HAS_NO_PERSONAL_LOCKER)) {
    const [closed] = identity.closedLockers ?? [];
    if (closed) throw new ScopeReadError(409, closedMessage(closed.name), "locker_closed");
  }
  if (only === "company") return open;
  return readableWorkspaces(identity);
}

export function scopeWhere(identity: Identity, only?: "personal" | "company", column = "workspace_id"): ScopeClause {
  const workspaces = scopeWorkspaces(identity, only);
  return { clause: `${column} IN (${workspaces.map(() => "?").join(", ")})`, bindings: workspaces };
}

/** Refuse a read naming a team the caller is not on. scopeWrite keeps its own
 * near-copy (out of scope) and could adopt this later. */
function assertTeamMember(identity: Identity, teamId: string | undefined): void {
  if (teamId && !identity.companyWorkspaceIds.includes(teamId)) {
    throw new ScopeReadError(400, FOREIGN_TEAM_MESSAGE);
  }
  const closed = teamId && closedLocker(identity, teamId);
  if (closed) throw new ScopeReadError(409, closedMessage(closed.name), "locker_closed");
}

/** Read-side scope: optional layer and/or a single validated team workspace id. */
export function scopeWhereForRead(
  identity: Identity,
  opts?: { layer?: "personal" | "company"; teamId?: string },
  column = "workspace_id",
): ScopeClause {
  if (opts?.teamId) {
    assertTeamMember(identity, opts.teamId);
    return { clause: `${column} = ?`, bindings: [opts.teamId] };
  }
  return scopeWhere(identity, opts?.layer, column);
}

export function readScopeWorkspaces(
  identity: Identity,
  opts?: { layer?: "personal" | "company"; teamId?: string },
): string[] {
  if (opts?.teamId) {
    assertTeamMember(identity, opts.teamId);
    return [opts.teamId];
  }
  return scopeWorkspaces(identity, opts?.layer);
}

/**
 * A write naming a team the caller is not on. Mirrors TeamAdminError's
 * (status, message) shape so the edge maps it the same way; status is 400.
 */
/** Shared actionable copy for a write naming a team the caller is not on. */
export const FOREIGN_TEAM_MESSAGE =
  "team must be the ID of a locker you are in. Call list_teams (MCP) or GET /team/workspaces to see them.";

/** Shown when someone on several teams shares with no team named and no default set. */
export const TEAM_REQUIRED_MESSAGE =
  "You have more than one shared locker. Name one, or set a default. Call list_teams (MCP) or GET /team/workspaces to see them.";

/** Deleting a team (src/teams/delete.ts). */
export const TEAM_DELETE_ROOT_MESSAGE = "The locker everyone shares cannot be deleted. It can be closed instead.";
export const TEAM_DELETE_NAME_MESSAGE = "Type the locker's name exactly to delete it.";
export const TEAM_DELETE_BUSY_MESSAGE = "This locker is already being deleted.";
export const MERGED_INTO_MESSAGE = "Another locker was merged into this one, and that can still be undone. Undo it, or make it final, first.";
/** Refused by the same gate as an approval decision (mayDecide in src/approvals/requests.ts). */
export const TEAM_DELETE_SIGN_IN_MESSAGE = "Sign in to the dashboard to delete a locker";
/** `{provider}` is replaced with the integration's name. */
export const TEAM_DELETE_INTEGRATION_MESSAGE = "A connected app saves into this locker. Point it at another locker first: {provider}.";

/** `code` tells a client which refusal this is: "locker_closed" (409) or "key_locker" (403). */
export class ScopeWriteError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
    this.name = "ScopeWriteError";
  }
}

/** A read naming a team the caller is not on. Mirrors ScopeWriteError; status is 400. */
export class ScopeReadError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
    this.name = "ScopeReadError";
  }
}

/**
 * Which workspace a write lands in. Defaults to the caller's personal workspace —
 * remembering something is private until it is explicitly shared — and only ever
 * returns a workspace the caller is actually a member of, because both values come
 * from the resolved identity rather than from anything the request could say.
 *
 * Shared, in order: the named team, their default team, their only team. On several
 * teams with none of those it refuses, so a memory is never filed somewhere they did
 * not choose. A closed Team Locker still counts there: closing it must not send a save
 * to the whole company instead.
 */
export function scopeWrite(identity: Identity, target?: "personal" | "company", team?: string): string {
  if (target !== "company") return identity.personalWorkspaceId;
  // A named team must not silently fall back to a different workspace.
  if (team !== undefined) {
    if (typeof team !== "string" || !team.trim() || !identity.companyWorkspaceIds.includes(team)) {
      throw keyHasNoTeam(identity) ?? new ScopeWriteError(400, FOREIGN_TEAM_MESSAGE);
    }
    const closed = closedLocker(identity, team);
    if (closed) throw lockerClosed(closed);
    return team;
  }
  const closed = closedDefault(identity);
  if (closed) throw lockerClosed(closed);
  // The default is carried on the identity only while they are on that team; check again anyway.
  const teams = openTeams(identity);
  if (identity.defaultTeamId && teams.includes(identity.defaultTeamId)) return identity.defaultTeamId;
  if (teams.length === 1 && !identity.teamsClosed) return teams[0];
  // On no team a write must not become an invisible row in the '' space, so it stays personal.
  if (teams.length === 0) {
    const refused = keyHasNoTeam(identity);
    if (refused) throw refused;
    return identity.personalWorkspaceId;
  }
  throw new ScopeWriteError(400, TEAM_REQUIRED_MESSAGE);
}

/** For a path that names a team the caller is on without going through scopeWrite. */
export function assertLockerOpen(identity: Pick<Identity, "closedLockers">, teamId: string): void {
  const closed = closedLocker(identity, teamId);
  if (closed) throw lockerClosed(closed);
}

export const lockerClosed = (locker: ClosedLocker): ScopeWriteError => new ScopeWriteError(409, closedMessage(locker.name), "locker_closed");

const KEY_LOCKER_MESSAGE = "This key works with My Locker only, so it cannot use a shared locker.";

/** For a script key without a team that asks for one. Saved to My Locker instead, its maker would never learn of it. */
const keyHasNoTeam = (identity: Identity): ScopeWriteError | undefined =>
  identity.auth?.via === "key" && !identity.companyWorkspaceIds.length ? new ScopeWriteError(403, KEY_LOCKER_MESSAGE, "key_locker") : undefined;

/** The closed locker a shared save would go to when it names none: their default, or with no default any while none is open. */
export function closedDefault(identity: Identity): ClosedLocker | undefined {
  if (identity.defaultTeamId) return closedLocker(identity, identity.defaultTeamId);
  return openTeams(identity).length ? undefined : identity.closedLockers?.[0];
}

/** The personal workspace of a script key for one team. No workspace has this ID, so a read finds nothing there. */
export const KEY_HAS_NO_PERSONAL_LOCKER = "script-key-has-no-personal-locker";

/** For the workspace a new memory is about to land in: a script key for one team has no My Locker to put it in. */
export function assertKeyHasLocker(workspaceId: string, message = "This key is for one shared locker, so it cannot save to My Locker."): void {
  if (workspaceId === KEY_HAS_NO_PERSONAL_LOCKER) throw new ScopeWriteError(403, message, "key_locker");
}

/**
 * Capture-visibility precedence, in order:
 *   1. The request's explicit target ("personal" | "company") — always wins.
 *   2. The member's own override (users.default_share, carried on Identity).
 *   3. The org-level default (config TEAM_DEFAULT_WORKSPACE, admin-set).
 *   4. "personal" — private until shared, the shipped behaviour.
 * A default (2 or 3) that leads to a closed locker gives "personal", and the reply says so (fellBackFrom). An explicit
 * target never does: scopeWrite refuses it.
 * Only the resolved enum ever reaches scopeWrite, so no request value can name
 * a workspace the caller does not belong to.
 */
export function effectiveWriteTarget(
  identity: Identity,
  explicit?: unknown,
  orgDefault?: string,
  team?: unknown,
): "personal" | "company" {
  if (explicit === "company" || explicit === "personal") return explicit;
  if (fellBackFrom(identity, explicit, orgDefault, team)) return "personal";
  if (identity.defaultShare) return identity.defaultShare;
  if (orgDefault === "company") return "company";
  return "personal";
}

/** The closed locker a save that names nothing would have gone to by default. It goes to My Locker instead, unless a key has none. */
export function fellBackFrom(identity: Identity, explicit: unknown, orgDefault?: string, team?: unknown): ClosedLocker | undefined {
  if (explicit === "company" || explicit === "personal" || (team !== undefined && team !== null)) return undefined;
  if ((identity.defaultShare || orgDefault) !== "company" || identity.personalWorkspaceId === KEY_HAS_NO_PERSONAL_LOCKER) return undefined;
  return closedDefault(identity);
}

export const fellBackNote = (locker: ClosedLocker): string =>
  `${locker.name || "Your default locker"} is closed, so this was saved to My Locker.`;

/**
 * Optional team workspace id on company-layer reads and writes.
 * The id must be one of the caller's company workspaces — the same ids
 * GET /team/workspaces and the MCP `list_teams` tool return.
 */
export function readTeamParam(
  raw: unknown,
  identity: Identity,
  layer?: "personal" | "company",
): { teamId?: string; error?: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return { error: "team must be a workspace id string" };
  const teamId = raw.trim();
  if (!teamId) return { error: "team must be a non-empty workspace id" };
  if (layer === "personal") {
    return { error: 'team is only valid when workspace is "company"' };
  }
  if (!identity.companyWorkspaceIds.includes(teamId)) {
    const refused = keyHasNoTeam(identity);
    if (refused) throw refused;
    return { error: FOREIGN_TEAM_MESSAGE };
  }
  const closed = closedLocker(identity, teamId);
  if (closed) throw lockerClosed(closed);
  return { teamId };
}

/** @deprecated name — use readTeamParam */
export const readTeamWriteId = readTeamParam;
