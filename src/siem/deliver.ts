import type { Env } from "../env";
import { TeamAdminError } from "../lib/team-admin";
import { open, openingKey } from "../notify/secret-box";
import { rowsAfter, shape, SOURCES, type ActivityEvent, type Source } from "./events";
import { fetchesFor, sendEvents, type Failure, type StreamKind, type Target } from "./targets";

/** Longer than a run can take: at most three rounds of two 5-second requests. A run that dies leaves its lease to end by itself. */
const LEASE_MS = 2 * 60_000;
const FAILING_AFTER_MS = 24 * 3600_000;
const PAGE_ROWS = 100;
/** Azure takes 1 MB a call. This counts the events alone; what a format adds around each one is far below the rest. */
const MAX_BATCH_BYTES = 700_000;
const HOURLY_ROUNDS = 3;

interface Stream { id: string; kind: StreamKind; target_sealed: string; admin_cursor: number; note_cursor: number; access_cursor: number }
type Cursors = Record<Source, number>;

export const sealedAs = (id: string) => `log_streams:${id}:target_sealed`;

/** What is stored past the cursors, as much as fits one batch, and the cursors after it. */
async function nextBatch(env: Env, from: Cursors): Promise<{ events: ActivityEvent[]; next: Cursors; more: boolean }> {
  const pages = await env.DB.batch<any>(SOURCES.map(source => rowsAfter(env, source, from[source], PAGE_ROWS)));
  const events: ActivityEvent[] = [];
  const next = { ...from };
  const size = new TextEncoder();
  let bytes = 0;
  for (const [i, source] of SOURCES.entries()) {
    const rows = pages[i].results ?? [];
    for (const row of rows) {
      const event = shape(source, row);
      if (event) {
        bytes += size.encode(JSON.stringify(event)).byteLength;
        if (events.length && bytes > MAX_BATCH_BYTES) return { events, next, more: true };
        events.push(event);
      }
      next[source] = row.cursor;
    }
  }
  return { events, next, more: pages.some(p => (p.results?.length ?? 0) === PAGE_ROWS) };
}

/**
 * Sends each stream what it has not had yet, spending at most `budget.fetchesLeft` outside requests. With no stream on it
 * asks nothing: the hourly run knows from the notices' own read (src/notify/outbox.ts). `soon` is the run after a request: one round, and not to a stream that is failing,
 * which the hourly run tries again.
 */
export async function deliverStreams(env: Env, budget: { fetchesLeft: number; streamsOn?: boolean }, soon = false): Promise<void> {
  if (budget.fetchesLeft < 1 || budget.streamsOn === false) return;
  const now = Date.now();
  const lease = now + LEASE_MS;
  const { results } = await env.DB.prepare(
    `UPDATE log_streams SET lease_until = ?1 WHERE enabled = 1 AND (lease_until IS NULL OR lease_until <= ?2)${soon ? " AND failing_since IS NULL" : ""}
     RETURNING id, kind, target_sealed, admin_cursor, note_cursor, access_cursor`,
  ).bind(lease, now).all<Stream>();
  if (!results?.length) return;
  let key: Promise<CryptoKey> | undefined;
  await Promise.all(results.map(stream => deliverOne(env, stream, lease, budget, soon ? 1 : HOURLY_ROUNDS, () => (key ??= openingKey(env)))
    .catch(e => console.error("Sending the activity log failed (non-fatal):", e))));
}

async function deliverOne(env: Env, stream: Stream, lease: number, budget: { fetchesLeft: number }, rounds: number, key: () => Promise<CryptoKey>): Promise<void> {
  let cursors: Cursors = { admin: stream.admin_cursor, note: stream.note_cursor, access: stream.access_cursor };
  let target: Target | undefined;
  for (let round = 1; round <= rounds; round++) {
    const { events, next, more } = await nextBatch(env, cursors);
    if (events.length) {
      if (budget.fetchesLeft < fetchesFor(stream.kind)) return void await save(env, stream.id, lease, cursors, false, true);
      // Taken before anything is waited for: the streams run side by side, on one budget.
      budget.fetchesLeft -= fetchesFor(stream.kind);
      try {
        target ??= JSON.parse(await open(env, stream.target_sealed, sealedAs(stream.id), await key())) as Target;
      } catch (e) {
        if (!(e instanceof TeamAdminError)) throw e;
        // 503: the settings key is not visible here yet (src/settings/secrets.ts), so a later run can open it.
        if (e.status === 503) return void await save(env, stream.id, lease, cursors, false, true);
        return fail(env, stream.id, lease, { code: "unreadable", status: null, type: null });
      }
      let on = true;
      const failed = await sendEvents(target, events, async () => (on = await isOn(env, stream.id, lease)));
      if (!on) return void await save(env, stream.id, lease, cursors, false, true);
      if (failed) return fail(env, stream.id, lease, failed);
    }
    const done = !more || round === rounds;
    if (!await save(env, stream.id, lease, next, events.length > 0, done) || done) return;
    cursors = next;
  }
}

/** Whether a batch may still go: the owner can pause or remove the stream after the run has taken it. What is on its way by then arrives. */
const isOn = async (env: Env, id: string, lease: number): Promise<boolean> =>
  !!await env.DB.prepare(`SELECT 1 FROM log_streams WHERE id = ?1 AND enabled = 1 AND lease_until = ?2`).bind(id, lease).first();

/** Tries twice: what was sent and is not recorded is sent again in an hour. Moves the cursors on, only while the lease is still ours. False: the stream was removed or switched off, or the lease is lost. */
async function save(env: Env, id: string, lease: number, c: Cursors, sent: boolean, done: boolean): Promise<boolean> {
  const write = env.DB.prepare(
    `UPDATE log_streams SET admin_cursor = ?3, note_cursor = ?4, access_cursor = ?5,
            lease_until = CASE WHEN enabled = 1 AND NOT ?6 THEN lease_until END
            ${sent ? ", last_ok_at = ?7, failing_since = NULL, last_error = NULL" : ""}
      WHERE id = ?1 AND lease_until = ?2 RETURNING enabled`,
  ).bind(id, lease, c.admin, c.note, c.access, done ? 1 : 0, ...(sent ? [Date.now()] : []));
  const { results } = await write.all<{ enabled: number }>().catch(() => write.all<{ enabled: number }>());
  return results?.[0]?.enabled === 1;
}

/** Keeps the cursors and says what went wrong. After a day of it, one event for as long as it lasts. */
async function fail(env: Env, id: string, lease: number, error: Failure): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, '', '', '', 'log_stream_failing', json_object('kind', s.kind, 'host', s.host, 'stream', s.id), ?4 FROM log_streams s
        WHERE s.id = ?1 AND s.lease_until = ?2 AND s.failing_since <= ?5
          AND NOT EXISTS (SELECT 1 FROM admin_events e WHERE e.created_at >= s.failing_since AND e.event = 'log_stream_failing'
                AND CASE WHEN json_valid(e.payload) THEN json_extract(e.payload, '$.stream') = s.id END)`,
    ).bind(id, lease, crypto.randomUUID(), now, now - FAILING_AFTER_MS),
    env.DB.prepare(`UPDATE log_streams SET failing_since = COALESCE(failing_since, ?3), last_error = ?4, lease_until = NULL WHERE id = ?1 AND lease_until = ?2`)
      .bind(id, lease, now, JSON.stringify(error)),
  ]);
}
