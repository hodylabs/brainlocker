/** What was found shows at once; the written answer has its place above it and fills in later, or not at all. */
import { describe, expect, it } from "vitest";
import { bootDashboard, settle } from "./_dashboard-harness";

const FOUND = [{ id: "m1", content: "Rent is due on Friday. ".repeat(200), tags: [], score: 90, created_at: 1 }];
const sse = (text: string) => `data: ${JSON.stringify({ response: text })}\n\ndata: [DONE]\n\n`;

async function ask(locale: "en" | "it" = "en") {
  const waiting: ((reply: { status?: number; body?: unknown }) => void)[] = [];
  const page = await bootDashboard({
    locale, stored: { sb_token: "t" },
    answer: (r) =>
      r.path === "/recall" ? { body: { ok: true, results: FOUND } }
      : r.path === "/chat" ? new Promise((resolve) => waiting.push(resolve))
      : ["/list", "/activity"].includes(r.path) ? { body: [] } : { body: { ok: true } },
  });
  // The fake page forgets removals; this one has to show them.
  const make = page.ctx.document.createElement;
  page.ctx.document.createElement = () => { const e = make(); e.remove = () => { e.gone = true; }; return e; };
  const shown = () => page.el("recall-messages").children.filter((c: any) => !c.gone);
  const row = () => shown().find((c: any) => c.className === "ex-a-row");
  const asked = page.ctx.sendRecall("rent");
  await settle();
  return {
    ...page, asked, shown, row, waiting,
    status: () => row().children[0], answer: () => row().children[1],
    chats: () => page.sent.filter((r) => r.path === "/chat"), recalls: () => page.sent.filter((r) => r.path === "/recall"),
  };
}

describe("a question on the dashboard", () => {
  it.each([["en", "Writing a summary", "The summary is ready."], ["it", "Sto scrivendo un riepilogo", "Il riepilogo è pronto."]] as const)("shows what was found while the answer is still being written (%s)", async (locale, writing, written) => {
    const p = await ask(locale);
    const order = p.shown().map((c: any) => c.className);
    expect(order.indexOf("ex-a-row")).toBeLessThan(order.indexOf("sources-toggle"));
    expect(order).toContain("sources-toggle");
    expect(p.shown().find((c: any) => c.className === "sources-toggle").innerHTML).toContain('style="display:flex"');
    expect([p.status().textContent, p.status().getAttribute("role"), p.answer().style.display]).toEqual([writing, "status", "none"]);
    p.waiting[0]({ body: sse("Rent is due **Friday**.") });
    await p.asked;
    expect(p.answer().innerHTML).toContain("<strong>Friday</strong>");
    expect([p.status().textContent, p.status().className, p.answer().style.display]).toEqual([written, "sr-only", ""]);
  });

  it("searches once, asks for no second summary, and sends the whole memories to be read", async () => {
    const p = await ask();
    p.waiting[0]({ body: sse("ok") });
    await p.asked;
    expect([p.recalls().length, p.chats().length]).toEqual([1, 1]);
    expect([p.recalls()[0].method, new URL(p.recalls()[0].url).search, p.recalls()[0].body]).toEqual(["POST", "", { query: "rent", topK: 5, hops: 1, full: true, synthesize: false }]);
    expect(p.chats()[0].body.memories.endsWith(`\n${FOUND[0].content}`)).toBe(true);
  });

  it.each([
    ["a new question", (p: any) => void p.ctx.sendRecall("heating")],
    ["another locker", (p: any) => { p.el("recall-layer").value = "company"; void p.ctx.sendRecall("rent"); }],
    ["another tag", (p: any) => p.ctx.onTagChange("home")],
    ["another project", (p: any) => p.ctx.onProjectFilterChange("roof")],
    ["back to home", (p: any) => p.ctx.returnHome()],
    ["another tab", (p: any) => p.ctx.switchTab("memories")],
  ])("%s takes the line away at once and drops the answer that comes late", async (_what, leave) => {
    const p = await ask();
    const old = p.row();
    leave(p);
    expect(old.gone).toBe(true);
    p.waiting[0]({ body: sse("LATE") });
    await p.asked;
    await settle();
    expect(old.children[1].textContent + old.children[1].innerHTML).toBe("");
    expect(p.shown().some((c: any) => /Something went wrong/.test(c.textContent))).toBe(false);
    // What was found stays.
    expect(p.shown().some((c: any) => c.className === "sources-toggle")).toBe(true);
  });

  it("a dropped answer is still read to its end: the Worker counts its AI use only then", async () => {
    const p = await ask();
    let cancelled = false;
    let feed: any;
    const body = new ReadableStream({ start(c) { feed = c; }, cancel() { cancelled = true; } });
    const before = p.ctx.fetch;
    p.ctx.fetch = (url: string, init: any) => (String(url).endsWith("/chat") ? Promise.resolve(new Response(body)) : before(url, init));
    const second = p.ctx.sendRecall("heating");
    await settle();
    feed.enqueue(new TextEncoder().encode('data: {"response":"Half"}\n\n'));
    await settle();
    p.ctx.dropSummary();
    feed.enqueue(new TextEncoder().encode(sse("LATE")));
    feed.close();
    await second;
    expect([cancelled, body.locked]).toEqual([false, false]);
    expect(p.row()).toBeUndefined();
  });

  it.each([["a reply it cannot read", false, 1], ["the same after they went home", true, 0]] as const)("%s", async (_what, wentHome, lines) => {
    const p = await ask();
    // As in a real page: what is taken away is no longer connected.
    const make = p.ctx.document.createElement;
    p.ctx.document.createElement = () => { const e = make(); e.isConnected = true; e.remove = () => { e.gone = true; e.isConnected = false; }; return e; };
    const before = p.ctx.fetch;
    p.ctx.fetch = async (url: string, init: any) => {
      if (!String(url).includes("/recall")) return before(url, init);
      if (wentHome) p.shown().at(-2).isConnected = false;
      return new Response(JSON.stringify({ ok: true, results: [null] }));
    };
    await p.ctx.sendRecall("heating");
    expect(p.shown().filter((c: any) => c.className === "recall-sys")).toHaveLength(lines);
  });

  it("a finished answer stays when they change the filter", async () => {
    const p = await ask();
    p.waiting[0]({ body: sse("Friday") });
    await p.asked;
    p.ctx.onTagChange("home");
    expect(p.row()).toBeDefined();
  });

  it("no text at all takes the line away; a failure says so in its place", async () => {
    const empty = await ask();
    empty.waiting[0]({ body: "data: [DONE]\n\n" });
    await empty.asked;
    expect(empty.row()).toBeUndefined();
    const failed = await ask();
    failed.waiting[0]({ status: 500, body: { ok: false } });
    await failed.asked;
    expect(failed.status().textContent).toBe("Something went wrong. Check your connection and try again.");
    expect(failed.status().className).toBe("recall-sys");
  });

  it("Try again asks the last question and leaves the new one that is being typed", async () => {
    const p = await ask();
    p.waiting[0]({ body: sse("Friday") });
    await p.asked;
    p.el("recall-input").value = "heat";
    void p.ctx.askAgainButton("rent").onclick();
    await settle();
    expect([p.recalls().length, p.recalls()[1].body.query, p.el("recall-input").value]).toEqual([2, "rent", "heat"]);
    p.el("recall-input").value = "heating";
    void p.ctx.sendRecall();
    await settle();
    expect([p.recalls()[2].body.query, p.el("recall-input").value]).toEqual(["heating", ""]);
  });
});
