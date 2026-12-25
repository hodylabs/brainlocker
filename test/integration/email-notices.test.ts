/** Email through the queue, and the two email routes. Every send is faked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { drainOutbox, enqueueNotice } from "../../src/notify/outbox";
import { visitNotice } from "../../src/people/lockers";
import { createSession } from "../../src/lib/session";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { makeNotifyWorld, type NotifyWorld } from "../helpers/notify-env";

const KEY = "re_SECRETSECRET";
let w: NotifyWorld;
let team: string;
let fetchSpy: ReturnType<typeof vi.fn>;
const logs: unknown[][] = [];

const setup = (settings: Record<string, string> = { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.com" }) =>
  w.env.OAUTH_KV.put("config:overrides", JSON.stringify(settings));
const ask = () => enqueueNotice(w.env, { type: "approval_waiting", teamId: team, teamName: "Company", count: 1, requesterName: "Dana", url: "" }, { teamId: team });
const drain = () => drainOutbox(w.env, { fetchesLeft: 50 });
const recipients = () => fetchSpy.mock.calls.map(([, init]) => JSON.parse(init.body).to[0]).sort();
const rows = () => w.rows(`SELECT status, last_error FROM notification_outbox WHERE channel = 'email'`);
const call = (method: string, path: string, token: string, body?: unknown) => worker.fetch(
  new Request(`http://localhost${path}`, { method, headers: { Authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }),
  w.env, { waitUntil: () => {} } as unknown as ExecutionContext);

beforeEach(async () => {
  w = await makeNotifyWorld({ RESEND_API_KEY: KEY });
  team = w.roots.companyWorkspaceId;
  fetchSpy = vi.fn(async () => new Response(JSON.stringify({ id: "x" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
  logs.length = 0;
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logs.push(args); });
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("email notices", () => {
  it("go to approvers who have an address: the owner has none and is skipped", async () => {
    await setup(); await ask();
    expect(await drain()).toEqual({ sent: 1, failed: 0 });
    expect(recipients()).toEqual(["ada@example.com"]);
    const [row] = await w.rows(`SELECT target FROM notification_outbox WHERE channel = 'email'`);
    expect(row.target).toBe(w.ada.userId);
  });

  it("tell everybody else in a locker that the owner joined it", async () => {
    await setup();
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, w.roots.ownerUserId);
    await w.run(`UPDATE users SET email = 'dana@example.com' WHERE id = ?`, w.dana.userId);
    await w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES ('in', ?1, ?1, ?2, 'owner_joined_locker', '{}', 1)`, w.roots.ownerUserId, team);
    await w.env.DB.batch([await visitNotice(w.env, "in")]);
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    expect(recipients()).toEqual(["ada@example.com", "dana@example.com"]);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body).subject).toMatch(/^The owner of this Brain Locker can now read /);
  });

  it("do nothing while email is off", async () => {
    await ask(); await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it("stop for someone who turned them off, even for one already queued", async () => {
    await setup(); await ask();
    await drainOutbox(w.env, { fetchesLeft: 0 });
    expect((await call("POST", "/notifications/me", w.ada.token, { email: false })).status).toBe(200);
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await rows()).toEqual([{ status: "dropped", last_error: null }]);
  });

  it("repeat the same body and key on a retry, so the provider can recognise it", async () => {
    await setup();
    fetchSpy.mockImplementationOnce(async () => new Response("{}", { status: 503 }));
    await ask(); await drain();
    await w.run(`UPDATE workspaces SET name = 'Renamed' WHERE id = ?`, team);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3_600_000);
    await drain();
    const [first, second] = fetchSpy.mock.calls.map(([, init]) => [init.headers["Idempotency-Key"], init.body]);
    expect(second).toEqual(first);
  });

  it("never write a key to the queue, the logs or the settings, even when the provider repeats it", async () => {
    await setup();
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ name: "validation_error", message: KEY }), { status: 403 }));
    await ask(); await drain();
    const config = await (await call("GET", "/config", w.ada.token)).text();
    expect(JSON.stringify([await w.rows(`SELECT * FROM notification_outbox`), logs, config])).not.toContain(KEY);
    expect(config).toContain("EMAIL_PROVIDER");
  });
});

describe("/notifications/me", () => {
  it("reads and sets only the caller's own choice", async () => {
    expect(await (await call("GET", "/notifications/me", w.dana.token)).json()).toMatchObject({ ok: true, email: true });
    expect(await (await call("POST", "/notifications/me", w.dana.token, { email: false, id: w.ada.userId })).json()).toEqual({ ok: true, email: false });
    expect(await (await call("GET", "/notifications/me", w.dana.token)).json()).toMatchObject({ ok: true, email: false });
    expect(await (await call("GET", "/notifications/me", w.ada.token)).json()).toMatchObject({ ok: true, email: true });
  });
  it.each([[{}], [{ email: "no" }], [null]])("refuses %j", async (body) => {
    expect((await call("POST", "/notifications/me", w.dana.token, body)).status).toBe(400);
  });
  it("needs a token", async () => { expect((await call("GET", "/notifications/me", "nope")).status).toBe(401); });
});

describe("POST /notifications/email/test", () => {
  it("emails the admin who asked and nobody the request names", async () => {
    await setup();
    expect((await call("POST", "/notifications/email/test", w.ada.token, { to: "someone@example.com", id: w.dana.userId })).status).toBe(200);
    expect(recipients()).toEqual(["ada@example.com"]);
  });
  it("is for admins, with email on and an address of their own", async () => {
    expect((await call("POST", "/notifications/email/test", w.dana.token)).status).toBe(403);
    expect((await call("POST", "/notifications/email/test", w.ada.token)).status).toBe(400);
    await setup();
    expect((await call("POST", "/notifications/email/test", "test-token")).status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it("sends one a minute to each person", async () => {
    await setup();
    await w.run(`UPDATE users SET email = 'owner@example.com' WHERE id = ?`, w.roots.ownerUserId);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const ask = async (token: string) => (await call("POST", "/notifications/email/test", token)).status;
    expect([await ask(w.ada.token), await ask(w.ada.token), await ask("test-token")]).toEqual([200, 429, 200]);
    clock.mockReturnValue(now + 60_000);
    expect(await ask(w.ada.token)).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
  it("works from a signed-in dashboard session, and not from another site's page", async () => {
    await setup();
    Object.assign(w.env, OIDC_ENV);
    await w.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', 's', ?, 0)`, w.ada.userId);
    const { cookie } = (await createSession(w.env, w.ada.userId, "oidc"))!;
    const post = (headers: Record<string, string>) => worker.fetch(
      new Request("http://localhost/notifications/email/test", { method: "POST", headers: { Cookie: cookie.split(";")[0], ...headers } }),
      w.env, { waitUntil: () => {} } as unknown as ExecutionContext);
    expect((await post({ Origin: "https://evil.example" })).status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect((await post({ Origin: "http://localhost", "X-SB-Session": "1" })).status).toBe(200);
    expect(recipients()).toEqual(["ada@example.com"]);
  });
  it("answers with the provider's real result", async () => {
    await setup();
    fetchSpy.mockImplementation(async () => new Response(JSON.stringify({ name: "validation_error" }), { status: 403 }));
    const res = await call("POST", "/notifications/email/test", w.ada.token);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ ok: false, error: "Resend: validation_error (HTTP 403)", code: "test_failed" });
  });
});

describe("what the dashboard asks", () => {
  const get = async (path: string, token: string) => { const r = await call("GET", path, token); return { status: r.status, body: await r.json() as any }; };
  it("names the secret each provider still needs, to admins only, and never a value", async () => {
    expect((await get("/notifications/email", w.dana.token)).status).toBe(403);
    expect((await get("/notifications/email", w.ada.token)).body).toEqual({ ok: true, missing: { resend: null, smtp2go: "SMTP2GO_API_KEY", cloudflare: "EMAIL" } });
    (w.env as any).RESEND_API_KEY = " ";
    (w.env as any).EMAIL = { send: async () => {} };
    const { body } = await get("/notifications/email", w.ada.token);
    expect(body.missing).toEqual({ resend: "RESEND_API_KEY", smtp2go: "SMTP2GO_API_KEY", cloudflare: null });
    expect(JSON.stringify(body)).not.toContain(KEY);
  });
  it("tells a person whether email can reach them at all", async () => {
    expect((await get("/notifications/me", w.dana.token)).body).toEqual({ ok: true, email: true, available: false });
    await setup();
    expect((await get("/notifications/me", w.dana.token)).body).toEqual({ ok: true, email: true, available: true });
    expect((await get("/notifications/me", "test-token")).body.available).toBe(false); // the owner has no address
  });
  it("every notice email says where to turn them off, and the test does not", async () => {
    await setup(); await ask(); await drain();
    const { text, html } = JSON.parse(fetchSpy.mock.calls[0][1].body);
    for (const part of [text, html]) expect(part).toContain("turn these emails off");
    await call("POST", "/notifications/email/test", w.ada.token);
    expect(JSON.parse(fetchSpy.mock.calls[1][1].body).text).not.toContain("turn these emails off");
  });
});
