/**
 * Trash and the pattern queue open over Settings, and Settings yields Escape
 * and Tab to them (SETTINGS_ABOVE). So each handles its own: Escape closes it,
 * Tab stays inside it, and focus goes back to what opened it.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";

const ROOT = resolve(import.meta.dirname, "../..");

function load() {
  const els = new Map<string, any>();
  const keydown: ((e: any) => void)[] = [];
  const ctx: any = { console, setTimeout, refreshAll: () => {}, fetch: () => new Promise(() => {}) };
  const makeEl = (id: string) => {
    const classes = new Set<string>();
    const el: any = {
      id,
      disabled: false,
      innerHTML: "",
      textContent: "",
      style: {},
      classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c), contains: (c: string) => classes.has(c) },
      focus: () => void (ctx.document.activeElement = el),
      getClientRects: () => (el.__visible === false ? [] : [{}]),
      querySelectorAll: () => el.__focusables ?? [],
      addEventListener() {},
    };
    return el;
  };
  ctx.document = {
    activeElement: null,
    getElementById: (id: string) => {
      if (!els.has(id)) els.set(id, makeEl(id));
      return els.get(id);
    },
    addEventListener: (type: string, fn: (e: any) => void) => void (type === "keydown" && keydown.push(fn)),
    querySelectorAll: () => [],
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, "en");
  for (const f of ["public/utils.js", "public/js/trash.js", "public/js/patterns.js"]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  // The lists themselves are not under test here.
  ctx.loadTrashPage = () => {};
  ctx.loadPatternQueue = () => {};
  const key = (k: string, extra: any = {}) => {
    const e = { key: k, shiftKey: false, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
    for (const fn of keydown) fn(e);
    return e;
  };
  return { ctx, key, el: (id: string) => ctx.document.getElementById(id) };
}

const SHEETS = [
  { id: "trash-sheet", open: "openTrashSheet" },
  { id: "patterns-sheet", open: "openPatternsSheet" },
];

describe("sheets opened over Settings handle their own keys", () => {
  for (const { id, open } of SHEETS) {
    it(`${id}: Escape closes it and focus returns to what opened it`, () => {
      const { ctx, key, el } = load();
      const opener = el("opener");
      opener.focus();
      ctx[open]();
      el("inside").focus();
      expect(key("Escape").defaultPrevented).toBe(true);
      expect(el(id).classList.contains("open")).toBe(false);
      expect(ctx.document.activeElement).toBe(opener);
    });

    it(`${id}: Tab stays inside it, skipping what is not on screen`, () => {
      const { ctx, key, el } = load();
      ctx[open]();
      const [a, b, c] = [el("a"), el("b"), el("c")];
      b.__visible = false;
      el(id).__focusables = [a, b, c];
      c.focus();
      key("Tab");
      expect(ctx.document.activeElement).toBe(a);
      key("Tab", { shiftKey: true });
      expect(ctx.document.activeElement).toBe(c);
    });

    it(`${id}: leaves Escape to a confirm open over it, and does nothing while closed`, () => {
      const { ctx, key, el } = load();
      expect(key("Escape").defaultPrevented).toBe(false);
      ctx[open]();
      el("confirm-dialog").classList.add("open");
      key("Escape");
      expect(el(id).classList.contains("open")).toBe(true);
    });
  }
});

describe("sheets opened from a page", () => {
  const PAGE_SHEETS = { "append-sheet": "leaveAppend", "edit-sheet": "leaveEdit", "view-sheet": "closeView", "due-sheet": "closeDueSheet", "stale-sheet": "closeStaleSheet", "loops-sheet": "closeLoopsSheet", "ledger-sheet": "closeLedgerSheet" };
  const page = () => {
    const d = load();
    for (const [id, close] of Object.entries(PAGE_SHEETS)) d.ctx[close] = () => d.el(id).classList.remove("open");
    vm.runInContext(readFileSync(resolve(ROOT, "public/js/nav.js"), "utf8"), d.ctx);
    return d;
  };
  for (const id of Object.keys(PAGE_SHEETS)) {
    it(`${id}: Escape closes it`, () => {
      const { key, el } = page();
      el(id).classList.add("open");
      expect(key("Escape").defaultPrevented).toBe(true);
      expect(el(id).classList.contains("open")).toBe(false);
    });
  }

  it("Escape closes a memory first, and the sheet under it with the next press", () => {
    for (const under of ["trash-sheet", "due-sheet"]) {
      const { key, el } = page();
      for (const id of [under, "view-sheet"]) el(id).classList.add("open");
      key("Escape");
      expect([el("view-sheet").classList.contains("open"), el(under).classList.contains("open")]).toEqual([false, true]);
      key("Escape");
      expect(el(under).classList.contains("open")).toBe(false);
    }
  });

  it("a memory in a list opens with Enter and Space, but not from a control inside it", () => {
    const { ctx } = page();
    let opened = 0;
    const card = { click: () => void opened++ };
    const press = (key: string, target: unknown = card) => ctx.pressOnKey({ key, target, currentTarget: card, preventDefault() {} });
    press("Enter"); press(" "); press("a"); press("Enter", {});
    expect(opened).toBe(2);
    for (const f of ["recent", "recall"]) {
      expect(readFileSync(resolve(ROOT, `public/js/${f}.js`), "utf8")).toContain('<div class="card-content" role="button" tabindex="0" data-onkeydown="pressOnKey(event)"');
    }
  });
});
