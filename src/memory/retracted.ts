import type { Env } from "../env";
import { RETRACTED_SOURCE_TAG } from "../tags/system";
import { recordedDigestSql } from "./validity";

/**
 * What the pipeline wrote from a memory that was later forgotten or marked Wrong: a digest or a waiting
 * insight. Readers that answer with memories leave it out, for it may still say what was wrong. A row a
 * person edited or trusts stays, with the warning, and so does everything a person wrote. The lists where
 * a person decides (GET /list, /stale, /patterns), one memory by its id, exports and the past keep it.
 *
 * One rule in two forms; test/integration/retracted-hidden.test.ts holds them together.
 */
export const hiddenRetractedSql = (prefix = ""): string =>
  `(${prefix}source = 'system' AND ${prefix}tags LIKE '%"${RETRACTED_SOURCE_TAG}"%' AND (${prefix}tags LIKE '%"synthesized"%' OR ${prefix}tags LIKE '%"auto-insight"%')`
  + ` AND ${prefix}tags NOT LIKE '%"user-edited"%' AND ${prefix}tags NOT LIKE '%"status:canonical"%')`;

export function isHiddenRetracted(tags: readonly string[], source: string): boolean {
  if (source !== "system") return false;
  const has = new Set(tags.map(t => t.toLowerCase()));
  return has.has(RETRACTED_SOURCE_TAG) && (has.has("synthesized") || has.has("auto-insight")) && !has.has("user-edited") && !has.has("status:canonical");
}

/** The mark of the digest a text of this memory is in, or null: digestOf (validity.ts) for a text that is not in the row. */
export async function digestMarkOf(env: Env, entryId: string, content: string, tags: readonly string[]): Promise<{ text: string; digestId: string } | null> {
  if (!tags.includes("rolled-up")) return null;
  const marks = content.split("\n\n[Digest: ").slice(1, 51);
  const mark = (digestId: string) => ({ text: `\n\n[Digest: ${digestId}]`, digestId });
  // scope-exempt: by-id: versions of a memory the caller was allowed to restore or undo
  const written = await env.DB.prepare(`SELECT ${recordedDigestSql("e")} AS id FROM (SELECT ? AS id) e`).bind(entryId).first<{ id: string | null }>();
  // A text of long ago can be of an earlier digest: then its own mark counts.
  if (written?.id && (!marks.length || content.includes(mark(written.id).text))) return mark(written.id);
  const last = marks[marks.length - 1] ?? "", end = last.indexOf("]");
  return end > 0 ? mark(last.slice(0, end)) : null;
}

/** Whether that digest is still in the memory's own locker. */
export async function digestIsThere(env: Env, workspaceId: string, digestId: string): Promise<boolean> {
  // validity: any: existence only
  return await env.DB.prepare(`SELECT 1 FROM entries WHERE id = ? AND workspace_id = ?`).bind(digestId, workspaceId).first() !== null;
}
