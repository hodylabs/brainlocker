/**
 * Undo group: a trashed member whose restore would bring a key back is refused, reported as
 * "credential", and does not spend the page, so a group with more of them than a page still reaches the
 * clean members behind them and finishes. Same fixture shape as undo-group.test.ts.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import type { Env } from "../../src/env";
import type { Identity } from "../../src/lib/identity";
import { getChanges, UNDO_GROUP_PAGE, type ChangeGroup } from "../../src/brief/changes";
import { undoGroup } from "../../src/memory/undo";
import { DEFAULTS } from "../../src/config";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { makeIdentity } from "../helpers/make-identity";

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const identity: Identity = makeIdentity({ userId: "u1", role: "member", personalWorkspaceId: "ws-p", companyWorkspaceIds: [], defaultShare: "" });
const CFG = { ...DEFAULTS, QUARANTINE_STATUS_BURST: 3, QUARANTINE_WRITE_BURST: 3 };
const KEY = ["gh", "p_", "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0Fs8Kq8Zr2Lm"].join("");

describe("undoGroup() with members that hold a key", () => {
  let sqlite: SqliteD1;
  let env: Env;
  let now: number;

  beforeEach(async () => {
    sqlite = makeSqliteD1();
    env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    resetDatabaseInit();
    await initializeDatabase(env);
    now = Date.UTC(2026, 8, 27, 12, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    // A restore into a team is what is refused (a personal workspace may take a false positive back).
    await sqlite.db.prepare(`INSERT OR REPLACE INTO workspaces (id, kind, name, created_at) VALUES ('ws-p', 'company', 'Team', 0)`).run();
  });
  afterEach(() => { sqlite.close(); vi.restoreAllMocks(); });

  async function trash(id: string, content: string, deletedAt: number) {
    const rowJson = JSON.stringify({ tags: ["work"], source: "api", created_at: deletedAt - HOUR, workspace_id: "ws-p", actor_id: "u1" });
    await sqlite.db.prepare(
      `INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason, nonce)
       VALUES (?, 'ws-p', 'u1', ?, ?, '[]', '[]', ?, 'u1', 'mcp', 'forget', lower(hex(randomblob(16))))`,
    ).bind(id, content, rowJson, deletedAt).run();
    await sqlite.db.prepare(
      `INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, 'u1', 'deleted', ?, ?)`,
    ).bind(`ev-${id}`, id, JSON.stringify({ channel: "mcp", trash: true, client: "Cursor" }), deletedAt).run();
  }

  it("finishes: the refused members stay in the trash and the clean one behind them is restored", async () => {
    const refused = Array.from({ length: UNDO_GROUP_PAGE + 2 }, (_, i) => `k${i}`);
    let t = now - HOUR;
    for (const id of refused) { await trash(id, `Runner token ${KEY}`, t); t += MIN; }
    await trash("clean", "A note with nothing secret in it", t);

    const changes = await getChanges(env, identity, undefined, CFG);
    const group = changes.items.find((i): i is ChangeGroup => i.kind === "group");
    expect(group?.family).toBe("trash");

    let last: Awaited<ReturnType<typeof undoGroup>> = null;
    const seen: string[] = [];
    for (let call = 0; call < 6 && !last?.done; call++) {
      last = await undoGroup(env, identity, group!.group, { actorId: "u1", channel: "mcp" }, CFG);
      seen.push(...last!.results.map(r => `${r.id}:${r.result}`));
    }
    expect(last?.done).toBe(true);
    expect(seen).toContain("clean:restored");
    for (const id of refused) expect(seen).toContain(`${id}:credential`);

    expect(await sqlite.db.prepare(`SELECT id FROM entries WHERE id = 'clean'`).first()).not.toBeNull();
    for (const id of refused) {
      expect(await sqlite.db.prepare(`SELECT id FROM entries WHERE id = ?`).bind(id).first()).toBeNull();
      expect(await sqlite.db.prepare(`SELECT id FROM entries_trash WHERE id = ?`).bind(id).first()).not.toBeNull();
    }
    expect(JSON.stringify(seen)).not.toContain("Kq8Zr2Lm5Xp7");
  });
});
