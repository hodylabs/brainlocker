import { describe, expect, it, afterAll } from "vitest";
import { openD1 } from "./d1";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanTemp } from "../helpers/tmp";

// wrangler and Miniflare leave a miniflare-* dir behind even after dispose().
afterAll(cleanTemp);

// Opt-in: boots a local workerd (never a remote binding).
describe.skipIf(!process.env.EVAL_WORKERD)("workerd D1 backend", () => {
  it("has FTS5 trigram and the shipped schema", async () => {
    const d1 = await openD1("workerd");
    try {
      await d1.db.prepare(`INSERT INTO entries (id, content, created_at) VALUES ('x', 'hello trigram world', 1)`).run();
      const hit = await d1.db.prepare(`SELECT id FROM entries_fts WHERE entries_fts MATCH '"trigram"'`).all();
      expect(hit.results).toHaveLength(1);
    } finally {
      await d1.close();
    }
  }, 120_000);

  it("reports rows_read that scales with the scan, not the result", async () => {
    const d1 = await openD1("workerd");
    try {
      await d1.db.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
         INSERT INTO entries (id, content, created_at) SELECT 'r' || i, 'row ' || i, 1 FROM n`,
      ).run();
      const scan = await d1.db.prepare(`SELECT id FROM entries WHERE content LIKE '%zzz%'`).all();
      const lookup = await d1.db.prepare(`SELECT id FROM entries WHERE id = 'r7'`).all();
      expect(scan.results).toHaveLength(0);
      expect(scan.meta.rows_read).toBe(500);
      expect(lookup.meta.rows_read).toBe(1);
    } finally {
      await d1.close();
    }
  }, 120_000);
});

// Probe vs real workerd limits (CP2). Opt-in, local workerd only.
const OLD_PROBE_4_0_0 =
  `SELECT type AS kind, name, sql AS definition FROM sqlite_master WHERE type IN ('table','index','trigger') ` +
  `UNION ALL SELECT 'column' AS kind, name, NULL AS definition FROM pragma_table_info('entries')` +
  `UNION ALL SELECT 'edge_column' AS kind, name, NULL AS definition FROM pragma_table_info('edges')` +
  `UNION ALL SELECT 'user_column' AS kind, name, NULL AS definition FROM pragma_table_info('users')` +
  `UNION ALL SELECT 'admin_event_column' AS kind, name, NULL AS definition FROM pragma_table_info('admin_events')` +
  `UNION ALL SELECT 'entry_version_column' AS kind, name, NULL AS definition FROM pragma_table_info('entry_versions')` +
  `UNION ALL SELECT 'entries_trash_column' AS kind, name, NULL AS definition FROM pragma_table_info('entries_trash')`;

describe.skipIf(!process.env.EVAL_WORKERD)("workerd D1 probe limits", () => {
  it("[CP2-T11] real workerd runs the real probe", async () => {
    const { initializeDatabase, resetDatabaseInit } = await import("../../src/db/init");
    const { makeTestEnv } = await import("../helpers/make-env");
    const d1 = await openD1("workerd");
    try {
      const log: { sql: string; binds: unknown[] }[] = [];
      const wrapStmt = (stmt: any, rec: { sql: string; binds: unknown[] }): any =>
        new Proxy(stmt, {
          get(target, prop) {
            if (prop === "bind") {
              return (...args: unknown[]) => { rec.binds = args; return wrapStmt(target.bind(...args), rec); };
            }
            const v = target[prop];
            return typeof v === "function" ? v.bind(target) : v;
          },
        });
      const recording = new Proxy(d1.db as any, {
        get(target, prop) {
          if (prop === "prepare") {
            return (sql: string) => {
              const rec = { sql, binds: [] as unknown[] };
              log.push(rec);
              return wrapStmt(target.prepare(sql), rec);
            };
          }
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      resetDatabaseInit();
      await initializeDatabase(makeTestEnv(recording as any));
      resetDatabaseInit();
      const probes = log.filter(r => r.sql.includes("sqlite_master") && r.sql.includes("pragma_table_info"));
      expect(probes).toHaveLength(1);
      const res = await d1.db.prepare(probes[0].sql).bind(...probes[0].binds).all<{ kind: string; name: string }>();
      expect(res.results).toContainEqual(expect.objectContaining({ kind: "table", name: "entries" }));
    } finally {
      await d1.close();
    }
  }, 120_000);

  it("[CP2-T12] real workerd rejects the 4.0.0 probe", async () => {
    const d1 = await openD1("workerd");
    try {
      await expect(d1.db.prepare(OLD_PROBE_4_0_0).all()).rejects.toThrow(/too many terms in compound SELECT/);
    } finally {
      await d1.close();
    }
  }, 120_000);

  it("[CP2-T13] workerd's limits are the numbers the guard assumes", async () => {
    const d1 = await openD1("workerd");
    try {
      const terms = (n: number) => Array.from({ length: n }, (_, i) => `SELECT ${i}`).join(" UNION ALL ");
      const binds = (n: number) => ({ sql: `SELECT ${Array.from({ length: n }, () => "?").join("+")} AS s`, args: new Array(n).fill(1) });
      const five = await d1.db.prepare(terms(5)).all();
      expect(five.results).toHaveLength(5);
      await expect(d1.db.prepare(terms(6)).all()).rejects.toThrow(/too many terms in compound SELECT/);
      const ok = binds(100);
      const hundred = await d1.db.prepare(ok.sql).bind(...ok.args).all<{ s: number }>();
      expect(hundred.results[0].s).toBe(100);
      const over = binds(101);
      await expect(d1.db.prepare(over.sql).bind(...over.args).all()).rejects.toThrow();
    } finally {
      await d1.close();
    }
  }, 120_000);
});

describe.skipIf(!process.env.EVAL_WORKERD)("workerd D1 probe, init path", () => {
  it("[CP2-X02] initializeDatabase's own probe succeeds on a migrated workerd brain", async () => {
    const { initializeDatabase, resetDatabaseInit } = await import("../../src/db/init");
    const { makeTestEnv } = await import("../helpers/make-env");
    const d1 = await openD1("workerd");
    const warnings: unknown[][] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    try {
      const prepared: string[] = [];
      // MOVED: schema.sql alone lacks the later columns and the trigger on one of them. Migrate first, then record.
      resetDatabaseInit();
      await initializeDatabase(makeTestEnv(d1.db as any));
      const recording = new Proxy(d1.db as any, {
        get(target, prop) {
          if (prop === "prepare" || prop === "exec") return (sql: string) => { prepared.push(sql); return target[prop](sql); };
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      resetDatabaseInit();
      await initializeDatabase(makeTestEnv(recording as any));
      resetDatabaseInit();
      expect(warnings.filter(w => String(w[0]).includes("Schema probe failed"))).toEqual([]);
      const probeAt = prepared.findIndex(s => s.includes("sqlite_master") && s.includes("pragma_table_info"));
      expect(probeAt).toBeGreaterThanOrEqual(0);
      expect(prepared.slice(probeAt + 1).filter(s => /^\s*(CREATE|ALTER)\b/i.test(s))).toEqual([]);
    } finally {
      console.warn = realWarn;
      await d1.close();
    }
  }, 120_000);

  it("[CP2-X03] workerd accepts 100 flat bound values and rejects 101 with its too-many-variables error", async () => {
    const d1 = await openD1("workerd");
    try {
      // Flat column list: a '+' chain hits the expression depth limit (100) first, not the bind limit.
      const flat = (n: number) => `SELECT ${Array.from({ length: n }, (_, i) => `? AS c${i}`).join(", ")}`;
      const ok = await d1.db.prepare(flat(100)).bind(...new Array(100).fill(1)).all();
      expect(ok.results).toHaveLength(1);
      await expect(d1.db.prepare(flat(101)).bind(...new Array(101).fill(1)).all()).rejects.toThrow(/too many SQL variables/i);
    } finally {
      await d1.close();
    }
  }, 120_000);
});

describe.skipIf(!process.env.EVAL_WORKERD)("workerd D1 probe, no DDL after a good probe", () => {
  it("[CP2-X04] a migrated workerd brain gets no schema DDL via exec or prepare after the probe", async () => {
    const { initializeDatabase, resetDatabaseInit } = await import("../../src/db/init");
    const { makeTestEnv } = await import("../helpers/make-env");
    const d1 = await openD1("workerd");
    const warnings: unknown[][] = [];
    const realWarn = console.warn;
    try {
      // Warm-up pass migrates fully (schema.sql may lag init); only the second pass is recorded.
      resetDatabaseInit();
      await initializeDatabase(makeTestEnv(d1.db as any));
      resetDatabaseInit();
      console.warn = (...args: unknown[]) => { warnings.push(args); };
      const log: { method: "exec" | "prepare"; sql: string }[] = [];
      const recording = new Proxy(d1.db as any, {
        get(target, prop) {
          if (prop === "prepare" || prop === "exec") {
            return (sql: string) => { log.push({ method: prop, sql }); return target[prop](sql); };
          }
          const v = target[prop];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      await initializeDatabase(makeTestEnv(recording as any));
      resetDatabaseInit();
      expect(warnings.filter(w => String(w[0]).includes("Schema probe failed"))).toEqual([]);
      const probeAt = log.findIndex(r => r.method === "prepare" && r.sql.includes("sqlite_master") && r.sql.includes("pragma_table_info"));
      expect(probeAt).toBeGreaterThanOrEqual(0);
      expect(log.slice(probeAt + 1).filter(r => /\b(CREATE|ALTER|DROP)\b/i.test(r.sql))).toEqual([]);
    } finally {
      console.warn = realWarn;
      resetDatabaseInit();
      await d1.close();
    }
  }, 120_000);
});

describe.skipIf(!process.env.EVAL_WORKERD)("the Worker beside the database (workerd-d1.ts)", () => {
  it("answers what D1 answers through wrangler's own proxy: rows, bytes, meta and errors", async () => {
    const { getPlatformProxy } = await import("wrangler");
    const { compatibilityDate } = await import("./d1");
    const configPath = join(mkdtempSync(join(tmpdir(), "own-proxy-")), "wrangler.jsonc");
    writeFileSync(configPath, JSON.stringify({ name: "own", compatibility_date: compatibilityDate(), d1_databases: [{ binding: "DB", database_name: "own", database_id: "own" }] }));
    const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath, persist: false, remoteBindings: false });
    let d1: Awaited<ReturnType<typeof openD1>> | undefined;
    const bytes = new Uint8Array([0, 1, 254, 255]);
    const asked: ((db: D1Database) => unknown)[] = [
      (db) => db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a, b TEXT UNIQUE)\nCREATE INDEX t_a ON t (a)"),
      (db) => db.prepare("INSERT INTO t (a, b) VALUES (?, ?), (?2, 'x')").bind(1.5, "è \u{1F512}").run(),
      (db) => db.batch([db.prepare("INSERT INTO t (a, b) VALUES (?, 'bytes')").bind(bytes), db.prepare("INSERT INTO t (a, b) VALUES (?, 'buffer')").bind(bytes.buffer), db.prepare("SELECT * FROM t"), db.prepare("UPDATE t SET a = ? WHERE id = 1").bind(true)]),
      (db) => db.prepare("SELECT * FROM t WHERE a = ? OR b LIKE ? ORDER BY id").bind(1, "%b%").all(),
      (db) => db.prepare("SELECT * FROM t").raw(), (db) => db.prepare("SELECT * FROM t").raw({ columnNames: true }),
      (db) => db.prepare("SELECT id, b FROM t").first(), (db) => db.prepare("SELECT id, b FROM t").first("b"), (db) => db.prepare("SELECT id FROM t WHERE 0").first(),
      (db) => db.prepare("SELECT ? AS big, ? AS none, ? AS nan").bind(2 ** 53, null, NaN).all(),
      // and what it refuses
      (db) => db.prepare("SELECT id FROM t").first("nothing"), (db) => db.prepare("SELECT ?").bind(undefined).all(), (db) => db.prepare("SELECT ?").bind({}).all(), (db) => db.prepare("SELECT ?").bind(1n).all(),
      (db) => db.prepare("SELECT ?, ?").bind(1).all(), (db) => db.prepare("SELECT nope FROM t").all(), (db) => db.prepare("INSERT INTO t (b) VALUES ('x')").run(),
      (db) => db.batch([db.prepare("DELETE FROM t"), db.prepare("INSERT INTO t (id) VALUES (1), (1)")]), (db) => db.batch([]), (db) => db.exec("SELECT ("), (db) => db.prepare("PRAGMA cache_size").all(),
      (db) => db.prepare("SELECT COUNT(*) AS n FROM t").all(), // the batch above took nothing with it
    ];
    // Without times and sizes. "served_by_primary" is said only to wrangler, and nothing here asks for it.
    const say = async (db: D1Database, ask: (db: D1Database) => unknown) => {
      try { return JSON.parse(JSON.stringify(await ask(db) ?? null), (key, v) => (/^(duration|sql_duration_ms|size_after|timings|total_attempts|served_by_primary)$/.test(key) ? undefined : v)); }
      catch (e) { return { refused: (e as Error).message, cause: ((e as Error).cause as Error | undefined)?.message }; }
    };
    try {
      const { db } = d1 = await openD1("workerd");
      for (const ask of asked) expect(await say(db, ask), String(ask)).toEqual(await say(proxy.env.DB, ask));
      const [first] = [await say(db, asked[3])];
      expect(first.results.length).toBeGreaterThan(1);
      expect(first.meta.rows_read).toBeGreaterThan(0);
    } finally { try { await d1?.close(); } finally { await proxy.dispose(); } }
  }, 120_000);

  it("writes in the order it was asked, also when the first takes longer to send", async () => {
    const d1 = await openD1("workerd");
    try {
      await d1.db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a)");
      const sizes = Array.from({ length: 20 }, (_, i) => (i % 2 ? 1 : 1_000_000));
      await Promise.all(sizes.map((n) => d1.db.prepare("INSERT INTO t (a) VALUES (?)").bind("x".repeat(n)).run()));
      expect((await d1.db.prepare("SELECT length(a) AS n FROM t ORDER BY id").all()).results.map((r) => r.n)).toEqual(sizes);
    } finally { await d1.close(); }
  });
});
