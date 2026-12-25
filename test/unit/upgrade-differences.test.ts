/** What the upgrade tests count as a difference between two versions (test/upgrade/use.ts): only the score of a result may move. */
import { expect, it } from "vitest";
import { differences } from "../upgrade/use";

const result = (score: number, note = "Result (80% match)") => `1. [note | today] (${score}% match)\nID: a\n${note}`;

it("leaves out the score of a result in the text for an AI app, and nothing that a note says", () => {
  const at = "Bo app recall.result.content[0].text";
  expect(differences(result(80), result(90), at)).toEqual([]);
  expect(differences(result(80), result(80, "Result (90% match)"), at)).toHaveLength(1);
  expect(differences("Result (80% match)", "Result (90% match)", "Bo GET /list.entries[0].content")).toHaveLength(1);
});
