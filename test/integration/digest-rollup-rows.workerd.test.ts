/**
 * Marking the sources of a digest reads rows in proportion to the sources, not to everything in the locker (after upstream
 * 4.2.7). On the real engine, because node:sqlite does not say how many rows it read.
 */
import { afterAll, describe, expect, it } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { rolledUpStatements } from "../../src/compression/digest";
import { DEFAULTS } from "../../src/config";
import type { Env } from "../../src/env";

afterAll(cleanTemp);

const ENTRIES = 2000;
const SOURCES = 50;

describe.runIf(process.env.EVAL_WORKERD === "1")("digest rollup rows read on real workerd D1", () => {
  it(`marks ${SOURCES} of ${ENTRIES} notes without reading the locker`, async () => {
    const d1 = await openD1("workerd");
    try {
      resetDatabaseInit();
      const env = makeTestEnv(undefined, { DB: d1.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() }) as Env;
      await initializeDatabase(env);
      const ws = (await ensureTenantBootstrap(env)).ownerPersonalWorkspaceId;
      await env.DB.prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${ENTRIES - 1})
         INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id)
         SELECT 'e-' || i, 'memory ' || i, '["work"]', 'api', i + 1, '[]', ?, '' FROM n`,
      ).bind(ws).run();
      await env.DB.prepare(
        `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES ('digest1', 'All of it', '["synthesized","work"]', 'system', 1, 1, '[]', ?, '')`,
      ).bind(ws).run();
      const sources = Array.from({ length: SOURCES }, (_, k) => ({ id: `e-${k * 40}`, content: `memory ${k * 40}`, rowVersion: k * 40 + 1 }));
      // One edited since the digest read it, one that is in another locker by now.
      await env.DB.prepare(`UPDATE entries SET updated_at = 999999 WHERE id = ?`).bind(sources[0].id).run();
      await env.DB.prepare(`UPDATE entries SET workspace_id = 'elsewhere' WHERE id = ?`).bind(sources[1].id).run();

      const results = await env.DB.batch(rolledUpStatements(env, sources, { id: "digest1", content: "All of it", tag: "work" }, ws, DEFAULTS));
      expect(results).toHaveLength(3);
      // Not even once through the locker.
      for (const r of results) expect(r.meta.rows_read).toBeLessThan(ENTRIES);

      const expected = sources.slice(2).map(s => s.id).sort();
      const marked = await env.DB.prepare(`SELECT id FROM entries WHERE tags LIKE '%"rolled-up"%'`).all<{ id: string }>();
      expect(marked.results.map(r => r.id).sort()).toEqual(expected);
      const versions = await env.DB.prepare(`SELECT entry_id FROM entry_versions WHERE reason = 'rollup'`).all<{ entry_id: string }>();
      expect(versions.results.map(r => r.entry_id).sort()).toEqual(expected);
    } finally {
      await d1.close();
    }
  });
});
