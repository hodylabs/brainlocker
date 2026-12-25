/**
 * #245 write path.
 *
 * Note the deliberate asymmetry with resolve: a bad value arriving from KV is
 * *repaired* (clamped, or the group reset) because recall must never fail on
 * it, but a bad value arriving from a caller is *rejected* with a message, so
 * the settings UI can say what conflicted instead of silently doing nothing.
 */
import { describe, it, expect } from "vitest";
import {
  readOverrides,
  writeOverrides,
  resetOverride,
  resolveConfig,
  DEFAULTS,
  CONFIG_KEY,
} from "../../src/config";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";

function envWithKV() {
  const kv = makeMemoryKV();
  return { env: makeTestEnv(undefined, { OAUTH_KV: kv }), kv };
}

describe("writeOverrides()", () => {
  it("stores only the changed key, not the whole config", async () => {
    const { env, kv } = envWithKV();

    await writeOverrides(env, { RECENCY_FLOOR: 0.4 });

    const stored = JSON.parse((await kv.get(CONFIG_KEY))!);
    expect(stored).toEqual({ RECENCY_FLOOR: 0.4 });
  });

  it("merges into existing overrides rather than replacing them", async () => {
    const { env, kv } = envWithKV();

    await writeOverrides(env, { RECENCY_FLOOR: 0.4 });
    await writeOverrides(env, { MMR_LAMBDA: 0.5 });

    const stored = JSON.parse((await kv.get(CONFIG_KEY))!);
    expect(stored).toEqual({ RECENCY_FLOOR: 0.4, MMR_LAMBDA: 0.5 });
  });

  // Storing a value equal to the default would freeze the user on today's
  // number: a retuned default in a later release could never reach them.
  it("does not persist a value that equals the shipped default", async () => {
    const { env, kv } = envWithKV();

    await writeOverrides(env, { RECENCY_FLOOR: DEFAULTS.RECENCY_FLOOR });

    const raw = await kv.get(CONFIG_KEY);
    expect(raw ? JSON.parse(raw) : {}).toEqual({});
  });

  it("rejects an unknown key by name", async () => {
    const { env } = envWithKV();

    const result = await writeOverrides(env, { NOT_A_SETTING: 1 } as never);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/NOT_A_SETTING/);
  });

  it("rejects an out-of-range value instead of silently clamping it", async () => {
    const { env } = envWithKV();

    const result = await writeOverrides(env, { MMR_LAMBDA: 5 });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/MMR_LAMBDA/);
  });

  it("rejects a wrong-typed value", async () => {
    const { env } = envWithKV();

    const result = await writeOverrides(env, { GRAPH_MAX_HOPS: "three" } as never);

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/GRAPH_MAX_HOPS/);
  });

  it("rejects an invariant violation with a message naming the conflict", async () => {
    const { env } = envWithKV();

    const result = await writeOverrides(env, {
      DUPLICATE_BLOCK_THRESHOLD: 0.5,
      DUPLICATE_FLAG_THRESHOLD: 0.9,
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false && result.error).toMatch(/DUPLICATE_BLOCK_THRESHOLD/);
    expect(result.ok === false && result.error).toMatch(/DUPLICATE_FLAG_THRESHOLD/);
  });

  it("catches an invariant violation against already-stored values, not just the patch", async () => {
    const { env } = envWithKV();
    await writeOverrides(env, { DUPLICATE_FLAG_THRESHOLD: 0.9 });

    // Valid alone, but inverts the pair once merged with what is stored.
    const result = await writeOverrides(env, { DUPLICATE_BLOCK_THRESHOLD: 0.6 });

    expect(result.ok).toBe(false);
  });

  it("changes and resets nothing while the stored settings cannot be read, so the others survive", async () => {
    const { env, kv } = envWithKV();
    await writeOverrides(env, { MMR_LAMBDA: 0.42 });
    const before = await kv.get(CONFIG_KEY);
    const down = { ...env, OAUTH_KV: { ...kv, get: async () => { throw new Error("KV down"); }, put: kv.put } } as never;

    expect(await writeOverrides(down, { RECENCY_FLOOR: 0.4 })).toMatchObject({ ok: false, unavailable: true });
    expect(await resetOverride(down, "MMR_LAMBDA")).toMatchObject({ ok: false, unavailable: true });

    expect(await kv.get(CONFIG_KEY)).toBe(before);
  });

  it("repairs a stored blob of the wrong shape", async () => {
    for (const damaged of ["[1]", "null", '"text"', "{ not json"]) {
      const { env, kv } = envWithKV();
      await kv.put(CONFIG_KEY, damaged);
      expect(await writeOverrides(env, { MMR_LAMBDA: 0.42 })).toEqual({ ok: true });
      expect(JSON.parse((await kv.get(CONFIG_KEY))!)).toEqual({ MMR_LAMBDA: 0.42 });
    }
  });

  it("writes nothing when the patch is rejected", async () => {
    const { env, kv } = envWithKV();

    await writeOverrides(env, { MMR_LAMBDA: 99 });

    expect(await kv.get(CONFIG_KEY)).toBeNull();
  });

  it("accepts a valid patch and it survives a round trip through resolveConfig", async () => {
    const { env } = envWithKV();

    const result = await writeOverrides(env, { MMR_LAMBDA: 0.42 });
    const config = await resolveConfig(env);

    expect(result.ok).toBe(true);
    expect(config.MMR_LAMBDA).toBe(0.42);
  });

  describe("TIMEZONE", () => {
    it("accepts a recognized IANA zone name", async () => {
      const { env } = envWithKV();

      const result = await writeOverrides(env, { TIMEZONE: "America/New_York" });
      const config = await resolveConfig(env);

      expect(result.ok).toBe(true);
      expect(config.TIMEZONE).toBe("America/New_York");
    });

    it("rejects an unrecognized zone name rather than silently accepting any string", async () => {
      const { env } = envWithKV();

      const result = await writeOverrides(env, { TIMEZONE: "Mars/Olympus_Mons" });

      expect(result.ok).toBe(false);
      expect(result.ok === false && result.error).toMatch(/TIMEZONE/);
    });

    it("resolveConfig repairs an unrecognized zone stored in KV (e.g. by hand) to the default rather than failing", async () => {
      const { env, kv } = envWithKV();
      await kv.put(CONFIG_KEY, JSON.stringify({ TIMEZONE: "Not/AZone" }));

      const config = await resolveConfig(env);

      expect(config.TIMEZONE).toBe("UTC");
    });
  });
});

describe("resetOverride()", () => {
  it("restores one value to its default and leaves siblings overridden", async () => {
    const { env } = envWithKV();
    await writeOverrides(env, { RECENCY_FLOOR: 0.4, MMR_LAMBDA: 0.5 });

    await resetOverride(env, "RECENCY_FLOOR");
    const config = await resolveConfig(env);

    expect(config.RECENCY_FLOOR).toBe(DEFAULTS.RECENCY_FLOOR);
    expect(config.MMR_LAMBDA).toBe(0.5);
  });

  it("is a delete, so a later change to the shipped default reaches the user", async () => {
    const { env } = envWithKV();
    await writeOverrides(env, { RECENCY_FLOOR: 0.4 });

    await resetOverride(env, "RECENCY_FLOOR");

    const stored = await readOverrides(env);
    expect(stored).not.toHaveProperty("RECENCY_FLOOR");
  });

  it("is a no-op for a key that was never overridden", async () => {
    const { env } = envWithKV();
    await writeOverrides(env, { MMR_LAMBDA: 0.5 });

    await resetOverride(env, "RECENCY_FLOOR");
    const config = await resolveConfig(env);

    expect(config.MMR_LAMBDA).toBe(0.5);
  });
});

describe("readOverrides()", () => {
  it("returns an empty object when nothing is stored", async () => {
    const { env } = envWithKV();
    expect(await readOverrides(env)).toEqual({});
  });

  it("returns an empty object when KV throws", async () => {
    const env = makeTestEnv(undefined, {
      OAUTH_KV: { get: async () => { throw new Error("down"); } } as unknown as KVNamespace,
    });
    expect(await readOverrides(env)).toEqual({});
  });
});

describe("a value that cannot be right", () => {
  const MODELS = ["LLM_MODEL", "EMBEDDING_MODEL", "INSIGHT_LLM_MODEL", "WHEN_LLM_MODEL"] as const;
  const refused: [string, unknown, string][] = [
    ...["RECALL_LOG", "TEAM_INSIGHTS"].flatMap((key) =>
      ["banana", "", "ON", true].map((v): [string, unknown, string] => [key, v, `${key} must be one of off, on`])),
    ...["banana", "", "Company", "0b0e7c1e-5d0f-4a55-9f0e-2f6c1f0f7a11"].map((v): [string, unknown, string] =>
      ["TEAM_DEFAULT_WORKSPACE", v, "TEAM_DEFAULT_WORKSPACE must be one of personal, company"]),
    ...MODELS.flatMap((key) => ["nope", "@cf/", "@cf/meta/llama 4", " @cf/meta/llama-4", "@cf/meta/llama-4\n", "https://example.com/@cf/a/b"].map((v): [string, unknown, string] =>
      [key, v, `${key} must be the name of a Workers AI model, like ${DEFAULTS[key]}`])),
  ];
  it.each(refused)("refuses %s = %j, says what is allowed and stores nothing", async (key, value, error) => {
    const { env, kv } = envWithKV();
    expect(await writeOverrides(env, { TIMEZONE: "Europe/Rome", [key]: value } as never)).toEqual({ ok: false, error });
    expect(await kv.get(CONFIG_KEY)).toBeNull();
  });

  it("takes the values that mean something, and a model that no list knows", async () => {
    const { env } = envWithKV();
    const good = { RECALL_LOG: "on", TEAM_INSIGHTS: "on", TEAM_DEFAULT_WORKSPACE: "company", LLM_MODEL: "@cf/some/new-model_v1.5", EMBEDDING_MODEL: "@hf/some/model" };
    expect(await writeOverrides(env, good as never)).toEqual({ ok: true });
    expect(await resolveConfig(env)).toMatchObject(good);
  });

  it("still reads what an earlier version stored, and changes other settings beside it", async () => {
    const { env, kv } = envWithKV();
    const old = { TEAM_INSIGHTS: "banana", TEAM_DEFAULT_WORKSPACE: "banana", LLM_MODEL: "nope" };
    await kv.put(CONFIG_KEY, JSON.stringify(old));
    expect(await resolveConfig(env)).toMatchObject(old);
    expect(await writeOverrides(env, { TIMEZONE: "Europe/Rome" })).toEqual({ ok: true });
    expect(await readOverrides(env)).toEqual({ ...old, TIMEZONE: "Europe/Rome" });
    expect(await resetOverride(env, "LLM_MODEL")).toEqual({ ok: true });
    expect((await resolveConfig(env)).LLM_MODEL).toBe(DEFAULTS.LLM_MODEL);
  });
});
