/** Deleting a team: the claim, everything that stops reaching the team once it lands, and the drain that empties it. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { resetDatabaseInit } from "../../src/db/init";
import { TEAM_DELETE_CHUNK } from "../../src/constants";
import {
  FOREIGN_TEAM_MESSAGE, TEAM_DELETE_BUSY_MESSAGE, TEAM_DELETE_NAME_MESSAGE, TEAM_DELETE_ROOT_MESSAGE, TEAM_DELETE_SIGN_IN_MESSAGE,
} from "../../src/lib/scope";

const TEAM = "ws-design";
const OTHER = "ws-field";

let w: ApprovalTeam;
let ada: Person; // owner of TEAM and of OTHER
let bo: Person; // plain member of TEAM
let cy: Person; // owner of OTHER only

const addTeam = (id: string, name: string, at: number) =>
  w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, name, at);
const put = (who: Person, team: string, role = "member") =>
  w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, team, role);
const del = (who: { id: string }, body: Record<string, unknown>) => w.signedIn(who, "POST", "/team/delete", body);
const authors = (who: { id: string } = ada) => del(who, { team: TEAM, to: "authors", confirmName: "Design" });
const listed = async (who: { token: string }) =>
  (await w.rest(who, "GET", "/team/workspaces")).body.teams.map((t: { id: string }) => t.id) as string[];
/** More memories than one chunk of the drain, so a deletion stays under way after its first call. */
const fill = async (n = TEAM_DELETE_CHUNK + 1, who: Person = bo) => { for (let i = 0; i < n; i++) await w.seed(who, TEAM); };
/** Every batch queued for the pending-delete drain (one KV key each, src/vectorize/batch.ts), merged. */
const queuedDeletes = async () => {
  const { keys } = await w.env.OAUTH_KV.list({ prefix: "vectorize:pending-deletes" });
  return (await Promise.all(keys.map(async (k) => JSON.parse((await w.env.OAUTH_KV.get(k.name))!)))).flat();
};

beforeEach(async () => {
  w = await makeApprovalTeam();
  const now = Date.now();
  await addTeam(TEAM, "Design", now + 1000);
  await addTeam(OTHER, "Field", now + 2000);
  ada = await w.person("Ada");
  bo = await w.person("Bo");
  cy = await w.person("Cy");
  await put(ada, TEAM, "owner");
  await put(ada, OTHER, "owner");
  await put(bo, TEAM);
  await put(cy, OTHER, "owner");
});

afterEach(async () => { await w.close(); });

describe("POST /team/delete", () => {
  it("a team owner claims it, and it is gone from every list", async () => {
    expect((await listed(bo))).toContain(TEAM);
    const res = await authors();
    // Nothing in it to move, so the same call finishes the deletion.
    expect(res).toEqual({ status: 200, body: { ok: true, status: "deleted", moved: 0 } });
    for (const who of [ada, bo, w.admin]) expect(await listed(who)).not.toContain(TEAM);
    expect(await w.rows(`SELECT 1 FROM memberships WHERE workspace_id = ?`, TEAM)).toEqual([]);
    const event = await w.row(`SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = 'team_deleted'`);
    expect(event.actor_id).toBe(ada.id);
    expect(event.workspace_id).toBe(TEAM);
    expect(JSON.parse(event.payload)).toEqual({ name: "Design", to: "authors", target: "", memories: 0 });
  });

  it("the deployment owner may delete a team they are not on, into a team they own", async () => {
    await w.seed(bo, TEAM);
    await put(w.admin, OTHER);
    const res = await del(w.admin, { team: TEAM, to: "team", target: OTHER, confirmName: "Design" });
    expect(res.status).toBe(200);
    const event = await w.row(`SELECT payload FROM admin_events WHERE event = 'team_deleted'`);
    expect(JSON.parse(event.payload)).toEqual({ name: "Design", to: "team", target: OTHER, memories: 1 });
  });

  it("a plain member, or the owner of a different team, gets the same 404 as an unknown team", async () => {
    for (const who of [bo, cy]) {
      const res = await authors(who);
      expect(res.status).toBe(404);
      expect(res.body.error).toBe((await del(ada, { team: "ws-nope", to: "authors", confirmName: "x" })).body.error);
    }
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting).toBe("");
  });

  it("the company team cannot be deleted", async () => {
    const res = await del(w.admin, { team: w.team, to: "authors", confirmName: "Company" });
    expect(res).toMatchObject({ status: 400, body: { error: TEAM_DELETE_ROOT_MESSAGE } });
  });

  it("the team list marks the company team, and only it, as root", async () => {
    await put(w.admin, TEAM);
    const teams = (await w.rest(w.admin, "GET", "/team/workspaces")).body.teams as { id: string; root: boolean }[];
    expect(teams.length).toBeGreaterThan(1);
    expect(teams.filter((t) => t.root).map((t) => t.id)).toEqual([w.team]);
    expect(teams.filter((t) => t.id !== w.team).every((t) => t.root === false)).toBe(true);
  });

  it("the name must be typed exactly", async () => {
    for (const confirmName of ["design", "Design ", "Desig", undefined]) {
      const res = await del(ada, { team: TEAM, to: "authors", confirmName });
      expect(res).toMatchObject({ status: 400, body: { error: TEAM_DELETE_NAME_MESSAGE } });
    }
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting).toBe("");
  });

  it("into a team: only another team the caller owns", async () => {
    await w.run(`UPDATE memberships SET role = 'member' WHERE user_id = ? AND workspace_id = ?`, ada.id, OTHER);
    for (const target of [OTHER, TEAM, w.team, "ws-nope", undefined]) {
      const res = await del(ada, { team: TEAM, to: "team", target, confirmName: "Design" });
      expect(res).toMatchObject({ status: 400, body: { error: FOREIGN_TEAM_MESSAGE } });
    }
    expect((await del(ada, { team: TEAM, to: "elsewhere", confirmName: "Design" })).status).toBe(400);
  });

  it("refused while an integration saves into the team, naming it", async () => {
    await w.env.OAUTH_KV.put("integrations:notion", JSON.stringify({
      provider: "notion", config: { mirrorWorkspace: "company", mirrorTeamId: TEAM }, itemMap: {}, createdAt: 0, updatedAt: 0,
    }));
    const res = await authors();
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("A connected app saves into this locker. Point it at another locker first: Notion.");
  });

  it("two claims at once: one lands, the other is told it is already being deleted", async () => {
    await fill();
    const results = await Promise.all([authors(), authors()]);
    expect(results.map((r) => r.status).sort()).toEqual([202, 409]);
    expect(results.find((r) => r.status === 409)!.body.error).toBe(TEAM_DELETE_BUSY_MESSAGE);
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'team_deleted'`)).toHaveLength(1);
  });

  it("a team that another deletion moves into cannot be deleted, nor chosen as a target while it is deleting", async () => {
    await fill();
    expect((await del(ada, { team: TEAM, to: "team", target: OTHER, confirmName: "Design" })).status).toBe(202);
    const res = await del(cy, { team: OTHER, to: "authors", confirmName: "Field" });
    expect(res).toMatchObject({ status: 409, body: { error: TEAM_DELETE_BUSY_MESSAGE } });
    await addTeam("ws-third", "Third", Date.now() + 3000);
    await put(cy, "ws-third", "owner");
    await put(ada, "ws-third", "owner");
    // Ada claimed Design's deletion, so she may name it, and is told it is being deleted.
    const into = await del(ada, { team: "ws-third", to: "team", target: TEAM, confirmName: "Third" });
    expect(into).toMatchObject({ status: 409, body: { error: TEAM_DELETE_BUSY_MESSAGE } });
    // Cy was never on Design: the answer for any team he cannot choose, not that it is being deleted.
    const foreign = await del(cy, { team: "ws-third", to: "team", target: TEAM, confirmName: "Third" });
    expect(foreign).toMatchObject({ status: 400, body: { error: FOREIGN_TEAM_MESSAGE } });
  });

  it("a member whose default was the team has no default afterwards", async () => {
    await w.run(`UPDATE users SET default_team = ? WHERE id = ?`, TEAM, bo.id);
    expect((await authors()).status).toBe(200);
    expect((await w.rest(bo, "GET", "/team/me")).body.profile.defaultTeamId).toBe("");
    expect((await w.row(`SELECT default_team FROM users WHERE id = ?`, bo.id)).default_team).toBe("");
  });

  it("each member's sharing preference ends as if they had been taken off the team", async () => {
    const dee = await w.person("Dee");
    const eve = await w.person("Eve");
    // Bo and Dee alike: on the company team and this one, sharing to this one by default. Eve had chosen the company team.
    for (const who of [bo, dee, eve]) {
      if (who !== bo) await put(who, TEAM);
      await w.run(`UPDATE users SET default_share = 'company', default_team = ? WHERE id = ?`, who === eve ? w.team : TEAM, who.id);
    }
    const prefs = (who: Person) => w.row(`SELECT default_share, default_team FROM users WHERE id = ?`, who.id);
    const { removeTeamMember } = await import("../../src/lib/team-admin");
    const { ensureTenantBootstrap } = await import("../../src/lib/tenancy");
    await removeTeamMember(w.env, TEAM, ada.id, dee.id, await ensureTenantBootstrap(w.env));
    await fill();
    expect((await authors()).status).toBe(202);
    expect(await prefs(bo)).toEqual(await prefs(dee));
    expect(await prefs(bo)).toEqual({ default_share: "personal", default_team: "" });
    expect(await prefs(eve)).toEqual({ default_share: "company", default_team: w.team });
    // The finish's sweep, for someone a write that raced the claim put back on the team.
    await w.run(`UPDATE users SET default_share = 'company', default_team = ? WHERE id = ?`, TEAM, bo.id);
    await put(bo, TEAM);
    let r = await w.signedIn(ada, "POST", "/team/delete/continue", { team: TEAM });
    while (r.status === 202) r = await w.signedIn(ada, "POST", "/team/delete/continue", { team: TEAM });
    expect(await prefs(bo)).toEqual({ default_share: "personal", default_team: "" });
  });

  it("closes the team's open approval requests, revokes its export tokens and drops its notices", async () => {
    // Asked by someone not on the team, so leaving does not close it: only the claim can.
    await w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at)
                 VALUES ('rq-1', 'share', 'mem-x', ?, ?, 'text', 'h', 0)`, TEAM, w.admin.id);
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES
                 ('et-1', 'Both', 'h1', ?, ?, 0), ('et-2', 'Root', 'h2', ?, ?, 0)`,
      JSON.stringify([w.team, TEAM]), w.admin.id, JSON.stringify([w.team]), w.admin.id);
    await w.run(`INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at) VALUES
                 ('n-1', 'k1', 'fanout', '', ?, 'pending', 0, 0), ('n-2', 'k2', 'fanout', '', ?, 'pending', 0, 0)`,
      JSON.stringify({ type: "approval_waiting", teamId: TEAM }), JSON.stringify({ type: "approval_waiting", teamId: w.team }));
    await fill();
    expect((await authors()).status).toBe(202);
    expect((await w.row(`SELECT status, content FROM share_requests WHERE id = 'rq-1'`))).toEqual({ status: "closed", content: "" });
    expect((await w.row(`SELECT revoked_at FROM export_tokens WHERE id = 'et-1'`)).revoked_at).toBeGreaterThan(0);
    expect((await w.row(`SELECT revoked_at FROM export_tokens WHERE id = 'et-2'`)).revoked_at).toBeNull();
    expect((await w.rows(`SELECT id FROM notification_outbox ORDER BY id`)).map((r) => r.id)).toEqual(["n-2"]);
  });

  it("an export token whose team list is not JSON does not stop the claim", async () => {
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('et-bad', 'Bad', 'h3', 'not json', ?, 0)`, w.admin.id);
    expect((await authors()).status).toBe(200);
    expect((await w.row(`SELECT revoked_at FROM export_tokens WHERE id = 'et-bad'`)).revoked_at).toBeNull();
  });

  it("a refused claim changes nothing", async () => {
    const before = await w.stored();
    await authors(bo);
    await del(ada, { team: TEAM, to: "authors", confirmName: "design" });
    expect(await w.stored()).toBe(before);
  });

  it("MCP remember naming the team after the claim is refused and writes nothing", async () => {
    expect((await authors()).status).toBe(200);
    const before = await w.stored();
    const out = await w.mcp(bo, "remember", { content: "Kickoff is Monday", workspace: "company", team: TEAM });
    // The same answer as for a team they were never on.
    expect(out).toEqual(await w.mcp(bo, "remember", { content: "Kickoff is Monday", workspace: "company", team: "ws-nope" }));
    expect(out.text).toContain(FOREIGN_TEAM_MESSAGE);
    expect(await w.stored()).toBe(before);
  });

  it("refused exactly when an approval decision would be: a token, or a cookie without the dashboard header", async () => {
    const token = await w.rest(ada, "POST", "/team/delete", { team: TEAM, to: "authors", confirmName: "Design" });
    const decision = await w.rest(ada, "POST", "/approvals/rq-none/approve", { version: "v" });
    expect(token).toMatchObject({ status: 403, body: { error: TEAM_DELETE_SIGN_IN_MESSAGE } });
    expect(decision.status).toBe(403);
    await w.run(`INSERT OR IGNORE INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 0)`, ada.id);
    const { createSession } = await import("../../src/lib/session");
    const cookie = (await createSession(w.env, ada.id, "oidc"))!.cookie.split(";")[0];
    const bare = await w.send("POST", "/team/delete", { Cookie: cookie }, { team: TEAM, to: "authors", confirmName: "Design" });
    expect(bare.status).toBe(403);
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting).toBe("");
  });

  it("without single sign-on, a token may delete where it may approve", async () => {
    const bare = await makeApprovalTeam({ oidc: false });
    try {
      await bare.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Design', ?)`, TEAM, Date.now() + 1000);
      await bare.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, 'owner')`, bare.admin.id, TEAM);
      const body = { team: TEAM, to: "authors", confirmName: "Design" };
      expect((await bare.rest(bare.admin, "POST", "/team/delete", body)).status).toBe(403);
      await bare.env.OAUTH_KV.put("config:APPROVALS_WITHOUT_SSO", "on");
      expect((await bare.rest(bare.admin, "POST", "/team/delete", body)).status).toBe(200);
    } finally {
      await bare.close();
    }
  });

  it("an upgraded database without the column gets it on the first request", async () => {
    await w.run(`DROP TRIGGER scim_groups_locker_delete`); // reads the column, and came after it
    await w.run(`ALTER TABLE workspaces DROP COLUMN deleting`);
    resetDatabaseInit();
    await fill();
    expect((await authors()).status).toBe(202);
    expect((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting).not.toBe("");
  });
});

describe("a write that read the team before it was deleted", () => {
  const KICKOFF = "Kickoff is Monday";
  const saved = async () => w.rows(`SELECT workspace_id FROM entries WHERE content = ?`, KICKOFF);
  /** Deletes TEAM (it is empty, so claim and finish in one call) at the first model call: after the request read who is on it, before its write. */
  const deleteAtFirstModelCall = () => {
    const ai = w.env.AI as unknown as { run: (...args: any[]) => Promise<any> };
    let fired = false;
    ai.run = async (...args: any[]) => {
      if (!fired) { fired = true; expect((await authors()).body).toMatchObject({ status: "deleted" }); }
      return w.ai(...args);
    };
  };

  it("a REST capture is refused as not on that team, and nothing is written", async () => {
    deleteAtFirstModelCall();
    const res = await w.rest(bo, "POST", "/capture", { content: KICKOFF, workspace: "company", team: TEAM });
    expect(res).toMatchObject({ status: 400, body: { error: FOREIGN_TEAM_MESSAGE } });
    expect(await saved()).toEqual([]);
  });

  it("an MCP remember is refused as not on that team, and nothing is written", async () => {
    deleteAtFirstModelCall();
    const out = await w.mcp(bo, "remember", { content: KICKOFF, workspace: "company", team: TEAM });
    expect(out.text).toContain(FOREIGN_TEAM_MESSAGE);
    expect(await saved()).toEqual([]);
  });

  /** Deletes TEAM once, just before the first batch sent after a statement starting with `prefix` is prepared. */
  const deleteBeforeBatchOf = (prefix: string) => {
    const db = w.env.DB as unknown as { prepare: (sql: string) => unknown; batch: (s: unknown[]) => Promise<unknown> };
    const [prepare, batch] = [db.prepare.bind(db), db.batch.bind(db)];
    const state = { armed: false, fired: false };
    db.prepare = (sql: string) => { if (sql.trimStart().startsWith(prefix)) state.armed = true; return prepare(sql); };
    db.batch = async (statements: unknown[]) => {
      if (state.armed && !state.fired) { state.fired = true; expect((await authors()).body).toMatchObject({ status: "deleted" }); }
      return batch(statements);
    };
    return state;
  };

  it("a share is refused as not on that team, and the memory stays where it was", async () => {
    const m1 = await w.seed(bo, bo.personal);
    // moveEntry prepares its move, then sends it as one batch: the team goes in between.
    const hook = deleteBeforeBatchOf("UPDATE entries SET workspace_id = ?");
    const res = await w.rest(bo, "POST", "/share", { id: m1, team: TEAM });
    expect(hook.fired).toBe(true);
    expect(res).toMatchObject({ status: 400, body: { error: FOREIGN_TEAM_MESSAGE } });
    expect(await w.row(`SELECT workspace_id FROM entries WHERE id = ?`, m1)).toEqual({ workspace_id: bo.personal });
    expect(await w.rows(`SELECT 1 FROM entry_events WHERE entry_id = ? AND event = 'shared'`, m1)).toEqual([]);
  });

  it("a restore import is refused row by row as not on that team, never retried under a new id", async () => {
    const file = { version: 3, teams: [{ id: TEAM, name: "Design" }], entries: [{ id: "imp-1", content: KICKOFF, workspace_id: TEAM, created_at: 1000 }] };
    const hook = deleteBeforeBatchOf("INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, recall_count");
    const res = await w.rest(bo, "POST", "/import?restore_teams=1", file);
    expect(hook.fired).toBe(true);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ imported: 0, failed: 1 });
    expect(res.body.results).toContainEqual({ id: "imp-1", status: "failed", reason: "foreign_team", detail: FOREIGN_TEAM_MESSAGE });
    expect(await saved()).toEqual([]);
  });

  it("an undo that re-creates a merged memory writes nothing once the team is drained", async () => {
    const m1 = await w.seed(bo, TEAM, { content: "merged text" });
    await w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at, meta)
                 VALUES (?, ?, 1, 'before the merge', '[]', ?, 'rest', 'merge', 1, ?)`,
      m1, TEAM, bo.id, JSON.stringify({ incoming: KICKOFF, incomingTags: [], incomingSource: "api" }));
    // The undo read the memory in the team; the drain moves it out before the undo's batch (its own snapshot guard).
    deleteAtFirstModelCall();
    const res = await w.rest(bo, "POST", "/undo", { id: m1 });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await saved()).toEqual([]);
    expect(await w.row(`SELECT workspace_id, content FROM entries WHERE id = ?`, m1)).toEqual({ workspace_id: bo.personal, content: "merged text" });
  });

  it("an integration sync that resolved its team before the deletion writes nothing there", async () => {
    await put(w.admin, TEAM);
    const { makeMirrorStore, mirrorWriteContext } = await import("../../src/integrations/mirror");
    const { MirrorTargetChangedError } = await import("../../src/integrations/framework");
    const ctx = await mirrorWriteContext(w.env, { config: { mirrorWorkspace: "company", mirrorTeamId: TEAM } });
    expect(ctx.workspaceId).toBe(TEAM);
    expect((await authors()).body).toMatchObject({ status: "deleted" });
    await expect(makeMirrorStore(w.env, ctx).createEntry(KICKOFF, ["notion"], "notion")).rejects.toBeInstanceOf(MirrorTargetChangedError);
    expect(await saved()).toEqual([]);
  });
});

describe("the drain", () => {
  const into = (who: { id: string } = ada) => del(who, { team: TEAM, to: "team", target: OTHER, confirmName: "Design" });
  const cont = (who: { id: string }, team = TEAM) => w.signedIn(who, "POST", "/team/delete/continue", { team });
  const where = async (id: string) => (await w.row(`SELECT workspace_id FROM entries WHERE id = ?`, id))?.workspace_id;
  const version = (entry: string, ws: string, seq: number) =>
    w.run(`INSERT INTO entry_versions (entry_id, workspace_id, seq, content, tags, actor_id, channel, reason, created_at)
           VALUES (?, ?, ?, ?, '[]', ?, 'rest', 'update', ?)`, entry, ws, seq, `old text ${seq}`, bo.id, 1_700_000_000_000 + seq);
  const moves = async (id: string) =>
    (await w.rows(`SELECT payload FROM entry_events WHERE entry_id = ? AND event IN ('shared', 'unshared')`, id))
      .map((r) => JSON.parse(r.payload)).filter((p) => p.channel === "system:team-delete");

  it("into a team: memories, trash, edges and projects go to the target, the team-era history does not, and the team is gone", async () => {
    const [m1, m2, m3] = [await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) }), await w.seed(ada, TEAM), await w.seed(bo, TEAM)];
    const vec = w.env.VECTORIZE as unknown as { getByIds: any; upsert: any };
    const m4 = await w.seed(bo, TEAM, { content: "Trashed facade sketch" });
    expect((await w.rest(bo, "POST", "/forget", { id: m4 })).status).toBe(200);
    await w.run(`INSERT INTO edges (id, source_id, target_id, created_at, updated_at, workspace_id) VALUES ('ed-1', ?, ?, 0, 0, ?)`, m1, m2, TEAM);
    await version(m1, TEAM, 1);
    await version(m1, TEAM, 2);
    await w.run(`INSERT INTO projects (id, workspace_id, name, created_at) VALUES ('elm', ?, 'Elm St', 0), ('dup', ?, 'From Design', 0), ('dup', ?, 'Field own', 0)`, TEAM, TEAM, OTHER);
    await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at)
                 VALUES ('wh-1', ?, 'generic', 's', 'h', 'k', ?, 0)`, TEAM, ada.id);

    expect(await into()).toEqual({ status: 200, body: { ok: true, status: "deleted", moved: 3 } });
    for (const id of [m1, m2, m3]) expect(await where(id)).toBe(OTHER);
    expect(vec.upsert.mock.calls.flatMap((c: any[]) => c[0])).toEqual([expect.objectContaining({ id: "v-1", metadata: { parentId: m1, workspace_id: OTHER } })]);
    expect(await w.row(`SELECT vector_ids FROM entries WHERE id = ?`, m1)).toEqual({ vector_ids: JSON.stringify(["v-1"]) });
    const trashed = await w.row(`SELECT workspace_id, json_extract(row_json, '$.workspace_id') AS inJson FROM entries_trash WHERE id = ?`, m4);
    expect(trashed).toEqual({ workspace_id: OTHER, inJson: OTHER });
    await put(bo, OTHER);
    expect((await w.rest(bo, "POST", "/restore", { id: m4 })).status).toBe(200);
    expect(await where(m4)).toBe(OTHER);
    const { loadHistory } = await import("../../src/memory/versions");
    // Like a normal move: the target sees history from the move on, never the deleted team's era.
    expect((await loadHistory(w.env, await w.as(cy), { id: m1, content: "x" }, 50)).rows).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM entry_versions WHERE entry_id = ?`, m1)).toEqual([]);
    expect(await w.row(`SELECT workspace_id FROM edges WHERE id = 'ed-1'`)).toEqual({ workspace_id: OTHER });
    expect(await w.rows(`SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY id`, OTHER))
      .toEqual([{ id: "dup", name: "Field own" }, { id: "elm", name: "Elm St" }]);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, TEAM)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM memberships WHERE workspace_id = ?`, TEAM)).toEqual([]);
    expect(await w.rows(`SELECT 1 FROM team_webhooks`)).toEqual([]);
    expect((await moves(m1))).toEqual([{ workspaceId: OTHER, fromWorkspaceId: TEAM, channel: "system:team-delete" }]);
  });

  it("to authors: each author gets theirs; a removed author's and an integration's go to the admin who deleted it", async () => {
    const dee = await w.person("Dee");
    const [a1, b1, d1] = [await w.seed(ada, TEAM), await w.seed(bo, TEAM), await w.seed(dee, TEAM)];
    const i1 = await w.seed(bo, TEAM, { actor_id: "", source: "notion" });
    await put(dee, TEAM);
    const t1 = await w.seed(dee, TEAM);
    await version(t1, TEAM, 1);
    expect((await w.rest(dee, "POST", "/forget", { id: t1 })).status).toBe(200);
    // Removed and already cleaned up: no personal memory left to receive anything.
    await w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, dee.id);
    await w.run(`DELETE FROM memberships WHERE user_id = ?`, dee.id);
    await w.run(`DELETE FROM workspaces WHERE id = ?`, dee.personal);
    expect((await authors()).body).toEqual({ ok: true, status: "deleted", moved: 4 });
    expect([await where(a1), await where(b1), await where(d1), await where(i1)]).toEqual([ada.personal, bo.personal, ada.personal, ada.personal]);
    expect(await w.row(`SELECT workspace_id FROM entries_trash WHERE id = ?`, t1)).toEqual({ workspace_id: ada.personal });
    expect(await w.rows(`SELECT workspace_id FROM entry_versions WHERE entry_id = ?`, t1)).toEqual([{ workspace_id: ada.personal }]);
  });

  it("a suspended author still gets theirs", async () => {
    const b1 = await w.seed(bo, TEAM);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, bo.id);
    expect((await authors()).status).toBe(200);
    expect(await where(b1)).toBe(bo.personal);
  });

  it("an author whose removal is pending: theirs go to the admin, and survive the nightly removal cleanup", async () => {
    const dee = await w.person("Dee");
    const d1 = await w.seed(dee, TEAM);
    await w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, dee.id);
    expect((await authors()).status).toBe(200);
    expect(await where(d1)).toBe(ada.personal);
    const { runNightlyCleanup } = await import("../../src/memory/cleanup");
    expect((await runNightlyCleanup(w.env, w.ctx)).removalResumed).toBe(true);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, dee.personal)).toEqual([]);
    expect(await where(d1)).toBe(ada.personal);
  });

  it("the deleting admin is removed mid-drain: the rest of the gone authors' memories go to the owner", async () => {
    const ids: string[] = [];
    for (let i = 0; i < TEAM_DELETE_CHUNK + 2; i++) ids.push(await w.seed(bo, TEAM, { actor_id: "" }));
    expect(await authors()).toEqual({ status: 202, body: { ok: true, status: "deleting", remaining: 2 } });
    await w.run(`UPDATE users SET removed_at = ? WHERE id = ?`, Date.now(), ada.id);
    expect((await cont(w.admin)).body).toEqual({ ok: true, status: "deleted", moved: TEAM_DELETE_CHUNK + 2 });
    const homes = await Promise.all(ids.map(where));
    expect(homes.filter((h) => h === ada.personal)).toHaveLength(TEAM_DELETE_CHUNK);
    expect(homes.filter((h) => h === w.admin.personal)).toHaveLength(2);
  });

  it("a memory that left the team before it was deleted loses its team-era history; a gone memory's history goes too", async () => {
    // Moved from the team to the other team before the deletion: the team's edits must not reach the other team's members.
    const left = await w.seed(bo, OTHER);
    await version(left, TEAM, 1);
    await version(left, OTHER, 2);
    await version("mem-gone", TEAM, 1);
    expect((await authors()).status).toBe(200);
    expect(await w.rows(`SELECT entry_id, workspace_id, seq FROM entry_versions ORDER BY entry_id`)).toEqual([{ entry_id: left, workspace_id: OTHER, seq: 2 }]);
    const { loadHistory } = await import("../../src/memory/versions");
    const chain = await loadHistory(w.env, await w.as(cy), { id: left, content: "x" }, 50);
    expect(chain.rows.map((r) => r.workspace_id)).toEqual([OTHER]);
  });

  it("into a team, a moved memory's team-era history is never readable by the target, pending or finished", async () => {
    const m1 = await w.seed(bo, TEAM);
    await version(m1, TEAM, 1);
    await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES ('ev-1', ?, ?, 'updated', '{}', 1)`, m1, bo.id);
    await fill(TEAM_DELETE_CHUNK + 1);
    expect((await into()).status).toBe(202);
    expect(await where(m1)).toBe(OTHER);
    const { readEntryTimeline } = await import("../../src/memory/history");
    const { loadHistory } = await import("../../src/memory/versions");
    const reader = await w.as(cy);
    const pending = await readEntryTimeline(w.env, m1, reader, bo.id);
    expect({ events: pending.timeline.map((e) => e.event), cut: pending.cut }).toEqual({ events: ["shared"], cut: true });
    expect((await loadHistory(w.env, reader, { id: m1, content: "x" }, 50)).rows).toEqual([]);
    expect((await cont(ada)).status).toBe(200);
    const after = await readEntryTimeline(w.env, m1, reader, bo.id);
    expect({ events: after.timeline.map((e) => e.event), cut: after.cut }).toEqual({ events: ["shared"], cut: true });
    expect((await loadHistory(w.env, reader, { id: m1, content: "x" }, 50)).rows).toEqual([]);
  });

  it("a trashed memory's edges keep their shape and come back on restore", async () => {
    const [m1, m2] = [await w.seed(bo, TEAM), await w.seed(bo, TEAM)];
    await w.run(`INSERT INTO edges (id, source_id, target_id, created_at, updated_at, workspace_id) VALUES ('ed-1', ?, ?, 0, 0, ?)`, m1, m2, TEAM);
    expect((await w.rest(bo, "POST", "/forget", { id: m1 })).status).toBe(200);
    expect((await into()).status).toBe(200);
    const row = await w.row(`SELECT json_type(edges_json, '$[0]') AS kind, json_extract(edges_json, '$[0].workspace_id') AS ws FROM entries_trash WHERE id = ?`, m1);
    expect(row).toEqual({ kind: "object", ws: OTHER });
    await put(bo, OTHER);
    expect((await w.rest(bo, "POST", "/restore", { id: m1 })).status).toBe(200);
    expect(await w.row(`SELECT workspace_id FROM edges WHERE source_id = ? AND target_id = ?`, m1, m2)).toEqual({ workspace_id: OTHER });
  });

  it("a member of the target team reads a moved memory's history from the move on, not the deleted team's era", async () => {
    const m1 = await w.seed(bo, TEAM);
    await version(m1, TEAM, 1);
    await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES ('ev-1', ?, ?, 'updated', '{}', 1)`, m1, bo.id);
    expect((await into()).status).toBe(200);
    const { readEntryTimeline } = await import("../../src/memory/history");
    const { loadHistory } = await import("../../src/memory/versions");
    const reader = await w.as(cy);
    const { timeline, cut } = await readEntryTimeline(w.env, m1, reader, bo.id);
    expect({ events: timeline.map((e) => e.event), cut }).toEqual({ events: ["shared"], cut: true });
    expect((await loadHistory(w.env, reader, { id: m1, content: "x" }, 50)).rows).toEqual([]);
  });

  it("to authors: the author keeps the team-era history, and the admin who got a gone author's memory reads it uncut", async () => {
    const b1 = await w.seed(bo, TEAM);
    await version(b1, TEAM, 1);
    const i1 = await w.seed(bo, TEAM, { actor_id: "", source: "notion" });
    await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES ('ev-1', ?, '', 'updated', '{}', 1)`, i1);
    expect((await authors()).status).toBe(200);
    const { readEntryTimeline } = await import("../../src/memory/history");
    const { loadHistory } = await import("../../src/memory/versions");
    expect((await loadHistory(w.env, await w.as(bo), { id: b1, content: "x" }, 50)).rows.map((r) => r.workspace_id)).toEqual([bo.personal]);
    const { timeline, cut } = await readEntryTimeline(w.env, i1, await w.as(ada), "");
    expect({ events: timeline.map((e) => e.event), cut }).toEqual({ events: ["updated", "unshared"], cut: false });
  });

  it("a team that is the target of another pending deletion cannot be deleted", async () => {
    await fill();
    expect((await into()).status).toBe(202);
    expect(await del(cy, { team: OTHER, to: "authors", confirmName: "Field" })).toMatchObject({ status: 409, body: { error: TEAM_DELETE_BUSY_MESSAGE } });
  });

  it("continue: only the admin who deleted it or the owner; anyone else gets the not-found answer", async () => {
    await fill();
    expect((await authors()).status).toBe(202);
    const claim = JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting);
    expect(claim).toMatchObject({ to: "authors", target: "", by: ada.id });
    const dee = await w.person("Dee");
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, dee.id);
    const notFound = (await cont(dee, "ws-nope")).body.error;
    for (const who of [dee, cy]) expect(await cont(who)).toEqual({ status: 404, body: { ok: false, error: notFound } });
    expect((await w.rest(ada, "POST", "/team/delete/continue", { team: TEAM })).status).toBe(403);
    expect((await cont(ada)).status).toBe(200);
  });

  it("more than one chunk: 202 with what is left, continue finishes, each memory moved once, late arrivals too", async () => {
    await fill(TEAM_DELETE_CHUNK + 3);
    expect(await into()).toEqual({ status: 202, body: { ok: true, status: "deleting", remaining: 3 } });
    // A write that read its identity just before the claim lands between chunks; the drain still finds it.
    const late = await w.seed(bo, TEAM);
    expect((await cont(ada)).body).toEqual({ ok: true, status: "deleted", moved: TEAM_DELETE_CHUNK + 4 });
    const ids = (await w.rows(`SELECT id FROM entries WHERE actor_id = ?`, bo.id)).map((r) => r.id);
    expect(ids).toContain(late);
    for (const id of ids) {
      expect(await where(id)).toBe(OTHER);
      expect(await moves(id)).toHaveLength(1);
    }
    const finished = await w.row(`SELECT actor_id, payload FROM admin_events WHERE event = 'team_delete_finished'`);
    expect({ actor: finished.actor_id, payload: JSON.parse(finished.payload) }).toEqual({ actor: ada.id, payload: { moved: TEAM_DELETE_CHUNK + 4 } });
    // Already finished: continue says so again rather than not found.
    expect((await cont(ada)).body).toEqual({ ok: true, status: "deleted", moved: TEAM_DELETE_CHUNK + 4 });
  });

  it("the index does not hold a chunk's vectors: the move still lands, the vectors are redone, recall finds it", async () => {
    const m1 = await w.seed(bo, TEAM, { content: "Terracotta rainscreen panel spacing", vector_ids: JSON.stringify(["v-1"]) });
    const vec = w.env.VECTORIZE as unknown as { getByIds: any; upsert: any };
    vec.getByIds = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, values: [], metadata: { parentId: m1, workspace_id: TEAM } })));
    vec.getByIds.mockResolvedValueOnce([]);
    expect((await into()).status).toBe(200);
    expect(await w.row(`SELECT workspace_id, vector_ids FROM entries WHERE id = ?`, m1)).toEqual({ workspace_id: OTHER, vector_ids: "[]" });
    expect(await queuedDeletes()).toEqual([{ entryId: m1, vectorIds: ["v-1"] }]);
    const { runNightlyVectorizePending } = await import("../../src/vectorize/pending");
    const { resolveConfig } = await import("../../src/config");
    expect((await runNightlyVectorizePending(w.env, await resolveConfig(w.env))).processed).toBe(1);
    const stamped = vec.upsert.mock.calls.at(-1)[0];
    expect(stamped.every((v: any) => v.metadata.workspace_id === OTHER && v.metadata.parentId === m1)).toBe(true);
    const found = await w.rest(cy, "GET", "/recall?query=terracotta%20rainscreen");
    expect(found.body.results.map((x: any) => x.id)).toContain(m1);
  });

  it("a save to the team between chunks is refused, and nothing new appears in it", async () => {
    await fill();
    expect((await authors()).status).toBe(202);
    const before = (await w.row(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id = ?`, TEAM)).n;
    const out = await w.mcp(bo, "remember", { content: "Kickoff is Monday", workspace: "company", team: TEAM });
    expect(out.text).toContain(FOREIGN_TEAM_MESSAGE);
    expect((await w.rest(bo, "POST", "/capture", { content: "Kickoff is Monday", workspace: "company", team: TEAM })).status).toBeGreaterThanOrEqual(400);
    expect((await w.row(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id = ?`, TEAM)).n).toBe(before);
  });

  it("afterwards no row anywhere holds the team's id, bar the audit events, and its cache keys are gone", async () => {
    const m1 = await w.seed(bo, TEAM);
    const m2 = await w.seed(ada, TEAM);
    expect((await w.rest(bo, "POST", "/forget", { id: await w.seed(bo, TEAM) })).status).toBe(200);
    await version(m1, TEAM, 1);
    await w.run(`INSERT INTO edges (id, source_id, target_id, created_at, updated_at, workspace_id) VALUES ('ed-1', ?, ?, 0, 0, ?)`, m1, m2, TEAM);
    await w.run(`INSERT INTO recall_log (id, workspace_id, created_at, channel, query, params, returned_ids) VALUES ('rl-1', ?, 0, 'rest', 'q', '{}', '[]')`, TEAM);
    await w.run(`INSERT INTO projects (id, workspace_id, name, created_at) VALUES ('elm', ?, 'Elm St', 0)`, TEAM);
    await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at)
                 VALUES ('wh-1', ?, 'generic', 's', 'h', 'k', ?, 0)`, TEAM, ada.id);
    await w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at)
                 VALUES ('rq-1', 'share', 'mem-x', ?, ?, 'text', 'h', 0)`, TEAM, w.admin.id);
    await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at) VALUES ('et-1', 'Both', 'h1', ?, ?, 0)`,
      JSON.stringify([w.team, TEAM]), w.admin.id);
    const keys = [`standing:v1:${TEAM}`, `night:${TEAM}`, `resurface:${TEAM}`, `tags:vocabulary:${TEAM}`];
    for (const k of keys) await w.env.OAUTH_KV.put(k, "{}");

    expect((await authors()).status).toBe(200);
    const tables = (await w.rows(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'entries_fts%'`)).map((r) => r.name);
    const holding: string[] = [];
    for (const t of tables) {
      // Allowed: the audit events, and maintenance_cursor, a position in the nightly rotation's sorted ring of
      // workspaces (strictly-after, so a gone id just advances to the next). This test never runs the rotation.
      if (t === "admin_events" || t === "entry_events" || t === "maintenance_cursor") continue;
      const cols = (await w.rows(`SELECT name FROM pragma_table_info(?)`, t)).map((r) => r.name);
      for (const c of cols) {
        const n = (await w.row(`SELECT COUNT(*) AS n FROM "${t}" WHERE instr(CAST("${c}" AS TEXT), ?) > 0`, TEAM)).n;
        if (n) holding.push(`${t}.${c}`);
      }
    }
    expect(holding).toEqual([]);
    for (const k of keys) expect(await w.env.OAUTH_KV.get(k)).toBeNull();
    expect(JSON.parse((await w.row(`SELECT team_ids FROM export_tokens WHERE id = 'et-1'`)).team_ids)).toEqual([w.team]);
  });

  it("a call that stops between the move and Vectorize: the next call restamps what it moved", async () => {
    const m1 = await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) });
    const vec = w.env.VECTORIZE as unknown as { getByIds: any; upsert: any };
    const db = w.env.DB as unknown as { prepare: (sql: string) => unknown };
    const prepare = db.prepare.bind(db);
    let stop = true;
    db.prepare = (sql: string) => {
      // restampVectorWorkspace's own read, the first thing after the D1 move: the Worker dies there once.
      if (stop && sql.startsWith("SELECT id, tags, workspace_id FROM entries WHERE id IN")) { stop = false; throw new Error("Worker stopped"); }
      return prepare(sql);
    };
    // The claim landed, so the failed chunk is answered 202 for the dashboard to keep calling continue.
    expect(await into()).toEqual({ status: 202, body: { ok: true, status: "deleting", remaining: 0 } });
    expect(await where(m1)).toBe(OTHER);
    expect(vec.upsert).not.toHaveBeenCalled();
    expect((await cont(ada)).body).toEqual({ ok: true, status: "deleted", moved: 1 });
    expect(vec.upsert.mock.calls.flatMap((c: any[]) => c[0])).toEqual([expect.objectContaining({ id: "v-1", metadata: { parentId: m1, workspace_id: OTHER } })]);
    expect((await w.env.OAUTH_KV.list({ prefix: `team-delete:restamp:${TEAM}:` })).keys).toEqual([]);
  });

  describe("vectors of moved memories, whatever KV shows", () => {
    const NOTES = `team-delete:restamp:${TEAM}:`;
    /** The first chunk moves m1 and dies before Vectorize, leaving its owed note. */
    const stopAfterMove = async () => {
      const m1 = await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) });
      const db = w.env.DB as unknown as { prepare: (sql: string) => unknown };
      const prepare = db.prepare.bind(db);
      let stop = true;
      db.prepare = (sql: string) => {
        if (stop && sql.startsWith("SELECT id, tags, workspace_id FROM entries WHERE id IN")) { stop = false; throw new Error("Worker stopped"); }
        return prepare(sql);
      };
      expect((await into()).status).toBe(202);
      expect((await w.env.OAUTH_KV.list({ prefix: NOTES })).keys).toHaveLength(1);
      return m1;
    };
    const stamps = (id: string) => (w.env.VECTORIZE as any).upsert.mock.calls.flatMap((c: any[]) => c[0])
      .filter((v: any) => v.id === id).map((v: any) => v.metadata.workspace_id);

    it("300 moved memories reconcile in a bounded number of calls, every vector stamped where its memory is", async () => {
      await fill(TEAM_DELETE_CHUNK + 1);
      expect((await into()).status).toBe(202);
      const claim = JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting);
      // Moved by this deletion earlier, their notes long gone: 300 in the target, each with a vector stamped with the team.
      for (let i = 0; i < 300; i++) {
        const id = `rc-${String(i).padStart(3, "0")}`;
        await w.seed(bo, OTHER, { id, vector_ids: JSON.stringify([`${id}:v`]) });
        await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, ?, 'shared', ?, ?)`,
          `ev-${id}`, id, ada.id, JSON.stringify({ workspaceId: OTHER, fromWorkspaceId: TEAM, channel: "system:team-delete" }), claim.at + 1);
      }
      const { drainTeamDeletion } = await import("../../src/teams/delete");
      const vec = w.env.VECTORIZE as any;
      let calls = 0;
      let res;
      do { res = await drainTeamDeletion(w.env, TEAM); calls++; } while (!res.done && calls < 20);
      expect(res.done).toBe(true);
      expect(calls).toBeLessThanOrEqual(3);
      const stamped = new Map<string, string>(vec.upsert.mock.calls.flatMap((c: any[]) => c[0]).map((v: any) => [v.id, v.metadata.workspace_id]));
      for (let i = 0; i < 300; i++) expect(stamped.get(`rc-${String(i).padStart(3, "0")}:v`)).toBe(OTHER);
      // Each call stays inside one chunk's subrequests: getByIds and upsert are batched across memories.
      expect(vec.getByIds.mock.calls.length).toBeLessThanOrEqual(Math.ceil(300 / 20) + 2);
    });

    it("a note the finisher cannot see: the finish still restamps from the move events", async () => {
      await stopAfterMove();
      const kv = w.env.OAUTH_KV as any;
      const list = kv.list;
      let hidden = 0;
      kv.list = async (o: { prefix?: string }) => (o?.prefix === NOTES ? (hidden++, { keys: [], list_complete: true }) : list(o));
      expect((await cont(ada)).body).toEqual({ ok: true, status: "deleted", moved: 1 });
      expect(hidden).toBeGreaterThan(0);
      expect(stamps("v-1")).toEqual([OTHER]);
    });

    it("a note whose read fails is kept, not taken as empty, and the finish still restamps", async () => {
      await stopAfterMove();
      const kv = w.env.OAUTH_KV as any;
      const get = kv.get;
      let rejected = 0;
      kv.get = async (k: string, t?: string) => (typeof k === "string" && k.startsWith(NOTES) ? (rejected++, Promise.reject(new Error("KV is down"))) : get(k, t));
      expect((await cont(ada)).body).toEqual({ ok: true, status: "deleted", moved: 1 });
      expect(rejected).toBeGreaterThan(0);
      expect(stamps("v-1")).toEqual([OTHER]);
      expect((await w.env.OAUTH_KV.list({ prefix: NOTES })).keys).toHaveLength(1);
    });

    it("a move onward before the drain's restamp: the drain never stamps over it", async () => {
      const THIRD = "ws-third";
      await addTeam(THIRD, "Third", Date.now() + 3000);
      const m1 = await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) });
      const vec = w.env.VECTORIZE as any;
      const base = vec.getByIds;
      const { restampVectorWorkspace } = await import("../../src/capture/share");
      let moved = false;
      vec.getByIds = vi.fn(async (ids: string[]) => {
        if (!moved) {
          // The drain moved m1 to OTHER and is about to restamp; meanwhile it moves on to Third, whose restamp lands first.
          moved = true;
          await w.run(`UPDATE entries SET workspace_id = ? WHERE id = ?`, THIRD, m1);
          expect((await restampVectorWorkspace(w.env, ["v-1"], THIRD)).ok).toBe(true);
        }
        return base(ids);
      });
      expect((await into()).status).toBe(200);
      expect(moved).toBe(true);
      expect(stamps("v-1")).toEqual([THIRD]);
    });

    it("a queue drain just before the ids are cleared on the row does not lose them", async () => {
      const m1 = await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) });
      const vec = w.env.VECTORIZE as any;
      vec.getByIds = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, values: [], metadata: { parentId: m1, workspace_id: TEAM } })));
      vec.getByIds.mockResolvedValueOnce([]);
      const { drainPendingVectorDeletes } = await import("../../src/vectorize/batch");
      const kv = w.env.OAUTH_KV as any;
      const put = kv.put;
      let drained = 0;
      kv.put = async (k: string, v: string, o?: unknown) => {
        await put(k, v, o);
        if (k.startsWith("vectorize:pending-deletes") && !drained++) await drainPendingVectorDeletes(w.env);
      };
      expect((await into()).status).toBe(200);
      expect(drained).toBeGreaterThan(0);
      expect(await w.row(`SELECT vector_ids FROM entries WHERE id = ?`, m1)).toEqual({ vector_ids: "[]" });
      expect(await queuedDeletes()).toEqual([{ entryId: m1, vectorIds: ["v-1"] }]);
    });

    it("a failed queue write after the reset puts the ids back, and the next call restamps them", async () => {
      const m1 = await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) });
      const vec = w.env.VECTORIZE as any;
      // The index does not return the vector once (the re-embed path), and keeps the old stamp afterwards.
      vec.getByIds = vi.fn(async (ids: string[]) => ids.map((id) => ({ id, values: [], metadata: { parentId: m1, workspace_id: TEAM } })));
      vec.getByIds.mockResolvedValueOnce([]);
      const kv = w.env.OAUTH_KV as any;
      const put = kv.put;
      let failedQueue = 0;
      kv.put = async (k: string, v: string, o?: unknown) => {
        if (k.startsWith("vectorize:pending-deletes") && !failedQueue++) throw new Error("KV is down");
        return put(k, v, o);
      };
      expect((await into()).status).toBe(202);
      expect(failedQueue).toBe(1);
      expect(await w.row(`SELECT workspace_id, vector_ids FROM entries WHERE id = ?`, m1)).toEqual({ workspace_id: OTHER, vector_ids: JSON.stringify(["v-1"]) });
      const failedCalls = vec.upsert.mock.calls.length;
      expect((await cont(ada)).body).toEqual({ ok: true, status: "deleted", moved: 1 });
      // Restamped again from the ids put back, after the call that failed.
      expect(vec.upsert.mock.calls.length).toBeGreaterThan(failedCalls);
      expect(stamps("v-1").every((ws: string) => ws === OTHER)).toBe(true);
      expect(await w.row(`SELECT vector_ids FROM entries WHERE id = ?`, m1)).toEqual({ vector_ids: JSON.stringify(["v-1"]) });
    });

    it("a Vectorize call that throws in the move chunk resets nothing and keeps the note; the next call stamps it", async () => {
      const m1 = await w.seed(bo, TEAM, { vector_ids: JSON.stringify(["v-1"]) });
      const vec = w.env.VECTORIZE as any;
      const base = vec.getByIds;
      let down = true;
      vec.getByIds = vi.fn(async (ids: string[]) => { if (down) throw new Error("Vectorize is down"); return base(ids); });
      const { drainTeamDeletion } = await import("../../src/teams/delete");
      // The claim drains one chunk at once: the move lands, its restamp throws.
      expect((await into()).status).toBe(202);
      expect(await w.row(`SELECT workspace_id, vector_ids FROM entries WHERE id = ?`, m1)).toEqual({ workspace_id: OTHER, vector_ids: JSON.stringify(["v-1"]) });
      expect((await w.env.OAUTH_KV.list({ prefix: NOTES })).keys).toHaveLength(1);
      expect(await queuedDeletes()).toEqual([]);
      down = false;
      expect((await drainTeamDeletion(w.env, TEAM)).done).toBe(true);
      expect(stamps("v-1")).toEqual([OTHER]);
      expect((await w.env.OAUTH_KV.list({ prefix: NOTES })).keys).toEqual([]);
    });

    it("a Vectorize call that throws in the reconcile resets nothing and keeps the position; a later pass stamps them", async () => {
      await fill(TEAM_DELETE_CHUNK + 1);
      expect((await into()).status).toBe(202);
      const deleting = async () => JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting);
      const claim = await deleting();
      for (const id of ["rc-a", "rc-b"]) {
        await w.seed(bo, OTHER, { id, vector_ids: JSON.stringify([`${id}:v`]) });
        await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, ?, 'shared', ?, ?)`,
          `ev-${id}`, id, ada.id, JSON.stringify({ workspaceId: OTHER, fromWorkspaceId: TEAM, channel: "system:team-delete" }), claim.at + 1);
      }
      const vec = w.env.VECTORIZE as any;
      const base = vec.getByIds;
      let down = true;
      vec.getByIds = vi.fn(async (ids: string[]) => { if (down && ids.some((i) => i.startsWith("rc-"))) throw new Error("Vectorize is down"); return base(ids); });
      const { drainTeamDeletion } = await import("../../src/teams/delete");
      const stuck: unknown[] = [];
      for (let i = 0; i < 3; i++) {
        const r = await drainTeamDeletion(w.env, TEAM);
        expect(r.done).toBe(false);
        stuck.push(r.stuck);
      }
      expect((await deleting()).rec).toBeUndefined();
      // The stuck deletion shows: on the claim and in what continue answers, since the first call that hit it.
      const since = (stuck[0] as { stuckSince: number }).stuckSince;
      expect(stuck).toEqual(Array(3).fill({ lastError: expect.stringContaining("Vectorize"), stuckSince: since }));
      expect(await deleting()).toMatchObject({ lastError: expect.stringContaining("Vectorize"), stuckSince: since });
      expect((await cont(ada)).body).toMatchObject({ status: "deleting", lastError: expect.stringContaining("Vectorize"), stuckSince: since });
      expect(await w.rows(`SELECT vector_ids FROM entries WHERE id IN ('rc-a', 'rc-b') ORDER BY id`)).toEqual([{ vector_ids: '["rc-a:v"]' }, { vector_ids: '["rc-b:v"]' }]);
      expect(await queuedDeletes()).toEqual([]);
      down = false;
      expect((await drainTeamDeletion(w.env, TEAM)).done).toBe(true);
      expect([...stamps("rc-a:v"), ...stamps("rc-b:v")]).toEqual([OTHER, OTHER]);
    });

    it("a stuck record that cannot be written does not fail the drain call", async () => {
      await fill(TEAM_DELETE_CHUNK + 1);
      expect((await into()).status).toBe(202);
      const claim = JSON.parse((await w.row(`SELECT deleting FROM workspaces WHERE id = ?`, TEAM)).deleting);
      await w.seed(bo, OTHER, { id: "rc-a", vector_ids: JSON.stringify(["rc-a:v"]) });
      await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES ('ev-rc-a', 'rc-a', ?, 'shared', ?, ?)`,
        ada.id, JSON.stringify({ workspaceId: OTHER, fromWorkspaceId: TEAM, channel: "system:team-delete" }), claim.at + 1);
      const vec = w.env.VECTORIZE as any;
      vec.getByIds = vi.fn(async (ids: string[]) => { if (ids.some((i) => i.startsWith("rc-"))) throw new Error("Vectorize is down"); return []; });
      const db = w.env.DB as unknown as { prepare: (sql: string) => unknown };
      const prepare = db.prepare.bind(db);
      db.prepare = (sql: string) => { if (sql.includes("'$.lastError'")) throw new Error("D1 is down"); return prepare(sql); };
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      const { drainTeamDeletion } = await import("../../src/teams/delete");
      const r = await drainTeamDeletion(w.env, TEAM);
      expect(r.done).toBe(false);
      expect(r.stuck?.lastError).toContain("Vectorize");
      expect(err).toHaveBeenCalledWith(expect.stringContaining("stuck state failed"), expect.any(Error));
      err.mockRestore();
    });
  });

  it("history stays cut at a move out of a removed member's personal memory, whose workspace is gone too", async () => {
    const dee = await w.person("Dee");
    const m1 = await w.seed(dee, OTHER);
    await w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES
                 ('ev-1', ?1, ?2, 'updated', '{}', 1), ('ev-2', ?1, ?2, 'shared', ?3, 2)`,
      m1, dee.id, JSON.stringify({ workspaceId: OTHER, fromWorkspaceId: dee.personal, channel: "rest" }));
    await w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, dee.id);
    await w.run(`DELETE FROM memberships WHERE user_id = ?`, dee.id);
    await w.run(`DELETE FROM workspaces WHERE id = ?`, dee.personal);
    const { readEntryTimeline } = await import("../../src/memory/history");
    const { timeline, cut } = await readEntryTimeline(w.env, m1, await w.as(cy), dee.id);
    expect({ events: timeline.map((e) => e.event), cut }).toEqual({ events: ["shared"], cut: true });
  });

  it("into a team, a memory holding a credential goes back to its author, and a label holding one is dropped", async () => {
    const KEY = `key ${["AKIA", "ZZTESTZZ", "QQSAMPLE"].join("")}`;
    const keyed = await w.seed(bo, TEAM, { content: `The vendor portal login is ${KEY}` });
    const gone = await w.seed(bo, TEAM, { content: `Shared login ${KEY}`, actor_id: "" });
    const labelled = await w.seed(bo, TEAM, { when_label: KEY });
    const plain = await w.seed(bo, TEAM, { when_label: "Send the drawings" });
    expect((await into()).status).toBe(200);
    expect([await where(keyed), await where(gone), await where(labelled), await where(plain)]).toEqual([bo.personal, ada.personal, OTHER, OTHER]);
    expect((await moves(keyed))[0]).toMatchObject({ workspaceId: bo.personal });
    expect((await w.rows(`SELECT event FROM entry_events WHERE entry_id = ? AND event IN ('shared', 'unshared')`, keyed))).toEqual([{ event: "unshared" }]);
    expect(await w.row(`SELECT when_label FROM entries WHERE id = ?`, labelled)).toEqual({ when_label: null });
    expect(await w.row(`SELECT when_label FROM entries WHERE id = ?`, plain)).toEqual({ when_label: "Send the drawings" });
  });

  it("a drainer that starts while another call's restamp note is open keeps that note", async () => {
    await fill();
    expect((await into()).status).toBe(202);
    // Another call wrote its note and has not landed its move yet: its memory is still in the team, after this chunk's.
    const late = "zz-late";
    await w.seed(bo, TEAM, { id: late, vector_ids: JSON.stringify(["v-late"]) });
    const key = `team-delete:restamp:${TEAM}:call-a`;
    await w.env.OAUTH_KV.put(key, JSON.stringify([{ id: late, vectorIds: JSON.stringify(["v-late"]), to: OTHER }]));
    // A full chunk that sorts first, so this drainer's chunk leaves that memory in the team.
    for (let i = 0; i < TEAM_DELETE_CHUNK; i++) await w.seed(bo, TEAM, { id: `ab-${i}` });
    expect((await cont(ada)).status).toBe(202);
    expect(await where(late)).toBe(TEAM);
    expect(await w.env.OAUTH_KV.get(key)).not.toBeNull();
    let r = await cont(ada);
    while (r.status === 202) r = await cont(ada);
    expect(r.status).toBe(200);
    expect((await w.env.OAUTH_KV.list({ prefix: `team-delete:restamp:${TEAM}:` })).keys).toEqual([]);
  });

  it("a run that is allowed little settles a few of the owed notes, keeps the rest for the next and moves nothing yet", async () => {
    await fill();
    expect((await into()).status).toBe(202);
    const { drainTeamDeletion } = await import("../../src/teams/delete");
    const owed = Array.from({ length: 5 }, (_, i) => ({ id: `gone-${i}`, vectorIds: "[]", to: OTHER }));
    const key = `team-delete:restamp:${TEAM}:ended`;
    await w.env.OAUTH_KV.put(key, JSON.stringify(owed));
    const some = (n: number) => Math.max(1, Math.floor(n / 5));
    const before = await w.rows(`SELECT id FROM entries WHERE workspace_id = ?`, TEAM);
    expect(await drainTeamDeletion(w.env, TEAM, { chunks: 1, some })).toMatchObject({ done: false, moved: 0, rowsWritten: 0, remaining: expect.any(Number) });
    expect(JSON.parse((await w.env.OAUTH_KV.get(key))!)).toEqual(owed.slice(2));
    expect(await w.rows(`SELECT id FROM entries WHERE workspace_id = ?`, TEAM)).toEqual(before);
    let r = await drainTeamDeletion(w.env, TEAM, { chunks: 1, some });
    for (let i = 0; !r.done && i < 40; i++) r = await drainTeamDeletion(w.env, TEAM, { chunks: 1, some });
    expect(r.done).toBe(true);
    expect((await w.env.OAUTH_KV.list({ prefix: `team-delete:restamp:${TEAM}:` })).keys).toEqual([]);
  });

  it("the nightly budget: finish waits for a night with room, and the drain never overspends what it is given", async () => {
    await fill();
    expect((await authors()).status).toBe(202);
    const { drainTeamDeletion } = await import("../../src/teams/delete");
    const tight = await drainTeamDeletion(w.env, TEAM, { rowsLeft: 30, chunks: 5 });
    expect(tight).toMatchObject({ done: false, remaining: 0, moved: 1 });
    expect(tight.rowsWritten).toBeLessThanOrEqual(30);
    expect(await w.rows(`SELECT 1 FROM workspaces WHERE id = ?`, TEAM)).toHaveLength(1);
    expect(await drainTeamDeletion(w.env, TEAM, { rowsLeft: 0, chunks: 5 })).toMatchObject({ done: false, rowsWritten: 0 });
    expect((await drainTeamDeletion(w.env, TEAM, { rowsLeft: 5000, chunks: 5 })).done).toBe(true);
  });

  it("the nightly budget: a drain that fails is charged everything it was allowed, so sign-in cleanup does not overspend", async () => {
    await fill();
    expect((await authors()).status).toBe(202);
    const kv = w.env.OAUTH_KV as any;
    const list = kv.list;
    kv.list = async (o: { prefix?: string }) => { if (o?.prefix?.startsWith("team-delete:")) throw new Error("KV is down"); return list(o); };
    const { runNightlyCleanup } = await import("../../src/memory/cleanup");
    const { NIGHTLY_CLEANUP_ROWS } = await import("../../src/constants");
    expect((await runNightlyCleanup(w.env, w.ctx)).rowsWritten).toBe(NIGHTLY_CLEANUP_ROWS);
  });

  it("into a team, a trashed memory's team-era history stays out of the target while pending and is deleted at the finish", async () => {
    const t1 = await w.seed(bo, TEAM);
    await version(t1, TEAM, 1);
    expect((await w.rest(bo, "POST", "/forget", { id: t1 })).status).toBe(200);
    await fill();
    expect((await into()).status).toBe(202);
    expect(await w.row(`SELECT workspace_id FROM entries_trash WHERE id = ?`, t1)).toEqual({ workspace_id: OTHER });
    expect(await w.rows(`SELECT workspace_id FROM entry_versions WHERE entry_id = ?`, t1)).toEqual([{ workspace_id: TEAM }]);
    expect((await cont(ada)).status).toBe(200);
    expect(await w.rows(`SELECT workspace_id FROM entry_versions WHERE entry_id = ?`, t1)).toEqual([]);
  });

  it("after to: authors, an author's recall finds their memory", async () => {
    const b1 = await w.seed(bo, TEAM, { content: "Birch flooring sample arrives Tuesday" });
    expect((await authors()).status).toBe(200);
    const found = await w.rest(bo, "GET", "/recall?query=birch%20flooring");
    expect(found.body.results.map((x: any) => x.id)).toContain(b1);
  });
});
