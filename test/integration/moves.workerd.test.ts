/**
 * Merging lockers (src/moves/) against a real workerd D1: it refuses a bound value that no placeholder uses and an
 * expression that is too deep, which node:sqlite accepts. Opt in with EVAL_WORKERD=1.
 */
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeApprovalTeam } from "../helpers/approval-team";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import type { Env } from "../../src/env";

afterAll(cleanTemp);

/** Closed when the test ends, the last one first, also when one of them fails. */
async function team() {
  const d1 = await openD1("workerd");
  onTestFinished(() => d1.close());
  const w = await makeApprovalTeam({ db: d1.db as unknown as Env["DB"] });
  onTestFinished(() => w.close());
  return w;
}

describe.runIf(process.env.EVAL_WORKERD === "1")("merging lockers on workerd", () => {
  it("previews, merges, undoes, merges again and ends", async () => {
    const w = await team();
    const [A, B] = ["ws-a", "ws-b"];
    const through = async (path: string, body: unknown) => {
      let res = await w.signedIn(w.admin, "POST", path, body);
      for (let i = 0; res.status === 202 && i < 30; i++) res = await w.signedIn(w.admin, "POST", "/moves/continue", { id: res.body.id });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    const merge = async () => {
      const seen = await w.signedIn(w.admin, "GET", `/moves/preview?from=${A}&to=${B}`);
      expect(seen.status, JSON.stringify(seen.body)).toBe(200);
      return { seen: seen.body, done: await through("/moves", { from: A, to: B, seen: seen.body.seen }) };
    };
    try {
      await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name IN ('TEAM_LOCKERS', 'COMPANY_LOCKER')`);
      for (const id of [A, B]) await w.run(`INSERT INTO workspaces (id, kind, name, created_at, retention_days, retention_from) VALUES (?, 'company', ?, ?, 100, 1)`, id, id, Date.now() + 1000);
      for (const [who, ws, role] of [[w.sam.id, A, "member"], [w.eli.id, A, "member"], [w.gina.id, B, "owner"], [w.admin.id, A, "owner"]]) await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, ?)`, who, ws, role);
      const mine = await w.seed(w.sam, A);
      const twin = await w.seed(w.sam, A, { content: "same" });
      const theirs = await w.seed(w.gina, B, { content: "same" });
      await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e1', ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, mine, twin, A);
      await w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (1, ?, ?, 1, 'before', '[]', ?, 'rest', 'update', 5)`, mine, A, w.sam.id);
      for (const [id, ws] of [["s1", A], ["s2", B]]) {
        await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, 'report', 1, 1)`, id, ws);
        await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES (?, 1, 'd', 't', 'h', 'published', ?, 1)`, id, w.sam.id);
      }
      for (const [ws, id] of [[A, "alpha"], [A, "one"], [B, "two"]]) await w.run(`INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at) VALUES (?, ?, ?, '', '[]', 'active', 1)`, id, ws, id === "alpha" ? "Alpha" : "Same");
      await w.run(`INSERT INTO backup_storage (id, set_by, team_ids, host, region, bucket, folder, keys_sealed, my_locker, every, saved_at, next_at, room, run_id, parts) VALUES ('main', ?, ?, 'h', 'r', 'b', 'f', 'k', 0, 'day', 1, 5, 1, '', '[]')`, w.admin.id, JSON.stringify([A]));

      const first = await merge();
      expect(first.seen).toMatchObject({ notes: 2, doubled: 1, skills_renamed: [{ from: "report", to: "report-2" }], projects_joined: [{ name: "Same", into: "Same" }], backup: "ends", retention: { days: 100, old: 2 } });
      expect(first.done).toMatchObject({ state: "moved", moved: 2, doubled: 1 });
      expect(await w.rows(`SELECT id FROM entries WHERE workspace_id = ? ORDER BY id`, B)).toEqual([mine, theirs].sort().map((id) => ({ id })));

      // Removed since, so the undo gives them no place again.
      expect((await w.signedIn(w.admin, "POST", "/team/members/remove", { id: w.eli.id })).status).toBe(200);
      expect((await w.row(`SELECT detail FROM locker_moves WHERE id = ?`, first.done.id)).detail).toContain('"removed":1');
      expect((await w.signedIn(w.admin, "GET", `/moves/undo?id=${first.done.id}`)).body).toMatchObject({ back: 2, people_not_back: 1 });
      expect(await through("/moves/undo", { id: first.done.id })).toMatchObject({ state: "undone", back: 2 });
      expect(await w.rows(`SELECT id FROM entries WHERE workspace_id = ? ORDER BY id`, A)).toEqual([mine, twin].sort().map((id) => ({ id })));
      expect((await w.row(`SELECT team_ids FROM backup_storage`)).team_ids).toBe(JSON.stringify([A]));

      const again = await merge();
      vi.useFakeTimers({ now: Date.now() + 40 * 24 * 3600_000, toFake: ["Date"] });
      await runNightlyCleanup(w.env, w.ctx);
      expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, A)).toHaveLength(0);
      expect((await w.row(`SELECT state FROM locker_moves WHERE id = ?`, again.done.id)).state).toBe("final");
    } finally { vi.useRealTimers(); }
  }, 120_000);

  it("keeps a removed person's My Locker, shares it, takes it back, shares it again and ends", async () => {
    const w = await team();
    const post = async (path: string, body: unknown) => {
      let res = await w.signedIn(w.admin, "POST", `/leavers/${path}`, body);
      for (let i = 0; res.status === 202 && i < 30; i++) res = await w.signedIn(w.admin, "POST", "/leavers/continue", { id: res.body.id });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body;
    };
    try {
      await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name IN ('TEAM_LOCKERS', 'COMPANY_LOCKER')`);
      await post("settings", { on: true });
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) ids.push(await w.seed(w.sam));
      const key = await w.seed(w.sam, undefined, { content: "token ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" });
      const [eli] = [await w.seed(w.eli)];
      for (const p of [w.sam, w.eli]) expect((await w.signedIn(w.admin, "POST", "/team/members/remove", { id: p.id })).body).toMatchObject({ kept: true });
      expect((await w.signedIn(w.admin, "GET", `/leavers/preview?id=${w.sam.id}&people=${w.gina.id}`)).body).toMatchObject({ notes: 13 });
      const made = await post("share", { id: w.sam.id, name: "Handover", people: [w.gina.id] });
      expect(made).toMatchObject({ state: "moved", moved: 12, stayed: 1 });
      expect((await w.signedIn(w.admin, "GET", `/leavers/undo?id=${made.id}`)).body).toMatchObject({ back: 12 });
      expect(await post("undo", { id: made.id })).toMatchObject({ state: "undone", back: 12 });
      const { seen } = (await w.signedIn(w.admin, "GET", `/leavers/preview?id=${w.sam.id}&to=${made.to.id}`)).body;
      await post("share", { id: w.sam.id, to: made.to.id, seen });
      await post("return", { id: w.eli.id });
      expect((await w.signedIn(w.admin, "GET", "/leavers")).body.kept).toEqual([]);
      vi.useFakeTimers({ now: Date.now() + 40 * 24 * 3600_000, toFake: ["Date"] });
      for (let i = 0; i < 3; i++) await runNightlyCleanup(w.env, w.ctx);
      const left = async (id: string) => (await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = ?`, id))?.ws;
      expect([await left(ids[0]), await left(key), await left(eli)]).toEqual([made.to.id, undefined, w.eli.personal]);
      vi.useRealTimers();
      await post("settings", { on: false });
    } finally { vi.useRealTimers(); }
  }, 120_000);
});
