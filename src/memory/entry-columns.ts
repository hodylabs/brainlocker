/**
 * Every `entries` column except `id`, `content` and `vector_ids`, in the order the
 * trash row keeps them (`entries_trash.row_json`). `id` lives in the trash row's own
 * primary key, `content` in its own column (2 MB row limit), and `vector_ids` is
 * rebuilt by the restore's re-embed. A test compares this list with the live schema,
 * so a new `entries` column that is not added here fails the build instead of being
 * silently lost on the next forget.
 *
 * `default` is the SQL literal an INSERT that omits the column would get: an absent
 * key in an old trash row restores it, while a stored null restores NULL.
 */
export interface EntryColumn { name: string; notNull: boolean; default?: string }

export const ENTRY_ROW_COLUMNS: readonly EntryColumn[] = [
  { name: "tags", notNull: true, default: "'[]'" },
  { name: "source", notNull: true, default: "'api'" },
  { name: "created_at", notNull: true },
  { name: "recall_count", notNull: false, default: "0" },
  { name: "importance_score", notNull: false, default: "0" },
  { name: "contradiction_wins", notNull: false, default: "0" },
  { name: "contradiction_losses", notNull: false, default: "0" },
  { name: "workspace_id", notNull: true, default: "''" },
  { name: "actor_id", notNull: true, default: "''" },
  { name: "updated_at", notNull: false },
  { name: "staleness_checked_at", notNull: false },
  { name: "when_at", notNull: false },
  { name: "when_kind", notNull: false },
  { name: "when_source", notNull: false },
  { name: "when_label", notNull: false },
  { name: "valid_from", notNull: false },
  { name: "valid_until", notNull: false },
  { name: "text_changed_at", notNull: false },
];

/** Without a stamp: the last write, unless that was "still true" (it writes both stamps with one value and changes no text). */
const unstamped = (p: string) => `CASE WHEN COALESCE(${p}updated_at, ${p}created_at) = ${p}staleness_checked_at THEN ${p}created_at ELSE COALESCE(${p}updated_at, ${p}created_at) END`;

/** When a note's text last changed. A note not written to since the column came has no stamp. */
export const textAtSql = (p = "") => `COALESCE(${p}text_changed_at, ${unstamped(p)})`;

/**
 * The same as it was on a past day. A later edit says nothing about then: the last one up to that day counts, or the day the
 * note was written. A version holds the text before its write, or its length when the next text only added to it.
 * The digest's mark is not another text. What was done before the note came to its locker is not told there, so it does not count.
 * Alone in its FROM, `e` names the row of entries.
 */
export const textAtThenSql = (asOf: number | undefined, e = "entries") => asOf === undefined ? textAtSql(e === "entries" ? "" : `${e}.`) :
  // scope-checked: only versions of the row the caller's own search found under its scope: tv is held to that row's locker, which the lexer cannot follow. Of tn, the next one in any locker, only the length is compared
  `CASE WHEN ${textAtSql(`${e}.`)} <= ${Number(asOf)} THEN ${textAtSql(`${e}.`)} ELSE COALESCE((SELECT MAX(tv.created_at) FROM entry_versions tv
      WHERE tv.entry_id = ${e}.id AND tv.workspace_id = ${e}.workspace_id AND tv.created_at <= ${Number(asOf)} AND tv.reason <> 'rollup' AND (tv.content IS NOT NULL OR tv.prior_length <
        COALESCE((SELECT COALESCE(tn.prior_length, length(tn.content)) FROM entry_versions tn WHERE tn.entry_id = tv.entry_id AND tn.seq = tv.seq + 1), length(${e}.content)))), ${e}.created_at) END`;

const isRolledUp = (r: string) => `instr(${r}.tags, '"rolled-up"') > 0`;
/** Row `a` is row `b` with the digest's mark after its text, nothing else, and the tag that comes with it (rolledUpStatements). */
const marked = (a: string, b: string) => `(${isRolledUp(a)} AND NOT ${isRolledUp(b)}
          AND substr(${a}.content, 1, length(${b}.content) + 11) = ${b}.content || char(10, 10) || '[Digest: '
          AND ltrim(substr(${a}.content, length(${b}.content) + 12), 'abcdefghijklmnopqrstuvwxyz0123456789-') = ']')`;

/**
 * Keeps text_changed_at, whoever writes: another text sets it to now, and the first write that leaves the text alone
 * (tags, "still true", a release) keeps the day it had. The digest's mark, put on or taken off, is not another text.
 */
export const ENTRY_TEXT_CHANGED_TRIGGER_DDL = `CREATE TRIGGER IF NOT EXISTS entries_text_changed
    AFTER UPDATE OF content, updated_at ON entries
    WHEN OLD.content IS NOT NEW.content OR (NEW.text_changed_at IS NULL AND COALESCE(OLD.updated_at, OLD.created_at) IS NOT COALESCE(NEW.updated_at, NEW.created_at))
    BEGIN
      UPDATE entries SET text_changed_at = CASE
        WHEN OLD.content IS NOT NEW.content AND NOT ${marked("NEW", "OLD")} AND NOT ${marked("OLD", "NEW")}
        THEN CAST(unixepoch('subsec') * 1000 AS INTEGER)
        ELSE ${textAtSql("OLD.")} END
      WHERE rowid = NEW.rowid;
    END`;

/** `json_object(...)` over the columns of the entries row aliased `alias`. */
export function rowJsonSql(alias: string): string {
  return `json_object(${ENTRY_ROW_COLUMNS.map((c) => `'${c.name}', ${alias}.${c.name}`).join(", ")})`;
}

/** The restore's SELECT list: an absent key takes the column default, a stored null stays NULL, one named in `without` is not restored, and one in `set` gets that SQL instead. */
export function restoreColumnsSql(alias: string, without: string[] = [], set: Record<string, string> = {}): { names: string; exprs: string } {
  const exprs = ENTRY_ROW_COLUMNS.map((c) => {
    if (set[c.name]) return set[c.name];
    if (without.includes(c.name)) return c.default ?? "NULL";
    const path = `'$.${c.name}'`;
    return `CASE WHEN json_type(${alias}.row_json, ${path}) IS NULL THEN ${c.default ?? "NULL"} ELSE json_extract(${alias}.row_json, ${path}) END`;
  });
  return { names: ENTRY_ROW_COLUMNS.map((c) => c.name).join(", "), exprs: exprs.join(", ") };
}

/** The edge columns a trash row keeps, as they stand in `edges`. */
export const EDGE_ROW_COLUMNS = [
  "id", "source_id", "target_id", "type", "weight", "provenance", "metadata", "created_at", "updated_at", "workspace_id",
] as const;

export function edgesJsonSql(alias: string): string {
  const obj = EDGE_ROW_COLUMNS.map((c) => `'${c}', g.${c}`).join(", ");
  // scope-exempt: by-id edge capture for entries the caller already authorized
  return `(SELECT json_group_array(json_object(${obj})) FROM edges g WHERE g.source_id = ${alias}.id OR g.target_id = ${alias}.id)`;
}
