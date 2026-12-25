/** Settings > General > Updates: the owner's switch for automatic updates, what it says about the last question, and the file. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Answer } from "./_dashboard-harness";

const FILE = readFileSync(resolve(import.meta.dirname, "../../public/help/files/update-brain-locker.yml"), "utf8");
const DAY = 86_400_000;
const NEWEST = 'const SB_VERSION = "4.2.3";\nconst BRAINLOCKER_VERSION = "0.4.0";';
const open = async (state: { on: boolean; lastAsked: number | null; copy?: string | null; added?: boolean }, handle: Answer = () => undefined, locale: "en" | "it" = "en") => {
  const d = await bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "tok" }, locale, answer: (r) => {
    const special = handle(r);
    if (special) return special;
    if (r.path === "/automatic-updates/switch") state.on = r.body.on;
    if (r.path === "/automatic-updates/copy") Object.assign(state, r.body);
    if (r.path === "/help/files/update-brain-locker.yml") return { body: FILE };
    if (r.path === "/health") return { body: { ok: true, version: "4.2.3", product_version: "0.3.0.4.2.3" } };
    if (r.url.startsWith("https://raw.githubusercontent.com/")) return { body: NEWEST };
    return { body: r.path.startsWith("/automatic-updates/") ? { ok: true, ...state } : { ok: true } };
  } });
  await d.ctx.showSettingsSection("general");
  await settle();
  return d;
};
const at = (d: Awaited<ReturnType<typeof open>>, part: string) => d.el(`automatic-updates${part}`);

it("Check now gives up on an answer that never comes, and can be pressed again", async () => {
  for (const [silent, said] of [["/health", "You have version 0.3.0.4.2.3. Version 0.4.0.4.2.3 is out."], ["githubusercontent", "You have version 0.3.0.4.2.3. It could not be checked whether a newer one is out."]]) {
    const d = await open({ on: false, lastAsked: null });
    const { fetch } = d.ctx;
    const limits: number[] = [];
    const stop = new AbortController();
    d.ctx.AbortSignal = { timeout: (ms: number) => { limits.push(ms); return stop.signal; } };
    d.ctx.fetch = (url: string, init: RequestInit) => (String(url).includes(silent)
      ? new Promise((_, no) => init.signal!.addEventListener("abort", () => no(new Error("timeout")))) : fetch(url, init));
    const checking = d.ctx.checkForUpdate(true);
    await settle();
    expect(d.el("updates-check").disabled, silent).toBe(true);
    stop.abort();
    await checking;
    expect([d.el("updates-check").disabled, d.el("updates-version").textContent]).toEqual([false, said]);
    expect(limits).toEqual([10_000, 10_000]);
  }
});

describe("automatic updates in Settings", () => {
  it("ships hidden, and stays hidden for anyone but the owner and on a Worker without it", async () => {
    expect(HTML).toMatch(/id="org-page-updates" hidden/);
    expect(HTML).toContain('<div id="general-lines"></div>');
    for (const status of [403, 404]) {
      const d = await open({ on: false, lastAsked: null }, (r) => (r.path === "/automatic-updates/status" ? { status, body: { ok: false } } : undefined));
      expect([d.el("general-lines").innerHTML, d.ctx.openOrgPage("general", "updates")]).toEqual(["", false]);
    }
  });

  it("never claims that updates work before somebody has asked, and says when they may have stopped", async () => {
    const fresh = await open({ on: true, lastAsked: null });
    expect([fresh.ctx.openOrgPage("general", "updates"), at(fresh, "-select").value, at(fresh, "-note").textContent]).toEqual([true, "on", "GitHub has not asked yet, so nothing updates by itself."]);
    expect(at(await open({ on: true, lastAsked: Date.now() - DAY }), "-note").textContent).toMatch(/^Last asked: .+\.$/);
    expect(at(await open({ on: true, lastAsked: Date.now() - 4 * DAY }), "-note").textContent).toContain("may have stopped");
    expect(at(await open({ on: false, lastAsked: Date.now() - 40 * DAY }), "-note").textContent).not.toContain("may have stopped");
    expect(at(await open({ on: true, lastAsked: null }, undefined, "it"), "-note").textContent).toContain("GitHub non ha ancora chiesto");
  });

  it("saves the choice, and goes back to what is stored when that fails", async () => {
    const d = await open({ on: false, lastAsked: null });
    d.ctx.document.activeElement = at(d, "-select");
    at(d, "-select").value = "on";
    await d.ctx.changeAutomaticUpdates();
    expect(at(d, "-select").focused).toBe(1);
    expect(d.sent.filter((r) => r.method === "POST" && r.path === "/automatic-updates/switch").map((r) => r.body)).toEqual([{ on: true }]);
    expect([at(d, "-select").value, at(d, "-select").disabled, d.toasts.at(-1)!.message]).toEqual(["on", false, "Automatic updates are on"]);
    const broken = await open({ on: false, lastAsked: null }, (r) => (r.method === "POST" ? { status: 500, body: { ok: false, error: "No." } } : undefined));
    at(broken, "-select").value = "on";
    await broken.ctx.changeAutomaticUpdates();
    expect([at(broken, "-select").value, at(broken, "-select").disabled, broken.toasts.at(-1)!.message]).toEqual(["off", false, "No."]);
  });

  it("asks again when the answer to a change got lost, and shows no value when that fails too", async () => {
    let reachable = true;
    const state = { on: false, lastAsked: null };
    const d = await open(state, (r) => {
      if (r.method === "POST") { state.on = r.body.on; return { status: 502, body: null }; }
      return r.path === "/automatic-updates/status" && !reachable ? { status: 502, body: null } : undefined;
    });
    at(d, "-select").value = "on";
    await d.ctx.changeAutomaticUpdates();
    expect([at(d, "-select").value, at(d, "-select").disabled]).toEqual(["on", false]);
    reachable = false;
    at(d, "-select").value = "off";
    await d.ctx.changeAutomaticUpdates();
    expect(at(d, "-select").disabled).toBe(true);
  });

  it("drops an older answer that arrives after a change", async () => {
    let late: (() => void) | undefined;
    let hold = false;
    const d = await open({ on: false, lastAsked: null }, (r) => {
      if (!hold || r.path !== "/automatic-updates/status") return undefined;
      return new Promise((done) => { late = () => done({ body: { ok: true, on: false, lastAsked: null } }); });
    });
    hold = true;
    const loading = d.ctx.loadAutomaticUpdates();
    await settle();
    at(d, "-select").value = "on";
    await d.ctx.changeAutomaticUpdates();
    late!();
    await loading;
    expect(at(d, "-select").value).toBe("on");
  });

  it("gives out the file with this address in it, and none from an address GitHub could not use", async () => {
    const d = await open({ on: false, lastAsked: null });
    const saved: string[][] = [];
    d.ctx.record = (...args: string[]) => saved.push(args);
    d.run("downloadTextFile = (doc, text, name, type) => record(text, name, type)");
    await d.ctx.downloadUpdateFile();
    expect(saved).toEqual([[d.run("updateFileFor")(ORIGIN, FILE), "update-brain-locker.yml", "text/yaml"]]);
    expect(saved[0][0]).toContain(`ADDRESS: "${ORIGIN}"`);
    d.run("WORKER_URL = 'http://localhost:8787'");
    await d.ctx.downloadUpdateFile();
    expect([saved.length, d.toasts.at(-1)!.message]).toEqual([1, "Open Brain Locker at its https address to download this file."]);
  });
});

it("its line stands first in General, with Sign out last, and the page holds all of it", () => {
  const places = ["general-list", "general-lines", "profile-name", "locale-toggle", "theme-toggle", "settings-help", "org-line-about", "settings-disconnect", "general-page", "org-page-updates", "update-now", "automatic-updates-file", "org-page-about", "about-credits"].map((id) => HTML.indexOf(`id="${id}"`));
  expect(places).toEqual([...places].sort((a, b) => a - b));
  expect(places[0]).toBeGreaterThan(0);
});

describe("the version", () => {
  const seen = (d: Awaited<ReturnType<typeof open>>) => [d.el("updates-version").textContent, d.el("updates-notes").hidden];

  it("says which one you have, whether a newer one is out, and links to what is new", async () => {
    const d = await open({ on: false, lastAsked: null });
    expect(seen(d)).toEqual(["You have version 0.3.0.4.2.3. Version 0.4.0.4.2.3 is out.", false]);
    expect(d.el("updates-notes").href).toBe("https://github.com/hodylabs/brainlocker/releases/tag/v0.4.0");
    d.run("SB_PRODUCT_VERSION = '0.4.0.4.2.3'");
    await d.ctx.checkForUpdate();
    expect(seen(d)).toEqual(["You have version 0.4.0.4.2.3, the newest one.", true]);
  });

  it("keeps the answer for 12 hours, asks again on Check now, and says when it could not", async () => {
    let up = true;
    const d = await open({ on: false, lastAsked: null }, (r) => (r.url.startsWith("https://raw.") && !up ? { status: 503, body: "" } : undefined));
    const asked = () => d.sent.filter((r) => r.url.startsWith("https://raw.")).length;
    const before = asked();
    await d.ctx.checkForUpdate();
    expect(asked()).toBe(before);
    up = false;
    await d.ctx.checkForUpdate(true);
    expect([asked(), ...seen(d), d.el("updates-check").disabled]).toEqual([before + 1, "You have version 0.3.0.4.2.3. It could not be checked whether a newer one is out.", true, false]);
  });
});

it("Check now asks this Brain Locker for its version again, and keeps the known one when it does not answer", async () => {
  let health: unknown = { ok: true, product_version: "0.3.0.4.2.3" };
  const d = await open({ on: false, lastAsked: null }, (r) => (r.path === "/health" ? (health ? { body: health } : { status: 503, body: "" }) : undefined));
  d.run("SB_PRODUCT_VERSION = '0.3.0.4.2.3'");
  health = { ok: true, product_version: "0.4.0.4.2.3" };
  const text = () => d.el("updates-version").textContent;
  await d.ctx.checkForUpdate(true);
  expect(text()).toBe("You have version 0.4.0.4.2.3, the newest one.");
  health = null;
  await d.ctx.checkForUpdate(true);
  await d.ctx.checkForUpdate();
  expect(text()).toBe("You have version 0.4.0.4.2.3, the newest one.");
});

describe("the update button", () => {
  const shown = (d: Awaited<ReturnType<typeof open>>) => [d.el("update-copy-form").hidden, d.el("update-ready").hidden];
  const withWindow = async (state: Parameters<typeof open>[0], handle?: Answer, locale?: "it") => {
    const d = await open(state, handle, locale);
    const opened: string[][] = [];
    d.ctx.open = (...args: string[]) => { opened.push(args); };
    return { d, opened };
  };

  it("reads the address as people paste it, and takes only github.com", async () => {
    const d = await open({ on: false, lastAsked: null });
    const of = d.run("updateCopyOf");
    for (const good of ["https://github.com/me/my.brain", " github.com/me/my.brain ", "https://www.github.com/me/my.brain.git", "https://github.com/me/my.brain/actions?x=1#y"]) expect(of(good), good).toBe("me/my.brain");
    for (const bad of ["", "me/brain", "https://github.com/me", "https://github.com/me/", "https://github.com/me/.git", "http://github.com/me/a", "https://github.com:8443/me/a", "https://x@github.com/me/a",
      "https://github.com.evil.example/me/a", "https://evil.example/github.com/me/a", "javascript:alert(1)//github.com/me/a", "https://gitlab.com/me/a", "https://github.com/me/a%22b"]) expect(of(bad), bad).toBeNull();
  });

  it("opens GitHub's page for a new file with name and text, copies the text, and does not call it set up yet", async () => {
    const { d, opened } = await withWindow({ on: false, lastAsked: null });
    const copied: string[] = [];
    d.ctx.navigator.clipboard.writeText = async (text: string) => void copied.push(text);
    expect(shown(d)).toEqual([false, true]);
    d.el("update-copy-address").value = "https://github.com/me/brain.git";
    const pressed = d.ctx.addUpdateButton();
    // Already open here: a browser allows it only during the click.
    expect(opened).toHaveLength(1);
    await pressed;
    const url = new URL(opened[0][0]);
    expect([url.origin + url.pathname, opened[0].slice(1)]).toEqual(["https://github.com/me/brain/new/main", ["_blank", "noopener,noreferrer"]]);
    expect([...url.searchParams.keys()]).toEqual(["filename", "value"]);
    expect(url.searchParams.get("value")).toBe(d.run("updateFileFor")(ORIGIN, FILE));
    expect(copied).toEqual([url.searchParams.get("value")]);
    expect(d.sent.filter((r) => r.path === "/automatic-updates/copy").map((r) => r.body)).toEqual([{ copy: "me/brain", added: false }]);
    expect([...shown(d), d.el("update-copy-note").textContent]).toEqual([false, true, expect.stringContaining("the text is on your clipboard")]);
    await d.ctx.updateButtonIsThere();
    expect([...shown(d), d.el("update-now").href, d.el("update-now").focused]).toEqual([true, false, "https://github.com/me/brain/actions/workflows/update-brain-locker.yml", 1]);
    expect(d.sent.some((r) => new URL(r.url).hostname === "github.com")).toBe(false);
  });

  it("gets the file again when it was missing, so that the next press works", async () => {
    let there = false;
    const { d, opened } = await withWindow({ on: false, lastAsked: null }, (r) => (r.path.startsWith("/help/files/") && !there ? { status: 503, body: "" } : undefined));
    there = true;
    d.el("update-copy-address").value = "github.com/me/brain";
    await d.ctx.addUpdateButton();
    expect([opened.length, d.toasts.at(-1)!.message]).toEqual([0, "The file could not be made. Try again in a moment."]);
    await settle();
    const pressed = d.ctx.addUpdateButton();
    expect(opened).toHaveLength(1);
    await pressed;
  });

  it("does not say the text is on the clipboard when the browser refused", async () => {
    const { d } = await withWindow({ on: false, lastAsked: null });
    d.ctx.navigator.clipboard.writeText = () => Promise.reject(new Error("no"));
    d.el("update-copy-address").value = "github.com/me/brain";
    await d.ctx.addUpdateButton();
    expect(d.el("update-copy-note").textContent).toContain("download the update file below");
  });

  it("opens and saves nothing for a wrong address, or ours", async () => {
    const { d, opened } = await withWindow({ on: false, lastAsked: null });
    for (const [typed, says] of [["nope", "like this: https://github.com/OWNER/REPO"], ["https://github.com/HodyLabs/brainlocker", "That is our repository"]]) {
      d.el("update-copy-address").value = typed;
      await d.ctx.addUpdateButton();
      await d.ctx.updateButtonIsThere();
      expect(d.el("update-copy-error").textContent).toContain(says);
    }
    expect([opened, d.sent.filter((r) => r.path === "/automatic-updates/copy"), d.el("update-copy-address").focused]).toEqual([[], [], 4]);
  });

  it("is set up when the owner said so or somebody asked, and only with an address", async () => {
    expect(shown(await open({ on: false, lastAsked: Date.now(), copy: null, added: false }))).toEqual([false, true]);
    const waiting = await open({ on: false, lastAsked: null, copy: "me/brain", added: false });
    expect([...shown(waiting), waiting.el("update-copy-address").value]).toEqual([false, true, "https://github.com/me/brain"]);
    expect(shown(await open({ on: false, lastAsked: null, copy: "me/brain", added: true }))).toEqual([true, false]);
    const asked = await open({ on: false, lastAsked: Date.now(), copy: "me/brain", added: false }, undefined, "it");
    expect([...shown(asked), asked.el("update-copy-name").textContent]).toEqual([true, false, "La tua copia: me/brain"]);
    asked.ctx.changeUpdateCopy();
    expect([...shown(asked), asked.el("update-copy-address").focused]).toEqual([false, true, 1]);
  });

  it("says so when the address could not be saved", async () => {
    const { d } = await withWindow({ on: false, lastAsked: null }, (r) => (r.method === "POST" ? { status: 500, body: { ok: false, error: "No." } } : undefined));
    d.el("update-copy-address").value = "github.com/me/brain";
    await d.ctx.updateButtonIsThere();
    expect([...shown(d), d.el("update-copy-error").textContent]).toEqual([false, true, "No."]);
  });

  it("is where the line on Home leads", async () => {
    const d = await open({ on: false, lastAsked: null, copy: "me/brain", added: true });
    await d.ctx.openUpdateSettings();
    expect([d.el("settings-section-general").hidden, d.el("org-page-updates").hidden, d.el("update-now").focused]).toEqual([false, false, 1]);
  });
});
