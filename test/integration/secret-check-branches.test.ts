/**
 * Credential check: one test per branch, each written so that taking its check out makes it fail.
 * Sample keys are built by joining strings.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import worker from "../../src/index";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";
import { makeMemoryKV } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv } from "../helpers/make-env";
import { makeIdentity } from "../helpers/make-identity";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { revertEntry, undoGroup, undoGroupMcpReply } from "../../src/memory/undo";
import { getChanges, UNDO_GROUP_PAGE, type ChangeGroup } from "../../src/brief/changes";
import { resolveIdentityByUserId, type Identity } from "../../src/lib/identity";
import { SecretRefusedError, secretMessage } from "../../src/secrets/detect";
import { DEFAULTS } from "../../src/config";
import { loadIntegration, makeCalendarProvider, makeEmailProvider, integrationStatus } from "../../src/integrations";
import type { IntegrationRecord, MirrorStore } from "../../src/integrations";
import type { Env } from "../../src/env";

const j = (...parts: string[]) => parts.join("");
const body = (n: number) => "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0Fs".repeat(Math.ceil(n / 32)).slice(0, n);
const KEY = j("gh", "p_", body(36));
const NEEDLE = body(36).slice(6, 30);
const ctx = { waitUntil: (_: Promise<unknown>) => { void 0; } } as ExecutionContext;

const send = (t: TrashEnv, method: string, path: string, b?: unknown, token?: string) =>
  worker.fetch(req(method, path, { ...(b === undefined ? {} : { body: b }), ...(token ? { token } : {}) }), t.env, ctx);

describe("project edits, member and team names", () => {
  let t: TrashEnv;
  afterEach(() => t?.close());

  it("PATCH /projects/:slug refuses a key in the name, the description or an alias", async () => {
    t = await makeTrashEnv();
    expect((await send(t, "POST", "/projects", { name: "Build" })).status).toBe(201);
    for (const patch of [{ name: `Build ${KEY}` }, { description: `uses ${KEY}` }, { aliases: [KEY] }]) {
      const res = await send(t, "PATCH", "/projects/build", patch);
      expect(res.status, JSON.stringify(Object.keys(patch))).toBe(422);
    }
    const row = await t.one<{ name: string; description: string; aliases: string }>(`SELECT name, description, aliases FROM projects WHERE id = 'build'`);
    expect(row).toMatchObject({ name: "Build", description: "", aliases: "[]" });
    expect((await send(t, "PATCH", "/projects/build", { description: "uses the vault" })).status).toBe(200);
  });

  it("team names, member names and emails are refused too", async () => {
    t = await makeTrashEnv();
    expect((await send(t, "POST", "/team/workspaces", { name: KEY })).status).toBe(422);
    expect((await send(t, "POST", "/team/members", { name: `Dana ${KEY}`, email: "dana@x.test" })).status).toBe(422);
    expect((await send(t, "POST", "/team/profile", { name: KEY })).status).toBe(422);
    const made = await send(t, "POST", "/team/workspaces", { name: "Platform" });
    expect(made.status).toBe(201);
    const id = ((await made.json()) as any).id as string;
    expect((await send(t, "POST", "/team/workspaces/rename", { id, name: KEY })).status).toBe(422);
    expect(await t.one(`SELECT 1 AS x FROM workspaces WHERE name LIKE ?`, `%${NEEDLE}%`)).toBeNull();
  });

  it("an import row whose id holds a key is skipped", async () => {
    t = await makeTrashEnv();
    const res = await send(t, "POST", "/import", { version: 3, entries: [{ id: KEY, content: "clean text", created_at: 1000 }, { id: "ok", content: "clean text two", created_at: 1001 }] });
    const summary = (await res.json()) as any;
    expect(summary).toMatchObject({ imported: 1, skipped: 1, skipped_credential: 1 });
    expect(JSON.stringify(summary)).not.toContain(NEEDLE);
  });
});

describe("undo", () => {
  let t: TrashEnv;
  let owner: Identity;
  afterEach(() => t?.close());
  const change = () => ({ actorId: t.roots.ownerUserId, channel: "rest" as const });

  it("an undo that would restore a tag holding a key is refused", async () => {
    t = await makeTrashEnv();
    owner = (await resolveIdentityByUserId(t.env, t.roots.ownerUserId))!;
    // A memory whose old tag is a key (written before the check existed), edited since: its history holds that tag.
    t.seed("e1", { content: "after", tags: "[]" });
    t.version("e1", 1, { content: "before", tags: JSON.stringify([KEY]) });
    await expect(revertEntry(t.env, owner, "e1", change(), DEFAULTS, undefined, t.roots.ownerPersonalWorkspaceId))
      .rejects.toMatchObject({ name: "SecretRefusedError", message: secretMessage("github_token", "restore") });
    expect((await t.one<{ tags: string }>(`SELECT tags FROM entries WHERE id = 'e1'`))!.tags).toBe("[]");
  });

  it("an undo may bring back the kind of key the memory already holds, not a different kind", async () => {
    t = await makeTrashEnv();
    owner = (await resolveIdentityByUserId(t.env, t.roots.ownerUserId))!;
    const aws = j("AK", "IA", "7Q2XK9PL4MZB3WNT");
    t.seed("same", { content: `after ${KEY}` });
    t.version("same", 1, { content: `before ${j("gh", "s_", body(36))}` });
    expect((await revertEntry(t.env, owner, "same", change(), DEFAULTS, undefined, t.roots.ownerPersonalWorkspaceId)).status).toBe("reverted");

    t.seed("other", { content: `after ${KEY}` });
    t.version("other", 1, { content: `before ${aws}` });
    await expect(revertEntry(t.env, owner, "other", change(), DEFAULTS, undefined, t.roots.ownerPersonalWorkspaceId))
      .rejects.toMatchObject({ kind: "aws_access_key" });
  });

  it("an undo that would re-create merged-in text holding a key is refused, a clean one is re-created", async () => {
    t = await makeTrashEnv();
    owner = (await resolveIdentityByUserId(t.env, t.roots.ownerUserId))!;
    const merge = (incoming: string) => JSON.stringify({ incoming, incomingTags: [], incomingSource: "api" });
    t.seed("hub", { content: "hub merged" });
    t.version("hub", 1, { content: "hub", reason: "merge", meta: merge(`fact ${KEY}`) });
    await expect(revertEntry(t.env, owner, "hub", change(), DEFAULTS, undefined, t.roots.ownerPersonalWorkspaceId))
      .rejects.toBeInstanceOf(SecretRefusedError);
    expect((await t.all(`SELECT id FROM entries`)).map(r => r.id)).toEqual(["hub"]);

    t.seed("hub2", { content: "hub merged" });
    t.version("hub2", 1, { content: "hub", reason: "merge", meta: merge("a clean fact") });
    const ok = await revertEntry(t.env, owner, "hub2", change(), DEFAULTS, undefined, t.roots.ownerPersonalWorkspaceId);
    expect(ok.status).toBe("reverted");
    expect((await t.all(`SELECT id FROM entries`)).length).toBe(3);
  });
});

describe("undo group, version family", () => {
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const identity: Identity = makeIdentity({ userId: "u1", role: "member", personalWorkspaceId: "ws-p", companyWorkspaceIds: [], defaultShare: "" });
  const CFG = { ...DEFAULTS, QUARANTINE_STATUS_BURST: 3, QUARANTINE_WRITE_BURST: 3 };
  let sqlite: SqliteD1;
  let env: Env;

  beforeEach(async () => {
    sqlite = makeSqliteD1();
    env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    resetDatabaseInit();
    await initializeDatabase(env);
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 8, 27, 12, 0, 0));
  });
  afterEach(() => { sqlite.close(); vi.restoreAllMocks(); });

  async function member(id: string, preImageTags: string[], at: number) {
    sqlite.seed({ id, content: `Memory ${id}`, createdAt: at - 10 * HOUR, tags: ["work", "status:canonical"], source: "api" });
    await sqlite.db.prepare(`UPDATE entries SET workspace_id = 'ws-p', actor_id = 'u1' WHERE id = ?`).bind(id).run();
    await sqlite.db.prepare(
      `INSERT INTO entry_versions (entry_id, workspace_id, seq, content, prior_length, prior_length_utf16, tags, state, actor_id, channel, reason, meta, valid_from, created_at)
       VALUES (?, 'ws-p', 1, ?, NULL, NULL, ?, '{}', 'u1', 'mcp', 'status', ?, NULL, ?)`,
    ).bind(id, `Memory ${id}`, JSON.stringify(preImageTags), JSON.stringify({ client: "Cursor", event_id: `ev-${id}` }), at).run();
    await sqlite.db.prepare(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, 'u1', 'status_changed', ?, ?)`)
      .bind(`ev-${id}`, id, JSON.stringify({ channel: "mcp", status: "canonical", client: "Cursor" }), at).run();
  }

  it("members whose undo would restore a key are reported, spend no page, name themselves in the reply, and the group finishes", async () => {
    const now = Date.now();
    const refused = Array.from({ length: UNDO_GROUP_PAGE + 2 }, (_, i) => `k${i}`);
    let at = now - 2 * HOUR;
    for (const id of refused) { await member(id, ["work", KEY], at); at += MIN; }
    await member("clean", ["work"], at);

    const group = (await getChanges(env, identity, undefined, CFG)).items.find((i): i is ChangeGroup => i.kind === "group")!;

    let last: Awaited<ReturnType<typeof undoGroup>> = null;
    const seen: string[] = [];
    for (let call = 0; call < 6 && !last?.done; call++) {
      last = await undoGroup(env, identity, group.group, { actorId: "u1", channel: "mcp" }, CFG);
      seen.push(...last!.results.map(r => `${r.id}:${r.result}`));
    }
    expect(last?.done).toBe(true);
    expect(seen).toContain("clean:reverted");
    for (const id of refused) expect(seen).toContain(`${id}:credential`);

    const reply = undoGroupMcpReply(last!);
    expect(reply).not.toMatch(/^Undid all/);
    expect(reply).toContain("could not be undone");
    for (const id of refused) expect(reply).toContain(id);
    expect(reply).not.toContain(NEEDLE);
  });
});

describe("integration move into a team", () => {
  let t: TrashEnv;
  afterEach(() => t?.close());

  it("counts a memory that holds a key as refused, skips an item with no entry, and moves the rest", async () => {
    t = await makeTrashEnv();
    t.seed("a", { content: "clean page", source: "notion" });
    t.seed("b", { content: `page with ${KEY}`, source: "notion" });
    await t.env.OAUTH_KV.put("integrations:notion", JSON.stringify({
      provider: "notion", authKind: "token", credentials: { token: "t" }, config: { mirrorWorkspace: "company" },
      status: "connected", workspaceName: "ws", lastSyncedAt: 1, lastSyncError: null, createdAt: 0, updatedAt: 0,
      itemMap: { p1: { entryId: "a", version: "v1" }, p2: { entryId: "b", version: "v1" }, p3: { entryId: "", version: "v1" } },
    }));
    const res = await send(t, "POST", "/integrations/notion/move", {});
    const data = (await res.json()) as any;
    expect(res.status).toBe(200);
    expect(data).toMatchObject({ moved: 1, refused: 1, missing: 0 });
    expect(data.errored ?? 0).toBe(0);
    expect((await t.one<{ workspace_id: string }>(`SELECT workspace_id FROM entries WHERE id = 'b'`))!.workspace_id).toBe(t.roots.ownerPersonalWorkspaceId);
  });
});

describe("sync providers record a skipped item and do not try it again", () => {
  const stubStore = (create: string, update: "updated" | "skipped") => ({
    createEntry: vi.fn(async () => create),
    updateEntry: vi.fn(async () => update),
    deleteEntry: vi.fn(async () => undefined), liveEntries: async () => new Set<string>(),
  }) satisfies MirrorStore;

  const record = (provider: string, over: Partial<IntegrationRecord> = {}): IntegrationRecord => ({
    provider, authKind: "token", config: {}, status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 1, updatedAt: 1,
    credentials: { token: provider.startsWith("email") ? JSON.stringify({ email: "me@example.com", appPassword: "pw" }) : "https://cal.example/x.ics" },
    ...over,
  });

  describe("calendar", () => {
    const svc = { id: "calendar-test", name: "Test", connectLabel: "", connectPlaceholder: "", connectHint: "" };
    const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    let modified = "";
    const ics = () => {
      const start = Date.now() + 86_400_000;
      return ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:evt-1", `DTSTAMP:${stamp(Date.now())}`, `LAST-MODIFIED:${modified}`,
        `DTSTART:${stamp(start)}`, `DTEND:${stamp(start + 3_600_000)}`, "SUMMARY:Deploy", `DESCRIPTION:token ${KEY}`, "END:VEVENT", "END:VCALENDAR"].join("\r\n");
    };
    beforeEach(() => {
      modified = stamp(Date.now() - 3_600_000);
      vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, text: async () => ics() })));
    });
    afterEach(() => vi.unstubAllGlobals());

    it("a new event with a key is recorded with no entry, then left alone until it changes", async () => {
      const kv = makeMemoryKV();
      await kv.put("integrations:calendar-test", JSON.stringify(record("calendar-test")));
      const provider = makeCalendarProvider(svc);
      const store = stubStore("", "skipped");

      const first: any = await provider.sync({ OAUTH_KV: kv }, store);
      expect(first).toMatchObject({ ok: true, created: 0, failed: 0, skipped: 1 });
      const rec = (await loadIntegration({ OAUTH_KV: kv }, "calendar-test"))!;
      expect(Object.values(rec.itemMap)).toEqual([{ entryId: "", version: expect.any(String) }]);
      expect(rec.lastSkipped).toBe(1);
      expect(integrationStatus(provider, rec)).toMatchObject({ itemCount: 0, skippedCount: 1 });

      const second: any = await provider.sync({ OAUTH_KV: kv }, store);
      expect(second.skipped).toBeUndefined();
      expect(store.createEntry).toHaveBeenCalledTimes(1);

      // Edited upstream: it is tried again (as an update of the entry-less item), and still skipped while the key is there.
      modified = stamp(Date.now());
      const third: any = await provider.sync({ OAUTH_KV: kv }, store);
      expect(third).toMatchObject({ skipped: 1 });
      expect(store.updateEntry).toHaveBeenCalledTimes(1);
    });

    it("an update that would add a key is recorded as seen and keeps the mirror", async () => {
      const kv = makeMemoryKV();
      await kv.put("integrations:calendar-test", JSON.stringify(record("calendar-test")));
      const provider = makeCalendarProvider(svc);
      const store = stubStore("entry-1", "skipped");
      const first: any = await provider.sync({ OAUTH_KV: kv }, store); // created: entry-1
      expect(first).toMatchObject({ created: 1 });
      modified = stamp(Date.now());
      const second: any = await provider.sync({ OAUTH_KV: kv }, store);
      expect(second).toMatchObject({ updated: 0, skipped: 1 });
      const rec = (await loadIntegration({ OAUTH_KV: kv }, "calendar-test"))!;
      expect(Object.values(rec.itemMap)[0].entryId).toBe("entry-1");
      await provider.sync({ OAUTH_KV: kv }, store);
      expect(store.updateEntry).toHaveBeenCalledTimes(1);
    });
  });
});
