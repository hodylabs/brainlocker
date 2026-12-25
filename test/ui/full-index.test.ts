/** What Settings and the undo toast say when the search index is full, or when an undo is refused. */
import { describe, expect, it } from "vitest";
import { bootDashboard, settle, type Answer } from "./_dashboard-harness";

const boot = (answer: Answer) => bootDashboard({ stored: { sb_token: "t" }, answer: (req) => answer(req) ?? { body: { ok: true } } });
const pendingAnswers = (...bodies: object[]): Answer => (req) =>
  req.path === "/vectorize-pending" ? { body: bodies.length > 1 ? bodies.shift()! : bodies[0] } : undefined;

describe.each(["runVectorize", "indexRestored"])("%s", (fn) => {
  const press = async (...bodies: object[]) => {
    const page = await boot(pendingAnswers(...bodies));
    const btn = page.el("batch-btn");
    await page.ctx[fn](btn);
    await settle();
    return { btn, said: `${btn.innerHTML}\n${page.toasts.map((x: any) => x.message).join("\n")}` };
  };

  it("a full index: says so, without a tick, and can be pressed again", async () => {
    const { btn, said } = await press({ processed: 0, failed: 4, remaining: 4, index_refused: true });
    expect(said).toContain("The search index took no more. It may be full. 4 memories are still waiting");
    expect(btn.innerHTML).not.toContain("ti-check");
    expect(btn.disabled).toBe(false);
  });

  it("part of it done, then nothing more", async () => {
    const { btn, said } = await press({ processed: 25, failed: 0, remaining: 3 }, { processed: 0, failed: 0, remaining: 3 });
    expect(said).toContain("25 indexed, 3 still waiting. Try again in a few minutes.");
    expect(btn.innerHTML).not.toContain("ti-check");
    expect(btn.disabled).toBe(false);
  });

  it("all done keeps the tick", async () => {
    expect((await press({ processed: 4, failed: 0, remaining: 0 })).btn.innerHTML).toContain("ti-check");
  });
});

it("restored notes: after a request that failed the button can be pressed again, and only its own action runs", async () => {
  const page = await boot((req) => (req.path === "/vectorize-pending" ? { status: 500, body: {} } : undefined));
  const btn = page.el("batch-btn");
  await page.ctx.indexRestored(btn);
  expect([btn.disabled, btn.onclick]).toEqual([false, undefined]);
});

it("Settings > Upkeep gives the number, the likely reason and the help link", async () => {
  const page = await boot(() => undefined);
  page.ctx.renderVectorizeSection(3);
  const html = page.el("vectorize-section").innerHTML;
  expect(html).toContain("3 memories can&#39;t be found by meaning yet.");
  expect(html).toContain("the free search index may be full");
  expect(html).toContain('href="/help/ai-limit-and-costs#when-the-search-index-is-full"');
});

describe("a refused undo shows the dashboard's own words", () => {
  const toast = async (status: number, body: object, opts?: object) => {
    const page = await boot((req) => (req.path === "/undo" ? { status, body: { ok: false, error: "server words", ...body } } : undefined));
    const result = await page.ctx.apiUndo("m1");
    expect(page.ctx.undoResultToast(result, opts)).toEqual({ changed: false });
    return page.toasts.at(-1)!.message;
  };

  it("for what POST /undo sends", async () => {
    expect(await toast(409, { code: "changed" })).toMatch(/^It changed again in the meantime/);
    expect(await toast(409, { code: "synced_note" }, { provider: "Notion" })).toBe("This memory is synced from Notion. Change it in Notion instead.");
    expect(await toast(404, { gone: { reason: "purged", at: 1 } })).toBe("It was removed for good, so it cannot be brought back.");
  });

  it("and the server's where it has none", async () => {
    expect(await toast(409, { code: "synced_note" })).toBe("server words");
    expect(await toast(409, { code: "nothing_to_undo" })).toBe("server words");
    expect(await toast(404, {})).toBe("server words");
  });
});
