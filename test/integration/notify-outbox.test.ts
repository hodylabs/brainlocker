/** The notification queue and browser push: src/notify/. Every send is faked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { drainOutbox, enqueueNotice, noticeStatements, sendSoon } from "../../src/notify/outbox";
import { dashboardLink } from "../../src/notify/link";
import { notifySources, type NotifySources } from "../../src/notify/sources";
import type { Notice } from "../../src/notify/types";
import { visitNotice } from "../../src/people/lockers";
import { saveSetting } from "../../src/settings/secrets";
import { recordPushOrigin } from "../../src/push/vapid";
import { INTEGRATION_SYNC_CRON } from "../../src/integrations/mirror";
import type { Env } from "../../src/env";
import { makeNotifyWorld, requestIn, subscribe, TEAM_B, type NotifyWorld } from "../helpers/notify-env";

// The payload is readable in the fake request body; encryption has its own suite.
vi.mock("../../src/push/crypto", async (orig) => ({
  ...(await orig<typeof import("../../src/push/crypto")>()),
  encryptWebPush: vi.fn(async ({ plaintext }: { plaintext: Uint8Array }) => ({ body: plaintext })),
}));
vi.mock("../../src/push/vapid", async (orig) => ({
  ...(await orig<typeof import("../../src/push/vapid")>()),
  vapidAuthHeader: vi.fn(async () => "test"),
}));

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2027, 0, 10, 10, 5);

let w: NotifyWorld;
let team: string;
let fetchSpy: ReturnType<typeof vi.fn>;
let queue: { count: number | null; requesterName: string };
let teamName: string;
let sources: NotifySources;

const onlyAda = () => { sources.audience = async () => new Map([[team, { approval_waiting: [w.ada.userId], approval_reminder: [w.ada.userId], backup_failing: [], odd_activity: [], leavers_on: [] }]]); };
const at = (ms: number) => vi.spyOn(Date, "now").mockReturnValue(ms);
const drain = (fetchesLeft = 50) => drainOutbox(w.env, { fetchesLeft }, sources);
const pushes = () => fetchSpy.mock.calls.map(([url, init]) => ({
  to: String(url).split("/").pop(), ...JSON.parse(new TextDecoder().decode(init.body)),
}));
const waiting = (count = 1, requesterName = "Dana", teamId = team): Notice & { type: "approval_waiting" } =>
  ({ type: "approval_waiting", teamId, teamName: "Company", count, requesterName, url: "https://brain.example/#review" });

/** A request arrives: the queue grows, and the caller reports it. */
async function ask(requesterName = "Dana") {
  queue = { count: queue.count! + 1, requesterName };
  await enqueueNotice(w.env, waiting(queue.count!, requesterName), { teamId: team }, { queueWasEmpty: queue.count === 1 });
}
const result = (requestId = "req-1", teamId = team): Notice & { type: "approval_result" } =>
  ({ type: "approval_result", teamId, requestId, teamName: "Company", result: "rejected", url: "" });

beforeEach(async () => {
  w = await makeNotifyWorld();
  team = w.roots.companyWorkspaceId;
  queue = { count: 0, requesterName: "" };
  teamName = "Company";
  sources = { waiting: async (_env, ids) => new Map(ids.map(id => [id, { ...queue, teamName }])), audience: notifySources.audience, retention: notifySources.retention };
  fetchSpy = vi.fn(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetchSpy);
  await subscribe(w, "owner-phone", w.roots.ownerPersonalWorkspaceId);
  await subscribe(w, "ada-laptop", w.ada.personalWorkspaceId);
  await subscribe(w, "dana-phone", w.dana.personalWorkspaceId);
  at(T0);
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("a notice from a newer version, after going back or while two versions run beside each other", () => {
  const add = (id: string, channel: string, target: string) => w.sqlite.db.prepare(
    `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at) VALUES (?1, ?1, ?2, ?3, ?4, 'pending', 1, 1)`,
  ).bind(id, channel, target, JSON.stringify({ type: "from_a_later_version", teamId: team, teamName: "Company", url: "" })).run();
  const row = (id: string) => w.sqlite.db.prepare(`SELECT status, attempts, last_error AS error FROM notification_outbox WHERE id = ?`).bind(id).first();
  const UNKNOWN = "This version does not know this kind of notice";

  it("does not hold up those this version knows, and is kept for the version that knows it", async () => {
    await add("later", "fanout", "{}");
    await add("later-push", "push", "ada-laptop");
    await ask();
    expect(await drain()).toEqual({ sent: 2, failed: 1 });
    expect(pushes().map(p => p.to).sort()).toEqual(["ada-laptop", "owner-phone"]);
    for (const id of ["later", "later-push"]) expect(await row(id), id).toEqual({ status: "pending", attempts: 1, error: UNKNOWN });
  });

  it("takes nothing from the requests a run may make", async () => {
    await add("later-push", "push", "ada-laptop");
    await ask();
    expect(await drain(1)).toEqual({ sent: 1, failed: 1 });
    expect(await row("later-push")).toEqual({ status: "pending", attempts: 1, error: UNKNOWN });
    expect(await drain(50)).toEqual({ sent: 1, failed: 0 }); // tried again in an hour, not before
  });

  it("is given up on after the usual number of tries", async () => {
    await add("later", "fanout", "{}");
    for (let hour = 0; hour < 6; hour++) { at(T0 + hour * HOUR); await drain(); }
    expect(await row("later")).toEqual({ status: "failed", attempts: 5, error: UNKNOWN });
  });
});

describe("how long a locker keeps its notes", () => {
  const FROM = T0 + 7 * DAY;
  const keep = (days: number) => w.sqlite.db.prepare(`UPDATE workspaces SET retention_days = ?, retention_from = ? WHERE id = ?`).bind(days, FROM, team).run();
  const tell = async (days: number) => { await keep(days); await enqueueNotice(w.env, { type: "retention_set", teamId: team, teamName: "Company", days, from: FROM, url: "https://brain.example/" }, { teamId: team }); };

  it("is told to everybody in the locker once, whatever their role, in words with the day and the days", async () => {
    await tell(365);
    expect(await drain()).toEqual({ sent: 3, failed: 0 });
    expect(pushes().map(p => p.to).sort()).toEqual(["ada-laptop", "dana-phone", "owner-phone"]);
    expect(pushes()[0].body).toBe("From 2027-01-17, notes in Company that nobody changed for 365 days go to the trash.");
    at(T0 + 2 * DAY);
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
  });

  it("does not go to a webhook, whose channel others read too", async () => {
    await w.sqlite.db.prepare(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES ('hook', ?, 'generic', 'x', 'x', 'x', '', 1)`).bind(team).run();
    await tell(365);
    await drain(0);
    const { results } = await w.sqlite.db.prepare(`SELECT channel, COUNT(*) AS n FROM notification_outbox GROUP BY channel ORDER BY channel`).all();
    expect(results).toEqual([{ channel: "fanout", n: 1 }, { channel: "push", n: 3 }]);
  });

  it("says the days as they are when it goes out, and nothing to somebody who left", async () => {
    await tell(365); await drain(0); // Splits it into deliveries and sends none.
    await keep(90);
    await w.sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(w.dana.userId, team).run();
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    expect(pushes().map(p => p.to).sort()).toEqual(["ada-laptop", "owner-phone"]);
    for (const { body } of pushes()) expect(body).toContain("for 90 days");
  });

  it("says nothing more once it is off", async () => {
    await tell(365); await drain(0);
    expect(await drain(1)).toEqual({ sent: 1, failed: 0 });
    await keep(0);
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
  });

  it("is announced once an hour at most, however often it is changed, and never beside itself", async () => {
    await tell(365); await drain();
    await tell(300); await tell(200);
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
    at(T0 + HOUR);
    expect(await drain()).toEqual({ sent: 3, failed: 0 });
    expect(pushes().slice(3).every(p => p.body.includes("for 200 days"))).toBe(true);
  });
});

it("a notice to more devices than one bound value has room for goes out whole, and stops no other", async () => {
  // Two bytes a letter, so counting letters is not enough.
  teamName = "ü".repeat(600);
  queue = { count: 1, requesterName: "Dana" };
  onlyAda();
  await w.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
    INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count) SELECT 'd' || i, ?, 'd' || i, '{}', 0, 1, 0 FROM n`, w.ada.personalWorkspaceId);
  await enqueueNotice(w.env, waiting(), { teamId: team });
  await enqueueNotice(w.env, result(), { userIds: [w.dana.userId] });
  const sizes: number[] = [];
  const prepare = w.env.DB.prepare.bind(w.env.DB);
  vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => {
    const st = prepare(sql);
    const bind = st.bind.bind(st);
    st.bind = (...args: unknown[]) => { for (const a of args) if (typeof a === "string") sizes.push(new TextEncoder().encode(a).length); return bind(...args); };
    return st;
  });
  await drain(0);
  expect(Math.max(...sizes)).toBeLessThan(2_000_000);
  expect(sizes.reduce((a, b) => a + b)).toBeGreaterThan(2_000_000);
  expect(await w.rows(`SELECT target LIKE 'd%' AND target <> 'dana-phone' AS many, COUNT(*) AS n FROM notification_outbox WHERE channel = 'push' GROUP BY 1 ORDER BY 1`)).toEqual([{ many: 0, n: 2 }, { many: 1, n: 2000 }]);
  expect(await w.rows(`SELECT status, COUNT(*) AS n FROM notification_outbox WHERE channel = 'fanout' AND status <> 'pending' GROUP BY status`)).toEqual([{ status: "sent", n: 2 }]);
});

describe("the owner in a locker they were not in", () => {
  const visit = async (id: string, event: string) => {
    await w.sqlite.db.prepare(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES (?1, ?2, ?2, ?3, ?4, '{}', ?5)`).bind(id, w.roots.ownerUserId, team, event, T0).run();
    await w.env.DB.batch([await visitNotice(w.env, id)]);
  };
  const channels = async () => (await w.sqlite.db.prepare(`SELECT channel, COUNT(*) AS n FROM notification_outbox GROUP BY channel ORDER BY channel`).all()).results;

  it("is told to everybody else there, each time, and not in a channel", async () => {
    await w.sqlite.db.prepare(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES ('hook', ?, 'generic', 'x', 'x', 'x', '', 1)`).bind(team).run();
    await visit("in", "owner_joined_locker");
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    expect(pushes().map(p => p.to).sort()).toEqual(["ada-laptop", "dana-phone"]);
    expect(pushes()[0].body).toMatch(/, the owner of this Brain Locker, joined .+ \(2027-01-10 10:05 UTC\)\. They can now read and change everything in it\.$/);
    await visit("out", "owner_left_locker");
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    expect(pushes()[2].body).toContain("is no longer in");
    expect(await channels()).toEqual([{ channel: "fanout", n: 2 }, { channel: "push", n: 4 }]);
  });

  it("is told to who was there then, also when they left or the locker is going, but not to a suspended person", async () => {
    await visit("in", "owner_joined_locker");
    await w.sqlite.db.prepare(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`).bind(w.dana.userId, team).run();
    await w.sqlite.db.prepare(`UPDATE workspaces SET deleting = '{"to":"team"}' WHERE id = ?`).bind(team).run();
    await drain(0); // Splits it into deliveries and sends none.
    await w.sqlite.db.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(w.ada.userId).run();
    expect(await drain()).toEqual({ sent: 1, failed: 0 });
    expect(pushes().map(p => p.to)).toEqual(["dana-phone"]);
  });

  it("is not queued for a visit that was not written", async () => {
    await w.env.DB.batch([await visitNotice(w.env, "nope")]);
    expect(await channels()).toEqual([]);
  });
});

describe("who hears about a waiting request, and how often", () => {
  it("keeps a notice about a closed locker until it opens", async () => {
    const turn = (value: string) => w.sqlite.db.prepare(`UPDATE sign_in_state SET value = ?, updated_by = 'someone' WHERE name = 'COMPANY_LOCKER'`).bind(value).run();
    await ask();
    await turn("off");
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
    await turn("on");
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
  });

  it("sends nothing already picked when the locker closes before its turn, and uses no attempt", async () => {
    const turn = (value: string) => w.sqlite.db.prepare(`UPDATE sign_in_state SET value = ?, updated_by = 'someone' WHERE name = 'COMPANY_LOCKER'`).bind(value).run();
    await ask();
    await drain(0); // Splits it into deliveries and sends none.
    const { waiting: usual } = sources;
    sources.waiting = async (...args) => { await turn("off"); return usual(...args); };
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
    expect(fetchSpy).not.toHaveBeenCalled();
    const { results } = await w.sqlite.db.prepare(`SELECT status, attempts FROM notification_outbox WHERE channel = 'push'`).all();
    expect(results).toEqual([{ status: "pending", attempts: 0 }, { status: "pending", attempts: 0 }]);
    sources.waiting = usual;
    await turn("on");
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
  });

  it("says what waits when it goes out, not what waited when the locker closed", async () => {
    const turn = (value: string) => w.sqlite.db.prepare(`UPDATE sign_in_state SET value = ?, updated_by = 'someone' WHERE name = 'COMPANY_LOCKER'`).bind(value).run();
    await ask("Dana");
    await drain(0); // Splits it into deliveries and sends none.
    await turn("off");
    queue = { count: 2, requesterName: "Eli" }; // Dana's was answered, and two others came.
    await turn("on");
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    for (const { body } of pushes()) expect(body).toBe("2 memories are waiting for approval in Company. The newest is from Eli.");
  });

  it("a retry says what waits now too, when that has changed", async () => {
    onlyAda();
    fetchSpy.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    await ask("Dana");
    expect(await drain()).toEqual({ sent: 0, failed: 1 });
    queue = { count: 1, requesterName: "Eli" };
    at(T0 + HOUR);
    expect(await drain()).toEqual({ sent: 1, failed: 0 });
    expect(pushes().map((p) => p.body)).toEqual(["Dana", "Eli"].map((name) => `A memory from ${name} is waiting for approval in Company.`));
  });

  it("alerts every approver with push on, and nobody else", async () => {
    await ask();
    expect(await drain()).toEqual({ sent: 2, failed: 0 });
    expect(pushes().map(p => p.to).sort()).toEqual(["ada-laptop", "owner-phone"]);
    expect(pushes()[0]).toMatchObject({ body: "A memory from Dana is waiting for approval in Company.", path: "/#review" });
  });

  it("adds one alert with a count for three more within the hour, no sooner than an hour later", async () => {
    await ask(); await drain();
    for (const [i, name] of ["Eli", "Finn", "Gus"].entries()) { at(T0 + (i + 1) * 60_000); await ask(name); await drain(); }
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    at(T0 + HOUR - 1); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    at(T0 + HOUR); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(pushes()[3].body).toBe("4 memories are waiting for approval in Company. The newest is from Gus.");
    at(T0 + 5 * HOUR); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(4);
  });

  it("holds to one an hour when the queue empties and fills again", async () => {
    await ask(); await drain();
    queue = { count: 0, requesterName: "" };
    at(T0 + 5 * 60_000); await ask(); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("two requests arriving together from an empty queue make one alert", async () => {
    queue = { count: 2, requesterName: "Dana" };
    await Promise.all([1, 2].map(n => enqueueNotice(w.env, waiting(n), { teamId: team }, { queueWasEmpty: n === 1 })));
    await Promise.all([drain(), drain()]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("reminds once after 24 hours, and asks for the reminder audience", async () => {
    sources.audience = async () => new Map([[team, { approval_waiting: [w.ada.userId], approval_reminder: [w.ada.userId, w.roots.ownerUserId], backup_failing: [], odd_activity: [], leavers_on: [] }]]);
    await ask(); await drain();
    expect(pushes().map(p => p.to)).toEqual(["ada-laptop"]);
    at(T0 + DAY - 1); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    at(T0 + DAY); await drain();
    expect(pushes().slice(1).map(p => p.to).sort()).toEqual(["ada-laptop", "owner-phone"]);
    expect(pushes()[1].body).toBe("1 memory is still waiting for approval in Company.");
    at(T0 + 3 * DAY); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("starts the 24 hours again when the queue empties and a new request arrives", async () => {
    await ask(); await drain();
    queue = { count: 0, requesterName: "" };
    at(T0 + 10 * HOUR); await ask(); await drain();
    const before = fetchSpy.mock.calls.length;
    at(T0 + DAY); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(before);
    at(T0 + 34 * HOUR); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(before + 2);
  });

  it("drops a notice whose requests are already decided, before it is split and after", async () => {
    await ask();
    queue.count = 0;
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
    expect(await w.rows(`SELECT status FROM notification_outbox WHERE dedupe_key = ?`, `approval_waiting:${team}`)).toEqual([{ status: "dropped" }]);

    await ask();
    await drain(0); // split into deliveries, none affordable
    expect((await w.rows(`SELECT id FROM notification_outbox WHERE channel = 'push' AND status = 'pending'`))).toHaveLength(2);
    queue.count = 0;
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await w.rows(`SELECT id FROM notification_outbox WHERE channel = 'push' AND status = 'pending'`)).toEqual([]);
  });

  it("a team deletion that lands after the run read the team: nothing for it is split out or sent", async () => {
    await ask();
    let claimed = 0;
    sources.audience = async (env, ids) => {
      // What claimTeamDeletion does to the queue (src/teams/delete.ts), between this run's reads and its writes.
      claimed += (await w.env.DB.prepare(`DELETE FROM notification_outbox WHERE json_extract(payload, '$.teamId') = ?`).bind(team).run()).meta.rows_written ?? 0;
      return notifySources.audience(env, ids);
    };
    expect(await drain()).toEqual({ sent: 0, failed: 0 });
    expect(claimed).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await w.rows(`SELECT id FROM notification_outbox`)).toEqual([]);
  });

  it("goes to whoever can approve when it is sent, and not to someone who left or was suspended", async () => {
    await ask();
    await w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, w.ada.userId, team);
    await drain(0);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.roots.ownerUserId);
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("tells the author the result, with no reason", async () => {
    await enqueueNotice(w.env, { ...result(), reason: "MARKER" } as ReturnType<typeof result>, { userIds: [w.dana.userId] });
    queue.count = 0; // says nothing about a result
    await drain();
    expect(pushes()).toEqual([{ to: "dana-phone", title: "Brain Locker", body: "Your memory was not approved for Company. Open the dashboard to see why." }]);
    expect(JSON.stringify(await w.rows(`SELECT * FROM notification_outbox`))).not.toContain("MARKER");
  });

  it("stores no field a notice does not have, so memory text cannot ride along", async () => {
    await enqueueNotice(w.env, { ...waiting(), content: "MARKER" } as ReturnType<typeof waiting>, { teamId: team });
    await drain();
    expect(JSON.stringify(await w.rows(`SELECT * FROM notification_outbox`)) + JSON.stringify(pushes())).not.toContain("MARKER");
  });

  it("gives a content-free device no names", async () => {
    await w.run(`UPDATE push_subscriptions SET content_free = 1`);
    await ask(); await drain();
    expect(JSON.stringify(pushes())).not.toMatch(/Dana|Company/);
  });
});

describe("sending once, retrying and giving up", () => {
  it("two drains at once send each delivery once", async () => {
    await ask();
    await drain(0);
    await Promise.all([drain(), drain(), drain()]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("stops after 5 attempts, hourly, and shows the failure", async () => {
    onlyAda();
    fetchSpy.mockImplementation(async () => new Response("SECRET-BODY", { status: 503 }));
    await ask();
    for (let hour = 0; hour < 8; hour++) { at(T0 + hour * HOUR); await drain(); }
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(await w.rows(`SELECT status, attempts, last_error FROM notification_outbox WHERE channel = 'push'`))
      .toEqual([{ status: "failed", attempts: 5, last_error: "HTTP 503" }]);
  });

  it("gives up on a delivery that died mid-send on its last attempt", async () => {
    onlyAda();
    await ask(); await drain(0);
    await w.run(`UPDATE notification_outbox SET attempts = 5, lease_until = ? WHERE channel = 'push'`, T0 - 1);
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await w.rows(`SELECT status FROM notification_outbox WHERE channel = 'push'`)).toEqual([{ status: "failed" }]);
  });

  it("a network error retries and records nothing about the address", async () => {
    onlyAda();
    fetchSpy.mockImplementation(async (url: string) => { throw new TypeError(`cannot reach ${url}`); });
    await ask(); await drain();
    const [row] = await w.rows(`SELECT status, last_error FROM notification_outbox WHERE channel = 'push'`);
    expect(row).toEqual({ status: "pending", last_error: "No answer" });
  });

  it("does not follow redirects and limits each request to 5 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await ask(); await drain();
    expect(fetchSpy.mock.calls[0][1]).toMatchObject({ redirect: "manual", signal: expect.any(AbortSignal) });
    expect(timeout).toHaveBeenCalledWith(5000);
  });

  it("forgets a browser subscription that has ended", async () => {
    onlyAda();
    fetchSpy.mockImplementation(async () => new Response(null, { status: 410 }));
    await ask(); await drain();
    expect(await w.rows(`SELECT id FROM push_subscriptions WHERE id = 'ada-laptop'`)).toEqual([]);
    expect(await w.rows(`SELECT status FROM notification_outbox WHERE channel = 'push'`)).toEqual([{ status: "dropped" }]);
  });

  it("never sends more than the shared limit, and the rest goes next time without losing an attempt", async () => {
    for (let i = 0; i < 12; i++) await subscribe(w, `ada-${i}`, w.ada.personalWorkspaceId);
    await ask();
    const budget = { fetchesLeft: 3 };
    await drainOutbox(w.env, budget, sources);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(budget.fetchesLeft).toBe(0);
    expect((await w.rows(`SELECT MAX(attempts) AS n FROM notification_outbox WHERE channel = 'push' AND status = 'pending'`))[0].n).toBe(0);
    await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(14);
  });

  it("deletes finished rows after 30 days", async () => {
    await ask(); await drain();
    at(T0 + 30 * DAY); queue.count = 0; await drain();
    expect((await w.rows(`SELECT COUNT(*) AS n FROM notification_outbox`))[0].n).toBeGreaterThan(0);
    at(T0 + 60 * DAY + 2 * HOUR); await drain();
    expect((await w.rows(`SELECT COUNT(*) AS n FROM notification_outbox`))[0].n).toBe(0);
  });
});

describe("the first try and the hourly job", () => {
  const background = () => {
    const pending: Promise<unknown>[] = [];
    return { pending, ctx: { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as ExecutionContext };
  };

  it("sendSoon returns at once and sends inside waitUntil", async () => {
    await enqueueNotice(w.env, waiting(), { teamId: team });
    const { pending, ctx } = background();
    expect(sendSoon(w.env, ctx)).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
    await Promise.all(pending);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("a queue that cannot be read never rejects into the request", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await w.run(`DROP TABLE notification_outbox`);
    const { pending, ctx } = background();
    sendSoon(w.env, ctx);
    await expect(Promise.all(pending)).resolves.toBeDefined();
  });

  it("one request's first tries share 10 sends, however often it asks", async () => {
    for (let i = 0; i < 30; i++) await subscribe(w, `ada-${i}`, w.ada.personalWorkspaceId);
    await enqueueNotice(w.env, waiting(), { teamId: team });
    const { pending, ctx } = background();
    sendSoon(w.env, ctx); sendSoon(w.env, ctx); sendSoon(w.env, ctx);
    await Promise.all(pending);
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  async function cron() {
    const pending: Promise<unknown>[] = [];
    await (worker as any).scheduled({ cron: INTEGRATION_SYNC_CRON }, w.env, { waitUntil: (p: Promise<unknown>) => pending.push(p) });
    await Promise.allSettled(pending);
  }

  it("the hourly job retries what is due", async () => {
    await enqueueNotice(w.env, waiting(), { teamId: team });
    await cron();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("a night that goes first and reports an error leaves the rest of the hour one request fewer", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 + HOUR }); // an odd hour: the night goes before the sync
    await saveSetting(w.env, "SENTRY_DSN", "https://key@o1.ingest.sentry.io/2", w.roots.ownerUserId);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NIGHT', ?, '', 1)`, JSON.stringify({
      began: 1, part: 0, starts: 0, slice: null, rows: 0, shares: {}, parts: 11,
      counts: { digestsWritten: 0, linksInferred: 0, claimsFlagged: 0, insightsProposed: 0, whenExtracted: 0, whenJudged: 0, whenSkipped: 0 },
    }));
    queue = { count: 1, requesterName: "Dana" };
    onlyAda();
    for (let i = 0; i < 60; i++) await subscribe(w, `ada-${i}`, w.ada.personalWorkspaceId);
    await enqueueNotice(w.env, waiting(), { teamId: team });
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => { 
      if (sql.includes("entries_trash")) throw new Error("no such thing");
      const st = prepare(sql);
      // The address of the report is read there, which may take longer than the sync.
      if (sql.includes("LEFT JOIN app_secrets")) { const all = st.all.bind(st); st.all = (async () => { await new Promise((r) => setTimeout(r, 40)); return all(); }) as typeof st.all; }
      return st;
    });
    await cron();
    const to = fetchSpy.mock.calls.map(([url]) => new URL(String(url)).host);
    expect(to).toContain("o1.ingest.sentry.io");
    expect(to.length).toBeLessThanOrEqual(50);
  });

  it("the hourly job gives notices only what push left of the 50", async () => {
    for (let i = 0; i < 20; i++) await subscribe(w, `due-${i}`, w.ada.personalWorkspaceId);
    for (let i = 0; i < 3; i++) {
      await w.run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id, when_at, when_kind, when_source)
                   VALUES (?, 'x', '[]', 'test', 1, '[]', ?, ?, ?, 'due', 'explicit')`, `e${i}`, w.ada.personalWorkspaceId, w.ada.userId, T0 - 1000);
    }
    await enqueueNotice(w.env, waiting(), { teamId: team });
    await cron();
    expect(fetchSpy).toHaveBeenCalledTimes(50);
  });

  /** Every SQL statement, also inside a batch: D1's own page counts queries, not calls. */
  async function statementsOf(work: () => Promise<unknown>): Promise<number> {
    w.sqlite.issued.length = 0; w.sqlite.batches.length = 0;
    await work();
    return w.sqlite.issued.filter(s => s !== "BATCH").length + w.sqlite.batches.flat().length;
  }

  it("stays under 50 statements with 50 sends, several teams and every channel", async () => {
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "b@example.com" }));
    for (let i = 0; i < 30; i++) await subscribe(w, `ada-${i}`, w.ada.personalWorkspaceId);
    for (let i = 0; i < 6; i++) {
      await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, 5)`, `t${i}`, `T${i}`);
      await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at) VALUES (?, ?, 1)`, w.ada.userId, `t${i}`);
      await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES (?1, ?1, 'teams', 'x', 'x', 'x', 'x', 1)`, `t${i}`);
      await requestIn(w, `t${i}`);
      await enqueueNotice(w.env, waiting(1, "Dana", `t${i}`), { teamId: `t${i}` });
    }
    expect(await statementsOf(() => drainOutbox(w.env, { fetchesLeft: 50 }))).toBeLessThanOrEqual(40);
    expect((await w.rows(`SELECT SUM(attempts) AS n FROM notification_outbox WHERE channel <> 'fanout'`))[0].n).toBe(50);
  });

  it("a first try costs at most 20 statements", async () => {
    for (let i = 0; i < 30; i++) await subscribe(w, `ada-${i}`, w.ada.personalWorkspaceId);
    await enqueueNotice(w.env, waiting(), { teamId: team });
    const { pending, ctx } = background();
    expect(await statementsOf(async () => { sendSoon(w.env, ctx); await Promise.all(pending); })).toBeLessThanOrEqual(20);
  });

  it("the hourly job sends notices when an update's tables are not made yet", async () => {
    await w.run(`DROP TABLE log_streams`);
    await w.run(`DROP TABLE access_events`);
    await enqueueNotice(w.env, waiting(), { teamId: team });
    await cron();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("an idle hourly job reads the queue once and writes nothing", async () => {
    w.sqlite.issued.length = w.sqlite.batches.length = 0;
    await cron();
    // In one batch with whether a log stream or a warning is on and the access log has old rows, so nothing else asks that.
    expect(w.sqlite.issued.filter(s => /notification_outbox|log_streams|access_events/.test(s))).toEqual([]);
    expect(w.sqlite.batches.filter(b => b.some(s => /notification_outbox|log_streams|access_events/.test(s)))).toEqual([
      [expect.stringContaining("notification_outbox"), expect.stringMatching(/log_streams[^]*'WARNINGS'[^]*access_events/)],
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("GET /notifications/failures", () => {
  const get = (token: string) => worker.fetch(
    new Request("http://localhost/notifications/failures", { headers: { Authorization: `Bearer ${token}` } }),
    w.env, { waitUntil: () => {} } as unknown as ExecutionContext);
  const failed = (id: string, notice: Notice) => w.run(
    `INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, attempts, next_at, last_error, created_at)
     VALUES (?1, ?1, 'push', 'target-id', ?2, 'failed', 5, 1, 'HTTP 503', 2)`, id, JSON.stringify(notice));
  const row = (id: string, type: string, name = "Company", teamId = team) =>
    ({ id, channel: "push", type, team: { id: teamId, name }, error: "HTTP 503", attempts: 5, created_at: 2 });

  it("shows an admin the teams they are on, results included, and no other", async () => {
    await failed("mine", waiting());
    await failed("other", { ...waiting(1, "Zed", TEAM_B), teamName: "Platform" });
    await failed("result", result());
    await failed("result-other", { ...result("r2", TEAM_B), teamName: "Platform" });
    expect((await get("nope")).status).toBe(401);
    const body = await (await get(w.ada.token)).json() as any;
    expect(body.failures.sort((a: any, b: any) => a.id.localeCompare(b.id))).toEqual([row("mine", "approval_waiting"), row("result", "approval_result")]);
    expect(JSON.stringify(body)).not.toMatch(/target-id|Platform|Zed|Dana/);
  });

  it("shows a team owner who is not an admin only the teams they own, and refuses everyone else", async () => {
    await failed("mine", waiting());
    await failed("other", { ...waiting(1, "Zed", TEAM_B), teamName: "Platform" });
    expect((await get(w.dana.token)).status).toBe(403);
    await w.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'owner', 1)`, w.dana.userId, TEAM_B);
    const body = await (await get(w.dana.token)).json() as any;
    expect(body.failures).toEqual([row("other", "approval_waiting", "Platform", TEAM_B)]);
  });
});

describe("who is told, by team role", () => {
  const roles = (userId: string, role: string) => w.run(`UPDATE memberships SET role = ? WHERE user_id = ? AND workspace_id = ?`, role, userId, team);
  const audience = async () => (await notifySources.audience(w.env, [team])).get(team)!;

  it("approvers, else owners, else admins on the team; the reminder adds the owners", async () => {
    const admins = [w.ada.userId, w.roots.ownerUserId].sort();
    await roles(w.ada.userId, "member"); await roles(w.roots.ownerUserId, "member");
    expect((await audience()).approval_waiting.sort()).toEqual(admins);
    await roles(w.dana.userId, "owner");
    expect(await audience()).toEqual({ approval_waiting: [w.dana.userId], approval_reminder: [w.dana.userId], backup_failing: [], odd_activity: [], leavers_on: [] });
    await roles(w.ada.userId, "approver");
    expect((await audience()).approval_waiting).toEqual([w.ada.userId]);
    expect((await audience()).approval_reminder.sort()).toEqual([w.ada.userId, w.dana.userId].sort());
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.ada.userId);
    expect((await audience()).approval_waiting).toEqual([w.dana.userId]);
  });

  it("an approver who loses the role, or whose account ends, while a notice waits is not told", async () => {
    sources.waiting = notifySources.waiting;
    await enqueueNotice(w.env, waiting(), { teamId: team });
    await drain(0);
    await roles(w.ada.userId, "member"); await roles(w.dana.userId, "approver");
    await w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, w.roots.ownerUserId);
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await w.rows(`SELECT DISTINCT status FROM notification_outbox WHERE channel = 'push'`)).toEqual([{ status: "dropped" }]);
  });

  it("the end of someone's session changes nothing: the device and the address are theirs", async () => {
    await w.run(`INSERT INTO sessions (id_hash, user_id, method, created_at, expires_at) VALUES ('h', ?, 'oidc', 1, 0)`, w.ada.userId);
    onlyAda();
    await ask(); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("after the first review", () => {
  it("an outage leaves one alert to send, not one for every hour", async () => {
    onlyAda();
    fetchSpy.mockImplementation(async () => new Response(null, { status: 503 }));
    for (let hour = 0; hour < 5; hour++) { at(T0 + hour * HOUR); await ask(); await drain(); }
    fetchSpy.mockClear(); fetchSpy.mockImplementation(async () => new Response(null, { status: 201 }));
    for (const hour of [5, 6, 7]) { at(T0 + hour * HOUR); await drain(); }
    expect(pushes().map(p => p.body)).toEqual(["5 memories are waiting for approval in Company. The newest is from Dana."]);
  });

  it("an alert and the reminder due in the same run are one message", async () => {
    onlyAda();
    await ask(); await drain();
    at(T0 + DAY - 60_000); await ask("Eli");
    await w.run(`UPDATE notification_outbox SET next_at = ? WHERE dedupe_key = ?`, T0 + DAY, `approval_waiting:${team}`);
    fetchSpy.mockClear();
    at(T0 + DAY); await drain();
    expect(pushes().map(p => p.body)).toEqual(["2 memories are still waiting for approval in Company."]);
  });

  it("a notice nobody can receive does not use up the hour", async () => {
    await w.run(`DELETE FROM push_subscriptions`);
    await ask(); await drain();
    await subscribe(w, "ada-new", w.ada.personalWorkspaceId);
    at(T0 + 60_000); await ask("Eli"); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("uses the team's current name, and drops everything for a team that is gone", async () => {
    sources.waiting = notifySources.waiting;
    await w.run(`UPDATE workspaces SET name = 'Renamed' WHERE id = ?`, team);
    onlyAda();
    await enqueueNotice(w.env, waiting(), { teamId: team }); await drain();
    expect(pushes()[0].body).toContain("in Renamed.");
    fetchSpy.mockClear();
    await enqueueNotice(w.env, waiting(1, "Dana", "gone"), { teamId: "gone" });
    await enqueueNotice(w.env, result("r", "gone"), { userIds: [w.dana.userId] });
    await drain();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("one unreadable row does not stop the others", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onlyAda();
    for (const channel of ["fanout", "push"]) {
      await w.run(`INSERT INTO notification_outbox (id, dedupe_key, channel, target, payload, status, next_at, created_at) VALUES (?1, ?1, ?1, 'x', 'not json', 'pending', 1, 1)`, channel);
    }
    await ask(); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(await w.rows(`SELECT id, status FROM notification_outbox WHERE id IN ('fanout', 'push') ORDER BY id`))
      .toEqual([{ id: "fanout", status: "failed" }, { id: "push", status: "failed" }]);
  });

  /** Makes the nth write that records results fail. */
  function failRecording(...which: number[]) {
    let n = 0;
    const real = w.env.DB;
    w.env.DB = { ...real, batch: real.batch.bind(real), exec: real.exec.bind(real), prepare: (sql: string) => {
      const broken = /SET status = r\.status/.test(sql) && which.includes(++n);
      return broken ? { bind: () => ({ run: async () => { throw new Error("D1 is busy"); } }) } as any : real.prepare(sql);
    } } as Env["DB"];
  }

  it("records a send again when the write fails once, so it is not sent twice", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    onlyAda();
    await ask(); await drain(0);
    failRecording(1);
    expect(await drain()).toEqual({ sent: 1, failed: 0 });
    at(T0 + 2 * HOUR); await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("a write that keeps failing does not stop the deliveries after it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (let i = 0; i < 9; i++) await subscribe(w, `ada-${i}`, w.ada.personalWorkspaceId);
    onlyAda();
    await ask(); await drain(0);
    failRecording(1, 2);
    await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });
});

describe("a notice in the same batch as the request it reports", () => {
  it("is queued only if the request was saved, and reads from the same batch whether the queue was empty", async () => {
    await w.run(`CREATE TABLE demo_requests (id TEXT PRIMARY KEY, team_id TEXT NOT NULL, status TEXT NOT NULL)`);
    const save = async (id: string, allowed: number) => {
      await w.env.DB.batch([
        w.env.DB.prepare(`INSERT INTO demo_requests (id, team_id, status) SELECT ?, ?, 'pending' WHERE ?`).bind(id, team, allowed),
        ...noticeStatements(w.env, waiting(), { teamId: team }, {
          onlyIf: { sql: `EXISTS (SELECT 1 FROM demo_requests WHERE id = ?)`, bindings: [id] },
          queueWasEmpty: { sql: `(SELECT COUNT(*) FROM demo_requests WHERE team_id = ? AND status = 'pending') = 1`, bindings: [team] },
        }),
      ]);
    };
    const reminder = async () => (await w.rows(`SELECT next_at FROM notification_outbox WHERE dedupe_key = ?`, `approval_reminder:${team}`))[0]?.next_at;
    await save("refused", 0);
    expect(await w.rows(`SELECT id FROM notification_outbox`)).toEqual([]);
    await save("a", 1);
    expect(await reminder()).toBe(T0 + DAY);
    at(T0 + HOUR); await save("b", 1);
    expect(await reminder()).toBe(T0 + DAY);
    await w.run(`UPDATE demo_requests SET status = 'approved'`);
    at(T0 + 2 * HOUR); await save("c", 1);
    expect(await reminder()).toBe(T0 + 2 * HOUR + DAY);
  });

  it("a result is told once per request, however often it is reported", async () => {
    for (let i = 0; i < 2; i++) await enqueueNotice(w.env, result(), { userIds: [w.dana.userId] });
    await drain();
    await enqueueNotice(w.env, result(), { userIds: [w.dana.userId] });
    await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await enqueueNotice(w.env, result("req-2"), { userIds: [w.dana.userId] });
    await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});

describe("the dashboard link", () => {
  it("comes from the setting, then the recorded origin, and is empty when neither is known", async () => {
    expect(await dashboardLink(w.env, "#review")).toBe("");
    await recordPushOrigin(w.env, "https://brain.example");
    expect(await dashboardLink(w.env, "#review")).toBe("https://brain.example/#review");
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ DASHBOARD_URL: "https://memory.example.com" }));
    expect(await dashboardLink(w.env, "#review")).toBe("https://memory.example.com/#review");
  });

  it("is dropped from a notice unless it is an https address", async () => {
    await enqueueNotice(w.env, { ...waiting(), url: "javascript:alert(1)" }, { teamId: team });
    queue.count = 1;
    await drain();
    expect(pushes()[0].path).toBeUndefined();
  });
});
