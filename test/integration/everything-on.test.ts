/**
 * All of the optional parts at once on one install, on the free plan: does each still get its turn when the ones before it
 * have more to do than a run allows, does one that fails leave the others alone, and does it cost nothing when all is off.
 * test/helpers/everything-on.ts makes the install. With EVAL_WORKERD=1 the same runs against a real local D1.
 */
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
// The real sign-in library and the real MCP transport, so a tool call is one.
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
vi.mock("agents/mcp", async () => {
  const dir = resolve(import.meta.dirname, "../../node_modules/agents/dist");
  const file = readdirSync(dir).find((f) => f.startsWith("handler-stateless-") && f.endsWith(".js"))!;
  const real = await import(/* @vite-ignore */ resolve(dir, file));
  const make = real.createStatelessMcpHandler ?? real.t;
  return { createLegacyMcpHandler: (server: unknown, opts?: unknown) => make(() => server, opts) };
});
import { alertNewApp } from "../../src/family/alerts";
import { runBackup } from "../../src/backup/run";
import { enqueueNotice, readAhead, type DrainBudget } from "../../src/notify/outbox";
import { runNight } from "../../src/runtime/night";
import { deliverStreams } from "../../src/siem/deliver";
import { openD1 } from "../eval/d1";
import { DAY, DESIGN, FIELD, HOUR, makeEverything, OLD, type Everything } from "../helpers/everything-on";
import { cleanTemp } from "../helpers/tmp";

const HOURLY = "30 * * * *", NIGHTLY = "0 1 * * *";
const REAL = process.env.EVAL_WORKERD === "1";

let t: Everything;
let close: () => Promise<unknown>;
async function start(options: { on: boolean; family?: boolean; devices?: number; notes?: number }) {
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  const d1 = await openD1(REAL ? "workerd" : "sqlite");
  close = d1.close; // Also when the next line fails.
  t = await makeEverything({ ...options, db: d1.db });
  close = async () => { try { await t.w.close(); } finally { await d1.close(); } };
}
afterEach(async () => {
  await close?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(cleanTemp);

const one = async <T>(sql: string, ...args: unknown[]) => (await t.w.rows<T>(sql, ...args))[0];
const n = async (sql: string, ...args: unknown[]) => (await one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`, ...args)).n;
const to = (hosts: Record<string, number>, name: string) => Object.entries(hosts).filter(([host]) => host.startsWith(name)).reduce((sum, [, count]) => sum + count, 0);
/** A notice for one person with an address and no device: one email. */
const notice = (id: string) => enqueueNotice(
  t.w.env, { type: "approval_result", requestId: id, result: "approved", teamId: DESIGN, teamName: "Design", url: "https://brain.example" }, { userIds: [t.ada.id] });
/** A night, and what the hourly run does of it half an hour later: the part that is only there when its setting is on. */
async function wholeNight() {
  await t.cron(NIGHTLY);
  const place = await one<{ value: string }>(`SELECT value FROM sign_in_state WHERE name = 'NIGHT' AND json_extract(value, '$.part') IS NOT NULL`);
  const work: Promise<unknown>[] = [];
  if (place) await runNight(t.w.env, { waitUntil: (p: Promise<unknown>) => { work.push(p); } } as unknown as ExecutionContext, place.value);
  await Promise.all(work);
}
const oldReads = (count: number) => t.fill("access_events", Array.from({ length: count }, (_, i) => (
  { created_at: Date.now() - 40 * DAY + i, actor_id: t.ada.id, action: "search", channel: "api", client: "", workspace_ids: "[]", entry_ids: "[]", words: "", count: 1 })));
/** What switching everything on left to send is not what these tests are about. */
async function quiet() {
  await t.w.run(`DELETE FROM notification_outbox`);
  await t.w.run(`UPDATE users SET email = 'ada@example.com' WHERE id = ?`, t.ada.id);
  await t.w.run(`UPDATE log_streams SET admin_cursor = (SELECT MAX(rowid) FROM admin_events), note_cursor = COALESCE((SELECT MAX(rowid) FROM entry_events), 0), access_cursor = COALESCE((SELECT MAX(rowid) FROM access_events), 0)`);
  t.sent.length = 0;
}

describe("many hours in a row, each with more to do than one run may", () => {
  it("gives every part its turn", async () => {
    await start({ on: true, family: true, devices: 20 });
    await quiet();
    await oldReads(1200);
    // A backup that is in the middle: one part is out, and no manifest.
    await runBackup(t.w.env, { fetchesLeft: 1 });
    expect(await n(`backup_storage WHERE run_id <> ''`)).toBe(1);
    expect(t.sent.map(s => s.host)).toEqual(["s3.example.com"]);
    t.sent.length = 0;
    let now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    let alerted = 0;
    const backups: number[] = [];
    for (let hour = 1; hour <= 72; hour++) {
      vi.setSystemTime(now += HOUR);
      // The sync has more than it may fetch, always. Three notes fall due for twenty devices: 60 to send.
      await t.w.run(`UPDATE entries SET when_at = ? WHERE id LIKE 'due-%'`, now - 60_000);
      // Three hours, one of them that of a backup, bring more notices and more of the activity log than there is room for.
      const burst = hour >= 23 && hour <= 25;
      for (let i = 0; i < (burst ? 12 : 1); i++) await notice(`r${hour}-${i}`);
      if (hour === 5) await alertNewApp(t.w.env, t.kid.id);
      await t.fill("admin_events", Array.from({ length: burst ? 300 : 40 }, (_, i) => ({ id: `e${hour}-${i}`, actor_id: t.owner.id, target_user_id: "", workspace_id: "", event: "setting_saved", payload: "{}", created_at: now })));

      const { hosts, fetches } = await t.meter.measure(() => t.cron(HOURLY));
      expect(fetches).toBeLessThanOrEqual(50);
      expect(to(hosts, "api.notion")).toBe(35);
      expect(to(hosts, "push.")).toBeGreaterThanOrEqual(4);
      for (const i of [0, 1, 2]) expect(hosts[`siem-${i}.example.com`]).toBeGreaterThanOrEqual(1);
      if (t.sent.some(s => s.url.endsWith("/manifest.json"))) backups.push(hour);
      if (!alerted && t.sent.some(s => s.host === "api.resend.com" && /kid/i.test(s.body))) alerted = hour;
      t.sent.length = 0;
    }
    expect(await n(`notification_outbox WHERE status = 'pending'`)).toBe(0);
    expect(alerted).toBeGreaterThanOrEqual(5);
    expect(alerted).toBeLessThanOrEqual(7);
    expect(await one(`SELECT missed, problem FROM backup_storage`)).toEqual({ missed: 0, problem: "" });
    expect(backups).toEqual([1, 24, 48, 72]); // each complete in the hour it was due
    expect(await n(`access_events WHERE created_at < ?`, now - 7 * DAY)).toBe(0);
    expect((await one<any>(`SELECT MAX((SELECT MAX(rowid) FROM admin_events) - admin_cursor) AS behind FROM log_streams`)).behind).toBeLessThan(100);
  }, 120_000);
});

it("what is kept for the parts after push fits in what the largest sync leaves", async () => {
  await start({ on: true });
  await quiet();
  for (let i = 0; i < 9; i++) await notice(`r${i}`);
  await t.w.run(`UPDATE log_streams SET kind = 'sentinel'`); // the dearest kind, and there can be three
  const budget: DrainBudget = { fetchesLeft: 50 };
  await readAhead(t.w.env, budget);
  expect(budget.kept).toEqual({ notices: 3, streams: 7, backup: 2 });
  expect(3 + 7 + 2).toBeLessThanOrEqual(50 - 35 - 1); // 35 for Notion (src/integrations/notion.ts), 1 for its error report
});

describe("many nights in a row", () => {
  const old = (team: string) => n(`entries WHERE workspace_id = ? AND id NOT LIKE 'cy-%' AND id NOT LIKE 'held-%'`, team);

  it("moves old notes to the trash also while the deletion of a locker fails every night", async () => {
    await start({ on: true });
    await t.w.run(`UPDATE entries SET tags = '[]' WHERE tags LIKE '%"topic-%'`); // a digest would count as a change
    t.meter.breaks = (sql) => /FROM entries e WHERE e\.workspace_id = \?1 AND \(e\.created_at, e\.id\) > /.test(sql); // the first thing a deletion reads
    for (let night = 0; night < 4; night++) await wholeNight();
    expect(await n(`workspaces WHERE id = ?`, OLD)).toBe(1);
    expect([await old(t.w.team), await old(DESIGN)]).toEqual([0, 0]);
    // Under a hold: a locker, and what one person wrote.
    expect(await old(FIELD)).toBe(60);
    expect(await n(`entries WHERE id LIKE 'cy-%'`)).toBe(5);
    t.meter.breaks = null;
    for (let night = 0; night < 8; night++) await wholeNight();
    expect(await n(`workspaces WHERE id = ?`, OLD)).toBe(0);
    expect(await n(`entries WHERE id LIKE 'old-%'`)).toBe(120); // at home with who wrote them
  });

  // As it is today: a digest writes its mark into each note it sums up, and that counts as a change.
  it("a note that a digest summed up begins its time again", async () => {
    await start({ on: true });
    const summed = () => n(`entries WHERE workspace_id = ? AND tags LIKE '%"rolled-up"%'`, DESIGN);
    await t.w.run(`UPDATE workspaces SET retention_days = 0`);
    await t.w.run(`UPDATE entries SET tags = '[]' WHERE workspace_id <> ? AND tags LIKE '%"topic-%'`, DESIGN);
    for (let night = 0; night < 16 && !await summed(); night++) await wholeNight(); // until it is this locker's night
    expect(await summed()).toBe(60);
    await t.w.run(`UPDATE workspaces SET retention_days = 30, retention_from = 1 WHERE id = ?`, DESIGN);
    for (let night = 0; night < 2; night++) await wholeNight();
    expect(await summed()).toBe(60);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31 * DAY });
    await wholeNight();
    expect(await summed()).toBe(0);
  });

  it("deletes nothing at all while everything is under a hold", async () => {
    await start({ on: true });
    await t.holdAll();
    const all = () => t.w.rows(`SELECT (SELECT COUNT(*) FROM entries WHERE source = 'api') AS notes, (SELECT COUNT(*) FROM entries_trash) AS trash, (SELECT COUNT(*) FROM workspaces) AS lockers`);
    const before = await all();
    for (let night = 0; night < 3; night++) await wholeNight();
    expect(await all()).toEqual(before);
  });
});

describe("one part of the night fails", () => {
  const PARTS: Record<string, RegExp> = {
    digests: /SELECT value as tag, COUNT/,
    trash: /FROM entries_trash t WHERE t.deleted_at </,
    "removal of a member": /SELECT m.user_id AS user_id, m.workspace_id AS wid/,
    "sign-ins": /DELETE FROM sessions/,
    retention: /SELECT e.id, e.created_at FROM entries e WHERE e.workspace_id = \?/,
  };
  const done = async () => ({
    trash: 50 - await n(`entries_trash WHERE id LIKE 'gone-%'`),
    "sign-ins": 1 - await n(`sessions WHERE id_hash = 'over'`),
    retention: await n(`entries_trash WHERE reason = 'retention'`),
  });

  it.each(Object.keys(PARTS))("the others go on without the %s, and each note is deleted and counted once", async (part) => {
    await start({ on: true, notes: 15 });
    await t.w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('over', ?, 'oidc', 1, 2)`, t.bo.id);
    await t.w.run(`UPDATE entries SET tags = '[]' WHERE tags LIKE '%"topic-%' AND workspace_id IN (?, ?)`, t.w.team, DESIGN);
    const all = { trash: 50, "sign-ins": 1, retention: 35 }; // the notes held for review are as old as the rest
    let broken = 0;
    t.meter.breaks = (sql) => PARTS[part].test(sql) && ++broken > 0;
    await wholeNight();
    expect(broken).toBeGreaterThan(0);
    expect(await done()).toEqual({ ...all, ...(part in all && { [part]: 0 }) });
    expect(await n(`workspaces WHERE id = ?`, OLD) && await n(`entries WHERE workspace_id = ?`, OLD)).toBeLessThan(15 * 2); // its deletion went on
    t.meter.breaks = null;
    for (let night = 0; night < 2; night++) await wholeNight();
    expect(await done()).toEqual(all);
    expect((await one<any>(`SELECT SUM(json_extract(payload, '$.count')) AS told FROM admin_events WHERE event = 'retention_applied'`)).told).toBe(35);
    expect(await n(`entry_events WHERE event = 'deleted'`)).toBe(35);
    expect(await n(`entry_events WHERE event = 'purged'`)).toBe(50);
  });
});

describe("one part of the hour fails", () => {
  const PARTS: Record<string, RegExp> = {
    push: /SELECT DISTINCT workspace_id FROM push_subscriptions/,
    notices: /UPDATE notification_outbox SET attempts/,
    warnings: /DELETE FROM warning_signs/,
    streams: /UPDATE log_streams SET lease_until/,
    cleanup: /DELETE FROM access_events/,
    backup: /UPDATE backup_storage SET lease_until = \?1/,
  };
  const done = async () => ({
    push: t.sent.some(s => s.host === "push.example.com"),
    notices: t.sent.filter(s => s.host === "api.resend.com" && s.body.includes("ada@example.com") && /approved/i.test(s.body)).length,
    warnings: await n(`admin_events WHERE event = 'odd_activity'`),
    streams: new Set(t.sent.filter(s => s.host.startsWith("siem-")).map(s => s.host)).size,
    cleanup: 20 - await n(`access_events`),
    backup: t.sent.filter(s => s.url.endsWith("/manifest.json")).length,
  });
  const ALL = { push: true, notices: 1, warnings: 1, streams: 3, cleanup: 20, backup: 1 };
  /** Which events each stream had, and how often. */
  const twice = () => ["siem-0", "siem-1", "siem-2"].flatMap(host => {
    const ids = t.sent.filter(s => s.host.startsWith(host)).flatMap(s => [...new Set(s.body.match(/(?:admin|note|access):[0-9a-z-]+/g))]);
    return ids.filter((id, i) => ids.indexOf(id) !== i);
  });
  const load = async () => {
    await start({ on: true, devices: 3 });
    await t.w.run(`DELETE FROM access_events`);
    await quiet();
    await oldReads(20);
    await notice("r1");
    await t.fill("admin_events", [{ id: "a1", actor_id: t.owner.id, target_user_id: t.bo.id, workspace_id: "", event: "member_created", payload: '{"role":"admin"}', created_at: Date.now() }]);
  };
  const nextHour = () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOUR });
    return t.cron(HOURLY);
  };

  it("streams that go out side by side do not spend one request three times", async () => {
    await load();
    await t.cron(HOURLY);
    await t.fill("admin_events", [{ id: "a2", actor_id: t.owner.id, target_user_id: "", workspace_id: "", event: "setting_saved", payload: "{}", created_at: Date.now() }]);
    const budget = { fetchesLeft: 1 };
    const { hosts } = await t.meter.measure(() => deliverStreams(t.w.env, budget));
    expect({ sent: to(hosts, "siem-"), ...budget }).toEqual({ sent: 1, fetchesLeft: 0 });
  });

  it("does all of it when none does", async () => {
    await load();
    await t.cron(HOURLY);
    expect(await done()).toEqual(ALL);
  });

  it.each(Object.keys(PARTS))("the others go on without the %s, and nothing is done twice when it works again", async (part) => {
    await load();
    t.meter.breaks = (sql) => PARTS[part].test(sql);
    await t.cron(HOURLY);
    const { [part as "push"]: missing, ...others } = await done();
    const { [part as "push"]: _, ...rest } = ALL;
    expect(others).toEqual(rest);
    expect(missing).toBeFalsy();
    t.meter.breaks = null;
    await nextHour();
    expect(await done()).toEqual(ALL);
    expect(twice()).toEqual([]);
  });

  it.each(["lost", "refused"].flatMap(how => ([
    ["a stream", /UPDATE log_streams SET admin_cursor/],
    ["a notice", /UPDATE notification_outbox\s+SET status = r.status/],
    ["a part of the backup", /UPDATE backup_storage SET phase/],
    ["a warning", /'odd_activity', CASE/],
  ] as [string, RegExp][]).map(([what, sql]) => [what, how, sql] as const)))("nothing counts twice when the record of %s was %s once", async (_what, how, sql) => {
    await load();
    let lost = 0;
    t.meter[how === "lost" ? "loses" : "breaks"] = (asked) => sql.test(asked) && lost++ < 1;
    await t.cron(HOURLY);
    expect(lost).toBeGreaterThan(0);
    await nextHour();
    expect(await done()).toEqual(ALL);
    expect(twice()).toEqual([]);
    // A part of the backup that was not recorded is written once more, over the first: the manifest has it once.
    const files = t.sent.filter(s => s.host === "s3.example.com");
    const manifest = JSON.parse(files.find(s => s.url.endsWith("/manifest.json"))!.body);
    expect(manifest.parts).toHaveLength(new Set(files.map(s => s.url)).size - 1);
    expect(manifest.notes).toBe(manifest.parts.reduce((sum: number, p: { notes: number }) => sum + p.notes, 0));
  });
});

describe("what it costs", () => {
  let on = true;
  const asked: Record<string, () => Promise<{ status: number; text: string }>> = {
    "save": () => t.as(t.ada, "POST", "/capture", { content: `A new thing ${crypto.randomUUID()}`, workspace: "company", team: DESIGN }),
    "search": () => t.as(t.ada, "GET", "/recall?query=venue"),
    "list": () => t.as(t.ada, "GET", "/list?n=20"),
    "sign in": () => t.signIn(),
    "directory change": () => t.scim("PATCH", `/Users/${t.people[0]}`, { Operations: [{ op: "Replace", path: "displayName", value: crypto.randomUUID() }] }),
    // Eight of these bring the lockers of directory groups in line, in the same call as the change, also with no group linked.
    "directory on or off": () => t.scim("PATCH", `/Users/${t.people[1]}`, { Operations: [{ op: "Replace", path: "active", value: (on = !on) }] }),
    "tool call": () => t.mcp("recall", { query: "venue" }),
  };
  const bills = async () => {
    const found: Record<string, number> = {};
    for (const [name, ask] of Object.entries(asked)) {
      await ask(); // what a new isolate reads once
      const bill = await t.meter.measure(async () => { const { status, text } = await ask(); expect([status < 400, text.includes('"isError":true')]).toEqual([true, false]); });
      expect(bill.fetches).toBeLessThanOrEqual(3); // one for each stream, or the two of a sign-in
      found[name] = bill.statements;
    }
    return found;
  };

  // The numbers of 0.3.2: a request may not cost a statement more for a part that is off. A sign-in has two more, whether that way is on, asked at its start and at its end.
  it("with everything off a request asks the database what it did before there was any of it", async () => {
    await start({ on: false });
    expect(await bills()).toEqual({ "save": 10, "search": 11, "list": 3, "sign in": 5, "directory change": 8, "directory on or off": 15, "tool call": 12 });
    // An hour with nothing to do: what is due, and in the same call which parts are on.
    await t.w.env.OAUTH_KV.delete("integrations:notion");
    await t.w.run(`DELETE FROM push_subscriptions`);
    await t.cron(HOURLY);
    const { sql, d1 } = await t.meter.measure(() => t.cron(HOURLY));
    expect(sql.filter(s => /log_streams|backup_storage|access_events|WARNINGS/.test(s))).toHaveLength(1);
    expect({ d1, statements: sql.length }).toEqual({ d1: 2, statements: 3 });
  });

  it("with everything on a request stays under the 50 statements of the free plan", async () => {
    await start({ on: true, family: true });
    // 31 since each of the three streams is asked for once more, right before it is sent to.
    for (const statements of Object.values(await bills())) expect(statements).toBeLessThanOrEqual(31);
  });
});
