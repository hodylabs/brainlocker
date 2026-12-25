-- Run with: wrangler d1 execute brainlocker-db --file=schema.sql

CREATE TABLE IF NOT EXISTS entries (
  id               TEXT PRIMARY KEY,
  content          TEXT NOT NULL,
  tags             TEXT NOT NULL DEFAULT '[]',   -- JSON array
  source           TEXT NOT NULL DEFAULT 'api',  -- 'phone', 'browser', 'voice', 'claude', 'api'
  created_at       INTEGER NOT NULL,             -- Unix ms timestamp
  vector_ids       TEXT NOT NULL DEFAULT '[]',   -- JSON array of Vectorize vector IDs
  recall_count         INTEGER DEFAULT 0,
  importance_score     INTEGER DEFAULT 0,
  contradiction_wins   INTEGER DEFAULT 0,
  contradiction_losses INTEGER DEFAULT 0,
  workspace_id     TEXT NOT NULL DEFAULT '',     -- owning workspace ('' = legacy owner-private rows pending backfill)
  actor_id         TEXT NOT NULL DEFAULT ''      -- user who wrote it ('' = the owner, pre-team writes)
  -- Runtime ALTER columns (see src/db/init.ts): updated_at, staleness_checked_at, when_at, when_kind, when_source, when_label, valid_from, valid_until
  -- valid_from:  when the fact became true (ms). NULL means "since created_at".
  -- valid_until: when it stopped being true (ms). NULL means "still true".
);

CREATE INDEX IF NOT EXISTS idx_entries_created_at ON entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_entries_source ON entries(source);
-- Every scoped read filters on the workspace first, then orders by recency. This
-- index is what keeps that shape a range search rather than a sort.
CREATE INDEX IF NOT EXISTS idx_entries_workspace_created
  ON entries(workspace_id, created_at DESC);

-- Relationship graph (issue #16). One additive table — old code ignores it and
-- rollback is a no-op. Designed to never need an ALTER: type/provenance are free
-- TEXT validated in app code (not SQL CHECK), and metadata is a JSON escape-hatch
-- for any future per-edge attribute (the edges analogue of entries.tags).
CREATE TABLE IF NOT EXISTS edges (
  id          TEXT PRIMARY KEY,
  source_id   TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  type        TEXT NOT NULL DEFAULT 'relates_to',  -- relates_to | supersedes | caused_by | decided | about_person | part_of_project | follows
  weight      REAL NOT NULL DEFAULT 0.5,           -- 0..1 strength/confidence
  provenance  TEXT NOT NULL DEFAULT 'inferred',    -- explicit | inferred | system
  metadata    TEXT NOT NULL DEFAULT '{}',          -- JSON escape-hatch for future per-edge fields
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',           -- denormalized from the source entry so graph walks scope without a join
  UNIQUE(source_id, target_id, type)
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
-- The graph view reads the strongest edges (ORDER BY weight DESC LIMIT n). Without an
-- ordered path to weight, SQLite scans every edge into a temp b-tree before the LIMIT
-- applies — measured rows_read is 2 x the edge count whether or not a LIMIT is present,
-- which at 500k edges is 1M rows read per request against D1's 5M/day free cap. Costs one
-- extra index write per edge (5 -> 6 rows written per insert), which the far larger read
-- saving pays for many times over. Must stay in step with src/db/init.ts, which creates
-- the same index at runtime for brains that were migrated before it existed.
CREATE INDEX IF NOT EXISTS idx_edges_weight ON edges(weight DESC);

-- Candidate pairs for the weekly insight pass. Must stay in step with
-- src/db/init.ts, which creates the same objects at runtime for brains that
-- were migrated before this existed.
CREATE TABLE IF NOT EXISTS insight_candidates (
  id          TEXT PRIMARY KEY,
  a_id        TEXT NOT NULL,
  b_id        TEXT NOT NULL,                       -- normalised so a_id < b_id
  similarity  REAL NOT NULL,                       -- cosine at accrual time
  gap_ms      INTEGER NOT NULL,                    -- |created_at difference|
  score       REAL NOT NULL,                       -- see src/insight/score.ts
  signal      TEXT NOT NULL DEFAULT 'vector',      -- vector | supersedes
  status      TEXT NOT NULL DEFAULT 'pending',     -- pending | used | rejected
  created_at  INTEGER NOT NULL,
  UNIQUE(a_id, b_id)
);

CREATE INDEX IF NOT EXISTS idx_insight_candidates_queue
  ON insight_candidates(status, score DESC);

-- Team edition tenancy (v3). Additive like edges/insight_candidates: a single-user
-- brain never reads these tables and rollback is a no-op.
--
-- The bootstrap seeds one company workspace, one owner user, one personal workspace
-- per user, and membership rows for both. Legacy entries keep workspace_id '' until
-- the one-time backfill assigns them to the owner's personal workspace.
CREATE TABLE IF NOT EXISTS workspaces (
  id          TEXT PRIMARY KEY,
  kind        TEXT NOT NULL DEFAULT 'personal',  -- personal | company (validated in app code)
  name        TEXT NOT NULL DEFAULT '',
  created_at  INTEGER NOT NULL,
  share_mode  TEXT NOT NULL DEFAULT 'open'       -- company teams: open | restricted | approval (src/lib/team-policy.ts)
);

-- Authoritative version for each workspace's Prompt Capsule. The full Capsule
-- body is cached in eventually-consistent KV, but this revision is read from D1
-- before every lookup so an old KV payload can never cross an edit, delete,
-- workspace move, or id change. Rows are created lazily by the entry triggers
-- below or by the first Capsule read of an otherwise untouched workspace.
CREATE TABLE IF NOT EXISTS prompt_capsule_revisions (
  workspace_id TEXT PRIMARY KEY,
  revision     TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS prompt_capsule_entry_insert
AFTER INSERT ON entries
WHEN instr(lower(NEW.tags), '"capsule:') > 0
  OR instr(lower(NEW.tags), '"capsule-slot:') > 0
BEGIN
  INSERT INTO prompt_capsule_revisions (workspace_id, revision)
  VALUES (NEW.workspace_id, lower(hex(randomblob(16))))
  ON CONFLICT(workspace_id) DO UPDATE SET revision = lower(hex(randomblob(16)));
END;

CREATE TRIGGER IF NOT EXISTS prompt_capsule_entry_update
AFTER UPDATE OF id, content, tags, workspace_id ON entries
WHEN instr(lower(OLD.tags), '"capsule:') > 0
  OR instr(lower(OLD.tags), '"capsule-slot:') > 0
  OR instr(lower(NEW.tags), '"capsule:') > 0
  OR instr(lower(NEW.tags), '"capsule-slot:') > 0
BEGIN
  INSERT INTO prompt_capsule_revisions (workspace_id, revision)
  VALUES (OLD.workspace_id, lower(hex(randomblob(16))))
  ON CONFLICT(workspace_id) DO UPDATE SET revision = lower(hex(randomblob(16)));

  INSERT INTO prompt_capsule_revisions (workspace_id, revision)
  SELECT NEW.workspace_id, lower(hex(randomblob(16))) WHERE NEW.workspace_id <> OLD.workspace_id
  ON CONFLICT(workspace_id) DO UPDATE SET revision = lower(hex(randomblob(16)));
END;

CREATE TRIGGER IF NOT EXISTS prompt_capsule_entry_delete
AFTER DELETE ON entries
WHEN instr(lower(OLD.tags), '"capsule:') > 0
  OR instr(lower(OLD.tags), '"capsule-slot:') > 0
BEGIN
  INSERT INTO prompt_capsule_revisions (workspace_id, revision)
  VALUES (OLD.workspace_id, lower(hex(randomblob(16))))
  ON CONFLICT(workspace_id) DO UPDATE SET revision = lower(hex(randomblob(16)));
END;

CREATE TRIGGER IF NOT EXISTS prompt_capsule_workspace_delete
AFTER DELETE ON workspaces
BEGIN
  DELETE FROM prompt_capsule_revisions WHERE workspace_id = OLD.id;
END;

-- The bootstrap looks up the company workspace by kind on every identity path.
CREATE INDEX IF NOT EXISTS idx_workspaces_kind ON workspaces(kind);

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL DEFAULT '',
  email         TEXT,
  role          TEXT NOT NULL DEFAULT 'member',    -- admin | member (validated in app code)
  token_hash    TEXT NOT NULL,                     -- SHA-256 hex of the bearer token (the token itself is never stored)
  suspended     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  default_share TEXT NOT NULL DEFAULT '',          -- capture-visibility override ('' = inherit org TEAM_DEFAULT_WORKSPACE)
  removed_at    INTEGER,                            -- soft offboarding, NULL/0 = active member
  last_used_at  INTEGER,                            -- last successful identity resolution (throttled; NULL = never seen since the column shipped)
  default_team  TEXT NOT NULL DEFAULT '',           -- the company team this person's shared memories go to ('' = none chosen)
  email_notices INTEGER NOT NULL DEFAULT 1          -- 0 when this person has turned email notices off
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_token_hash ON users(token_hash);

-- Email uniqueness among members. createMember's check-then-INSERT guard left a
-- two-writer race (both SELECTs miss, both INSERTs land); this index is the real
-- constraint and the app code maps the loser to the same 409 the winner's guard
-- produced. SQLite counts NULLs as distinct, so members without an email are
-- unaffected. Fresh installs only: an EXISTING brain gets the same index from
-- src/db/init.ts, which resolves any duplicates it finds before building.
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS memberships (
  user_id      TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  role         TEXT NOT NULL DEFAULT 'member',   -- on a company team: member | contributor | approver | owner
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, workspace_id)
);

-- listTeamWorkspaces (GET /team/roster) joins memberships on workspace_id; the
-- composite PK above only serves user_id-first lookups. Same trade as
-- idx_workspaces_kind: a tiny table, a cheap index, and the join stays a seek.
CREATE INDEX IF NOT EXISTS idx_memberships_workspace ON memberships(workspace_id);

-- Dashboard sessions (OIDC sign-in). Only the hash of the cookie is stored.
-- expires_at 0 means ended early; the nightly run removes expired rows.
CREATE TABLE IF NOT EXISTS sessions (
  id_hash    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  method     TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Which person a provider's sign-in is. Matched on issuer and subject only, never email.
CREATE TABLE IF NOT EXISTS user_identities (
  issuer     TEXT NOT NULL,
  subject    TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  label      TEXT NOT NULL DEFAULT '',   -- the provider's email or name when linked; for people to read, never to match
  created_at INTEGER NOT NULL,
  PRIMARY KEY(issuer, subject)
);

-- One-time invites to link a sign-in. Only the hash of the link's secret is stored.
CREATE TABLE IF NOT EXISTS sign_in_invites (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

-- Two short-lived kinds of row, at most 10 minutes each: a returned sign-in that has been used
-- (keyed by its state, so it works once), and one waiting on the confirm page (keyed by the
-- form's secret and the browser's cookie together). Starting a sign-in stores nothing.
CREATE TABLE IF NOT EXISTS sign_in_attempts (
  state_hash TEXT PRIMARY KEY,
  payload    TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- One link per person, and the lookup behind every /mcp call from a tool approved through it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_identities_user ON user_identities(user_id);

-- The nightly cleanup finds expired rows by these.
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_sign_in_invites_expires ON sign_in_invites(expires_at);
CREATE INDEX IF NOT EXISTS idx_sign_in_attempts_expires ON sign_in_attempts(expires_at);

-- Immutable audit trail. Application code only ever INSERTs here — no UPDATE or
-- DELETE exists anywhere in src/, by design. Tamper evidence is absence of a way
-- to rewrite it, not cryptography.
CREATE TABLE IF NOT EXISTS entry_events (
  id         TEXT PRIMARY KEY,
  entry_id   TEXT NOT NULL,
  actor_id   TEXT NOT NULL DEFAULT '',
  event      TEXT NOT NULL,                      -- created | updated | appended | deleted | status_changed | shared | unshared | insight_confirmed | insight_dismissed
  payload    TEXT NOT NULL DEFAULT '{}',         -- JSON escape hatch for per-event detail
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_entry_events_entry ON entry_events(entry_id, created_at DESC);
-- The per-entry index above needs an entry_id to seek on. GET /team/activity has
-- none: it orders the whole trail by time. Without this the feed scans
-- entry_events and sorts all of it to return one page.
CREATE INDEX IF NOT EXISTS idx_entry_events_created ON entry_events(created_at DESC);
-- brief/changes.ts's raw event scan reserves index-backed branches for actor_id = reader and
-- event = 'held' so a teammate's own burst cannot crowd either out of the raw scan's cap.
CREATE INDEX IF NOT EXISTS idx_entry_events_actor ON entry_events(actor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_entry_events_held ON entry_events(created_at DESC) WHERE event = 'held';
-- The event readers' life-end subquery (quadratic in edits per memory without this index). No
-- json_extract in the WHERE -- must never throw on a non-JSON payload; readers check trash=0 on top.
CREATE INDEX IF NOT EXISTS idx_entry_events_life_end ON entry_events(entry_id) WHERE event IN ('purged', 'deleted');

-- Immutable administration audit trail. Same contract as entry_events:
-- application code only ever INSERTs here. Consumed by Phase 4.2.
CREATE TABLE IF NOT EXISTS admin_events (
  id             TEXT PRIMARY KEY,
  actor_id       TEXT NOT NULL DEFAULT '',
  target_user_id TEXT NOT NULL DEFAULT '',
  workspace_id   TEXT NOT NULL DEFAULT '',
  event          TEXT NOT NULL,
  payload        TEXT NOT NULL DEFAULT '{}',
  created_at     INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_events_created ON admin_events(created_at DESC);

-- Export-only tokens (git backup): a bearer that reads GET /export for the named teams and
-- nothing else. Only the SHA-256 of the token is stored. team_ids is JSON text; every use
-- re-checks that the creator is still an active admin on every listed team.
CREATE TABLE IF NOT EXISTS export_tokens (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  team_ids     TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);

-- Every AUTH_TOKEN this brain has had, as a SHA-256, and whose password it was. The newest is the only
-- one that works, and only for that person: it must not open the account of whoever is owner next.
CREATE TABLE IF NOT EXISTS owner_secrets (
  hash       TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

-- Notices waiting to be sent by browser push, webhook or email, and for one hour after
-- sending the record that limits how often a team is alerted. A 'fanout' row is a notice
-- not yet split into one row per delivery. payload never holds memory text, and target
-- holds IDs only, never an address.
CREATE TABLE IF NOT EXISTS notification_outbox (
  id          TEXT PRIMARY KEY,
  dedupe_key  TEXT NOT NULL UNIQUE,
  channel     TEXT NOT NULL,                     -- fanout | push | webhook | email
  target      TEXT NOT NULL,
  payload     TEXT NOT NULL,
  status      TEXT NOT NULL,                     -- pending | sent | failed | dropped
  attempts    INTEGER NOT NULL DEFAULT 0,
  next_at     INTEGER NOT NULL,
  lease_until INTEGER,
  last_error  TEXT,
  created_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_due ON notification_outbox(status, next_at);

-- A team's webhooks. The address and the signing key are sealed with the NOTIFY_KEY secret
-- and bound to this row's id (src/notify/secret-box.ts). url_hint is the host name only.
CREATE TABLE IF NOT EXISTS team_webhooks (
  id                 TEXT PRIMARY KEY,
  team_id            TEXT NOT NULL,
  format             TEXT NOT NULL,              -- teams | google_chat | discord | generic
  name               TEXT NOT NULL DEFAULT '',
  url_sealed         TEXT NOT NULL,
  url_hint           TEXT NOT NULL,
  signing_key_sealed TEXT NOT NULL,
  created_by         TEXT NOT NULL,
  created_at         INTEGER NOT NULL
);

-- A team's webhook addresses go with the team, whatever deletes it.
CREATE TRIGGER IF NOT EXISTS team_webhooks_workspace_delete
AFTER DELETE ON workspaces
BEGIN
  DELETE FROM team_webhooks WHERE team_id = OLD.id;
END;

-- Requests to share a memory with, or edit one in, a team that reviews what it is given
-- (src/approvals/requests.ts). `content` is the text to review: a copy of someone's personal text,
-- so it is gone the moment the request is no longer pending. Except for an edit that was rejected or
-- overtaken by a new text: nothing else holds what the author proposed, so it stays, for them only, while the memory
-- is in that team and they are on it, until they dismiss it or 30 days pass. The CHECK holds every writer to that.
CREATE TABLE IF NOT EXISTS share_requests (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,                    -- share | edit
  entry_id     TEXT NOT NULL,
  team_id      TEXT NOT NULL,
  requester_id TEXT NOT NULL,
  content      TEXT NOT NULL,
  tag_changes  TEXT,                             -- an edit's {"add": [], "remove": []}
  base_hash    TEXT NOT NULL,                    -- SHA-256 of the memory's text when it was asked; empty once decided
  status       TEXT NOT NULL DEFAULT 'pending',  -- pending | approved | rejected | withdrawn | closed
  decided_by   TEXT,                             -- NULL on a withdrawn one: the memory's text changed
  decision_id  TEXT,                             -- one per attempt, so a batch can tell its own decision from another's
  reason       TEXT,
  created_at   INTEGER NOT NULL,
  decided_at   INTEGER,
  CHECK (status = 'pending' OR (tag_changes IS NULL AND base_hash = '' AND (content = ''
    OR (kind = 'edit' AND (status = 'rejected' OR (status = 'withdrawn' AND decided_by IS NULL))))))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_share_requests_entry ON share_requests(entry_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_share_requests_team ON share_requests(team_id, created_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_share_requests_requester ON share_requests(requester_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_share_requests_kept ON share_requests(entry_id) WHERE status <> 'pending' AND content <> '';

-- What ends a request, whichever of the many writes does it: new text, a move, a delete, the
-- author leaving, suspended or removed. And what ends a kept text. Triggers, so the request and its cause commit together.
CREATE TRIGGER IF NOT EXISTS share_requests_entry_update
AFTER UPDATE OF content, workspace_id ON entries
WHEN OLD.content IS NOT NEW.content OR OLD.workspace_id IS NOT NEW.workspace_id
BEGIN
  UPDATE share_requests SET content = CASE WHEN kind = 'edit' AND OLD.workspace_id IS NEW.workspace_id THEN content ELSE '' END, tag_changes = NULL, base_hash = '', decided_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER),
         status = CASE WHEN OLD.workspace_id IS NOT NEW.workspace_id THEN 'closed' ELSE 'withdrawn' END
   WHERE entry_id = NEW.id AND status = 'pending';
  UPDATE share_requests SET content = '' WHERE entry_id = NEW.id AND status <> 'pending' AND content <> '' AND OLD.workspace_id IS NOT NEW.workspace_id;
END;

CREATE TRIGGER IF NOT EXISTS share_requests_entry_delete
AFTER DELETE ON entries
BEGIN
  UPDATE share_requests SET content = '', tag_changes = NULL, base_hash = '', decided_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), status = 'closed'
   WHERE entry_id = OLD.id AND status = 'pending';
  UPDATE share_requests SET content = '' WHERE entry_id = OLD.id AND status <> 'pending' AND content <> '';
END;

CREATE TRIGGER IF NOT EXISTS share_requests_team_leave
AFTER DELETE ON memberships
BEGIN
  UPDATE share_requests SET content = '', tag_changes = NULL, base_hash = '', decided_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), status = 'closed'
   WHERE requester_id = OLD.user_id AND team_id = OLD.workspace_id AND status = 'pending';
  UPDATE share_requests SET content = '' WHERE requester_id = OLD.user_id AND team_id = OLD.workspace_id AND status <> 'pending' AND content <> '';
END;

CREATE TRIGGER IF NOT EXISTS share_requests_person
AFTER UPDATE OF suspended, removed_at ON users
WHEN NEW.suspended <> 0 OR NEW.removed_at > 0
BEGIN
  UPDATE share_requests SET content = '', tag_changes = NULL, base_hash = '', decided_at = CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER), status = 'closed'
   WHERE requester_id = NEW.id AND status = 'pending';
  UPDATE share_requests SET reason = NULL WHERE NEW.removed_at > 0 AND reason IS NOT NULL AND decided_by = NEW.id;
  DELETE FROM share_requests WHERE NEW.removed_at > 0 AND requester_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS share_requests_workspace_delete
AFTER DELETE ON workspaces
BEGIN
  DELETE FROM share_requests WHERE team_id = OLD.id;
END;

-- Single-row table driving the nightly round-robin over workspaces so free-plan
-- invocations stay inside their subrequest budget. P6 wires the readers.
CREATE TABLE IF NOT EXISTS maintenance_cursor (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  workspace_id TEXT NOT NULL DEFAULT '',
  advanced_at  INTEGER NOT NULL DEFAULT 0
);

INSERT INTO maintenance_cursor (id, workspace_id, advanced_at) VALUES (1, '', 0)
  ON CONFLICT DO NOTHING;

-- Capsule-only index: missing project ids never scan ordinary memories.
CREATE INDEX IF NOT EXISTS idx_entries_capsule ON entries(workspace_id, id)
WHERE instr(lower(tags), '"capsule:') > 0;

-- Projects: a thin registry over the reserved project:<slug> tag. Membership stays
-- tag-shaped on entries; aliases claim existing plain tags, so nothing is backfilled.
-- Must stay in step with src/db/init.ts.
CREATE TABLE IF NOT EXISTS projects (
  id           TEXT NOT NULL,                    -- slug, ^[a-z0-9][a-z0-9_-]{0,63}$
  workspace_id TEXT NOT NULL,
  name         TEXT NOT NULL,                    -- display name, <= 120 chars
  description  TEXT NOT NULL DEFAULT '',         -- <= 1000 chars
  aliases      TEXT NOT NULL DEFAULT '[]',       -- JSON array of plain tags, max 16
  status       TEXT NOT NULL DEFAULT 'active',   -- active | archived (validated in app code)
  created_at   INTEGER NOT NULL,                 -- Unix ms timestamp
  updated_at   INTEGER,                          -- Unix ms, NULL until first edit
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS idx_projects_workspace ON projects(workspace_id, status);

-- Project-only index: membership scans never walk ordinary memories.
CREATE INDEX IF NOT EXISTS idx_entries_project ON entries(workspace_id, id)
WHERE instr(lower(tags), '"project:') > 0;

-- Held-draft index: the nightly digest's "is one still waiting on the person?" check reads only these
-- rows. Must stay in step with src/db/init.ts.
CREATE INDEX IF NOT EXISTS idx_entries_conflict_held ON entries(workspace_id, id)
WHERE instr(lower(tags), '"conflict-held"') > 0;
-- Agent brief queues: each scans only its own rows, not every memory. The WHERE clauses are the
-- instr(...) forms src/brief/compute.ts repeats. Must stay in step with src/db/init.ts.
-- idx_entries_when (when_at) lives only in src/db/init.ts: when_at is a runtime ALTER column.
CREATE INDEX IF NOT EXISTS idx_entries_task ON entries(workspace_id, created_at)
WHERE instr(lower(tags), '"task"') > 0;
CREATE INDEX IF NOT EXISTS idx_entries_insight ON entries(workspace_id, created_at)
WHERE instr(lower(tags), '"auto-insight"') > 0;
CREATE INDEX IF NOT EXISTS idx_entries_stale ON entries(workspace_id, id)
WHERE instr(lower(tags), '"stale:as-of"') > 0;

-- Track 7 (T-0089.7.1, T-0089.7.2): the decision log and standing-memory cache build each
-- scan only their own marker, not every memory. Neither writes a row on upgrade — the two
-- tags are new, so both indexes start empty. Must stay in step with src/db/init.ts.
CREATE INDEX IF NOT EXISTS idx_entries_ledger ON entries(workspace_id, created_at)
WHERE instr(lower(tags), '"ledger:decision"') > 0;
CREATE INDEX IF NOT EXISTS idx_entries_standing ON entries(workspace_id, created_at)
WHERE instr(lower(tags), '"standing:active"') > 0;

-- Web Push subscriptions. One row per subscribed browser/device, scoped to
-- the workspace it was created against. Must stay in step with src/db/init.ts.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL DEFAULT '',
  endpoint_hash     TEXT NOT NULL,               -- SHA-256 hex of the subscription endpoint URL
  subscription_json TEXT NOT NULL,               -- {endpoint, keys:{p256dh, auth}}
  content_free      INTEGER NOT NULL DEFAULT 0,  -- 1: notify with a fixed title, no entry content
  created_at        INTEGER NOT NULL,
  last_ok_at        INTEGER,                     -- Unix ms of the last successful push, NULL until one lands
  fail_count        INTEGER NOT NULL DEFAULT 0,  -- consecutive send failures; deleted at 5
  UNIQUE(endpoint_hash)
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_workspace ON push_subscriptions(workspace_id);

-- Sampled recall log (T-0089.5.2 Part A), feeding the golden eval set T-0043. Additive:
-- old code never reads this table and rollback is a no-op. Opt-in (config RECALL_LOG,
-- off by default everywhere, D5.2) and sampled by src/recall/log.ts's KV day counter, not
-- written on every recall. followed_ids starts empty and is filled by Part B (get, append,
-- update or link on a returned id within 30 minutes) within the same row, never a new one.
-- Must stay in step with src/db/init.ts.
CREATE TABLE IF NOT EXISTS recall_log (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  channel      TEXT NOT NULL,             -- mcp | rest
  query        TEXT NOT NULL,
  params       TEXT NOT NULL,             -- JSON: topK, filters, hops
  returned_ids TEXT NOT NULL,             -- JSON array, in order
  followed_ids TEXT NOT NULL DEFAULT '[]' -- JSON array, filled by Part B within 30 minutes
);

-- The only read path: the latest row for a workspace within the follow window
-- (Part B) and the retention purge (oldest-first). One index serves both.
CREATE INDEX IF NOT EXISTS idx_recall_log_ws ON recall_log(workspace_id, created_at DESC);

-- Content history (4.0, T-0089.1.1). One row per retired state of an entry,
-- written in the same batch as the change. Must stay in step with src/db/init.ts.
CREATE TABLE IF NOT EXISTS entry_versions (
  id           INTEGER PRIMARY KEY,           -- rowid alias: no extra index row per insert
  entry_id     TEXT NOT NULL,
  workspace_id TEXT NOT NULL DEFAULT '',      -- the entry's workspace at change time; decides who may read it
  seq          INTEGER NOT NULL,              -- 1, 2, 3 per entry, newest highest, no gaps above the oldest kept
  content      TEXT,                          -- full prior text, or NULL when prior_length is set
  prior_length INTEGER,                       -- prior text = first N (Unicode) characters of the next newer state
  prior_length_utf16 INTEGER,                 -- same boundary in UTF-16 units, when the writer had it to give (T-0089.1.1, ADV-10);
                                               -- NULL on a full copy, or on a delta an older writer left the JS-side boundary out of
  tags         TEXT NOT NULL,                 -- prior tags (JSON), always full
  state        TEXT NOT NULL DEFAULT '{}',    -- prior non-text state (JSON): when_at, when_kind, when_source, when_label
  actor_id     TEXT NOT NULL DEFAULT '',      -- who made the change that retired this state
  channel      TEXT NOT NULL DEFAULT '',      -- rest | mcp | system:<job>
  reason       TEXT NOT NULL,                 -- update | append | merge | replace | rollup | status | due | mirror | revert
  meta         TEXT NOT NULL DEFAULT '{}',
  valid_from   INTEGER,                       -- when the prior state became current
  created_at   INTEGER NOT NULL,              -- when the prior state was retired
  CHECK ((content IS NULL) <> (prior_length IS NULL)),
  CHECK (prior_length_utf16 IS NULL OR prior_length IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_entry_versions_entry ON entry_versions(entry_id, seq);

-- Soft delete (4.0, T-0089.1.2). A forgotten entry waits here for
-- TRASH_RETENTION_DAYS. Must stay in step with src/db/init.ts.
CREATE TABLE IF NOT EXISTS entries_trash (
  id           TEXT PRIMARY KEY,              -- the original entry id
  workspace_id TEXT NOT NULL DEFAULT '',      -- scopes restore and permanent delete
  actor_id     TEXT NOT NULL DEFAULT '',      -- the entry's author, for the permission check
  content      TEXT NOT NULL,                 -- kept out of row_json so escaping cannot pass the 2 MB row limit
  row_json     TEXT NOT NULL,                 -- every entries column except content and vector_ids
  edges_json   TEXT NOT NULL DEFAULT '[]',    -- edges at either endpoint at deletion time
  vector_ids   TEXT NOT NULL DEFAULT '[]',    -- the live row's own vector ids at deletion time; not
                                               -- rederivable, since a short append's chunk is
                                               -- id-update-<ts>, not a function of content — kept
                                               -- out of row_json on purpose, like content
  deleted_at   INTEGER NOT NULL,
  deleted_by   TEXT NOT NULL DEFAULT '',
  channel      TEXT NOT NULL DEFAULT '',
  reason       TEXT NOT NULL DEFAULT 'forget', -- forget | mirror | disconnect
  nonce        TEXT NOT NULL DEFAULT ''        -- per-row identity (adv-final MAJOR 1): a
                                                -- purge can free `id` and a fresh forget can
                                                -- reuse it, with SQLite reusing its own rowid
                                                -- on top; every trash mutation pins to this,
                                                -- not to id (or rowid) alone. '' means this row
                                                -- predates the column: no mutation may treat an
                                                -- empty nonce as a match, only as "conflict".
);

CREATE INDEX IF NOT EXISTS idx_entries_trash_deleted ON entries_trash(deleted_at);

-- R5 (budget audit, MINOR, 20-free-tier-ledger.md): listTrash's WHERE clause (src/memory/
-- trash-list.ts) scopes by workspace_id and orders by deleted_at DESC. Without this, the only
-- index available (deleted_at above) makes SQLite walk the whole table in deleted_at order,
-- filtering every row for a workspace match — 1,193 rows read for one 50-row page at 2,000 trash
-- rows, 5% visible. This lets it seek directly to the reader's own readable workspaces instead.
CREATE INDEX IF NOT EXISTS idx_entries_trash_workspace_deleted ON entries_trash(workspace_id, deleted_at DESC);

-- Lexical recall index (FTS5, trigram). Plain table, not external-content: entries
-- has a TEXT PK, so triggers mirror entries.rowid into entries_fts.rowid and sync
-- by rowid — an O(1) delete instead of a content-table scan. Must stay in step
-- with src/db/init.ts.
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(id UNINDEXED, content, tokenize='trigram');

-- Indentation below must match src/db/init.ts's ENTRIES_FTS_*_TRIGGER_DDL
-- constants EXACTLY: SQLite stores a CREATE statement's body verbatim in
-- sqlite_master.sql (only "IF NOT EXISTS" is stripped), and the v2.2
-- liveness check (src/recall/fts.ts) compares that stored text against
-- those same constants byte-for-byte. A brain bootstrapped from this file
-- must read as live, not just one bootstrapped by applySchema.
CREATE TRIGGER IF NOT EXISTS entries_fts_insert
    AFTER INSERT ON entries
    BEGIN
      INSERT INTO entries_fts (rowid, id, content) VALUES (NEW.rowid, NEW.id, NEW.content);
    END;

-- The update trigger fires on every UPDATE; its WHEN guard covers exactly the
-- columns FTS mirrors, so recall's recall_count bumps write nothing here.
CREATE TRIGGER IF NOT EXISTS entries_fts_update
    AFTER UPDATE ON entries
    WHEN OLD.rowid IS NOT NEW.rowid OR OLD.id IS NOT NEW.id OR OLD.content IS NOT NEW.content
    BEGIN
      DELETE FROM entries_fts WHERE rowid = OLD.rowid;
      INSERT INTO entries_fts (rowid, id, content) VALUES (NEW.rowid, NEW.id, NEW.content);
    END;

CREATE TRIGGER IF NOT EXISTS entries_fts_delete
    AFTER DELETE ON entries
    BEGIN
      DELETE FROM entries_fts WHERE rowid = OLD.rowid;
    END;

-- Per-trigram document counts over entries_fts (distillation prices its df counts with it).
-- Stores nothing; resolves entries_fts by name at query time. Must stay in step with src/db/init.ts.
-- D1 export does not support virtual tables: drop it before `wrangler d1 export` and recreate it after, as for entries_fts.
CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts_vocab USING fts5vocab(entries_fts, row);

-- Exact per-workspace entry counters (T-0065), replacing distillation's scoped
-- COUNT(*)/cache. Same ownership as entries_fts above: table and its three
-- triggers created together. Must stay in step with src/db/init.ts.
-- A row reaching n = 0 is kept, not deleted: SUM(n) is correct either way.
CREATE TABLE IF NOT EXISTS entry_counts (workspace_id TEXT PRIMARY KEY, n INTEGER NOT NULL);

CREATE TRIGGER IF NOT EXISTS entry_counts_insert
    AFTER INSERT ON entries
    BEGIN
      INSERT INTO entry_counts (workspace_id, n) VALUES (NEW.workspace_id, 1)
      ON CONFLICT(workspace_id) DO UPDATE SET n = n + 1;
    END;

CREATE TRIGGER IF NOT EXISTS entry_counts_update
    AFTER UPDATE OF workspace_id ON entries
    WHEN OLD.workspace_id IS NOT NEW.workspace_id
    BEGIN
      INSERT INTO entry_counts (workspace_id, n) VALUES (OLD.workspace_id, -1)
      ON CONFLICT(workspace_id) DO UPDATE SET n = n - 1;
      INSERT INTO entry_counts (workspace_id, n) VALUES (NEW.workspace_id, 1)
      ON CONFLICT(workspace_id) DO UPDATE SET n = n + 1;
    END;

CREATE TRIGGER IF NOT EXISTS entry_counts_delete
    AFTER DELETE ON entries
    BEGIN
      INSERT INTO entry_counts (workspace_id, n) VALUES (OLD.workspace_id, -1)
      ON CONFLICT(workspace_id) DO UPDATE SET n = n - 1;
    END;
