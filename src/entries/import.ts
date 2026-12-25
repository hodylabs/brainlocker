import type { Env } from "../env";
import { D1_MAX_BOUND_PARAMS } from "../constants";
import { edgeEndpointsReadableSql, isSymmetric, isValidEdgeType, kindOfRow, kindsAllowEdge } from "../graph/edges";
import type { EdgeProvenance } from "../graph/types";
import { PROVENANCE_VALUES } from "../graph/types";
import type { Identity } from "../lib/identity";
import { lockerClosedSql, teamClosedSql } from "../lib/lockers";
import { assertLockerOpen, FOREIGN_TEAM_MESSAGE, openTeams, OWNER_WRITE_CONTEXT, type WriteContext } from "../lib/scope";
import { teamUnavailable } from "../lib/team-policy";
import type { ChangeContext } from "../lib/audit";
// MAX_ENTRY_ID_BYTES: the one bound on a caller-chosen entry id, applied through boundedEntryId.
import { boundedEntryId } from "../vectorize/ids";
import { parseImportedProject, type ImportedProject } from "../projects/registry";
import { isOverContentLimit } from "../lib/content-size";
import { resolveConfig, type Config } from "../config";
import { standingTouched } from "../standing/cache";
import { normalizeTagList, stripNewReservedTags } from "../tags/system";
import { heldReason, type HoldReason } from "../quarantine/tags";
import { scoreWrite, type SignalHit } from "../quarantine/score";
import { holdDecision, heldTagsFor, holdStatements, type PlaceholderSink } from "../quarantine/hold";
import { Params, pruneStatement, snapshotStatement } from "../memory/versions";
import { changedRows } from "../memory/trash";
import { findSecret } from "../secrets/guard";
import { findSensitive, sensitiveMode } from "../secrets/sensitive";
import { importSkillsPage, IMPORT_SKILLS_PAGE, type ExportSkill, type SkillImportCounts, type SkillImportResult } from "../skills/backup";

/**
 * Default page size: array positions examined per call, inserts and skips alike.
 * Sized so a worst-case page (one existence lookup + one insert batch, then the
 * same again for edges) stays well inside this codebase's self-imposed D1
 * budget of ~50 calls per invocation (the platform's real ceiling is 1,000;
 * this stays tight for cost and 10 ms-CPU reasons), with room for the
 * schema-init probe on a cold isolate.
 */
export const IMPORT_DEFAULT_LIMIT = 40;
export const IMPORT_MAX_LIMIT = 1000;
/** D1 batch chunk size for inserts. */
export const IMPORT_D1_BATCH_SIZE = 50;
/** Edge endpoint lookups bind each id twice (source IN + target IN). */
export const EDGE_ENDPOINT_QUERY_BATCH = Math.floor(D1_MAX_BOUND_PARAMS / 2);

// Ids are unique across entries and entries_trash (T-0089.1.1): a row inserts only when NEITHER
// table already has this id, atomically, in the same statement -- not a race between this
// module's own pre-read (loadExistingIds) and this INSERT. `changes` is 0 either way a collision
// happens (already live, or trashed since the pre-read) rather than a thrown PRIMARY KEY error
// for one case and a silent no-op for the other, so flushInsertBatch checks it uniformly.
//
// Codex review, T-0102, director follow-up MAJOR: no longer a CASE WHEN that let the database
// silently substitute a different id on collision -- this module cannot know that id in advance
// to build the hold statements (holdStatements, the held event) against it in the SAME batch, the
// atomicity this fix closes a gap for. Collision now means `changes: 0`, not a substituted id;
// flushInsertBatch mints a fresh one itself and retries under it, as its OWN new atomic attempt.
// versioning: exempt: creation — an imported row has no prior state to keep
// scope-exempt: by-id existence probes across every workspace: an id is unique deployment-wide
const ENTRY_INSERT_SQL_TEMPLATE =
  `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, recall_count, importance_score, contradiction_wins, contradiction_losses, workspace_id, actor_id, valid_from, valid_until, text_changed_at)
   SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?18
   WHERE NOT EXISTS (SELECT 1 FROM entries WHERE id = ?1) AND NOT EXISTS (SELECT 1 FROM entries_trash WHERE id = ?1)
     AND (?16 = '' OR EXISTS (SELECT 1 FROM workspaces iw WHERE iw.id = ?16 AND iw.deleting = '' AND NOT ${teamClosedSql("iw.id")} AND COALESCE(iw.share_mode, '') NOT IN (SELECT value FROM json_each(?17))))`;

function parseInsertColumns(sql: string): readonly string[] {
  const match = sql.match(/INSERT INTO entries \(([^)]+)\)/i);
  if (!match) throw new Error("INSERT INTO entries missing column list");
  return match[1].split(",").map(c => c.trim());
}

export const ENTRY_INSERT_COLUMNS = parseInsertColumns(ENTRY_INSERT_SQL_TEMPLATE);
export const ENTRY_INSERT_SQL = ENTRY_INSERT_SQL_TEMPLATE;

export type ImportEntryStatus = "imported" | "skipped" | "failed";
export type ImportEdgeStatus = "imported" | "skipped" | "failed";

export interface ImportEntryResult {
  id: string;
  status: ImportEntryStatus;
  reason?: string;
  detail?: string;
  /** Set when the export's id was taken by the time of the insert: the row was imported as `id`. */
  original_id?: string;
}

export interface ImportEdgeResult {
  source_id: string;
  target_id: string;
  type: string;
  status: ImportEdgeStatus;
  reason?: string;
  detail?: string;
}

export interface ImportProjectResult {
  project_id: string;
  status: "imported" | "skipped" | "failed";
  reason?: string;
  detail?: string;
}

export type ImportResultItem = ImportEntryResult | ImportEdgeResult | ImportProjectResult | SkillImportResult;

export interface ExportEntry {
  id: string;
  content: string;
  tags?: string[];
  source?: string;
  created_at?: number;
  updated_at?: number;
  /** Absent in exports taken before 0.3.3: the note then counts as changed at updated_at. */
  text_changed_at?: number | null;
  recall_count?: number;
  importance_score?: number;
  contradiction_wins?: number;
  contradiction_losses?: number;
  /** Track 2 (T-0089.2.1): absent in exports taken before validity windows; restored as NULL. */
  valid_from?: number | null;
  valid_until?: number | null;
  /** Which workspace the row came from; used only by a restore that asks for teams. */
  workspace_id?: string;
}

export interface ExportEdge {
  source_id: string;
  target_id: string;
  type?: string;
  weight?: number;
  provenance?: string;
  created_at?: number;
  workspace_id?: string;
}

export interface ExportProject {
  id: string;
  workspace_id?: string;
  name: string;
  description?: string;
  aliases?: string[];
  status?: string;
  created_at?: number;
  updated_at?: number | null;
}

export interface ExportPayload {
  version?: number;
  entries: ExportEntry[];
  edges?: ExportEdge[];
  /** Absent in exports taken before projects existed (version 2). */
  projects?: ExportProject[];
  /** Absent in exports taken before skills existed. */
  skills?: ExportSkill[];
  /** The exporter's teams. Absent in files taken before teams were exported. */
  teams?: { id: string; name?: string }[];
  /** Old team ID to a team the importer is on, or to "personal". Checked by teamPlacement before any write. */
  team_map?: unknown;
}

export interface ImportOptions {
  /**
   * Where a row from `exported` (its workspace_id in the file) is written. Absent: everything goes
   * to writeCtx.workspaceId, the importer's personal memory.
   */
  resolveWorkspace?: (exported: string | undefined) => string;
  /** Workspaces a link's memories may be read from. Defaults to the importer's personal one. */
  readable?: string[];
  /** The modes of a team in which this person may not add, checked again by each insert (stoppedModes in team-policy.ts). */
  stoppedModes?: (workspaceId: string) => string[];
  /**
   * For a script key that may save and not read: the reply does not tell a project that was saved from one that was
   * already there, so it cannot be used to ask which projects exist.
   */
  hideExistingProjects?: boolean;
  /** Page size — how many array positions of `entries` (then `edges`) one call examines. */
  limit?: number;
  /** Index into `entries` where this call's page starts. */
  offset?: number;
  /** Index into `edges` where this call's page starts. */
  edgeOffset?: number;
  /** Index into `projects` where this call's page starts. */
  projectOffset?: number;
  /** Index into `skills` where this call's page starts. */
  skillOffset?: number;
  /** The person, when they are signed in themselves. Absent for a token or a key: neither may write a skill. */
  skillsFor?: Identity;
  /**
   * Whose workspace/actor the imported rows and edges are stamped with. Defaults
   * to OWNER_WRITE_CONTEXT ('', '') so existing unit fixtures compile — routes
   * that have a real Identity must pass one resolved at the edge.
   */
  writeCtx?: WriteContext;
  /** Present, a standing:active row landing on this page invalidates the standing cache of each workspace it landed in (spec 15 2.6). */
  ctx?: ExecutionContext;
}

export interface ImportSummary extends SkillImportCounts {
  ok: true;
  imported: number;
  skipped: number;
  /** Of `skipped`, ids in the trash of a workspace this import can read: restore them instead of importing over them. */
  skipped_in_trash: number;
  /** Rahil's decision (18-copy-deck.md 6.8): entries skipped for being over the 128 KB cap, a
   * subset of `skipped` broken out so the dashboard's "{n} memory was too long to import"
   * summary line has its own clear count. */
  skipped_too_large: number;
  /** Rows skipped for holding a credential (SECRET_CHECK), also counted in `skipped`. They are not "already present". */
  skipped_credential: number;
  /** Rows for a shared locker that hold a card number or the like: skipped in mode block (also in `skipped`), or saved in mode warn (also in `imported`). */
  skipped_sensitive: number;
  saved_sensitive: number;
  failed: number;
  edges_imported: number;
  edges_skipped: number;
  edges_failed: number;
  projects_imported?: number;
  projects_skipped?: number;
  /** Instead of the two above with hideExistingProjects: saved now, or there already. Without the ones that hold a credential. */
  projects_saved_or_present?: number;
  projects_failed: number;
  /** Projects skipped for holding a credential (SECRET_CHECK), also counted in projects_skipped. */
  projects_skipped_credential: number;
  /** The same two counts for projects. */
  projects_skipped_sensitive: number;
  projects_saved_sensitive: number;
  /** Memories and skills from a team the file lists that could not be placed in a team and went to personal. */
  redirected_to_personal: number;
  remaining_entries: number;
  remaining_edges: number;
  remaining_projects: number;
  remaining_skills: number;
  /** Pass back as ?offset= to continue. Equals entries.length when entries are done. */
  next_offset: number;
  /** Pass back as ?edge_offset= to continue. Advances only once entries are done. */
  next_edge_offset: number;
  /** Pass back as ?project_offset= to continue. Advances only once entries are done. */
  next_project_offset: number;
  /** Pass back as ?skill_offset= to continue. Advances only once entries are done. */
  next_skill_offset: number;
  results: ImportResultItem[];
  vectorize_hint: string;
}

interface PendingEdge {
  source_id: string;
  target_id: string;
  type: string;
  weight: number;
  provenance: EdgeProvenance;
  created_at: number;
  /** Set once both memories are known to be in this workspace. */
  workspaceId?: string;
}

const DEFAULT_EDGE_WEIGHT = 0.5;

interface PendingInsert {
  id: string;
  workspaceId: string;
  /** The workspace_id the file gave the row, if it was a string. */
  fromWorkspace?: string;
  /** Went to personal though the file names its team; counted only once the row is really inserted. */
  redirected?: boolean;
  /** Holds a card number or the like and is saved all the same (mode warn); counted as `redirected` is. */
  sensitive?: boolean;
  /** For a row going to a team: ImportOptions.stoppedModes, as JSON. */
  stoppedModes?: string;
  /** The export's own id, when it was over MAX_ENTRY_ID_BYTES and the row takes a minted one instead. */
  originalId?: string;
  content: string;
  tags: string[];
  source: string;
  created_at: number;
  /** Validated payload value, defaulted to created_at — camelCase per the in-memory convention (see recall's updatedAt). */
  updatedAt: number;
  textChangedAt: number | null;
  recall_count: number;
  importance_score: number;
  contradiction_wins: number;
  contradiction_losses: number;
  valid_from: number | null;
  valid_until: number | null;
  /** The export's own row was held under one of the five recognized reasons, before
   * stripNewReservedTags removed the quarantine: tag along with every other reserved one
   * (Codex review, T-0102 B1): a real hold must not silently become an ordinary row on import. */
  originalHoldReason: HoldReason | null;
  /** Set by importHoldPlan once content and tags are final; null for a row that imports ordinary. */
  holdPlan?: ImportHoldPlan | null;
}

function isValidProvenance(p: string): p is EdgeProvenance {
  return (PROVENANCE_VALUES as readonly string[]).includes(p);
}

export function isImportRecordObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseTags(
  tags: unknown,
): { ok: true; tags: string[] } | { ok: false; reason: "invalid_tag" } {
  if (tags === undefined || tags === null) return { ok: true, tags: [] };
  if (!Array.isArray(tags)) return { ok: false, reason: "invalid_tag" };
  if (!tags.every(t => typeof t === "string")) return { ok: false, reason: "invalid_tag" };
  // Codex review class B (T-0089.4.2): trimmed here, at the one place an import's tags first
  // become this row's stored tags — a leading/trailing space around a quarantine: tag would
  // otherwise still read as held in JS (isHeld trims) but miss the SQL LIKE filters that keep a
  // held row out of recall and re-indexing (NOT_HELD_SQL, INDEXABLE_SQL match the literal text).
  // Codex recheck (T-0089.4.2): an import is a caller-supplied tag path like any other -- the
  // same stripNewReservedTags guard captureEntry and updateEntryContent already apply, so an
  // import can no longer forge quarantine:*, edited-canonical:* or a Track 7 tag onto a row.
  return { ok: true, tags: stripNewReservedTags(normalizeTagList(tags)).kept };
}

export function normalizedEdgeKey(sourceId: string, targetId: string, type: string): string {
  let source = sourceId;
  let target = targetId;
  if (isValidEdgeType(type) && isSymmetric(type) && source > target) {
    [source, target] = [target, source];
  }
  return `${source}\0${target}\0${type}`;
}

export function parseRequiredString(
  value: unknown,
  missingReason: string,
  invalidReason: string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (value === undefined || value === null || value === "") {
    return { ok: false, reason: missingReason };
  }
  if (typeof value !== "string") {
    return { ok: false, reason: invalidReason };
  }
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, reason: missingReason };
  return { ok: true, value: trimmed };
}

export function formatDbError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 200);
}

export function parseImportBody(
  body: unknown,
): { ok: true; payload: ExportPayload } | { ok: false; error: string } {
  if (!body || typeof body !== "object") return { ok: false, error: "body must be an object" };
  const o = body as Record<string, unknown>;
  // 3 added projects; 2 (no projects) restores as before.
  if (o.version !== undefined && o.version !== 2 && o.version !== 3) return { ok: false, error: "version must be 2 or 3" };
  if (!Array.isArray(o.entries)) return { ok: false, error: "entries must be an array" };
  if (o.projects !== undefined && !Array.isArray(o.projects)) return { ok: false, error: "projects must be an array" };
  if (o.skills !== undefined && !Array.isArray(o.skills)) return { ok: false, error: "skills must be an array" };
  return {
    ok: true,
    payload: {
      version: o.version as number | undefined,
      entries: o.entries as ExportEntry[],
      edges: o.edges as ExportEdge[] | undefined,
      projects: o.projects as ExportProject[] | undefined,
      skills: o.skills as ExportSkill[] | undefined,
      teams: Array.isArray(o.teams) ? o.teams as ExportPayload["teams"] : undefined,
      team_map: o.team_map,
    },
  };
}

/**
 * Where a restore puts each row. Without `restore`, nothing is resolved and everything stays
 * personal; a `team_map` then is a mistake, not something to ignore. With it, a row goes to its
 * mapped team ("personal" is the caller's own memory: the dashboard's answer for a locker that cannot
 * take its rows back), else to its own team if the caller is on it, else to personal. Checked before any
 * write, so a bad map leaves nothing half-restored. Map keys are looked up in a Map built from
 * the file's own keys, so `__proto__` or `constructor` can never resolve to anything.
 */
export function teamPlacement(
  who: Pick<Identity, "personalWorkspaceId" | "companyWorkspaceIds" | "closedLockers">,
  restore: boolean,
  teamMap: unknown,
): { ok: true; resolveWorkspace?: (exported: string | undefined) => string; readable?: string[] } | { ok: false; error: string } {
  if (!restore) {
    return teamMap === undefined ? { ok: true } : { ok: false, error: "team_map only works together with restore_teams=1" };
  }
  const map = new Map<string, string>();
  if (teamMap !== undefined) {
    if (!isImportRecordObject(teamMap)) return { ok: false, error: "team_map must be an object of old team IDs to team IDs" };
    for (const [from, to] of Object.entries(teamMap)) {
      if (typeof to !== "string") return { ok: false, error: "team_map must be an object of old team IDs to team IDs" };
      if (to === "personal") {
        map.set(from, who.personalWorkspaceId);
        continue;
      }
      if (!who.companyWorkspaceIds.includes(to)) return { ok: false, error: FOREIGN_TEAM_MESSAGE };
      assertLockerOpen(who, to);
      map.set(from, to);
    }
  }
  const teams = new Set(who.companyWorkspaceIds);
  return {
    ok: true,
    readable: [who.personalWorkspaceId, ...openTeams(who)],
    resolveWorkspace: exported => {
      if (exported === undefined) return who.personalWorkspaceId;
      const mapped = map.get(exported);
      if (mapped !== undefined) return mapped;
      if (!teams.has(exported)) return who.personalWorkspaceId;
      // Refused, not put in My Locker: the file's shared memories would end up in the wrong place without a word.
      assertLockerOpen(who, exported);
      return exported;
    },
  };
}

export function parseImportOffset(raw: string | null): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

export function parseImportLimit(raw: string | null): number {
  if (!raw) return IMPORT_DEFAULT_LIMIT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return IMPORT_DEFAULT_LIMIT;
  return Math.min(n, IMPORT_MAX_LIMIT);
}

/** Ids already present, split into live entries and trashed ones (a trashed id is restored, never overwritten). */
async function loadExistingIds(env: Env, ids: string[], withTrash = true): Promise<{ live: Set<string>; trashed: Map<string, string> }> {
  const live = new Set<string>();
  /** id -> the trash row's workspace, so a skip only names the trash for the importer's own rows. */
  const trashed = new Map<string, string>();
  for (let i = 0; i < ids.length; i += D1_MAX_BOUND_PARAMS) {
    const batch = ids.slice(i, i + D1_MAX_BOUND_PARAMS);
    const placeholders = batch.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      // scope-exempt: by-id: primary-key existence check for dedupe; a collision is skipped, never read
      `SELECT id FROM entries WHERE id IN (${placeholders})`,
    ).bind(...batch).all() as { results: { id: string }[] };
    for (const row of results) live.add(row.id);
    if (!withTrash) continue;
    const { results: inTrash } = await env.DB.prepare(
      // scope-exempt: by-id: primary-key existence check for dedupe; a trashed id is skipped, never read
      `SELECT id, workspace_id FROM entries_trash WHERE id IN (${placeholders})`,
    ).bind(...batch).all() as { results: { id: string; workspace_id: string }[] };
    for (const row of inTrash) trashed.set(row.id, row.workspace_id);
  }
  return { live, trashed };
}

/** Versions left behind by an earlier life of an id are dropped in the same batch that inserts it,
 * unless the id is live or trashed now (then the insert takes a fresh id and this history is theirs). */
function orphanVersionsDelete(env: Env, ids: string[]) {
  return env.DB.prepare(
    // scope-exempt: by-id: history of ids this batch inserts fresh; an imported row starts with none
    // hold: not asked: history of a note that is neither there nor in the trash, so no hold can be on it
    `DELETE FROM entry_versions WHERE entry_id IN (SELECT value FROM json_each(?1))
       AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = entry_versions.entry_id)
       AND NOT EXISTS (SELECT 1 FROM entries_trash t WHERE t.id = entry_versions.entry_id)`,
  ).bind(JSON.stringify(ids));
}
/**
 * Codex review, T-0102, director follow-up MAJOR: the INSERT is a plain statement now, always
 * under the id this module already chose and pre-checked (see ENTRY_INSERT_SQL_TEMPLATE's own
 * comment) -- no more RETURNING, no more asking the database which id won. `original_id` reports
 * whichever earlier id this row's own id replaced -- only boundedEntryId's own length-based mint
 * now (round 2 re-review: a reused id is kept, never remapped), tracked in row.originalId.
 */
function importedResult(row: PendingInsert): ImportEntryResult {
  return row.originalId === undefined
    ? { id: row.id, status: "imported" }
    : { id: row.id, status: "imported", original_id: row.originalId };
}

/** A row already at this exact id with this exact content: the row this INSERT wanted to write
 * already exists, so a failed retry (a genuine concurrent-insert race resolved in this row's
 * favor by someone else, or this same import request itself retried by its caller) is this row's
 * own success arriving under someone else's write, not a new failure (director follow-up MAJOR:
 * "counts as a duplicate, not a new row"). */
async function isDuplicateRow(env: Env, row: PendingInsert): Promise<boolean> {
  const existing = await env.DB.prepare(
    // scope-exempt: by-id: this batch's own chosen id, already authorized to insert under writeCtx
    `SELECT content FROM entries WHERE id = ?`,
  ).bind(row.id).first<{ content: string }>();
  return existing?.content === row.content;
}

/** Whether an INSERT ... SELECT ... WHERE statement actually wrote its row (`changedRows`, D1's
 * `meta.changes` or the test doubles' own `meta.rows_written`, is the only signal: a false WHERE
 * is not an error). */
function insertLanded(res: { meta?: { changes?: number; rows_written?: number } } | undefined): boolean {
  return changedRows(res) > 0;
}

/** The compare-and-set every one of a row's OWN statements (its hold, its held event) shares
 * with its own INSERT (director follow-up MAJOR): content and created_at together are what this
 * row's own INSERT wrote, so a collision -- the id already belonged to a different, unrelated row
 * -- leaves every one of these guarded statements matching nothing, never corrupting that row. */
function rowGuard(row: PendingInsert): (p: PlaceholderSink) => string {
  return p => `content = ${p.add(row.content)} AND created_at = ${p.add(row.created_at)}`;
}

/** `auditEventStatement`'s (src/lib/audit.ts) plain, unconditional form would write a "held"
 * event even when this row's own INSERT lost its guard to a collision -- an orphaned event on
 * whatever unrelated row already owned the id. Guarded the same way holdStatements' own UPDATE
 * is, via rowGuard. */
function heldEventStatement(env: Env, row: PendingInsert, change: ChangeContext, reasons: HoldReason[], score: number, now: number): D1PreparedStatement {
  const p = new Params();
  const idIdx = p.add(row.id);
  const actorIdx = p.add(change.actorId);
  const payloadIdx = p.add(JSON.stringify({ reasons, score, channel: "rest" }));
  const nowIdx = p.add(now);
  // scope-exempt: by-id: this batch's own chosen id, already authorized to insert under writeCtx
  return env.DB.prepare(
    `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at)
     SELECT ${p.add(crypto.randomUUID())}, ${idIdx}, ${actorIdx}, 'held', ${payloadIdx}, ${nowIdx}
     WHERE EXISTS (SELECT 1 FROM entries WHERE id = ${idIdx} AND ${rowGuard(row)(p)})`,
  ).bind(...p.values());
}

async function loadExistingEdgeKeys(env: Env, endpoints: string[]): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!endpoints.length) return keys;
  for (let i = 0; i < endpoints.length; i += EDGE_ENDPOINT_QUERY_BATCH) {
    const batch = endpoints.slice(i, i + EDGE_ENDPOINT_QUERY_BATCH);
    const placeholders = batch.map(() => "?").join(", ");
    const { results } = await env.DB.prepare(
      // scope-exempt: by-id: edge-key existence check for dedupe; endpoints are not read
      `SELECT source_id, target_id, type FROM edges WHERE source_id IN (${placeholders}) OR target_id IN (${placeholders})`,
    ).bind(...batch, ...batch).all() as {
      results: { source_id: string; target_id: string; type: string }[];
    };
    for (const row of results) keys.add(normalizedEdgeKey(row.source_id, row.target_id, row.type));
  }
  return keys;
}

export function parseEdgeWeight(
  weight: unknown,
): { ok: true; value: number } | { ok: false; reason: "invalid_weight" } {
  if (weight === undefined || weight === null) return { ok: true, value: DEFAULT_EDGE_WEIGHT };
  if (typeof weight !== "number" || !Number.isFinite(weight)) return { ok: false, reason: "invalid_weight" };
  return { ok: true, value: Math.max(0, Math.min(1, weight)) };
}

type NumericFieldReason =
  | "invalid_recall_count"
  | "invalid_importance_score"
  | "invalid_contradiction_wins"
  | "invalid_contradiction_losses";

export function parseOptionalNumber(
  value: unknown,
  invalidReason: NumericFieldReason,
): { ok: true; value: number } | { ok: false; reason: NumericFieldReason } {
  if (value === undefined || value === null) return { ok: true, value: 0 };
  if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, reason: invalidReason };
  return { ok: true, value };
}

export function parseCreatedAt(
  value: unknown,
): { ok: true; value: number } | { ok: false; reason: "invalid_created_at" } {
  if (value === undefined || value === null) return { ok: true, value: Date.now() };
  if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, reason: "invalid_created_at" };
  return { ok: true, value };
}

/** A row a restore placed in a team, not in the importer's own writeCtx workspace. */
const inTeam = (row: PendingInsert, writeCtx: WriteContext) => row.workspaceId !== writeCtx.workspaceId;

// The row's own workspace (the importer's actor still authors it). ?16, for a row going to a team, is teamStillLive
// (team-policy.ts) in this statement's numbered form: a team deleted since resolveWorkspace takes nothing. ?17 is the
// other half of modeStillAllows: neither does one whose rules changed.
function bindInsert(env: Env, row: PendingInsert, writeCtx: WriteContext) {
  return env.DB.prepare(ENTRY_INSERT_SQL).bind(
    row.id,
    row.content,
    JSON.stringify(row.tags),
    row.source,
    row.created_at,
    row.updatedAt,
    "[]",
    row.recall_count,
    row.importance_score,
    row.contradiction_wins,
    row.contradiction_losses,
    row.workspaceId,
    writeCtx.actorId,
    row.valid_from,
    row.valid_until,
    inTeam(row, writeCtx) ? row.workspaceId : "",
    row.stoppedModes ?? "[]",
    row.textChangedAt,
  );
}

/**
 * Codex review, T-0102, director follow-up MAJOR: every statement one row's own write needs --
 * the INSERT, and for a held row `holdStatements` (the same real hold path captureEntry and
 * mirror.ts use) plus the held event -- in the SAME batch as the insert, so a row can never land
 * unheld. Every statement past the insert carries `rowGuard(row)`, the same compare-and-set the
 * insert's own `WHERE NOT EXISTS` guards against: a row whose insert lost to a collision leaves
 * its hold and event statements matching nothing, never landing on the unrelated row that already
 * held the id. `heldEventStatement` is this row's own guarded twin of the unconditional
 * `auditEventStatement` (src/lib/audit.ts) -- a dropped held event on an unattended, many-row
 * import is not the same risk as one on a single interactive capture, so this never fires blind.
 */
function rowStatements(
  env: Env, row: PendingInsert, writeCtx: WriteContext, change: ChangeContext, config: Readonly<Config>, now: number,
): D1PreparedStatement[] {
  const insert = bindInsert(env, row, writeCtx);
  if (!row.holdPlan) return [insert];
  const { reasons, score, signals } = row.holdPlan;
  const hold = holdStatements(env, { snapshotStatement, pruneStatement, versionKeep: config.VERSION_KEEP }, {
    entryId: row.id, reasons, score, signals, change, heldTags: heldTagsFor(row.tags, reasons), now, guard: rowGuard(row),
  });
  const event = heldEventStatement(env, row, change, reasons, score, now);
  return [insert, ...hold, event];
}

/** One row's own atomic attempt, alone in its own batch: the row's insert, its orphan-version
 * cleanup, and (for a held row) its guarded hold and held event, all together or none at all. */
async function attemptInsertRow(
  env: Env, row: PendingInsert, writeCtx: WriteContext, change: ChangeContext, config: Readonly<Config>, now: number,
): Promise<boolean> {
  const written = await env.DB.batch([orphanVersionsDelete(env, [row.id]), ...rowStatements(env, row, writeCtx, change, config, now)]);
  return insertLanded(written[1]);
}

/**
 * A row whose own INSERT did not land in the shared batch, whether the batch itself threw or the
 * row's own `WHERE NOT EXISTS` guard simply matched nothing (director follow-up MAJOR: "retry only
 * the rows that failed, keep their ids"). The retry is idempotent -- same id, same content, same
 * hold plan -- so it is safe to run even when the original failure had nothing to do with this row
 * (noisy neighbors in the shared batch). Only once that retry ALSO does not land -- a genuine,
 * still-live collision -- does this fall back to the pre-existing "mint a fresh id" behaviour
 * (round 2 re-review, id-uniqueness T-0089.1.1: "the row gets a fresh id"), itself one more fully
 * atomic attempt under a brand new id.
 */
async function retryInsertRow(
  env: Env, row: PendingInsert, writeCtx: WriteContext, change: ChangeContext, config: Readonly<Config>, now: number,
  existingIds: Set<string>, results: ImportResultItem[], counters: { imported: number; failed: number; redirected: number; sensitive: number },
): Promise<void> {
  // Not a collision: the team it was going to was deleted (or claimed for deletion) after this import read it.
  // Or its locker was closed, or its rules changed.
  const unavailable = inTeam(row, writeCtx) ? await teamUnavailable(env.DB, row.workspaceId, JSON.parse(row.stoppedModes ?? "[]")) : null;
  if (unavailable) {
    counters.failed++;
    results.push({ id: row.id, status: "failed", reason: unavailable.code ?? "foreign_team", detail: unavailable.message });
    return;
  }
  try {
    if (await attemptInsertRow(env, row, writeCtx, change, config, now)) {
      existingIds.add(row.id);
      counters.imported++;
      if (row.redirected) counters.redirected++;
      if (row.sensitive) counters.sensitive++;
      results.push(importedResult(row));
      return;
    }
  } catch {
    // A thrown error on the same-id retry is treated the same as a silent `changes: 0` below:
    // either way this attempt did not land the row.
  }
  if (await isDuplicateRow(env, row)) {
    existingIds.add(row.id);
    results.push({ id: row.id, status: "skipped", reason: "already_imported" });
    return;
  }
  const fresh: PendingInsert = { ...row, id: crypto.randomUUID(), originalId: row.originalId ?? row.id };
  try {
    if (await attemptInsertRow(env, fresh, writeCtx, change, config, now)) {
      existingIds.add(fresh.id);
      counters.imported++;
      if (row.redirected) counters.redirected++;
      if (row.sensitive) counters.sensitive++;
      results.push(importedResult(fresh));
      return;
    }
    counters.failed++;
    results.push({ id: row.id, status: "failed", reason: "insert_error", detail: "collision persisted under a freshly minted id" });
  } catch (e) {
    counters.failed++;
    results.push({ id: row.id, status: "failed", reason: "insert_error", detail: formatDbError(e) });
  }
}

async function flushInsertBatch(
  env: Env,
  batch: PendingInsert[],
  existingIds: Set<string>,
  results: ImportResultItem[],
  counters: { imported: number; failed: number; redirected: number; sensitive: number },
  writeCtx: WriteContext,
  config: Readonly<Config>,
): Promise<void> {
  if (!batch.length) return;

  const change: ChangeContext = { actorId: writeCtx.actorId, channel: "rest" };
  const now = Date.now();
  const orphanIds = batch.map(row => row.id);
  const perRow = batch.map(row => rowStatements(env, row, writeCtx, change, config, now));
  const stmts = [orphanVersionsDelete(env, orphanIds), ...perRow.flat()];
  const collided: PendingInsert[] = [];
  try {
    const written = await env.DB.batch(stmts);
    // D1 batch() is one transaction (director follow-up MAJOR): every row above landed with its
    // own hold and held event together, or none of its statements landed at all. A row whose own
    // INSERT lost its `WHERE NOT EXISTS` guard to a genuine collision writes nothing here -- not a
    // thrown error, just `changes: 0` on its own INSERT -- and is retried alone below, same as a
    // row from a batch that threw outright.
    let offset = 1;
    for (const [i, row] of batch.entries()) {
      if (insertLanded(written[offset])) {
        existingIds.add(row.id);
        counters.imported++;
        if (row.redirected) counters.redirected++;
        if (row.sensitive) counters.sensitive++;
        results.push(importedResult(row));
      } else {
        collided.push(row);
      }
      offset += perRow[i].length;
    }
  } catch {
    collided.push(...batch);
  }

  for (const row of collided) {
    await retryInsertRow(env, row, writeCtx, change, config, now, existingIds, results, counters);
  }
}

/** Endpoint ids the importer can read, with the workspace and kind of each: an id outside its workspaces reads exactly like a missing one. */
async function loadReadableIds(env: Env, ids: string[], readable: string[]): Promise<Map<string, { workspaceId: string; kind: ReturnType<typeof kindOfRow> }>> {
  const found = new Map<string, { workspaceId: string; kind: ReturnType<typeof kindOfRow> }>();
  const step = D1_MAX_BOUND_PARAMS - 1;
  for (let i = 0; i < ids.length; i += step) {
    const batch = ids.slice(i, i + step);
    const { results } = await env.DB.prepare(
      // scope-checked: workspace_id IN the importer's readable workspaces, bound as one JSON array
      `SELECT id, workspace_id, tags FROM entries WHERE id IN (${batch.map(() => "?").join(", ")}) AND workspace_id IN (SELECT value FROM json_each(?))`,
    ).bind(...batch, JSON.stringify(readable)).all() as { results: { id: string; workspace_id: string; tags: string }[] };
    for (const row of results) found.set(row.id, { workspaceId: row.workspace_id, kind: kindOfRow(row) });
  }
  return found;
}

/** The link lives in the one workspace both its memories are in; the guard re-checks that in the write. */
function bindEdgeInsert(env: Env, edge: PendingEdge) {
  const workspaceId = edge.workspaceId as string;
  const readable = [workspaceId];
  let source = edge.source_id;
  let target = edge.target_id;
  if (isValidEdgeType(edge.type) && isSymmetric(edge.type) && source > target) {
    [source, target] = [target, source];
  }
  const now = Date.now();
  const readableJson = JSON.stringify(readable);
  return env.DB.prepare(
    // scope-exempt: by-id: the guard reads only this edge's endpoints, scoped to the one workspace the link lives in
    `INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE ${edgeEndpointsReadableSql("?", "?", "?")}
     ON CONFLICT(source_id, target_id, type) DO UPDATE SET weight = max(weight, excluded.weight), updated_at = excluded.updated_at`,
  ).bind(
    crypto.randomUUID(), source, target, edge.type, edge.weight, edge.provenance, "{}", edge.created_at, now,
    workspaceId, source, readableJson, target, readableJson,
  );
}

async function flushEdgeBatch(
  env: Env,
  batch: PendingEdge[],
  existingEdgeKeys: Set<string>,
  results: ImportResultItem[],
  counters: { imported: number; failed: number; skipped: number },
): Promise<void> {
  if (!batch.length) return;

  const stmts = batch.map(row => bindEdgeInsert(env, row));
  try {
    const written = await env.DB.batch(stmts);
    for (const [i, row] of batch.entries()) {
      const key = normalizedEdgeKey(row.source_id, row.target_id, row.type);
      existingEdgeKeys.add(key);
      // The guard refused it (an endpoint left the importer's reach since the pre-read): a plain skip.
      if ((written[i]?.meta?.changes ?? 1) === 0) { counters.skipped++; continue; }
      counters.imported++;
      results.push({
        source_id: row.source_id,
        target_id: row.target_id,
        type: row.type,
        status: "imported",
      });
    }
  } catch {
    for (const row of batch) {
      try {
        const res = await bindEdgeInsert(env, row).run();
        const key = normalizedEdgeKey(row.source_id, row.target_id, row.type);
        existingEdgeKeys.add(key);
        if ((res?.meta?.changes ?? 1) === 0) { counters.skipped++; continue; }
        counters.imported++;
        results.push({
          source_id: row.source_id,
          target_id: row.target_id,
          type: row.type,
          status: "imported",
        });
      } catch (e) {
        counters.failed++;
        results.push({
          source_id: row.source_id,
          target_id: row.target_id,
          type: row.type,
          status: "failed",
          reason: "create_failed",
          detail: formatDbError(e),
        });
      }
    }
  }
}

const PROJECT_INSERT_SQL =
  `INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE NOT ${lockerClosedSql("?2")} ON CONFLICT(workspace_id, id) DO NOTHING`;

const projectKey = (workspaceId: string, id: string) => `${workspaceId}\0${id}`;

/** Which of these (workspace, id) pairs exist: one lookup limited to the workspaces this page writes to, matched on the pair here. */
async function loadExistingProjectKeys(env: Env, workspaceIds: string[], ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  // The workspace list takes one of the bound parameters, as one JSON array.
  const chunk = D1_MAX_BOUND_PARAMS - 1;
  for (let i = 0; i < ids.length; i += chunk) {
    const batch = ids.slice(i, i + chunk);
    const { results } = await env.DB.prepare(
      `SELECT workspace_id, id FROM projects WHERE workspace_id IN (SELECT value FROM json_each(?)) AND id IN (${batch.map(() => "?").join(", ")})`,
    ).bind(JSON.stringify(workspaceIds), ...batch).all() as { results: { workspace_id: string; id: string }[] };
    for (const row of results) found.add(projectKey(row.workspace_id, row.id));
  }
  return found;
}

function bindProjectInsert(env: Env, p: ImportedProject, workspaceId: string) {
  return env.DB.prepare(PROJECT_INSERT_SQL).bind(
    p.id, workspaceId, p.name, p.description, JSON.stringify(p.aliases), p.status, p.created_at, p.updatedAt,
  );
}

/** Inserts that wrote nothing: either the project is there by now (a skip), or its locker was closed meanwhile (a failure, also when it is open again). */
async function settleRefusedProjects(
  env: Env,
  refused: { project: ImportedProject; workspaceId: string }[],
  results: ImportResultItem[],
  counts: { skipped: number; failed: number },
): Promise<void> {
  if (!refused.length) return;
  const workspaceIds = [...new Set(refused.map(p => p.workspaceId))];
  const there = await loadExistingProjectKeys(env, workspaceIds, refused.map(p => p.project.id));
  const why = new Map<string, Awaited<ReturnType<typeof teamUnavailable>>>();
  for (const ws of workspaceIds) why.set(ws, await teamUnavailable(env.DB, ws));
  for (const { project, workspaceId } of refused) {
    if (there.has(projectKey(workspaceId, project.id))) { counts.skipped++; continue; }
    const unavailable = why.get(workspaceId);
    counts.failed++;
    results.push({
      project_id: project.id, status: "failed", reason: unavailable?.code ?? "insert_error",
      detail: unavailable?.message ?? "The project was not saved. Restore the file again.",
    });
  }
}

/**
 * One page of projects, each into the workspace placeOf gives it. An existing (workspace, id) keeps
 * its row, as an existing entry id does. Nothing is queried for an empty page.
 */
async function importProjectsPage(
  env: Env,
  page: ExportProject[],
  placeOf: (exported: unknown) => string,
  results: ImportResultItem[],
  config: Readonly<Config>,
  hideExisting = false,
): Promise<{ imported: number; skipped: number; failed: number; skippedCredential: number; skippedSensitive: number; savedSensitive: number }> {
  const counts = { imported: 0, skipped: 0, failed: 0, skippedCredential: 0, skippedSensitive: 0, savedSensitive: 0 };
  if (!page.length) return counts;

  const parsed = page.map(raw => ({ parsed: parseImportedProject(raw), workspaceId: placeOf((raw as { workspace_id?: unknown } | null)?.workspace_id) }));
  const existing = await loadExistingProjectKeys(env, [...new Set(parsed.map(p => p.workspaceId))], parsed.flatMap(p => (p.parsed.ok ? [p.parsed.project.id] : [])));

  const pending: { project: ImportedProject; workspaceId: string; sensitive: boolean }[] = [];
  for (const { parsed: p, workspaceId } of parsed) {
    let sensitive: "off" | "warn" | "block" = "off";
    if (!p.ok) {
      counts.failed++;
      results.push({ project_id: p.id, status: "failed", reason: "invalid_project", detail: p.detail });
    } else if (!hideExisting && existing.has(projectKey(workspaceId, p.project.id))) {
      counts.skipped++;
    } else if (findSecret(config, p.project.name, p.project.description, p.project.aliases)) {
      counts.skipped++;
      counts.skippedCredential++;
      results.push({ project_id: p.project.id, status: "skipped", reason: "credential" });
    } else if ((sensitive = await sensitiveMode(env, workspaceId, findSensitive(p.project.id, p.project.name, p.project.description, p.project.aliases))) === "block") {
      counts.skipped++;
      counts.skippedSensitive++;
      results.push({ project_id: findSensitive(p.project.id) ? "" : p.project.id, status: "skipped", reason: "sensitive" });
    } else if (existing.has(projectKey(workspaceId, p.project.id))) {
      counts.skipped++; // Only with hideExisting: the credential is told first, whether the project is there or not.
    } else {
      // Queued ids count as seen, so a duplicate later in the page is a skip.
      existing.add(projectKey(workspaceId, p.project.id));
      pending.push({ project: p.project, workspaceId, sensitive: sensitive === "warn" });
    }
  }

  for (let i = 0; i < pending.length; i += IMPORT_D1_BATCH_SIZE) {
    const chunk = pending.slice(i, i + IMPORT_D1_BATCH_SIZE);
    const refused: typeof pending = [];
    const settle = (p: (typeof pending)[number], res: Parameters<typeof insertLanded>[0]) => {
      if (!insertLanded(res)) { refused.push(p); return; }
      counts.imported++;
      if (p.sensitive) counts.savedSensitive++;
      if (!hideExisting) results.push({ project_id: p.project.id, status: "imported" });
    };
    try {
      const written = await env.DB.batch(chunk.map(p => bindProjectInsert(env, p.project, p.workspaceId)));
      chunk.forEach((p, n) => settle(p, written[n]));
    } catch {
      for (const p of chunk) {
        try {
          settle(p, await bindProjectInsert(env, p.project, p.workspaceId).run());
        } catch (e) {
          counts.failed++;
          results.push({ project_id: p.project.id, status: "failed", reason: "insert_error", detail: formatDbError(e) });
        }
      }
    }
    await settleRefusedProjects(env, refused, results, counts);
  }
  return counts;
}

/**
 * One page of a restore. `offset`/`edgeOffset` are positions in the payload arrays (entries in
 * oldest-first order, see oldestFirst),
 * and a call examines exactly one page: entries[offset .. offset+limit), then — only
 * once the entries array is exhausted — edges[edgeOffset .. edgeOffset+limit).
 *
 * Positional paging is what keeps the cost flat against this codebase's
 * self-imposed D1 budget (~50 calls per invocation; the platform's real
 * ceiling is 1,000). Each page resolves only its own ids: one chunked existence lookup plus
 * one insert batch, so a default page costs 2-3 round trips whether the file holds
 * 40 entries or 50,000, and page 500 costs the same as page 1. The alternative —
 * scanning from the top and skipping — re-resolves every already-imported id on
 * every call, which is how a 5,000-entry restore spends its whole daily budget
 * before finishing.
 *
 * Re-running a page is safe: existing ids and edge keys are skipped, and the
 * ON CONFLICT upsert makes a re-inserted edge a weight merge rather than an error.
 * Projects page the same way once entries are done, and an existing project is kept.
 */
/**
 * Entries in insertion order for a restore: oldest created_at first, ties in file order, a missing
 * created_at last (it is stamped with now) and an unusable one last too (parseEntryRow will fail it anyway). rowids then follow time on a restored brain,
 * which the keyword AND tier's newest-first index scan relies on, whatever order the file is in
 * (exports before that order was fixed are newest first). Pages are positions in this order, so a
 * client must resend the same file for every page, which every client already does.
 */
function oldestFirst(entries: ExportEntry[]): ExportEntry[] {
  // Mirrors parseCreatedAt: null and undefined are stamped with the current time (newest), and anything
  // else that is not a finite number is rejected, so its position is moot; all of them sort last.
  const at = (entry: ExportEntry) => {
    const value = (entry as { created_at?: unknown } | null)?.created_at;
    return typeof value === "number" && Number.isFinite(value) ? value : Infinity;
  };
  return entries.map((entry, order) => ({ entry, order, at: at(entry) }))
    .sort((a, b) => a.at - b.at || a.order - b.order)
    .map(({ entry }) => entry);
}

export async function importExportPayload(
  env: Env,
  body: ExportPayload,
  opts: ImportOptions = {},
): Promise<ImportSummary> {
  const limit = opts.limit ?? IMPORT_DEFAULT_LIMIT;
  const entries = oldestFirst(body.entries);
  const edges = body.edges ?? [];
  const offset = Math.min(Math.max(opts.offset ?? 0, 0), entries.length);
  const edgeOffset = Math.min(Math.max(opts.edgeOffset ?? 0, 0), edges.length);
  const projects = body.projects ?? [];
  const projectOffset = Math.min(Math.max(opts.projectOffset ?? 0, 0), projects.length);
  const skills = body.skills ?? [];
  const skillOffset = Math.min(Math.max(opts.skillOffset ?? 0, 0), skills.length);
  const writeCtx = opts.writeCtx ?? OWNER_WRITE_CONTEXT;
  // Import edges are automatic (round 5): both endpoints in ONE workspace, where the edge is stamped.
  // Anything else is skipped like a missing endpoint. Without a team restore that workspace is the
  // importer's personal one, where every imported entry lands.
  const readable = opts.readable ?? [writeCtx.workspaceId];
  const restoring = opts.resolveWorkspace !== undefined;
  const placeOf = (exported: unknown): string =>
    opts.resolveWorkspace?.(typeof exported === "string" ? exported : undefined) ?? writeCtx.workspaceId;
  // Teams the file names: a row from one of them that ends up personal is counted.
  const fileTeams = new Set((body.teams ?? []).flatMap(t => (t && typeof t.id === "string" ? [t.id] : [])));
  let redirected_to_personal = 0;

  const results: ImportResultItem[] = [];
  let imported = 0;
  let skipped = 0;
  let skipped_too_large = 0;
  let skipped_credential = 0;
  let skipped_sensitive = 0;
  let failed = 0;
  let edges_imported = 0;
  let edges_skipped = 0;
  let edges_failed = 0;

  // ---- entries page ------------------------------------------------------------
  const page = entries.slice(offset, offset + limit);
  const next_offset = offset + page.length;

  // Codex review, T-0102 B1: an import is scored on the rest channel like any other REST write,
  // so genuinely suspicious imported content is held rather than landing straight into recall.
  // Resolved once, even for an empty page -- cheap, and cached the same as every other config read.
  const config: Readonly<Config> = await resolveConfig(env);

  // Parse the whole page before touching D1, so the existence lookup can be one
  // chunked query over exactly the ids that might insert.
  const parsedPage: ({ row: PendingInsert } | { failure: ImportEntryResult })[] = [];
  for (const entry of page) {
    const parsed = parseEntryRow(entry, placeOf);
    // One rule for every caller-chosen id (T-0089.1.1): over MAX_ENTRY_ID_BYTES it would leave no room
    // for the per-upload vector suffix under Vectorize's 64-byte limit, so the row takes a minted id.
    if ("row" in parsed) {
      const bounded = await boundedEntryId(parsed.row.id);
      if (bounded !== parsed.row.id) parsed.row = { ...parsed.row, originalId: parsed.row.id, id: bounded };
      parsed.row = { ...parsed.row, holdPlan: importHoldPlan(parsed.row, config) };
    }
    parsedPage.push(parsed);
  }

  // Codex review, T-0102 B3, then director follow-up MAJOR (round 2 re-review): a reused id used
  // to mint a fresh one instead, which drops edges (endpoints are matched by id) and makes a
  // repeated import of the same file re-insert everything under new ids on every run. Reversed:
  // the id is always kept, and no entry_events row is ever deleted -- a purged row's audit trail
  // is permanent, and reusing its freed id no longer inherits it, because readEntryTimeline (and
  // every other caller of it) now filters events to the live row's own created_at forward. Edges
  // and repeated imports work the same way 3.7 always did.
  const pageIds = [...new Set(parsedPage.flatMap(p => ("row" in p ? [p.row.id] : [])))];
  const { live: existingIds, trashed: trashedIds } = await loadExistingIds(env, pageIds);

  let skipped_in_trash = 0;

  const pendingBatch: PendingInsert[] = [];
  const batchCounters = { imported: 0, failed: 0, redirected: 0, sensitive: 0 };
  const standingWorkspaces = new Set<string>();
  for (const p of parsedPage) {
    if ("failure" in p) {
      // "skipped" (currently only the too_large case) is not a validation failure: the record
      // is well-formed, it is simply over Rahil's 128 KB cap, and the whole import must not
      // fail because of it — see the copy deck's own distinct import summary line for it.
      if (p.failure.status === "skipped") {
        skipped++;
        skipped_too_large++;
      } else {
        failed++;
      }
      results.push(p.failure);
      continue;
    }
    if (trashedIds.has(p.row.id)) {
      skipped++;
      // Only trash in the workspaces this import can read is named (restore it instead); any other
      // workspace's trash row is a plain skip, the same as a live id elsewhere, so the reply never says where an id lives.
      if (readable.includes(trashedIds.get(p.row.id) ?? "")) {
        skipped_in_trash++;
        results.push({ id: p.row.id, status: "skipped", reason: "in_trash" });
      }
      continue;
    }
    if (existingIds.has(p.row.id)) {
      skipped++;
      continue;
    }
    // A row that holds a key is skipped, not stored; the rest of the page goes on. Before the id is queued for a write.
    if (findSecret(config, p.row.id, p.row.content, p.row.tags, p.row.source)) {
      skipped++;
      skipped_credential++;
      // The id is left out of the reply when it is what holds the key.
      results.push({ id: findSecret(config, p.row.id) ? "" : p.row.id, status: "skipped", reason: "credential" });
      continue;
    }
    // Nobody is there to ask: in mode warn the row is saved and counted.
    const sensitive = await sensitiveMode(env, p.row.workspaceId, findSensitive(p.row.id, p.row.content, p.row.tags, p.row.source));
    if (sensitive === "block") {
      skipped++;
      skipped_sensitive++;
      results.push({ id: findSensitive(p.row.id) ? "" : p.row.id, status: "skipped", reason: "sensitive" });
      continue;
    }
    p.row.sensitive = sensitive === "warn";
    // Marking the id as seen at queue time makes a duplicate later in the same page
    // a skip; letting it into the batch would be a PRIMARY KEY conflict that fails
    // the whole batch into the per-row fallback.
    existingIds.add(p.row.id);
    if (inTeam(p.row, writeCtx)) p.row.stoppedModes = JSON.stringify(opts.stoppedModes?.(p.row.workspaceId) ?? []);
    pendingBatch.push(p.row);
    if (p.row.tags.includes("standing:active")) standingWorkspaces.add(p.row.workspaceId);
    p.row.redirected = restoring && p.row.workspaceId === writeCtx.workspaceId && fileTeams.has(p.row.fromWorkspace ?? "");

    if (pendingBatch.length >= IMPORT_D1_BATCH_SIZE) {
      await flushInsertBatch(env, pendingBatch.splice(0), existingIds, results, batchCounters, writeCtx, config);
    }
  }
  if (pendingBatch.length) {
    await flushInsertBatch(env, pendingBatch.splice(0), existingIds, results, batchCounters, writeCtx, config);
  }
  imported += batchCounters.imported;
  redirected_to_personal += batchCounters.redirected;
  failed += batchCounters.failed;
  if (opts.ctx && standingWorkspaces.size) standingTouched(env, opts.ctx, await resolveConfig(env), [...standingWorkspaces]);

  const remaining_entries = entries.length - next_offset;

  // ---- edges page --------------------------------------------------------------
  // Deferred until the entries array is exhausted, so every endpoint an edge can
  // name either predates this import or was written by an earlier page.
  let next_edge_offset = edgeOffset;
  let next_project_offset = projectOffset;
  let projectCounts = { imported: 0, skipped: 0, failed: 0, skippedCredential: 0, skippedSensitive: 0, savedSensitive: 0 };
  const skillPage = remaining_entries === 0 ? skills.slice(skillOffset, skillOffset + Math.min(limit, IMPORT_SKILLS_PAGE)) : [];
  if (remaining_entries === 0) {
    const edgePage = edges.slice(edgeOffset, edgeOffset + limit);
    next_edge_offset = edgeOffset + edgePage.length;

    type ParsedEdge = { edge: PendingEdge } | { failure: ImportEdgeResult };
    const parsedEdges: ParsedEdge[] = [];
    for (const edge of edgePage) {
      const parsed = parseEdgeRow(edge);
      // An endpoint over MAX_ENTRY_ID_BYTES was imported under its minted id: follow it there.
      if ("edge" in parsed) {
        const [source_id, target_id] = await Promise.all([boundedEntryId(parsed.edge.source_id), boundedEntryId(parsed.edge.target_id)]);
        parsed.edge = { ...parsed.edge, source_id, target_id };
      }
      parsedEdges.push(parsed);
    }

    // Endpoints the importer can READ, in one chunked scoped query. existingIds is not enough: it
    // also holds ids that exist in other workspaces (the entries page skips those), and an edge to
    // one would put a private id in this importer's export.
    const endpoints = [
      ...new Set(parsedEdges.flatMap(p => ("edge" in p ? [p.edge.source_id, p.edge.target_id] : []))),
    ];
    const readableIds = await loadReadableIds(env, endpoints, readable);
    const existingEdgeKeys = await loadExistingEdgeKeys(env, endpoints);

    const pendingEdgeBatch: PendingEdge[] = [];
    const edgeBatchCounters = { imported: 0, failed: 0, skipped: 0 };
    for (const p of parsedEdges) {
      if ("failure" in p) {
        edges_failed++;
        results.push(p.failure);
        continue;
      }
      const { source_id, target_id, type } = p.edge;
      // Missing or not readable: the same plain skip, so the reply never says an id exists elsewhere.
      // Both ends must really be in one workspace (a link across two would show one's id in the other).
      const source = readableIds.get(source_id);
      const target = readableIds.get(target_id);
      // In a team the notes can be other people's: only a link that POST /link would accept there.
      if (!source || !target || source.workspaceId !== target.workspaceId
        || (source.workspaceId !== writeCtx.workspaceId && isValidEdgeType(type) && !kindsAllowEdge(type, source.kind, target.kind))) {
        edges_skipped++;
        continue;
      }
      const edgeKey = normalizedEdgeKey(source_id, target_id, type);
      if (existingEdgeKeys.has(edgeKey)) {
        edges_skipped++;
        continue;
      }
      existingEdgeKeys.add(edgeKey);
      pendingEdgeBatch.push({ ...p.edge, workspaceId: source.workspaceId });

      if (pendingEdgeBatch.length >= IMPORT_D1_BATCH_SIZE) {
        await flushEdgeBatch(env, pendingEdgeBatch.splice(0), existingEdgeKeys, results, edgeBatchCounters);
      }
    }
    if (pendingEdgeBatch.length) {
      await flushEdgeBatch(env, pendingEdgeBatch.splice(0), existingEdgeKeys, results, edgeBatchCounters);
    }
    edges_imported += edgeBatchCounters.imported;
    edges_failed += edgeBatchCounters.failed;
    edges_skipped += edgeBatchCounters.skipped;

    // Projects ride the same call as the edges page, on their own cursor, so a client
    // that only knows entries and edges still restores the first page of them.
    const projectPage = projects.slice(projectOffset, projectOffset + limit);
    next_project_offset = projectOffset + projectPage.length;
    projectCounts = await importProjectsPage(env, projectPage, placeOf, results, config, opts.hideExistingProjects);
  }
  const { redirected, ...skillCounts } = await importSkillsPage(
    env, opts.skillsFor, skillPage, placeOf, (exported) => typeof exported === "string" && fileTeams.has(exported), config, results,
  );
  redirected_to_personal += redirected;

  return {
    ok: true,
    imported,
    skipped,
    skipped_in_trash,
    skipped_too_large,
    skipped_credential,
    skipped_sensitive,
    saved_sensitive: batchCounters.sensitive,
    failed,
    edges_imported,
    edges_skipped,
    edges_failed,
    ...(opts.hideExistingProjects
      ? { projects_saved_or_present: projectCounts.imported + projectCounts.skipped - projectCounts.skippedCredential - projectCounts.skippedSensitive }
      : { projects_imported: projectCounts.imported, projects_skipped: projectCounts.skipped }),
    projects_failed: projectCounts.failed,
    projects_skipped_credential: projectCounts.skippedCredential,
    projects_skipped_sensitive: projectCounts.skippedSensitive,
    projects_saved_sensitive: projectCounts.savedSensitive,
    ...skillCounts,
    redirected_to_personal,
    remaining_entries,
    remaining_edges: edges.length - next_edge_offset,
    remaining_projects: projects.length - next_project_offset,
    remaining_skills: skills.length - skillOffset - skillPage.length,
    next_offset,
    next_edge_offset,
    next_project_offset,
    next_skill_offset: skillOffset + skillPage.length,
    results,
    vectorize_hint: "POST /vectorize-pending until remaining is 0",
  };
}

/** Parse one entry row into an insertable record, or the failure to report. */
function parseEntryRow(entry: ExportEntry, placeOf: (exported: unknown) => string): { row: PendingInsert } | { failure: ImportEntryResult } {
  if (!isImportRecordObject(entry)) {
    return { failure: { id: "", status: "failed", reason: "invalid_entry" } };
  }
  const idParsed = parseRequiredString(entry.id, "missing_id", "invalid_id");
  if (!idParsed.ok) {
    const id = typeof entry.id === "string" ? entry.id : String(entry.id ?? "");
    return { failure: { id, status: "failed", reason: idParsed.reason } };
  }
  const id = idParsed.value;

  const contentParsed = parseRequiredString(entry.content, "missing_content", "invalid_content");
  if (!contentParsed.ok) return { failure: { id, status: "failed", reason: contentParsed.reason } };
  // Rahil's decision (18-copy-deck.md 6.8): 128 KB per note is the cap on a NEW capture. A 3.7
  // export can carry a note that was already over it (Codex review, T-0102 B2: skipping it here
  // silently lost real data on an upgrade). Import keeps the row instead, forced held too_long by
  // applyImportHold below -- the same state a too-long note reaches on a fresh 4.0 write, never
  // scanned or embedded until the owner reads it and releases it.

  // Read before parseTags strips it along with every other reserved tag: a real hold
  // (quarantine:<recognized reason>) on the exported row must survive the import, not silently
  // become an ordinary, indexable row (Codex review, T-0102 B1, then director follow-up: honored
  // unconditionally, matching isHeld/heldReason's own simplified rule -- a recognized reason is
  // never coincidental, whatever its other tags, status:draft included or not).
  const rawTags = Array.isArray(entry.tags) ? normalizeTagList(entry.tags) : [];
  const originalHoldReason = heldReason(rawTags);
  const tagsParsed = parseTags(entry.tags);
  if (!tagsParsed.ok) return { failure: { id, status: "failed", reason: tagsParsed.reason } };

  let source = "import";
  if (entry.source !== undefined && entry.source !== null) {
    if (typeof entry.source !== "string") {
      return { failure: { id, status: "failed", reason: "invalid_source" } };
    }
    source = entry.source.trim() || "import";
  }

  const createdAtParsed = parseCreatedAt(entry.created_at);
  if (!createdAtParsed.ok) return { failure: { id, status: "failed", reason: createdAtParsed.reason } };
  // Never a date to come, as for updated_at below: such a note would outlast the time its locker keeps notes.
  const created_at = Math.min(createdAtParsed.value, Date.now());

  // Absent in exports taken before /export carried the field; created_at is what the
  // column would have coalesced to anyway. A restore must not launder a bad value into
  // a "recently touched" ranking signal, so a malformed one fails the row instead.
  const rawUpdatedAt = entry.updated_at ?? created_at;
  if (typeof rawUpdatedAt !== "number" || !Number.isFinite(rawUpdatedAt)) {
    return { failure: { id, status: "failed", reason: "invalid_updated_at" } };
  }
  // Cap at now (R4-U1/U2/U3): every writer clamps updated_at to MAX(now, prev + 1) to keep it
  // strictly increasing, but that clamp is a no-op once prev is already >= now (a future date or
  // a huge exported value) — the next edit's own clamp can never move it, the digest guard then
  // treats every later edit as unseen, and entry_versions.created_at/valid_from (themselves
  // clamped against this column) inherit the poisoned value forever. An uncapped import launders
  // exactly the bad value the check above already refuses to accept unbounded.
  const updatedAt = Math.min(rawUpdatedAt, Date.now());
  const rawTextChangedAt = entry.text_changed_at ?? null;
  if (rawTextChangedAt !== null && (typeof rawTextChangedAt !== "number" || !Number.isFinite(rawTextChangedAt))) {
    return { failure: { id, status: "failed", reason: "invalid_text_changed_at" } };
  }

  const recallCountParsed = parseOptionalNumber(entry.recall_count, "invalid_recall_count");
  if (!recallCountParsed.ok) return { failure: { id, status: "failed", reason: recallCountParsed.reason } };
  const importanceParsed = parseOptionalNumber(entry.importance_score, "invalid_importance_score");
  if (!importanceParsed.ok) return { failure: { id, status: "failed", reason: importanceParsed.reason } };
  const winsParsed = parseOptionalNumber(entry.contradiction_wins, "invalid_contradiction_wins");
  if (!winsParsed.ok) return { failure: { id, status: "failed", reason: winsParsed.reason } };
  const lossesParsed = parseOptionalNumber(entry.contradiction_losses, "invalid_contradiction_losses");
  if (!lossesParsed.ok) return { failure: { id, status: "failed", reason: lossesParsed.reason } };

  return {
    row: {
      id,
      workspaceId: placeOf(entry.workspace_id),
      fromWorkspace: typeof entry.workspace_id === "string" ? entry.workspace_id : undefined,
      content: contentParsed.value,
      tags: tagsParsed.tags,
      source,
      created_at,
      updatedAt,
      textChangedAt: rawTextChangedAt === null ? null : Math.min(rawTextChangedAt, Date.now()),
      recall_count: recallCountParsed.value,
      importance_score: importanceParsed.value,
      contradiction_wins: winsParsed.value,
      contradiction_losses: lossesParsed.value,
      originalHoldReason,
      ...importedWindow(entry.valid_from, entry.valid_until, created_at),
    },
  };
}

/** What a held imported row needs to write a real hold (holdStatements): the reasons, and the
 * score/signals a fresh scoreWrite computed regardless of which reason ultimately wins. */
interface ImportHoldPlan { reasons: HoldReason[]; score: number; signals: SignalHit[] }

/**
 * Codex review, T-0102 B1: an imported row is scored on the rest channel like any other REST
 * write (import previously reached storeEntry/scoreWrite never at all), and a real hold the
 * export's own tags carried (originalHoldReason, read before parseTags stripped it, honored
 * unconditionally -- director follow-up) survives the import rather than silently becoming an
 * ordinary, indexable row. Scoring wins the reason when both apply -- it is the richer,
 * freshly-computed signal; the export's own reason is the fallback when scoring alone would not
 * have held this content today.
 *
 * Director follow-up MAJOR: a held import used to be nothing more than these tags stamped
 * straight into the INSERT -- no hold version, no held event, so Release (which resolves through
 * a version chain) and the Held feed (which reads from entry_events) never worked on it. The plan
 * this returns is null for an ordinary row and the reasons/score/signals a held one needs; the
 * caller runs holdStatements for it once the INSERT's own RETURNING id is known (see
 * flushInsertBatch), the same real hold path captureEntry and mirror.ts use.
 */
function importHoldPlan(row: PendingInsert, config: Readonly<Config>): ImportHoldPlan | null {
  const score = scoreWrite(
    { content: row.content, tags: row.tags, source: row.source, channel: "rest", kind: "create" },
    config,
  );
  const decision = holdDecision(score);
  // Over the 128 KB cap is too_long regardless of what the scorer itself concluded (it would
  // already agree in practice -- the cap is well past the scorer's own 32 KB scan budget, so
  // this content is always `partial` -- but explicit here rather than relying on that overlap).
  const reasons: HoldReason[] | null = isOverContentLimit(row.content)
    ? ["too_long"]
    : decision.hold ? decision.reasons : row.originalHoldReason ? [row.originalHoldReason] : null;
  return reasons ? { reasons, score: score.score, signals: score.signals } : null;
}

/**
 * The validity window an exported row carried (T-0089.2.1). An import only inserts, so it never
 * supersedes anything; a malformed or inverted window is dropped (NULL, "since created_at, still
 * true") rather than failing the memory, since the writers' invariant is until >= effective start.
 * So is a date in the future: validity dates are for what has already happened (P5), and an export
 * only ever holds dates at or before the moment it was taken.
 */
function importedWindow(from: unknown, until: unknown, createdAt: number, now = Date.now()): { valid_from: number | null; valid_until: number | null } {
  const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= now ? v : v === undefined || v === null ? null : NaN;
  const f = num(from);
  const u = num(until);
  if (Number.isNaN(f) || Number.isNaN(u)) return { valid_from: null, valid_until: null };
  if (u !== null && u < (f ?? createdAt)) return { valid_from: null, valid_until: null };
  return { valid_from: f, valid_until: u };
}

/** Parse one edge row into an insertable record, or the failure to report. */
function parseEdgeRow(edge: ExportEdge): { edge: PendingEdge } | { failure: ImportEdgeResult } {
  if (!isImportRecordObject(edge)) {
    return { failure: { source_id: "", target_id: "", type: "", status: "failed", reason: "invalid_edge" } };
  }
  const sourceParsed = parseRequiredString(edge.source_id, "missing_endpoint", "invalid_endpoint");
  const targetParsed = parseRequiredString(edge.target_id, "missing_endpoint", "invalid_endpoint");
  const type = typeof edge.type === "string" ? edge.type.trim() || "relates_to" : "relates_to";

  if (!sourceParsed.ok || !targetParsed.ok) {
    const reason = !sourceParsed.ok ? sourceParsed.reason : !targetParsed.ok ? targetParsed.reason : "missing_endpoint";
    return {
      failure: {
        source_id: typeof edge.source_id === "string" ? edge.source_id : String(edge.source_id ?? ""),
        target_id: typeof edge.target_id === "string" ? edge.target_id : String(edge.target_id ?? ""),
        type,
        status: "failed",
        reason,
      },
    };
  }
  const source_id = sourceParsed.value;
  const target_id = targetParsed.value;

  if (!isValidEdgeType(type)) {
    return { failure: { source_id, target_id, type, status: "failed", reason: "invalid_type" } };
  }
  // The capture path never creates these (graph/edges.ts returns null), so one in a
  // payload is hand-edited data the graph should not inherit.
  if (source_id === target_id) {
    return { failure: { source_id, target_id, type, status: "failed", reason: "self_edge" } };
  }
  const weightParsed = parseEdgeWeight(edge.weight);
  if (!weightParsed.ok) {
    return { failure: { source_id, target_id, type, status: "failed", reason: weightParsed.reason } };
  }
  const provenance =
    edge.provenance && typeof edge.provenance === "string" && isValidProvenance(edge.provenance)
      ? edge.provenance
      : "explicit";

  return {
    edge: {
      source_id,
      target_id,
      type,
      weight: weightParsed.value,
      provenance,
      created_at: typeof edge.created_at === "number" ? edge.created_at : Date.now(),
    },
  };
}
