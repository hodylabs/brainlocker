/**
 * Deleting a team from the Team screen: who sees the button, what the sheet asks, what is sent, and
 * what the screen shows while the Worker drains the team.
 */
import { describe, it, expect } from "vitest";
import { drain, setupProjects } from "./_projects-harness";

const SCRIPTS = [
  "public/utils.js", "public/js/i18n.js", "public/js/state.js", "public/js/toast.js", "public/js/coach.js",
  "public/js/confirm-sheet.js", "public/js/api.js", "public/js/teams.js", "public/js/ui-chat.js", "public/js/recall.js",
  "public/js/recent.js", "public/js/remember.js", "public/js/memory-crud.js", "public/js/patterns.js", "public/js/settings-panel.js", "public/js/settings-page.js", "public/js/lockers.js", "public/js/moves.js", "public/js/team.js", "public/js/people.js",
  "public/js/team-admin.js", "public/js/team-notices.js", "public/js/activity.js", "public/js/projects.js", "public/js/graph-canvas.js", "public/js/home.js",
  "public/js/nav.js",
];

type Team = { id: string; name: string; memberCount: number; role: string; mode: string; root: boolean };
const team = (id: string, name: string, role = "owner"): Team => ({ id, name, memberCount: 2, role, mode: "open", root: name === "Company" });
const ACCOUNTS = [{ userId: "u1", name: "Ada", email: "ada@x.test", role: "admin", suspended: false, privateEntries: 0 }];

async function open(o: { teams?: Team[]; routes?: Record<string, any>; locale?: "en" | "it" } = {}) {
  const world = { teams: o.teams ?? [team("ws-a", "Company"), team("ws-b", "Design Team"), team("ws-c", "Studio")] };
  const h = setupProjects({
    teamMode: true,
    lenient: true,
    scripts: SCRIPTS,
    extra: { autoResize() {}, refreshAll: async () => {} },
    routes: {
      "GET /team/workspaces": () => ({ body: { ok: true, admin: true, teams: world.teams } }),
      "GET /team/members": { body: { ok: true, you: "u1", members: ACCOUNTS } },
      "GET /team/me": { body: { profile: { defaultShare: "personal", orgDefault: "personal", effectiveDefault: "personal", defaultTeamId: "" } } },
      "GET /team/activity": { body: { ok: true, events: [] } },
      "GET /config": { body: { config: {} } },
      "GET /projects": { body: { projects: [] } },
      "GET /list": { body: [] },
      ...o.routes,
    },
  });
  if (o.locale) h.ctx.initI18n(o.locale);
  await h.ctx.loadTeamName();
  await h.ctx.loadTeam();
  h.ctx.switchTab("team");
  await drain();
  await drain();
  h.run("teamDeleteBackoff = 0");
  return Object.assign(h, { world });
}

const el = (h: any, id: string) => h.els.get(id);
const shown = (h: any, id: string) => el(h, id).style.display !== "none";
const deletes = (h: any) => h.calls.filter((c: any) => c.method === "POST").map((c: any) => [c.path, c.body]);
const pick = (h: any, i: number) => {
  const radios = h.run("confirmChoice.radios");
  radios.forEach((r: any, n: number) => (r.checked = n === i)); // a browser unticks the others
  const radio = radios[i];
  radio.onchange();
};
const type = (h: any, text: string) => {
  el(h, "team-delete-name").value = text;
  h.ctx.syncTeamDelete();
};
const accept = (h: any) => el(h, "confirm-accept-btn");

describe("a legal hold", () => {
  const start = async (routes: Record<string, any>, locale?: "it") => {
    const h = await open({ routes, locale });
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    pick(h, 1);
    type(h, "Design Team");
    await h.ctx.runConfirmAction();
    await drain();
    return h;
  };
  it("refuses the delete: the sheet stays open and says that nothing was moved or deleted", async () => {
    const h = await start({ "POST /team/delete": { status: 409, body: { ok: false, code: "on_hold", error: "x" } } }, "it");
    expect(el(h, "team-delete-error").textContent).toBe("Per ora questo viene conservato. Chiedi al proprietario. Il Locker e tutto ciò che contiene restano. Nulla è stato spostato o eliminato.");
    expect(accept(h).disabled).toBe(false);
  });
  it("stops a delete that had begun: the page asks no more and says that the rest waits", async () => {
    const h = await start({
      "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 5 } },
      "POST /team/delete/continue": { status: 202, body: { ok: true, status: "deleting", remaining: 3, code: "on_hold", message: "x" } },
    });
    expect(deletes(h).map((c: any) => c[0])).toEqual(["/team/delete", "/team/delete/continue"]);
    expect(h.toastHtml()).toContain("This is being kept for now. Ask the owner. What is left in the locker stays. Deleting goes on when that has ended.");
  });
});

describe("the Delete team button", () => {
  it("shows for an owner of a team, never on the company team, never for a member", async () => {
    const h = await open({ teams: [team("ws-a", "Company"), team("ws-b", "Design Team"), team("ws-c", "Studio", "member")] });
    h.ctx.openTeamPane("ws-a");
    expect(shown(h, "team-delete-btn")).toBe(false);
    h.ctx.openTeamPane("ws-b");
    expect(shown(h, "team-delete-btn")).toBe(true);
    h.ctx.openTeamPane("ws-c");
    expect(shown(h, "team-delete-btn")).toBe(false);
  });

  it("an admin who is not on the company team still sees it on their oldest team", async () => {
    const h = await open({ teams: [team("ws-b", "Design Team"), team("ws-c", "Studio")] });
    h.ctx.openTeamPane("ws-b");
    expect(shown(h, "team-delete-btn")).toBe(true);
  });
});

describe("the delete sheet", () => {
  it("says it cannot be undone, and keeps Delete down until a choice is made and the name matches exactly", async () => {
    const h = await open();
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    expect(el(h, "confirm-title").textContent).toBe("Delete Design Team?");
    expect(el(h, "confirm-body").textContent).toBe("This cannot be undone. No memory is deleted.");
    expect(el(h, "team-delete-name-label").textContent).toBe("Type Design Team to confirm");
    expect(accept(h).disabled).toBe(true);
    pick(h, 1);
    expect(accept(h).disabled).toBe(true);
    type(h, "design team");
    expect(accept(h).disabled).toBe(true);
    type(h, "Design Team");
    expect(accept(h).disabled).toBe(false);
    type(h, "Design Team ");
    expect(accept(h).disabled).toBe(true);
    h.ctx.closeConfirm();
    expect(shown(h, "team-delete-extra")).toBe(false);
  });

  it("offers only teams they own, and with none it leaves the move choice out and says why", async () => {
    const h = await open({ teams: [team("ws-a", "Company", "owner"), team("ws-b", "Design Team"), team("ws-c", "Studio", "member")] });
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    expect(el(h, "team-delete-target").innerHTML).toContain("Company");
    expect(el(h, "team-delete-target").innerHTML).not.toContain("Studio");
    expect(el(h, "team-delete-target").innerHTML).not.toContain("Design Team");
    h.ctx.closeConfirm();

    const alone = await open({ teams: [team("ws-a", "Company", "member"), team("ws-b", "Design Team")] });
    alone.ctx.openTeamPane("ws-b");
    alone.ctx.openTeamDelete();
    expect(alone.run("confirmChoice.radios.map((r) => [r.value, r.checked, !!r.disabled])")).toEqual([["authors", false, false]]);
    expect(el(alone, "confirm-body").textContent).toBe("This cannot be undone. No memory is deleted.\n\nMoving everything to another locker is not possible: you do not own any other open locker.");
    expect(el(alone, "team-delete-move").hidden).toBe(true);
  });

  it("shows the menu of lockers only for the move, and says what the picked choice does to the notes", async () => {
    const h = await open();
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    const now = () => [el(h, "team-delete-move").hidden, el(h, "team-delete-note").textContent];
    expect(now()).toEqual([true, ""]);
    el(h, "team-delete-target").value = "ws-c";
    pick(h, 0);
    expect(now()).toEqual([false, "Every memory in it moves to Studio."]);
    pick(h, 1);
    expect(now()).toEqual([true, "Each memory goes to the My Locker of its author, or to yours."]);
  });

  it("sends the right body for each choice", async () => {
    for (const [i, expected] of [
      [0, { team: "ws-b", to: "team", target: "ws-c", confirmName: "Design Team" }],
      [1, { team: "ws-b", to: "authors", confirmName: "Design Team" }],
    ] as const) {
      const h = await open({ routes: { "POST /team/delete": { body: { ok: true, status: "deleted", moved: 3 } } } });
      h.ctx.openTeamPane("ws-b");
      h.ctx.openTeamDelete();
      el(h, "team-delete-target").value = "ws-c";
      pick(h, i);
      type(h, "Design Team");
      await h.ctx.runConfirmAction();
      expect(deletes(h)).toEqual([["/team/delete", expected]]);
    }
  });

  it("202 then 200: shows the progress and the way out, keeps asking until deleted, then toasts and reloads without the team", async () => {
    const answers = [
      { status: 202, body: { ok: true, status: "deleting", remaining: 40 } },
      { status: 202, body: { ok: true, status: "deleting", remaining: 0 } }, // history is still being cleaned
      { status: 200, body: { ok: true, status: "deleted", moved: 41 } },
    ];
    const seenLabels: string[] = [];
    const seenNotes: string[] = [];
    const h: any = await open({
      routes: {
        "POST /team/delete": () => answers.shift()!,
        "POST /team/delete/continue": () => {
          seenLabels.push(accept(h).textContent);
          seenNotes.push(el(h, "team-delete-note").textContent);
          if (answers.length === 1) h.world.teams = h.world.teams.filter((x: Team) => x.id !== "ws-b");
          return answers.shift()!;
        },
      },
    });
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    pick(h, 1);
    type(h, "Design Team");
    await h.ctx.runConfirmAction();
    await drain();
    expect(deletes(h).map((c: any) => c[0])).toEqual(["/team/delete", "/team/delete/continue", "/team/delete/continue"]);
    expect(deletes(h)[1][1]).toEqual({ team: "ws-b" });
    expect(seenLabels).toEqual(["Moving memories: 40 left", "Moving memories: 0 left"]);
    expect(seenNotes[0]).toBe("You can close this. If you do, it keeps going on its own in the background and finishes later.");
    expect(el(h, "confirm-dialog").classList.contains("open")).toBe(false);
    expect(h.toastHtml()).toContain("Locker deleted. 41 memories moved.");
    expect(h.run("teamWorkspaces.map((x) => x.id).join()")).toBe("ws-a,ws-c");
    expect(h.run("teamPicked")).not.toBe("ws-b");
  });

  it("calls continue again after a server error, with the claim already landed", async () => {
    const answers = [{ status: 500, body: {} }, { status: 502, body: {} }, { status: 200, body: { ok: true, status: "deleted", moved: 2 } }];
    const h = await open({
      routes: {
        "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 2 } },
        "POST /team/delete/continue": () => answers.shift()!,
      },
    });
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    pick(h, 1);
    type(h, "Design Team");
    await h.ctx.runConfirmAction();
    await drain();
    expect(deletes(h).filter((c: any) => c[0] === "/team/delete/continue").length).toBe(3);
    expect(h.toastHtml()).toContain("Locker deleted. 2 memories moved.");
  });

  it("shows the server's message when an integration still saves into the team, and lets them try again", async () => {
    const message = "An integration saves into this team. Move it to another team first: Calendar.";
    const h = await open({ routes: { "POST /team/delete": { status: 409, body: { ok: false, error: message } } } });
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    pick(h, 1);
    type(h, "Design Team");
    await h.ctx.runConfirmAction();
    expect(el(h, "team-delete-error").textContent).toBe(message);
    expect(el(h, "confirm-dialog").classList.contains("open")).toBe(true);
    expect(accept(h).disabled).toBe(false);
    expect(deletes(h).length).toBe(1);
  });
});

/** Start a deletion into "authors" and let it run. */
async function run(h: any) {
  h.ctx.openTeamPane("ws-b");
  h.ctx.openTeamDelete();
  pick(h, 1);
  type(h, "Design Team");
  await h.ctx.runConfirmAction();
  await drain();
}
const continues = (h: any) => deletes(h).filter((c: any) => c[0] === "/team/delete/continue").length;
const sheetOpen = (h: any) => el(h, "confirm-dialog").classList.contains("open");

describe("keyboard", () => {
  it("Tab reaches the picker and the name field, in visual order, and skips what is disabled", async () => {
    const h: any = await open();
    h.ctx.document.querySelectorAll = () => [
      { style: { display: "none" }, querySelectorAll: () => [el(h, "backup-key")] },
      { style: { display: el(h, "team-delete-extra").style.display }, querySelectorAll: () => [el(h, "team-delete-target"), el(h, "team-delete-name")] },
    ];
    h.ctx.openTeamPane("ws-b");
    h.ctx.openTeamDelete();
    const order = () => h.ctx.confirmFocusables();
    const [toTeam, toAuthors] = h.run("confirmChoice.radios");
    pick(h, 0);
    el(h, "team-delete-target").value = "ws-c";
    expect(order()).toEqual([toTeam, el(h, "team-delete-target"), el(h, "team-delete-name"), el(h, "confirm-cancel-btn")]);
    type(h, "Design Team");
    expect(order()).toEqual([toTeam, el(h, "team-delete-target"), el(h, "team-delete-name"), el(h, "confirm-cancel-btn"), accept(h)]);
    pick(h, 1);
    expect(order()).toEqual([toAuthors, el(h, "team-delete-name"), el(h, "confirm-cancel-btn"), accept(h)]);
    h.ctx.closeConfirm();
    expect(order()).not.toContain(el(h, "team-delete-name")); // hidden again with the sheet
  });
});

describe("draining", () => {
  it("stops asking when remaining has not dropped for ten answers, and says it keeps going in the background", async () => {
    const h: any = await open({ routes: { "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 5 } }, "POST /team/delete/continue": { status: 202, body: { ok: true, status: "deleting", remaining: 5 } } } });
    await run(h);
    expect(continues(h)).toBe(10);
    expect(sheetOpen(h)).toBe(false);
    expect(h.toastHtml()).toContain("It keeps going on its own in the background and finishes later.");
  });

  it("keeps asking past ten answers while remaining is 0, the history clean-up, until deleted", async () => {
    let n = 0;
    const h: any = await open({
      routes: {
        "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 0 } },
        "POST /team/delete/continue": () => (++n < 15
          ? { status: 202, body: { ok: true, status: "deleting", remaining: 0 } }
          : { status: 200, body: { ok: true, status: "deleted", moved: 3 } }),
      },
    });
    await run(h);
    expect(continues(h)).toBe(15);
    expect(h.toastHtml()).toContain("Locker deleted. 3 memories moved.");
  });

  it("stops asking after sixty answers in a row at remaining 0, and says it keeps going in the background", async () => {
    const zero = { status: 202, body: { ok: true, status: "deleting", remaining: 0 } };
    const h: any = await open({ routes: { "POST /team/delete": zero, "POST /team/delete/continue": zero } });
    await run(h);
    expect(continues(h)).toBe(59); // the claim's own answer is the first of the sixty
    expect(sheetOpen(h)).toBe(false);
    expect(h.toastHtml()).toContain("It keeps going on its own in the background and finishes later.");
  });

  it("gives up after eight server errors in a row, with the claim landed", async () => {
    const h: any = await open({ routes: { "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 5 } }, "POST /team/delete/continue": { status: 500, body: {} } } });
    await run(h);
    expect(continues(h)).toBe(8);
    expect(sheetOpen(h)).toBe(false);
    expect(h.toastHtml()).toContain("It keeps going on its own in the background and finishes later.");
  });

  it("retries a 429, but a 401 on continue closes the sheet and never posts the claim again", async () => {
    const limited = [{ status: 429, body: {} }, { status: 200, body: { ok: true, status: "deleted", moved: 1 } }];
    const a: any = await open({ routes: { "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 1 } }, "POST /team/delete/continue": () => limited.shift()! } });
    await run(a);
    expect(a.toastHtml()).toContain("Locker deleted. 1 memories moved.");

    const b: any = await open({ routes: { "POST /team/delete": { status: 202, body: { ok: true, status: "deleting", remaining: 1 } }, "POST /team/delete/continue": { status: 401, body: { ok: false, error: "Sign in" } } } });
    await run(b);
    expect(continues(b)).toBe(1);
    expect(deletes(b).filter((c: any) => c[0] === "/team/delete").length).toBe(1);
    expect(sheetOpen(b)).toBe(false);
    expect(b.toastHtml()).toContain("It keeps going on its own in the background and finishes later.");
  });

  it("a 5xx on the first call that did claim the team goes on draining; one that did not shows the failure", async () => {
    const gone: any = await open({
      routes: {
        "POST /team/delete": () => { gone.world.teams = gone.world.teams.filter((x: Team) => x.id !== "ws-b"); return { status: 500, body: {} }; },
        "POST /team/delete/continue": { status: 200, body: { ok: true, status: "deleted", moved: 4 } },
      },
    });
    await run(gone);
    expect(continues(gone)).toBe(1);
    expect(gone.toastHtml()).toContain("Locker deleted. 4 memories moved.");

    const kept: any = await open({ routes: { "POST /team/delete": { status: 500, body: {} } } });
    await run(kept);
    expect(continues(kept)).toBe(0);
    expect(sheetOpen(kept)).toBe(true);
    expect(accept(kept).disabled).toBe(false);
    expect(el(kept, "team-delete-error").textContent).not.toBe("");
  });

  it("a 5xx that did claim the team, answered after another team's sheet opened, leaves that sheet's name field usable", async () => {
    const h: any = await open({
      routes: {
        "POST /team/delete": () => {
          h.world.teams = h.world.teams.filter((x: Team) => x.id !== "ws-b");
          h.ctx.closeConfirm();
          h.ctx.openTeamPane("ws-c");
          h.ctx.openTeamDelete();
          return { status: 500, body: {} };
        },
        "POST /team/delete/continue": { status: 200, body: { ok: true, status: "deleted", moved: 1 } },
      },
    });
    await run(h);
    expect(continues(h)).toBe(1);
    expect(el(h, "confirm-title").textContent).toBe("Delete Studio?");
    expect(el(h, "team-delete-name").disabled).toBe(false);
  });

  it("an answer that arrives after the sheet was closed leaves the next sheet alone", async () => {
    const h: any = await open({
      routes: {
        "POST /team/delete": () => {
          h.ctx.closeConfirm();
          h.ctx.openTeamDelete(); // another sheet, for the same team, not yet picked
          return { status: 400, body: { ok: false, error: "Type the team's name exactly to delete it." } };
        },
      },
    });
    await run(h);
    expect(sheetOpen(h)).toBe(true);
    expect(accept(h).disabled).toBe(true);
    expect(el(h, "team-delete-error").textContent).toBe("");
  });
});

describe("in Italian", () => {
  it("has every string, and none is the English one", async () => {
    const en = await open();
    const it = await open({ locale: "it" });
    const keys = ["button", "title", "body", "toTeam", "toTeamNone", "toAuthors", "teamNote", "willMove", "willReturn", "authorsNote", "targetLabel", "typeName", "action", "starting", "moving", "closeNote", "later", "done"];
    for (const key of keys) {
      const italian = it.ctx.t(`teamDelete.${key}`, { team: "X", name: "X", locker: "X", remaining: 1, moved: 1 });
      expect(italian, key).not.toBe(`teamDelete.${key}`);
      expect(italian, key).not.toBe(en.ctx.t(`teamDelete.${key}`, { team: "X", name: "X", remaining: 1, moved: 1 }));
    }
  });
});
