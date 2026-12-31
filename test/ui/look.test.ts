// css/look.css is loaded after main.css, so the tests that read main.css do not see its colours. These do.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "../../public", file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const main = read("css/main.css");
const look = read("css/look.css");
const theme = (dark: boolean) => { const at = main.indexOf(dark ? "html[data-theme='dark'] {" : ":root {"); return main.slice(at, main.indexOf("}", at)); };
const token = (name: string, dark: boolean) => {
  const found = (block: string) => new RegExp(`${name}:\\s*(#[0-9a-f]{6})`, "i").exec(block)?.[1];
  const value = (dark && found(theme(true))) || found(theme(false));
  if (!value) throw new Error(`${name} is not a colour in main.css`);
  return value;
};
const light = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => { const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };

describe("the look of the site in the app", () => {
  it("is loaded after every other style sheet", () => {
    const sheets = [...read("index.html").matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map((m) => m[1]);
    expect(sheets.at(-1)).toMatch(/css\/look\.css/);
  });

  it("text on orange can be read, also on the sheet's light end and on its buttons", () => {
    const ink = token("--on-orange", false);
    for (const ground of [token("--orange", false), "#ffc983", "#fff0cf"]) expect(contrast(ink, ground), ground).toBeGreaterThanOrEqual(4.5);
    for (const text of ["#ffd9ad", "#fff0cf"]) expect(contrast(text, ink), text).toBeGreaterThanOrEqual(4.5);
  });

  it.each([["light", false], ["dark", true]] as const)("%s: text and the orange that marks a choice can be read on the ground and on a card", (_, dark) => {
    for (const ground of ["--bg", "--bg-card", "--surface-muted"]) {
      for (const ink of ["--text-primary", "--text-secondary", "--text-tertiary", "--accent-ink"]) {
        expect(contrast(token(ink, dark), token(ground, dark)), `${ink} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(token("--on-accent", dark), token("--action", dark))).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps Settings clear of a phone's clock and bottom bar, at the width the script uses", () => {
    const phone = look.slice(look.indexOf("@media (max-width: 760px)"));
    expect(phone).toMatch(/\.settings-popup-head \{ padding: max\(env\(safe-area-inset-top\)/);
    expect(phone).toMatch(/\.settings-popup-body \{[^}]*env\(safe-area-inset-bottom\)/);
    expect(read("js/settings-page.js")).toContain("(max-width: 760px)");
  });

  it("whatever is solid orange has dark text, and a focus ring of its own", () => {
    const rules = [...look.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
    const solid = rules.filter((r) => /background: var\(--orange(-sheet)?\)/.test(r.body) && !/::|:first-child/.test(r.selector));
    expect(solid.length).toBeGreaterThan(3);
    for (const r of solid) expect(r.body, r.selector).toContain("color: var(--on-orange)");
    for (const part of [".sb-tab.active:focus-visible", ".tile:first-child:focus-visible", ".ex-q :focus-visible", ".view-header) :focus-visible"]) {
      expect(rules.some((r) => r.selector.includes(part) && r.body.includes("outline-color: var(--on-orange)")), part).toBe(true);
    }
  });
});
