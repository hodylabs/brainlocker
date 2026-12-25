import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";
import { buildSchema, compatibilityDate } from "../eval/d1";
import { startWorkerdD1, type WorkerdD1s } from "../eval/workerd-d1";
import { makeSqliteD1, type SqliteD1 } from "./sqlite-d1";

/** One workerd for 25 tests of a file, since it keeps what a closed database held, and a new database in it for each: none is used twice. */
const AT_ONCE = 25;
const running: { local: WorkerdD1s; dir: string; used: number }[] = [];
async function newDatabase(): Promise<{ db: D1Database; close: () => Promise<void> }> {
  let at = running.at(-1);
  if (!at || at.used === AT_ONCE) {
    const dir = mkdtempSync(join(tmpdir(), "test-d1-"));
    // Miniflare refuses a compatibility date that has not come yet, so a test that lives in the past waits in the present.
    const set = vi.isFakeTimers() ? Date.now() : undefined;
    if (set !== undefined) vi.setSystemTime(vi.getRealSystemTime());
    try { at = { local: await startWorkerdD1(Array.from({ length: AT_ONCE }, (_, i) => `DB${i}`), dir, compatibilityDate()), dir, used: 0 }; }
    catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
    finally { if (set !== undefined) vi.setSystemTime(set); }
    running.push(at);
  }
  const { local } = at, name = `DB${at.used++}`, db = local.db(name);
  await buildSchema(db);
  // A request that a test left running must not reach the test after it.
  return { db, close: async () => local.close(name) };
}
afterAll(async () => {
  const failed: unknown[] = [];
  for (const { local, dir } of running.splice(0)) {
    try { await local.dispose(); } catch (e) { failed.push(e); }
    rmSync(dir, { recursive: true, force: true });
  }
  if (failed.length) throw failed[0];
});

/**
 * The database of a test: makeSqliteD1(), or with EVAL_WORKERD=1 (`npm run test:workerd`) the local D1 of workerd, which
 * refuses what D1 refuses. Statements are plain objects there too, so a test may put its own run() or batch() in place,
 * and `issued` and `batches` say what was sent. It has no `seed` or `rows`: a test on both goes through SQL.
 */
export async function openTestD1(): Promise<SqliteD1> {
  if (process.env.EVAL_WORKERD !== "1") return makeSqliteD1();
  const { db, close } = await newDatabase();
  // As makeSqliteD1 has them: an installation whose shared lockers are in use.
  await db.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('COMPANY_LOCKER', 'on', '', 0), ('TEAM_LOCKERS', 'on', '', 0)`).run();
  const issued: string[] = [];
  const batches: string[][] = [];
  const owners = new Map<string, string>();
  const remember = async () => {
    const { results } = await db.prepare(`SELECT id, vector_ids AS ids FROM entries UNION ALL SELECT id, vector_ids FROM entries_trash`).all<{ id: string; ids: string }>();
    for (const { id, ids } of results) for (const v of JSON.parse(ids || "[]")) if (!owners.has(v)) owners.set(v, id);
    return owners;
  };
  const statement = (sql: string, real: D1PreparedStatement) => ({
    real, sourceSql: () => sql,
    bind: (...args: unknown[]) => statement(sql, real.bind(...args)),
    run: () => real.run(), all: () => real.all(),
    first: (column?: string) => column === undefined ? real.first() : real.first(column),
  });
  return {
    issued, batches, close,
    db: {
      prepare: (sql: string) => { issued.push(sql); return statement(sql, db.prepare(sql)); },
      exec: (sql: string) => { issued.push(sql); return db.exec(sql); },
      __vectorOwners: remember,
      batch: async (list: any[]) => {
        issued.splice(Math.max(0, issued.length - list.length), list.length, "BATCH");
        const inner = list.map(s => s.real ? s : s.__inner);
        batches.push(inner.map(s => s.sourceSql()));
        await remember();
        return db.batch(inner.map(s => s.real));
      },
    },
  } as unknown as SqliteD1;
}
