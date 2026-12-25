/**
 * Credential check: a save that holds a recognizable credential is refused on every write path,
 * before anything is read into a model, embedded, written or logged. Sample keys are built by joining
 * strings, so no scanner flags this file.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { buildMcpServer } from "../../src/mcp/server";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { createMember } from "../../src/lib/team-admin";
import { captureEntry } from "../../src/capture/entry";
import { importExportPayload } from "../../src/entries/import";
import { makeMirrorStore } from "../../src/integrations/mirror";
import { notionProvider, loadIntegration } from "../../src/integrations";
import { resolveConfig, writeOverrides, DEFAULTS, CONFIG_KEY } from "../../src/config";
import { secretMessage } from "../../src/secrets/detect";
import type { Env } from "../../src/env";

const ctx = { waitUntil: (_: Promise<unknown>) => { void 0; } } as ExecutionContext;
const ADMIN = "test-token";
const j = (...parts: string[]) => parts.join("");
const body = (n: number) => "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0Fs".repeat(Math.ceil(n / 32)).slice(0, n);
const KEY = j("gh", "p_", body(36));
/** A slice of the key that appears nowhere else: if it is anywhere, the value leaked. */
const NEEDLE = body(36).slice(6, 30);
const MESSAGE = secretMessage("github_token");
const RESTORE_MESSAGE = secretMessage("github_token", "restore");
const SHARE_MESSAGE = secretMessage("github_token", "share");

let sqlite: SqliteD1;
let env: Env;
let roots: { companyWorkspaceId: string; ownerUserId: string; ownerPersonalWorkspaceId: string };
let logged: string[];

function call(method: string, path: string, body?: unknown): Promise<Response> {
  return worker.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

async function seed(id: string, content: string, workspaceId = roots.ownerPersonalWorkspaceId, tags: string[] = []) {
  const now = Date.now() - 3600_000;
  await sqlite.db
    .prepare(
      `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id)
       VALUES (?, ?, ?, 'test', ?, ?, '[]', ?, ?)`,
    )
    .bind(id, content, JSON.stringify(tags), now, now, workspaceId, roots.ownerUserId)
    .run();
}

const contentOf = async (id: string) =>
  ((await env.DB.prepare(`SELECT content FROM entries WHERE id = ?`).bind(id).first()) as { content: string } | null)?.content;
const count = async (table: string) =>
  ((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()) as { n: number }).n;

/** Every table and text column in the database, looking for a value. Covers history, trash, audit and recall logs alike. */
async function tablesHolding(needle: string): Promise<string[]> {
  const found: string[] = [];
  const { results: tables } = await env.DB.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all<{ name: string }>();
  for (const { name } of tables) {
    let cols: { name: string }[] = [];
    try { cols = (await env.DB.prepare(`SELECT name FROM pragma_table_info('${name}')`).all<{ name: string }>()).results; } catch { continue; }
    for (const { name: col } of cols) {
      try {
        const hit = await env.DB.prepare(`SELECT 1 FROM "${name}" WHERE CAST("${col}" AS TEXT) LIKE ? LIMIT 1`).bind(`%${needle}%`).first();
        if (hit) found.push(`${name}.${col}`);
      } catch { /* a virtual table that cannot be scanned this way holds no copy of its own */ }
    }
  }
  return found;
}

/** The refused value reached no reply, no log line, no table, no model and no index. */
async function expectNothingLeaked(replyText: string) {
  expect(replyText).not.toContain(NEEDLE);
  expect(logged.join("\n")).not.toContain(NEEDLE);
  expect(await tablesHolding(NEEDLE)).toEqual([]);
  expect((env.AI as any).run).not.toHaveBeenCalled();
  expect((env.VECTORIZE as any).upsert).not.toHaveBeenCalled();
  expect((env.VECTORIZE as any).insert).not.toHaveBeenCalled();
}

beforeEach(async () => {
  resetDatabaseInit();
  logged = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(a => (a instanceof Error ? a.message : typeof a === "string" ? a : JSON.stringify(a))).join(" ")); });
  }
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  roots = await ensureTenantBootstrap(env);
  vi.mocked((env.AI as any).run).mockClear();
});

afterEach(() => { sqlite?.close(); vi.restoreAllMocks(); });

async function mcpClient() {
  const identity = await resolveIdentityFromToken(ADMIN, env);
  const server = buildMcpServer(env, ctx, identity ?? undefined);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "secret-test", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, close: () => client.close() };
}
const textOf = (res: any) => (res.content?.[0]?.text as string | undefined) ?? "";

describe("REST: a key is refused with a 422 and nothing is stored", () => {
  it("POST /capture", async () => {
    const res = await call("POST", "/capture", { content: `Deploy notes. Token is ${KEY} for the runner.` });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ ok: false, error: MESSAGE, code: "secret_refused" });
    expect(await count("entries")).toBe(0);
    await expectNothingLeaked(text);
  });

  it("POST /capture with the key in a tag", async () => {
    const res = await call("POST", "/capture", { content: "Plain note", tags: [KEY] });
    expect(res.status).toBe(422);
    expect(await count("entries")).toBe(0);
    await expectNothingLeaked(await res.text());
  });

  it("POST /capture with the key in a hashtag", async () => {
    const res = await call("POST", "/capture", { content: `Plain note #${KEY}` });
    expect(res.status).toBe(422);
    expect(await count("entries")).toBe(0);
    await expectNothingLeaked(await res.text());
  });

  it("POST /capture with an upper-case key as a tag or a hashtag (both are lower-cased on the way in)", async () => {
    const aws = j("AK", "IA", "7Q2XK9PL4MZB3WNT");
    const asTag = await call("POST", "/capture", { content: "Plain note", tags: [aws] });
    expect(asTag.status).toBe(422);
    expect(JSON.parse(await asTag.text())).toEqual({ ok: false, error: secretMessage("aws_access_key"), code: "secret_refused" });
    const asHashtag = await call("POST", "/capture", { content: `Plain note #${aws}` });
    expect(asHashtag.status).toBe(422);
    expect(await count("entries")).toBe(0);
    expect(await tablesHolding("7Q2XK9PL4MZB3WNT")).toEqual([]);
    expect(await tablesHolding("7q2xk9pl4mzb3wnt")).toEqual([]);
  });

  it("POST /capture with the key in the commitment name", async () => {
    const res = await call("POST", "/capture", { content: "I will send the draft", owed_to: KEY });
    expect(res.status).toBe(422);
    expect(await count("entries")).toBe(0);
    await expectNothingLeaked(await res.text());
  });

  it("POST /update", async () => {
    await seed("e1", "A clean note");
    const res = await call("POST", "/update", { id: "e1", content: `now with ${KEY}` });
    expect(res.status).toBe(422);
    expect(await contentOf("e1")).toBe("A clean note");
    expect(await count("entry_versions")).toBe(0);
    await expectNothingLeaked(await res.text());
  });

  it("POST /update with the key in the tags", async () => {
    await seed("e1", "A clean note");
    const res = await call("POST", "/update", { id: "e1", content: "A clean note, edited", tags: [KEY] });
    expect(res.status).toBe(422);
    expect(await contentOf("e1")).toBe("A clean note");
    await expectNothingLeaked(await res.text());
  });

  it("POST /append", async () => {
    await seed("e1", "A clean note");
    const res = await call("POST", "/append", { id: "e1", addition: `more: ${KEY}` });
    expect(res.status).toBe(422);
    expect(await contentOf("e1")).toBe("A clean note");
    expect(await count("entry_versions")).toBe(0);
    await expectNothingLeaked(await res.text());
  });

  it("POST /append is checked as it will be stored: the dated header sits between old and new, so two halves are not a key", async () => {
    const half = j("The token is gh", "p_", body(36).slice(0, 20));
    await seed("e1", half);
    const res = await call("POST", "/append", { id: "e1", addition: body(36).slice(20) });
    expect(res.status).toBe(200);
    expect(await contentOf("e1")).toMatch(/\[Update [^\]]+\]: /);
    expect(await contentOf("e1")).not.toContain(KEY);
  });

  it("POST /decisions/outcome with a key in the note", async () => {
    await seed("d1", "We will move the build to the new runner", roots.ownerPersonalWorkspaceId, ["ledger:decision"]);
    const res = await call("POST", "/decisions/outcome", { id: "d1", result: "right", note: `it worked, token ${KEY}` });
    expect(res.status).toBe(422);
    expect(await contentOf("d1")).toBe("We will move the build to the new runner");
    // Without the key the same note is saved, so the 422 above is the check and nothing else.
    const ok = await call("POST", "/decisions/outcome", { id: "d1", result: "right", note: "it worked" });
    expect(ok.status).toBe(200);
    expect(await contentOf("d1")).toContain("it worked");
    expect(logged.join("\n")).not.toContain(NEEDLE);
    expect(await tablesHolding(NEEDLE)).toEqual([]);
  });

  it("POST /projects with a key in the name or the description", async () => {
    const res = await call("POST", "/projects", { name: `Build ${KEY}` });
    expect(res.status).toBe(422);
    const res2 = await call("POST", "/projects", { name: "Build", description: `uses ${KEY}` });
    expect(res2.status).toBe(422);
    expect(await count("projects")).toBe(0);
    expect(await tablesHolding(NEEDLE)).toEqual([]);
  });
});

describe("an old memory that already holds a key", () => {
  const old = `Runner token ${KEY} (old).`;

  it("can be replaced by clean text", async () => {
    await seed("e1", old);
    const res = await call("POST", "/update", { id: "e1", content: "Runner token rotated; see the vault." });
    expect(res.status).toBe(200);
    expect(await contentOf("e1")).toBe("Runner token rotated; see the vault.");
  });

  it("takes a clean append when the key is the very last thing in the memory", async () => {
    await seed("e1", `Runner token ${KEY}`);
    const res = await call("POST", "/append", { id: "e1", addition: "Rotated on Friday." });
    expect(res.status).toBe(200);
    expect(await contentOf("e1")).toContain("Rotated on Friday.");
  });

  it("takes a clean append, though the key sits inside the re-read tail", async () => {
    await seed("e1", old);
    const res = await call("POST", "/append", { id: "e1", addition: "Rotated on Friday." });
    expect(res.status).toBe(200);
    expect(await contentOf("e1")).toContain("Rotated on Friday.");
  });

  it("still refuses an append that holds its own key", async () => {
    await seed("e1", old);
    const res = await call("POST", "/append", { id: "e1", addition: j("and also gh", "s_", body(36)) });
    expect(res.status).toBe(422);
  });

  it("is refused when an undo would bring the key back", async () => {
    await seed("e1", old);
    expect((await call("POST", "/update", { id: "e1", content: "Rotated; nothing secret here." })).status).toBe(200);
    const res = await call("POST", "/undo", { id: "e1" });
    expect(res.status).toBe(422);
    expect(JSON.parse(await res.text())).toEqual({ ok: false, error: RESTORE_MESSAGE, code: "secret_refused" });
    expect(await contentOf("e1")).toBe("Rotated; nothing secret here.");
  });

  it("is allowed when the live memory already holds the key (an undo brings nothing new back)", async () => {
    await seed("e1", old);
    expect((await call("POST", "/append", { id: "e1", addition: "Looked at it again." })).status).toBe(200);
    const res = await call("POST", "/undo", { id: "e1" });
    expect(res.status).toBe(200);
    expect(await contentOf("e1")).toBe(old);
  });

  it("is refused when a restore from the trash would show the key to a team", async () => {
    await seed("e1", old, roots.companyWorkspaceId);
    expect((await call("POST", "/forget", { id: "e1" })).status).toBe(200);
    expect(await count("entries_trash")).toBe(1);
    const res = await call("POST", "/restore", { id: "e1" });
    expect(res.status).toBe(422);
    expect(JSON.parse(await res.text())).toEqual({ ok: false, error: RESTORE_MESSAGE, code: "secret_refused" });
    expect(await count("entries")).toBe(0);
    expect(await count("entries_trash")).toBe(1);
  });

  it("can be restored from the trash to a personal workspace: a false positive is not stuck there, and nobody gains access", async () => {
    await seed("e1", old);
    expect((await call("POST", "/forget", { id: "e1" })).status).toBe(200);
    expect((await call("POST", "/restore", { id: "e1" })).status).toBe(200);
    expect(await contentOf("e1")).toBe(old);
  });

  it("is refused when sharing it into a team, and can still be taken back to personal", async () => {
    await seed("e1", old);
    const shared = await call("POST", "/share", { id: "e1", workspace: "company" });
    expect(shared.status).toBe(422);
    expect(JSON.parse(await shared.text())).toEqual({ ok: false, error: SHARE_MESSAGE, code: "secret_refused" });
    const row = (await env.DB.prepare(`SELECT workspace_id FROM entries WHERE id = 'e1'`).first()) as { workspace_id: string };
    expect(row.workspace_id).toBe(roots.ownerPersonalWorkspaceId);

    await seed("e2", old, roots.companyWorkspaceId);
    const back = await call("POST", "/share", { id: "e2", workspace: "personal" });
    expect(back.status).toBe(200);
    const moved = (await env.DB.prepare(`SELECT workspace_id FROM entries WHERE id = 'e2'`).first()) as { workspace_id: string };
    expect(moved.workspace_id).toBe(roots.ownerPersonalWorkspaceId);
  });

  it("is deleted without a check", async () => {
    await seed("e1", old);
    expect((await call("POST", "/forget", { id: "e1" })).status).toBe(200);
  });
});

describe("MCP: the thrown message is returned as readable text marked isError", () => {
  it("remember, update and append", async () => {
    await seed("e1", "A clean note");
    const { client, close } = await mcpClient();
    try {
      const remember: any = await client.callTool({ name: "remember", arguments: { content: `token ${KEY}` } });
      expect(remember.isError).toBe(true);
      expect(textOf(remember)).toBe(MESSAGE);

      const update: any = await client.callTool({ name: "update", arguments: { id: "e1", content: `token ${KEY}` } });
      expect(update.isError).toBe(true);
      expect(textOf(update)).toBe(MESSAGE);

      const append: any = await client.callTool({ name: "append", arguments: { id: "e1", addition: `token ${KEY}` } });
      expect(append.isError).toBe(true);
      expect(textOf(append)).toBe(MESSAGE);

      expect(await count("entries")).toBe(1);
      expect(await contentOf("e1")).toBe("A clean note");
      await expectNothingLeaked(`${textOf(remember)}${textOf(update)}${textOf(append)}`);
    } finally {
      await close();
    }
  });

  it("share into a team", async () => {
    await seed("e1", `token ${KEY}`);
    const { client, close } = await mcpClient();
    try {
      const res: any = await client.callTool({ name: "share", arguments: { id: "e1", workspace: "company" } });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toBe(SHARE_MESSAGE);
    } finally {
      await close();
    }
  });
});

describe("import", () => {
  const row = (id: string, content: string) => ({ id, content, created_at: Date.now() - 1000 });

  it("skips the bad row with a reason and imports the rest", async () => {
    const res = await call("POST", "/import", { version: 3, entries: [row("a", "first note"), row("b", `has ${KEY}`), row("c", "third note")] });
    const summary: any = await res.json();
    expect(res.status).toBe(200);
    expect(summary.imported).toBe(2);
    expect(summary.skipped).toBe(1);
    expect(summary.results).toContainEqual({ id: "b", status: "skipped", reason: "credential" });
    expect(await contentOf("b")).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain(NEEDLE);
    expect(await tablesHolding(NEEDLE)).toEqual([]);
  });

  it("skips a row whose tag holds a key, and a project whose name does", async () => {
    const summary = await importExportPayload(env, {
      entries: [{ ...row("a", "note"), tags: [KEY] }],
      projects: [{ id: "p1", name: `Build ${KEY}` }, { id: "p2", name: "Fine" }],
    }, { writeCtx: { workspaceId: roots.ownerPersonalWorkspaceId, actorId: roots.ownerUserId } });
    expect(summary.imported).toBe(0);
    expect(summary.projects_imported).toBe(1);
    expect(summary.projects_skipped_credential).toBe(1);
    expect(summary.results).toContainEqual({ id: "a", status: "skipped", reason: "credential" });
    expect(summary.results).toContainEqual({ project_id: "p1", status: "skipped", reason: "credential" });
    expect(await tablesHolding(NEEDLE)).toEqual([]);
  });
});

describe("integration sync", () => {
  const json = (b: unknown) => ({ ok: true, status: 200, json: async () => b });
  let versions: Record<string, string>;
  let texts: Record<string, string>;
  let blockFetches: Record<string, number>;

  const page = (id: string) => ({
    object: "page", id, last_edited_time: versions[id], url: `https://notion.so/${id}`, archived: false,
    properties: { title: { type: "title", title: [{ plain_text: `Page ${id}` }] } },
  });

  beforeEach(async () => {
    versions = { "page-a": "2026-01-01T00:00:00Z", "page-b": "2026-01-01T00:00:00Z" };
    texts = { "page-a": "clean body of a", "page-b": `deploy with ${KEY}` };
    blockFetches = {};
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/search")) return json({ has_more: false, results: [page("page-a"), page("page-b")] });
      const id = ["page-a", "page-b"].find(p => url.includes(p))!;
      blockFetches[id] = (blockFetches[id] ?? 0) + 1;
      return json({ has_more: false, results: [{ type: "paragraph", paragraph: { rich_text: [{ plain_text: texts[id] }] } }] });
    }));
    await env.OAUTH_KV.put("integrations:notion", JSON.stringify({
      provider: "notion", authKind: "token", credentials: { token: "t" }, config: { mirrorWorkspace: "personal" },
      status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 1, updatedAt: 1,
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  const sync = () => {
    const store = makeMirrorStore(env, { workspaceId: roots.ownerPersonalWorkspaceId, actorId: roots.ownerUserId }, undefined, "notion");
    return notionProvider.sync(env as any, store);
  };

  it("finishes, skips the bad item, does not retry it, and picks it up again when it changes", async () => {
    const first: any = await sync();
    expect(first).toMatchObject({ ok: true, created: 1, skipped: 1, failed: 0 });
    expect(await count("entries")).toBe(1);
    expect((await loadIntegration(env as any, "notion"))!.lastSkipped).toBe(1);
    expect(await tablesHolding(NEEDLE)).toEqual([]);

    // The next hourly run: nothing changed upstream, so the skipped page is not fetched or tried again.
    const second: any = await sync();
    expect(second).toMatchObject({ ok: true, created: 0, failed: 0, remaining: 0 });
    expect(second.skipped).toBeUndefined();
    expect(blockFetches["page-b"]).toBe(1);

    // The page is edited and now clean: it is mirrored.
    versions["page-b"] = "2026-01-02T00:00:00Z";
    texts["page-b"] = "clean body of b";
    const third: any = await sync();
    expect(third).toMatchObject({ ok: true, created: 1 });
    expect(await count("entries")).toBe(2);
    expect((await loadIntegration(env as any, "notion"))!.lastSkipped).toBe(0);

    // Edited again with a key: the mirror keeps its last clean text, and the version is not retried.
    versions["page-b"] = "2026-01-03T00:00:00Z";
    texts["page-b"] = `deploy with ${KEY}`;
    const fourth: any = await sync();
    expect(fourth).toMatchObject({ ok: true, updated: 0, skipped: 1 });
    const fifth: any = await sync();
    expect(fifth).toMatchObject({ ok: true, updated: 0, remaining: 0 });
    expect(blockFetches["page-b"]).toBe(3);
    expect(await tablesHolding(NEEDLE)).toEqual([]);
    const record = await loadIntegration(env as any, "notion");
    expect(record!.itemMap["page-b"].version).toBe("2026-01-03T00:00:00Z");
    // A mirrored page that gained a key keeps its entry, is marked, and is counted on the card.
    expect(record!.itemMap["page-b"].skipped).toBe(true);
    expect(record!.itemMap["page-b"].entryId).not.toBe("");
    expect(record!.lastSkipped).toBe(1);

    // Edited once more, clean: it syncs again, the mark clears and the count drops.
    versions["page-b"] = "2026-01-04T00:00:00Z";
    texts["page-b"] = "clean body of b, again";
    expect(await sync()).toMatchObject({ ok: true, updated: 1 });
    const after = await loadIntegration(env as any, "notion");
    expect(after!.itemMap["page-b"].skipped).toBeUndefined();
    expect(after!.lastSkipped).toBe(0);
  });

  it("the store skips a create and an update that hold a key", async () => {
    const store = makeMirrorStore(env, { workspaceId: roots.ownerPersonalWorkspaceId, actorId: roots.ownerUserId }, undefined, "notion");
    expect(await store.createEntry(`mail with ${KEY}`, ["email"], "notion")).toBe("");
    expect(await count("entries")).toBe(0);
    const id = await store.createEntry("clean mail", ["email"], "notion");
    expect(id).not.toBe("");
    expect(await store.updateEntry(id, `mail with ${KEY}`)).toBe("skipped");
    expect(await contentOf(id)).toBe("clean mail");
    expect(await tablesHolding(NEEDLE)).toEqual([]);
  });
});

describe("PATCH /config", () => {
  it("an admin turns the check off and on, a member cannot, and a bad value is refused", async () => {
    const off = await call("PATCH", "/config", { SECRET_CHECK: "off" });
    expect(off.status).toBe(200);
    expect(((await off.json()) as any).config.SECRET_CHECK).toBe("off");
    expect((await call("POST", "/capture", { content: `token ${KEY}` })).status).toBe(200);

    const bad = await call("PATCH", "/config", { SECRET_CHECK: "maybe" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error).toBe("SECRET_CHECK must be one of on, off");

    const reset = await call("DELETE", "/config/SECRET_CHECK");
    expect(reset.status).toBe(200);
    expect(((await reset.json()) as any).config.SECRET_CHECK).toBe("on");
    expect((await call("POST", "/capture", { content: `token again ${KEY}` })).status).toBe(422);

    const dana = await createMember(env, { name: "Dana" });
    const asMember = await worker.fetch(new Request("http://localhost/config", {
      method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${dana.token}` }, body: JSON.stringify({ SECRET_CHECK: "off" }),
    }), env, ctx);
    expect(asMember.status).toBe(403);
    expect((await resolveConfig(env)).SECRET_CHECK).toBe("on");
  });
});

describe("what is not checked, and the setting", () => {
  it("text written by a system job (digest, insight) is not checked", async () => {
    const result = await captureEntry(`[Synthesized from 3 entries] ${KEY}`, ["synthesized"], "system", env, ctx, undefined,
      { workspaceId: roots.ownerPersonalWorkspaceId, actorId: "" }, undefined, { systemWrite: "digest", channel: "system:digest" });
    expect(result.status).toBe("stored");
  });

  it("SECRET_CHECK is on by default", async () => {
    expect(DEFAULTS.SECRET_CHECK).toBe("on");
    expect((await resolveConfig(env)).SECRET_CHECK).toBe("on");
  });

  it("SECRET_CHECK off saves the text", async () => {
    await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ SECRET_CHECK: "off" }));
    const res = await call("POST", "/capture", { content: `token ${KEY}` });
    expect(res.status).toBe(200);
    expect(await count("entries")).toBe(1);
    // Control for every "holds no copy" check above: the scan does find a value that was saved.
    expect(await tablesHolding(NEEDLE)).toContain("entries.content");
  });

  it("SECRET_CHECK takes on or off only, and an unknown stored value reads as on", async () => {
    expect(await writeOverrides(env, { SECRET_CHECK: "maybe" } as any)).toMatchObject({ ok: false });
    expect(await writeOverrides(env, { SECRET_CHECK: "off" } as any)).toEqual({ ok: true });
    expect((await resolveConfig(env)).SECRET_CHECK).toBe("off");
    await env.OAUTH_KV.put(CONFIG_KEY, JSON.stringify({ SECRET_CHECK: "maybe" }));
    expect((await resolveConfig(env)).SECRET_CHECK).toBe("on");
    const res = await call("POST", "/capture", { content: `token ${KEY}` });
    expect(res.status).toBe(422);
  });
});
