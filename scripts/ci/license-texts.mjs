#!/usr/bin/env node
// Stops a release while a license text is not finished: the word DRAFT, a gap in brackets, or no day in LICENSE. The day of the
// release goes in one place, the line "Date of this text:" near the top of LICENSE. Runs when the files of a release are made.
//
//   node scripts/ci/license-texts.mjs
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const TEXTS = ["LICENSE", "COMMERCIAL-LICENSE.md", "NOTICE", "README.md", "CONTRIBUTING.md"];
/** The one line of LICENSE that changes on the day of a release. */
export const DATE_LINE = /^Date of this text: (.*)$/m;

/** What is not finished in this text. */
export function problems(name, text) {
  const found = [];
  if (/\bDRAFT\b/.test(text)) found.push("it says DRAFT");
  // Brackets that are no link: [Help](page.md) is one, [date] is a gap.
  for (const [gap] of text.matchAll(/\[[^[\]]+\](?!\()/g)) found.push(`${gap} is not filled in`);
  const day = name === "LICENSE" ? text.match(DATE_LINE)?.[1] : undefined;
  // Date takes February 30 for March 2, so the day has to come back as it went in.
  if (name === "LICENSE" && !(/^\d{4}-\d\d-\d\d$/.test(day) && !Number.isNaN(Date.parse(day)) && new Date(day).toISOString().startsWith(day))) found.push('"Date of this text:" needs the day of the release, such as 2026-12-31');
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let ok = true;
  for (const name of TEXTS) {
    for (const problem of problems(name, readFileSync(new URL(`../../${name}`, import.meta.url), "utf8"))) {
      console.error(`::error file=${name}::${name}: ${problem}`);
      ok = false;
    }
  }
  process.exit(ok ? 0 : 1);
}
