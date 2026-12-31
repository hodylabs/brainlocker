import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { req } from "../helpers/make-request";
import { openTestD1 } from "../helpers/open-test-d1";

const API = "https://api.termynl.com", MCP = "https://mcp.termynl.com/mcp";
interface Item { id: string; version: string; state?: string; text?: string | null; kind?: string; odd?: boolean }

/** termynl as its server behaves: refresh tokens work once, and one used twice ends the connection. */
function termynl() {
  const state = {
    items: [] as Item[], me: { email: "a@example.com", workspace: { name: "Acme" } } as any, scope: "termynl:read", lasts: 3600,
    n: 0, refresh: "", access: "", ended: false, challenge: "", refreshes: 0, revoked: [] as string[],
    list: null as null | ((args: any) => unknown), token: null as null | (() => Response), calls: [] as { url: string; init: any }[],
  };
  let api = API, mcp = MCP, about: unknown;
  /** The same server at an address of one's own, and what it says about itself. */
  const at = (origin: string, says: unknown, issuer = origin) => { api = issuer; mcp = `${origin}/mcp`; about = says; };
  const issue = () => {
    state.n++;
    state.refresh = `tmyl_rt_${state.n}`; state.access = `tmyl_at_${state.n}`;
    return Response.json({ access_token: state.access, refresh_token: state.refresh, token_type: "Bearer", expires_in: state.lasts, scope: state.scope });
  };
  vi.stubGlobal("fetch", vi.fn(async (input: any, init: any) => {
    const url = String(input);
    state.calls.push({ url, init });
    if (url === `${api}/oauth/register`) return Response.json({ client_id: "dcr_1" }, { status: 201 });
    if (url === `${api}/oauth/revoke`) { state.revoked.push(init.body.get("token")); return Response.json({}); }
    if (url === `${api}/oauth/token`) {
      const p = init.body as URLSearchParams;
      const own = state.token?.();
      if (own) return own;
      if (p.get("grant_type") === "authorization_code") {
        const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p.get("code_verifier")!)));
        const ok = p.get("code") === "good" && Buffer.from(hash).toString("base64url") === state.challenge && p.get("redirect_uri") === "http://localhost/?connect=termynl";
        if (!ok) return Response.json({ error: "invalid_grant" }, { status: 400 });
        state.ended = false;
        return issue();
      }
      state.refreshes++;
      if (state.ended || p.get("refresh_token") !== state.refresh) { state.ended = true; return Response.json({ error: "invalid_grant" }, { status: 400 }); }
      return issue();
    }
    if (about && url === `${mcp.slice(0, -4)}/.well-known/oauth-protected-resource/mcp`) return Response.json(about);
    if (url !== mcp) throw new Error(`Unexpected request to ${url}`);
    if (state.ended || init.headers.Authorization !== `Bearer ${state.access}`) return new Response("", { status: 401 });
    const { name, arguments: args } = JSON.parse(init.body).params;
    const say = (value: unknown, isError = false) => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError && { isError }) } });
    if (name === "get_me") return say(state.me);
    if (name === "list_changes") {
      const own = state.list?.(args);
      if (typeof own === "string") return say(own, true);
      if (own) return say(own);
      const from = Number(args.cursor ?? 0), page = state.items.slice(from, from + args.limit);
      return say({ changes: page.map((i) => ({ id: i.id, kind: i.kind ?? "doc", title: `Doc ${i.id}`, url: `https://app.termynl.com/d/${i.id}`, version: i.version, state: i.state ?? "live" })), cursor: String(from + args.limit), done: from + args.limit >= state.items.length });
    }
    const found = state.items.find((i) => i.id === args.item);
    if (!found) return say("error: not found", true);
    if (found.odd && args.format === "markdown") return say("error: this body can't be shown as Markdown; read it with format: text", true);
    const text = found.text === undefined ? `text of ${found.id}` : found.text;
    return say({ id: found.id, title: `Doc ${found.id}`, ...(found.kind === "project" ? { description: text } : { body: text }) });
  }));
  return Object.assign(state, { at });
}

describe("termynl", () => {
  let env: Env, close: () => unknown, api: ReturnType<typeof termynl>, waiting: Promise<any>[];
  const call = async (path: string, body: object = {}) => {
    const res = await worker.fetch(req("POST", `/integrations/termynl/${path}`, { body }), env, { waitUntil: (p: Promise<any>) => { waiting.push(p); } } as any);
    const answer = { status: res.status, body: await res.json() as any };
    await Promise.all(waiting.splice(0));
    return answer;
  };
  const start = async () => {
    const { body } = await call("start");
    api.challenge = new URL(body.url).searchParams.get("code_challenge")!;
    return body;
  };
  const connect = async (more: object = {}) => call("connect", { token: JSON.stringify({ ...(await start()).keep, code: "good", iss: API, ...more }) });
  const sync = async () => (await call("sync")).body;
  const card = async () => ((await (await worker.fetch(req("GET", "/integrations"), env, { waitUntil: () => {} } as any)).json()) as any).integrations.find((i: any) => i.provider === "termynl");
  const later = (ms: number) => { const now = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => now + ms); };

  /** What is copied, from a real database: the lock on the refresh key is SQL. */
  const entries = async () => (await env.DB.prepare(`SELECT id, content, source FROM entries ORDER BY content`).all<{ id: string; content: string; source: string }>()).results;

  beforeEach(async () => {
    waiting = [];
    resetDatabaseInit();
    const d1 = await openTestD1();
    close = d1.close;
    env = makeTestEnv(undefined, { DB: d1.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await initializeDatabase(env);
    api = termynl();
  });
  afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await close(); });

  it("sends the browser to termynl, asking for reading only", async () => {
    const { url, state, keep } = await start();
    const asked = new URL(url);
    expect(asked.origin + asked.pathname).toBe(`${API}/oauth/authorize`);
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({ scope: "termynl:read", resource: MCP, client_id: "dcr_1", state, code_challenge_method: "S256", redirect_uri: "http://localhost/?connect=termynl" });
    const registered = JSON.parse(api.calls[0].init.body);
    expect(registered).toMatchObject({ redirect_uris: ["http://localhost/?connect=termynl"], token_endpoint_auth_method: "none" });
    // The verifier stays here.
    expect(url).not.toContain(keep.verifier);
  });

  it("connects, and says which workspace and whose", async () => {
    expect(await connect()).toMatchObject({ status: 200, body: { ok: true, workspaceName: "Acme (a@example.com)" } });
    expect(await card()).toMatchObject({ connected: true, signIn: true });
  });

  it("refuses an answer that is not termynl's, a wrong code and a pasted key", async () => {
    expect((await connect({ iss: "https://elsewhere.example" })).body.error).toContain("did not come from termynl");
    expect(api.calls.some((c) => c.url.endsWith("/token"))).toBe(false);
    expect((await connect({ code: "wrong" })).status).toBe(400);
    expect((await call("connect", { token: "tmyl_at_pasted" })).body.error).toContain("Press Connect");
    expect((await card()).connected).toBe(false);
  });

  it("refuses more than reading, and ends it at termynl", async () => {
    api.scope = "termynl:read termynl:write";
    expect((await connect()).body.error).toContain("another permission");
    expect(api.revoked).toEqual(["tmyl_rt_1"]);
    // termynl offers an admin this box by itself, ticked.
    api.scope = "termynl:read termynl:admin";
    expect((await connect()).body.error).toContain('untick "Allow admin actions"');
    expect(api.revoked).toEqual(["tmyl_rt_1", "tmyl_rt_2"]);
  });

  describe("hosted by somebody themselves", () => {
    const OWN = "https://termynl.example.org";
    const says = (over: object = {}) => ({ resource: `${OWN}/mcp`, authorization_servers: [OWN], resource_name: "termynl", ...over });
    const startAt = async (address: unknown) => call("start", { address });

    it("signs in, reads, renews and ends there, and nothing goes to termynl.com", async () => {
      api.at(OWN, says());
      const { body } = await startAt("termynl.example.org/inbox?x=1");
      expect(new URL(body.url).origin).toBe(OWN);
      expect(new URL(body.url).searchParams.get("resource")).toBe(`${OWN}/mcp`);
      api.challenge = new URL(body.url).searchParams.get("code_challenge")!;
      const finish = (iss: string) => call("connect", { token: JSON.stringify({ ...body.keep, code: "good", iss }) });
      expect((await finish(API)).body.error).toContain("did not come from termynl");
      expect((await finish(OWN)).body.workspaceName).toBe("Acme (a@example.com), termynl.example.org");
      expect(await card()).toMatchObject({ connected: true, site: OWN, selfHosted: true });
      api.items = [{ id: "a", version: "1" }];
      later(2 * 3_600_000);
      expect(await sync()).toMatchObject({ ok: true, created: 1 });
      expect(api.refreshes).toBe(1);
      // Connecting again without an address is at the same place.
      expect(new URL((await call("start")).body.url).origin).toBe(OWN);
      await call("disconnect");
      expect(api.revoked).toEqual(["tmyl_rt_2"]);
      expect(api.calls.filter((c) => !c.url.startsWith(`${OWN}/`))).toEqual([]);
    });

    it("names the address it was set up with, and does not go there by itself", async () => {
      api.at(OWN, says({ resource: "https://other.example/mcp" }));
      expect((await startAt(OWN)).body).toMatchObject({ ok: false, error: "This termynl goes by another address: https://other.example. Enter that one." });
      expect(api.calls).toHaveLength(1);
    });

    it("signs in at api. for one at mcp.", async () => {
      api.at("https://mcp.example.org", says({ resource: "https://mcp.example.org/mcp", authorization_servers: ["https://api.example.org"] }), "https://api.example.org");
      expect(new URL((await startAt("mcp.example.org")).body.url).origin).toBe("https://api.example.org");
    });

    it("stops reading an answer that never ends", async () => {
      let sent = 0, stopped = false;
      vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
        pull(c) { sent++; c.enqueue(new Uint8Array(1_000_000)); if (sent > 100) c.close(); },
        cancel() { stopped = true; },
      }))));
      expect((await startAt(OWN)).body.error).toContain("No termynl was found");
      expect(stopped).toBe(true);
      expect(sent).toBeLessThan(15);
    });

    it("counts another termynl as another account", async () => {
      api.items = [{ id: "a", version: "1" }];
      await connect(); await sync();
      api.at(OWN, says());
      const { body } = await startAt(OWN);
      api.challenge = new URL(body.url).searchParams.get("code_challenge")!;
      expect(await call("connect", { token: JSON.stringify({ ...body.keep, code: "good", iss: OWN }) })).toMatchObject({ status: 409, body: { code: "different_account" } });
    });

    it.each(["", "termynl.com", " https://app.termynl.com/docs ", "mcp.termynl.com"])("%j is termynl Cloud", async (address) => {
      expect(new URL((await startAt(address)).body.url).origin).toBe(API);
      expect(api.calls).toHaveLength(1);
    });

    it.each([["http://termynl.example.org", "https://"], ["https://a:b@termynl.example.org", "password"], ["https://10.0.0.5", "IP address"], ["localhost:8080", "public internet"], ["termynl.internal", "public internet"], ["https://", "not a web address"]])(
      "does not ask %s anything", async (address, why) => {
        expect((await startAt(address)).body).toMatchObject({ ok: false, error: expect.stringContaining(why) });
        expect(api.calls).toEqual([]);
      });

    it.each([
      ["is no termynl", { resource_name: "other" }], 
      ["sends one to sign in elsewhere", { authorization_servers: [API] }], ["sends one to a neighbour", { authorization_servers: ["https://other.example.org"] }], ["signs in without https", { authorization_servers: ["http://termynl.example.org"] }],
      ["says nothing", { authorization_servers: [] }],
    ])("refuses one that %s", async (_, over) => {
      api.at(OWN, says(over));
      expect((await startAt(OWN)).body).toMatchObject({ ok: false, error: expect.stringContaining("No termynl was found at termynl.example.org") });
      expect(api.calls).toHaveLength(1);
    });
  });

  it("copies docs and projects", async () => {
    api.items = [{ id: "a", version: "1" }, { id: "p", version: "1", kind: "project", text: "the plan" }, { id: "x", version: "1", state: "archived" }];
    await connect();
    expect(await sync()).toMatchObject({ ok: true, created: 2, remaining: 0 });
    expect((await entries()).map((e) => e.content)).toEqual(["# Doc a\nhttps://app.termynl.com/d/a\n\ntext of a", "# Doc p\nhttps://app.termynl.com/d/p\n\nthe plan"]);
    expect((await entries())[0].source).toBe("termynl");
  });

  it("updates an edited doc in place, and removes archived, deleted and no longer readable ones", async () => {
    api.items = ["a", "b", "c", "d"].map((id) => ({ id, version: "1" }));
    await connect();
    await sync();
    const id = (await entries()).find((e) => e.content.includes("text of a"))!.id;
    api.items = [{ id: "a", version: "2", text: "new" }, { id: "b", version: "2", state: "archived" }, { id: "c", version: "2", state: "deleted" }];
    expect(await sync()).toMatchObject({ created: 0, updated: 1, deleted: 3 });
    expect(await entries()).toHaveLength(1);
    expect((await entries())[0]).toMatchObject({ id });
    expect((await entries())[0].content).toContain("new");
  });

  it("does not bring back a copy that a person deleted here", async () => {
    api.items = [{ id: "a", version: "1" }, { id: "b", version: "1" }];
    await connect();
    await sync();
    const gone = (await entries()).find((e) => e.content.includes("text of a"))!;
    expect((await worker.fetch(req("POST", "/forget", { body: { id: gone.id } }), env, { waitUntil: (p: Promise<any>) => { waiting.push(p); } } as any)).status).toBe(200);
    api.items = [{ id: "a", version: "2", text: "edited" }, { id: "b", version: "2", text: "newer" }];
    await sync();
    expect((await entries()).map((e) => e.content.split("\n").pop())).toEqual(["newer"]);
    expect(await sync()).toMatchObject({ ok: true, created: 0, updated: 0, remaining: 0 });
  });

  it("reads an answer that comes as a stream", async () => {
    await connect();
    const plain = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: any, init: any) => {
      const res = await plain(url, init);
      return String(url) === MCP ? new Response(`event: message\ndata: ${await res.text()}\n\n`, { headers: { "Content-Type": "text/event-stream" } }) : res;
    });
    api.items = [{ id: "a", version: "1" }];
    expect(await sync()).toMatchObject({ ok: true, created: 1 });
  });

  it("ends the new access when saving the connection fails", async () => {
    const get = env.OAUTH_KV.get.bind(env.OAUTH_KV);
    const token = JSON.stringify({ ...(await start()).keep, code: "good", iss: API });
    let asked = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});
    env.OAUTH_KV.get = (async (key: any, o: any) => {
      if (key === "integrations:termynl" && api.n && asked++ === 0) throw new Error("KV down");
      return get(key, o);
    }) as any;
    await call("connect", { token }).catch(() => {});
    await Promise.all(waiting.splice(0));
    expect(api.revoked).toEqual(["tmyl_rt_1"]);
  });

  it("reads every page of a long list, and removes nothing past its limit", async () => {
    api.items = Array.from({ length: 1200 }, (_, i) => ({ id: `d${i}`, version: "1" }));
    await connect();
    api.calls.length = 0;
    expect(await sync()).toMatchObject({ created: 5, total: 1200 });
    const asked = api.calls.map((c) => JSON.parse(c.init.body).params).filter((p) => p.name === "list_changes");
    expect(asked.map((p) => p.arguments.full)).toEqual([true, true, true]);
    api.list = () => ({ changes: [], cursor: "9", done: false });
    api.calls.length = 0;
    expect(await sync()).toMatchObject({ ok: true, deleted: 0 });
    expect(api.calls.length).toBeLessThanOrEqual(25);
    expect(await entries()).toHaveLength(5);
  });

  it.each([
    ["an error", "error: docs are turned off in this workspace; ask for the other kinds"],
    ["no list", { cursor: "1", done: true }],
    ["no end", { changes: [], cursor: "1" }],
    ["an unknown state", { changes: [{ id: "a", version: "1", state: "hidden" }], cursor: "1", done: true }],
  ])("never reads %s as an empty list", async (_, answer) => {
    api.items = [{ id: "a", version: "1" }];
    await connect();
    await sync();
    api.list = () => answer;
    expect((await sync()).ok).toBe(false);
    expect(await entries()).toHaveLength(1);
  });

  it("still copies docs where projects are turned off", async () => {
    api.items = [{ id: "a", version: "1" }];
    api.list = (args) => args.kinds ? null : "error: projects are turned off in this workspace; ask for the other kinds";
    await connect();
    expect(await sync()).toMatchObject({ created: 1 });
  });

  it("keeps the copy when termynl sends no text", async () => {
    api.items = [{ id: "a", version: "1" }];
    await connect();
    await sync();
    api.items = [{ id: "a", version: "2", text: null }];
    expect(await sync()).toMatchObject({ failed: 1, updated: 0 });
    expect((await entries())[0].content).toContain("text of a");
  });

  it("does not let docs that always fail hold up the others", async () => {
    api.items = [...["a", "b", "c", "d", "e", "f"].map((id) => ({ id, version: "1", text: null })), { id: "z", version: "9" }];
    await connect();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sync()).toMatchObject({ created: 0, failed: 5 });
    expect(await sync()).toMatchObject({ created: 1 });
    // One that works again is not forgotten.
    api.items[0].text = "back";
    await sync(); await sync();
    expect((await entries()).map((e) => e.content.split("\n").pop())).toEqual(["back", "text of z"]);
  });

  it("copies one without text, and one termynl cannot write as Markdown", async () => {
    api.items = [{ id: "a", version: "1", kind: "project", text: "" }, { id: "b", version: "1", odd: true }];
    await connect();
    expect(await sync()).toMatchObject({ created: 2, failed: 0 });
  });

  it("refreshes an old access, each time with the newest key", async () => {
    api.items = [{ id: "a", version: "1" }];
    await connect();
    for (const hours of [1, 2, 3]) {
      later(hours * 3600_000);
      expect(await sync()).toMatchObject({ ok: true });
      vi.restoreAllMocks();
    }
    expect(api.refreshes).toBeGreaterThan(1);
    expect(api.ended).toBe(false);
  });

  it("spends one refresh key once when two syncs run at the same time", async () => {
    api.items = [{ id: "a", version: "1" }];
    await connect();
    later(3600_000);
    const both = await Promise.all([sync(), sync()]);
    expect(both.some((r) => r.ok)).toBe(true);
    expect(api.refreshes).toBe(1);
    expect(await sync()).toMatchObject({ ok: true });
    expect(api.ended).toBe(false);
  });

  it("does not spend the key when termynl is busy, and goes on next time", async () => {
    await connect();
    later(3600_000);
    api.token = () => new Response("", { status: 503 });
    expect(await sync()).toMatchObject({ ok: false, error: expect.stringContaining("next sync") });
    api.token = null;
    expect(await sync()).toMatchObject({ ok: true });
    expect((await card()).connectAgain).toBeUndefined();
  });

  it("asks to connect again when the access has ended, and keeps what is synced", async () => {
    api.items = [{ id: "a", version: "1" }];
    await connect();
    await sync();
    api.ended = true;
    expect((await sync()).ok).toBe(false);
    expect(await card()).toMatchObject({ connected: true, connectAgain: true, itemCount: 1 });
    expect((await connect()).status).toBe(200);
    expect((await card()).connectAgain).toBeUndefined();
    expect(await sync()).toMatchObject({ ok: true, created: 0, deleted: 0 });
    expect(await entries()).toHaveLength(1);
  });

  it("refuses another workspace while the first one's notes are here, and ends that access", async () => {
    api.items = [{ id: "a", version: "1" }];
    await connect();
    await sync();
    api.me = { email: "a@example.com", workspace: { name: "Other" } };
    expect((await connect()).body.error).toContain("different account");
    expect(api.revoked).toEqual([api.refresh]);
  });

  it("ends the access at termynl on disconnect and when it is replaced", async () => {
    await connect();
    const first = api.refresh;
    await connect();
    expect(api.revoked).toEqual([first]);
    const second = api.refresh;
    expect((await call("disconnect")).status).toBe(200);
    expect(api.revoked).toEqual([first, second]);
    expect((await card()).connected).toBe(false);
  });

  it("disconnects also when termynl cannot be reached", async () => {
    await connect();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    expect((await call("disconnect")).status).toBe(200);
    expect((await card()).connected).toBe(false);
  });

  it("follows no redirect, and shows no key anywhere", async () => {
    api.items = [{ id: "a", version: "1" }];
    const answers = [await connect(), await sync(), await card()];
    for (const c of api.calls) expect(c.init.redirect).toBe("manual");
    const kept = JSON.stringify([answers, [...(await env.OAUTH_KV.list()).keys].length, await env.OAUTH_KV.get("integrations:termynl")]);
    expect(kept).not.toMatch(/tmyl_[ar]t_/);
  });

  it("lets only an admin start", async () => {
    const res = await worker.fetch(new Request("http://localhost/integrations/termynl/start", { method: "POST" }), env, { waitUntil: () => {} } as any);
    expect(res.status).toBe(401);
    expect((await worker.fetch(req("POST", "/integrations/notion/start"), env, { waitUntil: () => {} } as any)).status).toBe(400);
  });
});
