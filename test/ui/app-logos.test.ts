import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { INTEGRATION_PROVIDERS } from "../../src/integrations";

const at = (path: string) => resolve(import.meta.dirname, "../../public", path);
const read = (path: string) => readFileSync(at(path), "utf8");
const escHtml = (s: string) => s;
const { APPS, appIcon, appLink, sourceBadge } = new Function("escHtml", "t", `${read("utils.js").replace(/^if \(typeof module[\s\S]*$/m, "")}\nreturn { APPS, appIcon, appLink, sourceBadge };`)(escHtml, (k: string) => k);

it("every app one can connect has its own logo, and its name leads to the app", () => {
  const css = read("css/main.css");
  expect(Object.keys(APPS).sort()).toEqual(Object.keys(INTEGRATION_PROVIDERS).sort());
  for (const { id, name } of Object.values(INTEGRATION_PROVIDERS)) {
    const file = new RegExp(`\\.ti\\.${appIcon(id)}::before \\{ background-image: url\\(/(img/apps/[a-z-]+\\.svg)\\)`).exec(css)?.[1];
    expect(file && existsSync(at(file)), id).toBe(true);
    expect(read(file!), id).not.toMatch(/<script|<foreignObject|\son\w+=|href="http/i);
    expect(appLink(id, name)).toMatch(/^<a class="app-link" href="https:\/\/[^"]+" target="_blank" rel="noopener noreferrer">/);
    // The same logo on the notes that come from it.
    expect(sourceBadge(id).icon, id).toBe(appIcon(id));
  }
  expect([appIcon("other"), appLink("other", "Other")]).toEqual(["ti-plug", "Other"]);
});
