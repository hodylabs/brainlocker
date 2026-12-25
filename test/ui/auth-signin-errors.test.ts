/**
 * The sign-in overlay's 401 message.
 *
 * Every 401 used to read "Invalid token", which for a suspended or removed
 * member is both wrong and a dead end: their token is fine, and no amount of
 * re-copying it will help. The Worker now says which of the three it is
 * (src/lib/identity.ts), and the overlay has to tell them who can fix it.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

/** i18n.js, state.js and auth.js, in page-load order. */
const SRC = ["public/js/i18n.js", "public/js/state.js", "public/js/auth.js"]
  .map((rel) => readFileSync(resolve(ROOT, rel), "utf8"))
  .join("\n");

const IDS = ["auth-url", "auth-token", "auth-error", "auth-connect", "auth-overlay", "app"];

function makeEl() {
  return {
    id: "",
    style: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    value: "",
    textContent: "",
    innerHTML: "",
    disabled: false,
    setAttribute() {},
    getAttribute: () => null,
    hasAttribute: () => false,
    appendChild() {},
    remove() {},
    focus() {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    dataset: {},
  };
}

/** Boots the overlay with a /list that answers `status` and `body`. */
function setup(status: number, body: unknown, locale: "en" | "it" = "en") {
  const elements = new Map<string, any>();
  for (const id of IDS) {
    const el = makeEl();
    el.id = id;
    elements.set(id, el);
  }
  elements.get("auth-url").value = "https://brain.example";
  elements.get("auth-token").value = "a-real-looking-token";

  const stored = new Map<string, string>();
  const ctx: any = {
    console,
    document: {
      documentElement: { lang: "en" },
      querySelector: () => makeEl(),
      querySelectorAll: () => [],
      getElementById: (id?: string) => elements.get(id ?? "") ?? makeEl(),
      createElement: () => makeEl(),
      addEventListener() {},
      removeEventListener() {},
      body: { style: {}, appendChild() {} },
    },
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => stored.set(k, v),
      removeItem: (k: string) => stored.delete(k),
    },
    navigator: { language: "en-US" },
    fetch: async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
    }),
    setTimeout,
    clearTimeout,
  };
  ctx.window = ctx;
  ctx.URL = URL;
  ctx.location = { origin: "https://brain.example" };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  ctx.initI18n(locale);
  // showApp() reaches into the rest of the dashboard, which is not loaded here.
  vm.runInContext(`showApp = function () { shown = true }; var shown = false`, ctx);
  return { ctx, els: elements, stored };
}

const errorText = (els: Map<string, any>) => els.get("auth-error").textContent;

describe("the Worker address", () => {
  it("is refused before the token is sent when it is plain http to another machine; http on this machine is allowed", async () => {
    for (const [url, refused] of [["http://brain.example", true], ["HTTP://10.0.0.5:8787", true], ["http://localhost:8787", false], ["http://127.0.0.1", false], ["https://brain.example", false]] as const) {
      const { ctx, els } = setup(401, { ok: false, code: "invalid_token" });
      const sent: string[] = [];
      const answer = ctx.fetch;
      ctx.fetch = (u: string, init: unknown) => { sent.push(u); return answer(u, init); };
      els.get("auth-url").value = url;
      ctx.location = { origin: new URL(url).origin };
      await ctx.connect();
      expect([url, errorText(els), sent.length]).toEqual(refused ? [url, "The Worker address must start with https://", 0] : [url, "Invalid token", 1]);
    }
  });

  it("is refused even when it is the page's own address, if that is plain http to another machine; a loopback page is fine", async () => {
    for (const [origin, refused] of [["http://brain.lan", true], ["http://localhost:8787", false]] as const) {
      const { ctx, els } = setup(401, { ok: false, code: "invalid_token" });
      ctx.location = { origin };
      const sent: string[] = [];
      const answer = ctx.fetch;
      ctx.fetch = (u: string, init: unknown) => { sent.push(u); return answer(u, init); };
      els.get("auth-url").value = origin;
      await ctx.connect();
      expect([origin, sent.length]).toEqual([origin, refused ? 0 : 1]);
    }
  });
});

describe("an address that is not the page's own", () => {
  // The page's policy connects to its own address only (public/_headers), and a token goes nowhere else.
  it.each([["en", "Open Brain Locker at that address:"], ["it", "Apri Brain Locker a quell’indirizzo:"]] as const)("gets a link there instead of the token (%s)", async (locale, words) => {
    const { ctx, els, stored } = setup(200, {}, locale);
    ctx.location = { origin: "https://brain.example" };
    const sent: string[] = [], added: any[] = [];
    ctx.fetch = (u: string) => { sent.push(u); return Promise.reject(new Error("no")); };
    els.get("auth-error").append = (el: any) => added.push(el);
    els.get("auth-url").value = "https://other.example/some/where";
    await ctx.connect();
    expect([sent, stored.has("sb_token"), errorText(els), added.map((a) => [a.href, a.textContent])]).toEqual([[], false, `${words} `, [["https://other.example", "https://other.example"]]]);
  });

  it("is the same address however it is written, and a wrong one says so", async () => {
    for (const [url, count] of [["HTTPS://Brain.Example:443/", 1], ["https://bad address", 0]] as const) {
      const { ctx, els } = setup(401, { ok: false, code: "invalid_token" });
      ctx.location = { origin: "https://brain.example" };
      const sent: string[] = [], answer = ctx.fetch;
      ctx.fetch = (u: string) => { sent.push(u); return answer(u); };
      els.get("auth-url").value = url;
      await ctx.connect();
      expect([sent, errorText(els)]).toEqual(count ? [["https://brain.example/list?n=1"], "Invalid token"] : [[], "The Worker address must start with https://"]);
    }
  });
});

it.each([["en", "Wait a minute"], ["it", "Aspetta un minuto"]] as const)("says to wait when too many tokens were tried from here (%s)", async (locale, words) => {
  const { ctx, els } = setup(429, { ok: false, code: "too_many_tries" }, locale);
  await ctx.connect();
  expect(errorText(els)).toContain(words);
});

describe("sign-in 401 messages", () => {
  it("tells a suspended member to ask an admin, not to check their token", async () => {
    const { ctx, els } = setup(401, {
      ok: false,
      error: "Your account is suspended. Ask an admin to restore it.",
      code: "suspended",
    });
    await ctx.connect();
    expect(errorText(els)).toBe("Your account is suspended. Ask an admin to restore it.");
    expect(errorText(els)).not.toBe("Invalid token");
    expect(errorText(els)).toMatch(/admin/i);
  });

  it("tells a removed member they were removed from the team", async () => {
    const { ctx, els } = setup(401, { ok: false, error: "…", code: "removed" });
    await ctx.connect();
    expect(errorText(els)).toBe("Your account has been removed from this Brain Locker.");
  });

  it("still says Invalid token for a token that is simply wrong", async () => {
    const { ctx, els } = setup(401, { ok: false, error: "Unauthorized", code: "invalid_token" });
    await ctx.connect();
    expect(errorText(els)).toBe("Invalid token");
  });

  it("says Invalid token against a Worker too old to send a code", async () => {
    const { ctx, els } = setup(401, { ok: false, error: "Unauthorized" });
    await ctx.connect();
    expect(errorText(els)).toBe("Invalid token");
  });

  it("survives a 401 whose body is not JSON at all", async () => {
    const { ctx, els } = setup(401, undefined);
    // The stub above resolves its json(); make it reject the way a proxy's HTML
    // error page would.
    ctx.fetch = async () => ({ ok: false, status: 401, json: async () => { throw new SyntaxError("not json"); } });
    await ctx.connect();
    expect(errorText(els)).toBe("Invalid token");
  });

  it("localises the suspended message", async () => {
    const { ctx, els } = setup(401, { ok: false, code: "suspended" }, "it");
    await ctx.connect();
    expect(errorText(els)).toBe(
      "Il tuo account è sospeso. Chiedi a un amministratore di ripristinarlo.",
    );
  });

  it("does not store the token when the account is suspended", async () => {
    const { ctx, stored } = setup(401, { ok: false, code: "suspended" });
    await ctx.connect();
    expect(stored.get("sb_token")).toBeUndefined();
  });
});
