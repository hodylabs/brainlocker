import type { Env } from "../env";
import { RETRACTED_SOURCE_TAG } from "../tags/system";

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

/**
 * The mark of the digest a returning text was in (rolledUpStatements), when that digest is gone: then the note comes back as an
 * ordinary one, without the mark and the `rolled-up` tag. Null: it was in none, or the digest is still there.
 */
export async function lostDigestMark(env: Env, workspaceId: string, content: string, tags: readonly string[]): Promise<string | null> {
  const mark = tags.includes("rolled-up") ? /\n\n\[Digest: ([^\]]+)\]/.exec(content) : null;
  if (!mark) return null;
  // validity: any: whether that digest is still in the note's own locker, existence only
  return await env.DB.prepare(`SELECT 1 FROM entries WHERE id = ? AND workspace_id = ?`).bind(mark[1], workspaceId).first() ? null : mark[0];
}
