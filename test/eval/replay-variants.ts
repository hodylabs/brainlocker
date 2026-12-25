// Replays variants over core-1k, on sqlite, and writes a report for each. side-by-side.ts starts one of these for each group.
import { writeFileSync } from "node:fs";
import { ReplayStore, makeReplayAi } from "./ai-replay";
import { buildCorpus } from "./corpus/build";
import { loadCorpus } from "./corpus/loader";
import { runVariant } from "./runner";
import type { VariantReport } from "./types";
import type { VariantSpec } from "./variants";

export interface ReplayJob { model: string; layers: readonly string[]; variants: readonly VariantSpec[]; out: string }

const job = JSON.parse(process.argv[2]) as ReplayJob;
const spec = buildCorpus("core-1k");
const corpus = await loadCorpus({ spec, backend: "sqlite", replay: makeReplayAi({ store: new ReplayStore(job.layers), mode: "replay" }), embeddingModel: job.model });
const reports: VariantReport[] = [];
for (const variant of job.variants) reports.push(await runVariant({ corpus, variant, queries: spec.queries, isolate: "warm", embeddingModel: job.model }));
await corpus.close();
writeFileSync(job.out, JSON.stringify(reports));
