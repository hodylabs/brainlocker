import type { Env } from "../env";
import { json } from "../lib/http";
import { requireIdentity } from "../lib/identity";
import { can } from "../lib/permissions";
import { lookupAuditNames } from "../lib/team-admin";
import { isOwnerNow } from "../lib/tenancy";
import { noteLogsOpened } from "../people/auditor";
import { ACCESS_ACTIONS, MY_LOCKER, notesByLocker, sharedCount } from "./log";

interface Row {
  id: number; created_at: number; actor_id: string; action: string; channel: string; client: string;
  workspace_ids: string; entry_ids: string; words: string; count: number;
}

const bad = (error: string) => json({ ok: false, error }, 400);
const wholeNumber = (raw: string | null, max: number) => (raw !== null && /^\d{1,15}$/.test(raw) && Number(raw) >= 1 && Number(raw) <= max ? Number(raw) : null);

export async function handleAccessLogRoutes(request: Request, url: URL, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/access-log" && request.method === "GET") {
    return readAccessLog(request, url, env);
  }
  return null;
}

/**
 * GET /access-log?limit&before&person&action: who read or searched, newest first.
 *
 * The owner sees every row, with My Locker as a yes or no and a number. An admin sees the rows that covered a shared locker
 * they are in now, and of those only that locker's part: a row that also covered something else does not say what.
 * A note that is in somebody's My Locker by now is counted and not named, for either of them.
 * An Auditor sees every row by names and numbers: never a note, never the search words, and of My Locker only that it was in there.
 * Anybody else gets the answer an unknown path gets.
 */
async function readAccessLog(request: Request, url: URL, env: Env): Promise<Response> {
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  const owner = await isOwnerNow(env, auth.userId);
  if (!owner && !can(auth, "logs")) return new Response("Not found", { status: 404 });
  const auditor = !owner && !can(auth, "run");

  const query = url.searchParams;
  const limit = query.has("limit") ? wholeNumber(query.get("limit"), 100) : 50;
  if (limit === null) return bad("limit must be a whole number from 1 to 100");
  const before = query.has("before") ? wholeNumber(query.get("before"), Number.MAX_SAFE_INTEGER) : null;
  if (query.has("before") && before === null) return bad("before must be the id of an event");
  const person = query.get("person");
  if (person !== null && (!person || person.length > 100)) return bad("person must be the ID of a person");
  const action = query.get("action");
  if (action !== null && !(ACCESS_ACTIONS as readonly string[]).includes(action)) return bad(`action must be one of ${ACCESS_ACTIONS.join(", ")}`);

  if (auditor) await noteLogsOpened(env, auth);
  const where: string[] = [];
  const bindings: unknown[] = [];
  const and = (sql: string, value: unknown) => { where.push(sql); bindings.push(value); };
  if (!owner && !auditor) and(`EXISTS (SELECT 1 FROM json_each(workspace_ids) w WHERE w.value IN (SELECT value FROM json_each(?)))`, JSON.stringify(auth.companyWorkspaceIds));
  if (before !== null) and("id < ?", before);
  if (person !== null) and("actor_id = ?", person);
  if (action !== null) and("action = ?", action);
  // One more than the page, to know whether there is another.
  const { results } = await env.DB.prepare(
    `SELECT id, created_at, actor_id, action, channel, client, workspace_ids, entry_ids, words, count FROM access_events
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
  ).bind(...bindings, limit + 1).all<Row>();
  const page = (results ?? []).slice(0, limit);

  const next = (results ?? []).length > limit ? page[page.length - 1].id : null;

  if (auditor) {
    const lockersOf = (row: Row) => (JSON.parse(row.workspace_ids) as string[]).filter((id) => id !== MY_LOCKER);
    const [people, names] = await Promise.all([lookupAuditNames(env, page.map((row) => row.actor_id)), namesOfLockers(env, page.flatMap(lockersOf))]);
    return json({
      ok: true,
      events: page.map((row) => ({
        id: row.id, at: row.created_at, person: { id: row.actor_id, name: people.get(row.actor_id) ?? null },
        action: row.action, channel: row.channel, app: row.client || null,
        lockers: lockersOf(row).map((id) => ({ id, name: names.get(id) ?? null })), my_locker: row.workspace_ids.includes(`"${MY_LOCKER}"`),
        notes: [], count: sharedCount(row), words: null,
      })),
      next,
    });
  }

  const rows = page.map((row) => {
    const lockers = JSON.parse(row.workspace_ids) as string[];
    const notes = notesByLocker(row);
    const shown = lockers.map((id, i) => ({ id, notes: notes?.[i] ?? [] })).filter(({ id }) => id !== MY_LOCKER && (owner || auth.companyWorkspaceIds.includes(id)));
    const ids = shown.flatMap((locker) => locker.notes);
    const all = owner || shown.length === lockers.length;
    // Fewer names than the count, and not because of a My Locker: which locker the others are for is not kept.
    const whole = lockers.includes(MY_LOCKER) || notes?.flat().length === row.count;
    return { row, lockers: shown.map(({ id }) => id), ids, all, count: all ? row.count : notes && whole ? ids.length : null, myLocker: owner && lockers.includes(MY_LOCKER) };
  });
  const [people, lockerNames, takenBack] = await Promise.all([
    lookupAuditNames(env, page.map((row) => row.actor_id)),
    namesOfLockers(env, rows.flatMap((r) => r.lockers)),
    nowInMyLocker(env, rows.flatMap((r) => r.ids)),
  ]);
  return json({
    ok: true,
    events: rows.map(({ row, lockers, ids, all, count, myLocker }) => ({
      id: row.id, at: row.created_at,
      person: { id: row.actor_id, name: people.get(row.actor_id) ?? null },
      action: row.action, channel: row.channel, app: row.client || null,
      lockers: lockers.map((id) => ({ id, name: lockerNames.get(id) ?? null })),
      my_locker: myLocker,
      notes: ids.filter((id) => !takenBack.has(id)), count, words: (all && row.words) || null,
    })),
    next,
  });
}

async function nowInMyLocker(env: Env, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { results } = await env.DB.prepare(
    // validity: any: only where the notes are now
    // scope-exempt: by-id: takes IDs out of the answer, and says nothing about them
    `SELECT id FROM (SELECT id, workspace_id FROM entries WHERE id IN (SELECT value FROM json_each(?1))
        UNION ALL SELECT id, workspace_id FROM entries_trash WHERE id IN (SELECT value FROM json_each(?1)))
      WHERE workspace_id NOT IN (SELECT id FROM workspaces WHERE kind = 'company')`,
  ).bind(JSON.stringify([...new Set(ids)])).all<{ id: string }>();
  return new Set((results ?? []).map(({ id }) => id));
}

export async function namesOfLockers(env: Env, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const { results } = await env.DB.prepare(`SELECT id, name FROM workspaces WHERE kind = 'company' AND id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify([...new Set(ids)])).all<{ id: string; name: string }>();
  return new Map((results ?? []).map(({ id, name }) => [id, name]));
}
