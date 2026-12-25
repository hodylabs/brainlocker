/** A sync that is ended halfway neither saves its items twice nor starts over each time. Every provider goes through the same store. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduledIntegrationSync, settleProgress } from "../../src/integrations/mirror";
import { loadIntegration, saveIntegration } from "../../src/integrations";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import worker from "../../src/index";
import { endedAfter } from "../helpers/ended";
import { makeTrashEnv, type TrashEnv } from "../helpers/trash-env";

const mail = vi.hoisted(() => ({ uids: [] as number[] }));
vi.mock("../../src/integrations/imap", () => ({
  ImapClient: {
    connect: async () => ({
      login: async () => {}, selectInbox: async () => {}, close: async () => {},
      uidSearchSince: async () => mail.uids,
      uidFetchHeaders: async () => mail.uids.map(uid => ({ uid, size: 100, headers: { "message-id": `<m${uid}@example.com>`, from: "Ann <ann@example.com>", subject: `Item ${uid}`, date: "Mon, 01 Jan 2026 10:00:00 +0000" } })),
      uidFetchBody: async (uid: number) => new TextEncoder().encode(`From: Ann <ann@example.com>\r\nSubject: Item ${uid}\r\nMessage-ID: <m${uid}@example.com>\r\nContent-Type: text/plain\r\n\r\nHello ${uid}\r\n`),
    }),
  },
  parseHeaders: () => ({}), imapDate: () => "",
}));

/** What the other side has: item number to its version. */
let there: Map<number, number>;
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

const PROVIDERS = {
  notion: { token: "tok" },
  "calendar-google": { token: "https://cal.example/x.ics" },
  "email-gmail": { token: JSON.stringify({ email: "me@example.com", appPassword: "pw" }) },
};
type Provider = keyof typeof PROVIDERS;

const start = Date.now() + 5 * 86_400_000;
function fakeWeb() {
  vi.stubGlobal("fetch", vi.fn(async (input: any) => {
    const url = String(typeof input === "string" ? input : input.url);
    if (url.includes("cal.example")) {
      const events = [...there].flatMap(([n, v]) => ["BEGIN:VEVENT", `UID:e${n}`, `DTSTAMP:${stamp(start)}`, `LAST-MODIFIED:${stamp(start + v * 1000)}`, `DTSTART:${stamp(start + n * 1000)}`, `DTEND:${stamp(start + n * 1000)}`, `SUMMARY:Item ${n} text ${v}`, "END:VEVENT"]);
      const text = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", ...events, "END:VCALENDAR"].join("\r\n");
      return new Response(text, { status: 200 });
    }
    if (url.endsWith("/search")) {
      return json({ has_more: false, results: [...there].map(([n, v]) => ({
        object: "page", id: `p${n}`, last_edited_time: `2026-01-0${v}T00:00:0${n}.000Z`, url: `https://notion.so/p${n}`, archived: false, in_trash: false,
        properties: { title: { type: "title", title: [{ plain_text: `Item ${n} text ${v}` }] } },
      })) });
    }
    return json({ has_more: false, results: [] });
  }));
}

let t: TrashEnv;
const connect = (id: Provider, more: object = {}) => saveIntegration(t.env, {
  provider: id, authKind: "token", credentials: { token: PROVIDERS[id].token }, config: {}, status: "connected", workspaceName: "me",
  lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 7, updatedAt: 0, ...more,
});
/** Hours in which the run is ended after `left` calls, then hours in which it is not. */
async function hours(left: number, cut: number, whole = 3): Promise<boolean> {
  let ended = false;
  for (let i = 0; i < cut; i++) ended = (await endedAfter(t.env, left, e => runScheduledIntegrationSync(e))).ended || ended;
  for (let i = 0; i < whole; i++) await runScheduledIntegrationSync(t.env);
  return ended;
}
const texts = async () => (await t.all<{ content: string }>(`SELECT content FROM entries`)).map(r => /Item \d+( text \d)?/.exec(r.content)![0]).sort();
const rows = async () => (await t.one<{ n: number }>(`SELECT COUNT(*) AS n FROM sign_in_state WHERE name LIKE 'SYNC:%'`))!.n;

beforeEach(async () => {
  there = new Map([[1, 1], [2, 1], [3, 1], [4, 1]]);
  mail.uids = [...there.keys()];
  vi.spyOn(console, "error").mockImplementation(() => {});
  fakeWeb();
  t = await makeTrashEnv();
});
afterEach(() => { t.close(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe.each(Object.keys(PROVIDERS) as Provider[])("a sync of %s that is ended", (id) => {
  const expected = () => [...there].map(([n, v]) => id === "email-gmail" ? `Item ${n}` : `Item ${n} text ${v}`).sort();

  it("saves each item once, wherever it ends", async () => {
    for (let left = 0; ; left++) {
      if (left) { t.close(); t = await makeTrashEnv(); }
      await connect(id);
      const ended = await hours(left, 3);
      expect(await texts(), `ended after ${left}`).toEqual(expected());
      if (id !== "email-gmail") expect(Object.keys((await loadIntegration(t.env, id))!.itemMap), `ended after ${left}`).toHaveLength(4);
      expect(await rows(), `ended after ${left}`).toBe(0);
      if (!ended) break;
    }
  });

  if (id !== "email-gmail") it("takes over a change and a removal once, with one event for the removal", async () => {
    for (let left = 0; ; left++) {
      if (left) { t.close(); t = await makeTrashEnv(); }
      there = new Map([[1, 1], [2, 1], [3, 1], [4, 1]]);
      await connect(id);
      await hours(0, 0);
      there = new Map([[1, 2], [2, 2], [4, 1]]);
      const ended = await hours(left, 2);
      expect(await texts(), `ended after ${left}`).toEqual(expected());
      const gone = await t.all(`SELECT id FROM entries_trash`);
      expect(gone, `ended after ${left}`).toHaveLength(1);
      expect(await t.all(`SELECT entry_id AS id FROM entry_events WHERE event = 'deleted'`), `ended after ${left}`).toEqual(gone);
      if (!ended) break;
    }
  });
});

describe("what an ended sync had done", () => {
  it("lets a long list get done although no run ever reaches its end", async () => {
    there = new Map(Array.from({ length: 5 }, (_, i) => [i + 1, 1]));
    await connect("notion");
    const whole = await endedAfter(t.env, 10_000, e => runScheduledIntegrationSync(e));
    t.close(); t = await makeTrashEnv();
    await connect("notion");
    await hours(Math.ceil(whole.calls.length * 0.6), 6, 0);
    expect(await texts()).toHaveLength(5);
  });

  it("does not let one connection keep the turn of the others", async () => {
    await connect("notion");
    await connect("calendar-google", { updatedAt: 1 });
    // Each run ends in the listing, before anything is saved.
    const real = globalThis.fetch as any;
    let listing = () => {};
    vi.stubGlobal("fetch", vi.fn(async (input: any) => (String(input).includes("notion") ? new Promise(() => listing()) : real(input))));
    for (let i = 0; i < 2; i++) {
      const listed = new Promise<void>(r => { listing = r; });
      await Promise.race([runScheduledIntegrationSync(t.env), listed]);
    }
    expect((await loadIntegration(t.env, "notion"))!.lastSyncedAt).toBeNull();
    expect((await loadIntegration(t.env, "calendar-google"))!.lastSyncedAt).not.toBeNull();
  });

  it("is waited for by a move and a disconnect that need it, and not by a disconnect that keeps the notes", async () => {
    await connect("notion");
    const db = t.env.DB;
    await db.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SYNC:notion:7:p2', '{"entryId":"y","version":"v"}', '', 1)`).run();
    const ask = (action: string, body: object) => worker.fetch(new Request(`http://localhost/integrations/notion/${action}`, {
      method: "POST", headers: { Authorization: `Bearer ${t.env.AUTH_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), t.env, { waitUntil() {}, passThroughOnException() {} } as any);
    // The database cannot say whether the connection is an old copy. Its secret can still be removed.
    const { prepare } = db;
    const spy = vi.spyOn(db, "prepare").mockImplementation((sql: string) => {
      if (sql.includes("app_secrets") && /^\s*SELECT/.test(sql)) throw new Error("busy");
      return prepare.call(db, sql);
    });
    try {
      expect((await ask("move", {})).status).toBe(409);
      expect((await ask("disconnect", { purge: true })).status).toBe(409);
      expect((await loadIntegration(t.env, "notion"))!.itemMap).toEqual({});
      expect(await rows()).toBe(1);
      expect((await ask("disconnect", {})).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(await loadIntegration(t.env, "notion")).toBeNull();
  });

  it("does not go to another account's connection", async () => {
    await connect("notion");
    await t.env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('SYNC:notion:6:p1', '{"entryId":"x","version":"v"}', '', 1), ('SYNC:notion:7:p2', '{"entryId":"y","version":"v"}', '', 1)`).run();
    await settleProgress(t.env, "notion");
    expect((await loadIntegration(t.env, "notion"))!.itemMap).toEqual({ p2: { entryId: "y", version: "v" } });
    expect(await rows()).toBe(0);
  });
});
