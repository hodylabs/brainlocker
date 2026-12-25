import type { Identity } from "./identity";
import { FOREIGN_TEAM_MESSAGE, lockerClosed, openTeams, ScopeWriteError } from "./scope";
import { lockerClosedSql, teamClosedSql } from "./lockers";

export type TeamRole = "member" | "contributor" | "approver" | "owner";
export type ShareMode = "open" | "restricted" | "approval";
export type TeamAction = "create" | "move_in" | "move_out" | "edit" | "status" | "link" | "delete" | "restore" | "undo";
export type TeamDecision = { kind: "allow" } | { kind: "deny"; message: string } | { kind: "approval" };

export const TEAM_ROLES: readonly TeamRole[] = ["member", "contributor", "approver", "owner"];
export const SHARE_MODES: readonly ShareMode[] = ["open", "restricted", "approval"];

export const TEAM_RESTRICTED_MESSAGE = "This locker limits who can add to it. Ask one of its owners.";
export const TEAM_APPROVAL_MESSAGE = "This locker reviews changes. Ask an approver.";
/** Added when the request named no team. Session-end hooks drop a refused save, so the text must say why it went there. */
const BY_DEFAULT_NOTE =
  " It was chosen by your default, not by this request. Nothing was saved. Save to My Locker (workspace \"personal\"), name another locker, or change your default.";

/** Both columns are free text: anything unexpected reads as the value that allows less. */
export const toTeamRole = (raw: unknown): TeamRole => TEAM_ROLES.find(r => r === raw) ?? "member";
export const toShareMode = (raw: unknown): ShareMode => SHARE_MODES.find(m => m === raw) ?? "restricted";

/** The caller's role on one of their teams, or undefined when they are not on it. A deployment admin on a team is its owner. */
export function teamRoleOf(identity: Identity, teamId: string): TeamRole | undefined {
  if (!identity.companyWorkspaceIds.includes(teamId)) return undefined;
  if (identity.role === "admin") return "owner";
  return identity.teams.find(t => t.id === teamId)?.role ?? "member";
}

/** A script key adds and changes notes at most: what a team reviews still waits for a person. Never raises a role. */
export const cappedForKey = (role: TeamRole | undefined): TeamRole => role === "approver" || role === "owner" ? "contributor" : role ?? "member";

/**
 * May this person write here? Nothing else: team membership and the author-or-admin rule
 * (entry-access.ts) are separate checks that still apply.
 *
 * Writes nobody is present for are exempt: integration syncs, weekly insights, the nightly digest
 * and the repair jobs. An admin set them up for the team, so they never ask this.
 */
export function teamWriteDecision(identity: Identity, workspaceId: string, action: TeamAction): TeamDecision {
  const role = teamRoleOf(identity, workspaceId);
  if (role === undefined || action === "delete" || action === "move_out") return { kind: "allow" };
  return decisionIn(() => identity.teams.find(t => t.id === workspaceId)?.mode ?? "restricted", role);
}

function decisionIn(modeNow: () => ShareMode, role: TeamRole): TeamDecision {
  if (role === "owner" || role === "approver") return { kind: "allow" };
  const mode = modeNow();
  if (mode === "open" || (mode === "restricted" && role === "contributor")) return { kind: "allow" };
  return mode === "approval" ? { kind: "approval" } : { kind: "deny", message: TEAM_RESTRICTED_MESSAGE };
}

/**
 * For a write into a team that read its identity earlier: false once the team is gone or claimed for deletion
 * (src/teams/delete.ts), so the write cannot land after the drain emptied it. There is no foreign key to catch it.
 * False as well once its locker is closed.
 */
export const teamStillLive = (workspaceId: string): { sql: string; bindings: unknown[] } =>
  ({ sql: `EXISTS (SELECT 1 FROM workspaces tl WHERE tl.id = ? AND tl.deleting = '' AND NOT ${teamClosedSql("tl.id")})`, bindings: [workspaceId] });

/** The same for a job of the system, which may also save into a personal workspace: only a closed locker stops it. */
export const lockerStillOpen = (workspaceId: string): { sql: string; bindings: unknown[] } =>
  ({ sql: `NOT ${lockerClosedSql("?")}`, bindings: [workspaceId] });
/** For the same job's save: a closed locker is skipped, and the job goes on with the others. */
export const skipClosed = (e: unknown): null => {
  if (e instanceof ScopeWriteError && e.code === "locker_closed") return null;
  throw e;
};

/** The modes this person may not add in, with the role they have on the team. */
export function stoppedModes(identity: Identity, workspaceId: string): string[] {
  const role = teamRoleOf(identity, workspaceId);
  return role === undefined ? [] : SHARE_MODES.filter(mode => decisionIn(() => mode, role).kind !== "allow");
}

/**
 * For the write itself, so that one which started before the team changed does not land after it: a condition
 * that is false once the team is being deleted (teamStillLive), or its mode is one this person may not add in.
 * Undefined only outside the caller's teams (their personal memory).
 */
export function modeStillAllows(identity: Identity, workspaceId: string): { sql: string; bindings: unknown[] } | undefined {
  const role = teamRoleOf(identity, workspaceId);
  if (role === undefined) return undefined;
  const live = teamStillLive(workspaceId);
  const stopped = stoppedModes(identity, workspaceId);
  return stopped.length
    ? {
      sql: `${live.sql} AND NOT EXISTS (SELECT 1 FROM workspaces WHERE id = ? AND share_mode IN (${stopped.map(m => `'${m}'`).join(", ")}))`,
      bindings: [...live.bindings, workspaceId],
    }
    : live;
}

/** After a guarded write changed nothing: the refusal to give when the team is gone, being deleted, its locker was closed, or its mode is now one of `stopped`. */
export async function teamUnavailable(db: D1Database, workspaceId: string, stopped: string[] = []): Promise<ScopeWriteError | null> {
  const team = await db.prepare(`SELECT w.name AS name, w.share_mode AS mode, ${teamClosedSql("w.id")} AS closed FROM workspaces w WHERE w.id = ? AND w.deleting = ''`)
    .bind(workspaceId).first<{ name: string; mode: string; closed: number }>();
  if (!team) return new ScopeWriteError(400, FOREIGN_TEAM_MESSAGE);
  if (team.closed) return lockerClosed({ id: workspaceId, name: team.name });
  return stopped.includes(team.mode) ? new ScopeWriteError(403, team.mode === "approval" ? TEAM_APPROVAL_MESSAGE : TEAM_RESTRICTED_MESSAGE, "locker_rules") : null;
}

/** Why this write is refused, or null when it is allowed. For bulk writes, which report each refusal and carry on. */
export function teamRefusal(identity: Identity, workspaceId: string, action: TeamAction): string | null {
  const decision = teamWriteDecision(identity, workspaceId, action);
  if (decision.kind === "allow") return null;
  return decision.kind === "deny" ? decision.message : TEAM_APPROVAL_MESSAGE;
}

/**
 * For a response about a memory: the words an edit would be refused with, that an edit waits for an
 * approver (and every other change is refused), or no field at all. Kept apart from `can_edit`, the
 * author-or-admin rule, which also covers deleting: a team never stops that.
 */
export function editRefusal(identity: Identity, workspaceId: unknown): { edit_refusal?: string; edit_review?: true } {
  const decision = teamWriteDecision(identity, String(workspaceId ?? ""), "edit");
  if (decision.kind === "approval") return { edit_review: true };
  return decision.kind === "deny" ? { edit_refusal: decision.message } : {};
}

/** Whether this write has to wait for an approver instead of happening now. */
export const needsApproval = (identity: Identity | undefined, workspaceId: string, action: TeamAction): boolean =>
  !!identity && teamWriteDecision(identity, workspaceId, action).kind === "approval";

/** A request holds text and tags. A date would otherwise be dropped without a word. */
export const DATES_CANNOT_WAIT_MESSAGE = "This locker reviews changes. Dates cannot be sent for approval: leave them out, or ask an approver.";

/**
 * Call once per write, after the memory is read or the destination chosen and before any model
 * call or database write. `byDefault`: the request did not name this team, see `pickedByDefault`.
 */
export function assertTeamWrite(identity: Identity | undefined, workspaceId: string, action: TeamAction, byDefault = false): void {
  const message = identity ? teamRefusal(identity, workspaceId, action) : null;
  if (message !== null) throw new ScopeWriteError(403, byDefault ? message + BY_DEFAULT_NOTE : message);
}

/** Whether a setting chose the team: the request named neither layer nor team, or left several teams to the default, closed ones included (scopeWrite). */
export const pickedByDefault = (identity: Identity, layer: unknown, teamId?: string): boolean =>
  !teamId && (layer === undefined || layer === null || openTeams(identity).length > 1 || !!identity.teamsClosed);
