import { expect } from "vitest";

/** Tries: at most 40, and after the third no more than a while in all, because work that is too much may take minutes. */
function* tries(limit: number) {
  const start = performance.now();
  for (let i = 0; i < 40 && (i < 3 || performance.now() - start < Math.max(5000, 10 * limit)); i++) yield i;
}

const once = (run: () => unknown) => {
  const start = performance.now();
  run();
  return performance.now() - start;
};

/** `run` takes less than `limit` ms. A busy machine only ever makes a run slower, so it may try again: work that is too much never gets there. */
export function expectWithin(limit: number, run: () => unknown): void {
  let best = Infinity;
  for (const _ of tries(limit)) { best = Math.min(best, once(run)); if (best < limit) break; }
  expect(best, "ms, the fastest of 40").toBeLessThan(limit);
}

/**
 * The time grows with the input and not with its square. It compares a quarter of the input with all of it, on the same machine
 * at the same moment: linear work grows 4 times, quadratic work 16 times. The fastest of each size counts, taken in turns, until the
 * growth is clearly not quadratic. Under 20 ms for all of it is fine whatever the ratio, which is too small to measure.
 */
export function expectLinear(run: (input: string) => unknown, quarter: string, whole: string, name = "", limit = 2000): void {
  run(whole);
  let small = Infinity, large = Infinity;
  const linear = () => large < 20 || large / Math.max(small, 0.5) < 9;
  for (const i of tries(limit)) {
    if (i >= 5 && linear() && large < limit) break;
    small = Math.min(small, once(() => run(quarter)));
    large = Math.min(large, once(() => run(whole)));
  }
  expect(linear(), `${name}: ${large} ms for all of it, ${small} ms for a quarter`).toBe(true);
  expect(large, name).toBeLessThan(limit);
}
