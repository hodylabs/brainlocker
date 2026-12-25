import type { LiveAi } from "./ai-replay";

/**
 * The hosted models, for `prepare`: every call goes through the throwaway Worker in test/eval/workers-ai/, run locally with
 * `wrangler dev` (its AI binding is always remote, so this spends real neurons; `prepare --max-neurons` caps it). Synthetic
 * corpora only. Steps: docs/FORK.md, "Recording the search benchmark".
 */
export function makeWorkersAi(url = process.env.EVAL_AI_URL, key = process.env.EVAL_AI_KEY): LiveAi {
  if (!url || !key) throw new Error("recording a hosted model needs EVAL_AI_URL and EVAL_AI_KEY (docs/FORK.md, \"Recording the search benchmark\")");
  const recorded = new Date().toISOString().slice(0, 10);
  return {
    run: async (model, input) => {
      for (let attempt = 1; ; attempt++) {
        const res = await fetch(url, { method: "POST", headers: { "x-key": key }, body: JSON.stringify({ model, input }), signal: AbortSignal.timeout(60_000) });
        const out = await res.json() as { result?: unknown; error?: string };
        if (res.ok && !out.error) return out.result;
        // "3040: Capacity temporarily exceeded" is routine at recording concurrency; anything else is a real failure.
        if (attempt >= 6 || !out.error?.startsWith("3040")) throw new Error(`Workers AI call for ${model} failed (${res.status}): ${out.error ?? "no detail"}`);
        await new Promise(done => setTimeout(done, 500 * 2 ** attempt));
      }
    },
    producer: model => ({ kind: "workers-ai", library: "workers-ai-binding", libraryVersion: "hosted", onnxRuntime: "none", repo: model, revision: recorded, dtype: "hosted" }),
  };
}
