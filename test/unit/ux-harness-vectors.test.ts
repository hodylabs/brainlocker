import { expect, it } from "vitest";
import { DEFAULTS } from "../../src/config";
import { CANDIDATE_SCORE_THRESHOLD } from "../../src/constants";
import { likeShipped } from "../../scripts/ux-harness/local-env";

const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);
/** Two unit vectors of the stand-in's size whose cosine is `s`. */
const pair = (s: number) => [[1, 0], [s, Math.sqrt(1 - s * s)]].map(v => [...v, ...new Array(382).fill(0)]);

it("the local harness brings its stand-in's vectors to the shipped size and score range, in the same order", () => {
  // Measured on all-MiniLM-L6-v2: unrelated notes, the same fact with another city, the same sentence with another weekday.
  const [unrelated, otherCity, otherDay] = [0.08, 0.447, 0.913].map((s) => {
    const [a, b] = pair(s).map(likeShipped);
    expect(a).toHaveLength(DEFAULTS.EMBEDDING_DIM);
    expect(dot(a, a)).toBeCloseTo(1, 9);
    return dot(a, b);
  });
  expect(unrelated).toBeLessThan(CANDIDATE_SCORE_THRESHOLD);
  expect(otherCity).toBeGreaterThan(CANDIDATE_SCORE_THRESHOLD);
  expect(otherCity).toBeLessThan(DEFAULTS.DUPLICATE_FLAG_THRESHOLD);
  expect(otherDay).toBeGreaterThan(DEFAULTS.DUPLICATE_FLAG_THRESHOLD);
  expect(otherDay).toBeLessThan(DEFAULTS.DUPLICATE_BLOCK_THRESHOLD);
});
