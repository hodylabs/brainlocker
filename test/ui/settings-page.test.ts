/**
 * Settings as a sized popup with a section list (plan 15, task 3, layout A).
 *
 * The popup reuses the old sheet's id (#settings-sheet) and keeps the three
 * original controls' ids, so settings-panel.js drives them unchanged. Badges
 * come from GET /settings/secrets: the owner and admins read it, everyone else
 * gets a 404 and sees no badges and no setup content.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const SECTIONS = ["general", "sign-in", "notifications", "teams", "family", "integrations", "backup", "data", "upkeep", "activity", "logs", "security"];

type Status = { status: number; body?: any };

function makeEl(ctx: any, id?: string) {
  const classes = new Set<string>();
  const attrs = new Map<string, string>();
  const listeners: Record<string, ((e: any) => void)[]> = {};
  const el: any = {
    id,
    hidden: false,
    disabled: false,
    innerHTML: "",
    textContent: "",
    value: "",
    style: {} as Record<string, string>,
    classList: {
      add: (c: string) => void classes.add(c),
      remove: (c: string) => void classes.delete(c),
      contains: (c: string) => classes.has(c),
      toggle: (c: string, on?: boolean) => void ((on ?? !classes.has(c)) ? classes.add(c) : classes.delete(c)),
    },
    setAttribute: (k: string, v: string) => void attrs.set(k, String(v)),
    getAttribute: (k: string) => (attrs.has(k) ? attrs.get(k)! : null),
    removeAttribute: (k: string) => void attrs.delete(k),
    addEventListener: (type: string, fn: (e: any) => void) => void (listeners[type] ||= []).push(fn),
    __listeners: listeners,
    focus: () => {
      ctx.document.activeElement = el;
    },
    getClientRects: () => (el.__visible === false ? [] : [{}]),
    scrollIntoView: () => {
      el.__scrolled = true;
    },
    querySelectorAll: () => el.__focusables ?? [],
  };
  return el;
}

function load(opts: { status?: Status | "throw" | "never"; tokens?: Status; created?: Status; keys?: any; admin?: boolean | null; teams?: number; lockers?: { id: string; open: boolean }[]; locale?: "en" | "it" } = {}) {
  const els = new Map<string, any>();
  const toasts: { message: string; opts?: any }[] = [];
  const sent: { url: string; method: string; body?: any; headers?: any }[] = [];
  const calls: string[] = [];
  const confirms: any[] = [];
  const clipboard: string[] = [];
  const docListeners: Record<string, ((e: any) => void)[]> = {};
  const ctx: any = {
    console,
    setTimeout,
    teamIsAdmin: opts.admin === undefined ? true : opts.admin,
    teamWorkspaces: Array.from({ length: opts.teams ?? 2 }, (_, i) => ({ id: `w${i}`, name: `Team ${i}` })),
    lockerById: (id: string) => opts.lockers?.find((locker) => locker.id === id),
    lockerName: (id: string) => ctx.teamWorkspaces.find((team: any) => team.id === id)?.name ?? "",
    placeName: (team: any) => ctx.lockerName(team.id) || team.name || "",
    TEAM_MODE: true,
    loadMenuStats: async () => void calls.push("loadMenuStats"),
    loadProfileName: () => calls.push("loadProfileName"),
    loadEmailChoice: () => calls.push("loadEmailChoice"),
    switchTab: (tab: string) => calls.push(`switchTab:${tab}`),
    loadIntegrations: () => calls.push("loadIntegrations"),
    maybeRevealActivity: () => calls.push("maybeRevealActivity"),
    forgetLockerPage: () => calls.push("forgetLockerPage"),
    mergeFrom: "",
    teamPart: "main",
    readTeamConfig: async () => ({ config: { TRASH_RETENTION_DAYS: 14, VERSION_KEEP: 20 }, defaults: {} }),
    showToast: (message: string, o?: any) => toasts.push({ message, opts: o }),
    openDangerConfirm: (o: any) => confirms.push(o),
    navigator: { language: "en-US", clipboard: { writeText: (s: string) => void clipboard.push(s) } },
    location: { hash: "", pathname: "/", search: "" },
    history: { replaceState: (_s: any, _t: string, url: string) => calls.push(`replaceState:${url}`) },
    fetch: async (url: string, init: any = {}) => {
      const method = init.method ?? "GET";
      sent.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers });
      const reply = (s: Status) => ({ ok: s.status >= 200 && s.status < 300, status: s.status, json: async () => s.body });
      if (url.endsWith("/settings/secrets")) {
        if (opts.status === "throw") throw new TypeError("Failed to fetch");
        if (opts.status === "never") return new Promise(() => {});
        return reply(opts.status ?? { status: 404, body: "Not found" });
      }
      if (url.endsWith("/export-tokens") && method === "POST") return reply(opts.created ?? { status: 201, body: { ok: true, id: "n1", token: "sbx_secret", name: "Nightly" } });
      if (url.endsWith("/export-tokens")) return reply(opts.tokens ?? { status: 200, body: { ok: true, tokens: [] } });
      if (url.endsWith("/script-keys") && method === "POST") return reply({ status: 201, body: { ok: true, id: "k1", key: "sbk_secret", name: "Copier" } });
      if (url.endsWith("/script-keys")) return reply({ status: 200, body: { ok: true, keys: [], can_change: true, ...opts.keys } });
      return reply({ status: 200, body: { ok: true } });
    },
    document: {
      activeElement: null as any,
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, makeEl(ctx, id));
        return els.get(id);
      },
      createElement: () => makeEl(ctx),
      addEventListener: (type: string, fn: (e: any) => void) => void (docListeners[type] ||= []).push(fn),
      querySelectorAll: () => [],
      body: { appendChild() {} },
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, opts.locale ?? "en");
  for (const f of ["public/utils.js", "public/js/state.js", "public/js/settings-panel.js", "public/js/settings-page.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  vm.runInContext(`WORKER_URL = "https://example.test"; AUTH_TOKEN = "t"`, ctx);
  const key = (k: string, extra: any = {}) => {
    const e = { key: k, shiftKey: false, preventDefault() {}, ...extra };
    for (const fn of docListeners.keydown ?? []) fn(e);
  };
  return { ctx, els, toasts, sent, calls, key, confirms, clipboard };
}

const el = (ctx: any, id: string) => ctx.document.getElementById(id);
const isOpen = (ctx: any) => el(ctx, "settings-sheet").classList.contains("open");
const shown = (ctx: any) => SECTIONS.filter((s) => el(ctx, `settings-section-${s}`).hidden === false);
const settle = () => new Promise((r) => setTimeout(r, 0));

const statusOf = (over: Record<string, any> = {}) => ({
  status: 200,
  body: {
    ok: true,
    settings: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "RESEND_API_KEY", "SMTP2GO_API_KEY"].map((name) => ({
      name,
      source: "none",
      updatedBy: null,
      updatedAt: null,
      ...over[name],
    })),
  },
});

describe("the gear opens the popup", () => {
  it("the sidebar gear and the phone's topbar button open the popup directly, each keeping its icon", () => {
    expect(HTML).toMatch(/<button class="sb-footer-btn" id="sb-settings-btn" data-onclick="openSettings\(\)"><i class="ti ti-settings"><\/i>/);
    expect(HTML).toMatch(/<button class="topbar-menu" id="topbar-settings-btn" data-onclick="openSettings\(\)"[^>]*><i class="ti ti-dots"><\/i><\/button>/);
  });

  it("the gear and the popup read Settings (Impostazioni), and History and trash stays as the Data sub-label", () => {
    expect(HTML).toContain('id="sb-settings-btn" data-onclick="openSettings()"><i class="ti ti-settings"></i><span data-i18n="nav.settings">Settings</span>');
    expect(HTML).toContain('id="settings-title" data-i18n="settingsPage.title">Settings</h2>');
    const { ctx } = load();
    expect(vm.runInContext("I18N_EN.nav.settings", ctx)).toBe("Settings");
    expect(vm.runInContext("I18N_IT.nav.settings", ctx)).toBe("Impostazioni");
    expect(vm.runInContext("I18N_EN.settingsPage.title", ctx)).toBe("Settings");
    expect(vm.runInContext("I18N_IT.settingsPage.title", ctx)).toBe("Impostazioni");
    const data = HTML.slice(HTML.indexOf('id="settings-section-data"'), HTML.indexOf('id="settings-section-activity"'));
    expect(data).toContain('data-i18n="settingsPanel.title">History and trash<');
  });

  it("gives focus rings room inside the two scrolling columns", () => {
    const css = readFileSync(resolve(ROOT, "public/css/main.css"), "utf8");
    expect(css).toMatch(/\.settings-nav,\s*\.settings-sections \{\s*padding: 8px;\s*margin: -8px;/);
  });

  it("gates setup on the owner, not on a readable status", async () => {
    // The status answers (as it does for an admin), but GET /team/me does not say `owner`.
    const { ctx } = load({ status: statusOf() });
    await ctx.openSettings("sign-in");
    await settle();
    expect(el(ctx, "settings-signin-body").hidden).toBe(false);
    expect(el(ctx, "settings-signin-actions").hidden).toBe(true);
    expect(el(ctx, "settings-signin-readonly").hidden).toBe(false);
    expect(el(ctx, "settings-field-OIDC_CLIENT_SECRET").hidden).toBe(true);
  });

  it("in a low window it scrolls the list, and only the list, to the chosen entry", async () => {
    const { ctx } = load();
    const nav = { scrollTop: 0, getBoundingClientRect: () => ({ top: 100, bottom: 500 }) };
    const item = el(ctx, "settings-nav-security");
    let top = 520;
    item.closest = () => nav;
    item.getBoundingClientRect = () => ({ top: top - nav.scrollTop, bottom: top + 40 - nav.scrollTop });
    await ctx.showSettingsSection("security");
    expect(nav.scrollTop).toBe(60);
    top = 130;
    await ctx.showSettingsSection("security");
    expect(nav.scrollTop).toBe(30);
  });

  it("opens on General with only that section showing, and marks it in the list", async () => {
    const { ctx } = load();
    await ctx.openSettings();
    expect(isOpen(ctx)).toBe(true);
    expect(shown(ctx)).toEqual(["general"]);
    expect(el(ctx, "settings-nav-general").getAttribute("aria-current")).toBe("true");
    expect(el(ctx, "settings-nav-data").getAttribute("aria-current")).toBe(null);
  });

  it("lists the sections in the agreed order, each with a section", () => {
    const navOrder = [...HTML.matchAll(/id="settings-nav-([a-z-]+)"/g)].map((m) => m[1]);
    expect(navOrder).toEqual(SECTIONS);
    for (const s of SECTIONS) expect(HTML).toContain(`id="settings-section-${s}"`);
    expect(HTML).toMatch(/id="settings-sheet" role="dialog" aria-modal="true"/);
  });
});

describe("closing", () => {
  it("Escape closes it and focus returns to the gear", async () => {
    const { ctx, key } = load();
    const entry = el(ctx, "sb-settings-btn");
    entry.focus();
    await ctx.openSettings();
    el(ctx, "settings-close").focus();
    key("Escape");
    expect(isOpen(ctx)).toBe(false);
    expect(ctx.document.activeElement).toBe(entry);
  });

  it("a click on the backdrop closes it; a click inside does not", async () => {
    const { ctx } = load();
    const entry = el(ctx, "sb-settings-btn");
    entry.focus();
    await ctx.openSettings();
    const sheet = el(ctx, "settings-sheet");
    for (const fn of sheet.__listeners.click) fn({ target: el(ctx, "settings-section-general") });
    expect(isOpen(ctx)).toBe(true);
    for (const fn of sheet.__listeners.click) fn({ target: sheet });
    expect(isOpen(ctx)).toBe(false);
    expect(ctx.document.activeElement).toBe(entry);
  });

  it("leaves Escape to a confirm dialog open over it", async () => {
    const { ctx, key } = load();
    await ctx.openSettings();
    el(ctx, "confirm-dialog").classList.add("open");
    key("Escape");
    expect(isOpen(ctx)).toBe(true);
  });

  it("one Escape closes only the confirm open over it, whose own listener runs first", async () => {
    const { ctx } = load();
    await ctx.openSettings();
    const confirm = el(ctx, "confirm-dialog");
    confirm.classList.add("open");
    // confirm-sheet.js registers earlier: it closes itself and prevents default in the same dispatch.
    const e = {
      key: "Escape",
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    e.preventDefault();
    confirm.classList.remove("open");
    ctx.onSettingsKeydown(e);
    expect(isOpen(ctx)).toBe(true);
  });

  it("a hidden attribute beats the display a class sets", () => {
    const css = readFileSync(resolve(ROOT, "public/css/main.css"), "utf8");
    expect(css).toMatch(/#settings-sheet \[hidden\] \{\s*display: none;/);
  });

  it("moves focus into the popup before the network answers", async () => {
    const { ctx } = load();
    const pending = ctx.openSettings();
    expect(ctx.document.activeElement).toBe(el(ctx, "settings-nav-general"));
    await pending;
  });

  it("keeps Tab inside the popup, skipping what is not on screen", async () => {
    const { ctx, key } = load();
    await ctx.openSettings();
    const [a, b, c] = [el(ctx, "f-a"), el(ctx, "f-b"), el(ctx, "f-c")];
    b.__visible = false;
    el(ctx, "settings-sheet").__focusables = [a, b, c];
    c.focus();
    key("Tab");
    expect(ctx.document.activeElement).toBe(a);
    key("Tab", { shiftKey: true });
    expect(ctx.document.activeElement).toBe(c);
  });
});

describe("each section renders", () => {
  it("shows one section at a time", async () => {
    const { ctx } = load({ status: statusOf() });
    await ctx.openSettings();
    for (const s of SECTIONS) {
      await ctx.showSettingsSection(s);
      expect(shown(ctx)).toEqual([s]);
      expect(el(ctx, `settings-nav-${s}`).getAttribute("aria-current")).toBe("true");
    }
  });

  it("Integrations loads the existing list, and openIntegrations lands there", async () => {
    const { ctx, calls } = load();
    await ctx.openIntegrations();
    expect(isOpen(ctx)).toBe(true);
    expect(shown(ctx)).toEqual(["integrations"]);
    expect(calls).toContain("loadIntegrations");
  });

  it("Lockers asks for what is open now, and leaving it closes the page of a locker", async () => {
    const { ctx, calls } = load({ teams: 3 });
    ctx.openLockerSettings = () => calls.push("openLockerSettings");
    await ctx.openSettings("teams");
    expect(calls).toContain("openLockerSettings");
    calls.length = 0;
    await ctx.showSettingsSection("general");
    expect(calls).toContain("forgetLockerPage");
  });

  it("Activity shows the log itself, in Settings", async () => {
    const { ctx, calls } = load();
    await ctx.openSettings("activity");
    expect(calls).toContain("maybeRevealActivity");
    expect(isOpen(ctx)).toBe(true);
    expect(HTML.slice(HTML.indexOf('id="settings-section-activity"'), HTML.indexOf('id="settings-section-logs"'))).toContain('id="team-activity"');
  });

  it("Backup lists the export tokens, escaped, and never asks for a value", async () => {
    const { ctx, sent } = load({
      tokens: {
        status: 200,
        body: {
          ok: true,
          tokens: [
            { id: "x1", name: "Nightly <git>", teams: [{ id: "gone", name: "Design" }, { id: "w0", name: "stored name" }], createdAt: 1, lastUsedAt: null, revokedAt: null, mine: true },
          ],
        },
      },
    });
    await ctx.openSettings("backup");
    await settle();
    expect(sent.some((r) => r.url.endsWith("/export-tokens") && r.method === "GET")).toBe(true);
    const html = el(ctx, "settings-backup-tokens").innerHTML;
    expect(html).toContain("Nightly &lt;git&gt;");
    expect(html).toContain("Design, Team 0");
    expect(html).toContain("Never used");
  });

  it("Backup shows the address the daily copy asks for", async () => {
    const { ctx } = load({ tokens: { status: 200, body: { ok: true, tokens: [] } } });
    await ctx.openSettings("backup");
    await settle();
    expect(el(ctx, "settings-backup-address").textContent).toBe("https://example.test");
  });

  it("Backup tells a member the tokens are for admins", async () => {
    const { ctx } = load({ tokens: { status: 403, body: { ok: false } } });
    await ctx.openSettings("backup");
    await settle();
    expect(el(ctx, "settings-backup-tokens").innerHTML).toContain("Only an admin can see the backup tokens.");
  });
});

describe("badges follow the status route", () => {
  it("marks Sign-in when single sign-on is not set, and not Notifications once an email key is", async () => {
    const { ctx, sent } = load({ status: statusOf({ RESEND_API_KEY: { source: "saved" } }) });
    await ctx.openSettings();
    expect(sent.find((r) => r.url.endsWith("/settings/secrets"))?.headers.Authorization).toBe("Bearer t");
    expect(el(ctx, "settings-badge-sign-in").hidden).toBe(false);
    expect(el(ctx, "settings-badge-sign-in").textContent).toBe("To do");
    expect(el(ctx, "settings-badge-notifications").hidden).toBe(true);
    expect(el(ctx, "settings-general-status").textContent).toBe("Still to set up: Sign-in.");
  });

  it("clears every badge once everything is set, from Cloudflare or saved", async () => {
    const { ctx } = load({
      status: statusOf({
        OIDC_ISSUER: { source: "cloudflare" },
        OIDC_CLIENT_ID: { source: "saved" },
        OIDC_CLIENT_SECRET: { source: "saved" },
        SMTP2GO_API_KEY: { source: "cloudflare" },
      }),
    });
    await ctx.openSettings();
    expect(el(ctx, "settings-badge-sign-in").hidden).toBe(true);
    expect(el(ctx, "settings-badge-notifications").hidden).toBe(true);
    expect(el(ctx, "settings-general-status").textContent).toBe("Everything here is set up.");
  });

  it("a value saved under a lost key still needs setting up", async () => {
    const { ctx } = load({
      status: statusOf({
        OIDC_ISSUER: { source: "saved" },
        OIDC_CLIENT_ID: { source: "saved" },
        OIDC_CLIENT_SECRET: { source: "saved", stale: true },
        RESEND_API_KEY: { source: "saved" },
      }),
    });
    await ctx.openSettings();
    expect(el(ctx, "settings-badge-sign-in").hidden).toBe(false);
  });

  it("a member's 404 shows no badges and no setup content, and no error", async () => {
    const { ctx, toasts } = load({ status: { status: 404, body: "Not found" } });
    await ctx.openSettings("sign-in");
    expect(el(ctx, "settings-badge-sign-in").hidden).toBe(true);
    expect(el(ctx, "settings-badge-notifications").hidden).toBe(true);
    expect(el(ctx, "settings-general-status").hidden).toBe(true);
    expect(el(ctx, "settings-signin-setup").hidden).toBe(true);
    expect(el(ctx, "settings-notify-body").hidden).toBe(true);
    expect(el(ctx, "settings-signin-member").hidden).toBe(false);
    expect(toasts).toHaveLength(0);
  });
});

describe("setup status has three states", () => {
  const lines = (ctx: any) =>
    Object.fromEntries(["settings-signin-setup", "settings-signin-member", "settings-signin-failed"].map((id) => [id, el(ctx, id).hidden === false]));

  it("shows neither the setup text nor the member note until the status route settles", async () => {
    const { ctx } = load({ status: "never" });
    void ctx.openSettings("sign-in");
    await settle();
    expect(lines(ctx)).toEqual({ "settings-signin-setup": false, "settings-signin-member": false, "settings-signin-failed": false });
    expect(el(ctx, "settings-badge-sign-in").hidden).toBe(true);
  });

  it("shows the member note on a 403 as on a 404", async () => {
    const { ctx } = load({ status: { status: 403, body: { ok: false } } });
    await ctx.openSettings("sign-in");
    expect(lines(ctx)).toEqual({ "settings-signin-setup": false, "settings-signin-member": true, "settings-signin-failed": false });
  });

  it("says it could not check on a network failure or a server error, never the member note", async () => {
    for (const status of ["throw", { status: 500, body: { ok: false } }] as const) {
      const { ctx, toasts } = load({ status });
      await ctx.openSettings("sign-in");
      expect(lines(ctx)).toEqual({ "settings-signin-setup": false, "settings-signin-member": false, "settings-signin-failed": true });
      expect(el(ctx, "settings-notify-failed").hidden).toBe(false);
      expect(el(ctx, "settings-general-status").hidden).toBe(true);
      expect(toasts).toHaveLength(0);
    }
  });
});

describe("Backup: make and revoke tokens", () => {
  const live = { id: "x1", name: "Nightly", teams: [{ id: "w0", name: "Design" }], createdAt: 1, lastUsedAt: null, revokedAt: null, mine: true };
  const checkbox = (ctx: any, value: string, checked: boolean) => ({ ...makeEl(ctx), value, checked });

  const shows = (ctx: any, part: string) => [!el(ctx, `settings-${part}-open`).hidden, !el(ctx, `settings-${part}-new`).hidden];

  it("offers an admin a button that opens the form, with one choice per team, and a member neither", async () => {
    const { ctx } = load({ teams: 2 });
    await ctx.openSettings("backup");
    ctx.cancelBackupForm();
    expect(shows(ctx, "backup")).toEqual([true, false]);
    ctx.openBackupForm();
    expect(shows(ctx, "backup")).toEqual([false, true]);
    const teams = el(ctx, "settings-backup-teams").innerHTML;
    expect(teams).toContain('value="w0"');
    expect(teams).toContain('value="w1"');

    const member = load({ tokens: { status: 403, body: { ok: false } } });
    await member.ctx.openSettings("backup");
    expect(shows(member.ctx, "backup")).toEqual([false, false]);
    member.ctx.openBackupForm();
    expect(shows(member.ctx, "backup")).toEqual([false, false]);
  });

  it("posts the name and the picked teams, then shows the token once with Copy", async () => {
    const { ctx, sent, clipboard } = load();
    await ctx.openSettings("backup");
    el(ctx, "settings-backup-name").value = "  Nightly  ";
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", true), checkbox(ctx, "w1", false)];
    await ctx.createBackupToken();

    const post = sent.find((r) => r.method === "POST" && r.url.endsWith("/export-tokens"));
    expect(post?.body).toEqual({ name: "Nightly", teams: ["w0"] });
    expect(el(ctx, "settings-backup-reveal").hidden).toBe(false);
    expect(el(ctx, "settings-backup-value").textContent).toBe("sbx_secret");
    // Neither the form nor its button beside a token that is still to be copied.
    expect(shows(ctx, "backup")).toEqual([false, false]);
    ctx.copyBackupToken();
    expect(clipboard).toEqual(["sbx_secret"]);
    ctx.cancelBackupForm(); // Done
    expect(shows(ctx, "backup")).toEqual([true, false]);
    expect(el(ctx, "settings-backup-reveal").hidden).toBe(true);
    expect(el(ctx, "settings-backup-value").textContent).toBe("");
    // The list is read again after making one.
    expect(sent.filter((r) => r.method === "GET" && r.url.endsWith("/export-tokens"))).toHaveLength(2);
  });

  const reveal = async (ctx: any) => {
    await ctx.openSettings("backup");
    el(ctx, "settings-backup-name").value = "Nightly";
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", true)];
    await ctx.createBackupToken();
    expect(el(ctx, "settings-backup-value").textContent).toBe("sbx_secret");
  };

  it("clears a shown token on every way out: Escape, the backdrop, the close button", async () => {
    for (const how of ["escape", "backdrop", "button"]) {
      const { ctx, key } = load();
      await reveal(ctx);
      if (how === "escape") key("Escape");
      if (how === "backdrop") for (const fn of el(ctx, "settings-sheet").__listeners.click) fn({ target: el(ctx, "settings-sheet") });
      if (how === "button") ctx.closeSettings();
      expect(isOpen(ctx)).toBe(false);
      expect(el(ctx, "settings-backup-value").textContent).toBe("");
      expect(el(ctx, "settings-backup-reveal").hidden).toBe(true);
      await ctx.openSettings("backup");
      expect(el(ctx, "settings-backup-value").textContent).toBe("");
      ctx.copyBackupToken();
    }
  });

  it("clears a shown token when another section is opened", async () => {
    const { ctx, clipboard } = load();
    await reveal(ctx);
    await ctx.showSettingsSection("data");
    expect(el(ctx, "settings-backup-value").textContent).toBe("");
    await ctx.showSettingsSection("backup");
    expect(el(ctx, "settings-backup-reveal").hidden).toBe(true);
    ctx.copyBackupToken();
    expect(clipboard).toEqual([]);
  });

  it("will not make a second token while the first is still on screen", async () => {
    const { ctx, sent } = load();
    await reveal(ctx);
    expect(el(ctx, "settings-backup-create").disabled).toBe(true);
    await ctx.createBackupToken();
    expect(sent.filter((r) => r.method === "POST" && r.url.endsWith("/export-tokens"))).toHaveLength(1);
    ctx.closeBackupToken();
    expect(el(ctx, "settings-backup-create").disabled).toBe(false);
  });

  it("keeps Create off while a token is being made, and revokes one that answers after Backup was left, unseen", async () => {
    const { ctx, sent } = load();
    await ctx.openSettings("backup");
    el(ctx, "settings-backup-name").value = "Nightly";
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", true)];
    const real = ctx.fetch;
    let posts = 0;
    let answer: (v: unknown) => void = () => {};
    ctx.fetch = (url: string, init: any = {}) => {
      if (init.method !== "POST" || !url.endsWith("/export-tokens")) return real(url, init);
      posts++;
      return new Promise((done) => { answer = done; });
    };
    const making = ctx.createBackupToken();
    await ctx.showSettingsSection("data");
    expect(el(ctx, "settings-backup-create").disabled).toBe(true);
    await ctx.createBackupToken();
    expect(posts).toBe(1);
    answer({ ok: true, status: 201, json: async () => ({ ok: true, id: "late1", token: "sbx_late", name: "Nightly" }) });
    await making;
    await ctx.showSettingsSection("backup");
    expect([el(ctx, "settings-backup-value").textContent, el(ctx, "settings-backup-reveal").hidden]).toEqual(["", true]);
    expect(sent.filter((r) => r.url.endsWith("/export-tokens/revoke")).map((r) => r.body)).toEqual([{ id: "late1" }]);
    expect(el(ctx, "settings-backup-create").disabled).toBe(false);
  });

  it("says Copied only once the clipboard took it, and otherwise leaves the token to copy by hand", async () => {
    const { ctx, toasts } = load();
    await ctx.openSettings("backup");
    el(ctx, "settings-backup-name").value = "Nightly";
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", true)];
    await ctx.createBackupToken();
    ctx.navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    await ctx.copyBackupToken();
    expect(el(ctx, "settings-backup-copy").textContent).not.toBe("Copied");
    expect(el(ctx, "settings-backup-value").textContent).toBe("sbx_secret");
    expect(toasts.at(-1)!.message).toBe("Could not copy. Select it and copy it yourself.");
  });

  it("closes the revoke question once, whether the revoke works or fails", async () => {
    const tokens = { status: 200, body: { ok: true, tokens: [live] } };
    const { ctx, confirms } = load({ tokens });
    await ctx.openSettings("backup");
    ctx.revokeBackupToken("x1");
    let closes = 0;
    await confirms[0].onConfirm(false, () => closes++);
    expect(closes).toBe(1);

    const failing = load({ tokens });
    await failing.ctx.openSettings("backup");
    failing.ctx.fetch = async () => {
      throw new TypeError("Failed to fetch");
    };
    failing.ctx.revokeBackupToken("x1");
    let failCloses = 0;
    await failing.confirms[0].onConfirm(false, () => failCloses++);
    expect(failCloses).toBe(1);
  });

  it("asks for a name and a locker before sending anything", async () => {
    const { ctx, sent } = load();
    await ctx.openSettings("backup");
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", true)];
    await ctx.createBackupToken();
    expect(el(ctx, "settings-backup-error").textContent).toBe("Give the token a name.");
    el(ctx, "settings-backup-name").value = "Nightly";
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", false)];
    await ctx.createBackupToken();
    expect(el(ctx, "settings-backup-error").textContent).toBe("Pick at least one locker.");
    expect(sent.some((r) => r.method === "POST")).toBe(false);
  });

  it("shows the server's refusal next to the form, and no token", async () => {
    const { ctx } = load({ created: { status: 400, body: { ok: false, error: "A token can cover at most 40 teams" } } });
    await ctx.openSettings("backup");
    el(ctx, "settings-backup-name").value = "Nightly";
    el(ctx, "settings-backup-teams").__focusables = [checkbox(ctx, "w0", true)];
    await ctx.createBackupToken();
    expect(el(ctx, "settings-backup-error").hidden).toBe(false);
    expect(el(ctx, "settings-backup-value").textContent).toBe("");
  });

  it("revokes only after the confirm sheet, and only live tokens offer it", async () => {
    const { ctx, sent, confirms } = load({ tokens: { status: 200, body: { ok: true, tokens: [live, { ...live, id: "x2", revokedAt: 5 }] } } });
    await ctx.openSettings("backup");
    const html = el(ctx, "settings-backup-tokens").innerHTML;
    expect(html.match(/revokeBackupToken\(/g)).toHaveLength(1);
    expect(html).toContain("revokeBackupToken('x1')");

    ctx.revokeBackupToken("x1");
    expect(sent.some((r) => r.url.endsWith("/export-tokens/revoke"))).toBe(false);
    expect(confirms[0].body).toContain("Nightly");
    let closed = false;
    await confirms[0].onConfirm(false, () => (closed = true));
    expect(sent.find((r) => r.url.endsWith("/export-tokens/revoke"))?.body).toEqual({ id: "x1" });
    expect(closed).toBe(true);
  });
});

describe("keys for scripts", () => {
  const key = { id: "k1", name: "Copier <x>", scopes: ["read", "write"], locker: "personal", team: "", mine: true, createdAt: 1, expiresAt: Date.now() + 86_400_000, lastUsedAt: null, revokedAt: null };
  const fill = (ctx: any, scopes: string[], name = " Copier ") => {
    el(ctx, "settings-keys-name").value = name;
    el(ctx, "settings-keys-locker").value = "w1";
    el(ctx, "settings-keys-days").value = "30";
    el(ctx, "settings-keys-scopes").__focusables = ["read", "write", "delete", "export"].map((value) => ({ value, checked: scopes.includes(value) }));
  };
  const posts = (sent: any[]) => sent.filter((r) => r.method === "POST" && r.url.endsWith("/script-keys"));

  it("starts at the least: read only, personal notes, 90 days", () => {
    const form = HTML.slice(HTML.indexOf('id="settings-keys-new"'), HTML.indexOf('id="settings-keys-list"'));
    expect([...form.matchAll(/<input type="checkbox" value="(\w+)"( checked)?/g)].map((m) => [m[1], !!m[2]])).toEqual([["read", true], ["write", false], ["delete", false], ["export", false]]);
    expect(form.match(/<option value="(\d+)"[^>]* selected/)?.[1]).toBe("90");
  });

  it("offers personal first, then each team, then everything", async () => {
    const { ctx } = load();
    await ctx.openSettings("backup");
    ctx.openScriptKeyForm();
    expect([...el(ctx, "settings-keys-locker").innerHTML.matchAll(/value="(\w+)"/g)].map((m: any) => m[1])).toEqual(["personal", "w0", "w1", "all"]);
  });

  it("does not offer a locker that is off, for a key or a backup token: the Worker refuses it", async () => {
    const { ctx } = load({ lockers: [{ id: "w0", open: true }, { id: "w1", open: false }] });
    await ctx.openSettings("backup");
    await settle();
    ctx.openScriptKeyForm();
    ctx.openBackupForm();
    expect(el(ctx, "settings-keys-locker").innerHTML).toContain("w0");
    expect(el(ctx, "settings-keys-locker").innerHTML).not.toContain("w1");
    expect(el(ctx, "settings-backup-teams").innerHTML).toContain("w0");
    expect(el(ctx, "settings-backup-teams").innerHTML).not.toContain("w1");
  });

  it("posts the choices, shows the key once with Copy, and forgets it on the way out", async () => {
    const { ctx, sent, clipboard } = load();
    await ctx.openSettings("backup");
    fill(ctx, ["read", "write"]);
    await ctx.createScriptKey();
    expect(posts(sent).map((r) => r.body)).toEqual([{ name: "Copier", scopes: ["read", "write"], locker: "w1", days: 30 }]);
    expect(el(ctx, "settings-keys-reveal").hidden).toBe(false);
    expect(el(ctx, "settings-keys-value").textContent).toBe("sbk_secret");
    ctx.copyScriptKey();
    expect(clipboard).toEqual(["sbk_secret"]);
    await ctx.createScriptKey(); // not a second one over the first
    expect(posts(sent)).toHaveLength(1);
    for (const leave of [() => ctx.closeSettings(), () => ctx.showSettingsSection("data")]) {
      ctx.showScriptKey("sbk_secret", "Copier");
      await leave();
      expect([el(ctx, "settings-keys-value").textContent, el(ctx, "settings-keys-reveal").hidden]).toEqual(["", true]);
    }
    ctx.copyScriptKey();
    expect(clipboard).toHaveLength(1);
  });

  it("a sign-in that ends takes a shown key and a shown backup token off the screen", () => {
    const { ctx } = load();
    ctx.showScriptKey("sbk_secret", "Copier");
    ctx.showBackupToken("sbx_secret", "Nightly");
    const auth = readFileSync(resolve(ROOT, "public/js/auth.js"), "utf8");
    vm.runInContext(`${/function hideSecrets\(\) \{[\s\S]*?\n\}/.exec(auth)![0]}\nhideSecrets()`, ctx);
    expect([el(ctx, "settings-keys-value").textContent, el(ctx, "settings-backup-value").textContent]).toEqual(["", ""]);
  });

  it("switches off a key that answers after its view was left", async () => {
    const { ctx, sent } = load();
    await ctx.openSettings("backup");
    fill(ctx, ["read"]);
    const making = ctx.createScriptKey();
    ctx.closeSettings();
    await making;
    expect(el(ctx, "settings-keys-value").textContent).toBe("");
    expect(sent.find((r) => r.url.endsWith("/script-keys/revoke"))?.body).toEqual({ id: "k1" });
  });

  it.each([["refuses", async () => ({ ok: false })], ["cannot be reached", async () => { throw new Error("offline"); }]])(
    "says which key stayed on when its view was left and the Worker %s", async (_, answer) => {
      const { ctx } = load();
      const said: string[] = [];
      ctx.showToast = (m: string) => said.push(m);
      await ctx.openSettings("backup");
      fill(ctx, ["read"]);
      const ask = ctx.scriptKeyRequest;
      ctx.scriptKeyRequest = (path: string, body: unknown) => (path.endsWith("/revoke") ? answer() : ask(path, body));
      const making = ctx.createScriptKey();
      ctx.closeSettings();
      await making;
      expect(said).toEqual([expect.stringContaining("could not be switched off")]);
      expect(said[0]).not.toContain("sbk_");
    });

  it("asks for a name and something to do", async () => {
    const { ctx, sent } = load();
    await ctx.openSettings("backup");
    fill(ctx, ["read"], " ");
    await ctx.createScriptKey();
    expect(el(ctx, "settings-keys-error").textContent).toBe("Give the key a name.");
    fill(ctx, []);
    await ctx.createScriptKey();
    expect(el(ctx, "settings-keys-error").textContent).toBe("Tick at least one thing it can do.");
    expect(posts(sent)).toEqual([]);
  });

  it("lists what each key does and when it ends, and switches a live one off after the confirm sheet", async () => {
    const keys = [key, { ...key, id: "k2", mine: false, owner: "Dana", locker: "team", revokedAt: 5 }, { ...key, id: "k3", locker: "all", expiresAt: 5 }];
    const { ctx, sent, confirms } = load({ keys: { keys } });
    await ctx.openSettings("backup");
    const html = el(ctx, "settings-keys-list").innerHTML;
    expect(html).toContain("Copier &lt;x&gt;");
    expect(html).toContain("Read notes, Add and change notes · My Locker");
    expect(html).toContain("Dana · Read notes, Add and change notes · A locker you are not in");
    expect(html).toMatch(/Never used · Ends /);
    expect(html).toContain("Switched off");
    expect(html).toContain("Ended ");
    expect(html.match(/switchOffScriptKey\('(\w+)'\)/g)).toEqual(["switchOffScriptKey('k1')"]);
    ctx.switchOffScriptKey("k1");
    expect(sent.some((r) => r.url.endsWith("/script-keys/revoke"))).toBe(false);
    await confirms[0].onConfirm(false, () => {});
    expect(sent.find((r) => r.url.endsWith("/script-keys/revoke"))?.body).toEqual({ id: "k1" });
  });

  it("someone who came in with a token sees the list and how to sign in, not the form", async () => {
    const { ctx } = load({ keys: { keys: [key], can_change: false } });
    await ctx.openSettings("backup");
    expect([el(ctx, "settings-keys-new").hidden, el(ctx, "settings-keys-open").hidden]).toEqual([true, true]);
    expect(el(ctx, "settings-keys-sign-in").hidden).toBe(false);
    expect(el(ctx, "settings-keys-list").innerHTML).not.toContain("switchOffScriptKey");
  });
});

describe("deep links", () => {
  it("#settings/<section> opens the popup on that section and clears the address", async () => {
    const { ctx, calls } = load();
    ctx.location.hash = "#settings/sign-in";
    await ctx.handleSettingsLink();
    expect(isOpen(ctx)).toBe(true);
    expect(shown(ctx)).toEqual(["sign-in"]);
    expect(calls).toContain("replaceState:/");
  });

  it("#settings and an unknown section open General; other links are left alone", async () => {
    for (const hash of ["#settings", "#settings/nope"]) {
      const { ctx } = load();
      ctx.location.hash = hash;
      await ctx.handleSettingsLink();
      expect(shown(ctx)).toEqual(["general"]);
    }
    const { ctx } = load();
    ctx.location.hash = "#review";
    await ctx.handleSettingsLink();
    expect(isOpen(ctx)).toBe(false);
  });
});

describe("the original three settings", () => {
  it("openSettingsSheet lands on Data and retention, and the controls still save and undo", async () => {
    const { ctx, sent, toasts } = load();
    await ctx.openSettingsSheet();
    await settle();
    expect(shown(ctx)).toEqual(["data"]);
    expect(el(ctx, "setting-trash-retention").value).toBe("14");

    el(ctx, "setting-trash-retention").value = "30";
    await ctx.onSettingChange("setting-trash-retention", "TRASH_RETENTION_DAYS");
    await toasts[0].opts.onAction();
    const patches = sent.filter((r) => r.method === "PATCH");
    expect(patches.map((p) => p.body)).toEqual([{ TRASH_RETENTION_DAYS: 30 }, { TRASH_RETENTION_DAYS: 14 }]);
    expect(el(ctx, "setting-trash-retention").value).toBe("14");
  });

  it("the three controls live in the popup's Data and retention section, and the old sheet markup is gone", () => {
    const data = HTML.slice(HTML.indexOf('id="settings-section-data"'), HTML.indexOf('id="settings-section-activity"'));
    for (const id of ["setting-trash-retention", "setting-version-keep", "setting-recall-log-row", "settings-admin-note"]) {
      expect(data).toContain(`id="${id}"`);
    }
    expect(HTML).not.toContain('id="integrations-sheet"');
    expect(HTML.match(/id="settings-sheet"/g)).toHaveLength(1);
  });
});

describe("Italian", () => {
  it("speaks Italian in the badges", async () => {
    const { ctx } = load({ locale: "it", teams: 1, status: statusOf() });
    await ctx.openSettings("teams");
    expect(el(ctx, "settings-badge-sign-in").textContent).toBe("Da fare");
  });

  it("has every settingsPage string in both languages", () => {
    const { ctx } = load();
    const en = vm.runInContext("I18N_EN.settingsPage", ctx);
    const it_ = vm.runInContext("I18N_IT.settingsPage", ctx);
    expect(Object.keys(it_).sort()).toEqual(Object.keys(en).sort());
    expect(JSON.stringify(en) + JSON.stringify(it_)).not.toContain(String.fromCharCode(0x2014));
  });
});

describe("what the old menu did on open, now Settings", () => {
  it("every open reads the chore counts, General the display name, and Notifications the email choice", async () => {
    const { ctx, calls } = load();
    await ctx.openSettings();
    expect(calls).toContain("loadMenuStats");
    expect(calls).toContain("loadProfileName");
    expect(calls).not.toContain("loadEmailChoice");
    await ctx.showSettingsSection("notifications");
    expect(calls).toContain("loadEmailChoice");
  });

  it("#settings/upkeep lands on Upkeep, where the home cards for unindexed memories send people", async () => {
    const { ctx } = load();
    ctx.location.hash = "#settings/upkeep";
    await ctx.handleSettingsLink();
    expect(isOpen(ctx)).toBe(true);
    expect(shown(ctx)).toEqual(["upkeep"]);
  });

  it("leaves Escape to Trash or the pattern queue opened over it", async () => {
    for (const over of ["trash-sheet", "patterns-sheet"]) {
      const { ctx, key } = load();
      await ctx.openSettings("data");
      el(ctx, over).classList.add("open");
      key("Escape");
      expect([over, isOpen(ctx)]).toEqual([over, true]);
    }
  });
});
