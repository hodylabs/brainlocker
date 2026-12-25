/** Settings: the AI use meter and the daily AI limit (public/js/ai-usage.js). */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";
import { bootDashboard, settle, type Answer } from "./_dashboard-harness";
import { DEFAULTS } from "../../src/config";
import { AI_JOBS } from "../../src/lib/ai-budget";

const ROOT = resolve(import.meta.dirname, "../..");
const jobs = (n: number) => Object.fromEntries(AI_JOBS.map((j) => [j, n]));
const report = (over: Record<string, unknown> = {}) => ({
  limit: 8000, resets_at: "2026-12-23T00:00:00.000Z", free_daily: 10_000,
  today: { total: 1234, by_job: { ...jobs(0), search: 1234 }, extra_usd: 0 },
  last_7: { total: 7000, per_day: 1000, by_job: jobs(1400) },
  last_30: { total: 30_000, per_day: 1500, by_job: jobs(6000) },
  ...over,
});

function load(opts: { usage?: unknown; admin?: boolean; locale?: "en" | "it"; patchStatus?: number; usageStatus?: number } = {}) {
  const els = new Map<string, any>();
  const patches: any[] = [];
  const toasts: string[] = [];
  const ctx: any = {
    console, teamIsAdmin: opts.admin ?? true, showToast: (m: string) => toasts.push(m),
    fetch: async (url: string, init: any = {}) => {
      if (url.endsWith("/ai-usage")) {
        const status = opts.usageStatus ?? 200;
        return { ok: status === 200, status, json: async () => opts.usage ?? report() };
      }
      patches.push({ url, method: init.method, body: JSON.parse(init.body) });
      const status = opts.patchStatus ?? 200;
      return { ok: status === 200, status, json: async () => ({ ok: status === 200 }) };
    },
    document: {
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, { id, hidden: true, attrs: {} as any, setAttribute(k: string, v: string) { this.attrs[k] = v; } });
        return els.get(id);
      },
      createElement: () => ({}), addEventListener() {}, querySelectorAll: () => [], body: { appendChild() {} },
    },
  };
  ctx.globalThis = ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, opts.locale ?? "en");
  for (const f of ["public/utils.js", "public/js/state.js", "public/js/settings-panel.js", "public/js/ai-usage.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  return { ctx, patches, toasts, el: (id: string) => ctx.document.getElementById(id) };
}
const on = { AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: 6000 };

describe("the meter", () => {
  it("measures today against the limit when there is one", async () => {
    const { ctx, el } = load();
    await ctx.loadAiUsage(on);
    expect(el("ai-usage").hidden).toBe(false);
    expect(el("ai-usage-today").textContent).toBe("1,234 of 8,000 AI units today");
    expect(el("ai-usage-meter")).toMatchObject({ max: 8000, value: 1234 });
    expect(el("ai-usage-meter").attrs["aria-valuetext"]).toBe("1,234 of 8,000 AI units today");
    expect(el("ai-usage-reset").textContent).toMatch(/^Resets at \d/);
    expect(el("ai-usage-cost").hidden).toBe(true);
  });

  it("still counts with the limit off, against Cloudflare's free 10,000", async () => {
    const { ctx, el } = load({ usage: report({ limit: 0 }) });
    await ctx.loadAiUsage({ ...on, AI_DAILY_LIMIT: "off" });
    expect(el("ai-usage-today").textContent).toBe("1,234 AI units today, 10,000 are free");
    expect(el("ai-usage-meter")).toMatchObject({ max: 10_000, value: 1234 });
  });

  it("shows every job, both histories and the daily averages, and no bars for them", async () => {
    const { ctx, el } = load();
    await ctx.loadAiUsage(on);
    const html = el("ai-usage-rows").innerHTML as string;
    for (const label of ["Search and saving", "Ranking", "Sorting", "Insights and dates", "Chat and summaries"]) expect(html).toContain(label);
    expect(html).toContain("<td>1,234</td><td>7,000</td><td>30,000</td>");
    expect(html).toContain("<td></td><td>1,000</td><td>1,500</td>");
    expect(html).not.toMatch(/style=|<progress/);
    expect(vm.runInContext("Object.keys(AI_USAGE_JOBS)", ctx)).toEqual([...AI_JOBS]);
  });

  it("past 10,000 names the estimated cost and says what the free plan does instead", async () => {
    const { ctx, el } = load({ usage: report({ limit: 0, today: { total: 15_000, by_job: jobs(3000), extra_usd: 0.055 } }) });
    await ctx.loadAiUsage(on);
    expect(el("ai-usage-meter").value).toBe(10_000);
    expect(el("ai-usage-cost").hidden).toBe(false);
    expect(el("ai-usage-cost").textContent).toMatch(/\$0\.055.*estimate.*free plan nothing is charged/s);
  });

  it("reads in Italian", async () => {
    const { ctx, el } = load({ locale: "it" });
    await ctx.loadAiUsage(on);
    expect(el("ai-usage-today").textContent).toMatch(/di 8\.000 unità IA oggi$/);
  });

  it("says so when the use cannot be read, and leaves the limit usable", async () => {
    const { ctx, el } = load({ usageStatus: 500 });
    await ctx.loadAiUsage(on);
    expect(el("ai-usage").hidden).toBe(true);
    expect(el("ai-usage-failed").hidden).toBe(false);
    expect(el("ai-limit-toggle").disabled).toBe(false);
  });
});

describe("the limit", () => {
  it("switching off keeps the number, and switching on brings it back", async () => {
    const { ctx, el, patches } = load();
    await ctx.loadAiUsage(on);
    expect(el("ai-limit-units").value).toBe("6000");
    await ctx.onAiLimitToggle(false);
    expect(el("ai-limit-units")).toMatchObject({ value: "6000", disabled: true });
    await ctx.onAiLimitToggle(true);
    expect(el("ai-limit-units")).toMatchObject({ value: "6000", disabled: false });
    expect(patches.map((p) => p.body)).toEqual([{ AI_DAILY_LIMIT: "off", AI_DAILY_LIMIT_NEURONS: 6000 }, on]);
    expect(patches[0]).toMatchObject({ url: expect.stringMatching(/\/config$/), method: "PATCH" });
  });

  it("a stored 0 shows as off, and switching on goes back to the default", async () => {
    const { ctx, el, patches } = load();
    await ctx.loadAiUsage({ AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: 0 });
    expect(el("ai-limit-toggle").checked).toBe(false);
    await ctx.onAiLimitToggle(true);
    expect(patches[0].body).toEqual({ AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: DEFAULTS.AI_DAILY_LIMIT_NEURONS });
  });

  it.each(["0", "", "-5", "1.5"])("refuses %j without asking the server", async (typed) => {
    const { ctx, el, patches } = load();
    await ctx.loadAiUsage(on);
    await ctx.onAiLimitUnits(typed);
    expect(patches).toEqual([]);
    expect(el("ai-limit-error").hidden).toBe(false);
    expect(el("ai-limit-units").value).toBe("6000");
  });

  it("a refused save puts the controls back and says why", async () => {
    const { ctx, el, toasts } = load({ patchStatus: 403 });
    await ctx.loadAiUsage(on);
    await ctx.onAiLimitToggle(false);
    expect(el("ai-limit-toggle").checked).toBe(true);
    expect(el("ai-limit-error").textContent).toBe("Only the owner or an admin can change these.");
    expect(toasts).toEqual([]);
  });

  it("the controls stay off until the saved limit has been read, so a tap cannot overwrite it", async () => {
    const { ctx, el } = load();
    await ctx.loadAiUsage({});
    expect(el("ai-limit-toggle").disabled).toBe(true);
    expect(el("ai-limit-units").disabled).toBe(true);
    expect(el("ai-limit-admin-note").hidden).toBe(true);
  });

  it("the page itself starts with both controls off", () => {
    const html = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
    for (const id of ["ai-limit-toggle", "ai-limit-units"]) expect(html).toMatch(new RegExp(`<input[^>]*id="${id}" disabled`));
  });

  it.each([200, 403])("both controls are off while a save is on its way, and back on after a %i", async (patchStatus) => {
    const { ctx, el, patches } = load({ patchStatus });
    await ctx.loadAiUsage(on);
    const save = ctx.onAiLimitUnits("7000");
    const locked = () => [el("ai-limit-toggle").disabled, el("ai-limit-units").disabled];
    expect(locked()).toEqual([true, true]);
    ctx.renderAiLimit(); // the section is opened again meanwhile
    expect(locked()).toEqual([true, true]);
    await ctx.onAiLimitToggle(false);
    await save;
    expect(patches.map((p) => p.body)).toEqual([{ AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: 7000 }]);
    expect(locked()).toEqual([false, false]);
    expect(el("ai-limit-units").value).toBe(patchStatus === 200 ? "7000" : "6000");
  });

  it("settings asked for before a save do not bring the old number back, and later ones count again", async () => {
    const { ctx, el } = load();
    await ctx.loadAiUsage(on);
    const answers: ((data: unknown) => void)[] = [];
    ctx.readTeamConfig = () => new Promise((answered) => { answers.push(answered); });
    const open = async (units: number, meanwhile = async () => {}) => {
      const opening = ctx.loadSettingsPanel();
      await meanwhile();
      answers.pop()!({ config: { ...on, AI_DAILY_LIMIT_NEURONS: units } });
      await opening;
      return el("ai-limit-units").value;
    };
    expect(await open(6000, () => ctx.onAiLimitUnits("4000"))).toBe("4000");
    expect(await open(5000)).toBe("5000");
  });

  it("a slow first answer does not replace the one asked for after it", async () => {
    const { ctx, el } = load();
    const answers: ((total: number) => void)[] = [];
    ctx.fetch = () => new Promise((done) => {
      answers.push((total) => done({ ok: true, json: async () => report({ today: { total, by_job: jobs(0), extra_usd: 0 } }) }));
    });
    const [first, second] = [ctx.readAiUsage(), ctx.readAiUsage()];
    answers[1](222);
    await second;
    answers[0](111);
    await first;
    expect(el("ai-usage-meter").value).toBe(222);
  });

  it("a member sees the use but cannot change the limit", async () => {
    const { ctx, el } = load({ admin: false });
    await ctx.loadAiUsage(on);
    expect(el("ai-usage").hidden).toBe(false);
    expect(el("ai-limit-toggle").disabled).toBe(true);
    expect(el("ai-limit-units").disabled).toBe(true);
    expect(el("ai-limit-admin-note").hidden).toBe(false);
  });
});

const PAUSED = { resets_at: "2026-12-23T00:00:00.000Z" };
const boot = (answer: Answer) => bootDashboard({ stored: { sb_token: "t" }, answer: (req) => answer(req) ?? { body: { ok: true } } });
const texts = (node: any): string => [node.textContent, node.innerHTML, ...(node.children ?? []).map(texts)].join("\n");

describe("when work has to wait, the page says so", () => {
  const memory = { id: "m1", content: "Rent is due on Friday", tags: [], score: 90, created_at: 1 };

  it("chat at the limit says when it resets and still shows the memories found", async () => {
    const page = await boot((req) =>
      req.path === "/recall" ? { body: { ok: true, results: [memory], semantic_unavailable: false } }
      : req.path === "/chat" ? { status: 429, body: { ok: false, error: "ai_limit", ...PAUSED } } : undefined);
    page.el("recall-input").value = "rent";
    await page.ctx.sendRecall();
    await settle();
    const said = texts(page.el("recall-messages"));
    expect(said).toContain("there is no written answer. Your memories are below. It resets at");
    expect(said).toContain("1 source");
    expect(said).not.toContain("Something went wrong");
    expect(said).not.toContain("matched words only");
    // The banner is for the database's daily limit, which is a different thing.
    expect(page.run("dailyLimitShown")).toBe(false);
  });

  it("any other refusal is still an error, not an answer", async () => {
    const page = await boot((req) =>
      req.path === "/recall" ? { body: { ok: true, results: [memory] } } : req.path === "/chat" ? { status: 500, body: { ok: false } } : undefined);
    page.el("recall-input").value = "rent";
    await page.ctx.sendRecall();
    await settle();
    const said = texts(page.el("recall-messages"));
    expect(said).toContain("Something went wrong");
    // The search itself worked, so what it found is still there.
    expect(said).toContain("1 source");
  });

  it("a search that could only match words says so, with or without results", async () => {
    const page = await boot((req) => (req.path === "/recall" ? { body: { ok: true, results: [], semantic_unavailable: true, ai_paused: true, ...PAUSED } } : undefined));
    page.el("recall-input").value = "rent";
    await page.ctx.sendRecall();
    await settle();
    expect(texts(page.el("recall-messages"))).toContain("Search matched words only this time");
  });

  it.each([["runClassify", "/classify-pending"], ["runVectorize", "/vectorize-pending"]])("%s does not say done, and can be pressed again", async (fn, path) => {
    const page = await boot((req) => (req.path === path ? { body: { ok: true, processed: 0, remaining: 4, paused: true, ...PAUSED } } : undefined));
    const btn = page.el("batch-btn");
    await page.ctx[fn](btn);
    expect(page.toasts.at(-1)?.message).toContain("has to wait. It resets at");
    expect(btn.disabled).toBe(false);
    expect(btn.innerHTML).not.toContain("Done");
    expect(page.sent.filter((r) => r.path === path)).toHaveLength(1);
  });
});
