/** The script on /setup, run as the page runs it, on the page's own ids: what it sends, and where the code goes. */
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { expect, it } from "vitest";
import { setupPageHtml } from "../../src/passkeys/pages";

async function submit(refuse = false, answer = {}, notYet = 0, silent = false) {
  const html = setupPageHtml(true);
  const els = new Map<string, any>();
  const el = (id: string) => {
    if (!html.includes(`id="${id}"`)) return null;
    if (!els.has(id)) els.set(id, { hidden: ["setup-done", "setup-key-missing", "setup-delete-code"].includes(id), removed: false, textContent: "", value: "", checked: false, dataset: { step: "setup" }, remove() { this.removed = true; },
      querySelector: () => ({ focus() {}, disabled: false }), addEventListener(type: string, f: unknown) { this[`on${type}`] = f; } });
    return els.get(id);
  };
  const sent: { url: string; body: any }[] = [];
  const PublicKeyCredential = { parseCreationOptionsFromJSON: (o: unknown) => o, parseRequestOptionsFromJSON: (o: unknown) => o };
  const opened: string[] = [];
  const deadlines: number[] = [];
  let asked = 0;
  const window: any = { location: { origin: "https://brain.example", search: "", assign: (to: string) => opened.push(to) }, PublicKeyCredential, addEventListener() {} };
  const context = vm.createContext({
    window, PublicKeyCredential, URLSearchParams, setTimeout: (f: () => void) => setTimeout(f, 0), console, document: { documentElement: { lang: "en" }, getElementById: el },
    // The deadline passes at once here, and never for a request that answers.
    AbortSignal: { timeout: (ms: number) => { deadlines.push(ms); return AbortSignal.abort(); } },
    navigator: { credentials: { create: async () => ({ toJSON: () => "made" }) } },
    fetch: async (url: string, init: any) => {
      if (url.endsWith("/team/me") && silent) return new Promise((_, fail) => { if (init.signal?.aborted) fail(new Error("too late")); });
      if (url.endsWith("/team/me")) return asked++ < notYet ? { ok: false, status: 401 } : { ok: true, status: 200 };
      sent.push({ url, body: JSON.parse(init.body) });
      return { ok: !refuse, status: refuse ? 403 : 200, json: async () => (refuse ? { ok: false, error: "Refused." } : { ok: true, options: "asked", ...answer }) };
    },
  });
  for (const [, src] of html.matchAll(/<script src="\/([^"?]+)/g)) vm.runInContext(readFileSync(`public/${src}`, "utf8"), context);
  el("setup-code").value = " the-code ";
  await el("passkey-form").onsubmit({ preventDefault() {}, submitter: null });
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  return { sent, el, opened, deadlines, asked: () => asked };
}

it("sends the code in the body only, does not end everything unless ticked, and then says it is done", async () => {
  const { sent, el } = await submit();
  expect(sent).toEqual([
    { url: "https://brain.example/setup/start", body: { code: "the-code" } },
    { url: "https://brain.example/setup/finish", body: { code: "the-code", response: "made", endOthers: false } },
  ]);
  expect([el("setup-start").removed, el("setup-done").hidden]).toEqual([true, false]);
  expect(setupPageHtml(true)).not.toMatch(/setup-end-others"[^>]*checked/);
});

it("shows what the Worker said, and stays", async () => {
  const { sent, el } = await submit(true);
  expect([sent.length, el("passkey-error").textContent, el("setup-done").hidden]).toEqual([1, "Refused.", true]);
});

it("says what to do first when passkeys cannot sign in yet, and only then", async () => {
  expect(setupPageHtml(true)).toMatch(/id="setup-key-missing"[^>]* hidden>.*Reset saved keys/);
  expect((await submit()).el("setup-key-missing").hidden).toBe(true);
  const { el } = await submit(false, { keyMissing: true });
  expect([el("setup-key-missing").hidden, el("setup-done").hidden, el("passkey-error").textContent]).toEqual([false, false, ""]);
});

it("says to delete the secret only when the used code could not be written down outside the database", async () => {
  expect(setupPageHtml(true)).toMatch(/id="setup-delete-code"[^>]* hidden>.*delete the SETUP_CODE secret/);
  expect((await submit()).el("setup-delete-code").hidden).toBe(true);
  expect((await submit(false, { deleteCode: true })).el("setup-delete-code").hidden).toBe(false);
});

it("puts the button to go on right under the heading", () => {
  expect(setupPageHtml(true)).toMatch(/You are signed in<\/h1>\s*<button type="button" id="setup-open"[^>]*>Open Brain Locker<\/button>/);
});

it.each([[0, 1, ""], [2, 3, "Opening. This can take a minute."], [Infinity, 30, "Opening. This can take a minute."]])("opens the dashboard once the sign-in counts, or after a while all the same: %s refusals", async (refusals, asks, said) => {
  const { el, opened, asked } = await submit(false, {}, refusals);
  expect([opened, asked()]).toEqual([[], 0]);
  await el("setup-open").onclick();
  expect([opened, asked(), el("setup-wait").textContent, el("setup-open").disabled]).toEqual([["/"], asks, said, false]);
});

it("opens the dashboard also when the question about the sign-in never gets an answer", async () => {
  const { el, opened, deadlines } = await submit(false, {}, 0, true);
  await el("setup-open").onclick();
  expect([opened, deadlines, el("setup-open").disabled]).toEqual([["/"], [5000], false]);
});

it("says what to add and where when there is no code, the same for everybody", () => {
  for (const others of [true, false]) expect(setupPageHtml(others)).toMatch(/No code yet\?.*at least 32 characters.*Variables and Secrets.*SETUP_CODE/);
});
