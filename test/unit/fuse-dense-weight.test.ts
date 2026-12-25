import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../../src/config";
import { fuseDenseAndKeyword } from "../../src/recall/search";
import type { KeywordRow } from "../../src/recall/types";

const row = (id: string, word: string): KeywordRow => ({ id, tags: "[]", source: "api", created_at: 1, hits: new Map([[word, 2]]) });
const vector = (id: string, score: number) => ({ id, score, metadata: { parentId: id } });

/** "meaning" is first by meaning and holds no word of the question; "word" is found by its word alone, which `df` of `total` notes have. */
const first = (df: number, total: number, newest = false) => fuseDenseAndKeyword(
  [vector("meaning", 0.8), vector("next", 0.7)], [row("word", "boiler")], ["boiler"], true,
  { df: new Map([["boiler", df]]), total }, DEFAULTS.SUBSTRING_MATCH_WEIGHT, false, 0, undefined, newest,
).sort((a, b) => b.score - a.score)[0].id;

describe("what the first place in meaning weighs against a word", () => {
  it.each([[300, 1_500], [10_000, 50_000]])("more than an ordinary word (%i of %i notes)", (df, total) => {
    expect(first(df, total)).toBe("meaning");
  });

  it.each([[1, 4], [1, 40], [1, 1_500], [5, 50_000]])("less than a rare one, in a small brain too (%i of %i notes)", (df, total) => {
    expect(first(df, total)).toBe("word");
  });

  it("no more than before in a question how things stand", () => {
    expect(first(300, 1_500, true)).toBe("word");
  });
});
