/**
 * The line under the composer: who can see the next note. Same fake-DOM + vm
 * approach as team-panel.test.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { COMPANY, lockersCode, type StubTeam } from "./_lockers-stub";

const ROOT = resolve(import.meta.dirname, "../..");

/** In page-load order. */
const SRC = [
  "public/utils.js",
  "public/js/i18n.js",
  "public/js/state.js",
  "public/js/api.js",
  "public/js/coach.js",
  "public/js/teams.js",
  "public/js/home.js",
]
  .map((rel) => readFileSync(resolve(ROOT, rel), "utf8"))
  .join("\n");

function makeEl() {
  return {
    id: "",
    style: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {},
    value: "",
    textContent: "",
    innerHTML: "",
    hidden: false,
    setAttribute() {},
    getAttribute: () => null,
    hasAttribute: () => false,
    appendChild() {},
    remove() {},
    focus() {},
    closest: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    dataset: {},
  };
}

const IDS = ["home-layer-wrap", "home-layer", "home-layer-hint", "coach-home", "home-mode", "home-mode-label", "home-field"];

const DESIGN: StubTeam = { id: "ws-design", name: "Design", memberCount: 6 };

/** The page once both lists have answered. */
function setup(o: Parameters<typeof lockersCode>[1] = {}, teams: StubTeam[] = [COMPANY, DESIGN]) {
  const elements = new Map<string, any>();
  // A real store, not a no-op: the coach marks below are dismissed through it,
  // and the solo-brain case asserts that nothing was ever written to it.
  const store = new Map<string, string>();
  const writes: string[] = [];
  const reads: string[] = [];
  const localStorage = {
    getItem(k: string) {
      reads.push(k);
      return store.get(k) ?? null;
    },
    setItem(k: string, v: string) {
      writes.push(k);
      store.set(k, v);
    },
    removeItem: (k: string) => void store.delete(k),
  };
  for (const id of IDS) {
    const el = makeEl();
    el.id = id;
    elements.set(id, el);
  }
  const doc = {
    documentElement: { lang: "en" },
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    getElementById: (id?: string) => elements.get(id ?? "") ?? makeEl(),
    createElement: () => makeEl(),
    addEventListener() {},
    removeEventListener() {},
    body: { style: {}, appendChild() {} },
  };
  const ctx: any = {
    console,
    document: doc,
    localStorage,
    navigator: { language: "en-US" },
    fetch: async () => { throw new Error("offline"); },
    setTimeout,
    clearTimeout,
    module: undefined,
    exports: undefined,
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  vm.runInContext(`WORKER_URL = "http://localhost"; AUTH_TOKEN = "tok"; selectedComposerProject = () => ""; ${lockersCode(teams, o)}`, ctx);
  ctx.initI18n("en");
  return { ctx, els: elements, writes, reads };
}

const LINE = "home-layer-hint";

describe("the line under the composer", () => {
  it("says who can see the next note, for the default and for each choice", () => {
    const { ctx, els } = setup({ goesTo: "ws-company" });
    ctx.maybeRevealHomeLayer({ team: true });
    const line = els.get(LINE);
    expect(line.textContent).toBe("Who can see it: all 3 people.");
    expect(line.style.display).toBe("");
    // My Locker: nothing, for everybody. In a family it can be open to parents, and a line for some would tell them.
    ctx.onHomeLayerChange("personal");
    expect(line.textContent).toBe("");
    ctx.onHomeLayerChange("team:ws-design");
    expect(line.textContent).toBe("Who can see it: 6 people.");
  });

  it("says a note will wait where an approver looks first", () => {
    const { ctx, els } = setup({ goesTo: "ws-design" }, [COMPANY, { ...DESIGN, role: "member", mode: "approval" }]);
    ctx.maybeRevealHomeLayer({ team: true });
    expect(els.get(LINE).textContent).toBe("This one waits for approval in Design.");
  });

  it("hides the choice and the line while My Locker is the only one open", () => {
    for (const [team, off] of [[false, []], [true, ["teams", "company"]]] as const) {
      const { ctx, els } = setup({ off: [...off] });
      ctx.maybeRevealHomeLayer({ team });
      expect(els.get("home-layer-wrap").style.display).toBe("none");
      expect(els.get(LINE).style.display).toBe("none");
      expect(els.get(LINE).textContent).toBe("");
    }
  });

  it("when nothing could be read, says so and never guesses that all is open or closed", () => {
    const { ctx, els } = setup();
    vm.runInContext("lockers = null; lockersUnread = true", ctx);
    ctx.maybeRevealHomeLayer({ team: true });
    expect(els.get(LINE).style.display).toBe("");
    expect(els.get(LINE).innerHTML).toContain("could not be read just now");
    expect(els.get("home-layer-wrap").style.display).toBe("none");
  });

  it("speaks Italian", () => {
    const { ctx, els } = setup({ goesTo: "ws-company" });
    ctx.initI18n("it");
    ctx.maybeRevealHomeLayer({ team: true });
    expect(els.get(LINE).textContent).toBe("Chi può vederlo: tutti, 3 persone.");
  });
});

describe("the composer's tip", () => {
  it("says once what the lockers are, beside the choice it explains", () => {
    const { ctx, els } = setup();
    ctx.maybeRevealHomeLayer({ team: true });
    const mark = els.get("coach-home");
    expect(mark.hidden).toBe(false);
    expect(mark.innerHTML).toContain("Each memory is in one locker");
    // It names the control as the control is named.
    expect(mark.innerHTML).toContain(ctx.t("lockers.saveTo"));
    ctx.dismissCoachMark("shared", "coach-home");
    ctx.renderCaptureHint();
    expect(mark.hidden).toBe(true);
    expect(mark.innerHTML).toBe("");
  });

  it("stays through a change of locker", () => {
    const { ctx, els } = setup();
    ctx.maybeRevealHomeLayer({ team: true });
    ctx.onHomeLayerChange("team:ws-design");
    expect(els.get("coach-home").innerHTML).toContain("Each memory is in one locker");
  });

  it("is not drawn, and its record not even read, while there is nothing to choose", () => {
    const { ctx, els, writes, reads } = setup();
    ctx.maybeRevealHomeLayer({ team: false });
    expect(els.get("coach-home").hidden).toBe(true);
    expect(els.get("coach-home").innerHTML).toBe("");
    expect(writes).not.toContain("sb_coach_dismissed");
    expect(reads).not.toContain("sb_coach_dismissed");
  });

  it("speaks Italian", () => {
    const { ctx, els } = setup();
    ctx.initI18n("it");
    ctx.maybeRevealHomeLayer({ team: true });
    expect(els.get("coach-home").innerHTML).toContain(ctx.t("coach.sharedTitle"));
    expect(els.get("coach-home").innerHTML).toContain("Ho capito");
    expect(els.get("coach-home").innerHTML).toContain(ctx.t("lockers.saveTo"));
  });
});
