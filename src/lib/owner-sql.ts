/** Imports nothing, so that SQL built while the modules load (src/lib/identity.ts, src/lib/sso-rules.ts) can use it. */
export const OWNER_FROM =
  ` FROM users u` +
  ` JOIN memberships m ON m.user_id = u.id JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal'` +
  ` WHERE u.role = 'admin' AND (u.removed_at IS NULL OR u.removed_at = 0) ORDER BY u.created_at LIMIT 1`;

/** Who the owner is right now, as SQL: findOwner (src/lib/tenancy.ts) inside another statement. ensureTenantBootstrap remembers its answer for as long as an instance lives. */
export const OWNER_ID_SQL = `(SELECT u.id${OWNER_FROM})`;
