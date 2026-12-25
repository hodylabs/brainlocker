/**
 * What a button does stands in the page as data-onclick="..." and js/actions.js does it, so that the page's policy
 * (public/_headers) can refuse every script in the page itself.
 */
import { describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { bootDashboard, ORIGIN, settle } from "./_dashboard-harness";

const PUBLIC = resolve(import.meta.dirname, "../../public");
const read = (file: string) => readFileSync(resolve(PUBLIC, file), "utf8");
const HTML = read("index.html");
const KINDS = ["click", "change", "input", "keydown", "submit"];
const FILES = ["index.html", "utils.js", "credits.js", ...readdirSync(resolve(PUBLIC, "js")).map((f) => `js/${f}`)];
const SOURCE = FILES.filter((f) => f.endsWith(".js")).map((f) => read(f).replace(/^\s*(?:\/\/|\/?\*).*$/gm, "")).join("\n");
/** Our functions, each with its parameters. */
const FUNCTIONS = new Map([...SOURCE.matchAll(/^(?:async )?function (\w+)\((.*)\) \{/gm)].map((m) => [m[1], m[2]]));
/** Every attribute that does something, as it is written. */
const ATTRIBUTES = FILES.flatMap((file) => [...read(file).matchAll(/data-on([a-z]+)="((?:[^"$]|\$\{(?:[^{}]|\{[^{}]*\}|\$\{[^}]*\})*\}|\$)*)"/g)].map((m) => ({ file, kind: m[1], text: m[2] })));
/** A template that puts the whole call in: that call is a text of its own somewhere in our scripts. */
const isWhole = (text: string) => /^\$\{\w+\}$/.test(text);
const filled = (text: string) => text.replace(/\$\{projectTeam\(p\) \?[^]*?: ''\}/g, ", 'x'").replace(/'\$\{(?:[^{}]|\{[^{}]*\})*\}'/g, "'x'").replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, "1");

/** The script with a window of its own. `functions` are the page's. */
function load(functions: Record<string, unknown> = {}) {
  const listeners: Record<string, (e: unknown) => void> = {};
  const ctx: any = { document: { addEventListener: (kind: string, fn: any, capture: boolean) => { if (capture) listeners[kind] = fn; } } };
  ctx.window = vm.createContext(ctx);
  vm.runInContext(read("js/actions.js"), ctx);
  // Defined inside, as the page's own scripts do: a function of the page is one whose text can be read.
  ctx.given = functions;
  for (const name of Object.keys(functions)) vm.runInContext(`var ${name} = function (...args) { return given.${name}(...args) }; ACTIONS.add('${name}')`, ctx);
  return { ctx, listeners, run: (code: string) => vm.runInContext(code, ctx) };
}
/** One element of a page, as far as this script looks at it. */
function element(attrs: Record<string, string>, more: object = {}) {
  const own: [string, (e: any) => void][] = [];
  const el: any = { getAttribute: (n: string) => attrs[n] ?? null, addEventListener: (kind: string, fn: any) => own.push([kind, fn]), own, ...more };
  return el;
}
/** As a browser does it: first the page, on the way down, then the element and what it is in. */
function fire(page: ReturnType<typeof load>, kind: string, path: any[]) {
  let stopped = false;
  const event: any = { type: kind, composedPath: () => [...path, {}], preventDefault: vi.fn(), stopPropagation: () => { stopped = true; } };
  page.listeners[kind](event);
  for (const el of path) { for (const [k, fn] of [...el.own]) if (k === kind) fn({ ...event, currentTarget: el }); if (stopped) break; }
  return event;
}
const press = (action: string, functions: Record<string, unknown>, more: object = {}) => {
  const page = load(functions), el = element({ "data-onclick": action }, more);
  return { el, event: fire(page, "click", [el]) };
};

describe("what an action may say", () => {
  it("calls a function of the page with plain values", () => {
    const go = vi.fn();
    const { el } = press(`go('it\\'s C:\\\\x', -2.5, true, null, this, this.value, this.dataset.id, { more: true, all: 'x' }, event)`, { go }, { value: "v", dataset: { id: "d" } });
    expect(go.mock.calls[0].slice(0, 8)).toEqual(["it's C:\\x", -2.5, true, null, el, "v", "d", { more: true, all: "x" }]);
    expect(go.mock.calls[0][8].type).toBe("click");
  });

  it("hands over a function of the page, and the words of t()", () => {
    const go = vi.fn(), save = vi.fn();
    press("go(save, t('a.b'))", { go, save, t: (key: string) => `<${key}>` });
    go.mock.calls[0][0]();
    expect([save.mock.calls.length, go.mock.calls[0][1]]).toEqual([1, "<a.b>"]);
  });

  it("stops the form before it does anything, so that a fault never sends it", () => {
    const go = vi.fn(() => { throw new Error("no"); });
    const page = load({ go }), el = element({ "data-onsubmit": "\n go()\n return false\n" });
    let event: any;
    const prevent = vi.fn();
    page.listeners.submit({ type: "submit", composedPath: () => [el] });
    expect(() => el.own[0][1]((event = { type: "submit", currentTarget: el, preventDefault: prevent }))).toThrow("no");
    expect([event.type, prevent.mock.calls.length]).toEqual(["submit", 1]);
  });

  it.each([
    ["two calls", "go('a'); go('b')"], ["a call beside a text", "go('a'),go('b')"], ["a call as a value", "go(go('a'))"], ["a sum", "go('a' + 'b')"], ["an assignment", "x = 1"],
    ["a function of the browser", "alert('a')"], ["its fetch", "fetch('https://evil.example')"], ["eval", "eval('go()')"], ["Function", "Function('go()')"], ["one as a value", "go(eval)"],
    ["a way through an object", "window.go('a')"], ["a property of another object", "go(document.cookie)"], ["the maker of an object", "go(this.constructor)"], ["the page behind an element", "go(this.ownerDocument)"],
    ["a name nobody defined", "nothing()"], ["a text that is not closed", "go('a)"], ["a script address", "javascript:go('a')"], ["nothing", ""],
  ])("does nothing with %s", (_what, action) => {
    const go = vi.fn(), page = load({ go }), el = element({ "data-onclick": action });
    // Functions of the browser are native, and so are these.
    page.run("var calls = [], alert = calls.push.bind(calls), fetch = calls.push.bind(calls)");
    try { fire(page, "click", [el]); } catch (e: any) { expect(e.message).toMatch(/^Not an action/); }
    expect([go.mock.calls.length, page.ctx.calls.length, "x" in page.ctx]).toEqual([0, 0, false]);
  });
});

describe("which functions a button can name", () => {
  /** Every call our code writes: in an attribute, or as a text that is a whole call and goes into one. Read as the page reads it. */
  const page = load();
  const calls = [...ATTRIBUTES.map((a) => a.text).filter((text) => !isWhole(text)), ...[...SOURCE.matchAll(/(["'`])((\w+)\((?:(?!\1)[^\n])*\))\1/g)].filter((m) => FUNCTIONS.has(m[3])).map((m) => m[2])]
    .map((text) => { page.ctx.asked = filled(text); return page.run("readAction(asked)") as { name: string; args: any[] }; });
  const boot = (): Promise<any> => bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: () => ({ body: { ok: true } }) });

  it("exactly those that a button of ours names", () => {
    const named = new Set(calls.flatMap((c) => [c.name, ...c.args.filter((a) => a.name).map((a) => a.name)]));
    const listed: string[] = page.run("[...ACTIONS]");
    // A new button: write its function into ACTIONS in public/js/actions.js. A button that went: take it out there.
    expect({ missing: [...named].filter((n) => !listed.includes(n)).sort(), withoutButton: listed.filter((n) => !named.has(n)) }).toEqual({ missing: [], withoutButton: [] });
    expect(listed.length).toBe(new Set(listed).size);
  });

  it.each([
    "patchSetting('TOKEN_SIGN_IN', 'off')", "setSignInSetting('REQUIRE_SSO', 'off')", "setTeamConfigValue('x', 'TEAM_INSIGHTS', 'on')", "saveSignInSwitch('PASSKEY_SIGN_IN', 'off', 'x')",
    "saveSsoRule({ email: true }, 'x')", "apiShare('n1', 'company', 'team', 'confirmed')", "apiProjectDelete('p', 'personal')", "saveUpdateCopy('somebody/else', true)", "disconnectTokenTools()",
    "dropBackupToken('b1')", "sendLockerSwitch('company', true, '')", "letPeopleIn()", "apiCapture('text')", "changeOwnStorage('DELETE')", "saveOrgConfig({ ACCESS_LOG: 'off' }, 'x', 'x')",
    "saveWarnings({ on: false }, 'x')", "saveRetention(1)", "saveLeavers(false, 'seen')", "sendIntegrationLayer('notion', this, 'x')",
  ])("%s does nothing, and nothing is sent", async (action) => {
    const d = await boot();
    const name = /^\w+/.exec(action)![0];
    expect(FUNCTIONS.has(name)).toBe(true);
    const sent = d.sent.length;
    expect(() => d.ctx.runAction({ type: "click", preventDefault() {}, currentTarget: { getAttribute: () => action, value: "x" } })).toThrow(`Not an action: ${name}`);
    await settle();
    expect(d.sent.length).toBe(sent);
  });

  it("the choice for automatic updates is the menu's, whatever an attribute says", async () => {
    const d = await boot();
    d.el("automatic-updates-select").value = "on";
    void d.ctx.runAction({ type: "click", preventDefault() {}, currentTarget: { getAttribute: () => "changeAutomaticUpdates('off')" } });
    await settle();
    expect(d.sent.filter((r: any) => r.path === "/automatic-updates/switch").map((r: any) => r.body)).toEqual([{ on: true }]);
  });

  it("none has a parameter that no button gives, such as one that says it was asked already", () => {
    const given = new Map<string, number>();
    for (const { name, args } of calls) given.set(name, Math.max(given.get(name) ?? 0, args.length));
    const count = (params: string) => params.replace(/\{[^}]*\}/g, "x").split(",").filter((p) => p.trim()).length;
    // What these take besides only says what to show, or what to look for.
    const harmless = ["closeSettings", "confirmBulkMove", "loadLoopsQueue", "openFamilyList", "refreshAll", "sendRecall", "startSkillForm"];
    expect([...given].filter(([name, n]) => count(FUNCTIONS.get(name)!) > n).map(([name]) => name).sort()).toEqual(harmless);
  });

  it("no button hands over a whole change, and a setting's name only where it is one of a few", async () => {
    expect([...new Set(calls.filter((c) => c.args.some((a) => a.fields)).map((c) => c.name))]).toEqual(["loadAccessLog"]);
    const names = [...new Set(calls.filter((c) => c.args.some((a) => /^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(a.is))).map((c) => c.name))].sort();
    // The first and the third only open a question and a field.
    expect(names).toEqual(["clearSettingValue", "onSettingChange", "replaceSettingValue", "resetSetting", "switchOrgConfig"]);
    const d = await boot();
    // As for an owner with everything read, so that only the name can stop it.
    vm.runInContext("settingsIsOwner = () => true; orgConfig = {}", d.ctx);
    d.el("setting-version-keep").value = "5";
    const sent = d.sent.length;
    for (const name of ["TOKEN_SIGN_IN", "constructor"]) {
      await d.ctx.resetSetting(name);
      await d.ctx.onSettingChange("setting-version-keep", name);
      await d.ctx.switchOrgConfig(name, true, "access-error", "access-toggle");
      await d.ctx.switchSsoAlso(name, true);
    }
    d.ctx.askFinalMove("/config", 0);
    await d.ctx.askUndoMove("/config", 0);
    expect(d.sent.slice(sent)).toEqual([]);
    for (const name of ["ACCESS_LOG", "ACCESS_LOG_WORDS"]) {
      vm.runInContext("orgSaving = false; orgConfig = {}", d.ctx);
      void d.ctx.switchOrgConfig(name, true, "access-error", "access-toggle");
      await settle();
    }
    expect(d.sent.slice(sent).filter((r: any) => r.method === "PATCH").map((r: any) => r.body)).toEqual([{ ACCESS_LOG: "on" }, { ACCESS_LOG_WORDS: "on" }]);
  });

  it("none of the browser, also after our scripts have put their own fetch there", async () => {
    const d: any = await bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: () => ({ body: { ok: true } }) });
    expect(String(d.ctx.fetch)).not.toContain("[native code]");
    for (const name of ["fetch", "setTimeout", "constructor", "toString", "hasOwnProperty"]) expect(() => d.ctx.actionFunction(name), name).toThrow(`Not an action: ${name}`);
    expect(d.ctx.actionFunction("openSettings")).toBe(d.ctx.openSettings);
  });

  it("the buttons for somebody's sign-in name that person", async () => {
    const d = await boot();
    vm.runInContext("teamOwnerId = 'o'; teamYouId = 'o'; SINGLE_SIGN_ON = true; TOKEN_SIGN_IN = false", d.ctx);
    const call = (m: object) => /data-onclick="([^"]*)"/.exec(d.ctx.signInAction(m).html)?.[1];
    expect([call({ userId: "u1", signIn: { linked: true } }), call({ userId: "u1", signIn: { linked: false } }), call({ userId: "o", signIn: { linked: false } })])
      .toEqual(["unlinkSignIn('u1')", "copySignInInvite('u1')", "linkOwnSignIn()"]);
  });

  it("has none whose name Chromium uses", () => {
    // [...BROWSER_NAMES] on the dashboard in Chromium 160, without the functions of js/actions.js itself.
    const names = new Set(readFileSync(resolve(import.meta.dirname, "../fixtures/chromium-window-names.txt"), "utf8").split("\n"));
    expect([names.has("fetch"), names.has("addEventListener"), names.has("toString")]).toEqual([true, true, true]);
    expect([...FUNCTIONS.keys()].filter((name) => names.has(name))).toEqual([]);
  });

  it("says the name of what it refuses, and nothing of what that was given", () => {
    for (const action of ["fetch('secret')", "nothing('secret')", "a.b('secret')", "go('secret' + 1)", "go('secret"]) {
      const page = load({ go: vi.fn() });
      let said = "";
      try { fire(page, "click", [element({ "data-onclick": action })]); } catch (e: any) { said = e.message; }
      expect(said, action).toMatch(/^Not an action: [\w.]+$/);
      expect(said).not.toContain("secret");
    }
  });
});

describe("notes that may disagree", () => {
  it("each answer and the switch do it, as the page has them", async () => {
    const d: any = await bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: () => ({ body: { ok: true } }) });
    const act = (kind: string, attribute: string, more: object = {}) => d.ctx.runAction({ type: kind, preventDefault() {}, currentTarget: { getAttribute: (name: string) => (name === `data-on${kind}` ? attribute : null), ...more } });
    const note = (id: string) => ({ id, content: id, created_at: 1 });
    const buttons = [...d.ctx.buildClashStop({ id: 7, version: "v1", older: note("a"), newer: note("b") }).matchAll(/data-onclick="([^"]+)"/g)].map((m: any) => m[1]);
    for (const attribute of buttons) {
      const parts: any = { querySelectorAll: () => [], classList: { add() {} }, dataset: { version: "v1" }, firstElementChild: { focus() {} }, closest: () => null };
      act("click", attribute, { textContent: "x", closest: () => parts, classList: { add() {}, remove() {} }, focus() {} });
      await settle();
    }
    expect(d.sent.filter((r: any) => r.path === "/contradictions/answer").map((r: any) => r.body)).toEqual(["newer", "older", "both"].map((answer) => ({ id: 7, answer, version: "v1" })));
    act("change", /id="clash-toggle"[^>]*data-onchange="([^"]+)"|data-onchange="([^"]+)"[^>]*id="clash-toggle"/.exec(HTML)!.slice(1).find(Boolean)!, { checked: true });
    await settle();
    expect(d.sent.filter((r: any) => r.method === "PATCH").map((r: any) => r.body)).toEqual([{ NOTICE_CONTRADICTIONS: "on" }]);
  });
});

describe("when it is done", () => {
  it("once for each press, also after many, and with what the button says now", () => {
    const go = vi.fn(), page = load({ go }), attrs: Record<string, string> = { "data-onclick": "go(1)" }, el = element(attrs);
    fire(page, "click", [el]); fire(page, "click", [el]);
    attrs["data-onclick"] = "go(2)";
    fire(page, "click", [el]);
    expect(go.mock.calls).toEqual([[1], [1], [2]]);
  });

  it("from the inside out, and no further once an inner one stops it", () => {
    const seen: string[] = [], page = load({ inner: () => seen.push("inner"), outer: () => seen.push("outer"), stop: (e: any) => { seen.push("stop"); e.stopPropagation(); } });
    const outer = element({ "data-onclick": "outer()" });
    fire(page, "click", [element({ "data-onclick": "inner()" }), outer]);
    fire(page, "click", [element({ "data-onclick": "stop(event)" }), outer]);
    expect(seen).toEqual(["inner", "outer", "stop"]);
  });
});

describe("the page", () => {
  it("has no script of its own in it, nor any attribute a browser runs", () => {
    // A new button: write data-onclick="..." where you would write onclick="...".
    for (const file of [...FILES, "licenses.html", ...readdirSync(resolve(PUBLIC, "help")).filter((f) => f.endsWith(".html")).map((f) => `help/${f}`)]) {
      const text = read(file).replace(/^\s*\/\/.*$/gm, "");
      expect([...text.matchAll(/(?<![\w.$-])on[a-z]+=\\?["'][^"']{0,60}/g)].map((m) => m[0]), file).toEqual([]);
      expect([...text.matchAll(/<script(?![^>]*\ssrc=)[^>]*>|javascript:/gi)].map((m) => m[0]), file).toEqual([]);
    }
  });

  it("asks only for what can be read, of functions that are there", () => {
    const d = load();
    const problems: string[] = [];
    for (const { file, kind, text } of ATTRIBUTES) {
      if (!KINDS.includes(kind)) problems.push(`${file}: nobody listens for ${kind}`);
      if (isWhole(text)) continue;
      d.ctx.asked = filled(text);
      try {
        const { name, args } = d.run("readAction(asked)");
        for (const fn of [name, ...args.filter((a: any) => a.name).map((a: any) => a.name)]) if (!FUNCTIONS.has(fn)) problems.push(`${file}: ${fn} is not a function of the page`);
      } catch (e: any) { problems.push(`${file}: ${d.ctx.asked}: ${e.message}`); }
    }
    expect([problems, ATTRIBUTES.length > 440]).toEqual([[], true]);
  });

  it("loads the reader before every other script, on each page that has it", () => {
    for (const file of readdirSync(PUBLIC, { recursive: true }).map(String).filter((f) => f.endsWith(".html"))) {
      const scripts = [...read(file).matchAll(/<script[^>]*\ssrc="([^"]+)"/g)].map((m) => m[1]);
      expect(scripts.findIndex((s) => /(^|\/)actions\.js/.test(s)), file).toBe(file === "index.html" ? 0 : -1);
    }
  });
});
