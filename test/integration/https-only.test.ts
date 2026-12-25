/** The Worker insists on https by itself, whatever the owner's Cloudflare settings are (src/index.ts), through the real sign-in library. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
vi.unmock("@cloudflare/workers-oauth-provider");
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const HSTS = "Strict-Transport-Security";
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
/** Any use of the database, KV, the AI or a setting is an error, and so is work left for later. */
const nothing = new Proxy({}, { get: (_t, key) => { throw new Error(`used env.${String(key)}`); }, ownKeys: () => { throw new Error("read env"); } }) as Env;
const noLater = { waitUntil() { throw new Error("left work for later"); } } as unknown as ExecutionContext;

let sqlite: ReturnType<typeof makeSqliteD1>;
let env: Env;
beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV();
  const get = kv.get as any;
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"],
    OAUTH_KV: { ...kv, get: (k: string, o?: any) => get(k, o?.type ?? o) } as unknown as KVNamespace,
  });
  await initializeDatabase(env);
});
afterEach(() => sqlite.close());

describe("a request over plain http", () => {
  it("for a page goes to the same address on https, before anything else runs", async () => {
    for (const method of ["GET", "HEAD"]) {
      for (const [from, to] of [
        ["http://brain.example/", "https://brain.example/"],
        ["http://brain.example/setup?a=1&b=%2F%0A", "https://brain.example/setup?a=1&b=%2F%0A"],
        ["http://brain.example:8080/mcp", "https://brain.example/mcp"],
        ["http://brain.example//evil.example/x", "https://brain.example//evil.example/x"],
        ["http://brain.example/.well-known/oauth-protected-resource", "https://brain.example/.well-known/oauth-protected-resource"],
      ]) {
        const res = await worker.fetch(new Request(from, { method }), nothing, noLater);
        expect([res.status, res.headers.get("Location"), res.headers.get(HSTS)], from).toEqual([301, to, null]);
      }
    }
  });

  it("of any other kind is refused, says to use https, and is not sent on or read", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      for (const path of ["/mcp", "/setup/start", "/capture", "/oauth/token", "/oauth/register", "/"]) {
        const req = new Request(`http://brain.example${path}`, { method, headers: { Authorization: "Bearer k" }, ...(method !== "OPTIONS" && { body: "{}" }) });
        const res = await worker.fetch(req, nothing, noLater);
        expect([res.status, res.headers.get("Location"), req.bodyUsed], `${method} ${path}`).toEqual([403, null, false]);
        expect(await res.json()).toMatchObject({ ok: false, code: "https_only", error: expect.stringContaining("https://") });
      }
    }
  });

  it("is judged by the address, not by a header, and only by the whole host name", async () => {
    const headers = { Host: "localhost", "X-Forwarded-Proto": "https", "X-Forwarded-Host": "localhost", "CF-Visitor": '{"scheme":"https"}', Forwarded: "proto=https;host=localhost" };
    expect((await worker.fetch(new Request("http://brain.example/capture", { method: "POST", headers }), nothing, noLater)).status).toBe(403);
    for (const host of ["localhost.evil.example", "evillocalhost", "127.0.0.1.evil.example", "10.0.0.5", "[::2]"]) {
      expect((await worker.fetch(new Request(`http://${host}/health`), nothing, noLater)).status, host).toBe(301);
    }
  });

  it("on this computer works as before, without the header that keeps browsers on https", async () => {
    for (const host of ["localhost:8787", "127.0.0.1:8787", "[::1]:8787", "brain.localhost"]) {
      const res = await worker.fetch(new Request(`http://${host}/health`, { method: "GET" }), env, ctx);
      expect([res.status, res.headers.get(HSTS)], host).toEqual([401, null]);
      expect((await worker.fetch(new Request(`http://${host}/capture`, { method: "POST", body: "{}" }), env, ctx)).status, host).toBe(401);
    }
  });
});

describe("an answer over https", () => {
  it("tells browsers to stay on https for a year, for this host name only, and is otherwise unchanged", async () => {
    const seen: Record<string, number> = {};
    for (const [method, path] of [["GET", "/health"], ["GET", "/setup"], ["POST", "/mcp"], ["GET", "/.well-known/oauth-authorization-server"], ["POST", "/oauth/register"], ["GET", "/no-such-page"], ["OPTIONS", "/capture"], ["HEAD", "/setup"]]) {
      const res = await worker.fetch(new Request(`https://brain.example${path}`, { method, ...(method === "POST" && { body: "{}" }) }), env, ctx);
      expect(res.headers.get(HSTS), `${method} ${path}`).toBe("max-age=31536000");
      seen[`${method} ${path}`] = res.status;
    }
    expect(seen).toMatchObject({ "GET /health": 401, "GET /setup": 200, "POST /mcp": 401, "GET /.well-known/oauth-authorization-server": 200 });
  });

  it("carries the same rule on the files Cloudflare serves without the Worker", () => {
    const rules = readFileSync(resolve(import.meta.dirname, "../../public/_headers"), "utf8");
    expect(rules).toMatch(/^\/\*\n(  .+\n)*  Strict-Transport-Security: max-age=31536000\n/m);
  });
});
