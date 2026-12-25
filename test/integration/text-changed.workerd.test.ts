/**
 * When a note's text last changed (entries.text_changed_at and its trigger). On sqlite in the normal run, and on a real local
 * workerd D1 with EVAL_WORKERD=1: what a trigger adds to meta.changes is the platform's to say.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import worker from "../../src/index";
import { rolledUpStatements } from "../../src/compression/digest";
import { DEFAULTS } from "../../src/config";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { textAtSql } from "../../src/memory/entry-columns";
import { setDbReady } from "../../src/runtime/state";
import { openD1, type EvalD1 } from "../eval/d1";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";
import { req } from "../helpers/make-request";
import { cleanTemp } from "../helpers/tmp";

afterAll(cleanTemp);

const DAY = 86_400_000;
const kinds = process.env.EVAL_WORKERD === "1" ? ["sqlite", "workerd"] as const : ["sqlite"] as const;

describe.each(kinds)("when a text last changed, on %s", kind => {
  let d1: EvalD1, env: Env, made: number, waiting: Promise<unknown>[];
  const ctx = { waitUntil: (p: Promise<unknown>) => { waiting.push(p); }, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const call = async (path: string, body: unknown) => {
    const res = await worker.fetch(req("POST", path, { body }), env, ctx);
    const text = await res.text();
    await Promise.all(waiting.splice(0));
    expect(res.status, `${path}: ${text}`).toBe(200);
    return JSON.parse(text);
  };
  const add = (id: string, extra: { updated_at?: number | null; staleness_checked_at?: number | null; tags?: string } = {}) => {
    const row = { id, content: `The first text of ${id}`, tags: "[]", source: "api", created_at: made, updated_at: made, staleness_checked_at: null, vector_ids: "[]", ...extra };
    return env.DB.prepare(`INSERT INTO entries (${Object.keys(row).join(", ")}, workspace_id, actor_id) SELECT ${Object.keys(row).map(() => "?").join(", ")}, workspace_id, actor_id FROM entries ORDER BY rowid LIMIT 1`)
      .bind(...Object.values(row)).run();
  };
  const textAt = async (id: string) => (await env.DB.prepare(`SELECT ${textAtSql()} AS at FROM entries WHERE id = ?`).bind(id).first<{ at: number }>())!.at;
  const isNow = async (id: string) => {
    const at = await textAt(id);
    expect(at).toBeGreaterThan(Date.now() - 60_000);
    expect(at).toBeLessThanOrEqual(Date.now());
  };

  beforeEach(async () => {
    d1 = await openD1(kind);
    waiting = [];
    made = Date.now() - 90 * DAY;
    resetDatabaseInit();
    setDbReady(false);
    env = makeTestEnv(undefined, { DB: d1.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() }) as Env;
    await call("/capture", { content: "The first note, so the owner is there" });
  });
  afterEach(async () => { await d1.close(); });

  it("moves with the text, and not with anything else", async () => {
    await add("a");
    expect(await textAt("a")).toBe(made);
    await env.DB.prepare("UPDATE entries SET tags = '[\"x\"]', updated_at = ? WHERE id = 'a'").bind(Date.now()).run();
    expect(await textAt("a")).toBe(made);
    await env.DB.prepare("UPDATE entries SET recall_count = 5, vector_ids = '[\"v\"]', workspace_id = 'elsewhere', updated_at = ? WHERE id = 'a'").bind(Date.now() + 5).run();
    expect(await textAt("a")).toBe(made);
    await env.DB.prepare("UPDATE entries SET content = content, updated_at = ? WHERE id = 'a'").bind(Date.now() + 9).run();
    expect(await textAt("a")).toBe(made);
    await env.DB.prepare("UPDATE entries SET content = 'Another text', updated_at = ? WHERE id = 'a'").bind(Date.now() + 9 * DAY).run();
    await isNow("a");
  });

  it("reads a note from before the column: its last write, but not a plain \"still true\"", async () => {
    await add("edited", { updated_at: made + 5 * DAY });
    await add("confirmed", { updated_at: made + 5 * DAY, staleness_checked_at: made + 5 * DAY });
    await add("bare", { updated_at: null });
    expect(await textAt("edited")).toBe(made + 5 * DAY);
    expect(await textAt("confirmed")).toBe(made);
    expect(await textAt("bare")).toBe(made);
    // A later write that leaves the text alone keeps what was known.
    for (const id of ["edited", "confirmed", "bare"]) await env.DB.prepare("UPDATE entries SET updated_at = ? WHERE id = ?").bind(Date.now(), id).run();
    expect(await textAt("edited")).toBe(made + 5 * DAY);
    expect(await textAt("confirmed")).toBe(made);
    expect(await textAt("bare")).toBe(made);
  });

  // The sqlite double reports no counts.
  it.runIf(kind === "workerd")("counts: a write that hits is above zero, one that misses is zero", async () => {
    await add("a");
    const hit = await env.DB.prepare("UPDATE entries SET content = 'New', updated_at = ? WHERE id = 'a'").bind(Date.now()).run();
    const miss = await env.DB.prepare("UPDATE entries SET content = 'New', updated_at = ? WHERE id = 'nobody'").bind(Date.now()).run();
    const [, inBatch] = await env.DB.batch([env.DB.prepare("SELECT 1"), env.DB.prepare("UPDATE entries SET content = 'Newer' WHERE id = 'nobody'")]);
    expect(hit.meta.changes).toBeGreaterThan(0);
    expect(miss.meta.changes).toBe(0);
    expect(inBatch.meta.changes).toBe(0);
  });

  it("writes the search index once for one edit", async () => {
    await add("a");
    await env.DB.prepare("UPDATE entries SET content = 'Something about kingfishers', updated_at = ? WHERE id = 'a'").bind(Date.now()).run();
    const { results } = await env.DB.prepare("SELECT id FROM entries_fts WHERE entries_fts MATCH 'kingfishers'").all();
    expect(results).toHaveLength(1);
  });

  it("follows the app's own writes: update, append, tags, forget and restore, undo", async () => {
    for (const id of ["a", "b", "c", "d"]) await add(id);
    await call("/update", { id: "a", content: "A new text of a" });
    await isNow("a");
    await call("/append", { id: "b", addition: "One more line" });
    await isNow("b");
    await call("/update", { id: "c", content: "The first text of c", tags: ["only-the-tags"] });
    expect(await textAt("c")).toBe(made);
    await call("/forget", { id: "c" });
    await call("/restore", { id: "c" });
    expect(await textAt("c")).toBe(made);
    await call("/update", { id: "d", content: "Not what was meant" });
    await env.DB.prepare("UPDATE entries SET text_changed_at = ? WHERE id = 'd'").bind(made + DAY).run();
    await call("/undo", { id: "d" });
    expect((await env.DB.prepare("SELECT content FROM entries WHERE id = 'd'").first<{ content: string }>())!.content).toBe("The first text of d");
    await isNow("d");
  });

  it("an import keeps its own dates, and an update after it is from today", async () => {
    await call("/import", { version: 3, entries: [{ id: "i", content: "Copied from a folder", tags: [], source: "api", created_at: made, updated_at: made + DAY }] });
    expect(await textAt("i")).toBe(made + DAY);
    await call("/update", { id: "i", content: "Copied again with another text" });
    await isNow("i");
    // A note whose tags alone were touched yesterday: the export says when its text changed, and so does the copy.
    await add("t");
    await env.DB.prepare("UPDATE entries SET tags = '[\"x\"]', updated_at = ? WHERE id = 't'").bind(Date.now() - DAY).run();
    const file = await (await worker.fetch(req("GET", "/export"), env, ctx)).json() as { entries: { id: string; text_changed_at: number }[] };
    const t = file.entries.find(e => e.id === "t")!;
    expect(t.text_changed_at).toBe(made);
    const back = await call("/import", { version: 3, entries: [{ ...t, id: "t2" }, { ...t, id: "late", text_changed_at: Date.now() + 9 * DAY }, { ...t, id: "bad", text_changed_at: "today" }] });
    expect(await textAt("t2")).toBe(made);
    await isNow("late");
    expect(JSON.stringify(back)).toContain("invalid_text_changed_at");
  });

  it("the digest's mark on a rolled up note is not a new text", async () => {
    await add("r");
    const { workspace_id } = (await env.DB.prepare("SELECT workspace_id FROM entries WHERE id = 'r'").first<{ workspace_id: string }>())!;
    await env.DB.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id) VALUES ('digest-1', 'The digest', '[\"topic\"]', 'system', ?, '[]', ?)").bind(made, workspace_id).run();
    await env.DB.batch(rolledUpStatements(env, [{ id: "r", content: "The first text of r", rowVersion: made }], { id: "digest-1", content: "The digest", tag: "topic" }, workspace_id, DEFAULTS));
    const row = (await env.DB.prepare("SELECT content, tags FROM entries WHERE id = 'r'").first<{ content: string; tags: string }>())!;
    expect(row.content).toContain("[Digest: digest-1]");
    expect(await textAt("r")).toBe(made);
    await call("/undo", { id: "r" });
    expect((await env.DB.prepare("SELECT content FROM entries WHERE id = 'r'").first<{ content: string }>())!.content).toBe("The first text of r");
    expect(await textAt("r"), "taking the mark off").toBe(made);
  });

  it("another text for a rolled up note is new, and so is the undo that brings the old one back", async () => {
    await add("r");
    const { workspace_id } = (await env.DB.prepare("SELECT workspace_id FROM entries WHERE id = 'r'").first<{ workspace_id: string }>())!;
    await env.DB.prepare("INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id) VALUES ('digest-1', 'The digest', '[\"topic\"]', 'system', ?, '[]', ?)").bind(made, workspace_id).run();
    await env.DB.batch(rolledUpStatements(env, [{ id: "r", content: "The first text of r", rowVersion: made }], { id: "digest-1", content: "The digest", tag: "topic" }, workspace_id, DEFAULTS));
    await call("/update", { id: "r", content: "The plan is another one now" });
    expect((await env.DB.prepare("SELECT tags FROM entries WHERE id = 'r'").first<{ tags: string }>())!.tags).not.toContain("rolled-up");
    await isNow("r");
    await env.DB.prepare("UPDATE entries SET text_changed_at = ? WHERE id = 'r'").bind(made + DAY).run();
    await call("/undo", { id: "r" });
    expect((await env.DB.prepare("SELECT tags FROM entries WHERE id = 'r'").first<{ tags: string }>())!.tags).toContain("rolled-up");
    await isNow("r");
  });

  it("only the digest's own mark, put on with its tag, is not a new text", async () => {
    const texts: Record<string, [string, string]> = {
      plain: ["\n\n[Digest: digest-1]", '["rolled-up"]'],
      typed: ["\n\n[Digest: digest-1]", "[]"],
      more: ["\n\n[Digest: digest-1] and [a word more]", '["rolled-up"]'],
      lines: ["\n\n[Digest: digest-1]\nThe boiler moved.\n[Digest: digest-2]", '["rolled-up"]'],
      prose: ["\n\n[Digest: the boiler moved]", '["rolled-up"]'],
      spaces: ["  [Digest: digest-1]", '["rolled-up"]'],
    };
    for (const [id, [end, tags]] of Object.entries(texts)) {
      await add(id);
      await env.DB.prepare("UPDATE entries SET content = content || ?, tags = ?, updated_at = ? WHERE id = ?").bind(end, tags, Date.now(), id).run();
    }
    expect(await textAt("plain")).toBe(made);
    for (const id of Object.keys(texts).slice(1)) expect(await textAt(id), id).toBeGreaterThan(Date.now() - 60_000);
  });

  it("the trigger of 0.3.3 is replaced by the next start, under the same name", async () => {
    const installed = async () => (await env.DB.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'entries_text%'").all<{ sql: string }>()).results.map(r => r.sql);
    const now = await installed();
    expect(now).toHaveLength(1);
    await env.DB.batch([env.DB.prepare("DROP TRIGGER entries_text_changed"), env.DB.prepare(now[0].replace(/WHEN OLD\.content IS NOT NEW\.content AND [\s\S]*?THEN/, "WHEN NEW.content LIKE '%[Digest: %]' THEN"))]);
    expect(await installed()).not.toEqual(now);
    resetDatabaseInit();
    await initializeDatabase(env);
    expect(await installed()).toEqual(now);
  });

  it("is there before the first write after an update, with two first requests at once", async () => {
    await add("a");
    await add("b");
    await env.DB.prepare("DROP TRIGGER entries_text_changed").run();
    await env.DB.prepare("ALTER TABLE entries DROP COLUMN text_changed_at").run();
    resetDatabaseInit();
    setDbReady(false);
    const [one, two] = await Promise.all(["a", "b"].map(id => worker.fetch(req("POST", "/update", { body: { id, content: `After the update, ${id}` } }), env, ctx)));
    expect([one.status, two.status]).toEqual([200, 200]);
    await Promise.all(waiting.splice(0));
    const { results } = await env.DB.prepare("SELECT id FROM entries WHERE text_changed_at IS NOT NULL ORDER BY id").all<{ id: string }>();
    expect(results.map(r => r.id)).toEqual(["a", "b"]);
  });
});

it("a second pass over the schema is the probe alone", async () => {
  const sqlite = makeSqliteD1();
  const env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() }) as Env;
  resetDatabaseInit();
  await initializeDatabase(env);
  sqlite.issued.length = 0;
  resetDatabaseInit();
  await initializeDatabase(env);
  expect(sqlite.issued).toHaveLength(1);
  sqlite.close();
});
