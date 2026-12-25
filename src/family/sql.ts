/**
 * The rules of Family Controls, as SQL, so that the statement that reads or writes checks them itself.
 *
 * This is the one way into another person's My Locker, and it is a way of its own: no Identity and no scope is widened for
 * it, so search, MCP, export and everything else built on those never hold a child's notes in a parent's answer.
 * test/integration/family-privacy.test.ts asks every tool and route.
 */
const active = (u: string) => `${u}.suspended = 0 AND (${u}.removed_at IS NULL OR ${u}.removed_at = 0)`;

/** The owner said in D1 that a family uses this. What 0.3.0 left in KV does not count here: the first marking writes it down (members.ts). */
export const FAMILY_SQL = `EXISTS (SELECT 1 FROM sign_in_state fs WHERE fs.name = 'LOCKER_WORDS' AND fs.value = 'family')`;

/** `user` is marked as a child in a family, by their own yes or not yet: an account that may be without an address. */
export const CHILD_ACCOUNT_SQL = (user: string) =>
  `EXISTS (SELECT 1 FROM family_members fm WHERE fm.user_id = ${user} AND fm.kind = 'child' AND ${FAMILY_SQL})`;

/** `user` is a child here now: marked, and by their own yes. */
export const isChildSql = (user: string) =>
  `EXISTS (SELECT 1 FROM family_members fc WHERE fc.user_id = ${user} AND fc.kind = 'child' AND fc.confirmed_at IS NOT NULL AND ${FAMILY_SQL})`;

/**
 * All of this note's history stays: it is in the My Locker of somebody who is a child here now, or some of its history was
 * written there. Asked by every statement that cuts back history, so an edit cannot take away what a parent could bring back,
 * also not after a detour through a shared locker. `id` must not be a bare column name of entries.
 */
export const childHistorySql = (id: string) => {
  // In this order, and apart: a look at the history is long for a note that has much of it, and most notes are where they were written.
  const child = (locker: string) => `JOIN workspaces kw ON kw.id = ${locker} AND kw.kind = 'personal' JOIN memberships km ON km.workspace_id = kw.id
      JOIN family_members kc ON kc.user_id = km.user_id AND kc.kind = 'child' AND kc.confirmed_at IS NOT NULL`;
  // scope-exempt: by-id: only whether a child wrote the note's history in My Locker; nothing of it is returned
  // validity: any: whatever the note's dates
  return `(${FAMILY_SQL} AND (EXISTS (SELECT 1 FROM entries kn ${child("kn.workspace_id")} WHERE kn.id = ${id})
      OR EXISTS (SELECT 1 FROM entry_versions kv ${child("kv.workspace_id")} WHERE kv.entry_id = ${id})))`;
};

/**
 * The My Locker of person ?2 if ?1 may open it now, else NULL. ?1 is an active parent; ?2 is another active person, a child, or
 * with "allowed" also a parent who let the other parents in. Both are looked up here, so suspending or removing either
 * of them, from anywhere, ends it in that same write.
 */
export const openLockerSql = (whose: "child" | "allowed") =>
  `(SELECT fw.id FROM family_members fv JOIN users fvu ON fvu.id = fv.user_id AND ${active("fvu")}
      JOIN family_members ft ON ft.user_id = ?2 AND ft.user_id <> fv.user_id JOIN users ftu ON ftu.id = ft.user_id AND ${active("ftu")}
      JOIN memberships fm ON fm.user_id = ft.user_id JOIN workspaces fw ON fw.id = fm.workspace_id AND fw.kind = 'personal'
     WHERE fv.user_id = ?1 AND fv.kind = 'parent' AND ${FAMILY_SQL}
       AND ((ft.kind = 'child' AND ft.confirmed_at IS NOT NULL)${whose === "allowed" ? " OR (ft.kind = 'parent' AND ft.open_to_parents = 1)" : ""}))`;

/** Each child of `ids` (a JSON list) with the parents to tell about them. None once they are no child, or nobody is a parent. */
export const PARENTS_OF_SQL =
  `SELECT c.user_id AS id, cu.name AS name, json_group_array(p.user_id) AS parents
     FROM family_members c JOIN users cu ON cu.id = c.user_id AND ${active("cu")}
     JOIN family_members p ON p.kind = 'parent' JOIN users pu ON pu.id = p.user_id AND ${active("pu")}
    WHERE c.kind = 'child' AND c.confirmed_at IS NOT NULL AND ${FAMILY_SQL} AND c.user_id IN (SELECT value FROM json_each(?1))
    GROUP BY c.user_id, cu.name`;

/** How much a person did since then, in numbers. `read` is null unless the owner keeps the access log: there is no second one. */
export const activityCountsSql = (user: string, since: string) => {
  const count = (events: string) => `(SELECT COUNT(DISTINCT ce.entry_id) FROM entry_events ce WHERE ce.actor_id = ${user} AND ce.created_at > ${since} AND ce.event IN (${events}))`;
  return `'saved', ${count("'created'")}, 'changed', ${count("'updated', 'appended'")}, 'deleted', ${count("'deleted'")},
    'read', CASE WHEN EXISTS (SELECT 1 FROM sign_in_state al WHERE al.name = 'ACCESS_LOG' AND al.value = 'on')
      THEN (SELECT COALESCE(SUM(ca.count), 0) FROM access_events ca WHERE ca.actor_id = ${user} AND ca.created_at > ${since}) END`;
};
