/** A sync that is ended halfway neither saves its items twice nor starts over each time. Every provider goes through the same store. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduledIntegrationSync, settleProgress } from "../../src/integrations/mirror";
import { loadIntegration, saveIntegration } from "../../src/integrations";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import worker from "../../src/index";
import { resolveConfig } from "../../src/config";
import { purgeTrash } from "../../src/memory/trash";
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

describe("a memory deleted here that the other side still has", () => {
  const post = (path: string, body: object) => worker.fetch(new Request(`http://localhost${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${t.env.AUTH_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), t.env, { waitUntil() {}, passThroughOnException() {} } as any);
  const noteOf = async (n: number) => (await t.one<{ id: string }>(`SELECT id FROM entries WHERE content LIKE ?`, `%Item ${n}%`))?.id;
  const hour = () => runScheduledIntegrationSync(t.env);
  const status = async (id: Provider) => ((await (await worker.fetch(new Request("http://localhost/integrations", { headers: { Authorization: `Bearer ${t.env.AUTH_TOKEN}` } }), t.env, { waitUntil() {}, passThroughOnException() {} } as any)).json()) as any).integrations.find((i: any) => i.provider === id);

  it.each(["notion", "calendar-google"] as const)("stays deleted when it changes in %s, and syncs again once it is restored", async (id) => {
    await connect(id);
    await hour();
    const gone = (await noteOf(2))!;
    expect((await post("/forget", { id: gone })).status).toBe(200);

    there.set(2, 2);
    await hour();
    expect(await texts()).toEqual(["Item 1 text 1", "Item 3 text 1", "Item 4 text 1"]);
    expect(await rows()).toBe(0);
    // It is not one of the notes, and not one that was left out for a password.
    expect(await status(id)).toMatchObject({ itemCount: 3 });
    expect((await status(id)).skippedCount).toBeUndefined();

    // Not asked for again each hour.
    there.set(2, 3);
    const fetched = vi.mocked(globalThis.fetch).mock.calls.length;
    await hour();
    expect(await texts()).toHaveLength(3);
    expect(vi.mocked(globalThis.fetch).mock.calls.length - fetched).toBe(1);

    // The same memory, with what changed while it was away.
    expect((await post("/restore", { id: gone })).status).toBe(200);
    await hour();
    expect(await noteOf(2)).toBe(gone);
    expect(await texts()).toContain("Item 2 text 3");
    there.set(2, 4);
    await hour();
    expect(await texts()).toEqual(["Item 1 text 1", "Item 2 text 4", "Item 3 text 1", "Item 4 text 1"]);
  });

  it.each(["notion", "calendar-google"] as const)("stays deleted after the trash of %s was emptied, and wherever the sync ends", async (id) => {
    await connect(id);
    await hour();
    await post("/forget", { id: await noteOf(2) });
    await t.env.DB.prepare(`DELETE FROM entries_trash`).run();
    there = new Map([[1, 2], [2, 2], [3, 2], [4, 2]]);
    for (let left = 0; left < 25; left++) await endedAfter(t.env, left, e => runScheduledIntegrationSync(e));
    await hour();
    expect(await texts()).toEqual(["Item 1 text 2", "Item 3 text 2", "Item 4 text 2"]);
  });

  it.each(["notion", "calendar-google"] as const)("is saved as new when it was removed in %s and is there again", async (id) => {
    await connect(id);
    await hour();
    await post("/forget", { id: await noteOf(2) });
    there.set(2, 2);
    await hour();
    there.delete(2);
    await hour();
    expect((await loadIntegration(t.env, id))!.itemMap).not.toHaveProperty(id === "notion" ? "p2" : "e2");
    there.set(2, 3);
    await hour();
    expect(await texts()).toContain("Item 2 text 3");
  });

  it.each(["retention", "merged"])("comes back when it changes, if a person did not delete it (%s)", async (reason) => {
    await connect("notion");
    await hour();
    await post("/forget", { id: await noteOf(2) });
    await t.env.DB.prepare(`UPDATE entries_trash SET reason = ?`).bind(reason).run();
    there.set(2, 2);
    await hour();
    expect(await texts()).toContain("Item 2 text 2");
  });

  const forGood = async (id: string) => {
    const nonce = (await t.one<{ nonce: string }>(`SELECT nonce FROM entries_trash WHERE id = ?`, id))!.nonce;
    expect((await post("/forget", { id, permanent: true, confirm: id, nonce })).status).toBe(200);
  };
  const changeAt = (n: number) => { there.set(n, 2); };

  it.each((Object.keys(PROVIDERS) as Provider[]).flatMap(id => ["retention", "merged"].map(reason => [id, reason] as const)))(
    "%s: a person's delete for good is the last word, also after %s", async (id, reason) => {
      await connect(id);
      await hour();
      const gone = (await noteOf(2))!;
      await post("/forget", { id: gone });
      await t.env.DB.batch([
        t.env.DB.prepare(`UPDATE entries_trash SET reason = ?`).bind(reason),
        t.env.DB.prepare(`UPDATE entry_events SET payload = json_set(payload, '$.reason', ?) WHERE event = 'deleted'`).bind(reason),
      ]);
      await forGood(gone);
      changeAt(2);
      await hour();
      expect(await texts()).toHaveLength(3);
    });

  it.each([["retention", 4], ["merged", 4], ["forget", 3]] as const)("the trash emptying itself decides nothing (%s)", async (reason, notes) => {
    await connect("notion");
    await hour();
    await post("/forget", { id: await noteOf(2) });
    await t.env.DB.batch([
      t.env.DB.prepare(`UPDATE entries_trash SET reason = ?, deleted_at = 1`).bind(reason),
      t.env.DB.prepare(`UPDATE entry_events SET payload = json_set(payload, '$.reason', ?) WHERE event = 'deleted'`).bind(reason),
    ]);
    expect(await purgeTrash(t.env, await resolveConfig(t.env), { ceiling: 10, rowTarget: 1000 })).toMatchObject({ purged: 1 });
    changeAt(2);
    await hour();
    expect(await texts()).toHaveLength(notes);
  });

  it.each(["notion", "calendar-google"] as const)("%s: a memory restored after the sync saw it gone goes with the rest on disconnect", async (id) => {
    await connect(id);
    await hour();
    const [back, gone] = [(await noteOf(2))!, (await noteOf(3))!];
    await post("/forget", { id: back });
    await post("/forget", { id: gone });
    changeAt(2);
    changeAt(3);
    await hour();
    expect((await post("/restore", { id: back })).status).toBe(200);
    const res = await post(`/integrations/${id}/disconnect`, { purge: true });
    expect(await texts()).toEqual([]);
    // The one that is still in the trash was not kept, and not deleted twice.
    expect(await res.json()).toMatchObject({ done: true, purged: 3, kept: 0 });
  });

  it("counts a restored memory as kept when only the connection ends", async () => {
    await connect("notion");
    await hour();
    const back = (await noteOf(2))!;
    await post("/forget", { id: back });
    changeAt(2);
    await hour();
    await post("/restore", { id: back });
    expect(await (await post("/integrations/notion/disconnect", {})).json()).toMatchObject({ kept: 4 });
  });

  it("leaves a restored memory alone that is in somebody else's My Locker by now", async () => {
    await connect("notion");
    await hour();
    const back = (await noteOf(2))!;
    await post("/forget", { id: back });
    changeAt(2);
    await hour();
    await post("/restore", { id: back });
    await t.env.DB.batch([
      t.env.DB.prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('other', 'personal', '', 1)`),
      t.env.DB.prepare(`UPDATE entries SET workspace_id = 'other' WHERE id = ?`).bind(back),
    ]);
    expect(await (await post("/integrations/notion/disconnect", { purge: true })).json()).toMatchObject({ purged: 3, kept: 1 });
    expect(await noteOf(2)).toBe(back);
  });

  it("is never fetched again from a mailbox", async () => {
    await connect("email-gmail");
    await hour();
    await post("/forget", { id: await noteOf(2) });
    await hour();
    expect(await texts()).toEqual(["Item 1", "Item 3", "Item 4"]);
  });
});

it("a deleted event that is made longer stays deleted", async () => {
  await connect("calendar-google");
  let end = Date.now() + 3_600_000;
  const from = Date.now() - 3_600_000;
  vi.stubGlobal("fetch", vi.fn(async () => new Response(["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t//EN", "BEGIN:VEVENT", "UID:long", `DTSTAMP:${stamp(from)}`, `LAST-MODIFIED:${stamp(end)}`,
    `DTSTART:${stamp(from)}`, `DTEND:${stamp(end)}`, "SUMMARY:Item 1 text 1", "END:VEVENT", "END:VCALENDAR"].join("\r\n"), { status: 200 })));
  await runScheduledIntegrationSync(t.env);
  const [{ id }] = await t.all<{ id: string }>(`SELECT id FROM entries`);
  expect((await worker.fetch(new Request("http://localhost/forget", {
    method: "POST", headers: { Authorization: `Bearer ${t.env.AUTH_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ id }),
  }), t.env, { waitUntil() {}, passThroughOnException() {} } as any)).status).toBe(200);
  // The first change finds the deletion, the second is the one whose end was not followed.
  for (const later of [2, 3]) { end = from + later * 86_400_000; await runScheduledIntegrationSync(t.env); }
  const ends = Object.values((await loadIntegration(t.env, "calendar-google"))!.config!.calendarMeta as Record<string, { end: number }>).map(m => m.end);
  expect(ends).toEqual([Math.floor(end / 1000) * 1000]);
  expect(await texts()).toEqual([]);
});
