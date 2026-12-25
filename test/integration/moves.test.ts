/** Merging a shared locker into another: who may, what comes along, what stands in the way, stopping halfway, and undoing it. */
import { drainOutbox, type DrainBudget } from "../../src/notify/outbox";
import { MANY_DELETED, warnAboutOddActivity } from "../../src/warnings/check";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { MERGE_UNDO_DAYS, TEAM_DELETE_CHUNK } from "../../src/constants";
import { runNightlyCleanup } from "../../src/memory/cleanup";
import { createSession } from "../../src/lib/session";
import { skillHash } from "../../src/skills/skill-md";
import { drainTeamDeletion } from "../../src/teams/delete";

const A = "ws-design";
const B = "ws-field";
const DAY = 24 * 3600_000;
const KEY = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

let w: ApprovalTeam;
let ada: Person; // owns A and B
let bo: Person; // only in A
let cy: Person; // owns B only
let di: Person; // approver of A, member of B

const put = (who: Person, team: string, role = "member") =>
  w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, ?)`, who.id, team, role);
const team = (id: string, name: string, at: number) => w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, name, at);
const get = (who: { id: string }, path: string) => w.signedIn(who, "GET", path);
const post = (who: { id: string }, path: string, body: unknown) => w.signedIn(who, "POST", path, body);
const preview = (who: { id: string } = ada, from = A, to = B) => get(who, `/moves/preview?from=${from}&to=${to}`);
/** Calls continue until it says it is done. */
const through = async (who: { id: string }, first: { status: number; body: any }) => {
  let res = first;
  for (let i = 0; res.status === 202 && i < 40; i++) res = await post(who, "/moves/continue", { id: res.body.id });
  return res;
};
const start = async (who: { id: string } = ada, more: Record<string, unknown> = {}, from = A, to = B) =>
  post(who, "/moves", { from, to, seen: (await preview(who, from, to)).body.seen, ...more });
const merge = async (who: { id: string } = ada, more: Record<string, unknown> = {}) => through(who, await start(who, more));
const undo = async (id: string, who: { id: string } = ada) => through(who, await post(who, "/moves/undo", { id }));
const where = async (id: string) => (await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = ?`, id))?.ws;
const people = async (id: string) => w.rows(`SELECT user_id AS id, role FROM memberships WHERE workspace_id = ? ORDER BY user_id`, id);
const note = (who: Person, ws: string, content: string, extra: Record<string, unknown> = {}) => w.seed(who, ws, { content, ...extra });
const link = (id: string, a: string, b: string, ws = A) =>
  w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, id, a, b, ws);
const skill = async (id: string, ws: string, name: string, text = `Do ${name}.`) => {
  await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)`, id, ws, name);
  await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES (?, 1, 'What it does', ?, ?, 'published', ?, 1)`,
    id, text, await skillHash({ name, description: "What it does", text }), ada.id);
};
const project = (ws: string, id: string, name: string, aliases = "[]") =>
  w.run(`INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at) VALUES (?, ?, ?, '', ?, 'active', 1)`, id, ws, name, aliases);
const notion = async (config: Record<string, unknown>) =>
  w.env.OAUTH_KV.put("integrations:notion", JSON.stringify({ provider: "notion", status: "connected", credentials: { token: "secret" }, config, items: {}, lastSyncAt: null, lastError: null, updatedAt: 1 }));

/** Does this just before the first batch that holds `part`: a change that arrives between the reads and the write. */
const before = (part: string, change: () => Promise<unknown>) => {
  const db = w.env.DB as any;
  const batch = db.batch;
  db.batch = async (statements: { sourceSql?(): string }[]) => {
    if (statements.some((s) => s.sourceSql?.().includes(part))) { db.batch = batch; await change(); }
    return batch.call(db, statements);
  };
};
const hold = (scope: string, target = "", id = "h1") => w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES (?, 'n', 'r', ?, ?, 1, 'x')`, id, scope, target);
/** Account sync is on, without which a group keeps nobody up to date. */
const sync = () => w.run(`INSERT INTO scim_token (id, token_hash, created_by, created_at) VALUES ('token', 'h', ?, 1)`, w.admin.id);
const group = async (id: string, ws: string, ...who: Person[]) => {
  await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES (?1, ?1, ?2, 1)`, id, ws);
  for (const p of who) { await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES (?, ?)`, id, p.id); await w.run(`INSERT OR IGNORE INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, p.id); }
};
/** In A only because of a group. */
const byGroup = async (name: string, role = "member") => {
  const p = await w.person(name); await put(p, A, role);
  await w.run(`UPDATE memberships SET by_group = 1 WHERE user_id = ? AND workspace_id = ?`, p.id, A);
  return p;
};
const owned = (sql: string, ...args: unknown[]) => () => w.run(sql, ...args);

beforeEach(async () => {
  w = await makeApprovalTeam();
  const now = Date.now();
  await team(A, "Design", now + 1000);
  await team(B, "Field", now + 2000);
  [ada, bo, cy, di] = [await w.person("Ada"), await w.person("Bo"), await w.person("Cy"), await w.person("Di")];
  await put(ada, A, "owner"); await put(ada, B, "owner");
  await put(bo, A); await put(cy, B, "owner");
  await put(di, A, "approver"); await put(di, B);
});
afterEach(async () => { vi.useRealTimers(); await w.close(); });

describe("the preview", () => {
  it("says who will newly read what, and writes nothing", async () => {
    await note(ada, A, "one"); await note(ada, A, "same"); await note(cy, B, "same");
    await skill("s1", A, "report"); await skill("s2", B, "report"); await skill("s3", A, "other");
    await project(A, "alpha", "Alpha"); await project(A, "beta", "Beta"); await project(B, "b2", "beta");
    const before = await w.stored();
    const { status, body } = await preview();
    expect(status).toBe(200);
    expect(body).toMatchObject({
      ok: true, from: { id: A, name: "Design" }, to: { id: B, name: "Field" }, undo_days: 30, notes: 2, doubled: 1, trash: 0, skills: 2,
      skills_renamed: [{ from: "report", to: "report-2" }], projects: 2, projects_joined: [{ name: "Beta", into: "beta" }],
      will_read_from: [{ id: cy.id, name: "Cy", manages: true, install_owner: false }], will_join: [{ id: bo.id, name: "Bo", manages: false, install_owner: false, by_group: false }],
      apps: [], keys_ended: [], groups: [], webhooks: 0, requests: 0,
    });
    expect(await w.stored()).toBe(before);
    expect(JSON.stringify(body)).not.toContain("same");
  });

  it("names the apps, keys and groups", async () => {
    await notion({ mirrorWorkspace: "company", mirrorTeamId: A });
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('k1', 'Nightly', 'h1', ?, ?, 1)`, JSON.stringify([A]), bo.id);
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, scopes, locker) VALUES ('k2', 'Laptop', 'h2', ?, ?, 1, 'read', 'team')`, JSON.stringify([A]), ada.id);
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('k3', 'Elsewhere', 'h3', ?, ?, 1)`, JSON.stringify([B]), ada.id);
    await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g1', 'Designers', ?, 1)`, A);
    const { body } = await preview();
    expect(body.apps).toEqual([{ name: "Notion", stops: true }]);
    expect(body.keys_ended).toEqual([{ name: "Laptop", person: "Ada", kind: "script" }, { name: "Nightly", person: "Bo", kind: "backup" }]);
    expect(body.groups).toEqual(["Designers"]);
    await put(w.admin, B);
    expect((await preview()).body.apps).toEqual([{ name: "Notion", stops: false }]);
  });
});

it("a merge and an undo under way name the other locker in the way 0.3.x reads, so there no note goes to its author", async () => {
  for (let i = 0; i < 2 * TEAM_DELETE_CHUNK; i++) await note(bo, A, `n${i}`);
  const claim = async () => JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting);
  const { body } = await start();
  expect(await claim()).toMatchObject({ to: "team", as: "merge", target: B });
  await post(ada, "/moves/continue", { id: body.id }); await through(ada, await post(ada, "/moves/continue", { id: body.id }));
  expect((await post(ada, "/moves/undo", { id: body.id })).status).toBe(202);
  expect(await claim()).toMatchObject({ to: "team", as: "undo", target: B });
});

describe("a locker that an older version deleted, because the install went back to it for a while", () => {
  it.each(["moving", "moved", "undoing"])("%s: its merge is over, with nothing to go on with or to undo", async (state) => {
    await merge();
    await w.run(`UPDATE locker_moves SET state = ?`, state); await w.run(`DELETE FROM workspaces WHERE id = ?`, A);
    const [move] = (await get(ada, "/moves")).body.moves;
    expect(move).toMatchObject({ state: "final", can_undo: false });
    expect(await post(ada, "/moves/undo", { id: move.id })).toMatchObject({ status: 409, body: { code: "too_late" } });
  });
});

describe("who may", () => {
  it("somebody who owns both, or the install's owner; anybody else gets what an unknown locker gets", async () => {
    for (const who of [bo, cy, di]) {
      expect((await preview(who)).status).toBe(404);
      expect((await post(who, "/moves", { from: A, to: B, seen: "x" })).status).toBe(404);
    }
    expect((await preview(ada, "ws-none")).body).toEqual((await preview(cy)).body);
    expect((await merge(w.admin)).body.state).toBe("moved");
  });

  it("not with a token where approving needs signing in", async () => {
    const { body } = await preview();
    const res = await w.rest(ada, "POST", "/moves", { from: A, to: B, seen: body.seen });
    expect(res.status).toBe(403);
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting).toBe("");
  });

  it("not with a token where tokens may approve either, at any step, while deleting a locker stays as it was", async () => {
    await w.close(); w = await makeApprovalTeam({ oidc: false });
    await w.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on");
    await team(A, "Design", Date.now() + 1000); await team(B, "Field", Date.now() + 2000);
    ada = await w.person("Ada"); await put(ada, A, "owner"); await put(ada, B, "owner");
    const { status, body } = await w.rest(ada, "GET", `/moves/preview?from=${A}&to=${B}`); // looking is allowed, and no provider is set up to sign in at
    expect(status).toBe(200);
    for (const [path, sent] of [["/moves", { from: A, to: B, seen: body.seen }], ["/moves/continue", { id: "x" }], ["/moves/undo", { id: "x" }], ["/moves/finish", { id: "x" }]] as const) {
      expect(await w.rest(ada, "POST", path, sent), path).toMatchObject({ status: 403, body: { code: "sign_in_first" } });
    }
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting).toBe("");
    expect((await w.rest(ada, "POST", "/team/delete", { team: A, to: "authors", confirmName: "Design" })).status).toBe(200);
  });

  it("GET /moves says whether this session may change anything, as the refusal would", async () => {
    const withPasskey = async () => {
      await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('p', 'c', ?, 'h', 'k', 0, 'n', 1)`, ada.id);
      const headers = { Cookie: (await createSession(w.env, ada.id, "passkey", "p"))!.cookie.split(";")[0], "X-SB-Session": "1", Origin: "http://localhost" };
      const { body } = await w.send("GET", "/moves", headers);
      expect((await w.send("POST", "/moves/continue", headers, { id: "x" })).status).toBe(body.may_change ? 404 : 403);
      return body.may_change;
    };
    expect((await w.rest(ada, "GET", "/moves")).body.may_change).toBe(false);
    expect(await withPasskey()).toBe(false); // single sign-on is set up
    expect((await get(ada, "/moves")).body.may_change).toBe(true);
    await w.close(); w = await makeApprovalTeam({ oidc: false }); ada = await w.person("Ada");
    expect(await withPasskey()).toBe(true);
  });

  it("only after having seen who reads it now", async () => {
    const { body } = await preview();
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, bo.id, A);
    expect(await post(ada, "/moves", { from: A, to: B, seen: body.seen })).toMatchObject({ status: 409, body: { code: "changed" } });
    expect(await post(ada, "/moves", { from: A, to: B })).toMatchObject({ status: 409, body: { code: "changed" } });
  });

  it("never the locker everyone shares, but that one can receive", async () => {
    await put(ada, w.team, "owner").catch(() => w.setRole(ada, "owner"));
    expect((await preview(ada, w.team, B)).status).toBe(400);
    expect((await preview(ada, A, A)).status).toBe(400);
    const n = await note(bo, A, "for all");
    expect((await through(ada, await start(ada, {}, A, w.team))).body.state).toBe("moved");
    expect(await where(n)).toBe(w.team);
  });

  it("not into or out of a locker that is closed or on its way out", async () => {
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'off', 'x', 1)`);
    expect(await preview()).toMatchObject({ status: 409, body: { code: "locker_closed" } });
    await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TEAM_LOCKERS'`);
    const seen = (await preview()).body.seen;
    await w.run(`UPDATE workspaces SET deleting = '{"to":"authors","target":"","by":"x","at":1,"nonce":"z"}' WHERE id = ?`, B);
    expect(await post(ada, "/moves", { from: A, to: B, seen })).toMatchObject({ status: 409, body: { code: "team_busy" } });
  });
});

describe("what changes between looking and writing", () => {
  const refused = async (change: () => Promise<unknown>, code?: string) => {
    const seen = (await preview()).body.seen;
    before("INSERT INTO locker_moves", change);
    const res = await post(ada, "/moves", { from: A, to: B, seen });
    expect(res.status, JSON.stringify(res.body)).toBe(code ? 409 : 404);
    if (code) expect(res.body.code).toBe(code);
    expect(await w.rows(`SELECT 1 FROM locker_moves`)).toHaveLength(0);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE deleting LIKE '%merge%' AND id = ?`, A)).toHaveLength(0);
  };
  const going = `{"to":"authors","target":"","by":"x","at":1,"nonce":"z"}`;
  it("the other locker is being deleted", () => refused(owned(`UPDATE workspaces SET deleting = ? WHERE id = ?`, going, B), "team_busy"));
  it("this locker is being deleted", () => refused(owned(`UPDATE workspaces SET deleting = ? WHERE id = ?`, going, A), "team_busy"));
  it("a third one goes into this locker", async () => {
    await team("ws-c", "Third", Date.now() + 3000);
    await refused(owned(`UPDATE workspaces SET deleting = ? WHERE id = 'ws-c'`, JSON.stringify({ to: "team", target: A, by: "x", at: 1, nonce: "z" })), "team_busy");
  });
  it("the person is no longer an owner", () => refused(owned(`UPDATE memberships SET role = 'member' WHERE user_id = ? AND workspace_id = ?`, ada.id, B)));
  it("somebody joined", () => refused(owned(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, w.eli.id, B), "changed"));
  it("the lockers were closed", () => refused(owned(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'off', 'x', 1)`), "locker_closed"));

  it("an undo does not start while the claim is not resting", async () => {
    const { body } = await merge();
    before("'as', 'undo'", owned(`UPDATE workspaces SET deleting = json_remove(deleting, '$.rest') WHERE id = ?`, A));
    expect(await post(ada, "/moves/undo", { id: body.id })).toMatchObject({ status: 409, body: { code: "team_busy" } });
  });

  it("the one that stays is gone, or says something else now: the other is not thrown away", async () => {
    const changes = [`DELETE FROM entries WHERE id = ?`, `UPDATE entries SET valid_until = 5 WHERE id = ?`, `UPDATE entries SET tags = '["status:draft"]' WHERE id = ?`, `UPDATE entries SET tags = '["quarantine:hidden"]' WHERE id = ?`];
    for (const [i, sql] of changes.entries()) {
      for (const early of [false, true]) {
        const mine = await note(bo, A, `same ${i} ${early}`); const kept = await note(cy, B, `same ${i} ${early}`);
        // Early: seen by the read that picks the notes. Late: only the write itself can see it.
        before(early ? "FROM entries e WHERE e.workspace_id = ?1 AND (e.created_at, e.id) >" : "'mergedInto'", owned(sql, kept));
        const { body } = await merge();
        expect(body, sql).toMatchObject({ state: "moved", doubled: 0 });
        expect(await where(mine), sql).toBe(B);
        expect(await w.rows(`SELECT 1 FROM entries_trash`)).toHaveLength(0);
        expect(await w.rows(`SELECT 1 FROM entry_events WHERE entry_id = ? AND event = 'deleted'`, mine)).toHaveLength(0);
        expect((await undo(body.id)).body.state).toBe("undone");
      }
    }
  });

  it("a note deleted while an undo takes it back comes back in the trash", async () => {
    const n = await note(bo, A, "one");
    const { body } = await merge();
    await post(ada, "/moves/undo", { id: body.id }); // The first step: skills and apps.
    before("'$.pos'", () => w.run(`INSERT INTO entries_trash (id, workspace_id, actor_id, content, row_json, edges_json, vector_ids, deleted_at, deleted_by, channel, reason, nonce)
      SELECT id, workspace_id, actor_id, content, json_object('tags', tags, 'source', source, 'created_at', created_at, 'workspace_id', workspace_id, 'actor_id', actor_id), '[]', '[]', ?, actor_id, 'rest', 'user', 'n1' FROM entries WHERE id = ?`, Date.now(), n)
      .then(() => w.run(`DELETE FROM entries WHERE id = ?`, n)));
    const res = await through(ada, await post(ada, "/moves/continue", { id: body.id }));
    expect(res.body.state).toBe("undone");
    expect(await w.rows(`SELECT id, workspace_id AS ws FROM entries_trash`)).toEqual([{ id: n, ws: A }]);
  });
});

describe("a legal hold", () => {
  const end = () => w.run(`UPDATE holds SET ended_at = 1`);
  const kept = { status: 409, body: { code: "on_hold", error: "This is being kept for now. Ask the owner. The locker and everything in it stay. Nothing was moved or deleted." } };

  it("on the locker, on all, or on somebody who wrote in it: refused whole, the preview says so too", async () => {
    await note(bo, A, "one");
    const seen = (await preview()).body.seen;
    for (const [scope, target] of [["locker", A], ["all", ""], ["person", bo.id]]) {
      await hold(scope, target, scope);
      expect(await preview(), scope).toMatchObject(kept);
      expect(await post(ada, "/moves", { from: A, to: B, seen }), scope).toMatchObject(kept);
      await end();
    }
    expect(await w.rows(`SELECT 1 FROM locker_moves`)).toHaveLength(0);
    await hold("locker", B, "b"); // It takes nothing out of there.
    expect((await merge()).body.state).toBe("moved");
  });

  it("that starts between looking and writing", async () => {
    const seen = (await preview()).body.seen;
    before("INSERT INTO locker_moves", () => hold("locker", A));
    expect(await post(ada, "/moves", { from: A, to: B, seen })).toMatchObject(kept);
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting).toBe("");
  });

  it.each([["locker", () => A], ["all", () => ""], ["person", () => bo.id]])("that starts halfway stops it where it is, and it goes on afterwards: %s", async (scope, target) => {
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 1; i++) await note(bo, A, `n${i}`);
    const { body } = await start();
    await post(ada, "/moves/continue", { id: body.id });
    const left = () => w.rows(`SELECT id FROM entries WHERE workspace_id = ? ORDER BY id`, A);
    const there = await left();
    expect(there.length).toBeGreaterThan(0);
    await hold(scope, target());
    const res = await post(ada, "/moves/continue", { id: body.id });
    expect(res).toMatchObject({ status: 202, body: { code: "on_hold", left: there.length, message: "This is being kept for now. Ask the owner. What has not moved yet stays where it is. It goes on when that has ended." } });
    await runNightlyCleanup(w.env, w.ctx);
    expect(await left()).toEqual(there);
    await end();
    expect((await through(ada, await post(ada, "/moves/continue", { id: body.id }))).body.state).toBe("moved");
    expect(await left()).toHaveLength(0);
  });

  it("that starts in the middle of a step: neither notes, skills nor names move", async () => {
    await skill("s1", A, "report"); await skill("s2", B, "report"); await skill("s3", A, "other");
    const stays = async () => expect(await w.rows(`SELECT id, name FROM skills WHERE workspace_id = ? ORDER BY id`, A)).toEqual([{ id: "s1", name: "report" }, { id: "s3", name: "other" }]);
    const hash = await w.rows(`SELECT hash FROM skill_versions`);
    before("UPDATE skills SET name", () => hold("person", ada.id)); // ada wrote both versions
    const { body } = await start();
    await stays();
    expect(await w.rows(`SELECT hash FROM skill_versions`)).toEqual(hash);
    expect(body.state).toBe("moving");
    await end();
    expect((await through(ada, await post(ada, "/moves/continue", { id: body.id }))).body.state).toBe("moved");
    expect((await w.rows(`SELECT name FROM skills WHERE workspace_id = ? ORDER BY name`, B)).map((r) => r.name)).toEqual(["other", "report", "report-2"]);
  });

  it("that starts just before the notes of a step are written", async () => {
    const mine = await note(bo, A, "one");
    before("UPDATE entries SET workspace_id", () => hold("locker", A));
    const { body } = await merge();
    expect(await where(mine)).toBe(A);
    await end();
    expect((await through(ada, await post(ada, "/moves/continue", { id: body.id }))).body.state).toBe("moved");
    expect(await where(mine)).toBe(B);
  });

  it("on either locker keeps an undo from starting, and the answer says until when; on a person it does not", async () => {
    const mine = await note(bo, A, "one");
    const { body } = await merge();
    const until = new Date(body.until).toISOString().slice(0, 10);
    for (const [scope, target] of [["locker", B], ["locker", A], ["all", ""]]) {
      await hold(scope, target, scope + target);
      const no = { status: 409, body: { code: "on_hold", error: `This is being kept for now. Ask the owner. The merge stays as it is. It can be undone until ${until}, if that has ended by then.` } };
      expect(await get(ada, `/moves/undo?id=${body.id}`)).toMatchObject(no);
      expect(await post(ada, "/moves/undo", { id: body.id })).toMatchObject(no);
      expect(await where(mine)).toBe(B);
      await end();
    }
    before("'as', 'undo'", () => hold("locker", B, "late"));
    expect(await post(ada, "/moves/undo", { id: body.id })).toMatchObject({ status: 409, body: { code: "on_hold" } });
    await end();
    await hold("person", bo.id, "p");
    expect((await undo(body.id)).body.state).toBe("undone");
    expect(await where(mine)).toBe(A);
  });

  it("on the other locker stops an undo halfway, and it goes on afterwards", async () => {
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 1; i++) await note(bo, A, `n${i}`);
    const { body } = await merge();
    await post(ada, "/moves/undo", { id: body.id });
    await post(ada, "/moves/continue", { id: body.id });
    const there = (await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, B)).length;
    expect(there).toBeGreaterThan(0);
    await hold("locker", B);
    expect(await post(ada, "/moves/continue", { id: body.id })).toMatchObject({ status: 202, body: { code: "on_hold", state: "undoing" } });
    expect(await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, B)).toHaveLength(there);
    await end();
    expect((await through(ada, await post(ada, "/moves/continue", { id: body.id }))).body).toMatchObject({ state: "undone", back: 2 * TEAM_DELETE_CHUNK + 1 });
    expect(await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, B)).toHaveLength(0);
  });

  it("keeps the merged locker and what is left in it, past the last day too", async () => {
    const mine = await note(bo, A, "now clean");
    await w.run(`INSERT INTO entry_versions (id, entry_id, seq, workspace_id, actor_id, content, tags, reason, created_at) VALUES (1, ?, 1, ?, ?, ?, '[]', 'update', 1)`, mine, A, bo.id, `older ${KEY}`);
    const { body } = await merge();
    await hold("all");
    expect(await post(ada, "/moves/finish", { id: body.id })).toMatchObject({ status: 409, body: { code: "on_hold" } });
    vi.useFakeTimers({ now: Date.now() + 40 * 24 * 3600_000, toFake: ["Date"] });
    await runNightlyCleanup(w.env, w.ctx);
    expect(await w.rows(`SELECT 1 FROM entry_versions WHERE workspace_id = ?`, A)).toHaveLength(1);
    await end();
    await runNightlyCleanup(w.env, w.ctx);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, A)).toHaveLength(0);
  });
});

describe("what else belongs to a locker", () => {
  const DAY = 24 * 3600_000;
  it("the days of the other locker count, and what came along starts its time again", async () => {
    await w.run(`UPDATE workspaces SET retention_days = 100, retention_from = 1 WHERE id = ?`, B);
    const old = await note(bo, A, "old", { created_at: 1000 });
    await note(bo, A, "new", { created_at: Date.now() });
    const twin = await note(bo, A, "same", { created_at: 1000 }); await note(cy, B, "same", { created_at: Date.now() });
    expect((await preview()).body.retention).toEqual({ days: 100, old: 2 });
    const { body } = await merge();
    await runNightlyCleanup(w.env, w.ctx);
    expect(await where(old)).toBe(B);
    // Back again, the days of its own locker count in the same way.
    await w.run(`UPDATE workspaces SET retention_days = 100, retention_from = 1 WHERE id = ?`, A);
    await undo(body.id);
    await runNightlyCleanup(w.env, w.ctx);
    expect([await where(old), await where(twin)]).toEqual([A, A]);
    vi.useFakeTimers({ now: Date.now() + 101 * DAY, toFake: ["Date"] });
    await runNightlyCleanup(w.env, w.ctx);
    expect(await where(old)).toBeUndefined();
  });
  it("without days there is nothing to say", async () => { expect((await preview()).body.retention).toBeNull(); });

  it("many notes that both had are nobody deleting many notes", async () => {
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('WARNINGS', ?, '', 1)`, JSON.stringify({ on: 1, kinds: { deleting: 1 } }));
    for (let i = 0; i < MANY_DELETED + 1; i++) { await note(bo, A, `same ${i}`); await note(cy, B, `same ${i}`); }
    expect((await merge()).body.doubled).toBe(MANY_DELETED + 1);
    const budget: DrainBudget = { fetchesLeft: 50 };
    const warned = async () => { await drainOutbox(w.env, budget); await warnAboutOddActivity(w.env, budget); return w.rows(`SELECT 1 FROM admin_events WHERE event = 'odd_activity'`); };
    expect(await warned()).toHaveLength(0);
    // The same notes, deleted by a person: that is what the warning is for.
    await w.run(`UPDATE entry_events SET payload = json_set(payload, '$.channel', 'rest') WHERE event = 'deleted'`);
    expect(await warned()).toHaveLength(1);
  });

  const backup = (teams: string[], more = "") => w.run(`INSERT INTO backup_storage (id, set_by, team_ids, host, region, bucket, folder, keys_sealed, my_locker, every, saved_at, next_at, room, run_id, parts)
    VALUES ('main', ?, ?, 'h', 'r', 'b', 'f', 'k', 0, 'day', 1, 5, 1, ?, '[1]')`, w.admin.id, JSON.stringify(teams), more);
  const backed = async () => JSON.parse((await w.row(`SELECT team_ids FROM backup_storage`)).team_ids).sort();

  const left = async () => (await w.rows(`SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = 'backup_locker_left'`)).map((e: any) => ({ ...e, payload: JSON.parse(e.payload) }));

  it("the backup never takes in a locker nobody chose: the merged one leaves it, which is said and written down, and an undo puts it back", async () => {
    await put(w.admin, A); await put(w.admin, B); await backup([A, w.team], "run-1");
    expect((await preview(w.admin)).body.backup).toBe("stops");
    const { body } = await merge(w.admin);
    expect(await backed()).toEqual([w.team]);
    expect(await w.row(`SELECT run_id, parts, lease_until FROM backup_storage`)).toEqual({ run_id: "", parts: "[]", lease_until: null });
    expect((await w.row(`SELECT next_at FROM backup_storage`)).next_at).toBeGreaterThan(Date.now());
    expect(await left()).toEqual([{ actor_id: w.admin.id, workspace_id: A, payload: { name: "Design", into: B, intoName: "Field", ends: 0 } }]);
    // In the activity log for the owner, and not for an admin who was not in that locker.
    const feed = async (who: { id: string }) => { const r = await get(who, "/team/activity"); expect(r).toMatchObject({ status: 200, body: { events: expect.any(Array) } }); return r.body.events.filter((e: any) => e.event === "backup_locker_left").length; };
    const eve = await w.person("Eve"); await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, eve.id);
    expect([await feed(w.admin), await feed(eve), (await get(ada, "/team/activity")).status]).toEqual([1, 0, 403]);
    await undo(body.id, w.admin);
    expect(await backed()).toEqual([A, w.team].sort());
  });
  it("only an admin takes notes out of the backup: anybody else is refused, also at the last moment, and is not told why", async () => {
    await put(w.admin, A); await put(w.admin, B); await backup([A, B]);
    const teams = (...ids: string[]) => w.run(`UPDATE backup_storage SET team_ids = ?`, JSON.stringify(ids));
    const { seen } = (await preview(ada)).body;
    const refused = { status: 409, body: { ok: false, error: "An admin has to merge these two lockers.", code: "admin_merges" } };
    for (const ids of [[A, w.team], [A]]) {
      await teams(...ids);
      expect([await preview(ada), await post(ada, "/moves", { from: A, to: B, seen })], ids.join()).toEqual([refused, refused]);
      // Whoever may not merge them at all still gets what an unknown locker gets.
      expect((await preview(bo)).status).toBe(404);
    }
    await teams(A, B);
    before("INSERT INTO locker_moves", () => teams(A, w.team));
    expect(await post(ada, "/moves", { from: A, to: B, seen })).toEqual(refused);
    expect([await w.rows(`SELECT 1 FROM locker_moves`), await backed(), await left()]).toEqual([[], [A, w.team].sort(), []]);
    // Every other merge stays as it was, and nothing in it speaks of a backup.
    for (const ids of [[B], [w.team], [A, B]]) {
      await teams(...ids);
      expect(await preview(ada), ids.join()).toMatchObject({ status: 200, body: { backup: null, seen } });
    }
    expect((await merge(ada)).status).toBe(200);
    expect(await backed()).toEqual([B]);
  });
  it("is asked again when the notes would leave the backup by now, also at the last moment", async () => {
    await put(w.admin, A); await put(w.admin, B); await backup([A, B, w.team]);
    const asked = { status: 409, body: { code: "changed" } }, teams = (...ids: string[]) => w.run(`UPDATE backup_storage SET team_ids = ?`, JSON.stringify(ids));
    const seen = async () => (await preview(w.admin)).body.seen;
    const old = await seen();
    await teams(A, w.team);
    expect(await post(w.admin, "/moves", { from: A, to: B, seen: old })).toMatchObject(asked);
    const now = await seen(), batch = w.env.DB.batch.bind(w.env.DB);
    let done = false;
    const spy = vi.spyOn(w.env.DB, "batch").mockImplementation((async (all: D1PreparedStatement[]) => {
      if (!done && all.length > 8) { done = true; await teams(A); }
      return batch(all);
    }) as typeof batch);
    expect(await post(w.admin, "/moves", { from: A, to: B, seen: now })).toMatchObject(asked);
    spy.mockRestore();
    expect([done, await w.rows(`SELECT 1 FROM locker_moves`)]).toEqual([true, []]);
  });
  it("a backup of both keeps both after an undo; one set up anew since is left alone", async () => {
    await put(w.admin, A); await put(w.admin, B); await backup([A, B]);
    expect((await preview(w.admin)).body.backup).toBe("moves");
    let id = (await merge(w.admin)).body.id;
    expect(await backed()).toEqual([B]);
    expect(await left()).toEqual([]);
    await undo(id, w.admin);
    expect(await backed()).toEqual([A, B].sort());
    id = (await merge(w.admin)).body.id;
    await w.run(`UPDATE backup_storage SET saved_at = ?`, Date.now() + 1000);
    await undo(id, w.admin);
    expect(await backed()).toEqual([B]);
  });
  it("two merges into a locker that is in it, undone in any order", async () => {
    const C = "ws-c";
    await team(C, "Third", Date.now() + 3000); await put(ada, C, "owner");
    for (const ws of [A, B, C]) await put(w.admin, ws);
    await backup([A, B, C]);
    const first = (await merge()).body.id, second = (await through(ada, await start(ada, {}, C, B))).body.id;
    expect(await backed()).toEqual([B]);
    await undo(first);
    expect(await backed()).toEqual([A, B].sort());
    await undo(second);
    expect(await backed()).toEqual([A, B, C].sort());
  });
  it("an undo does not go on with a locker that another merge closed, so that the backup can run again", async () => {
    const C = "ws-c";
    await team(C, "Third", Date.now() + 3000);
    for (const ws of [A, B, C]) await put(w.admin, ws);
    await backup([A, C]);
    const first = (await merge(w.admin)).body.id;
    expect(await backed()).toEqual([C]);
    const second = (await through(w.admin, await start(w.admin, {}, C, B))).body.id;
    expect(await backed(), "nothing is left, so it stops and says so").toEqual([C]);
    await undo(first, w.admin);
    expect(await backed()).toEqual([A]);
    await undo(second, w.admin);
    expect(await backed()).toEqual([A, C].sort());
  });
  it("a merge of 0.4.0, which put the other locker in, takes it out again with an undo", async () => {
    await put(w.admin, A); await put(w.admin, B); await backup([A, w.team]);
    const { id } = (await merge(w.admin)).body;
    await w.run(`UPDATE locker_moves SET detail = json_set(detail, '$.backup', 0) WHERE id = ?`, id);
    await w.run(`UPDATE backup_storage SET team_ids = ?`, JSON.stringify([B, w.team]));
    await undo(id, w.admin);
    expect(await backed()).toEqual([A, w.team].sort());
  });
  it("the only locker of a backup stays in it, so that it stops and says so instead of backing up nothing", async () => {
    await put(w.admin, A); await put(w.admin, B); await backup([A]);
    expect((await preview(w.admin)).body.backup).toBe("ends");
    const { id } = (await merge(w.admin)).body;
    expect(await w.row(`SELECT team_ids, keys_sealed, run_id FROM backup_storage`)).toEqual({ team_ids: JSON.stringify([A]), keys_sealed: "k", run_id: "" });
    expect(await left()).toMatchObject([{ payload: { ends: 1 } }]);
    await undo(id, w.admin);
    expect(await backed()).toEqual([A]);
    // With the owner's My Locker in it, there is something left to back up.
    await w.run(`UPDATE backup_storage SET my_locker = 1`);
    expect((await preview(w.admin)).body.backup).toBe("stops");
    await merge(w.admin);
    expect(await backed()).toEqual([]);
    expect((await left()).map((e) => e.payload.ends).sort()).toEqual([0, 1]);
  });
});

describe("a merge", () => {
  it("takes everything along, in steps, and closes the locker", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 3; i++) ids.push(await note(bo, A, `n${i}`, { tags: '["project:alpha","blue"]' }));
    await project(A, "alpha", "Alpha");
    const first = await start();
    expect(first).toMatchObject({ status: 202, body: { ok: true, state: "moving", left: ids.length, can_undo: false } });
    const done = await through(ada, first);
    expect(done).toMatchObject({ status: 200, body: { state: "moved", moved: ids.length, doubled: 0, with_authors: 0, can_undo: true, skills_renamed: [] } });
    expect(await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, A)).toHaveLength(0);
    for (const id of ids) expect(await where(id)).toBe(B);
    expect((await w.row(`SELECT tags FROM entries WHERE id = ?`, ids[0])).tags).toBe('["project:alpha","blue"]');
    expect(await w.rows(`SELECT id FROM projects WHERE workspace_id = ?`, B)).toEqual([{ id: "alpha" }]);
    // Still there, but closed to everybody.
    expect(JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting)).toMatchObject({ to: "team", as: "merge", target: B, rest: 1 });
    expect((await w.rest(ada, "GET", "/team/workspaces")).body.teams.map((t: any) => t.id)).not.toContain(A);
    const event = await w.row(`SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = 'locker_merged'`);
    expect(event).toMatchObject({ actor_id: ada.id, workspace_id: A });
    expect(JSON.parse(event.payload)).toEqual({ name: "Design", into: B, intoName: "Field", notes: ids.length, joined: 1 });
  });

  it("brings the people as members, changes nobody's role, and leaves out who was unticked", async () => {
    const eve = await w.person("Eve");
    await put(eve, A, "owner");
    await w.run(`UPDATE users SET default_team = ? WHERE id IN (?, ?)`, A, bo.id, eve.id);
    await w.run(`UPDATE users SET default_share = 'company' WHERE id IN (?, ?)`, bo.id, eve.id);
    await merge(ada, { leave: [eve.id] });
    expect(await people(B)).toEqual([{ id: ada.id, role: "owner" }, { id: bo.id, role: "member" }, { id: cy.id, role: "owner" }, { id: di.id, role: "member" }].sort((a, b) => a.id < b.id ? -1 : 1));
    expect(await people(A)).toEqual([]);
    expect(await w.row(`SELECT default_team AS t, default_share AS s FROM users WHERE id = ?`, bo.id)).toEqual({ t: B, s: "company" });
    // One locker left, which she never chose: as when somebody is taken off a team.
    expect(await w.row(`SELECT default_team AS t, default_share AS s FROM users WHERE id = ?`, eve.id)).toEqual({ t: "", s: "personal" });
    const added = await w.rows(`SELECT target_user_id AS id, workspace_id AS ws FROM admin_events WHERE event = 'team_member_added' AND json_extract(payload, '$.via') = 'merge'`);
    expect(added).toEqual([{ id: bo.id, ws: B }]);
  });

  it("brings trash, links and history", async () => {
    const one = await note(bo, A, "now");
    const two = await note(bo, A, "two");
    await link("e1", one, two);
    await w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (1, ?, ?, 1, 'before', '[]', ?, 'rest', 'update', 5)`, one, A, bo.id);
    const gone = await note(bo, A, "thrown away");
    expect((await w.rest(bo, "POST", "/forget", { id: gone })).status).toBe(200);
    await merge();
    expect((await w.row(`SELECT workspace_id AS ws FROM edges WHERE id = 'e1'`)).ws).toBe(B);
    expect(await w.row(`SELECT workspace_id AS ws, json_extract(row_json, '$.workspace_id') AS inner FROM entries_trash WHERE id = ?`, gone)).toEqual({ ws: B, inner: B });
    expect((await w.row(`SELECT workspace_id AS ws FROM entry_versions WHERE id = 1`)).ws).toBe(B);
    // Cy was never in A: the text before the merge reads like the note's own.
    const history = await w.rest(cy, "GET", `/entry?id=${one}`);
    expect(JSON.stringify(history.body)).toContain("before");
  });

  it("shows what was done in the merged locker, and again after an undo", async () => {
    const one = await note(ada, A, "now");
    expect((await w.rest(ada, "POST", "/update", { id: one, content: "changed there" })).status).toBe(200);
    const { body } = await merge();
    const seen = async (who: Person) => (await w.rest(who, "GET", `/entry?id=${one}`)).body.entry.timeline.map((e: any) => e.event);
    expect(await seen(cy)).toEqual(["updated", "shared"]);
    await undo(body.id);
    // Bo is in A again and no longer in B.
    expect(await seen(bo)).toEqual(["updated", "shared", "shared"]);
    // Without a record of the merge, nothing from before it.
    await merge();
    await w.run(`DELETE FROM locker_moves`);
    expect(await seen(cy)).toEqual(["shared"]);
  });

  it("sends a note with a key to its author, and leaves history that holds one behind", async () => {
    const secret = await note(bo, A, `token ${KEY}`);
    const clean = await note(bo, A, "clean now");
    const version = (id: number, seq: number, content: string) =>
      w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (?, ?, ?, ?, ?, '[]', ?, 'rest', 'update', ?)`, id, clean, A, seq, content, bo.id, seq);
    await version(1, 1, `older ${KEY}`); await version(2, 2, `had ${KEY}`); await version(3, 3, "newer");
    const done = await merge();
    expect(done.body).toMatchObject({ state: "moved", with_authors: 1, moved: 1 });
    expect(await where(secret)).toBe(bo.personal);
    expect(await w.rows(`SELECT id, workspace_id AS ws FROM entry_versions ORDER BY id`)).toEqual([{ id: 1, ws: A }, { id: 2, ws: A }, { id: 3, ws: B }]);
  });

  describe("a history that is more than one read may bring", () => {
    const version = (entry: string, seq: number, ws: string, content: string | null, length: number | null = null) => w.run(
      `INSERT INTO entry_versions (entry_id, workspace_id, seq, content, prior_length, tags, actor_id, channel, reason, created_at) VALUES (?, ?, ?, ?, ?, '[]', ?, 'rest', 'update', ?)`, entry, ws, seq, content, length, bo.id, seq);
    const stamps = async () => (await w.rows(`SELECT entry_id || '/' || seq AS v, workspace_id AS ws FROM entry_versions ORDER BY entry_id, seq`)).map((r) => `${r.v} ${r.ws}`);
    const claimOf = async () => JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting);
    /** Only a key when nothing follows it. */
    const EXACT = "AKIA" + "Q7RZ2M9XKD4TB8WN";
    /** Bytes at once: 1 is one version for each read. */
    const small = (n: number) => n > 100_000 ? 1 : n;
    const claimed = async () => {
      // The first step fails before it has read anything.
      const list = w.env.OAUTH_KV.list;
      w.env.OAUTH_KV.list = (async () => { throw new Error("KV is down"); }) as any;
      const { body } = await start();
      w.env.OAUTH_KV.list = list;
      return body.id as string;
    };

    it.each([["at once", (n: number) => n], ["a version at a time", small], ["with everything at its smallest", () => 1]])("comes along the same, read %s", async (_how, some) => {
      const [first, long, last] = [await note(bo, A, "first"), await note(bo, A, "now something else"), await note(bo, A, "last")];
      const trashed = await note(bo, A, "in the trash");
      await w.rest(bo, "DELETE", `/entries/${trashed}`);
      await version(first, 1, A, "a"); await version(first, 2, A, "b");
      // The key ends where version 3 ended. Version 5, the text it is the beginning of, does not hold one: more was typed right behind it.
      await version(long, 1, A, "clean"); await version(long, 2, A, "clean too"); await version(long, 3, A, null, EXACT.length);
      await version(long, 4, A, null, EXACT.length + 2); await version(long, 5, A, `${EXACT}zzz`); await version(long, 6, A, "x"); await version(long, 7, A, null, 3);
      await version(last, 1, A, `had ${KEY}`); await version(last, 2, A, "ok");
      await version(trashed, 1, A, "t1"); await version(trashed, 2, A, "t2");
      await claimed();
      let calls = 0;
      while (!(await drainTeamDeletion(w.env, A, { some })).done) expect(++calls).toBeLessThan(60);
      const at = (id: string, stay: number, all: number) => Array.from({ length: all }, (_, i) => `${id}/${i + 1} ${i < stay ? A : B}`);
      expect(await stamps()).toEqual([...at(first, 0, 2), ...at(long, 3, 7), ...at(last, 1, 2), ...at(trashed, 0, 2)].sort());
    });

    it("goes on where a run that was cut off had got to, and leaves behind what was written since", async () => {
      const long = await note(bo, A, "now");
      for (let seq = 1; seq <= 30; seq++) await version(long, seq, A, `text ${seq}`);
      await claimed();
      const db = w.env.DB as any, batch = db.batch;
      let reads = 0;
      db.batch = async (list: { sourceSql?(): string }[]) => {
        if (list.some((s) => s.sourceSql?.().includes("octet_length(h.content)")) && ++reads === 6) throw new Error("ended");
        return batch.call(db, list);
      };
      await drainTeamDeletion(w.env, A, { some: small });
      await expect(drainTeamDeletion(w.env, A, { some: small })).rejects.toThrow("ended");
      expect((await claimOf()).hist).toEqual([long, 30, 26, -1]);
      expect(await where(long)).toBe(A);
      await version(long, 31, A, "written since");
      for (let i = 0; !(await drainTeamDeletion(w.env, A, { some: small })).done; i++) expect(i).toBeLessThan(10);
      // Each version once, and the one that failed.
      expect(reads).toBe(31);
      expect((await stamps()).filter((s) => s.endsWith(A))).toEqual([`${long}/31 ${A}`]);
    });

    it("puts a text together from the versions of another locker too, which stay there", async () => {
      const been = await note(bo, A, "clean");
      await version(been, 1, A, null, KEY.length); await version(been, 2, bo.personal, `${KEY} and more`); await version(been, 3, A, "a clean text that is longer than the key was in the first version");
      await merge();
      expect(await stamps()).toEqual([`${been}/1 ${A}`, `${been}/2 ${bo.personal}`, `${been}/3 ${B}`]);
    });
  });

  it("gives a skill a new name where the other locker has one, with hashes that fit", async () => {
    await skill("s1", A, "report"); await skill("s2", B, "report", "Another."); await skill("s3", B, "report-2");
    const done = await merge();
    expect(done.body.skills_renamed).toEqual([{ from: "report", to: "report-3" }]);
    expect(await w.row(`SELECT workspace_id AS ws, name FROM skills WHERE id = 's1'`)).toEqual({ ws: B, name: "report-3" });
    expect((await w.row(`SELECT hash FROM skill_versions WHERE skill_id = 's1'`)).hash).toBe(await skillHash({ name: "report-3", description: "What it does", text: "Do report." }));
  });

  it("makes one of two projects with the same name, and finds the notes of both", async () => {
    await project(A, "beta-a", "Beta", '["infra"]'); await project(B, "beta-b", "beta");
    const theirs = await note(bo, A, "from a", { tags: '["project:beta-a"]' });
    await note(cy, B, "from b", { tags: '["project:beta-b"]' });
    await merge();
    const rows = await w.rows(`SELECT id, aliases FROM projects WHERE workspace_id = ?`, B);
    expect(rows).toEqual([{ id: "beta-b", aliases: '["infra","project:beta-a"]' }]);
    const list = await w.rest(cy, "GET", "/list?project=beta-b&n=20");
    expect(JSON.stringify(list.body)).toContain(theirs);
    // The screen sends the aliases back as they are when somebody edits the project.
    const saved = await w.rest(cy, "PATCH", "/projects/beta-b", { aliases: ["infra", "project:beta-a", "new"], workspace: B, team: B });
    expect(saved.status).toBe(200);
    expect((await w.rest(cy, "PATCH", "/projects/beta-b", { aliases: ["project:other"], workspace: B, team: B })).status).toBe(400);
  });

  it("points connected apps at the other locker and ends the keys", async () => {
    await put(w.admin, B);
    await notion({ mirrorWorkspace: "company", mirrorTeamId: A });
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('k1', 'Nightly', 'h1', ?, ?, 1), ('k3', 'Elsewhere', 'h3', ?, ?, 1)`, JSON.stringify([A]), bo.id, JSON.stringify([B]), ada.id);
    await merge();
    expect(JSON.parse((await w.env.OAUTH_KV.get("integrations:notion"))!).config.mirrorTeamId).toBe(B);
    expect((await w.rows(`SELECT id FROM export_tokens WHERE revoked_at IS NOT NULL`)).map((r) => r.id)).toEqual(["k1"]);
    expect(await w.rows(`SELECT workspace_id AS ws FROM admin_events WHERE event = 'integration_layer_changed' ORDER BY ws`)).toEqual([{ ws: A }, { ws: B }]);
  });

  describe("a connected app that cannot be written just then", () => {
    const now = async () => JSON.parse((await w.env.OAUTH_KV.get("integrations:notion"))!).config.mirrorTeamId;
    const along = async () => JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting).along;
    /** From the moment the app is about to be written until the call has ended, nobody can read whether its record is current. */
    const unreadable = async <T>(call: () => Promise<T>): Promise<T> => {
      const db = w.env.DB as any; const prepare = db.prepare;
      before("'integration_layer_changed'", async () => {
        db.prepare = (sql: string) => { if (sql.includes("LEFT JOIN app_secrets")) throw new Error("D1 is not there"); return prepare.call(db, sql); };
      });
      try { return await call(); } finally { db.prepare = prepare; }
    };

    it("is written by the next call, in a merge and in an undo", async () => {
      await notion({ mirrorWorkspace: "company", mirrorTeamId: A });
      const { seen } = (await preview()).body;
      const first = await unreadable(() => post(ada, "/moves", { from: A, to: B, seen }));
      expect(first.status).toBe(202);
      expect([await now(), await along()]).toEqual([A, undefined]);
      const { body } = await through(ada, first);
      expect([body.state, await now()]).toEqual(["moved", B]);
      const back = await unreadable(() => post(ada, "/moves/undo", { id: body.id }));
      expect([back.status, await now()]).toEqual([202, B]);
      expect((await through(ada, back)).status).toBe(200);
      expect(await now()).toBe(A);
      expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'integration_layer_changed'`)).toHaveLength(4);
    });

    it("holds nothing up when it was disconnected meanwhile", async () => {
      await notion({ mirrorWorkspace: "company", mirrorTeamId: A });
      const { seen } = (await preview()).body;
      before("'integration_layer_changed'", () => w.env.OAUTH_KV.delete("integrations:notion"));
      const first = await post(ada, "/moves", { from: A, to: B, seen });
      expect(await along()).toBe(1);
      expect((await through(ada, first)).body.state).toBe("moved");
    });
  });

  it("takes waiting requests along, and closes those of people who stay out", async () => {
    const eve = await w.person("Eve"); await put(eve, A);
    const mine = await note(bo, bo.personal, "please share"); const hers = await note(eve, eve.personal, "me too");
    const live = await note(bo, A, "text"); const doubled = await note(bo, A, "same"); await note(cy, B, "same");
    const ask = (id: string, kind: string, entry: string, who: Person) => w.run(
      `INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, status, created_at) VALUES (?, ?, ?, ?, ?, 'x', 'h', 'pending', 1)`, id, kind, entry, A, who.id);
    await ask("r1", "share", mine, bo); await ask("r2", "share", hers, eve); await ask("r3", "edit", live, bo); await ask("r4", "edit", doubled, bo);
    await merge(ada, { leave: [eve.id] });
    expect(await w.rows(`SELECT id, status, team_id AS team, entry_id AS entry FROM share_requests ORDER BY id`)).toEqual([
      { id: "r1", status: "pending", team: B, entry: mine }, { id: "r2", status: "closed", team: A, entry: hers },
      { id: "r3", status: "pending", team: B, entry: live }, { id: "r4", status: "closed", team: B, entry: `moving:${doubled}` },
    ]);
  });
});

describe("a note both lockers have", () => {
  it("is kept once: the other goes to the trash marked as merged, its links to the one that stays", async () => {
    const mine = await note(bo, A, "same words", { vector_ids: '["vec-1"]' }); const kept = await note(cy, B, "same words"); const other = await note(bo, A, "linked");
    await link("e1", mine, other);
    const gone: string[] = [];
    (w.env.VECTORIZE as any).deleteByIds = async (ids: string[]) => { gone.push(...ids); };
    const done = await merge();
    expect(done.body).toMatchObject({ moved: 2, doubled: 1 });
    const queued = await Promise.all((await w.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" })).keys.map((k) => w.env.OAUTH_KV.get(k.name)));
    expect(JSON.stringify([gone, queued])).toContain("vec-1");
    expect(await where(mine)).toBeUndefined();
    expect(await where(kept)).toBe(B);
    expect(await w.row(`SELECT workspace_id AS ws, reason FROM entries_trash WHERE id = ?`, mine)).toEqual({ ws: B, reason: "merged" });
    expect(await w.rows(`SELECT source_id AS s, target_id AS t, workspace_id AS ws FROM edges`)).toEqual([{ s: kept, t: other, ws: B }]);
    const event = await w.row(`SELECT payload FROM entry_events WHERE entry_id = ? AND event = 'deleted'`, mine);
    expect(JSON.parse(event.payload)).toMatchObject({ reason: "merged", trash: true, mergedInto: kept });
    expect(await w.rows(`SELECT 1 FROM locker_move_twins`)).toHaveLength(0);
  });

  it("only when the one that stays has every tag, project and date somebody gave the other", async () => {
    const stay: string[] = [];
    const pair = async (a: Record<string, unknown>, b: Record<string, unknown>, n = stay.length) => { stay.push(await note(bo, A, `text ${n}`, a)); await note(cy, B, `text ${n}`, b); };
    await pair({ tags: '["project:alpha"]' }, {});
    await pair({ tags: '["Garden"]' }, { tags: '["garden"]' });
    await pair({ tags: '["capsule:core"]' }, {});
    await pair({ tags: '["kind:semantic","outcome:good"]' }, { tags: '["kind:semantic"]' });
    await pair({ when_at: 9 }, { when_at: 8 });
    expect((await preview()).body.doubled).toBe(0);
    const goes = await note(bo, A, "goes", { tags: '["project:alpha","garden","kind:episodic","volatility:durable","rolled-up"]', when_at: 9 });
    await note(cy, B, "goes", { tags: '["garden","own","project:alpha","kind:semantic"]', when_at: 9 });
    const odd = await note(bo, A, "odd", { tags: "no list" }); await note(cy, B, "odd", { tags: '["x"]' });
    expect((await preview()).body.doubled).toBe(2);
    expect((await merge()).body).toMatchObject({ moved: 7, doubled: 2 });
    expect(await w.rows(`SELECT id FROM entries_trash ORDER BY id`)).toEqual([goes, odd].sort().map((id) => ({ id })));
    for (const id of stay) expect(await where(id)).toBe(B);
  });

  describe("that began at another time", () => {
    const at = (n: number) => 1_700_000_000_000 + n * DAY;
    const began = async (id: string) => w.row(`SELECT valid_from AS stated, COALESCE(valid_from, created_at) AS start FROM entries WHERE id = ?`, id);
    const asOf = async (n: number) => (await w.rest(cy, "GET", `/recall?query=${encodeURIComponent("garden gate")}&as_of=${new Date(at(n) + 1).toISOString()}`)).body;

    it("the one that stays takes over the earlier start, and an undo gives it back", async () => {
      const mine = await note(bo, A, "The garden gate is green", { created_at: at(1) }); const kept = await note(cy, B, "The garden gate is green", { created_at: at(5) });
      const { body } = await merge();
      expect(body).toMatchObject({ moved: 1, doubled: 1 });
      expect(await began(kept)).toEqual({ stated: at(1), start: at(1) });
      expect(JSON.stringify(await asOf(3))).toContain(kept);
      expect(await w.rows(`SELECT reason, json_extract(state, '$.valid_from') AS v FROM entry_versions WHERE entry_id = ?`, kept)).toEqual([{ reason: "validity", v: null }]);
      await undo(body.id);
      expect(await began(kept)).toEqual({ stated: null, start: at(5) });
      expect(await began(mine)).toEqual({ stated: null, start: at(1) });
      expect(await where(mine)).toBe(A);
      expect(JSON.stringify(await asOf(3))).not.toContain(kept);
    });
    it("one that began later changes nothing", async () => {
      await note(bo, A, "same", { created_at: at(5) }); const kept = await note(cy, B, "same", { created_at: at(1) });
      expect((await merge()).body.doubled).toBe(1);
      expect(await began(kept)).toEqual({ stated: null, start: at(1) });
      expect(await w.rows(`SELECT 1 FROM entry_versions`)).toHaveLength(0);
    });
    it("two of them into one, and back", async () => {
      const [one, two] = [await note(bo, A, "same", { created_at: at(3) }), await note(ada, A, "same", { created_at: at(1), valid_from: at(2) })];
      const kept = await note(cy, B, "same", { created_at: at(5), valid_from: at(4) });
      const { body } = await merge();
      expect(body.doubled).toBe(2);
      expect((await began(kept)).stated).toBe(at(2));
      await undo(body.id);
      expect([await began(one), await began(two), await began(kept)]).toEqual([{ stated: null, start: at(3) }, { stated: at(2), start: at(2) }, { stated: at(4), start: at(4) }]);
    });
    it("a start somebody gave the one that stays meanwhile is left alone", async () => {
      await note(bo, A, "same", { created_at: at(1) }); const kept = await note(cy, B, "same", { created_at: at(5) });
      const { body } = await merge();
      await w.run(`UPDATE entries SET valid_from = ? WHERE id = ?`, at(4), kept);
      await undo(body.id);
      expect((await began(kept)).stated).toBe(at(4));
    });
    it("the earliest start stays while a later merge into the same locker does", async () => {
      await team("ws-c", "Third", Date.now() + 3000); await put(ada, "ws-c", "owner");
      await note(bo, A, "same", { created_at: at(1) }); await note(ada, "ws-c", "same", { created_at: at(3) }); const kept = await note(cy, B, "same", { created_at: at(5) });
      const first = (await merge()).body.id; vi.setSystemTime(Date.now() + 1000);
      const second = (await through(ada, await start(ada, {}, "ws-c", B))).body.id;
      await undo(first);
      expect((await began(kept)).start).toBe(at(1));
      await undo(second);
      expect((await began(kept)).start).toBe(at(1));
    });
    it("both stay when they are retired: a search as of a past day goes by when each was saved, and that does not move", async () => {
      const tags = '["status:deprecated"]';
      const mine = await note(bo, A, "The garden gate is green", { created_at: at(1), tags }); await note(cy, B, "The garden gate is green", { created_at: at(5), tags });
      expect((await preview()).body.doubled).toBe(0);
      expect((await merge()).body).toMatchObject({ moved: 1, doubled: 0 });
      expect(await where(mine)).toBe(B);
    });
    it("both stay when one of them once said something else", async () => {
      const said = (id: string, content: string | null, length: number | null) => w.run(
        `INSERT INTO entry_versions (entry_id, workspace_id, seq, content, prior_length, tags, reason, created_at) VALUES (?, ?, 1, ?, ?, '[]', 'update', 5)`, id, A, content, length);
      await said(await note(bo, A, "one"), "before", null); await note(cy, B, "one");
      await note(bo, A, "two"); await said(await note(cy, B, "two"), null, 1);
      await said(await note(bo, A, "tags only"), null, 9); await note(cy, B, "tags only");
      expect((await preview()).body.doubled).toBe(1);
      expect((await merge()).body.doubled).toBe(1);
    });
    it("both stay when the later one replaced a note", async () => {
      const replaces = (id: string, a: string, b: string, ws: string) => w.run(
        `INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, 'supersedes', 1, 'system', '{}', 1, 1, ?)`, id, a, b, ws);
      const later = await note(bo, A, "one", { created_at: at(5) }); await note(cy, B, "one", { created_at: at(1) });
      await replaces("r1", later, await note(bo, A, "old one", { valid_until: at(5) }), A);
      const first = await note(bo, A, "two", { created_at: at(1) }); const kept = await note(cy, B, "two", { created_at: at(5) }); const old = await note(bo, A, "old two", { valid_until: at(1) });
      await replaces("r2", first, old, A);
      expect((await merge()).body.doubled).toBe(1);
      expect(await w.row(`SELECT source_id AS s FROM edges WHERE target_id = ?`, old)).toEqual({ s: kept });
      expect((await began(kept)).start).toBe(at(1));
    });
  });

  it("a tag that comes to the first one after the merge began keeps both", async () => {
    const mine = await note(bo, A, "same"); await note(cy, B, "same");
    before("INSERT INTO entry_events", () => w.run(`UPDATE entries SET tags = '["late"]' WHERE id = ?`, mine));
    await merge();
    expect(await w.rows(`SELECT 1 FROM entries_trash`)).toHaveLength(0);
    expect(await w.row(`SELECT workspace_id AS ws, tags FROM entries WHERE id = ?`, mine)).toEqual({ ws: B, tags: '["late"]' });
  });

  it("only when the text is exactly the same and both are as current", async () => {
    const pairs = [["Same", "same"], ["a b", "a  b"], ["x", "x "]];
    for (const [a, b] of pairs) { await note(bo, A, a); await note(cy, B, b); }
    await note(bo, A, "old", { valid_until: 5 }); await note(cy, B, "old");
    await note(bo, A, "draft"); await note(cy, B, "draft", { tags: '["status:draft"]' });
    await note(bo, A, "held", { tags: '["quarantine:hidden"]' }); await note(cy, B, "held", { tags: '["quarantine:hidden"]' });
    await note(bo, A, "synced", { source: "notion" }); await note(cy, B, "synced");
    const long = "y".repeat(80);
    await note(bo, A, `${long}1`); await note(cy, B, `${long}2`);
    expect((await preview()).body.doubled).toBe(0);
    await merge();
    expect(await w.rows(`SELECT 1 FROM entries_trash`)).toHaveLength(0);
  });

  it("moves like any other when the one it matched was changed in the meantime", async () => {
    for (let i = 0; i < TEAM_DELETE_CHUNK; i++) await note(bo, A, `n${i}`);
    const mine = await note(bo, A, "same"); const kept = await note(cy, B, "same");
    const first = await start();
    await w.run(`UPDATE entries SET content = 'changed' WHERE id = ?`, kept);
    await through(ada, first);
    expect(await where(mine)).toBe(B);
    expect(await w.rows(`SELECT 1 FROM entries_trash`)).toHaveLength(0);
  });

  it("stays in the trash as long as the merge can be undone, whatever the trash keeps", async () => {
    const mine = await note(bo, A, "same"); await note(cy, B, "same");
    await merge();
    vi.setSystemTime(Date.now() + 20 * DAY);
    await runNightlyCleanup(w.env, w.ctx); await w.flush();
    expect(await w.rows(`SELECT id FROM entries_trash`)).toEqual([{ id: mine }]);
  });
});

describe("while it runs", () => {
  it.each([
    ["text", `UPDATE entries SET content = ?1, updated_at = 5 WHERE id = ?2`, KEY], ["tags", `UPDATE entries SET tags = json_array(?1) WHERE id = ?2`, KEY],
    ["source", `UPDATE entries SET source = ?1 WHERE id = ?2`, KEY], ["date label", `UPDATE entries SET when_label = ?1 WHERE id = ?2`, KEY],
  ])("a note whose %s was changed after it was looked at is looked at again", async (what, sql, value) => {
    const [id, other] = [await note(bo, A, "one"), await note(bo, A, "two")];
    before("UPDATE entries SET workspace_id", () => w.run(sql, value, id));
    const { body } = await merge();
    expect(body.state).toBe("moved");
    expect(await where(other)).toBe(B);
    expect(await where(id)).toBe(what === "date label" ? B : bo.personal);
    expect(JSON.stringify(await w.rows(`SELECT * FROM entries WHERE workspace_id = ?`, B))).not.toContain(KEY);
  });

  it("goes on from where it stopped, by the nightly run too", async () => {
    for (let i = 0; i < 3 * TEAM_DELETE_CHUNK; i++) await note(bo, A, `n${i}`);
    expect((await start()).status).toBe(202);
    await runNightlyCleanup(w.env, w.ctx); await w.flush();
    expect((await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, A))).toHaveLength(0);
    expect((await get(ada, "/moves")).body.moves[0]).toMatchObject({ state: "moved" });
  });

  it("answers 202 when a step fails, and finishes later", async () => {
    await note(bo, A, "one");
    const seen = (await preview()).body.seen;
    const put = w.env.OAUTH_KV.list;
    (w.env.OAUTH_KV as any).list = async () => { throw new Error("KV is down"); };
    const res = await post(ada, "/moves", { from: A, to: B, seen });
    (w.env.OAUTH_KV as any).list = put;
    expect(res).toMatchObject({ status: 202, body: { state: "moving", left: 1 } });
    expect((await through(ada, res)).body.state).toBe("moved");
  });

  it("a failed step of an undo says how many still have to go back", async () => {
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 1; i++) await note(bo, A, `n${i}`);
    const { id } = (await merge()).body;
    await post(ada, "/moves/undo", { id }); // The first step brings along what is not a note.
    const { left } = (await post(ada, "/moves/continue", { id })).body;
    expect(left).toBe(TEAM_DELETE_CHUNK + 1);
    const list = w.env.OAUTH_KV.list;
    (w.env.OAUTH_KV as any).list = async () => { throw new Error("KV is down"); };
    const res = await post(ada, "/moves/continue", { id });
    (w.env.OAUTH_KV as any).list = list;
    expect(res).toMatchObject({ status: 202, body: { state: "undoing", left } });
    // The same when a run has only room for what an earlier one still owes the search index.
    const owed = ["x", "y"].map((n) => ({ id: n, to: A, vectorIds: "[]" }));
    await w.env.OAUTH_KV.put(`team-delete:restamp:${A}:n`, JSON.stringify(owed));
    expect(await drainTeamDeletion(w.env, A, { some: () => 1 })).toMatchObject({ done: false, remaining: left });
    expect((await through(ada, res)).body.state).toBe("undone");
  });

  it("only one of two merges at once wins, and A into B while B goes into C cannot both be", async () => {
    await team("ws-c", "Third", Date.now() + 3000); await put(ada, "ws-c", "owner");
    for (let i = 0; i < 10; i++) {
      const ab = (await preview()).body.seen; const bc = (await preview(ada, B, "ws-c")).body.seen;
      const res = await Promise.all([
        post(ada, "/moves", { from: A, to: B, seen: ab }), post(ada, "/moves", { from: A, to: B, seen: ab }), post(ada, "/moves", { from: B, to: "ws-c", seen: bc }),
      ]);
      expect(res.filter((r) => r.status < 300)).toHaveLength(1);
      expect(res.filter((r) => r.status === 409)).toHaveLength(2);
      expect(await w.rows(`SELECT 1 FROM workspaces WHERE deleting <> ''`)).toHaveLength(1);
      const won = res.find((r) => r.status < 300)!;
      expect((await undo((await through(ada, won)).body.id)).body.state).toBe("undone");
    }
  });

  it("a note saved into the old locker after the claim still comes over", async () => {
    await note(bo, A, "one");
    await merge();
    const late = await note(bo, A, "late");
    await runNightlyCleanup(w.env, w.ctx); await w.flush();
    expect(await where(late)).toBe(B);
  });

  it("nobody but who made it, or the install's owner, goes on with it, and deleting's continue does not know it", async () => {
    for (let i = 0; i < TEAM_DELETE_CHUNK + 1; i++) await note(bo, A, `n${i}`);
    const { body } = await start();
    expect((await post(cy, "/moves/continue", { id: body.id })).status).toBe(404);
    expect((await get(cy, "/moves")).body.moves).toEqual([]);
    expect((await post(ada, "/team/delete/continue", { team: A })).status).toBe(404);
    expect((await through(w.admin, await post(w.admin, "/moves/continue", { id: body.id }))).body.state).toBe("moved");
  });

  it("the locker that received can neither be deleted nor merged on until it is final", async () => {
    const { body } = await merge();
    await team("ws-c", "Third", Date.now() + 3000); await put(ada, "ws-c", "owner");
    expect(await preview(ada, B, "ws-c")).toMatchObject({ status: 409, body: { code: "merge_open" } });
    expect(await post(ada, "/team/delete", { team: B, to: "authors", confirmName: "Field" })).toMatchObject({ status: 409, body: { code: "merge_open" } });
    expect((await through(ada, await post(ada, "/moves/finish", { id: body.id }))).body).toMatchObject({ state: "final", can_undo: false });
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, A)).toHaveLength(0);
    expect((await preview(ada, B, "ws-c")).status).toBe(200);
  });
});

describe("undo", () => {
  it("puts everything back where it was", async () => {
    const eve = await w.person("Eve"); await put(eve, A, "contributor"); await sync();
    await w.run(`UPDATE users SET default_team = ? WHERE id = ?`, A, bo.id);
    await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g1', 'Designers', ?, 1)`, A);
    await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES ('g1', ?)`, eve.id);
    await w.run(`INSERT OR IGNORE INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, eve.id);
    await w.run(`UPDATE memberships SET by_group = 1 WHERE user_id = ? AND workspace_id = ?`, eve.id, A);
    await skill("s1", A, "report"); await skill("s2", B, "report"); await skill("s3", A, "plain");
    await project(A, "alpha", "Alpha"); await project(A, "beta-a", "Beta"); await project(B, "beta-b", "beta", '["own"]');
    await notion({ mirrorWorkspace: "company", mirrorTeamId: A });
    const one = await note(bo, A, "one", { tags: '["project:alpha"]' }); const same1 = await note(bo, A, "same 1"); const same2 = await note(bo, A, "same 2");
    await note(cy, B, "same 1"); await note(cy, B, "same 2"); const theirs = await note(cy, B, "theirs");
    await link("e1", same1, same2); await link("e2", same1, one);
    await w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (1, ?, ?, 1, 'before', '[]', ?, 'rest', 'update', 5)`, one, A, bo.id);
    const thrown = await note(bo, A, "thrown"); await w.rest(bo, "POST", "/forget", { id: thrown });
    const state = async () => JSON.stringify([
      await w.rows(`SELECT id, workspace_id, content, tags FROM entries ORDER BY id`), await w.rows(`SELECT id, source_id, target_id, workspace_id FROM edges ORDER BY id`),
      await w.rows(`SELECT id, workspace_id, reason FROM entries_trash ORDER BY id`), await w.rows(`SELECT user_id, workspace_id, role, by_group FROM memberships ORDER BY user_id, workspace_id`),
      await w.rows(`SELECT id, workspace_id, name FROM skills ORDER BY id`), await w.rows(`SELECT skill_id, number, hash FROM skill_versions ORDER BY skill_id`),
      await w.rows(`SELECT id, workspace_id, aliases FROM projects ORDER BY id, workspace_id`), await w.rows(`SELECT id, default_team FROM users ORDER BY id`),
      await w.rows(`SELECT id, workspace_id FROM scim_groups`), await w.rows(`SELECT id, workspace_id FROM entry_versions`),
      await w.rows(`SELECT workspace_id, n FROM entry_counts WHERE n > 0 ORDER BY workspace_id`),
      JSON.parse((await w.env.OAUTH_KV.get("integrations:notion"))!).config,
    ]);
    const before = await state();
    const { body } = await merge();
    expect(await state()).not.toBe(before);
    const added = await note(cy, B, "written after");
    expect((await get(ada, `/moves/undo?id=${body.id}`)).body).toMatchObject({ ok: true, back: 4, gone: 0, moved_on: 0, with_authors: 0, people_back: 4, people_joined: 2 });
    const res = await undo(body.id);
    expect(res).toMatchObject({ status: 200, body: { state: "undone", back: 4, gone: 0, moved_on: 0, with_authors: 0, people_not_back: 0 } });
    expect(await where(added)).toBe(B);
    expect(await where(theirs)).toBe(B);
    await w.run(`DELETE FROM entries WHERE id = ?`, added);
    expect(await state()).toBe(before);
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, A)).deleting).toBe("");
    expect((await w.rest(bo, "GET", "/team/workspaces")).body.teams.map((t: any) => t.id)).toContain(A);
    const event = await w.row(`SELECT payload FROM admin_events WHERE event = 'locker_merge_undone'`);
    expect(JSON.parse(event.payload)).toEqual({ name: "Design", into: B, intoName: "Field", back: 4, people: 4 });
    expect((await merge()).body.state).toBe("moved");
  });

  it("leaves what is used in the other locker since: a project, a group's person", async () => {
    await project(A, "alpha", "Alpha");
    const { body } = await merge();
    await note(cy, B, "in it", { tags: '["project:alpha"]' });
    await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('g2', 'Field people', ?, 1)`, B);
    await w.run(`INSERT INTO scim_group_members (group_id, user_id) VALUES ('g2', ?)`, bo.id);
    await w.run(`INSERT OR IGNORE INTO scim_users (user_id, user_name, synced_at, trust) VALUES (?1, ?1, 0, 'sync')`, bo.id);
    await undo(body.id);
    expect(await w.rows(`SELECT id FROM projects WHERE workspace_id = ?`, B)).toEqual([{ id: "alpha" }]);
    expect((await people(B)).map((p) => p.id)).toContain(bo.id);
  });

  it("whom a group put there does not come back when nobody is sure any more that the account is theirs", async () => {
    await sync();
    const [sure, unsure] = [await byGroup("Sure"), await byGroup("Unsure")];
    await group("g-keep", A, sure, unsure);
    const { body } = await merge();
    await w.run(`UPDATE scim_users SET trust = '' WHERE user_id = ?`, unsure.id);
    await undo(body.id);
    const back = await w.rows(`SELECT user_id FROM memberships WHERE workspace_id = ? AND by_group = 1`, A);
    expect(back).toEqual([{ user_id: sure.id }]);
  });

  it("whom a group put there comes back only while that group has them and can be linked again, never on their own account", async () => {
    await sync();
    const [stays, left, gone, moved, both] = [await byGroup("Stays", "approver"), await byGroup("Left"), await byGroup("Gone"), await byGroup("Moved"), await w.person("Both")];
    await put(both, A, "approver");
    await group("g-keep", A, stays, left, both); await group("g-gone", A, gone, both); await group("g-moved", A, moved);
    const shown = (await preview()).body.will_join;
    expect(shown.find((p: any) => p.id === stays.id).by_group).toBe(true);
    expect(shown.find((p: any) => p.id === both.id).by_group).toBe(false);
    const { body } = await merge();
    // The groups have ended, so whom they brought is in the other locker as if added by hand.
    expect(await w.rows(`SELECT by_group FROM memberships WHERE workspace_id = ? AND by_group = 1`, B)).toEqual([]);
    await w.run(`DELETE FROM scim_group_members WHERE group_id = 'g-keep' AND user_id = ?`, left.id);
    await w.run(`DELETE FROM scim_group_members WHERE group_id = 'g-gone'`); await w.run(`DELETE FROM scim_groups WHERE id = 'g-gone'`);
    await team("ws-c", "Third", Date.now() + 3000); await w.run(`UPDATE scim_groups SET workspace_id = 'ws-c' WHERE id = 'g-moved'`);
    expect((await get(ada, `/moves/undo?id=${body.id}`)).body).toMatchObject({ people_back: 5, people_not_back: 3 });
    expect((await undo(body.id)).body).toMatchObject({ state: "undone", people_not_back: 3 });
    const rows = await w.rows(`SELECT user_id AS id, role, by_group FROM memberships WHERE workspace_id = ?`, A);
    const of = (p: Person) => rows.find((r) => r.id === p.id);
    expect(of(stays)).toMatchObject({ role: "member", by_group: 1 });
    expect(of(both)).toMatchObject({ role: "approver", by_group: 0 });
    for (const p of [left, gone, moved]) {
      expect(of(p)).toBeUndefined();
      expect((await people(B)).map((x) => x.id)).not.toContain(p.id);
    }
    expect(await w.rows(`SELECT id, workspace_id AS ws FROM scim_groups ORDER BY id`)).toEqual([{ id: "g-keep", ws: A }, { id: "g-moved", ws: "ws-c" }]);
  });

  it("nobody comes back who was removed since, also when they are here again", async () => {
    const [gone, back, stays] = [await w.person("Gone"), await w.person("Back"), await w.person("Stays")];
    await put(gone, A); await put(back, A, "owner"); await put(stays, A, "approver");
    await w.run(`UPDATE users SET default_team = ? WHERE id = ?`, A, back.id);
    expect((await post(w.admin, "/leavers/settings", { on: true })).status).toBe(200);
    (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }) };
    const { body } = await merge();
    for (const p of [gone, back]) expect((await post(w.admin, "/team/members/remove", { id: p.id })).body).toMatchObject({ kept: true });
    expect((await post(w.admin, "/leavers/return", { id: back.id })).status).toBe(200);
    await put(back, B); await w.run(`UPDATE users SET default_team = ? WHERE id = ?`, B, back.id);
    expect((await get(ada, `/moves/undo?id=${body.id}`)).body).toMatchObject({ people_not_back: 2 });
    expect((await undo(body.id)).body).toMatchObject({ state: "undone", people_not_back: 2 });
    const now = await people(A);
    expect(now.map((p: any) => p.id)).not.toContain(gone.id);
    expect(now.map((p: any) => p.id)).not.toContain(back.id);
    expect(now).toContainEqual({ id: stays.id, role: "approver" });
    expect(await people(B)).toContainEqual({ id: back.id, role: "member" });
    expect(await w.row(`SELECT default_team AS t FROM users WHERE id = ?`, back.id)).toEqual({ t: B });
  });

  it("a removal that is refused at the last moment takes nobody out of an undo", async () => {
    const eve = await w.person("Eve"); await put(eve, A);
    const { body } = await merge();
    before("SET removed_at", () => hold("person", eve.id));
    expect((await post(w.admin, "/team/members/remove", { id: eve.id })).status).toBeGreaterThanOrEqual(400);
    await w.run(`UPDATE holds SET ended_at = 2`);
    expect((await undo(body.id)).body).toMatchObject({ state: "undone", people_not_back: 0 });
    expect((await people(A)).map((p: any) => p.id)).toContain(eve.id);
  });

  it("no group comes back once account sync is off", async () => {
    const eve = await byGroup("Eve"); await group("g1", A, eve);
    const { body } = await merge();
    expect((await undo(body.id)).body.people_not_back).toBe(1);
    expect((await people(A)).map((p) => p.id)).not.toContain(eve.id);
    expect(await w.row(`SELECT workspace_id AS ws FROM scim_groups`)).toEqual({ ws: "" });
  });

  it("nobody removed or suspended since comes back; somebody suspended before does", async () => {
    const eve = await w.person("Eve"); await put(eve, A); await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, eve.id);
    const { body } = await merge();
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, bo.id); await w.run(`UPDATE users SET removed_at = 5 WHERE id = ?`, di.id);
    expect((await undo(body.id)).body.people_not_back).toBe(2);
    expect((await people(A)).map((p) => p.id).sort()).toEqual([ada.id, eve.id].sort());
  });

  it("the preview counts the place somebody at the limit gets back", async () => {
    for (let i = 0; i < 39; i++) {
      await team(`ws-x${i}`, `X${i}`, Date.now());
      await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, bo.id, `ws-x${i}`);
    }
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id NOT IN (?, ?) AND workspace_id NOT LIKE 'ws-x%'`, bo.id, A, bo.personal);
    const { body } = await merge();
    expect((await get(ada, `/moves/undo?id=${body.id}`)).body).toMatchObject({ people_back: 3, people_not_back: 0 });
    expect((await undo(body.id)).body.people_not_back).toBe(0);
  });

  it("does not leave the other locker without anybody who manages it", async () => {
    await put(w.admin, A);
    const { body } = await merge();
    await w.run(`DELETE FROM memberships WHERE workspace_id = ? AND user_id IN (?, ?)`, B, ada.id, cy.id);
    await undo(body.id, w.admin);
    expect((await people(B)).map((p) => p.id)).toContain(w.admin.id);
  });

  it("takes the requests back that still wait, and an old merge has no hand in what happens to the locker later", async () => {
    const live = await note(bo, A, "text");
    await w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, status, created_at) VALUES ('r1', 'edit', ?, ?, ?, 'x', 'h', 'pending', 1)`, live, A, bo.id);
    const { body } = await merge(); await undo(body.id);
    expect(await w.rows(`SELECT status, team_id AS team, entry_id AS entry FROM share_requests`)).toEqual([{ status: "pending", team: A, entry: live }]);
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK; i++) await note(bo, A, `n${i}`);
    expect((await post(ada, "/team/delete", { team: A, to: "authors", confirmName: "Design" })).status).toBe(202);
    const left = (await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, A)).length;
    expect(await post(ada, "/moves/continue", { id: body.id })).toMatchObject({ status: 200, body: { state: "undone" } });
    expect(await w.rows(`SELECT 1 FROM entries WHERE workspace_id = ?`, A)).toHaveLength(left);
  });

  it("says what cannot come back, and leaves it", async () => {
    const [gone, away, stays, key] = [await note(bo, A, "gone"), await note(bo, A, "away"), await note(bo, A, "stays"), await note(bo, A, `k ${KEY}`)];
    const { body } = await merge();
    await w.rest(cy, "POST", "/forget", { id: gone, permanent: true, purge: true });
    await w.run(`DELETE FROM entries_trash WHERE id = ?`, gone); await w.run(`DELETE FROM entries WHERE id = ?`, gone);
    expect((await w.rest(bo, "POST", "/share", { id: away, target: "personal", workspace: "personal" })).status).toBe(200);
    expect(await where(away)).toBe(bo.personal);
    expect((await undo(body.id)).body).toMatchObject({ state: "undone", back: 1, gone: 1, moved_on: 1, with_authors: 1 });
    expect(await where(stays)).toBe(A);
    expect(await where(key)).toBe(bo.personal);
  });

  it("does not take history from before the merge that belongs to the other locker", async () => {
    const n = await note(ada, A, "now");
    const version = (id: number, seq: number, at: number) =>
      w.run(`INSERT INTO entry_versions (id, entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at) VALUES (?, ?, ?, ?, 'x', '[]', ?, 'rest', 'update', ?)`, id, n, seq === 1 ? B : A, seq, ada.id, at);
    await version(1, 1, 10); await version(2, 2, 30);
    await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES ('m1', ?, ?, 'shared', ?, 20)`, n, ada.id, JSON.stringify({ workspaceId: A, fromWorkspaceId: B, channel: "rest" }));
    await undo((await merge()).body.id);
    expect(await w.rows(`SELECT id, workspace_id AS ws FROM entry_versions ORDER BY id`)).toEqual([{ id: 1, ws: B }, { id: 2, ws: A }]);
  });

  it("keeps who has a role in the other locker since, and who is at the limit of lockers", async () => {
    const { body } = await merge();
    await w.run(`UPDATE memberships SET role = 'contributor' WHERE user_id = ? AND workspace_id = ?`, bo.id, B);
    for (let i = 0; i < 40; i++) {
      await team(`ws-x${i}`, `X${i}`, Date.now());
      await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, di.id, `ws-x${i}`);
    }
    expect((await undo(body.id)).body.people_not_back).toBe(1);
    expect((await people(B)).map((p) => p.id)).toContain(bo.id);
    expect((await people(A)).map((p) => p.id).sort()).toEqual([ada.id, bo.id].sort());
  });

  it("only by who made it while they own the other locker, or the install's owner, and only in time", async () => {
    const { body } = await merge();
    expect((await post(cy, "/moves/undo", { id: body.id })).status).toBe(404);
    await w.setRole(ada, "member", B);
    expect((await post(ada, "/moves/undo", { id: body.id })).status).toBe(404);
    await w.setRole(ada, "owner", B);
    expect(await post(ada, "/moves/undo", { id: "nope" })).toMatchObject({ status: 404 });
    vi.setSystemTime(Date.now() + MERGE_UNDO_DAYS * DAY + 1);
    expect(await post(w.admin, "/moves/undo", { id: body.id })).toMatchObject({ status: 409, body: { code: "too_late" } });
  });

  it("stops halfway and goes on, and not twice at once", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2 * TEAM_DELETE_CHUNK + 1; i++) ids.push(await note(bo, A, `n${i}`));
    const { body } = await merge();
    const res = await Promise.all([post(ada, "/moves/undo", { id: body.id }), post(w.admin, "/moves/undo", { id: body.id })]);
    expect(res.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(await post(ada, "/moves/finish", { id: body.id })).toMatchObject({ status: 409, body: { code: "team_busy" } });
    await drainTeamDeletion(w.env, A);
    expect((await through(ada, await post(ada, "/moves/continue", { id: body.id }))).body).toMatchObject({ state: "undone", back: ids.length });
    for (const id of ids) expect(await where(id)).toBe(A);
  });
});

describe("after the last day", () => {
  it("the empty locker goes the way of a deleted one", async () => {
    const n = await note(bo, A, "one"); await project(A, "alpha", "Alpha");
    const { body } = await merge();
    await w.run(`DELETE FROM projects WHERE workspace_id = ?`, B);
    vi.setSystemTime(Date.now() + 29 * DAY);
    await runNightlyCleanup(w.env, w.ctx); await w.flush();
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, A)).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * DAY);
    await runNightlyCleanup(w.env, w.ctx); await w.flush();
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, A)).toHaveLength(0);
    expect(await where(n)).toBe(B);
    // Nothing is brought over a second time.
    expect(await w.rows(`SELECT 1 FROM projects WHERE workspace_id = ?`, B)).toHaveLength(0);
    expect(await w.row(`SELECT state, detail FROM locker_moves WHERE id = ?`, body.id)).toEqual({ state: "final", detail: "{}" });
  });
});
