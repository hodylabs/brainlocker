import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DATE_LINE, problems, TEXTS } from "../../scripts/ci/license-texts.mjs";
import { hashToken } from "../../src/lib/identity";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../..", path), "utf8");

describe("licenses", () => {
  it("the dashboard serves every notice exactly as its original has it", () => {
    const served = read("public/licenses.txt");
    for (const file of ["NOTICE", "LICENSE-UPSTREAM", "public/fonts/OFL.txt", "public/fonts/HostGrotesk-OFL.txt", "public/fonts/GeistMono-OFL.txt"]) {
      expect(served.includes(read(file).trim()), `public/licenses.txt differs from ${file}`).toBe(true);
    }
    expect(served).toContain("Tabler Icons");
    // The icons come from here: a page that loads a file from another host lets that host run in it.
    expect(read("public/index.html")).not.toMatch(/<(link|script|img)\b[^>]*(href|src)="(https?:)?\/\//);
  });

  it("shows them on a page that a phone can read, from the same file", async () => {
    const page = read("public/licenses.html");
    expect(page).toContain('<meta name="viewport" content="width=device-width, initial-scale=1" />');
    expect(page).toContain('href="/licenses.txt"');
    expect(page).toContain('<script src="/js/licenses.js"');
    const code = read("public/js/licenses.js");
    const shown = async (answer: Response) => {
      const text = { textContent: "" };
      const asked: string[] = [];
      new Function("fetch", "document", code)(async (url: string) => (asked.push(url), answer), { getElementById: () => text });
      await vi.waitFor(() => expect(text.textContent).not.toBe(""));
      return [asked, text.textContent];
    };
    expect(await shown(new Response("<b>MIT</b>"))).toEqual([["/licenses.txt"], "<b>MIT</b>"]);
    expect((await shown(new Response("", { status: 404 })))[1]).toMatch(/could not be loaded/);
  });

  it("LICENSE is the text that was approved, and every package names it", async () => {
    // A changed text needs a new fingerprint here. Only the day of the release is left out of it.
    expect(await hashToken(read("LICENSE").replace(DATE_LINE, ""))).toBe("509d4c5be66e86a76cc2873817f36f789114df442ddc9fbcab22c0e90b91211d");
    expect(read("LICENSE")).toMatch(/^# Brain Locker License 1\.0$/m);
    for (const file of ["package.json", "package-lock.json"]) {
      const said = JSON.parse(read(file));
      expect((said.packages?.[""] ?? said).license, file).toBe("SEE LICENSE IN LICENSE");
    }
    expect(read("installer/src-tauri/Cargo.toml")).toContain('license-file = "../../LICENSE"');
    expect(read("installer/src-tauri/src/app_menus.rs")).toContain('license: Some("Brain Locker License 1.0".into())');
  });

  it("keeps the MIT text of the project it was developed from word for word", async () => {
    expect(await hashToken(read("LICENSE-UPSTREAM"))).toBe("ce4c60d262f88857d33f50648fab37af22194c2c64da858874d128fc9c84784e");
  });

  it("a release stops at a text that is not finished", () => {
    const day = (text: string) => read("LICENSE").replace(DATE_LINE, `Date of this text: ${text}`);
    expect(problems("LICENSE", day("2026-12-31"))).toEqual([]);
    expect(problems("LICENSE", day("2028-02-29"))).toEqual([]);
    for (const wrong of ["", "soon", "2026-13-01", "2026-02-30", "2027-02-29"]) expect(problems("LICENSE", day(wrong)), wrong).toHaveLength(1);
    expect(problems("NOTICE", "> **DRAFT of today**\nSee [the help](help.md) and [date].")).toEqual(["it says DRAFT", "[date] is not filled in"]);
    // Everything but the day is finished, so nothing else can come up on the day of a release.
    for (const file of TEXTS) expect(problems(file, file === "LICENSE" ? day("2026-12-31") : read(file)), file).toEqual([]);
  });
});
