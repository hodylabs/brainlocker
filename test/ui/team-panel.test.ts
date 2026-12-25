/**
 * Team panel: admin detection via GET /team/members, roster rendering, and the
 * one-time token reveal. Same fake-DOM + vm approach as dashboard-modules.test.ts.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, it, expect } from "vitest";
import { lockersBody } from "./_lockers-stub";

const ROOT = resolve(import.meta.dirname, "../..");

/** utils.js, i18n.js, state.js, toast.js, confirm-sheet.js and team.js, in page-load order. */
const SRC = [
  "public/utils.js",
  "public/js/i18n.js",
  "public/js/state.js",
  // Real toast rather than a stub: the team panel reports success and failure
  // through it, and a stub would let a broken call through silently.
  "public/js/toast.js",
  // The shared destructive-action sheet. team.js's suspend/remove/rotate
  // flows are built against this documented API rather than confirm().
  "public/js/confirm-sheet.js",
  "public/js/teams.js",
  "public/js/team.js", "public/js/people.js", "public/js/team-admin.js",
]
  .map((rel) => readFileSync(resolve(ROOT, rel), "utf8"))
  .join("\n");

function makeEl() {
  const el: any = {
    id: "",
    style: {} as Record<string, string>,
    // Tracks add/remove calls so a test can tell whether the sheet was ever
    // opened, rather than only inspecting its final state — and the live set
    // too, because the sheet reads `contains('open')` to decide whether it is
    // taking focus from the page or from a question it is replacing.
    classList: {
      calls: [] as Array<[string, string]>,
      names: new Set<string>(),
      add(c: string) {
        el.classList.calls.push(["add", c]);
        el.classList.names.add(c);
      },
      remove(c: string) {
        el.classList.calls.push(["remove", c]);
        el.classList.names.delete(c);
      },
      toggle(c: string, on?: boolean) {
        if (on ?? !el.classList.names.has(c)) el.classList.add(c);
        else el.classList.remove(c);
      },
      contains: (c: string) => el.classList.names.has(c),
    },
    addEventListener() {},
    value: "",
    textContent: "",
    innerHTML: "",
    disabled: false,
    checked: false,
    setAttribute() {},
    getAttribute: () => null,
    hasAttribute: () => false,
    appendChild() {},
    remove() {},
    focus() {},
    closest: () => null,
    // toast.js looks inside the node it just built for an optional action
    // button; a fake element without these throws before the toast is shown.
    querySelector: () => null,
    querySelectorAll: () => [],
    dataset: {},
  };
  return el;
}

const HTML = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
/** Every element of the page, as it ships: a screen that reaches for one it does not have gets null, as in the browser. */
const PAGE_ELEMENTS = [...HTML.matchAll(/<[a-z][a-z0-9]*\b[^>]*?\bid="([^"]+)"[^>]*>/gi)].map(([tag, id]) => ({ id, away: /style="[^"]*display:\s*none/.test(tag) }));

function setup(fetchImpl: (url: string, init?: any) => Promise<any>) {
  const elements = new Map<string, any>();
  for (const { id, away } of PAGE_ELEMENTS) {
    const el = makeEl();
    el.id = id;
    if (away) el.style.display = "none";
    elements.set(id, el);
  }
  // makeEl()'s querySelector always returns null, fine for every other
  // element here, but focusTeamTokenHeading() reads wrap.querySelector('h2')
  // to find the heading it moves focus to: give that one element a fake
  // heading with a spy-able focus() so the rotation-focus test can observe it.
  const tokenHeading = makeEl();
  const tokenHeadingFocusCalls: number[] = [];
  tokenHeading.focus = () => { tokenHeadingFocusCalls.push(Date.now()); };
  elements.get("team-token-reveal").querySelector = (sel: string) => (sel === "h2" ? tokenHeading : null);
  // Elements toast.js creates on demand (id "app-toast") are NOT pre-registered,
  // so getElementById must return null for them the first time — a fallback
  // dummy element here would silently swallow the toast's real DOM write and
  // this test group exists specifically to observe that write.
  const appended: any[] = [];
  const copied: string[] = [];
  const doc = {
    documentElement: { lang: "en" },
    querySelector: () => makeEl(),
    querySelectorAll: () => [],
    getElementById: (id?: string) => elements.get(id ?? "") ?? null,
    createElement: () => makeEl(),
    addEventListener() {},
    removeEventListener() {},
    body: { style: {}, appendChild: (el: any) => { appended.push(el); } },
  };
  const ctx: any = {
    console,
    document: doc,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: {
      language: "en-US",
      clipboard: {
        writeText: (s: string) => {
          copied.push(s);
        },
      },
    },
    fetch: fetchImpl,
    // team.js's suspend/remove/rotate flows must never reach for the
    // browser's native dialog — the sheet from confirm-sheet.js replaces it.
    confirm: () => {
      throw new Error("confirm() must not be used");
    },
    alert: () => {},
    setTimeout,
    clearTimeout,
    module: undefined,
    exports: undefined,
  };
  ctx.window = ctx;
  ctx.location = { href: "" };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  // The page connects before anything team-related can run. These are top-level
  // `let` bindings in state.js, so they must be assigned in-context rather than
  // set as sandbox properties.
  vm.runInContext(`WORKER_URL = "http://localhost"; AUTH_TOKEN = "tok"; var TEAM_MODE = true`, ctx);
  ctx.initI18n("en");
  return { ctx, els: elements, appended, copied, tokenHeadingFocusCalls };
}

const ADMIN_OK = {
  ok: true,
  you: "u1",
  members: [
    { userId: "u1", name: "Ada", email: "ada@example.com", role: "admin", suspended: false, privateEntries: 12 },
    { userId: "u2", name: "Bob", email: "bob@example.com", role: "member", suspended: false, privateEntries: 1 },
  ],
};

function jsonFetch(routes: Array<{ match: (url: string, init?: any) => boolean; reply: (url: string, init?: any) => any }>) {
  return async (url: string, init?: any) => {
    for (const r of routes) {
      if (r.match(url, init)) return r.reply(url, init);
    }
    // As an older Worker answers it, without `can`.
    if (url.endsWith("/team/me")) return { ok: true, status: 200, json: async () => ({ ok: true, profile: {} }) };
    throw new Error(`unexpected fetch ${url}`);
  };
}

/**
 * Let every pending microtask settle.
 *
 * renderTeam() starts its config loaders without awaiting them. A test that
 * acts before they land is racing them, and an assertion made inside that
 * window can pass on a value a loader was about to write anyway — which is how
 * a reload assertion ends up true whether or not the reload happened.
 */
const drain = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("team panel", () => {
  it("exposes every inline handler the markup calls", () => {
    const html = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
    for (const fn of ["submitNewMember", "copyTeamToken", "closeTeamTokenReveal"]) {
      expect(html).toContain(fn);
    }
    // rotateTeamToken / setTeamSuspended are referenced only from rows the
    // module renders, so they are checked as globals on the sandbox instead.
    const { ctx } = setup(async () => ({ ok: true, status: 200, json: async () => ADMIN_OK }));
    for (const fn of ["loadTeam", "rotateTeamToken", "setTeamSuspended"]) {
      expect(typeof ctx[fn], `${fn} should be a function`).toBe("function");
    }
  });

  it("shows the nav and renders the roster for an admin, with no self-actions", async () => {
    const { ctx, els } = setup(
      jsonFetch([{ match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) }]),
    );
    await ctx.loadTeam();
    expect(els.get("sb-tab-team").style.display).toBe("");
    expect(els.get("tab-team").style.display).toBe("");
    expect(els.get("team-admins-only").style.display).toBe("none");
    // The list says who, and only what is out of the ordinary: being a member is not.
    const html = els.get("team-list").innerHTML as string;
    expect(html).toContain("openPerson('u2')");
    expect(html).toContain("Admin");
    expect(html).not.toMatch(/>[^<]*Member[^<]*</);
    expect(html).not.toContain("@example.com");
    // The rest is on each person's page, and nobody can lock themselves out from their own.
    const page = (id: string) => { ctx.openPerson(id); return els.get("people-one-body").innerHTML as string; };
    expect(page("u1")).toMatch(/ada@example\.com.*12 memories in My Locker/s);
    expect(page("u1")).not.toMatch(/rotateTeamToken|setTeamSuspended|removeTeamMember/);
    expect(page("u2")).toMatch(/Member.*bob@example\.com.*1 memory in My Locker.*rotateTeamToken\('u2'\).*setTeamSuspended\('u2', true\).*removeTeamMember\('u2'\)/s);
  });

  describe("last used", () => {
    /** Opens the page of the first of these and hands back the markup. */
    async function roster(members: unknown[]) {
      const { ctx, els } = setup(
        jsonFetch([{
          match: (u) => u.endsWith("/team/members"),
          reply: () => ({ ok: true, status: 200, json: async () => ({ ok: true, you: "u1", members }) }),
        }]),
      );
      await ctx.loadTeam();
      ctx.openPerson("u2");
      return els.get("people-one-body").innerHTML as string;
    }

    const member = (over: Record<string, unknown> = {}) => ({
      userId: "u2", name: "Bob", email: "bob@example.com", role: "member",
      suspended: false, privateEntries: 1, ...over,
    });

    it("reports how long ago a member's token last resolved", async () => {
      const html = await roster([member({ lastUsedAt: Date.now() - 3 * 3600_000 })]);
      expect(html).toContain("Last used 3h ago");
    });

    it("says Never used for a member who has not authenticated since the column shipped", async () => {
      expect(await roster([member({ lastUsedAt: null })])).toContain("Never used");
    });

    it("says Never used rather than a bogus date for a zero or absent timestamp", async () => {
      // 0 is what an accidental COALESCE would produce, and undefined is what an
      // older Worker sends. Neither may render as 1 January 1970.
      expect(await roster([member({ lastUsedAt: 0 })])).toContain("Never used");
      const absent = await roster([member()]);
      expect(absent).toContain("Never used");
      expect(absent).not.toMatch(/1970/);
    });

    it("keeps it beside the private-entry count rather than replacing it", async () => {
      const html = await roster([member({ lastUsedAt: Date.now() - 90_000 })]);
      expect(html).toContain("1 memory in My Locker");
      expect(html).toContain("Last used 2m ago");
    });
  });

  it("hides the nav and shows the quiet notice on 403", async () => {
    const { ctx, els } = setup(async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: "Forbidden" }) }));
    await ctx.loadTeam();
    expect(els.get("sb-tab-team").style.display).toBe("none");
    expect(els.get("tab-team").style.display).toBe("none");
    expect(els.get("team-admins-only").style.display).toBe("");
    expect(els.get("team-body").style.display).toBe("none");
  });

  it("hides the nav on 401 too", async () => {
    const { ctx, els } = setup(async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: "Unauthorized" }) }));
    await ctx.loadTeam();
    expect(els.get("tab-team").style.display).toBe("none");
    expect(els.get("team-admins-only").style.display).toBe("");
  });

  it("adding a member reveals the one-time token and refetches the roster", async () => {
    let membersCalls = 0;
    const { ctx, els } = setup(
      jsonFetch([
        {
          match: (u, i) => u.endsWith("/team/members") && i?.method === "POST",
          reply: () => ({
            ok: true,
            status: 201,
            json: async () => ({ ok: true, member: { userId: "u2", name: "Bob", role: "member" }, token: "one-time-secret" }),
          }),
        },
        {
          match: (u) => u.endsWith("/team/members"),
          reply: () => {
            membersCalls++;
            return { ok: true, status: 200, json: async () => ADMIN_OK };
          },
        },
      ]),
    );
    els.get("team-add-name").value = "Bob";
    els.get("team-add-email").value = "bob@example.test";
    await ctx.submitNewMember();
    expect(membersCalls).toBe(1); // roster refreshed after creation
    expect(els.get("team-token-reveal").style.display).toBe("");
    expect(els.get("team-token-value").textContent).toBe("one-time-secret");
    expect(els.get("team-token-for").textContent).toContain("Bob");
    // Form reset after success.
    expect(els.get("team-add-name").value).toBe("");
  });

  /** Adds Bob (email optional) and returns the harness so a test can act on the reveal. */
  function addBob(email: string) {
    const added: unknown[] = [];
    const harness = setup(
      jsonFetch([
        {
          match: (u, i) => u.endsWith("/team/members") && i?.method === "POST",
          reply: (_u, i) => added.push(i.body) && ({
            ok: true,
            status: 201,
            json: async () => ({ ok: true, member: { userId: "u2", name: "Bob", role: "member" }, token: "one-time-secret" }),
          }),
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    harness.els.get("team-add-name").value = "Bob";
    harness.els.get("team-add-email").value = email;
    return { ...harness, added };
  }

  it("copying the invite message writes Bob's name, the worker URL and the one-time token", async () => {
    const { ctx, copied } = addBob("bob@example.com");
    await ctx.submitNewMember();
    ctx.copyInviteMessage();
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("Bob");
    expect(copied[0]).toContain("http://localhost");
    expect(copied[0]).toContain("one-time-secret");
    expect(copied[0]).toContain("the page shows which locker it goes to");
  });

  it("shows the mail button only when the new member has an email", async () => {
    const withEmail = addBob("bob@example.com");
    await withEmail.ctx.submitNewMember();
    expect(withEmail.added).toHaveLength(1);
    expect(withEmail.els.get("team-invite-mail-btn").style.display).toBe("");

    // Only a child is added without one (family.test.ts).
    withEmail.ctx.showTeamToken("tok", "Kit", "", "");
    expect(withEmail.els.get("team-invite-mail-btn").style.display).toBe("none");
  });

  it("asks for an address before it sends anything", async () => {
    const { ctx, els, added } = addBob(" ");
    await ctx.submitNewMember();
    expect(added).toEqual([]);
    expect(els.get("team-add-error").textContent).toBe("Give the person an email address.");
    expect(els.get("team-add-name").value).toBe("Bob");
    expect(els.get("team-token-value").textContent).not.toBe("one-time-secret");
  });

  it("emailing the invite opens a mailto: link addressed to the new member with the invite body", async () => {
    const { ctx } = addBob("bob@example.com");
    await ctx.submitNewMember();
    ctx.emailInvite();
    expect(ctx.window.location.href).toMatch(/^mailto:bob%40example\.com\?subject=/);
    const url = new URL(ctx.window.location.href.replace(/^mailto:/, "http://x?"));
    expect(url.searchParams.get("body")).toBe(ctx.inviteMessage());
  });

  it("dismissing the token reveal drops the token, so copying afterwards writes nothing", async () => {
    const { ctx, copied } = addBob("bob@example.com");
    await ctx.submitNewMember();
    ctx.closeTeamTokenReveal();
    ctx.copyInviteMessage();
    expect(copied).toHaveLength(0);
  });

  it("the invite message is translated in Italian — impossible when the admin wrote it by hand", async () => {
    const { ctx, copied } = addBob("bob@example.com");
    ctx.initI18n("it");
    await ctx.submitNewMember();
    ctx.copyInviteMessage();
    expect(copied[0]).toContain("Ora fai parte del nostro Brain Locker");
    expect(copied[0]).toContain("Incolla il tuo token di accesso:");
    expect(copied[0]).toContain("Conserva il token: ti servirà di nuovo se configuri un altro computer");
    expect(copied[0]).not.toContain("token monouso");
  });

  it("surfaces a duplicate email instead of a token", async () => {
    const { ctx, els } = setup(
      jsonFetch([
        {
          match: (u, i) => u.endsWith("/team/members") && i?.method === "POST",
          reply: () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: "duplicate" }) }),
        },
      ]),
    );
    els.get("team-add-name").value = "Bob";
    els.get("team-add-email").value = "bob@example.test";
    await ctx.submitNewMember();
    expect(els.get("team-token-reveal").style.display).toBe("none");
    expect(els.get("team-add-error").style.display).toBe("");
    expect((els.get("team-add-error").textContent as string).length).toBeGreaterThan(0);
  });

  it("suspend posts to the suspend endpoint and refreshes", async () => {
    const bodies: any[] = [];
    const { ctx } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/suspend"),
          reply: (_u, i) => {
            bodies.push(JSON.parse(i.body));
            return { ok: true, status: 200, json: async () => ({ ok: true, id: "u2", suspended: true }) };
          },
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam(); // populate teamMembers so the action can find the row
    await ctx.setTeamSuspended("u2", true);
    await ctx.runConfirmAction();
    expect(bodies).toEqual([{ id: "u2", suspended: true }]);
  });

  it("suspending fills the sheet body with the member's name and waits for confirmation", async () => {
    const bodies: any[] = [];
    const { ctx, els } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/suspend"),
          reply: (_u, i) => {
            bodies.push(JSON.parse(i.body));
            return { ok: true, status: 200, json: async () => ({ ok: true, id: "u2", suspended: true }) };
          },
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam();
    await ctx.setTeamSuspended("u2", true);
    expect(els.get("confirm-body").textContent).toContain("Bob");
    expect(bodies).toEqual([]); // no POST until the sheet is confirmed
    await ctx.runConfirmAction();
    expect(bodies).toEqual([{ id: "u2", suspended: true }]);
  });

  // Tone per caller: suspend and remove are the sheet's default (danger,
  // "btn-delete") because both cut a member off from something real (access,
  // or their own private memories), with no undo button beside them.
  // Rotating a token is neither: the old token still works until the new one
  // is actually used, so it renders primary, the same treatment the bulk
  // share/private move gets (bulk-select.test.ts).
  it("renders the accept button as danger for suspend and remove", async () => {
    const { ctx, els } = setup(
      jsonFetch([{ match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) }]),
    );
    await ctx.loadTeam();
    await ctx.setTeamSuspended("u2", true);
    expect(els.get("confirm-accept-btn").className).toBe("btn-delete");

    await ctx.removeTeamMember("u2");
    expect(els.get("confirm-accept-btn").className).toBe("btn-delete");
  });

  it("renders the accept button as primary for a token rotation", async () => {
    const { ctx, els } = setup(
      jsonFetch([{ match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) }]),
    );
    await ctx.loadTeam();
    await ctx.rotateTeamToken("u2");
    expect(els.get("confirm-accept-btn").className).toBe("btn-primary confirm-accept-primary");
  });

  it("restoring posts immediately, opens no sheet, and reports success via toast", async () => {
    const bodies: any[] = [];
    const { ctx, els, appended } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/suspend"),
          reply: (_u, i) => {
            bodies.push(JSON.parse(i.body));
            return { ok: true, status: 200, json: async () => ({ ok: true, id: "u2", suspended: false }) };
          },
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam();
    await ctx.setTeamSuspended("u2", false);
    expect(bodies).toEqual([{ id: "u2", suspended: false }]);
    expect(els.get("confirm-dialog").classList.calls).not.toContainEqual(["add", "open"]);
    expect(appended[appended.length - 1].innerHTML).toContain("Access restored");
  });

  it("removing a member puts the private-entry count into the sheet body", async () => {
    const { ctx, els } = setup(
      jsonFetch([{ match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) }]),
    );
    await ctx.loadTeam();
    await ctx.removeTeamMember("u2");
    expect(els.get("confirm-body").textContent).toContain("Bob");
    expect(els.get("confirm-body").textContent).toContain("1");
  });

  it("rotating a member's token in Italian shows the Italian sheet title — impossible with the native confirm()", async () => {
    const { ctx, els } = setup(
      jsonFetch([{ match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) }]),
    );
    ctx.initI18n("it");
    await ctx.loadTeam();
    await ctx.rotateTeamToken("u2");
    expect(els.get("confirm-title").textContent).toBe("Reimpostare il token di questa persona?");
  });

  it("a failing action reports through the toast, never alert", async () => {
    const { ctx, appended } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/suspend"),
          reply: () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: "boom" }) }),
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    ctx.alert = () => {
      throw new Error("alert() must not be used");
    };
    await ctx.loadTeam();
    await ctx.setTeamSuspended("u2", true);
    await ctx.runConfirmAction();
    expect(appended[appended.length - 1].innerHTML).toContain("boom");
  });

  /**
   * A native confirm() is modal — it structurally cannot be double-submitted.
   * The sheet is not, so a double-click (or two calls landing back to back)
   * can fire two POSTs whose responses race. The guard lives in
   * runConfirmAction (confirm-sheet.js), not in team.js, but this asserts the
   * OUTCOME the member actually cares about: only one request ever goes out,
   * regardless of which layer enforces that.
   */
  it("a second confirm while a token rotation is in flight issues no second POST", async () => {
    let tokenCalls = 0;
    let resolveToken: (v: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveToken = resolve;
    });
    const { ctx, els } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/token"),
          reply: () => {
            tokenCalls++;
            return pending;
          },
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam();
    await ctx.rotateTeamToken("u2");
    const first = ctx.runConfirmAction();
    const second = ctx.runConfirmAction(); // fired before the first POST resolves
    // The caller's own progress copy, shown for the duration of the request.
    expect(els.get("confirm-accept-btn").textContent).toBe("Resetting…");
    resolveToken({ ok: true, status: 200, json: async () => ({ ok: true, id: "u2", token: "rotated-secret" }) });
    await Promise.all([first, second]);
    expect(tokenCalls).toBe(1);
  });

  it("a second confirm while a removal is in flight issues no second POST", async () => {
    let removeCalls = 0;
    let resolveRemove: (v: unknown) => void = () => {};
    const pending = new Promise((resolve) => {
      resolveRemove = resolve;
    });
    const { ctx } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/remove"),
          reply: () => {
            removeCalls++;
            return pending;
          },
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam();
    await ctx.removeTeamMember("u2");
    const first = ctx.runConfirmAction();
    const second = ctx.runConfirmAction();
    resolveRemove({ ok: true, status: 200, json: async () => ({ ok: true, id: "u2" }) });
    await Promise.all([first, second]);
    expect(removeCalls).toBe(1);
  });

  it("a failing remove reports through the toast, never alert", async () => {
    const { ctx, appended } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/remove"),
          reply: () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: "remove-boom" }) }),
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    ctx.alert = () => {
      throw new Error("alert() must not be used");
    };
    await ctx.loadTeam();
    await ctx.removeTeamMember("u2");
    await ctx.runConfirmAction();
    expect(appended[appended.length - 1].innerHTML).toContain("remove-boom");
  });

  // team-insights on all four axes: narrowing, writing, a refusal and an unreadable config.

  it("narrows a team-insights config value to one of its two options, including an unexpected one", async () => {
    async function insightsValueFor(config: Record<string, unknown>) {
      const { ctx, els } = setup(
        jsonFetch([
          { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
          { match: (u) => u.endsWith("/config"), reply: () => ({ ok: true, status: 200, json: async () => ({ config }) }) },
        ]),
      );
      await ctx.loadTeam();
      await ctx.loadTeamInsights();
      return els.get("team-insights").value;
    }
    expect(await insightsValueFor({ TEAM_INSIGHTS: "on" })).toBe("on");
    expect(await insightsValueFor({ TEAM_INSIGHTS: "off" })).toBe("off");
    expect(await insightsValueFor({})).toBe("off"); // absent
    expect(await insightsValueFor({ TEAM_INSIGHTS: "YES" })).toBe("off"); // unexpected value
  });

  it("writing team-insights PATCHes /config once with exactly that one key", async () => {
    const bodies: Record<string, unknown>[] = [];
    let patchCalls = 0;
    const { ctx } = setup(
      jsonFetch([
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
        {
          match: (u, i) => u.endsWith("/config") && i?.method === "PATCH",
          reply: (_u: string, i: any) => {
            patchCalls++;
            bodies.push(JSON.parse(i.body));
            return { ok: true, status: 200, json: async () => ({ ok: true }) };
          },
        },
      ]),
    );
    await ctx.loadTeam();
    await ctx.setTeamInsights("on");
    expect(patchCalls).toBe(1);
    expect(Object.keys(bodies[0])).toEqual(["TEAM_INSIGHTS"]);
    expect(bodies[0]).toEqual({ TEAM_INSIGHTS: "on" });
  });

  it("a failing team-insights change reports through the toast (never alert) and reloads the server's value", async () => {
    let getCalls = 0;
    const { ctx, els, appended } = setup(
      jsonFetch([
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
        {
          match: (u, i) => u.endsWith("/config") && i?.method === "PATCH",
          reply: () => ({ ok: false, status: 400, json: async () => ({}) }),
        },
        {
          match: (u) => u.endsWith("/config"),
          reply: () => {
            getCalls++;
            return {
              ok: true,
              status: 200,
              // Neither value is its select's fallback ("off"/"personal"), so
              // requesting the config and then ignoring the body cannot
              // satisfy the assertions below.
              json: async () => ({ config: { TEAM_INSIGHTS: "on" } }),
            };
          },
        },
      ]),
    );
    ctx.alert = () => {
      throw new Error("alert() must not be used");
    };
    await ctx.loadTeam();
    await drain(); // renderTeam()'s unawaited loaders land BEFORE the drag below
    // The drag: a browser writes <select>.value before onchange fires, and the
    // stored value is deliberately the OTHER one, so only a reload that really
    // read the server can produce the expectation below.
    els.get("team-insights").value = "off";
    await ctx.setTeamInsights("off");
    expect(els.get("team-insights").value).toBe("on"); // the server's value, not the drag
    expect(getCalls).toBe(2); // the render's read, then a fresh one after the refusal
    expect(appended[appended.length - 1].innerHTML).toContain("did not work");
  });

  it("renderTeam loads the config select itself, over one GET /config", async () => {
    let getCalls = 0;
    const { ctx, els } = setup(
      jsonFetch([
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
        {
          match: (u) => u.endsWith("/config"),
          reply: () => {
            getCalls++;
            return {
              ok: true,
              status: 200,
              json: async () => ({ config: { TEAM_INSIGHTS: "on" } }),
            };
          },
        },
      ]),
    );
    await ctx.loadTeam();
    await drain();
    // Nothing here calls a loader by hand: rendering the screen is what has to
    // fill this in, or a stored setting silently shows as its default.
    expect(els.get("team-insights").value).toBe("on");
    expect(getCalls).toBe(1);
  });

  it("a refused GET /config leaves the select on its default rather than blank", async () => {
    const { ctx, els } = setup(
      jsonFetch([
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
        {
          // A 500 whose body still parses as a config: the status is the only
          // thing saying not to trust it, so a read that ignored the status
          // would render these values as though they were settings.
          match: (u) => u.endsWith("/config"),
          reply: () => ({
            ok: false,
            status: 500,
            json: async () => ({ config: { TEAM_INSIGHTS: "on" } }),
          }),
        },
      ]),
    );
    await ctx.loadTeam();
    await drain();
    expect(els.get("team-insights").value).toBe("off");
  });

  it("does not remember a rejected config read: a later read goes back to the server and can succeed", async () => {
    // The in-flight handle has to be dropped on BOTH settle paths. Dropped only
    // when the read resolves, the first refusal would stay attached to it and
    // every later read would replay that one rejection — the rows would sit on
    // their fallbacks until a page reload, including the reload a refused write
    // does to put a control back.
    let getCalls = 0;
    const { ctx, els } = setup(
      jsonFetch([
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
        {
          match: (u) => u.endsWith("/config"),
          reply: () => {
            getCalls++;
            // Refused once, then answered: the second read only sees this body
            // if it was a real second request rather than the first read's
            // rejection handed out again.
            if (getCalls === 1) return { ok: false, status: 500, json: async () => ({}) };
            return {
              ok: true,
              status: 200,
              json: async () => ({ config: { TEAM_INSIGHTS: "on" } }),
            };
          },
        },
      ]),
    );
    await ctx.loadTeam();
    await drain(); // the render's shared read rejects and both rows fall back
    expect(els.get("team-insights").value).toBe("off");
    expect(getCalls).toBe(1);
    // A later, entirely separate read. Nothing of the failed one may survive it.
    await ctx.loadTeamInsights();
    expect(getCalls).toBe(2);
    expect(els.get("team-insights").value).toBe("on");
  });

  it("translates the team-insights label in Italian", async () => {
    const { ctx } = setup(async () => ({ ok: true, status: 200, json: async () => ADMIN_OK }));
    ctx.initI18n("it");
    expect(ctx.t("team.insightsLabel")).toBe("Approfondimenti settimanali");
  });

  // ── The row itself is team-only, not just the setting behind it ──────────
  //
  // #team-body OPENS ON A SOLO BRAIN. src/lib/tenancy.ts hashes this
  // deployment's AUTH_TOKEN into a users row with role 'admin', so GET
  // /team/members answers 200 for the owner and renderTeam() reveals the whole
  // panel — "changes nothing on a solo brain, in either branch" below pins
  // exactly that, deliberately. Being inside #team-body is therefore NOT a gate,
  // and anything this phase adds to the panel needs its own, or it is new UI on
  // a brain the phase promised to leave alone. "Weekly team insights … puts what
  // it finds in everyone's review queue" describes an everyone a solo brain does
  // not have.
  //
  // Both producers of the gate are pinned here, because either alone survives
  // the other's deletion: the inline display:none that decides what is on screen
  // BEFORE any render, and the assignment in maybeRevealTeamInsights that
  // decides it after.
  const adminAndConfig = (config: Record<string, unknown>, seen?: string[]) =>
    jsonFetch([
      {
        match: (u) => u.endsWith("/team/members"),
        reply: (u: string) => {
          seen?.push(u);
          return { ok: true, status: 200, json: async () => ADMIN_OK };
        },
      },
      {
        match: (u) => u.endsWith("/config"),
        reply: (u: string) => {
          seen?.push(u);
          return { ok: true, status: 200, json: async () => ({ config }) };
        },
      },
    ]);

  it("ships hidden in the markup, so a solo owner cannot see it before a render decides", () => {
    const html = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
    const open = html.match(/<div id="team-insights-row"[^>]*>/)?.[0] ?? "";
    expect(open, "#team-insights-row must exist and ship hidden").toContain("display: none");
    // The control AND the sentence explaining it are both inside the wrapper.
    // The hint is the half that names the team out loud, so a wrapper that
    // covered only the <select> would still say "everyone's review queue" to
    // someone whose brain has no everyone.
    const region = html.slice(html.indexOf('id="team-insights-row"'), html.indexOf('id="settings-section-integrations"'));
    expect(region).toContain('id="team-insights"');
    expect(region).toContain('data-i18n="team.insightsHint"');
  });

  it("reveals the row and reads its value on a team brain", async () => {
    const { ctx, els } = setup(adminAndConfig({ TEAM_INSIGHTS: "on" }));
    await ctx.loadTeam();
    await drain();
    expect(els.get("team-insights-row").style.display).toBe("");
    expect(els.get("team-insights").value).toBe("on");
  });

  it("stays hidden on a solo brain, and reads nothing for it", async () => {
    const seen: string[] = [];
    const { ctx, els } = setup(adminAndConfig({ TEAM_INSIGHTS: "on" }, seen));
    vm.runInContext("TEAM_MODE = false", ctx);
    await ctx.loadTeam();
    await drain();
    expect(els.get("team-insights-row").style.display).toBe("none");
    // "Hidden" and "free" are different claims, so the reads are counted: the one there is belongs to the sign-in settings.
    expect(seen.filter((u) => u.endsWith("/config"))).toHaveLength(1);
    expect(els.get("team-insights").value).toBe("");
  });

  it("re-states both branches on every render, which is what closes the ordering hazard", async () => {
    // TEAM_MODE is assigned in ONE place — maybeRevealHomeLayer (js/home.js),
    // off GET /health — and js/auth.js fires loadTeam() ALONGSIDE that request
    // rather than after it. So renderTeam() genuinely can run first and read a
    // false flag on a team brain. That is not a stuck reveal, and this is the
    // proof rather than the assumption: the panel cannot be looked at without a
    // switchTab('team'), switchTab('team') re-runs loadTeam → renderTeam, and
    // the row's visibility is re-derived from the flag every time.
    const { ctx, els } = setup(adminAndConfig({ TEAM_INSIGHTS: "on" }));
    vm.runInContext("TEAM_MODE = false", ctx);
    await ctx.loadTeam(); // the early render, before /health has answered
    await drain();
    expect(els.get("team-insights-row").style.display).toBe("none");
    vm.runInContext("TEAM_MODE = true", ctx);
    await ctx.loadTeam(); // the next visit to the Team tab
    await drain();
    expect(els.get("team-insights-row").style.display).toBe("");
    expect(els.get("team-insights").value).toBe("on");
  });

  it("dismissed token reveal clears the plaintext token", async () => {
    const { ctx, els } = setup(
      jsonFetch([
        {
          match: (u, i) => u.endsWith("/team/members/token"),
          reply: () => ({ ok: true, status: 200, json: async () => ({ ok: true, id: "u2", token: "rotated-secret" }) }),
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam(); // populate teamMembers so the action can find the row
    await ctx.rotateTeamToken("u2");
    await ctx.runConfirmAction();
    expect(els.get("team-token-reveal").style.display).toBe("");
    ctx.closeTeamTokenReveal();
    expect(els.get("team-token-reveal").style.display).toBe("none");
    expect(els.get("team-token-value").textContent).toBe("");
  });

  /**
   * Regression: rotateTeamToken used to reveal the token and focus its
   * heading BEFORE calling done(), and done() -> dismissConfirmSheet()
   * synchronously returns focus to whatever opened the sheet (the rotate
   * icon button), so that return-focus ran second, in the same tick, and
   * stole focus straight back off the heading it had just landed on.
   * showTeamToken is now deferred a microtask past done() specifically so
   * its focus call is the one that runs last.
   */
  it("moves focus to the token heading after the rotation confirm resolves, not before done()'s own focus-return", async () => {
    const { ctx, els, tokenHeadingFocusCalls } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/token"),
          reply: () => ({ ok: true, status: 200, json: async () => ({ ok: true, id: "u2", token: "rotated-secret" }) }),
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam();
    await ctx.rotateTeamToken("u2");
    await ctx.runConfirmAction();
    expect(tokenHeadingFocusCalls.length, "the heading should have received focus exactly once").toBe(1);
    expect(els.get("team-token-reveal").style.display).toBe("");
    expect(els.get("team-token-value").textContent).toBe("rotated-secret");
  });

  it("announces the token is ready on the status line, not on the static title", async () => {
    const { ctx, els } = setup(
      jsonFetch([
        {
          match: (u) => u.endsWith("/team/members/token"),
          reply: () => ({ ok: true, status: 200, json: async () => ({ ok: true, id: "u2", token: "rotated-secret" }) }),
        },
        { match: (u) => u.endsWith("/team/members"), reply: () => ({ ok: true, status: 200, json: async () => ADMIN_OK }) },
      ]),
    );
    await ctx.loadTeam();
    await ctx.rotateTeamToken("u2");
    await ctx.runConfirmAction();
    expect(els.get("team-token-status").textContent).toBe("Your one-time token is ready. Copy it now.");
  });

  it("translates the panel in Italian", async () => {
    const { ctx } = setup(async () => ({ ok: true, status: 200, json: async () => ADMIN_OK }));
    ctx.initI18n("it");
    await ctx.loadTeam();
    expect(ctx.t("team.title")).toBe("Persone");
    expect(ctx.t("team.adminsOnly")).toMatch(/amministratori/);
    expect(ctx.tPlural("team.privateEntries", 2)).toBe("2 ricordi in Il mio Locker");
    const html = (ctx.document.getElementById("team-list") as any).innerHTML as string;
    expect(html).toContain("Amministratore");
  });
});


/**
 * The team's name is the one piece of team UI a MEMBER sees, so it cannot hang
 * off loadTeam() — that probes /team/members, which answers 403 for them. These
 * drive loadTeamName() directly with a member-shaped fetch.
 */
describe("team name", () => {
  const NAMED = { ok: true, admin: false, teams: [{ id: "ws-co", name: "Acme Engineering", memberCount: 3, root: true }] };
  /** Both lists: GET /lockers says which are open, the other who is on them. */
  const lists = (url: string, named: any = NAMED) => ({ ok: true, json: async () => (url.endsWith("/lockers") ? lockersBody(named.teams) : named) });

  it("renders into the sidebar AND the mobile topbar", async () => {
    // Two renderings of one header; the sidebar is hidden at phone widths, so a
    // member on their phone would otherwise never see which team they are in.
    const { ctx, els } = setup(async (url: string) => lists(url));
    await ctx.loadTeamName();
    for (const id of ["sb-team-name", "topbar-team-name"]) {
      expect(els.get(id).textContent).toBe("Acme Engineering");
      expect(els.get(id).style.display).toBe("");
    }
  });

  it("shows the name to a member, who cannot load the roster at all", async () => {
    const { ctx, els } = setup(async (url: string) => {
      if (url.includes("/team/workspaces") || url.endsWith("/lockers")) return lists(url);
      // Exactly what a member gets from the admin probe.
      return { ok: false, status: 403, json: async () => ({ ok: false, error: "Forbidden" }) };
    });
    await ctx.loadTeamName();
    expect(els.get("sb-team-name").textContent).toBe("Acme Engineering");
    expect(els.get("sb-team-name").style.display).toBe("");
  });

  it("stays hidden on a solo brain even when a name comes back", async () => {
    const { ctx, els } = setup(async (url: string) => lists(url));
    vm.runInContext("TEAM_MODE = false", ctx);
    await ctx.loadTeamName();
    for (const id of ["sb-team-name", "topbar-team-name"]) {
      expect(els.get(id).style.display).toBe("none");
      expect(els.get(id).textContent).toBe("");
    }
  });

  it("re-hides the name if the brain stops being a team", async () => {
    // TEAM_MODE goes false when the last member is removed. A name left on
    // screen would name a team nobody is in.
    const { ctx, els } = setup(async (url: string) => lists(url));
    await ctx.loadTeamName();
    expect(els.get("sb-team-name").style.display).toBe("");
    vm.runInContext("TEAM_MODE = false", ctx);
    ctx.renderTeamName();
    expect(els.get("sb-team-name").style.display).toBe("none");
  });

  it("an unreachable or unauthorised endpoint leaves no name, not a stale one", async () => {
    const { ctx, els } = setup(async () => { throw new Error("offline"); });
    await ctx.loadTeamName();
    expect(els.get("sb-team-name").textContent).toBe("");
    expect(els.get("sb-team-name").style.display).toBe("none");
  });
});


/**
 * The member half of the Team screen.
 *
 * A member is not an admin, but they ARE on a team, and until now the screen
 * told them only that they were not allowed to look at it. These drive
 * loadTeam() with the fetch shape a member actually gets: 403 from
 * /team/members, 200 from the identity-scoped /team/roster.
 *
 * The negative assertions are the point of this group. /team/roster returns
 * exactly userId, name and role — test/integration/team-roster.test.ts pins
 * `Object.keys(row).sort()` so the endpoint cannot widen by accident — and this
 * is the other half of that guarantee: the UI must not render an equivalent of
 * anything the endpoint withholds, even if the endpoint one day starts sending
 * it.
 */
describe("team member view", () => {
  const ROSTER_OK = {
    ok: true,
    admin: false,
    you: "u2",
    teams: [{ id: "ws-co", name: "Acme Engineering", memberCount: 3, root: true }],
    members: [
      { userId: "u1", name: "Ada", role: "admin" },
      { userId: "u2", name: "Bob", role: "member" },
      { userId: "u3", name: "Cara", role: "member" },
    ],
  };

  /**
   * What a WIDENED /team/roster would send. Every extra field carries a
   * sentinel value found nowhere else in the markup, so if the view ever
   * starts echoing whatever the endpoint happens to return, these fail.
   */
  const ROSTER_WIDENED = {
    ...ROSTER_OK,
    members: ROSTER_OK.members.map((m) => ({
      ...m,
      email: `leak-${m.userId}@example.invalid`,
      privateEntries: 4242,
      lastUsedAt: Date.now() - 3 * 3600_000,
      suspended: true,
      createdAt: 1234567890123,
      personalWorkspaceId: `ws-leak-${m.userId}`,
      defaultShare: "company",
    })),
  };

  /** GET /team/me as Task 9 extended it. `email` is the caller's own and the
   *  server hands it over freely — the Team screen still has no reason to print
   *  it, and the negative test uses it as one more sentinel. */
  const ME = (over: Record<string, unknown> = {}) => ({
    ok: true,
    profile: {
      userId: "u2",
      name: "Bob",
      email: "bob@example.com",
      role: "member",
      defaultShare: "personal",
      orgDefault: "company",
      effectiveDefault: "personal",
      ...over,
    },
  });

  /** A signed-in member: the admin probe refuses, the roster answers. */
  function memberSetup(opts: { roster?: unknown; me?: unknown; rosterStatus?: number } = {}) {
    const seen: string[] = [];
    const status = opts.rosterStatus ?? 200;
    const harness = setup(async (url: string) => {
      seen.push(url);
      if (url.endsWith("/team/members")) {
        return { ok: false, status: 403, json: async () => ({ ok: false, error: "Forbidden" }) };
      }
      if (url.endsWith("/team/roster")) {
        return { ok: status < 400, status, json: async () => opts.roster ?? ROSTER_OK };
      }
      if (url.endsWith("/team/me")) return { ok: true, status: 200, json: async () => opts.me ?? ME() };
      throw new Error(`unexpected fetch ${url}`);
    });
    return { ...harness, seen };
  }

  /** An admin (or a solo brain's owner, who is the bootstrap admin). */
  function adminSetup() {
    const seen: string[] = [];
    const harness = setup(async (url: string) => {
      seen.push(url);
      if (url.endsWith("/team/members")) return { ok: true, status: 200, json: async () => ADMIN_OK };
      if (url.endsWith("/team/me")) return { ok: true, status: 200, json: async () => ({ ok: true, profile: {} }) };
      if (url.endsWith("/config")) return { ok: true, status: 200, json: async () => ({ config: {} }) };
      throw new Error(`unexpected fetch ${url}`);
    });
    return { ...harness, seen };
  }

  it("records the probe's answer, which is what stands the activity feed down", async () => {
    // js/activity.js declines to request the admin-only GET /team/activity once
    // this says false — otherwise a member pays for a 403 on every Team-tab
    // visit. `teamIsAdmin` is a top-level `let`, so it is read out of the
    // context rather than off the sandbox.
    const before = memberSetup();
    expect(vm.runInContext("teamIsAdmin", before.ctx)).toBe(null);
    await before.ctx.loadTeam();
    expect(vm.runInContext("teamIsAdmin", before.ctx)).toBe(false);

    const asAdmin = adminSetup();
    await asAdmin.ctx.loadTeam();
    expect(vm.runInContext("teamIsAdmin", asAdmin.ctx)).toBe(true);

    // Neither probe answered: unknown, not "no". An unanswered probe hiding an
    // admin's own activity log is the worse of the two failures by far.
    const offline = setup(async () => {
      throw new Error("offline");
    });
    await offline.ctx.loadTeam();
    expect(vm.runInContext("teamIsAdmin", offline.ctx)).toBe(null);
  });

  it("calls an admin an admin even when the roster probe is the one that answers", async () => {
    // /team/members failed for some reason other than permission, and
    // /team/roster says this caller IS an admin. The member view stands down —
    // and so does the not-an-admin gate.
    const { ctx } = memberSetup({ roster: { ...ROSTER_OK, admin: true } });
    await ctx.loadTeam();
    expect(vm.runInContext("teamIsAdmin", ctx)).toBe(true);
  });

  it("renders everyone, with the caller's own row marked", async () => {
    const { ctx, els } = memberSetup();
    await ctx.loadTeam();
    expect(els.get("team-member-view").style.display).toBe("");
    const html = els.get("team-member-view").innerHTML as string;
    for (const name of ["Ada", "Bob", "Cara"]) expect(html, `${name} should be listed`).toContain(name);
    expect(html).toContain("Admin");
    // "you" marks exactly one row, and it is the caller's (you === "u2" === Bob).
    const rows = html.split('page-line--still');
    expect(rows.filter((r) => r.includes(">you<"))).toHaveLength(1);
    expect(rows.find((r) => r.includes("Bob"))).toContain(">you<");
    expect(rows.find((r) => r.includes("Ada"))).not.toContain(">you<");
    // t() returns the KEY PATH for a key that is missing from the catalog, so a
    // typo would ship as literal "team.somethingWrong" rather than failing.
    expect(html).not.toMatch(/(team|home|common)\.[a-zA-Z]/);
  });

  it("shows a member nothing /team/roster withholds, even if /team/roster starts sending it", async () => {
    const { ctx, els } = memberSetup({ roster: ROSTER_WIDENED });
    await ctx.loadTeam();
    const html = els.get("team-member-view").innerHTML as string;
    // Positive anchor first. Without it every negative below would also hold
    // on a blank screen, which is exactly the state this task started from.
    for (const name of ["Ada", "Bob", "Cara"]) expect(html).toContain(name);
    // Every field the endpoint deliberately omits, asserted by sentinel.
    expect(html).not.toContain("@example.invalid"); // email
    expect(html).not.toContain("bob@example.com"); // the caller's own, from /team/me
    expect(html).not.toContain("4242"); // privateEntries
    expect(html).not.toContain("in My Locker"); // …and its rendered form
    expect(html).not.toContain("Last used"); // lastUsedAt
    expect(html).not.toContain("Never used");
    expect(html).not.toMatch(/1970/);
    expect(html).not.toContain("suspended"); // suspension state
    expect(html).not.toContain("1234567890123"); // createdAt
    expect(html).not.toContain("ws-leak"); // personalWorkspaceId
    // No control the server would refuse: adding, removing, suspending,
    // rotating a token, renaming the team and changing anyone's capture
    // default are all behind requireAdmin.
    for (const fn of [
      "rotateTeamToken",
      "setTeamSuspended",
      "removeTeamMember",
      "submitNewMember",
      "submitTeamName",
      "setTeamInsights",
    ]) {
      expect(html, `${fn} must not be reachable from the member view`).not.toContain(fn);
    }
    expect(html).not.toContain("<button");
    expect(html).not.toContain("<input");
    expect(html).not.toContain("onclick");
    // Where their own memories go is chosen in Settings, Lockers.
    expect(html).not.toContain("<select");
    // And the admin panel itself stays shut.
    expect(els.get("team-body").style.display).toBe("none");
  });

  it("gives a member the Team nav entry, which used to be admins-only", async () => {
    const { ctx, els } = memberSetup();
    await ctx.loadTeam();
    expect(els.get("sb-tab-team").style.display).toBe("");
    expect(els.get("tab-team").style.display).toBe("");
    expect(els.get("team-admins-only").style.display).toBe("none");
  });

  it("an admin still gets the full panel and never fetches the member roster", async () => {
    const { ctx, els, seen } = adminSetup();
    await ctx.loadTeam();
    expect(seen.some((u) => u.includes("/team/roster"))).toBe(false);
    expect(seen.some((u) => u.endsWith("/team/me"))).toBe(true);
    expect(els.get("team-body").style.display).toBe("");
    expect(els.get("team-member-view").style.display).toBe("none");
  });

  it("keeps the quiet notice for a caller neither endpoint will answer", async () => {
    // 401 (signed out) and 404 (a Worker older than /team/roster) both land
    // here. The nav stays hidden, so this is a terminal state rather than a
    // destination — nobody navigates to it.
    for (const rosterStatus of [401, 404]) {
      const { ctx, els } = memberSetup({ rosterStatus });
      await ctx.loadTeam();
      expect(els.get("team-member-view").style.display, `roster ${rosterStatus}`).toBe("none");
      expect(els.get("team-member-view").innerHTML).toBe("");
      expect(els.get("team-admins-only").style.display).toBe("");
      expect(els.get("tab-team").style.display).toBe("none");
    }
  });

  it("changes nothing on a solo brain, in either branch", async () => {
    // A solo install's owner IS the bootstrap admin, so /team/members answers
    // 200 and the admin branch runs exactly as it always did: no roster fetch,
    // no member view, nav revealed as before.
    const admin = adminSetup();
    vm.runInContext("TEAM_MODE = false", admin.ctx);
    await admin.ctx.loadTeam();
    expect(admin.seen.some((u) => u.includes("/team/roster"))).toBe(false);
    expect(admin.els.get("team-body").style.display).toBe("");
    expect(admin.els.get("team-member-view").style.display).toBe("none");
    expect(admin.els.get("tab-team").style.display).toBe("");

    // The other branch: a brain that is not a team and refuses both probes
    // keeps the notice, with no roster and no nav entry.
    const denied = memberSetup({ rosterStatus: 403 });
    vm.runInContext("TEAM_MODE = false", denied.ctx);
    await denied.ctx.loadTeam();
    expect(denied.els.get("team-member-view").innerHTML).toBe("");
    expect(denied.els.get("team-member-view").style.display).toBe("none");
    expect(denied.els.get("team-admins-only").style.display).toBe("");
    expect(denied.els.get("tab-team").style.display).toBe("none");
  });

  it("translates the member view into Italian", async () => {
    const { ctx, els } = memberSetup();
    ctx.initI18n("it");
    await ctx.loadTeam();
    const html = els.get("team-member-view").innerHTML as string;
    expect(html).toContain("Amministratore");
    expect(html).toContain("Le aggiungono e le tolgono i suoi proprietari");
    // Both catalogs, not just English: a key present in en and missing from it
    // renders as its own key path here rather than failing loudly.
    expect(html).not.toMatch(/(team|home|common)\.[a-zA-Z]/);
  });

});
