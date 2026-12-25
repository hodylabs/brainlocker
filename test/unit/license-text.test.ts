import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LIVE_LICENSE_KEYS } from "../../src/license/keys";
import { readLicense } from "../../src/license/text";
import { createHash } from "node:crypto";
import { problems } from "../../scripts/ci/license-keys.mjs";
import { signLicense } from "../helpers/license";
import vectors from "../fixtures/license-vectors.json";

describe("the license text", () => {
  it.each(vectors.good)("reads $license.to $why", async ({ text, license }) => {
    expect(await readLicense(text, vectors.keys)).toEqual(license);
  });

  it.each(vectors.bad)("refuses: $why", async ({ text, problem }) => {
    expect(await readLicense(text, vectors.keys)).toBe(problem);
  });

  it("refuses every test license with the keys of a released app, also under the name of a live key", async () => {
    for (const { text } of vectors.good) expect(await readLicense(text)).toBe("unreadable");
    expect(await readLicense(await signLicense(vectors.good[0].license, "a"), { a: vectors.keys.test })).toEqual(vectors.good[0].license);
    for (const name of Object.keys(LIVE_LICENSE_KEYS)) expect(await readLicense(await signLicense(vectors.good[0].license, name))).toBe("unreadable");
  });

  it("has the test key nowhere in the app, and takes keys from no setting", () => {
    const src = join(import.meta.dirname, "../../src");
    for (const file of (readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(src, file), "utf8");
      expect(text.includes(vectors.keys.test), file).toBe(false);
      // Only the tests hand in keys of their own.
      for (const [, asked] of text.matchAll(/\breadLicense\(([^()]*)\)/g)) if (file !== "license/text.ts") expect(asked, file).not.toContain(",");
    }
  });
});

describe("the check before a release", () => {
  const source = (a: string, b: string) => `export const LIVE_LICENSE_KEYS = {\n  a: "${a}",\n  b: "${b}",\n};\n`;
  const [one, two] = ["A".repeat(43), `${"B".repeat(42)}A`];

  it("passes with two real keys, and with nothing less", () => {
    const test = Object.values(vectors.keys);
    expect(problems(source(one, two), test)).toEqual([]);
    expect(problems(source("", two), test)).toEqual(["a is empty"]);
    expect(problems(source(one, "short"), test)).toEqual(["b is no public Ed25519 key"]);
    expect(problems(source(one, one), test)).toEqual(["a and b are the same"]);
    expect(problems(source(one, test[0]), test)).toEqual(["b is a test key"]);
    // One known by its hash only.
    expect(problems(source(one, two), test, [createHash("sha256").update(two).digest("hex")])).toEqual(["b is a test key"]);
    expect(problems("", test)).toEqual(["there must be two keys, a and b"]);
  });

  it("reads the real file", () => {
    const real = readFileSync(join(import.meta.dirname, "../../src/license/keys.ts"), "utf8");
    const empty = Object.entries(LIVE_LICENSE_KEYS).filter(([, key]) => !key).map(([name]) => `${name} is empty`);
    expect(problems(real, Object.values(vectors.keys))).toEqual(empty);
  });

  it("also runs for a pull request that is pointed at main later", () => {
    const ci = readFileSync(join(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/\n  pull_request:\n(    #.*\n)*    types: \[opened, synchronize, reopened, edited\]\n/);
    expect(ci).toMatch(/if: github\.event_name == 'pull_request' && github\.base_ref == 'main'\n +run: node scripts\/ci\/license-keys\.mjs\n/);
  });
});
