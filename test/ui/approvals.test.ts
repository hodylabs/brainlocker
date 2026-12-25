/** The Review screen, and every place that must say "waiting" and not "shared". */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Sent } from "./_dashboard-harness";
import { lockersBody } from "./_lockers-stub";

const TEAM = { id: "ws-t", name: "Design Team", memberCount: 6, role: "member", mode: "approval", reviews: true };
const MINE = { defaultShare: "", orgDefault: "personal", effectiveDefault: "personal", defaultTeamId: "" };
const item = (over: Record<string, unknown> = {}) => ({
  id: "r1", kind: "share", team: { id: "ws-t", name: "Design Team" }, requester: "Sam Cole", created_at: Date.now() - 60_000,
  text: "The grid is 30 ft", tags: ["structure"], source: "claude", written_at: 1_760_000_000_000, when_at: null, when_kind: null, when_label: null, when_source: null,
  valid_from: null, valid_until: null, standing: false, capsule: false, unseen: 0, unseen_at: [], version: "v1", ...over,
});

type State = { team?: object; count?: object; toReview?: object; mine?: object[]; decide?: (r: Sent) => object | undefined; extra?: (r: Sent) => object | undefined; locale?: "en" | "it"; hash?: string };
async function page(s: State = {}) {
  const d = await bootDashboard({
    locale: s.locale, hash: s.hash, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (req) => {
      const given = s.extra?.(req);
      if (given) return given as any;
      if (req.path === "/health") return { body: { ok: true, team: true } };
      if (req.path === "/team/workspaces") return { body: { ok: true, teams: [{ ...TEAM, ...s.team }], approvals: true } };
      if (req.path === "/team/me") return { body: { ok: true, profile: MINE } };
      if (req.path === "/approvals/count") return { body: { ok: true, to_review: 0, mine: 0, reviewer: false, ...s.count } };
      if (req.path === "/approvals") {
        return { body: { ok: true, ...(req.url.includes("view=mine") ? { requests: s.mine ?? [] } : { requests: [], waiting: 0, ...s.toReview }) } };
      }
      if (req.path.startsWith("/approvals/")) return (s.decide?.(req) as any) ?? { body: { ok: true, status: "approved" } };
      if (req.path === "/list") return { body: [] };
      return { body: { ok: true } };
    },
  });
  await settle();
  return d;
}
const open = async (d: any) => { d.ctx.switchTab("review"); await settle(); return d.el("review-list").innerHTML as string; };
const tabs = (d: any) => ["sb-tab-review", "tab-review"].map((id) => d.el(id).style.display);
const badges = (d: any) => ["sb-tab-review-count", "tab-review-count"].map((id) => [d.el(id).style.display, d.el(id).textContent]);
const decided = (d: any, action: string) => d.sent.filter((r: Sent) => r.path.endsWith(`/${action}`));

describe("the tab", () => {
  it("ships hidden, and stays hidden with no question asked where no team reviews", async () => {
    expect(HTML).toMatch(/id="sb-tab-review"[^>]*display: none/);
    const d = await page({ team: { mode: "open", reviews: undefined } });
    expect(tabs(d)).toEqual(["none", "none"]);
    expect(d.paths().filter((p: string) => p.startsWith("/approvals"))).toEqual([]);
  });

  it("shows the number to an approver, and hides the number at zero", async () => {
    const some = await page({ count: { reviewer: true, to_review: 3 } });
    expect(tabs(some)).toEqual(["", ""]);
    expect(badges(some)).toEqual([["", "3"], ["", "3"]]);
    const none = await page({ count: { reviewer: true } });
    expect(tabs(none)).toEqual(["", ""]);
    expect(badges(none)).toEqual([["none", ""], ["none", ""]]);
  });

  it("shows for someone with a request, who starts at their own, and not for someone with neither", async () => {
    const d = await page({ count: { mine: 1 }, mine: [] });
    expect(tabs(d)).toEqual(["", ""]);
    await open(d);
    expect(d.sent.filter((r: Sent) => r.path === "/approvals").map((r: Sent) => r.url)).toEqual([`${ORIGIN}/approvals?view=mine`]);
    expect(tabs(await page())).toEqual(["none", "none"]);
  });

  it("goes by what could be read when the notes or the skills could not, and never shows fewer than before", async () => {
    let down = "/skills";
    const counts = { notes: 3, skills: 0 };
    const skill = { id: "s", waiting_for_me: true, waiting_mine: false };
    const d = await page({ extra: (r) => {
      if (r.path === down) return { status: 503, body: { ok: false } };
      if (r.path === "/lockers") return { body: lockersBody([{ ...TEAM, mode: "open" }]) };
      if (r.path === "/skills") return { body: { ok: true, lockers: [], skills: Array.from({ length: counts.skills }, () => skill) } };
      return r.path === "/approvals/count" ? { body: { ok: true, reviewer: false, mine: 0, to_review: counts.notes } } : undefined;
    } });
    const read = async (what: string, notes: number, skills: number) => { down = what; Object.assign(counts, { notes, skills }); await d.ctx.loadReviewCount(); return [tabs(d)[0], badges(d)[0][1]]; };
    expect([tabs(d)[0], badges(d)[0][1]]).toEqual(["", "3"]);
    expect(await read("", 3, 2)).toEqual(["", "5"]);
    expect(await read("/skills", 1, 2)).toEqual(["", "5"]);
    expect(await read("/approvals/count", 3, 1)).toEqual(["", "5"]);
    expect(await read("/skills", 7, 2)).toEqual(["", "7"]);
    expect(await read("", 0, 0)).toEqual(["none", ""]);
    expect(await read("/approvals/count", 0, 2)).toEqual(["", "2"]);
    expect(d.run("reviewTab")).toBe("to_review");
    d.ctx.forgetReview();
    expect(await read("/approvals/count", 4, 0)).toEqual(["none", ""]);
  });

  it("opens from a notice's link, on load and in an open page", async () => {
    const d = await page({ hash: "#review", count: { reviewer: true, to_review: 1 }, toReview: { requests: [item()], waiting: 1 } });
    expect(d.run("currentTab")).toBe("review");
    expect(d.el("review-list").innerHTML).toContain("The grid is 30 ft");
    expect(d.ctx.location.hash).toBe("");
    d.ctx.switchTab("home");
    d.ctx.location.hash = "#review";
    await d.fire("hashchange");
    expect(d.run("currentTab")).toBe("review");
  });
});

describe("what an approver sees", () => {
  const see = async (over: Record<string, unknown>, locale?: "it") => open(await page({ locale, count: { reviewer: true, to_review: 1 }, toReview: { requests: [item(over)], waiting: 1 } }));

  it("the text as text, with everything else that would be published", async () => {
    const html = await see({
      text: `<img src=x onerror=alert(1)>`, requester: "<b>Sam</b>", tags: ["structure", "project:elm", "kind:semantic", "status:canonical", "duplicate-candidate"],
      when_at: 1_800_000_000_000, when_label: "<i>Send drawings</i>", when_source: "model", valid_until: 1_900_000_000_000,
    });
    expect(html).not.toMatch(/<img|<b>|<i>S/);
    for (const part of ["&lt;img src=x onerror=alert(1)&gt;", "&lt;b&gt;Sam&lt;/b&gt;", "Design Team", "structure", "elm", "duplicate-candidate", "&lt;i&gt;Send drawings&lt;/i&gt;", "Found in the text", "True until", "From: claude", "Written"]) {
      expect(html, part).toContain(part);
    }
  });

  it("drops nothing: a second value, a repeated tag, a project with no name and a field it has never heard of are all on screen", async () => {
    const html = await see({
      tags: ["kind:semantic", "kind:episodic", "status:canonical", "status:draft", "volatility:durable", "volatility:state", "volatility:odd", "project:elm", "project:", "twice", "twice", "standing:active", "capsule:core"],
      standing: true, capsule: true, when_at: null, when_kind: "due", when_label: "orphan <label>", reach: "every <team>", extra: { deep: [1] }, unheard: 0,
    });
    for (const part of ["kind:episodic", "status:draft", "volatility:state", "volatility:odd", "project:", "standing:active", "capsule:core"]) expect(html, part).toContain(`<span class="tag-chip">${part}</span>`);
    expect(html.match(/<span class="tag-chip">twice<\/span>/g)).toHaveLength(2);
    expect(html).not.toContain(`<span class="tag-chip">kind:semantic</span>`);
    for (const part of ["when_kind: due", "when_label: orphan &lt;label&gt;", "reach: every &lt;team&gt;", "extra: {&quot;deep&quot;:[1]}", "unheard: 0"]) expect(html, part).toContain(part);
    // What the card already says in words, or uses to work, is not said again.
    expect(html).not.toMatch(/(version|unseen_at|old_text|requester|source|standing): /);
  });

  it("calls the dashboard by its name, and any other source as it came", async () => {
    expect(await see({ source: "web-ui" })).toContain("From: dashboard");
    expect(await see({ source: "web-ui-copy" })).toContain("From: web-ui-copy");
  });

  it("names the kind of date beside it", async () => {
    expect(await see({ when_at: 1_800_000_000_000, when_kind: "due", when_source: "explicit" })).toMatch(/Date: [^<]*due[^<]*Set by hand/);
  });

  it("says clearly what reaches every member's AI tools", async () => {
    expect(await see({ standing: true, tags: ["standing:active"] })).toContain("Every AI tool of everyone in the locker will be told it.");
    expect(await see({ capsule: true, tags: ["capsule:core"] })).toContain("always start with");
    expect(await see({})).not.toMatch(/standing instruction|always start with/);
  });

  it("counts characters that do not show and marks where they are", async () => {
    const html = await see({ text: "ab​c‎", unseen: 2, unseen_at: [2, 4] });
    expect(html).toContain("This text holds 2 characters you cannot see.");
    expect(html).toContain(`ab<span class="tag-chip">U+200B</span>c<span class="tag-chip">U+200E</span>`);
    expect(await see({ text: "a​", unseen: 1, unseen_at: [1] }, "it")).toContain("Questo testo contiene 1 carattere che non puoi vedere.");
  });

  it("an edit shows the old and the new text, and what happens to the tags", async () => {
    const html = await see({ kind: "edit", old_text: "Due Thursday", text: "Due Wednesday", tags_added: ["weekly"], tags_removed: ["dates"] });
    expect(html.indexOf("Due Thursday")).toBeLessThan(html.indexOf("Due Wednesday"));
    for (const part of ["wants to change a memory", "Now", "After the change", "Adds the tag weekly", "Removes the tag dates"]) expect(html).toContain(part);
  });

  it("without a sign-in: how many wait and why, and nothing to press", async () => {
    const words = { sign_in: "single sign-on. A token is not enough", not_set_up: "no single sign-on" };
    for (const [blocked, why] of Object.entries(words)) {
      const html = await open(await page({ count: { reviewer: true, to_review: 2 }, toReview: { requests: [], waiting: 2, blocked } }));
      expect(html).toContain("2 requests waiting");
      expect(html).toContain(why);
      expect(html).not.toContain("<button");
    }
  });

  it("says which links the team would see, and when the memory was released from a hold", async () => {
    const links = [{ type: "supersedes", from_this: true, memory: "<b>Old grid</b>" }, { type: "relates_to", from_this: false, memory: null }];
    const html = await see({ links, released_at: 1_760_000_000_000 });
    for (const part of ["This memory → Supersedes → “&lt;b&gt;Old grid&lt;/b&gt;”", "A memory you cannot see yet → Related to → this memory", "held as suspicious, and released by hand on"]) expect(html).toContain(part);
    expect(html).not.toMatch(/links: |released_at: /);
    expect(await see({ links: [], released_at: null, released_before: false })).not.toMatch(/→|released/);
    const before = await see({ released_at: null, released_before: true });
    expect(before).toContain("held as suspicious before, and released by hand.");
    expect(before).not.toContain("released_before");
    expect(await see({ links }, "it")).toContain("Un ricordo che non puoi ancora vedere → Collegato a → questo ricordo");
  });

  it("speaks Italian", async () => {
    const html = await see({}, "it");
    for (const part of ["Approva", "Rifiuta…", "vuole spostare questo in: Design Team"]) expect(html).toContain(part);
  });
});

describe("deciding", () => {
  async function queue(decide: State["decide"], after: object[] = []) {
    const s: State = { count: { reviewer: true, to_review: 1 }, toReview: { requests: [item()], waiting: 1 } };
    const d = await page({ ...s, get toReview() { return s.toReview; }, decide: (r) => { s.toReview = { requests: after, waiting: after.length }; return decide?.(r); } } as State);
    await open(d);
    return d;
  }

  it("approves what was on screen, and the item leaves the list", async () => {
    const d = await queue(undefined);
    await d.ctx.approveReview("r1");
    await settle();
    expect(decided(d, "approve").map((r: Sent) => [r.path, r.body])).toEqual([["/approvals/r1/approve", { version: "v1" }]]);
    expect(d.el("review-list").innerHTML).not.toContain("The grid is 30 ft");
    expect(d.el("review-list").innerHTML).toContain("Nothing to review");
    expect(d.toasts.at(-1)!.message).toBe("Approved. It is now in Design Team, and everyone in it can see it.");
  });

  it("when it changed: reads it again and asks for another look", async () => {
    const d = await queue(() => ({ status: 409, body: { ok: false, status: "changed" } }), [item({ tags: ["private"], version: "v2" })]);
    await d.ctx.approveReview("r1");
    await settle();
    expect(d.el("review-list").innerHTML).toContain("private");
    expect(d.toasts.at(-1)!.message).toBe("It changed since you opened it. Look at it again.");
    await d.ctx.approveReview("r1");
    expect(decided(d, "approve").at(-1)!.body).toEqual({ version: "v2" });
  });

  it.each([
    [{ status: "changed" }, "The text changed, so this request ended."],
    [{ status: "already_decided", decision: "approved" }, "Someone else already approved this."],
    [{ status: "already_decided", decision: "rejected" }, "Someone else already rejected this."],
    [{ status: "already_decided", decision: "closed" }, "This request has already ended."],
    [{ status: "not_found" }, "You can no longer review this one."],
  ])("%o leaves the list and says what happened", async (answer, said) => {
    const d = await queue(() => ({ status: 409, body: { ok: false, ...answer } }));
    await d.ctx.approveReview("r1");
    await settle();
    expect(d.toasts.at(-1)!.message).toContain(said);
    expect(d.el("review-list").innerHTML).toContain("Nothing to review");
  });

  it("rejecting needs a reason, sends it, and keeps it when the Worker refuses the words", async () => {
    let refuse = true;
    const d = await queue(() => (refuse ? { status: 422, body: { ok: false, error: "That looks like a key" } } : { body: { ok: true, status: "rejected" } }));
    d.ctx.startRejecting("r1");
    expect(d.el("review-list").innerHTML).toContain("review-reason");
    await d.ctx.sendRejection("r1");
    expect(decided(d, "reject")).toEqual([]);
    expect(d.el("review-reason-error").textContent).toContain("Say why");
    d.el("review-reason").value = " Already in the handbook ";
    await d.ctx.sendRejection("r1");
    expect(d.el("review-reason-error").textContent).toBe("That looks like a key");
    expect(d.el("review-reason").value).toContain("handbook");
    refuse = false;
    await d.ctx.sendRejection("r1");
    await settle();
    expect(decided(d, "reject").at(-1)!.body).toEqual({ reason: "Already in the handbook" });
    expect(d.toasts.at(-1)!.message).toBe("Rejected. The author can see why.");
  });
});

describe("keeping one's place", () => {
  const three = () => [item({ id: "a" }), item({ id: "b", text: "Second" }), item({ id: "c", text: "Third" })];
  const start = async (requests: any[]) => {
    const s = { requests, waiting: requests.length };
    const d = await page({ count: { reviewer: true, to_review: 1 }, toReview: undefined, extra: (r) => (r.path === "/approvals" ? { body: { ok: true, ...s } } : undefined) });
    await open(d);
    return { d, show: (next: any[]) => { s.requests = next; s.waiting = next.length; } };
  };
  const focused = (d: any, id: string) => d.el(id).focused;

  it("after a decision the focus goes to the next one, and to the tab when there is none", async () => {
    const { d, show } = await start(three());
    show(three().filter((r) => r.id !== "b"));
    await d.ctx.approveReview("b");
    expect(focused(d, "review-item-c")).toBe(1);
    show([item({ id: "a" })]);
    await d.ctx.approveReview("c");
    expect(focused(d, "review-item-a")).toBe(1);
    show([]);
    await d.ctx.approveReview("a");
    expect(focused(d, "review-tab-to_review")).toBe(1);
    expect(d.el("review-list").innerHTML).not.toContain("review-item");
  });

  it("one that changed keeps the focus, and another that changed in the same reload says so", async () => {
    const { d, show } = await start(three());
    expect(d.el("review-list").innerHTML).not.toContain("changed since you last looked");
    show([item({ id: "b", version: "v2" }), item({ id: "c" })]);
    await d.ctx.approveReview("a");
    const html = d.el("review-list").innerHTML as string;
    expect(html.split("changed since you last looked")).toHaveLength(2);
    expect(html.indexOf("changed since you last looked")).toBeLessThan(html.indexOf("review-item-c"));
    await d.ctx.approveReview("b");
    expect(focused(d, "review-item-b")).toBe(2);
  });

  it("a reason that is being written keeps the keyboard and the caret when the list is drawn again", async () => {
    const { d } = await start(three());
    d.ctx.startRejecting("b");
    d.ctx.keepReviewReason("Half a reason");
    const field = d.el("review-reason");
    Object.assign(field, { id: "review-reason", selectionStart: 4 });
    const carets: number[][] = [];
    field.setSelectionRange = (...at: number[]) => { carets.push(at); };
    const before = field.focused;
    d.ctx.document.activeElement = null;
    d.ctx.renderReviewList();
    expect([field.focused, carets]).toEqual([before, []]); // it does not take the keyboard from anywhere else
    d.ctx.document.activeElement = field;
    d.ctx.renderReviewList();
    expect(field.focused).toBeGreaterThan(before);
    expect(new Set(carets.map(String))).toEqual(new Set(["4,4"]));
  });

  it("a half-written reason is still there after leaving the tab or deciding another, and gone once sent or cancelled", async () => {
    const { d, show } = await start(three());
    const html = () => d.el("review-list").innerHTML as string;
    d.ctx.startRejecting("b");
    d.ctx.keepReviewReason("Half <a> reason");
    d.ctx.switchTab("home");
    await settle();
    await open(d);
    expect(html()).toContain(">Half &lt;a&gt; reason</textarea>");
    await d.ctx.openReviewTab("mine");
    await d.ctx.openReviewTab("to_review");
    expect(html()).toContain("Half &lt;a&gt; reason");
    show(three().filter((r) => r.id !== "a"));
    await d.ctx.approveReview("a");
    expect(html()).toContain("Half &lt;a&gt; reason");
    d.ctx.startRejecting("");
    d.ctx.startRejecting("b");
    expect(html()).not.toContain("Half");
  });
});

describe("my requests", () => {
  const own = (over: object) => ({ id: "q", kind: "share", status: "pending", team: { id: "ws-t", name: "Design Team" }, created_at: 1, decided_at: null, memory_id: "m", text: "<u>mine</u>", reason: null, decided_by: null, ...over });

  it("each says where it stands, with the reason, and only a waiting one can be withdrawn", async () => {
    const d = await page({ count: { mine: 5 }, mine: [own({}), own({ id: "b", status: "rejected", reason: "<s>No</s>", decided_by: "Gina" }), own({ id: "c", status: "withdrawn", edited: true }), own({ id: "e", status: "closed", text: null })] });
    const html = await open(d);
    for (const part of ["Waiting for approval", "Rejected by Gina", "Reason: &lt;s&gt;No&lt;/s&gt;", "the text changed", "moved or was deleted", "&lt;u&gt;mine"]) expect(html).toContain(part);
    expect(html.match(/withdrawReview/g)).toHaveLength(1);
    await d.ctx.withdrawReview("q");
    await settle();
    expect(decided(d, "withdraw").map((r: Sent) => r.path)).toEqual(["/approvals/q/withdraw"]);
    expect(d.toasts.at(-1)!.message).toBe("Withdrawn");
  });

  it("an edit that was not approved keeps its text, to copy or to dismiss, and is not told to send it again", async () => {
    const copied: string[] = [];
    for (const [locale, words] of [["en", ["Copy text", "Dismiss", "kept here until"]], ["it", ["Copia il testo", "Elimina", "resta qui fino al"]]] as const) {
      const kept = { kind: "edit", kept: true, decided_at: 1_760_000_000_000, text: "<i>long</i> text" };
      const d = await page({ locale, count: { mine: 2 }, mine: [own({ ...kept, id: "a", status: "rejected" }), own({ ...kept, id: "b", status: "withdrawn", edited: true }), own({ id: "c", status: "withdrawn", edited: true })] });
      const html = await open(d);
      for (const word of words) expect(html.split(word)).toHaveLength(3);
      expect(html.match(/Send it again|Inviala di nuovo/g)).toHaveLength(1);
      expect(html).not.toContain("<i>");
      d.ctx.navigator.clipboard = { writeText: async (text: string) => { copied.push(text); } };
      await d.ctx.copyReviewText("a");
      await d.ctx.dismissReview("a");
      await settle();
      expect(decided(d, "dismiss").map((r: Sent) => r.path)).toEqual(["/approvals/a/dismiss"]);
    }
    expect(copied).toEqual(["<i>long</i> text", "<i>long</i> text"]);
  });

  it("tells an approver that the author of an overtaken edit still has the text", async () => {
    const d = await page({ count: { reviewer: true, to_review: 1 }, toReview: { requests: [item({ kind: "edit", old_text: "a" })], waiting: 1 }, decide: () => ({ status: 409, body: { ok: false, status: "changed" } }) });
    await open(d);
    d.run(`readReview = () => { reviewData = { requests: [], waiting: 0 }; return {} }`);
    await d.ctx.approveReview("r1");
    expect(d.toasts.at(-1)!.message).toBe("The memory’s text changed, so this request ended. Its author still has the text they proposed.");
  });
});

describe("what waits is never called shared", () => {
  const PENDING = { id: "r9", team: { id: "ws-t", name: "Design Team" } };
  const waits = (path: string, body: object = {}) => (r: Sent) => (r.path === path ? { status: 202, body: { ok: true, id: "m1", status: "pending", pending: PENDING, ...body } } : undefined);
  const everythingSaid = (d: any) => d.toasts.map((t: any) => t.message).join(" | ");

  it("the composer says where the note goes before, and that it waits after", async () => {
    const d = await page({ extra: waits("/capture") });
    d.ctx.onHomeLayerChange("team:ws-t");
    expect(d.el("home-layer-hint").textContent).toBe("This one waits for approval in Design Team.");
    d.el("home-field").value = "The grid is 30 ft";
    await d.ctx.submitHome();
    await settle();
    const receipt = d.el("home-more").children.at(-1).innerHTML;
    expect(receipt).toContain("kept in My Locker, waiting for approval");
    expect(receipt).not.toContain("stored");
    expect(everythingSaid(d)).toBe("Waiting for approval in Design Team");
  });

  it("a save that could not be sent says so, with the Worker's reason", async () => {
    const d = await page({ extra: (r) => (r.path === "/capture" ? { body: { ok: true, id: "m1", not_sent: "It is <held>" } } : undefined) });
    d.el("home-field").value = "The grid is 30 ft";
    await d.ctx.submitHome();
    await settle();
    expect(d.el("home-more").children.at(-1).innerHTML).toContain("It is &lt;held&gt;");
    expect(everythingSaid(d)).toBe("Saved to My Locker, not sent for approval");
  });

  it("moving one, with a Withdraw that works", async () => {
    const d = await page({ extra: waits("/share") });
    await d.ctx.moveEntry("m1", "personal", "ws-t");
    await settle();
    expect(everythingSaid(d)).toBe("Waiting for approval in Design Team");
    expect(d.toasts[0].action).toBe("Withdraw");
    await d.toasts[0].onAction!();
    expect(decided(d, "withdraw")[0].path).toBe("/approvals/r9/withdraw");
  });

  it("moving many: those that wait are counted apart", async () => {
    const d = await page({ extra: (r) => (r.path === "/share" ? (r.body.id === "m2" ? { body: { ok: true, status: "shared" } } : waits("/share")(r)) : undefined) });
    d.run(`selectMode = true; renderedEntries = ["m1", "m2", "m3"].map((id) => ({ id, content: id, workspace: "personal" })); for (const id of ["m1", "m2", "m3"]) selectedMemoryIds.add(id)`);
    await d.ctx.confirmBulkMove();
    expect(d.el("confirm-body").textContent).toContain("only after an approver says yes");
    await d.confirm();
    expect(everythingSaid(d)).toContain("2 wait for approval");
    expect(everythingSaid(d)).not.toMatch(/\b3\b/);
  });

  it("the sheet that asks which locker marks the one that reviews", async () => {
    const two = [TEAM, { id: "ws-o", name: "Open Team", memberCount: 2, role: "member", mode: "open" }];
    const d = await page({ extra: (r) => (r.path === "/team/workspaces" ? { body: { ok: true, teams: two } } : undefined) });
    const { choices } = d.run(`lockerChoices(moveTargets("personal"))`);
    expect(choices.options.map((o: any) => [o.label, /reviewed first/.test(o.note)])).toEqual([["Design Team", true], ["Open Team", false]]);
    expect([choices.confirmLabel("ws-t"), choices.confirmLabel("ws-o")]).toEqual(["Send to Design Team for approval", "Move to Open Team"]);
    expect(d.run(`reviewSentence(["ws-t"])`)).toContain("approver");
  });

  it.each([["/update", "saveEdit", "edit-textarea", "pendingEditId"], ["/append", "saveAppend", "append-textarea", "pendingAppendId"]])("%s of a team memory waits, and offers no Undo of something that did not happen", async (path, fn, field, pending) => {
    const d = await page({ extra: waits(path) });
    d.run(`${pending} = "m1"`);
    d.el(field).value = "New text";
    await d.ctx[fn]();
    await settle();
    expect(everythingSaid(d)).toBe("Waiting for approval in Design Team");
    expect(d.toasts[0].action).toBe("Withdraw");
  });

  it("an approver's own words stay as they are", async () => {
    const d = await page({ team: { role: "approver" } });
    d.ctx.onHomeLayerChange("team:ws-t");
    expect(d.el("home-layer-hint").textContent).toBe("Who can see it: 6 people.");
    expect(d.run(`reviewSentence(["ws-t"])`)).toBe("");
  });
});

describe("a card whose memory waits", () => {
  const card = (d: any, over: object) => d.run(`makeRecentCard(${JSON.stringify({ id: "m1", content: "The grid", tags: "[]", source: "api", created_at: 1, workspace: "personal", can_edit: true, ...over })}).innerHTML`) as string;
  // Not a team this page knows, so the name is the Worker's, which is untrusted text.
  const team = { id: "ws-x", name: "<Design>" };
  it("says so and offers Withdraw instead of Move", async () => {
    const d = await page();
    const html = card(d, { waiting: { id: "r1", kind: "share", team } });
    expect(html).toContain("Waiting for approval to join &lt;Design&gt;");
    expect(html).toContain("withdraw-btn");
    expect(html).not.toContain("share-btn");
    const edited = card(d, { workspace: "company", waiting: { id: "r1", kind: "edit", team } });
    expect(edited).toContain("A change waits for approval in &lt;Design&gt;");
    for (const part of ["withdraw-btn", "share-btn"]) expect(edited).toContain(part);
    expect(card(d, {})).not.toContain("withdraw-btn");
    await d.ctx.withdrawFromCard("r1");
    await settle();
    expect(decided(d, "withdraw").map((r: Sent) => r.path)).toEqual(["/approvals/r1/withdraw"]);
    expect(d.toasts.at(-1)!.message).toBe("Withdrawn");
    expect(d.sent.at(-1)!.path === "/list" || d.paths().lastIndexOf("/list") > d.paths().indexOf("/approvals/r1/withdraw")).toBe(true);
  });
});

describe("new text for a memory that waits to join a team", () => {
  it("says it left the queue and offers to send it again, once, and only for one that waited", async () => {
    const d = await page();
    const team = { id: "ws-t", name: "Design" };
    const draw = (waiting: object | null) => d.run(`makeRecentCard(${JSON.stringify({ id: "m1", content: "The grid", tags: "[]", source: "api", created_at: 1, workspace: "personal", can_edit: true, waiting })})`);
    const edit = async () => {
      d.ctx.openEdit("m1", "The grid", []);
      Object.assign(d.el("edit-textarea"), { value: "The new grid", setSelectionRange: () => {} });
      await d.ctx.saveEdit();
      await settle();
      return d.toasts.at(-1)!;
    };
    draw({ id: "r1", kind: "share", team });
    const told = await edit();
    expect(told.message).toBe("Saved. With new text it no longer waits for Design Team.");
    expect(told.action).toBe("Send again");
    await told.onAction!();
    await settle();
    expect(d.sent.filter((r: Sent) => r.path === "/share").map((r: Sent) => r.body)).toEqual([expect.objectContaining({ id: "m1", team: "ws-t" })]);
    expect((await edit()).message).not.toContain("no longer waits");
    draw({ id: "r2", kind: "share", team });
    draw(null);
    expect((await edit()).message).not.toContain("no longer waits");
  });
});

describe("a memory whose edits wait", () => {
  it("keeps Append, Edit and Forget, and holds the status, Stop, Release and Undo", async () => {
    const d = await page();
    d.ctx.applyAuthorLock({ id: "m1", can_edit: true, edit_review: true });
    for (const id of ["view-btn-append", "view-btn-edit", "view-btn-forget"]) expect([id, d.el(id).disabled]).toEqual([id, false]);
    for (const id of ["view-standing-stop", "view-held-release"]) {
      expect([id, d.el(id).disabled]).toEqual([id, true]);
      expect(d.el(id).title).toContain("This locker reviews changes.");
    }
    const row = { seq: 1, kind: "change", can_undo: true, at: 1, reason: "update" };
    const draw = (entry: object) => d.run(`renderHistoryChangeRow(${JSON.stringify(row)}, 0, [${JSON.stringify(row)}], ${JSON.stringify(entry)}, new Map())`);
    expect(draw({ id: "m1" })).toContain(`data-action="undo"`);
    expect(draw({ id: "m1", edit_review: true })).not.toContain(`data-action="undo"`);
  });
});

describe("choosing it for a team", () => {
  it("is offered, and held back with the reason where nobody could approve", async () => {
    for (const [possible, locked] of [[true, false], [false, true]] as const) {
      const d = await page({ extra: (r) => (r.path === "/team/workspaces" ? { body: { ok: true, teams: [{ ...TEAM, role: "owner", mode: "open", people: [] }], approvals: possible } } : undefined) });
      d.run(`renderTeamOne(teamWorkspaces[0])`);
      const html = d.el("team-one-mode").innerHTML;
      expect(html).toContain(`value="approval"${locked ? " disabled" : ""}>`);
      expect(html.includes("needs single sign-on")).toBe(locked);
    }
  });
});
