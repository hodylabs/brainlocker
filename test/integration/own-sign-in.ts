/**
 * A token, app grant or script key does not take away or replace how its own person signs in (src/routes/own-sign-in.ts). Every route
 * that writes is tried with somebody's own ID, and what a stored token can reach has to say here why it needs the rule or not.
 * The tests are in own-sign-in.test.ts, and those of each route, which take the longest, in own-sign-in-1.test.ts to -3.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ROUTE_NEEDS } from "../../src/lib/permissions";
import { createSession } from "../../src/lib/session";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";

export const INVITED = `INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES ('invite-' || ?1, ?1, ?2, 9999999999999)`;
export interface Who { id: string; token: string }
export const TODAY = "own@example.test", ORIGIN = "http://localhost";

/** With the bodies that would do it. */
export const HAS_IT: Record<string, object[]> = {
  "POST /team/members/token": [{}],
  "POST /team/members/unlink": [{}, { tools: "all" }],
  "POST /team/members/suspend": [{ suspended: false }], // nobody suspends themselves, but restoring ends a confirmed address
  "POST /team/profile": [{ email: "thief@example.test" }, { email: null }, { name: "Else", email: "" }],
};
/** An address is changed, and not taken away: every account has one. That is said only to whoever may change it. */
export const allowed = (body: object) => ("email" in body && !body.email ? 400 : 200);
/** The other routes that a member's or an admin's stored token may get to. The owner's take no stored token, "public" and "sync" look at none. */
export const NEEDS_NONE: Record<string, string[]> = {
  "wants somebody signed in, or AUTH_TOKEN": [
    "POST /script-keys", "POST /script-keys/revoke", "POST /sign-in/apps/disconnect", "POST /sign-in/codes/address", "POST /sign-in/codes/confirm", "POST /sign-in/google/link", "POST /sign-in/link", "POST /sign-in/remove-one",
    "POST /sign-in/passkey/new", "POST /sign-in/passkey/save", "POST /sign-in/passkey/rename", "POST /sign-in/passkey/remove", "POST /family/me/answer", "POST /family/me/open",
    "PATCH /config", "DELETE /config/*"], // these two for the settings about signing in
  "ends the session it came with": ["POST /sign-in/out"],
  "refuses oneself, whoever asks": ["POST /team/members/invite", "POST /team/members/remove"],
  "is about somebody new": ["POST /team/members", "POST /team/members/let-in"],
  "is about somebody who was removed": ["POST /team/members/erase"],
  "is about somebody who left, and takes no token at all": [
    "POST /leavers/continue", "POST /leavers/delete", "POST /leavers/finish", "POST /leavers/return", "POST /leavers/share", "POST /leavers/undo"],
  "is a token for backups, which signs nobody in": ["POST /export-tokens", "POST /export-tokens/revoke"],
  "touches no sign-in": [
    "POST /lockers/default", "POST /lockers/switch", "POST /notifications/me", "POST /push/check", "POST /push/subscribe", "POST /push/unsubscribe", "POST /push/run", "POST /push/test",
    "POST /team/me/default-share", "POST /team/me/default-team", "POST /team/members/default-share", "POST /team/members/default-team", "POST /team/workspaces",
    "POST /notifications/email/test", "POST /integrations/:provider/:action", "POST /classify-pending", "POST /vectorize-pending", "POST /insights/accrue", "PUT /license"],
};
export const writes = [...ROUTE_NEEDS].filter(([route, needs]) => !route.startsWith("GET ") && needs !== "sync").map(([route]) => route);

export let w: ApprovalTeam, ann: Who, bo: Who, owner: Who;
/** Everything that signs this person in, and what a script key of theirs is. */
export const waysIn = async (id: string) => JSON.stringify((await w.env.DB.batch([
  `SELECT role, token_hash, email, email_confirmed, suspended, removed_at FROM users WHERE id = ?`,
  `SELECT * FROM user_identities WHERE user_id = ?`, `SELECT id, name FROM passkeys WHERE user_id = ?`,
  `SELECT id_hash, expires_at FROM sessions WHERE user_id = ?`, `SELECT token_hash, used_at FROM sign_in_invites WHERE user_id = ?`,
  `SELECT id, revoked_at FROM export_tokens WHERE created_by = ? AND scopes <> ''`,
].map((sql) => w.env.DB.prepare(sql).bind(id)))).map((r) => r.results));
export async function signsIn(who: Who) {
  await w.run(`UPDATE users SET email = ?2 || ?1, email_confirmed = ?2 || ?1, email_confirmed_at = 5 WHERE id = ?1`, who.id, TODAY);
  await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`, who.id);
  await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'localhost', 'k', 0, 'Laptop', 0)`, `pk-${who.id}`, who.id);
  await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, scopes, locker, expires_at) VALUES (?1, 'Key', ?1, '[]', ?2, 0, 'read', 'personal', 9999999999999)`, `key-${who.id}`, who.id);
  await w.run(INVITED, who.id, w.sam.id);
  await createSession(w.env, who.id, "oidc");
}
beforeEach(async () => {
  w = await makeApprovalTeam();
  (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }) };
  [ann, bo, owner] = [await w.person("Ann"), await w.person("Bo"), { id: w.admin.id, token: "stored-token" }];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ann.id);
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(owner.token))).toString("hex");
  await w.run(`UPDATE users SET token_hash = ? WHERE id = ?`, hash, owner.id);
});
afterEach(() => w.close());

export const post = (who: Who, route: string, body: object) => w.rest(who, "POST", route.split(" ")[1], { id: who.id, ...body });

const PARTS = 3;
/** A third of the routes. */
export const leavesItAlone = (part: number) => describe("a stored token and its own person's sign-in", () => {
  it.each(writes.filter((_, i) => i % PARTS === part))("%s leaves it alone", async (route) => {
    const [method, pattern] = route.split(" ");
    for (const who of [ann, bo, owner]) {
      await signsIn(who);
      const before = await waysIn(who.id), codes = new Set<string>();
      for (const id of [who.id, `pk-${who.id}`, `key-${who.id}`]) {
        const path = pattern.replace(":provider", "notion").replace(":action", "sync").replace(/:\w+|\*/g, id);
        for (const more of [{}, { suspended: true }, ...Object.values(HAS_IT).flat()]) {
          for (const headers of [{}, { "X-SB-Session": "1", Origin: ORIGIN }]) {
            const body = { id, userId: id, role: "member", name: "New name", as: "child", yes: true, on: true, confirm: true, code: "123456", ...more };
            const answer = await w.send(method, path, { Authorization: `Bearer ${who.token}`, ...headers } as Record<string, string>, body);
            if (answer.body?.code) codes.add(answer.body.code);
            expect(await waysIn(who.id), `${who === owner ? "owner" : who === ann ? "admin" : "member"} ${JSON.stringify(body)}`).toBe(before);
          }
        }
      }
      if (who === ann) expect(codes.has("own_sign_in")).toBe(route in HAS_IT);
      // To a member /leavers is an unknown path, and its settings are that to every stored token.
      const unknown = route === "POST /leavers/settings" || (who === bo && route.includes("/leavers"));
      if (/ \/(leavers|moves)\b/.test(route)) expect([...codes]).toEqual(unknown ? [] : ["sign_in_first"]);
    }
  });
});
