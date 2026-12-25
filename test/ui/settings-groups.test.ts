/**
 * The settings sheet, after it stopped pretending to be settings.
 *
 * It held fourteen items in one undifferentiated stack — a stats panel, five
 * chore panels, a theme toggle, three data actions and an about block — of
 * which exactly one (the theme) was a setting. The Worker's behaviour is tuned
 * from the Tauri window, which is its only writer.
 *
 * Two things are worth pinning: a heading must never render over nothing, and
 * the compression queue must not read as a backlog.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");

function load() {
  const els = new Map<string, any>();
  const makeEl = () => ({
    hidden: false,
    innerHTML: "",
    textContent: "",
    style: {} as Record<string, string>,
    classList: { add() {}, remove() {}, contains: () => false },
    remove() { this.removed = true; },
    removed: false,
  });
  const ctx: any = {
    console,
    WORKER_URL: "https://example.test",
    AUTH_TOKEN: "t",
    orgSamePerson: () => () => true,
    vectorizeGraceMs: 300000,
    fetch: () => Promise.reject(new Error("no network here")),
    document: {
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, makeEl());
        return els.get(id);
      },
      createElement: () => makeEl(),
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  installI18n(ctx, "en");
  for (const f of ["public/utils.js", "public/js/settings.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  ctx.__els = els;
  return ctx;
}

const CHORES = ["patterns-section", "digest-section", "vectorize-section", "rebuild-section", "classify-section", "restore-section"];

describe("the Upkeep heading", () => {
  it("disappears on a brain with no chores pending", () => {
    // A heading over nothing reads as a broken screen, and having nothing to do
    // is the normal case.
    const ctx = load();
    for (const id of CHORES) ctx.document.getElementById(id).style.display = "none";
    ctx.syncUpkeepGroup();
    expect(ctx.__els.get("upkeep-group").hidden).toBe(true);
  });

  it("appears as soon as any one panel has something to say", () => {
    const ctx = load();
    for (const id of CHORES) ctx.document.getElementById(id).style.display = "none";
    ctx.document.getElementById("vectorize-section").style.display = "";
    ctx.syncUpkeepGroup();
    expect(ctx.__els.get("upkeep-group").hidden).toBe(false);
  });

  it("comes back with a restore, which reveals its panel directly", () => {
    const ctx = load();
    for (const id of CHORES) ctx.document.getElementById(id).style.display = "none";
    ctx.syncUpkeepGroup();
    expect(ctx.__els.get("upkeep-group").hidden).toBe(true);

    ctx.renderRestoreProgress("Restoring…", 10, 100);
    expect(ctx.__els.get("upkeep-group").hidden).toBe(false);
  });
});

describe("Upkeep in the Settings list", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** The section starts off screen, as in index.html. */
  const loadOffScreen = () => {
    const ctx = load();
    ctx.document.getElementById("settings-section-upkeep").hidden = true;
    for (const id of CHORES) ctx.document.getElementById(id).style.display = "none";
    return ctx;
  };

  it("is listed, with its badge, only while a chore waits", () => {
    const ctx = loadOffScreen();
    ctx.syncUpkeepGroup();
    expect([ctx.__els.get("settings-nav-upkeep").hidden, ctx.__els.get("settings-badge-upkeep").hidden]).toEqual([true, true]);
    ctx.document.getElementById("classify-section").style.display = "";
    ctx.syncUpkeepGroup();
    expect([ctx.__els.get("settings-nav-upkeep").hidden, ctx.__els.get("settings-badge-upkeep").hidden]).toEqual([false, false]);
    expect(ctx.__els.get("settings-badge-upkeep").textContent).toBe("To do");
  });

  it("on screen and empty, it stays listed and says so, but only once the counts have answered", async () => {
    const ctx = load();
    for (const id of CHORES) ctx.document.getElementById(id).style.display = "none";
    ctx.syncUpkeepGroup();
    expect(ctx.__els.get("settings-nav-upkeep").hidden).toBe(false);
    expect(ctx.__els.get("settings-upkeep-none").hidden).toBe(true);
    // /stats fails here (no network), which still settles the counts as nothing to do.
    await ctx.loadMenuStats();
    await settle();
    expect(ctx.__els.get("settings-upkeep-none").hidden).toBe(false);
  });

  it("a restore started from Data and retention shows Upkeep, where its progress is", async () => {
    const ctx = load();
    const shown: string[] = [];
    ctx.showSettingsSection = (s: string) => void shown.push(s);
    ctx.pickBackupFile = async () => ({ name: "b.json" });
    ctx.readBackupFile = async () => ({ text: "not json" }); // js/backup-key.js: test/ui/restore-lockers.test.ts
    await ctx.restoreFromBackup();
    expect(shown).toEqual(["upkeep"]);
    expect(ctx.__els.get("restore-section").style.display).toBe("");
  });
});

describe("the compression queue", () => {
  const candidates = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ tag: `tag${i}`, count: 50 - i }));

  it("hides itself when there is nothing to compress", () => {
    const ctx = load();
    ctx.renderDigestSection([]);
    expect(ctx.__els.get("digest-section").style.display).toBe("none");
  });

  it("shows a handful rather than the whole backlog", () => {
    // Nine identical rows read as a chore list someone is failing to keep up
    // with. Candidates arrive largest-first, so the tail is the least useful.
    const ctx = load();
    ctx.renderDigestSection(candidates(9));
    const html = ctx.__els.get("digest-section").innerHTML;
    const before = html.slice(0, html.indexOf('id="digest-rest"'));
    expect(before.match(/digest-candidate-row/g)).toHaveLength(4);
    expect(html).toContain("5 more");
  });

  it("keeps the rest one tap away rather than dropping them", () => {
    const ctx = load();
    ctx.renderDigestSection(candidates(9));
    const html = ctx.__els.get("digest-section").innerHTML;
    // Every candidate is still in the DOM; the tail is only hidden.
    expect(html.match(/digest-candidate-row/g)).toHaveLength(9);
    expect(html).toContain("tag8");

    ctx.showAllDigestCandidates();
    expect(ctx.__els.get("digest-rest").hidden).toBe(false);
    expect(ctx.__els.get("digest-more").removed).toBe(true);
  });

  it("says nothing about more when there is no more", () => {
    const ctx = load();
    ctx.renderDigestSection(candidates(3));
    expect(ctx.__els.get("digest-section").innerHTML).not.toContain("more");
  });
});

/**
 * The memories export, as the download mechanism moves out from under it.
 *
 * exportMemories has been building a Blob, an object URL and an `<a download>`
 * since long before the team edition. Extracting those five lines into
 * downloadTextFile (public/utils.js) so the activity CSV can share them is a
 * change to how the bytes reach the disk, and this group is the assertion that
 * nothing about WHICH bytes, or what they are called, moved with them.
 *
 * These tests were written and run green against the pre-extraction function,
 * and must stay green after it. The revokeObjectURL count is the axis an
 * identity check on the blob would not catch: a second copy of the sequence is
 * exactly how one of them ends up leaking an object URL per click.
 */
function loadForExport(payload: unknown, locale: "en" | "it" = "en") {
  const els = new Map<string, any>();
  const anchors: any[] = [];
  const createdFrom: any[] = [];
  const revoked: string[] = [];
  const toasts: string[] = [];
  const makeEl = () => {
    const el: any = {
      hidden: false,
      innerHTML: "",
      textContent: "",
      href: "",
      download: "",
      clicks: 0,
      style: {} as Record<string, string>,
      classList: { add() {}, remove() {}, contains: () => false },
      click() {
        el.clicks++;
      },
      remove() {},
    };
    return el;
  };
  const ctx: any = {
    console,
    WORKER_URL: "https://example.test",
    AUTH_TOKEN: "t",
    orgSamePerson: () => () => true,
    Blob: (globalThis as any).Blob,
    URL: {
      createObjectURL: (b: any) => {
        createdFrom.push(b);
        return `blob:${createdFrom.length}`;
      },
      revokeObjectURL: (u: string) => revoked.push(u),
    },
    showToast: (m: string) => toasts.push(m),
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }),
    document: {
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, makeEl());
        return els.get(id);
      },
      createElement: () => {
        const a = makeEl();
        anchors.push(a);
        return a;
      },
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
    },
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  installI18n(ctx, locale);
  for (const f of ["public/utils.js", "public/js/settings.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  return { ctx, anchors, createdFrom, revoked, toasts };
}

/**
 * The blob's bytes, BOM and all. NOT `blob.text()`, which decodes UTF-8 with
 * ignoreBOM false and would silently eat the byte the "no BOM here" assertions
 * below exist to make.
 */
async function rawText(blob: any): Promise<string> {
  return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(await blob.arrayBuffer());
}

const EXPORT_PAYLOAD = {
  entries: [
    { id: "e1", content: "First memory", tags: ["work"], source: "web", created_at: "2026-08-01T00:00:00.000Z" },
    { id: "e2", content: "Second memory", tags: [], source: null, created_at: "2026-08-02T00:00:00.000Z" },
  ],
  edges: [{ source_id: "e1", target_id: "e2", type: "relates", weight: 0.5 }],
};

describe("the memories export, through the shared downloader", () => {
  it("hands the browser the same JSON, under the same filename, with one revoke", async () => {
    const { ctx, anchors, createdFrom, revoked } = loadForExport(EXPORT_PAYLOAD);
    await ctx.exportMemories("json");

    expect(anchors).toHaveLength(1);
    expect(anchors[0].download).toMatch(/^brainlocker-export-\d{4}-\d{2}-\d{2}\.json$/);
    expect(anchors[0].clicks).toBe(1);
    expect(anchors[0].href).toBe("blob:1");

    expect(createdFrom).toHaveLength(1);
    expect(createdFrom[0].type).toBe("application/json");
    const text = await rawText(createdFrom[0]);
    // No BOM: that branch is for text/csv only, and a BOM here would break
    // every JSON.parse that has ever been pointed at one of these files.
    expect(text.startsWith("﻿")).toBe(false);
    expect(JSON.parse(text)).toEqual(EXPORT_PAYLOAD);
    expect(text).toBe(JSON.stringify(EXPORT_PAYLOAD, null, 2));

    // The leak axis. One click, one url, released once — and the SAME url the
    // anchor was pointed at, which an identity check on the blob would miss.
    expect(revoked).toEqual(["blob:1"]);
  });

  it("says how many skill texts the file does not have because of the sign-in", async () => {
    const { ctx } = loadForExport({ ...EXPORT_PAYLOAD, skill_versions_left_out: 2 });
    const said: string[] = [];
    ctx.showToast = (text: string) => { said.push(text); };
    await ctx.exportMemories("json");
    await ctx.exportMemories("md"); // has no skills at all
    expect(said).toEqual([expect.stringContaining("2 skill texts that are not published were left out")]);
  });

  it("hands the browser the same Markdown, under the same filename and mime", async () => {
    const { ctx, anchors, createdFrom, revoked } = loadForExport(EXPORT_PAYLOAD);
    await ctx.exportMemories("md");

    expect(anchors[0].download).toMatch(/^brainlocker-export-\d{4}-\d{2}-\d{2}\.md$/);
    expect(createdFrom[0].type).toBe("text/markdown");
    const text = await rawText(createdFrom[0]);
    expect(text.startsWith("﻿")).toBe(false);
    expect(text).toContain("First memory");
    expect(text).toContain("Second memory");
    expect(text).toContain("[relates] First memory -> Second memory (0.5)");
    expect(revoked).toEqual(["blob:1"]);
  });

  it("still reports a failed export through the toast and downloads nothing", async () => {
    const { ctx, createdFrom, toasts } = loadForExport(EXPORT_PAYLOAD);
    ctx.fetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
    await ctx.exportMemories("json");
    expect(createdFrom).toHaveLength(0);
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain("503");
  });
});

describe("a restore running while someone is on another section", () => {
  it("the Upkeep badge reads Restoring until the import ends", async () => {
    const ctx = load();
    ctx.showSettingsSection = () => {};
    ctx.pickBackupFile = async () => ({ name: "b.json" });
    ctx.readBackupFile = async () => ({ text: JSON.stringify({ entries: [{ id: "e1" }] }) }); // js/backup-key.js: test/ui/restore-lockers.test.ts
    let fail: (e: Error) => void = () => {};
    ctx.fetch = () => new Promise((_ok, no) => (fail = no));
    // The lists and the question before it are teams.js and confirm-sheet.js: test/ui/restore-lockers.test.ts.
    ctx.lockers = { lockers: [] };
    ctx.loadTeams = async () => true;
    ctx.atMost = (p: Promise<unknown>) => p;
    ctx.askRestore = async () => ({});
    const running = ctx.restoreFromBackup();
    await new Promise((r) => setTimeout(r, 0));
    expect(ctx.__els.get("settings-badge-upkeep").textContent).toBe("Restoring");
    expect(ctx.__els.get("settings-badge-upkeep").hidden).toBe(false);
    fail(new Error("down"));
    await running;
    expect(ctx.__els.get("settings-badge-upkeep").textContent).toBe("To do");
  });

  it("reads Ripristino in Italian", () => {
    const ctx = { console } as any;
    ctx.globalThis = ctx;
    vm.createContext(ctx);
    installI18n(ctx, "it");
    expect(ctx.t("settingsPage.upkeepRestoring")).toBe("Ripristino");
  });
});

describe("rebuilding search", () => {
  const status = { ok: true, needed: "continue", state: { processed: 12, totalAtStart: 40 } };
  function owner(answers: Record<string, any>, isOwner = true) {
    const ctx = load();
    const sent: any[] = [];
    const toasts: string[] = [];
    Object.assign(ctx, {
      settingsStatusLoaded: Promise.resolve(), settingsIsOwner: () => isOwner, showToast: (m: string) => toasts.push(m), refreshAll() {}, loadPatternCount: async () => {},
      fetch: async (url: string, init: any = {}) => {
        const path = url.replace("https://example.test", "");
        sent.push([path, init.body && JSON.parse(init.body)]);
        const answer = Array.isArray(answers[path]) ? answers[path].shift() : answers[path] ?? {};
        return { ok: !answer.status, status: answer.status ?? 200, json: async () => answer };
      },
    });
    return { ctx, sent, toasts, el: (id: string) => ctx.document.getElementById(id) };
  }

  it("shows after a reload how far it got, with the warning, and only to the owner", async () => {
    const { ctx, el } = owner({ "/migration/status": status });
    await ctx.loadMenuStats();
    expect(el("rebuild-section").style.display).toBe("");
    expect(el("rebuild-section").innerHTML).toMatch(/matches only words.*12 of 40 done\..*Continue/s);
    expect(el("upkeep-group").hidden).toBe(false);
    const member = owner({ "/migration/status": status }, false);
    await member.ctx.loadMenuStats();
    expect(member.el("rebuild-section").style.display).toBe("none");
    expect(member.sent.map(([p]) => p)).not.toContain("/migration/status");
  });

  it("can be pressed again when the rebuild and the look after it both fail", async () => {
    const { ctx, el, toasts } = owner({ "/migration/reembed": { status: 500 }, "/migration/status": { status: 500 } });
    const btn = el("rebuild-btn");
    btn.innerHTML = "Continue";
    await ctx.runRebuild(btn);
    expect(toasts).toHaveLength(1);
    expect([btn.disabled, btn.innerHTML]).toEqual([false, "Continue"]);
  });

  it("says so when another window has just started it, and nothing when it is finished there", async () => {
    for (const [running, said] of [[true, [expect.stringContaining("started in another window")]], [undefined, []]] as const) {
      const { ctx, el, toasts } = owner({ "/migration/reembed": { status: 409, running }, "/migration/status": status });
      await ctx.runRebuild(el("rebuild-btn"));
      expect(toasts).toEqual(said);
    }
  });

  it("goes on batch by batch until done, asking for a start only once", async () => {
    const batch = (remaining: number, done = false) => ({ total: 40, remaining, done, stalled: false });
    const { ctx, el, sent, toasts } = owner({ "/migration/reembed": [batch(20), batch(5), batch(0, true)], "/migration/status": { needed: null } });
    await ctx.runRebuild(el("rebuild-btn"));
    expect(sent.filter(([p]) => p === "/migration/reembed").map(([, b]) => b.start)).toEqual([true, false, false]);
    expect(toasts).toEqual(["Search is rebuilt."]);
    expect(el("rebuild-section").style.display).toBe("none");
  });

  it.each([["budget", /AI units are used up/], ["failing", /could not be read/]])("stops when it stalls (%s) and says why", async (stalledReason, says) => {
    const { ctx, el, sent, toasts } = owner({ "/migration/reembed": { total: 40, remaining: 20, done: false, stalled: true, stalledReason }, "/migration/status": status });
    await ctx.runRebuild(el("rebuild-btn"));
    expect(sent.filter(([p]) => p === "/migration/reembed")).toHaveLength(1);
    expect(toasts[0]).toMatch(says);
    expect(el("rebuild-section").innerHTML).toContain("Continue");
  });

  it("links to the memory it stopped at, or gives only the ID of one the owner cannot open, and forgets it on the next run", async () => {
    const stop = { total: 40, remaining: 20, done: false, stalled: true, stalledReason: "failing", failedId: 'a"b' };
    const run = async (entry: any) => {
      const o = owner({ "/migration/reembed": [stop, { status: 500 }], "/migration/status": status, "/entry?id=a%22b": entry });
      await o.ctx.runRebuild(o.el("rebuild-btn"));
      return { ...o, html: o.el("rebuild-section").innerHTML as string };
    };
    const open = await run({ ok: true, entry: { id: 'a"b', content: "secret text" } });
    expect(open.html).toMatch(/edit that memory or move it to the trash.*data-id="a&quot;b".*Open that memory.*Continue/s);
    await open.ctx.runRebuild(open.el("rebuild-btn"));
    expect(open.el("rebuild-section").innerHTML).not.toContain("Open that memory");
    const hidden = await run({ status: 404 });
    expect(hidden.html).toContain("only its ID is shown: a&quot;b");
    expect(hidden.html).not.toContain("Open that memory");
    expect(hidden.html + open.html).not.toContain("secret text");
  });

  it("can be pressed again when a start is refused", async () => {
    const { ctx, el, sent, toasts } = owner({ "/migration/reembed": { status: 500 }, "/migration/status": status });
    await ctx.runRebuild(el("rebuild-btn"));
    expect(toasts).toHaveLength(1);
    expect(el("rebuild-section").innerHTML).toContain("Continue");
    await ctx.runRebuild(el("rebuild-btn"));
    expect(sent.filter(([p]) => p === "/migration/reembed")).toHaveLength(2);
  });
});

describe("the display name in General", () => {
  it("fills from the profile, but never over a name being typed", async () => {
    const ctx = load();
    ctx.fetch = async () => ({ ok: true, json: async () => ({ profile: { name: "Ada" } }) });
    ctx.__els.set("profile-name", { value: "" });
    await ctx.loadProfileName();
    expect(ctx.__els.get("profile-name").value).toBe("Ada");
    ctx.__els.get("profile-name").value = "Ada Lovel";
    await ctx.loadProfileName();
    expect(ctx.__els.get("profile-name").value).toBe("Ada Lovel");
  });
});
