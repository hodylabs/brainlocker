/** An unused invite was for whoever has the address on the account. Once that is another one, the invite opens nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import worker from "../../src/index";
import { hashToken } from "../../src/lib/identity";
import { setMemberProfile } from "../../src/lib/team-admin";
import { linkSignIn, PASSKEY_INVITE } from "../../src/oidc/flow";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { Authenticator } from "../helpers/fake-authenticator";

let w: ApprovalTeam;
/** `ann` never signed in, `bo` is an admin. */
let ann: Person, bo: Person;

async function start(options?: Parameters<typeof makeApprovalTeam>[0]) {
  w = await makeApprovalTeam(options);
  await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
  [ann, bo] = [await w.person("Ann"), await w.person("Bo")];
  await w.run(`UPDATE users SET email = 'ann@x.test' WHERE id = ?`, ann.id);
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, bo.id);
}
beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await start();
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

const invite = async (secret: string, who: { id: string }, by: { id: string } = bo) => w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, 9999999999999)`, await hashToken(secret), who.id, by.id);
const left = async () => (await w.rows(`SELECT user_id AS who FROM sign_in_invites ORDER BY 1`)).map((r) => r.who).sort();
const profile = (body: Record<string, unknown>, by: { id: string } = bo) => w.signedIn(by, "POST", "/team/profile", body);
const opens = async (secret: string) => linkSignIn(w.env, { purpose: { for: "invite", inviteHash: await hashToken(secret) }, issuer: "https://id.example.test", subject: "somebody", label: "x" } as any);

describe("another address", () => {
  it("ends every unused invite for them, whoever made it, and no other, and the answer says that they need a new one", async () => {
    await invite("one", ann); await invite("two", ann, w.admin); await invite("sams", w.sam);
    await invite("made by ann", w.eli, ann);
    await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at, used_at) VALUES ('used', ?, ?, 9999999999999, 5)`, ann.id, bo.id);
    expect(await profile({ id: ann.id, email: "ann.new@x.test" })).toMatchObject({ status: 200, body: { ok: true, id: ann.id, invites_ended: 2, needs_invite: true } });
    expect(await left()).toEqual([ann.id, w.sam.id, w.eli.id].sort()); // of theirs only the used one, which is a record
    expect(await opens("one")).toBeFalsy();
    expect(await w.rows(`SELECT 1 FROM user_identities WHERE user_id = ?`, ann.id)).toEqual([]);
  });

  it("also when it is the first one; and nobody's is taken away", async () => {
    await invite("one", ann);
    expect(await profile({ id: ann.id, email: "" })).toMatchObject({ status: 400, body: { code: "email_required" } });
    expect(await left()).toEqual([ann.id]);
    await w.run(`UPDATE users SET email = NULL WHERE id = ?`, ann.id);
    expect((await profile({ id: ann.id, name: "Anna", email: "ann@x.test" })).body).toMatchObject({ invites_ended: 1 });
    expect(await left()).toEqual([]);
  });

  it("stops a passkey that was begun with the invite before", async () => {
    await w.close(); await start({ oidc: false });
    const secret = `${PASSKEY_INVITE}secret`;
    await invite(secret, ann);
    const headers = { "X-SB-Session": "1", Origin: "http://localhost", "Content-Type": "application/json" };
    const post = (path: string, body: unknown) => worker.fetch(new Request(`http://localhost${path}`, { method: "POST", headers, body: JSON.stringify(body) }), w.env, w.ctx);
    const begun = await post("/sign-in/passkey/new", { invite: secret });
    expect(begun.status).toBe(200);
    const made = new Authenticator("http://localhost").create((await begun.json() as any).options);
    await setMemberProfile(w.env, ann.id, { email: "ann.new@x.test" }, bo.id);
    const saved = await post("/sign-in/passkey/save", { invite: secret, response: made });
    expect(saved.status).toBeGreaterThanOrEqual(400);
    expect(saved.headers.getSetCookie().filter((c) => /session/i.test(c) && !/Max-Age=0/i.test(c))).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, ann.id)).toEqual([]);
  });
});

describe("no other address", () => {
  it.each([
    ["the same one", { email: "ann@x.test" }], ["the same one with a name", { name: "Anna", email: " ann@x.test " }],
    ["the same one in other letters", { email: "Ann@X.test" }], ["only a name", { name: "Anna" }],
  ])("%s ends nothing", async (_, change) => {
    await invite("one", ann);
    expect(await profile({ id: ann.id, ...change })).toMatchObject({ status: 200, body: { invites_ended: 0, needs_invite: false } });
    expect(await left()).toEqual([ann.id]);
  });

  it("a change that is refused ends nothing", async () => {
    await invite("one", ann); await invite("bos", bo, w.admin);
    await w.run(`UPDATE users SET email = 'taken@x.test' WHERE id = ?`, w.sam.id);
    expect((await profile({ id: ann.id, email: "Taken@x.test" })).status).toBe(409);
    expect((await profile({ id: ann.id, email: "else@x.test" }, w.sam)).status).toBe(403);
    // Past the questions of the route: the batch itself.
    await expect(setMemberProfile(w.env, ann.id, { email: "else@x.test" }, w.sam.id)).rejects.toMatchObject({ code: "admin_only" });
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, w.eli.id);
    await expect(setMemberProfile(w.env, bo.id, { email: "else@x.test" }, w.eli.id)).rejects.toMatchObject({ code: "admin_protected" });
    expect(await left()).toEqual([ann.id, bo.id].sort());
  });
});
