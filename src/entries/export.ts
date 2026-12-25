/**
 * What a backup file holds of notes, links, projects and lockers: read here for GET /export (src/routes/entries.ts), which
 * takes everything at once, and for the scheduled backup (src/backup/run.ts), which takes it a page at a time. Skills are
 * in src/skills/backup.ts.
 */
import type { Env } from "../env";
import { unreadLockerSql } from "../lib/lockers";
import type { ScopeClause } from "../lib/scope";
import { listTeamWorkspaces } from "../lib/team-admin";
import { ensureTenantBootstrap } from "../lib/tenancy";
import { textAtSql } from "../memory/entry-columns";

const ENTRY_COLUMNS = `id, workspace_id, content, tags, source, created_at, COALESCE(updated_at, created_at) AS last_updated, recall_count, importance_score, contradiction_wins, contradiction_losses, valid_from, valid_until, ${textAtSql()} AS text_at`;
const EDGE_COLUMNS = `source_id, target_id, type, weight, provenance, created_at, workspace_id`;
const PROJECTS = `id, workspace_id, name, description, aliases, status, created_at, updated_at FROM projects`;
// The scope knows what was closed when the request began; this, what is closed when each query runs.
const OPEN = `NOT ${unreadLockerSql("workspace_id")}`;

/** Every note, link and project in the scope, for one batch. */
export function exportStatements(env: Env, scope: ScopeClause): D1PreparedStatement[] {
  return [
    // validity: any: a backup holds every note, whatever its dates
    env.DB.prepare(
      `SELECT ${ENTRY_COLUMNS} FROM entries WHERE ${scope.clause} AND ${OPEN} ORDER BY created_at ASC`
    ).bind(...scope.bindings),
    // A link is exported only when both of its memories are in this same export, so
    // it can never name the ID of a memory the file leaves out (another team's, or a
    // personal one under ?team=). The edge's own workspace must be in scope too.
    // The ids are read once (CTE) so the scope is bound twice, not three times: D1 caps a
    // statement at 100 parameters and a person can be on 40 teams.
    // validity: any: the same
    env.DB.prepare(
      `WITH mine AS (SELECT id FROM entries WHERE ${scope.clause} AND ${OPEN}) SELECT ${EDGE_COLUMNS} FROM edges WHERE ${scope.clause} AND ${OPEN} AND source_id IN (SELECT id FROM mine) AND target_id IN (SELECT id FROM mine)`
    ).bind(...scope.bindings, ...scope.bindings),
    env.DB.prepare(
      `SELECT ${PROJECTS} WHERE ${scope.clause} AND ${OPEN} ORDER BY created_at ASC, workspace_id ASC, id ASC`
    ).bind(...scope.bindings),
  ];
}

const PAGE_ROWS = 2000;
/** No row below counts for less, so no page needs to look at more rows than this many fit in. */
const LEAST_ROW = 250;
export type PageOf = "entries" | "edges" | "projects" | "skills";
/** One page's rows also carry `at`, the place to go on from, and `size`, about how many bytes the row takes in the file. */
export interface PageRow { at: number; size: number }

/**
 * The next page of one table, past `after`: at least one row, then as many as begin within `bytes`. It walks the table by
 * rowid: a whole backup goes through each table once whatever is in the scope, a note moved to another locker of the scope
 * between two pages is neither missed nor met twice, and one saved meanwhile is still ahead. For skills it gives their IDs only.
 */
export function exportPage(env: Env, of: PageOf, scope: ScopeClause, after: number, bytes: number): D1PreparedStatement {
  const from = `NOT INDEXED WHERE rowid > ? AND ${scope.clause} AND ${OPEN}`;
  const text = (column: string) => `length(CAST(COALESCE(${column}, '') AS BLOB))`;
  // validity: any: the same
  const inScope = (end: string) => `EXISTS (SELECT 1 FROM entries WHERE id = edges.${end} AND ${scope.clause})`;
  const rows = {
    // validity: any: the same
    // scope-checked: `from` begins with the scope
    entries: `SELECT ${ENTRY_COLUMNS}, rowid AS at, ${text("content")} + ${text("tags")} + 400 AS size FROM entries ${from}`,
    edges: `SELECT ${EDGE_COLUMNS}, rowid AS at, 250 AS size FROM edges ${from} AND ${inScope("source_id")} AND ${inScope("target_id")}`,
    projects: `SELECT rowid AS at, ${text("description")} + ${text("aliases")} + 300 AS size, ${PROJECTS} ${from}`,
    skills: `SELECT id, rowid AS at, 300 + (SELECT COALESCE(SUM(${text("v.text")} + 500), 0) FROM skill_versions v WHERE v.skill_id = skills.id) AS size FROM skills ${from}`,
  }[of];
  const scopes = of === "edges" ? 3 : 1;
  return env.DB.prepare(
    `SELECT * FROM (SELECT *, SUM(size) OVER (ORDER BY at ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS ahead FROM (${rows} ORDER BY rowid LIMIT ${Math.min(PAGE_ROWS, Math.ceil(bytes / LEAST_ROW))}))
      WHERE COALESCE(ahead, 0) < ? ORDER BY at`,
  ).bind(after, ...Array.from({ length: scopes }, () => scope.bindings).flat(), bytes);
}

/** Whether that page was the last one: neither the bytes nor the rows were used up. */
export const lastPage = (rows: PageRow[], bytes: number) => rows.length < PAGE_ROWS && rows.reduce((n, r) => n + r.size, 0) < bytes;

// vector_ids are deliberately excluded: they're deployment-specific and an
// import tool re-embeds anyway. Tags are parsed so the file holds real arrays.
//
// updated_at is carried because it is load-bearing on the way back in, not for
// display: recall reads it as the entry's age (src/recall/search.ts) and the
// staleness pass selects on it (src/staleness/pass.ts). Without it a restore
// silently rewrites every entry's last-touched time to its creation time, so
// anything edited long after it was written comes back looking untouched,
// ranked staler than it is, and eligible for a staleness verdict sooner.
// Coalesced in SQL because rows written before that column existed hold NULL, and
// the export should carry a number the importer can use directly. Aliased to
// `last_updated` rather than `updated_at` so the projection is not itself a bare
// read of the column: see test/unit/updated-at-coalesced.test.ts.
export const exportedEntry = (r: Record<string, any>) => ({
  id: r.id,
  workspace_id: r.workspace_id ?? "",
  content: r.content,
  tags: JSON.parse(r.tags ?? "[]"),
  source: r.source,
  created_at: r.created_at,
  updated_at: r.last_updated ?? r.created_at,
  text_changed_at: r.text_at,
  recall_count: r.recall_count ?? 0,
  importance_score: r.importance_score ?? 0,
  contradiction_wins: r.contradiction_wins ?? 0,
  contradiction_losses: r.contradiction_losses ?? 0,
  // T-0089.2.1: the raw columns, so a restore tells a stated start from "since created_at".
  valid_from: r.valid_from ?? null,
  valid_until: r.valid_until ?? null,
});

export const exportedEdge = (r: Record<string, any>) => ({
  source_id: r.source_id,
  target_id: r.target_id,
  type: r.type,
  weight: r.weight,
  provenance: r.provenance,
  created_at: r.created_at,
  workspace_id: r.workspace_id ?? "",
});

/** kind and share_mode are for the reader of the file: a restore goes by the ID and never applies them. */
export async function exportedTeams(env: Env, ids: string[], modes: readonly { id: string; mode?: string }[]) {
  const all = await listTeamWorkspaces(env, ids);
  const root = all.length ? (await ensureTenantBootstrap(env)).companyWorkspaceId : "";
  return all.map(({ id, name }) => ({ id, name, kind: id === root ? "company" : "team", share_mode: modes.find(own => own.id === id)?.mode }));
}
