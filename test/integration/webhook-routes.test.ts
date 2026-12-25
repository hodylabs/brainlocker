/** /team/webhooks over the real Worker: who may manage a team's webhooks, what is accepted, and what is never said back. */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainOutbox } from "../../src/notify/outbox";
import { MAX_WEBHOOKS_PER_TEAM } from "../../src/constants";
import { KEY_CHANGED, resetSettingsKeyCache } from "../../src/settings/secrets";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const ADDRESS = "https://hooks.example.com/secret-path?sig=SECRET-SIG";
let w: ApprovalTeam;
let olga: Person;
let fetchSpy: ReturnType<typeof vi.fn>;
const logs: unknown[][] = [];

beforeEach(async () => {
  w = await makeApprovalTeam();
  (w.env as any).NOTIFY_KEY = "k".repeat(43);
  olga = await w.person("Olga", "owner");
  fetchSpy = vi.fn(async () => new Response("ANSWER-BODY", { status: 202 }));
  vi.stubGlobal("fetch", fetchSpy);
  logs.length = 0;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args); });
});
afterEach(async () => { await w.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const add = (who: { token: string }, over: Record<string, unknown> = {}) =>
  w.rest(who, "POST", "/team/webhooks", { team: w.team, format: "generic", name: "Build channel", url: ADDRESS, ...over });
const list = (who: { token: string }, team = w.team) => w.rest(who, "GET", `/team/webhooks?team=${team}`);
const remove = (who: { token: string }, id: string, team = w.team) => w.rest(who, "DELETE", `/team/webhooks?team=${team}&id=${id}`);
const test = (who: { token: string }, id: string, team = w.team) => w.rest(who, "POST", "/team/webhooks/test", { team, id });
const stored = () => w.rows(`SELECT * FROM team_webhooks`);

describe("who may", () => {
  it("only an owner of that team: list, add, test and remove", async () => {
    const { id } = (await add(olga)).body.webhook;
    const outsider = await w.person("Ada");
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, outsider.id);
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, outsider.id, w.team);
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-b', 'company', 'B', 1)`);
    await w.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, 'ws-b', 'owner', 1)`, outsider.id);
    fetchSpy.mockClear();
    // Someone on the team hears that it is for its owners; an admin or an owner from elsewhere, that there is no such team.
    for (const [who, status] of [[w.sam, 403], [w.gina, 403], [outsider, 404]] as const) {
      for (const act of [() => list(who), () => add(who), () => test(who, id), () => remove(who, id)]) expect((await act()).status, who.name).toBe(status);
    }
    expect((await list(outsider)).body).toEqual((await list(olga, "nope")).body);
    // Another team's webhook cannot be reached through one's own team.
    expect((await test(outsider, id, "ws-b")).status).toBe(404);
    expect((await remove(outsider, id, "ws-b")).status).toBe(404);
    expect(await stored()).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await remove(olga, id)).body).toEqual({ ok: true });
    expect(await stored()).toEqual([]);
  });

  it("an owner who loses the role meanwhile adds and removes nothing: the write asks again", async () => {
    const { id } = (await add(olga)).body.webhook;
    const { addWebhook, removeWebhook } = await import("../../src/notify/team-webhooks");
    await w.setRole(olga, "member");
    await expect(addWebhook(w.env, w.team, olga.id, { format: "generic", name: "x", url: ADDRESS })).rejects.toMatchObject({ status: 404 });
    await expect(removeWebhook(w.env, w.team, olga.id, id)).rejects.toMatchObject({ status: 404 });
    expect(await stored()).toHaveLength(1);
  });

  it("whoever owns the team later can remove it, also when its creator and every owner left", async () => {
    const one = (await add(olga)).body.webhook.id;
    const two = (await add(olga)).body.webhook.id;
    const next = await w.person("Nia", "owner");
    await w.rest(w.admin, "POST", "/team/members/remove", { id: olga.id });
    expect((await list(next)).body.webhooks).toHaveLength(2);
    expect((await remove(next, one)).status).toBe(200);
    for (const gone of [next, w.admin]) await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, gone.id, w.team);
    expect((await remove(w.admin, two)).status).toBe(404);
    expect((await w.signedIn(w.admin, "POST", "/team/workspaces/members", { team: w.team, id: w.admin.id })).status).toBe(200);
    expect((await remove(w.admin, two)).status).toBe(200);
  });
});

describe("adding", () => {
  it.each([[true], [false]])("a settings key replaced between sealing and saving, with NOTIFY_KEY: %s", async (own) => {
    if (!own) delete (w.env as any).NOTIFY_KEY;
    resetSettingsKeyCache();
    expect((await add(olga)).status).toBe(201);
    await w.run(`DELETE FROM team_webhooks`);
    // Another isolate replaces it just before this one's row is written.
    const db = w.env.DB as any;
    const { prepare, batch } = db;
    let saving = false;
    db.prepare = (sql: string) => { saving ||= sql.includes("INSERT INTO team_webhooks"); return prepare(sql); };
    db.batch = async (list: unknown[]) => {
      if (saving) await prepare(`UPDATE app_settings_key SET id = 'replaced-elsewhere'`).run();
      return batch(list);
    };
    const out = await add(olga);
    Object.assign(db, { prepare, batch });
    // What NOTIFY_KEY seals does not depend on that key.
    expect([out.status, out.body.error, (await stored()).length]).toEqual(own ? [201, undefined, 1] : [409, KEY_CHANGED, 0]);
  });

  it("answers with the format, the name and the host, and a signing key only for your own service, once", async () => {
    const own = await add(olga);
    expect(own.status).toBe(201);
    expect(own.body).toEqual({ ok: true, webhook: { id: expect.any(String), format: "generic", name: "Build channel", host: "hooks.example.com", last: null }, signing_key: expect.stringMatching(/^[\w-]{43}$/) });
    const chat = await add(olga, { format: "google_chat", url: "https://chat.googleapis.com/v1/spaces/A/messages?key=K&token=T", name: " " });
    expect(chat.body).toEqual({ ok: true, webhook: { id: expect.any(String), format: "google_chat", name: "chat.googleapis.com", host: "chat.googleapis.com", last: null } });
    const shown = (await list(olga)).body;
    expect(shown).toEqual({ ok: true, ready: true, webhooks: [own.body.webhook, chat.body.webhook] });
    // The key it gave out is the one it signs with.
    await test(olga, own.body.webhook.id);
    const { body, headers } = fetchSpy.mock.calls[0][1];
    expect(headers["X-SB-Signature"]).toBe(createHmac("sha256", own.body.signing_key).update(`${headers["X-SB-Timestamp"]}.${body}`).digest("hex"));
  });

  it.each([
    ["generic", "http://hooks.example.com/SECRET-SIG"], ["generic", "https://127.0.0.1/SECRET-SIG"], ["generic", "https://0x7f.1/SECRET-SIG"], ["generic", "https://[::1]/SECRET-SIG"],
    ["generic", "https://localhost/SECRET-SIG"], ["generic", "https://brain.internal/SECRET-SIG"], ["generic", "https://10.0.0.1.nip.io/SECRET-SIG"], ["generic", "https://u:SECRET-SIG@hooks.example.com/"], ["generic", "SECRET-SIG"],
    ["teams", ADDRESS], ["teams", "https://logic.azure.com.evil.example/SECRET-SIG"], ["teams", "https://evillogic.azure.com.example.com/SECRET-SIG"],
    ["google_chat", "https://chat.googleapis.com.evil.example/SECRET-SIG"], ["google_chat", "https://storage.googleapis.com/SECRET-SIG"], ["discord", "https://notdiscord.com/SECRET-SIG"],
  ])("refuses a %s address it may not post to, and does not repeat it: %s", async (format, url) => {
    const out = await add(olga, { format, url });
    expect(out.status).toBe(400);
    expect(out.body.error).toMatch(/address/);
    expect(JSON.stringify([out.body, logs])).not.toContain("SECRET-SIG");
    expect(await stored()).toEqual([]);
  });

  it.each([
    ["teams", "https://default0a1b.2c.environment.api.powerplatform.com:443/powerautomate/automations/direct/workflows/x/triggers/manual/paths/invoke?sig=s"],
    ["teams", "https://prod-12.westus.logic.azure.com/workflows/x"], ["teams", "https://prod-1.usgovtexas.logic.azure.us/workflows/x"],
    ["google_chat", "https://chat.googleapis.com/v1/spaces/A/messages?key=K"], ["discord", "https://discord.com/api/webhooks/1/x"], ["discord", "https://ptb.discord.com/api/webhooks/1/x"],
  ])("accepts a real %s address: %s", async (format, url) => {
    expect((await add(olga, { format, url })).status).toBe(201);
  });

  it("refuses a format it does not know, an address that is missing, and a name that holds a key", async () => {
    for (const over of [{ format: "slack" }, { format: undefined }, { url: undefined }, { url: 5 }, { team: undefined }]) expect((await add(olga, over)).status).toBe(400);
    expect((await add(olga, { name: ["AKIA", "ZZTESTZZ", "QQSAMPLE"].join("") })).status).toBe(422);
    expect((await w.send("POST", "/team/webhooks", { Authorization: `Bearer ${olga.token}` })).status).toBe(400);
    expect(await stored()).toEqual([]);
  });

  it("stops at the limit, also for requests that arrive together", async () => {
    const all = await Promise.all(Array.from({ length: MAX_WEBHOOKS_PER_TEAM + 3 }, () => add(olga)));
    expect(all.filter(r => r.status === 201)).toHaveLength(MAX_WEBHOOKS_PER_TEAM);
    expect(all.find(r => r.status !== 201)).toMatchObject({ status: 400, body: { error: expect.stringContaining(String(MAX_WEBHOOKS_PER_TEAM)) } });
    expect(await stored()).toHaveLength(MAX_WEBHOOKS_PER_TEAM);
  });

  it("without NOTIFY_KEY is added and sent all the same, and the list says it is ready", async () => {
    (w.env as any).NOTIFY_KEY = undefined;
    const added = await add(olga);
    expect(added.status).toBe(201);
    expect((await list(olga)).body).toMatchObject({ ok: true, ready: true, webhooks: [{ id: added.body.webhook.id }] });
    expect(JSON.stringify(await stored())).not.toContain("SECRET-SIG");
    expect((await test(olga, added.body.webhook.id)).body).toEqual({ ok: true });
    expect(fetchSpy.mock.calls[0][0]).toBe(ADDRESS);
  });
});

describe("testing", () => {
  it("sends one message that says it is a test, and tells the real answer", async () => {
    const { id } = (await add(olga)).body.webhook;
    expect((await test(olga, id)).body).toEqual({ ok: true });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toMatchObject({ type: "test", text: expect.stringContaining("test"), teamName: "Company" });
    expect((await list(olga)).body.webhooks[0].last).toEqual({ ok: true, at: expect.any(Number) });
    expect((await test(olga, id)).status).toBe(429);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    fetchSpy.mockImplementation(async () => new Response("ANSWER-BODY", { status: 302, headers: { Location: "https://evil.example/" } }));
    expect(await test(olga, id)).toMatchObject({ status: 502, body: { ok: false, error: "HTTP 302" } });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1][1].redirect).toBe("manual");
    expect((await list(olga)).body.webhooks[0].last).toEqual({ ok: false, error: "HTTP 302", at: expect.any(Number) });
    // A test is not a notice someone missed.
    expect((await w.rest(olga, "GET", "/notifications/failures")).body.failures).toEqual([]);
  });
});

describe("the last result", () => {
  it("is that of the newest real notice, also while it is still tried again", async () => {
    await add(olga);
    fetchSpy.mockImplementation(async () => new Response(null, { status: 503 }));
    await w.rest(w.sam, "POST", "/share", { id: await w.seed(w.sam) });
    expect((await list(olga)).body.webhooks[0].last).toEqual({ ok: false, error: "HTTP 503", at: expect.any(Number) });
    fetchSpy.mockImplementation(async () => new Response(null, { status: 200 }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_600_000);
    await drainOutbox(w.env, { fetchesLeft: 50 });
    expect((await list(olga)).body.webhooks[0].last).toMatchObject({ ok: true });
  });
});

describe("the record of it", () => {
  it("names the team, the format and the host, for admins on that team; the address is nowhere", async () => {
    const { id } = (await add(olga)).body.webhook;
    await test(olga, id);
    await remove(olga, id);
    const events = await w.rows(`SELECT event, actor_id, workspace_id, payload FROM admin_events WHERE event LIKE 'team_webhook%' ORDER BY rowid`);
    expect(events.map(e => [e.event, e.actor_id, e.workspace_id, JSON.parse(e.payload)])).toEqual(
      ["team_webhook_added", "team_webhook_removed"].map(event => [event, olga.id, w.team, { teamId: w.team, webhookId: id, format: "generic", host: "hooks.example.com" }]));
    expect(JSON.stringify((await w.rest(w.admin, "GET", "/team/activity")).body)).toContain("team_webhook_added");
    const everything = JSON.stringify([await w.rows(`SELECT * FROM admin_events`), await w.rows(`SELECT * FROM notification_outbox`), logs]);
    expect(everything).not.toMatch(/secret-path|SECRET-SIG|ANSWER-BODY/);
  });
});
