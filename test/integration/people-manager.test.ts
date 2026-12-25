/** What a People manager may do with people: plain members only, and nothing that would let them into somebody's account. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { writeOverrides } from "../../src/config";
import { hashToken, resolveIdentityFromToken } from "../../src/lib/identity";
import { createSession } from "../../src/lib/session";
import { createMember } from "../../src/lib/team-admin";
import { linkSignIn } from "../../src/oidc/flow";
import { addPerson, inviteByEmail, setSuspended, type Manager } from "../../src/people/manager";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam;
/** `mo` is the People manager, `ann` a member with an address who never signed in, `bo` an admin. */
let mo: Person, ann: Person, bo: Person;
let mails: { to: unknown; text: string; html: string }[];
let mailWorks: boolean;

const person = async (name: string, email = `${name.toLowerCase()}@x.test`): Promise<Person> => {
  const made = await createMember(w.env, { name, email });
  return { id: made.member.userId, token: made.token, personal: made.member.personalWorkspaceId, name };
};
beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  [mails, mailWorks] = [[], true];
  resetSettingsKeyCache();
  w = await makeApprovalTeam();
  Object.assign(w.env, { RESEND_API_KEY: "re_test" });
  vi.stubGlobal("fetch", vi.fn(async (_: string, init: RequestInit) => {
    mails.push(JSON.parse(String(init.body)));
    return mailWorks ? Response.json({ id: "x" }) : Response.json({ name: "invalid_api_key" }, { status: 401 });
  }));
  await writeOverrides(w.env, { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" });
  await w.run(`UPDATE users SET created_at = created_at - 100000 WHERE id = ?`, w.admin.id);
  [mo, ann, bo] = [await person("Mo"), await person("Ann"), await person("Bo")];
  await force(mo, "people"); await force(bo, "admin");
  await w.signedIn(mo, "GET", "/team/me"); // links them, as whoever asks is from here on
  await w.signedIn(bo, "GET", "/team/me");
});
afterEach(async () => { vi.unstubAllGlobals(); vi.restoreAllMocks(); await w.close(); });

const force = (who: { id: string }, role: string) => w.run(`UPDATE users SET role = ? WHERE id = ?`, role, who.id);
const ask = (path: string, body: unknown, by: { id: string } = mo) => w.signedIn(by, "POST", `/team/members${path}`, body);
const addressOf = async (who: { id: string }) => (await w.row(`SELECT email FROM users WHERE id = ?`, who.id)).email ?? "";
const invite = async (who: { id: string }, by: { id: string } = mo) => ask("/invite", { id: who.id, email: await addressOf(who) }, by);
const passkey = (who: { id: string }) => w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES (?1, ?1, ?2, 'localhost', 'k', 0, 'Laptop', 0)`, `pk-${who.id}`, who.id);
const openInvite = async (secret: string, who: { id: string }, by: { id: string }) => w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES (?, ?, ?, 9999999999999)`, await hashToken(secret), who.id, by.id);
const bySync = (who: { id: string }, suspendedBySync = 1, deletedAt: number | null = null) => w.run(`INSERT INTO scim_users (user_id, user_name, suspended_by_sync, deleted_at, synced_at) VALUES (?1, ?1, ?2, ?3, 0)`, who.id, suspendedBySync, deletedAt);
const child = (who: { id: string }) => w.run(`INSERT INTO family_members (user_id, kind, marked_by, marked_at) VALUES (?, 'child', ?, 1)`, who.id, w.admin.id);
const suspend = (who: { id: string }) => w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, who.id);
const suspended = async (who: { id: string }) => (await w.row(`SELECT suspended FROM users WHERE id = ?`, who.id)).suspended;
const session = async (who: { id: string } = mo, method = "oidc"): Promise<Manager> => {
  const id = `s-${crypto.randomUUID()}`;
  await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, ?, 0, 9999999999999)`, id, who.id, method);
  return { id: who.id, session: id };
};
/** Every row that could change. The sessions of whoever asks come and go, and any request may write down the day a license is needed from. */
const kept = async () => JSON.stringify(await Promise.all(["users", "workspaces", "memberships", "export_tokens", "family_members", "sign_in_invites", "admin_events", "passkeys", "user_identities", "scim_users", "push_subscriptions", "sign_in_state"]
  .map((t) => w.rows(`SELECT * FROM ${t}${t === "sign_in_state" ? " WHERE name <> 'LICENSE_NEEDED_FROM'" : ""} ORDER BY 1, 2`))));
/** `change` happens after the question and before the write. */
const meanwhile = (change: () => Promise<unknown>) => ({ ...w.env, DB: new Proxy(w.env.DB, { get: (db: any, key) =>
  key === "batch" ? async (all: D1PreparedStatement[]) => { await change(); return db.batch(all); } : typeof db[key] === "function" ? db[key].bind(db) : db[key] }) });
const sendTo = async () => async () => { mails.push({ to: "direct", text: "", html: "" }); return true; };
const inviteNow = (env: any, by: Manager, who: { id: string }, address = "ann@x.test") => inviteByEmail(env, by, who.id, address, false, sendTo);

/** Everybody a People manager does not reach, and how they become one. */
const OTHERS: Record<string, { become: (who: Person) => Promise<unknown>; code: string; status?: number }> = {
  "an admin": { become: (p) => force(p, "admin"), code: "not_plain_member" },
  "an auditor": { become: (p) => force(p, "auditor"), code: "not_plain_member" },
  "another people manager": { become: (p) => force(p, "people"), code: "not_plain_member" },
  "somebody with a role this version does not know": { become: (p) => force(p, "chief"), code: "not_plain_member" },
  "a child": { become: child, code: "not_plain_member" },
  "somebody removed": { become: (p) => w.run(`UPDATE users SET removed_at = 5, suspended = 1 WHERE id = ?`, p.id), code: "person_gone", status: 404 },
  "somebody the directory suspended": { become: async (p) => { await suspend(p); await bySync(p); }, code: "from_directory" },
  "somebody the directory deleted": { become: async (p) => { await suspend(p); await bySync(p, 0, 7); }, code: "from_directory" },
};

describe("whom they reach", () => {
  it.each(Object.entries(OTHERS))("not %s: no suspend, restore or invite, and nothing changes", async (_, { become, code, status = 403 }) => {
    await openInvite("open", ann, bo);
    await become(ann);
    for (const off of [0, 1]) {
      if (code !== "from_directory") await w.run(`UPDATE users SET suspended = ? WHERE id = ?`, off, ann.id);
      const before = await kept();
      for (const asked of [() => ask("/suspend", { id: ann.id, suspended: true }), () => ask("/suspend", { id: ann.id, suspended: false }), () => invite(ann)]) {
        expect(await asked()).toMatchObject({ status, body: { ok: false, code } });
        expect(await kept()).toBe(before);
      }
    }
    expect(mails).toEqual([]);
  });

  it("not the owner, and not themselves", async () => {
    await w.signedIn(w.admin, "GET", "/team/me");
    const before = await kept();
    for (const who of [w.admin, mo]) for (const asked of [() => ask("/suspend", { id: who.id }), () => ask("/suspend", { id: who.id, suspended: false }), () => invite(who)]) {
      expect(await asked()).toMatchObject({ status: 403, body: { code: "not_plain_member" } });
    }
    expect(await kept()).toBe(before);
  });

  it.each(Object.entries(OTHERS))("not %s who becomes one between the question and the write", async (_, { become }) => {
    const by = await session();
    await passkey(w.sam); await openInvite("open", w.sam, bo); await openInvite("other", ann, bo);
    for (const [who, run] of [
      [w.sam, (env: any) => setSuspended(env, by, w.sam.id, true)],
      [w.eli, (env: any) => setSuspended(env, by, w.eli.id, false)],
      [ann, (env: any) => inviteNow(env, by, ann)],
    ] as const) {
      if (who === w.eli) await suspend(w.eli);
      let after = "";
      await expect(run(meanwhile(async () => { await become(who as Person); after = await kept(); }))).rejects.toMatchObject({ status: expect.any(Number) });
      expect(after).not.toBe("");
      expect(await kept()).toBe(after);
    }
    expect(mails).toEqual([]);
  });

  it.each([
    ["the role ended", () => force(mo, "member")],
    ["they were suspended", () => suspend(mo)],
    ["they signed out", () => w.run(`DELETE FROM sessions WHERE user_id = ?`, mo.id)],
    ["the session ended", () => w.run(`UPDATE sessions SET expires_at = 0 WHERE user_id = ?`, mo.id)],
  ])("nobody once %s, also between the question and the write", async (_, end) => {
    const by = await session();
    await suspend(w.eli);
    for (const run of [
      (env: any) => setSuspended(env, by, w.sam.id, true), (env: any) => setSuspended(env, by, w.eli.id, false), (env: any) => inviteNow(env, by, ann),
      (env: any) => addPerson(env, by, { name: "New", email: "new@x.test" }),
    ]) {
      let after = "";
      await expect(run(meanwhile(async () => { await end(); after = await kept(); }))).rejects.toMatchObject({ status: 403, code: "role_ended" });
      expect(await kept()).toBe(after);
      await force(mo, "people"); await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, mo.id);
      await w.run(`INSERT OR REPLACE INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES (?, ?, 'oidc', 0, 9999999999999)`, by.session, mo.id);
    }
    expect(mails).toEqual([]);
  });

  it("nobody from a session that does not count for a role, somebody else's, or none", async () => {
    const before = await kept();
    for (const by of [await session(mo, "google"), await session(mo, "email"), { ...(await session(bo)), id: mo.id }, await session(bo), { id: mo.id, session: "" }]) {
      for (const run of [() => setSuspended(w.env, by, ann.id, true), () => inviteNow(w.env, by, ann), () => addPerson(w.env, by, { name: "New", email: "new@x.test" })]) {
        await expect(run()).rejects.toMatchObject({ status: 403, code: "role_ended" });
      }
    }
    for (const body of [{ id: ann.id }, { id: ann.id, name: "New" }]) for (const path of ["", "/suspend", "/invite"]) expect((await w.rest(mo, "POST", `/team/members${path}`, body)).status).toBe(403);
    expect(JSON.parse(await kept())[0].map((u: any) => ({ ...u, last_used_at: 0 }))).toEqual(JSON.parse(before)[0].map((u: any) => ({ ...u, last_used_at: 0 })));
    expect(mails).toEqual([]);
  });

  it("does nothing else with people, and nothing with how everybody signs in", async () => {
    await passkey(ann);
    const before = await kept();
    for (const [path, body] of [["/team/members/remove", {}], ["/team/members/token", {}], ["/team/members/unlink", {}], ["/team/members/default-share", { default: "company" }], ["/team/members/role", { role: "people" }], ["/team/profile", { email: "mine@x.test" }], ["/team/workspaces/members", { team: w.team }]] as const) {
      expect([403, 404], path).toContain((await w.signedIn(mo, "POST", path, { id: ann.id, ...body })).status);
    }
    for (const key of ["REQUIRE_SSO", "MAX_SIGN_IN_AGE_DAYS", "APPROVALS_WITHOUT_SSO"]) {
      expect((await w.signedIn(mo, "PATCH", "/config", { [key]: "1" })).status).toBe(403);
      expect((await w.signedIn(mo, "DELETE", `/config/${key}`)).status).toBe(403);
    }
    expect(await kept()).toBe(before);
  });
});

describe("adding somebody", () => {
  it("makes a plain member in no shared locker, and answers without a token", async () => {
    const { status, body } = await ask("", { name: "New", email: "New@x.test" });
    expect([status, body]).toEqual([201, { ok: true, member: { userId: expect.any(String), name: "New", email: "New@x.test" } }]);
    const id = body.member.userId;
    const row = await w.row(`SELECT role, suspended, added_by, never_signed_in, token_hash FROM users WHERE id = ?`, id);
    expect(row).toMatchObject({ role: "member", suspended: 0, added_by: mo.id, never_signed_in: 1 });
    expect(await w.rows(`SELECT w.kind FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?`, id)).toEqual([{ kind: "personal" }]);
    expect(await w.rows(`SELECT event, actor_id AS by, workspace_id AS team, payload FROM admin_events WHERE target_user_id = ?`, id))
      .toEqual([{ event: "member_created", by: mo.id, team: "", payload: `{"role":"member","hasEmail":true}` }]);
    expect(await w.rows(`SELECT 1 FROM sign_in_invites`)).toEqual([]);
    expect(mails).toEqual([]);
  });

  it("refuses one that names a locker, a child or a role, and an address that is taken", async () => {
    const before = await kept();
    for (const more of [{ team: w.team }, { team: "" }, { child: true }, { child: false }, { role: "admin" }, { role: "people" }, { role: "member" }]) {
      expect(await ask("", { name: "New", ...more })).toMatchObject({ status: 400, body: { code: "plain_member_only" } });
    }
    expect(await ask("", { name: "New", email: "ANN@x.test" })).toMatchObject({ status: 409, body: { code: "email_taken" } });
    expect((await ask("", { name: "" })).status).toBe(400);
    expect(await kept()).toBe(before);
  });

  it("gives an account that works alone, and says to an admin who added it, also once a locker let it in", async () => {
    const id = (await ask("", { name: "New", email: "new@x.test" })).body.member.userId;
    const added = { id };
    for (const path of ["/team/me", "/lockers", "/team/roster", "/team/workspaces", "/list", "/brief"]) expect((await w.signedIn(added, "GET", path)).status, path).toBe(200);
    expect((await w.signedIn(added, "POST", "/capture", { content: "The first note of the new person" })).status).toBe(200);
    expect((await w.rows(`SELECT workspace_id AS at FROM entries WHERE actor_id = ?`, id)).length).toBe(1);
    const seen = async (by: { id: string }) => (await w.signedIn(by, "GET", "/team/members")).body.members.find((m: any) => m.userId === id);
    expect(await seen(bo)).toMatchObject({ addedBy: "Mo", teamIds: [] });
    expect((await w.signedIn(bo, "GET", "/team/members")).body.members.find((m: any) => m.userId === ann.id)).not.toHaveProperty("addedBy");
    expect((await w.signedIn(bo, "POST", "/team/workspaces/members", { team: w.team, id })).status).toBe(200);
    expect(await seen(bo)).toMatchObject({ addedBy: "Mo", teamIds: [w.team] });
    // For admins only: neither role is told.
    expect(await seen(mo)).not.toHaveProperty("addedBy");
    await force(w.eli, "auditor");
    expect(await seen(w.eli)).toBeDefined();
    expect(await seen(w.eli)).not.toHaveProperty("addedBy");
  });
});

describe("inviting", () => {
  it("goes by email to the address on the account, and the answer has no link", async () => {
    await openInvite("older", ann, bo);
    expect((await w.signedIn(mo, "GET", "/team/members")).body.members.find((m: any) => m.userId === ann.id).may).toEqual(["suspend", "invite"]);
    const answer = await invite(ann);
    expect(answer).toEqual({ status: 201, body: { ok: true, id: ann.id, emailed: true } });
    expect(mails).toHaveLength(1);
    expect(JSON.stringify(mails[0].to)).toContain("ann@x.test");
    const secret = /invite=([\w-]+)/.exec(mails[0].text)![1];
    // The one before is over, and this one opens the account of the person it is for.
    expect(await w.rows(`SELECT token_hash AS hash, user_id AS id, created_by AS by FROM sign_in_invites`)).toEqual([{ hash: await hashToken(secret), id: ann.id, by: mo.id }]);
    expect(await linkSignIn(w.env, { purpose: { for: "invite", inviteHash: await hashToken(secret) }, issuer: "https://id.example.test", subject: "ann", label: "" } as any)).toMatchObject({ userId: ann.id });
    expect((await w.rows(`SELECT event FROM admin_events WHERE target_user_id = ? AND actor_id = ?`, ann.id, mo.id))).toEqual([{ event: "sign_in_invited" }]);
  });

  /** Each way somebody signs in for the first time. */
  const FIRST: Record<string, (p: Person) => Promise<unknown>> = {
    "a passkey": passkey,
    "a link": (p) => w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 's', ?, 0)`, p.id),
    "a token": (p) => w.rest(p, "GET", "/team/me"),
    "a confirmed address": (p) => w.run(`UPDATE users SET email_confirmed = lower(email), email_confirmed_at = 5 WHERE id = ?`, p.id),
  };
  it.each(Object.entries(FIRST))("not somebody who had %s, also after they were suspended and let back in", async (_, signIn) => {
    await signIn(ann);
    for (const again of [false, true]) {
      if (again) {
        expect((await ask("/suspend", { id: ann.id })).status).toBe(200);
        expect((await ask("/suspend", { id: ann.id, suspended: false })).status).toBe(200);
        await w.run(`DELETE FROM user_identities WHERE user_id = ?`, ann.id);
        expect(await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, ann.id)).toEqual([]);
      }
      const before = await kept();
      expect(await invite(ann)).toMatchObject({ status: 409, body: { code: "signed_in_before" } });
      expect(await kept()).toBe(before);
    }
    expect(mails).toEqual([]);
    expect((await w.signedIn(mo, "GET", "/team/members")).body.members.find((m: any) => m.userId === ann.id).may).toEqual(["suspend"]);
  });
  it.each(Object.entries(FIRST))("not somebody who gets %s between the question and the write", async (_, signIn) => {
    await expect(inviteNow(meanwhile(() => signIn(ann)), await session(), ann)).rejects.toMatchObject({ code: "signed_in_before" });
    expect([mails, await w.rows(`SELECT 1 FROM sign_in_invites`)]).toEqual([[], []]);
  });

  it("not somebody with a passkey, whatever the mark says", async () => {
    await passkey(ann);
    await w.run(`UPDATE users SET never_signed_in = 1 WHERE id = ?`, ann.id);
    expect(await invite(ann)).toMatchObject({ status: 409, body: { code: "signed_in_before" } });
  });

  it("not somebody who is suspended", async () => {
    await suspend(ann);
    expect(await invite(ann)).toMatchObject({ status: 409, body: { code: "person_suspended" } });
    expect([mails, await w.rows(`SELECT 1 FROM sign_in_invites`)]).toEqual([[], []]);
    await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, ann.id);
    await expect(inviteNow(meanwhile(() => suspend(ann)), await session(), ann)).rejects.toMatchObject({ code: "person_suspended" });
    expect([mails, await w.rows(`SELECT 1 FROM sign_in_invites`)]).toEqual([[], []]);
  });

  it("not somebody whose account is older than the mark", async () => {
    await w.run(`UPDATE users SET never_signed_in = 0 WHERE id = ?`, ann.id);
    expect(await invite(ann)).toMatchObject({ status: 409, body: { code: "signed_in_before" } });
    // An admin still can.
    expect((await invite(ann, bo)).status).toBe(201);
  });

  it("does not take the first token before that is written down", async () => {
    const fails = () => vi.spyOn(w.env.DB, "batch").mockRejectedValueOnce(new Error("no writes"));
    vi.spyOn(w.env.DB, "batch").mockRejectedValueOnce(new Error("D1_ERROR: exceeded free tier daily row write limit"));
    expect((await w.rest(ann, "GET", "/team/me")).status).toBe(429);
    fails();
    await expect(resolveIdentityFromToken(ann.token, w.env)).rejects.toThrow("no writes");
    expect(await resolveIdentityFromToken(ann.token, w.env)).toMatchObject({ userId: ann.id });
    fails();
    expect(await resolveIdentityFromToken(ann.token, w.env)).toMatchObject({ userId: ann.id });
  });

  it("two sent at the same moment: the later link works, whichever email is done first", async () => {
    const by = await session(), links: string[] = [];
    for (const first of [0, 1]) {
      links.length = 0;
      await w.run(`DELETE FROM sign_in_invites`);
      const done: (() => void)[] = [];
      const send = async () => (token: string) => { links.push(token); return new Promise<boolean>((ok) => { done.push(() => ok(true)); }); };
      const sending: Promise<void>[] = [];
      for (const n of [1, 2]) { sending.push(inviteByEmail(w.env, by, ann.id, "ann@x.test", false, send)); await vi.waitFor(() => expect(done).toHaveLength(n)); }
      done[first](); await sending[first];
      done[1 - first](); await sending[1 - first];
      expect(await w.rows(`SELECT token_hash AS hash FROM sign_in_invites`)).toEqual([{ hash: await hashToken(links[1]) }]);
    }
  });

  it("leaves an earlier invite alone when no email goes out, and keeps none that nobody got", async () => {
    await openInvite("older", ann, bo);
    const open = () => w.rows(`SELECT created_by AS by FROM sign_in_invites`);
    const refused = async (code: string, status = 409, email = "ann@x.test") => {
      const answer = await ask("/invite", { id: ann.id, email });
      expect(answer).toMatchObject({ status, body: { ok: false, code } });
      expect(JSON.stringify(answer.body)).not.toMatch(/invite=|"link"|https?:/);
      expect(await open()).toEqual([{ by: bo.id }]);
    };
    await refused("address_changed", 409, "else@x.test");
    await refused("address_changed", 409, "");
    await writeOverrides(w.env, { EMAIL_PROVIDER: "off" });
    await refused("email_not_set_up");
    await writeOverrides(w.env, { EMAIL_PROVIDER: "resend" });
    mailWorks = false;
    await refused("not_sent", 502);
    mailWorks = true;
    await refused("invited_just_now");
    await w.run(`UPDATE users SET email = NULL WHERE id = ?`, ann.id);
    await refused("no_address");
  });

  /** `n` invites sent by People managers in the day that ends at `until`. */
  const sent = (n: number, until = Date.now() + 1000) => w.run(`INSERT OR REPLACE INTO sign_in_attempts (state_hash, payload, expires_at) VALUES ('invites.people', ?, ?)`, JSON.stringify({ n, h: until, d: n }), until);
  const counted = async () => (await w.rows(`SELECT json_extract(payload, '$.d') AS n FROM sign_in_attempts WHERE state_hash = 'invites.people'`)).map((r) => r.n);
  const everyRow = async () => [await kept(), ...await Promise.all(["sign_in_attempts", "notification_outbox"].map(async (t) => JSON.stringify(await w.rows(`SELECT * FROM ${t}`))))];

  it("at most 50 a day by all People managers together, and nothing is written for one more", async () => {
    const other = await person("Lou"); await force(other, "people"); await w.signedIn(other, "GET", "/team/me");
    const cy = await person("Cy");
    const until = Date.now() + 3600e3;
    await sent(48, until);
    expect([(await invite(ann)).status, (await invite(cy, other)).status, await counted()]).toEqual([201, 201, [50]]);
    // Counting does not put off the end of the day.
    expect(await w.rows(`SELECT expires_at FROM sign_in_attempts WHERE state_hash = 'invites.people'`)).toEqual([{ expires_at: until }]);
    const di = await person("Di"); await openInvite("older", di, bo);
    const before = await everyRow();
    for (const by of [mo, other]) expect(await invite(di, by)).toEqual({ status: 429, body: { ok: false, code: "too_many_invites", error: "People managers can send 50 invites a day, all together, and that many were sent. Try again tomorrow, or ask an admin to invite them." } });
    expect([await everyRow(), mails.length]).toEqual([before, 2]);
    // An admin is not limited, and does not count.
    expect([(await invite(di, bo)).status, await counted()]).toEqual([201, [50]]);
    // The next day.
    await w.run(`UPDATE sign_in_attempts SET expires_at = 5 WHERE state_hash = 'invites.people'`);
    expect([(await invite(await person("Eve"))).status, await counted()]).toEqual([201, [1]]);
  });

  it("not one more when the last one goes out between the question and the write, and only what was made is counted", async () => {
    await expect(inviteNow(meanwhile(() => sent(50)), await session(), ann)).rejects.toMatchObject({ code: "too_many_invites", status: 429 });
    expect([mails, await w.rows(`SELECT 1 FROM sign_in_invites`), await counted()]).toEqual([[], [], [50]]);
    await sent(3);
    await expect(inviteNow(meanwhile(() => force(mo, "member")), await session(), ann)).rejects.toMatchObject({ code: "role_ended" });
    expect(await counted()).toEqual([3]);
  });

  it("not to another address than the one asked for, when it changes before the write", async () => {
    await expect(inviteNow(meanwhile(() => w.run(`UPDATE users SET email = 'new@x.test' WHERE id = ?`, ann.id)), await session(), ann)).rejects.toMatchObject({ code: "changed" });
    expect([mails, await w.rows(`SELECT 1 FROM sign_in_invites`)]).toEqual([[], []]);
  });
});

describe("suspending and letting back in", () => {
  it("ends every sign-in, is logged, and an admin's decision stays an admin's to see", async () => {
    await passkey(ann); await openInvite("open", ann, bo);
    await createSession(w.env, ann.id, "passkey");
    expect(await ask("/suspend", { id: ann.id })).toEqual({ status: 200, body: { ok: true, id: ann.id, suspended: true } });
    expect([await suspended(ann), await w.rows(`SELECT 1 FROM passkeys WHERE user_id = ?`, ann.id), await w.rows(`SELECT 1 FROM sign_in_invites WHERE user_id = ?`, ann.id)]).toEqual([1, [], []]);
    expect(await w.rows(`SELECT 1 FROM sessions WHERE user_id = ? AND expires_at > 0`, ann.id)).toEqual([]);
    expect((await w.rest(ann, "GET", "/team/me")).status).toBe(401);
    expect(await ask("/suspend", { id: ann.id })).toMatchObject({ status: 409, body: { code: "changed" } });
    expect((await w.signedIn(mo, "GET", "/team/members")).body.members.find((m: any) => m.userId === ann.id).may).toEqual(["restore"]);
    expect((await ask("/suspend", { id: ann.id, suspended: false })).body).toEqual({ ok: true, id: ann.id, suspended: false });
    expect(await suspended(ann)).toBe(0);
    expect((await w.rows(`SELECT event FROM admin_events WHERE actor_id = ? ORDER BY rowid`, mo.id)).map((e) => e.event)).toEqual(["member_suspended", "member_unsuspended"]);
  });

  describe("with somebody from the directory", () => {
    let sync: { id: string; token: string; personal: string; name: string };
    const directory = (method: string, body?: object) => w.rest(sync as Person, method, `/scim/v2/Users/${ann.id}`, body);
    const active = (value: boolean) => directory("PATCH", { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "active", value }] });
    const restore = () => ask("/suspend", { id: ann.id, suspended: false });
    beforeEach(async () => {
      sync = { id: "", personal: "", name: "", token: (await w.signedIn(w.admin, "POST", "/settings/scim")).body.token };
      expect(sync.token).toMatch(/^sbs_/);
    });

    it.each([
      ["off", async () => { expect((await active(false)).status).toBe(200); }],
      ["off, with a full update,", async () => { expect((await directory("PUT", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "ann@x.test", active: false })).status).toBe(200); }],
      ["deleted", async () => { expect((await directory("DELETE")).status).toBe(204); }],
      ["off and on again", async () => { expect((await active(false)).status).toBe(200); expect((await active(true)).status).toBe(200); }],
    ] as const)("does not let them back in once the directory said %s after the suspension", async (_, says) => {
      expect((await ask("/suspend", { id: ann.id })).status).toBe(200);
      await says();
      const before = await kept();
      expect(await restore()).toMatchObject({ status: 403, body: { ok: false, code: "from_directory" } });
      expect(await kept()).toBe(before);
      expect(await suspended(ann)).toBe(1);
      const seen = (await w.signedIn(mo, "GET", "/team/members")).body.members.find((m: any) => m.userId === ann.id);
      expect(seen).toMatchObject({ may: [], fromDirectory: true });
      expect((await w.signedIn(bo, "POST", "/team/members/suspend", { id: ann.id, suspended: false })).status).toBe(200);
    });

    it("may suspend them, and is told before that only an admin can let them back in", async () => {
      await bySync(ann, 0);
      expect((await w.signedIn(mo, "GET", "/team/members")).body.members.find((m: any) => m.userId === ann.id)).toMatchObject({ may: ["suspend", "invite"], fromDirectory: true });
      expect((await ask("/suspend", { id: ann.id })).status).toBe(200);
      expect(await restore()).toMatchObject({ status: 403, body: { code: "from_directory" } });
      // Also not by asking again and again.
      expect((await ask("/suspend", { id: ann.id })).status).toBe(403);
      expect(await suspended(ann)).toBe(1);
    });

    it("does not let them back in when the directory speaks between the question and the write", async () => {
      await suspend(ann);
      let after = "";
      const says = async () => { expect((await active(false)).status).toBe(200); after = await kept(); };
      await expect(setSuspended(meanwhile(says) as any, await session(), ann.id, false)).rejects.toMatchObject({ code: "from_directory" });
      expect(after).not.toBe("");
      expect(await kept()).toBe(after);
      expect(await suspended(ann)).toBe(1);
    });

    it("nor somebody whose address another entry of the directory has, so that they have none of their own", async () => {
      await w.run(`INSERT INTO scim_users (user_id, user_name, synced_at) VALUES (?, 'ANN@x.test', 0)`, w.sam.id);
      expect((await ask("/suspend", { id: ann.id })).status).toBe(200);
      expect(await w.rows(`SELECT 1 FROM scim_users WHERE user_id = ?`, ann.id)).toEqual([]);
      expect(await restore()).toMatchObject({ status: 403, body: { code: "from_directory" } });
    });
  });
});

describe("the list", () => {
  it("has these fields and no other, and says what they may do about each", async () => {
    await w.seed(ann); await force(w.gina, "auditor"); await suspend(w.eli);
    const { status, body } = await w.signedIn(mo, "GET", "/team/members");
    expect([status, Object.keys(body).sort()]).toEqual([200, ["googleSignIn", "members", "ok", "singleSignOn", "you"]]);
    for (const m of body.members) expect(Object.keys(m).sort(), m.name).toEqual(["email", "emailConfirmed", "fromDirectory", "lastUsedAt", "may", "name", "passkeys", "role", "seen", "signIn", "suspended", "userId"]);
    const may = Object.fromEntries(body.members.map((m: any) => [m.name, m.may]));
    expect(may).toMatchObject({ Mo: [], Bo: [], "Gina Park": [], Ann: ["suspend", "invite"], "Eli Ross": ["restore"], "Sam Cole": ["suspend"] });
    for (const who of [ann, mo, bo]) expect(JSON.stringify(body)).not.toContain(who.personal);
  });

  it("no answer to them holds a token, its hash or a link", async () => {
    const answers = [await ask("", { name: "New", email: "new@x.test" })];
    answers.push(await invite({ id: answers[0].body.member.userId }), await ask("/suspend", { id: answers[0].body.member.userId }), await w.signedIn(mo, "GET", "/team/members"), await w.signedIn(mo, "GET", "/team/me"));
    const secret = /invite=([\w-]+)/.exec(mails[0].text)![1];
    const hashes = (await w.rows(`SELECT token_hash AS h FROM users`)).map((r) => r.h);
    for (const one of [secret, await hashToken(secret), ...hashes, "invite=", `"token"`]) expect(JSON.stringify(answers)).not.toContain(one);
  });
});

it("a family that began meanwhile stops every write of theirs", async () => {
  const by = await session();
  await suspend(w.sam);
  await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0)`);
  const before = await kept();
  const ended = { status: 403, code: "role_ended" };
  await expect(setSuspended(w.env, by, ann.id, true)).rejects.toMatchObject(ended);
  await expect(setSuspended(w.env, by, w.sam.id, false)).rejects.toMatchObject(ended);
  await expect(inviteByEmail(w.env, by, ann.id, "ann@x.test", false, async () => async () => true)).rejects.toMatchObject(ended);
  await expect(addPerson(w.env, by, { name: "New", email: "new@x.test" })).rejects.toMatchObject({ status: 403 });
  expect(await kept()).toBe(before);
});

it("the role makes them owner of no locker they are in", async () => {
  const me = (await w.signedIn(mo, "GET", "/team/workspaces")).body;
  expect(me.teams.map((t: any) => t.role)).toEqual(["member"]);
  expect(me.admin).toBe(false);
});
