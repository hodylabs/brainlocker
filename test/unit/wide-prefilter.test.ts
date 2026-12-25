import { expect, it } from "vitest";
import { D1_MAX_LIKE_BYTES } from "../../src/constants";
import { CONTENT_LIKE_ESCAPE } from "../../src/text/like";
import { widePrefilter } from "../../src/recall/keyword-rows";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

it.each([
  ["cut right after a percent sign", `ｘ${"a".repeat(45)}%b`],
  ["a percent sign at the end", "ｘ50%"],
  ["a percent sign before a letter that is a wildcard", "50%ｘ"],
  ["an underscore and a backslash at the end", "ｘ_\\"],
])("the prefilter lets through a note that holds the term: %s", async (_name, term) => {
  const d1 = makeSqliteD1({ schema: false });
  const pattern = widePrefilter(term);
  expect(new TextEncoder().encode(pattern).length).toBeLessThanOrEqual(D1_MAX_LIKE_BYTES);
  // The other case of the wide letter, which only the prefilter finds, with text after it.
  const row = await d1.db.prepare(`SELECT ? LIKE ? ${CONTENT_LIKE_ESCAPE} AS hit`).bind(`see ${term.replace("ｘ", "Ｘ")} there`, pattern).first();
  expect(row).toEqual({ hit: 1 });
  d1.close();
});
