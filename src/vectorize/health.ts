import { DEFAULTS, type Config } from "../config";
import type { Env } from "../env";

/**
 * The index name declared in wrangler.jsonc. This is a *last resort* only: it is
 * what we deployed with, not necessarily what is bound now. Vectorize's two
 * describe() shapes disagree about whether an index can name itself — the beta
 * shape (VectorizeIndexDetails) carries `name`, the current V2 shape
 * (VectorizeIndexInfo) carries no name field at all — so when the binding is
 * repointed at a differently-named index (e.g. an embedding migration to
 * brainlocker-vectors-768) this constant silently goes stale. Never treat it as
 * the identity of the live index.
 */
export const FALLBACK_VECTORIZE_INDEX_NAME = "brainlocker-vectors";

export interface VectorizeHealth {
  ok: boolean;
  /** The bound index's own name when describe() reports one, else FALLBACK_VECTORIZE_INDEX_NAME. Always a string — the dashboard banner interpolates it. */
  indexName: string;
  dimensions?: number;
  /** Records containing vectors in the bound index. Omitted when describe() does not report a numeric count. */
  vectorCount?: number;
  /** The configured EMBEDDING_DIM, set only when the index has a different size: it is reachable but useless until they agree. */
  expectedDimensions?: number;
  /** Set with it when the index does fit the shipped model: an older one is left in the settings, and Rebuild search drops it. */
  rebuildFixes?: true;
  error?: string;
}

/**
 * True when Vectorize itself is unusable: binding absent, index not created, the wrong size for
 * the configured model, or the deploying token lacks Vectorize permission. This is a supported
 * keyword-only deployment, so write paths degrade rather than fail.
 *
 * Deliberately distinct from "this one embed failed" (#212): a transient
 * failure must still fail loudly so the caller retries, or we would commit new
 * content against stale vectors and report success. Only called on an error
 * path, so the extra describe() costs nothing in the healthy case.
 */
export async function isVectorizeUnavailable(env: Env, config: Readonly<Config>): Promise<boolean> {
  if (!env.VECTORIZE) return true;
  return !(await checkVectorizeHealth(env, config)).ok;
}

export async function checkVectorizeHealth(env: Env, config: Readonly<Config>): Promise<VectorizeHealth> {
  try {
    const info = (await env.VECTORIZE.describe()) as any;
    // `vectorsCount` is the beta spelling of V2's `vectorCount`; accept either.
    const count = info?.vectorCount ?? info?.vectorsCount;
    const name = info?.name;
    const dimensions = info?.dimensions ?? info?.config?.dimensions;
    const mismatch = typeof dimensions === "number" && dimensions !== config.EMBEDDING_DIM;
    return {
      ok: !mismatch,
      indexName: typeof name === "string" && name ? name : FALLBACK_VECTORIZE_INDEX_NAME,
      dimensions,
      ...(mismatch && {
        expectedDimensions: config.EMBEDDING_DIM,
        ...(dimensions === DEFAULTS.EMBEDDING_DIM && { rebuildFixes: true as const }),
        error: `the bound index has ${dimensions} dimensions but ${config.EMBEDDING_MODEL} is configured for ${config.EMBEDDING_DIM}`,
      }),
      vectorCount: typeof count === "number" ? count : undefined,
    };
  } catch (e) {
    return {
      ok: false,
      indexName: FALLBACK_VECTORIZE_INDEX_NAME,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}
