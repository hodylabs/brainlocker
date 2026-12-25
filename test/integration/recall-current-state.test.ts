import { describe, expect, it, vi } from "vitest";
import { recallEntries } from "../../src/recall/search";
import { D1Mock } from "../helpers/d1-mock";
import { makeTestEnv, makeVectorizeMock } from "../helpers/make-env";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as unknown as ExecutionContext;
const DAY = 86400000;
const longAgo = new Date(Date.now() - 95 * DAY).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

const PREFERENCES = ["pref-0", "pref-1", "pref-2", "pref-3", "pref-4", "pref-5"];
const UPDATE = "Update: the glass for the north side arrives on Thursday.";

/**
 * Invented greenhouse notes. `state` holds how things stand: volatile, a day old, with a short update appended as its own chunk.
 * Around it: lasting preferences, a volatile note from four months ago that says "right now", and a text imported yesterday that dates itself.
 */
async function recall(query: string, { ownTextFound = false } = {}) {
  const db = new D1Mock();
  const seed = (id: string, content: string, tags: string[], days: number, importance = 4) => db.entries.push({
    id, content, tags: JSON.stringify(tags), source: "api", created_at: Date.now() - days * DAY, vector_ids: "[]", recall_count: 0, importance_score: importance, contradiction_wins: 0, contradiction_losses: 0,
  } as any);
  PREFERENCES.forEach((id, i) => seed(id, `The greenhouse is kept tidy, rule ${i}.`, ["kind:semantic", "volatility:state"], 1));
  seed("imported", `As of ${longAgo}, the greenhouse has no heating.`, ["kind:semantic", "volatility:state"], 1);
  seed("old", "The greenhouse is flooded right now.", ["kind:episodic", "volatility:volatile"], 120, 3);
  seed("state", `The greenhouse roof is half done.\n\n${UPDATE}`, ["kind:episodic", "volatility:volatile"], 1);
  const chunk = (id: string, parentId: string, score: number, extra = {}) => ({ id, score, metadata: { parentId, created_at: db.entries.find(e => e.id === parentId)!.created_at, ...extra } });
  const matches = [
    chunk("state-update-1", "state", .9, { isUpdate: true, content: UPDATE }),
    chunk("old", "old", .89), chunk("imported", "imported", .88),
    ...PREFERENCES.map((id, i) => chunk(id, id, .87 - i * .01)),
    ...(ownTextFound ? [chunk("state", "state", .7, { content: "The greenhouse roof is half done." })] : []),
  ];
  const env = makeTestEnv(db, { VECTORIZE: makeVectorizeMock({ query: vi.fn().mockResolvedValue({ matches }) }) });
  return (await recallEntries({ query, topK: 9, hops: 0, synthesize: false }, env, ctx)).matches.map(m => m.id);
}

describe("a question about now", () => {
  it.each([
    "what is happening with the greenhouse right now, current status",
    "who is working on the greenhouse at the moment",
    "what is the state of the greenhouse today",
    "a che punto è greenhouse in questo momento",
    "qual è lo stato attuale di greenhouse",
  ])("puts yesterday's state first, over lasting notes and old states: %s", async query => {
    const ids = await recall(query);
    expect(ids[0]).toBe("state");
    expect(ids.slice(0, 5)).not.toContain("old");
  });

  it("does not take a text for fresh because it was imported yesterday", async () => {
    const ids = await recall("how is the greenhouse now");
    expect(ids.indexOf("imported")).toBeGreaterThan(ids.indexOf("pref-0"));
  });
});

describe("a note with a short update", () => {
  it("is not set back by the update when its own text was found too", async () => {
    expect((await recall("greenhouse", { ownTextFound: true })).slice(0, 5)).toContain("state");
  });

  it("is still set back when only the update was found", async () => {
    expect((await recall("greenhouse")).slice(0, 4)).not.toContain("state");
  });
});

describe("a note with a short update, searched inside a tag", () => {
  /** Every vector of the tag is read there, so the note's own text always comes along: `own` says how close it is to the question. */
  async function inTag(own: number) {
    const db = new D1Mock();
    const vectors: { id: string; values: number[]; metadata: Record<string, unknown> }[] = [];
    // The question's vector in the test is 512 equal numbers. The second part is at a right angle to it.
    const at = (score: number) => Array.from({ length: 512 }, (_, i) => score + (i % 2 ? 1 : -1) * Math.sqrt(1 - score * score));
    const seed = (id: string, content: string, chunks: [string, number, object?][]) => {
      db.entries.push({ id, content, tags: '["house"]', source: "api", created_at: Date.now() - DAY, vector_ids: JSON.stringify(chunks.map(c => c[0])), recall_count: 0, importance_score: 0, contradiction_wins: 0, contradiction_losses: 0 } as any);
      for (const [vid, score, extra] of chunks) vectors.push({ id: vid, values: at(score), metadata: { parentId: id, created_at: Date.now() - DAY, ...extra } });
    };
    seed("updated", `Cellar inventory.\n\n${UPDATE}`, [["updated-update-1", .9, { isUpdate: true, content: UPDATE }], ["updated", own]]);
    for (let i = 0; i < 60; i++) seed(`other-${i}`, `Rule ${i} of the household.`, [[`other-${i}`, .8 - i * .005]]);
    const env = makeTestEnv(db, {
      VECTORIZE: makeVectorizeMock({ getByIds: vi.fn(async (ids: string[]) => vectors.filter(v => ids.includes(v.id))) } as any),
    });
    return (await recallEntries({ query: "greenhouse", tag: "house", topK: 10, hops: 0, synthesize: false }, env, ctx)).matches.map(m => m.id);
  }

  it("is set back as in any search when its own text has nothing to do with the question", async () => {
    expect((await inTag(.75))[0]).toBe("updated");
    expect((await inTag(.05)).slice(0, 5)).not.toContain("updated");
  });
});
