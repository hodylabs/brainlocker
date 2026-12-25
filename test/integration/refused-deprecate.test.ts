/** Two people retire the same note. Only the write that did it changes the notes built on it: the refused one changes nothing. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { applyStatus, deprecateWithValidity } from "../../src/capture/lifecycle";
import { DEFAULTS } from "../../src/config";
import type { Env } from "../../src/env";
import { applyInsightResolution } from "../../src/memory/actions";
import { CASCADE_LIMIT } from "../../src/memory/validity";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";

let w: ApprovalTeam;
beforeEach(async () => { vi.spyOn(console, "log").mockImplementation(() => {}); w = await makeApprovalTeam(); });
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

const change = () => ({ actorId: w.sam.id, channel: "rest" as const });
/** x, and more insights drawn from it than one retirement marks. */
async function seed(tags = "[]") {
  await w.seed(w.sam, w.sam.personal, { id: "x", content: "what the others were drawn from", vector_ids: '["x-v"]', tags });
  for (let i = 0; i < CASCADE_LIMIT + 5; i++) {
    await w.seed(w.sam, w.sam.personal, { id: `i${i}`, content: `insight ${i}`, tags: '["auto-insight"]', actor_id: "" });
    await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, 'x', 'drawn_from', 1, 'system', '{}', 1, 1, ?)`, `e${i}`, `i${i}`, w.sam.personal);
  }
}
const marked = async () => (await w.rows(`SELECT id FROM entries WHERE tags LIKE '%"retracted-source"%'`)).length;
/** `other` happens between what this request read and what it writes. */
const overtakenBy = (other: () => Promise<unknown>) => {
  const real = w.env.DB as any;
  let done = false;
  return { ...w.env, DB: { prepare: (q: string) => real.prepare(q), exec: (q: string) => real.exec(q), batch: async (list: unknown[]) => {
    if (!done) { done = true; await other(); }
    return real.batch(list);
  } } } as unknown as Env;
};

it("somebody else retired it after it was read", async () => {
  await seed();
  const env = overtakenBy(() => applyStatus("x", "deprecated", w.env, change(), DEFAULTS, w.sam.personal));
  expect(await deprecateWithValidity("x", env, change(), DEFAULTS, w.sam.personal)).toMatchObject({ ok: false });
  expect(await marked()).toBe(CASCADE_LIMIT);
});

it("it was retired before it was read, and what the answer depends on is no longer true", async () => {
  await seed();
  await applyStatus("x", "deprecated", w.env, change(), DEFAULTS, w.sam.personal);
  expect(await applyStatus("x", "deprecated", w.env, change(), DEFAULTS, w.sam.personal, undefined, () => "0")).toEqual({ status: "not_found" });
  expect(await marked()).toBe(CASCADE_LIMIT);
});

it("an insight that somebody else dismissed", async () => {
  await seed('["auto-insight"]');
  const found = await w.rows(`SELECT * FROM entries WHERE id = 'x'`);
  const dismiss = (env: Env) => applyInsightResolution(env, w.ctx, change(), found, 1, "dismiss");
  expect((await dismiss(overtakenBy(() => dismiss(w.env)))).resolved).toEqual([]);
  expect(await marked()).toBe(CASCADE_LIMIT);
});

it("retiring it once more is not refused, and marks the rest", async () => {
  await seed();
  for (let i = 0; i < 2; i++) expect(await applyStatus("x", "deprecated", w.env, change(), DEFAULTS, w.sam.personal)).toMatchObject({ status: "ok" });
  expect(await marked()).toBe(CASCADE_LIMIT + 5);
});
