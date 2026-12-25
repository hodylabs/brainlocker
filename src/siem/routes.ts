import type { Env } from "../env";
import { mayBegin } from "../license/freeze";
import { resolveConfig } from "../config";
import { ACTIVE } from "../approvals/requests";
import { FAMILY_SQL } from "../family/sql";
import type { AdminEventName } from "../lib/admin-audit";
import { writeAdminEvent } from "../lib/admin-audit";
import { json } from "../lib/http";
import { requireIdentity, type Identity } from "../lib/identity";
import { teamClosedSql } from "../lib/lockers";
import { can } from "../lib/permissions";
import { TeamAdminError } from "../lib/team-admin";
import { mayTest } from "../notify/outbox";
import { open, seal, sealingKey } from "../notify/secret-box";
import { plain } from "../notify/text";
import { allowed, mayChangeSettings } from "../routes/settings";
import { refuseSecrets } from "../secrets/guard";
import { sealedAs } from "./deliver";
import { rowsBetween, shape, SOURCES, type ActivityEvent } from "./events";
import { forgetStreamOn } from "./known";
import { parseTarget, sendEvents, STREAM_KINDS, type StreamKind, type Target } from "./targets";

const MAX_STREAMS = 3;
const MAX_NAME = 60;
const DAY_MS = 24 * 3600_000;
const MAX_DAYS = 31;
// A page is one of the 50 database calls a request has on the free plan, two for an Auditor: about 45,000 rows, or 20,000. Then the file says so and where to go on.
const PAGE_ROWS = 1000;
const STREAM_PATH = /^\/siem\/streams\/([A-Za-z0-9-]{1,64})(\/test)?$/;

const notFound = () => json({ ok: false, error: "There is no such stream", code: "not_found" }, 404);
const bad = (error: string, code: string) => json({ ok: false, error, code }, 400);

interface StreamRow {
  id: string; kind: StreamKind; name: string; host: string; enabled: number;
  last_ok_at: number | null; failing_since: number | null; last_error: string | null; created_at: number;
}
const COLUMNS = "id, kind, name, host, enabled, last_ok_at, failing_since, last_error, created_at";
const shown = (row: StreamRow) => ({
  id: row.id, kind: row.kind, name: row.name, host: row.host, enabled: row.enabled === 1, created_at: row.created_at,
  last_ok_at: row.last_ok_at, failing_since: row.failing_since, error: row.last_error ? JSON.parse(row.last_error) : null,
});

/** The event for a change to one stream, written in the change's own batch and only where `where` finds the stream. */
const record = (env: Env, actorId: string, id: string, event: AdminEventName, where = "1") => env.DB.prepare(
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
   SELECT ?2, ?3, '', '', ?4, json_object('kind', s.kind, 'host', s.host, 'stream', s.id), ?5 FROM log_streams s WHERE s.id = ?1 AND ${where}`,
).bind(id, crypto.randomUUID(), actorId, event, Date.now());

/** The owner changes the streams and downloads the file, admins see the state, an Auditor sees it and downloads a shorter file, and nobody else learns that this is here. */
export async function handleSiemRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (!url.pathname.startsWith("/siem/")) return null;
  const [, id = "", rest = ""] = STREAM_PATH.exec(url.pathname) ?? [];
  const route = `${request.method} ${id ? `/siem/streams/:id${rest}` : url.pathname}`;
  switch (route) {
    case "GET /siem/streams": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const { results } = await env.DB.prepare(`SELECT ${COLUMNS} FROM log_streams ORDER BY created_at, rowid`).all<StreamRow>();
      return json({ ok: true, can_change: await mayChangeSettings(request, env, auth), max: MAX_STREAMS, streams: (results ?? []).map(shown) });
    }
    case "POST /siem/streams": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const body = await readBody(request);
      if (!body) return bad("Invalid JSON", "bad_json");
      const kind = body.kind as StreamKind;
      if (!STREAM_KINDS.includes(kind)) return bad(`kind must be one of: ${STREAM_KINDS.join(", ")}`, "bad_kind");
      const name = plain(typeof body.name === "string" ? body.name : "").trim();
      if (name.length > MAX_NAME) return bad(`A name can have at most ${MAX_NAME} characters`, "bad_name");
      refuseSecrets(await resolveConfig(env), name);
      const { target, host } = parseTarget(kind, body);
      const wait = await mayBegin(request, env, ctx, auth);
      if (wait) return (await newKeyFor(env, auth.userId, target, host)) ?? wait;
      return addStream(env, auth.userId, name, target, host);
    }
    case "PATCH /siem/streams/:id": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const on = (await readBody(request))?.enabled;
      if (typeof on !== "boolean") return bad("enabled must be true or false", "bad_enabled");
      // Only a person switches one off, never the app after errors, so on again is always turning it on.
      const wait = on && await env.DB.prepare(`SELECT 1 FROM log_streams WHERE id = ? AND enabled = 0`).bind(id).first() && await mayBegin(request, env, ctx, auth);
      if (wait) return wait;
      const [, changed] = await env.DB.batch<StreamRow>([
        record(env, auth.userId, id, on ? "log_stream_on" : "log_stream_off", `s.enabled = ${on ? 0 : 1}`),
        // Switched on again it is tried at once, from where it stopped: what happened in between is sent too.
        env.DB.prepare(`UPDATE log_streams SET ${on ? "failing_since = CASE enabled WHEN 1 THEN failing_since END, last_error = CASE enabled WHEN 1 THEN last_error END, " : ""}enabled = ?2 WHERE id = ?1 RETURNING ${COLUMNS}`).bind(id, on ? 1 : 0),
      ]);
      forgetStreamOn(env);
      const row = changed.results?.[0];
      return row ? json({ ok: true, stream: shown(row) }) : notFound();
    }
    case "DELETE /siem/streams/:id": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const [, removed] = await env.DB.batch([
        record(env, auth.userId, id, "log_stream_removed"),
        env.DB.prepare(`DELETE FROM log_streams WHERE id = ? RETURNING id`).bind(id),
      ]);
      forgetStreamOn(env);
      return removed.results?.length ? json({ ok: true }) : notFound();
    }
    case "POST /siem/streams/:id/test": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const row = await env.DB.prepare(`SELECT target_sealed FROM log_streams WHERE id = ?`).bind(id).first<{ target_sealed: string }>();
      if (!row) return notFound();
      if (!await mayTest(env, "webhook", `siem:${id}`)) return json({ ok: false, error: "One test a minute. Try again in a moment", code: "too_soon" }, 429);
      let target: Target;
      try {
        target = JSON.parse(await open(env, row.target_sealed, sealedAs(id)));
      } catch (e) {
        if (!(e instanceof TeamAdminError) || e.status === 503) throw e;
        return json({ ok: true, sent: false, error: { code: "unreadable", status: null, type: null } });
      }
      const failed = await sendEvents(target, [{
        id: `test:${crypto.randomUUID()}`, at: new Date().toISOString(), source: "admin", event: "log_stream_test",
        actor: { id: auth.userId, name: null }, subject: null, locker: null, app: null, detail: {},
      }]);
      return json({ ok: true, sent: !failed, error: failed });
    }
    case "GET /siem/download": {
      const owner = await allowed(request, env);
      if (!(owner instanceof Response)) return download(env, owner.userId, url.searchParams);
      const auth = await requireIdentity(request, env);
      return auth instanceof Response || !auth.orgRole || !can(auth, "logs") ? owner : download(env, auth.userId, url.searchParams, auth);
    }
    default:
      return null;
  }
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/** Where a stream sends to: everything in it but the key. */
const place = ({ token: _t, secret: _s, api_key: _a, signing_key: _g, ...rest }: Record<string, unknown>) => JSON.stringify(rest);
/**
 * While nothing may be added, for a stream that is on: a key that ran out can still be replaced, there and nowhere else. What is saved
 * decides which one that is. Where the settings key is lost none opens any more, and then kind and host do, if only one has them.
 * Null: there is none.
 */
async function newKeyFor(env: Env, actorId: string, target: Target, host: string): Promise<Response | null> {
  const { results } = await env.DB.prepare(`SELECT id, target_sealed FROM log_streams WHERE kind = ? AND host = ? AND enabled = 1`).bind(target.kind, host).all<{ id: string; target_sealed: string }>();
  const places = await Promise.all(results.map((row) => open(env, row.target_sealed, sealedAs(row.id)).then((text) => place(JSON.parse(text)), (e) => {
    if (!(e instanceof TeamAdminError) || e.status === 503) throw e;
    return null;
  })));
  const unread = results.filter((_, i) => places[i] === null);
  const old = results[places.indexOf(place(target))] ?? unread[0];
  if (!old) return null;
  if (unread.length > 1 && unread.includes(old)) return json({ ok: false, error: "The saved addresses of these systems can no longer be read, so it is not clear whose key this is. Remove the old one first", code: "which_stream" }, 409);
  const { key, keyId } = await sealingKey(env);
  const still = `target_sealed = ?2 AND (?3 IS NULL OR EXISTS (SELECT 1 FROM app_settings_key WHERE id = ?3))`;
  const [, changed] = await env.DB.batch<StreamRow>([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?4, ?5, '', '', 'log_stream_key', json_object('kind', kind, 'host', host, 'stream', id), ?6 FROM log_streams WHERE id = ?1 AND ${still}`,
    ).bind(old.id, old.target_sealed, keyId, crypto.randomUUID(), actorId, Date.now()),
    env.DB.prepare(`UPDATE log_streams SET target_sealed = ?4, failing_since = NULL, last_error = NULL WHERE id = ?1 AND ${still} RETURNING ${COLUMNS}`)
      .bind(old.id, old.target_sealed, keyId, await seal(env, JSON.stringify(target), sealedAs(old.id), key)),
  ]);
  const row = changed.results?.[0];
  if (!row) return json({ ok: false, error: "This stream changed in the meantime. Try again", code: "changed" }, 409);
  return json({ ok: true, stream: shown(row), ...(target.kind === "generic" ? { signing_key: target.signing_key } : {}) });
}

async function addStream(env: Env, actorId: string, name: string, target: Target, host: string): Promise<Response> {
  const id = crypto.randomUUID();
  const { key, keyId } = await sealingKey(env);
  const sealed = await seal(env, JSON.stringify(target), sealedAs(id), key);
  const [made] = await env.DB.batch<StreamRow>([
    // From now on: the cursors start at the last row there is. The event of the adding itself comes after, so it is the first one sent.
    env.DB.prepare(
      `INSERT INTO log_streams (id, kind, name, host, target_sealed, enabled, admin_cursor, note_cursor, access_cursor, created_by, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, 1, (SELECT COALESCE(MAX(rowid), 0) FROM admin_events), (SELECT COALESCE(MAX(rowid), 0) FROM entry_events),
              (SELECT COALESCE(MAX(id), 0) FROM access_events), ?6, ?7
        WHERE (SELECT COUNT(*) FROM log_streams) < ?8 AND (?9 IS NULL OR EXISTS (SELECT 1 FROM app_settings_key WHERE id = ?9))
       RETURNING ${COLUMNS}`,
    ).bind(id, target.kind, name, host, sealed, actorId, Date.now(), MAX_STREAMS, keyId),
    record(env, actorId, id, "log_stream_added"),
  ]);
  const row = made.results?.[0];
  if (!row) {
    const count = await env.DB.prepare(`SELECT COUNT(*) AS n FROM log_streams`).first<{ n: number }>();
    return (count?.n ?? 0) >= MAX_STREAMS
      ? json({ ok: false, error: `There can be at most ${MAX_STREAMS} streams. Remove one first`, code: "too_many" }, 409)
      : json({ ok: false, error: "The settings key changed in the meantime. Try again", code: "changed" }, 409);
  }
  forgetStreamOn(env);
  return json({ ok: true, stream: shown(row), ...(target.kind === "generic" ? { signing_key: target.signing_key } : {}) }, 201);
}

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;
/** A date alone is a whole day in UTC: from its start, or to its end. */
function readTime(raw: string | null, endOfDay: boolean): number | null {
  const at = raw && DATE.test(raw) ? Date.parse(raw) : NaN;
  return Number.isNaN(at) ? null : endOfDay && raw!.length === 10 ? at + DAY_MS : at;
}

const CSV_HEAD = "id,at,source,event,actor_id,actor_name,subject_id,subject_name,locker_id,locker_name,app,detail\r\n";
/**
 * A spreadsheet runs a cell that starts with one of these, full-width forms included. An apostrophe in front makes it text.
 * Also after a semicolon, tab or line break: Excel in Italian or German starts a new cell there. csvCell in public/utils.js does
 * the same; test/helpers/csv-cases.ts holds both to it.
 */
const FORMULA_FIRST = /^[\t\r\n]|^[\s"]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;
const FORMULA_LATER = /[;\t\r\n](?=[\s"]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/g;
const cell = (value: string | null) => {
  const raw = value ?? "";
  return `"${FORMULA_FIRST.test(raw) ? "'" : ""}${raw.replace(FORMULA_LATER, "$&'").replace(/"/g, '""')}"`;
};
const csvLine = (e: ActivityEvent) => [
  e.id, e.at, e.source, e.event, e.actor.id, e.actor.name, e.subject?.id ?? null, e.subject?.name ?? null, e.locker?.id ?? null, e.locker?.name ?? null, e.app, JSON.stringify(e.detail),
].map(cell).join(",") + "\r\n";

/** Where a file goes on: the kind of event, the last row of it that was read, and the end of the period as the first part had it. */
const CURSOR = /^(admin|note|access)\.(\d{1,15})\.(\d{1,15})\.(\d{1,15})$/;
/** The last line of a file that stops early. Never the ID of an event, which starts with its source. */
const stopped = (after: string): ActivityEvent => ({
  id: `incomplete:${after}`, at: new Date().toISOString(), source: after.split(".")[0] as ActivityEvent["source"], event: "download_incomplete",
  actor: { id: null, name: null }, subject: null, locker: null, app: null, detail: { after },
});

/** The file, read and sent a page at a time, for the owner or for `auditor`. First the admin events, then the notes', then who read what; each part by time. */
async function download(env: Env, actorId: string, query: URLSearchParams, auditor?: Identity): Promise<Response> {
  const format = query.get("format") ?? "jsonl";
  if (format !== "jsonl" && format !== "csv") return bad("format must be jsonl or csv", "bad_format");
  const from = readTime(query.get("from"), false);
  const end = readTime(query.get("to"), true);
  if (from === null || end === null || end <= from) return bad("from and to must be dates such as 2026-01-31, with from before to", "bad_period");
  if (end - from > MAX_DAYS * DAY_MS) return bad(`One file covers at most ${MAX_DAYS} days`, "too_long");
  const resume = query.get("after");
  const [, kind, at, row, last] = CURSOR.exec(resume ?? "") ?? [];
  // Inside the period asked for, which is the one the activity log names.
  if (resume !== null && !(Number(at) >= from && Number(last) <= Math.min(end, Date.now()))) return bad("after must be what the last line of the file before it says", "bad_after");
  const until = resume === null ? Math.min(end, Date.now()) : Number(last);
  const day = (at: number) => new Date(at).toISOString().slice(0, 10);
  // Before the first byte, so a file nobody finished downloading is on record too.
  await writeAdminEvent(env, { actorId, event: "activity_downloaded", payload: { from: new Date(from).toISOString(), to: new Date(end).toISOString(), format } });

  const line = format === "csv" ? csvLine : (e: ActivityEvent) => `${JSON.stringify(e)}\n`;
  const utf8 = new TextEncoder();
  let part = Math.max(0, SOURCES.findIndex((s) => s === kind));
  const start = { at: from, cursor: 0 }; // no row has rowid 0
  let after = resume === null ? start : { at: Number(at), cursor: Number(row) };
  let pages = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { if (format === "csv" && resume === null) controller.enqueue(utf8.encode(CSV_HEAD)); },
    // A page that cannot be read ends the file with a line that says so. Without any page, or once the role is gone, the download breaks off.
    async pull(controller) {
      while (part < SOURCES.length) {
        const source = SOURCES[part];
        const read = rowsBetween(env, source, after, until, PAGE_ROWS);
        // With each page, whether they still have the role and which shared lockers they are in now (openTeams): the file can take a while.
        const answer = await (auditor
          ? env.DB.batch<any>([read, env.DB.prepare(`SELECT (SELECT json_group_array(w.id) FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company' AND w.deleting = ''
              WHERE m.user_id = users.id AND NOT ${teamClosedSql("w.id")}) AS lockers FROM users WHERE id = ? AND role = ? AND ${ACTIVE("users")} AND NOT ${FAMILY_SQL}`).bind(actorId, auditor.orgRole)])
          : read.all<any>().then((page) => [page])).catch((e) => {
          if (!pages) throw e;
          console.error("the activity log file stops early:", e);
        });
        if (!answer) {
          controller.enqueue(utf8.encode(line(stopped([source, after.at, after.cursor, until].join(".")))));
          break;
        }
        pages++;
        const [{ results: rows = [] }, still] = answer;
        if (still && !still.results?.length) throw new Error("The role ended while the file was being made");
        const lockers: string[] | undefined = still && JSON.parse(still.results[0].lockers);
        const last = rows.at(-1);
        if (rows.length < PAGE_ROWS) { part++; after = start; }
        else after = { at: last.created_at, cursor: last.cursor };
        const text = rows.map(r => shape(source, r, lockers)).filter(e => e !== null).map(line).join("");
        if (text) return controller.enqueue(utf8.encode(text));
      }
      controller.close();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="brainlocker-activity-${day(from)}-to-${day(end - 1)}.${format}"`,
      "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    },
  });
}
