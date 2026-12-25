/** A family has parents and children, and none of the roles the owner gives beside admin. So one starts only while nobody has one. */
import { TeamAdminError } from "../lib/team-admin";

/** Somebody with a role, also a suspended one, and also a role this version does not know: they could come back with it. */
const HOLDS = "h.role NOT IN ('admin', 'member') AND (h.removed_at IS NULL OR h.removed_at = 0)";
export const NOBODY_HOLDS_SQL = `NOT EXISTS (SELECT 1 FROM users h WHERE ${HOLDS})`;
/** Their names, as a JSON list. */
export const HOLDERS_SQL = `(SELECT json_group_array(name) FROM (SELECT h.name FROM users h WHERE ${HOLDS} ORDER BY lower(h.name), h.id))`;

/** What to throw when HOLDERS_SQL found somebody. */
export function rolesHeld(names: string | null | undefined): TeamAdminError | null {
  const people = JSON.parse(names ?? "[]") as string[];
  if (!people.length) return null;
  return Object.assign(new TeamAdminError(409, `End these people's roles first: ${people.join(", ")}. A family has parents and children instead.`, "roles_held"), { people });
}
