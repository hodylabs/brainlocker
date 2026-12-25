/**
 * Skills in GET /export and POST /import, through the real Worker and real SQL. Everything in a file is what
 * somebody could have typed into it: a restore never puts a skill in use that this person could not publish alone.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";
import { importSkillsPage } from "../../src/skills/backup";
import { resolveConfig } from "../../src/config";
import { skillHash } from "../../src/skills/skill-md";

type Who = { id: string; token: string; personal: string };
let w: ApprovalTeam;
beforeEach(async () => { w = await makeApprovalTeam(); await w.setMode("open"); });
afterEach(() => w.close());

const T = 1_700_000_000_000;
const version = async (name: string, over: Record<string, any> = {}) => {
  const v = { number: 1, description: "How we do it", text: "Step one.\n", state: "published", base_version: 0, author: "Somebody", created_at: T,
    decided_by: null, decided_at: T, reason: null, ...over };
  return { hash: await skillHash({ name, description: v.description, text: v.text }), ...v };
};
const skill = async (id: string, name: string, workspace_id: string, versions?: any[], over: Record<string, any> = {}) =>
  ({ id, workspace_id, name, created_at: T, updated_at: T, archived_at: null, off_for_me: false, versions: versions ?? [await version(name)], ...over });
const file = (skills: any[], over: Record<string, any> = {}) => ({ version: 3, entries: [], edges: [], projects: [], teams: [{ id: w.team, name: "Company" }], skills, ...over });
const restore = (who: Who, body: any, query = "restore_teams=1") => w.signedIn(who, "POST", `/import?${query}`, body);
const states = (id: string) => w.rows(`SELECT number, state, author_id, decided_by FROM skill_versions WHERE skill_id = ? ORDER BY number`, id);
/** Gina is the only one left who may approve in the company locker. */
const ginaAlone = async () => { await w.setRole(w.eli, "member"); await w.setRole(w.admin, "member"); await w.run(`UPDATE users SET role = 'member' WHERE id = ?`, w.admin.id); };
/** A skill already in the database, as the service leaves it. */
const put = async (s: any, author: string, decidedBy: string | null = null) => {
  await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at, archived_at) VALUES (?, ?, ?, ?, ?, ?)`, s.id, s.workspace_id, s.name, s.created_at, s.updated_at, s.archived_at);
  for (const v of s.versions) {
    await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, base_version, author_id, created_at, decided_by, decided_at, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      s.id, v.number, v.description, v.text, v.hash, v.state, v.base_version, author, v.created_at, decidedBy, v.decided_at, v.reason);
  }
};

describe("GET /export", () => {
  it("has every skill this person can read, with versions, names and their own switch", async () => {
    await put(await skill("s1", "deploy", w.team, [await version("deploy", { state: "replaced" }), await version("deploy", { number: 2, text: "Two.\n" })]), w.sam.id, w.gina.id);
    await put(await skill("s2", "mine", w.sam.personal, undefined, { archived_at: T }), w.sam.id);
    await put(await skill("s3", "hers", w.gina.personal), w.gina.id);
    await w.run(`INSERT INTO skills_off (user_id, skill_id) VALUES (?, 's1')`, w.sam.id);
    const { body } = await w.signedIn(w.sam, "GET", "/export");
    expect(body.version).toBe(3);
    const found = Object.fromEntries(body.skills.map((s: any) => [s.id, s]));
    expect(Object.keys(found).sort()).toEqual(["s1", "s2"]);
    expect(found.s1).toMatchObject({ workspace_id: w.team, name: "deploy", archived_at: null, off_for_me: true });
    expect(found.s1.versions).toMatchObject([
      { number: 1, state: "replaced", author: "Sam Cole", decided_by: "Gina Park" }, { number: 2, state: "published", text: "Two.\n", created_at: T },
    ]);
    expect(found.s2).toMatchObject({ archived_at: T, off_for_me: false });
    expect((await w.signedIn(w.gina, "GET", "/export")).body.skills.find((s: any) => s.id === "s1").off_for_me).toBe(false);
  });

  it("gives a draft only to its author, and a waiting text only to its author and those who may approve", async () => {
    const lena = await w.person("Lena");
    await put(await skill("s1", "deploy", w.team, [await version("deploy", { state: "waiting" }), await version("deploy", { number: 2, text: "Draft.\n", state: "draft" })]), w.sam.id);
    const seen = async (who: Who) => (await w.signedIn(who, "GET", "/export")).body.skills.flatMap((s: any) => s.versions.map((v: any) => v.state));
    expect(await seen(w.sam)).toEqual(["waiting", "draft"]);
    expect(await seen(w.gina)).toEqual(["waiting"]);
    expect(await seen(lena)).toEqual([]);
    // An AI app may hold this token, and must not read what nobody approved.
    expect((await w.rest(w.gina, "GET", "/export")).body.skills).toEqual([]);
  });

  it("gives a token, a key or an export token no draft, waiting or refused text, its own author's included, and counts them", async () => {
    await put(await skill("s1", "deploy", w.team, [
      await version("deploy", { state: "replaced" }), await version("deploy", { number: 2, text: "Two.\n" }), await version("deploy", { number: 3, text: "SECRET refused\n", state: "refused" }),
      await version("deploy", { number: 4, text: "SECRET waiting\n", state: "waiting" }), await version("deploy", { number: 5, text: "SECRET draft\n", state: "draft" }),
    ]), w.sam.id, w.gina.id);
    await put(await skill("s2", "only-a-draft", w.sam.personal, [await version("only-a-draft", { state: "draft" })]), w.sam.id);
    const key = (await w.signedIn(w.sam, "POST", "/script-keys", { name: "k", scopes: ["read", "export"], locker: "all" })).body.key;
    const byKey = await w.send("GET", "/export", { Authorization: `Bearer ${key}` });
    for (const { status, body } of [await w.rest(w.sam, "GET", "/export"), byKey]) {
      expect(status).toBe(200);
      expect(body.skills.map((s: any) => [s.id, s.versions.map((v: any) => v.state)])).toEqual([["s1", ["replaced", "published"]]]);
      expect(JSON.stringify(body)).not.toMatch(/SECRET|only-a-draft/);
      expect(body.skill_versions_left_out).toBe(4);
    }
    // For a daily copy in git: only the number of what waits or was refused.
    const { token } = (await w.rest(w.admin, "POST", "/export-tokens", { name: "b", teams: [w.team] })).body;
    const { body: copy } = await w.send("GET", "/export", { Authorization: `Bearer ${token}` });
    expect(copy.skills.map((s: any) => [s.id, s.versions.map((v: any) => v.state)])).toEqual([["s1", ["replaced", "published"]]]);
    expect(JSON.stringify(copy)).not.toContain("SECRET");
    expect(copy.skill_versions_left_out).toBe(2);
    const mine = (await w.signedIn(w.sam, "GET", "/export")).body;
    expect(mine.skills.flatMap((s: any) => s.versions)).toHaveLength(6);
    expect(mine.skill_versions_left_out).toBe(0);
    // What waits or was refused, for someone who may approve. Sam's draft is not mentioned to anybody else.
    expect((await w.rest(w.gina, "GET", "/export")).body.skill_versions_left_out).toBe(2);
    expect((await w.signedIn(w.gina, "GET", "/export")).body.skill_versions_left_out).toBe(0);
    expect((await w.rest(await w.person("Lena"), "GET", "/export")).body.skill_versions_left_out).toBe(0);
  });

  it("leaves out a closed locker", async () => {
    await put(await skill("s1", "deploy", w.team), w.sam.id);
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_at, updated_by) VALUES ('COMPANY_LOCKER', 'off', 1, 'x')`);
    expect((await w.signedIn(w.sam, "GET", "/export")).body.skills).toEqual([]);
  });
});

describe("a round trip", () => {
  it("brings My Locker back as it was: versions, states, dates, archive and off for me", async () => {
    const s = await skill("s1", "deploy", w.sam.personal, [
      await version("deploy", { state: "replaced" }), await version("deploy", { number: 2, text: "Two.\n", decided_at: T + 5 }), await version("deploy", { number: 4, text: "Four.\n", state: "draft", base_version: 2, decided_at: null }),
    ]);
    await put(s, w.sam.id);
    await put(await skill("s2", "old", w.sam.personal, undefined, { archived_at: T + 9 }), w.sam.id);
    await w.run(`INSERT INTO skills_off (user_id, skill_id) VALUES (?, 's1')`, w.sam.id);
    const backup = (await w.signedIn(w.sam, "GET", "/export")).body;
    const dump = async () => [await w.rows(`SELECT id, workspace_id, name, created_at, updated_at, archived_at FROM skills ORDER BY id`), await w.rows(`SELECT * FROM skill_versions ORDER BY skill_id, number`), await w.rows(`SELECT * FROM skills_off`)];
    const before = await dump();
    await w.run(`DELETE FROM skills`);
    expect(await w.rows(`SELECT * FROM skill_versions`)).toEqual([]);

    const { status, body } = await restore(w.sam, backup);
    expect(status).toBe(200);
    expect(body).toMatchObject({ skills_imported: 2, skills_unpublished: 0, remaining_skills: 0, next_skill_offset: 2 });
    expect(await dump()).toEqual(before);

    // Twice: nothing changes, and nothing is said to be new.
    expect((await restore(w.sam, backup)).body).toMatchObject({ skills_imported: 0, skills_present: 2, skills_failed: 0 });
    expect(await dump()).toEqual(before);
  });

  it("goes back into the shared locker, in use only when nobody else could approve it", async () => {
    const s = await skill("s1", "deploy", w.team, [await version("deploy", { state: "replaced" }), await version("deploy", { number: 2, text: "Two.\n", decided_by: "Eli Ross" })]);
    await ginaAlone();
    expect((await restore(w.gina, file([s]))).body).toMatchObject({ skills_imported: 1, skills_unpublished: 0 });
    expect(await w.rows(`SELECT workspace_id FROM skills`)).toEqual([{ workspace_id: w.team }]);
    expect(await states("s1")).toMatchObject([{ state: "replaced", decided_by: null }, { state: "published", author_id: w.gina.id, decided_by: null }]);

    await w.run(`DELETE FROM skills`);
    await w.setRole(w.eli, "approver");
    expect((await restore(w.gina, file([s]))).body).toMatchObject({ skills_imported: 1, skills_unpublished: 1, skill_versions_left_out: 1 });
    expect(await states("s1")).toMatchObject([{ number: 2, state: "waiting", author_id: w.gina.id }]);
  });

  it("does not put it in use when somebody who may approve arrives just before the write", async () => {
    await ginaAlone();
    const gina = await w.as(w.gina);
    const batch = w.env.DB.batch.bind(w.env.DB);
    let first = true;
    w.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
      if (first) { first = false; await w.setRole(w.eli, "approver"); }
      return batch(statements);
    }) as typeof w.env.DB.batch;
    const counts = await importSkillsPage(w.env, gina, [await skill("s1", "deploy", w.team)], () => w.team, () => false, await resolveConfig(w.env), []);
    expect(counts).toMatchObject({ skills_imported: 1, skills_unpublished: 1 });
    expect(await states("s1")).toMatchObject([{ state: "draft" }]);
  });

  it("goes on page by page", async () => {
    const skills = await Promise.all(Array.from({ length: 12 }, (_, i) => skill(`s${i}`, `skill-${i}`, w.sam.personal)));
    const first = (await restore(w.sam, file(skills))).body;
    expect(first).toMatchObject({ skills_imported: 10, next_skill_offset: 10, remaining_skills: 2 });
    expect((await restore(w.sam, file(skills), "restore_teams=1&skill_offset=10")).body).toMatchObject({ skills_imported: 2, skills_present: 0, remaining_skills: 0 });
  });
});

describe("a changed file", () => {
  it("cannot mark a waiting skill as published, or as approved by somebody", async () => {
    const forged = await skill("s1", "deploy", w.team, [await version("deploy", { state: "published", author: "Sam Cole", decided_by: "Eli Ross" })]);
    for (const who of [w.sam, w.gina]) {
      await w.run(`DELETE FROM skills`);
      expect((await restore(who, file([forged]))).body).toMatchObject({ skills_imported: 1, skills_unpublished: 1 });
      // The person who restored it is the author, so they cannot approve it themselves either.
      expect(await states("s1")).toEqual([{ number: 1, state: "waiting", author_id: who.id, decided_by: null }]);
    }
    const [event] = await w.rows(`SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = 'skill_from_backup' AND actor_id = ?`, w.gina.id);
    expect(event.workspace_id).toBe(w.team);
    expect(JSON.parse(event.payload)).toEqual({ teamId: w.team, skill: "deploy", in_use: false, file_author: "Sam Cole", file_approved_by: "Eli Ross" });
    expect(event.payload).not.toContain("Step one");
  });

  it("does not put a text in use that is not the one its hash was made for", async () => {
    const s = await skill("s1", "deploy", w.sam.personal, [{ ...(await version("deploy")), text: "Something else.\n" }]);
    expect((await restore(w.sam, file([s]))).body).toMatchObject({ skills_imported: 1, skills_unpublished: 1 });
    expect(await w.rows(`SELECT state, hash FROM skill_versions`)).toEqual([{ state: "draft", hash: await skillHash({ name: "deploy", description: "How we do it", text: "Something else.\n" }) }]);
  });

  it("cannot bring a made-up history into a shared locker: only the newest text comes back, to be approved", async () => {
    const forged = await skill("s1", "deploy", w.team, [
      await version("deploy", { state: "replaced", author: "Eli Ross", decided_by: "Gina Park" }), await version("deploy", { number: 2, text: "Two.\n", state: "refused", reason: "Gina said no" }),
      await version("deploy", { number: 3, text: "Three.\n", decided_by: "Eli Ross" }), await version("deploy", { number: 4, text: "Four.\n", state: "draft" }),
    ]);
    for (const who of [w.sam, w.gina]) {
      await w.run(`DELETE FROM skills`);
      const { body } = await restore(who, file([forged]));
      expect(body).toMatchObject({ skills_imported: 1, skills_unpublished: 1, skill_versions_left_out: 3 });
      expect(body.results).toMatchObject([{ skill: "deploy", status: "imported", detail: "Versions left out: 3" }]);
      expect(await states("s1")).toEqual([{ number: 3, state: "waiting", author_id: who.id, decided_by: null }]);
    }
    // Never sent, or archived: a draft, not a request.
    await restore(w.sam, file([await skill("s2", "never-sent", w.team, [await version("never-sent", { state: "replaced" }), await version("never-sent", { number: 2, state: "draft" })]), await skill("s3", "old", w.team, undefined, { archived_at: T })]));
    expect([...await states("s2"), ...await states("s3")].map(v => v.state)).toEqual(["draft", "draft"]);
  });

  it("holds every version to its hash, not only the one in use", async () => {
    const changed = async (over: Record<string, any>) => ({ ...(await version("deploy", over)), text: "Changed afterwards.\n" });
    const history = [await version("deploy", { state: "replaced" }), await changed({ number: 2, state: "replaced" }), await changed({ number: 3, state: "refused" }), await version("deploy", { number: 4, text: "Four.\n" })];
    const { body } = await restore(w.sam, file([await skill("s1", "deploy", w.sam.personal, history)]));
    expect(body).toMatchObject({ skills_unpublished: 0, skill_versions_left_out: 1 });
    expect(await states("s1")).toMatchObject([{ number: 1, state: "replaced" }, { number: 3, state: "draft" }, { number: 4, state: "published" }]);
    await restore(w.sam, file([await skill("s2", "other", w.team, [{ ...(await version("other", { state: "waiting" })), text: "Changed.\n" }])]));
    expect(await states("s2")).toMatchObject([{ state: "draft" }]);
  });

  it("brings back the version in use and the newest others of a very long history", async () => {
    const long = await Promise.all(Array.from({ length: 150 }, (_, i) => version("deploy", { number: i + 1, state: i ? "refused" : "published" })));
    expect((await restore(w.sam, file([await skill("s1", "deploy", w.sam.personal, long)]))).body).toMatchObject({ skills_imported: 1, skill_versions_left_out: 50 });
    const kept = await states("s1");
    expect(kept).toHaveLength(100);
    expect(kept.slice(0, 2)).toMatchObject([{ number: 1, state: "published" }, { number: 52 }]);
  });

  it("does not make a draft of an older version look current", async () => {
    const s = await skill("s1", "deploy", w.sam.personal, [await version("deploy", { state: "replaced" }), await version("deploy", { number: 2 }), await version("deploy", { number: 3, text: "Three.\n", state: "draft", base_version: 1 })]);
    await restore(w.sam, file([s]));
    expect(await w.rows(`SELECT base_version FROM skill_versions WHERE state = 'draft'`)).toEqual([{ base_version: 0 }]);
  });

  it("writes nothing at all when it names a locker this person may not add to", async () => {
    await w.setMode("approvers");
    const answer = await restore(w.sam, file([await skill("s1", "mine", w.sam.personal), await skill("s2", "deploy", w.team)]));
    expect(answer.status).toBe(403);
    expect(await w.rows(`SELECT * FROM skills`)).toEqual([]);
  });

  it("puts a skill of an unknown locker in My Locker, and as a draft when that was a shared one", async () => {
    const other = await skill("s1", "deploy", "somebody-elses-locker");
    const { body } = await restore(w.sam, file([other], { teams: [{ id: "somebody-elses-locker", name: "Other" }] }));
    expect(body).toMatchObject({ skills_imported: 1, skills_unpublished: 1, redirected_to_personal: 1 });
    expect(await w.rows(`SELECT workspace_id FROM skills`)).toEqual([{ workspace_id: w.sam.personal }]);
    expect(await states("s1")).toMatchObject([{ state: "draft" }]);
  });

  it("leaves the skill that already has the name alone", async () => {
    await put(await skill("here", "deploy", w.sam.personal, undefined, { archived_at: T }), w.sam.id);
    const { body } = await restore(w.sam, file([await skill("s1", "deploy", w.sam.personal), await skill("s2", "other", w.sam.personal), await skill("s3", "other", w.sam.personal)]));
    expect(body).toMatchObject({ skills_imported: 1, skills_name_taken: 2 });
    expect((await w.rows(`SELECT id FROM skills ORDER BY id`)).map(r => r.id)).toEqual(["here", "s2"]);
  });

  it("goes on after a damaged skill, and skips one that holds a key", async () => {
    const p = w.sam.personal;
    const bad = [null, 7, {}, await skill("b1", "Not A Name", p), await skill("b2", "no-versions", p, []), await skill("b3", "twice", p, [await version("twice"), await version("twice", { number: 2 })]),
      await skill("b4", "state", p, [await version("state", { state: "approved" })]), await skill("b5", "long", p, [await version("long", { text: "x".repeat(33 * 1024) })])];
    const secret = await skill("k", "key", p, [await version("key", { text: `Use AKIA${"ABCDEFGHIJKLMNOP"} here.\n` })]);
    const { status, body } = await restore(w.sam, file([await skill("a", "first", p), ...bad, await skill("z", "last", p)]));
    expect(status).toBe(200);
    expect(body).toMatchObject({ skills_imported: 2, skills_failed: bad.length });
    expect((await restore(w.sam, file([secret]))).body).toMatchObject({ skills_imported: 0, skills_skipped_credential: 1 });
    // Only the name of an app is no reason to lose the skill.
    const app = await skill("n", "named", w.sam.personal, [await version("named", { client: `AKIA${"ABCDEFGHIJKLMNOP"}` })]);
    expect((await restore(w.sam, file([app]))).body).toMatchObject({ skills_imported: 1, skills_skipped_credential: 0 });
    expect(await w.rows(`SELECT client FROM skill_versions WHERE skill_id = 'n'`)).toEqual([{ client: "an AI app" }]);
    await w.run(`DELETE FROM skill_versions WHERE skill_id = 'n'`); await w.run(`DELETE FROM skills WHERE id = 'n'`);
    expect((await w.rows(`SELECT id FROM skills ORDER BY id`)).map(r => r.id)).toEqual(["a", "z"]);
    expect(await w.rows(`SELECT DISTINCT skill_id FROM skill_versions ORDER BY 1`)).toHaveLength(2);
  });
});

describe("who and how much", () => {
  it("leaves nothing about My Locker where the owner reads", async () => {
    await restore(w.sam, file([await skill("s1", "private-thing", w.sam.personal), await skill("s2", "deploy", w.team)]));
    expect(await w.rows(`SELECT id FROM skills`)).toHaveLength(2);
    const feed = JSON.stringify((await w.signedIn(w.admin, "GET", "/team/activity?limit=100")).body);
    expect(feed).toContain("skill_from_backup");
    expect(feed).not.toContain("private-thing");
    expect(feed).not.toContain(w.sam.personal);
    expect(await w.rows(`SELECT workspace_id FROM admin_events WHERE event LIKE '%skill%'`)).toEqual([{ workspace_id: w.team }]);
  });

  it("keeps a draft that comes back out of the activity log, as saving one is", async () => {
    await restore(w.sam, file([await skill("s1", "my-own-idea", w.team, [await version("my-own-idea", { state: "draft" })])]));
    expect((await states("s1")).map(v => v.state)).toEqual(["draft"]);
    expect(JSON.stringify((await w.signedIn(w.admin, "GET", "/team/activity?limit=100")).body)).not.toContain("my-own-idea");
  });

  it("refuses a closed locker as a whole", async () => {
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_at, updated_by) VALUES ('COMPANY_LOCKER', 'off', 1, 'x')`);
    expect((await restore(w.gina, file([await skill("s1", "deploy", w.team)]))).status).toBeGreaterThanOrEqual(400);
    expect(await w.rows(`SELECT * FROM skills`)).toEqual([]);
  });

  it("does not land in a locker that closes, or that the person leaves, just before the write", async () => {
    const sam = await w.as(w.sam);
    for (const change of [`UPDATE memberships SET user_id = 'gone' WHERE user_id = '${w.sam.id}' AND workspace_id = '${w.team}'`, `INSERT OR REPLACE INTO sign_in_state (name, value, updated_at, updated_by) VALUES ('COMPANY_LOCKER', 'off', 1, 'x')`]) {
      await w.run(change);
      const counts = await importSkillsPage(w.env, sam, [await skill("s1", "deploy", w.team)], () => w.team, () => false, await resolveConfig(w.env), []);
      expect(counts).toMatchObject({ skills_imported: 0, skills_failed: 1 });
      await w.run(`UPDATE memberships SET user_id = ? WHERE user_id = 'gone'`, w.sam.id);
    }
    expect(await w.rows(`SELECT * FROM skill_versions`)).toEqual([]);
  });

  it("does not land when the person is suspended just before the write", async () => {
    const sam = await w.as(w.sam);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.sam.id);
    for (const ws of [w.team, w.sam.personal]) {
      const counts = await importSkillsPage(w.env, sam, [await skill("s1", "deploy", ws)], () => ws, () => false, await resolveConfig(w.env), []);
      expect(counts).toMatchObject({ skills_imported: 0, skills_failed: 1 });
    }
    expect(await w.rows(`SELECT * FROM skills`)).toEqual([]);
  });

  it("writes no skill for a token, and still brings the notes back", async () => {
    const note = { id: "n1", content: "A note", tags: [], source: "test", created_at: T };
    const { status, body } = await w.rest(w.sam, "POST", "/import", file([await skill("s1", "deploy", w.sam.personal)], { entries: [note] }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ imported: 1, skills_imported: 0, skills_need_sign_in: 1, remaining_skills: 0 });
    expect(await w.rows(`SELECT * FROM skills`)).toEqual([]);
  });

  it("puts no more than 100 in use in a locker", async () => {
    for (let i = 0; i < 99; i++) await put(await skill(`h${i}`, `here-${i}`, w.sam.personal), w.sam.id);
    const { body } = await restore(w.sam, file([await skill("s1", "one", w.sam.personal), await skill("s2", "two", w.sam.personal)]));
    expect(body).toMatchObject({ skills_imported: 2, skills_unpublished: 1 });
    expect([...await states("s1"), ...await states("s2")].map(v => v.state)).toEqual(["published", "draft"]);
  });

  it("keeps the drafts that fit, says how many did not, and brings those back later", async () => {
    for (let i = 0; i < 19; i++) await put(await skill(`h${i}`, `here-${i}`, w.sam.personal, [await version(`here-${i}`, { state: "draft" })]), w.sam.id);
    const draft = (name: string) => version(name, { state: "draft" });
    const body = file([
      await skill("s1", "one", w.sam.personal, [await draft("one")]), await skill("s2", "two", w.sam.personal, [await draft("two")]),
      // In use, with a draft beside it: it is in use again without the draft.
      await skill("s3", "three", w.sam.personal, [await version("three"), await version("three", { number: 2, state: "draft", base_version: 1 })]),
    ]);
    const first = (await restore(w.sam, body)).body;
    expect(first).toMatchObject({ skills_imported: 2, skills_drafts_full: 2, skill_versions_left_out: 0, skills_failed: 0, skills_unpublished: 0 });
    expect(JSON.stringify(first)).toContain("drafts_full");
    expect([await states("s1"), await states("s2"), await states("s3")].map(s => s.map(v => v.state))).toEqual([["draft"], [], ["published"]]);
    await w.run(`DELETE FROM skills WHERE id = 'h0'`);
    // Room for one: the skill that is here still says that its draft is not.
    expect((await restore(w.sam, body)).body).toMatchObject({ skills_imported: 1, skills_present: 2, skills_drafts_full: 1 });
    await w.run(`DELETE FROM skills WHERE id = 'h1'`);
    expect((await restore(w.sam, body)).body).toMatchObject({ skills_imported: 1, skills_present: 2, skills_drafts_full: 0 });
    expect(await states("s3")).toMatchObject([{ number: 1, state: "published" }, { number: 2, state: "draft", author_id: w.sam.id, decided_by: null }]);
    expect(await w.rows(`SELECT text, base_version FROM skill_versions WHERE skill_id = 's3' AND state = 'draft'`)).toEqual([{ text: "Step one.\n", base_version: 1 }]);
    const done = await w.rows(`SELECT * FROM skill_versions ORDER BY skill_id, number`);
    expect((await restore(w.sam, body)).body).toMatchObject({ skills_imported: 0, skills_present: 3, skills_drafts_full: 0 });
    expect(await w.rows(`SELECT * FROM skill_versions ORDER BY skill_id, number`)).toEqual(done);
  });

  it("adds a missing draft only to the same skill as it was in the file, and overwrites nothing", async () => {
    const p = w.sam.personal;
    const live = await version("deploy"), draft = await version("deploy", { number: 2, text: "Draft.\n", state: "draft", base_version: 1 });
    const body = file([await skill("s1", "deploy", p, [live, draft])]);
    const here: [string, any[], Record<string, any>][] = [
      ["a draft of their own", [live, { ...draft, text: "Newer draft.\n" }], {}],
      ["one of their own that waits", [live, { ...draft, state: "waiting" }], {}],
      ["a newer version in use", [{ ...live, state: "replaced" }, await version("deploy", { number: 2, text: "Newer.\n" })], {}],
      ["another text in use under the same number", [await version("deploy", { text: "Other.\n" })], {}],
      ["nothing in use", [{ ...live, state: "replaced" }], {}],
      ["the skill archived", [live], { archived_at: T }],
      ["the skill in another locker", [live], { workspace_id: w.team }],
    ];
    for (const [why, versions, over] of here) {
      await w.run(`DELETE FROM skills`);
      await put(await skill("s1", "deploy", p, versions, over), w.sam.id);
      const before = await w.rows(`SELECT * FROM skill_versions ORDER BY number`);
      expect((await restore(w.sam, body)).body, why).toMatchObject({ skills_imported: 0, skills_present: 1, skills_drafts_full: 0 });
      expect(await w.rows(`SELECT * FROM skill_versions ORDER BY number`), why).toEqual(before);
    }
    // A number that is taken by now, here by one that was refused, is not used again.
    await w.run(`DELETE FROM skills`);
    await put(await skill("s1", "deploy", p, [live, { ...draft, text: "Refused.\n", state: "refused" }]), w.sam.id);
    expect((await restore(w.sam, body)).body).toMatchObject({ skills_imported: 1, skills_present: 0 });
    expect(await w.rows(`SELECT number, state, text FROM skill_versions ORDER BY number`)).toMatchObject([{ number: 1 }, { number: 2, text: "Refused.\n" }, { number: 3, state: "draft", text: "Draft.\n" }]);
  });

  it("carries the name of the AI app that wrote a version, out and back in, and cleans it: a file can say anything", async () => {
    await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('s1', ?, 'deploy', 1, 1)`, w.sam.personal);
    for (const [n, state, client] of [[1, "replaced", ""], [2, "published", "Claude"], [3, "draft", "Cursor"]]) {
      await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, base_version, author_id, client, created_at) VALUES ('s1', ?, 'd', ?, ?, ?, 2, ?, ?, 1)`,
        n, `Text ${n}.`, await skillHash({ name: "deploy", description: "d", text: `Text ${n}.` }), state, w.sam.id, client);
    }
    const clients = async () => (await w.rows(`SELECT client FROM skill_versions ORDER BY skill_id, number`)).map(v => v.client);
    const saved = (await w.signedIn(w.sam, "GET", "/export")).body;
    expect(saved.skills[0].versions.map((v: any) => v.client)).toEqual(["", "Claude", "Cursor"]);
    // Only the draft is missing, then all of it is.
    await w.run(`DELETE FROM skill_versions WHERE state = 'draft'`);
    await restore(w.sam, saved);
    expect(await clients()).toEqual(["", "Claude", "Cursor"]);
    await w.run(`DELETE FROM skill_versions`); await w.run(`DELETE FROM skills`);
    await restore(w.sam, saved);
    expect(await clients()).toEqual(["", "Claude", "Cursor"]);

    const odd = [`<img src=x>\n\u202eApp ${"x".repeat(200)}`, 7, undefined].map(async (client, i) => skill(`o${i}`, `odd-${i}`, w.sam.personal, [await version(`odd-${i}`, { client })]));
    expect((await restore(w.sam, file(await Promise.all(odd)))).body).toMatchObject({ skills_imported: 3 });
    const [dirty, ...none] = (await clients()).slice(0, 3);
    expect(dirty).toMatch(/^img src=xApp x+$/);
    expect(dirty.length).toBeLessThanOrEqual(48);
    expect(none).toEqual(["", ""]);
  });

  it("does not add a missing draft for a person who may no longer write there, or in a shared locker others approve", async () => {
    const live = await version("deploy"), draft = await version("deploy", { number: 2, text: "Draft.\n", state: "draft", base_version: 1 });
    await put(await skill("s1", "deploy", w.team, [live]), w.sam.id, w.gina.id);
    expect((await restore(w.sam, file([await skill("s1", "deploy", w.team, [live, draft])]))).body).toMatchObject({ skills_imported: 0, skills_present: 1 });
    await put(await skill("s2", "mine", w.sam.personal, [await version("mine")]), w.sam.id);
    const sam = await w.as(w.sam);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.sam.id);
    const again = await skill("s2", "mine", w.sam.personal, [await version("mine"), await version("mine", { number: 2, state: "draft" })]);
    expect(await importSkillsPage(w.env, sam, [again], () => w.sam.personal, () => false, await resolveConfig(w.env), [])).toMatchObject({ skills_imported: 0, skills_present: 1 });
    expect(await w.rows(`SELECT * FROM skill_versions WHERE state = 'draft'`)).toEqual([]);
  });

  it("takes a name only a draft of somebody who left holds, unless the ID is taken elsewhere", async () => {
    await put(await skill("old", "deploy", w.team, [await version("deploy", { state: "draft" })]), w.sam.id);
    await put(await skill("s2", "mine", w.eli.personal), w.eli.id);
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, w.sam.id, w.team);
    expect((await restore(w.gina, file([await skill("s2", "deploy", w.team)]))).body).toMatchObject({ skills_present: 1 });
    expect(await states("old")).toHaveLength(1);
    expect((await restore(w.gina, file([await skill("s1", "deploy", w.team)]))).body).toMatchObject({ skills_imported: 1 });
    expect([await states("old"), (await states("s1")).map(v => v.state)]).toEqual([[], ["waiting"]]);
  });

  it("does not put one in use in a shared locker with a sign-in that may not approve", async () => {
    await ginaAlone();
    const passkey = await w.as(w.gina, { via: "session", method: "passkey" });
    const counts = await importSkillsPage(w.env, passkey, [await skill("s1", "deploy", w.team), await skill("s2", "mine", w.gina.personal)], x => String(x), () => false, await resolveConfig(w.env), []);
    expect(counts).toMatchObject({ skills_imported: 2, skills_unpublished: 1 });
    expect([...await states("s1"), ...await states("s2")].map(v => v.state)).toEqual(["waiting", "published"]);
  });

  it("reads a file from before skills", async () => {
    const { skills: _, ...old } = file([]);
    expect((await restore(w.sam, old)).body).toMatchObject({ ok: true, skills_imported: 0, remaining_skills: 0 });
  });
});
