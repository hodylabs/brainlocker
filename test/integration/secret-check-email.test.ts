/**
 * Credential check, email sync: a message whose text holds a key is not stored and is marked seen, so it is not
 * fetched and tried again at every sync. (The IMAP client opens a TLS socket, so the class is stubbed, as in
 * test/unit/integration-sync-lost-update.test.ts.)
 */
import { describe, it, expect, vi } from "vitest";
import { makeMemoryKV } from "../helpers/make-env";
import { loadIntegration, makeEmailProvider } from "../../src/integrations";
import type { IntegrationRecord, MirrorStore } from "../../src/integrations";

const KEY = ["gh", "p_", "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0FsKq8Z"].join("");
const imap = vi.hoisted(() => ({ fetchedBodies: 0, key: "", uid: 7 }));
vi.mock("../../src/integrations/imap", () => ({
  ImapClient: {
    connect: async () => ({
      login: async () => {},
      selectInbox: async () => ({ exists: 1 }),
      uidSearchSince: async () => [imap.uid],
      uidFetchHeaders: async () => [{
        uid: imap.uid, size: 400,
        headers: { "message-id": `<msg-${imap.uid}@example.com>`, from: "Alice <alice@example.com>", subject: "Hello", date: "Mon, 1 Jan 2026 10:00:00 +0000" },
      }],
      uidFetchBody: async () => {
        imap.fetchedBodies++;
        return new TextEncoder().encode(`From: Alice <alice@example.com>\r\nSubject: Hello\r\nMessage-ID: <msg-7@example.com>\r\nContent-Type: text/plain\r\n\r\nUse this token: ${imap.key}\r\n`);
      },
      close: async () => {},
    }),
  },
}));

const svc = { id: "email-gmail", name: "Gmail", host: "imap.gmail.com", connectLabel: "", connectPlaceholder: "", connectHint: "" };
const record = (): IntegrationRecord => ({
  provider: "email-gmail", authKind: "token", credentials: { token: JSON.stringify({ email: "me@example.com", appPassword: "pw" }) },
  config: {}, status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 1, updatedAt: 1,
});

describe("email sync with a message that holds a key", () => {
  it("is skipped once: counted, marked seen, and not fetched again", async () => {
    imap.key = KEY;
    const kv = makeMemoryKV();
    await kv.put("integrations:email-gmail", JSON.stringify(record()));
    const store = { createEntry: vi.fn(async () => ""), updateEntry: vi.fn(), deleteEntry: vi.fn() } as unknown as MirrorStore;
    const provider = makeEmailProvider(svc);

    const first: any = await provider.sync({ OAUTH_KV: kv }, store);
    expect(first).toMatchObject({ ok: true, created: 0, failed: 0, skipped: 1 });
    const rec = (await loadIntegration({ OAUTH_KV: kv }, "email-gmail"))!;
    expect((rec.config as any).ingestedIds).toEqual(["<msg-7@example.com>"]);
    expect(rec.lastSkipped).toBe(1);

    const second: any = await provider.sync({ OAUTH_KV: kv }, store);
    expect(second.skipped).toBeUndefined();
    expect(imap.fetchedBodies).toBe(1);
    expect(store.createEntry).toHaveBeenCalledTimes(1);
    // The next run found nothing new to skip, and the count is not overwritten by it.
    expect((await loadIntegration({ OAUTH_KV: kv }, "email-gmail"))!.lastSkipped).toBe(1);

    // A second skipped message adds to the running total.
    imap.uid = 8;
    const third: any = await provider.sync({ OAUTH_KV: kv }, store);
    expect(third).toMatchObject({ skipped: 1 });
    expect((await loadIntegration({ OAUTH_KV: kv }, "email-gmail"))!.lastSkipped).toBe(2);
  });
});
