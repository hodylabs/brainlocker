/**
 * What a parent sees and changes in one person's My Locker. Each read is one batch: a line in the activity log, written only
 * if the parent may look, and the rows, read only if they may (openLockerSql in both). ?1 is the parent and ?2 the person in all of it.
 */
import { updateEntryContent } from "../capture/store";
import { forgetEntry } from "../capture/lifecycle";
import { resolveConfig } from "../config";
import type { Env } from "../env";
import { isManagedMirror, mirrorEditError } from "../integrations/mirror";
import { adminAuditEvent } from "../lib/admin-audit";
import { auditEvent } from "../lib/audit";
import { isOverContentLimit } from "../lib/content-size";
import { organizationSettings } from "../lib/organization-settings";
import { TeamAdminError } from "../lib/team-admin";
import { restoreEntry, type TrashedEntryRow } from "../memory/trash";
import { disconnectApp, listConnectedApps } from "../oauth/connected-apps";
import { activityCountsSql, openLockerSql } from "./sql";

/** `ctx` for the writes. */
export interface Visit { env: Env; ctx: ExecutionContext; parentId: string; personId: string }
type What = "summary" | "notes" | "note" | "versions" | "version" | "skills" | "skill" | "trash" | "apps" | "activity";

const PAGE = 50;
const PREVIEW = 300;
const DAY_MS = 86_400_000;
const missing = () => new TeamAdminError(404, "Not found", "not_found");
const tagsOf = (raw: unknown): string[] => { try { const t = JSON.parse(String(raw)); return Array.isArray(t) ? t : []; } catch { return []; } };

/** Logs the look and runs `sql`, both only while the parent may. A person they may not open answers like one who is not there. */
async function look<T>({ env, parentId, personId }: Visit, whose: "child" | "allowed", what: What, sql: string, ...bindings: unknown[]): Promise<T[]> {
  const [logged, rows] = await env.DB.batch<any>([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?1, ?2, '', 'family_locker_opened', json_object('what', ?4), ?5 WHERE ${openLockerSql(whose)} IS NOT NULL RETURNING id`,
    ).bind(parentId, personId, crypto.randomUUID(), what, Date.now()),
    env.DB.prepare(sql).bind(parentId, personId, ...bindings),
  ]);
  if (!logged.results?.length) throw missing();
  return (rows.results ?? []) as T[];
}

/** Where a page starts: the time and ID of the last row of the one before. */
function cursorOf(raw: string | null): [number, string] {
  const m = raw === null ? null : /^(\d{1,15}):(.{1,200})$/s.exec(raw);
  if (raw !== null && !m) throw new TeamAdminError(400, "before must be the next of the page before");
  return m ? [Number(m[1]), m[2]] : [Number.MAX_SAFE_INTEGER, ""];
}
const paged = <T extends { id: string }>(rows: T[], at: (row: T) => number) =>
  ({ page: rows.slice(0, PAGE), next: rows.length > PAGE ? `${at(rows[PAGE - 1])}:${rows[PAGE - 1].id}` : null });

/** The numbers of the last seven days, as the weekly summary has them. */
export async function summary(visit: Visit) {
  const [row] = await look<{ name: string; week: string }>(visit, "child", "summary",
    `SELECT u.name, json_object(${activityCountsSql("u.id", "?3")}) AS week FROM users u WHERE u.id = ?2 AND ${openLockerSql("child")} IS NOT NULL`, Date.now() - 7 * DAY_MS);
  if (!row) throw missing();
  return { id: visit.personId, name: row.name, week: JSON.parse(row.week) };
}

export async function notes(visit: Visit, before: string | null) {
  const rows = await look<{ id: string; preview: string; more: number; tags: string; source: string; created_at: number; changed_at: number }>(visit, "allowed", "notes",
    // scope-exempt: Family Controls: the one locker that openLockerSql gives this parent, or none
    // validity: any: a parent sees every note, also one whose dates have passed
    `SELECT e.id, substr(e.content, 1, ${PREVIEW}) AS preview, length(e.content) > ${PREVIEW} AS more, e.tags, e.source, e.created_at, COALESCE(e.updated_at, e.created_at) AS changed_at
       FROM entries e WHERE e.workspace_id = ${openLockerSql("allowed")} AND (e.created_at, e.id) < (?3, ?4) ORDER BY e.created_at DESC, e.id DESC LIMIT ${PAGE + 1}`, ...cursorOf(before));
  const { page, next } = paged(rows, (r) => r.created_at);
  return { notes: page.map((r) => ({ ...r, more: !!r.more, tags: tagsOf(r.tags) })), next };
}

/**
 * The earlier versions `v` of note `e` whose text is not the one that came after it: one that only changed a tag or a date is no
 * other version to a parent. Written in the locker the note is in, so nothing that was written in a shared locker comes along.
 */
// scope-exempt: Family Controls: a condition on `e`, which every query below holds to the locker openLockerSql gives this parent
const EARLIER = `v.entry_id = e.id AND v.workspace_id = e.workspace_id AND NOT (v.content IS NULL AND v.prior_length = COALESCE(
    (SELECT COALESCE(length(n.content), n.prior_length) FROM entry_versions n WHERE n.entry_id = v.entry_id AND n.seq > v.seq ORDER BY n.seq LIMIT 1), length(e.content)))`;
/** Its whole text: a version that was only added to keeps how long it was, of the next one that is kept in full (src/memory/versions.ts). */
// scope-exempt: Family Controls: the text of `v`, which EARLIER holds to that same note
const EARLIER_TEXT = `COALESCE(v.content, substr(COALESCE(
    (SELECT f.content FROM entry_versions f WHERE f.entry_id = v.entry_id AND f.seq > v.seq AND f.content IS NOT NULL ORDER BY f.seq LIMIT 1), e.content), 1, v.prior_length))`;

export async function note(visit: Visit, id: string) {
  const [row] = await look<{ id: string; content: string; tags: string; source: string; created_at: number; changed_at: number; child: number; earlier: number }>(visit, "allowed", "note",
    // scope-exempt: Family Controls: the one locker that openLockerSql gives this parent, or none
    // validity: any: a parent sees every note, also one whose dates have passed
    `SELECT e.id, e.content, e.tags, e.source, e.created_at, COALESCE(e.updated_at, e.created_at) AS changed_at, ${openLockerSql("child")} IS NOT NULL AS child,
            EXISTS (SELECT 1 FROM entry_versions v WHERE ${EARLIER}) AS earlier
       FROM entries e WHERE e.id = ?3 AND e.workspace_id = ${openLockerSql("allowed")}`, id);
  if (!row) throw missing();
  const { child, ...rest } = row;
  return { ...rest, tags: tagsOf(row.tags), earlier: !!row.earlier, may: { edit: !!child && !(await isManagedMirror(row.source, visit.env)), remove: !!child } };
}

const byOf = ({ personId, parentId }: Visit, id: string) => (id === personId ? "child" : id === parentId ? "you" : "other");
const seqOf = (raw: string | null): number => {
  if (raw !== null && !/^\d{1,15}$/.test(raw)) throw new TeamAdminError(400, "A version is a whole number");
  return raw === null ? Number.MAX_SAFE_INTEGER : Number(raw);
};

/** `until`: when that text was changed, and `by` whom. All there are, in pages: a child's note keeps every one. */
export async function versions(visit: Visit, id: string, before: string | null) {
  const rows = await look<{ seq: number; until: number; actor_id: string }>(visit, "allowed", "versions",
    // scope-exempt: Family Controls: the one locker that openLockerSql gives this parent, or none
    // validity: any: a parent sees every note, also one whose dates have passed
    `SELECT v.seq, v.created_at AS until, v.actor_id FROM entries e JOIN entry_versions v ON ${EARLIER}
      WHERE e.id = ?3 AND e.workspace_id = ${openLockerSql("allowed")} AND v.seq < ?4 ORDER BY v.seq DESC LIMIT ${PAGE + 1}`, id, seqOf(before));
  return {
    versions: rows.slice(0, PAGE).map(({ actor_id, ...v }) => ({ ...v, by: byOf(visit, actor_id) })),
    next: rows.length > PAGE ? String(rows[PAGE - 1].seq) : null,
  };
}

/** One of them. `current`: the note says the same again, so there is nothing to bring back. */
export async function version(visit: Visit, id: string, seq: string) {
  const [row] = await look<{ seq: number; until: number; actor_id: string; content: string; current: number; source: string; child: number }>(visit, "allowed", "version",
    // scope-exempt: Family Controls: the one locker that openLockerSql gives this parent, or none
    // validity: any: a parent sees every note, also one whose dates have passed
    `SELECT v.seq, v.created_at AS until, v.actor_id, ${EARLIER_TEXT} AS content, ${EARLIER_TEXT} = e.content AS current, e.source, ${openLockerSql("child")} IS NOT NULL AS child
       FROM entries e JOIN entry_versions v ON ${EARLIER} WHERE e.id = ?3 AND e.workspace_id = ${openLockerSql("allowed")} AND v.seq = ?4`, id, seqOf(seq));
  if (!row) throw missing();
  return { seq: row.seq, until: row.until, by: byOf(visit, row.actor_id), content: row.content, may: { bring_back: !!row.child && !row.current && !(await isManagedMirror(row.source, visit.env)) } };
}

// The published version, else the newest one there is.
const SKILL = `FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.number = COALESCE(
    (SELECT number FROM skill_versions WHERE skill_id = s.id AND state = 'published'), (SELECT MAX(number) FROM skill_versions WHERE skill_id = s.id))
  WHERE s.workspace_id = ${openLockerSql("allowed")}`;

export async function skills(visit: Visit) {
  // shortcut: the first 500 skills by name, until somebody has more in one My Locker.
  const rows = await look<{ archived_at: number | null }>(visit, "allowed", "skills",
    `SELECT s.id, s.name, v.description, v.state, COALESCE(s.updated_at, s.created_at) AS changed_at, s.archived_at ${SKILL} ORDER BY s.name LIMIT 500`);
  return rows.map(({ archived_at, ...s }) => ({ ...s, archived: archived_at !== null }));
}

export async function skill(visit: Visit, id: string) {
  const [row] = await look<{ archived_at: number | null }>(visit, "allowed", "skill",
    `SELECT s.id, s.name, v.description, v.text, v.state, v.number AS version, v.client AS written_with, COALESCE(s.updated_at, s.created_at) AS changed_at, s.archived_at ${SKILL} AND s.id = ?3`, id);
  if (!row) throw missing();
  const { archived_at, ...rest } = row;
  return { ...rest, archived: archived_at !== null };
}

export async function trash(visit: Visit, before: string | null) {
  const rows = await look<{ id: string; nonce: string; preview: string; deleted_at: number; deleted_by: string }>(visit, "child", "trash",
    // scope-exempt: Family Controls: the trash of the one locker that openLockerSql gives this parent, or none
    `SELECT t.id, t.nonce, substr(t.content, 1, ${PREVIEW}) AS preview, t.deleted_at, t.deleted_by
       FROM entries_trash t WHERE t.workspace_id = ${openLockerSql("child")} AND (t.deleted_at, t.id) < (?3, ?4) ORDER BY t.deleted_at DESC, t.id DESC LIMIT ${PAGE + 1}`, ...cursorOf(before));
  const { page, next } = paged(rows, (r) => r.deleted_at);
  return {
    notes: page.map(({ deleted_by, ...r }) => ({ ...r, by: byOf(visit, deleted_by) })),
    next, retention_days: (await resolveConfig(visit.env)).TRASH_RETENTION_DAYS,
  };
}

/**
 * `last_used_at`, within 90 days: a note an app of that name read or wrote, or, to the day, a call from its site (app_use).
 * A connection itself keeps no such time. Null when not known.
 */
export async function apps(visit: Visit, after: string) {
  const used = await look<{ client: string; at: number }>(visit, "child", "apps",
    `SELECT client, MAX(at) AS at FROM (
        SELECT CASE WHEN json_valid(payload) THEN json_extract(payload, '$.client') END AS client, created_at AS at FROM entry_events WHERE actor_id = ?2 AND created_at > ?3
        UNION ALL SELECT client, created_at FROM access_events WHERE actor_id = ?2 AND created_at > ?3
        UNION ALL SELECT app, last_used_at FROM app_use WHERE user_id = ?2 AND last_used_at > ?3)
      WHERE COALESCE(client, '') <> '' AND ${openLockerSql("child")} IS NOT NULL GROUP BY client`, Date.now() - 90 * DAY_MS);
  const lastUsed = new Map(used.map((u) => [u.client, u.at]));
  const { apps: connected, next } = await listConnectedApps(visit.env, visit.personId, after);
  return { apps: connected.map((app) => ({ ...app, last_used_at: Math.max(lastUsed.get(app.name ?? "") ?? 0, lastUsed.get(app.site ?? "") ?? 0) || null })), next };
}

/**
 * What the child saved, changed or deleted in My Locker, or moved out of it: of a moved note only the name of the locker it went
 * to, because this parent may not be in that one. And, while the owner keeps the access log, searched or read there.
 */
export async function activity(visit: Visit, offset: number) {
  const rows = await look<{ at: number; event: string; app: string | null; note_id: string | null; preview: string | null; count: number | null; locker: string | null }>(visit, "child", "activity",
    // scope-exempt: Family Controls: only rows about notes in the one locker that openLockerSql gives this parent
    // validity: any: what happened, whatever a note's dates
    `SELECT ev.created_at AS at, ev.event, CASE WHEN json_valid(ev.payload) THEN json_extract(ev.payload, '$.client') END AS app, ev.entry_id AS note_id,
            substr(COALESCE(e.content, t.content), 1, 120) AS preview, NULL AS count, NULL AS locker
       FROM entry_events ev LEFT JOIN entries e ON e.id = ev.entry_id LEFT JOIN entries_trash t ON t.id = ev.entry_id AND e.id IS NULL
      WHERE ev.actor_id = ?2 AND ev.event IN ('created', 'updated', 'appended', 'deleted', 'restored', 'reverted')
        AND COALESCE(e.workspace_id, t.workspace_id) = ${openLockerSql("child")}
     UNION ALL
     SELECT ev.created_at, 'moved', NULL, NULL, NULL, NULL, (SELECT w.name FROM workspaces w WHERE w.id = json_extract(ev.payload, '$.workspaceId')) FROM entry_events ev
      WHERE ev.actor_id = ?2 AND ev.event = 'shared' AND CASE WHEN json_valid(ev.payload) THEN json_extract(ev.payload, '$.fromWorkspaceId') END = ${openLockerSql("child")}
     UNION ALL
     SELECT a.created_at, a.action, a.client, NULL, NULL, a.count, NULL FROM access_events a
      WHERE a.actor_id = ?2 AND a.workspace_ids LIKE '%"personal"%' AND ${openLockerSql("child")} IS NOT NULL
        AND EXISTS (SELECT 1 FROM sign_in_state al WHERE al.name = 'ACCESS_LOG' AND al.value = 'on')
      ORDER BY 1 DESC LIMIT ${PAGE + 1} OFFSET ?3`, offset);
  return {
    events: rows.slice(0, PAGE).map((r) => ({ ...r, app: r.app || null })), next: rows.length > PAGE ? offset + PAGE : null,
    reads: (await organizationSettings(visit.env)).ACCESS_LOG === "on",
  };
}

// ── Changes, for a child only: never in another parent's locker ─────────────

const changed = ({ env, ctx, parentId, personId }: Visit, change: "edited" | "removed" | "brought_back" | "version_brought_back") =>
  adminAuditEvent(env, ctx, { actorId: parentId, targetUserId: personId, event: "family_note_changed", payload: { change } });

/**
 * The note, if it is in this child's locker now. The write that follows is held to that locker but does not ask again whether the
 * parent may: somebody who stops being a parent during those moments can still finish the one change they started.
 */
async function childNote({ env, parentId, personId }: Visit, id: string): Promise<{ workspace_id: string; source: string }> {
  const row = await env.DB.prepare(
    // scope-exempt: Family Controls: the one locker that openLockerSql gives this parent, or none
    // validity: any: a parent may change every note, also one whose dates have passed
    `SELECT e.workspace_id, e.source FROM entries e WHERE e.id = ?3 AND e.workspace_id = ${openLockerSql("child")}`,
  ).bind(parentId, personId, id).first<{ workspace_id: string; source: string }>();
  if (!row) throw missing();
  return row;
}

const MEANWHILE = () => new TeamAdminError(409, "The note changed while saving. Try again.", "changed");

export async function editNote(visit: Visit, id: string, content: unknown, change: "edited" | "version_brought_back" = "edited"): Promise<void> {
  if (typeof content !== "string" || !content.trim()) throw new TeamAdminError(400, "content is required");
  if (content.includes("\0")) throw new TeamAdminError(400, "NUL is not allowed");
  if (isOverContentLimit(content)) throw new TeamAdminError(413, "That is too long for one note.", "too_large");
  const { env, ctx, parentId } = visit;
  const row = await childNote(visit, id);
  if (await isManagedMirror(row.source, env)) throw new TeamAdminError(409, mirrorEditError(row.source), "synced_note");
  const result = await updateEntryContent(env, id, content.trim(), await resolveConfig(env), undefined, undefined,
    { workspaceId: row.workspace_id, actorId: parentId }, { actorId: parentId, channel: "rest" }, row.workspace_id, ctx);
  if (result.status === "not_found") throw missing();
  if (result.status === "reembed_failed") throw new TeamAdminError(503, "Search could not be updated, so the note is as it was. Try again.", "search_unavailable");
  if (result.status !== "updated") throw MEANWHILE();
  auditEvent(env, ctx, { id: result.eventId, entryId: id, actorId: parentId, event: "updated", payload: { channel: "rest" } });
  changed(visit, change);
}

/** Its text becomes the note's again. That is an edit like any other, so what the note said until now is an earlier version too. */
export async function bringBackVersion(visit: Visit, id: string, seq: string): Promise<void> {
  const row = await visit.env.DB.prepare(
    // scope-exempt: Family Controls: the one locker that openLockerSql gives this parent, or none
    // validity: any: a parent may change every note, also one whose dates have passed
    `SELECT ${EARLIER_TEXT} AS content FROM entries e JOIN entry_versions v ON ${EARLIER} WHERE e.id = ?3 AND e.workspace_id = ${openLockerSql("child")} AND v.seq = ?4`,
  ).bind(visit.parentId, visit.personId, id, seqOf(seq)).first<{ content: string }>();
  if (!row) throw missing();
  await editNote(visit, id, row.content, "version_brought_back");
}

export async function removeNote(visit: Visit, id: string): Promise<{ trash: boolean; retention_days: number }> {
  const { env, ctx, parentId } = visit;
  const row = await childNote(visit, id);
  const config = await resolveConfig(env);
  const result = await forgetEntry(id, env, { actorId: parentId, channel: "rest" }, { reason: "forget", config }, row.workspace_id, ctx);
  if (result.status !== "deleted") throw missing();
  if (result.trashed) auditEvent(env, ctx, { entryId: id, actorId: parentId, event: "deleted", payload: { channel: "rest", trash: true, reason: "forget" } });
  changed(visit, "removed");
  return { trash: result.trashed, retention_days: config.TRASH_RETENTION_DAYS };
}

/** `nonce` from the trash list: only that very row, never one that took its ID since. */
export async function bringBack(visit: Visit, id: string, nonce: unknown): Promise<void> {
  if (typeof nonce !== "string" || !nonce) throw new TeamAdminError(400, "nonce is required");
  const { env, ctx, parentId, personId } = visit;
  const row = await env.DB.prepare(
    // scope-exempt: Family Controls: the trash of the one locker that openLockerSql gives this parent, or none
    `SELECT t.* FROM entries_trash t WHERE t.id = ?3 AND t.nonce = ?4 AND t.workspace_id = ${openLockerSql("child")}`,
  ).bind(parentId, personId, id, nonce).first<TrashedEntryRow>();
  if (!row) throw missing();
  const result = await restoreEntry(env, row, { actorId: parentId, channel: "rest" }, await resolveConfig(env), ctx);
  if (result.status === "not_found") throw missing();
  if (result.status === "reembed_failed") throw new TeamAdminError(503, "Search could not be updated, so the note is still in the trash. Try again.", "search_unavailable");
  if (result.status !== "restored") throw new TeamAdminError(409, "A note with that ID is already there.", "id_taken");
  auditEvent(env, ctx, { entryId: id, actorId: parentId, event: "restored", payload: { channel: "rest", edgesRestored: result.edgesRestored, trashedReason: result.trashedReason } });
  changed(visit, "brought_back");
}

export async function disconnect({ env, ctx, parentId, personId }: Visit, id: string): Promise<{ name: string | null }> {
  const may = await env.DB.prepare(`SELECT ${openLockerSql("child")} AS ok`).bind(parentId, personId).first<{ ok: string | null }>();
  const app = may?.ok ? await disconnectApp(env, personId, id, parentId) : null;
  if (!app) throw missing();
  adminAuditEvent(env, ctx, { actorId: parentId, targetUserId: personId, event: "family_app_disconnected" });
  return app;
}
