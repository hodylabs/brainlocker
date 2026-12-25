/** Home: two notes that may disagree, and the switch in Settings. */
import { describe, expect, it, vi } from "vitest";
import { bootDashboard, settle, type Answer } from "./_dashboard-harness";

const EVIL = `<img src=x onerror=alert(1)> "it's"`;
const pair = { id: 7, version: "5-6", older: { id: "a", content: `Orchard ${EVIL}`, created_at: 1_700_000_000_000 }, newer: { id: "b", content: "Meadow", created_at: 1_710_000_000_000 } };

async function boot(reply: Answer = () => undefined, locale: "en" | "it" = "en") {
  const d = await bootDashboard({ locale, answer: (r) => reply(r) ?? { body: { ok: true } } });
  d.ctx.panels = [];
  d.run("boardPanel = (id, o) => { const p = { id, ...o, className: '', body: {} }; return p }; fitThread = () => {}; board = { appendChild: (p) => panels.push(p) }");
  const render = (contradictions: unknown) => { d.ctx.brief = { contradictions }; d.run("panels.length = 0; renderDecisionPanel(board, brief)"); return d.ctx.panels[0]; };
  return { d, render };
}
/** A card as the page has it: enough of it for the answer to work on. */
function card() {
  const made: any = { innerHTML: "", dataset: { version: "5-6" }, classes: [], classList: { add: (...c: string[]) => made.classes.push(...c) }, firstElementChild: { focus() { made.focused = true; } } };
  const btn: any = { textContent: "x", disabled: false, focus() {}, classList: { add() {}, remove() {} }, closest: () => made };
  made.querySelectorAll = () => [btn];
  made.closest = () => null;
  return { made, btn };
}

describe("a pair on Home", () => {
  it("shows both notes as text, with three answers", async () => {
    const { render } = await boot();
    const { body, sub } = render({ total: 4, items: [pair] });
    expect(sub).toBe("Nothing changes until you decide");
    expect(body.innerHTML).not.toContain("<img");
    expect(body.innerHTML).toContain("Orchard &lt;img src=x");
    expect(body.innerHTML.indexOf("Orchard")).toBeLessThan(body.innerHTML.indexOf("Meadow"));
    expect([...body.innerHTML.matchAll(/answerClash\((\d+), '(\w+)', this\)/g)].map((m: any) => `${m[1]} ${m[2]}`)).toEqual(["7 newer", "7 older", "7 both"]);
    expect(body.innerHTML).toContain("3 more pairs wait after these");
  });

  it("is not there without pairs, and speaks Italian", async () => {
    const { render } = await boot(undefined, "it");
    expect(render(undefined)).toBeUndefined();
    expect(render({ total: 1, items: [pair] }).body.innerHTML).toContain("È giusta la nuova");
  });
});

describe("an answer", () => {
  it.each([["newer", "a", "The old note now has an end date"], ["older", "b", "The new note is marked as not to be used"]])("%s: says what was done, and Undo is that of the note", async (what, retired, words) => {
    const { d } = await boot((r) => (r.path === "/contradictions/answer" ? { body: { ok: true, retired } } : undefined));
    const { made, btn } = card();
    await d.ctx.answerClash(7, what, btn);
    expect(d.sent.find((r) => r.path === "/contradictions/answer")!.body).toEqual({ id: 7, answer: what, version: "5-6" });
    expect(made.innerHTML).toContain(words);
    expect(made.focused).toBe(true);
    await d.toasts.at(-1)!.onAction!();
    await settle();
    expect(d.sent.find((r) => r.path === "/undo")!.body).toMatchObject({ id: retired });
  });

  it("both are fine: Undo asks again, and touches no note", async () => {
    const { d } = await boot();
    await d.ctx.answerClash(7, "both", card().btn);
    await d.toasts.at(-1)!.onAction!();
    await settle();
    expect(d.sent.filter((r) => r.path === "/contradictions/answer").map((r) => r.body.answer)).toEqual(["both", "ask_again"]);
    expect(d.paths()).not.toContain("/undo");
  });

  it("refused: says why and gives the buttons back", async () => {
    const { d } = await boot((r) => (r.path === "/contradictions/answer" ? { status: 409, body: { ok: false, code: "changed", error: "x" } } : undefined));
    const { made, btn } = card();
    await d.ctx.answerClash(7, "newer", btn);
    expect(d.toasts.at(-1)!.message).toMatch(/nothing to decide/);
    expect(btn).toMatchObject({ disabled: false, textContent: "x" });
    expect(made.innerHTML).toBe("");
  });
});

it("a note changed since: the card shows both as they are now, with their version, and asks again", async () => {
  const now = { ...pair, version: "9-6", older: { ...pair.older, content: `Cedar ${EVIL}` } };
  const { d } = await boot((r) => (r.path === "/contradictions/answer" ? { status: 409, body: { ok: false, code: "changed", error: "x", pair: now } } : undefined));
  const { made, btn } = card();
  const text = { focus: vi.fn() };
  const next = { querySelector: () => text, closest: () => null };
  const fresh = { innerHTML: "", firstElementChild: next };
  d.run("document").createElement = () => fresh;
  made.replaceWith = vi.fn();
  await d.ctx.answerClash(7, "newer", btn);
  expect(made.replaceWith).toHaveBeenCalledWith(next);
  expect(fresh.innerHTML).toContain('data-version="9-6"');
  expect(fresh.innerHTML).toContain("Cedar &lt;img src=x");
  expect(fresh.innerHTML).toContain("answerClash(7, 'newer', this)");
  expect(text.focus).toHaveBeenCalled();
  expect(d.toasts.at(-1)!.message).toMatch(/Nothing was done/);
});

it("Home drawn again after an answer has not the old pair: it is gone, or as it is now", async () => {
  const now = { ...pair, version: "9-6" };
  let reply: any = { body: { ok: true, retired: "a" } };
  const { d } = await boot((r) => (r.path === "/contradictions/answer" ? reply : undefined));
  const home = () => d.run("JSON.parse(JSON.stringify(briefData.contradictions))");
  const start = () => { d.ctx.given = { ok: true, contradictions: { total: 4, items: [pair, { ...pair, id: 8 }] } }; d.run("briefData = given"); };
  start();
  await d.ctx.answerClash(7, "newer", card().btn);
  expect(home()).toEqual({ total: 3, items: [{ ...pair, id: 8 }] });
  start();
  reply = { status: 409, body: { ok: false, code: "changed", error: "x", pair: now } };
  const { made, btn } = card();
  d.run("document").createElement = () => ({ innerHTML: "", firstElementChild: { querySelector: () => ({ focus() {} }), closest: () => null } });
  made.replaceWith = () => {};
  await d.ctx.answerClash(7, "newer", btn);
  expect(home()).toEqual({ total: 4, items: [now, { ...pair, id: 8 }] });
  // Loaded again while the answer was on its way: what is newer stays.
  start();
  const late = d.ctx.answerClash(7, "newer", btn);
  d.ctx.given = { ok: true, contradictions: { total: 2, items: [{ ...pair, version: "9-9" }] } };
  d.run("briefData = given");
  await late;
  expect(home()).toEqual({ total: 2, items: [{ ...pair, version: "9-9" }] });
});

describe("the switch", () => {
  it("shows what is stored, saves one name, and goes back when that fails", async () => {
    let status = 200;
    const { d } = await boot((r) => (r.method === "PATCH" ? { status, body: status === 200 ? { ok: true } : { ok: false, error: "No" } } : undefined));
    d.run("teamIsAdmin = true");
    await d.ctx.loadAiUsage({ AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: 8000, NOTICE_CONTRADICTIONS: "off" });
    const toggle = d.el("clash-toggle");
    expect(toggle).toMatchObject({ checked: false, disabled: false });
    toggle.checked = true;
    await d.ctx.onClashToggle(true);
    expect(d.sent.filter((r) => r.method === "PATCH").map((r) => r.body)).toEqual([{ NOTICE_CONTRADICTIONS: "on" }]);
    expect(toggle.checked).toBe(true);
    status = 500;
    await d.ctx.onClashToggle(false);
    expect(toggle.checked).toBe(true);
    expect(d.el("clash-error").hidden).toBe(false);
  });

  it("cannot be used by somebody who is no admin", async () => {
    const { d } = await boot();
    d.run("teamIsAdmin = false");
    await d.ctx.loadAiUsage({ NOTICE_CONTRADICTIONS: "on" });
    expect(d.el("clash-toggle")).toMatchObject({ checked: true, disabled: true });
  });
});
