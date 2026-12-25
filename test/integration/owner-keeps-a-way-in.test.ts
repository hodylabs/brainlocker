import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { throughTheRoutes, TOKEN } from "./owner-keeps-a-way-in";

throughTheRoutes();

it("has a file for every state of the token", () => {
  for (const token of TOKEN) expect(readFileSync(`test/integration/owner-keeps-a-way-in-${token}.test.ts`, "utf8")).toContain(`\neveryState("${token}");`);
});
