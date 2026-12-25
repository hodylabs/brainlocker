/** Automatic updates (src/routes/automatic-updates.ts): who may switch them, and the question that anybody may ask. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { resetDatabaseInit } from "../../src/db/init";
import { createSession } from "../../src/lib/session";
import { createMember } from "../../src/lib/team-admin";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

let w: NotifyWorld;
const pending: Promise<unknown>[] = [];
const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;
const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
  const res = await worker.fetch(new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), w.env, ctx);
  await Promise.allSettled(pending.splice(0));
  return res;
};
const owner = () => ({ Authorization: `Bearer ${w.env.AUTH_TOKEN}` });
const ask = async () => (await call("GET", "/automatic-updates")).text();
const turn = (on: unknown, headers = owner()) => call("POST", "/automatic-updates/switch", headers, { on });
const status = async () => (await call("GET", "/automatic-updates/status", owner())).json() as Promise<any>;
const rows = () => w.rows(`SELECT name, value, updated_at FROM sign_in_state WHERE name LIKE 'AUTOMATIC_UPDATES%' ORDER BY name`);
const events = async () => (await w.rows(`SELECT event FROM admin_events WHERE event LIKE 'automatic_%' ORDER BY created_at, rowid`)).map((r: any) => r.event);

beforeEach(async () => {
  w = await makeNotifyWorld();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await w.sqlite.close(); });

describe("the question", () => {
  it("answers off until the owner turns it on, with the word alone", async () => {
    const res = await call("GET", "/automatic-updates");
    expect([res.status, await res.text(), res.headers.get("Content-Type"), res.headers.get("Cache-Control")]).toEqual([200, "off", "text/plain; charset=utf-8", "no-store"]);
    await turn(true);
    expect(await ask()).toBe("on");
    await turn(false);
    expect(await ask()).toBe("off");
  });

  it("writes once a day, however often anybody asks", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 11, 22, 4, 23) });
    expect((await status()).lastAsked).toBeNull();
    for (let i = 0; i < 3; i++) { await ask(); vi.setSystemTime(Date.now() + 60_000); }
    expect(await rows()).toEqual([{ name: "AUTOMATIC_UPDATES_ASKED", value: "", updated_at: Date.UTC(2026, 11, 22, 4, 23) }]);
    vi.setSystemTime(Date.UTC(2026, 11, 23, 0, 1));
    await ask();
    expect((await status()).lastAsked).toBe(Date.UTC(2026, 11, 23, 0, 1));
  });

  it("answers off when the setting cannot be read", async () => {
    await turn(true);
    resetDatabaseInit();
    vi.spyOn(w.env.DB, "prepare").mockImplementation(() => { throw new Error("D1 is down"); });
    const res = await call("GET", "/automatic-updates");
    expect([res.status, await res.text()]).toEqual([200, "off"]);
  });
});

describe("the switch", () => {
  it("is the owner's, by AUTH_TOKEN or their own session, and nobody else's", async () => {
    const admin = await createMember(w.env, { name: "Ada", role: "admin" });
    for (const [headers, code] of [[{}, 401], [{ Authorization: "Bearer nope" }, 401], [{ Authorization: `Bearer ${admin.token}` }, 403]] as const) {
      expect((await turn(true, headers as any)).status).toBe(code);
      expect((await call("GET", "/automatic-updates/status", headers)).status).toBe(code);
    }
    expect(await rows()).toEqual([]);
    Object.assign(w.env, OIDC_ENV);
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 'owner-sub', ?, 0)`, w.roots.ownerUserId);
    const cookie = (await createSession(w.env, w.roots.ownerUserId, "oidc"))!.cookie.split(";")[0];
    // Another site can make a browser send the cookie, not the header, and not our Origin.
    expect((await turn(true, { Cookie: cookie, "X-SB-Session": "1", Origin: "https://evil.example" } as any)).status).toBe(403);
    expect((await turn(true, { Cookie: cookie } as any)).status).toBe(403);
    expect((await turn(true, { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" } as any)).status).toBe(200);
    expect(await ask()).toBe("on");
  });

  it("takes only true or false, and is in the activity log once for each change", async () => {
    for (const bad of ["on", 1, null, undefined]) expect((await turn(bad)).status).toBe(400);
    await turn(false);
    await turn(true);
    await turn(true);
    await turn(false);
    expect(await events()).toEqual(["automatic_updates_on", "automatic_updates_off"]);
    expect(await (await turn(true)).json()).toEqual({ ok: true, on: true, lastAsked: null, copy: null, added: false });
  });
});

describe("the copy on GitHub", () => {
  const save = (body: unknown, headers = owner()) => call("POST", "/automatic-updates/copy", headers, body);

  it("is kept for the owner alone, and logged without its address when it changes", async () => {
    const admin = await createMember(w.env, { name: "Ada", role: "admin" });
    expect((await save({ copy: "me/brain", added: false }, { Authorization: `Bearer ${admin.token}` })).status).toBe(403);
    expect((await save({ copy: "me/brain", added: false }, {} as any)).status).toBe(401);
    expect(await status()).toMatchObject({ copy: null, added: false });
    expect(await (await save({ copy: "me/brain", added: false })).json()).toMatchObject({ ok: true, on: false, copy: "me/brain", added: false });
    await save({ copy: "me/brain", added: true });
    expect(await status()).toMatchObject({ copy: "me/brain", added: true });
    await save({ copy: "me_corp/my.brain-2", added: false });
    expect(await status()).toMatchObject({ copy: "me_corp/my.brain-2", added: false });
    expect(await w.rows(`SELECT event, payload FROM admin_events WHERE event = 'update_copy_saved'`)).toHaveLength(2);
    expect(JSON.stringify(await w.rows(`SELECT * FROM admin_events`))).not.toMatch(/me\/brain|me_corp/);
    expect(await ask()).toBe("off");
  });

  it("takes OWNER/REPO and nothing that could lead anywhere else, and asks GitHub nothing", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    for (const copy of ["", "HodyLabs/brainlocker", "me", "me/", "/brain", "me/..", "me/.", "../x", "me/a/b", "me/a b", "me/a?x", "me/a#x", "me/a%2f", "-me/a", "https://github.com/me/a", "me/a\n", `${"a".repeat(40)}/b`, `a/${"b".repeat(101)}`, 5, null]) {
      expect((await save({ copy, added: true })).status, String(copy)).toBe(400);
    }
    for (const body of [{ copy: "me/a" }, { copy: "me/a", added: "yes" }, null]) expect((await save(body)).status).toBe(400);
    expect((await save({ copy: "me/a", added: true })).status).toBe(200);
    expect(await status()).toMatchObject({ copy: "me/a", added: true });
    expect(fetch).not.toHaveBeenCalled();
  });
});
