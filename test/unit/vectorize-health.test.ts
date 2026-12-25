import { describe, it, expect, vi } from "vitest";
import { checkVectorizeHealth, isVectorizeUnavailable, FALLBACK_VECTORIZE_INDEX_NAME } from "../../src/vectorize/health";
import { DEFAULTS } from "../../src/config";
import { makeTestEnv, makeTestDb, makeVectorizeMock } from "../helpers/make-env";

const AT_768 = { ...DEFAULTS, EMBEDDING_DIM: 768 };

function envDescribing(value: unknown) {
  return makeTestEnv(makeTestDb(), {
    VECTORIZE: makeVectorizeMock({ describe: vi.fn().mockResolvedValue(value) }),
  });
}

function envFailing(error: unknown) {
  return makeTestEnv(makeTestDb(), {
    VECTORIZE: makeVectorizeMock({ describe: vi.fn().mockRejectedValue(error) }),
  });
}

describe("checkVectorizeHealth", () => {
  it("reports the name the bound index gives, not the compile-time fallback", async () => {
    // The migration case: the binding has been repointed at a 768-dim index, so
    // reporting FALLBACK_VECTORIZE_INDEX_NAME here would name the wrong index on
    // the dashboard banner during the migration the user is watching.
    const health = await checkVectorizeHealth(
      envDescribing({ name: "brainlocker-vectors-768", dimensions: 768, vectorCount: 12 }),
      AT_768,
    );
    expect(health.indexName).toBe("brainlocker-vectors-768");
    expect(health.indexName).not.toBe(FALLBACK_VECTORIZE_INDEX_NAME);
  });

  it("returns the full healthy shape GET /health serialises", async () => {
    const health = await checkVectorizeHealth(
      envDescribing({ name: "brainlocker-vectors-768", dimensions: 768, vectorCount: 12 }),
      AT_768,
    );
    expect(health).toEqual({
      ok: true,
      indexName: "brainlocker-vectors-768",
      dimensions: 768,
      vectorCount: 12,
    });
  });

  it("reports the vector count from the V2 describe() shape", async () => {
    const health = await checkVectorizeHealth(envDescribing({ dimensions: 768, vectorCount: 41 }), AT_768);
    expect(health.ok).toBe(true);
    expect(health.vectorCount).toBe(41);
  });

  it("reports the vector count from the beta describe() shape (vectorsCount)", async () => {
    const health = await checkVectorizeHealth(
      envDescribing({ name: "brainlocker-vectors", config: { dimensions: 512, metric: "cosine" }, vectorsCount: 7 }),
      DEFAULTS,
    );
    expect(health.vectorCount).toBe(7);
  });

  it("reports a zero vector count as 0, not as missing (an empty index is a fact)", async () => {
    const health = await checkVectorizeHealth(envDescribing({ dimensions: 512, vectorCount: 0 }), DEFAULTS);
    expect(health.vectorCount).toBe(0);
  });

  it("omits the vector count when describe() does not report one", async () => {
    const health = await checkVectorizeHealth(envDescribing({ dimensions: 512, metric: "cosine" }), DEFAULTS);
    expect(health.ok).toBe(true);
    expect(health.dimensions).toBe(512);
    expect(health.vectorCount).toBeUndefined();
    // undefined must not survive into the /health body as an explicit null.
    expect(JSON.parse(JSON.stringify(health))).not.toHaveProperty("vectorCount");
  });

  it("omits the vector count when describe() reports a non-numeric one", async () => {
    const health = await checkVectorizeHealth(envDescribing({ dimensions: 512, vectorCount: "41" }), DEFAULTS);
    expect(health.vectorCount).toBeUndefined();
  });

  it("falls back to the configured index name when describe() reports no name", async () => {
    // The V2 describe() shape has no `name` field at all, so this is the live path
    // today — the fallback must still be the wrangler.jsonc name that public/utils.js
    // and the README verify step expect.
    const health = await checkVectorizeHealth(envDescribing({ dimensions: 512 }), DEFAULTS);
    expect(health.indexName).toBe(FALLBACK_VECTORIZE_INDEX_NAME);
    expect(health.indexName).toBe("brainlocker-vectors");
  });

  it("falls back when describe() reports an empty or non-string name", async () => {
    expect((await checkVectorizeHealth(envDescribing({ name: "", dimensions: 512 }), DEFAULTS)).indexName)
      .toBe(FALLBACK_VECTORIZE_INDEX_NAME);
    expect((await checkVectorizeHealth(envDescribing({ name: 123, dimensions: 512 }), DEFAULTS)).indexName)
      .toBe(FALLBACK_VECTORIZE_INDEX_NAME);
  });

  it("reads dimensions from a beta-shaped config object", async () => {
    const health = await checkVectorizeHealth(
      envDescribing({ config: { dimensions: 512, metric: "cosine" } }),
      DEFAULTS,
    );
    expect(health.ok).toBe(true);
    expect(health.dimensions).toBe(512);
  });

  it("returns not-ok with the error message when describe() rejects", async () => {
    const health = await checkVectorizeHealth(envFailing(new Error("index not found")), DEFAULTS);
    expect(health.ok).toBe(false);
    expect(health.error).toContain("index not found");
    // The banner interpolates indexName, so it stays a non-empty string even when
    // we could not ask the index its name.
    expect(health.indexName).toBe(FALLBACK_VECTORIZE_INDEX_NAME);
    expect(typeof health.indexName).toBe("string");
    expect(health.vectorCount).toBeUndefined();
  });

  it("stringifies a non-Error rejection", async () => {
    const health = await checkVectorizeHealth(envFailing("boom"), DEFAULTS);
    expect(health.ok).toBe(false);
    expect(health.error).toBe("boom");
  });

  it("reports an index of another size as not ok, with both sizes, so nothing is written to or read from it as if it fitted", async () => {
    const env = envDescribing({ dimensions: 384, vectorCount: 41 });
    const health = await checkVectorizeHealth(env, DEFAULTS);
    expect(health).toMatchObject({ ok: false, dimensions: 384, expectedDimensions: DEFAULTS.EMBEDDING_DIM, vectorCount: 41 });
    expect(health.error).toMatch(/384 dimensions but @cf\/google\/embeddinggemma-2 is configured for 512/);
    expect(await isVectorizeUnavailable(env, DEFAULTS)).toBe(true);
    expect(health.rebuildFixes).toBeUndefined();
    // The other way round, the index is the right one and the settings are old.
    expect((await checkVectorizeHealth(envDescribing({ dimensions: 512 }), { ...DEFAULTS, EMBEDDING_DIM: 384 })).rebuildFixes).toBe(true);
  });
});
