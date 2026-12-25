/** Settings > Sign-in > Account sync: who sees which buttons, and that the token shows once and leaves with the section. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const SOURCE = readFileSync(resolve(ROOT, "public/js/account-sync.js"), "utf8");

function load(token: { createdAt: number; lastUsedAt: number | null } | null, mayChange = true) {
  const els = new Map<string, any>();
  const el = (id: string) => {
    if (!HTML.includes(`id="${id}"`)) return null; // an id the page does not have is a bug, not an empty element
    if (!els.has(id)) els.set(id, { hidden: false, textContent: "", focus() {} });
    return els.get(id);
  };
  const server = { token };
  const sent: string[] = [];
  const confirms: any[] = [];
  let hold: Promise<void> | undefined;
  const failing = new Set<string>();
  const ctx: any = {
    WORKER_URL: "https://ms.test", AUTH_TOKEN: "t", orgSamePerson: () => () => true, licenseWaits: () => false, document: { getElementById: el }, window: { location: { origin: "https://ms.test" } },
    t: (key: string) => key, formatDateUI: () => "today", showToast() {}, settingsCopy: (text: string) => sent.push(`copy ${text}`),
    settingsOriginOf: (url: string) => url, openDangerConfirm: (options: any) => confirms.push(options),
    fetch: async (_url: string, { method }: { method: string }) => {
      sent.push(method);
      if (failing.has(method)) return { ok: false, json: async () => ({ error: "no" }) };
      if (method === "POST") { await hold; server.token = { createdAt: 1, lastUsedAt: null }; }
      if (method === "DELETE") server.token = null;
      return { ok: true, json: async () => ({ ok: true, mayChange, token: method === "POST" ? "sbs_secret" : server.token }) };
    },
  };
  vm.createContext(ctx);
  vm.runInContext(SOURCE, ctx);
  return { ctx, sent, confirms, failing, at: (id: string) => el(`account-sync-${id}`), holdPost: (p: Promise<void>) => { hold = p; } };
}

describe("account sync in Settings", () => {
  it("shows a new token once, and drops it when the section is left", async () => {
    const { ctx, at, sent } = load(null);
    await ctx.loadAccountSync();
    expect([at("state").textContent, at("create").hidden, at("revoke").hidden, at("reveal").hidden]).toEqual(["accountSync.off", false, true, true]);
    await ctx.createAccountSyncToken();
    expect([at("token").textContent, at("reveal").hidden, at("address").textContent]).toEqual(["sbs_secret", false, "https://ms.test/scim/v2"]);
    ctx.copyAccountSync("token");
    expect(sent.at(-1)).toBe("copy sbs_secret");
    ctx.closeAccountSync();
    expect([at("token").textContent, at("reveal").hidden]).toEqual(["", true]);
  });
  it("does not show a token whose answer comes after the section was left", async () => {
    const { ctx, at, holdPost } = load(null);
    let go = () => {};
    holdPost(new Promise((r) => { go = r; }));
    const making = ctx.createAccountSyncToken();
    ctx.closeAccountSync();
    go();
    await making;
    expect([at("token").textContent, at("reveal").hidden]).toEqual(["", true]);
  });
  it("does not end a token while a new one is being made", async () => {
    const { ctx, at, sent, confirms, holdPost } = load({ createdAt: 1, lastUsedAt: 2 });
    await ctx.loadAccountSync();
    ctx.createAccountSyncToken();
    ctx.revokeAccountSyncToken();
    let go = () => {};
    holdPost(new Promise((r) => { go = r; }));
    const making = confirms[0].onConfirm(false, () => {});
    expect([at("create").disabled, at("revoke").disabled]).toEqual([true, true]);
    await confirms[1].onConfirm(false, () => {});
    go();
    await making;
    expect(sent).not.toContain("DELETE");
    expect([at("token").textContent, at("create").disabled]).toEqual(["sbs_secret", false]);
  });
  it("keeps a new token on screen when the status after it cannot be read", async () => {
    const { ctx, at, failing } = load(null);
    await ctx.loadAccountSync();
    failing.add("GET");
    await ctx.createAccountSyncToken();
    expect([at("token").textContent, at("setup").hidden, at("reveal").hidden]).toEqual(["sbs_secret", false, false]);
  });
  it("asks before replacing or ending a token that is in use", async () => {
    const { ctx, sent, confirms, at } = load({ createdAt: 1, lastUsedAt: 2 });
    await ctx.loadAccountSync();
    expect(at("state").textContent).toBe("accountSync.used");
    ctx.createAccountSyncToken();
    ctx.revokeAccountSyncToken();
    expect([sent, confirms.length]).toEqual([["GET"], 2]);
    let closed = 0;
    await confirms[1].onConfirm(false, () => closed++);
    expect([sent, closed, at("state").textContent]).toEqual([["GET", "DELETE", "GET"], 1, "accountSync.off"]);
  });
  it("gives an admin who is not the owner the state and no buttons", async () => {
    const { ctx, at } = load({ createdAt: 1, lastUsedAt: null }, false);
    await ctx.loadAccountSync();
    expect([at("state").textContent, at("create").hidden, at("revoke").hidden]).toEqual(["accountSync.waiting", true, true]);
  });
});
