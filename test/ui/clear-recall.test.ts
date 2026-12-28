/**
 * Ending a conversation without ending the screen.
 *
 * `clearRecall` wiped the container's innerHTML, which was safe for as long as
 * the container held nothing but bubbles. Home, the brief and the board moved
 * in with them, and the wipe took all three, permanently, because the desktop
 * app runs this page in a window with no address bar and no reload.
 *
 * The welcome hero (once a fourth piece of furniture here) was dead markup -
 * display:none forever, nothing ever cleared it - and was removed along with
 * its unused strings; RECALL_FURNITURE dropped it too.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

/** What index.html itself puts in the container, by its indentation. A part the clean-up drops makes the next script that draws it throw. */
const PAGE = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const FURNITURE = [...PAGE.slice(PAGE.indexOf('id="recall-messages"'), PAGE.indexOf("Answers append after this point")).matchAll(/^ {14}<\w+\b[^>]*?\bid="([^"]+)"/gm)].map((m) => m[1]);

/** A container holding everything the page puts there, and one exchange after it. */
function load() {
  const children = [
    ...FURNITURE.map((id) => ({ id, style: {} })),
    { id: "", style: {} }, // the question bubble
    { id: "", style: {} }, // the answer
  ];
  const els = new Map<string, any>([
    ["recall-messages", {
      get children() { return children; },
      remove: () => {},
    }],
    ["recall-clear-btn", { style: { display: "flex" } }],
  ]);
  for (const c of children as any[]) {
    c.remove = () => {
      const i = children.indexOf(c);
      if (i >= 0) children.splice(i, 1);
    };
  }
  const ctx: any = {
    console,
    children,
    returnedHome: false,
    document: {
      getElementById: (id: string) => els.get(id) ?? null,
      createElement: () => ({ className: "", innerHTML: "", querySelector: () => ({}), appendChild() {} }),
      addEventListener() {},
    },
  };
  ctx.returnHome = () => { ctx.returnedHome = true; };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(readFileSync(resolve(ROOT, "public/js/ui-chat.js"), "utf8"), ctx);
  return ctx;
}

describe("clearing the conversation", () => {
  it("removes the exchange", () => {
    const ctx = load();
    ctx.clearRecall();
    expect(ctx.children.filter((c: any) => !c.id)).toHaveLength(0);
  });

  it("keeps every part of the page, also what the license shows", () => {
    const ctx = load();
    ctx.clearRecall();
    expect(FURNITURE).toEqual(expect.arrayContaining(["home", "who-uses", "license-line", "board-tiles", "board", "brief"]));
    expect(ctx.children.map((c: any) => c.id)).toEqual(FURNITURE);
  });

  it("returns to home rather than to an empty column", () => {
    const ctx = load();
    ctx.clearRecall();
    expect(ctx.returnedHome).toBe(true);
  });

  it("hides its own button, having nothing left to clear", () => {
    const ctx = load();
    ctx.clearRecall();
    expect(ctx.document.getElementById("recall-clear-btn").style.display).toBe("none");
  });
});
