import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULTS } from "../../src/config";
import { recallEntries } from "../../src/recall/search";
import type { RecallDiagnostics } from "../../src/recall/types";
import { ReplayStore, makeReplayAi } from "./ai-replay";
import { asking } from "./corpus/synthetic-asking";
import { loadCorpus } from "./corpus/loader";
import { IDENTITIES } from "./corpus/types";

afterEach(() => { vi.useRealTimers(); });

const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;

/**
 * What one person gets for every question: notes, scores, explanation, and which notes each step held.
 * The keyword step is compared in its order: how often a word is in somebody else's notes must not show in it.
 */
async function answers(withForeign: boolean, viewer: "avery" | "blake" = "avery") {
  const spec = asking(40891, "tune", withForeign);
  // Without the crowd: the vectors here only know words, and the other person's notes must be near the top to count.
  spec.entries = spec.entries.filter(e => e.id.startsWith("ask-"));
  const corpus = await loadCorpus({ spec, backend: "sqlite", replay: makeReplayAi({ store: new ReplayStore([]), mode: "dry" }), embeddingModel: DEFAULTS.EMBEDDING_MODEL });
  try {
    const out = [];
    for (const q of spec.queries) {
      const diagnostics: RecallDiagnostics = {};
      const { matches } = await recallEntries({ query: q.text, topK: 10, synthesize: false, explain: true }, corpus.env, ctx, { ...DEFAULTS, RERANK_MODE: "off" }, { identity: IDENTITIES[viewer], diagnostics });
      out.push({ q: q.id, shown: matches.map(m => [m.id, m.score.toFixed(9), m.why?.keyword_terms]), pool: [diagnostics.denseIds, diagnostics.keywordIds] });
    }
    return out;
  } finally {
    await corpus.close();
  }
}

describe("a better answer in somebody else's locker", () => {
  it("is not shown, counted or weighed: every answer is the same, to the score, as if it did not exist", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const alone = await answers(false), beside = await answers(true);
    expect(JSON.stringify(beside)).not.toContain("ask-foreign");
    expect(beside).toEqual(alone);
    // Each has its explanation, and some of them have words.
    const terms = alone.flatMap(a => a.shown.map(s => s[2]));
    expect(terms.every(Array.isArray)).toBe(true);
    expect(terms.flat().length).toBeGreaterThan(0);
    // The same notes are at the top for the person they belong to, so the test above had something to hide.
    const owner = await answers(true, "blake");
    expect(owner.filter(a => String(a.shown[0]?.[0]).startsWith("ask-foreign")).length).toBeGreaterThan(owner.length / 2);
  }, 60_000);
});
