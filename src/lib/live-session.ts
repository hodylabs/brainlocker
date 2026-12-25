/** Imports nothing, as src/lib/owner-sql.ts. */
export const SESSION_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the row `s` of `sessions` still counts, for a statement that gives something. The time bound in `now` was taken earlier in the
 * request, and an end may be later than that: whatever ends a session early leaves less than its full time (src/lib/session.ts), and that shows it whatever the clock says.
 */
export const liveSessionSql = (s: string, now: string) => `(${s}.expires_at > ${now} AND ${s}.expires_at >= ${s}.created_at + ${SESSION_MS})`;
