// The one place a project becomes a tag filter: its own `project:<slug>` tag plus every
// alias, OR-ed. Aliases are what let a project claim existing plain tags without a backfill.
import { tagLikePattern, tagLikeSql } from "../memory/tag-sql";
import { PROJECT_TAG_PREFIX } from "../tags/system";
import type { ProjectRow } from "./registry";

/**
 * The tags one project covers, and what to bind for each one's `tagLikeSql`. `rows` are every readable row for one slug;
 * aliases merge across them, deduped case-insensitively (LIKE ignores ASCII case).
 */
export function expandProjectFilter(rows: readonly ProjectRow[]): { tags: string[]; patterns: string[] } {
  if (!rows.length) return { tags: [], patterns: [] };
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const tag of [`${PROJECT_TAG_PREFIX}${rows[0].id}`, ...rows.flatMap(r => r.aliases)]) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return { tags, patterns: tags.map(tagLikePattern) };
}

/** The OR group as a SQL clause. Throws for no rows: an empty filter must not pass as "matches nothing". */
export function projectFilterSql(rows: readonly ProjectRow[], column = "tags"): { clause: string; bindings: string[] } {
  const { tags, patterns } = expandProjectFilter(rows);
  if (!patterns.length) throw new Error("projectFilterSql: no project rows to filter by");
  return { clause: `(${tags.map(tag => tagLikeSql(tag, column)).join(" OR ")})`, bindings: patterns };
}

/** Most LIKE patterns one project filter may carry; keeps every statement under D1's bound-parameter ceiling. */
export const MAX_PROJECT_PATTERNS = 40;

/** Lowercased tags that make an entry a member: the project tag and every alias. For JS re-checks. */
export function projectMemberTags(rows: readonly ProjectRow[]): Set<string> {
  if (!rows.length) return new Set();
  return new Set([`${PROJECT_TAG_PREFIX}${rows[0].id}`, ...rows.flatMap(r => r.aliases)].map(t => t.toLowerCase()));
}
