import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import type { ReplayJob } from "./replay-variants";
import type { VariantReport } from "./types";
import type { VariantSpec } from "./variants";

const ROOT = resolve(import.meta.dirname, "../..");

/**
 * Replays core-1k with each variant, a node process for each group, and gives the reports in the order asked for. The clock and
 * recall's own memos belong to a process, so variants cannot run side by side in one. A group runs one after the other on one corpus.
 */
export async function replaySideBySide(o: { model: string; layers: readonly string[]; groups: readonly (readonly VariantSpec[])[] }): Promise<VariantReport[]> {
  const dir = mkdtempSync(join(tmpdir(), "sb-eval-replay-"));
  const reports: VariantReport[][] = [], left = [...o.groups.entries()];
  const worker = async () => {
    for (let next = left.shift(); next; next = left.shift()) {
      const [i, variants] = next;
      const job: ReplayJob = { model: o.model, layers: o.layers, variants, out: join(dir, `${i}.json`) };
      // A variant with a function in it (an index one) would arrive without it.
      if (!isDeepStrictEqual(JSON.parse(JSON.stringify(variants)), variants)) throw new Error(`cannot hand ${variants.map((v) => v.name)} to another process`);
      await promisify(execFile)(process.execPath, ["scripts/eval-run-ts.mjs", "test/eval/replay-variants.ts", JSON.stringify(job)], { cwd: ROOT, maxBuffer: 1e8 });
      reports[i] = JSON.parse(readFileSync(job.out, "utf8"));
      if (reports[i].length !== variants.length) throw new Error(`${reports[i].length} reports for ${variants.length} variants`);
    }
  };
  // A quarter of the cores for one test file: others run beside it. After a failure nothing new starts, and the folder stays until the last one has ended.
  const ended = await Promise.allSettled(Array.from({ length: Math.max(1, availableParallelism() >> 2) }, () => worker().catch((e) => { left.length = 0; throw e; })));
  rmSync(dir, { recursive: true, force: true });
  const failed = ended.find((e) => e.status === "rejected");
  if (failed) throw failed.reason;
  return reports.flat();
}
