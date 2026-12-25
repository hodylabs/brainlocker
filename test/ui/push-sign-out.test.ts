/** Whose notifications a browser shows: after signing out, and when someone else opens it. */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Sent } from "./_dashboard-harness";

const ENDPOINT = "https://push.example/device";

async function page(opts: { subscribed?: boolean; mine?: boolean; answer?: (r: Sent) => any; stored?: Record<string, string> } = {}) {
  const order: string[] = [];
  const state = { subscribed: opts.subscribed ?? true };
  const d = await bootDashboard({
    stored: opts.stored ?? { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path.startsWith("/push/")) order.push(`${r.path} ${r.headers.get("authorization")}`);
      const given = opts.answer?.(r);
      if (given !== undefined) { if (given === "down") return undefined; return given; }
      if (r.path === "/push/check") return { body: { ok: true, mine: opts.mine ?? true } };
      if (r.path === "/list") return { body: [] };
      return { body: { ok: true } };
    },
  });
  const sub = { endpoint: ENDPOINT, unsubscribe: async () => { order.push("browser off"); state.subscribed = false; return true; } };
  d.ctx.navigator.serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: async () => (state.subscribed ? sub : null) } }) };
  d.ctx.PushManager = d.ctx.Notification = function () {};
  return { d, order, state };
}

/** A dashboard opened with a session, with notifications on, whose push service answers as told. */
async function signedIn(push: { lookup?: () => Promise<any>; unsubscribe?: () => Promise<any> } = {}, out: any = { body: { ok: true } }) {
  const d = await bootDashboard({
    answer: (r) => {
      if (r.path === "/sign-in/options") return { body: { ok: true, oidc: true } };
      if (r.path === "/sign-in/out") return out === "down" ? undefined : out;
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "u1" } } };
      if (r.path === "/list") return { body: [] };
      return { body: { ok: true } };
    },
  });
  await settle();
  d.run("AUTH_TOKEN = SESSION_AUTH; WORKER_URL = window.location.origin; SINGLE_SIGN_ON = true");
  let off = 0;
  const sub = { endpoint: ENDPOINT, unsubscribe: () => { off++; return push.unsubscribe ? push.unsubscribe() : Promise.resolve(true); } };
  d.ctx.navigator.serviceWorker = { getRegistration: async () => ({ pushManager: { getSubscription: push.lookup ?? (async () => sub) } }) };
  d.ctx.PushManager = d.ctx.Notification = function () {};
  const outs = () => d.sent.filter((r) => r.path === "/sign-in/out").map((r) => r.body);
  const gone = () => [d.run("AUTH_TOKEN"), d.el("app").style.display, d.reloads.length];
  return { d, outs, gone, off: () => off };
}
const never = () => new Promise<never>(() => {});

describe("signing out of a session", () => {
  it("ends it and names the device in one request, then turns the browser off", async () => {
    const { d, outs, gone, off } = await signedIn();
    await d.ctx.logout();
    expect(outs()).toEqual([{ endpoint: ENDPOINT }]);
    expect(d.raw.find(([url]) => String(url).endsWith("/sign-in/out"))![1]).toMatchObject({ method: "POST", keepalive: true, headers: { "X-SB-Session": "1" } });
    expect(d.paths()).not.toContain("/push/unsubscribe");
    expect([off(), ...gone()]).toEqual([1, "", "none", 1]);
  });

  it("a lookup that never answers holds it up for about a second, then it ends without the device", async () => {
    const { d, outs, gone } = await signedIn({ lookup: never });
    // The time the page asks for, not the time that passes: a busy machine wakes it later.
    const waits: number[] = [], real = d.ctx.setTimeout;
    d.ctx.setTimeout = (run: () => void, ms: number) => { waits.push(ms); return real(run, ms); };
    const done = d.ctx.logout();
    expect(d.el("app").style.display).toBe("none");
    await done;
    expect(waits.length).toBeGreaterThan(0);
    expect(waits.reduce((a, b) => a + b)).toBeLessThan(1900);
    expect(outs()).toEqual([undefined]);
    expect(gone()).toEqual(["", "none", 1]);
  });

  it("an unsubscribe that never answers, or fails, changes nothing: the request is already on its way", async () => {
    for (const unsubscribe of [never, async () => { throw new Error("no"); }]) {
      const { d, outs, gone, off } = await signedIn({ unsubscribe: unsubscribe as () => Promise<any> });
      await d.ctx.logout();
      expect(outs()).toEqual([{ endpoint: ENDPOINT }]);
      expect([off(), ...gone()]).toEqual([1, "", "none", 1]);
    }
  });

  it("a request that fails says so and does not reload, as before", async () => {
    const { d, gone, off } = await signedIn({}, "down");
    await d.ctx.logout();
    expect(d.el("auth-error").textContent).not.toBe("");
    expect([off(), ...gone()]).toEqual([1, "", "none", 0]);
  });
});

describe("signing out with a token", () => {
  it("tells the server and the browser, and waits for neither", async () => {
    const { d, order } = await page();
    await d.ctx.logout();
    expect(order).toEqual(["/push/unsubscribe Bearer tok", "browser off"]);
    expect(d.sent.find((r) => r.path === "/push/unsubscribe")!.body).toEqual({ endpoint: ENDPOINT });
    expect(d.raw.find(([url]) => String(url).endsWith("/push/unsubscribe"))![1]).toMatchObject({ keepalive: true });
    expect([d.local.has("sb_token"), d.run("AUTH_TOKEN"), d.reloads.length]).toEqual([false, "", 1]);
  });

  it.each([["cannot be reached", () => "down"], ["never answers", never]])("when the server %s, signs out all the same", async (_name, reply) => {
    const { d, order } = await page({ answer: (r) => (r.path === "/push/unsubscribe" ? reply() : undefined) });
    await d.ctx.logout();
    expect(order.at(-1)).toBe("browser off");
    expect([d.run("AUTH_TOKEN"), d.reloads.length]).toEqual(["", 1]);
  });

  it("asks nothing of a browser that has no notifications", async () => {
    const { d, order } = await page({ subscribed: false });
    await d.ctx.logout();
    expect(order).toEqual([]);
    expect(d.reloads).toHaveLength(1);
  });
});

describe("opening the dashboard", () => {
  it("turns off a subscription that is someone else's, or that the server no longer has", async () => {
    const { d, order, state } = await page({ mine: false });
    await d.ctx.loadNotificationsState();
    await settle();
    expect(order).toEqual(["/push/check Bearer tok", "browser off"]);
    expect(state.subscribed).toBe(false);
    expect(d.run("notificationsSubscribed")).toBe(false);
  });

  it("keeps the person's own, and changes nothing when the server cannot say", async () => {
    for (const answer of [undefined, () => "down" as any, () => ({ status: 404, body: { ok: false } })]) {
      const { d, order, state } = await page({ answer: answer && ((r) => (r.path === "/push/check" ? answer() : undefined)) });
      await d.ctx.loadNotificationsState();
      expect(order).toEqual(["/push/check Bearer tok"]);
      expect(state.subscribed).toBe(true);
      expect(d.run("notificationsSubscribed")).toBe(true);
    }
  });

  it("sends nothing from a browser without notifications", async () => {
    const { d, order } = await page({ subscribed: false });
    await d.ctx.loadNotificationsState();
    expect(order).toEqual([]);
  });

  it("a session that ends by itself leaves them on: they are the person's, who may come back", async () => {
    const { d, order } = await page();
    d.ctx.sessionEnded("invalid_token");
    await settle();
    expect(order).toEqual([]);
  });
});
