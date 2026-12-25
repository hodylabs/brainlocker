/** The nightly maintenance on the free plan: a night that is ended, or whose queries are refused, goes on in the hourly runs. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { waitingNightSql } from "../../src/runtime/night-summary";
import { endedAfter } from "../helpers/ended";
import { makeTrashEnv, seedTrashRows, type TrashEnv } from "../helpers/trash-env";

const NIGHTLY = "0 1 * * *", HOURLY = "30 * * * *", HOUR = 3_600_000, DAY = 24 * HOUR;
const START = Date.UTC(2026, 6, 6, 1);
const COUNTS = { digestsWritten: 0, linksInferred: 0, claimsFlagged: 0, insightsProposed: 0, whenExtracted: 0, whenJudged: 0, whenSkipped: 0 };
const PARTS = 12, CLEANUP = 4, INDEXING = 4, FTS = 5;
/** The last part is left out, without a query, while its setting is off. */
const DONE = PARTS - 1;

let t: TrashEnv;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation(() => {});
  t = await world();
});
afterEach(() => { t.close(); vi.useRealTimers(); vi.restoreAllMocks(); });

const count = async (sql: string) => (await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${sql}`))!.n;
const place = async () => {
  const row = await t.one<{ value: string }>(`SELECT value FROM sign_in_state WHERE name = 'NIGHT'`);
  return row ? JSON.parse(row.value) as { part?: number; starts: number; slice: string | null; rows: number; shares: Record<number, number> } : null;
};
const setPlace = (over: object) => t.sqlite.db.prepare(
  `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NIGHT', ?, '', ?)`,
).bind(JSON.stringify({ began: 1, part: 0, starts: 0, slice: null, rows: 0, counts: COUNTS, shares: {}, parts: PARTS, ...over }), Date.now() - HOUR).run();
async function world() {
  const made = await makeTrashEnv();
  await seedTrashRows(made, 20, { deletedAt: START - 90 * DAY });
  for (let i = 0; i < 4; i++) made.seed(`n${i}`, { content: `waiting note ${i}`, created_at: START - 3 * DAY + i });
  return made;
}
/** One cron run, with all that it leaves to waitUntil. */
const cron = (on: string) => async (env: any) => {
  const work: Promise<unknown>[] = [];
  await (worker as any).scheduled({ cron: on }, env, { waitUntil: (p: Promise<unknown>) => { work.push(p); } });
  while (work.length) await Promise.allSettled(work.splice(0));
};
const run = (on: string, left = 100_000, refuse = false) => endedAfter(t.env as any, left, cron(on), refuse);
const lateBy = (ms: number) => vi.setSystemTime(Date.now() + ms);
const marks = (calls: string[]) => calls.filter(c => c.includes("'NIGHT'") && c.startsWith("INSERT")).length;

describe("a nightly maintenance that is not ended", () => {
  it("does every part in one go and leaves nothing to go on with", async () => {
    const { calls } = await run(NIGHTLY);
    expect(marks(calls)).toBe(DONE);
    expect(await place()).toBeNull();
    expect(await count("entries_trash")).toBe(0);
    expect(await count("entries WHERE vector_ids = '[]'")).toBe(0);
  });

  it("costs the hourly run after it nothing", async () => {
    const before = (await run(HOURLY)).calls.length;
    await run(NIGHTLY);
    lateBy(HOUR);
    expect((await run(HOURLY)).calls.length).toBeLessThanOrEqual(before);
  });
});

describe.each([["ended", false], ["refused its queries", true]])("a nightly maintenance that is %s halfway", (_what, refuse) => {
  it("is finished by the hourly runs, from the first part that was not", async () => {
    let cuts = 0;
    for (let left = 3; ; left += 4) {
      t.close();
      vi.setSystemTime(START);
      t = await world();
      const { ended } = await run(NIGHTLY, left, refuse);
      if (!ended) break;
      cuts++;
      let at = (await place())?.part ?? 0;
      for (let hour = 0; hour < PARTS + 2 && (await place())?.part !== undefined; hour++) {
        lateBy(HOUR);
        await run(HOURLY);
        const now = (await place())?.part ?? PARTS;
        expect(now, `after ${left}`).toBeGreaterThan(at);
        at = now;
      }
      expect((await place())?.part, `after ${left}`).toBeUndefined();
      // Ended before it had written its place down: that night did not begin, and the next one does it.
      if (!at) await run(NIGHTLY);
      expect(await count("entries_trash"), `after ${left}`).toBe(0);
      expect(await count("entries WHERE vector_ids = '[]'"), `after ${left}`).toBe(0);
    }
    expect(cuts).toBeGreaterThan(5);
  });
});

describe("the night's place", () => {
  it("does not move past a part whose queries were refused, although the part itself does not say so", async () => {
    const all = (await run(NIGHTLY)).calls;
    t.close(); vi.setSystemTime(START); t = await world();
    const { calls } = await run(NIGHTLY, 12, true);
    expect(calls.length).toBeLessThan(all.length);
    const { part, starts } = (await place())!;
    expect(starts).toBe(1);
    expect(marks(calls)).toBe(part! + 1);
  });

  it("a part that was started twice lets the others go first", async () => {
    await setPlace({ part: INDEXING, starts: 2 });
    const { calls } = await run(HOURLY);
    expect(calls.some(c => c.startsWith("vectorize"))).toBe(false);
    expect((await place())!.part).toBe(FTS + 1);
  });

  it("in every second hour goes before the sync and the push, which may use up the run", async () => {
    const nightFirst: boolean[] = [];
    for (const hour of [1, 2]) {
      vi.setSystemTime(START + hour * HOUR);
      await t.sqlite.db.prepare(`DELETE FROM sign_in_state WHERE name = 'NIGHT'`).run();
      await setPlace({ part: FTS });
      const { calls } = await run(HOURLY);
      nightFirst.push(calls.findIndex(c => c.includes("'NIGHT', ?1")) < calls.findIndex(c => c.includes("FROM push_subscriptions")));
    }
    expect(nightFirst).toEqual([false, true]);
  });

  it("two runs at once: only one goes on", async () => {
    await setPlace({ part: INDEXING });
    const both = await Promise.all([run(HOURLY), run(HOURLY)]);
    expect(both.filter(r => r.calls.some(c => c === "vectorize.upsert"))).toHaveLength(1);
    expect((await place())!.part).toBe(FTS);
  });

  it("a new night does the clean-up again and then goes on with the passes of one that was never finished", async () => {
    await setPlace({ part: FTS, rows: 9000 });
    const { calls } = await run(NIGHTLY);
    expect(marks(calls)).toBe(CLEANUP + DONE - FTS);
    expect(await count("entries_trash")).toBe(0);
    expect(calls.some(c => c.startsWith("vectorize.upsert"))).toBe(false);
    expect(await place()).toBeNull();
  });

  it("goes on with the clean-up of a new night although nothing else is left of the earlier one", async () => {
    await setPlace({ part: PARTS - 1, starts: 2, slice: "locker" });
    expect((await run(NIGHTLY, 9)).ended).toBe(true);
    const cut = (await place())!;
    expect(cut).toMatchObject({ slice: "locker" });
    expect(cut.part).toBeLessThan(CLEANUP);
    lateBy(HOUR);
    await run(HOURLY);
    expect(await place()).toMatchObject({ part: cut.part! + 1, slice: "locker" });
    for (let i = 0; i < CLEANUP; i++) { lateBy(HOUR); await run(HOURLY); }
    // The last part had its two starts: it waits for the next night, with half of its number.
    expect(await place()).toEqual({ parts: PARTS, shares: { [PARTS - 1]: 0.5 } });
  });

  it("a new night leaves one that still runs alone", async () => {
    await setPlace({ part: FTS });
    await t.sqlite.db.prepare(`UPDATE sign_in_state SET updated_at = ? WHERE name = 'NIGHT'`).bind(Date.now()).run();
    expect(marks((await run(NIGHTLY)).calls)).toBe(0);
    expect((await place())!.part).toBe(FTS);
  });

  it("carries the rows of the clean-up over, so that a night in pieces writes no more than a whole one", async () => {
    await setPlace({ rows: 1000 });
    await run(HOURLY);
    const { part, rows } = (await place())!;
    expect(part).toBe(1);
    expect(await count("entries_trash")).toBe(0);
    expect(rows).toBeGreaterThan(1000);
  });
});

describe("how much a part takes on", () => {
  const indexed = () => count("entries WHERE vector_ids <> '[]'");
  /** Twelve notes wait, a night takes ten. */
  const more = () => { for (let i = 4; i < 12; i++) t.seed(`n${i}`, { content: `waiting note ${i}`, created_at: START - 3 * DAY + i }); };

  it("is half after a run that did not get to its end, and doubles after one that did", async () => {
    more();
    await setPlace({ part: INDEXING, starts: 1 });
    await run(HOURLY);
    expect(await indexed()).toBe(5);
    expect((await place())!.shares).toEqual({});

    await t.sqlite.db.prepare(`DELETE FROM sign_in_state WHERE name = 'NIGHT'`).run();
    await setPlace({ part: INDEXING, shares: { [INDEXING]: 0.2 } });
    await run(HOURLY);
    expect(await indexed()).toBe(7);
    expect((await place())!.shares).toEqual({ [INDEXING]: 0.4 });
  });

  it("is kept for the next night, which starts from the beginning", async () => {
    more();
    await setPlace({ part: PARTS - 1, shares: { [INDEXING]: 0.2 } });
    await run(HOURLY);
    expect(await place()).toEqual({ parts: PARTS, shares: { [INDEXING]: 0.2 } });
    lateBy(HOUR);
    expect(marks((await run(HOURLY)).calls)).toBe(0);

    await run(NIGHTLY);
    expect(await indexed()).toBe(2);
    expect(await count("entries_trash")).toBe(0);
    expect(await place()).toEqual({ parts: PARTS, shares: { [INDEXING]: 0.4 } });
  });

  it("never gets to nothing", async () => {
    await setPlace({ part: INDEXING, starts: 1, shares: { [INDEXING]: 1 / 64 } });
    await run(HOURLY);
    expect(await indexed()).toBe(1);
  });
});

it("a locker's deletion that does not fit takes fewer notes at a time", async () => {
  const roots = await t.one<{ user_id: string }>(`SELECT user_id FROM memberships LIMIT 1`);
  await t.sqlite.db.prepare(`INSERT INTO workspaces (id, kind, name, created_at, deleting) VALUES ('old', 'company', 'Old', 2, json_object('to', 'authors', 'target', '', 'by', ?, 'at', 1, 'nonce', 'n'))`).bind(roots!.user_id).run();
  for (let i = 0; i < 12; i++) t.seed(`old-${i}`, { content: `a note of the locker ${i}`, created_at: START - 3 * DAY + i, workspace_id: "old", vector_ids: `["old-${i}"]` });
  const read = vi.spyOn(t.env.VECTORIZE, "getByIds").mockImplementation(async (ids: string[]) => ids.map((id) => ({ id, values: [0.1], metadata: { parentId: id } })) as any);
  await setPlace({ part: 2, shares: { 2: 1 / 8 } });
  await run(HOURLY);
  expect(await count("entries WHERE workspace_id = 'old'")).toBe(11);
  const again = async (shares: object) => {
    await t.sqlite.db.prepare(`UPDATE sign_in_state SET value = json_set(value, '$.part', 2, '$.shares', json(?)), updated_at = 1 WHERE name = 'NIGHT'`).bind(JSON.stringify(shares)).run();
    await run(HOURLY);
  };
  for (let i = 0; i < 11; i++) await again({ 2: 1 / 8 });
  expect(await count("entries WHERE workspace_id = 'old'")).toBe(0);
  // Their vectors are gone through once more, as few at a time, and only then is the locker gone.
  read.mockClear();
  await again({ 2: 1 / 8 });
  expect(read.mock.calls.map(([ids]) => ids.length)).toEqual([1]);
  expect(await count("workspaces WHERE id = 'old'")).toBe(1);
  await again({});
  expect(await count("workspaces WHERE id = 'old'")).toBe(0);
});

describe("a saved place that cannot be used", () => {
  const good = { began: 1, part: FTS, starts: 0, slice: null, rows: 0, counts: COUNTS, shares: {}, parts: PARTS };
  it.each<[string, unknown]>([
    ["is not JSON", "{ part: 5"], ["is null", null], ["is a list", []],
    ["has no shares", { ...good, shares: undefined }], ["has no shares and no place", { parts: PARTS }], ["has shares that are no numbers", { ...good, shares: { 4: "x" } }],
    ["has a share of nothing", { ...good, shares: { 4: 0 } }], ["has a share above all of it", { ...good, shares: { 4: 2 } }],
    ["has a part that is not there", { ...good, part: PARTS }], ["has half a part", { ...good, part: 1.5 }], ["has a place in the clean-up to go on from", { ...good, part: 1, resume: 2 }],
    ["has no counts", { ...good, counts: undefined }], ["has no rows", { ...good, rows: undefined }], ["has no starts", { ...good, starts: undefined }], ["has no locker", { ...good, slice: undefined }],
    ["is from a version with other parts", { ...good, parts: PARTS + 1 }], ["is from a version that did not say", { ...good, parts: undefined }],
  ])("%s: the whole night is done", async (_what, value) => {
    await setPlace({});
    await t.sqlite.db.prepare(`UPDATE sign_in_state SET value = ? WHERE name = 'NIGHT'`).bind(typeof value === "string" ? value : JSON.stringify(value)).run();
    const { calls } = await run(NIGHTLY);
    expect(marks(calls)).toBe(DONE);
    expect(await count("entries_trash")).toBe(0);
    expect(await place()).toBeNull();
  });

  it("does not stop the hourly read", async () => {
    await setPlace({});
    await t.sqlite.db.prepare(`UPDATE sign_in_state SET value = '{ part: 5' WHERE name = 'NIGHT'`).run();
    expect(await t.one(`SELECT ${waitingNightSql(String(Date.now()))} AS night`)).toEqual({ night: null });
  });
});
