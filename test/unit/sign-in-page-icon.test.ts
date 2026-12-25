import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { inviteWords } from "../../src/oauth/invite-words";
import { invitePageHtml } from "../../src/passkeys/pages";

// Without a link the browser asks for /favicon.ico, which is not there.
it("a sign-in page names an icon that the app has", () => {
  const icon = invitePageHtml(inviteWords(new Request("https://x.test/")), "Ada").match(/<link rel="icon"[^>]* href="([^"]+)"/)?.[1];
  expect(icon).toBeTruthy();
  expect(existsSync(`public${icon}`)).toBe(true);
});
