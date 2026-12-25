/** POST /recall: the search in the body, so that it is in no address and no log of addresses. It is GET /recall in everything else. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { makeTestDb, makeTestEnv, makeVectorizeMock } from "../helpers/make-env";
import { req } from "../helpers/make-request";

const ctx = { waitUntil: (_: Promise<unknown>) => {} } as any;
let env: Env;
const post = (body: unknown, path = "/recall", token?: string | null) => worker.fetch(req("POST", path, { body, token }), env, ctx);
const get = (params: Record<string, string>) => worker.fetch(req("GET", `/recall?${new URLSearchParams(params)}`), env, ctx);
const said = async (res: Response) => [res.status, await res.json()];

beforeEach(() => {
  // The receipt holds the time, so two requests are compared at one and the same moment.
  vi.useFakeTimers({ toFake: ["Date"] });
  const db = makeTestDb();
  for (const [id, tag] of [["e1", "home"], ["e2", "work"]]) db.entries.push({ id, content: `memory ${id} about the topic. ${"Long. ".repeat(200)}`, tags: JSON.stringify([tag]), source: "api", created_at: 1000, vector_ids: "[]" });
  env = makeTestEnv(db, {
    VECTORIZE: makeVectorizeMock({ query: vi.fn().mockResolvedValue({ matches: ["e1", "e2"].map((id) => ({ id, score: 0.9, metadata: { parentId: id, isUpdate: false } })) }) }),
  });
});
afterEach(() => { vi.useRealTimers(); });

describe("POST /recall", () => {
  it.each([
    ["as the dashboard sends it", { query: "the topic", topK: 1, hops: 1, full: true, synthesize: false }],
    ["as the hooks send it", { query: "the topic", topK: "5", workspace: "personal", synthesize: "0" }],
    ["with a tag, and null for what is left out", { query: "the topic", tag: "home", synthesize: false, project: null }],
    ["with nothing to search for", {}],
    ["with a project nobody knows", { query: "the topic", project: "nope" }],
    ["with a number that is none", { query: "the topic", topK: 1.5 }],
    ["with a locker that is none", { query: "the topic", workspace: "theirs" }],
  ])("answers like the same GET: %s", async (_what, body) => {
    const params = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null).map(([k, v]) => [k, String(v)]));
    expect(await said(await post(body))).toEqual(await said(await get(params)));
  });

  it("takes true and false as the address takes 1 and 0", async () => {
    const long = await said(await get({ query: "the topic", full: "1", synthesize: "0" }));
    expect(await said(await post({ query: "the topic", full: true, synthesize: false }))).toEqual(long);
    expect(await said(await post({ query: "the topic", synthesize: false }))).not.toEqual(long);
    const models = () => (env.AI.run as any).mock.calls.length;
    const before = models();
    await get({ query: "the topic", synthesize: "0" });
    const without = models() - before;
    await post({ query: "the topic", synthesize: false });
    expect(models() - before).toBe(2 * without);
    await post({ query: "the topic" });
    expect(models() - before).toBeGreaterThan(3 * without);
  });

  it("does not look at the address, so nobody is led to put the search there after all", async () => {
    expect((await post({}, "/recall?query=the+topic")).status).toBe(400);
  });

  it.each([[[]], ["text"], [null], [{ query: ["a"] }], [{ query: { a: 1 } }]])("refuses what is not a flat object: %j", async (body) => {
    expect((await post(body)).status).toBe(400);
  });

  it("refuses a search that no address could hold", async () => {
    expect((await post({ query: "a".repeat(17_000) })).status).toBe(413);
    expect((await post({ query: "è ".repeat(4_000) })).status).toBe(413); // eight thousand characters, but longer as an address
    expect((await post({ query: "a".repeat(8_000) })).status).toBe(200);
  });

  it("stops reading once it is too long", async () => {
    let sent = 0;
    const body = new ReadableStream({ pull(c) { if (++sent > 200) c.close(); else c.enqueue(new TextEncoder().encode("a".repeat(1024))); } });
    const asked = new Request("http://localhost/recall", { method: "POST", headers: { Authorization: "Bearer test-token" }, body, duplex: "half" } as RequestInit);
    expect((await worker.fetch(asked, env, ctx)).status).toBe(413);
    expect(sent).toBeLessThan(30);
  });

  it.each([[null], ["wrong"], ["sbx_wrong"], ["sbk_wrong"]])("is closed to %s, and reads nothing first", async (token) => {
    const request = req("POST", "/recall", { body: { query: "the topic" }, token });
    expect((await worker.fetch(request, env, ctx)).status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });
});
