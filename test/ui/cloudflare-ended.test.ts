/** A request that Cloudflare ended: the page says so, offers to read again, and never sends a save twice. */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const PAGE: Reply = { status: 503, body: "<!doctype html><title>Worker exceeded resource limits</title>Error 1102" };
const SENTENCE = "Cloudflare ended this request";

async function open(answer: (r: Sent) => Reply | undefined, locale: "en" | "it" = "en") {
  const d = await bootDashboard({
    locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => answer(r) ?? { body: { ok: true, admin: false, entries: [], results: [], members: [], count: 0 } },
  });
  for (let i = 0; i < 4; i++) await settle();
  const banner = () => d.ctx.document.getElementById("daily-limit-banner");
  return { ...d, shown: () => (banner().hidden === false ? banner().innerHTML as string : "") };
}

describe("a request that Cloudflare ended", () => {
  it("reading: the banner says it in plain words, and Try again reads the screen again", async () => {
    let down = true;
    const d = await open((r) => (down && r.path === "/list" ? PAGE : undefined));
    expect(d.shown()).toContain(SENTENCE);
    expect(d.shown()).toContain("readAgain()");
    down = false;
    const before = d.paths().filter((p) => p === "/list").length;
    await d.ctx.readAgain();
    expect(d.paths().filter((p) => p === "/list").length).toBeGreaterThan(before);
    expect(d.shown()).toBe("");
  });

  it("goes away when that reading answers again, and not for another", async () => {
    let down = true;
    const d = await open((r) => (down && r.path === "/tags" ? PAGE : undefined));
    await d.ctx.updateStatus();
    expect(d.shown()).toContain(SENTENCE);
    down = false;
    await d.ctx.loadTags();
    expect(d.shown()).toBe("");
  });

  it("saving: one request, a refusal in plain words, and the text stays", async () => {
    const d = await open((r) => (r.path === "/capture" ? PAGE : undefined));
    const field = d.el("home-field");
    field.value = "Remember the boiler code is on the shelf";
    d.run('homeMode = "remember"');
    await d.ctx.submitHome();
    await settle();
    expect(d.paths().filter((p) => p === "/capture")).toHaveLength(1);
    expect(field.value).toBe("Remember the boiler code is on the shelf");
    expect(d.el("home-more").innerHTML).toContain("It may have been saved: look first");
    expect(d.shown()).toBe("");
    await d.ctx.readAgain();
    expect(d.paths().filter((p) => p === "/capture")).toHaveLength(1);
  });

  it("says it in Italian", async () => {
    const d = await open((r) => (r.path === "/list" ? PAGE : undefined), "it");
    expect(d.shown()).toContain("Cloudflare ha interrotto questa richiesta");
  });

  it("says that the database is not ready, from the Worker's code", async () => {
    const d = await open((r) => (r.path === "/list" ? { status: 503, body: { ok: false, code: "database_not_ready", error: "x" } } : undefined));
    expect(d.shown()).toContain("The database is not ready yet");
  });

  it("leaves every other failure as it is", async () => {
    for (const reply of [{ status: 500, body: "Error 1101" }, { status: 404, body: { ok: false } }] as Reply[]) {
      expect((await open((r) => (r.path === "/list" ? reply : undefined))).shown()).toBe("");
    }
  });

  it.each(["en", "it"] as const)("an error answer whose body never ends does not hold who asked (%s)", async (locale) => {
    const d = await open((r) => (r.path === "/slow" ? { status: Number(new URL(r.url).searchParams.get("s")), body: new ReadableStream() } : undefined), locale);
    d.run("ERROR_READ_MS = 20");
    const asked = (status: number, method: string) => Promise.race([
      d.run(`fetch(WORKER_URL + '/slow?s=${status}', { method: '${method}' }).then((r) => r.status)`),
      new Promise((done) => setTimeout(() => done("held"), 1500)),
    ]);
    for (const status of [404, 429, 500, 503]) for (const method of ["GET", "POST"]) expect([status, method, await asked(status, method)]).toEqual([status, method, status]);
    expect(d.shown()).toBe("");
  });

  it("Try again in Settings leaves a form alone in which only a list or a box was changed", async () => {
    const list = (picked: number) => ({ type: "select-one", offsetParent: {}, selectedIndex: picked, options: [{ defaultSelected: false }, { defaultSelected: false }], value: "x" });
    const box = (checked: boolean) => ({ type: "checkbox", offsetParent: {}, checked, defaultChecked: false, value: "on", defaultValue: "on" });
    for (const [control, stays] of [[list(1), true], [box(true), true], [list(0), false], [box(false), false], [{ ...list(1), offsetParent: null }, false]] as const) {
      const d = await open((r) => (r.path === "/backup-storage" ? { body: { ok: true, on: false } } : r.path === "/settings/secrets" ? { body: { ok: true, settings: [] } }
        : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "u", name: "Olga", settingsOwner: true } } } : undefined));
      await d.ctx.openSettings("backup");
      await settle();
      d.ctx.openOrgPage("backup", "storage");
      d.ctx.openStorageForm();
      expect(d.el("storage-form").hidden).toBe(false);
      d.ctx.settingsIsOpen = () => true;
      const all = d.ctx.document.querySelectorAll;
      d.ctx.document.querySelectorAll = (s: string) => (s.includes("#settings-sheet") ? (s.includes(control.type === "checkbox" ? "[type=checkbox]:not([data-onchange])" : "select:not([data-onchange])") ? [control] : []) : all(s));
      await d.ctx.readAgain();
      await settle();
      expect([control.type, d.el("storage-form").hidden]).toEqual([control.type, !stays]);
    }
  });

  it.each([
    ["general", undefined, "profile-name", "/team/me", "Olga", "saveProfileName"], ["notifications", undefined, "email-from", "/notifications/email", "brain@example.test", "saveEmailFrom"],
    ["data", "ai-use", "ai-limit-units", "/ai-usage", "5000", undefined], ["logs", "download", "download-from", "/siem/streams", undefined, undefined], ["logs", "access", "access-days", "/siem/streams", "120", undefined],
  ] as const)("Try again reads %s %s although the page itself filled %s, and never over something typed", async (section, page, id, path, value, save) => {
    const config = { EMAIL_PROVIDER: "resend", EMAIL_FROM: "brain@example.test", AI_DAILY_LIMIT_NEURONS: 5000, ACCESS_LOG: "on", ACCESS_LOG_DAYS: 120 };
    const d = await open((r) => (r.path === "/settings/secrets" ? { body: { ok: true, settings: [] } } : r.path === "/config" ? { body: { ok: true, config } }
      : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "u", name: "Olga", settingsOwner: true } } } : r.path === "/health" ? { body: { ok: true, admin: true } } : undefined));
    const wait = async () => { for (let i = 0; i < 6; i++) await settle(); };
    const field = d.el(id);
    Object.assign(field, { defaultValue: "", offsetParent: {} });
    await d.ctx.openSettings(section);
    await wait();
    if (page) d.ctx.openOrgPage(section, page);
    expect(field.value).toBe(value ?? field.value);
    expect(field.value).not.toBe("");
    d.ctx.settingsIsOpen = () => true;
    const all = d.ctx.document.querySelectorAll;
    d.ctx.document.querySelectorAll = (s: string) => (s.includes("#settings-sheet") ? [field] : all(s));
    const again = async () => { const before = d.paths().filter((p) => p === path).length; await d.ctx.readAgain(); await wait(); return d.paths().filter((p) => p === path).length > before; };
    expect(await again()).toBe(true);
    if (page) expect(d.run(`orgOpen.${section}`)).toBe(page);
    field.value = "typed";
    expect([await again(), field.value]).toEqual([false, "typed"]);
    if (!save) return;
    await d.ctx[save]();
    expect([await again(), field.value]).not.toEqual([false, "typed"]);
  });

  // [section, page, where it is shown, what shows it]
  const ONCE = [
    ["backup", "git", "settings-backup-value", (d: any) => d.ctx.showBackupToken("sbx_once", "Daily")], ["backup", "keys", "settings-keys-value", (d: any) => d.ctx.showScriptKey("sbk_once", "Till")],
    ["sign-in", "sync", "account-sync-token", (d: any) => d.run("accountSyncToken = 'scim_once'; renderAccountSync()")], ["logs", "siem", "siem-key-value", (d: any) => { d.el("siem-key-value").textContent = "whsec_once"; }],
    ["teams", undefined, "team-hook-key-value", (d: any) => { d.el("team-hook-key-value").textContent = "whsec_once"; }],
  ] as const;
  const settings = async (section: string, page?: string) => {
    const d = await open((r) => (r.path === "/settings/secrets" ? { body: { ok: true, settings: [] } } : r.path === "/health" ? { body: { ok: true, admin: true } }
      : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "u", name: "Olga", settingsOwner: true } } } : undefined));
    const wait = async () => { for (let i = 0; i < 6; i++) await settle(); };
    await d.ctx.openSettings(section);
    await wait();
    if (page) d.ctx.openOrgPage(section, page);
    d.ctx.settingsIsOpen = () => true;
    const read: unknown[] = [];
    const show = d.ctx.showSettingsSection;
    d.ctx.showSettingsSection = (...args: unknown[]) => { read.push(args[0]); return show(...args); };
    return { ...d, read, again: async () => { await d.ctx.readAgain(); await wait(); } };
  };

  it.each(ONCE)("Try again in Settings, %s %s, leaves %s on screen until Done", async (section, page, id, show) => {
    const d = await settings(section, page);
    show(d);
    const shown = d.el(id).textContent;
    expect(shown).toContain("_once");
    d.el(id).offsetParent = {};
    await d.again();
    expect([d.el(id).textContent, d.read]).toEqual([shown, []]);
    // Left behind on a page that is not on screen, it holds nothing up.
    d.el(id).offsetParent = null;
    await d.again();
    expect(d.read).toEqual([section]);
  });

  it("Try again waits for an account sync token that is being made: the old one has already ended", async () => {
    const d = await settings("sign-in", "sync");
    d.run("accountSyncBusy = true");
    await d.again();
    expect(d.read).toEqual([]);
  });

  it("knows everything in Settings that is shown once", async () => {
    const d = await settings("general");
    const sheet = HTML.slice(HTML.indexOf('id="settings-sheet"'));
    const places = [...sheet.matchAll(/data-i18n="([\w.]+)"/g)].filter(([, key]) => /not (see|shown).* again/.test(d.ctx.t(key))).map((m) => /<code id="([^"]+)"/.exec(sheet.slice(m.index))![1]);
    expect(places.sort()).toEqual(ONCE.map(([, , id]) => id as string).sort());
    expect([...d.run("SHOWN_ONCE")].sort()).toEqual(places);
  });
});
