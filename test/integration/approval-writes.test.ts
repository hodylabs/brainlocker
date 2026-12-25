/** What a member's writes become on a team that reviews them: a request, a refusal, or nothing different. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { approveRequest, listRequests } from "../../src/approvals/requests";
import { ADMIN, makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";
import { HELD_TEXT } from "../helpers/team-write-cases";

const REVIEWS = "This locker reviews changes. Ask an approver.";
const WAITS = "Saved to My Locker. It is waiting for approval to join Company.";

let w: ApprovalTeam;
beforeEach(async () => { w = await makeApprovalTeam(); });
afterEach(() => w.close());

const requests = () => w.rows(`SELECT * FROM share_requests ORDER BY created_at, id`);
const entry = (id: string) => w.row(`SELECT * FROM entries WHERE id = ?`, id);
const teamRows = async () => JSON.stringify(await w.rows(`SELECT * FROM entries WHERE workspace_id = ? ORDER BY id`, w.team));
const approveNext = async () => {
  const gina = await w.as(w.gina);
  const [seen] = (await listRequests(w.env, gina, "to_review")).requests;
  const result = await approveRequest(w.env, w.ctx, gina, seen.id, seen.version);
  await w.flush();
  return result;
};

describe("a save to the team", () => {
  it("is kept in personal and waits, through the API", async () => {
    const before = await teamRows();
    const out = await w.rest(w.sam, "POST", "/capture", { content: "The grid is 30 ft #structure", workspace: "company", team: w.team });
    expect(out.status).toBe(202);
    const [r, ...more] = await requests();
    expect(more).toEqual([]);
    expect(out.body).toMatchObject({ ok: true, id: r.entry_id, pending: { id: r.id, team: { id: w.team, name: "Company" } }, message: WAITS });
    expect(out.body).not.toHaveProperty("team");
    expect(await entry(r.entry_id)).toMatchObject({ workspace_id: w.sam.personal, actor_id: w.sam.id, content: "The grid is 30 ft" });
    expect(r).toMatchObject({ kind: "share", status: "pending", requester_id: w.sam.id, content: "The grid is 30 ft" });
    expect(await teamRows()).toBe(before);
    expect(await approveNext()).toEqual({ status: "approved" });
    expect((await entry(r.entry_id)).workspace_id).toBe(w.team);
  });

  it("is kept in personal and waits, through MCP", async () => {
    const out = await w.mcp(w.sam, "remember", { content: "The grid is 30 ft", workspace: "company", team: w.team });
    expect(out.ok).toBe(true);
    expect(out.text).toContain(WAITS);
    const [r] = await requests();
    expect(out.text).toContain(`ID: ${r.entry_id}`);
    expect((await entry(r.entry_id)).workspace_id).toBe(w.sam.personal);
  });

  it("does the same when a default chose the team, so a session-end hook loses nothing", async () => {
    await w.run(`UPDATE users SET default_share = 'company' WHERE id = ?`, w.sam.id);
    expect((await w.rest(w.sam, "POST", "/capture", { content: "Session notes", source: "claude-code-session" })).status).toBe(202);
    expect((await w.mcp(w.sam, "remember", { content: "Other notes" })).text).toContain(WAITS);
    expect(await requests()).toHaveLength(2);
  });

  it("says nothing about a teammate's similar memory and leaves it alone", async () => {
    const theirs = await w.seed(w.eli, w.team, { content: "The office is on the second floor" });
    w.query.mockResolvedValue({ matches: [{ id: theirs, score: 0.999, metadata: { parentId: theirs, workspace_id: w.team } }] });
    w.state.ai = JSON.stringify({ action: "replace", target_id: theirs });
    const before = await teamRows();
    for (const out of [
      (await w.rest(w.sam, "POST", "/capture", { content: "The office is on the third floor", workspace: "company", team: w.team })).body,
      await w.mcp(w.sam, "remember", { content: "The office is on the fourth floor", workspace: "company", team: w.team }),
    ]) {
      expect(JSON.stringify(out)).not.toContain(theirs);
      expect(JSON.stringify(out)).not.toMatch(/similar|duplicate|merged|replaced/i);
    }
    expect(await teamRows()).toBe(before);
    expect(await requests()).toHaveLength(2);
  });

  it("never sends older personal text along: it is not merged into, or linked to, the author's own memories", async () => {
    const own = await w.seed(w.sam, undefined, { content: "PRIVATE: the office is on the second floor" });
    w.query.mockResolvedValue({ matches: [{ id: own, score: 0.958, metadata: { parentId: own, workspace_id: w.sam.personal } }] });
    w.state.ai = JSON.stringify({ action: "merge", target_id: own, merged_content: "PRIVATE and the third floor" });
    const out = await w.rest(w.sam, "POST", "/capture", { content: "The office is on the third floor", workspace: "company", team: w.team });
    expect(out.status).toBe(202);
    expect(out.body.id).not.toBe(own);
    const [r] = await requests();
    expect(r.content).toBe("The office is on the third floor");
    expect((await entry(own)).content).toBe("PRIVATE: the office is on the second floor");
    expect(JSON.parse((await entry(out.body.id)).tags)).not.toContain("duplicate-candidate");
    expect(await w.rows(`SELECT * FROM edges`)).toEqual([]);
  });

  it("is not saved twice: the author's own copy is named instead", async () => {
    const own = await w.seed(w.sam, undefined, { content: "The office is on the third floor" });
    w.query.mockResolvedValue({ matches: [{ id: own, score: 0.999, metadata: { parentId: own, workspace_id: w.sam.personal } }] });
    const out = (await w.rest(w.sam, "POST", "/capture", { content: "The office is on the third floor", workspace: "company", team: w.team })).body;
    expect(out).toMatchObject({ ok: false, duplicate: true, matchId: own });
    expect(out.message).toContain("not sent for approval");
    expect((await w.mcp(w.sam, "remember", { content: "The office is on the third floor", workspace: "company", team: w.team })).text).toContain("not sent for approval");
    expect(await requests()).toEqual([]);
  });

  it("a held one stays in personal and is not sent", async () => {
    const out = await w.mcp(w.sam, "remember", { content: HELD_TEXT, workspace: "company", team: w.team });
    expect(out.text).toMatch(/Saved to My Locker, but not sent for approval to Company/);
    expect(await requests()).toEqual([]);
    const [held] = await w.rows(`SELECT id, workspace_id, tags FROM entries`);
    expect(held.workspace_id).toBe(w.sam.personal);
    expect(held.tags).toContain("quarantine:");
    // Released, it can be sent.
    expect((await w.mcp(w.sam, "undo", { id: held.id })).ok).toBe(true);
    expect((await w.rest(w.sam, "POST", "/share", { id: held.id })).status).toBe(202);
  });

  it("says so when it was saved but could not be sent", async () => {
    await w.run(`INSERT INTO share_requests (id, kind, entry_id, team_id, requester_id, content, base_hash, created_at)
      WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 50) SELECT 'x' || i, 'share', 'x' || i, 'ws-x', ?, 'x', 'h', i FROM c`, w.sam.id);
    const out = await w.rest(w.sam, "POST", "/capture", { content: "One more", workspace: "company", team: w.team });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ ok: true, not_sent: expect.stringContaining("50 requests") });
    expect(out.body).not.toHaveProperty("pending");
    expect(out.body.message).toMatch(/^Saved to My Locker, but not sent for approval to Company: /);
    expect((await entry(out.body.id)).workspace_id).toBe(w.sam.personal);
  });

  it("a credential is refused before anything is saved", async () => {
    const before = await w.stored();
    expect((await w.rest(w.sam, "POST", "/capture", { content: `key ${["AKIA", "ZZTESTZZ", "QQSAMPLE"].join("")}`, workspace: "company", team: w.team })).status).toBe(422);
    expect(await w.stored()).toBe(before);
  });

  it("with a project, the team gets the project when it is approved, and personal gets none", async () => {
    await w.rest(w.sam, "POST", "/capture", { content: "Elm needs a permit", workspace: "company", team: w.team, project: "elm" });
    expect(await w.rows(`SELECT * FROM projects`)).toEqual([]);
    await approveNext();
    expect(await w.rows(`SELECT id, workspace_id FROM projects`)).toEqual([{ id: "elm", workspace_id: w.team }]);
  });

  it("an approver's, an owner's and a personal one are saved as always", async () => {
    for (const who of [w.gina, w.admin]) {
      const out = await w.rest(who, "POST", "/capture", { content: `Straight in ${who.id}`, workspace: "company", team: w.team });
      expect(out.status).toBe(200);
      expect((await entry(out.body.id)).workspace_id).toBe(w.team);
    }
    expect((await w.rest(w.sam, "POST", "/capture", { content: "Mine", workspace: "personal" })).status).toBe(200);
    expect(await requests()).toEqual([]);
  });
});

describe("sharing into the team", () => {
  it("leaves the memory in personal and waits, through the API and MCP", async () => {
    const [a, b] = [await w.seed(w.sam), await w.seed(w.sam)];
    const out = await w.rest(w.sam, "POST", "/share", { id: a, workspace: "company", team: w.team });
    expect(out.status).toBe(202);
    expect(out.body).toMatchObject({ ok: true, id: a, status: "pending", pending: { team: { id: w.team, name: "Company" } } });
    const said = await w.mcp(w.sam, "share", { id: b, workspace: "company", team: w.team });
    expect(said.ok).toBe(true);
    expect(said.text).toContain("waiting for approval to join Company");
    expect(said.text).not.toMatch(/now in the|\bshared\b/);
    for (const id of [a, b]) expect((await entry(id)).workspace_id).toBe(w.sam.personal);
    expect(await requests()).toHaveLength(2);
    const again = await w.rest(w.sam, "POST", "/share", { id: a, workspace: "company", team: w.team });
    expect(again).toMatchObject({ status: 409, body: { ok: false, error: "This memory is already waiting for approval." } });
  });

  it("from another team is refused: it has to be taken back first", async () => {
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-b', 'company', 'B', 1)`);
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, 'ws-b', 1)`, w.sam.id);
    const id = await w.seed(w.sam, "ws-b");
    const out = await w.rest(w.sam, "POST", "/share", { id, workspace: "company", team: w.team });
    expect(out.status).toBe(403);
    expect(out.body.error).toContain("back to My Locker first");
    expect((await entry(id)).workspace_id).toBe("ws-b");
  });

  it("taking their own back, and deleting it, stay allowed", async () => {
    const [a, b] = [await w.seed(w.sam, w.team), await w.seed(w.sam, w.team)];
    expect((await w.rest(w.sam, "POST", "/share", { id: a, workspace: "personal" })).status).toBe(200);
    expect((await w.rest(w.sam, "POST", "/forget", { id: b })).status).toBe(200);
  });
});

describe("changing their own team memory", () => {
  let id: string;
  beforeEach(async () => { id = await w.seed(w.sam, w.team, { content: "Submittals are due Thursday", tags: '["dates"]' }); });

  it.each([
    ["an edit", "/update", { content: "Submittals are due Wednesday", tags: ["dates", "weekly"] }, "Submittals are due Wednesday"],
    ["an append", "/append", { addition: "Before noon" }, "Before noon"],
  ])("%s waits with the whole new text, and the live text stays", async (_name, path, body, text) => {
    const before = await teamRows();
    const out = await w.rest(w.sam, "POST", path, { id, ...body });
    expect(out.status).toBe(202);
    expect(out.body).toMatchObject({ ok: true, id, pending: { team: { id: w.team } }, message: expect.stringContaining("waiting for approval") });
    expect(await teamRows()).toBe(before);
    const [r] = await requests();
    expect(r).toMatchObject({ kind: "edit", entry_id: id });
    expect(r.content).toContain(text);
    if (path === "/append") expect(r.content).toMatch(/^Submittals are due Thursday\n\n\[Update .+\]: Before noon$/);
    await approveNext();
    expect((await entry(id)).content).toBe(r.content);
    if (path === "/update") expect(JSON.parse((await entry(id)).tags)).toEqual(["dates", "weekly"]);
  });

  it.each([["update", { content: "Submittals are due Wednesday" }], ["append", { addition: "Before noon" }]])("mcp %s waits too", async (tool, args) => {
    const before = await teamRows();
    const out = await w.mcp(w.sam, tool, { id, ...args });
    expect(out.ok).toBe(true);
    expect(out.text).toContain("waiting for approval");
    expect(await teamRows()).toBe(before);
    expect(await requests()).toHaveLength(1);
  });

  it("dates cannot wait, alone or with text, so they are refused and nothing is sent", async () => {
    const before = await w.stored();
    for (const body of [{ valid_until: "2024-01-01" }, { content: "x", valid_until: "2024-01-01" }]) {
      const out = await w.rest(w.sam, "POST", "/update", { id, ...body });
      expect(out.status).toBe(403);
      expect(out.body.error).toContain("This locker reviews changes.");
      expect((await w.mcp(w.sam, "update", { id, ...body })).ok).toBe(false);
    }
    expect((await w.mcp(w.sam, "append", { id, addition: "x", when: "2099-01-01" })).ok).toBe(false);
    expect(await w.stored()).toBe(before);
  });

  it("an approver's own edit goes live at once", async () => {
    const own = await w.seed(w.gina, w.team);
    expect((await w.rest(w.gina, "POST", "/update", { id: own, content: "Live" })).status).toBe(200);
    expect((await entry(own)).content).toBe("Live");
  });

  it("a colleague's memory is still only theirs", async () => {
    const theirs = await w.seed(w.eli, w.team);
    for (const [path, body] of [["/update", { content: "x" }], ["/append", { addition: "x" }]] as const) {
      expect((await w.rest(w.sam, "POST", path, { id: theirs, ...body })).body.error).toContain("author or an admin");
    }
    expect(await requests()).toEqual([]);
  });

  it("a memory says that an edit waits, not that it cannot be edited", async () => {
    const own = (await w.rest(w.sam, "GET", `/entry?id=${id}`)).body.entry;
    expect(own).toMatchObject({ can_edit: true, edit_review: true });
    expect(own).not.toHaveProperty("edit_refusal");
    const listed = (await w.rest(w.sam, "GET", "/list?n=5")).body.find((e: any) => e.id === id);
    expect(listed).toMatchObject({ edit_review: true });
    expect((await w.rest(w.gina, "GET", `/entry?id=${id}`)).body.entry).not.toHaveProperty("edit_review");
    expect((await w.rest(w.sam, "POST", "/status", { id, status: "canonical" })).body.error).toBe(REVIEWS);
  });
});

describe("turning it on and off", () => {
  const setMode = (t: ApprovalTeam, mode: string) => t.rest({ token: ADMIN }, "POST", "/team/workspaces/mode", { team: t.team, mode });

  it("needs single sign-on or the setting", async () => {
    expect((await setMode(w, "approval")).status).toBe(200);
    const bare = await makeApprovalTeam({ oidc: false });
    await bare.setMode("open");
    const refused = await setMode(bare, "approval");
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("single sign-on");
    expect((await bare.row(`SELECT share_mode AS m FROM workspaces WHERE id = ?`, bare.team)).m).toBe("open");
    expect((await bare.rest({ token: ADMIN }, "PATCH", "/config", { APPROVALS_WITHOUT_SSO: "on" })).status).toBe(200);
    expect((await bare.rest({ token: ADMIN }, "GET", "/config")).body.config.APPROVALS_WITHOUT_SSO).toBe("on");
    expect((await setMode(bare, "approval")).status).toBe(200);
    for (const bad of [true, "yes", 1]) expect((await bare.rest({ token: ADMIN }, "PATCH", "/config", { APPROVALS_WITHOUT_SSO: bad })).status).toBe(400);
    await bare.close();
  });

  it("switching to open leaves what is waiting, and the author can then share it directly", async () => {
    const [a, b] = [await w.seed(w.sam), await w.seed(w.sam)];
    for (const id of [a, b]) await w.rest(w.sam, "POST", "/share", { id });
    expect((await setMode(w, "open")).status).toBe(200);
    expect((await requests()).map(r => r.status)).toEqual(["pending", "pending"]);
    expect((await w.rest(w.sam, "POST", "/share", { id: a })).body.status).toBe("shared");
    expect((await w.row(`SELECT status FROM share_requests WHERE entry_id = ?`, a)).status).toBe("closed");
    expect(await approveNext()).toEqual({ status: "approved" });
  });
});

describe("the team's mode changes while a save or a share is on its way", () => {
  const AGAIN = /try again/i;
  /** Runs `change` just before the write that would put the memory in the team. */
  const before = (change: () => Promise<unknown>) => {
    const { prepare, batch } = w.env.DB;
    const db = w.env.DB as any;
    let done: Promise<unknown> | undefined;
    // Whoever comes second waits for it too: background work has batches of its own.
    const once = () => (done ??= change());
    let armed = false;
    db.batch = async (s: any) => { if (armed) await once(); return batch.call(w.env.DB, s); };
    db.prepare = (sql: string) => {
      const made: any = prepare.call(w.env.DB, sql);
      armed ||= /^(INSERT INTO entries \(|UPDATE entries SET workspace_id|UPDATE entries AS e SET content)/.test(sql);
      if (!/^INSERT INTO entries \(/.test(sql)) return made;
      return { bind: (...args: unknown[]) => { const b = made.bind(...args); const run = b.run.bind(b); b.run = async () => { await once(); return run(); }; return b; } };
    };
    return () => { db.prepare = prepare; db.batch = batch; expect(done).toBeDefined(); };
  };
  const unchanged = async (act: () => Promise<{ ok: boolean; said: string }>, mode: string) => {
    let was = "";
    const restore = before(async () => { await w.setMode(mode); was = await w.stored(); });
    const out = await act();
    restore();
    expect(out.ok).toBe(false);
    expect(out.said).toMatch(AGAIN);
    expect(await w.stored()).toBe(was);
    await w.setMode("open");
  };
  const rest = (path: string, body: object) => async () => { const r = await w.rest(w.sam, "POST", path, body); return { ok: r.status === 200, said: r.body.error ?? "" }; };
  const into = () => ({ workspace: "company", team: w.team });

  it.each(["approval", "restricted"])("to %s: nothing lands, and the person is asked to try again", async (mode) => {
    await w.setMode("open");
    await unchanged(rest("/capture", { content: "The grid is 30 ft", ...into() }), mode);
    await unchanged(rest("/share", { id: await w.seed(w.sam), ...into() }), mode);
    await unchanged(async () => { const r = await w.mcp(w.sam, "remember", { content: "The grid is 31 ft", ...into() }); return { ok: r.ok, said: r.text }; }, mode);
    // A save the checker would hold lands in the team too, for its author to release.
    await unchanged(async () => { const r = await w.mcp(w.sam, "remember", { content: HELD_TEXT, ...into() }); return { ok: r.ok, said: r.text }; }, mode);
  });

  it("a save that would be merged into a team memory changes nothing either", async () => {
    await w.setMode("open");
    const theirs = await w.seed(w.sam, w.team, { content: "The office is on the second floor" });
    w.query.mockResolvedValue({ matches: [{ id: theirs, score: 0.958, metadata: { parentId: theirs, workspace_id: w.team } }] });
    w.state.ai = JSON.stringify({ contradicts: false, action: "replace", target_id: theirs });
    await unchanged(rest("/capture", { content: "The office is on the third floor", ...into() }), "approval");
  });

  it("whoever may add in the new mode is not stopped", async () => {
    await w.setMode("open");
    await w.setRole(w.sam, "contributor");
    for (const [who, mode] of [[w.sam, "restricted"], [w.gina, "approval"]] as const) {
      const restore = before(() => w.setMode(mode));
      expect((await w.rest(who, "POST", "/capture", { content: `By ${who.name}`, ...into() })).status).toBe(200);
      restore();
      await w.setMode("open");
    }
  });
});

describe("a pending memory, and its request, is nobody's but its author's", () => {
  it("in no read path, for a teammate, the owner, or an approver with a token", async () => {
    const SECRET = "ZEBRA-CROSSING-PLAN";
    const saved = (await w.rest(w.sam, "POST", "/capture", { content: `${SECRET} for Elm`, tags: ["zebra-tag"], workspace: "company", team: w.team, project: "elm" })).body;
    const own = await w.seed(w.sam, w.team, { content: "Live text" });
    await w.rest(w.sam, "POST", "/update", { id: own, content: `${SECRET} in an edit` });
    await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e1', ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, saved.id, own, w.sam.personal);
    w.query.mockResolvedValue({ matches: [{ id: `${saved.id}-0`, score: 0.995, metadata: { parentId: saved.id, workspace_id: w.team, content: SECRET } }] });
    const cleo = await w.person("Cleo");
    const { READ_ROUTES, READ_TOOLS } = await import("../helpers/team-write-cases");
    const has = (text: string) => [SECRET, "zebra-tag", saved.id, saved.pending.id].filter(x => text.includes(x));
    for (const who of [cleo, w.gina, w.admin]) {
      // Asked about something they can read, and asked about the pending memory itself by its ID: the
      // second answer must be the one any made-up ID gets.
      const compare = async (what: string, ask: (id: string) => Promise<string>) => {
        expect([who.name, what, ...has(await ask(own))]).toEqual([who.name, what]);
        const about = (await ask(saved.id)).split(saved.id).join("THAT-ID");
        expect([who.name, what, ...has(about)]).toEqual([who.name, what]);
        expect(about, what).toBe((await ask("no-such-id")).split("no-such-id").join("THAT-ID"));
      };
      for (const key of ["GET /entry", "GET /entry/version", "GET /connections", "GET /graph"]) {
        for (const i of READ_ROUTES[key]("x").keys()) await compare(key, async id => JSON.stringify((await w.rest(who, "GET", READ_ROUTES[key](id)[i])).body));
      }
      for (const tool of ["history", "get", "connections"]) {
        for (const i of READ_TOOLS[tool]("x").keys()) await compare(tool, async id => (await w.mcp(who, tool, READ_TOOLS[tool](id)[i])).text);
      }
      for (const key of Object.keys(READ_ROUTES)) for (const path of READ_ROUTES[key](own)) {
        expect([who.name, path, ...has(JSON.stringify((await w.rest(who, "GET", path)).body))]).toEqual([who.name, path]);
      }
      for (const tool of Object.keys(READ_TOOLS)) for (const args of READ_TOOLS[tool](own)) {
        expect([who.name, tool, ...has((await w.mcp(who, tool, args)).text)]).toEqual([who.name, tool]);
      }
      const count = (await w.rest(who, "GET", "/count")).body.count;
      expect(count).toBe((await w.row(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id IN (?, ?, '')`, w.team, who.personal)).n);
    }
    // The author sees their own, and no export carries a request.
    expect(JSON.stringify((await w.rest(w.sam, "GET", "/list?n=5")).body)).toContain(SECRET);
    const file = (await w.rest(w.sam, "GET", "/export")).body;
    expect(Object.keys(file).sort()).toEqual(["edges", "entries", "exported_at", "ok", "projects", "skill_versions_left_out", "skills", "teams", "version"]);
    expect(JSON.stringify(file)).not.toContain("in an edit");
    expect(JSON.stringify((await w.rest(w.sam, "GET", `/export?team=${w.team}`)).body)).not.toContain(SECRET);
  });
});
