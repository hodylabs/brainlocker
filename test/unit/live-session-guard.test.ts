/**
 * An early end of a session is a moment and not always 0, so a time taken earlier in the request can still be before it. Whatever gives
 * something for a session asks liveSessionSql. Here is every place in src/ that compares the end of a session itself. The same for the
 * moments until which connected apps have ended: one that is saved late must not undo a later one.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const src = join(import.meta.dirname, "../../src");

it("no statement but the known ones compares the end of a session by itself", () => {
  const found = execFileSync("grep", ["-rnE", "\\bsessions\\b.*\\bexpires_at (>|<=)|\\bs\\.expires_at (>|<=)", src], { encoding: "utf8" }).trim().split("\n")
    .map((line) => line.slice(src.length + 1).replace(/:\d+:\s*/, " ").slice(0, 90));
  expect(found.map((line) => line.split(" ")[0]).sort(), found.join("\n")).toEqual([
    "lib/identity.ts", // who asks, with the time of that moment
    "lib/session.ts", // the nightly tidying up
    "lib/sign-in-methods.ts", "lib/sso-rules.ts", "oidc/flow.ts", "routes/email-codes.ts", // these end sessions
  ]);
});

it("every moment until which apps have ended only moves on", () => {
  const files = execFileSync("grep", ["-rlE", "_CUTOFF", src], { encoding: "utf8" }).trim().split("\n");
  const writes = files.flatMap((file) => {
    const text = readFileSync(file, "utf8");
    return [...text.matchAll(/INSERT INTO sign_in_state/g)].map(({ index }) => ({ file: file.slice(src.length + 1), sql: text.slice(index, index + 700) }));
  }).filter(({ sql }) => /^[^;]{0,120}_CUTOFF/.test(sql));
  expect(writes.map((w) => w.file).sort()).toEqual(["leavers/share.ts", "lib/sso-rules.ts", "lib/token-sign-in.ts", "passkeys/setup.ts", "people/role.ts"]);
  for (const { file, sql } of writes) expect(sql, file).toContain("CAST(excluded.value AS INTEGER) > CAST(sign_in_state.value AS INTEGER)");
});
