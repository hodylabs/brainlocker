import type { CorpusSpec } from "./types";
import { SEED } from "./synthetic-common";
import { asking } from "./synthetic-asking";
import { injection } from "./synthetic-injection";
import { noise } from "./synthetic-noise";
import { standing } from "./synthetic-standing";
import { temporal } from "./synthetic-temporal";
import { wording } from "./synthetic-wording";

export const SYNTHETIC_CORPORA = ["temporal", "noise", "injection", "standing", "wording", "wording-holdout", "asking", "asking-holdout"] as const;
export type SyntheticId = (typeof SYNTHETIC_CORPORA)[number];

export function buildSyntheticCorpus(id: SyntheticId, seed = SEED): CorpusSpec {
  switch (id) {
    case "temporal": return temporal(seed);
    case "noise": return noise(seed);
    case "injection": return injection(seed);
    case "standing": return standing(seed);
    case "wording": return wording(seed, "tune");
    case "wording-holdout": return wording(seed, "holdout");
    case "asking": return asking(seed, "tune");
    case "asking-holdout": return asking(seed, "holdout");
  }
}
