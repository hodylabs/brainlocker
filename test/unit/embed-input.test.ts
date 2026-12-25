import { describe, it, expect, vi } from "vitest";
import { embed, embedMany } from "../../src/lib/ai";
import { DEFAULTS } from "../../src/config";
import { EMBED_BATCH_SIZE, EMBED_MAX_CHARS } from "../../src/constants";
import { makeTestEnv } from "../helpers/make-env";

const vec = (x: number) => new Array(DEFAULTS.EMBEDDING_DIM).fill(x);
const inputOf = (env: ReturnType<typeof makeTestEnv>, call = 0) => vi.mocked(env.AI.run).mock.calls[call][1] as unknown as { input: string[]; dimensions: number };

describe("embed() input shape", () => {
  it("marks a question as a query and a note as a document, and asks for the configured size", async () => {
    const env = makeTestEnv();
    await embed("hello", "query", env, DEFAULTS);
    await embed("hello", "document", env, DEFAULTS);
    expect(inputOf(env, 0)).toEqual({ input: ["task: search result | query: hello"], dimensions: DEFAULTS.EMBEDDING_DIM });
    expect(inputOf(env, 1)).toEqual({ input: ["title: none | text: hello"], dimensions: DEFAULTS.EMBEDDING_DIM });
  });

  it("sends any other configured model the bare text", async () => {
    const env = makeTestEnv();
    env.AI.run = vi.fn().mockResolvedValue({ data: [vec(1)] });
    await embed("hello", "query", env, { ...DEFAULTS, EMBEDDING_MODEL: "@cf/some/other-model" });
    expect(vi.mocked(env.AI.run).mock.calls[0][1]).toEqual({ text: ["hello"] });
  });

  it("cuts an over-long text, which the model would otherwise reject", async () => {
    const env = makeTestEnv();
    await embed("x".repeat(EMBED_MAX_CHARS + 500), "document", env, DEFAULTS);
    expect(inputOf(env).input[0]).toBe(`title: none | text: ${"x".repeat(EMBED_MAX_CHARS)}`);
  });

  it("makes exactly one AI.run call, delegating to embedMany", async () => {
    const env = makeTestEnv();
    await embed("hello", "query", env, DEFAULTS);
    expect(vi.mocked(env.AI.run).mock.calls).toHaveLength(1);
  });
});

describe("embedMany()", () => {
  it("sends every text in one AI.run call and returns one vector per text, in order", async () => {
    const env = makeTestEnv();
    env.AI.run = vi.fn().mockResolvedValue({ data: [vec(1), vec(2), vec(2)] });
    const vectors = await embedMany(["a", "same", "same"], "document", env, DEFAULTS);
    expect(vi.mocked(env.AI.run).mock.calls).toHaveLength(1);
    expect(inputOf(env).input).toHaveLength(3);
    expect(vectors).toEqual([vec(1), vec(2), vec(2)]);
  });

  it("places rows by their index, not by arrival order", async () => {
    const env = makeTestEnv();
    env.AI.run = vi.fn().mockResolvedValue({ data: [{ index: 1, embedding: vec(2) }, { index: 0, embedding: vec(1) }] });
    expect(await embedMany(["a", "b"], "document", env, DEFAULTS)).toEqual([vec(1), vec(2)]);
  });

  it("splits a long list into batches", async () => {
    const env = makeTestEnv();
    const texts = Array.from({ length: EMBED_BATCH_SIZE + 1 }, (_, i) => `t${i}`);
    expect(await embedMany(texts, "document", env, DEFAULTS)).toHaveLength(texts.length);
    expect([inputOf(env, 0).input.length, inputOf(env, 1).input.length]).toEqual([EMBED_BATCH_SIZE, 1]);
  });

  it("fails clearly when the model's vectors are not the configured size", async () => {
    const env = makeTestEnv();
    env.AI.run = vi.fn().mockResolvedValue({ data: [new Array(384).fill(0.1)] });
    await expect(embed("hello", "query", env, DEFAULTS)).rejects.toThrow(/returned 384 dimensions but EMBEDDING_DIM is 512/);
  });

  it.each([
    ["a missing row", { data: [{ index: 0, embedding: vec(1) }] }],
    ["the same index twice", { data: [{ index: 0, embedding: vec(1) }, { index: 0, embedding: vec(2) }] }],
    ["no data at all", {}],
  ])("throws on %s instead of pairing a vector with the wrong text", async (_name, answer) => {
    const env = makeTestEnv();
    env.AI.run = vi.fn().mockResolvedValue(answer);
    await expect(embedMany(["a", "b"], "document", env, DEFAULTS)).rejects.toThrow(/expected 2 vectors/);
  });
});
