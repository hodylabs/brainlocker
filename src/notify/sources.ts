/**
 * What the notification queue asks about teams. Both are asked when a notice is about to go out,
 * not when it is queued, so a request decided meanwhile or an approver who left is taken into
 * account. Each takes every team of a run at once: one statement, however many teams. The ID "" is the install itself:
 * while its backup keeps failing (src/backup/run.ts), one thing waits there. That and a warning about odd activity are for the owner of this moment. That My Lockers are kept is for everybody, while it is so.
 */
import type { Env } from "../env";
import { LEAVERS_ON_SQL } from "../leavers/kept";
import { OWNER_ID_SQL } from "../lib/tenancy";
import type { TeamNoticeType } from "./types";

export interface TeamWaiting {
  /** The team's name now. */
  teamName: string;
  /** Requests still waiting. 0 drops the notice, however they ended; null means "not known", and the queued count is used. */
  count: number | null;
  /** Who sent the newest one, or null to use the queued name. */
  requesterName: string | null;
}

/** For how long a team keeps its notes now, and the active people on it. */
export interface TeamRetention { teamName: string; days: number; from: number; people: string[] }

export interface NotifySources {
  /** A team that no longer exists is left out, and everything for it is dropped. */
  waiting(env: Env, teamIds: string[]): Promise<Map<string, TeamWaiting>>;
  /** User IDs of active people on the team. */
  audience(env: Env, teamIds: string[]): Promise<Map<string, Record<TeamNoticeType, string[]>>>;
  /** A team that is gone, or keeps its notes for good, is left out. */
  retention(env: Env, teamIds: string[]): Promise<Map<string, TeamRetention>>;
}

export const notifySources: NotifySources = {
  async waiting(env, teamIds) {
    const { results } = await env.DB.prepare(
      `SELECT w.id, w.name,
              (SELECT COUNT(*) FROM share_requests r WHERE r.team_id = w.id AND r.status = 'pending') AS waiting,
              (SELECT u.name FROM share_requests r JOIN users u ON u.id = r.requester_id WHERE r.team_id = w.id AND r.status = 'pending' ORDER BY r.created_at DESC LIMIT 1) AS newest
         FROM workspaces w WHERE w.kind = 'company' AND w.deleting = '' AND w.id IN (SELECT value FROM json_each(?1))
       UNION ALL SELECT '', '', 1, NULL FROM backup_storage WHERE told = 1 AND '' IN (SELECT value FROM json_each(?1))`,
    ).bind(JSON.stringify(teamIds)).all<{ id: string; name: string; waiting: number; newest: string | null }>();
    return new Map((results ?? []).map(t => [t.id, { teamName: t.name, count: t.waiting, requesterName: t.newest }]));
  },

  /**
   * Someone who asked for everything that waits, or wrote it, cannot decide any of it, so they are passed over
   * and the next in line is told. A waiting request goes to approvers, else owners, else the admins on the team. The reminder adds the owners (or admins) as backup.
   */
  async audience(env, teamIds) {
    const { results } = await env.DB.prepare(
      // scope-exempt: by-id: who wrote a waiting memory, only to leave them out; nothing of it is returned
      // validity: any: the same, whatever its dates
      `SELECT m.workspace_id AS team, u.id AS id, m.role AS role, u.role = 'admin' AS admin
         FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id IN (SELECT value FROM json_each(?1)) AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
          AND (m.role IN ('approver', 'owner') OR u.role = 'admin')
          AND (NOT EXISTS (SELECT 1 FROM share_requests r WHERE r.team_id = m.workspace_id AND r.status = 'pending')
            OR EXISTS (SELECT 1 FROM share_requests r LEFT JOIN entries e ON e.id = r.entry_id
                        WHERE r.team_id = m.workspace_id AND r.status = 'pending' AND r.requester_id <> u.id AND COALESCE(e.actor_id, '') <> u.id))
       UNION ALL SELECT '', ${OWNER_ID_SQL}, 'owner', 1 WHERE '' IN (SELECT value FROM json_each(?1))
       UNION ALL SELECT '', u.id, 'anybody', 0 FROM users u WHERE '' IN (SELECT value FROM json_each(?1)) AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0) AND ${LEAVERS_ON_SQL}`,
    ).bind(JSON.stringify(teamIds)).all<{ team: string; id: string; role: string; admin: number }>();
    return new Map(teamIds.map(team => {
      const people = (results ?? []).filter(p => p.team === team);
      const ids = (who: typeof people) => who.map(p => p.id);
      const approvers = ids(people.filter(p => p.role === "approver"));
      const owners = ids(people.filter(p => p.role === "owner"));
      const backup = owners.length ? owners : ids(people.filter(p => p.admin));
      return [team, { approval_waiting: approvers.length ? approvers : backup, approval_reminder: [...new Set([...approvers, ...backup])], backup_failing: team === "" ? owners : [], odd_activity: team === "" ? owners : [], leavers_on: ids(people.filter(p => p.role === "anybody")) }];
    }));
  },

  async retention(env, teamIds) {
    const { results } = await env.DB.prepare(
      `SELECT w.id AS team, w.name AS name, w.retention_days AS days, w.retention_from AS "from", u.id AS person
         FROM workspaces w JOIN memberships m ON m.workspace_id = w.id JOIN users u ON u.id = m.user_id
        WHERE w.id IN (SELECT value FROM json_each(?)) AND w.kind = 'company' AND w.deleting = '' AND w.retention_days > 0
          AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)`,
    ).bind(JSON.stringify(teamIds)).all<{ team: string; name: string; days: number; from: number; person: string }>();
    const found = new Map<string, TeamRetention>();
    for (const { team, name, days, from, person } of results ?? []) {
      const known = found.get(team);
      if (known) known.people.push(person);
      else found.set(team, { teamName: name, days, from, people: [person] });
    }
    return found;
  },
};
