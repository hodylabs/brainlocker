import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { captureEntry, type CaptureOptions } from "../../src/capture/entry";
import { compressTag } from "../../src/compression/digest";
import { getDuplicateCheckSample } from "../../src/capture/duplicate";
import { resolveConfig } from "../../src/config";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { makeMemoryKV, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";

// What ships: a save never changes another memory, and only an exact repeat is refused.
const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
const sse = (text: string) => new Response(`data: ${JSON.stringify({ response: text })}\n\ndata: [DONE]\n\n`).body!;
const DAY = 86_400_000;
let sqlite: SqliteD1;
let env: Env;
let prompts: string[];
afterEach(() => sqlite?.close());

/** A brain whose vector search answers `matches`, and whose model would rewrite or close "old" if it were asked. */
async function brain(matches: Record<string, number>) {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  prompts = [];
  env = makeTestEnv(undefined, {
    DB: sqlite.db as any, OAUTH_KV: makeMemoryKV(),
    VECTORIZE: makeVectorizeMock({
      query: vi.fn().mockResolvedValue({ matches: Object.entries(matches).map(([id, score]) => ({ id, score, metadata: { parentId: id } })) }),
    }),
    AI: { run: vi.fn(async (model: string, input: any) => {
      if (model.startsWith("@cf/google/embeddinggemma")) return { data: [input.text].flat().map(() => new Array(512).fill(0.1)) };
      const prompt = input.messages.map((m: any) => m.content).join("\n");
      prompts.push(prompt);
      if (prompt.includes("Choose exactly one action")) return sse('{"action":"replace","target_id":"old"}');
      if (prompt.includes("contradicts existing memories")) return sse('{"contradicts":true,"conflicting_id":"old","reason":"changed"}');
      return input.stream ? sse("A digest of the work memories.") : { response: "3" };
    }) } as any,
  }) as Env;
  await initializeDatabase(env);
}
const rows = () => sqlite.rows() as any[];
const asked = () => prompts.filter(p => p.includes("Choose exactly one action") || p.includes("contradicts existing memories"));
const save = (content: string, opts: CaptureOptions = { channel: "rest" }, source = "api", tags: string[] = []) =>
  captureEntry(content, tags, source, env, ctx, undefined, { workspaceId: "", actorId: opts.systemWrite ? "" : "u1" }, undefined, opts);

describe("a save changes no other memory by default", () => {
  it.each([
    ["flagged", 0.95, "flagged"],
    ["contradicting, below the flag line", 0.85, "stored"],
  ])("%s: both stay current, and no model is asked about them", async (_label, score, status) => {
    await brain({ old: score });
    sqlite.seed({ id: "old", content: "The board approved the Leeds expansion.", createdAt: 1000 });
    const before = rows()[0];
    const result = await save("The board rejected the Leeds expansion.");
    expect(result.status).toBe(status);
    expect(rows()).toHaveLength(2);
    expect(rows().find(r => r.id === "old")).toEqual(before);
    expect(rows().every(r => r.valid_until === null)).toBe(true);
    expect(rows().find(r => r.id !== "old").tags.includes("duplicate-candidate")).toBe(status === "flagged");
    expect(asked()).toEqual([]);
  });

  it.each(["digest", "insight"] as const)("a system %s near its earlier one is stored beside it", async kind => {
    await brain({ old: 0.95 });
    const tag = kind === "digest" ? "synthesized" : "auto-insight";
    sqlite.seed({ id: "old", content: "An earlier one", createdAt: 1000, tags: [tag], source: "system" });
    expect((await save("A later one", { systemWrite: kind, channel: `system:${kind}` }, "system", [tag])).status).toBe("flagged");
    expect(rows().find(r => r.id === "old").content).toBe("An earlier one");
    expect(asked()).toEqual([]);
  });

  it("the nightly digest still rolls its sources up when an earlier digest is similar", async () => {
    await brain({ old: 0.95 });
    sqlite.seed({ id: "old", content: "Older digest", createdAt: Date.now() - 100 * DAY, tags: ["synthesized", "work"], source: "system" });
    for (let i = 0; i < 12; i++) sqlite.seed({ id: `s${i}`, content: `work note ${i}`, createdAt: Date.now() - 90 * DAY, tags: ["work"], source: "api" });
    const { synthesizedId } = await compressTag("work", env, ctx);
    expect(synthesizedId).toBeTruthy();
    expect(synthesizedId).not.toBe("old");
    expect(rows().filter(r => /^s\d/.test(r.id) && r.tags.includes("rolled-up"))).toHaveLength(12);
  });

  it("asks again when an admin turns the setting on, and refuses any other value", async () => {
    await brain({ old: 0.95 });
    sqlite.seed({ id: "old", content: "The van is red", createdAt: 1000 });
    const patch = (value: string) => worker.fetch(req("PATCH", "/config", { body: { AUTO_REWRITE_SIMILAR: value } }), env, ctx);
    expect((await patch("maybe")).status).toBe(400);
    expect((await patch("on")).status).toBe(200);
    const res = await worker.fetch(req("POST", "/capture", { body: { content: "The van is green now" } }), env, ctx);
    expect(await res.json()).toMatchObject({ id: "old", action: "replaced" });
    await env.OAUTH_KV.put("config:overrides", JSON.stringify({ AUTO_REWRITE_SIMILAR: "yes" }));
    expect((await resolveConfig(env)).AUTO_REWRITE_SIMILAR).toBe("off");
  });
});

describe("only the same text is refused", () => {
  const MONDAY = "Backup of the finance laptop ran on Monday and finished without errors.";

  it("saves and flags a note that differs in one word, whatever it scored", async () => {
    await brain({ old: 0.999 });
    sqlite.seed({ id: "old", content: MONDAY, createdAt: 1000 });
    expect((await save(MONDAY.replace("Monday", "Tuesday"))).status).toBe("flagged");
    expect((await save(MONDAY.toUpperCase())).status).toBe("flagged");
    expect(rows()).toHaveLength(3);
  });

  it("saves a long note that differs only outside the compared samples", async () => {
    const long = (detail: string) => `${"a word ".repeat(100)}${detail}${"a word ".repeat(328)}`;
    expect(long("Leo").length).toBeGreaterThanOrEqual(2999);
    expect(getDuplicateCheckSample(long("Leo"))).toBe(getDuplicateCheckSample(long("Mia")));
    await brain({ old: 1 });
    sqlite.seed({ id: "old", content: long("Leo").trim(), createdAt: 1000 });
    expect((await save(long("Mia"))).status).toBe("flagged");
    expect(rows()).toHaveLength(2);
  });

  it.each([["the same text", MONDAY], ["other line breaks", `  ${MONDAY.replace(/ /g, "\n ")}\r\n`]])("refuses an exact repeat: %s", async (_label, text) => {
    await brain({ near: 0.999, old: 0.997 }); // a merely similar note ranks first
    sqlite.seed({ id: "near", content: MONDAY.replace("Monday", "Tuesday"), createdAt: 1000 });
    sqlite.seed({ id: "old", content: MONDAY, createdAt: 1000 });
    const res = await worker.fetch(req("POST", "/capture", { body: { content: text, tags: ["other"] } }), env, ctx);
    expect(await res.json()).toMatchObject({ ok: false, duplicate: true, matchId: "old", message: "Exact duplicate detected. Not stored." });
    expect(rows()).toHaveLength(2);
  });

  it("saves and flags when the matching note is held, so its text was not read", async () => {
    await brain({ old: 1 });
    sqlite.seed({ id: "old", content: MONDAY, createdAt: 1000, tags: ["quarantine:too_long"] });
    expect((await save(MONDAY)).status).toBe("flagged");
  });
});
