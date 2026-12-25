/**
 * "Save anyway?": the one question for every write that puts a card, account or ID number in a shared locker.
 * The Worker decides (409 `sensitive_warning`), and the same call with the ID of the locker it names is the yes.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";
import { aiSkills, skillsFake } from "./_skills-fake";
import { realNodes } from "./_mini-dom";

const TEAMS = [{ id: "ws-all", name: "Quillberry Toys", memberCount: 4, root: true, role: "owner", mode: "open" }, { id: "ws-shop", name: "Shop", memberCount: 2, role: "owner", mode: "open" }];
const NUMBER = "4111 1111 1111 1111";
const warning = (kind = "payment_card", team?: unknown): Reply => ({ status: 409, body: { ok: false, code: "sensitive_warning", kind, ...(team ? { team } : {}), error: `It has ${NUMBER} in it` } });

async function page(answer: (r: Sent) => Reply | undefined | Promise<Reply | undefined>, locale?: "en" | "it") {
  const d = await bootDashboard({
    locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => (await answer(r)) ?? (r.path === "/team/workspaces" ? { body: { ok: true, teams: TEAMS, admin: true } } : r.path === "/health" ? { body: { ok: true, team: true } } : { body: { ok: true } }),
  });
  await settle();
  return {
    ...d,
    asked: () => (d.el("confirm-dialog").classList.contains("open") ? `${d.el("confirm-title").textContent} ${d.el("confirm-body").textContent} [${d.el("confirm-accept-btn").textContent}]` : ""),
    bodies: (path: string) => d.sent.filter((r) => r.path === path && r.method !== "GET").map((r) => r.body),
  };
}
const SHOP = { id: "ws-shop", name: "Shop" };
/** Warns until the yes names the locker. */
const warns = (path: string, kind?: string, team: any = SHOP) => (r: Sent) => (r.path === path && r.method !== "GET" && r.body.confirm_sensitive !== team.id ? warning(kind, team) : undefined);

describe("one write", () => {
  it("names the kind and the locker, never the number, and sends the same call again on a yes", async () => {
    const d = await page(warns("/capture"));
    const saving = d.ctx.apiCapture(`Pay with ${NUMBER}`, [], undefined, "company", undefined, "ws-shop");
    await settle();
    expect(d.asked()).toBe("Save anyway? This looks like it has a payment card number in it. Everyone who can open Shop will be able to read it. [Save anyway]");
    expect(d.asked()).not.toContain("4111");
    await d.confirm();
    expect(await saving).toEqual({ ok: true });
    const [first, second] = d.bodies("/capture");
    expect(second).toEqual({ ...first, confirm_sensitive: "ws-shop" });
    expect(d.asked()).toBe("");
  });

  it("a no sends nothing more, and the caller is refused in words, not with a conflict", async () => {
    const d = await page(warns("/capture", "iban"));
    const saving = d.ctx.fetch(`${ORIGIN}/capture`, { method: "POST", body: JSON.stringify({ team: "ws-shop" }) });
    await settle();
    d.ctx.closeConfirm();
    const res = await saving;
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ ok: false, code: "sensitive_declined", error: "Not done, because you did not confirm it." });
    expect(d.bodies("/capture")).toHaveLength(1);
  });

  it("the Worker's own word for the locker wins, and it can be without a name", async () => {
    for (const [team, name] of [[{ id: "ws-all", name: "" }, "Company Locker"], [{ id: "ws-shop", name: "Old" }, "Shop"], [{ id: "ws-gone", name: "" }, "the shared locker"]] as const) {
      const d = await page(warns("/undo", "something_new", team));
      const undoing = d.ctx.apiUndo("m1");
      await settle();
      expect(d.asked()).toContain(`has a card, account or ID number in it. Everyone who can open ${name} `);
      d.ctx.closeConfirm();
      await undoing;
    }
  });

  it("went to another locker by the time of the yes: asks again with that one's name, and a no there saves nothing", async () => {
    for (const again of [true, false]) {
      let asked = 0;
      const d = await page((r) => {
        if (r.path !== "/undo") return undefined;
        const team = asked++ ? { id: "ws-all", name: "Quillberry Toys" } : SHOP;
        return r.body.confirm_sensitive === team.id ? undefined : warning("iban", team);
      });
      const undoing = d.ctx.apiUndo("m1");
      await settle();
      expect(d.asked()).toContain("Everyone who can open Shop ");
      await d.confirm();
      await settle();
      expect([d.asked(), d.bodies("/undo").length]).toEqual([expect.stringContaining("Everyone who can open Company Locker "), 2]);
      if (again) await d.confirm();
      else d.ctx.closeConfirm();
      expect((await undoing).ok).toBe(again);
      expect(d.bodies("/undo").map((b) => b.confirm_sensitive)).toEqual([undefined, "ws-shop", ...(again ? ["ws-all"] : [])]);
    }
  });

  it("nobody else is asked when somebody signs out before the warning is there", async () => {
    let answer = (_: Reply) => {};
    const d = await page((r) => (r.path === "/undo" ? new Promise<Reply>((done) => { answer = done; }) : undefined));
    const undoing = d.ctx.apiUndo("m1");
    await settle();
    d.run("startOver()");
    answer(warning("iban", SHOP));
    expect((await undoing).ok).toBe(false);
    expect([d.asked(), d.bodies("/undo").length]).toEqual(["", 1]);
  });

  it("leaves every other answer alone, a conflict too", async () => {
    const d = await page((r) => (r.path === "/update" ? { status: 409, body: { ok: false, code: "changed" } } : undefined));
    const res = await d.ctx.fetch(`${ORIGIN}/update`, { method: "POST", body: "{}" });
    expect([res.status, await res.json(), d.asked()]).toEqual([409, { ok: false, code: "changed" }, ""]);
  });

  it("speaks Italian", async () => {
    const d = await page(warns("/share", "codice_fiscale"), "it");
    const sharing = d.ctx.apiShare("m1", "company", "ws-shop");
    await settle();
    expect(d.asked()).toBe("Salvare comunque? Sembra che qui ci sia un codice fiscale italiano. Potrà leggerlo chiunque possa aprire Shop. [Salva comunque]");
    d.ctx.closeConfirm();
    expect((await sharing).error).toBe("Non fatto, perché non hai confermato.");
  });
});

describe("asked from inside another question", () => {
  const answers = (path: string) => (r: Sent) => warns(path, undefined, { id: "ws-shop", name: "Shop" })(r) ?? (r.path === path ? { body: { ok: true, status: "shared", fromWorkspaceId: "me" } } : undefined);

  async function moving() {
    const d = await page(answers("/share"));
    await d.ctx.openMove("m1", "personal", false);
    d.run(`confirmChoice = { ...(confirmChoice || {}), value: "ws-shop" }`);
    void d.confirm();
    await settle();
    expect(d.asked()).toContain("Everyone who can open Shop ");
    return d;
  }

  it("a yes finishes the move and closes both", async () => {
    const d = await moving();
    await d.confirm();
    await settle();
    expect(d.bodies("/share").map((b) => b.confirm_sensitive)).toEqual([undefined, "ws-shop"]);
    expect(d.toasts.at(-1)!.message).toContain("Shop");
    expect(d.asked()).toBe("");
  });

  it("a no moves nothing and says why", async () => {
    const d = await moving();
    d.ctx.closeConfirm();
    await settle();
    expect(d.bodies("/share")).toHaveLength(1);
    expect(d.toasts.at(-1)!.message).toContain("you did not confirm it");
    expect(d.asked()).toBe("");
  });

  it("restoring from the trash: a no is not mistaken for a conflict, and a yes puts it back", async () => {
    const d = await page(answers("/restore"));
    const no = d.ctx.performTrashRestore({ id: "m1" });
    await settle();
    d.ctx.closeConfirm();
    await no;
    expect(d.toasts.at(-1)!.message).toContain("you did not confirm it");
    const yes = d.ctx.performTrashRestore({ id: "m1" });
    await settle();
    await d.confirm();
    await yes;
    expect(d.bodies("/restore").map((b) => b.confirm_sensitive)).toEqual([undefined, undefined, "ws-shop"]);
  });
});

describe("many at once", () => {
  /** m1 and m3 have something in them. */
  const some = (path: string) => (r: Sent) => (r.path === path && r.method === "POST" && r.body.id !== "m2" && !r.body.confirm_sensitive ? warning(r.body.id === "m1" ? "payment_card" : "us_ssn", SHOP)
    : r.path === path && r.method === "POST" ? { body: { ok: true, status: "shared", fromWorkspaceId: "me" } } : undefined);
  async function move() {
    const d = await page(some("/share"));
    d.run(`renderedEntries = ["m1","m2","m3"].map((id) => ({ id, content: "Memory " + id, workspace: "personal", tags: [] })); for (const e of renderedEntries) selectedMemoryIds.add(e.id)`);
    await d.ctx.confirmBulkMove();
    d.run(`confirmChoice = { ...(confirmChoice || {}), value: "ws-shop" }`);
    void d.confirm();
    await settle();
    await settle();
    return d;
  }

  it("moving asks once for all of them, after the rest has moved", async () => {
    const d = await move();
    expect(d.bodies("/share").map((b) => b.id)).toEqual(["m1", "m2", "m3"]);
    expect(d.asked()).toContain("2 memories look like they have private numbers in them: a payment card number, a US Social Security number. Everyone who can open Shop ");
    await d.confirm();
    await settle();
    expect(d.bodies("/share").slice(3)).toEqual(["m1", "m3"].map((id) => ({ id, workspace: "company", team: "ws-shop", confirm_sensitive: "ws-shop" })));
    expect(d.toasts.at(-1)!.message).toContain("3 moved to Shop");
  });

  it("a no leaves those where they were, and says why", async () => {
    const d = await move();
    d.ctx.closeConfirm();
    await settle();
    expect(d.bodies("/share")).toHaveLength(3);
    expect(d.toasts.at(-1)!.message).toContain("1 moved to Shop");
    expect(d.toasts.at(-1)!.message).toContain("you did not confirm it");
    expect(d.run("[...selectedMemoryIds].join()")).toBe("m1,m3");
  });

  it("one of many that went to another locker since is asked about again, by its name", async () => {
    const d = await page((r) => {
      if (r.path !== "/undo" || r.body.id === "m2") return undefined;
      const now = r.body.id === "m3" && d.bodies("/undo").length > 3 ? { id: "ws-all", name: "Quillberry Toys" } : SHOP;
      return r.body.confirm_sensitive === now.id ? undefined : warning("iban", now);
    });
    const undoing = d.ctx.undoMany(["m1", "m2", "m3"]);
    await settle();
    await d.confirm();
    await settle();
    expect(d.asked()).toContain("Everyone who can open Company Locker ");
    d.ctx.closeConfirm();
    expect(await undoing).toEqual({ succeeded: 2, total: 3 });
  });

  it("undoing many asks once too", async () => {
    const d = await page(some("/undo"));
    const undoing = d.ctx.undoMany(["m1", "m2", "m3"]);
    await settle();
    expect(d.asked()).toContain("2 memories");
    await d.confirm();
    expect(await undoing).toEqual({ succeeded: 3, total: 3 });
    expect(d.bodies("/undo").slice(3).map((b) => [b.id, b.confirm_sensitive])).toEqual([["m1", "ws-shop"], ["m3", "ws-shop"]]);
  });
});

it("a skill draft that is saved and then published asks once", async () => {
  const fake = skillsFake(aiSkills());
  const d = await page(async (r) => {
    if (r.path === "/skills/count/versions/2" && r.method === "PUT" && r.body.confirm_sensitive !== "ws-shop") return warning("payment_card", SHOP);
    if (r.path.endsWith("/publish") && r.body.confirm_sensitive !== "ws-shop") return warning("payment_card", SHOP);
    const now: any = await fake.answer("GET", "/skills/count", undefined, false);
    if (r.method === "PUT") return { body: { ...now.body, my_draft: { ...now.body.my_draft, description: r.body.description, text: r.body.text, hash: "h2" } } };
    return r.path.endsWith("/publish") ? now : fake.answer(r.method, r.path, r.body, false);
  });
  realNodes(d.ctx, ["skills-body", "review-skills"]);
  d.ctx.switchTab("skills");
  await settle();
  d.run(`skillForm = { skill: { id: "count" }, draft: 2, base: 1, hash: "h", name: "count-the-stock", description: "Now", text: "1. Go", place: "ws-shop" }`);
  void d.ctx.saveSkill("publish");
  await settle();
  expect(d.asked()).toContain("Save anyway?");
  await d.confirm();
  await settle();
  const writes = d.sent.filter((r) => r.path.startsWith("/skills/count/versions") && r.method !== "GET");
  expect(writes.map((r) => [r.method, r.body.confirm_sensitive])).toEqual([["PUT", undefined], ["PUT", "ws-shop"], ["POST", "ws-shop"]]);
  expect(d.asked()).toBe("");
});

it("no script reaches the Worker past the wrapped fetch", () => {
  const dir = resolve(import.meta.dirname, "../../public/js");
  const past = readdirSync(dir).filter((f) => f.endsWith(".js") && /XMLHttpRequest|sendBeacon/.test(readFileSync(resolve(dir, f), "utf8")));
  expect(past).toEqual([]);
});
