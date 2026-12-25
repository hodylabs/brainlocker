/**
 * The guard the schema-parity tests structurally cannot be.
 *
 * test/unit/db-init.test.ts and test/integration/graph-read-budget.test.ts both
 * compare `db/schema.sql` against `src/db/init.ts`. Those two agreeing says
 * nothing about the database an upgraded brain is actually running: schema.sql
 * only ever runs against a fresh install (`npm run db:migrate`), and init.ts's
 * `CREATE TABLE IF NOT EXISTS` is a no-op the moment the table exists. A column
 * added to a table that already shipped therefore reaches every NEW brain and no
 * EXISTING one, and both declarations agree the whole time. That is how
 * admin_events lost target_user_id and workspace_id on a live brain while every
 * parity test stayed green.
 *
 * So this asks the only question that distinguishes the two: take a database
 * carrying an EARLIER version of a table, run the real initialisation against
 * it, and require that every column db/schema.sql declares today is there
 * afterwards — and that a write binding all of them lands.
 *
 * The legacy shapes below are frozen historical DDL, deliberately not derived
 * from schema.sql. Deriving them would make this test vacuous: a newly added
 * column would appear in the "old" table too and there would be nothing to
 * migrate. Frozen, a column added to schema.sql without a matching entry in
 * init.ts's ALTER maps fails here on the next run, which is the whole point.
 * Adding a TABLE fails the coverage test until its shape is recorded here.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

/**
 * Every table shape a brain could have been created with before the columns it
 * carries today existed, keyed by table.
 *
 * Where a table has never gained a column its entry is simply today's shape —
 * which is not filler: it is what makes the FIRST column added to that table
 * fail here rather than silently only reaching new brains.
 */
const LEGACY_SHAPES: Record<string, string> = {
  // v1. Everything after vector_ids arrived by ALTER.
  entries: `CREATE TABLE entries (id TEXT PRIMARY KEY, content TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'api', created_at INTEGER NOT NULL, vector_ids TEXT NOT NULL DEFAULT '[]')`,
  // Issue #16, before v3 denormalised the workspace onto each edge.
  edges: `CREATE TABLE edges (id TEXT PRIMARY KEY, source_id TEXT NOT NULL, target_id TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'relates_to', weight REAL NOT NULL DEFAULT 0.5, provenance TEXT NOT NULL DEFAULT 'inferred', metadata TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(source_id, target_id, type))`,
  // Never widened since it shipped.
  insight_candidates: `CREATE TABLE insight_candidates (id TEXT PRIMARY KEY, a_id TEXT NOT NULL, b_id TEXT NOT NULL, similarity REAL NOT NULL, gap_ms INTEGER NOT NULL, score REAL NOT NULL, signal TEXT NOT NULL DEFAULT 'vector', status TEXT NOT NULL DEFAULT 'pending', created_at INTEGER NOT NULL, UNIQUE(a_id, b_id))`,
  workspaces: `CREATE TABLE workspaces (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'personal', name TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL)`,
  // Added with Prompt Capsule caching and never widened since.
  prompt_capsule_revisions: `CREATE TABLE prompt_capsule_revisions (workspace_id TEXT PRIMARY KEY, revision TEXT NOT NULL)`,
  // v3 as first provisioned: default_share, removed_at and last_used_at all
  // arrived afterwards, against team brains that already had members in them.
  users: `CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', email TEXT, role TEXT NOT NULL DEFAULT 'member', token_hash TEXT NOT NULL, suspended INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  memberships: `CREATE TABLE memberships (user_id TEXT NOT NULL, workspace_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at INTEGER NOT NULL, PRIMARY KEY (user_id, workspace_id))`,
  entry_events: `CREATE TABLE entry_events (id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, actor_id TEXT NOT NULL DEFAULT '', event TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`,
  // The regression this file exists for: shipped with five columns, gained
  // target_user_id and workspace_id a release later.
  admin_events: `CREATE TABLE admin_events (id TEXT PRIMARY KEY, actor_id TEXT NOT NULL DEFAULT '', event TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL)`,
  maintenance_cursor: `CREATE TABLE maintenance_cursor (id INTEGER PRIMARY KEY CHECK (id = 1), workspace_id TEXT NOT NULL DEFAULT '', advanced_at INTEGER NOT NULL DEFAULT 0)`,
  // Dashboard sessions. Never widened since it shipped.
  sessions: `CREATE TABLE sessions (id_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, method TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  // OIDC sign-in. Never widened since they shipped.
  passkeys: `CREATE TABLE passkeys (id TEXT PRIMARY KEY, credential_id TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL, rp_id TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT NOT NULL DEFAULT '[]', name TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)`,
  user_identities: `CREATE TABLE user_identities (issuer TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, PRIMARY KEY(issuer, subject))`,
  sign_in_invites: `CREATE TABLE sign_in_invites (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`,
  sign_in_attempts: `CREATE TABLE sign_in_attempts (state_hash TEXT PRIMARY KEY, payload TEXT NOT NULL, expires_at INTEGER NOT NULL)`,
  // Daily AI use. Never widened since it shipped.
  ai_usage: `CREATE TABLE ai_usage (day TEXT NOT NULL, job TEXT NOT NULL, units REAL NOT NULL, PRIMARY KEY(day, job))`,
  // Projects registry. Never widened since it shipped.
  projects: `CREATE TABLE projects (id TEXT NOT NULL, workspace_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', aliases TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER, PRIMARY KEY (workspace_id, id))`,
  // Skills, as made before AI apps could save them: skill_versions had no client.
  skills: `CREATE TABLE skills (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER, decision TEXT NOT NULL DEFAULT '', UNIQUE (workspace_id, name))`,
  skill_versions: `CREATE TABLE skill_versions (skill_id TEXT NOT NULL, number INTEGER NOT NULL, description TEXT NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL, state TEXT NOT NULL, base_version INTEGER NOT NULL DEFAULT 0, author_id TEXT NOT NULL, created_at INTEGER NOT NULL, decided_by TEXT, decided_at INTEGER, reason TEXT, PRIMARY KEY (skill_id, number))`,
  skills_off: `CREATE TABLE skills_off (user_id TEXT NOT NULL, skill_id TEXT NOT NULL, PRIMARY KEY (user_id, skill_id))`,
  // Two notes that may disagree. Never widened since it shipped.
  note_clashes: `CREATE TABLE note_clashes (id INTEGER PRIMARY KEY, older_id TEXT NOT NULL, newer_id TEXT NOT NULL, queued_at INTEGER NOT NULL, checked_at INTEGER NOT NULL DEFAULT 0, verdict TEXT NOT NULL DEFAULT '', unreadable INTEGER NOT NULL DEFAULT 0, UNIQUE(older_id, newer_id))`,
  // Activity log delivery and the log of who read what. Never widened since they shipped.
  log_streams: `CREATE TABLE log_streams (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', host TEXT NOT NULL, target_sealed TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, admin_cursor INTEGER NOT NULL DEFAULT 0, note_cursor INTEGER NOT NULL DEFAULT 0, access_cursor INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, last_ok_at INTEGER, failing_since INTEGER, last_error TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  access_events: `CREATE TABLE access_events (id INTEGER PRIMARY KEY AUTOINCREMENT, created_at INTEGER NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, channel TEXT NOT NULL, client TEXT NOT NULL DEFAULT '', workspace_ids TEXT NOT NULL DEFAULT '[]', entry_ids TEXT NOT NULL DEFAULT '[]', words TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL DEFAULT 0)`,
  // Legal holds. Never widened since they shipped.
  holds: `CREATE TABLE holds (id TEXT PRIMARY KEY, name TEXT NOT NULL, reason TEXT NOT NULL, scope TEXT NOT NULL, target_id TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, started_by TEXT NOT NULL, ended_at INTEGER, ended_by TEXT)`,
  // Which AI app each person used. Never widened since it shipped.
  app_use: `CREATE TABLE app_use (user_id TEXT NOT NULL, app TEXT NOT NULL, last_used_at INTEGER NOT NULL, PRIMARY KEY (user_id, app))`,
  // The scheduled backup. Never widened since it shipped.
  backup_storage: `CREATE TABLE backup_storage (id TEXT PRIMARY KEY, host TEXT NOT NULL, region TEXT NOT NULL, bucket TEXT NOT NULL, folder TEXT NOT NULL DEFAULT '', keys_sealed TEXT NOT NULL, team_ids TEXT NOT NULL DEFAULT '[]', my_locker INTEGER NOT NULL DEFAULT 0, every TEXT NOT NULL DEFAULT 'day', set_by TEXT NOT NULL, saved_at INTEGER NOT NULL, next_at INTEGER NOT NULL, lease_until INTEGER, run_id TEXT NOT NULL DEFAULT '', run_started_at INTEGER, phase TEXT NOT NULL DEFAULT '', place INTEGER NOT NULL DEFAULT 0, parts TEXT NOT NULL DEFAULT '[]', progress_at INTEGER NOT NULL DEFAULT 0, room INTEGER NOT NULL, grow INTEGER NOT NULL DEFAULT 1, deaths INTEGER NOT NULL DEFAULT 0, last_backup TEXT NOT NULL DEFAULT '', problem TEXT NOT NULL DEFAULT '', problem_at INTEGER, missed INTEGER NOT NULL DEFAULT 0, told INTEGER NOT NULL DEFAULT 0)`,
  // Family Controls. Never widened since it shipped.
  family_members: `CREATE TABLE family_members (user_id TEXT PRIMARY KEY, kind TEXT NOT NULL, marked_by TEXT NOT NULL, marked_at INTEGER NOT NULL, decision TEXT NOT NULL DEFAULT '', by_invite INTEGER NOT NULL DEFAULT 0, confirmed_at INTEGER, open_to_parents INTEGER NOT NULL DEFAULT 0)`,
  // Counts for warnings about odd activity. Never widened since it shipped.
  warning_signs: `CREATE TABLE warning_signs (kind TEXT NOT NULL, person_id TEXT NOT NULL, hour INTEGER NOT NULL, at INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (kind, person_id, hour))`,
  // Web Push subscriptions. Never widened since it shipped.
  push_subscriptions: `CREATE TABLE push_subscriptions (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT '', endpoint_hash TEXT NOT NULL, subscription_json TEXT NOT NULL, content_free INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_ok_at INTEGER, fail_count INTEGER NOT NULL DEFAULT 0, UNIQUE(endpoint_hash))`,
  // Sampled recall log (T-0089.5.2). Never widened since it shipped.
  recall_log: `CREATE TABLE recall_log (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, created_at INTEGER NOT NULL, channel TEXT NOT NULL, query TEXT NOT NULL, params TEXT NOT NULL, returned_ids TEXT NOT NULL, followed_ids TEXT NOT NULL DEFAULT '[]')`,
  // Content history (4.0). Gained prior_length_utf16 a release later (T-0089.1.1, ADV-10).
  entry_versions: `CREATE TABLE entry_versions (id INTEGER PRIMARY KEY, entry_id TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT '', seq INTEGER NOT NULL, content TEXT, prior_length INTEGER, tags TEXT NOT NULL, state TEXT NOT NULL DEFAULT '{}', actor_id TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}', valid_from INTEGER, created_at INTEGER NOT NULL, CHECK ((content IS NULL) <> (prior_length IS NULL)))`,
  // Whose password each AUTH_TOKEN was. Never widened since it shipped.
  owner_secrets: `CREATE TABLE owner_secrets (hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // Settings saved from the dashboard. Never widened since it shipped.
  app_secrets: `CREATE TABLE app_secrets (name TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, iv TEXT NOT NULL, key_id TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  // Which settings key is current. Never widened since it shipped.
  app_settings_key: `CREATE TABLE app_settings_key (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL)`,
  // Token sign-in's switch, and the setup codes already used. New with the switch.
  sign_in_state: `CREATE TABLE sign_in_state (name TEXT PRIMARY KEY, value TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  setup_codes_used: `CREATE TABLE setup_codes_used (hash TEXT PRIMARY KEY, used_at INTEGER NOT NULL, user_id TEXT NOT NULL)`,
  // Account sync. Never widened since they shipped.
  scim_token: `CREATE TABLE scim_token (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER)`,
  scim_users: `CREATE TABLE scim_users (user_id TEXT PRIMARY KEY, user_name TEXT NOT NULL, external_id TEXT, profile TEXT NOT NULL DEFAULT '{}', suspended_by_sync INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, synced_at INTEGER NOT NULL)`,
  // Directory groups. Never widened since they shipped.
  scim_groups: `CREATE TABLE scim_groups (id TEXT PRIMARY KEY, external_id TEXT, name TEXT NOT NULL, workspace_id TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT 'member', synced_at INTEGER NOT NULL)`,
  scim_group_members: `CREATE TABLE scim_group_members (group_id TEXT NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY (group_id, user_id))`,
  // Merging lockers. Never widened since they shipped.
  locker_moves: `CREATE TABLE locker_moves (id TEXT PRIMARY KEY, from_id TEXT NOT NULL, to_id TEXT NOT NULL, from_name TEXT NOT NULL, to_name TEXT NOT NULL, moved_by TEXT NOT NULL, moved_at INTEGER NOT NULL, until INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'moving', detail TEXT NOT NULL DEFAULT '{}', leaver TEXT NOT NULL DEFAULT '')`,
  locker_move_twins: `CREATE TABLE locker_move_twins (move_id TEXT NOT NULL, entry_id TEXT NOT NULL, kept_id TEXT NOT NULL, PRIMARY KEY (move_id, entry_id))`,
  // Export-only tokens for the git backup, before script keys shared the table.
  export_tokens: `CREATE TABLE export_tokens (id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, team_ids TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER)`,
  // Notices waiting to be sent. Never widened since it shipped.
  notification_outbox: `CREATE TABLE notification_outbox (id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, channel TEXT NOT NULL, target TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, lease_until INTEGER, last_error TEXT, created_at INTEGER NOT NULL)`,
  // A team's webhooks, as made before they had a name.
  team_webhooks: `CREATE TABLE team_webhooks (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, format TEXT NOT NULL, url_sealed TEXT NOT NULL, url_hint TEXT NOT NULL, signing_key_sealed TEXT NOT NULL, created_by TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // Requests waiting for an approver. Never widened since it shipped.
  share_requests: `CREATE TABLE share_requests (id TEXT PRIMARY KEY, kind TEXT NOT NULL, entry_id TEXT NOT NULL, team_id TEXT NOT NULL, requester_id TEXT NOT NULL, content TEXT NOT NULL, tag_changes TEXT, base_hash TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', decided_by TEXT, decision_id TEXT, reason TEXT, created_at INTEGER NOT NULL, decided_at INTEGER, CHECK (status = 'pending' OR (tag_changes IS NULL AND base_hash = '' AND (content = '' OR (kind = 'edit' AND (status = 'rejected' OR (status = 'withdrawn' AND decided_by IS NULL)))))))`,
  // Soft delete (4.0). Never widened since it shipped.
  entries_trash: `CREATE TABLE entries_trash (id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL DEFAULT '', actor_id TEXT NOT NULL DEFAULT '', content TEXT NOT NULL, row_json TEXT NOT NULL, edges_json TEXT NOT NULL DEFAULT '[]', vector_ids TEXT NOT NULL DEFAULT '[]', deleted_at INTEGER NOT NULL, deleted_by TEXT NOT NULL DEFAULT '', channel TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT 'forget')`,
};

/** `-- …` line comments, without mistaking a "--" inside a string literal for one. */
function stripSqlComments(sql: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inString) {
      out += ch;
      if (ch === "'") inString = false;
      continue;
    }
    if (ch === "'") { inString = true; out += ch; continue; }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

/** Table-level constraints, which sit in the column list but are not columns. */
const CONSTRAINT_KEYWORDS = new Set(["primary", "unique", "check", "foreign", "constraint"]);

/** Column name -> declared type, per table, as db/schema.sql declares them today. */
function declaredTables(sql: string): Record<string, Record<string, string>> {
  const tables: Record<string, Record<string, string>> = {};
  for (const match of stripSqlComments(sql).matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*?)\n\s*\);/g)) {
    const [, table, body] = match;
    const columns: Record<string, string> = {};
    let depth = 0;
    let current = "";
    const parts: string[] = [];
    for (const ch of body) {
      if (ch === "(") depth++;
      if (ch === ")") depth--;
      if (ch === "," && depth === 0) { parts.push(current); current = ""; continue; }
      current += ch;
    }
    parts.push(current);
    for (const part of parts) {
      const [name, type] = part.trim().split(/\s+/);
      // `UNIQUE(a, b)` has no space before its paren, so split on it too — the
      // first token of a table constraint has to be recognised as a keyword
      // rather than taken for a column called `UNIQUE(a,`.
      if (!name || CONSTRAINT_KEYWORDS.has(name.split("(")[0].toLowerCase())) continue;
      columns[name] = (type ?? "TEXT").toUpperCase();
    }
    tables[table] = columns;
  }
  return tables;
}

const DECLARED = declaredTables(readFileSync(resolve(import.meta.dirname, "../../db/schema.sql"), "utf8"));

/** A value SQLite will accept for a column of this declared type. */
const sampleFor = (type: string, index: number): string | number =>
  type.startsWith("INT") ? index : type.startsWith("REAL") ? 0.5 : `v${index}`;
/**
 * entry_versions carries two CHECKs: (content IS NULL) <> (prior_length IS NULL), so a full copy
 * leaves prior_length NULL; and prior_length_utf16 IS NULL OR prior_length IS NOT NULL, so it must
 * stay NULL right alongside it.
 */
const sampleForColumn = (table: string, column: string, type: string, index: number): string | number | null =>
  table === "entry_versions" && (column === "prior_length" || column === "prior_length_utf16") ? null
    // Its CHECK allows text only while a request is pending.
    : table === "share_requests" && column === "status" ? "pending" : sampleFor(type, index);

describe("an existing database gains every column db/schema.sql declares", () => {
  let d1: SqliteD1;
  const envFor = (sqlite: SqliteD1) => makeTestEnv(undefined, { DB: sqlite.db as unknown as D1Database });

  beforeEach(resetDatabaseInit);
  afterEach(() => { d1?.close(); });

  it("has a recorded earlier shape for every table schema.sql declares", () => {
    // A new table with no entry here would otherwise be exempt from the whole
    // guard the moment it gains its first column.
    expect(Object.keys(LEGACY_SHAPES).sort()).toEqual(Object.keys(DECLARED).sort());
  });

  for (const [table, legacyDdl] of Object.entries(LEGACY_SHAPES)) {
    it(`migrates a pre-existing ${table} to today's columns without losing its rows`, async () => {
      const declared = DECLARED[table];
      // Guards the fixture itself: a legacy shape naming a column the table no
      // longer declares means one was renamed or dropped, and this test would
      // otherwise be asserting against a table nothing in production has.
      const legacyColumns = Object.keys(declaredTables(`${legacyDdl.replace(/\)$/, "\n);")}`)[table]);
      expect(declared).toBeDefined();
      expect(legacyColumns.filter(c => !(c in declared))).toEqual([]);

      d1 = makeSqliteD1({ schema: false });
      await d1.db.exec(legacyDdl);
      // One row written by the release that shipped this shape. It must survive,
      // and it must be readable through the columns the table gains.
      const legacyValues = legacyColumns.map((c, i) => sampleForColumn(table, c, declared[c], i + 1));
      await d1.db
        .prepare(`INSERT INTO ${table} (${legacyColumns.join(", ")}) VALUES (${legacyColumns.map(() => "?").join(", ")})`)
        .bind(...legacyValues)
        .run();

      await initializeDatabase(envFor(d1));

      const after = ((await d1.db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all())
        .results as { name: string }[]).map(c => c.name);
      const missing = Object.keys(declared).filter(c => !after.includes(c));
      // The message names the fix: an ALTER map entry in src/db/init.ts, not a
      // wider CREATE, which an existing table never reaches.
      expect(missing, `${table} is missing ${missing.join(", ")} after init — db/schema.sql declares ${
        Object.keys(declared).length} columns but src/db/init.ts has no ALTER TABLE ${table} ADD COLUMN for these, so only fresh brains get them`).toEqual([]);

      const row = await d1.db.prepare(`SELECT ${legacyColumns.join(", ")} FROM ${table}`).first() as Record<string, unknown>;
      const expected = Object.fromEntries(legacyColumns.map((c, i) => [c, legacyValues[i]]));
      if (table === "prompt_capsule_revisions") {
        // 欠落したトリガーの復旧時には、古いキャッシュを失効させる。
        // ワークスペースの行を保持し、リビジョンだけを再生成する。
        expect(row.revision).toMatch(/^[0-9a-f]{32}$/);
        expect(row.revision).not.toBe(expected.revision);
        expect(row).toEqual({ ...expected, revision: row.revision });
      } else {
        // その他の既存データは書き換えずに保持する。
        expect(row).toEqual(expected);
      }

      // Existence of the columns is the mechanism; a write that binds all of
      // them is the behaviour every caller depends on. OR REPLACE only so the
      // fixture row's key constraints do not decide the outcome.
      const columns = Object.keys(declared);
      await expect(
        d1.db
          .prepare(`INSERT OR REPLACE INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
          .bind(...columns.map((c, i) => (table === "maintenance_cursor" && c === "id" ? 1 : sampleForColumn(table, c, declared[c], i + 100))))
          .run(),
      ).resolves.toMatchObject({ success: true });
    });
  }
});
