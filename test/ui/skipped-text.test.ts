/**
 * What the dashboard says when something was left out because it holds a password or key: the restore summary
 * (own line, memories and projects together, not "already present") and the integration card (a retry sentence
 * for pages and events, a different one for email, which is never looked at again). English and Italian.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");
const src = (f: string) => readFileSync(resolve(ROOT, f), "utf8");

function makeEl() {
  return { innerHTML: "", textContent: "", style: {} as Record<string, string>, hidden: false, classList: { add() {}, remove() {}, contains: () => false }, setAttribute() {}, querySelector: () => null, querySelectorAll: () => [], dataset: {} };
}

function restoreHtml(totals: Record<string, number>, locale: "en" | "it" = "en"): string {
  const el = makeEl();
  const ctx: any = { window: {}, console, fetch: () => {}, document: { getElementById: () => el, querySelectorAll: () => [] } };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  installI18n(ctx, locale);
  vm.runInContext(src("public/utils.js"), ctx);
  vm.runInContext(src("public/js/settings.js"), ctx);
  ctx.renderRestoreDone({ imported: 0, skipped: 0, failed: 0, too_large: 0, skipped_credential: 0, projects_skipped_credential: 0, edges_imported: 0, edges_failed: 0, projects_failed: 0, ...totals });
  return el.innerHTML;
}

function cardHtml(info: Record<string, unknown>, locale: "en" | "it" = "en"): string {
  const els = new Map<string, any>();
  const ctx: any = {
    console, setTimeout: () => 0, clearTimeout: () => {}, fetch: async () => { throw new Error("no fetch"); },
    document: {
      getElementById: (id: string) => { if (!els.has(id)) els.set(id, makeEl()); return els.get(id); },
      createElement: () => makeEl(), addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
      body: { style: {}, appendChild() {} },
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, locale);
  for (const f of ["public/utils.js", "public/js/state.js", "public/js/toast.js", "public/js/confirm-sheet.js", "public/js/integrations.js"]) vm.runInContext(src(f), ctx);
  vm.runInContext(`WORKER_URL = "https://example.test"; AUTH_TOKEN = "tok"; var TEAM_MODE = false`, ctx);
  return ctx.renderIntegrationCard({ provider: "notion", name: "Notion", connected: true, workspaceName: "ws", itemCount: 5, lastSyncedAt: 1771999999000, ...info });
}

it("a restore counts the projects it could not put back", () => {
  expect(restoreHtml({ imported: 3, projects_failed: 2 })).toContain("2 items couldn&#39;t be restored");
});

describe("restore summary", () => {
  it("gives credential skips their own line and does not call them already present", () => {
    const html = restoreHtml({ imported: 3, skipped: 2, skipped_credential: 2 });
    expect(html).not.toContain("already present");
    expect(html).toContain("2 memories, projects or skills were skipped because they contain a password or key");
  });

  it("counts skipped projects with the memories, and keeps real duplicates as already present", () => {
    const html = restoreHtml({ imported: 3, skipped: 4, skipped_credential: 1, projects_skipped_credential: 1 });
    expect(html).toContain("3 restored · 3 already present");
    expect(html).toContain("2 memories, projects or skills were skipped");
  });

  it("says nothing extra when nothing was skipped for a credential, and speaks Italian", () => {
    expect(restoreHtml({ imported: 3 })).not.toContain("password");
    expect(restoreHtml({ imported: 1, skipped_credential: 1 }, "it")).toContain("1 ricordo, progetto o skill è stato saltato perché contiene una password o una chiave");
  });
});

it("a restore says what was saved or left out for a card, account or ID number, and does not call it already present", () => {
  const html = restoreHtml({ imported: 3, skipped: 3, entries_skipped_sensitive: 2, skipped_sensitive: 3, saved_sensitive: 1 });
  expect(html).toContain("3 restored · 1 already present");
  expect(html).toContain("3 were left out because they have a card, account or ID number in them. 1 was saved in a shared locker with a card, account or ID number in it.");
  expect(restoreHtml({ skipped: 1, entries_skipped_sensitive: 1, skipped_sensitive: 1 }, "it")).toContain("1 è stato escluso perché contiene un numero di carta, di conto o di documento.");
});

describe("integration card", () => {
  it("counts what was synced to a shared locker with a private number in it", () => {
    expect(cardHtml({ savedSensitiveCount: 2 })).toContain("2 were saved in a shared locker with a card, account or ID number in them.");
    expect(cardHtml({})).not.toContain("ID number");
  });

  it("says a skipped page syncs once the key is removed upstream", () => {
    const html = cardHtml({ skippedCount: 2, category: "knowledge" });
    expect(html).toContain("2 items were left out because they contain a password, key or private number. They sync once that is removed upstream.");
  });

  it("says a skipped email will not be added later, and says so in Italian", () => {
    const html = cardHtml({ provider: "email-gmail", name: "Gmail", skippedCount: 1, category: "email" });
    expect(html).toContain("1 message was left out because it contains a password, key or private number. Messages are not looked at again, so it will not be added later.");
    expect(html).not.toContain("sync once that is removed");
    expect(cardHtml({ provider: "email-gmail", name: "Gmail", skippedCount: 2, category: "email" }, "it")).toContain("2 messaggi sono stati esclusi");
  });

  it("shows no line when nothing was skipped", () => {
    expect(cardHtml({})).not.toContain("left out");
  });
});
