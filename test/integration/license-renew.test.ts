/** "Renew by itself" (src/license/renew.ts), over the real Worker and real SQL: what is sent, when, and which answer counts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import vectors from "../fixtures/license-vectors.json";
vi.mock("../../src/license/keys", async () => ({ LIVE_LICENSE_KEYS: (await import("../fixtures/license-vectors.json")).default.keys }));
import worker from "../../src/index";
import { deploymentId } from "../../src/license/deployment";
import { renewLicense } from "../../src/license/renew";
import { LICENSE_ROW, RENEW_ROW } from "../../src/license/state";
import { REQUEST_TIMEOUT_MS } from "../../src/notify/request";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";
import { signLicense } from "../helpers/license";

const DAY = 86_400_000, NOW = Date.UTC(2027, 0, 15, 1);
const date = (days: number) => new Date(NOW + days * DAY).toISOString().slice(0, 10);
const at = (days: number) => vi.setSystemTime(NOW + days * DAY);

let w: ApprovalTeam, mine: string;
const shop = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
const said = vi.fn();
const row = (name: string) => w.row(`SELECT value, updated_by, updated_at FROM sign_in_state WHERE name = ?`, name);
const saved = async () => (await row(LICENSE_ROW)).value as string;
const result = async () => (await row(RENEW_ROW))?.value;
const put = (name: string, value: string) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, ?, '', 0) ON CONFLICT(name) DO UPDATE SET value = excluded.value`, name, value);
/** Ends on day 100 unless told otherwise. */
const text = async (more: object = {}, key?: string) => signLicense({ ...vectors.good[0].license, for: await deploymentId(w.env), from: date(0), until: date(100), ...more }, key);
const next = (more: object = {}, key?: string) => text({ until: date(465), id: "L-NEXT1234", ...more }, key);
const send = (body: object, who: { id: string; token: string } = w.admin) => w.rest(who, "PUT", "/license", body);
const lines = async () => (await w.rows(`SELECT event, actor_id, payload FROM admin_events WHERE event LIKE 'license_%' ORDER BY rowid`)).map((e) => [e.event, e.actor_id, JSON.parse(e.payload)]);
const answers = (body: unknown, init?: ResponseInit) => shop.mockImplementation(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), init));
async function night() {
  const work: Promise<unknown>[] = [];
  await worker.scheduled({ cron: "0 1 * * *", scheduledTime: Date.now() } as ScheduledEvent, w.env, { waitUntil: (p: Promise<unknown>) => { work.push(p); } } as unknown as ExecutionContext);
  while (work.length) await Promise.all(work.splice(0));
}
const asks = () => shop.mock.calls.length;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  w = await makeApprovalTeam({ oidc: false });
  shop.mockReset();
  answers({ none: true });
  vi.stubGlobal("fetch", shop);
  said.mockReset();
  for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(said);
  await put("LOCKER_WORDS", "work");
  mine = await text();
  expect((await send({ license: mine })).status).toBe(200);
});
afterEach(async () => {
  // Whatever happened, no license text is in the log of the Worker.
  expect(said.mock.calls.flat().map(String).join("\n")).not.toContain("BL1.");
  await w.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the switch", () => {
  it("is off at first, and turning it on and off is told and logged once each", async () => {
    expect((await w.rest(w.admin, "GET", "/license")).body.renew).toBeNull();
    for (const _ of [1, 2]) expect((await send({ renew: true })).body).toMatchObject({ ok: true, state: "licensed", renew: { result: "on" } });
    for (const _ of [1, 2]) expect((await send({ renew: false })).body).toMatchObject({ ok: true, renew: null });
    expect((await lines()).slice(1)).toEqual([["license_renew_on", w.admin.id, {}], ["license_renew_off", w.admin.id, {}]]);
    expect([await saved(), asks()]).toEqual([mine, 0]);
  });

  it("is not for a member, nobody, a family, or who never chose", async () => {
    expect((await send({ renew: true }, w.sam)).status).toBe(404);
    expect((await w.rest({ token: "wrong" }, "PUT", "/license", { renew: true })).status).toBe(401);
    await put("LOCKER_WORDS", "family");
    expect((await send({ renew: true })).status).toBe(404);
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    expect((await send({ renew: true })).body.code).toBe("who_uses_this");
    expect(await result()).toBeUndefined();
  });

  it("is an admin's too, and only true and false count", async () => {
    const ann = await w.person("Ann");
    await w.run(`UPDATE users SET role = 'admin', created_at = created_at + 1 WHERE id = ?`, ann.id);
    for (const renew of ["true", 1, null]) expect((await w.signedIn(ann, "PUT", "/license", { renew })).body.code).toBe("license_unreadable");
    expect(await result()).toBeUndefined();
    expect((await w.signedIn(ann, "PUT", "/license", { renew: true })).body.renew.result).toBe("on");
  });

  it("without the activity log is not turned on, and is turned off all the same", async () => {
    await w.run(`ALTER TABLE admin_events RENAME TO away`);
    expect((await send({ renew: true })).body.code).toBe("not_logged");
    expect(await result()).toBeUndefined();
    await put(RENEW_ROW, "on");
    expect((await send({ renew: false })).body).toMatchObject({ ok: true, logged: false, renew: null });
    await w.run(`ALTER TABLE away RENAME TO admin_events`);
    expect(await result()).toBeUndefined();
  });
});

describe("when it asks", () => {
  it("never while it is off, with one read", async () => {
    at(95);
    await night();
    const asked: string[] = [];
    const { prepare } = w.env.DB;
    w.env.DB.prepare = ((sql: string) => { asked.push(sql); return prepare.call(w.env.DB, sql); }) as typeof prepare;
    await renewLicense(w.env);
    expect([asked.length, asks()]).toEqual([1, 0]);
  });

  it.each([[85, 0], [86, 1], [100, 1], [130, 1], [131, 0]])("on day %i of a license that ends on day 100: %i", async (day, times) => {
    await send({ renew: true });
    at(day);
    await night();
    await night(); // The same night again.
    expect(asks()).toBe(times);
    expect(await result()).toBe(times ? "none" : "on");
    expect(await saved()).toBe(mine);
  });

  it("sends the text that is here, to that address, and nothing else, and again the next night", async () => {
    await send({ renew: true });
    at(90);
    const limit = vi.spyOn(AbortSignal, "timeout");
    await night();
    expect(limit).toHaveBeenCalledWith(REQUEST_TIMEOUT_MS);
    const [url, init] = shop.mock.calls[0];
    expect(url).toBe("https://buy.brainlocker.dev/api/renew");
    expect(init).toEqual({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ license: mine }), redirect: "manual", signal: expect.any(AbortSignal) });
    expect((await w.rest(w.admin, "GET", "/license")).body.renew).toEqual({ result: "none", at: Date.now() });
    at(91);
    await night();
    expect(asks()).toBe(2);
  });

  it.each([
    ["a trial", { kind: "trial" }], ["a lifetime license", { kind: "lifetime", until: null }], ["one for another deployment", { for: "D-0000000000000000" }],
  ])("not with %s", async (_, more) => {
    await send({ renew: true });
    await put(LICENSE_ROW, await text(more));
    at(95);
    await night();
    expect(asks()).toBe(0);
  });

  it("not without a license, for a family, or by a request of a person", async () => {
    await send({ renew: true });
    at(95);
    await w.rest(w.admin, "GET", "/license");
    await w.rest(w.admin, "GET", "/team/members");
    await put("LOCKER_WORDS", "family");
    await night();
    await put("LOCKER_WORDS", "work");
    await w.run(`DELETE FROM sign_in_state WHERE name = ?`, LICENSE_ROW);
    await night();
    expect(asks()).toBe(0);
  });

  it("once when two runs come at the same time", async () => {
    await send({ renew: true });
    at(95);
    await Promise.all([renewLicense(w.env), renewLicense(w.env)]);
    expect(asks()).toBe(1);
  });
});

describe("the answer", () => {
  beforeEach(async () => {
    await send({ renew: true });
    at(101); // Ended yesterday.
  });

  it("that is a good license counts at once, with a line of its own, and then it is quiet", async () => {
    const good = await next();
    answers({ text: good });
    await night();
    expect(await row(LICENSE_ROW)).toEqual({ value: good, updated_by: "", updated_at: Date.now() });
    expect((await lines()).at(-1)).toEqual(["license_renewed", "", { license: "L-NEXT1234", kind: "yearly", until: date(465) }]);
    expect((await w.rest(w.admin, "GET", "/license")).body).toMatchObject({ state: "licensed", license: { until: date(465) }, renew: { result: "renewed", at: Date.now() } });
    at(102);
    await night();
    expect(asks()).toBe(1);
  });

  it("costs a night 7 statements, 6 more than when it is off", async () => {
    answers({ text: await next() });
    let asked = 0;
    const { prepare } = w.env.DB;
    w.env.DB.prepare = ((sql: string) => { asked++; return prepare.call(w.env.DB, sql); }) as typeof prepare;
    await renewLicense(w.env);
    expect([asked, asks(), await result()]).toEqual([7, 1, "renewed"]);
  });

  const refused = async () => {
    await night();
    await night();
    expect([asks(), await saved(), await result()]).toEqual([1, mine, "failed"]);
    expect((await lines()).map(([event]) => event)).toEqual(["license_entered", "license_renew_on"]);
  };

  it.each<[string, () => Promise<unknown>]>([
    ["a forged one", async () => { const [a, b, c, d] = (await next()).split("."); return { text: [a, b, c, `${d[0] === "A" ? "B" : "A"}${d.slice(1)}`].join(".") }; }],
    ["another key", async () => ({ text: await next({}, "a") })],
    ["another deployment", async () => ({ text: await next({ for: "D-0000000000000000" }) })],
    ["the same one", async () => ({ text: mine })],
    ["a trial", async () => ({ text: await next({ kind: "trial" }) })],
    ["a lifetime license", async () => ({ text: await next({ kind: "lifetime", until: null }) })],
    ["a later one that ended too", async () => { at(130); return { text: await next({ until: date(120) }) }; }],
    ["no text", async () => ({ text: 7 })],
    ["nothing it knows", async () => ({ none: "yes" })],
    ["null", async () => null],
    ["garbage", async () => "<html>"],
    ["an empty one", async () => ""],
    ["one that is too long", async () => ({ text: await next(), more: "x".repeat(9000) })],
  ])("that is %s changes nothing", async (_, body) => {
    answers(await body());
    await refused();
  });

  it.each([["an equal end", 100], ["an earlier end", 98]])("with %s changes nothing", async (_, until) => {
    at(95);
    answers({ text: await next({ until: date(until) }) });
    await refused();
  });

  it.each([201, 302, 400, 429, 503])("with status %i changes nothing, whatever is in it", async (status) => {
    answers({ text: await next() }, { status, headers: { Location: "https://elsewhere.example/" } });
    await refused();
  });

  it.each([400, 429, 503])("with status %i is asked for again the next night, and is no error", async (status) => {
    const errors = vi.spyOn(console, "error");
    shop.mockImplementationOnce(async () => Response.json({ error: "Not now." }, { status }));
    await night();
    expect([await result(), errors.mock.calls]).toEqual(["failed", []]);
    const good = await next();
    answers({ text: good });
    at(102);
    await night();
    expect([asks(), await saved(), await result()]).toEqual([2, good, "renewed"]);
  });

  it("that does not come, or stops halfway, changes nothing", async () => {
    shop.mockRejectedValueOnce(new DOMException("The operation timed out", "TimeoutError"));
    await refused();
    at(102);
    shop.mockImplementationOnce(async () => new Response(new ReadableStream({ pull(c) { c.error(new Error("cut off")); } })));
    await night();
    expect([asks(), await saved(), await result()]).toEqual([2, mine, "failed"]);
  });

  it("does not take the place of a text somebody pasted meanwhile", async () => {
    const pasted = await next({ until: date(300), id: "L-PASTED12" });
    const good = await next();
    shop.mockImplementation(async () => { await send({ license: pasted }); return Response.json({ text: good }); });
    await night();
    expect([await saved(), await result()]).toEqual([pasted, "none"]);
    expect((await lines()).map(([event]) => event)).not.toContain("license_renewed");
  });

  it("does not take the place of the same text, put back after another one meanwhile", async () => {
    at(90); // Not ended yet, so it can be put back.
    const [good, other] = [await next(), await next({ until: date(300), id: "L-PASTED12" })];
    shop.mockImplementation(async () => { await send({ license: other }); await send({ license: mine }); return Response.json({ text: good }); });
    await night();
    expect([await saved(), await result()]).toEqual([mine, "none"]);
    expect((await lines()).map(([event]) => event)).not.toContain("license_renewed");
  });

  it("does not count when it was turned off meanwhile", async () => {
    const good = await next();
    shop.mockImplementation(async () => { await send({ renew: false }); return Response.json({ text: good }); });
    await night();
    expect([await saved(), await result()]).toEqual([mine, undefined]);
  });

  it("does not count when it was turned off and on again meanwhile", async () => {
    const good = await next();
    shop.mockImplementation(async () => { await send({ renew: false }); await send({ renew: true }); return Response.json({ text: good }); });
    await night();
    expect([await saved(), await result()]).toEqual([mine, "on"]);
    expect((await lines()).map(([event]) => event)).not.toContain("license_renewed");
  });

  it("is not saved without its line in the activity log, and the rest of the night goes on", async () => {
    const good = await next();
    shop.mockImplementation(async () => { await w.run(`ALTER TABLE admin_events RENAME TO away`); return Response.json({ text: good }); });
    await expect(night()).resolves.toBeUndefined();
    await w.run(`ALTER TABLE away RENAME TO admin_events`);
    expect([await saved(), await result()]).toEqual([mine, "failed"]);
    expect(said.mock.calls.map(([line]) => line)).toContain("license renewal failed (non-fatal):");
  });
});
