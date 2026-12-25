/**
 * The notification queue. A notice is first one 'fanout' row; when that is due it is split into
 * one row per delivery (one browser, one webhook, one address), and each of those is one outside
 * request that is retried on its own.
 *
 * How often a team is alerted is held by the fanout row's dedupe_key: one row per team and kind,
 * re-armed by the upsert below. next_at never moves earlier, and a claim moves it an hour ahead,
 * so a request that arrives within the hour updates the count and waits its turn.
 *
 * A run works on sets: every step is one statement for all its rows, because D1 limits how many
 * statements one invocation may run.
 */
import type { Env } from "../env";
import { OLD_ACCESS_EVENTS_SQL } from "../access-log/purge";
import { resolveConfig, type Config } from "../config";
import { D1_ROW_MAX_BYTES } from "../constants";
import { lockerClosedSql } from "../lib/lockers";
import { loadAddresses, sendEmailNotice } from "./email";
import { PARENTS_OF_SQL } from "../family/sql";
import { dashboardLink, safeLink } from "./link";
import { loadDevices, sendPush } from "./push";
import { notifySources, type NotifySources, type TeamRetention, type TeamWaiting } from "./sources";
import { describe } from "./text";
import { isFamilyNotice, type Notice, type SendResult, type TeamNotice, type TeamNoticeType } from "./types";
import { loadWebhooks, sendWebhook } from "./webhooks";
import { fetchesFor, type StreamKind } from "../siem/targets";
import { parseWarnings, WARNINGS_SQL, type WarningSettings } from "../warnings/known";
import { waitingNightSql } from "../runtime/night-summary";

const HOUR_MS = 3_600_000;
const REMINDER_AFTER_MS = 24 * HOUR_MS;
/** Just under an hour, so a run that starts a little early still finds it due. */
const RETRY_AFTER_MS = 55 * 60_000;
/** Longer than a send can take, so only a run that died loses its claim. */
const LEASE_MS = 2 * 60_000;
const MAX_ATTEMPTS = 5;
const KEEP_MS = 30 * 24 * HOUR_MS;
const ROWS_PER_READ = 50;
/** A slow receiver holds up only the few sent beside it. */
const PARALLEL_SENDS = 5;
/** What one request may send in the background, 10 seconds at worst. The hourly job sends the rest. */
const FIRST_TRY_FETCHES = 10;
const MAX_LISTED_FAILURES = 100;
const TEST_EVERY_MS = 60_000;

type Channel = "push" | "webhook" | "email";

/** The owner coming or going is queued by its own statement (visitNotice in src/people/lockers.ts). */
type Queued = Exclude<TeamNotice, { type: "owner_visit" }>;
/** A notice about waiting requests goes to a team's approvers; a result goes to named people. */
type AudienceOf<N extends Queued> = N extends { type: "approval_result" } ? { userIds: string[] } : { teamId: string };

/** A piece of SQL that is true or false, with a value for each `?` in it. */
export interface Condition { sql: string; bindings: unknown[] }

export interface NoticeOptions {
  /** Queue the notice only if this holds, for a batch whose own write can be refused. */
  onlyIf?: Condition;
  /**
   * Whether this request arrived in an empty queue, which starts the 24 hours to the reminder
   * again. As SQL it is read in the same batch as the request, so two at once cannot both miss it.
   */
  queueWasEmpty?: boolean | Condition;
}

interface OutboxRow { id: string; channel: "fanout" | Channel; target: string; payload: string; status: string; attempts: number }
interface Parsed { row: OutboxRow; notice: Notice }
/** What became of a row. `nextAt` only where the time its claim set is not right. */
interface Outcome { id: string; status: "sent" | "dropped" | "failed" | "pending"; error?: string; nextAt?: number }

/** Only the fields a notice has: whatever else the caller's object carried is never stored. */
function storedNotice(notice: Queued): Queued {
  const common = { teamId: notice.teamId, teamName: notice.teamName, url: safeLink(notice.url) };
  switch (notice.type) {
    case "approval_waiting": return { type: notice.type, count: notice.count, requesterName: notice.requesterName, ...common };
    case "approval_reminder": return { type: notice.type, count: notice.count, ...common };
    case "backup_failing": return { ...notice, url: common.url };
    case "leavers_on": return { type: notice.type, teamId: "", teamName: "", url: common.url };
    case "odd_activity": return { type: notice.type, id: notice.id, kind: notice.kind, personName: notice.personName, count: notice.count, at: notice.at, teamId: "", teamName: "", url: common.url, ...(notice.role && { role: notice.role }) };
    case "approval_result": return { type: notice.type, requestId: notice.requestId, result: notice.result, ...common };
    case "retention_set": return { type: notice.type, days: notice.days, from: notice.from, ...common };
  }
}

export const REARM =
  `DO UPDATE SET id = excluded.id, target = excluded.target, payload = excluded.payload, status = 'pending', attempts = 0,
     lease_until = NULL, last_error = NULL, created_at = excluded.created_at`;

/**
 * The statements that queue a notice, for the batch that saves what it reports. Put them after
 * that write. Then call sendSoon.
 *
 * A waiting request also queues its team's one reminder. A result is queued once per request. A locker's keeping time is
 * announced once an hour at most, as it is by then.
 */
export function noticeStatements<N extends Queued>(
  env: Env, notice: N, audience: AudienceOf<N>, options: NoticeOptions = {},
): D1PreparedStatement[] {
  const now = Date.now();
  const onlyIf = options.onlyIf ?? { sql: "1", bindings: [] };
  const wasEmpty = typeof options.queueWasEmpty === "object" ? options.queueWasEmpty : { sql: options.queueWasEmpty ? "1" : "0", bindings: [] };
  const queue = (stored: Queued, key: string, nextAt: number, conflict: string, bindings: unknown[] = []) => env.DB.prepare(
    `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at)
     SELECT ?, ?, 'fanout', ?, ?, 'pending', ?, ? WHERE (${onlyIf.sql})
     ON CONFLICT(dedupe_key) ${conflict}`,
  ).bind(crypto.randomUUID(), key, JSON.stringify(audience), JSON.stringify(stored), nextAt, now, ...onlyIf.bindings, ...bindings);

  const stored = storedNotice(notice);
  if (stored.type === "approval_result") return [queue(stored, `approval_result:${stored.requestId}`, now, "DO NOTHING")];
  const laterOnly = `${REARM}, next_at = MAX(notification_outbox.next_at, excluded.next_at)`;
  if (stored.type === "retention_set") return [queue(stored, `retention_set:${stored.teamId}`, now, laterOnly)];
  if (stored.type === "odd_activity") return [queue(stored, `odd_activity:${stored.id}`, now, "DO NOTHING")];
  if (stored.type === "leavers_on") return [queue(stored, stored.type, now, laterOnly)];
  if (stored.type === "backup_failing") return [queue(stored, stored.type, now, `${REARM}, next_at = excluded.next_at`)];
  const { teamId, teamName, count, url } = stored;
  const reminder = queue(
    { type: "approval_reminder", teamId, teamName, count, url }, `approval_reminder:${teamId}`, now + REMINDER_AFTER_MS,
    `${REARM}, next_at = excluded.next_at WHERE (${wasEmpty.sql}) OR notification_outbox.status IN ('dropped', 'failed')`, wasEmpty.bindings,
  );
  if (stored.type === "approval_reminder") return [reminder];
  return [
    queue(stored, `approval_waiting:${teamId}`, now, laterOnly),
    reminder,
  ];
}

/** noticeStatements in a batch of their own, for a change already saved. */
export async function enqueueNotice<N extends Queued>(env: Env, notice: N, audience: AudienceOf<N>, options?: NoticeOptions): Promise<void> {
  await env.DB.batch(noticeStatements(env, notice, audience, options));
}

/** One request has one allowance, however many notices it queues. */
const firstTries = new WeakMap<object, { budget: { fetchesLeft: number }; running: Promise<void> }>();

/** Try what is due right away, without making the request wait or fail. */
export function sendSoon(env: Env, ctx: Pick<ExecutionContext, "waitUntil">): void {
  const first = firstTries.get(ctx) ?? { budget: { fetchesLeft: FIRST_TRY_FETCHES }, running: Promise.resolve() };
  firstTries.set(ctx, first);
  // One after another, so a second call finds what was queued since and repeats nothing.
  first.running = first.running.then(() => drainOutbox(env, first.budget)).then(
    () => {}, (e) => console.error("notification failed (non-fatal):", e),
  );
  ctx.waitUntil(first.running);
}

const LOCKER_OPEN = `NOT ${lockerClosedSql("COALESCE(CASE WHEN json_valid(payload) THEN json_extract(payload, '$.teamId') END, '')")}`;

/** Takes the rows no other run has and whose locker is still open, and returns their IDs. Counts the attempt now, so a run that dies has used one. */
async function claim(env: Env, rows: OutboxRow[], waitMs: number): Promise<Set<string>> {
  if (!rows.length) return new Set();
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `UPDATE notification_outbox SET attempts = attempts + 1, next_at = ?2, lease_until = ?3
      WHERE id IN (SELECT value FROM json_each(?1)) AND status = 'pending' AND attempts < ?4 AND next_at <= ?5
        AND (lease_until IS NULL OR lease_until <= ?5) AND ${LOCKER_OPEN}
      RETURNING id`,
  ).bind(JSON.stringify(rows.map(r => r.id)), now + waitMs, now + LEASE_MS, MAX_ATTEMPTS, now).all<{ id: string }>();
  return new Set((results ?? []).map(r => r.id));
}

const record = (env: Env, outcomes: Outcome[]): D1PreparedStatement => env.DB.prepare(
  `UPDATE notification_outbox
      SET status = r.status, last_error = r.error, lease_until = NULL, next_at = COALESCE(r.next_at, notification_outbox.next_at)
     FROM (SELECT value ->> 0 AS id, value ->> 1 AS status, value ->> 2 AS error, value ->> 3 AS next_at FROM json_each(?)) r
    WHERE notification_outbox.id = r.id AND notification_outbox.status = 'pending'`,
).bind(JSON.stringify(outcomes.map(o => [o.id, o.status, o.error ?? null, o.nextAt ?? null])));

/** Tries twice: a send that is not recorded is sent again in an hour. Never throws, so the rest of the run goes on. */
async function save(env: Env, outcomes: Outcome[]): Promise<void> {
  if (!outcomes.length) return;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await record(env, outcomes).run();
      return;
    } catch (e) {
      console.error("notification result could not be saved (non-fatal):", e);
    }
  }
}

const failed = (row: OutboxRow, retry: boolean, error: string): Outcome =>
  ({ id: row.id, status: retry && row.attempts + 1 < MAX_ATTEMPTS ? "pending" : "failed", error });
/** Nothing went out, so the next notice for this team need not wait its hour. */
const dropped = (row: OutboxRow): Outcome => ({ id: row.id, status: "dropped", nextAt: Date.now() });

/** The answers about teams, and the settings, read once per run and only if needed. */
function remember(env: Env, sources: NotifySources) {
  /** Null for a team that is gone. */
  const teams = new Map<string, TeamWaiting | null>();
  const audiences = new Map<string, Record<TeamNoticeType, string[]>>();
  const retentions = new Map<string, TeamRetention | null>();
  const families = new Map<string, { name: string; parents: string[]; url: string } | null>();
  let config: Promise<Readonly<Config>> | undefined;
  const unknown = (known: Map<string, unknown>, ids: string[]) => [...new Set(ids)].filter(id => !known.has(id));
  return {
    config: () => config ??= resolveConfig(env),
    async teams(ids: string[]) {
      const ask = unknown(teams, ids);
      if (ask.length) {
        const found = await sources.waiting(env, ask);
        for (const id of ask) teams.set(id, found.get(id) ?? null);
      }
      return teams;
    },
    /** Null for a person who is no child here, or has no parent to tell. */
    async families(notices: Notice[]) {
      const ask = unknown(families, notices.filter(isFamilyNotice).map(n => n.childId));
      if (ask.length) {
        const { results } = await env.DB.prepare(PARENTS_OF_SQL).bind(JSON.stringify(ask)).all<{ id: string; name: string; parents: string }>();
        const url = safeLink(await dashboardLink(env, "#family"));
        for (const id of ask) families.set(id, null);
        for (const { id, name, parents } of results ?? []) families.set(id, { name, parents: JSON.parse(parents), url });
      }
      return families;
    },
    async audiences(ids: string[]) {
      const ask = unknown(audiences, ids);
      if (ask.length) {
        const found = await sources.audience(env, ask);
        for (const id of ask) audiences.set(id, found.get(id) ?? { approval_waiting: [], approval_reminder: [], backup_failing: [], odd_activity: [], leavers_on: [] });
      }
      return audiences;
    },
    async retentions(ids: string[]) {
      const ask = unknown(retentions, ids);
      if (ask.length) {
        const found = await sources.retention(env, ask);
        for (const id of ask) retentions.set(id, found.get(id) ?? null);
      }
      return retentions;
    },
  };
}
type Answers = ReturnType<typeof remember>;

const utf8 = new TextEncoder();
/** `rows` as JSON lists that each fit in one bound value: as few as possible, since each is a statement. A notice to everybody can need more than one. */
function jsonLists(rows: unknown[]): string[] {
  const lists: string[][] = [];
  let bytes = Infinity;
  for (const row of rows) {
    const json = JSON.stringify(row);
    const size = utf8.encode(json).length + 1; // and its comma
    if (bytes + size > D1_ROW_MAX_BYTES - 10_000) { lists.push([]); bytes = 0; }
    lists[lists.length - 1].push(json);
    bytes += size;
  }
  return lists.map((list) => `[${list.join(",")}]`);
}

/** Reads the rows' notices. A row that cannot be read, or whose last attempt died, is given up on without stopping the rest. */
function parse(rows: OutboxRow[], outcomes: Outcome[]): Parsed[] {
  return rows.flatMap((row): Parsed[] => {
    if (row.attempts >= MAX_ATTEMPTS) {
      outcomes.push({ id: row.id, status: "failed", error: "Stopped before an answer came" });
      return [];
    }
    try {
      return [{ row, notice: JSON.parse(row.payload) as Notice }];
    } catch {
      outcomes.push({ id: row.id, status: "failed", error: "Unreadable notice" });
      return [];
    }
  });
}

/** Every kind there is: the compiler asks for a new one here. */
const KINDS: Record<Notice["type"], true> = {
  approval_waiting: true, approval_reminder: true, approval_result: true, backup_failing: true, odd_activity: true,
  leavers_on: true, owner_visit: true, retention_set: true, family_alert: true, family_weekly: true,
};
/**
 * A newer version queued this one, and this version was put back after it or is still running beside it. It is tried again
 * later, by itself: what this version does know must not wait with it.
 */
const isUnknown = (notice: { type: string }): boolean => !Object.hasOwn(KINDS, notice.type);
const UNKNOWN = "This version does not know this kind of notice";

const teamNotices = (all: Parsed[]): TeamNotice[] => all.map(p => p.notice).filter((n): n is TeamNotice => !isFamilyNotice(n));

/**
 * The notice with the team's name, count and newest requester as they are now. Null when the team is gone or nothing is
 * waiting any more. A result needs only the team, odd activity and the owner's coming stay what they were, and a keeping time is told as it is.
 */
function current(notice: TeamNotice, teams: Map<string, TeamWaiting | null>, retentions: Map<string, TeamRetention | null>): TeamNotice | null {
  if (notice.type === "odd_activity" || notice.type === "leavers_on" || notice.type === "owner_visit") return notice;
  if (notice.type === "retention_set") {
    const now = retentions.get(notice.teamId);
    return now ? { ...notice, teamName: now.teamName, days: now.days, from: now.from } : null;
  }
  const team = teams.get(notice.teamId);
  if (!team || (notice.type !== "approval_result" && team.count === 0)) return null;
  const { teamName } = team;
  if (notice.type === "backup_failing") return notice;
  if (notice.type === "approval_result") return { ...notice, teamName };
  const count = team.count ?? notice.count;
  return notice.type === "approval_reminder"
    ? { ...notice, teamName, count }
    : { ...notice, teamName, count, requesterName: team.requesterName ?? notice.requesterName };
}

/** Whom it is for is asked of the team's roles (sources.audience): not a result, and not a keeping time or the owner's coming, which are for everybody in the locker. */
const toDeciders = (n: TeamNotice): n is Extract<TeamNotice, { type: TeamNoticeType }> => n.type !== "approval_result" && n.type !== "retention_set" && n.type !== "owner_visit";
const keeping = (all: Parsed[]): string[] => teamNotices(all).filter(n => n.type === "retention_set").map(n => n.teamId);

/** Splits due notices into their deliveries. The deliveries and the "done" marks land in one batch. Returns whether any were made. */
async function fanOut(env: Env, rows: OutboxRow[], answers: Answers): Promise<boolean> {
  const unusable: Outcome[] = [];
  const parsed = parse(rows, unusable);
  await save(env, unusable);
  const mine = await claim(env, parsed.map(p => p.row), HOUR_MS);
  const claimed = parsed.filter(p => mine.has(p.row.id));
  if (!claimed.length) return false;
  try {
    const teams = await answers.teams(teamNotices(claimed).map(n => n.teamId));
    const retentions = await answers.retentions(keeping(claimed));
    const families = await answers.families(claimed.map(p => p.notice));
    const outcomes: Outcome[] = [];
    const live: Parsed[] = [];
    for (const { row, notice } of claimed) {
      if (isUnknown(notice)) { outcomes.push(failed(row, true, UNKNOWN)); continue; }
      if (isFamilyNotice(notice)) {
        const family = families.get(notice.childId);
        if (family) live.push({ row, notice: { ...notice, childName: family.name, url: family.url } });
        else outcomes.push(dropped(row));
        continue;
      }
      const now = current(notice, teams, retentions);
      if (now) live.push({ row, notice: now });
      else outcomes.push(dropped(row));
    }
    const toTeams = teamNotices(live).filter(toDeciders).map(n => n.teamId);
    const audiences = await answers.audiences(toTeams);
    const people = live.map(({ row, notice }) => isFamilyNotice(notice) ? families.get(notice.childId)!.parents
      : notice.type === "retention_set" ? retentions.get(notice.teamId)!.people
      : notice.type === "approval_result" || notice.type === "owner_visit"
      ? (JSON.parse(row.target) as { userIds: string[] }).userIds
      : audiences.get(notice.teamId)![notice.type]);
    const everyone = [...new Set(people.flat())];
    const devices = await loadDevices(env, "user", everyone);
    const addresses = everyone.length ? await loadAddresses(env, await answers.config(), everyone) : new Map<string, string>();
    // Results are left out: they are between the team and the author, not for a channel others read. So is how long notes are kept.
    const webhooks = await loadWebhooks(env, "team", toTeams);

    const deliveries: string[][] = [];
    const replaced: string[] = [];
    for (const [i, { row, notice }] of live.entries()) {
      const targets: [Channel, string][] = [
        ...devices.filter(d => people[i].includes(d.user_id)).map((d): [Channel, string] => ["push", d.id]),
        ...people[i].filter(id => addresses.has(id)).map((id): [Channel, string] => ["email", id]),
      ];
      const toTeam = !isFamilyNotice(notice) && toDeciders(notice);
      if (toTeam) targets.push(...webhooks.filter(h => h.team_id === notice.teamId).map((h): [Channel, string] => ["webhook", h.id]));
      if (!targets.length) { outcomes.push(dropped(row)); continue; }
      const payload = JSON.stringify(notice);
      for (const [channel, target] of targets) deliveries.push([crypto.randomUUID(), `${row.id}:${channel}:${target}`, channel, target, payload, row.id]);
      // A warning says nothing about an older one, which may be about somebody else.
      if (toTeam ? notice.type !== "odd_activity" : notice.type === "retention_set") replaced.push(`${notice.type}:${(notice as TeamNotice).teamId}`);
      outcomes.push({ id: row.id, status: "sent" });
    }
    const now = Date.now();
    await env.DB.batch([
      ...(deliveries.length ? [
        // An older alert still being retried says less than this one. Left alone, an outage would end in a burst.
        env.DB.prepare(
          `UPDATE notification_outbox SET status = 'dropped' WHERE status = 'pending' AND channel <> 'fanout' AND (lease_until IS NULL OR lease_until <= ?)
              AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.type') || ':' || json_extract(payload, '$.teamId') END
                  IN (SELECT value FROM json_each(?))`,
        ).bind(now, JSON.stringify(replaced)),
        // Only while the notice itself is still queued: a team deletion that landed after the reads above took it
        // out (claimTeamDeletion), and its deliveries must not appear after that, sent from what this run read before.
        ...jsonLists(deliveries).map((list) => env.DB.prepare(
          `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at)
           SELECT value ->> 0, value ->> 1, value ->> 2, value ->> 3, value ->> 4, 'pending', ?1, ?1 FROM json_each(?2)
            WHERE EXISTS (SELECT 1 FROM notification_outbox o WHERE o.id = value ->> 5)
           ON CONFLICT(dedupe_key) DO NOTHING`,
        ).bind(now, list)),
      ] : []),
      record(env, outcomes),
    ]);
    return deliveries.length > 0;
  } catch (e) {
    console.error("notifications could not be split into deliveries (non-fatal):", e);
    await save(env, claimed.map(({ row }) => failed(row, true, "Internal error")));
    return false;
  }
}

type Send = () => Promise<SendResult | "gone">;

/** How to send each row, or null when nobody should get it any more: asked again now, because a retry can be hours old. */
async function plan(env: Env, parsed: Parsed[], answers: Answers): Promise<(Send | null)[]> {
  const targets = (channel: Channel) => parsed.filter(p => p.row.channel === channel).map(p => p.row.target);
  const teams = await answers.teams(teamNotices(parsed).map(n => n.teamId));
  const retentions = await answers.retentions(keeping(parsed));
  const families = await answers.families(parsed.map(p => p.notice));
  const audiences = await answers.audiences(
    teamNotices(parsed.filter(p => p.row.channel !== "webhook")).filter(toDeciders).map(n => n.teamId));
  const devices = new Map((await loadDevices(env, "device", targets("push"))).map(d => [d.id, d]));
  const webhooks = new Map((await loadWebhooks(env, "id", targets("webhook"))).map(h => [h.id, h]));
  const toEmail = targets("email");
  const config = toEmail.length ? await answers.config() : null;
  const addresses = config ? await loadAddresses(env, config, toEmail) : new Map<string, string>();
  const key = ({ row, notice }: Parsed) => `${isFamilyNotice(notice) ? notice.childId : notice.teamId}:${row.channel}:${row.target}`;
  const reminded = new Set(parsed.filter(p => p.notice.type === "approval_reminder").map(key));

  return parsed.map((p): Send | null => {
    const { row } = p;
    const device = devices.get(row.target);
    const userId = row.channel === "push" ? device?.user_id : row.target;
    const sendTo = (notice: Notice): Send | null => {
      if (device) return () => sendPush(env, device, notice);
      const address = userId && addresses.get(userId);
      return address && config ? () => sendEmailNotice(env, config, address, notice, row.id) : null;
    };
    if (isFamilyNotice(p.notice)) {
      const parents = families.get(p.notice.childId)?.parents;
      return userId && parents?.includes(userId) ? sendTo(p.notice) : null;
    }
    // It can have waited for days, for a retry or a closed locker: say what is true now. Only a retry with the same news
    // keeps its exact words, so a provider that got the first try recognises it.
    const now = current(p.notice, teams, retentions);
    if (!now) return null;
    const notice = row.attempts > 0 && describe({ ...now, teamName: p.notice.teamName } as TeamNotice) === describe(p.notice) ? p.notice : now;
    // The reminder going out beside it says the same.
    if (notice.type === "approval_waiting" && reminded.has(key(p))) return null;
    if (row.channel === "webhook") {
      const hook = webhooks.get(row.target);
      return hook?.team_id === notice.teamId ? () => sendWebhook(env, hook, notice, row.id) : null;
    }
    if (!userId) return null;
    if (notice.type === "retention_set" ? !retentions.get(notice.teamId)!.people.includes(userId) : toDeciders(notice) && !audiences.get(notice.teamId)![notice.type].includes(userId)) return null;
    return sendTo(notice);
  });
}

async function deliver(env: Env, rows: OutboxRow[], budget: { fetchesLeft: number }, answers: Answers): Promise<{ sent: number; failed: number }> {
  const total = { sent: 0, failed: 0 };
  // Without an allowance nothing can be sent, so nothing is looked up.
  if (!rows.length || budget.fetchesLeft <= 0) return total;
  const settled: Outcome[] = [];
  const all = parse(rows, settled);
  const take = (some: OutboxRow[]) => claim(env, some, RETRY_AFTER_MS).catch((e): Set<string> => {
    console.error("notifications could not be claimed (non-fatal):", e);
    return new Set();
  });
  // They make no request, so they take nothing from the allowance.
  const later = await take(all.filter(p => isUnknown(p.notice)).map(p => p.row));
  settled.push(...all.filter(p => later.has(p.row.id)).map(p => failed(p.row, true, UNKNOWN)));
  const parsed = all.filter(p => !isUnknown(p.notice));
  total.failed += settled.length;
  const sends = parsed.length ? await plan(env, parsed, answers) : [];
  const due: { row: OutboxRow; send: Send }[] = [];
  for (const [i, send] of sends.entries()) {
    if (send) due.push({ row: parsed[i].row, send });
    else settled.push(dropped(parsed[i].row));
  }
  await save(env, settled);

  const ended: string[] = [];
  while (due.length && budget.fetchesLeft > 0) {
    const group = due.splice(0, Math.min(PARALLEL_SENDS, budget.fetchesLeft));
    const mine = await take(group.map(g => g.row));
    const claimed = group.filter(g => mine.has(g.row.id));
    budget.fetchesLeft -= claimed.length;
    await save(env, await Promise.all(claimed.map(async ({ row, send }): Promise<Outcome> => {
      const result = await send().catch((e): SendResult => {
        console.error("notification could not be sent (non-fatal):", e);
        return { ok: false, retry: true, error: "Internal error" };
      });
      if (result === "gone") {
        ended.push(row.target);
        return dropped(row);
      }
      if (result.ok) {
        total.sent++;
        return { id: row.id, status: "sent" };
      }
      total.failed++;
      return failed(row, result.retry, result.error);
    })));
  }
  if (ended.length) {
    await env.DB.prepare(`DELETE FROM push_subscriptions WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ended)).run()
      .catch((e) => console.error("ended push subscriptions could not be removed (non-fatal):", e));
  }
  return total;
}

const FINISHED = `status IN ('sent', 'dropped', 'failed') AND next_at <=`;

/**
 * What is due, notices before deliveries, and one finished row past its time if there is any. One call, with whether a log stream, the backup to own storage or a warning is on.
 * A notice about a closed locker is left in the queue: it goes out once the locker opens, if it is still true then.
 */
async function readDue(env: Env, budget: DrainBudget): Promise<OutboxRow[]> {
  const now = Date.now();
  const columns = `id, channel, target, payload, status, attempts`;
  const due = env.DB.prepare(
    `SELECT * FROM (SELECT ${columns} FROM notification_outbox
        WHERE status = 'pending' AND next_at <= ?1 AND (lease_until IS NULL OR lease_until <= ?1)
          AND ${LOCKER_OPEN}
        ORDER BY channel = 'fanout' DESC, next_at LIMIT ${ROWS_PER_READ})
     UNION ALL
     SELECT * FROM (SELECT ${columns} FROM notification_outbox WHERE ${FINISHED} ?2 LIMIT 1)`,
  ).bind(now, now - KEEP_MS);
  const all = await env.DB.batch<any>([due, env.DB.prepare(
    `SELECT (SELECT json_group_array(kind) FROM log_streams WHERE enabled = 1) AS streams, EXISTS (SELECT 1 FROM backup_storage WHERE run_id <> '' OR next_at <= ?1) AS backup,
            ${WARNINGS_SQL} AS warnings, ${OLD_ACCESS_EVENTS_SQL} AS old_access_events,
            ${waitingNightSql("?1")} AS night`,
  ).bind(now)]).catch(() => null);
  // Just updated, and no request has made those tables yet: the notices go out all the same.
  if (!all) return (await due.all<OutboxRow>()).results ?? [];
  const rows = (all[0].results ?? []) as OutboxRow[];
  const on = all[1].results?.[0] ?? {};
  const streams = JSON.parse(on.streams ?? "[]") as StreamKind[];
  budget.streamsOn = streams.length > 0;
  budget.oldAccessEvents = !!on.old_access_events;
  budget.backupOn = !!on.backup;
  budget.night = on.night ?? undefined;
  budget.warnings = parseWarnings(on.warnings);
  budget.kept = {
    notices: Math.min(NOTICES_KEPT, rows.filter(r => r.status === "pending").length),
    // One more, for the error report of a part before them: else the last stream has nothing for as long as that part fails.
    streams: streams.length && streams.reduce((n, kind) => n + fetchesFor(kind), 1), backup: on.backup ? BACKUP_KEPT : 0,
  };
  return rows;
}

/** Outside requests an hour that nothing before them may take: three notices, and a part of a backup with its manifest. With three streams at most 12, and the largest sync (35, Notion) with its error report leaves 14, or 12 after a night that went first. */
const NOTICES_KEPT = 3;
const BACKUP_KEPT = 2;

/** The drain's read, done before push has its share: it says what is on and what has to be kept for it. The drain then does not read again. */
export async function readAhead(env: Env, budget: DrainBudget): Promise<void> {
  budget.due = await readDue(env, budget);
}

/**
 * Set by the drain: `streamsOn`, whether the activity log goes to a SIEM, `oldAccessEvents`, whether the access log may
 * have rows to delete, `backupOn`, whether the backup to own storage has something to do, `warnings`, which warnings are on, and `night`, a nightly maintenance that was ended halfway. Asked in the same call, so the hourly run pays nothing more to learn it has none.
 * `kept` is what the hourly run holds back for each of them (src/runtime/hourly.ts), so a busy sync and push do not leave them without a turn for days.
 */
export interface DrainBudget {
  fetchesLeft: number; streamsOn?: boolean; oldAccessEvents?: boolean; backupOn?: boolean; warnings?: WarningSettings; night?: string;
  kept?: { notices: number; streams: number; backup: number }; due?: OutboxRow[];
}

/**
 * Send what is due, spending at most `budget.fetchesLeft` outside requests. What does not fit
 * stays due and loses no attempt. With an empty queue this is one read.
 */
export async function drainOutbox(
  env: Env, budget: DrainBudget, sources: NotifySources = notifySources,
): Promise<{ sent: number; failed: number }> {
  const answers = remember(env, sources);
  let rows = budget.due ?? await readDue(env, budget);
  budget.due = undefined;
  if (rows.some(r => r.status !== "pending")) {
    await env.DB.prepare(`DELETE FROM notification_outbox WHERE ${FINISHED} ?`).bind(Date.now() - KEEP_MS).run()
      .catch((e) => console.error("old notifications could not be deleted (non-fatal):", e));
  }
  const notices = rows.filter(r => r.status === "pending" && r.channel === "fanout");
  if (notices.length && await fanOut(env, notices, answers)) rows = await readDue(env, budget);
  return deliver(env, rows.filter(r => r.status === "pending" && r.channel !== "fanout"), budget, answers);
}

/** Notices that were given up on, for these teams. */
export async function listFailures(env: Env, teamIds: string[]) {
  const { results } = await env.DB.prepare(
    `SELECT id, channel, payload, attempts, last_error, created_at FROM notification_outbox
      WHERE status = 'failed' AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.teamId') END IN (SELECT value FROM json_each(?))
      ORDER BY created_at DESC LIMIT ${MAX_LISTED_FAILURES}`,
  ).bind(JSON.stringify(teamIds)).all<{ id: string; channel: string; payload: string; attempts: number; last_error: string; created_at: number }>();
  return (results ?? []).map(r => {
    const notice = JSON.parse(r.payload) as TeamNotice;
    return {
      id: r.id, channel: r.channel, type: notice.type, team: { id: notice.teamId, name: notice.teamName },
      error: r.last_error, attempts: r.attempts, created_at: r.created_at,
    };
  });
}

/**
 * One test a minute for each person's address, or each webhook, decided by the write itself. The row it leaves
 * is never sent, and recordTest turns a webhook's into its last result.
 */
export async function mayTest(env: Env, channel: "email" | "webhook", target: string): Promise<boolean> {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at)
     VALUES (?1, ?5 || '_test:' || ?2, ?5, ?2, '{}', 'dropped', ?3, ?4)
     ON CONFLICT(dedupe_key) DO UPDATE SET next_at = excluded.next_at, created_at = excluded.created_at WHERE notification_outbox.next_at <= ?4
     RETURNING id`,
  ).bind(crypto.randomUUID(), target, now + TEST_EVERY_MS, now, channel).all();
  return (results ?? []).length > 0;
}

export async function recordTest(env: Env, webhookId: string, result: SendResult): Promise<void> {
  await env.DB.prepare(`UPDATE notification_outbox SET status = ?, last_error = ? WHERE dedupe_key = 'webhook_test:' || ?`)
    .bind(result.ok ? "sent" : "failed", result.ok ? null : result.error, webhookId).run();
}
