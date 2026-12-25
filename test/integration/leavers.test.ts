/** The My Locker of somebody who was removed (src/leavers/): kept, turned into a shared locker, taken back, given back. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TEAMS_PER_PERSON, MERGE_UNDO_DAYS, TEAM_DELETE_CHUNK } from "../../src/constants";
import { createSession } from "../../src/lib/session";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import worker from "../../src/index";
import { INSIGHT_ACCRUAL_CRON, INSIGHT_TEAM_WEEKLY_CRON, INSIGHT_WEEKLY_CRON } from "../../src/insight/schedule";
import { resolveIdentityByUserId } from "../../src/lib/identity";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { drainOutbox } from "../../src/notify/outbox";
import { nextWorkspace } from "../../src/runtime/rotation";
import { notifySources } from "../../src/notify/sources";
import { describe as sentence } from "../../src/notify/text";
import { pendingTeamDeletionStatement } from "../../src/teams/delete";
import { MANY_DELETED, warnAboutOddActivity } from "../../src/warnings/check";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const B = "ws-field";
const DAY = 24 * 3600_000;
const KEY = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

let w: ApprovalTeam;
let lea: Person; // leaves
let ann: Person; // an admin who manages B
let bob: Person; // in B
let cat: Person; // in no locker but the first

const get = (who: { id: string }, path: string) => w.signedIn(who, "GET", path);
const post = (who: { id: string }, path: string, body: unknown = {}) => w.signedIn(who, "POST", path, body);
const turn = (on: boolean, more = {}, who: { id: string } = w.admin) => post(who, "/leavers/settings", { on, ...more });
const remove = (p: Person = lea) => post(w.admin, "/team/members/remove", { id: p.id });
const put = (who: { id: string }, team: string, role = "member") => w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, ?)`, who.id, team, role);
const where = async (id: string) => (await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = ?`, id))?.ws;
/** Turning something for companies on writes down "a company"; these are the others. */
const saidFamily = async () => (await events("used_by_set")).filter((e) => e.payload.by === "family");
const events = async (event: string) => (await w.rows(`SELECT actor_id, target_user_id, workspace_id, payload FROM admin_events WHERE event = ?`, event)).map((e: any) => ({ ...e, payload: JSON.parse(e.payload) }));
const waiting = async () => (await get(ann, "/leavers")).body.kept.map((k: any) => k.id);
/** What the question about those that wait now says, to send back as the yes. */
const yes = async () => (await turn(false, { erase: "?" })).body.seen as string | undefined;
const through = async (who: { id: string }, res: { status: number; body: any }) => {
  for (let i = 0; res.status === 202 && i < 40; i++) res = await post(who, "/leavers/continue", { id: res.body.id });
  return res;
};
const start = async (more: Record<string, unknown> = {}, who: { id: string } = ann) =>
  post(who, "/leavers/share", { id: lea.id, to: B, seen: (await get(who, `/leavers/preview?id=${more.id ?? lea.id}&to=${B}`)).body.seen, ...more });
const share = async (more: Record<string, unknown> = {}, who: { id: string } = ann) => through(who, await start(more, who));
const undo = async (id: string, who: { id: string } = ann) => through(who, await post(who, "/leavers/undo", { id }));
const later = (days: number) => vi.useFakeTimers({ now: Date.now() + days * DAY, toFake: ["Date"] });
const nights = async (n = 3) => { for (let i = 0; i < n; i++) await runNightlyCleanup(w.env, w.ctx); };
/** Does this just before the batch that holds `part`, between the reads and the write. */
const before = (part: string, change: () => Promise<unknown>) => {
  const db = w.env.DB as any; const batch = db.batch;
  db.batch = async (statements: { sourceSql?(): string }[]) => {
    if (statements.some((s) => s.sourceSql?.().includes(part))) { db.batch = batch; await change(); }
    return batch.call(db, statements);
  };
};
const hold = (scope: string, target = "") => w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES (?, 'n', 'r', ?, ?, 1, 'x')`, `h-${scope}`, scope, target);

beforeEach(async () => {
  w = await makeApprovalTeam();
  [lea, ann, bob, cat] = [await w.person("Lea"), await w.person("Ann"), await w.person("Bob"), await w.person("Cat")];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ann.id);
  await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Field', ?)`, B, Date.now() + 1000);
  await put(ann, B, "owner"); await put(bob, B); await put(lea, B);
  // What the OAuth library puts there, over the same storage.
  (w.env as any).OAUTH_PROVIDER = {
    listUserGrants: async (id: string) => ({ items: (await w.env.OAUTH_KV.list({ prefix: `grant:${id}:` })).keys.map((k) => ({ id: k.name.split(":")[2], metadata: {}, createdAt: 1 })) }),
    revokeGrant: (grant: string, id: string) => w.env.OAUTH_KV.delete(`grant:${id}:${grant}`),
  };
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await w.close(); });

describe("the switch", () => {
  it("is off at first, and then a removal deletes My Locker as always", async () => {
    const id = await w.seed(lea);
    expect((await get(ann, "/leavers")).body).toEqual({ ok: true, available: true, on: false, can_change: false, may_change: true, kept: [], moves: [] });
    expect((await remove()).body).toMatchObject({ done: true, removedEntries: 1 });
    expect(await where(id)).toBeUndefined();
  });
  it("only the owner turns it, once, and it is recorded", async () => {
    expect((await turn(true, {}, ann)).status).toBe(404);
    expect((await turn(true, {}, bob)).status).toBe(404);
    expect((await turn(true)).body).toMatchObject({ on: true, can_change: true });
    await turn(true);
    expect(await events("leaver_lockers_on")).toHaveLength(1);
    await turn(false); await turn(false);
    expect((await events("leaver_lockers_off")).map((e: any) => e.payload)).toEqual([{ deleted: 0 }]);
  });
  it("is nothing for a person who is no admin, on any route", async () => {
    await turn(true); await remove();
    for (const path of ["/leavers", `/leavers/preview?id=${lea.id}&to=${B}`, "/leavers/undo?id=x"]) expect((await get(bob, path)).status, path).toBe(404);
    for (const path of ["share", "continue", "undo", "finish", "return", "delete"]) expect((await post(bob, `/leavers/${path}`, { id: lea.id, to: B })).status, path).toBe(404);
  });
  it("needs a sign-in to the dashboard for every change", async () => {
    await turn(true); await remove();
    for (const path of ["share", "continue", "undo", "finish", "return", "delete", "settings"]) {
      expect((await w.rest(w.admin, "POST", `/leavers/${path}`, { id: lea.id, to: B, on: false })).status, path).toBe(403);
    }
    expect(await waiting()).toEqual([lea.id]);
  });
  it("also where a token may approve", async () => {
    await w.close(); w = await makeApprovalTeam({ oidc: false });
    await w.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on");
    for (const path of ["share", "continue", "undo", "finish", "return", "delete", "settings"]) {
      expect((await w.rest(w.admin, "POST", `/leavers/${path}`, { id: "x", to: B, on: true })), path).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
    }
  });
  it("the list says whether this session may change anything", async () => {
    expect((await get(ann, "/leavers")).body.may_change).toBe(true);
    const withPasskey = async () => {
      await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('p', 'c', ?, 'h', 'k', 0, 'n', 1)`, w.admin.id);
      const headers = { Cookie: (await createSession(w.env, w.admin.id, "passkey", "p"))!.cookie.split(";")[0], "X-SB-Session": "1", Origin: "http://localhost" };
      const { body } = await w.send("GET", "/leavers", headers);
      expect((await w.send("POST", "/leavers/continue", headers, { id: "x" })).status).toBe(body.may_change ? 404 : 403);
      return body.may_change;
    };
    expect(await withPasskey()).toBe(false); // single sign-on is set up
    await w.close(); w = await makeApprovalTeam({ oidc: false });
    expect(await withPasskey()).toBe(true);
    await w.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on"); // a token may approve then, but not change these
    for (const path of ["/leavers", "/moves"]) expect((await w.rest(w.admin, "GET", path)).body.may_change, path).toBe(false);
  });
  it("tells everybody: a line on My Locker, and a notice the same day", async () => {
    const mine = async () => (await get(bob, "/lockers")).body.lockers[0];
    expect(await mine()).not.toHaveProperty("keptIfRemoved");
    await turn(true);
    expect(await mine()).toMatchObject({ id: "personal", keptIfRemoved: true });
    const [notice, ...more] = await w.rows(`SELECT payload FROM notification_outbox WHERE dedupe_key = 'leavers_on'`);
    expect(more).toEqual([]);
    expect(sentence(JSON.parse(notice.payload))).toContain("when somebody is removed here, an admin can turn the notes in their My Locker into a shared locker");
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, cat.id);
    const told = async () => (await notifySources.audience(w.env, [""])).get("")!;
    expect((await told()).leavers_on.sort()).toEqual([w.admin, ann, bob, lea, w.sam, w.gina, w.eli].map((p) => p.id).sort());
    expect((await told()).odd_activity).toEqual([w.admin.id]);
    await turn(false);
    expect((await told()).leavers_on).toEqual([]);
  });
  it("a value from an earlier version cannot make it a family once it is on", async () => {
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    await turn(true);
    expect(await w.row(`SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS'`)).toEqual({ value: "work" });
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ LOCKER_WORDS: "family" }));
    vi.useFakeTimers({ now: Date.now() + 120_000, toFake: ["Date"] }); // Past what is remembered of the settings.
    expect((await get(ann, "/leavers")).body).toMatchObject({ available: true, on: true });
    // Without what was saved it would count.
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    vi.setSystemTime(Date.now() + 120_000);
    expect((await get(ann, "/leavers")).body).toMatchObject({ available: false });
  });
  it("holds only for people removed after it", async () => {
    const id = await w.seed(lea);
    await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, lea.id);
    await turn(true);
    expect(await waiting()).toEqual([]);
    expect((await remove()).body).toMatchObject({ done: true, removedEntries: 1 });
    expect(await where(id)).toBeUndefined();
  });
});

/** Single sign-on is for companies: nobody can choose a family while it is set up. */
const withoutSso = () => Object.assign(w.env, { OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined });

describe("a family", () => {
  beforeEach(withoutSso);
  const family = async () => saveOrganizationSettings(w.env, w.admin.id, { LOCKER_WORDS: "family" }, await yes());
  it("is not offered it", async () => {
    await family();
    expect((await get(ann, "/leavers")).body).toMatchObject({ available: false, on: false });
    expect((await turn(true)).status).toBe(404);
    expect(await w.rows(`SELECT 1 FROM notification_outbox WHERE dedupe_key = 'leavers_on'`)).toEqual([]);
  });
  it("asks before it takes over while a My Locker waits", async () => {
    const choose = (more = {}, who: { id: string } = w.admin) => w.signedIn(who, "PATCH", "/config", { LOCKER_WORDS: "family", ...more });
    await turn(true); await remove();
    expect(await choose()).toMatchObject({ status: 409, body: { ok: false, code: "leavers_waiting", error: "This deletes the My Locker of 1 removed person. Nobody can get it back." } });
    expect(await choose({ erase: "yes" })).toMatchObject({ status: 409 });
    // Whoever may not choose it learns nothing about what waits.
    expect(await choose({}, ann)).toMatchObject({ status: 403, body: { code: "owner_only" } });
    expect(await waiting()).toEqual([lea.id]);
    expect((await w.signedIn(w.admin, "PATCH", "/config", { LOCKER_WORDS: "work" })).status).toBe(200);
    expect(await choose({ erase: (await choose()).body.seen })).toMatchObject({ status: 200 });
    expect((await get(ann, "/leavers")).body).toMatchObject({ available: false, on: false, kept: [] });
    expect((await choose()).status).toBe(200);
  });
  it.each([["nobody waiting", 0, false], ["without the yes", 1, false], ["with it", 1, true]])("changes nothing while somebody has a role, %s", async (_what, n, yes) => {
    await turn(true); await w.seed(lea); if (n) await remove();
    const choose = (more: object) => w.signedIn(w.admin, "PATCH", "/config", { LOCKER_WORDS: "family", SENSITIVE_CHECK: "warn", ...more });
    const seen = JSON.stringify((await w.rows(`SELECT id FROM locker_moves`)).map((m) => m.id));
    expect(JSON.parse(seen)).toHaveLength(n);
    await w.run(`UPDATE users SET role = 'auditor' WHERE id = ?`, ann.id);
    const all = async () => JSON.stringify(await Promise.all(["sign_in_state", "locker_moves", "entries", "admin_events", "users"].map((t) => w.rows(`SELECT * FROM ${t} ORDER BY 1, 2`))));
    const was = await all();
    expect(await choose(yes ? { erase: seen } : {})).toMatchObject({ status: 409, body: { code: "roles_held" } });
    expect(await all()).toBe(was);
    // Switching off only the leavers' part is no family, and goes on.
    expect((await turn(false, { erase: seen })).status).toBe(200);
    expect(await w.rows(`SELECT 1 FROM locker_moves`)).toEqual([]);
  });
  it.each([
    ["a family takes over", () => w.signedIn(w.admin, "PATCH", "/config", { LOCKER_WORDS: "family", SENSITIVE_CHECK: "warn" })],
    ["it is switched off", () => turn(false)],
  ])("a removal at the same moment as %s is asked about, and nothing is changed until then", async (_what, end) => {
    await turn(true);
    const id = await w.seed(lea);
    before("SET value = 'off'", () => remove());
    expect(await end()).toMatchObject({ status: 409, body: { ok: false, code: "leavers_waiting", error: "This deletes the My Locker of 1 removed person. Nobody can get it back." } });
    expect((await get(ann, "/leavers")).body).toMatchObject({ available: true, on: true, kept: [{ id: lea.id }] });
    expect(await w.rows(`SELECT name, value FROM sign_in_state WHERE name IN ('LOCKER_WORDS', 'SENSITIVE_CHECK')`)).toEqual([{ name: "LOCKER_WORDS", value: "work" }]);
    expect([await events("leaver_lockers_off"), await saidFamily(), await events("sensitive_check_set")]).toEqual([[], [], []]);
    await nights();
    expect(await where(id)).toBe(lea.personal);
  });
  describe.each([
    ["a family takes over", (more: object) => w.signedIn(w.admin, "PATCH", "/config", { LOCKER_WORDS: "family", ...more })],
    ["it is switched off", (more: object) => turn(false, more)],
  ])("the yes before %s is for those it was asked about", (_what, end) => {
    let one: string, two: string;
    beforeEach(async () => { await turn(true); [one, two] = [await w.seed(lea), await w.seed(cat)]; });
    const nobodyLost = async (n: number) => {
      expect((await get(ann, "/leavers")).body).toMatchObject({ on: true, available: true });
      expect(await waiting()).toHaveLength(n);
      expect([await events("leaver_lockers_off"), await saidFamily()]).toEqual([[], []]);
      await nights();
      expect([await where(one), await where(two)]).toEqual([lea.personal, cat.personal]);
    };
    const asksAgain = async (seen: string) => {
      const again = await end({ erase: seen });
      expect(again).toMatchObject({ status: 409, body: { code: "leavers_waiting", error: expect.stringContaining("2 removed people") } });
      await nobodyLost(2);
      expect((await end({ erase: again.body.seen })).status).toBe(200);
      await nights();
      expect([await where(one), await where(two)]).toEqual([undefined, undefined]);
    };

    it("not for somebody removed since", async () => {
      await remove();
      const { seen } = (await end({})).body;
      await remove(cat);
      await asksAgain(seen);
    });
    it("not for somebody whose sharing was undone since, removed long before", async () => {
      await remove();
      const { body } = await share();
      await remove(cat);
      const { seen } = (await end({})).body;
      expect((await undo(body.id)).body.state).toBe("undone");
      await asksAgain(seen);
    });
    it("not when that happens between the read and the write either", async () => {
      await remove();
      const { body } = await share();
      await remove(cat);
      const { seen } = (await end({})).body;
      before("SET value = 'off'", () => undo(body.id));
      await asksAgain(seen);
    });
    it("also when one of them is on the way back, and there by then", async () => {
      for (let i = 0; i < 2 * TEAM_DELETE_CHUNK; i++) await w.seed(lea);
      await remove();
      const { body } = await share();
      expect((await post(ann, "/leavers/undo", { id: body.id })).status).toBe(202);
      const { seen } = (await end({})).body;
      expect((await through(ann, await post(ann, "/leavers/continue", { id: body.id }))).body.state).toBe("undone");
      expect((await end({ erase: seen })).status).toBe(200);
    });
    it("one fewer by then is fine, and what was made of that one stays", async () => {
      await remove(); await remove(cat);
      const { seen } = (await end({})).body;
      await share();
      expect((await end({ erase: seen })).status).toBe(200);
      await nights();
      expect([await where(one), await where(two)]).toEqual([B, undefined]);
    });
    it("nothing that is not that list is a yes", async () => {
      await remove(); await remove(cat);
      const ids = JSON.parse((await end({})).body.seen);
      expect(ids).toHaveLength(2);
      for (const erase of [true, 1, Date.now() * 2, null, "", "yes", "true", "{}", "[1]", "[null]", '["%"]', ids, { ...ids }, `["${ids[0]}"]`, JSON.stringify([...ids, "') OR 1=1 --"]), JSON.stringify([...ids, ...Array(5000).fill("x")])]) {
        expect((await end({ erase })).status, JSON.stringify(erase).slice(0, 60)).toBe(409);
      }
      await nobodyLost(2);
    });
  });
  it("ends what waits when it takes over, and leaves what was shared", async () => {
    await turn(true);
    const [one, two] = [await w.seed(lea), await w.seed(cat)];
    await remove(); await remove(cat);
    const { body } = await share();
    await family();
    expect((await get(ann, "/leavers")).body).toMatchObject({ on: false, kept: [], moves: [{ id: body.id, state: "moved" }] });
    await nights();
    expect([await where(one), await where(two)]).toEqual([B, undefined]);
  });
});

describe("a removal while it is on", () => {
  beforeEach(async () => { await turn(true); });
  it("keeps My Locker, takes them out of every shared locker, and says so", async () => {
    const id = await w.seed(lea);
    expect((await remove()).body).toEqual({ ok: true, done: true, kept: true, id: lea.id, removedEntries: 0, removedVectors: 0 });
    expect(await w.rows(`SELECT w.kind FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ?`, lea.id)).toEqual([{ kind: "personal" }]);
    expect(await events("member_removed")).toMatchObject([{ actor_id: w.admin.id, target_user_id: lea.id, payload: { kept: true } }]);
    expect((await w.rest(lea, "GET", "/list")).status).toBe(401);
    await nights();
    expect(await where(id)).toBe(lea.personal);
  });
  it("what waits has no turn in the nightly rotation", async () => {
    await w.seed(lea);
    expect(await nextWorkspace(w.env)).toBe(lea.personal);
    await remove();
    expect(await nextWorkspace(w.env)).toBeNull();
  });
  it("0.3.2, started again on this database, does not delete it at night, and sends them nothing", async () => {
    await turn(true); await w.seed(lea); await remove();
    // What 0.3.2 deletes, whom it lets in, and whose devices it writes to.
    expect(await w.rows(`SELECT m.user_id FROM memberships m JOIN users u ON u.id = m.user_id JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal' WHERE u.removed_at > 0`)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM users WHERE id = ? AND (removed_at IS NULL OR removed_at = 0)`, lea.id)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM users WHERE id = ? AND (suspended <> 0 OR removed_at > 0)`, lea.id)).toHaveLength(1);
  });
  it("and one that an older version deleted all the same is not listed", async () => {
    await turn(true); await remove();
    await w.run(`DELETE FROM memberships WHERE user_id = ?`, lea.id); await w.run(`DELETE FROM workspaces WHERE id = ?`, lea.personal);
    expect(await waiting()).toEqual([]);
  });
  it("switched off just before the write: nobody is removed when the admin was told it is kept", async () => {
    const id = await w.seed(lea); await turn(true);
    const remove = (keep: unknown) => post(w.admin, "/team/members/remove", { id: lea.id, keep });
    expect((await remove("yes")).status).toBe(400);
    before("SET removed_at = ?", () => turn(false));
    const refused = await remove(true);
    expect([refused.status, refused.body.code]).toEqual([409, "not_kept"]);
    expect(await w.row(`SELECT removed_at FROM users WHERE id = ?`, lea.id)).toMatchObject({ removed_at: null });
    expect(await where(id)).toBe(lea.personal);
    expect((await w.rows(`SELECT 1 FROM memberships WHERE user_id = ?`, lea.id)).length).toBeGreaterThan(1);
    await turn(true);
    expect((await remove(true)).body).toMatchObject({ done: true, kept: true });
    expect(await where(id)).toBe(lea.personal);
  });
  it("switched off, an admin who was to be kept is refused for that, not as the last admin", async () => {
    await turn(false);
    expect(await post(w.admin, "/team/members/remove", { id: ann.id, keep: true })).toMatchObject({ status: 409, body: { code: "not_kept" } });
    expect(await w.row(`SELECT removed_at FROM users WHERE id = ?`, ann.id)).toMatchObject({ removed_at: null });
  });
  it("a second removal does not delete it", async () => {
    const id = await w.seed(lea);
    await remove();
    expect((await remove()).status).toBe(404);
    expect(await where(id)).toBe(lea.personal);
  });
  it("shows an admin a name, a day and a number, never a title or a text", async () => {
    await w.seed(lea, lea.personal, { content: "SECRET-TEXT" });
    await remove();
    const all = [await get(ann, "/leavers"), await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)];
    expect(all[0].body.kept).toEqual([{ id: lea.id, name: "Lea", removed_at: expect.any(Number), notes: 1 }]);
    expect(JSON.stringify(all)).not.toContain("SECRET");
  });
  it("turning it off asks first, and then what waits is deleted at night", async () => {
    const id = await w.seed(lea);
    await remove();
    expect(await turn(false)).toMatchObject({ status: 409, body: { code: "leavers_waiting" } });
    expect((await get(w.admin, "/leavers")).body).toMatchObject({ kept: [{ id: lea.id }], moves: [] });
    expect((await turn(false, { erase: await yes() })).body).toMatchObject({ on: false, kept: [] });
    await nights();
    expect(await where(id)).toBeUndefined();
    // Recorded with the removal already.
    expect(await events("member_removed")).toHaveLength(1);
  });
  it("one can be deleted by itself, but not while it moves", async () => {
    const id = await w.seed(lea);
    await remove();
    expect((await post(ann, "/leavers/delete", { id: lea.id })).status).toBe(200);
    expect(await events("leaver_locker_deleted")).toMatchObject([{ actor_id: ann.id, target_user_id: lea.id }]);
    await nights();
    expect(await where(id)).toBeUndefined();
    for (let i = 0; i < TEAM_DELETE_CHUNK + 1; i++) await w.seed(cat);
    await remove(cat);
    expect((await start({ id: cat.id })).status).toBe(202);
    expect(await post(ann, "/leavers/delete", { id: cat.id })).toMatchObject({ status: 409, body: { code: "already_shared" } });
  });
});

describe("while it waits nobody reads it", () => {
  const seedAll = async () => {
    await w.run(`DELETE FROM entries`);
    const long = (n: number) => `What the garden needs in week ${n}: water in the morning, and a look at the fence before it gets dark again.`;
    for (let i = 0; i < 12; i++) await w.seed(lea, lea.personal, { content: long(i), tags: '["garden","kind:semantic"]', vector_ids: `["v${i}"]`, created_at: 1_600_000_000_000 + i * 40 * DAY });
    await w.seed(lea, lea.personal, { content: "Call the plumber on Friday", tags: '["volatility:volatile"]', created_at: Date.now() - DAY });
    const [a, b] = (await w.rows(`SELECT id FROM entries ORDER BY created_at LIMIT 2`)).map((r) => r.id);
    await w.run(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, created_at) VALUES ('c1', ?, ?, 0.95, ?, 1, 1)`, a, b, 40 * DAY);
    w.query.mockResolvedValue({ matches: [{ id: "v3", score: 0.95, metadata: { parentId: "x", workspaceId: lea.personal } }] });
  };
  const notes = () => w.rows(`SELECT * FROM entries ORDER BY id`);
  const jobs = async () => {
    for (const cron of ["0 1 * * *", "30 * * * *", INSIGHT_ACCRUAL_CRON, INSIGHT_WEEKLY_CRON, INSIGHT_TEAM_WEEKLY_CRON]) {
      await worker.scheduled({ cron } as ScheduledEvent, w.env, w.ctx); await w.flush();
    }
  };
  beforeEach(async () => { await turn(true); await seedAll(); await remove(); w.ai.mockClear(); w.query.mockClear(); (w.env.VECTORIZE.upsert as any).mockClear(); });

  it("no job by night or by hour calls the AI for its notes or writes to them", async () => {
    const stored = await notes();
    expect(stored).toHaveLength(13);
    await jobs();
    expect(w.ai).not.toHaveBeenCalled();
    expect(w.env.VECTORIZE.upsert).not.toHaveBeenCalled();
    expect(w.query).not.toHaveBeenCalled();
    expect(await notes()).toEqual(stored);
    expect(await w.rows(`SELECT id, status FROM insight_candidates`)).toEqual([{ id: "c1", status: "pending" }]);
    // The same notes, once they are somebody's again.
    await post(ann, "/leavers/return", { id: lea.id });
    await jobs();
    expect(w.query).toHaveBeenCalled();
    const asked = JSON.stringify(w.ai.mock.calls);
    expect(asked).toContain("plumber"); expect(asked).toContain("garden");
    expect(await notes()).not.toEqual(stored);
    expect(await w.rows(`SELECT status FROM insight_candidates WHERE id = 'c1' AND status = 'pending'`)).toEqual([]);
  });

  it("the insight pass does not go back for them once they are somebody's again, but still pairs them with notes that come later", async () => {
    const accrue = async () => { await worker.scheduled({ cron: INSIGHT_ACCRUAL_CRON } as ScheduledEvent, w.env, w.ctx); await w.flush(); };
    const waited = (await w.rows(`SELECT id FROM entries ORDER BY created_at LIMIT 1`))[0].id;
    await w.run(`DELETE FROM insight_candidates`);
    w.query.mockResolvedValue({ matches: [{ id: "v0", score: 0.95, metadata: { parentId: waited, workspaceId: lea.personal } }] });
    const said = "The fence behind the garden shed was painted green again, which took most of the afternoon to finish.";
    await w.seed(bob, bob.personal, { content: said, tags: '["garden"]', vector_ids: '["b1"]', created_at: Date.now() - DAY });
    await accrue();
    await post(ann, "/leavers/return", { id: lea.id });
    w.query.mockClear();
    await accrue();
    expect(w.query).not.toHaveBeenCalled();
    const later = await w.seed(lea, lea.personal, { content: said, tags: '["garden"]', vector_ids: '["l1"]', created_at: Date.now() });
    await accrue();
    expect(await w.rows(`SELECT a_id, b_id FROM insight_candidates`)).toEqual([{ a_id: [waited, later].sort()[0], b_id: [waited, later].sort()[1] }]);
  });

  it("no repair an admin starts takes them, and no count shows them", async () => {
    const stored = await notes();
    const counts = async () => { const { body } = await get(w.admin, "/stats"); return [body.unvectorized, body.unclassified]; };
    expect(await counts()).toEqual([0, 0]);
    expect((await get(w.admin, "/migration/estimate")).body).toMatchObject({ entries: 0 });
    for (const path of ["/classify-pending", "/vectorize-pending", "/migration/reembed"]) {
      expect((await post(w.admin, path)).body, path).toMatchObject({ processed: 0, remaining: 0 });
    }
    expect(w.ai).not.toHaveBeenCalled();
    expect(await notes()).toEqual(stored);
    await post(ann, "/leavers/return", { id: lea.id });
    expect((await counts())[1]).toBe(1);
  });

  it("the index was built again meanwhile: once returned, its notes wait to be indexed", async () => {
    const vectors = async () => (await w.rows(`SELECT COUNT(*) AS n FROM entries WHERE vector_ids = '[]'`))[0].n;
    const rebuilt = (finishedAt: number) => w.env.OAUTH_KV.put("migration:embedding", JSON.stringify({ model: "m", startedAt: 1, finishedAt, processed: 0, failed: 0, totalAtStart: 0, cursorCreatedAt: null, cursorId: null }));
    await rebuilt(5);
    await post(ann, "/leavers/return", { id: lea.id });
    expect(await vectors()).toBe(1);
    await remove();
    await rebuilt(Date.now() + 1000);
    await post(ann, "/leavers/return", { id: lea.id });
    expect(await vectors()).toBe(13);
    expect(JSON.stringify(await Promise.all((await w.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys.map((k) => w.env.OAUTH_KV.get(k.name))))).toContain("v11");
  });
});

describe("sharing it", () => {
  beforeEach(async () => { await turn(true); });

  it("the preview says how much, what stays and who will read it, and writes nothing", async () => {
    await w.seed(lea); await w.seed(lea, lea.personal, { created_at: Date.now() });
    await w.run(`UPDATE workspaces SET retention_days = 100, retention_from = 1 WHERE id = ?`, B);
    await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('sk', ?, 'mine', 1, 1)`, lea.personal);
    await remove();
    const before = await w.stored();
    expect((await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)).body).toEqual({
      ok: true, person: { id: lea.id, name: "Lea", removed_at: expect.any(Number) }, to: { id: B, name: "Field" }, seen: expect.any(String), undo_days: MERGE_UNDO_DAYS,
      notes: 2, stays: { trash: 0, skills: 1 }, retention: { days: 100, old: 1 },
      will_read: [{ id: ann.id, name: "Ann", manages: true, install_owner: false }, { id: bob.id, name: "Bob", manages: false, install_owner: false }],
    });
    const fresh = (await get(ann, `/leavers/preview?id=${lea.id}&people=${cat.id}`)).body;
    expect(fresh).toMatchObject({ to: null, retention: null, will_read: [{ id: ann.id }, { id: cat.id }] });
    expect(fresh).not.toHaveProperty("seen");
    expect(await w.stored()).toBe(before);
  });

  it("a failed step says how many notes are left, not what stays in My Locker", async () => {
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK; i++) await w.seed(lea);
    expect((await w.rest(lea, "POST", "/forget", { id: await w.seed(lea) })).status).toBe(200);
    await remove();
    const { id, left } = (await start()).body; // One step got through.
    expect(left).toBe(TEAM_DELETE_CHUNK);
    const list = w.env.OAUTH_KV.list;
    (w.env.OAUTH_KV as any).list = async () => { throw new Error("KV is down"); };
    const res = await post(ann, "/leavers/continue", { id });
    (w.env.OAUTH_KV as any).list = list;
    expect(res).toMatchObject({ status: 202, body: { left } });
  });

  it("into an existing locker, in steps, and it is recorded", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 3; i++) ids.push(await w.seed(lea));
    await remove();
    const first = await start();
    expect(first).toMatchObject({ status: 202, body: { state: "moving", can_undo: false, left: ids.length - TEAM_DELETE_CHUNK } });
    const done = await through(ann, first);
    expect(done).toMatchObject({ status: 200, body: { ok: true, person: { id: lea.id, name: "Lea" }, to: { id: B, name: "Field" }, state: "moved", moved: ids.length, stayed: 0, can_undo: true } });
    for (const id of ids) expect(await where(id)).toBe(B);
    expect(await events("leaver_locker_shared")).toEqual([{ actor_id: ann.id, target_user_id: lea.id, workspace_id: B, payload: { from: lea.id, teamId: B, people: [ann.id, bob.id].sort() } }]);
    expect(await waiting()).toEqual([]);
    expect(await start()).toMatchObject({ status: 409, body: { code: "already_shared" } });
  });
  it("the locker that receives cannot be deleted or merged away, neither halfway nor while it can be undone", async () => {
    for (let i = 0; i < TEAM_DELETE_CHUNK + 1; i++) await w.seed(lea);
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-c', 'company', 'Third', ?)`, Date.now() + 2000);
    await put(ann, "ws-c", "owner");
    await remove();
    const first = await start();
    expect(first.status).toBe(202);
    const refused = async (code: string) => {
      expect(await post(ann, "/team/delete", { team: B, to: "team", target: "ws-c", confirmName: "Field" })).toMatchObject({ status: 409, body: { code } });
      const { seen } = (await get(ann, `/moves/preview?from=${B}&to=ws-c`)).body;
      expect(await post(ann, "/moves", { from: B, to: "ws-c", leave: [], seen: seen ?? "" })).toMatchObject({ status: 409, body: { code } });
    };
    await refused("team_busy");
    await through(ann, first);
    await refused("merge_open");
    expect((await post(ann, "/leavers/finish", { id: first.body.id })).body).toMatchObject({ state: "final" });
    expect((await get(ann, `/moves/preview?from=${B}&to=ws-c`)).status).toBe(200);
  });
  it("the nightly run goes on with one that stopped halfway", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 3; i++) ids.push(await w.seed(lea));
    await remove(); await start();
    await nights();
    expect(await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, lea.personal)).toHaveLength(0);
    for (const id of ids) expect(await where(id)).toBe(B);
  });
  it("into a new locker for the people named, and the admin who made it", async () => {
    const id = await w.seed(lea);
    await remove();
    const { body } = await share({ to: "", name: "Lea's work", people: [cat.id] });
    expect(body).toMatchObject({ state: "moved", to: { name: "Lea's work" } });
    expect(await where(id)).toBe(body.to.id);
    expect((await w.rows(`SELECT user_id, role FROM memberships WHERE workspace_id = ? ORDER BY role`, body.to.id))).toEqual([{ user_id: cat.id, role: "member" }, { user_id: ann.id, role: "owner" }]);
    expect((await w.row(`SELECT retention_days AS d FROM workspaces WHERE id = ?`, body.to.id)).d).toBe(0);
    expect(await events("team_created")).toMatchObject([{ workspace_id: body.to.id }]);
    expect(await events("team_member_added")).toMatchObject([{ target_user_id: cat.id, payload: { teamId: body.to.id, via: "leaver" } }]);
    expect((await events("leaver_locker_shared"))[0].payload.people).toEqual([ann.id, cat.id].sort());
  });
  it("refuses people who are not active here or have no room, before a locker is made", async () => {
    await remove();
    const count = () => w.rows(`SELECT 1 FROM workspaces`).then((r) => r.length);
    const lockers = await count();
    const refused = async (id: string) => expect(await post(ann, "/leavers/share", { id: lea.id, name: "New", people: [id] })).toMatchObject({ status: 400, body: { code: "person_unavailable" } });
    await refused("nobody"); await refused(lea.id);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, cat.id); await refused(cat.id);
    expect(await count()).toBe(lockers);
    for (let i = 0; i < MAX_TEAMS_PER_PERSON; i++) {
      await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?1, 'company', ?1, ?2)`, `t${i}`, Date.now() + 5000);
      await w.run(`INSERT OR IGNORE INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, 'member')`, bob.id, `t${i}`);
    }
    await refused(bob.id);
  });
  it("an admin only into a locker they manage, the install's owner into any", async () => {
    const id = await w.seed(lea);
    await remove();
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, ann.id, B);
    expect((await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)).status).toBe(404);
    expect((await post(ann, "/leavers/share", { id: lea.id, to: B, seen: "x" })).status).toBe(404);
    expect((await share({}, w.admin)).body.state).toBe("moved");
    expect(await where(id)).toBe(B);
  });
  it("asks again when somebody joined the locker since the preview", async () => {
    await remove();
    const { seen } = (await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)).body;
    await put(cat, B);
    expect(await post(ann, "/leavers/share", { id: lea.id, to: B, seen })).toMatchObject({ status: 409, body: { code: "changed" } });
  });
  it("not into a closed locker or one that is being deleted", async () => {
    await remove();
    await w.run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'TEAM_LOCKERS'`);
    expect(await post(ann, "/leavers/share", { id: lea.id, to: B, seen: "x" })).toMatchObject({ status: 409, body: { code: "locker_closed" } });
    await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TEAM_LOCKERS'`);
    await w.run(`UPDATE workspaces SET deleting = '{"to":"personal","nonce":"n","by":"x","at":1}' WHERE id = ?`, B);
    expect(await post(ann, "/leavers/share", { id: lea.id, to: B, seen: "x" })).toMatchObject({ status: 409, body: { code: "team_busy" } });
  });
  it("two at once: one of them does it", async () => {
    await w.seed(lea); await remove();
    const { seen } = (await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)).body;
    const both = await Promise.all([ann, w.admin].map((who) => post(who, "/leavers/share", { id: lea.id, to: B, seen })));
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await events("leaver_locker_shared")).toHaveLength(1);
  });
  it.each([
    ["somebody else shared it", () => w.run(`UPDATE workspaces SET deleting = '{"to":"team","as":"merge","leaver":1,"nonce":"n"}' WHERE id = ?`, lea.personal)],
    ["it was switched off", () => w.run(`UPDATE sign_in_state SET value = 'off' WHERE name = 'LEAVER_LOCKERS'`)],
    ["the admin is one no more", () => w.run(`UPDATE users SET role = 'member' WHERE id = ?`, ann.id)],
    ["somebody joined", () => put(cat, B)],
    ["the locker goes", () => w.run(`UPDATE workspaces SET deleting = 'x' WHERE id = ?`, B)],
  ])("nothing happens when just before the write %s", async (_, change) => {
    const id = await w.seed(lea);
    await remove();
    const { seen } = (await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)).body;
    before("k.leaver = ?7", change);
    expect((await post(ann, "/leavers/share", { id: lea.id, to: B, seen })).status).toBe(409);
    expect(await where(id)).toBe(lea.personal);
    expect(await events("leaver_locker_shared")).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM locker_moves WHERE state <> 'kept'`)).toEqual([]);
  });

  it("notes that could not move are not passed by: they are tried again", async () => {
    const id = await w.seed(lea);
    await remove();
    const { seen } = (await get(ann, `/leavers/preview?id=${lea.id}&to=${B}`)).body;
    // The locker is on its way out for the length of one step.
    const db = w.env.DB as any; const batch = db.batch;
    db.batch = async (statements: { sourceSql?(): string }[]) => {
      if (!statements.some((s) => s.sourceSql?.().includes("'$.next'"))) return batch.call(db, statements);
      db.batch = batch;
      await w.run(`UPDATE workspaces SET deleting = 'x' WHERE id = ?`, B);
      const done = await batch.call(db, statements);
      await w.run(`UPDATE workspaces SET deleting = '' WHERE id = ?`, B);
      return done;
    };
    expect((await through(ann, await post(ann, "/leavers/share", { id: lea.id, to: B, seen }))).body).toMatchObject({ state: "moved", moved: 1, stayed: 0 });
    expect(await where(id)).toBe(B);
  });

  it("a note with a key stays, is passed by, and is never shown to anybody", async () => {
    const keys: string[] = []; const notes: string[] = [];
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 2; i++) keys.push(await w.seed(lea, lea.personal, { content: `token ${KEY}` }));
    for (let i = 0; i < 3; i++) notes.push(await w.seed(lea));
    await remove();
    const first = await start();
    expect(first.body.left).toBe(keys.length + 3 - TEAM_DELETE_CHUNK);
    const second = await post(ann, "/leavers/continue", { id: first.body.id });
    expect(second.body.left).toBe(keys.length + 3 - 2 * TEAM_DELETE_CHUNK);
    expect((await through(ann, second)).body).toMatchObject({ state: "moved", moved: 3, stayed: keys.length });
    // Not picked up again each night in the place of a locker that has work left.
    expect(await pendingTeamDeletionStatement(w.env).first()).toBeNull();
    for (const id of keys) expect(await where(id)).toBe(lea.personal);
    for (const id of notes) expect(await where(id)).toBe(B);
  });
  it.each([["off", B], ["warn", null], ["block", null]] as const)("sensitive data with the check on %s", async (mode, to) => {
    await saveOrganizationSettings(w.env, w.admin.id, { SENSITIVE_CHECK: mode });
    const id = await w.seed(lea, lea.personal, { content: "card 4111 1111 1111 1111" });
    await remove(); await share();
    expect(await where(id)).toBe(to ?? lea.personal);
  });
  it("what a note said before stays in My Locker, like the trash and the skills, until the last day", async () => {
    const id = await w.seed(lea);
    await w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (1, ?, ?, 1, 'before', '[]', ?, 'rest', 'update', 5)`, id, lea.personal, lea.id);
    await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('sk', ?, 'mine', 1, 1)`, lea.personal);
    const gone = await w.seed(lea);
    await w.rest(lea, "POST", "/forget", { id: gone });
    expect(await w.rows(`SELECT 1 FROM entries_trash WHERE workspace_id = ?`, lea.personal)).toHaveLength(1);
    await remove(); await share();
    expect(await w.rows(`SELECT id FROM entries_trash WHERE workspace_id = ?`, lea.personal)).toEqual([{ id: gone }]);
    await nights();
    const left = async () => [await w.rows(`SELECT 1 FROM entry_versions WHERE workspace_id = ?`, lea.personal), await w.rows(`SELECT 1 FROM skills WHERE workspace_id = ?`, lea.personal)].map((r) => r.length);
    expect(await left()).toEqual([1, 1]);
    expect(await w.rows(`SELECT 1 FROM entry_versions WHERE workspace_id = ?`, B)).toEqual([]);
    later(MERGE_UNDO_DAYS + 1);
    await nights(4);
    expect(await left()).toEqual([0, 0]);
    expect(await where(id)).toBe(B);
    expect((await w.row(`SELECT state, detail FROM locker_moves`))).toEqual({ state: "final", detail: "{}" });
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE deleting <> ''`)).toEqual([]);
  });
  it("nothing goes under the locker's own time the first night, and it is nobody deleting many notes", async () => {
    await w.run(`UPDATE workspaces SET retention_days = 100, retention_from = 1 WHERE id = ?`, B);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('WARNINGS', ?, '', 1)`, JSON.stringify({ on: 1, kinds: { deleting: 1 } }));
    const ids: string[] = [];
    for (let i = 0; i < MANY_DELETED + 1; i++) ids.push(await w.seed(lea));
    await remove(); await share(); await nights(1);
    for (const id of ids) expect(await where(id)).toBe(B);
    const budget = { fetchesLeft: 50 };
    await drainOutbox(w.env, budget); await warnAboutOddActivity(w.env, budget);
    expect(await events("odd_activity")).toEqual([]);
  });
});

describe("a hold", () => {
  beforeEach(async () => { await turn(true); });
  it("on everything does not stop sharing, and covers the notes from then on", async () => {
    const id = await w.seed(lea);
    await remove(); await hold("all");
    const { body } = await share();
    expect(body).toMatchObject({ state: "moved", moved: 1 });
    expect(await where(id)).toBe(B);
    expect(await undo(body.id)).toMatchObject({ status: 409, body: { code: "on_hold" } });
    expect(await get(ann, `/leavers/undo?id=${body.id}`)).toMatchObject({ status: 409, body: { code: "on_hold" } });
    expect(await where(id)).toBe(B);
    // The rest of My Locker is under no hold, so the last day comes.
    expect((await post(ann, "/leavers/finish", { id: body.id })).body.state).toBe("final");
  });
  it("on everything does not stop the end either, and what a kept note said before stays", async () => {
    const id = await w.seed(lea, lea.personal, { content: "first" });
    await w.rest(lea, "POST", "/update", { id, content: "second" });
    const old = await w.rows(`SELECT id FROM entry_versions WHERE workspace_id = ?`, lea.personal);
    expect(old.length).toBeGreaterThan(0);
    await remove();
    const { body } = await share();
    await hold("all");
    expect((await through(ann, await post(ann, "/leavers/finish", { id: body.id }))).body).toMatchObject({ state: "final" });
    await nights();
    expect(await w.rows(`SELECT id FROM entry_versions WHERE workspace_id = ?`, lea.personal)).toEqual(old);
    await w.run(`UPDATE holds SET ended_at = 2`);
    await nights();
    expect(await w.rows(`SELECT id FROM entry_versions WHERE workspace_id = ?`, lea.personal)).toEqual([]);
  });
  it("on a person whose notes would leave the shared locker stops the undo, also just before the write", async () => {
    const id = await w.seed(lea); await remove();
    const { body } = await share();
    before("'as', 'undo'", () => hold("person", lea.id));
    expect((await post(ann, "/leavers/undo", { id: body.id })).status).toBe(409);
    expect(await undo(body.id)).toMatchObject({ status: 409, body: { code: "on_hold" } });
    expect(await where(id)).toBe(B);
  });
  it("on the shared locker that starts halfway through an undo stops it there, until it ends", async () => {
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK; i++) await w.seed(lea);
    await remove();
    const { body } = await share();
    expect((await post(ann, "/leavers/undo", { id: body.id })).status).toBe(202);
    await hold("locker", B);
    const there = async () => (await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, B)).length;
    const n = await there();
    expect(await post(ann, "/leavers/continue", { id: body.id })).toMatchObject({ status: 202, body: { code: "on_hold" } });
    await nights();
    expect(await there()).toBe(n);
    await w.run(`UPDATE holds SET ended_at = 2`);
    expect((await through(ann, await post(ann, "/leavers/continue", { id: body.id }))).body.state).toBe("undone");
  });
});

describe("undo", () => {
  beforeEach(async () => { await turn(true); });
  it("puts back what is still there, says what is not, and it can be shared again", async () => {
    const ids: string[] = [];
    for (let i = 0; i < TEAM_DELETE_CHUNK + 4; i++) ids.push(await w.seed(lea));
    const theirs = await w.seed(bob, B);
    await remove();
    const { body } = await share();
    await w.run(`DELETE FROM entries WHERE id = ?`, ids[0]);
    await w.run(`UPDATE entries SET workspace_id = ? WHERE id = ?`, w.team, ids[1]);
    const back = ids.length - 2;
    expect((await get(ann, `/leavers/undo?id=${body.id}`)).body).toMatchObject({ ok: true, back, gone: 1, moved_on: 1 });
    expect((await undo(body.id)).body).toMatchObject({ state: "undone", back, gone: 1, moved_on: 1 });
    expect([await where(ids[1]), await where(ids[2]), await where(theirs)]).toEqual([w.team, lea.personal, B]);
    expect(await events("leaver_locker_undone")).toMatchObject([{ actor_id: ann.id, target_user_id: lea.id, workspace_id: B, payload: { from: lea.id, teamId: B, back } }]);
    expect(await waiting()).toEqual([lea.id]);
    await nights();
    expect(await where(ids[2])).toBe(lea.personal);
    expect((await share()).body).toMatchObject({ state: "moved", moved: back });
  });
  it("only for whoever did it and manages the locker, and the install's owner", async () => {
    await w.seed(lea); await remove();
    const { body } = await share();
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, cat.id);
    expect((await post(cat, "/leavers/undo", { id: body.id })).status).toBe(404);
    expect((await get(cat, "/leavers")).body.moves).toEqual([]);
    expect((await undo(body.id, w.admin)).body.state).toBe("undone");
  });
  it("not through the routes of a merge, nor the other way round", async () => {
    await w.seed(lea); await remove();
    const { body } = await share();
    for (const path of ["continue", "undo", "finish"]) expect((await post(ann, `/moves/${path}`, { id: body.id })).status).toBe(404);
    expect((await get(ann, "/moves")).body.moves).toEqual([]);
  });
  it("not after the last day", async () => {
    await w.seed(lea); await remove();
    const { body } = await share();
    later(MERGE_UNDO_DAYS + 1);
    expect(await undo(body.id)).toMatchObject({ status: 409, body: { code: "too_late" } });
  });
  it("not while it is switched off, since the notes would be deleted", async () => {
    const id = await w.seed(lea); await remove();
    const { body } = await share();
    await turn(false);
    expect(await undo(body.id)).toMatchObject({ status: 409, body: { code: "leavers_off" } });
    expect(await get(ann, `/leavers/undo?id=${body.id}`)).toMatchObject({ status: 409, body: { code: "leavers_off" } });
    expect(await where(id)).toBe(B);
  });
  it("switched off halfway through an undo: what went back is deleted, and that was asked", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK; i++) ids.push(await w.seed(lea));
    await remove();
    const { body } = await share();
    expect((await post(ann, "/leavers/undo", { id: body.id })).status).toBe(202);
    expect(await turn(false)).toMatchObject({ status: 409, body: { code: "leavers_waiting" } });
    await turn(false, { erase: await yes() });
    expect((await through(ann, await post(ann, "/leavers/continue", { id: body.id }))).body.state).toBe("undone");
    await nights(4);
    for (const id of ids) expect(await where(id)).toBeUndefined();
  });
});

describe("what was done with a note while it was private", () => {
  beforeEach(async () => { await turn(true); });
  /** Written, changed, retagged, and shared and taken back once: three events and two old texts. */
  const lived = async () => {
    const id = await w.seed(lea, lea.personal, { content: "first draft" });
    const ok = async (path: string, body: object) => expect((await w.rest(lea, "POST", path, { id, ...body })).status, path).toBe(200);
    await ok("/update", { content: "second draft", tags: ["oldtag"] });
    await ok("/share", { team: B });
    await ok("/share", { workspace: "personal" });
    await ok("/update", { content: "what it says now", tags: ["newtag"] });
    return id;
  };
  /** Bob reads the note, and Ann the activity: everything a reader of the locker gets about it. */
  const readBy = async (id: string, moves: string[]) => {
    const entry = await w.rest(bob, "GET", `/entry?id=${id}`);
    expect(entry.body.entry.timeline.map((e: any) => e.event)).toEqual(["shared"]);
    const history = await w.mcp(bob, "history", { id });
    expect(history.ok).toBe(true);
    for (const said of [JSON.stringify(entry.body), history.text]) for (const old of ["draft", "oldtag", lea.personal]) expect(said).not.toContain(old);
    expect(history.text).not.toMatch(/updated|edited|unshared/i);
    const feed = (await get(ann, "/team/activity?limit=100")).body.events.filter((e: any) => e.entryId === id);
    expect(feed.map((e: any) => e.event)).toEqual(moves);
    expect(JSON.stringify(feed)).not.toContain(lea.personal);
  };
  it("is seen by nobody it is shared with, nor when My Locker is gone", async () => {
    const id = await lived();
    await remove(); await share();
    await readBy(id, ["shared"]);
    later(MERGE_UNDO_DAYS + 1);
    await nights(4);
    // The locker goes with the person's other rows, the events of the note stay.
    await w.run(`DELETE FROM workspaces WHERE id = ?`, lea.personal);
    expect((await w.rows(`SELECT 1 FROM entry_events WHERE entry_id = ?`, id)).length).toBeGreaterThan(4);
    await readBy(id, ["shared"]);
  });
  it("nor after an undo, their return, and a second time", async () => {
    const id = await lived();
    await remove();
    await undo((await share()).body.id);
    expect((await post(ann, "/leavers/return", { id: lea.id })).status).toBe(200);
    await put(lea, B);
    await remove(); await share();
    await readBy(id, ["shared"]);
  });
  it("nor when the locker it went to is merged into another", async () => {
    const id = await lived();
    await remove();
    await post(ann, "/leavers/finish", { id: (await share()).body.id });
    const C = "ws-third";
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Third', ?)`, C, Date.now() + 2000);
    await put(ann, C, "owner"); await put(cat, C);
    const { body: { seen } } = await get(ann, `/moves/preview?from=${B}&to=${C}`);
    let res = await post(ann, "/moves", { from: B, to: C, leave: [], seen });
    for (let i = 0; res.status === 202 && i < 9; i++) res = await post(ann, "/moves/continue", { id: res.body.id });
    expect(await where(id)).toBe(C);
    const entry = await w.rest(cat, "GET", `/entry?id=${id}`);
    // The merge of the two shared lockers brings its history, up to the day it came out of My Locker.
    expect(entry.body.entry.timeline.map((e: any) => e.event)).toEqual(["shared", "shared"]);
    expect(JSON.stringify(entry.body)).not.toMatch(/draft|oldtag/);
  });
  it("nothing is shown when there is no record of the move", async () => {
    const id = await lived();
    await remove(); await share();
    await w.run(`DELETE FROM locker_moves`);
    await readBy(id, ["shared"]);
  });
});

describe("the person comes back", () => {
  beforeEach(async () => { await turn(true); });
  it("before it was turned into anything: it is theirs again, with no old way in", async () => {
    const id = await w.seed(lea);
    await w.run(`UPDATE users SET role = 'admin', default_share = 'company' WHERE id = ?`, lea.id);
    await remove();
    expect((await post(ann, "/leavers/return", { id: lea.id })).body).toEqual({ ok: true, id: lea.id });
    expect(await w.row(`SELECT removed_at, role, suspended, default_share FROM users WHERE id = ?`, lea.id)).toEqual({ removed_at: null, role: "member", suspended: 0, default_share: "" });
    expect((await w.rest(lea, "GET", "/list")).status).toBe(401);
    expect((await get(lea, "/list")).body.map((e: any) => e.id)).toEqual([id]);
    expect((await w.rows(`SELECT workspace_id AS ws FROM memberships WHERE user_id = ?`, lea.id)).map((m: any) => m.ws).sort()).toEqual([lea.personal, w.team].sort());
    expect(await events("leaver_returned")).toMatchObject([{ actor_id: ann.id, target_user_id: lea.id }]);
    expect(await waiting()).toEqual([]);
    await nights();
    expect(await where(id)).toBe(lea.personal);
  });
  it("after: the shared notes stay shared, the rest is theirs, and it cannot be taken back", async () => {
    const [id, kept] = [await w.seed(lea), await w.seed(lea, lea.personal, { content: `token ${KEY}` })];
    await remove();
    const { body } = await share();
    expect((await post(ann, "/leavers/return", { id: lea.id })).status).toBe(200);
    expect((await get(ann, "/leavers")).body.moves).toMatchObject([{ id: body.id, state: "final", can_undo: false }]);
    expect(await undo(body.id)).toMatchObject({ status: 409 });
    later(MERGE_UNDO_DAYS + 1);
    await nights();
    expect([await where(id), await where(kept)]).toEqual([B, lea.personal]);
  });
  it("nothing from before the removal works after it: keys, AI apps, sessions, invitations", async () => {
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, lea.id);
    const key = (await post(lea, "/script-keys", { name: "k", scopes: ["read"], locker: "personal", days: 30 })).body.key;
    const backup = (await post(lea, "/export-tokens", { name: "b", teams: [B] })).body.token;
    const session = (await createSession(w.env, lea.id, "oidc"))!.cookie.split(";")[0];
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk', 'c', ?, 'h', 'k', 0, 'n', 1)`, lea.id);
    await w.run(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) VALUES ('for', ?1, 'x', 9e15), ('by', 'x', ?1, 9e15)`, lea.id);
    await w.run(`INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, created_at) VALUES ('d', ?, 'e', '{}', 1)`, lea.personal);
    await w.env.OAUTH_KV.put(`grant:${lea.id}:g1`, JSON.stringify({ id: "g1", clientId: "c", userId: lea.id, scope: [], metadata: {}, createdAt: 1 }));
    const hash = (await w.row(`SELECT token_hash AS h FROM users WHERE id = ?`, lea.id))!.h as string;
    const signedInAt = Date.now() - 1;
    const works = async () => ({
      key: (await w.send("GET", "/list", { Authorization: `Bearer ${key}` })).status,
      backup: (await w.send("GET", "/export", { Authorization: `Bearer ${backup}` })).status,
      token: (await w.rest(lea, "GET", "/list")).status,
      session: (await w.send("GET", "/list", { Cookie: session, "X-SB-Session": "1" })).status,
      // An AI app approved with single sign-on, a token, a passkey, and one from before those were written down.
      apps: [await resolveIdentityByUserId(w.env, lea.id, 0, undefined, undefined, undefined, signedInAt), await resolveIdentityByUserId(w.env, lea.id, undefined, undefined, hash, undefined, signedInAt),
        await resolveIdentityByUserId(w.env, lea.id, undefined, undefined, undefined, "pk", signedInAt), await resolveIdentityByUserId(w.env, lea.id, undefined, undefined, undefined, undefined, 0),
        await resolveIdentityByUserId(w.env, lea.id, undefined, undefined, undefined, undefined, signedInAt)].map((i) => !!i),
    });
    expect(await works()).toEqual({ key: 200, backup: 200, token: 200, session: 200, apps: [true, true, true, true, true] });
    await remove();
    expect(await w.rows(`SELECT 1 FROM export_tokens WHERE revoked_at IS NULL`)).toEqual([]);
    const none = { key: 401, backup: 401, token: 401, session: 401, apps: [false, false, false, false, false] };
    expect(await works()).toEqual(none);
    // As one that a version before this one left.
    await w.run(`UPDATE export_tokens SET revoked_at = NULL`);
    expect((await post(ann, "/leavers/return", { id: lea.id })).status).toBe(200);
    expect(await works()).toEqual(none);
    for (const table of ["passkeys", "sign_in_invites", "push_subscriptions"]) expect(await w.rows(`SELECT 1 FROM ${table}`), table).toEqual([]);
    expect((await w.env.OAUTH_KV.list({ prefix: `grant:${lea.id}` })).keys).toEqual([]);
    // Nor once they have new ways in: the same sign-in linked again, a new passkey and a new token.
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, ?2)`, lea.id, Date.now());
    await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk2', 'c2', ?, 'h', 'k', 0, 'n', 1)`, lea.id);
    await w.run(`UPDATE users SET token_hash = 'new' WHERE id = ?`, lea.id);
    expect(await works()).toEqual(none);
    // One approved after the return is no old one.
    expect(await resolveIdentityByUserId(w.env, lea.id, undefined, undefined, undefined, undefined, Date.now() + 1)).toBeTruthy();
  });
  it("mail from before the removal that had not left is dropped", async () => {
    const queue = (id: string, channel: string, target: string) => w.run(
      `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at) VALUES (?1, ?1, ?2, ?3, '{}', 'pending', 9e15, 1)`, id, channel, target);
    await queue("m1", "email", lea.id); await queue("m2", "email", bob.id);
    await queue("f1", "fanout", JSON.stringify({ userIds: [lea.id, bob.id] })); await queue("f2", "fanout", JSON.stringify({ teamId: B })); await queue("f3", "fanout", "odd");
    await turn(true); await remove();
    await post(ann, "/leavers/return", { id: lea.id });
    expect(await w.rows(`SELECT id, status, target FROM notification_outbox WHERE id IN ('m1', 'm2', 'f1', 'f2', 'f3') ORDER BY id`)).toEqual([
      { id: "f1", status: "pending", target: JSON.stringify({ userIds: [bob.id] }) }, { id: "f2", status: "pending", target: JSON.stringify({ teamId: B }) }, { id: "f3", status: "pending", target: "odd" },
      { id: "m1", status: "dropped", target: lea.id }, { id: "m2", status: "pending", target: bob.id },
    ]);
  });
  it("not while a locker they were deleting is not done, whose notes would go to them", async () => {
    await remove();
    await w.run(`UPDATE workspaces SET deleting = json_object('to', 'authors', 'by', ?, 'nonce', 'n', 'at', 1) WHERE id = ?`, lea.id, B);
    expect(await post(ann, "/leavers/return", { id: lea.id })).toMatchObject({ status: 409, body: { code: "team_busy" } });
    // A merge of theirs that is done and only waits is no reason.
    await w.run(`UPDATE workspaces SET deleting = json_set(deleting, '$.rest', 1, '$.until', 9e15) WHERE id = ?`, B);
    expect((await post(ann, "/leavers/return", { id: lea.id })).status).toBe(200);
  });
  it("not while the notes are moving", async () => {
    for (let i = 0; i < TEAM_DELETE_CHUNK + 1; i++) await w.seed(lea);
    await remove(); await start();
    expect(await post(ann, "/leavers/return", { id: lea.id })).toMatchObject({ status: 409, body: { code: "team_busy" } });
  });
  it("not somebody whose My Locker was not kept", async () => {
    await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, cat.id);
    expect((await post(ann, "/leavers/return", { id: cat.id })).status).toBe(404);
  });
});
