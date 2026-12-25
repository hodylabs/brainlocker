/** An address can become a way in, so every statement that writes one ends its confirmation: src/email-codes/address.ts. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "../..");
const files = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts")).map((f) => `src/${f}`);
/** An UPDATE of `users` that sets `email` by itself, and not through setAddressSql. */
const bare = (text: string) => text.match(/UPDATE\s+users\b[^;]*?\bSET\b(?:(?!\bWHERE\b)[^;`])*?(?<![\w.])email\s*=/gi) ?? [];
/** A list of SET parts built in code. */
const parts = (text: string) => text.match(/["'`]\s*email\s*=\s*\?/g) ?? [];

describe("who writes an address", () => {
  it("is known", () => {
    const text = Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
    // The two addresses that clash when the index is made: the comparison with what was confirmed ends theirs.
    // And the address of a removed person that is erased, together with its confirmation.
    expect(files.filter((f) => bare(text[f]).length || parts(text[f]).length)).toEqual(["src/db/init.ts", "src/people/erase.ts"]);
    expect(text["src/people/erase.ts"]).toContain("email = NULL, email_confirmed = '', email_confirmed_at = 0");
    expect(files.filter((f) => /setAddressSql\(/.test(text[f])).sort()).toEqual(["src/lib/team-admin.ts", "src/scim/people.ts"]);
    // An account starts with nothing confirmed: '' is the column's default.
    expect(files.filter((f) => /INSERT[^`]*INTO users\b/i.test(text[f])).sort()).toEqual(["src/lib/team-admin.ts", "src/lib/tenancy.ts"]);
    for (const f of files) for (const made of text[f].match(/INSERT[^`]*INTO users\b[^`]*/gi) ?? []) expect(made, f).not.toMatch(/email_confirmed/);
    // Nobody gives a confirmation outside this folder.
    expect(files.filter((f) => !f.startsWith("src/email-codes/") && /email_confirmed\s*=(?!\s*'')/.test(text[f]))).toEqual([]);
  });
  it("a change that ends somebody's sign-ins ends the confirmation, in its own write", () => {
    const text = Object.fromEntries(files.map((f) => [f, readFileSync(join(ROOT, f), "utf8")]));
    const ends = files.filter((f) => f !== "src/lib/session.ts" && /\bend(?:Sessions|SignIns|Access)Of\(/.test(text[f])).sort();
    // The owner's own two, whose address never signs them in.
    const owners = ["src/lib/tenancy.ts", "src/passkeys/setup.ts"];
    expect(ends).toEqual(["src/leavers/share.ts", ...owners.slice(0, 1), "src/lib/team-admin.ts", "src/oidc/flow.ts", "src/people/manager.ts", ...owners.slice(1), "src/scim/people.ts"].sort());
    for (const f of ends.filter((f) => !owners.includes(f))) {
      const calls = text[f].match(/\bend(?:Sessions|SignIns|Access)Of\(/g)!.length;
      expect(text[f].match(/email_confirmed = ''/g)?.length, f).toBe(calls);
    }
  });
  it("and this finds a new one", () => {
    for (const bad of ["`UPDATE users SET email = ? WHERE id = ?`", "`UPDATE users AS u SET name = ?1, email = NULL WHERE 1`", "`UPDATE users\n SET email=?`"]) expect(bare(bad), bad).not.toEqual([]);
    for (const good of ["`UPDATE users SET name = ? WHERE email = ?`", "`UPDATE users SET email_notices = ?`", "`UPDATE users SET ${setAddressSql(\"?\")} WHERE id = ?`"]) expect(bare(good), good).toEqual([]);
    expect(parts('sets.push("email = ?")')).not.toEqual([]);
  });
});
