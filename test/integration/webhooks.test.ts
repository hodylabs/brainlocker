/** Team webhooks through the queue: src/notify/webhooks.ts. Every send is faked. */
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainOutbox, enqueueNotice } from "../../src/notify/outbox";
import { sealWebhook, type WebhookFormat } from "../../src/notify/webhooks";
import { makeNotifyWorld, TEAM_B, type NotifyWorld } from "../helpers/notify-env";

const ADDRESS = "https://hooks.example.com/secret-path?sig=SECRET-SIG";
const SIGNING_KEY = "SIGNING-KEY";
const HOUR = 3_600_000;

let w: NotifyWorld;
let team: string;
let fetchSpy: ReturnType<typeof vi.fn>;
const logs: unknown[][] = [];

async function addHook(id: string, format: WebhookFormat = "generic", teamId = team, url = ADDRESS) {
  const sealed = await sealWebhook(w.env, id, { url, signingKey: SIGNING_KEY });
  await w.run(
    `INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
    id, teamId, format, sealed.url_sealed, sealed.url_hint, sealed.signing_key_sealed, w.ada.userId);
}
const ask = () => enqueueNotice(w.env, { type: "approval_waiting", teamId: team, teamName: "Company", count: 1, requesterName: "Dana", url: "" }, { teamId: team });
const drain = () => drainOutbox(w.env, { fetchesLeft: 50 });
const hookRows = () => w.rows(`SELECT status, attempts, last_error FROM notification_outbox WHERE channel = 'webhook'`);

beforeEach(async () => {
  w = await makeNotifyWorld({ NOTIFY_KEY: "k".repeat(43) });
  team = w.roots.companyWorkspaceId;
  fetchSpy = vi.fn(async () => new Response("RESPONSE-BODY", { status: 202 }));
  vi.stubGlobal("fetch", fetchSpy);
  logs.length = 0;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args); });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("sending to a team's webhooks", () => {
  it("sends a waiting request to that team's webhooks only, signed for generic", async () => {
    await addHook("h1"); await addHook("h2", "discord", team, "https://discord.com/api/webhooks/1/x"); await addHook("other", "generic", TEAM_B);
    await ask();
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    const calls = fetchSpy.mock.calls.map(([url, init]) => ({ url, init, body: JSON.parse(init.body) }));
    const generic = calls.find(c => c.body.type === "approval_waiting")!;
    const discord = calls.find(c => c.body.content)!;
    expect(generic.url).toBe(ADDRESS);
    expect(generic.init).toMatchObject({ method: "POST", redirect: "manual", signal: expect.any(AbortSignal) });
    const stamp = generic.init.headers["X-SB-Timestamp"];
    expect(Math.abs(Number(stamp) - Date.now() / 1000)).toBeLessThan(60);
    expect(generic.init.headers["X-SB-Signature"]).toBe(createHmac("sha256", SIGNING_KEY).update(`${stamp}.${generic.init.body}`).digest("hex"));
    expect(discord.init.headers["X-SB-Signature"]).toBeUndefined();
    const ids = (await w.rows(`SELECT id FROM notification_outbox WHERE channel = 'webhook'`)).map(r => r.id);
    expect(ids).toContain(generic.init.headers["X-SB-Delivery"]);
  });

  it("does not send an author's result to a webhook", async () => {
    await addHook("h1");
    await enqueueNotice(w.env, { type: "approval_result", teamId: team, requestId: "r", teamName: "Company", result: "approved", url: "" }, { userIds: [w.dana.userId] });
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([[429, true], [500, true], [503, true], [400, false], [404, false], [302, false]])("an answer of %i retries: %s", async (status, retries) => {
    fetchSpy.mockImplementation(async () => new Response(null, { status, headers: { Location: "https://other.example/" } }));
    await addHook("h1"); await ask(); await drain();
    expect(await hookRows()).toEqual([{ status: retries ? "pending" : "failed", attempts: 1, last_error: `HTTP ${status}` }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("a slow webhook is cut off and tried again", async () => {
    fetchSpy.mockImplementation(async () => { throw new DOMException(`timed out ${ADDRESS}`, "TimeoutError"); });
    await addHook("h1"); await ask(); await drain();
    expect(await hookRows()).toEqual([{ status: "pending", attempts: 1, last_error: "No answer" }]);
  });

  it("drops the delivery when the webhook was deleted or belongs to another team by then", async () => {
    await addHook("h1"); await addHook("h2"); await ask();
    await drainOutbox(w.env, { fetchesLeft: 0 });
    await w.run(`DELETE FROM team_webhooks WHERE id = 'h1'`);
    await w.run(`UPDATE team_webhooks SET team_id = ? WHERE id = 'h2'`, TEAM_B);
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await hookRows()).map(r => r.status)).toEqual(["dropped", "dropped"]);
  });

  it("says what is wrong when the key is missing or a sealed address was copied from another row", async () => {
    await addHook("h1"); await addHook("h2", "generic", team, "https://two.example.com/");
    await w.run(`UPDATE team_webhooks SET url_sealed = (SELECT url_sealed FROM team_webhooks WHERE id = 'h1') WHERE id = 'h2'`);
    await w.run(`DELETE FROM team_webhooks WHERE id = 'h1'`);
    await ask(); await drain();
    expect((await hookRows())[0]).toMatchObject({ status: "failed", last_error: expect.stringContaining("cannot be read") });
    w.env.NOTIFY_KEY = undefined;
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
    await ask(); await drain();
    expect((await hookRows())[1]).toMatchObject({ status: "failed", last_error: expect.stringContaining("NOTIFY_KEY") });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("deleting a team deletes its webhooks, whoever deletes it", async () => {
    await addHook("h1"); await addHook("other", "generic", TEAM_B);
    await w.run(`DELETE FROM workspaces WHERE id = ?`, TEAM_B);
    expect(await w.rows(`SELECT id FROM team_webhooks`)).toEqual([{ id: "h1" }]);
  });

  it("checks the address again before sending", async () => {
    await addHook("h1");
    const { seal } = await import("../../src/notify/secret-box");
    await w.run(`UPDATE team_webhooks SET url_sealed = ? WHERE id = 'h1'`, await seal(w.env, "https://127.0.0.1/", "h1:url"));
    await ask(); await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await hookRows())[0].status).toBe("failed");
  });

  it("keeps the address, the signing key and the answer out of the database and the logs", async () => {
    fetchSpy.mockImplementation(async () => new Response("RESPONSE-BODY", { status: 500 }));
    await addHook("h1"); await ask(); await drain();
    const everything = JSON.stringify([await w.rows(`SELECT * FROM team_webhooks`), await w.rows(`SELECT * FROM notification_outbox`), logs]);
    expect(everything).not.toMatch(/secret-path|SECRET-SIG|SIGNING-KEY|RESPONSE-BODY/);
    expect((await w.rows(`SELECT url_hint FROM team_webhooks`))[0].url_hint).toBe("hooks.example.com");
  });
});
