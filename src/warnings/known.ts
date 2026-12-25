/**
 * The warnings the owner has turned on (src/warnings/). One row of sign_in_state, like the other settings only the owner
 * changes. It says since when each is on: what happened before that is never warned about.
 */

export const WARNING_KINDS = ["reading", "deleting", "export", "new_access", "failed_sign_ins", "new_admin"] as const;
export type WarningKind = (typeof WARNING_KINDS)[number];
/** Failed sign-ins in an hour that are worth a warning. A page opened with an old token asks about ten times at once, so a few of those are not many. */
export const MANY_FAILED = 50;
/** `on` is 0 while the one switch for all of them is off. A kind that is off is not in `kinds`. */
export interface WarningSettings { on: number; kinds: Partial<Record<WarningKind, number>> }

/** Never set: off, and turning it on turns on every kind. */
const NEVER_SET: WarningSettings = { on: 0, kinds: Object.fromEntries(WARNING_KINDS.map((kind) => [kind, 1])) };

export const WARNINGS_SQL = `(SELECT value FROM sign_in_state WHERE name = 'WARNINGS')`;

export function parseWarnings(value: string | null | undefined): WarningSettings {
  if (!value) return NEVER_SET;
  try {
    const { on, kinds } = JSON.parse(value) as WarningSettings;
    return { on: Number(on) || 0, kinds: Object.fromEntries(WARNING_KINDS.flatMap((kind) => (Number(kinds[kind]) ? [[kind, Number(kinds[kind])]] : []))) };
  } catch {
    return NEVER_SET;
  }
}

/** Whether warning ?1 is on. The statement that counts asks it, as the setting is saved now: a remembered answer would lose signs, or count while it is off. */
export const WARNING_ON_SQL = `EXISTS (SELECT 1 FROM sign_in_state WHERE name = 'WARNINGS'
  AND CASE WHEN json_valid(value) THEN json_extract(value, '$.on') AND json_extract(value, '$.kinds.' || ?1) END)`;
