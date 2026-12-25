/** The activity log says what was done, wherever the run that does it ends: the event is in the batch of the change. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMember } from "../../src/lib/team-admin";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { endedAfter } from "../helpers/ended";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";

let t: TrashEnv;
afterEach(() => { t?.close(); vi.restoreAllMocks(); });
async function world() {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  t = await makeTrashEnv();
}
/** Ends the nightly clean-up after every possible number of calls and asks `check` right then, and again after a whole one. `whole`: nothing was cut off. */
async function everywhere(seed: () => Promise<unknown>, check: (at: string, whole: boolean) => Promise<unknown>) {
  for (let n = 0; ; n++) {
    await world();
    await seed();
    const { ended } = await endedAfter(t.env, n, env => runNightlyCleanup(env));
    await check(`ended after ${n}`, !ended);
    await runNightlyCleanup(t.env);
    await check(`ended after ${n}, and the night after`, true);
    t.close();
    if (!ended) return;
  }
}

describe("what the nightly clean-up did is in the log", () => {
  it("a removal, once, as soon as the notes are gone", async () => {
    let person = "";
    await everywhere(async () => {
      const { member } = await createMember(t.env, { name: "Ada" });
      person = member.userId;
      t.seed("p", { workspace_id: member.personalWorkspaceId, actor_id: member.userId });
      await t.sqlite.db.prepare(`UPDATE users SET removed_at = 5 WHERE id = ?`).bind(person).run();
    }, async (at, whole) => {
      const events = await t.all<{ payload: string }>(`SELECT payload FROM admin_events WHERE event = 'member_removed' AND target_user_id = ?`, person);
      const gone = !(await t.one(`SELECT 1 FROM entries WHERE id = 'p'`));
      if (whole) expect(gone, at).toBe(true);
      expect(events.map(e => JSON.parse(e.payload)), at).toEqual(gone ? [{ removedEntries: 1, removedVectors: 0, resumed: true }] : []);
    });
  });

  it("notes past their locker's time, each one and how many", async () => {
    await everywhere(async () => {
      await t.sqlite.db.prepare(`UPDATE workspaces SET retention_days = 30, retention_from = 1 WHERE id = ?`).bind(t.roots.companyWorkspaceId).run();
      for (let i = 0; i < 60; i++) t.seed(`n${i}`, { workspace_id: t.roots.companyWorkspaceId, vector_ids: `["v${i}"]` });
    }, async (at, whole) => {
      const one = async (sql: string) => (await t.one<{ n: number }>(sql))!.n;
      const trashed = await one(`SELECT COUNT(*) AS n FROM entries_trash WHERE reason = 'retention'`);
      if (whole) expect(trashed, at).toBe(60);
      expect(await one(`SELECT COUNT(*) AS n FROM entry_events e JOIN entries_trash t ON t.id = e.entry_id WHERE e.event = 'deleted' AND json_extract(e.payload, '$.deletedVectors') = 1`), at).toBe(trashed);
      expect(await one(`SELECT COALESCE(SUM(json_extract(payload, '$.count')), 0) AS n FROM admin_events WHERE event = 'retention_applied'`), at).toBe(trashed);
    });
  });
});
