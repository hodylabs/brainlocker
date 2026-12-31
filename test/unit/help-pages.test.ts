import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { buildHelp, renderPage } from "../../scripts/build-help.mjs";
import { trackedFiles } from "../eval/privacy";

const ROOT = resolve(import.meta.dirname, "../..");
const HELP = join(ROOT, "public/help");
const built: Map<string, string> = buildHelp();
const pages = [...built].filter(([name]) => name.endsWith(".html"));

describe("help pages", () => {
  it("public/help holds exactly what npm run help:build makes", () => {
    const there = readdirSync(HELP, { recursive: true, withFileTypes: true })
      .filter((f) => f.isFile())
      .map((f) => join(f.parentPath, f.name).slice(HELP.length + 1).replaceAll("\\", "/"));
    expect(there.sort()).toEqual([...built.keys(), "help.css", "help.js"].sort());
    for (const [name, content] of built) expect(readFileSync(join(HELP, name), "utf8") === content, `${name}: run npm run help:build`).toBe(true);
  });

  it("every link between the pages, from the app and to a section arrives", () => {
    const app = ["index.html", "js/i18n.js", "js/settings-page.js"].map((f) => [f, readFileSync(join(ROOT, "public", f), "utf8")]);
    let checked = 0;
    for (const [name, html] of [...pages, ...app]) {
      for (const [, path, hash] of html!.matchAll(/href="(\/help\/[^"#]*)?(#[^"]+)?"/g)) {
        if (!path && (!hash || !name!.endsWith(".html") || name === "index.html")) continue;
        const file = path ? path.slice("/help/".length) || "index" : name!.slice(0, -5);
        const target = built.get(`${file}.html`) ?? built.get(file) ?? (["help.css", "help.js"].includes(file) ? "" : undefined);
        expect(target, `${name} links to ${path}`).toBeDefined();
        if (hash) expect(target, `${name} links to ${path ?? ""}${hash}`).toContain(`id="${hash.slice(1)}"`);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(200);
  });

  it("text cannot become HTML, and only known links pass", () => {
    const { html } = renderPage("# T <img src=x>\n\nHi <script>alert(1)</script> `<b>` [a\"b](https://example.com/?a=1&b=2)\n\n```\n</code><script>\n```\n");
    expect(html).not.toMatch(/<(script|img|b)\b/);
    expect(html).toContain('<a href="https://example.com/?a=1&amp;b=2" rel="noopener noreferrer">a&quot;b</a>');
    for (const bad of ["javascript:alert(1)", "http://example.com", "//example.com", "../../.env", "other.md?x"])
      expect(() => renderPage(`# T\n\n[a](${bad})`), bad).toThrow(/link not allowed/);
    for (const bad of ["| a |", "> a", "  a", "```\nopen", "#hashtag", "#### deep"]) expect(() => renderPage(`# T\n\n${bad}`), bad).toThrow(/help:/);
  });

  it("the pages run only our own files, and hold no other project's address", () => {
    for (const [name, html] of pages) {
      expect(html, name).toContain("default-src 'none'; script-src 'self'");
      expect(html.match(/<script\b[^>]*>/gi), name).toEqual(['<script src="/help/help.js">']);
      // Ours, on the page about the license: where to write and where to buy.
      expect(html.replace(/(licensing@|buy\.)brainlocker\.dev/g, ""), name).not.toMatch(/ style=| on[a-z]+=|\u2014|rahilp|hody\.|brainlocker\.dev/);
    }
  });

  it("the text to paste into Claude and ChatGPT fits ChatGPT Free and names the tools, and the one for Gemini is the one in AI_Instructions", () => {
    const page = readFileSync(join(ROOT, "docs/help/connect-ai-apps.md"), "utf8");
    const text = /```\n(Brain Locker is my own memory[^`]*)\n```/.exec(page)![1];
    expect(text.length).toBeLessThanOrEqual(1500);
    expect(text.slice(0, 300)).toMatch(/before you answer anything about me.*recall.*even when you think you already know/i);
    for (const tool of ["recall", "remember", "update", "list_skills", "get_skill"]) expect(text).toContain(tool);
    expect(page).toContain("```\n" + readFileSync(join(ROOT, "AI_Instructions/GEMINI_INSTRUCTIONS.md"), "utf8").trim() + "\n```");
  });

  it("nothing sends a reader to upstream's wiki", () => {
    // These two files and the rename script talk about the wiki; nobody follows a link there for help.
    const allowed = new Set(["docs/FORK.md", "CHANGELOG.md", "scripts/rename-upstream.mjs", "test/unit/rename-upstream.test.ts", "test/unit/help-pages.test.ts"]);
    const found = trackedFiles(ROOT).filter(
      (f) => !allowed.has(f) && /\.(md|mdc|html|js|mjs|ts|json|jsonc|sh|ps1|rs|toml|yml)$/.test(f) && readFileSync(join(ROOT, f), "utf8").includes("rahilp/second-brain-cloudflare/wiki"),
    );
    expect(found).toEqual([]);
  });
});
