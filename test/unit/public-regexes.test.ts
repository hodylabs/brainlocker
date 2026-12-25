/** Safari before 16.4 has no lookbehind, and one in a file keeps that whole file from loading. */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("no script or page the browser gets uses a lookbehind", () => {
  const root = resolve(import.meta.dirname, "../../public");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((f) => /\.(m?js|html)$/.test(f));
  expect(files).toContain("utils.js");
  expect(files.filter((f) => /\(\?<[=!]/.test(readFileSync(resolve(root, f), "utf8")))).toEqual([]);
});
