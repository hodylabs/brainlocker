/**
 * Every 409 carries a `code`, so a script can tell "try again" from "this will never work" without reading the sentence.
 * Read from the source: a new refusal without one fails here, and so does a route that drops the code on the way out.
 * Not here: SCIM (src/scim, src/routes/scim.ts), which has its own answer format.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "../../src");
const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.includes("scim"));

/** From `start` to the bracket that closes the first one after it. */
function call(text: string, start: number): string {
  let depth = 0;
  for (let i = text.indexOf("(", start); i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(start, i + 1);
  }
  return text.slice(start);
}

const all = files.flatMap((file) => {
  const text = readFileSync(join(SRC, file), "utf8");
  const found = (re: RegExp) => [...text.matchAll(re)].map((m) => ({ file, code: call(text, m.index) }));
  return [
    ...found(/new (?:TeamAdminError|ScopeWriteError|ScopeReadError)\(\s*409\b/g).map((c) => ({ ...c, ok: /, "[a-z_]+"\)$/.test(c.code) || /(?:why|send)\.code\)$/.test(c.code) })),
    ...found(/\bjson(?:Reply)?\(/g).filter((c) => /,\s*409,?\s*\)$/.test(c.code)).map((c) => ({ ...c, ok: /\bcode: "/.test(c.code) })),
    ...found(/instanceof TeamAdminError\) return json(?:Reply)?\(/g).map((c) => ({ ...c, code: text.slice(text.indexOf(c.code), text.indexOf(c.code) + 200).split("\n")[0] }))
      .map((c) => ({ ...c, ok: /\bcode\b/.test(c.code) })),
    // What a helper answered, sent on: { error: result.error }, result.status.
    ...found(/\bjson(?:Reply)?\(/g).filter((c) => /error: (\w+)\.error\b.*, \1\.status\)$/.test(c.code)).map((c) => ({ ...c, ok: /\bcode: /.test(c.code) })),
    ...text.split("\n").filter((l) => /\bstatus: 409\b(?! \|)/.test(l) && /error:/.test(l)).map((code) => ({ file, code, ok: /\bcode:/.test(code) })),
  ];
});

describe("409 answers", () => {
  it("are found by this test at all", () => expect(all.length).toBeGreaterThan(50));
  it("all say why in a code", () => {
    expect(all.filter((c) => !c.ok).map((c) => `${c.file}: ${c.code}`)).toEqual([]);
  });
});
