/**
 * The out-of-date banner (public/js/update-banner.js, 4.0.4): compares the
 * Worker's /health version with the one on main, ours then upstream's, and shows a line above the
 * board tiles when the brain is behind.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect, vi } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");

function makeEl(id?: string) {
  const classes = new Set<string>();
  return {
    id, hidden: false, innerHTML: "", className: "",
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
      contains: (c: string) => classes.has(c),
    },
    setAttribute() {},
    parentNode: null as any,
    insertBefore(child: any) { if (child.id) els.set(child.id, child); return child; },
    appendChild(child: any) { if (child.id) els.set(child.id, child); return child; },
  };
}
const els = new Map<string, any>();

/** The two lines of src/env.ts the banner reads. */
const envSource = (upstream: string, ours = "0.1.0") =>
  `export const SB_VERSION = "${upstream}";\nexport const BRAINLOCKER_VERSION = "${ours}";\nexport const FULL_VERSION = \`\${BRAINLOCKER_VERSION}.\${SB_VERSION}\`;\n`;

function load(opts: { latest?: string | null; ours?: string; seed?: Record<string, string>; me?: object } = {}) {
  els.clear();
  const store = new Map<string, string>(Object.entries(opts.seed ?? {}));
  const tiles = makeEl("board-tiles");
  tiles.parentNode = makeEl();
  els.set("board-tiles", tiles);
  const fetch = vi.fn(async (url: string) => url.endsWith("/team/me") ? Response.json(opts.me ?? { profile: { owner: true } }) : opts.latest === null
    ? new Response("", { status: 503 })
    : new Response(envSource(opts.latest ?? "4.0.4", opts.ours)));
  const ctx: any = {
    console, fetch, Response, AbortSignal, WORKER_URL: "https://example.test", AUTH_TOKEN: "",
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
    },
    document: { getElementById: (id: string) => els.get(id) ?? null, createElement: () => makeEl(), body: makeEl() },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, "en");
  for (const f of ["public/utils.js", "public/js/update-banner.js"]) vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  ctx.__store = store;
  return ctx;
}
const banner = (ctx: any) => ctx.document.getElementById("update-banner");

const full = (upstream: string, ours = "0.1.0") => ({ version: upstream, product_version: `${ours}.${upstream}` });

describe("update banner", () => {
  it("is hidden when the brain is on the latest version", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner(full("4.0.4"));
    expect(banner(ctx)?.hidden ?? true).toBe(true);
  });

  it("reads the versions as src/env.ts really writes them", async () => {
    const src = readFileSync(resolve(ROOT, "src/env.ts"), "utf8");
    const ctx = load();
    ctx.fetch.mockImplementation(async () => new Response(src));
    await ctx.renderUpdateBanner(full("4.0.4", "0.0.1"));
    const part = (n: string) => src.match(new RegExp(`const ${n} = "([^"]+)"`))![1];
    expect(banner(ctx).innerHTML).toContain(`${part("BRAINLOCKER_VERSION")}.${part("SB_VERSION")}`);
  });

  it("notices a release of ours that keeps the same upstream version", async () => {
    const ctx = load({ latest: "4.2.3", ours: "0.2.0" });
    await ctx.renderUpdateBanner(full("4.2.3"));
    expect(banner(ctx).hidden).toBe(false);
    expect(banner(ctx).innerHTML).toContain("0.1.0.4.2.3");
    expect(banner(ctx).innerHTML).toContain("0.2.0.4.2.3");
    expect(banner(ctx).innerHTML).toMatch(/href="\/help\/updating"[^>]*>How to update</);
    expect(banner(ctx).classList.contains("update-banner-critical")).toBe(false);
  });

  it.each([
    ["ours is newer, upstream older", { version: "4.2.0", product_version: "0.3.0.4.2.0" }],
    ["an older install on a newer upstream", { version: "4.3.0" }],
    ["an unreadable version", { version: "dev", product_version: "dev" }],
  ])("never offers a downgrade: %s", async (_what, health) => {
    const ctx = load({ latest: "4.2.3", ours: "0.2.0" });
    await ctx.renderUpdateBanner(health);
    expect(banner(ctx)?.hidden ?? true).toBe(true);
  });

  it("offers the update to an install from before product_version", async () => {
    const ctx = load({ latest: "4.2.3" });
    await ctx.renderUpdateBanner({ version: "4.2.3" });
    expect(banner(ctx).hidden).toBe(false);
  });

  it("is hidden when the brain is ahead of main (a dev deploy)", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner(full("4.1.0"));
    expect(banner(ctx)?.hidden ?? true).toBe(true);
  });

  it("urges a pre-4.0.4 brain to update, with no dismiss button", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner({ version: "4.0.3" });
    expect(banner(ctx).hidden).toBe(false);
    expect(banner(ctx).classList.contains("update-banner-critical")).toBe(true);
    expect(banner(ctx).innerHTML).toContain("stop working 90 days");
    expect(banner(ctx).innerHTML).toContain("4.0.3");
    expect(banner(ctx).innerHTML).not.toContain("dismissUpdateBanner");
  });

  it("compares numerically, not as strings", async () => {
    const ctx = load({ latest: "4.0.10" });
    await ctx.renderUpdateBanner(full("4.0.9"));
    expect(banner(ctx).hidden).toBe(false);
  });

  it("a later gap is dismissible, and stays dismissed for that version only", async () => {
    const ctx = load({ latest: "4.1.0" });
    await ctx.renderUpdateBanner(full("4.0.4"));
    expect(banner(ctx).classList.contains("update-banner-critical")).toBe(false);
    expect(banner(ctx).innerHTML).toContain("dismissUpdateBanner('0.1.0.4.1.0')");
    ctx.dismissUpdateBanner("0.1.0.4.1.0");
    await ctx.renderUpdateBanner(full("4.0.4"));
    expect(banner(ctx).hidden).toBe(true);

    const next = load({ latest: "4.2.0", seed: { "sb-update-banner-dismissed": "0.1.0.4.1.0" } });
    await next.renderUpdateBanner(full("4.0.4"));
    expect(banner(next).hidden).toBe(false);
  });

  it("is not for people who cannot update: only the owner is told, or everybody when an older brain does not say who asks", async () => {
    const member = load({ latest: "4.1.0", me: { profile: { owner: false } } });
    await member.renderUpdateBanner(full("4.0.4"));
    expect(banner(member)?.hidden ?? true).toBe(true);
    const older = load({ latest: "4.1.0", me: { profile: {} } });
    await older.renderUpdateBanner(full("4.0.4"));
    expect(banner(older).hidden).toBe(false);
  });

  it("leads whoever can update to the button in Settings, and does not speak of a redeploy", async () => {
    const ctx = load({ latest: "4.1.0", me: { profile: { owner: true, settingsOwner: true } } });
    await ctx.renderUpdateBanner(full("4.0.4"));
    expect(banner(ctx).innerHTML).toContain('data-onclick="openUpdateSettings()"');
    expect(banner(ctx).innerHTML).not.toMatch(/\/help\/updating|[Rr]edeploy/);
  });

  it("shows nothing when the latest version can't be fetched", async () => {
    const ctx = load({ latest: null });
    await ctx.renderUpdateBanner({ version: "4.0.3" });
    expect(banner(ctx)).toBeNull();
  });

  it("caches the latest version for 12 hours", async () => {
    const ctx = load({ latest: "4.0.4" });
    await ctx.renderUpdateBanner(full("4.0.4"));
    await ctx.renderUpdateBanner(full("4.0.4"));
    expect(ctx.fetch).toHaveBeenCalledTimes(1);
  });
});
