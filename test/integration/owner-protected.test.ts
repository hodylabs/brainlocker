/** Only the owner can change the owner's account: every path an admin has, through the real Worker and a real SQLite. */
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember, rotateMemberToken } from "../../src/lib/team-admin";
import { createInvite } from "../../src/oidc/flow";
import type { Env } from "../../src/env";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const REFUSED = { ok: false, error: "Only the owner can change the owner's account.", code: "owner_protected" };
let sqlite: SqliteD1;
let env: Env;
let owner: { id: string; token: string };
let ada: { id: string; token: string };
let company: string;

async function post(path: string, token: string, body: unknown) {
  const res = await worker.fetch(new Request(`https://ms.test${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), env, ctx);
  return { status: res.status, body: (await res.json()) as any };
}
const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
const everything = async () => JSON.stringify(await Promise.all(["users", "passkeys", "user_identities", "sign_in_invites", "export_tokens"]
  .map(async (t) => (await env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1`).all()).results)),
  (column, value) => (column === "last_used_at" ? undefined : value)); // the admin's own, noted on every request

const CHANGES: [string, Record<string, unknown>][] = [
  ["/team/members/suspend", { suspended: true }],
  ["/team/members/remove", { confirm: true }],
  ["/team/members/token", {}],
  ["/team/members/unlink", {}],
  ["/team/members/invite", {}],
  ["/team/members/default-share", { default: "company" }],
  ["/team/members/default-team", { team: null }],
  ["/team/profile", { name: "Mallory", email: "mallory@x.test" }],
];

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(sqlite.db as any, { AUTH_TOKEN: "owner-password", OAUTH_KV: makeMemoryKV() } as any) as unknown as Env;
  await initializeDatabase(env);
  const roots = await ensureTenantBootstrap(env);
  company = roots.companyWorkspaceId;
  owner = { id: roots.ownerUserId, token: "owner-password" };
  await run(`UPDATE users SET created_at = 1 WHERE id = ?`, owner.id);
  const made = await createMember(env, { name: "Ada", role: "admin" });
  ada = { id: made.member.userId, token: made.token };
  await run(`UPDATE users SET created_at = 2 WHERE id = ?`, ada.id);
});
const givePasskey = (id: string) => run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('p', 'c', ?, 'ms.test', 'k', 0, 'Phone', 1)`, id);

describe("another admin", () => {
  it.each(CHANGES)("%s on the owner: refused, and nothing changes", async (path, body) => {
    await givePasskey(owner.id);
    await run(`UPDATE users SET default_team = ? WHERE id = ?`, company, owner.id);
    const before = await everything();
    expect(await post(path, ada.token, { id: owner.id, ...body })).toEqual({ status: 403, body: REFUSED });
    expect(await everything()).toBe(before);
  });

  it.each(CHANGES)("%s on whoever is the owner now, not whom this isolate remembers", async (path, body) => {
    const erin = await createMember(env, { name: "Erin", role: "admin" });
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, owner.id);
    expect((await ensureTenantBootstrap(env)).ownerUserId).toBe(owner.id);
    await givePasskey(ada.id);
    const before = await everything();
    expect(await post(path, erin.token, { id: ada.id, ...body })).toEqual({ status: 403, body: REFUSED });
    expect(await everything()).toBe(before);
  });

  it("may let a suspended owner back in, but suspending them again takes none of their passkeys", async () => {
    await givePasskey(owner.id);
    await run(`UPDATE users SET suspended = 1 WHERE id = ?`, owner.id);
    expect((await post("/team/members/suspend", ada.token, { id: owner.id, suspended: true })).status).toBe(403);
    expect((await env.DB.prepare(`SELECT 1 FROM passkeys`).all()).results).toHaveLength(1);
    expect((await post("/team/members/suspend", ada.token, { id: owner.id, suspended: false })).status).toBe(200);
    expect(await env.DB.prepare(`SELECT suspended FROM users WHERE id = ?`).bind(owner.id).first()).toEqual({ suspended: 0 });
  });

  it("makes no invite for someone who became the owner after the check", async () => {
    await run(`UPDATE users SET role = 'member' WHERE id = ?`, owner.id);
    for (const passkey of [true, false]) await expect(createInvite(env, owner.id, ada.id, passkey)).rejects.toMatchObject({ status: 403, code: "owner_protected" });
  });

  it("is what a caller that does not say who is asking counts as", async () => {
    await expect(rotateMemberToken(env, owner.id)).rejects.toMatchObject({ status: 403, code: "owner_protected" });
  });
});

it("the owner still changes their own account, and everybody else's", async () => {
  expect((await post("/team/members/default-share", owner.token, { id: owner.id, default: "company" })).status).toBe(200);
  expect((await post("/team/me/default-share", owner.token, { default: "personal" })).status).toBe(200);
  expect((await post("/team/profile", owner.token, { name: "Olga", email: "olga@x.test" })).status).toBe(200);
  expect((await post("/team/members/token", owner.token, { id: owner.id })).status).toBe(200);
  for (const path of ["/team/members/token", "/team/members/suspend"]) expect((await post(path, owner.token, { id: ada.id })).status).toBe(200);
});
