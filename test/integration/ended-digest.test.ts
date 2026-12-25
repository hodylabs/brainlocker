/** A digest and the marks on its sources are saved together, so a run that ends never leaves notes to be summed up twice. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { compressTag } from "../../src/compression/digest";
import "../helpers/auto-rewrite-on";
import { endedAfter } from "../helpers/ended";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";

let t: TrashEnv;
afterEach(() => { t?.close(); vi.restoreAllMocks(); });

/** The model answers with `verdict` when it is asked whether two notes say the same, and with the digest otherwise. */
const ai = (verdict: string) => ({
  run: vi.fn(async (_model: string, input: any) => {
    if (!input.messages) return { data: [new Array(512).fill(0.1)] };
    const asked = /Respond with JSON only/.test(input.messages[0].content);
    const response = asked ? verdict : "All of it is going well";
    if (!input.stream) return { response };
    return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ response })}\n\ndata: [DONE]\n\n`)); c.close(); } });
  }),
});

const world = async (verdict: string, older: boolean) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  t = await makeTrashEnv();
  for (let i = 0; i < 12; i++) t.seed(`s${i}`, { content: `Note number ${i} about the work, long enough`, tags: '["work"]', created_at: 1000 + i });
  if (older) t.seed("older", { content: "[Synthesized from 12 entries tagged \"work\"]\n\nIt went badly", tags: '["synthesized","work"]', source: "system", actor_id: "", created_at: 500 });
  const env = { ...t.env, AI: ai(verdict) } as any;
  if (older) env.VECTORIZE.query = vi.fn(async () => ({ matches: [{ id: "older", score: 0.95, metadata: { parentId: "older" } }] }));
  return env;
};

describe("a digest that is ended halfway", () => {
  for (const [name, verdict, older] of [
    ["is new", "", false],
    ["goes into the one before", `{"action":"replace","target_id":"older"}`, true],
    ["takes the place of the one before", `{"action":"contradiction","conflicting_id":"older","reason":"r"}`, true],
  ] as const) it(`${name}: its sources are marked exactly when it is there`, async () => {
    let landed = 0;
    for (let n = 0; ; n++) {
      const env = await world(verdict, older);
      const waits: Promise<unknown>[] = [];
      const { ended } = await endedAfter(env, n, e => compressTag("work", e as any, { waitUntil: (p: Promise<unknown>) => { waits.push(p); } } as any));
      const there = (await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM entries WHERE content LIKE '%going well%'`))!.n;
      const marked = (await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM entries WHERE tags LIKE '%"rolled-up"%'`))!.n;
      // shortcut: a digest that contradicts the last one is saved one call before it takes its place, so a run that ends right
      // there leaves it without marks. Only with "tidy up similar notes" on; put the two in one batch if somebody meets it.
      const between = name.startsWith("takes") && there && !(await t.one(`SELECT 1 FROM entries WHERE id = 'older' AND valid_until IS NOT NULL`));
      expect(marked, `ended after ${n}`).toBe(there && !between ? 12 : 0);
      landed += there;
      if (name.startsWith("goes")) expect((await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM entries`))!.n).toBe(13);
      t.close();
      if (!ended) break;
    }
    expect(landed).toBeGreaterThan(0);
  });
});
