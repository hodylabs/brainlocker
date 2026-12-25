import { expect, it } from "vitest";
import type { Env } from "../../src/env";
import { takeBackRequireSso, writeSignInSetting } from "../../src/oauth/sign-in-settings";
import { makeMemoryKV } from "../helpers/make-env";

it("takes back only its own REQUIRE_SSO, and nothing while it cannot tell whose it is", async () => {
  const kv = makeMemoryKV();
  const logged: string[] = [];
  const DB = { prepare: () => ({ bind: (...args: string[]) => ({ run: async () => { logged.push(args[5]); } }) }) };
  const env = { OAUTH_KV: kv, DB } as unknown as Env;
  const now = () => kv.get("config:REQUIRE_SSO");
  await writeSignInSetting(env, "REQUIRE_SSO", "on", "somebody else");
  await takeBackRequireSso(env, "me");
  expect(await now()).toBe("on");
  const down = { DB, OAUTH_KV: { ...kv, getWithMetadata: async () => { throw new Error("KV is down"); } } } as unknown as Env;
  await takeBackRequireSso(down, "me");
  expect(await now()).toBe("on");
  await writeSignInSetting(env, "REQUIRE_SSO", "on", "me");
  await takeBackRequireSso(env, "me");
  expect(await now()).toBeNull();
  // The log does not end with the "on" that did not stay.
  expect(logged).toEqual(['{"name":"REQUIRE_SSO","old":"on","new":"off"}']);
});
