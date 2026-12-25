/**
 * An integration can save what it syncs to a named team.
 *
 * The connection is one for the whole deployment and everything it syncs belongs to the
 * deployment owner, so a named team has to be one the owner is on AND one the calling admin
 * is on. These tests pin where memories land, who may name a team, what an admin who is not on
 * the team can learn, and what the sync does once the owner is no longer on it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { createMember } from "../../src/lib/team-admin";
import { FOREIGN_TEAM_MESSAGE, OWNER_WRITE_CONTEXT } from "../../src/lib/scope";
import { loadIntegration } from "../../src/integrations";
import {
  mirrorWriteContext,
  runScheduledIntegrationSync,
  MirrorTargetError,
  MIRROR_OWNER_LEFT_MESSAGE,
  MIRROR_STORED_TEAM_MESSAGE,
  MIRROR_UNNAMED_TEAM_MESSAGE,
  makeMirrorStore,
} from "../../src/integrations/mirror";
import type { Env } from "../../src/env";

const ADMIN = "test-token";
const TEAM_B = "ws-team-b";
const TEAM_C = "ws-team-c";

const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
const settle = () => Promise.allSettled(pending.splice(0));

let sqlite: SqliteD1;
let env: Env;
let roots: Awaited<ReturnType<typeof ensureTenantBootstrap>>;
let bo: { token: string; userId: string };
/** Runs inside the provider's own call during connect, where other requests can land. */
let onValidate: (() => Promise<void>) | null = null;

function notionPage(id: string, title: string) {
  return {
    object: "page", id, last_edited_time: "2026-01-01T00:00:00.000Z", url: `https://notion.so/${id}`,
    archived: false, in_trash: false,
    properties: { title: { type: "title", title: [{ plain_text: title }] } },
  };
}
const paragraph = (text: string) => ({ object: "block", id: `blk-${text}`, type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: text }] } });

/** Token to the workspace name Notion reports for it. */
const ACCOUNTS: Record<string, string> = { tok: "Acme", tok2: "Other Co", tok3: "" };

function stubNotion(pages: any[] = [], blocks: Record<string, any[]> = {}) {
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const account = ACCOUNTS[String(init?.headers?.Authorization ?? "").replace(/^Bearer /, "")];
    if (account === undefined) {
      return new Response(JSON.stringify({ message: "API token is invalid." }), { status: 401 });
    }
    if (url.endsWith("/users/me")) {
      await onValidate?.();
      return new Response(JSON.stringify({ object: "user", type: "bot", name: "SB", bot: { workspace_name: account } }), { status: 200 });
    }
    if (url.endsWith("/search")) return new Response(JSON.stringify({ results: pages, has_more: false, next_cursor: null }), { status: 200 });
    const m = url.match(/\/blocks\/([^/?]+)\/children/);
    if (m) return new Response(JSON.stringify({ results: blocks[m[1]] ?? [], has_more: false, next_cursor: null }), { status: 200 });
    return new Response("not found", { status: 404 });
  }));
}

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

function addTeam(id: string, name: string, offsetMs: number) {
  return sqlite.db.prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`).bind(id, name, Date.now() + offsetMs).run();
}
function join(userId: string, workspaceId: string) {
  return sqlite.db.prepare(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, ?)`).bind(userId, workspaceId, Date.now()).run();
}
function leave(userId: string, workspaceId: string) {
  return sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(userId, workspaceId).run();
}
async function entryWorkspaces(source = "notion"): Promise<string[]> {
  const { results } = await sqlite.db.prepare(`SELECT workspace_id FROM entries WHERE source = ? ORDER BY id`).bind(source).all();
  return (results as { workspace_id: string }[]).map((r) => r.workspace_id);
}
async function connect(body: Record<string, unknown>, token = ADMIN) {
  return call("POST", "/integrations/notion/connect", token, { token: "tok", ...body });
}
const stored = async () => (await loadIntegration(env, "notion"))!;
async function adminRows(event: string) {
  const { results } = await sqlite.db.prepare(`SELECT workspace_id, payload FROM admin_events WHERE event = ? ORDER BY created_at, id`).bind(event).all();
  return (results as { workspace_id: string; payload: string }[]).map((r) => ({ workspace: r.workspace_id, payload: JSON.parse(r.payload) }));
}

/** Entries the owner's integration already synced, in the oldest team, with an item map that names them. */
async function seedMirrored(n: number) {
  const itemMap: Record<string, { entryId: string; version: string }> = {};
  for (let i = 0; i < n; i++) {
    const id = `m-${String(i).padStart(2, "0")}`;
    await sqlite.db.prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
       VALUES (?, ?, '[]', 'notion', ?, ?, '[]', ?, ?)`,
    ).bind(id, `synced page ${i}`, 1_700_000_000_000, 1_700_000_000_000, roots.companyWorkspaceId, roots.ownerUserId).run();
    itemMap[`p-${String(i).padStart(2, "0")}`] = { entryId: id, version: "v1" };
  }
  const record = await stored();
  record.itemMap = itemMap;
  await env.OAUTH_KV.put("integrations:notion", JSON.stringify(record));
}

beforeEach(async () => {
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  await addTeam(TEAM_B, "Platform", 1000);
  await addTeam(TEAM_C, "Studio", 2000);
  await join(roots.ownerUserId, TEAM_B);
  await join(roots.ownerUserId, TEAM_C);
  // Bo is an admin on the oldest team only.
  const created = await createMember(env, { name: "Bo", role: "admin" });
  bo = { token: created.token, userId: created.member.userId };
  stubNotion([notionPage("p1", "Plan")], { p1: [paragraph("Ship in March")] });
});

afterEach(() => {
  onValidate = null;
  vi.unstubAllGlobals();
  sqlite?.close();
});

describe("connecting to a named team", () => {
  it("connect with workspace company and a team saves synced memories to that team", async () => {
    const res = await connect({ workspace: "company", team: TEAM_B });
    expect(res.status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_B);

    const sync = await jsonOf(await call("POST", "/integrations/notion/sync", ADMIN, {}));
    expect(sync.created).toBe(1);
    expect(await entryWorkspaces()).toEqual([TEAM_B]);
  });

  it("an admin who is not on the team gets the same answer as for a team that does not exist, and nothing is stored", async () => {
    const notOn = await connect({ workspace: "company", team: TEAM_B }, bo.token);
    const missing = await connect({ workspace: "company", team: "ws-no-such-team" }, bo.token);
    expect(notOn.status).toBe(400);
    expect(missing.status).toBe(400);
    const a = await jsonOf(notOn);
    expect(a).toEqual(await jsonOf(missing));
    expect(a.error).toBe(FOREIGN_TEAM_MESSAGE);
    expect(await loadIntegration(env, "notion")).toBeNull();
  });

  it("a team the owner is not on is refused with the reason, and nothing is stored", async () => {
    await leave(roots.ownerUserId, TEAM_B);
    await join(bo.userId, TEAM_B);
    const res = await connect({ workspace: "company", team: TEAM_B }, bo.token);
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe("The connection's owner is not in this locker");
    expect(await loadIntegration(env, "notion")).toBeNull();
  });

  it("team with workspace personal is refused", async () => {
    const res = await connect({ workspace: "personal", team: TEAM_B });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toMatch(/only valid when workspace is "company"/);
    expect(await loadIntegration(env, "notion")).toBeNull();
  });

  it("no team saves to the oldest team as before, and stores no team", async () => {
    expect((await connect({ workspace: "company" })).status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBeUndefined();
    await call("POST", "/integrations/notion/sync", ADMIN, {});
    expect(await entryWorkspaces()).toEqual([roots.companyWorkspaceId]);
  });

  it("an admin who is not on the owner's oldest team cannot connect company with no team", async () => {
    const created = await createMember(env, { name: "Cy", role: "admin", team: { id: TEAM_B, actorId: roots.ownerUserId } });
    const res = await connect({ workspace: "company" }, created.token);
    expect(res.status).toBe(400);
    // No team was named, so the wording does not claim a team does not exist.
    expect((await jsonOf(res)).error).toBe(MIRROR_UNNAMED_TEAM_MESSAGE);
    expect(await loadIntegration(env, "notion")).toBeNull();
  });

  it("reconnecting without a team keeps it, naming another replaces it, and disconnecting clears it", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    expect((await connect({ workspace: "company" })).status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_B);

    expect((await connect({ workspace: "company", team: TEAM_C })).status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_C);

    expect((await call("POST", "/integrations/notion/disconnect", ADMIN, {})).status).toBe(200);
    expect((await connect({ workspace: "company" })).status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBeUndefined();
  });
});

describe("the teams a connection can be given", () => {
  const offered = async (token: string) => {
    const { ownerTeams, unnamedTeam } = await jsonOf(await call("GET", "/integrations", token));
    return { ownerTeams, unnamedTeam };
  };

  it("the owner is offered their own teams, and told which one an unnamed connection saves to", async () => {
    expect(await offered(ADMIN)).toEqual({ ownerTeams: [roots.companyWorkspaceId, TEAM_B, TEAM_C], unnamedTeam: roots.companyWorkspaceId });
  });

  it("another admin is offered only teams both of them are on, and no id of any other", async () => {
    await addTeam("ws-bo", "Bo's own", 3000);
    await join(bo.userId, "ws-bo");
    await join(bo.userId, TEAM_B);
    expect(await offered(bo.token)).toEqual({ ownerTeams: [roots.companyWorkspaceId, TEAM_B], unnamedTeam: roots.companyWorkspaceId });
    await leave(bo.userId, roots.companyWorkspaceId);
    expect(await offered(bo.token)).toEqual({ ownerTeams: [TEAM_B], unnamedTeam: null });
  });

  it("a member is offered nothing", async () => {
    const { token, member } = await createMember(env, { name: "Cy" });
    await join(member.userId, TEAM_B);
    const body = await jsonOf(await call("GET", "/integrations", token));
    expect("ownerTeams" in body || "unnamedTeam" in body).toBe(false);
  });
});

describe("changing the team of a connection", () => {
  it("layer from one team to another is a change, and the audit rows record both ids, each under its own team", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await settle();
    const res = await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_C });
    expect(res.status).toBe(200);
    expect(await jsonOf(res)).toMatchObject({ ok: true, mirrorWorkspace: "company", changed: true });
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_C);
    await settle();

    const rows = await adminRows("integration_layer_changed");
    expect(rows.map((r) => r.workspace).sort()).toEqual([TEAM_B, TEAM_C]);
    const rowB = rows.find((r) => r.workspace === TEAM_B)!;
    const rowC = rows.find((r) => r.workspace === TEAM_C)!;
    expect(rowB.payload).toEqual({ provider: "notion", from: "company", to: "company", fromTeam: TEAM_B });
    expect(rowC.payload).toEqual({ provider: "notion", from: "company", to: "company", toTeam: TEAM_C });
  });

  it("an admin on the old team never sees the new team's id in the activity feed", async () => {
    const onB = await createMember(env, { name: "Di", role: "admin", team: { id: TEAM_B, actorId: roots.ownerUserId } });
    await connect({ workspace: "company", team: TEAM_B });
    await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_C });
    await settle();

    const feed = JSON.stringify(await jsonOf(await call("GET", "/team/activity", onB.token)));
    expect(feed).toContain("integration_layer_changed");
    expect(feed).toContain(TEAM_B);
    expect(feed).not.toContain(TEAM_C);
  });

  it("changing only the team, with the layer still company, counts as a change; naming the same team does not", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    expect(await jsonOf(await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_B }))).toMatchObject({ changed: false });
    expect(await jsonOf(await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_C }))).toMatchObject({ changed: true });
  });

  it("layer with company and no team keeps a stored team, and personal clears it", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    expect(await jsonOf(await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company" }))).toMatchObject({ changed: false });
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_B);

    expect(await jsonOf(await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "personal" }))).toMatchObject({ changed: true });
    expect((await stored()).config.mirrorTeamId).toBeUndefined();
  });

  it("layer refuses a team the admin is not on, a team the owner is not on, and a team with personal", async () => {
    await connect({ workspace: "company" });
    const notOn = await call("POST", "/integrations/notion/layer", bo.token, { workspace: "company", team: TEAM_B });
    expect(notOn.status).toBe(400);
    expect((await jsonOf(notOn)).error).toBe(FOREIGN_TEAM_MESSAGE);

    const personal = await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "personal", team: TEAM_B });
    expect(personal.status).toBe(400);
    expect((await stored()).config.mirrorTeamId).toBeUndefined();

    // Bo is on the team, the owner is not.
    await leave(roots.ownerUserId, TEAM_B);
    await join(bo.userId, TEAM_B);
    const ownerOff = await call("POST", "/integrations/notion/layer", bo.token, { workspace: "company", team: TEAM_B });
    expect(ownerOff.status).toBe(400);
    expect((await jsonOf(ownerOff)).error).toBe("The connection's owner is not in this locker");
    expect((await stored()).config.mirrorTeamId).toBeUndefined();
  });

  it("naming the stored team is checked even though it would change nothing", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    // With the owner still on it, Bo is refused earlier for the stored team; once the owner has left it, naming it is judged on its own.
    await leave(roots.ownerUserId, TEAM_B);
    const res = await call("POST", "/integrations/notion/layer", bo.token, { workspace: "company", team: TEAM_B });
    expect(res.status).toBe(400);
    expect((await jsonOf(res)).error).toBe(FOREIGN_TEAM_MESSAGE);
  });
});

describe("an admin who is not on the stored team", () => {
  beforeEach(async () => {
    await join(bo.userId, TEAM_C);
    await connect({ workspace: "company", team: TEAM_B });
  });

  it("cannot clear it by choosing personal, replace it by naming another team, or reconnect over it", async () => {
    const toPersonal = await call("POST", "/integrations/notion/layer", bo.token, { workspace: "personal" });
    const toC = await call("POST", "/integrations/notion/layer", bo.token, { workspace: "company", team: TEAM_C });
    const reconnect = await connect({ workspace: "company", team: TEAM_C }, bo.token);
    for (const res of [toPersonal, toC, reconnect]) {
      expect(res.status).toBe(400);
      expect((await jsonOf(res)).error).toBe(MIRROR_STORED_TEAM_MESSAGE);
    }
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_B);
  });

  it("may retarget once the owner has left that team", async () => {
    await leave(roots.ownerUserId, TEAM_B);
    const res = await call("POST", "/integrations/notion/layer", bo.token, { workspace: "company", team: TEAM_C });
    expect(res.status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_C);
  });
});

describe("connect while the provider is being asked", () => {
  it("keeps a team and an item map that landed during the provider call", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    onValidate = async () => {
      const rec = await stored();
      rec.config.mirrorTeamId = TEAM_C;
      rec.itemMap.p9 = { entryId: "e-9", version: "v9" };
      await env.OAUTH_KV.put("integrations:notion", JSON.stringify(rec));
    };
    expect((await connect({ workspace: "company" })).status).toBe(200);
    const rec = await stored();
    expect(rec.config.mirrorTeamId).toBe(TEAM_C);
    expect(rec.itemMap.p9).toEqual({ entryId: "e-9", version: "v9" });
  });

  it("refuses when the connection started disconnecting during the provider call", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    onValidate = async () => {
      const rec = await stored();
      rec.disconnecting = { purged: 0, skipped: 0 };
      await env.OAUTH_KV.put("integrations:notion", JSON.stringify(rec));
    };
    const res = await connect({ workspace: "company" });
    expect(res.status).toBe(409);
    expect((await stored()).disconnecting).toBeDefined();
  });

  it("a reconnect that names no workspace keeps the stored layer and team", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    expect((await call("POST", "/integrations/notion/connect", ADMIN, { token: "tok" })).status).toBe(200);
    const rec = await stored();
    expect(rec.config.mirrorWorkspace).toBe("company");
    expect(rec.config.mirrorTeamId).toBe(TEAM_B);
  });
});

describe("an item deleted at the source after the target changed", () => {
  const sync = () => call("POST", "/integrations/notion/sync", ADMIN, {});
  const liveIds = async () => ((await sqlite.db.prepare(`SELECT id FROM entries WHERE source = 'notion'`).all()).results as any[]).map((r) => r.id);

  it("is deleted from the old team (team to team) and leaves the item map", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await sync();
    expect(await entryWorkspaces()).toEqual([TEAM_B]);
    await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_C });
    stubNotion([]);
    const res = await jsonOf(await sync());
    expect(res.deleted).toBe(1);
    expect(await liveIds()).toEqual([]);
    expect((await stored()).itemMap).toEqual({});
  });

  it("is deleted from personal after the connection moved to company", async () => {
    await connect({ workspace: "personal" });
    await sync();
    await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company" });
    stubNotion([]);
    expect((await jsonOf(await sync())).deleted).toBe(1);
    expect(await liveIds()).toEqual([]);
  });

  it("is deleted wherever the row now sits, so a deletion that could never succeed is not retried forever", async () => {
    await connect({ workspace: "company" });
    await sync();
    await sqlite.db.prepare(`UPDATE entries SET workspace_id = 'ws-elsewhere' WHERE source = 'notion'`).run();
    stubNotion([]);
    expect((await jsonOf(await sync())).deleted).toBe(1);
    expect(await liveIds()).toEqual([]);
    expect((await stored()).itemMap).toEqual({});
  });

  it("works the same for a calendar feed", async () => {
    const start = new Date(Date.now() + 5 * 86_400_000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const event = (uid: string) => ["BEGIN:VEVENT", `UID:${uid}`, `DTSTAMP:${start}`, `DTSTART:${start}`, `DTEND:${start}`, "SUMMARY:Standup", "END:VEVENT"].join("\r\n");
    const feed = (events: string[]) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", ...events, "END:VCALENDAR"].join("\r\n");
    let ics = feed([event("e1@test")]);
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => ics })));
    const cal = (p: string, body: unknown) => call("POST", `/integrations/calendar-google/${p}`, ADMIN, body);
    expect((await cal("connect", { token: "https://cal.example/x.ics", workspace: "company", team: TEAM_B })).status).toBe(200);
    expect((await jsonOf(await cal("sync", {}))).created).toBe(1);
    await cal("layer", { workspace: "company", team: TEAM_C });
    ics = feed([]);
    expect((await jsonOf(await cal("sync", {}))).deleted).toBe(1);
    expect(((await sqlite.db.prepare(`SELECT id FROM entries WHERE source = 'calendar-google'`).all()).results as any[])).toEqual([]);
  });
});

describe("an admin who is not on the team a company connection saves to by default", () => {
  let cy: { token: string; userId: string };
  beforeEach(async () => {
    const created = await createMember(env, { name: "Cy", role: "admin", team: { id: TEAM_B, actorId: roots.ownerUserId } });
    cy = { token: created.token, userId: created.member.userId };
    await connect({ workspace: "company" });
  });

  it("cannot redirect it to personal or to a team they can read", async () => {
    const toPersonal = await call("POST", "/integrations/notion/layer", cy.token, { workspace: "personal" });
    const toB = await call("POST", "/integrations/notion/layer", cy.token, { workspace: "company", team: TEAM_B });
    for (const res of [toPersonal, toB]) {
      expect(res.status).toBe(400);
      expect((await jsonOf(res)).error).toBe(MIRROR_STORED_TEAM_MESSAGE);
    }
    expect((await stored()).config.mirrorTeamId).toBeUndefined();
    expect((await stored()).config.mirrorWorkspace).toBe("company");
  });

  it("may retarget once the owner has left that oldest team", async () => {
    await leave(roots.ownerUserId, roots.companyWorkspaceId);
    const res = await call("POST", "/integrations/notion/layer", cy.token, { workspace: "company", team: TEAM_B });
    expect(res.status).toBe(200);
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_B);
  });
});

describe("a layer change racing another change", () => {
  it("answers 409 and leaves the record alone when the target changed after it was authorized", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await settle();
    const kv = env.OAUTH_KV as any;
    const realGet = kv.get.bind(kv) as (key: string) => Promise<string | null>;
    let reads = 0;
    kv.get = async (key: string) => {
      if (key === "integrations:notion" && ++reads === 2) {
        // After the route authorized its change, before it writes.
        const rec = JSON.parse((await realGet(key)) as string);
        rec.config.mirrorTeamId = TEAM_C;
        await kv.put(key, JSON.stringify(rec));
      }
      return realGet(key);
    };
    const res = await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "personal" });
    kv.get = realGet;
    expect(res.status).toBe(409);
    expect((await stored()).config.mirrorTeamId).toBe(TEAM_C);
    expect((await stored()).config.mirrorWorkspace).toBe("company");
    await settle();
    expect(await adminRows("integration_layer_changed")).toEqual([]);
  });
});

describe("reconnecting with a token for a different account", () => {
  const sync = () => call("POST", "/integrations/notion/sync", ADMIN, {});

  it("is refused when items are already synced, and nothing changes", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await sync();
    const before = JSON.stringify(await stored());
    for (const token of ["tok2", "tok3"]) {
      const res = await connect({ token, workspace: "company" });
      expect(res.status).toBe(409);
      expect((await jsonOf(res)).error).toBe(`This is a different account (${ACCOUNTS[token]}, was Acme). Disconnect first, then connect it. Memories already synced are kept.`);
      expect(JSON.stringify(await stored())).toBe(before);
    }
  });

  it("is accepted for the same account, and for any account while nothing is synced", async () => {
    await connect({ workspace: "company" });
    expect((await connect({ workspace: "company" })).status).toBe(200);
    expect((await connect({ token: "tok2", workspace: "company" })).status).toBe(200);
  });

  it("caps the length of the names it prints", async () => {
    await connect({ workspace: "company" });
    await sync();
    ACCOUNTS.tok4 = "N".repeat(500);
    try {
      const res = await connect({ token: "tok4", workspace: "company" });
      expect((await jsonOf(res)).error.length).toBeLessThan(250);
    } finally {
      delete ACCOUNTS.tok4;
    }
  });

  it("after a disconnect the other account connects, and the old memories are still there", async () => {
    await connect({ workspace: "company" });
    await sync();
    await call("POST", "/integrations/notion/disconnect", ADMIN, {});
    expect((await connect({ token: "tok2", workspace: "company" })).status).toBe(200);
    expect(await entryWorkspaces()).toHaveLength(1);
  });
});

describe("other guards", () => {
  it("a move that names only expectedTeam is compared too", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await seedMirrored(1);
    const res = await call("POST", "/integrations/notion/move", ADMIN, { expectedTeam: TEAM_C });
    expect(res.status).toBe(409);
  });

  it("the owner having left is reported before the target-changed answer", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await seedMirrored(1);
    await leave(roots.ownerUserId, TEAM_B);
    const res = await call("POST", "/integrations/notion/move", ADMIN, { expectedTarget: "company", expectedTeam: TEAM_C });
    expect(res.status).toBe(409);
    expect(await jsonOf(res)).toMatchObject({ error: MIRROR_OWNER_LEFT_MESSAGE, code: "owner_left" });
  });

  it("createEntry refuses once the connection's target differs from the one the sync started with, so the item is retried", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    const startedWith = await stored();
    const store = makeMirrorStore(env, await mirrorWriteContext(env, startedWith), undefined, "notion", startedWith);
    await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_C });
    await expect(store.createEntry("late page", ["notion"], "notion")).rejects.toThrow(/target changed/);
    expect(await entryWorkspaces()).toEqual([]);
  });

  it("a sync that cannot read the owner's teams shows an error on the connection", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    const real = env.DB.prepare.bind(env.DB);
    // Only the owner lookup fails; the caller's own sign-in still works.
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation(((sql: string) => {
      if (/memberships/.test(sql) && /WHERE u\.id = \?/.test(sql)) throw new Error("d1 is on fire");
      return real(sql);
    }) as any);
    try {
      const res = await call("POST", "/integrations/notion/sync", ADMIN, {});
      expect(res.status).toBe(502);
    } finally {
      spy.mockRestore();
    }
    const rec = await stored();
    expect(rec.status).toBe("error");
    expect(rec.lastSyncError).toMatch(/could not be checked/);
    expect(await entryWorkspaces()).toEqual([]);
  });
});

describe("move to a named team", () => {
  it("moves memories synced into one team to another, and a second page naming the old team stops", async () => {
    await connect({ workspace: "company" });
    await seedMirrored(11);
    await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_B });

    const first = await jsonOf(await call("POST", "/integrations/notion/move", ADMIN, { expectedTarget: "company", expectedTeam: TEAM_B }));
    expect(first).toMatchObject({ ok: true, moved: 10, remaining: 1 });
    const { results } = await sqlite.db.prepare(`SELECT workspace_id, COUNT(*) AS n FROM entries WHERE source = 'notion' GROUP BY workspace_id`).all();
    expect(Object.fromEntries((results as any[]).map((r) => [r.workspace_id, r.n]))).toEqual({ [TEAM_B]: 10, [roots.companyWorkspaceId]: 1 });

    // The team changes between pages: this page must not move into the new team.
    await call("POST", "/integrations/notion/layer", ADMIN, { workspace: "company", team: TEAM_C });
    const second = await call("POST", "/integrations/notion/move", ADMIN, { cursor: first.cursor, expectedTarget: "company", expectedTeam: TEAM_B });
    expect(second.status).toBe(409);
    expect((await jsonOf(second)).error).toMatch(/changed since this move was confirmed/);
    expect(await entryWorkspaces()).not.toContain(TEAM_C);
  });

  it("a move with no expectedTeam against a connection that has a team stops", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await seedMirrored(1);
    const res = await call("POST", "/integrations/notion/move", ADMIN, { expectedTarget: "company" });
    expect(res.status).toBe(409);
  });

  it("moves nothing when the owner has left the stored team", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await seedMirrored(2);
    await leave(roots.ownerUserId, TEAM_B);
    const res = await call("POST", "/integrations/notion/move", ADMIN, { expectedTarget: "company", expectedTeam: TEAM_B });
    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error).toBe(MIRROR_OWNER_LEFT_MESSAGE);
    expect(await entryWorkspaces()).toEqual([roots.companyWorkspaceId, roots.companyWorkspaceId]);
  });
});

describe("the locker is closed", () => {
  const turn = (value: string) => sqlite.db.prepare(`UPDATE sign_in_state SET value = ?, updated_by = 'someone' WHERE name = 'TEAM_LOCKERS'`).bind(value).run();

  it("a sync saves nothing and says why, the scheduled one too, and carries on once it is open", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await turn("off");
    const res = await call("POST", "/integrations/notion/sync", ADMIN, {});
    expect(res.status).toBe(409);
    expect((await jsonOf(res)).error).toMatch(/ is closed\..* This connection waits until then\.$/);
    const record = await stored();
    record.updatedAt = 1_700_000_000_000;
    await env.OAUTH_KV.put("integrations:notion", JSON.stringify(record));
    await runScheduledIntegrationSync(env);
    expect(await entryWorkspaces()).toEqual([]);
    expect((await stored()).itemMap).toEqual({});
    expect((await stored()).lastSyncError).toContain("This connection waits until then.");

    await turn("on");
    expect((await call("POST", "/integrations/notion/sync", ADMIN, {})).status).toBe(200);
    expect(new Set(await entryWorkspaces())).toEqual(new Set([TEAM_B]));
  });
});

describe("closing a locker does not lift the guard on where a connection saves", () => {
  const turn = (value: string) => sqlite.db.prepare(`UPDATE sign_in_state SET value = ?, updated_by = ? WHERE name = 'TEAM_LOCKERS'`).bind(value, bo.userId).run();
  const redirect = (token: string, body: object) => call("POST", "/integrations/notion/layer", token, body);

  it("an admin outside it is refused while it is closed and after, on every way to point it elsewhere, and may disconnect", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    const before = await stored();
    for (const value of ["off", "on"]) {
      await turn(value);
      for (const res of [
        await redirect(bo.token, { workspace: "personal" }),
        await redirect(bo.token, { workspace: "company", team: roots.companyWorkspaceId }),
        await call("POST", "/integrations/notion/connect", bo.token, { token: "ntn_other", workspace: "personal" }),
      ]) {
        expect(res.status, value).toBe(400);
        expect((await jsonOf(res)).error).toBe(MIRROR_STORED_TEAM_MESSAGE);
      }
      expect(await stored()).toEqual(before);
    }
    expect(MIRROR_STORED_TEAM_MESSAGE).toContain("You can also disconnect it.");
    await turn("off");
    expect((await call("POST", "/integrations/notion/disconnect", bo.token, {})).status).toBe(200);
  });

  it("the owner, and an admin who is in it, may redirect it while it is closed", async () => {
    await join(bo.userId, TEAM_B);
    for (const token of [ADMIN, bo.token]) {
      await turn("on");
      await connect({ workspace: "company", team: TEAM_B });
      await turn("off");
      expect((await redirect(token, { workspace: "personal" })).status).toBe(200);
      expect((await stored()).config.mirrorWorkspace).toBe("personal");
      await env.OAUTH_KV.delete("integrations:notion");
    }
  });
});

describe("the owner leaves the team", () => {
  it("a manual sync saves nothing, says why, and does not mark anything synced", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await leave(roots.ownerUserId, TEAM_B);

    const res = await call("POST", "/integrations/notion/sync", ADMIN, {});
    expect(res.status).toBe(409);
    expect(await jsonOf(res)).toEqual({ ok: false, error: MIRROR_OWNER_LEFT_MESSAGE, code: "owner_left" });
    expect(await entryWorkspaces()).toEqual([]);
    const rec = await stored();
    expect(rec.itemMap).toEqual({});
    expect(rec.lastSyncError).toBe(MIRROR_OWNER_LEFT_MESSAGE);
    expect(rec.status).toBe("error");
  });

  it("the scheduled sync saves nothing, records the reason, and moves on so it is not retried sooner than the schedule", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    const record = await stored();
    record.updatedAt = 1_700_000_000_000;
    await env.OAUTH_KV.put("integrations:notion", JSON.stringify(record));
    await leave(roots.ownerUserId, TEAM_B);

    await runScheduledIntegrationSync(env);

    expect(await entryWorkspaces()).toEqual([]);
    const rec = await stored();
    expect(rec.itemMap).toEqual({});
    expect(rec.lastSyncError).toBe(MIRROR_OWNER_LEFT_MESSAGE);
    expect(rec.updatedAt).toBeGreaterThan(1_700_000_000_000);
  });

  it("mirrorWriteContext throws MirrorTargetError instead of falling back to an unscoped write", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    await leave(roots.ownerUserId, TEAM_B);
    await expect(mirrorWriteContext(env, await stored())).rejects.toBeInstanceOf(MirrorTargetError);
  });

  it("a database error while a team is stored is not turned into an unscoped or oldest-team write", async () => {
    await connect({ workspace: "company", team: TEAM_B });
    const record = await stored();
    const real = env.DB.prepare.bind(env.DB);
    const spy = vi.spyOn(env.DB, "prepare").mockImplementation(((sql: string) => {
      if (/memberships/.test(sql)) throw new Error("d1 is on fire");
      return real(sql);
    }) as any);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(mirrorWriteContext(env, record)).rejects.toThrow("d1 is on fire");
      // Without a stored team the old fallback is unchanged.
      expect(await mirrorWriteContext(env, { config: { mirrorWorkspace: "company" } })).toEqual(OWNER_WRITE_CONTEXT);
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
  });
});

describe("GET /integrations", () => {
  it("shows the team's id and name to someone on it, and only that a team is set to someone who is not", async () => {
    await connect({ workspace: "company", team: TEAM_B });

    const owner = (await jsonOf(await call("GET", "/integrations", ADMIN))).integrations.find((i: any) => i.provider === "notion");
    expect(owner.mirrorTeam).toEqual({ id: TEAM_B, name: "Platform", onTeam: true });

    const res = await call("GET", "/integrations", bo.token);
    const text = await res.text();
    const other = JSON.parse(text).integrations.find((i: any) => i.provider === "notion");
    expect(other.mirrorTeam).toEqual({ onTeam: false });
    expect(text).not.toContain(TEAM_B);
    expect(text).not.toContain("Platform");
  });

  it("is null when no team is stored", async () => {
    await connect({ workspace: "company" });
    const notion = (await jsonOf(await call("GET", "/integrations", ADMIN))).integrations.find((i: any) => i.provider === "notion");
    expect(notion.mirrorTeam).toBeNull();
  });
});
