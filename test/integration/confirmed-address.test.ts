/** What ends the confirmation of an address, through the real Worker and a real SQLite. The rule is in src/email-codes/address.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeOverrides } from "../../src/config";
import { addressConfirmedSql } from "../../src/email-codes/address";
import worker from "../../src/index";
import { createSession } from "../../src/lib/session";
import { createMember, removeMember, rotateMemberToken, setMemberProfile, setMemberSuspended } from "../../src/lib/team-admin";
import { removePasskey } from "../../src/passkeys/store";
import { changeRole } from "../../src/people/role";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

let w: NotifyWorld;
let owner: string;
let pending: Promise<unknown>[];
let sent: { to: string[]; subject: string; text: string }[];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

beforeEach(async () => {
  [pending, sent] = [[], []];
  w = await makeNotifyWorld({ RESEND_API_KEY: "re_test" } as any);
  owner = w.roots.ownerUserId;
  vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => { sent.push(JSON.parse(init.body as string)); return Response.json({ id: "x" }); }));
  for (const p of [w.ada, w.dana]) await confirm(p.userId);
});
afterEach(async () => { await Promise.all(pending); vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.sqlite.close(); });

const confirm = (id: string) => w.run(`UPDATE users SET email_confirmed = lower(email), email_confirmed_at = 5 WHERE id = ?`, id);
const confirmed = async (id: string) => (await w.rows(`SELECT ${addressConfirmedSql("u")} AS ok FROM users u WHERE id = ?`, id))[0].ok === 1;
const address = async (id: string) => (await w.rows(`SELECT email FROM users WHERE id = ?`, id))[0].email;
const mailOn = () => writeOverrides(w.env, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" });
async function call(token: string, method: string, path: string, body?: unknown, signedIn: Record<string, string> = {}) {
  const res = await worker.fetch(new Request(`https://bl.test${path}`, {
    method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...signedIn, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), w.env, ctx);
  const text = await res.text();
  await Promise.all(pending);
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const bossSession = async () => {
  await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('boss', 'boss', ?, 'bl.test', 'k', 0, 'Laptop', 0) ON CONFLICT DO NOTHING`, owner);
  return { Cookie: (await createSession(w.env, owner, "passkey", "boss"))!.cookie.split(";")[0], "X-SB-Session": "1", Origin: "https://bl.test" };
};

describe("a change of address", () => {
  it("ends the confirmation, whoever makes it, and changing it back does not bring it back", async () => {
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('p', 'p', ?, 'bl.test', 'k', 0, 'Laptop', 0)`, w.dana.userId);
    const own = { Cookie: (await createSession(w.env, w.dana.userId, "passkey", "p"))!.cookie.split(";")[0], "X-SB-Session": "1", Origin: "https://bl.test" }, id = w.dana.userId;
    for (const [token, first, signedIn] of [[w.ada.token, "new@example.com", {}], ["", "own@example.com", own]] as [string, string, Record<string, string>][]) {
      await confirm(id);
      const before = await address(id);
      expect(await confirmed(id)).toBe(true);
      expect((await call(token, "POST", "/team/profile", { id, email: first }, signedIn)).status).toBe(200);
      expect(await confirmed(id)).toBe(false);
      expect((await call(token, "POST", "/team/profile", { id, email: before }, signedIn)).status).toBe(200);
      expect([await address(id), await confirmed(id)]).toEqual([before, false]);
    }
  });
  it("is not made by a new name, or by saving the same address again", async () => {
    expect((await call(w.dana.token, "POST", "/team/profile", { name: "Dana Two", email: "dana@example.com" })).status).toBe(200);
    expect((await call(w.dana.token, "POST", "/team/profile", { name: "Dana Three" })).status).toBe(200);
    expect(await confirmed(w.dana.userId)).toBe(true);
  });
  it("counts even when a statement forgets to end it", async () => {
    await w.run(`UPDATE users SET email = 'thief@example.com' WHERE id = ?`, w.dana.userId);
    expect(await confirmed(w.dana.userId)).toBe(false);
  });
  it("of an admin is only for the owner and that admin", async () => {
    const eve = await createMember(w.env, { name: "Eve", role: "admin" });
    expect((await call(eve.token, "POST", "/team/profile", { id: w.ada.userId, email: "eve2@example.com" })).status).toBe(403);
    await expect(setMemberProfile(w.env, w.ada.userId, { email: "eve2@example.com" }, eve.member.userId)).rejects.toMatchObject({ status: 403 });
    expect([await address(w.ada.userId), await confirmed(w.ada.userId)]).toEqual(["ada@example.com", true]);
    expect((await call("test-token", "POST", "/team/profile", { id: w.ada.userId, email: "ada2@example.com" })).status).toBe(200);
    expect(await confirmed(w.ada.userId)).toBe(false);
  });
});

describe("the old address", () => {
  it("is told, without a name, when email is set up", async () => {
    await mailOn();
    expect((await call(w.ada.token, "POST", "/team/profile", { id: w.dana.userId, email: "thief@example.com" })).status).toBe(200);
    expect(sent.map((m) => m.to)).toEqual([["dana@example.com"]]);
    expect(JSON.stringify(sent)).not.toMatch(/Dana|thief/);
    // Back and forth does not fill a mailbox.
    for (const email of ["dana@example.com", "thief@example.com"]) await call(w.ada.token, "POST", "/team/profile", { id: w.dana.userId, email });
    expect(sent.filter((m) => m.to[0] === "dana@example.com")).toHaveLength(1);
  });
  it("the first one is always told, and one account sends at most five such mails an hour", async () => {
    await mailOn();
    for (let i = 0; i < 9; i++) expect((await call(w.ada.token, "POST", "/team/profile", { id: w.dana.userId, email: `new${i}@example.com` })).status).toBe(200);
    expect(sent.map((m) => m.to[0])).toEqual(["dana@example.com", "new0@example.com", "new1@example.com", "new2@example.com", "new3@example.com"]);
    await call("test-token", "POST", "/team/profile", { id: w.ada.userId, email: "ada2@example.com" });
    expect(sent.at(-1)?.to).toEqual(["ada@example.com"]);
  });
  it("is not told of a new name, or when there was none", async () => {
    await mailOn();
    await call(w.dana.token, "POST", "/team/profile", { name: "Someone", email: "dana@example.com" });
    await call("test-token", "POST", "/team/profile", { id: owner, email: "owner@example.com" });
    expect(sent).toEqual([]);
  });
  it("never holds up the change", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await call(w.ada.token, "POST", "/team/profile", { id: w.dana.userId, email: "a@example.com" })).status).toBe(200); // email is off
    expect(sent).toEqual([]);
    await mailOn();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect((await call(w.ada.token, "POST", "/team/profile", { id: w.dana.userId, email: "b@example.com" })).status).toBe(200);
    expect(await address(w.dana.userId)).toBe("b@example.com");
  });
});

describe("the account sync", () => {
  it("can end a confirmation and never makes one, and the old address is told", async () => {
    await mailOn();
    const sync = (await call("test-token", "POST", "/settings/scim")).body.token;
    const user = (email: string) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "dana", externalId: "d", displayName: "Dana", emails: [{ value: email, primary: true }], active: true });
    const { status, body } = await call(sync, "PUT", `/scim/v2/Users/${w.dana.userId}`, user("dana@example.com"));
    expect(status).toBe(200);
    expect(await confirmed(w.dana.userId)).toBe(true); // the same address
    expect((await call(sync, "PUT", `/scim/v2/Users/${body.id}`, user("dana.new@example.com"))).status).toBe(200);
    expect([await address(body.id), await confirmed(body.id)]).toEqual(["dana.new@example.com", false]);
    expect(sent.map((m) => m.to)).toEqual([["dana@example.com"]]);
    expect((await call(sync, "PUT", `/scim/v2/Users/${body.id}`, user("dana@example.com"))).status).toBe(200);
    expect(await confirmed(body.id)).toBe(false);
  });
});

describe("a confirmation ends with every other way in", () => {
  it("when a token is reset, someone is suspended or removed, and a refused change ends nothing", async () => {
    await rotateMemberToken(w.env, w.dana.userId, owner);
    expect(await confirmed(w.dana.userId)).toBe(false);
    await confirm(w.dana.userId);
    await setMemberSuspended(w.env, owner, w.dana.userId, true);
    await setMemberSuspended(w.env, owner, w.dana.userId, false);
    expect(await confirmed(w.dana.userId)).toBe(false);
    await confirm(w.dana.userId);
    await removeMember(w.env, owner, w.dana.userId);
    expect((await w.rows(`SELECT email_confirmed AS c FROM users WHERE id = ?`, w.dana.userId))[0].c).toBe("");
    const eve = await createMember(w.env, { name: "Eve", role: "admin" });
    await expect(rotateMemberToken(w.env, w.ada.userId, eve.member.userId)).rejects.toMatchObject({ status: 403 });
    expect(await confirmed(w.ada.userId)).toBe(true);
  });
  it("when somebody is unlinked", async () => {
    Object.assign(w.env, OIDC_ENV);
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 's', ?, 1)`, OIDC_ENV.OIDC_ISSUER, w.dana.userId);
    expect(await createSession(w.env, w.dana.userId, "oidc")).not.toBeNull();
    expect((await call("test-token", "POST", "/team/members/unlink", { id: w.dana.userId })).status).toBe(200);
    expect(await confirmed(w.dana.userId)).toBe(false);
  });
});

/** The statements are those of 0.4.0, which has no such column. */
describe("while an older version runs on the database", () => {
  const link = () => w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('i', 's', ?, 1)`, w.dana.userId);
  const passkeys = async (...ids: string[]) => { for (const id of ids) await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'bl.test', 'k', 0, 'Laptop', 0)`, id, w.dana.userId); };
  const session = (method: string) => w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?1, ?2, ?1, 1, 9e12)`, method, w.dana.userId);
  const set = (what: string) => w.run(`UPDATE users SET ${what} WHERE id = ?`, w.dana.userId);
  it.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
    ["a suspension", () => set("suspended = 1"), () => set("suspended = 0")],
    ["a removal", () => set("removed_at = 5"), () => set("removed_at = NULL")],
    ["another address", () => set("email = 'thief@example.com'"), () => set("email = 'dana@example.com'")],
    ["a token reset", () => set("token_hash = 'x'"), async () => {}],
    ["an unlink of a link", () => link().then(() => w.run(`DELETE FROM user_identities WHERE user_id = ?`, w.dana.userId)), link],
    ["an unlink of passkeys", () => passkeys("a", "b").then(() => w.run(`DELETE FROM passkeys WHERE user_id = ?`, w.dana.userId)), () => passkeys("c")],
    ["an unlink of nothing but a session made with a code", () => session("email").then(() => w.run(`UPDATE sessions SET expires_at = 0 WHERE user_id = ?`, w.dana.userId)), async () => {}],
  ])("%s ends it, also when it is taken back", async (_, change, back) => {
    expect(await confirmed(w.dana.userId)).toBe(true);
    await change();
    await back();
    expect([await address(w.dana.userId), await confirmed(w.dana.userId)]).toEqual(["dana@example.com", false]);
    expect(await confirmed(w.ada.userId), "only theirs").toBe(true);
  });
  it("nothing else does", async () => {
    await set("name = 'D', role = 'admin', token_hash = 'x', email = email, suspended = suspended, removed_at = removed_at, default_team = ''");
    await passkeys("a", "b");
    await w.run(`DELETE FROM passkeys WHERE id = 'a'`);
    for (const method of ["email", "passkey"]) await session(method);
    await w.run(`UPDATE sessions SET expires_at = 5 WHERE id_hash = 'email'`);
    await w.run(`UPDATE sessions SET expires_at = 0 WHERE id_hash = 'passkey'`);
    await w.run(`DELETE FROM sessions`);
    expect(await confirmed(w.dana.userId)).toBe(true);
  });
  it("nor does what somebody does here with their own passkeys, link and role", async () => {
    const id = w.dana.userId, ask = new Request("https://bl.test/");
    await mailOn();
    expect((await call("", "PUT", "/sign-in/codes", { on: true, admins: false }, await bossSession())).status).toBe(200); // so that the last passkey may go
    await passkeys("a", "b");
    for (const key of ["a", "b"]) {
      expect(await removePasskey(ask, w.env, id, key)).toMatchObject({ name: "Laptop" });
      expect(await confirmed(id), key).toBe(true);
    }
    expect(await w.rows(`SELECT id FROM passkeys WHERE id IN ('a', 'b')`)).toEqual([]);
    await link();
    const before = (await w.rows(`SELECT token_hash AS t FROM users WHERE id = ?`, id))[0].t;
    await w.run(`UPDATE users SET created_at = created_at - 1000 WHERE id = ?`, owner); // or both may be of the same millisecond
    await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('boss', ?, 'passkey', 1, 9e12)`, owner);
    for (const role of ["admin", "member"] as const) expect(await changeRole(w.env, owner, "boss", id, role)).toMatchObject({ changed: true });
    expect((await w.rows(`SELECT token_hash AS t FROM users WHERE id = ?`, id))[0].t).not.toBe(before);
    expect(await confirmed(id)).toBe(true);
  });
  it("nor does switching codes off, for somebody who confirmed again after a reset", async () => {
    await mailOn();
    await session("email");
    await rotateMemberToken(w.env, w.dana.userId, owner);
    await confirm(w.dana.userId);
    await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('live', ?, 'email', 1, 9e12)`, w.ada.userId);
    for (const on of [true, false]) expect((await call("", "PUT", "/sign-in/codes", { on, admins: on }, await bossSession())).status).toBe(200);
    expect((await w.rows(`SELECT expires_at AS e FROM sessions WHERE id_hash = 'live'`))[0].e).toBeLessThan(9e12);
    expect([await confirmed(w.dana.userId), await confirmed(w.ada.userId)]).toEqual([true, true]);
  });
});

describe("one mailbox, two accounts", () => {
  it("cannot be made any more by typing another case", async () => {
    await expect(createMember(w.env, { name: "Twin", email: "DANA@example.com" })).rejects.toMatchObject({ code: "email_taken" });
    await expect(setMemberProfile(w.env, w.ada.userId, { email: "Dana@Example.com" }, owner)).rejects.toMatchObject({ code: "email_taken" });
    await setMemberProfile(w.env, w.dana.userId, { email: "Dana@Example.com" }, owner); // one's own is fine
  });
  /** Somebody else gets the address, in other letters, after everything was looked at and right before the write. */
  async function takenJustBefore(email: string, write: () => Promise<unknown>) {
    const rival = (await createMember(w.env, { name: "Rival" })).member.userId;
    const [prepare, batch] = [w.env.DB.prepare.bind(w.env.DB), w.env.DB.batch.bind(w.env.DB)];
    let near = false, done = false;
    const spies = [vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => {
      near ||= /INSERT INTO users|UPDATE users[^]*\bemail = /.test(sql);
      return prepare(sql);
    }), vi.spyOn(w.env.DB, "batch").mockImplementation((async (statements: D1PreparedStatement[]) => {
      if (near && !done) {
        done = true;
        await prepare(`UPDATE users SET email = ? WHERE id = ?`).bind(email.toUpperCase(), rival).run();
      }
      return batch(statements);
    }) as typeof batch)];
    const result = await write();
    for (const spy of spies) spy.mockRestore();
    expect(done).toBe(true);
    expect(await w.rows(`SELECT id FROM users WHERE lower(email) = lower(?)`, email)).toEqual([{ id: rival }]);
    return result;
  }
  const people = () => w.rows(`SELECT id, name, email FROM users WHERE name <> 'Rival' ORDER BY id`);
  it("nor by two creates or changes at the same time, and nothing of the second one stays", async () => {
    const before = await people(), rows = async (table: string) => (await w.rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
    const lockers = await rows("workspaces");
    const refused = (write: () => Promise<unknown>) => () => expect(write()).rejects.toMatchObject({ status: 409, code: "email_taken" });
    await takenJustBefore("both@example.com", refused(() => createMember(w.env, { name: "Second", email: "both@example.com" })));
    expect([await people(), await rows("workspaces")]).toEqual([before, lockers + 1]); // the rival's My Locker
    await takenJustBefore("two@example.com", refused(() => setMemberProfile(w.env, w.dana.userId, { name: "Else", email: "two@example.com" }, owner)));
    expect(await people()).toEqual(before);
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'member_profile_updated'`)).toEqual([]);
    expect(await confirmed(w.dana.userId)).toBe(true);
  });
  it("nor by the account sync, for somebody new, somebody it changes, and a new person with an old name", async () => {
    const sync = (await call("test-token", "POST", "/settings/scim")).body.token;
    const user = (userName: string, email: string, externalId = userName) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName, externalId, displayName: userName, emails: [{ value: email, primary: true }], active: true });
    const put = (id: string, body: unknown) => call(sync, "PUT", `/scim/v2/Users/${id}`, body), post = (body: unknown) => call(sync, "POST", "/scim/v2/Users", body);
    const eli = (await post(user("eli", "eli@example.com"))).body.id, old = (await post(user("fay", "fay@example.com", "f1"))).body.id;
    expect((await call(sync, "DELETE", `/scim/v2/Users/${old}`)).status).toBe(204);
    const before = [await people(), await w.rows(`SELECT * FROM scim_users ORDER BY user_id`)];
    for (const [email, write] of [
      ["gus@example.com", () => post(user("gus", "gus@example.com"))],
      ["eli.new@example.com", () => put(eli, user("eli", "eli.new@example.com"))],
      ["fay.new@example.com", () => post(user("fay", "fay.new@example.com", "f2"))],
    ] as [string, () => Promise<{ status: number }>][]) {
      expect([email, ((await takenJustBefore(email, write)) as { status: number }).status]).toEqual([email, 409]);
      expect([await people(), await w.rows(`SELECT * FROM scim_users ORDER BY user_id`)]).toEqual(before);
    }
  });
  it("from before does not stop a new name, by hand or by the account sync", async () => {
    const sync = (await call("test-token", "POST", "/settings/scim")).body.token;
    const eli = (displayName: string) => ({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "eli", externalId: "e", displayName, emails: [{ value: "eli@example.com", primary: true }], active: true });
    const { id } = (await call(sync, "POST", "/scim/v2/Users", eli("Eli"))).body;
    await w.run(`UPDATE users SET email = 'DANA@example.com' WHERE id = ?`, id);
    expect((await call(sync, "PUT", `/scim/v2/Users/${id}`, eli("Eli Two"))).status).toBe(200);
    expect(await w.rows(`SELECT name, email FROM users WHERE id = ?`, id)).toEqual([{ name: "Eli Two", email: "DANA@example.com" }]);
    await setMemberProfile(w.env, id, { name: "Eli Three" }, owner);
    expect((await w.rows(`SELECT name FROM users WHERE id = ?`, id))[0].name).toBe("Eli Three");
  });
  it("from before gives neither of them a way in, and a removed twin does not count", async () => {
    const { member } = await createMember(w.env, { name: "Twin" });
    await w.run(`UPDATE users SET email = 'DANA@example.com' WHERE id = ?`, member.userId);
    await confirm(member.userId);
    expect([await confirmed(w.dana.userId), await confirmed(member.userId)]).toEqual([false, false]);
    await removeMember(w.env, owner, member.userId);
    expect(await confirmed(w.dana.userId)).toBe(true);
  });
});
