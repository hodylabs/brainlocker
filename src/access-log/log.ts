/**
 * Who read or searched, when the owner has turned it on (src/lib/organization-settings.ts).
 *
 * Two wrappers and one call. `withAccessLog` is around every MCP tool (src/mcp/server.ts) and every dashboard route
 * (src/routes/index.ts); `noteRead` is called where rows are read for an answer, and does nothing outside a wrapper. So a
 * request writes at most one row, once its answer is ready, and only for what it returned.
 * test/integration/access-log.test.ts lists every tool and route.
 *
 * A row of access_events is never changed after it is written: the log delivery reads them by id. Its two lists:
 *   workspace_ids  ["team-1", "personal"]: the lockers it covered. MY_LOCKER stands for anybody's My Locker, never its ID.
 *   entry_ids      ["a", "b", null, "c"]: the notes of each of those lockers in the same order, a null between two lockers,
 *                  and always none for My Locker. [] with a count when only the number is known or kept: an export, skills,
 *                  more than MAX_IDS. Fewer than the count: the others are requests to share a note that is still private.
 *   count          every note in the answer, those in My Locker too.
 *   words          the search words, or "": only when the owner asked for them and My Locker was not searched.
 * The locker is the one the note was in when it was read. A note shared later stays out of the rows from before.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Env } from "../env";
import type { Identity } from "../lib/identity";
import { organizationSettings } from "../lib/organization-settings";
import { isCompanyWorkspace, KEY_HAS_NO_PERSONAL_LOCKER } from "../lib/scope";
import { detectSecret } from "../secrets/detect";

export const MY_LOCKER = "personal";
export const ACCESS_ACTIONS = ["searched", "read", "exported"] as const;
export type AccessAction = (typeof ACCESS_ACTIONS)[number];
type Channel = "mcp" | "dashboard" | "script";

// A page of 100 rows with this many each still fits one bound value of D1 (src/access-log/routes.ts).
const MAX_IDS = 200;
const MAX_WORDS = 500;

interface Reading {
  identity: Identity;
  action: AccessAction;
  /** Locker, or MY_LOCKER, to the notes read there. The IDs under MY_LOCKER are only counted. */
  lockers: Map<string, Set<string>>;
  /** Notes with no ID to keep. */
  unnamed: number;
  words: string;
  /** Said by the one refusal that shows notes, so that it is logged too. */
  refused?: boolean;
}
const current = new AsyncLocalStorage<{ reading?: Reading }>();

/** The notes of each locker of a row, in the order of workspace_ids, or null when only their number was kept. */
export function notesByLocker(row: { entry_ids: string; count: number }): string[][] | null {
  const ids = JSON.parse(row.entry_ids) as (string | null)[];
  if (!ids.length && row.count) return null;
  const lockers: string[][] = [[]];
  for (const id of ids) id === null ? lockers.push([]) : lockers[lockers.length - 1].push(id);
  return lockers;
}

/** How many notes a row is about, for somebody who must not learn how many are in a My Locker: only those of the shared lockers, or null when the row does not say. */
export function sharedCount(row: { workspace_ids: string; entry_ids: string; count: number }): number | null {
  const lockers = JSON.parse(row.workspace_ids) as string[];
  if (!lockers.includes(MY_LOCKER)) return row.count;
  if (lockers.length === 1) return null;
  return notesByLocker(row)?.reduce((sum, notes, i) => (lockers[i] === MY_LOCKER ? sum : sum + notes.length), 0) ?? null;
}

/**
 * Says that these rows are in the answer. `covered` names the lockers that were looked in, for a search, or for rows that
 * do not say where they are from (then give a number). A row without `id` is counted and not named. `refused`: the answer is a
 * refusal that shows these rows. Never fails the read.
 */
export function noteRead(
  identity: Identity | undefined,
  rows: readonly { id?: unknown; workspace_id?: unknown }[] | number,
  { action = "read", covered = [], words = "", refused = false }: { action?: AccessAction; covered?: readonly unknown[]; words?: string; refused?: boolean } = {},
): void {
  const call = current.getStore();
  if (!call || !identity) return;
  try {
    const reading: Reading = call.reading ??= { identity, action, lockers: new Map(), unnamed: 0, words };
    if (refused) reading.refused = true;
    const notesOf = (workspaceId: unknown) => {
      // Anything that is not one of the person's shared lockers counts as My Locker: nothing is said about it.
      const locker = isCompanyWorkspace(identity, workspaceId) ? workspaceId as string : MY_LOCKER;
      let notes = reading.lockers.get(locker);
      if (!notes) reading.lockers.set(locker, notes = new Set());
      return notes;
    };
    for (const workspaceId of covered) if (workspaceId !== KEY_HAS_NO_PERSONAL_LOCKER) notesOf(workspaceId);
    if (typeof rows === "number") reading.unnamed += rows;
    else for (const row of rows) {
      const notes = notesOf(row.workspace_id);
      if (row.id === undefined) reading.unnamed++;
      else notes.add(String(row.id));
    }
  } catch (e) {
    console.error("access log could not note a read (non-fatal):", e);
  }
}

async function write(env: Env, reading: Reading, channel: Channel, at: number, app?: () => Promise<string | undefined>): Promise<void> {
  const settings = await organizationSettings(env);
  if (settings.ACCESS_LOG !== "on") return;
  const lockers = [...reading.lockers];
  const shared = lockers.flatMap(([locker, notes]) => (locker === MY_LOCKER ? [] : [...notes]));
  const count = lockers.reduce((sum, [, notes]) => sum + notes.size, reading.unnamed);
  const named = shared.length <= MAX_IDS && (!reading.unnamed || (shared.length > 0 && !reading.lockers.has(MY_LOCKER)));
  const words = settings.ACCESS_LOG_WORDS === "on" && !reading.lockers.has(MY_LOCKER) && !detectSecret(reading.words)
    ? reading.words.slice(0, MAX_WORDS) : "";
  await env.DB.prepare(
    `INSERT INTO access_events (created_at, actor_id, action, channel, client, workspace_ids, entry_ids, words, count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    at, reading.identity.userId, reading.action, channel, (await app?.()) ?? "",
    JSON.stringify(lockers.map(([locker]) => locker)),
    JSON.stringify(named ? lockers.flatMap(([locker, notes], i) => [...(i ? [null] : []), ...(locker === MY_LOCKER ? [] : notes)]) : []),
    words, count,
  ).run();
}

/** Runs one tool call or request, and logs what it read if `answered` says the answer went out. Never waits for the log, and a failing log fails nothing. */
export async function withAccessLog<T>(
  env: Env, ctx: Pick<ExecutionContext, "waitUntil">, run: () => T | Promise<T>, answered: (answer: T) => boolean,
  mcp?: { app: () => Promise<string | undefined> },
): Promise<T> {
  const call: { reading?: Reading } = {};
  const answer = await current.run(call, run);
  const { reading } = call;
  if (!reading || !(reading.refused || answered(answer))) return answer;
  // A search that found nothing is still a search. Anything else that returned no note is nothing to log.
  if (reading.action !== "searched" && !reading.unnamed && ![...reading.lockers.values()].some((notes) => notes.size)) return answer;
  const { via } = reading.identity.auth;
  const channel = mcp ? "mcp" : via === "key" || reading.identity.userId === "export-token" ? "script" : "dashboard";
  ctx.waitUntil(write(env, reading, channel, Date.now(), mcp?.app).catch((e) => console.error("access log write failed (non-fatal):", e)));
  return answer;
}
