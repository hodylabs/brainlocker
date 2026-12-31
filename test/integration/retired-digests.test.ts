/**
 * The night after a memory was forgotten or marked Wrong: the hidden digest built on it goes to the trash and its other sources
 * are free for a new one. Upstream 8d6ece84 (#496), done our way. Real SQL, and with EVAL_WORKERD=1 a real local D1.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openD1 } from "../eval/d1";
import { cleanTemp } from "../helpers/tmp";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";
import type { Env } from "../../src/env";
import { DEFAULTS } from "../../src/config";
import { applyStatus, forgetEntry } from "../../src/capture/lifecycle";
import { compressTag } from "../../src/compression/digest";
import { retirableDigestsSql, retireHiddenDigests, RETIRE_DIGESTS_NIGHTLY } from "../../src/compression/retire";
import { runNight } from "../../src/runtime/night";

const OLD = Date.now() - 200 * 86_400_000;
const WORKERD = process.env.EVAL_WORKERD === "1";
let d1: Awaited<ReturnType<typeof openD1>> | null;
let w: ApprovalTeam;
const patchable = (db: D1Database) => ({ prepare: (sql: string) => db.prepare(sql), batch: (l: D1PreparedStatement[]) => db.batch(l), exec: (sql: string) => db.exec(sql) }) as unknown as D1Database;

beforeEach(async () => {
  d1 = WORKERD ? await openD1("workerd") : null;
  w = await makeApprovalTeam(d1 ? { db: patchable(d1.db as unknown as Env["DB"]) } : {});
  w.state.ai = "Ledger work covers invoices, payroll and the quarterly close.";
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); await d1?.close(); });
afterAll(cleanTemp);

const mine = () => w.admin.personal;
const text = (i: number | string) => `Ledger invoice payroll close note ${i} about quarterly books.`;
/** `n` sources and the digest the real rollup makes of them. */
async function digest(n = 12, ws = mine(), tag = "ledger", p = "s"): Promise<string> {
  for (let i = 0; i < n; i++) await w.seed(w.admin, ws, { id: `${p}${i}`, content: text(`${p}${i}`), tags: JSON.stringify([tag]), created_at: OLD + i, updated_at: OLD + i });
  const made = await compressTag(tag, w.env, w.ctx, { workspaceIds: [ws] });
  await w.flush();
  expect(made.synthesizedId).toBeTruthy();
  return made.synthesizedId!;
}
const change = () => ({ actorId: w.admin.id, channel: "rest" as const });
const wrong = (id: string, ws = mine()) => applyStatus(id, "deprecated", w.env, change(), DEFAULTS, ws);
const night = (slice: string | null = mine()) => retireHiddenDigests(w.env, slice);
const note = (id: string) => w.row(`SELECT * FROM entries WHERE id = ?`, id);
const tags = async (id: string) => JSON.parse((await note(id)).tags) as string[];
const trash = () => w.rows(`SELECT id, reason, workspace_id, deleted_by, channel FROM entries_trash ORDER BY id`);
const inDigest = async (p = "s") => (await w.rows(`SELECT id FROM entries WHERE id GLOB ? AND (tags LIKE '%"rolled-up"%' OR content LIKE '%[Digest: %')`, `${p}[0-9]*`)).length;

describe("the night after a source was wrong", () => {
  it("moves the digest to the trash and frees every source, and the next digest is made without the wrong one", async () => {
    const id = await digest();
    const text_at = (await note("s1")).text_changed_at;
    const vectors = JSON.parse((await note(id)).vector_ids) as string[];
    expect(vectors.length).toBeGreaterThan(0);
    const gone = vi.spyOn(w.env.VECTORIZE, "deleteByIds");
    await wrong("s0");
    expect(await night()).toBe(1);
    expect(gone.mock.calls.flatMap(([ids]) => ids)).toEqual(vectors);
    expect(await note(id)).toBeUndefined();
    expect(await trash()).toEqual([{ id, reason: "retracted", workspace_id: mine(), deleted_by: "", channel: "system:digest" }]);
    expect(await inDigest()).toBe(0);
    expect(await note("s1")).toMatchObject({ content: text("s1"), tags: '["ledger"]', text_changed_at: text_at });
    expect(await tags("s0")).toContain("status:deprecated");
    expect((await w.row(`SELECT payload FROM entry_events WHERE entry_id = ? AND event = 'deleted'`, id)).payload).toContain('"reason":"retracted"');

    const next = await compressTag("ledger", w.env, w.ctx, { workspaceIds: [mine()] });
    expect(next.entriesUsed).toBe(11);
    expect((await note("s1")).content).toContain(`[Digest: ${next.synthesizedId}]`);
    expect(await tags("s0")).not.toContain("rolled-up");
    expect((await w.mcp(w.admin, "digest", { tag: "ledger" })).text).toContain("quarterly close");
    expect(await night()).toBe(0);
  });

  it("does it before the digests of the same night", async () => {
    const old = await digest();
    await wrong("s0");
    // Tonight is this locker's turn (runtime/rotation.ts).
    const before = await w.row(`SELECT MAX(workspace_id) AS w FROM entries WHERE workspace_id < ?`, mine());
    await w.run(`UPDATE maintenance_cursor SET workspace_id = ? WHERE id = 1`, before?.w ?? "");
    await runNight(w.env, w.ctx);
    await w.flush();
    const made = await w.rows(`SELECT id FROM entries WHERE tags LIKE '%"synthesized"%'`);
    expect(made).toHaveLength(1);
    expect(made[0].id).not.toBe(old);
    expect((await trash()).map(t => t.id)).toEqual([old]);
  });

  it("keeps the history of a source readable, and says what happened", async () => {
    const id = await digest();
    await wrong("s0");
    await night();
    const versions = await w.rows(`SELECT seq, reason, content, prior_length, channel, meta FROM entry_versions WHERE entry_id = 's1' ORDER BY seq`);
    expect(versions).toMatchObject([
      { seq: 1, reason: "rollup", content: null },
      { seq: 2, reason: "rollup", content: `${text("s1")}\n\n[Digest: ${id}]`, prior_length: null, channel: "system:digest", meta: JSON.stringify({ digestId: id, released: true }) },
    ]);
    expect((await w.mcp(w.admin, "get", { id: "s1", version: 1 })).text).toContain(text("s1"));
    expect((await w.mcp(w.admin, "get", { id: "s1", version: 2 })).text).toContain(`[Digest: ${id}]`);
    expect((await w.mcp(w.admin, "history", { id: "s1" })).text).toMatch(/v2 .* no longer rolled up · by/);
    const items = (await w.rest(w.admin, "GET", "/entry?id=s1")).body.entry.history.items.filter((i: any) => i.kind === "change");
    expect(items.map((i: any) => i.reason)).toEqual(["rollup_released", "rollup"]);
  });

  it("frees a source a person added to since, with what they added", async () => {
    const id = await digest();
    await w.run(`UPDATE entries SET content = content || char(10) || 'Paid in June.' WHERE id = 's1'`);
    await wrong("s0");
    await night();
    expect((await note("s1")).content).toBe(`${text("s1")}\nPaid in June.`);
    expect((await w.row(`SELECT content FROM entry_versions WHERE entry_id = 's1' ORDER BY seq DESC LIMIT 1`)).content).toContain(`[Digest: ${id}]\nPaid in June.`);
  });

  it("does the same when the source was forgotten, and that one comes back from the trash as an ordinary note", async () => {
    const id = await digest();
    await forgetEntry("s0", w.env, change(), { reason: "forget", config: DEFAULTS, purge: false }, mine());
    expect(await night()).toBe(1);
    expect(await inDigest()).toBe(0);
    expect((await w.rest(w.admin, "POST", "/restore", { id: "s0" })).body).toMatchObject({ ok: true });
    // Its text stays: the versions before it are kept as a length of this text.
    expect(await note("s0")).toMatchObject({ content: `${text("s0")}\n\n[Digest: ${id}]`, tags: '["ledger"]' });
    expect((await trash()).map(t => t.id)).toEqual([id]);
  });

  it("keeps the versions of a restored source readable, and its last addition can be undone", async () => {
    const id = await digest();
    const marked = `${text("s0")}\n\n[Digest: ${id}]`;
    expect((await w.rest(w.admin, "POST", "/append", { id: "s0", addition: "Paid." })).body).toMatchObject({ ok: true });
    const added = (await note("s0")).content;
    await forgetEntry("s0", w.env, change(), { reason: "forget", config: DEFAULTS, purge: false }, mine());
    expect(await night()).toBe(1);
    await w.rest(w.admin, "POST", "/restore", { id: "s0" });
    expect((await note("s0")).content).toBe(added);
    expect((await w.rest(w.admin, "POST", "/undo", { id: "s0" })).body).toMatchObject({ ok: true });
    expect([marked, text("s0")]).toContain((await note("s0")).content);
    expect(await tags("s0")).not.toContain("rolled-up");
  });

  it("frees a source that quotes the mark of another digest, and leaves the quote", async () => {
    const quote = "Copied from a note.\n\n[Digest: some-other-id]";
    await w.seed(w.admin, mine(), { id: "q", content: quote, tags: '["ledger"]', created_at: OLD, updated_at: OLD });
    const id = await digest();
    expect((await note("q")).content).toBe(`${quote}\n\n[Digest: ${id}]`);
    await wrong("q");
    expect(await tags(id)).toContain("retracted-source");
    expect(await night()).toBe(1);
    expect((await note("q")).content).toBe(quote);
    expect(await tags("q")).not.toContain("rolled-up");
    const rolled = (await w.row(`SELECT seq FROM entry_versions WHERE entry_id = 'q' AND reason = 'status'`)).seq;
    expect((await w.rest(w.admin, "POST", "/undo", { id: "q", to_version: rolled })).body).toMatchObject({ ok: true });
    expect((await note("q")).content).toBe(quote);
  });

  it("goes by the digest that was written down, not by a mark somebody added to the text", async () => {
    const id = await digest();
    const added = "\n\n[Digest: some-other-id]";
    await w.run(`UPDATE entries SET content = content || ? WHERE id IN ('s0', 's1')`, added);
    await wrong("s0");
    expect(await tags(id)).toContain("retracted-source");
    expect(await night()).toBe(1);
    expect((await note("s1")).content).toBe(`${text("s1")}${added}`);
    expect(await inDigest()).toBe(2);
    expect(await tags("s1")).toEqual(["ledger"]);
  });

  it("frees a source whose text was written anew, and one whose version with the digest is gone", async () => {
    const id = await digest();
    await w.run(`UPDATE entries SET content = 'All new.' WHERE id = 's1'`);
    await w.run(`DELETE FROM entry_versions WHERE entry_id IN ('s0', 's2')`);
    await wrong("s0");
    expect(await tags(id)).toContain("retracted-source");
    expect(await night()).toBe(1);
    expect([(await note("s1")).content, (await note("s2")).content]).toEqual(["All new.", text("s2")]);
    expect(await inDigest()).toBe(0);
  });

  /** Runs `act` right before the batch with a statement that begins like `sql`: after everything read before it. */
  const between = (sql: string, act: () => Promise<unknown>) => {
    const { batch, prepare } = w.env.DB;
    let next = false;
    w.env.DB.prepare = ((q: string) => { next ||= q.trimStart().startsWith(sql); return prepare.call(w.env.DB, q); }) as typeof prepare;
    w.env.DB.batch = (async (l: D1PreparedStatement[]) => {
      if (next) { Object.assign(w.env.DB, { batch, prepare }); await act(); }
      return batch.call(w.env.DB, l);
    }) as typeof batch;
  };

  it("frees one that comes back from the trash between its read and its write", async () => {
    await digest();
    await wrong("s0");
    await forgetEntry("s1", w.env, change(), { reason: "forget", config: DEFAULTS, purge: false }, mine());
    between("INSERT INTO entries_trash", () => w.rest(w.admin, "POST", "/restore", { id: "s1" }));
    expect(await night()).toBe(1);
    expect(await note("s1")).toMatchObject({ content: text("s1"), tags: '["ledger"]' });
    expect(await inDigest()).toBe(0);
  });

  it("restores one as an ordinary note when the night takes its digest in the middle of that", async () => {
    await digest();
    await wrong("s0");
    await forgetEntry("s1", w.env, change(), { reason: "forget", config: DEFAULTS, purge: false }, mine());
    between("INSERT INTO entries (id", async () => { expect(await night()).toBe(1); });
    expect((await w.rest(w.admin, "POST", "/restore", { id: "s1" })).body).toMatchObject({ ok: true });
    expect(await tags("s1")).toEqual(["ledger"]);
  });

  it("an undo changes nothing when the night takes the digest in the middle of it, and the next one frees the note", async () => {
    await digest();
    const rolled = (await note("s1")).content;
    await w.run(`UPDATE entries SET tags = '["ledger"]', content = 'Written anew.' WHERE id = 's1'`);
    await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, state, actor_id, channel, reason, meta, valid_from, created_at) VALUES ('s1', ?, 2, ?, '["ledger","rolled-up"]', '{}', ?, 'rest', 'update', '{}', 1, 2)`, mine(), rolled, w.admin.id);
    await wrong("s0");
    between("INSERT INTO entry_versions", async () => { expect(await night()).toBe(1); });
    expect((await w.rest(w.admin, "POST", "/undo", { id: "s1" })).status).toBe(409);
    expect((await note("s1")).content).toBe("Written anew.");
    expect((await w.rest(w.admin, "POST", "/undo", { id: "s1" })).body).toMatchObject({ ok: true });
    expect(await note("s1")).toMatchObject({ content: text("s1") });
    expect(await tags("s1")).not.toContain("rolled-up");
  });

  it("waits when a request for a source comes in between its read and its write", async () => {
    const id = await digest(12, w.team);
    await wrong("s0", w.team);
    between("INSERT INTO entries_trash", () => w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, status, created_at) VALUES ('r', 'edit', 's1', ?, ?, 'x', 'h', 'pending', 1)`, w.team, w.admin.id));
    expect(await night(w.team)).toBe(0);
    expect([await inDigest(), (await note(id)).id]).toEqual([12, id]);
    expect((await w.row(`SELECT status FROM share_requests WHERE id = 'r'`)).status).toBe("pending");
  });

  it("restores a source as it was while its digest is still there", async () => {
    const id = await digest();
    await forgetEntry("s0", w.env, change(), { reason: "forget", config: DEFAULTS, purge: false }, mine());
    await w.rest(w.admin, "POST", "/restore", { id: "s0" });
    expect((await note("s0")).content).toBe(`${text("s0")}\n\n[Digest: ${id}]`);
    expect(await tags("s0")).toContain("rolled-up");
    expect(await tags(id)).not.toContain("retracted-source");
  });

  it("an undo does not put a note back into a digest that is gone", async () => {
    await digest();
    await wrong("s0");
    await night();
    const wrongVersion = (await w.row(`SELECT seq FROM entry_versions WHERE entry_id = 's0' AND reason = 'status'`)).seq;
    expect((await w.rest(w.admin, "POST", "/undo", { id: "s0", to_version: wrongVersion })).body).toMatchObject({ ok: true });
    expect((await note("s0")).content).toBe(text("s0"));
    expect(await tags("s0")).not.toContain("rolled-up");
    expect(await tags("s0")).not.toContain("status:deprecated");
  });

  it("an undo of the freeing itself changes no text and does not bring the mark back", async () => {
    await digest();
    await wrong("s0");
    await night();
    expect((await w.rest(w.admin, "POST", "/undo", { id: "s1" })).body).toMatchObject({ ok: true, status: "no_change", changed: false });
    expect((await note("s1")).content).toBe(text("s1"));
    expect(await tags("s1")).not.toContain("rolled-up");
  });
});

describe("what stays", () => {
  it("one that a person takes back out of the trash is theirs, and stays", async () => {
    const id = await digest();
    await wrong("s0");
    await night();
    expect((await w.rest(w.admin, "POST", "/restore", { id })).body).toMatchObject({ ok: true });
    expect(await tags(id)).toEqual(expect.arrayContaining(["user-edited", "retracted-source"]));
    expect(await night()).toBe(0);
    expect(await note(id)).toBeDefined();
    expect((await w.mcp(w.admin, "list_recent", { n: 30 })).text).toContain(id);
  });

  for (const tag of ["user-edited", "status:canonical"]) it(`one that is ${tag}, with its sources`, async () => {
    const id = await digest();
    await w.run(`UPDATE entries SET tags = json_insert(tags, '$[#]', ?) WHERE id = ?`, tag, id);
    await wrong("s0");
    expect(await tags(id)).toContain("retracted-source");
    expect(await night()).toBe(0);
    expect(await note(id)).toBeDefined();
    expect(await inDigest()).toBe(12);
  });

  it("one whose sources are all fine, a waiting insight, and a note of a person with the same marks", async () => {
    const id = await digest();
    await w.seed(w.admin, mine(), { id: "insight", tags: '["auto-insight","retracted-source","status:draft"]', source: "system", actor_id: "" });
    await w.seed(w.admin, mine(), { id: "own", tags: '["synthesized","retracted-source"]' });
    expect(await night()).toBe(0);
    for (const x of [id, "insight", "own"]) expect(await note(x), x).toBeDefined();
  });

  it("one under a legal hold, and one with a source that waits for an approver", async () => {
    const id = await digest(12, w.team);
    await wrong("s0", w.team);
    await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h', 'n', 'r', 'locker', ?, 1, 'o')`, w.team);
    expect(await night(w.team)).toBe(0);
    await w.run(`UPDATE holds SET ended_at = 2`);
    await w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, status, created_at) VALUES ('r', 'edit', 's1', ?, ?, 'x', 'h', 'pending', 1)`, w.team, w.admin.id);
    expect(await night(w.team)).toBe(0);
    expect([await inDigest(), (await note(id)).id]).toEqual([12, id]);
    await w.run(`DELETE FROM share_requests`);
    expect(await night(w.team)).toBe(1);
  });

  it("everything, when a person edits the digest between the read and the write", async () => {
    const id = await digest();
    await wrong("s0");
    const batch = w.env.DB.batch;
    w.env.DB.batch = (async (l: D1PreparedStatement[]) => {
      w.env.DB.batch = batch;
      await w.run(`UPDATE entries SET tags = json_insert(tags, '$[#]', 'user-edited') WHERE id = ?`, id);
      return batch.call(w.env.DB, l);
    }) as typeof batch;
    expect(await night()).toBe(0);
    expect(await note(id)).toBeDefined();
    expect([await inDigest(), await trash()]).toEqual([12, []]);
    expect(await w.rows(`SELECT 1 FROM entry_versions WHERE meta LIKE '%released%'`)).toEqual([]);
  });
});

describe("lockers", () => {
  it("only tonight's, and a mark that names a digest of another locker frees nothing there", async () => {
    const here = await digest(12, w.team, "ledger", "t");
    const other = await digest(12, mine(), "payroll", "m");
    await w.seed(w.sam, w.sam.personal, { id: "x1", content: `Hand written\n\n[Digest: ${here}]`, tags: '["rolled-up"]' });
    await wrong("t0", w.team);
    await wrong("m0");
    expect(await night(w.team)).toBe(1);
    expect((await trash()).map(t => t.id)).toEqual([here]);
    expect([await inDigest("t"), await inDigest("m"), await inDigest("x")]).toEqual([0, 12, 1]);
    expect(await night(null)).toBe(1);
    expect((await trash()).map(t => t.id).sort()).toEqual([here, other].sort());
  });

  it("a closed locker is left alone", async () => {
    await digest(12, w.team, "ledger", "t");
    await wrong("t0", w.team);
    await w.run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'COMPANY_LOCKER'`);
    expect([await night(w.team), await night(null)]).toEqual([0, 0]);
    await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'COMPANY_LOCKER'`);
    expect(await night(w.team)).toBe(1);
  });
});

describe("its cost", () => {
  it("is one read on a night without any, and that reads no note of a person", async () => {
    const id = await digest();
    const calls = vi.spyOn(w.env.DB, "prepare");
    expect(await night()).toBe(0);
    expect(calls).toHaveBeenCalledTimes(1);
    calls.mockRestore();
    const plan = (await w.rows<{ detail: string }>(`EXPLAIN QUERY PLAN ${retirableDigestsSql(true)}`, 4, mine())).map(r => r.detail).join("\n");
    expect(plan).toContain("SEARCH e USING INDEX idx_entries_source (source=?)");
    await wrong("s0");
    expect(await night()).toBe(1);
    expect((await trash()).map(t => t.id)).toEqual([id]);
  });

  it("is bounded for a night, and one batch for a locker", async () => {
    for (let d = 0; d <= RETIRE_DIGESTS_NIGHTLY; d++) await digest(10, mine(), `topic${d}`, `d${d}x`);
    for (let d = 0; d <= RETIRE_DIGESTS_NIGHTLY; d++) await wrong(`d${d}x0`);
    const batches = vi.spyOn(w.env.DB, "batch");
    expect(await night()).toBe(RETIRE_DIGESTS_NIGHTLY);
    expect(batches.mock.calls.filter(([l]) => l.length > 6)).toHaveLength(1);
    expect(await night()).toBe(1);
    expect(await inDigest("d")).toBe(0);
  });

  it("one that has to wait does not keep the others from their turn", async () => {
    const ids: string[] = [];
    for (let d = 0; d <= RETIRE_DIGESTS_NIGHTLY; d++) ids.push(await digest(10, w.team, `topic${d}`, `d${d}x`));
    for (let d = 0; d <= RETIRE_DIGESTS_NIGHTLY; d++) await wrong(`d${d}x0`, w.team);
    const free = [...ids].sort().at(-1)!;
    for (const id of ids.filter(x => x !== free)) {
      const d = ids.indexOf(id);
      await w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, status, created_at) VALUES (?, 'edit', ?, ?, ?, 'x', 'h', 'pending', 1)`, `r${d}`, `d${d}x1`, w.team, w.admin.id);
    }
    expect(await retireHiddenDigests(w.env, w.team, 1)).toBe(1);
    expect((await trash()).map(t => t.id)).toEqual([free]);
  });
});
