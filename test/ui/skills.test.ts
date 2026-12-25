/** The Skills screen and the skills on the Review screen, against a fake of the /skills routes. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FINDING_KINDS, showInvisible, SKILL_WARN_ABOVE_LINES, toSkillMd } from "../../src/skills/skill-md";
import { bootDashboard, HTML, ORIGIN, settle, type Sent } from "./_dashboard-harness";
import { realNodes } from "./_mini-dom";
import { aiSkills, demoSkills, ME, SKILL_FILE, skillsFake, TEAMS, type Answered, type S } from "./_skills-fake";

async function page(o: { skills?: S[]; locale?: "en" | "it"; extra?: (r: Sent) => Answered | undefined | Promise<Answered | undefined> } = {}) {
  const fake = skillsFake(o.skills);
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => (await o.extra?.(r)) ?? fake.answer(r.method, r.path, r.body, r.url.includes("archived=1")),
  });
  await settle();
  const $ = realNodes(d.ctx, ["skills-body", "review-skills"]);
  const click = async (id: string) => { await $(id).fire("click"); await settle(); };
  const type = async (id: string, text: string) => { $(id).value = text; $(id).selectionStart = text.length; await $(id).fire("input"); };
  const go = async (tab: string) => { d.ctx.switchTab(tab); await settle(); };
  const show = async (id: string) => { await go("skills"); await click(`skill-row-${id}`); };
  return {
    ...d, fake, $, click, type, go, show,
    seen: () => $("skills-body").seen.replace(/\s+/g, " "),
    review: () => $("review-skills").seen.replace(/\s+/g, " "),
    submit: async (id: string) => { await $(id).fire("submit"); await settle(); },
    writes: () => d.sent.filter((r) => r.path.startsWith("/skills") && r.method !== "GET"),
    said: () => d.toasts.at(-1)?.message,
    focused: () => d.ctx.document.activeElement?.id,
    choose: async (file: string, size = file.length) => { $("skill-file").files = [{ size, text: async () => file }]; await $("skill-file").fire("change"); await settle(); },
  };
}
const rows = (d: any) => d.$("skills-body").all().filter((el: any) => el.id.startsWith("skill-row-")).map((el: any) => el.id.slice(10));

describe("the list", () => {
  it("has a tab in both menus and shows each skill with its locker, author and state", async () => {
    for (const id of ["sb-tab-skills", "tab-skills"]) expect(HTML).toContain(`id="${id}" data-onclick="switchTab('skills')"`);
    const d = await page();
    await d.go("skills");
    expect(rows(d)).toEqual(["repair", "oil", "boats", "week", "drop-test", "page", "offer", "note"]);
    const text = d.seen();
    for (const part of ["answer-a-repair-request", "Shop and orders", "Suki Fernhill", "Change is waiting", "Published, off for you", "Waiting for approval", "Draft"]) expect(text).toContain(part);
    expect(text).not.toContain("pack-for-the-spring-fair");
  });

  it("searches names, uses and people, filters by locker, and says when nothing fits", async () => {
    const d = await page();
    await d.go("skills");
    await d.type("skill-search", "repair request");
    expect(rows(d)).toEqual(["repair"]);
    await d.type("skill-search", "zzz");
    expect(d.seen()).toContain("No skill fits");
    await d.type("skill-search", "");
    d.$("skill-filter").value = "team:ws-workshop";
    await d.$("skill-filter").fire("change");
    expect(rows(d)).toEqual(["oil", "drop-test"]);
  });

  it("switches a skill off for this person only, and puts the switch back when that fails", async () => {
    let fail = false;
    const d = await page({ extra: (r) => (fail && r.path.endsWith("/off") ? { status: 500, body: { ok: false, error: "Not now." } } : undefined) });
    await d.go("skills");
    const flip = async (on: boolean) => { d.$("skill-switch-page").checked = on; await d.$("skill-switch-page").fire("change"); await settle(); };
    await flip(false);
    expect(d.writes().map((r) => [r.path, r.body])).toEqual([["/skills/page/off", { off: true }]]);
    expect(d.said()).toBe("Off for your AI apps");
    expect(d.focused()).toBe("skill-switch-page");
    fail = true;
    await flip(true);
    expect(d.$("skill-switch-page").checked).toBe(false);
    expect(d.said()).toBe("Not now.");
  });

  it("starts empty with an example that fills the form", async () => {
    const d = await page({ skills: [] });
    await d.go("skills");
    expect(d.seen()).toContain("Write it once, and every AI app knows how");
    await d.click("skill-example");
    expect(d.$("skill-name").value).toBe("close-the-cabin-for-winter");
    expect(d.$("skill-text").value).toContain("drain the pipes");
  });

  it("says when it cannot be read, and asks again", async () => {
    let down = true;
    const d = await page({ extra: (r) => (down && r.path === "/skills" ? { status: 503, body: { ok: false } } : undefined) });
    await d.go("skills");
    expect(d.seen()).toContain("could not be loaded");
    down = false;
    await d.click("skills-retry");
    expect(rows(d)).toHaveLength(8);
  });

  it("shows the archived ones when asked, and restores one", async () => {
    const d = await page();
    await d.go("skills");
    await d.click("skills-archived-toggle");
    expect(d.seen()).toContain("pack-for-the-spring-fair");
    await d.click("skill-row-fair");
    expect(d.seen()).toContain("No AI app can use it");
    await d.click("skill-restore");
    expect(d.fake.one("fair").archived).toBe(false);
    expect(d.said()).toBe("Restored");
  });
});

describe("one skill", () => {
  it("shows who wrote and approved it, the steps, and what changed since an earlier version", async () => {
    const d = await page();
    await d.show("page");
    for (const part of ["write-a-product-page", "Bram Oster", ME, "Stay under 120 words", "Earlier versions"]) expect(d.seen()).toContain(part);
    expect(d.focused()).toBe("skill-title");
    await d.click("skill-compare-2");
    expect(d.seen()).toMatch(/From version 2 to version 3: .*Added: .*we repair every toy/);
    // Read again with nothing new: what is unfolded stays unfolded.
    await d.ctx.refreshAll();
    expect(d.seen()).toContain("From version 2 to version 3:");
  });

  it("says that nobody else could approve what was published alone", async () => {
    const d = await page();
    await d.show("boats");
    expect(d.seen()).toContain("the only one who could");
  });

  it("keeps the version in use while a change waits, and offers no second change", async () => {
    const d = await page();
    await d.show("repair");
    expect(d.seen()).toContain("Version 4 by Suki Fernhill is waiting for approval. Version 3 stays in use until then.");
    expect(() => d.$("skill-change")).toThrow();
    await d.click("skill-review");
    expect(d.run("currentTab")).toBe("review");
    expect(d.review()).toContain("Suki Fernhill wants to change a skill in Shop and orders");
  });

  it("says that a change waits also to those who may not read it", async () => {
    const skills = demoSkills();
    const d = await page({ skills, extra: async (r) => {
      if (r.method !== "GET" || r.path !== "/skills/repair") return undefined;
      const { body } = await skillsFake(skills).answer("GET", "/skills/repair");
      return { body: { ...body, waiting: null, waiting_for_me: false, findings: [] } };
    } });
    await d.show("repair");
    expect(d.seen()).toContain("A change is waiting for approval. Version 3 stays in use until then.");
    expect(() => d.$("skill-review")).toThrow();
  });

  it("lets the author withdraw, and names who can approve", async () => {
    const d = await page();
    await d.show("week");
    expect(d.seen()).toContain("Bram Oster can approve it.");
    await d.click("skill-withdraw");
    expect(d.writes().at(-1)!.path).toBe("/skills/week/versions/1/withdraw");
    expect(d.seen()).toContain("Version 1 is a draft");
  });

  it.each([["week", "skill-withdraw", "waiting"], ["offer", "skill-discard", "draft"]])("does nothing to a text that came under the same number since the page was drawn: %s", async (id, button, state) => {
    const d = await page();
    await d.show(id);
    const act = async () => { await d.click(button); if (button === "skill-discard") await d.confirm(); };
    d.fake.one(id).versions[0].text = "1. Another text.";
    await act();
    expect(d.fake.one(id).versions).toMatchObject([{ state, text: "1. Another text." }]);
    expect(d.writes()).toHaveLength(1);
    expect(d.said()).toContain("This skill has changed meanwhile");
    expect(d.seen()).toContain("1. Another text.");
    await act();
    expect(d.writes()).toHaveLength(2);
    expect(d.fake.skills.find((s) => s.id === id)?.versions[0].state).toBe(state === "waiting" ? "draft" : undefined);
  });

  it("asks once before it archives", async () => {
    const d = await page();
    await d.show("page");
    await d.click("skill-archive");
    expect(d.writes()).toEqual([]);
    expect(d.el("confirm-title").textContent).toBe("Archive write-a-product-page?");
    await d.confirm();
    expect(d.fake.one("page").archived).toBe(true);
    expect(rows(d)).not.toContain("page");
    expect(d.focused()).not.toBe("skill-row-page");
  });

  it("uses an earlier version again, from the version that is in use", async () => {
    const d = await page();
    await d.show("boats");
    await d.click("skill-again-1");
    expect(d.writes().at(-1)).toMatchObject({ path: "/skills/boats/versions", body: { base_version: 2, action: "publish", text: expect.stringContaining("Wrap each boat.") } });
    expect(d.seen()).toContain("Version 3");
  });

  it("copies the text that was on screen, and shows the skill again when it has changed", async () => {
    const d = await page();
    await d.show("page");
    await d.click("skill-copy");
    d.$("skill-place").value = "team:ws-shop";
    await d.$("skill-place").fire("change");
    d.fake.one("page").versions[0].text = "1. Something else.";
    await d.submit("skill-copy-form");
    expect(d.writes().at(-1)!.body).toMatchObject({ locker: { kind: "team", team_id: "ws-shop" }, name: "write-a-product-page", hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(d.said()).toContain("has just changed");
    expect(d.seen()).toContain("1. Something else.");
    await d.click("skill-copy");
    await d.submit("skill-copy-form");
    expect(d.said()).toBe("Published");
    expect(d.fake.skills.at(-1)).toMatchObject({ name: "write-a-product-page", place: "personal" });
  });

  it("says that a name is taken without leaving the copy", async () => {
    const d = await page();
    await d.show("page");
    await d.click("skill-copy");
    await d.type("skill-name", "Write my Friday note");
    await d.submit("skill-copy-form");
    expect(d.$("skill-error").textContent).toBe("This name is taken in this locker. Archived skills and drafts keep their names too.");
    expect(d.focused()).toBe("skill-name");
  });

  it("asks before it discards a draft, and goes back to the list when nothing is left", async () => {
    const d = await page();
    await d.show("offer");
    await d.click("skill-discard");
    expect(d.writes()).toEqual([]);
    expect(d.el("confirm-body").textContent).toContain("This cannot be undone. The skill has no other version");
    await d.confirm();
    expect(d.writes().map((r) => `${r.method} ${r.path}`)).toEqual(["DELETE /skills/offer/draft"]);
    expect(d.said()).toBe("Draft discarded");
    expect(rows(d)).not.toContain("offer");
    expect(d.focused()).not.toBe("skill-row-offer");

    await d.show("boats");
    await d.click("skill-change");
    await d.type("skill-text", "1. Not yet.");
    await d.click("skill-draft");
    await d.click("skill-discard");
    expect(d.el("confirm-body").textContent).toBe("This cannot be undone. The other versions stay.");
    await d.confirm();
    expect(d.seen()).toContain("Wrap each boat in paper");
    expect(() => d.$("skill-discard")).toThrow();
    await d.click("skill-change");
    expect(d.$("skill-text").value).not.toContain("Not yet");
  });

  it.each(["en", "it"] as const)("has a sentence of its own for every refusal with a code (%s)", async (locale) => {
    const d = await page({ locale });
    const said = ["changed", "archived", "full", "name_taken", "not_published", "sign_in"].map((code) => d.ctx.skillFailure({ data: { code, error: "server" } }));
    expect(new Set(said).size).toBe(6);
    for (const text of said) expect(text).not.toMatch(/^server|^skills\./);
    expect(d.ctx.skillFailure({ data: { code: "else", error: "server" } })).toBe("server");
  });

  it("only reads for somebody signed in with a token", async () => {
    // As the Worker answers a token: no draft, and of what waits only that it does.
    const d = await page();
    const { skills } = (await d.fake.answer("GET", "/skills")).body;
    const inUse = skills.filter((s: any) => s.version !== null).map((s: any) => ({ ...s, waiting_for_me: false, waiting_mine: false }));
    const reading = await page({ extra: async (r) => {
      if (r.path === "/skills") return { body: { ok: true, skills: inUse, lockers: [] } };
      if (r.path !== "/skills/repair" && r.path !== "/skills/repair/versions") return undefined;
      const { body } = await d.fake.answer("GET", r.path);
      return { body: body.versions ? { ok: true, versions: body.versions.filter((v: any) => ["published", "replaced"].includes(v.state)) }
        : { ...body, waiting: null, my_draft: null, waiting_for_me: false, waiting_mine: false, findings: [], may: { edit: false, approve: false, publish_alone: false, needs_sign_in: false, archive: false } } };
    } });
    await reading.go("skills");
    expect(reading.seen()).toContain("With this sign-in you can only read published skills. To see your drafts and what waits for approval");
    expect(reading.el("skills-actions").hidden).toBe(true);
    expect(reading.$("skill-switch-page").disabled).toBe(true);
    expect(rows(reading)).not.toContain("offer");
    // Somebody who can neither see that change nor decide about it is not told of it in the list.
    expect(reading.seen()).not.toContain("Change is waiting");
    await reading.click("skill-row-repair");
    expect(reading.seen()).toContain("A change is waiting for approval. Version 3 stays in use until then.");
    for (const id of ["skill-review", "skill-change", "skill-withdraw", "skill-discard"]) expect(() => reading.$(id), id).toThrow();
  });
});

describe("writing", () => {
  it("shows the name as it is saved, and what is missing", async () => {
    const d = await page();
    await d.go("skills");
    d.ctx.startSkillForm();
    await d.submit("skill-form");
    expect(d.$("skill-error").textContent).toBe("Give the skill a name.");
    await d.type("skill-name", "Réparer: a  Toy!");
    expect(d.$("skill-slug").textContent).toBe("It is saved as reparer-a-toy");
    await d.submit("skill-form");
    expect(d.$("skill-error").textContent).toBe("Say when an AI app should use it.");
    await d.type("skill-use", "Somebody asks.");
    await d.submit("skill-form");
    expect(d.$("skill-error").textContent).toBe("Write at least one step.");
    await d.type("skill-text", "x".repeat(32 * 1024 + 1));
    await d.submit("skill-form");
    expect(d.$("skill-error").textContent).toContain("32 KB");
    expect(d.writes()).toEqual([]);
  });

  it.each([
    ["personal", "Nobody has to approve it", "Publish", "Published"],
    ["team:ws-shop", "You are the only one who can approve here", "Publish", "Published"],
    ["team:ws-workshop", "A second person has to approve this: Tobin Wexcombe. Until then no AI app can use it.", "Send for approval", "Waiting for approval in Workshop"],
  ])("in %s it says beforehand what happens", async (place, next, button, said) => {
    const d = await page();
    await d.go("skills");
    d.ctx.startSkillForm({ name: "A new one", description: "Now", text: "1. Go" });
    d.$("skill-place").value = place;
    await d.$("skill-place").fire("change");
    expect(d.$("skill-next").textContent).toContain(next);
    expect(d.$("skill-send").textContent).toBe(button);
    await d.submit("skill-form");
    expect(d.said()).toBe(said);
  });

  it("stays general when the Worker does not say who approves", async () => {
    const d = await page({ extra: async (r) => (r.path === "/skills" && r.method === "GET" ? { body: { ok: true, skills: [] } } : undefined) });
    await d.go("skills");
    d.ctx.startSkillForm({ name: "a", description: "b", text: "c", place: "ws-shop" });
    expect(d.$("skill-next").textContent).toBe("If somebody else can approve here, they have to approve it first.");
  });

  it("takes out what does not show, says how many, and sends one kind of line end", async () => {
    const d = await page();
    await d.go("skills");
    d.ctx.startSkillForm({ name: "a", place: "personal" });
    await d.type("skill-use", "Now\u200b");
    expect(d.$("skill-gone").textContent).toBe("1 character that does not show was taken out.");
    await d.type("skill-text", "1. Go\u202e\r\n2. Stop\u2063");
    expect(d.$("skill-gone").textContent).toBe("3 characters that do not show were taken out.");
    await d.submit("skill-form");
    expect(d.writes()[0].body).toEqual({ locker: { kind: "personal", team_id: null }, name: "a", description: "Now", text: "1. Go\n2. Stop", action: "publish" });
  });

  it("warns above 500 lines and still saves", async () => {
    expect(readFileSync("public/js/skills.js", "utf8")).toContain(`const SKILL_LONG_LINES = ${SKILL_WARN_ABOVE_LINES}\n`);
    const d = await page();
    await d.go("skills");
    d.ctx.startSkillForm({ name: "a", description: "b", place: "personal" });
    await d.type("skill-text", Array(500).fill("x").join("\n"));
    expect(d.$("skill-size").textContent).not.toContain("More than");
    await d.type("skill-text", Array(501).fill("x").join("\n"));
    expect(d.$("skill-size").textContent).toContain("More than 500 lines");
    await d.submit("skill-form");
    expect(d.said()).toBe("Published");
  });

  it("a change keeps the name, starts from the version in use, and meets a newer one", async () => {
    const d = await page();
    await d.show("page");
    await d.click("skill-change");
    expect(d.seen()).toContain("The name stays as it is.");
    expect(() => d.$("skill-name")).toThrow();
    expect(d.$("skill-next").textContent).toContain("Bram Oster. Until then version 3 stays in use.");
    await d.type("skill-text", "1. New");
    await d.submit("skill-form");
    expect(d.writes().at(-1)).toMatchObject({ path: "/skills/page/versions", body: { base_version: 3, action: "publish", text: "1. New" } });
    expect(d.seen()).toContain("Version 4 by");

    await d.show("boats");
    await d.click("skill-change");
    d.fake.one("boats").versions[0].number = 9;
    await d.submit("skill-form");
    expect(d.$("skill-newer").seen).toContain(`Version 9 by ${ME} was published after this text was started.`);
    expect(d.focused()).toBe("skill-newer");
  });

  it("holds every field while it is sent, also when drawn again, and lets go after an error", async () => {
    let answer = (_: Answered) => {};
    const held = (path: string) => (r: Sent) => (r.method === "POST" && r.path === path ? new Promise<Answered>((done) => { answer = done; }) : undefined);
    /** The press itself: its answer comes later. */
    const press = async (done: Promise<void>) => { void done; await settle(); };
    const state = (d: any, ...ids: string[]) => ids.map((id) => !!(d.$(id).readOnly || d.$(id).disabled || d.$(id).getAttribute("aria-disabled") === "true"));
    const no = { status: 503, body: { ok: false, error: "Down." } };

    const d = await page({ extra: (r) => held("/skills")(r) ?? held("/skills/page/copy")(r) ?? held("/skills/page/versions")(r) ?? held("/skills/repair/versions/4/refuse")(r) });
    const whole = ["skill-name", "skill-use", "skill-text", "skill-place", "skill-draft", "skill-send"];
    await d.go("skills");
    d.ctx.startSkillForm({ name: "one", description: "Use it.", text: "1. One." });
    d.$("skill-text").focus();
    await press(d.submit("skill-form"));
    expect(state(d, ...whole)).toEqual(whole.map(() => true));
    expect([d.focused(), d.$("skill-text").disabled]).toEqual(["skill-text", false]);
    await d.go("home");
    await d.go("skills");
    expect(state(d, ...whole)).toEqual(whole.map(() => true));
    await press(d.submit("skill-form"));
    expect(d.writes()).toHaveLength(1);
    answer(no);
    await settle();
    expect(state(d, ...whole)).toEqual(whole.map(() => false));
    expect(d.$("skill-error").textContent).toBe("Down.");

    // The locker of a skill that is changed stays fixed.
    await d.click("skill-back");
    await d.click("skill-row-page");
    await d.click("skill-change");
    await press(d.submit("skill-form"));
    expect(state(d, "skill-use", "skill-text", "skill-place")).toEqual([true, true, true]);
    answer(no);
    await settle();
    expect(state(d, "skill-use", "skill-text", "skill-place")).toEqual([false, false, true]);

    await d.click("skill-back");
    await d.click("skill-copy");
    await press(d.submit("skill-copy-form"));
    expect(state(d, "skill-name", "skill-place", "skill-send")).toEqual([true, true, true]);
    answer(no);
    await settle();
    expect(state(d, "skill-name", "skill-place", "skill-send")).toEqual([false, false, false]);

    await d.click("skill-back");
    await d.click("skill-back");
    d.ctx.openSkillImport();
    await d.choose("---\nname: two\ndescription: Use it.\n---\n1. Two.");
    await press(d.click("skill-send"));
    expect(state(d, "skill-place", "skill-send", "skill-import-edit")).toEqual([true, true, true]);
    answer(no);
    await settle();
    expect(state(d, "skill-place", "skill-send", "skill-import-edit")).toEqual([false, false, false]);

    await d.go("review");
    await d.click("skill-reject-repair");
    await d.type("skill-reason", "Too long");
    await press(d.click("skill-reject-send"));
    expect(state(d, "skill-reason", "skill-reject-send")).toEqual([true, true]);
    answer(no);
    await settle();
    expect([...state(d, "skill-reason", "skill-reject-send"), d.$("skill-reason").value]).toEqual([false, false, "Too long"]);
  });

  it("leaves the keyboard on the button that sends, which does nothing until the answer is there", async () => {
    let answer = (_: Answered) => {};
    const d = await page({ extra: (r) => (r.method === "POST" && r.path !== "/skills/import/preview" ? new Promise<Answered>((done) => { answer = done; }) : undefined) });
    /** Pressed twice, as a person with a keyboard may. */
    const press = async (id: string) => {
      const sent = d.writes().length;
      d.$(id).focus();
      for (let i = 0; i < 2; i++) { void d.click(id); await settle(); }
      expect([d.focused(), d.$(id).disabled, d.writes().length - sent], id).toEqual([id, false, 1]);
      answer({ status: 503, body: { ok: false, error: "Down." } });
      await settle();
      expect([d.focused(), d.$(id).getAttribute("aria-disabled")], id).toEqual([id, "false"]);
    };
    await d.go("skills");
    d.ctx.openSkillImport();
    await d.choose("---\nname: two\ndescription: Use it.\n---\n1. Two.");
    await press("skill-send");
    d.ctx.startSkillForm({ name: "one", description: "Use it.", text: "1. One." });
    await press("skill-draft");
    await d.go("review");
    await press("skill-approve-repair");
    await d.go("skills");
    await d.click("skill-back");
    await d.click("skill-row-page");
    await press("skill-again-1");
  });

  it("changes a draft in place, and publishes that one", async () => {
    const d = await page();
    await d.show("offer");
    await d.click("skill-change");
    await d.type("skill-text", "1. Better");
    await d.submit("skill-form");
    expect(d.writes().map((r) => `${r.method} ${r.path}`)).toEqual(["PUT /skills/offer/versions/1", "POST /skills/offer/versions/1/publish"]);
  });

  it.each(["before", "after"])("never publishes a text that another window saved %s the answer to its own save, and keeps what is typed", async (when) => {
    let other = true;
    const d = await page({ extra: async (r) => {
      if (!other || !(when === "before" ? r.method === "PUT" : r.path.endsWith("/publish"))) return undefined;
      other = false;
      if (when === "before") await d.fake.answer("PUT", r.path, r.body);
      d.fake.one("offer").versions[0].text = "1. From another window";
      return when === "before" ? d.fake.answer("GET", "/skills/offer") : undefined;
    } });
    await d.show("offer");
    await d.click("skill-change");
    await d.type("skill-text", "1. Better");
    await d.submit("skill-form");
    expect(d.fake.one("offer").versions).toMatchObject([{ state: "draft", text: "1. From another window" }]);
    expect(d.focused()).toBe("skill-other");
    expect(d.$("skill-other").seen).toContain("1. From another window");
    expect(d.$("skill-text").value).toBe("1. Better");
    await d.submit("skill-form");
    expect(d.fake.one("offer").versions).toMatchObject([{ state: "published", text: "1. Better" }]);
  });

  it("does not save over a draft that came under the same number since the form was opened, until its text was shown", async () => {
    const d = await page();
    await d.show("offer");
    await d.click("skill-change");
    await d.type("skill-text", "1. Mine");
    d.fake.one("offer").versions = [{ ...d.fake.one("offer").versions[0], text: "1. From an app", client: "Claude" }];
    await d.click("skill-draft");
    expect(d.fake.one("offer").versions[0].text).toBe("1. From an app");
    expect(d.writes()).toHaveLength(1);
    expect([d.focused(), d.$("skill-text").value]).toEqual(["skill-other", "1. Mine"]);
    const shown = () => d.$("skill-other").seen.replace(/\s+/g, " ");
    expect(shown()).toContain(`Version 1, your draft, has another text by now. Written by ${ME} with Claude. What you typed is still here and will replace it when you save.`);
    expect(shown()).toMatch(/From that draft to your text: .*Removed: 1\. From an app .*Added: 1\. Mine/);

    // Another one again, with another use: shown as well, and only as text.
    Object.assign(d.fake.one("offer").versions[0], { description: "<img src=x>", text: "1. A third", client: "Gemini" });
    await d.click("skill-draft");
    expect(d.fake.one("offer").versions[0].text).toBe("1. A third");
    expect(shown()).toMatch(/with Gemini\. What.*Removed: <img src=x> .*Removed: 1\. A third/);
    expect(shown()).not.toContain("From an app");
    await d.click("skill-draft");
    expect(d.fake.one("offer").versions[0]).toMatchObject({ state: "draft", text: "1. Mine" });
  });

  it("shows a draft that an app saved while a change of the version in use was typed", async () => {
    const d = await page({ extra: (r) => (r.path === "/skills/boats/versions" && r.method === "POST" ? { status: 409, body: { ok: false, error: "You already have a draft.", code: "changed" } } : undefined) });
    await d.show("boats");
    await d.click("skill-change");
    await d.type("skill-text", "1. Mine");
    const s = d.fake.one("boats");
    s.versions.unshift({ ...s.versions[0], number: 3, state: "draft", text: "1. From an app", client: "Claude", base_version: 2 });
    await d.click("skill-draft");
    expect(d.$("skill-other").seen).toContain("1. From an app");
    await d.submit("skill-form");
    expect(d.writes().at(-1)!.body.base_version).toBe(2);
    expect(s.versions[0]).toMatchObject({ number: 3, state: "published", text: "1. Mine" });
  });

  it("shows no draft whose text is on screen already, and none any more once it was replaced or is gone", async () => {
    let fail = true;
    const d = await page({ extra: (r) => (fail && r.path.endsWith("/publish") ? { status: 409, body: { ok: false, error: "Full.", code: "full" } } : undefined) });
    await d.show("offer");
    await d.click("skill-change");
    await d.type("skill-text", "1. Mine");
    const [draft] = d.fake.one("offer").versions;
    draft.text = "1. Mine";
    await d.click("skill-draft");
    expect(() => d.$("skill-other")).toThrow();
    draft.text = "1. Another";
    await d.click("skill-draft");
    expect(d.$("skill-other").seen).toContain("1. Another");
    await d.submit("skill-form");
    expect([draft.text, d.$("skill-error").textContent.includes("full")]).toEqual(["1. Mine", true]);
    expect(() => d.$("skill-other")).toThrow();
    draft.text = "1. Again";
    await d.click("skill-draft");
    expect(d.$("skill-other").seen).toContain("1. Again");
    fail = false;
    draft.state = "replaced";
    await d.click("skill-draft");
    expect(() => d.$("skill-other")).toThrow();
    expect(d.$("skill-text").value).toBe("1. Mine");
  });

  it("says both when a newer version and another draft came meanwhile, before it saves over that draft", async () => {
    const d = await page({ skills: aiSkills() });
    await d.show("count");
    await d.click("skill-open-draft");
    await d.type("skill-text", "1. Mine");
    const s = d.fake.one("count");
    Object.assign(s.versions[1], { state: "replaced" });
    s.versions[0].text = "1. From an app";
    s.versions.unshift({ ...s.versions[1], number: 3, state: "published" });
    await d.click("skill-draft");
    expect(d.focused()).toBe("skill-newer");
    await d.click("skill-draft");
    expect(d.focused()).toBe("skill-other");
    expect(d.$("skill-other").seen).toContain("1. From an app");
    expect(d.$("skill-newer").seen).toContain("Version 3 by");
    expect(s.versions[1].text).toBe("1. From an app");
    await d.click("skill-draft");
    expect(s.versions[1]).toMatchObject({ text: "1. Mine", base_version: 3 });
  });

  it("saves what is typed as a new version when the draft is gone", async () => {
    const d = await page({ skills: aiSkills() });
    await d.show("count");
    await d.click("skill-open-draft");
    await d.type("skill-text", "1. Mine");
    d.fake.one("count").versions.shift();
    await d.click("skill-draft");
    expect(d.$("skill-error").textContent).toContain("This skill has changed meanwhile");
    await d.click("skill-draft");
    expect(d.writes().map((r) => `${r.method} ${r.path}`)).toEqual(["PUT /skills/count/versions/2", "POST /skills/count/versions"]);
    expect(d.fake.one("count").versions[0]).toMatchObject({ state: "draft", text: "1. Mine" });
  });

  it("goes on from its own last save: a draft it made, saved again, and one whose publishing failed", async () => {
    let fail = false;
    const d = await page({ extra: (r) => (fail && r.path.endsWith("/publish") ? { status: 409, body: { ok: false, error: "Full.", code: "full" } } : undefined) });
    await d.show("boats");
    for (const text of ["1. One", "1. Two", "1. Three"]) {
      await d.click(text === "1. One" ? "skill-change" : "skill-open-draft");
      await d.type("skill-text", text);
      await d.click("skill-draft");
      expect([d.said(), d.fake.one("boats").versions[0].text]).toEqual(["Draft saved.", text]);
    }
    await d.click("skill-open-draft");
    fail = true;
    for (const text of ["1. Four", "1. Five"]) {
      await d.type("skill-text", text);
      await d.submit("skill-form");
      expect(d.$("skill-error").textContent).toContain("full");
      fail = text === "1. Four";
    }
    await d.submit("skill-form");
    expect(d.fake.one("boats").versions[0]).toMatchObject({ state: "published", text: "1. Five" });
  });

  it("keeps what is typed when the person looks elsewhere", async () => {
    const d = await page();
    await d.go("skills");
    d.ctx.startSkillForm();
    await d.type("skill-text", "1. Half a thought");
    await d.go("home");
    await d.go("skills");
    expect(d.$("skill-text").value).toBe("1. Half a thought");
  });
});

describe("import and export", () => {
  it("shows everything first: what stays out, what to look at, and that files do not come along", async () => {
    const d = await page();
    await d.go("skills");
    d.ctx.openSkillImport();
    expect(d.seen()).toContain("Scripts and extra files do not");
    await d.choose(SKILL_FILE);
    const text = d.seen();
    for (const part of ["Not saved yet", "check-a-wood-delivery", "allowed-tools (would let an AI app use tools without asking)", "hooks (would start a program)", "license", "Scripts and extra files do not", "This step needs a file", "act without asking the person", "1 character that does not show was taken out."]) expect(text).toContain(part);
    expect(d.writes().map((r) => r.path)).toEqual(["/skills/import/preview"]);
    await d.click("skill-send");
    expect(d.writes().at(-1)!.body).toMatchObject({ name: "check-a-wood-delivery", action: "publish", text: expect.not.stringContaining("\u200b") });
  });

  it("offers only to change a file that cannot be saved as it is, and refuses one that is too large", async () => {
    const d = await page();
    await d.go("skills");
    d.ctx.openSkillImport();
    await d.choose("just text", 65 * 1024);
    expect(d.$("skill-error").textContent).toContain("32 KB");
    expect(d.writes()).toEqual([]);
    await d.choose("just text");
    expect(d.seen()).toContain("The skill needs a name.");
    expect(() => d.$("skill-send")).toThrow();
    await d.click("skill-import-edit");
    expect(d.$("skill-text").value).toBe("just text");
  });

  it("exports the published version as SKILL.md", async () => {
    const d = await page();
    const files: unknown[][] = [];
    d.ctx.downloadTextFile = (doc: unknown, ...file: unknown[]) => { expect(doc).toBe(d.ctx.document); files.push(file); };
    await d.show("page");
    await d.click("skill-export");
    const { description, text } = d.fake.one("page").versions[0];
    expect(files).toEqual([[toSkillMd({ name: "write-a-product-page", description, text }), "SKILL.md", "text/markdown"]]);
  });
});

describe("on Review", () => {
  const badge = (d: any) => d.el("sb-tab-review-count").textContent;

  it("counts the skills that wait for this person, though no locker reviews memories, and starts there", async () => {
    const d = await page();
    expect([badge(d), d.el("sb-tab-review").style.display]).toEqual(["2", ""]);
    expect(d.paths()).not.toContain("/approvals/count");
    await d.go("review");
    expect(d.run("reviewTab")).toBe("to_review");
    expect(d.review()).toContain("Tobin Wexcombe wants to add a skill in Workshop");
    expect(d.el("review-list").innerHTML).toBe("");
  });

  it("starts at the skill that came after a count of nothing", async () => {
    const skills = demoSkills().filter((s) => s.id === "page");
    const d = await page({ skills });
    expect(d.el("sb-tab-review").style.display).toBe("none");
    skills.push(...demoSkills().filter((s) => s.id === "repair"));
    await d.ctx.refreshAll();
    expect(badge(d)).toBe("1");
    await d.go("review");
    expect(d.review()).toContain("Suki Fernhill wants to change");
  });

  it("shows what changed, marks the lines to look at, and folds the rest", async () => {
    const d = await page();
    await d.go("review");
    const text = d.review();
    expect(text).toMatch(/Removed: 2\. Ask for a photo.*Added: 2\. Ask for two photos/);
    expect(text).toMatch(/without asking\. Look here: it tells an AI app to act without asking the person/);
    expect(text).toContain("1 line needs a closer look.");
    expect(text).toContain("Show 3 lines without changes");
    expect(text).not.toContain("Look up whether we still have the wood");
  });

  it("approves with the hash of what is on screen, and says so when that has changed", async () => {
    const d = await page();
    await d.go("review");
    const { hash, base_version } = d.run("skillReviews.find((s) => s.id === 'repair').waiting");
    expect(base_version).toBe(3);
    d.fake.one("repair").versions[0].text += "\n8. One more.";
    await d.click("skill-approve-repair");
    expect(d.writes().at(-1)).toMatchObject({ path: "/skills/repair/versions/4/approve", body: { hash, base_version } });
    expect(d.said()).toContain("changed");
    expect(d.review()).toContain("8. One more.");
    await d.click("skill-approve-repair");
    expect(d.said()).toBe("Approved. Version 4 is now in use in Shop and orders.");
    expect(badge(d)).toBe("1");
    expect(d.focused()).toBe("review-skill-drop-test");
  });

  it("does not refuse a change that was thrown away and sent again with the same words", async () => {
    const d = await page();
    await d.go("review");
    const [mine] = d.fake.one("repair").versions;
    mine.created_at++;
    await d.click("skill-reject-repair");
    await d.type("skill-reason", "No.");
    await d.click("skill-reject-send");
    expect(mine.state).toBe("waiting");
    expect(d.said()).toContain("It changed since you opened it");
    expect(d.$("skill-reason").value).toBe("No.");
    await d.click("skill-reject-send");
    expect(mine.state).toBe("refused");
  });

  it.each([["repair", "approve"], ["count", "publish"]])("does not take the same text for the one that was read when it is compared with another version: %s", async (id, act) => {
    const d = await page({ skills: [...aiSkills(), ...demoSkills()].filter((s) => s.id === id) });
    await d.go("review");
    const s = d.fake.one(id);
    const [mine, was] = s.versions;
    const { base_version } = (await d.fake.answer("GET", `/skills/${id}`)).body[act === "approve" ? "waiting" : "my_draft"];
    was.state = "replaced";
    s.versions.push({ ...was, number: 9, state: "published", text: "1. Another way." });
    mine.base_version = 9;
    await d.click(`skill-${act}-${id}`);
    expect(d.writes().at(-1)!.body.base_version).toBe(base_version);
    expect(mine.state).toBe(act === "approve" ? "waiting" : "draft");
    expect(d.said()).toContain("It changed since you opened it");
    await d.click(`skill-${act}-${id}`);
    expect([d.writes().at(-1)!.body.base_version, mine.state]).toEqual([9, "published"]);
  });

  it("counts what it does not show as the number on the tab does", async () => {
    const [stock] = aiSkills();
    const waits = { ...demoSkills()[0].versions[0], number: 3 };
    // A change of somebody else and one's own draft of an app, on each of them.
    const skills = Array.from({ length: 21 }, (_, i) => ({ ...stock, id: `s${i}`, name: `skill-${i}`, versions: [waits, ...stock.versions] }));
    const d = await page({ skills });
    await d.go("review");
    expect([badge(d), d.run("skillCards('to_review').length"), d.run("skillReviewsMore")]).toEqual(["42", 40, 2]);
  });

  it("keeps the change, and says so, when the locker is full", async () => {
    const d = await page({ extra: (r) => (r.path.endsWith("/approve") ? { status: 409, body: { ok: false, error: "Full.", code: "full" } } : undefined) });
    await d.go("review");
    await d.click("skill-approve-repair");
    expect(d.said()).toContain("This locker is full");
    expect(d.review()).toContain("answer-a-repair-request");
  });

  it("suggests a name that fits for a file that has another one, and starts the form with it", async () => {
    const d = await page();
    await d.go("skills");
    d.ctx.openSkillImport();
    await d.choose("---\nname: AI & LLM Security\ndescription: Use it.\n---\n1. Look.");
    expect(d.seen()).toContain("A name that fits would be ai-llm-security.");
    expect(() => d.$("skill-send")).toThrow();
    await d.click("skill-import-edit");
    expect(d.$("skill-name").value).toBe("ai-llm-security");
    // Nothing to suggest for a good name, nor for one that has nothing usable in it.
    for (const name of ["two", "\u{4F60}\u{597D}"]) {
      d.ctx.openSkillImport();
      await d.choose(`---\nname: ${name}\ndescription: Use it.\n---\n1. Look.`);
      expect(d.seen(), name).not.toContain("A name that fits");
    }
  });

  it("refuses only with a reason, which outlives a redraw with its caret", async () => {
    const d = await page();
    await d.go("review");
    await d.click("skill-reject-repair");
    expect(d.focused()).toBe("skill-reason");
    await d.click("skill-reject-send");
    expect(d.$("skill-reason-error").textContent).not.toBe("");
    expect(d.writes()).toEqual([]);
    expect(d.$("skill-reason").getAttribute("maxlength")).toBe("500");
    await d.type("skill-reason", "Too long");
    d.$("skill-reason").selectionStart = 3;
    await d.ctx.loadReview();
    expect([d.$("skill-reason").value, d.focused(), d.$("skill-reason").selectionStart]).toEqual(["Too long", "skill-reason", 3]);
    await d.click("skill-reject-send");
    expect(d.writes().at(-1)).toMatchObject({ path: "/skills/repair/versions/4/refuse", body: { reason: "Too long" } });
    await d.show("repair");
    expect(d.seen()).toContain(`Version 4 was not approved by ${ME}. Reason: Too long`);
  });

  it("keeps a reason that is being written when another skill is decided, and when the list cannot be read", async () => {
    let down = false;
    const d = await page({ extra: (r) => (down && r.path.startsWith("/skills") ? { status: 503, body: { ok: false } } : undefined) });
    await d.go("review");
    await d.click("skill-reject-repair");
    await d.type("skill-reason", "Too long");
    await d.click("skill-approve-drop-test");
    expect(d.$("skill-reason").value).toBe("Too long");
    down = true;
    await d.ctx.loadReview();
    down = false;
    await d.ctx.loadReview();
    expect(d.$("skill-reason").value).toBe("Too long");
    await d.ctx.openReviewTab("mine");
    expect(d.run("skillReason")).toBe("");
  });

  it("shows one's own under My requests, to open or withdraw", async () => {
    const d = await page();
    await d.go("review");
    await d.ctx.openReviewTab("mine");
    await settle();
    expect(d.review()).toContain("To add a skill in Company Locker");
    await d.click("skill-take-back-week");
    expect(d.fake.one("week").versions[0].state).toBe("draft");
    expect(d.el("review-list").innerHTML).not.toBe("");
  });
});

describe("saved by an AI app", () => {
  const badge = (d: any) => d.el("sb-tab-review-count").textContent;
  const only = (...ids: string[]) => aiSkills().filter((s) => ids.includes(s.id));

  it("says with which app: on the page, in the history, on Review and under one's own requests", async () => {
    const d = await page({ skills: aiSkills() });
    await d.show("varnish");
    expect(d.seen()).toContain("Written by Tobin Wexcombe with Gemini");
    expect(d.seen()).toContain("Version 2 by Tobin Wexcombe with Claude is waiting for approval");
    await d.go("review");
    expect(d.review()).toContain("Tobin Wexcombe wants to change a skill in Workshop");
    expect(d.review()).toContain("Written by Tobin Wexcombe with Claude. Version 1 is in use.");
    await d.click("skill-approve-varnish");
    await d.go("skills");
    expect(d.seen()).toMatch(/Version 1 · [^·]*, by Tobin Wexcombe with Gemini, approved by Edda Thistlewode/);

    const mine = await page({ skills: only("varnish").map((s) => ({ ...s, versions: s.versions.map((x) => ({ ...x, author: ME })) })) });
    await mine.ctx.openReviewTab("mine");
    await settle();
    expect(mine.review()).toContain(`Written by ${ME} with Claude. Waiting for approval.`);
  });

  it("says nothing of an app when a person wrote it", async () => {
    const d = await page();
    await d.show("page");
    expect(d.seen()).toContain("Written by Bram Oster Approved by");
    await d.go("review");
    expect(d.review()).not.toContain("Written by");
  });

  it("shows the name an app gave itself as one short line of text", async () => {
    const skills = only("label");
    const name = (client: string) => { skills[0].versions[0].client = client; return page({ skills }); };
    let d = await name("<img src=x onerror=alert(1)>");
    await d.go("review");
    expect(d.review()).toContain(`Written by ${ME} with <img src=x onerror=alert(1)>.`);
    d = await name(`A\u202eB\n\n{author} $& ${"x".repeat(300)}`);
    await d.show("label");
    expect(d.seen()).toContain(`${ME} with AB {author} $& ${"x".repeat(25)}\u2026`);
    expect(d.seen()).not.toContain("x".repeat(26));
    await d.go("review");
    expect(d.review()).toContain("x\u2026 New. It would be on");
    d = await name("\u200b");
    await d.show("label");
    expect(d.seen()).toContain(`Written by ${ME} Approved by`);
  });

  it("brings the Review tab and its number for one's own drafts alone, and shows all of the text with what to look at", async () => {
    const d = await page({ skills: only("count", "label") });
    expect([badge(d), d.el("sb-tab-review").style.display]).toEqual(["2", ""]);
    await d.go("review");
    expect(d.run("reviewTab")).toBe("to_review");
    const text = d.review();
    expect(text).toContain("An AI app saved a draft for you in Shop and orders");
    expect(text).toContain(`Written by ${ME} with Claude. Version 1 is in use. This would be version 2`);
    // Nothing folded, though two lines in a row are the same.
    expect(text).toContain("2. Count boats, ducks and spinning tops apart.");
    expect(text).not.toMatch(/Show \d lines/);
    expect(text).toMatch(/Removed: 3\. Write down what is below five.*Added: 3\. Write down what is below ten/);
    expect(text).toMatch(/without asking\.\s?Look here: it tells an AI app to act/);
    expect(d.el("review-list").innerHTML).toBe("");
    await d.ctx.openReviewTab("mine");
    await settle();
    expect(d.review()).toBe("");
  });

  it("does not put a draft there that a person wrote, or changed since", async () => {
    const d = await page({ skills: only("label") });
    await d.show("label");
    await d.click("skill-change");
    await d.type("skill-text", "1. Mine now");
    await d.click("skill-draft");
    expect(d.fake.one("label").versions[0]).toMatchObject({ state: "draft", text: "1. Mine now" });
    expect(badge(d)).toBe("");
  });

  it("publishes the draft on Approve, and goes on to the next one", async () => {
    const d = await page({ skills: only("count", "label") });
    const { hash, created_at } = (await d.fake.answer("GET", "/skills/count")).body.my_draft;
    await d.go("review");
    d.$("skill-publish-count").focus();
    await d.click("skill-publish-count");
    expect(d.writes().map((r) => [r.method, r.path, r.body])).toEqual([["POST", "/skills/count/versions/2/publish", { hash, base_version: 1, created_at }]]);
    expect(d.said()).toBe("Approved. Version 2 is now in use in Shop and orders.");
    expect([badge(d), d.focused()]).toEqual(["1", "review-draft-label"]);
    await d.click("skill-publish-label");
    expect([badge(d), d.review()]).toEqual(["", ""]);
  });

  it("in My Locker it speaks of your AI apps, and not of who can see it", async () => {
    const skills = only("count", "label");
    for (const skill of skills) skill.place = "personal";
    const d = await page({ skills });
    await d.go("review");
    expect(d.review()).toContain("Version 1 is in use. This would be version 2, for your AI apps.");
    expect(d.review()).toContain("New. It would be on for your AI apps.");
    expect(d.review()).not.toContain("only you");
  });

  it("does not publish a draft that changed since it was shown: it shows the new text and waits for the person", async () => {
    const d = await page({ skills: only("label") });
    await d.go("review");
    const [draft] = d.fake.one("label").versions;
    draft.text = "1. Another text.";
    await d.click("skill-publish-label");
    expect([draft.state, d.writes().length]).toEqual(["draft", 1]);
    expect(d.said()).toBe("It changed since you opened it. Look at it again.");
    expect(d.review()).toContain("1. Another text.");
    expect([badge(d), d.focused()]).toEqual(["1", "review-draft-label"]);
    await d.click("skill-publish-label");
    expect(draft.state).toBe("published");
  });

  it.each(["waiting", "refused"] as const)("says that it was sent when somebody who can approve has come meanwhile, and it is %s by now", async (state) => {
    const d = await page({ skills: only("label"), extra: async (r) => {
      if (!r.path.endsWith("/publish")) return undefined;
      d.fake.one("label").versions[0].state = state;
      return { body: { ...(await d.fake.answer("GET", "/skills/label")).body, outcome: "waiting" } };
    } });
    await d.go("review");
    await d.click("skill-publish-label");
    expect(d.said()).toBe("Waiting for approval in Shop and orders");
  });

  it.each([["label", "skill-discard-label", "draft"], ["week", "skill-take-back-week", "waiting"]])("does not discard or withdraw on Review what changed since it was shown: %s", async (id, button, state) => {
    const d = await page({ skills: [...aiSkills(), ...demoSkills()].filter((s) => s.id === id) });
    await d.go("review");
    if (state === "waiting") { await d.ctx.openReviewTab("mine"); await settle(); }
    const act = async () => { await d.click(button); if (state === "draft") await d.confirm(); };
    d.fake.one(id).versions[0].text = "1. Another text.";
    await act();
    expect(d.fake.one(id).versions).toMatchObject([{ state, text: "1. Another text." }]);
    expect(d.said()).toBe("It changed since you opened it. Look at it again.");
    if (state === "draft") expect(d.review()).toContain("1. Another text.");
    await act();
    expect(d.writes()).toHaveLength(2);
    expect(d.fake.skills.find((s) => s.id === id)?.versions[0].state).toBe(state === "waiting" ? "draft" : undefined);
  });

  it("asks once before it discards the draft, and says when the whole skill goes", async () => {
    const d = await page({ skills: only("count", "label") });
    await d.go("review");
    await d.click("skill-discard-count");
    expect(d.writes()).toEqual([]);
    expect(d.el("confirm-body").textContent).toBe("This cannot be undone. The other versions stay.");
    await d.confirm();
    expect(d.writes().map((r) => `${r.method} ${r.path}`)).toEqual(["DELETE /skills/count/draft"]);
    expect([d.said(), badge(d), d.focused()]).toEqual(["Draft discarded", "1", "review-draft-label"]);
    await d.click("skill-discard-label");
    expect(d.el("confirm-body").textContent).toContain("The skill has no other version");
    await d.confirm();
    expect(d.fake.skills.map((s) => s.id)).toEqual(["count"]);
  });

  it("takes the number down when the draft is discarded on its own page", async () => {
    const d = await page({ skills: only("label") });
    await d.show("label");
    await d.click("skill-discard");
    await d.confirm();
    expect(badge(d)).toBe("");
  });

  it("says before and after when only a better sign-in can publish, and keeps the draft", async () => {
    const d = await page({ skills: only("label"), extra: async (r) => {
      if (r.path.endsWith("/publish")) return { status: 403, body: { ok: false, error: "Sign in.", code: "sign_in_alone" } };
      if (r.path !== "/skills/label") return undefined;
      const { body } = await d.fake.answer("GET", r.path);
      return { body: { ...body, may: { ...body.may, publish_alone: false, needs_sign_in: true } } };
    } });
    await d.go("review");
    expect(d.review()).toContain("To publish here without a second person, sign in with single sign-on.");
    d.$("skill-publish-label").focus();
    await d.click("skill-publish-label");
    expect(d.said()).toContain("sign in with single sign-on");
    expect([d.$("skill-publish-label").disabled, d.focused(), badge(d)]).toEqual([false, "skill-publish-label", "1"]);
  });

  it("offers no Approve for a text that was written from an older version, and opens the skill to compare", async () => {
    const d = await page({ skills: only("count") });
    await d.go("review");
    const s = d.fake.one("count");
    Object.assign(s.versions[1], { state: "replaced" });
    s.versions.unshift({ ...s.versions[1], number: 3, state: "published", text: "1. Another way." });
    await d.click("skill-publish-count");
    expect(d.said()).toContain("It changed since you opened it");
    expect(d.review()).toContain("Version 3 came into use after this was written");
    expect(() => d.$("skill-publish-count")).toThrow();
    await d.click("skill-open-count");
    expect(d.seen()).toContain(`Version 2 is a draft. Written by ${ME} with Claude.`);
    await d.click("skill-open-draft");
    expect(d.focused()).toBe("skill-newer");
    expect(d.$("skill-text").value).toContain("below ten pieces");
  });

  it("asks to decide first about a change that waits for the same skill, each on a card of its own", async () => {
    const skills = only("count");
    skills[0].versions.unshift({ ...skills[0].versions[1], number: 3, state: "waiting", author: "Suki Fernhill", text: "1. Hers." });
    const d = await page({ skills });
    expect(badge(d)).toBe("2");
    await d.go("review");
    expect(d.review()).toContain("Decide about that one first.");
    expect(() => d.$("skill-publish-count")).toThrow();
    await d.click("skill-reject-count");
    await d.type("skill-reason", "No");
    await d.click("skill-reject-send");
    expect(d.focused()).toBe("review-draft-count");
    await d.click("skill-publish-count");
    expect(d.fake.one("count").versions.find((x) => x.state === "published")?.number).toBe(2);
  });

  it("keeps what is being typed in the form of a draft that is approved or discarded on Review", async () => {
    const d = await page({ skills: only("count", "label") });
    for (const [id, act, sent] of [["count", "publish", "POST /skills/count/versions"], ["label", "discard", "POST /skills"]]) {
      await d.go("skills");
      if (d.run("skillView") !== "list") await d.click("skill-back");
      await d.click(`skill-row-${id}`);
      await d.click(d.fake.one(id).versions.length > 1 ? "skill-open-draft" : "skill-change");
      await d.type("skill-text", "1. Half a thought");
      await d.go("review");
      await d.click(`skill-${act}-${id}`);
      if (act === "discard") await d.confirm();
      await d.go("skills");
      expect(d.$("skill-text").value).toBe("1. Half a thought");
      await d.submit("skill-form");
      if (id === "count") {
        expect(d.focused()).toBe("skill-newer");
        await d.submit("skill-form");
      }
      expect(d.writes().map((r) => `${r.method} ${r.path}`).at(-1)).toBe(sent);
      expect(d.run("skillView")).toBe("one");
    }
  });

  it.each([
    ["en", "ask your AI app to save one", "Your AI apps can save skills too"],
    ["it", "chiedi alla tua app di IA di salvarne una", "Anche le tue app di IA possono salvare skill"],
  ] as const)("no text says any more that only people write skills (%s)", async (locale, empty, form) => {
    const d = await page({ skills: [], locale });
    await d.go("skills");
    expect(d.seen()).toContain(empty);
    d.ctx.startSkillForm();
    expect(d.seen()).toContain(form);
    expect(d.seen()).not.toMatch(/Only people|solo le persone/);
  });
});

describe("an answer that comes late", () => {
  /** Holds what `which` picks until it is let go. */
  function gate(which: (r: Sent) => boolean) {
    const held: (() => void)[] = [];
    return { extra: async (r: Sent) => { if (which(r)) await new Promise<void>((go) => held.push(go)); return undefined; }, open: async () => { for (const go of held.splice(0)) go(); await settle(); }, held };
  }

  it("does not take the person away from what they opened since", async () => {
    const late = gate((r) => r.method === "POST" && /versions$|restore$|off$/.test(r.path));
    const d = await page({ extra: late.extra });
    await d.show("page");
    await d.click("skill-compare-2");
    void d.click("skill-again-2");
    await settle();
    await d.click("skill-back");
    await d.click("skill-row-boats");
    await d.click("skill-change");
    d.$("skill-text").focus();
    await d.type("skill-text", "1. Half");
    await late.open();
    expect(d.fake.one("page").versions[0]).toMatchObject({ number: 4, state: "waiting" });
    expect(d.said()).toBe("Waiting for approval in Company Locker");
    expect([d.run("skillView"), d.run("skillOpen.id"), d.$("skill-text").value, d.focused()]).toEqual(["write", "boats", "1. Half", "skill-text"]);

    await d.click("skill-back");
    void d.$("skill-switch-boats").fire("change");
    await settle();
    await d.click("skill-change");
    d.$("skill-text").focus();
    await late.open();
    expect(d.focused()).toBe("skill-text");
  });

  it("of an import is dropped when another file was chosen, the screen was opened again, or somebody signed out", async () => {
    const file = (name: string) => `---\nname: ${name}\ndescription: Use it.\n---\n1. Do.`;
    const late = gate((r) => r.path === "/skills/import/preview" && r.body.file.includes("slow"));
    const d = await page({ extra: late.extra });
    await d.go("skills");
    d.ctx.openSkillImport();
    void d.choose(file("slow"));
    await settle();
    expect(late.held).toHaveLength(1);
    await d.choose(file("second"));
    await late.open();
    expect(d.seen()).toContain("second");

    d.ctx.openSkillImport();
    void d.choose(file("slow"));
    await settle();
    d.ctx.openSkillImport();
    await late.open();
    expect(d.run("skillImport")).toBeNull();

    let read = (_: string) => {};
    d.$("skill-file").files = [{ size: 9, text: () => new Promise<string>((done) => { read = done; }) }];
    void d.$("skill-file").fire("change");
    await settle();
    d.ctx.forgetSkills();
    d.ctx.openSkillImport();
    const before = d.writes().length;
    read(file("private"));
    await settle();
    expect([d.writes().length - before, d.run("skillImport")]).toEqual([0, null]);
  });

  it("of the skills does not hold back the memories on Review, nor their number", async () => {
    const note = { id: "r1", kind: "share", team: { id: "ws-all", name: "Quillberry Toys" }, requester: "Suki Fernhill", created_at: 1, text: "The grid is 30 ft", tags: [], version: "v1" };
    let requests: object[] = [note];
    let hold = true;
    const late = gate((r) => hold && r.path === "/skills");
    const d = await page({ extra: async (r) => {
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS.map((x) => ({ ...x, reviews: true })), approvals: true } };
      if (r.path === "/approvals/count") return { body: { ok: true, reviewer: true, to_review: requests.length, mine: 0 } };
      if (r.path === "/approvals") return { body: { ok: true, requests, waiting: requests.length } };
      return late.extra(r);
    } });
    const list = () => d.el("review-list").innerHTML;
    // Where the later part goes: above, it would push the buttons that are there away from the finger.
    const placed: string[] = [];
    for (const how of ["append", "prepend"]) d.el("review-panel")[how] = (el: { id: string }) => placed.push(`${how} ${el.id}`);
    const number = () => d.el("sb-tab-review-count").textContent;
    expect(number()).toBe("1");
    await d.go("review");
    expect(list()).toContain("The grid is 30 ft");
    expect(d.review()).toBe("");
    await late.open();
    expect(d.review()).toContain("Tobin Wexcombe wants to add a skill");
    expect(placed).toEqual(["prepend review-list", "append review-skills"]);
    // Read again, with both on screen: nothing changes places.
    d.ctx.loadReview();
    await settle();
    await late.open();
    expect(placed).toHaveLength(2);
    expect(number()).toBe("3");

    // Nothing left of the memories: not "nothing to review" while the skills are still coming.
    requests = [];
    d.ctx.openReviewTab("to_review");
    d.ctx.loadReviewCount();
    await settle();
    expect(list()).toContain("Loading");
    expect(number()).toBe("3");
    await late.open();
    expect(list()).toBe("");
    expect(number()).toBe("2");

    // One for the other tab that comes late is not drawn.
    d.ctx.openReviewTab("mine");
    await settle();
    const old = late.held.splice(0);
    d.fake.skills.length = 0;
    d.ctx.openReviewTab("to_review");
    await settle();
    await late.open();
    expect(list()).toContain("Nothing to review");
    for (const go of old) go();
    await settle();
    expect(d.review()).toBe("");
    hold = false;
  });

  it("of an earlier count is not shown over a later one", async () => {
    let left = 5;
    const answers: (() => void)[] = [];
    let hold = false;
    const d = await page({ extra: async (r) => {
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS.map((x) => ({ ...x, reviews: true })), approvals: true } };
      if (r.path !== "/approvals/count") return undefined;
      const body = { ok: true, reviewer: true, to_review: left, mine: 0 };
      if (hold) await new Promise<void>((go) => answers.push(go));
      return { body };
    } });
    hold = true;
    void d.ctx.loadReviewCount();
    await settle();
    left = 1;
    void d.ctx.loadReviewCount();
    await settle();
    answers[1]();
    await settle();
    expect(d.el("sb-tab-review-count").textContent).toBe("3");
    answers[0]();
    await settle();
    expect(d.el("sb-tab-review-count").textContent).toBe("3");
  });

  it("that comes while Review is open leaves its tab as it is", async () => {
    let hold = false;
    const held: [string, () => void][] = [];
    const d = await page({ extra: async (r) => {
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS.map((x) => ({ ...x, reviews: true })), approvals: true } };
      if (hold && (r.path === "/skills" || r.path === "/approvals")) await new Promise<void>((go) => held.push([r.path, go]));
      if (r.path === "/approvals/count") return { body: { ok: true, reviewer: false, to_review: 0, mine: 1 } };
      return r.path === "/approvals" ? { body: { ok: true, requests: [], waiting: 0 } } : undefined;
    } });
    d.fake.skills.length = 0;
    await d.ctx.loadReviewCount();
    expect(d.run("reviewTab")).toBe("mine"); // nothing but their own, and Review is not open
    d.run("reviewTab = 'to_review'");
    hold = true;
    void d.ctx.loadReviewCount();
    await d.go("review");
    hold = false;
    // The counts first, while the list is still on its way.
    for (const path of ["/skills", "/approvals"]) {
      expect(held.some(([p]) => p === path)).toBe(true);
      for (const [p, go] of held) if (p === path) go();
      await settle();
      expect(d.run("reviewTab")).toBe("to_review");
    }
  });

  it("of the memories does not hold back the skills, and a decision on one of them", async () => {
    const late = gate((r) => r.path === "/approvals");
    const d = await page({ extra: late.extra });
    await d.go("review");
    expect(d.review()).toContain("Suki Fernhill wants to change");
    expect(d.el("review-list").innerHTML).toContain("Loading");
    const placed: string[] = [];
    for (const how of ["append", "prepend"]) d.el("review-panel")[how] = (el: { id: string }) => placed.push(`${how} ${el.id}`);
    await d.click("skill-approve-repair");
    expect(d.said()).toContain("Approved. Version 4");
    expect(d.review()).not.toContain("Suki Fernhill");
    await late.open();
    expect(d.el("review-list").innerHTML).toBe("");
    expect(placed).toEqual(["append review-list"]);
  });
});

describe("signing out", () => {
  it("leaves nothing for the next person, not even from an answer on its way", async () => {
    const held: (() => void)[] = [];
    let hold = false;
    const note = { id: "r1", kind: "share", team: { id: "ws-all", name: "Quillberry Toys" }, requester: "Suki Fernhill", created_at: 1, text: "A private request", tags: [], version: "v1" };
    const d = await page({ extra: async (r) => {
      if (hold && r.method === "GET") await new Promise<void>((go) => held.push(go));
      return r.path === "/approvals" ? { body: { ok: true, requests: [note], waiting: 1 } } : undefined;
    } });
    await d.show("page");
    await d.go("review");
    expect(d.el("review-list").innerHTML).toContain("A private request");
    await d.go("skills");
    hold = true;
    void d.ctx.openSkill("repair");
    void d.ctx.loadReview();
    void d.ctx.loadReviewCount();
    d.ctx.startOver();
    hold = false;
    for (const go of held) go();
    await settle();
    expect(held.length).toBeGreaterThan(3);
    expect([d.seen(), d.review(), d.el("sb-tab-review-count").textContent]).toEqual(["", "", ""]);
    expect(d.el("review-list").innerHTML).not.toContain("A private request");
    expect(d.run("JSON.stringify([skillsList, skillPlaces, skillOpen, skillVersions, skillForm, skillCopyForm, skillImport, skillsArchived, skillReviews, reviewData])")).toBe("[null,null,null,[],null,null,null,null,[],null]");
  });
});

describe("text that other people wrote", () => {
  it("is only ever text", async () => {
    const evil = "<img src=x onerror=alert(1)>";
    const skills = demoSkills();
    for (const s of skills) for (const x of s.versions) Object.assign(x, { text: `${x.text}\n${evil}`, description: evil, author: x.author === ME ? ME : evil, reason: evil });
    const d = await page({ skills });
    // Setting innerHTML throws in these nodes, so getting here at all is the proof.
    await d.go("skills");
    expect(d.seen()).toContain(evil);
    await d.click("skill-row-repair");
    await d.click("skill-compare-2");
    await d.go("review");
    expect(d.review()).toContain(evil);
  });

  it("shows a character that does not show, and never fewer than the Worker finds", async () => {
    const d = await page();
    const shown = (text: string) => d.ctx.skillText(text).map((part: any) => (typeof part === "string" ? part : `[${part.textContent}]`)).join("");
    const same = [
      "plain\ttext\nline", "a\u200bb", "a\u202eb\u2066", "a\u00adb", "a\u0000b\u007f", "\ue000x", "a\u2028b\u2029", "a\u2800b", "a\u000bb", "a\u{e0041}b", "x\ufe0f",
      "\u0600\u0661 \u06dd", "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", "\u0645\u200c\u200c\u062e", "\u0915\u094d\u200d\u0937",
      "\u{1f469}\u200d\u{1f469}\u200d\u{1f466}", "\u2764\ufe0f", "1\ufe0f\u20e3", "\u{1f44d}\u{1f3fd}", "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
    ];
    for (const text of same) expect(shown(text), JSON.stringify(text)).toBe(showInvisible(text));
    // A letter that shows as nothing itself is shown, also with a joiner behind it.
    expect(shown("a\u3164\u200db")).toBe("a[U+3164][U+200D]b");
  });

  it("has words for every kind of finding, and for one it does not know", async () => {
    for (const locale of ["en", "it"] as const) {
      const d = await page({ locale });
      const words = [...FINDING_KINDS, "something_new"].map((kind) => d.ctx.skillLook(kind));
      expect(new Set(words).size).toBe(FINDING_KINDS.length + 1);
      expect(words.join()).not.toContain("skills.look");
    }
  });
});

it("finds the lines that changed, and gives up on pairing only when a text is huge", async () => {
  const d = await page();
  const diff = (a: string, b: string) => d.ctx.skillDiffLines(a, b).map(([kind, line, n]: any) => `${{ same: "=", add: "+", del: "-" }[kind as "same"]}${line}@${n}`);
  expect(diff("a\nb\nc\nd", "a\nc\nx\nd")).toEqual(["=a@1", "-b@0", "=c@2", "+x@3", "=d@4"]);
  expect(diff("a", "a")).toEqual(["=a@1"]);
  expect(diff("", "a")).toEqual(["-@0", "+a@1"]);
  const [x, y] = ["x", "y"].map((c) => Array.from({ length: 1100 }, (_, i) => c + i).join("\n"));
  const all = diff(`top\n${x}\nend`, `top\n${y}\nend`);
  expect([all.length, all[0], all.at(-1)]).toEqual([2202, "=top@1", "=end@1102"]);
});
