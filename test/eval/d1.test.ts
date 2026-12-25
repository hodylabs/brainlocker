import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { wranglersMiniflare } from "./workerd-d1";

const MINIFLARE = wranglersMiniflare();

afterEach(() => {
  vi.resetModules();
  vi.doUnmock(MINIFLARE);
  delete process.env.SB_EVAL_ROOT;
});

/** A stand-in for Miniflare, with a server where its Worker would be, so the workerd path's plumbing runs without booting workerd. */
function fakeMiniflare(o: { failSchema?: boolean; failDispose?: boolean } = {}) {
  const seen: { options?: any; disposed: number } = { disposed: 0 };
  vi.doMock(MINIFLARE, () => ({
    convertV4MiniflareOptions: (options: unknown) => options,
    Miniflare: class {
      server = createServer((_, res) => res.end(JSON.stringify(o.failSchema ? { error: { name: "Error", message: "schema boom" } } : { answer: [] })));
      ready: Promise<URL>;
      constructor(options: unknown) {
        seen.options = options;
        this.ready = new Promise((done) => this.server.listen(0, "127.0.0.1", () => done(new URL(`http://127.0.0.1:${(this.server.address() as AddressInfo).port}`))));
      }
      async dispose() { seen.disposed++; this.server.close(); if (o.failDispose) throw new Error("dispose boom"); }
    },
  }));
  return seen;
}

describe("openD1 workerd plumbing (stubbed Miniflare)", () => {
  it("runs local only, with the repo's compatibility_date, and removes its temp dir on close", async () => {
    const seen = fakeMiniflare();
    const { openD1 } = await import("./d1");
    const d1 = await openD1("workerd");
    expect(JSON.stringify(seen.options)).not.toMatch(/remote/i);
    const dir = dirname(seen.options.d1Persist);
    const repo = readFileSync(join(import.meta.dirname, "../../wrangler.jsonc"), "utf8");
    expect(seen.options.compatibilityDate).toBe(/"compatibility_date"\s*:\s*"([^"]+)"/.exec(repo)![1]);
    expect(existsSync(dir)).toBe(true);
    await d1.close();
    expect(existsSync(dir)).toBe(false);
    expect(seen.disposed).toBe(1);
  });

  it("disposes the proxy and removes the temp dir when the schema fails to apply", async () => {
    const seen = fakeMiniflare({ failSchema: true });
    const { openD1 } = await import("./d1");
    await expect(openD1("workerd")).rejects.toThrow("schema boom");
    expect(seen.disposed).toBe(1);
    expect(existsSync(dirname(seen.options.d1Persist))).toBe(false);
  });

  it("removes the temp dir even when dispose throws on close", async () => {
    const seen = fakeMiniflare({ failDispose: true });
    const { openD1 } = await import("./d1");
    const d1 = await openD1("workerd");
    await expect(d1.close()).rejects.toThrow("dispose boom");
    expect(existsSync(dirname(seen.options.d1Persist))).toBe(false);
  });

  it("creates no temp dir when Miniflare fails to import", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "sb-eval-scratch-"));
    const previous = process.env.TMPDIR;
    try {
      process.env.TMPDIR = scratch;
      vi.doMock(MINIFLARE, () => { throw new Error("import boom"); });
      const { openD1 } = await import("./d1");
      await expect(openD1("workerd")).rejects.toThrow(/import boom|error when mocking/);
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("reads schema and compatibility_date from SB_EVAL_ROOT", async () => {
    const root = mkdtempSync(join(tmpdir(), "sb-eval-root-"));
    try {
      mkdirSync(join(root, "db"));
      writeFileSync(join(root, "db/schema.sql"), "SELECT 1;");
      writeFileSync(join(root, "wrangler.jsonc"), '{ "compatibility_date": "2001-01-01" }');
      const seen = fakeMiniflare();
      process.env.SB_EVAL_ROOT = root;
      const { openD1 } = await import("./d1");
      const d1 = await openD1("workerd");
      expect(seen.options.compatibilityDate).toBe("2001-01-01");
      await d1.close();
      rmSync(join(root, "db/schema.sql"));
      await expect(openD1("workerd")).rejects.toThrow(/ENOENT.*schema\.sql/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("SB_EVAL_ROOT on the sqlite facade", () => {
  it("loads db/schema.sql from the override root", async () => {
    const root = mkdtempSync(join(tmpdir(), "sb-eval-root-"));
    try {
      mkdirSync(join(root, "db"));
      writeFileSync(join(root, "db/schema.sql"), "CREATE TABLE eval_root_marker (id TEXT);");
      process.env.SB_EVAL_ROOT = root;
      const { makeSqliteD1 } = await import("../helpers/sqlite-d1");
      const sqlite = makeSqliteD1();
      const { results } = await sqlite.db.prepare("SELECT name FROM sqlite_master WHERE name = 'eval_root_marker'").all();
      expect(results).toHaveLength(1);
      sqlite.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
