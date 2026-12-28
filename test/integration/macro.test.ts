import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { flattenMacroTags } from "../../src/integrations/macro";
import { makeMemoryKV, makeTestDb, makeTestEnv } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import type { D1Mock } from "../helpers/d1-mock";

const ctx = { waitUntil: (_: Promise<any>) => {} } as any;
const KEY = "mak_valid";

interface Doc { documentId: string; documentName: string; updatedAt: string; subType?: object | null; text: string | null }
const doc = (id: string, day: number, text: string | null = `text of ${id}`, subType: object | null = null): Doc =>
  ({ documentId: id, documentName: `Doc ${id}`, updatedAt: `2026-01-${String(day).padStart(2, "0")}T00:00:00Z`, subType, text });

/** Macro as its published API describes it: newest edit first, a page by offset, and the total. */
function macro() {
  const state = { docs: [] as Doc[], user: "macro|a@example.com", list: null as null | ((offset: number) => Response | null), calls: [] as { url: string; init: RequestInit }[] };
  vi.stubGlobal("fetch", vi.fn(async (input: any, init: any) => {
    const url = new URL(String(input));
    state.calls.push({ url: url.href, init });
    if (url.host !== "gateway.macro.com") throw new Error(`Unexpected request to ${url.host}`);
    if (init?.headers?.["x-macro-user-api-key"] !== KEY) return Response.json({ message: "unauthorized" }, { status: 401 });
    if (url.pathname === "/auth/user/me") return Response.json({ user_id: state.user, permissions: [] });
    if (url.pathname === "/dss/documents") {
      const offset = Number(url.searchParams.get("offset")), limit = Number(url.searchParams.get("limit"));
      const own = state.list?.(offset);
      if (own) return own;
      const sorted = [...state.docs].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      return Response.json({ error: false, data: { documents: sorted.slice(offset, offset + limit), total: sorted.length, next_offset: offset + limit < sorted.length ? offset + limit : null } });
    }
    const id = url.pathname.match(/^\/dss\/documents\/([^/]+)\/text-content$/)?.[1];
    const found = state.docs.find((d) => d.documentId === id);
    return found ? Response.json({ text: found.text }) : new Response("", { status: 404 });
  }));
  return state;
}

describe("Macro", () => {
  let env: Env, db: D1Mock, api: ReturnType<typeof macro>;
  const call = async (path: string, body: object = {}) => {
    const res = await worker.fetch(req("POST", `/integrations/macro/${path}`, { body }), env, ctx);
    return { status: res.status, body: await res.json() as any };
  };
  const connect = () => call("connect", { token: KEY });
  const sync = async () => (await call("sync")).body;

  beforeEach(() => {
    db = makeTestDb();
    env = makeTestEnv(db, { OAUTH_KV: makeMemoryKV() });
    api = macro();
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("connects with a key, and says whose it is", async () => {
    expect(await connect()).toMatchObject({ status: 200, body: { ok: true, workspaceName: "a@example.com" } });
  });

  it("refuses a wrong key and says what to do, and does not call another failure a wrong key", async () => {
    const wrong = await call("connect", { token: "mak_wrong" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error).toContain("does not accept this key");
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 403 }));
    expect((await connect()).body.error).toBe("Macro API error (403)");
  });

  it("copies documents and leaves tasks and other kinds out", async () => {
    api.docs = [doc("a", 1), doc("t", 2, "do it", { type: "task", is_completed: false }), doc("s", 3, "how", { type: "skill" })];
    await connect();
    expect(await sync()).toMatchObject({ ok: true, created: 1, deleted: 0, remaining: 0, total: 1 });
    expect(db.entries).toHaveLength(1);
    expect(db.entries[0]).toMatchObject({ source: "macro", content: "# Doc a\nhttps://macro.com/app/md/a\n\ntext of a" });
    expect(JSON.parse(db.entries[0].tags)).toEqual(["macro"]);
  });

  it("updates an edited document in place, and removes the copy of a deleted one", async () => {
    api.docs = [doc("a", 1), doc("b", 2)];
    await connect();
    await sync();
    const id = db.entries.find((e: any) => e.content.includes("text of a"))!.id;
    api.docs = [doc("a", 5, "new text")];
    expect(await sync()).toMatchObject({ created: 0, updated: 1, deleted: 1 });
    expect(db.entries).toHaveLength(1);
    expect(db.entries[0].id).toBe(id);
    expect(db.entries[0].content).toContain("new text");
  });

  it("removes the copy of a document that became a task", async () => {
    api.docs = [doc("a", 1), doc("b", 2)];
    await connect();
    await sync();
    api.docs = [doc("a", 1), doc("b", 3, "x", { type: "task" })];
    expect(await sync()).toMatchObject({ deleted: 1 });
  });

  it("reads every page of a long list", async () => {
    api.docs = Array.from({ length: 230 }, (_, i) => doc(`d${i}`, 1));
    await connect();
    expect(await sync()).toMatchObject({ created: 5, total: 230, remaining: 225 });
    expect(api.calls.filter((c) => c.url.includes("/dss/documents?"))).toHaveLength(4);
  });

  it("removes nothing when an edit made it miss a document between two pages", async () => {
    api.docs = [doc("a", 1), doc("b", 2)];
    await connect();
    await sync();
    // "a" was on the second page when the first was read, and is on the first when the second is.
    api.list = (offset) => Response.json({ error: false, data: { documents: [doc("b", 2)], total: 2, next_offset: offset ? null : 100 } });
    expect(await sync()).toMatchObject({ ok: true, deleted: 0 });
    expect(db.entries).toHaveLength(2);
  });

  it("removes nothing when an edit and a deletion while it reads cancel each other out in the count", async () => {
    api.docs = [doc("old", 1), ...Array.from({ length: 100 }, (_, i) => doc(`d${String(i).padStart(3, "0")}`, 2))];
    await connect();
    await sync();
    const has = () => db.entries.some((e: any) => e.content.includes("text of old"));
    expect(has()).toBe(true);
    const page = (documents: Doc[], next: number | null) => Response.json({ error: false, data: { documents, total: next ? 101 : 100, next_offset: next } });
    const rest = api.docs.slice(1);
    // "old" is edited and another one deleted after the first page: the second is empty, and 100 were seen of 100.
    let first = true;
    api.list = (offset) => offset ? page([], null) : first ? (first = false, page(rest, 100)) : page([doc("old", 9)], null);
    expect(await sync()).toMatchObject({ ok: true, deleted: 0 });
    expect(has()).toBe(true);
    // The same list, quiet this time: now it is gone.
    api.list = null;
    api.docs = rest;
    expect(await sync()).toMatchObject({ deleted: 1 });
    expect(has()).toBe(false);
  });

  it.each([
    ["an error in a 200", { error: true, message: "failed" }],
    ["no data", { error: false, data: null }],
    ["no total", { error: false, data: { documents: [] } }],
  ])("never reads %s as an empty list", async (_, answer) => {
    api.docs = [doc("a", 1)];
    await connect();
    await sync();
    api.list = () => Response.json(answer);
    expect((await sync()).ok).toBe(false);
    expect(db.entries).toHaveLength(1);
  });

  it("keeps the copy when Macro sends no text, and tries again", async () => {
    api.docs = [doc("a", 1)];
    await connect();
    await sync();
    api.docs = [doc("a", 2, null)];
    expect(await sync()).toMatchObject({ failed: 1, updated: 0 });
    expect(db.entries[0].content).toContain("text of a");
    api.docs = [doc("a", 2, "back")];
    expect(await sync()).toMatchObject({ updated: 1 });
  });

  it("stays within the outside requests of a free-plan run, and removes nothing past its limit", async () => {
    api.docs = [doc("a", 1)];
    await connect();
    await sync();
    let n = 0;
    api.list = (offset) => Response.json({ error: false, data: { documents: [doc(`n${n++}`, 9)], total: 9999, next_offset: offset + 100 } });
    api.calls.length = 0;
    expect(await sync()).toMatchObject({ ok: true, deleted: 0 });
    expect(api.calls.length).toBeLessThanOrEqual(35);
  });

  it("sends the key to Macro only, and never follows a redirect with it", async () => {
    api.docs = [doc("a", 1)];
    await connect();
    await sync();
    expect(api.calls.length).toBeGreaterThan(2);
    for (const c of api.calls) {
      expect(c.url).not.toContain(KEY);
      expect(c.init.redirect).toBe("manual");
    }
    api.list = () => new Response(null, { status: 302, headers: { Location: "https://elsewhere.example" } });
    expect(await sync()).toMatchObject({ ok: false, error: "Macro API error (302)" });
    expect(JSON.stringify(await (await worker.fetch(req("GET", "/integrations"), env, ctx)).json())).not.toContain(KEY);
  });

  it("refuses the key of somebody else while the first one's notes are here", async () => {
    api.docs = [doc("a", 1)];
    await connect();
    await sync();
    api.user = "macro|b@example.com";
    expect((await connect()).body.error).toContain("different account");
  });
});

describe("flattenMacroTags", () => {
  it.each([
    ['Ask <m-user-mention>{"userId":"macro|a@b.com","email":"a@b.com"}</m-user-mention> today', "Ask a@b.com today"],
    ['See <m-document-mention>{"documentId":"1","documentName":"Plan"}</m-document-mention>.', "See Plan."],
    ['<m-link>{"url":"https://e.com","text":"here"}</m-link>', "[here](https://e.com)"],
    ['<m-link>{"url":"https://e.com"}</m-link>', "https://e.com"],
    ['by <m-date-mention>{"date":"2026-01-01","displayFormat":"Jan 1"}</m-date-mention>', "by Jan 1"],
    ['<m-table><m-table-row height="48"><m-table-cell>a</m-table-cell><m-table-cell><m-tag>{"name":"b"}</m-tag></m-table-cell></m-table-row></m-table>', "a | b | \n"],
    ["<m-user-mention>{broken</m-user-mention> stays", "{broken stays"],
    ["<m-user-mention>null</m-user-mention> 3 < 4 <b>x</b>", "null 3 < 4 <b>x</b>"],
    ["open <m-link>{\"url\":\"x\"}", 'open {"url":"x"}'],
  ])("%s", (text, expected) => { expect(flattenMacroTags(text)).toBe(expected); });

  it("takes a long broken text without slowing down", () => {
    const at = performance.now();
    flattenMacroTags("<m-a>{".repeat(200_000));
    expect(performance.now() - at).toBeLessThan(2000);
  });
});
