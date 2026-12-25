import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import * as stub from "../../scripts/ux-harness/stubs/workers-oauth-provider";

// `npm run ux:demo` builds the Worker with this stand-in, and nothing else in the gate does: a name src/ imports and
// the stand-in lacks only shows when somebody runs the demo.
it("the demo's stand-in for the OAuth library has every name the Worker imports from it", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  const names = files.flatMap((f) =>
    [...readFileSync(join("src", f), "utf8").matchAll(/^import \{([^}]*)\} from "@cloudflare\/workers-oauth-provider"/gm)]
      .flatMap((m) => m[1].split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type "))));
  expect(names).toContain("OAuthProvider");
  expect(names.filter((n) => !(n in stub))).toEqual([]);
});
