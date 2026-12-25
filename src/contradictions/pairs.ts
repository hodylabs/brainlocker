import type { Env } from "../env";
import { resolveConfig, type Config } from "../config";
import { noteRead } from "../access-log/log";
import { notWaitingSql } from "../approvals/waiting";
import { applyStatus } from "../capture/lifecycle";
import { auditEvent } from "../lib/audit";
import type { CloseNote } from "../capture/duplicate";
import type { Identity } from "../lib/identity";
import { unreadLockerSql } from "../lib/lockers";
import { readableWorkspaces } from "../lib/scope";
import { STORED_DATA_NOTICE, storedLine } from "../lib/stored-data";
import { teamRefusal } from "../lib/team-policy";
import { textAtSql } from "../memory/entry-columns";
import { currentValidityAt, EFFECTIVE_FROM, formatValidityDate, SQL_NOW_MS, updateEntryValidity } from "../memory/validity";
import { changesOf, Params } from "../memory/versions";
import { notHeldSqlFor } from "../quarantine/tags";
import { askContradiction, type Verdict } from "./ask";

/**
 * "These two notes may disagree" (NOTICE_CONTRADICTIONS, off by default). A save queues the pair, the night asks the model
 * about it, and Home shows it to somebody who may change both notes. Nothing here changes a note until that person answers.
 *
 * A row of note_clashes holds two ids and a verdict, never text. Everything else is read from the notes each time, so a pair
 * is gone from the list as soon as one of them is ended, held, moved to another locker or edited.
 */

/** Model calls in one night, for all lockers together. */
export const CONTRADICTIONS_PER_NIGHT = 20;
/** Written down together. They are asked one after the other, so that the check stops at its share of the daily limit and not five calls later. */
const GROUP = 5;
/** How many Home shows. The rest is a number. */
const SHOWN = 2;
/** A new pair without an answer by then is dropped. One whose answer could not be read has its other tries first. */
const WAIT_DAYS = 30;
/** So many answers in a row that cannot be read, and the pair is dropped. */
const UNREADABLE_MAX = 3;

const live = (e: string) =>
  `${currentValidityAt(e, SQL_NOW_MS)} AND ${e}.tags NOT LIKE '%"status:deprecated"%' AND ${notHeldSqlFor(e)} AND ${notWaitingSql(e)}`;
/** Pair `p` with its notes: `o` the older, `n` the newer. Always two notes of one locker, whatever has moved since. */
const PAIR_FROM =
  // scope-checked: n is held to the locker of o; who may see o is said by each statement below
  `note_clashes p
  JOIN entries o ON o.id = p.older_id
  JOIN entries n ON n.id = p.newer_id AND n.workspace_id = o.workspace_id
  WHERE ${live("o")} AND ${live("n")} AND NOT ${unreadLockerSql("o.workspace_id")}`;
/** Deleted for good. One in the trash can come back. */
const gone = (id: string) =>
  // validity: any: an ended note exists as well
  // scope-exempt: cron: only whether a note of the pair still exists anywhere, by id
  `(NOT EXISTS (SELECT 1 FROM entries e WHERE e.id = ${id}) AND NOT EXISTS (SELECT 1 FROM entries_trash t WHERE t.id = ${id}))`;
const EDITED_SINCE = `MAX(${textAtSql("o.")}, ${textAtSql("n.")}) > p.checked_at`;
/** Which texts these are: when each of the two last changed. */
const VERSION = `${textAtSql("o.")} || '-' || ${textAtSql("n.")}`;

/** Remember that this new note is very close to those older ones. Only a save does this, so a pair that was answered is never queued again. */
export async function queuePairs(env: Env, newerId: string, olderIds: readonly string[]): Promise<void> {
  await env.DB.prepare(
    `INSERT OR IGNORE INTO note_clashes (older_id, newer_id, queued_at) SELECT value, ?1, ?2 FROM json_each(?3)`,
  ).bind(newerId, Date.now(), JSON.stringify(olderIds)).run();
}

/** The nightly part. Returns how many pairs it asked about. */
export async function checkQueuedPairs(env: Env, limit = CONTRADICTIONS_PER_NIGHT): Promise<number> {
  const cfg = await resolveConfig(env);
  if (cfg.NOTICE_CONTRADICTIONS !== "on") return 0;
  const started = Date.now();
  await env.DB.prepare(
    `DELETE FROM note_clashes WHERE verdict = 'none' OR unreadable >= ${UNREADABLE_MAX} OR (verdict = '' AND unreadable = 0 AND queued_at < ?)
        OR ${gone("older_id")} OR ${gone("newer_id")}`,
  ).bind(started - WAIT_DAYS * 86_400_000).run();
  // The lockers take turns, so that one with a long queue does not use up everybody's night.
  const { results } = await env.DB.prepare(
    // scope-exempt: cron: every locker's pairs, each of two notes in one locker (PAIR_FROM)
    `SELECT id, older, newer FROM (
       SELECT p.id AS id, o.content AS older, n.content AS newer, p.checked_at AS tried, p.queued_at AS queued,
              ROW_NUMBER() OVER (PARTITION BY o.workspace_id ORDER BY p.checked_at, p.queued_at, p.id) AS turn
         FROM ${PAIR_FROM} AND (p.verdict = '' OR (p.verdict = 'clash' AND ${EDITED_SINCE})))
      ORDER BY turn, tried, queued, id LIMIT ?`,
  ).bind(limit).all<{ id: number; older: string; newer: string }>();

  let asked = 0;
  for (let i = 0; i < results.length; i += GROUP) {
    const group = results.slice(i, i + GROUP);
    const verdicts: Verdict[] = [];
    for (const pair of group) {
      verdicts.push(await askContradiction(env, cfg, pair.older, pair.newer));
      if (verdicts.at(-1) === "paused") break;
    }
    const of = (...which: Verdict[]) => JSON.stringify(group.filter((_, k) => which.includes(verdicts[k])).map((pair) => pair.id));
    // "none" is only for the texts that were read: a pair that was edited meanwhile is asked about again.
    // scope-exempt: cron: only whether a note of the pair was edited, by id
    // validity: any: an ended one is not asked about anyway
    const editedMeanwhile = `EXISTS (SELECT 1 FROM entries e WHERE e.id IN (note_clashes.older_id, note_clashes.newer_id) AND ${textAtSql("e.")} > ?1)`;
    // Without a verdict a new pair waits on, behind those that were never asked, and an edited one stays as it was: off the list,
    // and asked again. `started`, so that an edit made meanwhile counts as later. Somebody may have said by now that both are fine.
    await env.DB.prepare(
      `UPDATE note_clashes SET
          verdict = CASE WHEN id IN (SELECT value FROM json_each(?2)) THEN 'clash' WHEN id IN (SELECT value FROM json_each(?3)) AND NOT ${editedMeanwhile} THEN 'none' ELSE verdict END,
          checked_at = CASE WHEN verdict = 'clash' AND id IN (SELECT value FROM json_each(?5)) THEN checked_at ELSE ?1 END,
          unreadable = CASE WHEN id IN (SELECT value FROM json_each(?4)) THEN unreadable + 1 WHEN id IN (SELECT value FROM json_each(?5)) THEN unreadable ELSE 0 END
        WHERE id IN (SELECT value FROM json_each(?6)) AND verdict <> 'fine'`,
    ).bind(started, of("clash"), of("none"), of("unreadable"), of("unreadable", "failed"), of("clash", "none", "unreadable", "failed")).run();
    asked += verdicts.filter((v) => v !== "paused").length;
    if (verdicts.includes("paused")) break;
  }
  return asked;
}

/** What the answer to a save says to the AI app, after everything else in it. The words of the older note come last and are marked as data. */
export function closeNoteText(close: CloseNote, timezone: string): string {
  return ` An older memory in the same locker is very close to this one (ID: ${close.id}, saved ${formatValidityDate(close.created_at, timezone)}). `
    + "If the two do not agree, ask the user which one is right. Only after they answer, end the wrong one with update (valid_until) or set_status (deprecated). If both are fine, do nothing.\n"
    + `${STORED_DATA_NOTICE}\n${storedLine(close.content, 200)}`;
}

interface PairNote { id: string; content: string; created_at: number }
export interface OpenPair { id: number; version: string; older: PairNote; newer: PairNote }

const PAIR_COLUMNS = `p.id, ${VERSION} AS version, o.workspace_id, o.id AS older_id, o.content AS older, o.created_at AS older_at, n.id AS newer_id, n.content AS newer, n.created_at AS newer_at`;
interface PairRow { id: number; version: string; workspace_id: string; older_id: string; older: string; older_at: number; newer_id: string; newer: string; newer_at: number }
/** The pair as an answer shows it, noted for the access log. */
function shown(identity: Identity, r: PairRow, refused = false): OpenPair {
  noteRead(identity, [r.older_id, r.newer_id].map((id) => ({ id, workspace_id: r.workspace_id })), { refused });
  return {
    id: r.id, version: r.version,
    older: { id: r.older_id, content: r.older, created_at: r.older_at },
    newer: { id: r.newer_id, content: r.newer, created_at: r.newer_at },
  };
}

/** Pairs this person may decide: in a locker they read, both notes theirs to change (an admin: any), and the locker's rules let them do it now. */
function decidable(identity: Identity): { sql: string; bindings: unknown[] } {
  const lockers = readableWorkspaces(identity).filter((ws) => !teamRefusal(identity, ws, "edit"));
  const mine = (e: string) => `(o.workspace_id = ? OR ${e}.actor_id = ?)`;
  return {
    sql: `o.workspace_id IN (SELECT value FROM json_each(?))${identity.role === "admin" ? "" : ` AND ${mine("o")} AND ${mine("n")}`}`,
    bindings: [JSON.stringify(lockers), ...(identity.role === "admin" ? [] : [identity.personalWorkspaceId, identity.userId, identity.personalWorkspaceId, identity.userId])],
  };
}

/** For Home. The caller has seen that the setting is on. */
export async function openPairs(env: Env, identity: Identity): Promise<{ total: number; items: OpenPair[] }> {
  const may = decidable(identity);
  const { results } = await env.DB.prepare(
    // scope-checked: decidable() keeps o to the lockers this person reads, and PAIR_FROM keeps n to the locker of o
    `SELECT ${PAIR_COLUMNS}, COUNT(*) OVER () AS total
       FROM ${PAIR_FROM} AND p.verdict = 'clash' AND NOT ${EDITED_SINCE} AND ${may.sql}
      ORDER BY n.created_at DESC, p.id LIMIT ${SHOWN}`,
  ).bind(...may.bindings).all<PairRow & { total: number }>();
  return { total: results[0]?.total ?? 0, items: results.map((r) => shown(identity, r)) };
}

export const PAIR_ANSWERS = ["newer", "older", "both", "ask_again"] as const;
export type PairAnswer = (typeof PAIR_ANSWERS)[number];
export type AnswerResult = { ok: true; retired?: string } | { ok: false; status: number; error: string; code: string; pair?: OpenPair };

/**
 * A person's answer. "newer" ends the older note on the day the newer one starts, "older" marks the newer one as not to be
 * used: both are ordinary changes of that one note, which POST /undo takes back. "both" is never asked about again, and
 * "ask_again" is its undo.
 *
 * `version` is that of the pair the person read. If a text changed since, nothing is done and they get the pair as it is now.
 * Their answer to that counts at once, also before the night has asked again: they read what the model has not.
 */
export async function answerPair(env: Env, ctx: ExecutionContext, identity: Identity, id: number, answer: PairAnswer, version?: string): Promise<AnswerResult> {
  const closed: AnswerResult = { ok: false, status: 409, error: "There is nothing to decide here any more.", code: "changed" };
  const may = decidable(identity);
  const pair = await env.DB.prepare(
    // scope-checked: as in openPairs
    `SELECT ${PAIR_COLUMNS}, ${EFFECTIVE_FROM("o")} AS older_from, ${EFFECTIVE_FROM("n")} AS newer_from
       FROM ${PAIR_FROM} AND p.id = ? AND p.verdict = ? AND ${may.sql}`,
  ).bind(id, answer === "ask_again" ? "fine" : "clash", ...may.bindings)
    .first<PairRow & { older_from: number; newer_from: number }>();
  if (!pair) return closed;
  if (answer !== "ask_again" && version !== pair.version) {
    return { ok: false, status: 409, error: "One of these notes has changed since you read it, so nothing was done. Read both again.", code: "changed", pair: shown(identity, pair, true) };
  }

  // Asked again in each write: the pair is still open and both texts are those that were read. An edit or somebody else's answer in between then counts.
  // scope-checked: the pair was read above within what this person may decide
  const asRead = (p: Params) => `EXISTS (SELECT 1 FROM ${PAIR_FROM} AND p.id = ${p.add(id)} AND p.verdict = 'clash' AND ${VERSION} = ${p.add(pair.version)})`;
  if (answer === "both" || answer === "ask_again") {
    const [from, to] = answer === "both" ? ["clash", "fine"] : ["fine", "clash"];
    const p = new Params();
    const sql = `UPDATE note_clashes SET verdict = ${p.add(to)} WHERE id = ${p.add(id)} AND verdict = ${p.add(from)}${answer === "both" ? ` AND ${asRead(p)}` : ""}`;
    const done = await env.DB.prepare(sql).bind(...p.values()).run();
    return changesOf(done) ? { ok: true } : closed;
  }
  const cfg: Readonly<Config> = await resolveConfig(env);
  const change = { actorId: identity.userId, channel: "rest" as const };
  if (answer === "newer") {
    const now = Date.now();
    const until = pair.newer_from > pair.older_from && pair.newer_from <= now ? pair.newer_from : now;
    const done = await updateEntryValidity(env, pair.older_id, { until }, change, cfg, pair.workspace_id, ctx, asRead);
    return done.status === "updated" ? { ok: true, retired: pair.older_id } : closed;
  }
  const done = await applyStatus(pair.newer_id, "deprecated", env, change, cfg, pair.workspace_id, ctx, asRead);
  if (done.status === "reembed_failed") return { ok: false, status: 502, error: "Could not change the note: re-indexing failed. Nothing changed. Try again.", code: "search_unavailable" };
  if (done.status !== "ok") return closed;
  auditEvent(env, ctx, { id: done.eventId, entryId: pair.newer_id, actorId: identity.userId, event: "status_changed", payload: { status: "deprecated", channel: "rest" } });
  return { ok: true, retired: pair.newer_id };
}
