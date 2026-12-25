/**
 * A child's note in My Locker keeps every version (childHistorySql). What an edit reads must not grow with them: rows_read of
 * the statements that cut history back, on local workerd D1, at 1,000 and 20,000 versions. Opt-in: EVAL_WORKERD=1.
 */
import { afterAll, describe, expect, it } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { buildMirrorPrune, buildPrune, buildPruneMany } from "../../src/memory/versions";

afterAll(cleanTemp);

describe.runIf(process.env.EVAL_WORKERD === "1")("cutting back a child's history on workerd", () => {
  it("reads no more at 20,000 versions than at 1,000, and removes them once there is no child", async () => {
    const read: Record<string, number[]> = {};
    for (const N of [1000, 20000]) {
      const d1 = await openD1("workerd");
      try {
        const run = (sql: string, ...args: unknown[]) => d1.db.prepare(sql).bind(...args).run() as Promise<{ meta: { rows_read: number; changes: number; duration: number } }>;
        await run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', 'o', 1)`);
        // Two children: the other one's My Locker is asked about too.
        for (const who of ["a", "b"]) {
          await run(`INSERT INTO workspaces (id, kind, created_at) VALUES (?, 'personal', 1)`, `ws-${who}`);
          await run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'admin', 1)`, who, `ws-${who}`);
          await run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at, confirmed_at) VALUES (?, 'child', 'o', 1, 1)`, who);
        }
        await run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES ('n', 'x', '[]', 'claude', 1, '[]', 'ws-b', 'b')`);
        for (let at = 1; at <= N; at += 500) {
          await run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, reason, created_at)
            WITH RECURSIVE c(x) AS (SELECT ?1 UNION ALL SELECT x + 1 FROM c WHERE x < ?2) SELECT 'n', 'ws-b', x, 'x', '[]', 'update', x FROM c`, at, Math.min(at + 499, N));
        }
        const cuts = { one: buildPrune("n", 20), many: buildPruneMany(["n"], 20), synced: buildPrune("n", 20, true), mirror: buildMirrorPrune("n", 20) };
        for (const [name, { sql, bindings }] of Object.entries(cuts)) {
          const { meta } = await run(sql, ...bindings);
          expect(meta.changes).toBe(0);
          (read[name] ??= []).push(meta.rows_read);
        }
        // A note only a sync ever wrote, one version over the number: that one goes, and it stays cheap.
        await run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES ('s', 'x', '[]', 'notion', 1, '[]', 'ws-b', 'b')`);
        await run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, reason, created_at)
          WITH RECURSIVE c(x) AS (SELECT ?1 UNION ALL SELECT x + 1 FROM c WHERE x < ?1 + 20) SELECT 's', 'ws-b', x, 'x', '[]', 'mirror', x FROM c`, N);
        const cut = buildPrune("s", 20, true);
        const only = (await run(cut.sql, ...cut.bindings)).meta;
        expect(only.changes).toBe(1);
        (read.onlySynced ??= []).push(only.rows_read);
        await run(`DELETE FROM family_members`);
        const { meta } = await run(cuts.one.sql, ...cuts.one.bindings);
        expect(meta.changes).toBeGreaterThan(N - 21);
        console.log(`${N} versions, no child any more: rows_read ${meta.rows_read}, ${meta.duration} ms`);
      } finally { await d1.close(); }
    }
    console.log(JSON.stringify(read));
    for (const [few, many] of Object.values(read)) { expect(many).toBe(few); expect(many).toBeLessThan(60); }
  }, 300_000);
});
