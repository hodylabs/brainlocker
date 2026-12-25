/** src/lib/token-sign-in.ts and src/oidc/client.ts import each other in a circle, so SQL with a name from the other one is made when it is asked for, not while the files load. */
import { expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));

it.each(["oidc/client", "people/manager", "routes/sign-in", "lib/token-sign-in"])("the question whether the owner keeps a way in is whole when %s loads first", async (first) => {
  const none: any = { bind: () => none, first: async () => ({ now: 1, value: null }), all: async () => ({ results: [] }) };
  const env: any = { DB: { prepare: () => none, batch: async (l: unknown[]) => l.map(() => ({ results: [] })), exec: async () => ({}) }, OAUTH_KV: { get: async () => null } };
  vi.resetModules();
  await import(/* @vite-ignore */ `../../src/${first}.ts`);
  const { ownerSurelyKeeps } = await import("../../src/lib/token-sign-in");
  const { sql } = await ownerSurelyKeeps(new Request("https://brain.example/"), env, {}, "x");
  const { GOOGLE_LINK } = await import("../../src/oidc/client");
  expect(sql).toContain(`CASE i.issuer WHEN '${GOOGLE_LINK}' THEN`);
  expect(sql).not.toContain("undefined");
});
