/**
 * #248 — the migration surface the desktop app drives.
 *
 * These go through the real default handler, the same path a request from the
 * Tauri app takes, rather than calling the route functions directly. That is what
 * catches a handler that was never registered in `routeHandlers` — the feature
 * would be complete, tested, and unreachable.
 *
 * The re-embed logic itself is covered in `embedding-migration.test.ts` against
 * real SQLite. This file is about the HTTP contract: auth, shapes, and the fields
 * the app loops on.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createDefaultHandler } from "../../src/routes/index";
import { makeMemoryKV, makeTestDb, makeTestEnv } from "../helpers/make-env";
import { CONFIG_KEY, DEFAULTS } from "../../src/config";
import { resetDatabaseInit } from "../../src/db/init";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { MIGRATION_KEY } from "../../src/migration/embedding";
import type { Env } from "../../src/env";

const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
const TOKEN = "test-token";

function req(path: string, init: RequestInit = {}, auth = true) {
  return new Request(`http://localhost${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}),
      ...(init.headers ?? {}),
    },
  });
}

describe("migration routes", () => {
  let env: Env;
  let kv: KVNamespace;
  let handler: ReturnType<typeof createDefaultHandler>;

  beforeEach(() => {
    kv = makeMemoryKV();
    env = makeTestEnv(makeTestDb(), { OAUTH_KV: kv, AUTH_TOKEN: TOKEN });
    handler = createDefaultHandler();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  /**
   * Every route here reads or rewrites the whole brain's vectors, so an
   * unauthenticated one would let anyone burn a stranger's model budget.
   */
  it("refuses every route without a token", async () => {
    const calls: [string, string][] = [
      ["GET", "/migration/estimate"],
      ["GET", "/migration/status"],
      ["POST", "/migration/reembed"],
      ["POST", "/migration/reset"],
    ];
    for (const [method, path] of calls) {
      const res = await handler.fetch(req(path, { method }, false), env, ctx);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it("is reachable through the real handler, not just registered in a module", async () => {
    // A handler missing from routeHandlers falls through to the 404 at the end
    // of createDefaultHandler, which is exactly the failure this catches.
    const res = await handler.fetch(req("/migration/status"), env, ctx);
    expect(res.status).toBe(200);
  });

  it("estimates before anything has been created", async () => {
    const res = await handler.fetch(req("/migration/estimate"), env, ctx);
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(typeof body.entries).toBe("number");
    // Named "at least" because the projection is a lower bound — the chunker's
    // sentence snapping can only produce more.
    expect(typeof body.chunksAtLeast).toBe("number");
    expect(body.model).toBe("@cf/google/embeddinggemma-2");
  });

  it("reports the configured model, so the app can spot a stale ledger", async () => {
    await kv.put(CONFIG_KEY, JSON.stringify({ EMBEDDING_MODEL: "@cf/some/embedding-model" }));

    const res = await handler.fetch(req("/migration/status"), env, ctx);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.model).toBe("@cf/some/embedding-model");
  });

  it("reports no ledger for a brain that has never migrated", async () => {
    const res = await handler.fetch(req("/migration/status"), env, ctx);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.state).toBeNull();
  });

  it("returns the fields the app loops on", async () => {
    const res = await handler.fetch(req("/migration/reembed", { method: "POST" }), env, ctx);
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    // `remaining` is the field the caller loops until zero — the convention
    // /vectorize-pending and the integration syncs already use.
    for (const field of ["processed", "failed", "remaining", "total", "done", "stalled"]) {
      expect(body, `missing ${field}`).toHaveProperty(field);
    }
  });

  it("forgets the ledger on reset", async () => {
    await kv.put(
      MIGRATION_KEY,
      JSON.stringify({ model: "x", startedAt: 1, cursorCreatedAt: 5, cursorId: "a", processed: 3, failed: 0, totalAtStart: 9 }),
    );
    expect(await kv.get(MIGRATION_KEY)).not.toBeNull();

    const res = await handler.fetch(req("/migration/reset", { method: "POST" }), env, ctx);
    expect(res.status).toBe(200);
    expect(await kv.get(MIGRATION_KEY)).toBeNull();
  });

  describe("duplicate limits chosen for another search model", () => {
    const old = { DUPLICATE_BLOCK_THRESHOLD: 0.95, DUPLICATE_FLAG_THRESHOLD: 0.85, MMR_LAMBDA: 0.9 };
    const post = (path: string) => handler.fetch(req(path, { method: "POST" }), env, ctx);
    const patch = (body: unknown) => handler.fetch(req("/config", { method: "PATCH", body: JSON.stringify(body) }), env, ctx);
    const overrides = async () => ((await (await handler.fetch(req("/config"), env, ctx)).json()) as any).overrides;

    it("are dropped when the rebuild starts, and nothing else is", async () => {
      await kv.put(CONFIG_KEY, JSON.stringify(old));
      await post("/migration/reset");
      expect((await post("/migration/reembed")).status).toBe(200);
      expect(await overrides()).toEqual({ MMR_LAMBDA: 0.9 });
    });

    it("are dropped on the desktop app's path, which sends the model and its size first", async () => {
      await kv.put(CONFIG_KEY, JSON.stringify({ ...old, EMBEDDING_MODEL: "@cf/some/older-model", EMBEDDING_DIM: 384 }));
      expect((await patch({ EMBEDDING_MODEL: DEFAULTS.EMBEDDING_MODEL, EMBEDDING_DIM: DEFAULTS.EMBEDDING_DIM })).status).toBe(200);
      await post("/migration/reset");
      await post("/migration/reembed");
      expect(await overrides()).toEqual({ MMR_LAMBDA: 0.9 });
    });

    it("stay when somebody chose them for this model, however often the rebuild is repeated", async () => {
      const chosen = { DUPLICATE_BLOCK_THRESHOLD: 0.99, DUPLICATE_FLAG_THRESHOLD: 0.88 };
      await patch(chosen);
      await patch({ MMR_LAMBDA: 0.9 }); // an unrelated save keeps the mark
      for (let i = 0; i < 2; i++) {
        await post("/migration/reset");
        await post("/migration/reembed");
        await post("/migration/reembed");
      }
      expect(await overrides()).toEqual({ ...chosen, MMR_LAMBDA: 0.9 });
    });

    it("are dropped when the model changes after they were chosen", async () => {
      await patch({ DUPLICATE_BLOCK_THRESHOLD: 0.99, DUPLICATE_FLAG_THRESHOLD: 0.88 });
      await patch({ EMBEDDING_MODEL: "@cf/some/newer-model" });
      await post("/migration/reembed");
      expect(await overrides()).toEqual({ EMBEDDING_MODEL: "@cf/some/newer-model" });
    });

    it("setting one after the model changed drops the other, which was chosen for the old model", async () => {
      await patch({ DUPLICATE_BLOCK_THRESHOLD: 0.99, DUPLICATE_FLAG_THRESHOLD: 0.85 });
      await patch({ EMBEDDING_MODEL: "@cf/some/newer-model" });
      await patch({ DUPLICATE_BLOCK_THRESHOLD: 0.98 });
      expect(await overrides()).toEqual({ EMBEDDING_MODEL: "@cf/some/newer-model", DUPLICATE_BLOCK_THRESHOLD: 0.98 });
      await patch({ DUPLICATE_FLAG_THRESHOLD: 0.9 }); // both for this model now: nothing is dropped
      await post("/migration/reembed");
      expect(await overrides()).toEqual({ EMBEDDING_MODEL: "@cf/some/newer-model", DUPLICATE_BLOCK_THRESHOLD: 0.98, DUPLICATE_FLAG_THRESHOLD: 0.9 });
    });

    it("stay for a brain that names its own model", async () => {
      await kv.put(CONFIG_KEY, JSON.stringify({ ...old, EMBEDDING_MODEL: "@cf/some/older-model" }));
      await post("/migration/reembed");
      expect(await overrides()).toMatchObject(old);
    });

    it("stop the rebuild before it starts when the settings cannot be written", async () => {
      await kv.put(CONFIG_KEY, JSON.stringify(old));
      const put = kv.put.bind(kv);
      kv.put = (async (key: string, ...rest: [any]) => { if (key === CONFIG_KEY) throw new Error("KV is down"); return put(key, ...rest); }) as never;
      await expect(post("/migration/reembed")).rejects.toThrow("KV is down");
      expect(await kv.get(MIGRATION_KEY)).toBeNull();
      kv.put = put;
      expect((await post("/migration/reembed")).status).toBe(200);
      expect(await overrides()).toEqual({ MMR_LAMBDA: 0.9 });
    });
  });

  describe("the dashboard's start", () => {
    let d1: SqliteD1;
    let embedded: string[];
    let size: (model: string) => number;
    const press = async (start = true) => {
      const res = await handler.fetch(req("/migration/reembed", { method: "POST", body: JSON.stringify({ start }) }), env, ctx);
      return { status: res.status, body: (await res.json()) as any };
    };
    const needed = async () => ((await (await handler.fetch(req("/migration/status"), env, ctx)).json()) as any).needed;
    const ledger = async () => JSON.parse((await kv.get(MIGRATION_KEY))!);

    beforeEach(() => {
      resetDatabaseInit();
      d1 = makeSqliteD1();
      for (let i = 0; i < 30; i++) d1.seed({ id: `e${String(i).padStart(2, "0")}`, content: `body ${i}`, createdAt: i + 1, vectorIds: [`old-${i}`] });
      embedded = [];
      size = () => 512;
      env = makeTestEnv(undefined, {
        DB: d1.db as unknown as Env["DB"], OAUTH_KV: kv, AUTH_TOKEN: TOKEN,
        VECTORIZE: { describe: async () => ({ dimensions: 512 }), getByIds: async () => [], deleteByIds: async () => ({}), upsert: async (v: unknown[]) => ({ count: v.length }) } as unknown as Env["VECTORIZE"],
        AI: { run: async (model: string, input: any) => {
          const texts: string[] = input.input ?? input.text;
          embedded.push(...texts);
          return { data: texts.map(() => new Array(size(model)).fill(0.1)) };
        } } as unknown as Ai,
      });
    });
    afterEach(() => { d1.close(); vi.useRealTimers(); });

    it("is given to one of two at the same moment, so no memory is embedded twice", async () => {
      // Both have seen that it is needed before either goes on.
      let seen = 0, go = () => {};
      const bothSaw = new Promise<void>((resolve) => { go = resolve; });
      env.VECTORIZE.getByIds = (async () => { if (++seen === 2) go(); if (seen <= 2) await bothSaw; return []; }) as never;
      const both = await Promise.all([press(), press()]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(both.find((r) => r.status === 409)!.body.running).toBe(true);
      expect(new Set(embedded).size).toBe(embedded.length);
      // Pressed again, it goes on.
      const { processed } = await ledger();
      expect((await press()).status).toBe(200);
      expect((await ledger()).processed).toBeGreaterThan(processed);
    });

    it("does not start over where KV does not show the ledger yet", async () => {
      await press();
      await kv.delete(MIGRATION_KEY);
      expect((await press()).status).toBe(409);
    });

    it("is free again after a failure, a reset, or ten minutes without a ledger", async () => {
      const put = kv.put.bind(kv);
      kv.put = (async () => { throw new Error("KV is down"); }) as never;
      await expect(press()).rejects.toThrow("KV is down");
      kv.put = put;
      expect((await press()).status).toBe(200);
      await handler.fetch(req("/migration/reset", { method: "POST" }), env, ctx);
      expect((await press()).status).toBe(200);
      await kv.delete(MIGRATION_KEY); // the request died before it wrote one
      expect((await press()).status).toBe(409);
      vi.useFakeTimers({ now: Date.now() + 11 * 60_000, toFake: ["Date"] });
      expect((await press()).status).toBe(200);
    });

    const OLD = "@cf/baai/bge-small-en-v1.5";
    it.each<[string, Record<string, unknown>]>([
      ["a model and its size", { EMBEDDING_MODEL: OLD, EMBEDDING_DIM: 384 }],
      ["only a model, whose size was the shipped one then", { EMBEDDING_MODEL: OLD }],
      ["only a size", { EMBEDDING_DIM: 384 }],
    ])("goes back to the shipped search model when %s was left behind", async (_what, old) => {
      size = (model) => (model === OLD ? 384 : 512);
      await kv.put(CONFIG_KEY, JSON.stringify({ ...old, DUPLICATE_BLOCK_THRESHOLD: 0.95, MMR_LAMBDA: 0.9 }));
      expect(await needed()).toBe("rebuild");
      expect(await kv.get(CONFIG_KEY)).toContain("0.95"); // looking changes nothing
      const first = await press();
      expect([first.status, first.body.failed]).toEqual([200, 0]);
      expect((await ledger()).model).toBe(DEFAULTS.EMBEDDING_MODEL);
      expect(JSON.parse((await kv.get(CONFIG_KEY))!)).toEqual({ MMR_LAMBDA: 0.9 });
      expect((await press(false)).body.processed).toBeGreaterThan(0);
    });

    it("keeps a chosen model that fits the index, also when the AI units are used up", async () => {
      const own = { EMBEDDING_MODEL: "@cf/some/model-of-512" };
      await kv.put(CONFIG_KEY, JSON.stringify(own));
      const run = env.AI.run;
      env.AI.run = (async () => { throw new Error("you have used up your daily free allocation of 10,000 neurons"); }) as never;
      expect((await press()).body.stalled).toBe(true);
      env.AI.run = run;
      expect((await press()).body.failed).toBe(0);
      expect(JSON.parse((await kv.get(CONFIG_KEY))!)).toEqual(own);
      expect((await ledger()).model).toBe(own.EMBEDDING_MODEL);
    });

    it("leaves the settings alone for the desktop app, which sends no start", async () => {
      const own = { EMBEDDING_MODEL: OLD, EMBEDDING_DIM: 384 };
      await kv.put(CONFIG_KEY, JSON.stringify(own));
      await handler.fetch(req("/migration/reembed", { method: "POST" }), env, ctx);
      expect(JSON.parse((await kv.get(CONFIG_KEY))!)).toEqual(own);
    });
  });

  it("does not answer the wrong method on a migration path", async () => {
    // A GET that fell through to POST handling would re-embed on a page load.
    const res = await handler.fetch(req("/migration/reembed"), env, ctx);
    expect(res.status).toBe(404);
  });
});
