/**
 * users.removed_at below zero is a removed person whose My Locker waits (src/leavers/kept.ts). So "removed" is <> 0, and "here" is
 * NULL or 0. Whoever asks which is greater takes that person for somebody who is still here.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const COMPARED = [
  /\bremoved_at\b!?(?:\s*(?:,|\?\?|\|\|)\s*0)?\s*\)*\s*(?:<(?!>)|>|(?:NOT\s+)?BETWEEN\b)/gi,
  // Not an arrow (=>), not <>. ABS() is the way to ask when.
  /(?<![<=])(?:>|<)=?\s*(?:(?!ABS\()\w+\()*(?:\w+\.|\$\{\w+\}\.)*removed_at\b/gi,
];
/**
 * The two triggers that end a removed person's requests: they fire on the removal itself, which writes the time as it is, and the
 * line in src/leavers/kept.ts that turns it comes after. A trigger that is there already would not take a new text either.
 */
const TRIGGER = /NEW\.removed_at > 0/g;
const compared = (text: string) => COMPARED.flatMap((re) => text.match(re) ?? []);

// Not the tests themselves: one in leavers.test.ts asks what 0.3.2 asks.
const files = ["src", "db", "public/js", "scripts", "test/helpers"].flatMap((dir) => readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
  .filter((f) => /\.(ts|js|mjs|sql)$/.test(f)).map((f) => `${dir}/${f}`));

describe("users.removed_at", () => {
  it("is only asked whether it is 0", () => {
    expect(files.length).toBeGreaterThan(300);
    const found = files.flatMap((f) => {
      const text = readFileSync(join(ROOT, f), "utf8");
      if (f !== "src/db/init.ts" && f !== "db/schema.sql") return compared(text).map((hit) => `${f}: ${hit}`);
      expect(text.match(TRIGGER), f).toHaveLength(3); // Those two triggers and no other.
      return compared(text.replace(TRIGGER, "")).map((hit) => `${f}: ${hit}`);
    });
    expect(found).toEqual([]);
  });

  it("and this finds the ways to write it", () => {
    for (const bad of ["u.removed_at > 0", "removed_at >= 1", "u.removed_at < 1", "COALESCE(u.removed_at, 0) > 0", "Number(row.removed_at) > 0", "(row.removed_at ?? 0) > 0", "row.removed_at! > 0", "0 < u.removed_at", "1 > COALESCE(removed_at, 0)", "${u}.removed_at>0", "removed_at BETWEEN 1 AND 2", "removed_at\n  > 0"])
      expect(compared(bad), bad).not.toEqual([]);
    for (const good of ["u.removed_at <> 0", "removed_at IS NULL OR removed_at = 0", "a.created_at >= ABS(u.removed_at)", "(r) => r.removed_at", "Number(row.removed_at)", "removed_at = -removed_at"]) expect(compared(good), good).toEqual([]);
  });
});
