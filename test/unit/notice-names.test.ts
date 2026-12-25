/** No name somebody chose becomes a link in a mail or on a phone, and our own link stays one. */
import { describe, expect, it, vi } from "vitest";
vi.mock("../../src/push/send", async (real) => ({ ...(await real<object>()), sendOne: vi.fn(async () => ({ result: "sent", httpStatus: 201 })) }));
import { noticeEmail } from "../../src/notify/email";
import { sendPush, type Device } from "../../src/notify/push";
import { sendOne } from "../../src/push/send";
import { describe as sentence, unlinked, withoutLink } from "../../src/notify/text";
import type { Notice } from "../../src/notify/types";
import { formatWebhook } from "../../src/notify/webhooks";

const J = "\u2060";
const OURS = "https://brain.example/#review";
/** One of every kind, so a new kind of notice does not compile until it is here. */
const every = (name: string): { [K in Notice["type"]]: Notice & { type: K } } => ({
  approval_waiting: { type: "approval_waiting", teamId: "t", teamName: name, count: 1, requesterName: name, url: OURS },
  approval_reminder: { type: "approval_reminder", teamId: "t", teamName: name, count: 2, url: OURS },
  approval_result: { type: "approval_result", teamId: "t", requestId: "r", teamName: name, result: "approved", url: OURS },
  retention_set: { type: "retention_set", teamId: "t", teamName: name, days: 30, from: 0, url: OURS },
  owner_visit: { type: "owner_visit", id: "v", teamId: "", teamName: name, personName: name, left: false, merged: name, away: false, some: false, at: 0, url: OURS },
  odd_activity: { type: "odd_activity", id: "o", teamId: "", teamName: "", kind: "new_admin", personName: name, count: 1, at: 0, url: OURS },
  backup_failing: { type: "backup_failing", teamId: "", teamName: "", url: OURS },
  leavers_on: { type: "leavers_on", teamId: "", teamName: "", url: OURS },
  family_alert: { type: "family_alert", childId: "c", childName: name, what: "app", count: 1, url: OURS },
  family_weekly: { type: "family_weekly", childId: "c", childName: name, saved: 1, changed: 0, deleted: 0, read: null, url: OURS },
});
const NAMELESS = ["backup_failing", "leavers_on"];
const LINKS = ["https://login.example", "https://login.example/", "www.example.com", "example.com", "example.com/login/", "Go to a.b.example.co.uk now", "münchen.example/", "例え.テスト", "例え。テスト", "xn--r8jz45g.example", "192.0.2.1/x", "anna@example.com"];
/** What a mail app could take for an address: something before and after a dot, or a scheme. */
const LINKED = /:\/\/[^\u2060]|[\p{L}\p{N}][.\u3002][\p{L}\p{N}]/u;

describe("names in mail and push", () => {
  it.each(LINKS)("%s holds nothing to link, in the subject, both parts and the push, and looks the same", async (name) => {
    for (const notice of Object.values(every(name))) {
      const mail = noticeEmail(notice);
      vi.mocked(sendOne).mockClear();
      await sendPush({} as any, { content_free: 0 } as Device, notice);
      const pushed = vi.mocked(sendOne).mock.calls[0][2] as { body: string; path: string };
      const [text, html] = [mail.text.replace(`\n\n${OURS}\n\n`, " "), mail.html.replace(`<a href="${OURS}">`, "")];
      for (const part of [mail.subject, text, html, pushed.body]) expect(part, notice.type).not.toMatch(LINKED);
      expect(mail.text.split(OURS)).toHaveLength(2);
      expect(mail.html).toContain(`<a href="${OURS}">Open the dashboard</a>`);
      expect(pushed.path).toBe("/#review");
      if (!NAMELESS.includes(notice.type)) for (const part of [text, html, pushed.body]) expect(part.replaceAll(J, "")).toContain(name);
    }
  });

  it("an ordinary name keeps its look, and most keep every character", () => {
    for (const name of ["St. John", "Ann Lee", "Sales & Co.", "3 a.m. club"]) expect(unlinked(name).replaceAll(J, "")).toBe(name);
    expect(unlinked("St. John")).toBe("St. John");
    expect([unlinked("J.R. Smith"), unlinked("Dr.Lee")]).toEqual([`J.${J}R. Smith`, `Dr.${J}Lee`]);
  });

  it("nothing hidden goes to a webhook, whose reader may be a program", () => {
    for (const format of ["teams", "google_chat", "discord", "generic"] as const) expect(JSON.stringify(formatWebhook(format, every("example.com").approval_waiting as any))).not.toContain(J);
    expect(sentence(every("example.com").approval_waiting)).not.toContain(J);
  });

  it("a synced name has no address either when a hidden character splits it", () => {
    for (const name of ["a:\u202e//b.example", "a:/\u0000/b.example", "a:/\u200b/b.example", "::////b.example"]) expect(withoutLink(name)).not.toContain("://");
  });
});
