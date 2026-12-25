import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import { keepApprovedApp } from "../../src/oauth/register";
import { makeMemoryKV } from "../helpers/make-env";

const KEY = "client:c1";
const TOO_SOON = "KV PUT failed: 429 Too Many Requests";
let env: Env, puts: number;

/** KV whose next writes fail with these messages, one each. */
const setup = async (...failures: string[]) => {
  const kv = makeMemoryKV();
  await kv.put(KEY, "{}", { metadata: { unapproved: true } });
  puts = 0;
  const put = async (...a: Parameters<KVNamespace["put"]>) => { puts++; const f = failures.shift(); if (f) throw new Error(f); return kv.put(...a); };
  env = { OAUTH_KV: { ...kv, put } } as unknown as Env;
};
const unapproved = async () => (await env.OAUTH_KV.getWithMetadata<{ unapproved?: boolean }>(KEY)).metadata?.unapproved ?? false;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("an approval within a second of registering waits until KV takes the write", async () => {
  await setup(TOO_SOON, TOO_SOON);
  let done = false;
  const kept = keepApprovedApp(env, "c1").then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(900);
  expect([done, puts]).toEqual([false, 1]);
  await vi.runAllTimersAsync();
  await kept;
  expect([done, puts, await unapproved()]).toEqual([true, 3, false]);
});

it("gives up after a few tries, and does not repeat any other error", async () => {
  await setup(...Array(20).fill(TOO_SOON));
  const failed = expect(keepApprovedApp(env, "c1")).rejects.toThrow("429");
  await vi.runAllTimersAsync();
  await failed;
  expect(puts).toBe(4);
  await setup("KV PUT failed: 500 Internal");
  await expect(keepApprovedApp(env, "c1")).rejects.toThrow("500");
  expect([puts, await unapproved()]).toEqual([1, true]);
});
