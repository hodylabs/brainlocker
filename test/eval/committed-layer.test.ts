import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULTS } from "../../src/config";
import { buildCorpus, CORE_DATA_DIR } from "./corpus/build";
import { COMMITTED_LAYER_VARIANTS } from "./prepare";
import { replaySideBySide } from "./side-by-side";
import { getVariant, type VariantSpec } from "./variants";
import { EVAL_FULL } from "./full";

const MODEL = DEFAULTS.EMBEDDING_MODEL;
const COMMITTED = resolve(CORE_DATA_DIR, `replay.${MODEL.split("/").pop()}.jsonl.gz`);

// calibration.test.ts registers this one itself; the committed layer must cover it too.
const SABOTAGE: VariantSpec = { name: "sabotage", description: "Keyword arm keeps one candidate; MMR ignores relevance; no recency floors.", config: { KEYWORD_CANDIDATE_LIMIT: 1, MMR_LAMBDA: 0, RECENCY_FLOOR: 0, RECENCY_FLOOR_DURABLE: 0, RECENCY_FLOOR_VOLATILE: 0, RERANK_MODE: "off" } };

// CI is a clean checkout with no .eval-cache, so the default suite may replay ONLY the committed layer. A developer's
// local cache hides a row the layer lacks, so this reads the committed layer alone, whatever the local cache holds.
// Opt-in (EVAL_FULL=1, npm run test:eval:full): it replays every variant over the golden set.
describe.skipIf(!EVAL_FULL)("the committed replay layer alone serves every variant the full eval runs", () => {
  it("has every row core-1k needs, for every variant, with no cache miss", async () => {
    expect(existsSync(COMMITTED)).toBe(true);
    const failed: Record<string, string[]> = {};
    const variants = [...COMMITTED_LAYER_VARIANTS.map(name => getVariant(name)), SABOTAGE];
    const reports = await replaySideBySide({ model: MODEL, layers: [COMMITTED], groups: variants.map(v => [v]) });
    expect(reports.map(r => [r.variant, r.results.length])).toEqual(variants.map(v => [v.name, buildCorpus("core-1k").queries.length]));
    for (const report of reports) {
      const errors = report.results.filter(r => r.error).map(r => `${r.queryId}: ${r.error}`);
      if (errors.length) failed[report.variant] = errors.slice(0, 3);
    }
    expect(failed).toEqual({});
  }, 1_800_000);
});
