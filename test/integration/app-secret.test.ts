/** Connected apps' secrets: sealed in D1, never in KV; an old plain one keeps working and is moved at its next write. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import type { Env } from "../../src/env";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { loadIntegration, updateIntegration } from "../../src/integrations/framework";
import { runScheduledIntegrationSync } from "../../src/integrations/mirror";
import { ImapClient } from "../../src/integrations/imap";
import { tokenOf } from "../../src/integrations/app-secret";
import { resetSettingsKey, resetSettingsKeyCache, saveAppSecret, saveSetting } from "../../src/settings/secrets";
import { dropSettingsKey, isSettingsKey, makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const TOKEN = "ntn_plain_secret_1";
const KEY = "integrations:notion";
const pages = ["p1", "p2"].map((id) => ({
  object: "page", id, last_edited_time: "2026-01-01T00:00:00.000Z", url: `https://notion.so/${id}`, archived: false, in_trash: false,
  properties: { title: { type: "title", title: [{ plain_text: `Page ${id}` }] } },
}));
/** `ntn_b_...` is a token of another account. */
const accountOf = (authorization: string) => (authorization.startsWith("Bearer ntn_b_") ? "Other" : "Acme");
const ctx = { waitUntil: (p: Promise<unknown>) => { void p.catch(() => {}); }, passThroughOnException() {} } as any;

let sqlite: ReturnType<typeof makeSqliteD1>;
let env: Env;
let fetched: string[];

beforeEach(async () => {
  resetDatabaseInit();
  resetSettingsKeyCache();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
  fetched = [];
  vi.stubGlobal("fetch", vi.fn(async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    fetched.push(url);
    if (!String(init?.headers?.Authorization).startsWith("Bearer ntn_")) return Response.json({ message: "API token is invalid." }, { status: 401 });
    if (url.endsWith("/users/me")) return Response.json({ object: "user", type: "bot", name: "b", bot: { workspace_name: accountOf(init.headers.Authorization) } });
    if (url.endsWith("/search")) return Response.json({ results: pages, has_more: false, next_cursor: null });
    return Response.json({ results: [{ object: "block", id: "b", type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: url }] } }], has_more: false, next_cursor: null });
  }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); sqlite.close(); });

const call = async (path: string, body?: object) => {
  const res = await worker.fetch(new Request(`http://localhost/integrations${path}`, {
    method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" }, body: body ? JSON.stringify(body) : undefined,
  }), env, ctx);
  return { status: res.status, data: await res.json() as any };
};
const connect = (token = TOKEN) => call("/notion/connect", { token });
const sync = () => call("/notion/sync", {});
const card = async () => (await call("")).data.integrations.find((i: any) => i.provider === "notion");
const kvText = () => env.OAUTH_KV.get(KEY) as Promise<string>;
/** The secrets kept for Notion, without the blank rows a replaced one leaves for a while. */
const rows = async () => (await env.DB.prepare(`SELECT * FROM app_secrets WHERE name LIKE 'integration:notion%' AND ciphertext <> '' ORDER BY updated_at`).all<any>()).results;
const row = async () => (await rows())[0] ?? null;
const noteCount = async () => (await env.DB.prepare(`SELECT COUNT(*) n FROM entries WHERE source = 'notion'`).first<{ n: number }>())!.n;
/** The record as a version before this one saved it, last written at `updatedAt`. */
const asBefore = async (token = TOKEN, updatedAt = 1000) => {
  const now = JSON.parse(await kvText());
  await env.OAUTH_KV.put(KEY, JSON.stringify({ ...now, credentials: { token }, updatedAt }));
  await env.DB.prepare(`DELETE FROM app_secrets`).run();
};
const loseKey = async () => {
  await dropSettingsKey(env.OAUTH_KV);
  resetSettingsKeyCache();
  await env.DB.prepare(`UPDATE app_settings_key SET created_at = 1`).run();
};
const token = async () => tokenOf(env, "notion", (await loadIntegration(env, "notion"))!);
const minutesLater = (n: number) => vi.spyOn(Date, "now").mockReturnValue(Date.now() + n * 60_000);
/** Runs `then` once, just before the first write of the record. */
const beforeRecord = (then: () => Promise<unknown>) => {
  const put = env.OAUTH_KV.put;
  env.OAUTH_KV.put = (async (k: string, ...rest: [any]) => {
    if (k === KEY) { env.OAUTH_KV.put = put; await then(); }
    return put.call(env.OAUTH_KV, k, ...rest);
  }) as any;
};
/** Runs `then` once, just before the statement that seals a secret. */
const beforeSeal = (then: () => Promise<unknown>) => {
  const prepare = env.DB.prepare.bind(env.DB);
  env.DB.prepare = ((sql: string) => {
    const real = prepare(sql);
    if (!/INSERT INTO app_secrets/.test(sql)) return real;
    env.DB.prepare = prepare as any;
    const { batch } = env.DB;
    env.DB.batch = (async (statements: any) => { env.DB.batch = batch; await then(); return batch.call(env.DB, statements); }) as any;
    return real;
  }) as any;
};
/** D1 refuses these statements until the answer is called. */
const breakD1 = (broken: RegExp) => {
  const prepare = env.DB.prepare;
  env.DB.prepare = ((sql: string) => { if (broken.test(sql)) throw new Error("D1 is down"); return prepare.call(env.DB, sql); }) as any;
  return () => { env.DB.prepare = prepare; };
};
/** Runs `then` once, when a sync asks Notion for its pages: its record is proved by then. */
const duringSync = (then: () => unknown) => {
  const real = vi.mocked(fetch).getMockImplementation()!;
  let once = false;
  vi.mocked(fetch).mockImplementation(async (input: any, init?: any) => {
    if (String(input).endsWith("/search") && !once) { once = true; await then(); }
    return real(input, init);
  });
};
/** A connect whose record cannot be written. */
const failedConnect = async (t: string) => {
  const put = env.OAUTH_KV.put;
  env.OAUTH_KV.put = (async (k: string, ...rest: [any]) => { if (k === KEY) throw new Error("KV PUT failed"); return put.call(env.OAUTH_KV, k, ...rest); }) as any;
  const res = await connect(t).catch(() => null);
  env.OAUTH_KV.put = put;
  expect(res?.status).not.toBe(200);
};

describe("a connected app's secret", () => {
  it("is in KV nowhere and in D1 only sealed, and a sync works with it", async () => {
    expect((await connect()).status).toBe(200);
    expect(await kvText()).not.toContain(TOKEN);
    expect(JSON.stringify(await row())).not.toContain(TOKEN);
    expect(await row()).toMatchObject({ key_id: expect.any(String) });
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
    expect(await kvText()).not.toContain(TOKEN);
    expect(await card()).not.toHaveProperty("connectAgain");
  });

  it("saved plain by an earlier version: works, and the next sync moves it", async () => {
    await connect();
    await asBefore();
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
    expect(await kvText()).not.toContain(TOKEN);
    expect(await token()).toBe(TOKEN);
    expect((await sync()).data).toMatchObject({ ok: true, created: 0 });
    expect(await noteCount()).toBe(2);
  });

  it("saved plain, with a disconnect that stopped halfway: no sync takes it, and the hourly run moves its secret all the same", async () => {
    await connect();
    await sync();
    await asBefore();
    await env.OAUTH_KV.put(KEY, JSON.stringify({ ...JSON.parse(await kvText()), disconnecting: { purged: 1, skipped: 0 } }));
    const before = JSON.parse(await kvText());
    fetched = [];
    await runScheduledIntegrationSync(env);
    expect(fetched).toEqual([]);
    expect(await kvText()).not.toContain(TOKEN);
    expect(await token()).toBe(TOKEN);
    const { credentials: _old, ...rest } = before;
    expect(JSON.parse(await kvText())).toMatchObject(rest);
    // One that somebody is pressing right now is left alone.
    await asBefore(TOKEN, Date.now());
    await runScheduledIntegrationSync(env);
    expect(await kvText()).toContain(TOKEN);
  });

  it("moving it for a stopped disconnect fails: the other apps still sync, and the plain one stays", async () => {
    await connect();
    await asBefore();
    await env.OAUTH_KV.put(KEY, JSON.stringify({ ...JSON.parse(await kvText()), disconnecting: { purged: 1, skipped: 0 } }));
    const calendar = "https://calendar.google.com/calendar/ical/x/private-abc/basic.ics";
    await env.OAUTH_KV.put("integrations:calendar-google", JSON.stringify({
      provider: "calendar-google", authKind: "token", credentials: { token: "", secretId: await saveAppSecret(env, "calendar-google", calendar, "u") }, config: {}, status: "connected",
      workspaceName: "x", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 1, updatedAt: 1,
    }));
    fetched = [];
    const put = env.OAUTH_KV.put;
    env.OAUTH_KV.put = (async (k: string, ...rest: [any]) => { if (k === KEY) throw new Error("KV PUT failed"); return put.call(env.OAUTH_KV, k, ...rest); }) as any;
    await runScheduledIntegrationSync(env);
    env.OAUTH_KV.put = put;
    expect(fetched).toEqual([calendar]);
    expect(await token()).toBe(TOKEN);
  });

  it("cannot be sealed now: the plain one stays, the item map is saved, and the write after moves it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    await asBefore();
    const mend = breakD1(/INSERT INTO app_secrets/);
    expect((await sync()).data).toMatchObject({ ok: true });
    mend();
    const saved = (await loadIntegration(env, "notion"))!;
    expect(saved.credentials.token).toBe(TOKEN);
    expect(Object.keys(saved.itemMap)).toHaveLength(2);
    await sync();
    expect(await kvText()).not.toContain(TOKEN);
    expect(await token()).toBe(TOKEN);
    expect(await noteCount()).toBe(2);
  });

  it.each([["plain", () => asBefore()], ["sealed", async () => {}]])("the saved secrets cannot be read (%s record): no sync and no write, because it could be an old copy", async (_name, age) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    await age();
    const before = await kvText();
    fetched = [];
    const mend = breakD1(/LEFT JOIN app_secrets/);
    expect((await sync()).data.error).toMatch(/tries again/);
    expect(await updateIntegration(env, "notion", (r) => { r.updatedAt = 5; })).toBeNull();
    expect(await call("/notion/layer", { workspace: "company" })).toMatchObject({ status: 409, data: { code: "changed" } });
    mend();
    expect([fetched, await kvText()]).toEqual([[], before]);
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
    expect(await token()).toBe(TOKEN);
  });

  it("the saved secrets cannot be read at the end of a sync, and its record is a plain one from before: nothing is written, and the sync says so", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    await asBefore();
    const before = await kvText();
    let mend = () => {};
    duringSync(() => { mend = breakD1(/LEFT JOIN app_secrets/); });
    expect(await sync()).toMatchObject({ status: 502, data: { ok: false, error: expect.stringMatching(/changed a moment ago/) } });
    mend();
    expect(await kvText()).toBe(before);
    expect(await rows()).toEqual([]);
  });

  it("the saved secrets cannot be read at the end of a sync: its work is saved, so nothing is added twice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    let mend = () => {};
    duringSync(() => { mend = breakD1(/LEFT JOIN app_secrets/); });
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
    mend();
    expect(Object.keys((await loadIntegration(env, "notion"))!.itemMap)).toHaveLength(2);
    expect(await token()).toBe(TOKEN);
    expect((await sync()).data).toMatchObject({ ok: true, created: 0 });
    expect(await noteCount()).toBe(2);
  });

  it.each([["another secret", "ntn_new_2"], ["another account", "ntn_b_3"]])("the saved secrets cannot be read at the end of a sync and the record has %s now: nothing is written, and the sync says so", async (_name, next) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    let mend = () => {}, after = "";
    duringSync(async () => { await connect(next); after = await kvText(); mend = breakD1(/LEFT JOIN app_secrets/); });
    expect(await sync()).toMatchObject({ status: 502, data: { ok: false, error: expect.stringMatching(/changed a moment ago/) } });
    mend();
    expect(await kvText()).toBe(after);
    expect(await noteCount()).toBe(2);
  });

  it("a read of the saved secrets that fails once is tried again", async () => {
    await connect();
    const prepare = env.DB.prepare;
    env.DB.prepare = ((sql: string) => {
      if (/LEFT JOIN app_secrets/.test(sql)) { env.DB.prepare = prepare; throw new Error("D1 is down"); }
      return prepare.call(env.DB, sql);
    }) as any;
    expect(await updateIntegration(env, "notion", () => {})).not.toBeNull();
  });

  it.each(["notion", "calendar-google", "email-gmail"].flatMap((p) => [[p, "gone"], [p, "an old copy that KV still shows"]]))("%s disconnected during a sync, its record %s: the sync does not say it worked, and what it saved stays", async (provider, how) => {
    const key = `integrations:${provider}`;
    const secret = provider === "notion" ? TOKEN : provider === "email-gmail" ? JSON.stringify({ email: "a@example.test", appPassword: "app-pw-1" }) : "https://calendar.google.com/calendar/ical/x/private-abc/basic.ics";
    await env.OAUTH_KV.put(key, JSON.stringify({
      provider, authKind: "token", credentials: { token: "", secretId: await saveAppSecret(env, provider, secret, "u") }, config: {}, status: "connected", workspaceName: "x", lastSyncedAt: null, lastSyncError: null,
      itemMap: {}, createdAt: 1, updatedAt: 1,
    }));
    let once = false, left: string | null = null;
    const disconnect = async () => {
      if (once) return;
      once = true;
      const old = (await env.OAUTH_KV.get(key))!;
      expect((await call(`/${provider}/disconnect`, {})).status).toBe(200);
      if (how !== "gone") await env.OAUTH_KV.put(key, left = old);
    };
    const real = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input: any, init?: any) => {
      await disconnect();
      if (!String(input).includes("calendar.google.com")) return real(input, init);
      const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().replace(/[-:]|\.\d{3}/g, "");
      return new Response(["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:e1", `DTSTART:${at(5)}`, `DTEND:${at(6)}`, "SUMMARY:Upcoming", "END:VEVENT", "END:VCALENDAR"].join("\r\n"));
    });
    vi.spyOn(ImapClient, "connect").mockResolvedValue({
      login: disconnect, selectInbox: async () => ({ exists: 1 }), uidSearchSince: async () => [7], close: async () => {},
      uidFetchHeaders: async () => [{ uid: 7, size: 400, headers: { "message-id": "<m7@example.test>", from: "a@example.test", subject: "Hello", date: "Thu, 1 Jan 2026 10:00:00 +0000" } }],
      uidFetchBody: async () => new TextEncoder().encode("Subject: Hello\r\nContent-Type: text/plain\r\n\r\nHi there, body text.\r\n"),
    } as any);
    expect(await call(`/${provider}/sync`, {})).toMatchObject({ status: 502, data: { ok: false, error: expect.stringMatching(/changed a moment ago/) } });
    expect(await env.OAUTH_KV.get(key)).toBe(left);
    expect((await env.DB.prepare(`SELECT COUNT(*) n FROM entries WHERE source = ?`).bind(provider).first<{ n: number }>())!.n).toBe(provider === "notion" ? 2 : 1);
  });

  it("a sealed copy that does not read back is removed again, and the plain one stays", async () => {
    await connect();
    await asBefore();
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      const real = prepare(sql);
      if (!/LEFT JOIN app_secrets/.test(sql)) return real;
      return { all: async () => { const got = await real.all<any>(); return { ...got, results: got.results.map((r: any) => ({ ...r, ciphertext: r.ciphertext && "AAAA" })) }; } };
    }) as any;
    await updateIntegration(env, "notion", () => {});
    env.DB.prepare = prepare as any;
    expect(await rows()).toEqual([]);
    expect(await token()).toBe(TOKEN);
  });

  it.each([
    ["plain", () => asBefore()],
    ["sealed", async () => {}],
  ])("an old copy (%s) KV still shows somewhere after a new connect or a disconnect is not used and not written back", async (_name, age) => {
    const change = (r: any) => { r.updatedAt = Date.now(); };
    for (const then of [() => connect("ntn_new_2"), () => call("/notion/disconnect", {})]) {
      await connect();
      await age();
      const old = await kvText();
      expect((await then()).status).toBe(200);
      const now = await kvText();
      await env.OAUTH_KV.put(KEY, old);
      expect(await updateIntegration(env, "notion", change)).toBeNull();
      expect((await sync()).data.error).toMatch(/Try again in a minute/);
      expect(await card()).not.toHaveProperty("connectAgain");
      expect(await kvText()).toBe(old);
      expect(fetched.filter((u) => u.endsWith("/search"))).toEqual([]);
      if (now) { await env.OAUTH_KV.put(KEY, now); expect(await token()).toBe("ntn_new_2"); }
    }
    expect(await rows()).toEqual([]);
  });

  it("a disconnect while an old secret is being sealed, that KV does not show here yet: nothing comes back", async () => {
    await connect();
    await asBefore();
    const old = await kvText();
    beforeSeal(async () => { await call("/notion/disconnect", {}); await env.OAUTH_KV.put(KEY, old); });
    expect(await updateIntegration(env, "notion", () => {})).toBeNull();
    expect(await rows()).toEqual([]);
    expect(await kvText()).toBe(old);
  });

  it("an old record that is still there long after counts again: it asks to connect again and can be written", async () => {
    await connect();
    const old = await kvText();
    await connect("ntn_new_2");
    await env.OAUTH_KV.put(KEY, old);
    minutesLater(11);
    expect(await card()).toMatchObject({ connectAgain: true });
    expect((await sync()).data.error).toMatch(/Connect again/);
    expect(await card()).toMatchObject({ status: "error" });
  });

  it("two moves at once leave one secret that opens", async () => {
    await connect();
    await asBefore();
    await Promise.all([1, 2].map(() => updateIntegration(env, "notion", (r) => { r.updatedAt = Date.now(); })));
    expect(await token()).toBe(TOKEN);
    expect(await kvText()).not.toContain(TOKEN);
  });

  it("a layer change saved while an old secret moves is kept, and a disconnect then is not undone", async () => {
    await connect();
    await asBefore();
    const now = JSON.parse(await kvText());
    beforeSeal(() => env.OAUTH_KV.put(KEY, JSON.stringify({ ...now, config: { ...now.config, mirrorWorkspace: "company" }, updatedAt: 1500 })));
    const saved = await updateIntegration(env, "notion", (r) => { r.lastSyncedAt = 5; });
    expect([saved!.config.mirrorWorkspace, saved!.lastSyncedAt]).toEqual(["company", 5]);
    expect((await loadIntegration(env, "notion"))!.config.mirrorWorkspace).toBe("company");

    await asBefore();
    beforeSeal(() => env.OAUTH_KV.delete(KEY));
    expect(await updateIntegration(env, "notion", () => {})).toBeNull();
    expect(await kvText()).toBeNull();
  });

  it("(a) a connect whose record cannot be written leaves the old connection with its own secret, and no new row", async () => {
    await connect();
    await failedConnect("ntn_b_2");
    expect(await token()).toBe(TOKEN);
    expect(await rows()).toHaveLength(1);
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
  });

  it("(b) a sync never gets the secret of a later connect, nor writes its items into another account's record", async () => {
    await connect();
    const held = (await loadIntegration(env, "notion"))!;
    await connect("ntn_new_2");
    await expect(tokenOf(env, "notion", held)).rejects.toThrow(/Try again/);

    // The whole of it: another account is connected while the first one's sync is reading pages.
    const real = vi.mocked(fetch).getMockImplementation()!;
    let once = false;
    vi.mocked(fetch).mockImplementation(async (input: any, init?: any) => {
      if (String(input).endsWith("/search") && !once) { once = true; expect((await connect("ntn_b_3")).status).toBe(200); }
      return real(input, init);
    });
    await sync();
    const record = (await loadIntegration(env, "notion"))!;
    expect([record.workspaceName, record.itemMap, await token()]).toEqual(["Other", {}, "ntn_b_3"]);
  });

  it("the same account connected again during a sync: the items it saved are kept, so nothing is added twice", async () => {
    await connect();
    const real = vi.mocked(fetch).getMockImplementation()!;
    let once = false;
    vi.mocked(fetch).mockImplementation(async (input: any, init?: any) => {
      if (String(input).endsWith("/search") && !once) { once = true; await connect("ntn_new_2"); }
      return real(input, init);
    });
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
    expect((await sync()).data).toMatchObject({ ok: true, created: 0 });
    expect(await noteCount()).toBe(2);
  });

  it("(c) a disconnect between a connect's two writes wins: the connect says so, and leaves no record without a secret", async () => {
    await connect();
    beforeRecord(() => call("/notion/disconnect", {}));
    expect(await connect("ntn_new_2")).toMatchObject({ status: 409, data: { code: "changed" } });
    expect([await kvText(), await rows()]).toEqual([null, []]);
    expect((await connect("ntn_new_2")).status).toBe(200);
    expect(await token()).toBe("ntn_new_2");
  });

  it("a new secret that is lost for another reason does not take the record and its item map along", async () => {
    await connect();
    await sync();
    beforeRecord(() => env.DB.prepare(`DELETE FROM app_secrets`).run());
    await connect("ntn_new_2");
    expect(await card()).toMatchObject({ connected: true, connectAgain: true, itemCount: 2 });
  });

  it("a disconnect empties every secret of that app, also one no record names", async () => {
    beforeRecord(() => connect("ntn_b_2"));
    await connect();
    expect(await rows()).toHaveLength(2);
    expect((await call("/notion/disconnect", {})).status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  it("a purge that first had to seal an old plain secret removes that one too", async () => {
    await connect();
    await asBefore();
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => ++clock);
    expect((await call("/notion/disconnect", { purge: true })).status).toBe(200);
    expect(await rows()).toEqual([]);
  });

  it("a disconnect that cannot remove the secret says so and stays connected, and pressing again works", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await connect();
    const mend = breakD1(/UPDATE app_secrets/);
    expect(await call("/notion/disconnect", {})).toMatchObject({ status: 503, data: { ok: false } });
    mend();
    expect(await token()).toBe(TOKEN);
    expect((await call("/notion/disconnect", {})).status).toBe(200);
    expect([await kvText(), await rows()]).toEqual([null, []]);
  });

  it("a purge on an old copy of the record stops before anything goes to the trash, on a later page too", async () => {
    await connect();
    await sync();
    const old = await kvText();
    await connect("ntn_new_2");
    await env.OAUTH_KV.put(KEY, old);
    for (const cursor of [undefined, "a"]) {
      expect(await call("/notion/disconnect", { purge: true, cursor })).toMatchObject({ status: 409, data: { code: "changed" } });
      expect([await kvText(), await noteCount(), (await rows()).length]).toEqual([old, 2, 1]);
    }
  });

  it("a purge does not remove a connection made while it ran", async () => {
    await connect();
    await sync();
    const now = JSON.parse(await kvText());
    const other = JSON.stringify({ ...now, credentials: { token: "", secretId: "another" } });
    const prepare = env.DB.prepare.bind(env.DB);
    env.DB.prepare = ((sql: string) => {
      const real = prepare(sql);
      if (!/SELECT id FROM entries_trash WHERE reason/.test(sql)) return real;
      return { bind: (...a: unknown[]) => ({ all: async () => { await env.OAUTH_KV.put(KEY, other); return real.bind(...a).all(); } }) };
    }) as any;
    expect(await call("/notion/disconnect", { purge: true })).toMatchObject({ status: 409, data: { code: "changed" } });
    expect(await kvText()).toBe(other);
    expect(await rows()).toHaveLength(1);
  });

  it("(d) after a connect that failed, an old plain secret moves as itself", async () => {
    await connect();
    await asBefore();
    await failedConnect("ntn_b_2");
    await updateIntegration(env, "notion", () => {});
    expect(await kvText()).not.toContain(TOKEN);
    expect(await token()).toBe(TOKEN);
  });

  it("two connects at once: the last record wins with its own secret, and the other's row goes at the next connect", async () => {
    beforeRecord(() => connect("ntn_b_2"));
    expect((await connect()).status).toBe(200);
    expect([(await loadIntegration(env, "notion"))!.workspaceName, await token()]).toEqual(["Acme", TOKEN]);
    minutesLater(3);
    expect((await connect("ntn_new_2")).status).toBe(200);
    expect(await token()).toBe("ntn_new_2");
    expect(await rows()).toHaveLength(1);
  });

  it("the blank rows of replaced secrets do not pile up, and do not keep a lost key from being replaced", async () => {
    await connect();
    await connect("ntn_new_2");
    minutesLater(11);
    await call("/notion/disconnect", {});
    // The one just disconnected, and the note about plain copies.
    expect((await env.DB.prepare(`SELECT COUNT(*) n FROM app_secrets`).first<{ n: number }>())!.n).toBe(2);
    await loseKey();
    expect((await connect()).status).toBe(200);
    expect(await token()).toBe(TOKEN);
  });

  it("connected again by an older version after a rollback: that newer plain secret is taken over", async () => {
    await connect();
    const now = JSON.parse(await kvText());
    await env.OAUTH_KV.put(KEY, JSON.stringify({ ...now, credentials: { token: "ntn_later_3" }, updatedAt: Date.now() + 1000 }));
    await updateIntegration(env, "notion", () => {});
    expect(await kvText()).not.toContain("ntn_later_3");
    expect(await token()).toBe("ntn_later_3");
  });

  it.each([
    ["the saved keys were reset", async () => { await loseKey(); await resetSettingsKey(env, "u"); }],
    ["the database went back to before it was saved", async () => { await env.DB.prepare(`DELETE FROM app_secrets`).run(); }],
  ])("%s: connect again, with the notes and the item map kept, and connecting again adds nothing twice", async (_name, lose) => {
    await connect();
    await sync();
    await lose();
    expect(await card()).toMatchObject({ connected: true, connectAgain: true, itemCount: 2 });
    fetched = [];
    const res = await sync();
    expect(res.status).toBe(502);
    expect(res.data.error).toMatch(/Connect again/);
    expect(fetched).toEqual([]);
    expect(await noteCount()).toBe(2);
    expect(await card()).toMatchObject({ connected: true, status: "error", connectAgain: true, itemCount: 2 });
    expect((await connect("ntn_new_2")).status).toBe(200);
    expect(await card()).not.toHaveProperty("connectAgain");
    expect((await sync()).data).toMatchObject({ ok: true, created: 0 });
    expect(await noteCount()).toBe(2);
  });

  it("not readable just now (KV fails, or does not show a new key yet) is not called lost", async () => {
    await connect();
    const kv = env.OAUTH_KV;
    for (const answer of [() => Promise.reject(new Error("KV down")), () => Promise.resolve(null)]) {
      resetSettingsKeyCache();
      env = { ...env, OAUTH_KV: { ...kv, get: (k: string, type?: any) => (isSettingsKey(k) ? answer() : kv.get(k, type)) } as any };
      expect(await card()).not.toHaveProperty("connectAgain");
      expect((await sync()).data.error).toMatch(/next sync tries again/);
    }
    env = { ...env, OAUTH_KV: kv };
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
  });

  it("calendar and mail: a sealed secret reaches the provider, and a lost one asks to connect again without asking the provider", async () => {
    const calendar = "https://calendar.google.com/calendar/ical/x/private-abc/basic.ics", mail = JSON.stringify({ email: "a@example.test", appPassword: "app-pw-1" });
    const login = vi.fn(async (..._: string[]) => { throw new Error("stop here"); });
    const imap = vi.spyOn(ImapClient, "connect").mockResolvedValue({ login, close: async () => {}, logout: async () => {} } as any);
    for (const [provider, secret] of [["calendar-google", calendar], ["email-gmail", mail]]) {
      await env.OAUTH_KV.put(`integrations:${provider}`, JSON.stringify({
        provider, authKind: "token", credentials: { token: "", secretId: await saveAppSecret(env, provider, secret, "u") }, config: {}, status: "connected", workspaceName: "x", lastSyncedAt: null, lastSyncError: null,
        itemMap: { a: { entryId: "e1", version: "1" } }, createdAt: 1, updatedAt: 1,
      }));
    }
    await call("/calendar-google/sync", {});
    expect(fetched).toEqual([calendar]);
    await call("/email-gmail/sync", {});
    expect(login).toHaveBeenCalledWith("a@example.test", "app-pw-1");
    fetched = [];
    imap.mockClear();
    await env.DB.prepare(`DELETE FROM app_secrets`).run();
    for (const provider of ["calendar-google", "email-gmail"]) {
      const res = await call(`/${provider}/sync`, {});
      expect(res).toMatchObject({ status: 502, data: { error: expect.stringMatching(/Connect again/) } });
      expect((await call("")).data.integrations.find((i: any) => i.provider === provider)).toMatchObject({ connected: true, connectAgain: true, itemCount: 1 });
    }
    expect(fetched).toEqual([]);
    expect(imap).not.toHaveBeenCalled();
  });

  it("is bound to its app: a row copied to another does not open", async () => {
    await connect();
    const r = await row();
    await env.DB.prepare(`INSERT INTO app_secrets VALUES (?, ?, ?, ?, ?, ?)`).bind(r.name.replace("notion", "calendar-google"), r.ciphertext, r.iv, r.key_id, r.updated_by, r.updated_at).run();
    await expect(tokenOf(env, "calendar-google", (await loadIntegration(env, "notion"))!)).rejects.toThrow(/Connect again/);
  });

  it("a connect that cannot be sealed is refused and leaves the working connection as it was", async () => {
    await connect();
    await asBefore();
    // Another saved value, so the lost key is not simply replaced.
    await saveSetting(env, "RESEND_API_KEY", "re_other", "u");
    await loseKey();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const before = await kvText();
    expect((await connect("ntn_new_2")).status).toBe(409);
    expect(await kvText()).toBe(before);
    expect((await sync()).data).toMatchObject({ ok: true, created: 2 });
  });

  it("a save the key reset overtook lands nothing", async () => {
    await connect();
    await asBefore();
    beforeSeal(() => env.DB.prepare(`UPDATE app_settings_key SET id = 'other'`).run());
    await expect(saveAppSecret(env, "notion", "ntn_new_2", "u")).rejects.toMatchObject({ status: 409 });
    expect(await rows()).toEqual([]);
  });

  describe("an old plain secret moves while the app is disconnected: the disconnect wins", () => {
    /** Connected by an earlier version, and a purge of it stopped halfway: only the hourly run still writes this record. */
    const stopped = async () => {
      await connect();
      await asBefore();
      await env.OAUTH_KV.put(KEY, JSON.stringify({ ...JSON.parse(await kvText()), disconnecting: { purged: 1, skipped: 0 } }));
    };
    const hourly = () => runScheduledIntegrationSync(env);
    const disconnect = async () => expect(await call("/notion/disconnect", {})).toMatchObject({ status: 200, data: { done: true } });
    const nothingLeft = async () => expect([await kvText(), await rows()]).toEqual([null, []]);
    /** Runs `then` once, just before the disconnect blanks the secrets: it began, and has read the record. */
    const beforeRetire = (then: () => Promise<unknown>) => {
      const { prepare, batch } = env.DB;
      let retiring = false;
      env.DB.prepare = ((sql: string) => { retiring ||= /UPDATE app_secrets SET ciphertext = ''/.test(sql); return prepare.call(env.DB, sql); }) as any;
      env.DB.batch = (async (statements: any) => {
        if (retiring) { Object.assign(env.DB, { prepare, batch }); await then(); }
        return batch.call(env.DB, statements);
      }) as any;
    };
    /** Every reading of the clock is later than the one before, as between two requests. */
    const ticking = () => { let clock = Date.now(); vi.spyOn(Date, "now").mockImplementation(() => ++clock); };

    it("disconnected before the secret is sealed", async () => {
      await stopped();
      beforeSeal(disconnect);
      await hourly();
      await nothingLeft();
    });

    it("disconnected after it was sealed and before the record is written", async () => {
      await stopped();
      ticking();
      beforeRecord(disconnect);
      await hourly();
      await nothingLeft();
    });

    it("the whole move happens inside the disconnect", async () => {
      await stopped();
      ticking();
      let moved = "";
      beforeRetire(async () => { await hourly(); moved = await kvText(); });
      await disconnect();
      expect(moved).toContain("secretId");
      await nothingLeft();
    });

    it("the disconnect began first, and ends between the seal and the record", async () => {
      await stopped();
      ticking();
      let sealed!: () => void, go!: () => void;
      const isSealed = new Promise<void>((r) => { sealed = r; }), mayGo = new Promise<void>((r) => { go = r; });
      let move!: Promise<void>;
      beforeRetire(async () => { beforeRecord(async () => { sealed(); await mayGo; }); move = hourly(); await isSealed; });
      await disconnect();
      expect(move).toBeDefined();
      go();
      await move;
      await nothingLeft();
    });

    it("the secret cannot be sealed, and the disconnect comes before the record is written: the plain one does not come back", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await stopped();
      const mend = breakD1(/INSERT INTO app_secrets[^;]*SELECT/);
      beforeRecord(async () => { mend(); await disconnect(); });
      await hourly();
      await nothingLeft();
    });

    it.each([["the hourly run", hourly], ["a sync", sync], ["another write", () => updateIntegration(env, "notion", (r) => { r.updatedAt = Date.now(); })]])("the disconnect was cut off before the record went: %s long after seals nothing and uses nothing, and the card asks to connect again", async (_name, then) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await connect();
      await sync();
      await asBefore();
      if (then === hourly) await env.OAUTH_KV.put(KEY, JSON.stringify({ ...JSON.parse(await kvText()), disconnecting: { purged: 1, skipped: 0 } }));
      const { delete: remove } = env.OAUTH_KV;
      env.OAUTH_KV.delete = (async () => { throw new Error("cut off"); }) as any;
      await call("/notion/disconnect", {}).catch(() => {});
      env.OAUTH_KV.delete = remove;
      expect(await kvText()).toContain(TOKEN);
      minutesLater(120);
      fetched = [];
      await then();
      expect(fetched).toEqual([]);
      expect(await kvText()).not.toContain(TOKEN);
      expect(await rows()).toEqual([]);
      expect(await card()).toMatchObject({ connected: true, connectAgain: true, itemCount: 2 });
      await disconnect();
      await nothingLeft();
    });

    // shortcut: KV has no compare-and-set, so the record written here is still the old one: the person connects once more.
    it("the secret of a new connect that comes at the very write of the record is not removed", async () => {
      await connect();
      await asBefore();
      beforeRecord(() => connect("ntn_new_2"));
      await updateIntegration(env, "notion", () => {});
      expect(await kvText()).not.toBeNull();
      expect((await rows()).length).toBe(2);
    });
  });
});
