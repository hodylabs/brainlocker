import { describe, expect, it, vi } from "vitest";
import { recallEntries } from "../../src/recall/search";
import { D1Mock } from "../helpers/d1-mock";
import { makeTestEnv, makeVectorizeMock } from "../helpers/make-env";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as unknown as ExecutionContext;
const CROWD = ["crowd-0", "crowd-1", "crowd-2", "crowd-3", "crowd-4", "crowd-5"];

/** Six notes hold the question's words; the vector arm ranks `closest` (none of its words) above them, in the order given. */
async function recall(closest: { id: string; tags?: string[]; losses?: number; stored?: boolean; source?: string; content?: string }[], params: Partial<Parameters<typeof recallEntries>[0]> = {}) {
  const db = new D1Mock();
  const seed = (id: string, content: string, tags: string[], losses = 0, source = "api") => db.entries.push({
    id, content, tags: JSON.stringify(tags), source, created_at: 1000, vector_ids: "[]", recall_count: 0, importance_score: 0, contradiction_wins: 0, contradiction_losses: losses,
  } as any);
  CROWD.forEach((id, i) => seed(id, `harbor meeting supper note ${i}`, ["work"]));
  closest.filter(c => c.stored !== false).forEach(c => seed(c.id, c.content ?? "Biscuit has a cracked molar", c.tags ?? ["work"], c.losses, c.source));
  const matches = [...closest.map(c => c.id), ...CROWD].map((id, i) => ({ id, score: .9 - i * .01, metadata: { parentId: id, created_at: 1000 } }));
  const env = makeTestEnv(db, { VECTORIZE: makeVectorizeMock({ query: vi.fn().mockResolvedValue({ matches }) }) });
  const result = await recallEntries({ query: "harbor meeting supper", topK: 5, hops: 0, synthesize: false, ...params }, env, ctx);
  return result.matches.map(m => m.id);
}

describe("the fifth place belongs to the note closest in meaning", () => {
  it("shows it behind the four best ranked notes, which keep their order", async () => {
    const ids = await recall([{ id: "vet" }]);
    expect(ids).toHaveLength(5);
    expect(ids.slice(0, 4).every(id => id.startsWith("crowd-"))).toBe(true);
    expect(ids[4]).toBe("vet");
    expect((await recall([])).slice(0, 4)).toEqual(ids.slice(0, 4));
  });

  it("holds for a graph recall too", async () => {
    expect((await recall([{ id: "vet" }], { hops: 1 }))[4]).toBe("vet");
  });

  it.each([
    ["deprecated", { tags: ["work", "status:deprecated"] }],
    ["rolled up", { tags: ["work", "rolled-up"] }],
    ["contradicted", { losses: 1 }],
    ["copied from mail", { source: "email-gmail" }],
    ["a session transcript", { source: "codex-session" }],
    ["not returned by the caller's scoped read", { stored: false }],
  ])("passes over a note that is %s and seats the next closest", async (_, set) => {
    const ids = await recall([{ id: "set-back", ...set }, { id: "vet" }]);
    expect(ids).toHaveLength(5);
    expect(ids[4]).toBe("vet");
    expect(ids).not.toContain("set-back");
  });

  it("lets a copied mail earn a place by its words", async () => {
    expect(await recall([{ id: "mail", source: "email-gmail", content: "harbor meeting supper" }, { id: "vet" }])).toContain("mail");
  });

  it("gives the place back when a filter drops the note, so the seat never costs a result", async () => {
    const ids = await recall([{ id: "vet", tags: ["home"] }], { tag: "work" });
    expect(ids).toHaveLength(5);
    expect(ids).not.toContain("vet");
  });
});
