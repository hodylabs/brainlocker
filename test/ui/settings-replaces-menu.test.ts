/**
 * The gear opened a slim "Your brain" menu (#menu-sheet), and Settings was one
 * entry inside it. Settings now replaces that menu: the gear and the phone's
 * topbar button open the popup directly, and everything the menu held lives in
 * a section of it. This is the list of what the menu held, so nothing is lost.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");

/** From the popup's opening tag to the next overlay after it. */
const SETTINGS = HTML.slice(HTML.indexOf('<div id="settings-sheet"'), HTML.indexOf('<div id="patterns-sheet"'));
const section = (id: string) => {
  const from = SETTINGS.indexOf(`id="settings-section-${id}"`);
  const to = SETTINGS.indexOf("</section>", from);
  return from < 0 ? "" : SETTINGS.slice(from, to);
};

/** Every id the menu had, and the section of the popup it now lives in. */
const MOVED_IDS: Record<string, string> = {
  "upkeep-group": "upkeep",
  "patterns-section": "upkeep",
  "digest-section": "upkeep",
  "vectorize-section": "upkeep",
  "classify-section": "upkeep",
  "restore-section": "upkeep",
  "menu-trash-btn": "data",
  "notifications-email-row": "notifications",
  "notifications-email-toggle": "notifications",
  "profile-group": "general",
  "profile-name": "general",
  "locale-toggle": "general",
  "theme-toggle": "general",
  "about-credits": "general",
};

/** Every handler the menu's controls called, and where it is now. */
const MOVED_HANDLERS: Record<string, string> = {
  "exportMemories('json')": "backup",
  "exportMemories('markdown')": "backup",
  "restoreFromBackup()": "backup",
  "openTrashSheet()": "data",
  "setEmailNotices(this.checked)": "notifications",
  "saveProfileName()": "general",
  "setLocale('en')": "general",
  "setLocale('it')": "general",
  "setTheme('light')": "general",
  "setTheme('dark')": "general",
  "setTheme('auto')": "general",
  "logout()": "general",
};

/** The menu's labels, still on screen. */
const MOVED_LABELS = ["menu.backupJson", "menu.exportMarkdown", "menu.restore", "settingsPage.backupContents", "trash.link", "team.profileTitle", "menu.language", "menu.appearance", "menu.signOut", "notifications.email", "menu.groupUpkeep"];

describe("Settings replaces the Your brain menu", () => {
  it("leaves no menu sheet, and nothing in the dashboard opens or closes one", () => {
    expect(HTML).not.toContain('id="menu-sheet"');
    const files = [
      ...readdirSync(resolve(ROOT, "public/js")).map((f) => `public/js/${f}`),
      ...readdirSync(resolve(ROOT, "public/css")).map((f) => `public/css/${f}`),
      "public/index.html",
    ];
    for (const f of files) {
      const text = readFileSync(resolve(ROOT, f), "utf8");
      expect([f, /menu-sheet|openMenu|closeMenu/.test(text)]).toEqual([f, false]);
    }
  });

  it("the gear and the phone's topbar button open Settings directly", () => {
    expect(HTML).toMatch(/id="sb-settings-btn" data-onclick="openSettings\(\)"/);
    expect(HTML).toMatch(/id="topbar-settings-btn" data-onclick="openSettings\(\)"/);
  });

  it("every id the menu held is in the popup, in its section, once", () => {
    for (const [id, where] of Object.entries(MOVED_IDS)) {
      expect([id, HTML.split(`id="${id}"`).length - 1]).toEqual([id, 1]);
      expect([id, section(where).includes(`id="${id}"`)]).toEqual([id, true]);
    }
  });

  it("every handler the menu called is in the popup, in its section", () => {
    for (const [code, where] of Object.entries(MOVED_HANDLERS)) {
      expect([code, section(where).includes(`"${code}"`)]).toEqual([code, true]);
    }
  });

  it("every label the menu showed is still shown in the popup", () => {
    for (const key of MOVED_LABELS) expect([key, SETTINGS.includes(`data-i18n="${key}"`)]).toEqual([key, true]);
  });

  it("Upkeep is under Notes, and leaves the list when nothing applies", () => {
    const order = [...SETTINGS.matchAll(/id="settings-nav-([a-z-]+)"/g)].map((m) => m[1]);
    expect(order.slice(order.indexOf("data"), order.indexOf("data") + 2)).toEqual(["data", "upkeep"]);
    expect(SETTINGS).toMatch(/id="settings-nav-upkeep"[^>]*hidden>/);
    expect(SETTINGS).toContain('id="settings-badge-upkeep"');
  });

  it("the Trash sits above the retention controls, and Disconnect is last in General's list", () => {
    const data = section("data");
    expect(data.indexOf('id="menu-trash-btn"')).toBeLessThan(data.indexOf('id="setting-trash-retention"'));
    const general = section("general").split('id="general-page"')[0];
    expect(general.slice(general.lastIndexOf("<button"))).toContain('data-onclick="logout()"');
  });

  it("the old Settings and Notification settings entries, which only opened this popup, are gone", () => {
    expect(HTML).not.toContain('id="menu-settings-btn"');
    expect(HTML).not.toContain('id="menu-notifications-btn"');
  });
});
