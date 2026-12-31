/**
 * An email sync that loses its target mid-batch must not move the checkpoint, or the messages it could not
 * save fall out of the next search window and are never seen again.
 */
import { describe, it, expect, vi } from "vitest";
import { makeMemoryKV } from "../helpers/make-env";
import { MirrorTargetChangedError } from "../../src/integrations/framework";
import type { IntegrationRecord, MirrorStore } from "../../src/integrations/framework";

const raw = (n: number) => new TextEncoder().encode(
  `From: Ann <ann@example.com>\r\nTo: me@example.com\r\nSubject: Note ${n}\r\nMessage-ID: <m${n}@example.com>\r\nDate: Mon, 01 Jan 2026 10:00:00 +0000\r\nContent-Type: text/plain\r\n\r\nHello ${n}\r\n`,
);

vi.mock("../../src/integrations/imap", () => ({
  ImapClient: {
    connect: async () => ({
      login: async () => {},
      selectInbox: async () => {},
      uidSearchSince: async () => [1, 2],
      uidFetchHeaders: async () => [1, 2].map((uid) => ({
        uid, size: 100,
        headers: { "message-id": `<m${uid}@example.com>`, from: "Ann <ann@example.com>", subject: `Note ${uid}`, date: "Mon, 01 Jan 2026 10:00:00 +0000" },
      })),
      uidFetchBody: async (uid: number) => raw(uid),
      close: async () => {},
    }),
  },
  parseHeaders: () => ({}),
  imapDate: () => "",
}));

import { makeEmailProvider } from "../../src/integrations/email";

const svc = { id: "email-gmail", name: "Gmail", host: "imap.gmail.com", connectLabel: "", connectPlaceholder: "", connectHint: "" };

describe("email sync when the target changes during the last batch", () => {
  it("does not advance the checkpoint, and the message it could not save is saved on the next sync", async () => {
    const kv = makeMemoryKV();
    const record: IntegrationRecord = {
      provider: svc.id, authKind: "token",
      credentials: { token: JSON.stringify({ email: "me@example.com", appPassword: "pw" }) },
      config: {}, status: "connected", workspaceName: "me", lastSyncedAt: null, lastSyncError: null,
      itemMap: {}, createdAt: 0, updatedAt: 0,
    };
    await kv.put(`integrations:${svc.id}`, JSON.stringify(record));
    const provider = makeEmailProvider(svc);

    const saved: string[] = [];
    let changed = true;
    const store: MirrorStore = {
      createEntry: async (content) => {
        // The first message lands; the target changes before the second.
        if (changed && saved.length === 1) throw new MirrorTargetChangedError();
        saved.push(content);
        return `e-${saved.length}`;
      },
      updateEntry: async () => "updated",
      deleteEntry: async () => {}, liveEntries: async () => new Set<string>(),
    };
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = await provider.sync({ OAUTH_KV: kv }, store);
    quiet.mockRestore();
    expect(first).toMatchObject({ ok: true, created: 1, failed: 1, remaining: 0 });
    const afterFirst = JSON.parse((await kv.get(`integrations:${svc.id}`)) as string);
    expect(afterFirst.config.checkpoint).toBeUndefined();
    expect(saved).toHaveLength(1);

    changed = false;
    const second = await provider.sync({ OAUTH_KV: kv }, store);
    expect(second).toMatchObject({ ok: true, created: 1 });
    expect(saved).toHaveLength(2);
    expect(saved.some((c) => c.includes("Note 2"))).toBe(true);
  });
});
