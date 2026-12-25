/**
 * A note with as many large versions as an install may keep (VERSION_KEEP goes to 500, a text to 128 KiB) through a merge, its
 * undo and the deletion of its locker, on local workerd D1. D1 returns about 50 MB at once and a Worker holds 128 MB, so no
 * statement may answer with more than a small part of it. Opt-in: EVAL_WORKERD=1.
 */
import { afterAll, describe, expect, it } from "vitest";
import { cleanTemp } from "../helpers/tmp";
import { makeApprovalTeam } from "../helpers/approval-team";
import { drainTeamDeletion } from "../../src/teams/delete";

afterAll(cleanTemp);
const A = "ws-design", B = "ws-field", KEY = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const VERSIONS = Number(process.env.MH_N ?? 500), HOLDS_KEY = 40;
const MB = 1024 * 1024;

describe.runIf(process.env.EVAL_WORKERD === "1")("a note with a very large history on workerd", () => {
  it("goes through a merge, its undo and a deletion, a part at a time", async () => {
    const w = await makeApprovalTeam();
    try {
      const ada = await w.person("Ada"), bo = await w.person("Bo");
      for (const id of [A, B]) {
        await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?1, 'company', ?1, ?2)`, id, Date.now() + 1000);
        await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, 'owner')`, ada.id, id);
      }
      const big = await w.seed(bo, A), small = await w.seed(bo, A);
      for (let at = 1; at <= VERSIONS; at += 50) {
        await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, reason, created_at)
          WITH RECURSIVE c(x) AS (SELECT ?1 UNION ALL SELECT x + 1 FROM c WHERE x < ?1 + 49)
          SELECT ?2, ?3, x, x || CASE x WHEN ?4 THEN ' ' || ?5 ELSE '' END || replace(hex(zeroblob(26190)), '00', ' word'), '[]', 'update', x FROM c`, at, big, A, HOLDS_KEY, KEY);
      }
      const held = async () => Object.fromEntries((await w.rows(`SELECT workspace_id AS ws, COUNT(*) AS n FROM entry_versions GROUP BY 1`)).map((r) => [r.ws, r.n]));
      expect((await w.row(`SELECT SUM(length(content)) AS n FROM entry_versions`)).n).toBeGreaterThan(60 * MB);

      let most = 0;
      const db = w.env.DB as any, prepare = db.prepare;
      const weigh = (r: any) => { most = Math.max(most, (r?.results ?? []).reduce((n: number, row: any) => n + String(row.content ?? "").length, 0)); return r; };
      db.prepare = (sql: string) => {
        const wrap = (s: any): any => ({ ...s, bind: (...a: unknown[]) => wrap(s.bind(...a)), all: async () => weigh(await s.all()) });
        return wrap(prepare.call(db, sql));
      };
      const batch = db.batch;
      db.batch = async (list: any[]) => { const all = await batch.call(db, list); all.forEach(weigh); return all; };
      const through = async (what: string, first: () => Promise<{ status: number; body: any }>) => {
        most = 0;
        const before = Date.now();
        let res = await first();
        let steps = 1, slowest = Date.now() - before;
        for (; res.status === 202 && steps < 40; steps++) {
          const from = Date.now();
          res = await w.signedIn(ada, "POST", "/moves/continue", { id: res.body.id });
          slowest = Math.max(slowest, Date.now() - from);
        }
        console.log(`${what}: ${steps} steps, the slowest ${slowest} ms, at most ${(most / MB).toFixed(1)} MB in one answer`);
        expect(res.status).toBe(200);
        return res.body;
      };

      const { body } = await w.signedIn(ada, "GET", `/moves/preview?from=${A}&to=${B}`);
      const moved = await through("merge", () => w.signedIn(ada, "POST", "/moves", { from: A, to: B, seen: body.seen }));
      expect(moved).toMatchObject({ state: "moved", moved: 2 });
      // Read, and never much at once. The other two read no text of it.
      expect(most).toBeGreaterThan(MB);
      expect(most).toBeLessThan(5 * MB);
      expect(await held()).toEqual({ [A]: HOLDS_KEY, [B]: VERSIONS - HOLDS_KEY });
      expect((await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = ?`, small)).ws).toBe(B);

      expect(await through("undo", () => w.signedIn(ada, "POST", "/moves/undo", { id: moved.id }))).toMatchObject({ state: "undone" });
      expect(await held()).toEqual({ [A]: VERSIONS });

      expect(most).toBeLessThan(MB);
      const from = Date.now();
      expect((await w.signedIn(ada, "POST", "/team/delete", { team: A, to: "authors", confirmName: A })).status).toBeLessThan(300);
      let steps = 1;
      let { done } = await drainTeamDeletion(w.env, A);
      for (; !done && steps < 40; steps++) ({ done } = await drainTeamDeletion(w.env, A));
      console.log(`deletion: ${steps} steps in ${Date.now() - from} ms`);
      expect(done).toBe(true);
      expect(await held()).toEqual({ [bo.personal]: VERSIONS });
      expect(most).toBeLessThan(MB);
    } finally { await w.close(); }
  }, 600_000);
});
