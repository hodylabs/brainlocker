/**
 * What happens when the search index takes no more vectors (the free plan's 5 million numbers are used up). Cloudflare
 * does not document the error, so what counts is that the write threw while the index itself still answers.
 * Real SQL (sqlite-d1), the real worker, an index that keeps what it is given.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { makeMirrorStore } from "../../src/integrations/mirror";
import { buildMcpServer } from "../../src/mcp/server";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { makeVectorizeMock } from "../helpers/make-env";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";
import { req } from "../helpers/make-request";

const RAW = "VECTOR_UPSERT_ERROR (code = 40099): stored vector dimensions limit reached";
const DAY = 86_400_000;

let t: TrashEnv, stored: Map<string, any>, full: boolean, noDeletes: boolean, clock: number, pending: Promise<unknown>[];

const drain = async () => { for (let i = 0; i < pending.length; i++) await pending[i].catch(() => {}); pending = []; };
const makeCtx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); } }) as unknown as ExecutionContext;
const call = async (method: string, path: string, body?: unknown) => {
  const res = await worker.fetch(req(method, path, body === undefined ? {} : { body }), t.env, makeCtx());
  const text = await res.text();
  await drain();
  expect(text).not.toContain("VECTOR_UPSERT_ERROR");
  return { status: res.status, json: JSON.parse(text) as any };
};
async function mcp(name: string, args: Record<string, unknown>): Promise<string> {
  const server = buildMcpServer(t.env, makeCtx(), (await resolveIdentityFromToken("test-token", t.env))!);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const text = String(((await client.callTool({ name, arguments: args })) as any).content[0].text);
    expect(text).not.toContain("VECTOR_UPSERT_ERROR");
    return text;
  } finally { await client.close(); await drain(); }
}
const night = async () => { await (worker as any).scheduled({ cron: "0 1 * * *" }, t.env, makeCtx()); await drain(); };
const row = async (id: string) => (await t.one<any>(`SELECT * FROM entries WHERE id = ?`, id))!;
/** Every text the index still holds for a note, listed by its row or not. */
const textsOf = (id: string) => [...stored.values()].filter((v) => v.metadata.parentId === id).map((v) => v.metadata.content as string);
const save = async (content: string) => {
  const id = (await call("POST", "/capture", { content })).json.id as string;
  expect(textsOf(id)).toEqual([content]);
  return id;
};

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  clock = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  stored = new Map();
  full = noDeletes = false;
  pending = [];
  const write = async (vectors: any[]) => {
    if (full) throw new Error(RAW);
    for (const v of vectors) stored.set(v.id, v);
    return { mutationId: "m" };
  };
  t = await makeTrashEnv({
    VECTORIZE: makeVectorizeMock({
      upsert: write, insert: write,
      getByIds: async (ids: string[]) => ids.filter((id) => stored.has(id)).map((id) => stored.get(id)),
      deleteByIds: async (ids: string[]) => {
        if (noDeletes) throw new Error("VECTOR_DELETE_ERROR");
        for (const id of ids) stored.delete(id);
        return { mutationId: "m" };
      },
      query: async () => ({ matches: [...stored.values()].map((v) => ({ id: v.id, score: 0.6, metadata: v.metadata, values: v.values })) }),
    } as any),
  });
});
afterEach(() => { t.close(); vi.restoreAllMocks(); });

describe("a full search index: the edit is saved and waits to be indexed", () => {
  const LONG = "Rent is 900 a month. ".repeat(100);

  it.each([
    ["REST", (id: string) => call("POST", "/update", { id, content: "Rent is 950 a month" }).then((r) => { expect(r.status).toBe(200); expect(r.json).toMatchObject({ ok: true, vectors: 0, semantic_unavailable: true }); return r.json.message as string; })],
    ["MCP", (id: string) => mcp("update", { id, content: "Rent is 950 a month" })],
  ])("changing a note, %s", async (_label, change) => {
    const id = await save("Rent is 900 a month");
    full = true;
    const said = await change(id);
    expect(said).toMatch(/^Updated/);
    expect(said).toMatch(/index did not take/i);
    expect(said).not.toMatch(/allowance|wrangler/);
    expect(await row(id)).toMatchObject({ content: "Rent is 950 a month", vector_ids: "[]" });
    expect(textsOf(id)).toEqual([]);

    full = false;
    clock += DAY;
    await night();
    expect(textsOf(id)).toEqual(["Rent is 950 a month"]);
    expect(JSON.parse((await row(id)).vector_ids)).toEqual([...stored.keys()]);
  });

  it.each([
    ["a short note, REST", "Rent is 900 a month", (id: string) => call("POST", "/append", { id, addition: "It rises in March" }).then((r) => { expect(r.status).toBe(200); return r.json.message as string; })],
    ["a long note, REST", LONG, (id: string) => call("POST", "/append", { id, addition: "It rises in March" }).then((r) => { expect(r.status).toBe(200); return r.json.message as string; })],
    ["a short note, MCP", "Rent is 900 a month", (id: string) => mcp("append", { id, addition: "It rises in March" })],
  ])("adding to %s", async (_label, content, add) => {
    const id = (await call("POST", "/capture", { content })).json.id as string;
    full = true;
    const said = await add(id);
    expect(said).toMatch(/index did not take/i);
    expect(said).not.toMatch(/allowance|wrangler/);
    const after = await row(id);
    expect(after.content).toContain(content.trim());
    expect(after.content.match(/It rises in March/g)).toHaveLength(1);
    expect(after.vector_ids).toBe("[]");
    expect(textsOf(id)).toEqual([]);

    full = false;
    clock += DAY;
    await call("POST", "/vectorize-pending");
    expect(textsOf(id).join("\n")).toContain("It rises in March");
  });

  it("undoing an edit, and bringing a note back from the trash", async () => {
    const id = await save("Rent is 900 a month");
    await call("POST", "/update", { id, content: "Rent is 950 a month" });
    full = true;
    expect((await call("POST", "/undo", { id })).status).toBe(200);
    expect(await row(id)).toMatchObject({ content: "Rent is 900 a month", vector_ids: "[]" });
    expect(textsOf(id)).toEqual([]);

    full = false;
    const gone = await save("Spare keys are with Paolo");
    await call("POST", "/forget", { id: gone });
    full = true;
    expect((await call("POST", "/restore", { id: gone })).status).toBe(200);
    expect(await row(gone)).toMatchObject({ content: "Spare keys are with Paolo", vector_ids: "[]" });
  });

  it("taking a note out of deprecated", async () => {
    t.seed("old", { content: "Rent is 900 a month", tags: '["status:deprecated"]' });
    full = true;
    const answer = await mcp("set_status", { id: "old", status: "canonical" });
    expect(await row("old"), answer).toMatchObject({ vector_ids: "[]" });
    expect(JSON.parse((await row("old")).tags)).toContain("status:canonical");
    expect(answer).not.toMatch(/Couldn't|allowance/);
  });

  it("a synced note that changed at its source", async () => {
    const mirror = makeMirrorStore(t.env, { workspaceId: t.roots.ownerPersonalWorkspaceId, actorId: t.roots.ownerUserId });
    const id = (await mirror.createEntry("Offsite is in May", ["notion"], "notion"))!;
    expect(textsOf(id)).toEqual(["Offsite is in May"]);
    full = true;
    expect(await mirror.updateEntry(id, "Offsite is in June")).toBe("updated");
    expect(await row(id)).toMatchObject({ content: "Offsite is in June", vector_ids: "[]" });
    expect(textsOf(id)).toEqual([]);
  });

  it.each([["changing it", "/update", { content: "Rent is 950 a month" }], ["undoing", "/undo", {}]])("%s: old vectors that cannot be deleted are queued, never answer as the old text, and are gone after the night", async (_label, path, body) => {
    const id = await save("Rent is 900 a month");
    if (path === "/undo") await call("POST", "/update", { id, content: "Rent is 925 a month" });
    const before = (await row(id)).content;
    full = noDeletes = true;
    expect((await call("POST", path, { id, ...body })).status).toBe(200);
    expect(await row(id)).toMatchObject({ vector_ids: "[]" });
    expect(textsOf(id)).toContain(before);
    const found = await call("GET", "/recall?query=rent%20month");
    expect(found.json.results.map((r: any) => r.content)).toEqual([(await row(id)).content]);
    expect(JSON.stringify(found.json)).not.toContain(before);

    full = noDeletes = false;
    clock += DAY;
    await night();
    expect(textsOf(id)).toEqual([(await row(id)).content]);
  });

  it("an embedding that fails for another reason still refuses the edit, and says nothing raw", async () => {
    const id = await save("Rent is 900 a month");
    (t.env.AI as any).run = vi.fn().mockRejectedValue(new Error("AiError: 3043 internal"));
    const added = await call("POST", "/append", { id, addition: "It rises in March" });
    expect(added.status).toBe(500);
    expect(added.json.error).toBe("Couldn't add to it just now. Try again in a few minutes.");
    expect(await mcp("append", { id, addition: "It rises in March" })).toBe(`Couldn't add to memory ${id} just now. Try again in a few minutes.`);
    expect((await row(id)).content).toBe("Rent is 900 a month");
    expect(textsOf(id)).toEqual(["Rent is 900 a month"]);
  });
});

describe("Index now on a full index", () => {
  it("says that the index took nothing, and only then", async () => {
    t.seed("a", { content: "Rent is 900 a month" });
    full = true;
    expect((await call("POST", "/vectorize-pending")).json).toMatchObject({ processed: 0, failed: 1, remaining: 1, index_refused: true });
    full = false;
    (t.env.AI as any).run = vi.fn().mockRejectedValue(new Error("AiError: 3043 internal"));
    const other = (await call("POST", "/vectorize-pending")).json;
    expect(other).toMatchObject({ processed: 0, failed: 1, remaining: 1 });
    expect(other).not.toHaveProperty("index_refused");
  });

  it("does not call an index that is missing full", async () => {
    t.seed("a", { content: "Rent is 900 a month" });
    (t.env as any).VECTORIZE = undefined;
    expect((await call("POST", "/vectorize-pending")).json).not.toHaveProperty("index_refused");
  });
});
