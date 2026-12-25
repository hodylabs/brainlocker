/** What each chat app is sent, and which addresses are accepted: src/notify/webhooks.ts and secret-box.ts. */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { formatWebhook, parseWebhookUrl, signWebhook } from "../../src/notify/webhooks";
import { open, seal } from "../../src/notify/secret-box";
import type { Notice } from "../../src/notify/types";
import type { Env } from "../../src/env";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1 } from "../helpers/sqlite-d1";
import { resetDatabaseInit } from "../../src/db/init";

const url = "https://brain.example/#review";
const notice: Notice = { type: "approval_waiting", teamId: "ws-1", teamName: "Platform", count: 2, requesterName: "Dana", url };
const sentence = "2 memories are waiting for approval in Platform. The newest is from Dana.";
const nasty = "*b* _i_ [x](https://evil.example) <users/all> @everyone <@&1> `c`\r\n# T";
const withNasty: Notice = { ...notice, requesterName: nasty };

describe("formatWebhook", () => {
  it("teams: an Adaptive Card whose text is never read as Markdown", () => {
    expect(formatWebhook("teams", notice)).toEqual({
      type: "message",
      attachments: [{
        contentType: "application/vnd.microsoft.card.adaptive",
        contentUrl: null,
        content: {
          $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
          type: "AdaptiveCard",
          version: "1.2",
          body: [{ type: "RichTextBlock", inlines: [{ type: "TextRun", text: sentence }] }],
          actions: [{ type: "Action.OpenUrl", title: "Open the dashboard", url }],
        },
      }],
    });
    const { body } = (formatWebhook("teams", withNasty) as any).attachments[0].content;
    expect(body.map((b: any) => b.type)).toEqual(["RichTextBlock"]);
    expect(body[0].inlines[0].text).not.toMatch(/[\r\n]/);
  });

  it("google_chat: one text message, with the characters that format or mention replaced", () => {
    expect(formatWebhook("google_chat", notice)).toEqual({ text: `${sentence}\n${url}` });
    const { text } = formatWebhook("google_chat", withNasty) as { text: string };
    expect(text.split("\n")).toHaveLength(2);
    expect(text.split("\n")[0]).not.toMatch(/[*_~`<>]|:\/\//);
  });

  it("discord: no mention can ping, names are escaped and no preview is shown", () => {
    expect(formatWebhook("discord", notice)).toEqual({ content: `${sentence}\n${url}`, allowed_mentions: { parse: [] }, flags: 4 });
    const { content } = formatWebhook("discord", withNasty) as { content: string };
    expect(content.split("\n")).toHaveLength(2);
    expect(content).toContain("\\*b\\* \\_i\\_ \\[x\\]\\(https\\://evil.example\\) \\<users/all>");
    expect(content).not.toMatch(/@everyone|<@&/);
  });

  it("generic: the notice's own fields and the sentence", () => {
    expect(formatWebhook("generic", notice)).toEqual({ ...notice, text: sentence });
    const { requesterName, teamName } = formatWebhook("generic", { ...withNasty, teamName: "T".repeat(500) }) as Record<string, string>;
    expect(requesterName).not.toMatch(/[\r\n]/);
    expect(teamName).toHaveLength(120);
  });

  it("leaves the link out when there is none", () => {
    const bare = { ...notice, url: "" };
    expect(formatWebhook("discord", bare)).toMatchObject({ content: sentence });
    expect(formatWebhook("google_chat", bare)).toEqual({ text: sentence });
    expect((formatWebhook("teams", bare) as any).attachments[0].content.actions).toBeUndefined();
  });
});

describe("signWebhook", () => {
  it("is an HMAC-SHA256 of <timestamp>.<body>", async () => {
    expect(await signWebhook("key", "1700000000", '{"a":1}')).toBe(createHmac("sha256", "key").update('1700000000.{"a":1}').digest("hex"));
  });
});

describe("parseWebhookUrl", () => {
  it.each([
    "https://hooks.example.com/a?b=c", "https://prod-1.westus.logic.azure.com:443/workflows/x", "https://discord.com/api/webhooks/1/t",
  ])("accepts %s", (address) => { expect(parseWebhookUrl(address).protocol).toBe("https:"); });

  it.each([
    "", "nope", "http://hooks.example.com/", "ftp://hooks.example.com/", "https://user:pw@hooks.example.com/",
    "https://127.0.0.1/", "https://2130706433/", "https://0x7f.1/", "https://8.8.8.8/", "https://[::1]/", "https://[::ffff:10.0.0.1]/",
    "https://localhost/", "https://localhost./", "https://app.localhost/", "https://intranet/", "https://127.0.0.1./",
    "https://nas.local/", "https://db.internal/", "https://db.internal./", "https://db.internal../", "https://localhost../", "https://x.home.arpa/", "https://wiki.corp/", "https://pc.lan/",
    "https://10.0.0.1.nip.io/", "https://10-0-0-1.sslip.io/", "https://localtest.me/", "https://METADATA.google.INTERNAL/",
  ])("refuses %s", (address) => { expect(() => parseWebhookUrl(address)).toThrow(/address/); });

  it("never repeats the address in its message", () => {
    expect(() => parseWebhookUrl("https://secret-token.internal/abc")).toThrow(expect.not.objectContaining({ message: expect.stringContaining("secret-token") }));
  });
});

describe("the secret box", () => {
  const env = { NOTIFY_KEY: "k".repeat(43) } as Env;

  it("opens what it sealed, and no two seals look alike", async () => {
    const [a, b] = [await seal(env, "https://x.example/t", "row-1:url"), await seal(env, "https://x.example/t", "row-1:url")];
    expect(a).not.toBe(b);
    expect(a).not.toContain("x.example");
    expect(await open(env, a, "row-1:url")).toBe("https://x.example/t");
  });

  it("does not open in another row or column, after a change, or with another key", async () => {
    const sealed = await seal(env, "text", "row-1:url");
    const changed = sealed.slice(0, -2) + (sealed.endsWith("AA") ? "BB" : "AA");
    const attempts = await Promise.allSettled([
      open(env, sealed, "row-2:url"), open(env, sealed, "row-1:key"), open(env, changed, "row-1:url"), open(env, "junk", "row-1:url"),
      open({ NOTIFY_KEY: "z".repeat(43) } as Env, sealed, "row-1:url"),
    ]);
    expect(attempts.map(a => a.status === "rejected" && a.reason.message)).toEqual(Array(5).fill(expect.stringContaining("cannot be read")));
  });

  it("says when NOTIFY_KEY is too short", async () => {
    await expect(seal({ NOTIFY_KEY: "short" } as Env, "text", "r")).rejects.toThrow("32 characters");
  });

  it("without NOTIFY_KEY seals under a key of its own, made on the first seal and never on an open", async () => {
    resetSettingsKeyCache();
    resetDatabaseInit();
    const own = makeTestEnv(undefined, { DB: makeSqliteD1().db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await expect(open(own, "a.b", "row-1:url")).rejects.toThrow("cannot be read");
    expect(await own.OAUTH_KV.get("settings:key:v1")).toBeNull();
    const sealed = await seal(own, "https://x.example/t", "row-1:url");
    expect(await open(own, sealed, "row-1:url")).toBe("https://x.example/t");
    // Once NOTIFY_KEY is added, what was sealed without it no longer opens: add the webhook again.
    await expect(open({ ...own, NOTIFY_KEY: "k".repeat(43) }, sealed, "row-1:url")).rejects.toThrow("cannot be read");
  });
});
