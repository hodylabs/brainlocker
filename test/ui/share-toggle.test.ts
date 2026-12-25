/**
 * Moving a memory to another locker, and back again.
 *
 * One question, which locker, and then a toast that says where it went and who
 * can see it now, with the Undo.
 *
 * Every `confirm` and `alert` in these sandboxes throws, so a lingering call
 * to either shows up as a failure rather than as a silent pass.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { installI18n } from "./_i18n-harness";
import { COMPANY, lockersCode } from "./_lockers-stub";

const ROOT = resolve(import.meta.dirname, "../..");

function makeEl() {
  return {
    id: "",
    value: "",
    href: "",
    download: "",
    textContent: "",
    innerHTML: "",
    disabled: false,
    hidden: false,
    style: {} as Record<string, string>,
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    setAttribute() {},
    appendChild() {},
    remove() {},
    click() {},
    querySelectorAll: () => [],
    // toast.js writes its markup as a string and then reaches back in for the
    // optional action button, so this parses what it just wrote. The same
    // object is handed back until the markup changes, or the onclick that
    // toast.js assigns would land on a throwaway.
    _action: null as any,
    _actionFor: null as string | null,
    querySelector(sel: string) {
      if (sel !== ".app-toast-action") return null;
      const m = /<button type="button" class="app-toast-action">([\s\S]*?)<\/button>/.exec(this.innerHTML);
      if (!m) return null;
      if (this._actionFor !== this.innerHTML) {
        this._action = { textContent: m[1], onclick: null };
        this._actionFor = this.innerHTML;
      }
      return this._action;
    },
  };
}

const DESIGN = { id: "ws-design", name: "Design <b>Team</b>", memberCount: 2 };

type Call = { url: string; init?: any };

function load(extra: string[] = [], fetchImpl?: (url: string, init?: any) => Promise<any>) {
  const els = new Map<string, any>();
  const calls: Call[] = [];
  const ctx: any = {
    console,
    calls,
    document: {
      getElementById: (id: string) => {
        if (!els.has(id)) {
          const el = makeEl();
          el.id = id;
          els.set(id, el);
        }
        return els.get(id);
      },
      createElement: () => makeEl(),
      addEventListener() {},
      querySelectorAll: () => [],
      querySelector: () => null,
      body: {
        style: {},
        appendChild(el: any) {
          if (el.id) els.set(el.id, el);
        },
      },
    },
    // Nothing here may reach the browser's own dialogs.
    confirm: () => {
      throw new Error("confirm() must not be used");
    },
    alert: () => {
      throw new Error("alert() must not be used");
    },
    setTimeout: () => 0,
    clearTimeout: () => {},
    refreshAll: () => {},
    loadMenuStats: async () => {},
    fetch: async (url: string, init?: any) => {
      calls.push({ url, init });
      if (fetchImpl) return fetchImpl(url, init);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  };
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.createContext(ctx);
  installI18n(ctx, "en");
  for (const f of ["public/utils.js", "public/js/state.js", "public/js/toast.js", "public/js/confirm-sheet.js", "public/js/api.js", "public/js/teams.js", ...extra]) {
    vm.runInContext(readFileSync(resolve(ROOT, f), "utf8"), ctx);
  }
  // `let` bindings in state.js — a sandbox property would not shadow them.
  vm.runInContext(`WORKER_URL = "https://example.test"; AUTH_TOKEN = "tok"; TEAM_MODE = true; ${lockersCode([COMPANY, DESIGN])}`, ctx);
  ctx.__els = els;
  ctx.__toast = () => els.get("app-toast");
  return ctx;
}

const shareBodies = (ctx: any) =>
  (ctx.calls as Call[]).filter((c) => c.url.endsWith("/share")).map((c) => JSON.parse(c.init.body));

/** The page's own reload after a move counts as done. */
function loadCounting(fetchImpl?: Parameters<typeof load>[1]) {
  const ctx = load([], fetchImpl);
  ctx.done = 0;
  ctx.refreshAll = () => void ctx.done++;
  return ctx;
}
const answer = (body: any) => async () => ({ ok: true, status: 200, json: async () => body });
const undo = (ctx: any) => ctx.__toast().querySelector(".app-toast-action");

describe("asking which locker", () => {
  it("offers every other open locker with who can see it, picks nothing, and sends nothing yet", async () => {
    const ctx = load();
    await ctx.openMove("m1", "personal");
    expect(ctx.__els.get("confirm-title").textContent).toBe("Move this memory");
    expect(ctx.__els.get("confirm-body").textContent).toBe("Everyone in the locker you pick will see it. You can undo this.");
    const options = ctx.lockerChoices(ctx.moveTargets("personal")).choices;
    expect(options.selected).toBe("");
    expect(options.options.map((o: any) => [o.value, o.label, o.note])).toEqual([
      ["ws-company", "Company Locker", "all 3 people"],
      ["ws-design", "Design <b>Team</b>", "2 people"],
    ]);
    expect(ctx.__els.get("confirm-accept-btn").disabled, "no locker is chosen for them").toBe(true);
    expect(shareBodies(ctx)).toEqual([]);
  });

  it("warns before a move they could not take back", async () => {
    const ctx = load();
    await ctx.openMove("m1", "ws-company", true);
    expect(ctx.__els.get("confirm-body").textContent).toBe(
      "It leaves Company Locker. Everyone in the locker you pick will see it, and the people who are only in Company Locker no longer will. You cannot move it back: your role does not let you add to the locker it leaves.",
    );
  });

  it("says a locker that reviews first will only take it out of My Locker, where it waits", async () => {
    const ctx = load();
    vm.runInContext(lockersCode([COMPANY, { ...DESIGN, role: "member", mode: "approval" }]), ctx);
    expect(ctx.moveTargets("personal")).toEqual(["ws-company", "ws-design"]);
    expect(ctx.moveTargets("ws-company")).toEqual(["personal"]);
    await ctx.openMove("m1", "personal");
    expect(ctx.__els.get("confirm-body").textContent).toContain("only after an approver says yes");
    expect(ctx.lockerChoices(["ws-design"]).choices.confirmLabel("ws-design")).toBe("Send to Design <b>Team</b> for approval");
  });

  it("never offers a closed locker, or one that takes nothing from them", async () => {
    const ctx = load();
    vm.runInContext(lockersCode([COMPANY, DESIGN], { off: ["teams"] }), ctx);
    expect(ctx.moveTargets("personal")).toEqual(["ws-company"]);
    vm.runInContext(lockersCode([COMPANY, { ...DESIGN, role: "member", mode: "restricted" }]), ctx);
    expect(ctx.moveTargets("personal")).toEqual(["ws-company"]);
    vm.runInContext(lockersCode([COMPANY], { off: ["company"] }), ctx);
    await ctx.openMove("m1", "personal");
    expect(ctx.__toast().innerHTML).toContain("There is no other open locker");
  });

  it("is offered only on a memory they may move", () => {
    const ctx = load();
    expect(ctx.canMoveEntry({ workspace: "personal" })).toBe(true);
    expect(ctx.canMoveEntry({ workspace: "company", workspace_id: "ws-company", can_edit: false }), "someone else's").toBe(false);
    expect(ctx.canMoveEntry({ workspace: "personal", waiting: { kind: "share" } }), "already waiting to join one").toBe(false);
  });
});

describe("moving a memory", () => {
  it("sends the locker they picked, by name, once", async () => {
    const ctx = loadCounting();
    await ctx.moveEntry("m1", "personal", "ws-design");
    expect(shareBodies(ctx)).toEqual([{ id: "m1", workspace: "company", team: "ws-design" }]);
    expect(ctx.done).toBe(1);
  });

  it("says where it went and who can see it now, and offers the undo that puts it back", async () => {
    const ctx = load();
    await ctx.moveEntry("m1", "personal", "ws-company");
    expect(ctx.__toast().innerHTML).toContain("Moved to Company Locker. Who can see it now: all 3 people.");
    expect(undo(ctx).textContent).toBe("Undo");

    await undo(ctx).onclick();
    expect(shareBodies(ctx)).toEqual([
      { id: "m1", workspace: "company", team: "ws-company" },
      { id: "m1", workspace: "personal" },
    ]);
  });

  it("escapes a locker's name", async () => {
    const ctx = load();
    await ctx.moveEntry("m1", "personal", "ws-design");
    expect(ctx.__toast().innerHTML).toContain("Moved to Design &lt;b&gt;Team&lt;/b&gt;. Who can see it now: 2 people.");
  });

  it("moves back to My Locker, with its own wording", async () => {
    const ctx = load();
    await ctx.moveEntry("m1", "ws-company", "personal");
    expect(shareBodies(ctx)).toEqual([{ id: "m1", workspace: "personal" }]);
    expect(ctx.__toast().innerHTML).toContain("Moved to My Locker.");
    // Undo from here restores the locker it left, not My Locker again.
    await undo(ctx).onclick();
    expect(shareBodies(ctx)[1]).toEqual({ id: "m1", workspace: "company", team: "ws-company" });
  });

  it("offers no undo where the locker it left would refuse it back", async () => {
    const ctx = load();
    await ctx.moveEntry("m1", "ws-company", "personal", true);
    expect(ctx.__toast().innerHTML).toContain("Moved to My Locker");
    expect(ctx.__toast().innerHTML).not.toContain("app-toast-action");
  });

  it("reports a refusal in the toast rather than a browser alert", async () => {
    const ctx = loadCounting(answer({ ok: false, error: "nope" }));
    await ctx.moveEntry("m1", "ws-company", "personal");
    expect(ctx.__toast().innerHTML).toContain("nope");
    expect(ctx.__toast().innerHTML).not.toContain("app-toast-action"); // nothing to undo
    expect(ctx.done).toBe(0);
  });

  it("shows the server's words when the locker closed in the meantime", async () => {
    const closed = { ok: false, code: "locker_closed", error: "Company Locker is closed. Ask an admin to open it." };
    const ctx = loadCounting(async (url: string) => ({ ok: !url.endsWith("/share"), status: 409, json: async () => (url.endsWith("/share") ? closed : { ok: true, teams: [COMPANY, DESIGN] }) }));
    await ctx.moveEntry("m1", "personal", "ws-company");
    expect(ctx.__toast().innerHTML).toContain(closed.error);
    expect(ctx.done).toBe(0);
  });

  it("undoing a move to My Locker names the locker the server says it left", async () => {
    const ctx = load([], answer({ ok: true, status: "unshared", fromWorkspaceId: "ws-design" }));
    await ctx.moveEntry("m1", "ws-company", "personal");
    await undo(ctx).onclick();
    expect(shareBodies(ctx)).toEqual([
      { id: "m1", workspace: "personal" },
      { id: "m1", workspace: "company", team: "ws-design" },
    ]);
  });

  it("undoing a move out of My Locker goes back there and names no team", async () => {
    const ctx = load([], answer({ ok: true, status: "shared", fromWorkspaceId: "ws-personal" }));
    await ctx.moveEntry("m1", "personal", "ws-company");
    await undo(ctx).onclick();
    expect(shareBodies(ctx)[1]).toEqual({ id: "m1", workspace: "personal" });
  });

  it("says so when the undo itself is refused, instead of failing quietly", async () => {
    // The move succeeds and the undo does not. Undo is the one control whose
    // whole purpose is reversing a mistake; silence here leaves the memory
    // where it is and the user believing they put it back.
    let n = 0;
    const ctx = loadCounting(async () => ({ ok: true, status: 200, json: async () => (++n === 1 ? { ok: true } : { ok: false, error: "not yours to move" }) }));
    await ctx.moveEntry("m1", "personal", "ws-company");
    expect(ctx.done).toBe(1);

    await undo(ctx).onclick();
    expect(ctx.__toast().innerHTML).toContain("not yours to move");
    // No second reload: nothing moved back. And the failure notice offers no
    // Undo of its own.
    expect(ctx.done).toBe(1);
    expect(ctx.__toast().innerHTML).not.toContain("app-toast-action");
  });

  it("says so when the undo cannot reach the Worker at all", async () => {
    let n = 0;
    const ctx = loadCounting(async () => {
      if (++n === 1) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      throw new Error("Failed to fetch");
    });
    await ctx.moveEntry("m1", "ws-company", "personal");
    await undo(ctx).onclick();
    expect(ctx.__toast().innerHTML).toContain("Failed to fetch");
    expect(ctx.done).toBe(1);
  });

  it("reports the completed undo, and reads the list again", async () => {
    const ctx = loadCounting();
    await ctx.moveEntry("m1", "personal", "ws-company");
    await undo(ctx).onclick();
    expect(ctx.done).toBe(2);
    expect(ctx.__toast().innerHTML).toContain("Undone");
  });

  it("speaks Italian, which a browser dialog could not have done", async () => {
    const ctx = load();
    ctx.initI18n("it");
    await ctx.moveEntry("m1", "personal", "ws-company");
    expect(ctx.__toast().innerHTML).toContain("Spostato in: Locker aziendale. Ora chi può vederlo: tutti, 3 persone.");
    expect(undo(ctx).textContent).toBe("Annulla");
  });
});

describe("settings failures", () => {
  it("reports a rejected display name in the toast", async () => {
    const ctx = load(["public/js/settings.js"], async () => ({
      ok: false,
      status: 400,
      json: async () => ({ ok: false, error: "That name is taken" }),
    }));
    ctx.document.getElementById("profile-name").value = "Ada";
    await ctx.saveProfileName();
    expect(ctx.__toast().innerHTML).toContain("That name is taken");
  });

  it("reports a failed export in the toast", async () => {
    const ctx = load(["public/js/settings.js"], async () => {
      throw new Error("offline");
    });
    await ctx.exportMemories("json");
    expect(ctx.__toast().innerHTML).toContain("Export failed: offline");
  });
});
