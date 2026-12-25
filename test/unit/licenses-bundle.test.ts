import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { render } from "../../scripts/build-licenses.mjs";

const root = resolve(import.meta.dirname, "../..");

// Bundles the Worker with wrangler, so a package that comes in through another one is noticed too.
it("public/licenses.txt names every npm package in the Worker", () => {
  // Nothing on the PATH: Windows has no npx that a program can start without a shell.
  const run = () => execFileSync(process.execPath, ["scripts/build-licenses.mjs", "--check"], { cwd: root, encoding: "utf8", stdio: "pipe", env: { ...process.env, PATH: "" } });
  expect(run).not.toThrow();
}, 120_000);

it("prints a shared license once, whole, with every copyright line", () => {
  const pkg = (name: string, holder: string) => ({
    name, version: "1.0.0", license: "Apache-2.0", extra: [], parts: [],
    text: `Copyright 2020 ${holder}\n\n(b) one clause\n(c) You must retain all notices`,
  });
  const out: string = render([pkg("a", "Ann"), pkg("b", "Bob")]);
  expect(out).toBe("a 1.0.0 (Apache-2.0)\n  Copyright 2020 Ann\nb 1.0.0 (Apache-2.0)\n  Copyright 2020 Bob\n\n(b) one clause\n(c) You must retain all notices\n");
});
