import { expect, it } from "vitest";
import { expectLinear, expectWithin } from "../helpers/quick";

const text = "x".repeat(6000), quarter = text.slice(0, 1500);
const work = (ms: number) => { const end = performance.now() + ms; while (performance.now() < end); };
const linear = (s: string) => work(s.length / 200);
const quadratic = (s: string) => work((s.length / 1000) ** 2);

it("lets linear work through, and refuses quadratic work and work over the limit", () => {
  expectLinear(linear, quarter, text);
  expect(() => expectLinear(quadratic, quarter, text)).toThrow(/for a quarter/);
  expect(() => expectLinear(linear, quarter, text, "", 25)).toThrow();
  expectWithin(1000, () => work(5));
  expect(() => expectWithin(4, () => work(5))).toThrow(/fastest of 40/);
});
