/**
 * BE-5 (T-0101.5.1): a static-bearer caller (the AUTH_TOKEN or a member token,
 * via mcp-remote/Claude Desktop) never held an OAuth grant, so its props mark
 * `via: "token"` — resolveClientLabel (src/mcp/client-label.ts) uses that to
 * skip the legacy grant lookup outright rather than spend two KV reads on a
 * unwrapToken call that can never succeed for this kind of token.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mcpResource, resolveExternalToken } from "../../src/index";
import { makeTestEnv, makeTestDb, makeMemoryKV } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import type { Env } from "../../src/env";

const request = new Request("http://localhost/mcp");

let sqlite: SqliteD1 | undefined;
afterEach(() => { sqlite?.close(); sqlite = undefined; });

describe("mcpResource", () => {
  it.each([
    ["https://ms.test/anything?x=1", "https://ms.test/mcp"],
    ["http://ms.test/mcp", "https://ms.test/mcp"],
    ["http://localhost:8787/mcp", "http://localhost:8787/mcp"],
    ["http://127.0.0.1:9/", "http://127.0.0.1:9/mcp"],
    ["http://localhost.evil.test/", "https://localhost.evil.test/mcp"],
  ])("%s is %s", (url, resource) => expect(mcpResource(new URL(url))).toBe(resource));
});

describe("resolveExternalToken", () => {
  it("resolves the static AUTH_TOKEN to the person it belongs to, with via: token", async () => {
    resetDatabaseInit();
    sqlite = makeSqliteD1();
    const env: Env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await initializeDatabase(env);
    const { ownerUserId } = await ensureTenantBootstrap(env);
    const result = await resolveExternalToken({ token: env.AUTH_TOKEN!, request, env }, "https://ms.test/mcp");
    expect(result).toEqual({ props: { userId: ownerUserId, via: "token" }, audience: "https://ms.test/mcp" });
  });

  it("resolves a member's own token with via: token", async () => {
    resetDatabaseInit();
    sqlite = makeSqliteD1();
    const env: Env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await initializeDatabase(env);
    await ensureTenantBootstrap(env);
    const bob = await createMember(env, { name: "Bob" });
    const result = await resolveExternalToken({ token: bob.token, request, env }, "https://ms.test/mcp");
    expect(result).toEqual({ props: { userId: bob.member.userId, via: "token" }, audience: "https://ms.test/mcp" });
  });

  it("returns null for an unrecognized token", async () => {
    const env: Env = makeTestEnv(makeTestDb());
    const result = await resolveExternalToken({ token: "not-a-real-token", request, env }, "https://ms.test/mcp");
    expect(result).toBeNull();
  });
});
