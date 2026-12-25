/**
 * The activity log as it leaves the app, for a stream and for the file: one shape for all of it, made from the stored rows.
 *
 * Nothing about a note that is, or was at the time, in somebody's My Locker gets through. The filters run on rows already
 * read, not in the WHERE: a page is so many stored rows, so a long run of private ones still moves a cursor past itself.
 *
 * An Auditor's file has less in it, and is made by functions of its own at the end of this file.
 */
import type { Env } from "../env";
import { sharedCount } from "../access-log/log";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { auditorDetail, AUDITOR_EVENTS, NOTE_EVENTS, SHARED_LOCKER_EVENTS } from "../people/auditor";

export const SOURCES = ["admin", "note", "access"] as const;
export type Source = (typeof SOURCES)[number];

export interface Named { id: string | null; name: string | null }
export interface ActivityEvent {
  id: string;
  at: string;
  source: Source;
  event: string;
  actor: Named;
  subject: Named | null;
  locker: Named | null;
  app: string | null;
  detail: Record<string, unknown>;
}

const TABLES: Record<Source, string> = { admin: "admin_events", note: "entry_events", access: "access_events" };

/** Where the note's next move took it from, so where it was when this happened. '' when that move does not say, NULL when there was none. */
const MOVED_FROM = `(SELECT CASE WHEN json_valid(v.payload) THEN COALESCE(json_extract(v.payload, '$.fromWorkspaceId'), '') ELSE '' END FROM entry_events v
  WHERE v.entry_id = x.entry_id AND v.rowid > x.cursor AND v.event IN ('shared', 'unshared') ORDER BY v.rowid LIMIT 1)`;
/** The end of an earlier note with the same ID: an ID can be used again once its note is gone for good. */
const LIFE_START = `COALESCE((SELECT MAX(g.rowid) FROM entry_events g WHERE g.entry_id = x.entry_id AND g.event IN ('purged', 'deleted')
  AND (g.event = 'purged' OR CASE WHEN json_valid(g.payload) THEN json_extract(g.payload, '$.trash') = 0 END)), 0)`;

// Where the note is now, in the trash too.
// validity: any: the log of what happened, which no closed window changes
// scope-exempt: the owner's log of every shared locker; `shape` drops each row that is not of one, and no title is read
const NOW_WS = `COALESCE((SELECT m.workspace_id FROM entries m WHERE m.id = x.entry_id), (SELECT t.workspace_id FROM entries_trash t WHERE t.id = x.entry_id))`;

const list = (column: string) => `CASE WHEN json_valid(x.${column}) THEN x.${column} ELSE '[]' END`;

/** `x` is the page of stored rows; `cursor` its rowid. Every join is a LEFT one, so a page never loses a row. */
const SELECTS: Record<Source, string> = {
  admin: `SELECT x.*, a.name AS actor_name, s.name AS subject_name, w.name AS locker_name, w.kind AS locker_kind,
       EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ${OWNER_ID_SQL} AND m.workspace_id = x.workspace_id) AS owner_reads
  FROM x LEFT JOIN users a ON a.id = x.actor_id LEFT JOIN users s ON s.id = x.target_user_id LEFT JOIN workspaces w ON w.id = x.workspace_id`,

  note: `SELECT y.*, a.name AS actor_name, n.kind AS now_kind, w.kind AS locker_kind, w.name AS locker_name, w.id AS locker_id
  FROM (SELECT x.*, ${MOVED_FROM} AS moved_from, ${LIFE_START} AS life_start,
          ${NOW_WS} AS now_ws FROM x) y
  LEFT JOIN users a ON a.id = y.actor_id LEFT JOIN workspaces n ON n.id = y.now_ws LEFT JOIN workspaces w ON w.id = COALESCE(y.moved_from, y.now_ws)`,

  // validity: any: IDs of notes somebody read, whatever window they have
  // scope-exempt: the owner's log; of the notes read, only the IDs of those in a shared locker right now
  access: `SELECT x.*, a.name AS actor_name,
       (SELECT json_group_array(json_object('id', w.id, 'name', w.name)) FROM json_each(${list("workspace_ids")}) j CROSS JOIN workspaces w WHERE w.id = j.value AND w.kind = 'company') AS lockers,
       (SELECT COUNT(*) FROM json_each(${list("workspace_ids")}) j WHERE NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = j.value AND w.kind = 'company')) AS others,
       (SELECT json_group_array(m.id) FROM json_each(${list("entry_ids")}) j CROSS JOIN entries m CROSS JOIN workspaces w WHERE m.id = j.value AND w.id = m.workspace_id AND w.kind = 'company') AS notes
  FROM x LEFT JOIN users a ON a.id = x.actor_id`,
};

type Row = Record<string, unknown> & { cursor: number; created_at: number };

// scope-exempt: TABLES holds the three trails, never a note's own table
const pageOf = (source: Source, where: string, order: string, limit: string) =>
  `WITH x AS (SELECT rowid AS cursor, * FROM ${TABLES[source]} WHERE ${where} ORDER BY ${order} LIMIT ${limit}) ${SELECTS[source]} ORDER BY ${order.replace("rowid", "cursor")}`;

/** D1 has one writer and never deletes these two trails (access_events counts with AUTOINCREMENT), so a rowid below one already read never appears later. */
export const rowsAfter = (env: Env, source: Source, cursor: number, limit: number): D1PreparedStatement =>
  env.DB.prepare(pageOf(source, "rowid > ?1", "rowid", "?2")).bind(cursor, limit);

/** One page by time, after the last row of the page before and up to `to`. That one lower bound is where the index is entered, so a late page costs no more than the first. */
export const rowsBetween = (env: Env, source: Source, after: { at: number; cursor: number }, to: number, limit: number): D1PreparedStatement =>
  env.DB.prepare(pageOf(source, "(created_at, rowid) > (?1, ?2) AND created_at < ?3", "created_at, rowid", "?4")).bind(after.at, after.cursor, to, limit);

const MAX_TEXT = 200;
const MAX_DETAIL = 4000;
const MAX_NOTES = 50;
/** What of a note's event says how and not what. Never `by` (another note's ID), `prior` (its tags) or a locker's ID. */
const NOTE_DETAIL = ["channel", "status", "decision_outcome", "reason", "cause", "due_action", "action", "trash", "provider"];

const parse = (raw: unknown): any => { try { return JSON.parse(String(raw)); } catch { return null; } };
const text = (value: unknown): string | null => String(value ?? "").slice(0, MAX_TEXT) || null;
const named = (id: unknown, name: unknown): Named => ({ id: text(id), name: text(name) });

/** `lockers`: the shared lockers an Auditor is in, when it is for one. */
export function shape(source: Source, row: Row, lockers?: readonly string[]): ActivityEvent | null {
  const made = lockers ? forAuditor(source, row, lockers) : source === "admin" ? adminEvent(row) : source === "note" ? noteEvent(row) : accessEvent(row);
  if (!made) return null;
  const detail = JSON.stringify(made.detail).length > MAX_DETAIL ? { too_long: true } : made.detail;
  return {
    id: `${source}:${row.id}`, at: new Date(Number(row.created_at) || 0).toISOString(), source, event: made.event,
    actor: named(row.actor_id, row.actor_name), subject: made.subject, locker: made.locker, app: made.app, detail,
  };
}

type Part = Pick<ActivityEvent, "event" | "subject" | "locker" | "app" | "detail">;

function adminEvent(row: Row): Part | null {
  const event = String(row.event);
  if (event.startsWith("project_") || event.startsWith("own_skill_") || event.startsWith("family_")) return null;
  const parsed = parse(row.payload);
  const detail: Record<string, unknown> = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  // As in GET /team/activity: a skill's name only from a locker the owner reads.
  if (!row.owner_reads) for (const key of ["skill", "file_author", "file_approved_by"]) delete detail[key];
  return {
    event, detail, app: null,
    subject: row.target_user_id ? named(row.target_user_id, row.subject_name) : null,
    locker: !row.workspace_id ? null : row.locker_kind === "personal" ? { id: null, name: "My Locker" } : named(row.workspace_id, row.locker_name),
  };
}

function noteEvent(row: Row): Part | null {
  // Shared now and shared at the time. A locker that is gone or not known counts as private.
  if (row.now_kind !== "company" || row.locker_kind !== "company" || row.cursor <= Number(row.life_start)) return null;
  const payload = parse(row.payload) ?? {};
  const detail: Record<string, unknown> = {};
  for (const key of NOTE_DETAIL) {
    const value = payload[key];
    if (typeof value === "string") detail[key] = text(value);
    else if (typeof value === "number" || typeof value === "boolean") detail[key] = value;
  }
  return { event: String(row.event), detail, app: text(payload.client), subject: named(row.entry_id, null), locker: named(row.locker_id, row.locker_name) };
}

function accessEvent(row: Row): Part {
  const shared = parse(row.lockers) as { id: string; name: string }[];
  const mine = Number(row.others) > 0;
  const lockers: Named[] = [...shared.map(l => named(l.id, l.name)), ...(mine ? [{ id: null, name: "My Locker" }] : [])];
  // A read in My Locker alone names no note, not even one that was shared since.
  const notes = shared.length ? parse(row.notes) as string[] : [];
  return {
    event: String(row.action), app: text(row.client), subject: null, locker: lockers.length === 1 ? lockers[0] : null,
    detail: {
      channel: text(row.channel), count: Number(row.count) || 0,
      ...(lockers.length > 1 ? { lockers } : {}),
      ...(notes.length ? { notes: notes.slice(0, MAX_NOTES) } : {}),
      // One search can cover several lockers, and its words are about all of them.
      ...(row.words && !mine && shared.length ? { words: text(row.words) } : {}),
    },
  };
}

/** As on the screens (GET /team/activity and GET /access-log): names and numbers, never a note's ID or the search words. */
function forAuditor(source: Source, row: Row, lockers: readonly string[]): Part | null {
  const event = String(row.event);
  if (source === "admin") {
    if (!AUDITOR_EVENTS.includes(event)) return null;
    if (row.workspace_id && (row.locker_kind ?? (SHARED_LOCKER_EVENTS.includes(event) ? "company" : null)) !== "company") return null;
    return {
      event, app: null, detail: auditorDetail(event, parse(row.payload), lockers),
      subject: row.target_user_id ? named(row.target_user_id, row.subject_name) : null, locker: row.workspace_id ? named(row.workspace_id, row.locker_name) : null,
    };
  }
  if (source === "note") {
    // Where it is and where it was at the time, both a shared locker they are in.
    if (!NOTE_EVENTS.includes(event) || !lockers.includes(String(row.now_ws)) || !lockers.includes(String(row.locker_id)) || row.cursor <= Number(row.life_start)) return null;
    return { event, app: null, detail: {}, subject: null, locker: named(row.locker_id, row.locker_name) };
  }
  const { event: action, app, locker, detail: { channel, lockers: several } } = accessEvent(row);
  const count = sharedCount(row as unknown as Parameters<typeof sharedCount>[0]);
  return { event: action, app, subject: null, locker, detail: { channel, ...(count !== null && { count }), ...(several ? { lockers: several } : {}) } };
}
