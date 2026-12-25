/** Two warnings at once: the second waits until the first can have been read, and each keeps its own button. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const js = (name: string) => readFileSync(resolve(import.meta.dirname, "../../public", name), "utf8");

function load() {
  const classes = new Set<string>();
  const button: any = { onclick: null };
  const el: any = {
    innerHTML: "", setAttribute() {}, querySelector: () => (el.innerHTML.includes("<button") ? button : null),
    classList: { add: (c: string) => void classes.add(c), remove: (c: string) => void classes.delete(c) },
  };
  let made = false;
  const heard: Record<string, () => void> = {};
  const ctx: any = { setTimeout, clearTimeout, Date, window: { innerWidth: 1280 }, document: { addEventListener: (type: string, fn: () => void) => void (heard[type] = fn), getElementById: () => (made ? el : null), createElement: () => el, querySelector: () => null, body: { appendChild: () => { made = true; } } } };
  vm.createContext(ctx);
  vm.runInContext(js("utils.js"), ctx);
  vm.runInContext(js("js/toast.js"), ctx);
  const said = () => (classes.has("visible") ? /app-toast-msg">([^<]*)</.exec(el.innerHTML)![1] : "");
  return { show: ctx.showToast, forget: ctx.forgetToast, said, tap: () => heard.pointerdown(), press: () => button.onclick() };
}

describe("toasts that come together", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("shows the second after the first, then neither", () => {
    const d = load();
    d.show("One"); d.show("Two");
    expect(d.said()).toBe("One");
    vi.advanceTimersByTime(2999);
    expect(d.said()).toBe("One");
    vi.advanceTimersByTime(1);
    expect(d.said()).toBe("Two");
    vi.advanceTimersByTime(6000);
    expect(d.said()).toBe("");
  });

  it("one that waited is not shown to the next person", () => {
    const d = load();
    d.show("One"); d.show("Two");
    d.forget();
    vi.advanceTimersByTime(3000);
    expect(d.said()).toBe("");
    d.show("Hello");
    expect(d.said()).toBe("Hello");
  });

  it("replaces at once a toast that was up long enough, and the same words", () => {
    const d = load();
    d.show("One"); d.show("One");
    vi.advanceTimersByTime(3500);
    d.show("Two");
    expect(d.said()).toBe("Two");
  });

  it("answers a tap at once, and loses none that waited", () => {
    const d = load();
    d.show("One"); d.show("Two");
    d.tap();
    d.show("Answer");
    expect(d.said()).toBe("Answer");
    vi.advanceTimersByTime(3000);
    expect(d.said()).toBe("Two");
  });

  it("one that waited and is then said again comes once, with its newest button", () => {
    const d = load();
    const [old, newest] = [vi.fn(), vi.fn()];
    d.show("One"); d.show("Two", { action: "Undo", onAction: old }); d.show("Three");
    d.tap();
    d.show("Two", { action: "Undo", onAction: newest });
    expect(d.said()).toBe("Two");
    vi.advanceTimersByTime(3000);
    expect(d.said()).toBe("Three");
    vi.advanceTimersByTime(6000);
    expect(d.said()).toBe("");
    d.show("Two", { action: "Undo", onAction: newest });
    d.press();
    expect([old.mock.calls.length, newest.mock.calls.length]).toEqual([0, 1]);
  });

  it("runs the button of the one on screen, then shows the one that waited", () => {
    const d = load();
    const undo = vi.fn(), other = vi.fn();
    d.show("Deleted", { action: "Undo", onAction: undo });
    d.show("Two", { action: "Look", onAction: other });
    d.press();
    expect([undo.mock.calls.length, other.mock.calls.length, d.said()]).toEqual([1, 0, "Two"]);
    d.press();
    expect([other.mock.calls.length, d.said()]).toEqual([1, ""]);
  });
});
