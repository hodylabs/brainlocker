/** The rule itself, and who has it. See own-sign-in.ts. */
import { describe, expect, it } from "vitest";
import { scriptKeyScopeFor } from "../../src/lib/script-key-routes";
import { ROUTE_NEEDS } from "../../src/lib/permissions";
import { allowed, HAS_IT, INVITED, NEEDS_NONE, ORIGIN, TODAY, ann, bo, owner, post, signsIn, w, waysIn, writes } from "./own-sign-in";

describe("a stored token and its own person's sign-in", () => {
  it("every route it may get to says whether it has the rule", () => {
    const reached = writes.filter((route) => ["self", "people.manage", "run"].includes(ROUTE_NEEDS.get(route)!));
    expect([...Object.keys(HAS_IT), ...Object.values(NEEDS_NONE).flat()].sort()).toEqual(reached.sort());
    for (const route of [...Object.keys(HAS_IT), ...NEEDS_NONE["wants somebody signed in, or AUTH_TOKEN"]]) {
      const [method, path] = route.split(" ");
      expect(scriptKeyScopeFor(new Request(ORIGIN + path, { method })), route).toBeNull();
    }
  });

  it.each(Object.entries(HAS_IT).flatMap(([route, bodies]) => bodies.map((body) => [route, body] as const)))("%s %j is refused for any one way in, and goes through for somebody signed in", async (route, body) => {
    const ways: [string, string][] = [
      ["a link", `INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`],
      ["a passkey", `INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?1, 'x', 'k', 0, 'Laptop', 0)`],
      ["a confirmed address", `UPDATE users SET email_confirmed = email WHERE id = ?1`],
      ["an open invite", INVITED],
    ];
    await w.run(`UPDATE users SET email = ?1 || id`, TODAY);
    for (const [name, sql] of ways) {
      await (sql === INVITED ? w.run(sql, ann.id, owner.id) : w.run(sql, ann.id));
      expect(await post(ann, route, body), name).toMatchObject({ status: 403, body: { ok: false, code: "own_sign_in" } });
      await w.run(`DELETE FROM user_identities`); await w.run(`DELETE FROM passkeys`); await w.run(`UPDATE users SET email_confirmed = ''`); await w.run(`DELETE FROM sign_in_invites`);
    }
    expect((await w.signedIn(ann, "POST", route.split(" ")[1], { id: ann.id, ...body })).status).toBe(allowed(body));
  });

  it.each(Object.entries(HAS_IT).flatMap(([route, bodies]) => bodies.map((body) => [route, body] as const)))("%s %j goes on for somebody who has nothing but the token", async (route, body) => {
    expect((await post(ann, route, body)).status).toBe(allowed(body));
  });

  it("an invite that is over, used or their own is no way in", async () => {
    await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at, used_at) VALUES ('a', ?1, ?2, 1, NULL), ('b', ?1, ?2, 9999999999999, 1), ('c', ?1, ?1, 9999999999999, NULL)`, ann.id, owner.id);
    expect((await post(ann, "POST /team/members/token", {})).status).toBe(200);
  });

  it("the owner's stored token does not reset itself or move their address, and suspending oneself keeps its own answer", async () => {
    await signsIn(owner);
    for (const [route, body] of [["POST /team/members/token", {}], ["POST /team/profile", { email: "x@example.test" }]] as const) {
      expect((await post(owner, route, body)).body.code, route).toBe("own_sign_in");
    }
    await signsIn(ann);
    expect((await post(ann, "POST /team/members/suspend", { suspended: true })).body.code).toBe("own_account");
  });

  it("the same address again, or a new name, is no change of it, and somebody else's stays an admin's to change", async () => {
    await signsIn(ann); await signsIn(bo);
    const before = await waysIn(ann.id);
    for (const body of [{ name: "Ann B" }, { name: "Ann C", email: ` ${TODAY}${ann.id} ` }]) expect((await post(ann, "POST /team/profile", body)).status).toBe(200);
    expect(await waysIn(ann.id)).toBe(before);
    for (const [path, body] of [["/team/profile", { email: "bo@example.test" }], ["/team/members/unlink", {}], ["/team/members/token", {}]] as const) {
      expect((await w.rest(ann, "POST", path, { id: bo.id, ...body })).status, path).toBe(200);
    }
  });

  it("AUTH_TOKEN stays the owner's way back", async () => {
    await w.run(`UPDATE users SET token_hash = ? WHERE id = ?`, Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(w.admin.token))).toString("hex"), owner.id);
    await signsIn(owner);
    for (const [route, body] of [["POST /team/profile", { email: "new@example.test" }], ["POST /team/members/token", {}], ["POST /team/members/unlink", {}]] as const) {
      expect((await post(w.admin, route, body)).status, route).toBe(200);
    }
  });
});
