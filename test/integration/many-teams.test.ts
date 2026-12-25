/**
 * Many teams, and many teams per member.
 *
 * `memberships` has always been a many-to-many join and `workspaces.kind` never
 * said there could be only one company — but the identity query joined company
 * memberships one-to-one and took `.first()`, so a second team was not an
 * unsupported feature, it was a silent wrong answer: a member of two teams got
 * scoped to whichever row the database happened to return.
 *
 * The dashboard still exposes a single team. These cases are what let that
 * change later without the tenancy underneath it having to: every read unions
 * the caller's teams, the author lock recognises all of them, and a write
 * targets one deliberately.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { buildMcpServer } from "../../src/mcp/server";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { addTeamMember, createMember, setMemberDefaultTeam } from "../../src/lib/team-admin";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { moveEntry } from "../../src/capture/share";
import {
  readableWorkspaces,
  scopeWorkspaces,
  scopeWrite,
  primaryCompanyWorkspaceId,
  isCompanyWorkspace,
  layerOf,
  TEAM_REQUIRED_MESSAGE,
} from "../../src/lib/scope";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<any>) => {} } as ExecutionContext;
const ADMIN = "test-token";

let sqlite: SqliteD1;
let env: Env;
let roots: { companyWorkspaceId: string; ownerUserId: string; ownerPersonalWorkspaceId: string };
let dana: { userId: string; personalWorkspaceId: string; token: string };
/** A second company workspace, created 1000ms after the bootstrap's. */
const TEAM_B = "ws-team-b";

function call(method: string, path: string, token: string, body?: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

const jsonOf = (res: Response) => res.json() as Promise<any>;

function seed(id: string, workspaceId: string, actorId: string, content: string, tags: string[] = []) {
  const now = Date.now() - 3600_000;
  return sqlite.db
    .prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
       VALUES (?, ?, ?, 'test', ?, ?, '[]', ?, ?)`,
    )
    .bind(id, content, JSON.stringify(tags), now, now, workspaceId, actorId)
    .run();
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"],
    OAUTH_KV: makeMemoryKV(),
  });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  const created = await createMember(env, { name: "Dana" });
  dana = {
    userId: created.member.userId,
    personalWorkspaceId: created.member.personalWorkspaceId,
    token: created.token,
  };

  // A second team. Created later than the bootstrap's, so "oldest first" has
  // something to order.
  await sqlite.db
    .prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', 'Platform', ?)`)
    .bind(TEAM_B, Date.now() + 1000)
    .run();
});

afterEach(() => sqlite?.close());

/** Put a user in a workspace. */
function join(userId: string, workspaceId: string) {
  return sqlite.db
    .prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, ?)`)
    .bind(userId, workspaceId, Date.now())
    .run();
}

describe("a member of two teams", () => {
  beforeEach(async () => {
    await join(dana.userId, TEAM_B);
  });

  it("a search result says which of their teams it is in", async () => {
    await seed("r-a", roots.companyWorkspaceId, roots.ownerUserId, "zeppelin hangar rules");
    await seed("r-b", TEAM_B, roots.ownerUserId, "zeppelin mooring rules");
    await seed("r-me", dana.personalWorkspaceId, dana.userId, "zeppelin ticket for me");
    const { results } = await jsonOf(await call("GET", "/recall?query=zeppelin&topK=5&synthesize=0", dana.token));
    expect(Object.fromEntries(results.map((r: any) => [r.id, r.workspace_id]))).toEqual({
      "r-a": roots.companyWorkspaceId, "r-b": TEAM_B, "r-me": dana.personalWorkspaceId,
    });
  });

  it("an opened memory says which of their teams it is in, and only someone on several is told", async () => {
    await seed("e-b", TEAM_B, roots.ownerUserId, "mooring rules");
    await seed("e-a", roots.companyWorkspaceId, roots.ownerUserId, "hangar rules");
    expect((await jsonOf(await call("GET", "/entry?id=e-b", dana.token))).entry.workspace_id).toBe(TEAM_B);
    expect("workspace_id" in (await jsonOf(await call("GET", "/entry?id=e-a", ADMIN))).entry).toBe(false);
  });

  it("a waiting insight says which of their teams it is in, and only someone on several is told", async () => {
    await seed("i-b", TEAM_B, "", "The team ships on Fridays", ["auto-insight"]);
    const { patterns } = await jsonOf(await call("GET", "/patterns", dana.token));
    expect(patterns.map((p: any) => [p.id, p.workspace_id])).toEqual([["i-b", TEAM_B]]);
    await seed("i-a", roots.companyWorkspaceId, "", "The team meets on Mondays", ["auto-insight"]);
    const one = (await jsonOf(await call("GET", "/patterns", ADMIN))).patterns;
    expect(one).toHaveLength(1);
    expect("workspace_id" in one[0]).toBe(false);
  });

  it("resolves to both, oldest first", async () => {
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(identity.companyWorkspaceIds).toEqual([roots.companyWorkspaceId, TEAM_B]);
    // The one the write path defaults to stays the original, so growing a second
    // team does not move where existing members' captures land.
    expect(primaryCompanyWorkspaceId(identity)).toBe(roots.companyWorkspaceId);
  });

  it("reads both teams plus their own personal workspace", async () => {
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(readableWorkspaces(identity)).toEqual([
      dana.personalWorkspaceId,
      roots.companyWorkspaceId,
      TEAM_B,
    ]);
    // Narrowing to "company" narrows to every company layer, not one of them.
    expect(scopeWorkspaces(identity, "company")).toEqual([roots.companyWorkspaceId, TEAM_B]);
    expect(scopeWorkspaces(identity, "personal")).toEqual([dana.personalWorkspaceId]);
  });

  it("recognises a row in either team as company-layer", async () => {
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(isCompanyWorkspace(identity, roots.companyWorkspaceId)).toBe(true);
    expect(isCompanyWorkspace(identity, TEAM_B)).toBe(true);
    expect(isCompanyWorkspace(identity, roots.ownerPersonalWorkspaceId)).toBe(false);
    // The legacy/system space is never a team, whoever asks.
    expect(isCompanyWorkspace(identity, "")).toBe(false);
  });

  it("names the layer a row is in, for every surface that badges one", async () => {
    // /list, /entry, /recall, /graph, /patterns and the MCP tools all report a
    // row's layer, and they used to each carry their own copy of this
    // three-way expression. One implementation, so a row cannot be badged
    // "company" on the canvas and "system" in the review queue.
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(layerOf(identity, dana.personalWorkspaceId)).toBe("personal");
    expect(layerOf(identity, roots.companyWorkspaceId)).toBe("company");
    expect(layerOf(identity, TEAM_B)).toBe("company");
    // Someone else's personal workspace is not a layer this caller has.
    expect(layerOf(identity, roots.ownerPersonalWorkspaceId)).toBe("system");
    // The legacy/system space, and a system-authored insight's own row.
    expect(layerOf(identity, "")).toBe("system");
    // No identity at all — the cron and unit callers of the graph walk. There
    // is no personal or company layer to be in without someone to be it for.
    expect(layerOf(undefined, TEAM_B)).toBe("system");
    expect(layerOf(undefined, undefined)).toBe("system");
  });

  it("writes to the named team when it is one of theirs, and never otherwise", async () => {
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(scopeWrite(identity, "company", TEAM_B)).toBe(TEAM_B);
    // With no default and two teams, an unnamed write is refused rather than sent to the oldest.
    expect(() => scopeWrite(identity, "company")).toThrow(TEAM_REQUIRED_MESSAGE);
    expect(scopeWrite({ ...identity, defaultTeamId: TEAM_B }, "company")).toBe(TEAM_B);
    // A named team outside the caller's memberships must not select a different team.
    expect(() => scopeWrite(identity, "company", "ws-someone-elses")).toThrow(/team/i);
    expect(scopeWrite(identity, "personal")).toBe(dana.personalWorkspaceId);
  });

  it("sees memories shared into either team through the API", async () => {
    await seed("in-a", roots.companyWorkspaceId, roots.ownerUserId, "Team A handbook: ship behind a flag");
    await seed("in-b", TEAM_B, roots.ownerUserId, "Team B runbook: page the on-call first");
    await seed("owner-private", roots.ownerPersonalWorkspaceId, roots.ownerUserId, "Owner private: salary bands");

    const list = await jsonOf(await call("GET", "/list?n=50", dana.token));
    const contents = list.map((e: any) => e.content as string).join(" ");
    expect(contents).toContain("Team A handbook");
    expect(contents).toContain("Team B runbook");
    expect(contents).not.toContain("Owner private");
  });

  it("POST /capture with team lands in the named team, not the primary", async () => {
    const res = await jsonOf(await call("POST", "/capture", dana.token, {
      content: "Platform team onboarding checklist",
      workspace: "company",
      team: TEAM_B,
    }));
    expect(res.ok).toBe(true);
    const row = await sqlite.db.prepare(`SELECT workspace_id FROM entries WHERE id = ?`).bind(res.id).first() as { workspace_id: string };
    expect(row.workspace_id).toBe(TEAM_B);
  });

  it("POST /capture rejects a team the caller is not in", async () => {
    const res = await call("POST", "/capture", dana.token, {
      content: "Sneak into someone else's team",
      workspace: "company",
      team: "ws-not-mine",
    });
    expect(res.status).toBe(400);
    const body = await res.json() as any;
    expect(body.error).toMatch(/team/i);
  });

  it("POST /share moves into a named team workspace", async () => {
    await seed("dana-private", dana.personalWorkspaceId, dana.userId, "Dana draft: platform migration plan");
    const res = await jsonOf(await call("POST", "/share", dana.token, {
      id: "dana-private",
      workspace: "company",
      team: TEAM_B,
    }));
    expect(res.ok).toBe(true);
    expect(res.workspaceId).toBe(TEAM_B);
    const row = await sqlite.db.prepare(`SELECT workspace_id FROM entries WHERE id = ?`).bind("dana-private").first() as { workspace_id: string };
    expect(row.workspace_id).toBe(TEAM_B);
  });

  it("POST /share can move a memory from one team workspace to another", async () => {
    await seed("team-a-note", roots.companyWorkspaceId, dana.userId, "Note that should move to Platform team");
    const res = await jsonOf(await call("POST", "/share", dana.token, {
      id: "team-a-note",
      workspace: "company",
      team: TEAM_B,
    }));
    expect(res.ok).toBe(true);
    expect(res.workspaceId).toBe(TEAM_B);
  });
});

describe("moving someone else's memory out of a team", () => {
  let alex: { userId: string; token: string };
  let sam: { userId: string; token: string };
  const wsOf = async (table: "entries" | "edges", id: string) =>
    ((await sqlite.db.prepare(`SELECT workspace_id FROM ${table} WHERE id = ?`).bind(id).first()) as { workspace_id: string }).workspace_id;
  const shareToCompany = (token: string) =>
    call("POST", "/share", token, { id: "alex-note", workspace: "company", team: roots.companyWorkspaceId });

  beforeEach(async () => {
    // Dana is on the company team and TEAM_B. Alex is on TEAM_B only. Sam is on the company team only.
    await join(dana.userId, TEAM_B);
    const a = await createMember(env, { name: "Alex" });
    alex = { userId: a.member.userId, token: a.token };
    await sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`)
      .bind(alex.userId, roots.companyWorkspaceId).run();
    await join(alex.userId, TEAM_B);
    const s = await createMember(env, { name: "Sam" });
    sam = { userId: s.member.userId, token: s.token };
    await seed("alex-note", TEAM_B, alex.userId, "Alex note for the platform team");
    await seed("alex-peer", TEAM_B, alex.userId, "Alex linked note");
    await sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, created_at, updated_at, workspace_id)
      VALUES ('alex-edge', 'alex-note', 'alex-peer', 1, 1, ?)`).bind(TEAM_B).run();
  });

  async function asMcp<T>(token: string, fn: (client: Client) => Promise<T>): Promise<T> {
    const identity = (await resolveIdentityFromToken(token, env))!;
    const server = buildMcpServer(env, ctx, identity);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "move-guard-test", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try { return await fn(client); } finally { await client.close(); }
  }

  it("refuses a non-author moving it to another team through the API", async () => {
    const res = await shareToCompany(dana.token);
    expect(res.status).toBe(403);
    expect((await jsonOf(res)).error).toMatch(/author or an admin can move it out of this locker/);
    expect((await call("GET", "/entry?id=alex-note", sam.token)).status).toBe(404);
    const ev = await sqlite.db.prepare(`SELECT COUNT(*) AS n FROM entry_events WHERE entry_id = 'alex-note'`).first() as { n: number };
    expect(ev.n).toBe(0);
  });

  it("a refused move leaves the row and its edges where they were", async () => {
    await shareToCompany(dana.token);
    expect(await wsOf("entries", "alex-note")).toBe(TEAM_B);
    expect(await wsOf("edges", "alex-edge")).toBe(TEAM_B);
  });

  it("refuses the same move through the MCP share tool", async () => {
    const text = await asMcp(dana.token, async (client) =>
      ((await client.callTool({ name: "share", arguments: { id: "alex-note", workspace: "company", team: roots.companyWorkspaceId } })) as any).content[0].text as string);
    expect(text).toContain("author or an admin can move");
    expect(await wsOf("entries", "alex-note")).toBe(TEAM_B);
  });

  it("lets the author move it", async () => {
    await join(alex.userId, roots.companyWorkspaceId);
    expect((await shareToCompany(alex.token)).status).toBe(200);
    expect(await wsOf("entries", "alex-note")).toBe(roots.companyWorkspaceId);
  });

  it("lets an admin on both teams move it", async () => {
    await join(roots.ownerUserId, TEAM_B);
    expect((await shareToCompany(ADMIN)).status).toBe(200);
    expect(await wsOf("entries", "alex-note")).toBe(roots.companyWorkspaceId);
  });

  it("answers 404, not 403, to an admin who is only on the destination team", async () => {
    const res = await shareToCompany(ADMIN);
    expect(res.status).toBe(404);
    expect(await wsOf("entries", "alex-note")).toBe(TEAM_B);
  });

  it("treats a re-share to the team it is already in as no_change", async () => {
    const res = await call("POST", "/share", dana.token, { id: "alex-note", workspace: "company", team: TEAM_B });
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).status).toBe("no_change");
  });

  it("still refuses moving it to personal", async () => {
    const res = await call("POST", "/share", dana.token, { id: "alex-note", workspace: "personal" });
    expect(res.status).toBe(403);
    expect(await wsOf("entries", "alex-note")).toBe(TEAM_B);
  });
});

describe("sharing a memory that is already in a team", () => {
  const wsOf = async (id: string) =>
    ((await sqlite.db.prepare(`SELECT workspace_id FROM entries WHERE id = ?`).bind(id).first()) as { workspace_id: string }).workspace_id;
  const eventCount = async (id: string) =>
    ((await sqlite.db.prepare(`SELECT COUNT(*) AS n FROM entry_events WHERE entry_id = ?`).bind(id).first()) as { n: number }).n;

  async function mcpShare(args: Record<string, unknown>): Promise<string> {
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    const server = buildMcpServer(env, ctx, identity);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "stay-in-team-test", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try { return ((await client.callTool({ name: "share", arguments: args })) as any).content[0].text as string; }
    finally { await client.close(); }
  }

  beforeEach(async () => {
    await join(dana.userId, TEAM_B);
    await seed("b-note", TEAM_B, dana.userId, "Platform team note");
  });

  it("POST /share to company with no team leaves it in its own team", async () => {
    const res = await call("POST", "/share", dana.token, { id: "b-note", workspace: "company" });
    expect(res.status).toBe(200);
    expect((await jsonOf(res)).status).toBe("no_change");
    expect(await wsOf("b-note")).toBe(TEAM_B);
    expect(await eventCount("b-note")).toBe(0);
  });

  it("the MCP share tool with no team leaves it in its own team", async () => {
    const text = await mcpShare({ id: "b-note", workspace: "company" });
    expect(text).toContain("already in");
    expect(await wsOf("b-note")).toBe(TEAM_B);
    expect(await eventCount("b-note")).toBe(0);
  });

  it("naming the company team still moves it there, and reports where it came from", async () => {
    const res = await jsonOf(await call("POST", "/share", dana.token, {
      id: "b-note", workspace: "company", team: roots.companyWorkspaceId,
    }));
    expect(res).toMatchObject({ ok: true, status: "shared", workspaceId: roots.companyWorkspaceId, fromWorkspaceId: TEAM_B });
    expect(await wsOf("b-note")).toBe(roots.companyWorkspaceId);
  });

  it("a personal memory shared with no team and no default is refused, and stays personal", async () => {
    await seed("dana-private", dana.personalWorkspaceId, dana.userId, "Dana private note");
    const res = await call("POST", "/share", dana.token, { id: "dana-private", workspace: "company" });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe(TEAM_REQUIRED_MESSAGE);
    expect(await wsOf("dana-private")).toBe(dana.personalWorkspaceId);
  });

  it("a personal memory shared with no team goes to their default team", async () => {
    await seed("dana-private", dana.personalWorkspaceId, dana.userId, "Dana private note");
    await setMemberDefaultTeam(env, dana.userId, TEAM_B);
    const res = await jsonOf(await call("POST", "/share", dana.token, { id: "dana-private", workspace: "company" }));
    expect(res).toMatchObject({ status: "shared", workspaceId: TEAM_B, fromWorkspaceId: dana.personalWorkspaceId });
  });

  it("making it private reports the team it left, which Undo then names", async () => {
    const out = await jsonOf(await call("POST", "/share", dana.token, { id: "b-note", workspace: "personal" }));
    expect(out).toMatchObject({ status: "unshared", fromWorkspaceId: TEAM_B });
    const back = await jsonOf(await call("POST", "/share", dana.token, {
      id: "b-note", workspace: "company", team: out.fromWorkspaceId,
    }));
    expect(back.status).toBe("shared");
    expect(await wsOf("b-note")).toBe(TEAM_B);
  });
});

describe("where an unnamed capture goes", () => {
  it("stays in the team they were on when they are added to another, because that team became their default", async () => {
    // Someone only on a private team, who shares by default, is added to the older company team.
    // Joining keeps the team they were on as their default, so nothing moves under them.
    await sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`)
      .bind(dana.userId, roots.companyWorkspaceId).run();
    await join(dana.userId, TEAM_B);
    await sqlite.db.prepare(`UPDATE users SET default_share = 'company' WHERE id = ?`).bind(dana.userId).run();
    const wsOf = async (id: string) =>
      ((await sqlite.db.prepare(`SELECT workspace_id FROM entries WHERE id = ?`).bind(id).first()) as { workspace_id: string }).workspace_id;

    const first = await jsonOf(await call("POST", "/capture", dana.token, { content: "First note, private team only" }));
    expect(first.ok).toBe(true);
    expect(await wsOf(first.id)).toBe(TEAM_B);

    await addTeamMember(env, roots.companyWorkspaceId, roots.ownerUserId, dana.userId);
    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(identity.companyWorkspaceIds).toEqual([roots.companyWorkspaceId, TEAM_B]);
    expect(identity.defaultTeamId).toBe(TEAM_B);
    const second = await jsonOf(await call("POST", "/capture", dana.token, { content: "Second note, after joining the company team" }));
    expect(await wsOf(second.id)).toBe(TEAM_B);
  });
});

describe("what a move event tells someone who cannot read the workspace it names", () => {
  let eve: { token: string };
  const text = async (token: string, path: string) => (await call("GET", path, token)).text();

  beforeEach(async () => {
    // Dana is on both teams. Her memory goes personal, then team B, then the company team.
    await join(dana.userId, TEAM_B);
    await seed("trail", dana.personalWorkspaceId, dana.userId, "Moved around");
    for (const team of [TEAM_B, roots.companyWorkspaceId]) {
      expect((await call("POST", "/share", dana.token, { id: "trail", workspace: "company", team })).status).toBe(200);
    }
    // Eve is an admin on both teams. ADMIN (the owner) is on the company team only.
    const e = await createMember(env, { name: "Eve", role: "admin" });
    await join(e.member.userId, TEAM_B);
    eve = { token: e.token };
  });

  it.each(["/entry?id=trail", "/team/activity?limit=100"])("%s hides ids the caller cannot read", async (path) => {
    const body = await text(ADMIN, path);
    expect(body).toContain("shared"); // the events are still there
    expect(body).not.toContain(TEAM_B);
    expect(body).not.toContain(dana.personalWorkspaceId);
  });

  it.each(["/entry?id=trail", "/team/activity?limit=100"])("%s still shows team ids to someone on both teams", async (path) => {
    const body = await text(eve.token, path);
    expect(body).toContain(TEAM_B);
    expect(body).toContain(roots.companyWorkspaceId);
    expect(body).not.toContain(dana.personalWorkspaceId);
  });

  it("the MCP history tool names no workspace id either", async () => {
    const identity = (await resolveIdentityFromToken(ADMIN, env))!;
    const server = buildMcpServer(env, ctx, identity);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "history-ids-test", version: "1.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
    try {
      const out = ((await client.callTool({ name: "history", arguments: { id: "trail" } })) as any).content[0].text as string;
      expect(out).not.toContain(TEAM_B);
      expect(out).not.toContain(dana.personalWorkspaceId);
    } finally { await client.close(); }
  });
});

describe("a member of one team is unaffected by the existence of another", () => {
  it("cannot read the team they are not in", async () => {
    // Dana is NOT joined to TEAM_B in this block.
    await seed("in-b", TEAM_B, roots.ownerUserId, "Team B runbook: page the on-call first");
    await seed("dana-own", dana.personalWorkspaceId, dana.userId, "Dana note");

    const list = await jsonOf(await call("GET", "/list?n=50", dana.token));
    const contents = list.map((e: any) => e.content as string).join(" ");
    expect(contents).toContain("Dana note");
    expect(contents).not.toContain("Team B runbook");

    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(identity.companyWorkspaceIds).toEqual([roots.companyWorkspaceId]);
    expect(isCompanyWorkspace(identity, TEAM_B)).toBe(false);
  });

  it("does not move a memory, its edge, or create an event for an invalid direct team write", async () => {
    await seed("dana-private", dana.personalWorkspaceId, dana.userId, "Dana private note");
    await seed("dana-peer", dana.personalWorkspaceId, dana.userId, "Dana linked note");
    await sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, created_at, updated_at, workspace_id)
      VALUES ('dana-edge', 'dana-private', 'dana-peer', 1, 1, ?)`)
      .bind(dana.personalWorkspaceId).run();
    const identity = (await resolveIdentityFromToken(dana.token, env))!;

    // Call the domain function directly: no route-level readTeamParam guard runs here.
    await expect(moveEntry("dana-private", "company", env, identity,
      { actorId: dana.userId, channel: "rest" }, TEAM_B)).rejects.toThrow(/team/i);

    const row = await sqlite.db.prepare(`SELECT workspace_id FROM entries WHERE id = ?`)
      .bind("dana-private").first() as { workspace_id: string };
    const edge = await sqlite.db.prepare(`SELECT workspace_id FROM edges WHERE id = ?`)
      .bind("dana-edge").first() as { workspace_id: string };
    const events = await sqlite.db.prepare(`SELECT id FROM entry_events WHERE entry_id = ?`)
      .bind("dana-private").all();
    expect(row.workspace_id).toBe(dana.personalWorkspaceId);
    expect(edge.workspace_id).toBe(dana.personalWorkspaceId);
    expect(events.results).toHaveLength(0);
  });

  it("an admin still reads the legacy space, and only teams they joined", async () => {
    const admin = (await resolveIdentityFromToken(ADMIN, env))!;
    expect(readableWorkspaces(admin)).toEqual([
      roots.ownerPersonalWorkspaceId,
      roots.companyWorkspaceId,
      "",
    ]);
    expect(readableWorkspaces(admin)).not.toContain(TEAM_B);
  });
});

describe("a member of no team", () => {
  it("authenticates on their personal workspace alone", async () => {
    // Membership of a team is not what authenticates a user; the personal
    // workspace is. Legal once teams are plural — and it must narrow, not widen.
    await sqlite.db
      .prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`)
      .bind(dana.userId, roots.companyWorkspaceId)
      .run();

    const identity = (await resolveIdentityFromToken(dana.token, env))!;
    expect(identity.companyWorkspaceIds).toEqual([]);
    expect(readableWorkspaces(identity)).toEqual([dana.personalWorkspaceId]);
    // "company" with nowhere to land must not become an invisible '' row.
    expect(scopeWrite(identity, "company")).toBe(dana.personalWorkspaceId);

    await seed("in-a", roots.companyWorkspaceId, roots.ownerUserId, "Team A handbook");
    const list = await jsonOf(await call("GET", "/list?n=50", dana.token));
    expect(JSON.stringify(list)).not.toContain("Team A handbook");
  });

  it("still loses their membership rows when removed", async () => {
    // Nothing about plural teams should change offboarding.
    expect((await call("POST", "/team/members/remove", ADMIN, { id: dana.userId })).status).toBe(200);
    expect(await resolveIdentityFromToken(dana.token, env)).toBeNull();
  });
});


describe("naming a team", () => {
  it("every member sees the name, and only their own teams", async () => {
    await join(dana.userId, TEAM_B);

    const admin = await jsonOf(await call("GET", "/team/workspaces", ADMIN));
    expect(admin.admin).toBe(true);
    expect(admin.teams).toEqual([
      { id: roots.companyWorkspaceId, name: "Company", memberCount: 2, role: "owner", mode: "open", root: true },
    ]);

    // Dana is in both, so she sees both — in her identity's order.
    const member = await jsonOf(await call("GET", "/team/workspaces", dana.token));
    expect(member.admin).toBe(false);
    expect(member.teams.map((t: any) => t.id)).toEqual([roots.companyWorkspaceId, TEAM_B]);
    expect(member.teams[1].name).toBe("Platform");
  });

  it("an admin names the team and every member sees it", async () => {
    const res = await jsonOf(await call("POST", "/team/workspaces/rename", ADMIN, { name: "  Acme Engineering  " }));
    expect(res).toMatchObject({ ok: true, id: roots.companyWorkspaceId, name: "Acme Engineering" });

    const member = await jsonOf(await call("GET", "/team/workspaces", dana.token));
    expect(member.teams[0].name).toBe("Acme Engineering");
  });

  it("defaults to the caller's primary team when no id is given", async () => {
    await join(dana.userId, TEAM_B);
    // The admin is only in the bootstrap team, so an id-less rename can only
    // ever mean that one — a single-team brain need not know its workspace id.
    await call("POST", "/team/workspaces/rename", ADMIN, { name: "Renamed" });
    const teams = (await jsonOf(await call("GET", "/team/workspaces", dana.token))).teams;
    expect(teams[0].name).toBe("Renamed");
    expect(teams[1].name).toBe("Platform");
  });

  it("a member cannot rename a team", async () => {
    expect((await call("POST", "/team/workspaces/rename", dana.token, { name: "Hijacked" })).status).toBe(403);
    const teams = (await jsonOf(await call("GET", "/team/workspaces", ADMIN))).teams;
    expect(teams[0].name).toBe("Company");
  });

  it("an admin cannot rename a team they are not in", async () => {
    // TEAM_B exists but the admin never joined it. The id comes from the
    // request, so this is the check that stops it naming someone else's team.
    const res = await call("POST", "/team/workspaces/rename", ADMIN, { id: TEAM_B, name: "Taken" });
    expect(res.status).toBe(404);
    const row = await sqlite.db.prepare(`SELECT name FROM workspaces WHERE id = ?`)
      .bind(TEAM_B).first() as { name: string };
    expect(row.name).toBe("Platform");
  });

  it("refuses an empty name and one that is too long", async () => {
    expect((await call("POST", "/team/workspaces/rename", ADMIN, { name: "   " })).status).toBe(400);
    expect((await call("POST", "/team/workspaces/rename", ADMIN, { name: "x".repeat(61) })).status).toBe(400);
    expect((await jsonOf(await call("GET", "/team/workspaces", ADMIN))).teams[0].name).toBe("Company");
  });

  it("member counts exclude suspended and removed people", async () => {
    await sqlite.db.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(dana.userId).run();
    const teams = (await jsonOf(await call("GET", "/team/workspaces", ADMIN))).teams;
    expect(teams[0].memberCount).toBe(1);
  });
});
