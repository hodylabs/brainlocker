/**
 * A digest or a waiting insight built on a memory that was forgotten or marked Wrong is hidden from
 * every reader that answers, and stays where a person decides about it. Upstream 8d6ece84 (#496).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker from "../../src/index";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";
import { makeVectorizeMock } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { makeIdentity } from "../helpers/make-identity";
import { applyStatus, forgetEntry } from "../../src/capture/lifecycle";
import { compressTag } from "../../src/compression/digest";
import { captureEntry } from "../../src/capture/entry";
import { recallEntries } from "../../src/recall/search";
import { buildMcpServer } from "../../src/mcp/server";
import { resolveIdentityFromToken } from "../../src/lib/identity";
import { readAgentBrief } from "../../src/brief/compute";
import { revertEntry } from "../../src/memory/undo";
import { runWeeklyInsights } from "../../src/insight/weekly";
import { hiddenRetractedSql, isHiddenRetracted } from "../../src/memory/retracted";
import { DEFAULTS } from "../../src/config";

const TAG = "ledger";
const OLD = Date.now() - 200 * 86400000;
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext;
let t: TrashEnv;
afterEach(async () => { await Promise.allSettled(pending.splice(0)); t?.close(); vi.restoreAllMocks(); });

const ws = () => t.roots.ownerPersonalWorkspaceId;
const change = () => ({ actorId: t.roots.ownerUserId, channel: "rest" as const });
const owner = () => makeIdentity({ userId: t.roots.ownerUserId, role: "admin", personalWorkspaceId: ws(), companyWorkspaceIds: [t.roots.companyWorkspaceId], defaultShare: "" });
const wrong = (id: string) => applyStatus(id, "deprecated", t.env, change(), DEFAULTS, ws());
const forget = (id: string) => forgetEntry(id, t.env, change(), { reason: "forget", config: DEFAULTS, purge: false }, ws());
const tagsOf = async (id: string) => JSON.parse((await t.one<any>(`SELECT tags FROM entries WHERE id = ?`, id))!.tags) as string[];

const ai = () => ({
  run: vi.fn(async (_model: string, input: any) => {
    if (!input.messages) return { data: [new Array(512).fill(0.1)] };
    const response = "Ledger work covers invoices, payroll and the quarterly close.";
    if (!input.stream) return { response: "3" };
    return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ response })}\n\ndata: [DONE]\n\n`)); c.close(); } });
  }),
}) as unknown as Ai;

async function open(vectorize?: VectorizeIndex) {
  t = await makeTrashEnv({ AI: ai(), ...(vectorize ? { VECTORIZE: vectorize } : {}) });
}
/** `n` sources and the digest the real rollup makes of them. */
async function digest(n = 12): Promise<string> {
  for (let i = 0; i < n; i++) t.seed(`src${i}`, { content: `Ledger invoice payroll close note ${i} about quarterly books.`, tags: JSON.stringify([TAG]), created_at: OLD + i, updated_at: OLD + i });
  const r = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
  expect(r.synthesizedId).toBeTruthy();
  return r.synthesizedId!;
}
const edge = (source: string, target: string, type = "drawn_from") =>
  t.sqlite.db.prepare(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, ?, 1, 'system', '{}', 1, 1, ?)`)
    .bind(`${source}-${target}`, source, target, type, ws()).run();
async function recalled(query: string, extra: { hops?: number; asOf?: number } = {}): Promise<string[]> {
  const identity = (await resolveIdentityFromToken("test-token", t.env))!;
  const { matches } = await recallEntries({ query, topK: 20, hops: extra.hops, synthesize: false }, t.env, ctx, DEFAULTS, { identity, asOf: extra.asOf });
  return matches.map(m => m.id);
}
async function mcp(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const server = buildMcpServer(t.env, ctx, (await resolveIdentityFromToken("test-token", t.env))!);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  try { return ((await client.callTool({ name, arguments: args })).content as { text?: string }[])[0]?.text ?? ""; }
  finally { await client.close(); await server.close(); }
}
const get = async (path: string) => (await worker.fetch(req("GET", path), t.env, ctx)).json() as Promise<any>;

describe("a digest built on a forgotten or wrong memory", () => {
  for (const [name, act] of [["marked Wrong", wrong], ["forgotten", forget]] as const) it(`is hidden from recall, the recent list and connections when a source is ${name}`, async () => {
    await open();
    const id = await digest();
    edge("src1", id, "relates_to");
    expect(await recalled("Ledger invoice payroll")).toContain(id);
    expect(await mcp("list_recent", { n: 30 })).toContain(`ID: ${id}`);
    expect(await mcp("connections", { id: "src1" })).toContain(`) ${id}: `);
    await act("src0");
    expect(await tagsOf(id)).toContain("retracted-source");
    expect(await recalled("Ledger invoice payroll")).not.toContain(id);
    expect(await mcp("list_recent", { n: 30 })).not.toContain(`ID: ${id}`);
    expect(await mcp("connections", { id: "src1" })).not.toContain(`) ${id}: `);
    expect(await mcp("digest", { tag: TAG })).toContain("No digest yet");
  });

  it("does not come back through a link in recall", async () => {
    const query = vi.fn(async () => ({ matches: [] as any[] }));
    await open(makeVectorizeMock({ query } as any));
    const id = await digest();
    query.mockImplementation(async () => ({ matches: [id, "src1", "src2"].map((x, i) => ({ id: x, score: 0.99 - i / 50, metadata: { parentId: x } })) }));
    edge("src1", id, "relates_to");
    expect(await recalled("Ledger work covers invoices", { hops: 2 })).toContain(id);
    await wrong("src0");
    expect(await recalled("Ledger work covers invoices", { hops: 2 })).not.toContain(id);
  });

  it("takes no place in the answer, however many are hidden", async () => {
    const query = vi.fn(async () => ({ matches: [] as any[] }));
    await open(makeVectorizeMock({ query } as any));
    const hidden = Array.from({ length: 12 }, (_, i) => `hid${i}`);
    for (const id of hidden) t.seed(id, { content: `Summary ${id}`, source: "system", tags: '["ledger","synthesized","retracted-source"]' });
    t.seed("good", { content: "The only right note", tags: '["ledger"]' });
    query.mockImplementation(async () => ({ matches: [...hidden, "good"].map((id, i) => ({ id, score: 0.99 - i / 50, metadata: { parentId: id } })) }));
    const identity = (await resolveIdentityFromToken("test-token", t.env))!;
    const found = async (asOf?: number) => (await recallEntries({ query: "zebra crossing", topK: 5, hops: 0, synthesize: false }, t.env, ctx, DEFAULTS, { identity, asOf })).matches.map(m => m.id);
    expect(await found()).toEqual(["good"]);
    expect(await found(Date.now())).toContain("hid0");
  });

  it("stays in the list, by its id, in the export, in the check queue and in the past", async () => {
    await open();
    const id = await digest();
    await wrong("src0");
    expect(JSON.stringify(await get("/list?n=50"))).toContain(id);
    expect(JSON.stringify(await get(`/entry?id=${id}`))).toContain(id);
    expect(JSON.stringify(await get("/export"))).toContain(id);
    expect(JSON.stringify(await get("/stale"))).toContain(id);
    expect(await recalled("Ledger invoice payroll", { asOf: Date.now() })).toContain(id);
  });

  it("comes back when the source is no longer wrong", async () => {
    await open();
    const id = await digest();
    await wrong("src0");
    expect((await revertEntry(t.env, owner(), "src0", change(), DEFAULTS, undefined, ws())).status).toBe("reverted");
    expect(await recalled("Ledger invoice payroll")).toContain(id);
  });

  it("stays visible, with the warning, once a person trusted or edited it", async () => {
    await open();
    for (const tag of ["status:canonical", "user-edited"]) {
      t.seed(`d-${tag}`, { content: `Summary of the ledger ${tag}`, tags: JSON.stringify(["synthesized", TAG, tag]), source: "system", actor_id: "" });
      t.seed(`s-${tag}`, { content: `Source\n\n[Digest: d-${tag}]`, tags: '["rolled-up"]' });
      await wrong(`s-${tag}`);
      expect(await tagsOf(`d-${tag}`)).toContain("retracted-source");
      expect(await recalled("Summary of the ledger")).toContain(`d-${tag}`);
    }
  });

  it("neither stops a new note nor takes it in", async () => {
    const query = vi.fn(async () => ({ matches: [] as any[] }));
    await open(makeVectorizeMock({ query } as any));
    const id = await digest();
    query.mockImplementation(async () => ({ matches: [{ id, score: 0.999, metadata: { parentId: id } }] }));
    const text = "Ledger work covers invoices, payroll and the quarterly close.";
    expect((await captureEntry(text, [], "api", t.env, ctx, DEFAULTS, { workspaceId: ws(), actorId: t.roots.ownerUserId })).status).toBe("flagged");
    await wrong("src0");
    expect((await captureEntry(text, [], "api", t.env, ctx, DEFAULTS, { workspaceId: ws(), actorId: t.roots.ownerUserId })).status).toBe("stored");
  });

  it("does not hold back a new digest: not as the one of today, not as a held draft", async () => {
    await open();
    const id = await digest();
    for (let i = 0; i < 12; i++) t.seed(`more${i}`, { content: `Another ledger note ${i} about the books.`, tags: JSON.stringify([TAG]), created_at: OLD + 50 + i, updated_at: OLD + 50 + i });
    expect((await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] })).synthesizedId).toBeNull();
    t.sqlite.db.prepare(`UPDATE entries SET tags = json_insert(tags, '$[#]', 'conflict-held') WHERE id = ?`).bind(id).run();
    expect((await get("/stats")).digest_candidates).toEqual([]);
    await wrong("src0");
    expect((await get("/stats")).digest_candidates).toEqual([{ tag: TAG, count: 12 }]);
    const next = await compressTag(TAG, t.env, ctx, { workspaceIds: [ws()] });
    expect(next.synthesizedId).toBeTruthy();
    expect(next.entriesUsed).toBe(12);
  });

  it("is counted in the reply as hidden, apart from what is only flagged", async () => {
    await open();
    await digest();
    t.seed("plan");
    edge("plan", "src0", "caused_by");
    expect(await wrong("src0")).toMatchObject({ validity: { flagged: 2, hidden: 1 } });
  });
});

describe("a waiting insight built on a forgotten or wrong memory", () => {
  it("is not in the brief an AI app reads, and waits for the person on the dashboard", async () => {
    await open();
    t.seed("src");
    t.seed("insight", { tags: '["auto-insight"]', source: "system", actor_id: "" });
    edge("insight", "src");
    expect((await readAgentBrief(t.env, owner(), { parts: ["insights"] })).insights?.items.map(i => i.id)).toEqual(["insight"]);
    await wrong("src");
    expect((await readAgentBrief(t.env, owner(), { parts: ["insights"] })).insights?.total ?? 0).toBe(0);
    expect(JSON.stringify(await get("/patterns"))).toContain('"insight"');
  });

  for (const [name, extra, again] of [["hidden", [], 1], ["dismissed by a person", ["status:deprecated"], 0]] as const) {
    it(`${again ? "does not hold" : "still holds"} the same insight from other sources back when it is ${name}`, async () => {
      const text = "You priced this tier at nine dollars flat, then moved it entirely to usage-based billing.";
      await open();
      (t.env.AI as any).run = vi.fn(async (_model: string, input: any) => {
        if (!input.messages) return { data: [new Array(512).fill(0.1)] };
        const response = String(input.messages[0].content).includes("Memory A:") ? JSON.stringify({ insight: true, shape: "contradiction", text }) : "3";
        return new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ response })}\n\ndata: [DONE]\n\n`)); c.close(); } });
      });
      t.seed("earlier", { content: `${text}\n\n[Insight: contradiction]`, tags: JSON.stringify(["auto-insight", "retracted-source", ...extra]), source: "system", actor_id: "" });
      t.seed("a", { content: "Decision: price the first tier flat at nine dollars a month for predictability.", tags: '["pricing"]', created_at: OLD });
      t.seed("b", { content: "Decision: move the first tier to usage-based billing instead of flat pricing.", tags: '["pricing"]', created_at: OLD + 90 * 86400000 });
      t.sqlite.db.prepare(`INSERT INTO insight_candidates (id, a_id, b_id, similarity, gap_ms, score, signal, status, created_at) VALUES ('c', 'a', 'b', 0.87, ?, 4.2, 'vector', 'pending', ?)`).bind(90 * 86400000, Date.now()).run();
      if (again) expect((await get("/insights/dry-run")).candidates[0]).toMatchObject({ outcome: "insight", would_write: true });
      await runWeeklyInsights(t.env, ctx);
      expect(await t.all(`SELECT id FROM entries WHERE tags LIKE '%"auto-insight"%' AND id <> 'earlier'`)).toHaveLength(again);
    });
  }
});

describe("the rule", () => {
  it("says the same in SQL and in code", async () => {
    await open();
    const optional = ["retracted-source", "synthesized", "auto-insight", "user-edited", "status:canonical", "status:draft"];
    for (const source of ["system", "api"]) for (let bits = 0; bits < 2 ** optional.length; bits++) {
      t.seed(`${source}-${bits}`, { source, tags: JSON.stringify(optional.filter((_, i) => bits & (1 << i))) });
    }
    t.seed("capitals", { source: "system", tags: '["Synthesized","Retracted-Source"]' });
    const rows = await t.all<any>(`SELECT id, source, tags, ${hiddenRetractedSql()} AS hidden FROM entries`);
    expect(rows.filter(r => r.hidden).length).toBeGreaterThan(5);
    for (const r of rows) expect(isHiddenRetracted(JSON.parse(r.tags), r.source), r.id).toBe(r.hidden === 1);
  });
});
