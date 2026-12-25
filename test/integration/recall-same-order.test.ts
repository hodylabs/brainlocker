import { describe, expect, it, vi } from "vitest";
import { recallEntries } from "../../src/recall/search";
import { D1Mock } from "../helpers/d1-mock";
import { makeTestEnv, makeVectorizeMock } from "../helpers/make-env";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as unknown as ExecutionContext;
const IDS = ["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"];

/** Eight notes, all equally close in meaning. Vectorize promises no order among those, so the test returns them in `order`. */
async function recall(order: string[], content: (id: string) => string, hops: number) {
  const db = new D1Mock();
  for (const id of IDS) db.entries.push({
    id, content: content(id), tags: "[]", source: "api", created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0, contradiction_wins: 0, contradiction_losses: 0,
  } as any);
  const matches = order.map((id) => ({ id, score: .8, metadata: { parentId: id, created_at: 1000 } }));
  const env = makeTestEnv(db, { VECTORIZE: makeVectorizeMock({ query: vi.fn().mockResolvedValue({ matches }) }) });
  return (await recallEntries({ query: "harbor meeting supper", topK: 5, hops, synthesize: false }, env, ctx)).matches.map((m) => m.id);
}

describe("the same notes come in the same order each time, whatever order Vectorize gives equal ones", () => {
  it.each([
    ["found by meaning alone", () => "Biscuit has a cracked molar", 0],
    ["found by their words too", () => "harbor meeting supper", 0],
    ["some by their words", (id: string) => (id > "n4" ? "harbor meeting supper" : "Biscuit has a cracked molar"), 0],
    ["with linked notes", () => "Biscuit has a cracked molar", 1],
  ] as const)("%s", async (_, content, hops) => {
    const first = await recall(IDS, content, hops);
    expect(first).toHaveLength(5);
    for (const order of [[...IDS].reverse(), [...IDS.slice(3), ...IDS.slice(0, 3)], ["n6", "n1", "n7", "n0", "n3", "n5", "n2", "n4"]]) expect(await recall(order, content, hops)).toEqual(first);
  });
});
