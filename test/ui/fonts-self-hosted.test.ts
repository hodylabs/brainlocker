import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const html = readFileSync(resolve(ROOT, "public/index.html"), "utf8");
const css = readFileSync(resolve(ROOT, "public/css/main.css"), "utf8");

describe("dashboard fonts", () => {
  it("does not load Google Fonts", () => {
    expect(html).not.toMatch(/fonts\.googleapis\.com/);
    expect(html).not.toMatch(/Lora|Geist/);
  });
  it("self-hosts its fonts with their licenses, and has no other", () => {
    expect(readdirSync(resolve(ROOT, "public/fonts")).sort()).toEqual([
      "GeistMono-OFL.txt", "HostGrotesk-OFL.txt", "OFL.txt", "dm-sans-400.ttf", "dm-sans-500.ttf", "dm-sans-600.ttf",
      "geist-mono.woff2", "host-grotesk.woff2", "tabler-icons.woff2",
    ]);
  });
  // A font that is named and not there falls back in silence, or stops the help pages' offline copy.
  it.each(["public/css/main.css", "public/help/help.css", "public/help/sw.js", "src/oauth/pages.ts"])("%s asks only for fonts that are there", (file) => {
    const asked = [...readFileSync(resolve(ROOT, file), "utf8").matchAll(/\/fonts\/([\w.-]+)/g)].map((m) => m[1]);
    expect(asked).toContain("host-grotesk.woff2");
    for (const f of asked) expect(existsSync(resolve(ROOT, "public/fonts", f)), f).toBe(true);
  });
  it("points every font token at the new family, with DM Sans for the letters it lacks", () => {
    for (const token of ["serif", "sans", "display"]) expect(css).toMatch(new RegExp(`--font-${token}: 'Host Grotesk', 'DM Sans',`));
    expect(css).toMatch(/--font-mono: 'Geist Mono',/);
  });
});
