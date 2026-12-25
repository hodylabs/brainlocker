/**
 * The two switches that close shared lockers, as SQL. Stored as "on" or "off" in sign_in_state, not in KV like the
 * settings: a save checks its switch in its own statement, so one that began before a locker closed cannot land after it.
 * Written once from what is in use (updated_by is ''), then by a person through POST /lockers/switch (updated_by is
 * theirs): src/lockers/switches.ts. No row means not decided yet, and counts as open.
 *
 * This file imports nothing, because src/lib/identity.ts and the files it loads build their SQL from it.
 */
export type LockerSwitch = "teams" | "company";
export const SWITCH_ROWS: Record<LockerSwitch, string> = { teams: "TEAM_LOCKERS", company: "COMPANY_LOCKER" };

/** The company team: the Company or Family Locker. Every other team is a Team or Shared Locker. */
export const ROOT_TEAM_SQL = `(SELECT id FROM workspaces WHERE kind = 'company' ORDER BY created_at LIMIT 1)`;

/** True when this team is switched off. `id` has to be a team's. */
export const teamClosedSql = (id: string): string =>
  `EXISTS (SELECT 1 FROM sign_in_state lk WHERE lk.value = 'off' AND lk.name = CASE WHEN ${id} = ${ROOT_TEAM_SQL} THEN 'COMPANY_LOCKER' ELSE 'TEAM_LOCKERS' END)`;

/** The same for any workspace ID, a personal one included: that is never closed. Works on many rows at once, because the list does not depend on them. */
export const lockerClosedSql = (id: string): string =>
  `${id} IN (SELECT lw.id FROM workspaces lw WHERE lw.kind = 'company' AND ${teamClosedSql("lw.id")})`;

/** The My Lockers of removed people that wait until an admin decides (src/leavers/kept.ts). Nobody reads them. */
export const WAITING_LOCKERS_SQL = `(SELECT from_id FROM locker_moves WHERE state = 'kept')`;

/** For whatever reads the notes of many lockers at once: those that are closed or wait are left out. */
export const unreadLockerSql = (id: string): string => `(${lockerClosedSql(id)} OR ${id} IN ${WAITING_LOCKERS_SQL})`;

export interface ClosedLocker { id: string; name: string }

export const closedMessage = (name: string): string =>
  `${name || "This locker"} is closed. Nothing in it was changed. An admin can open it again in Settings.`;
