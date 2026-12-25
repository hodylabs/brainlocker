#!/usr/bin/env node
// Writes the notices of every npm package in the Worker into public/licenses.txt (npm run licenses:build), after the
// notices kept there by hand. The output is committed; test/unit/licenses-bundle.test.ts runs this with --check.
//
// The list comes from what wrangler really bundles, not from package.json: esbuild's metafile, plus two things it cannot
// see, which are packages another package has copied into its own files, and notices that stand only in a code comment.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const FILE = join(ROOT, "public/licenses.txt");
const RULE = "=".repeat(78);
const START = `${RULE}\nnpm packages in the Worker\n${RULE}\n`;

/** Licenses that may be part of a program under a license of its own. Any other one stops the build, so a person decides. */
const ALLOWED = new Set(["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT", "MIT-0", "MPL-2.0"]);

/** For packages that come without their license text: the text from their own repository, checked for this version only. */
const TEXTS = {
  // LICENSE.md at 5409fdc2, the commit npm names for 4.1.1: https://github.com/cfworker/cfworker
  "@cfworker/json-schema 4.1.1": `MIT License

Copyright (c) 2020 Jeremy Danyow

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`,
};

/** A bare "(c)" needs a year: Apache-2.0 and MPL-2.0 have clauses that start with it. */
const COPYRIGHT = /^(?:portions )?(?:copyright\b(?! (?:notice|holder|owner|license|\[))|(?:\(c\)|©) ?\d{4})/i;
const squash = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const clean = (s) => s.replace(/\r/g, "").replace(/[ \t]+$/gm, "").replace(/^\n+|\s+$/g, "");
/** A comment without its slashes and stars. */
const uncomment = (s) => clean(s.replace(/^\s*\/\*+!?|\*+\/\s*$/g, "").replace(/^[ \t]*(?:\*(?= |$)|\/\/)? ?/gm, ""));
const copyrightLines = (text) => text.split("\n").map((l) => l.trim()).filter((l) => COPYRIGHT.test(l));
const withoutCopyright = (text) => clean(text.split("\n").filter((l) => !COPYRIGHT.test(l.trim())).join("\n").replace(/\n{3,}/g, "\n\n"));

/** The files that end up in the Worker, as wrangler bundles it. */
function bundledFiles() {
  const out = mkdtempSync(join(tmpdir(), "licenses-"));
  try {
    // Not through npx: on Windows that is a .cmd file, which does not start without a shell.
    const args = [join(ROOT, "node_modules/wrangler/bin/wrangler.js"), "deploy", "--dry-run", "--config", "wrangler.jsonc", "--outdir", out, "--metafile", join(out, "meta.json")];
    execFileSync(process.execPath, args, { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, TMPDIR: out, TEMP: out, TMP: out, WRANGLER_SEND_METRICS: "false" } });
    const { outputs } = JSON.parse(readFileSync(join(out, "meta.json"), "utf8"));
    const files = Object.values(outputs).flatMap((o) => Object.entries(o.inputs)).filter(([, i]) => i.bytesInOutput > 0).map(([f]) => f);
    return [...new Set(files)].filter((f) => f.includes("node_modules/"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** { name, version, license, text, extra: copyright lines found only in the code, parts: whole notices found only there } */
function readPackage(dir, files) {
  const { name, version, license } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  if (!ALLOWED.has(license)) throw new Error(`licenses: ${name} ${version} has the license ${JSON.stringify(license)}, which nobody has checked yet`);
  const read = (pattern) => readdirSync(dir).filter((f) => pattern.test(f)).sort().map((f) => clean(readFileSync(join(dir, f), "utf8")));
  const own = read(/^(licen[cs]e|copying)/i);
  if (!own.length) own.push(TEXTS[`${name} ${version}`] ?? "");
  if (!own[0]) throw new Error(`licenses: ${name} ${version} (${license}) comes without its license text: check its repository and add the text to TEXTS`);
  const text = [...own, ...read(/^notice/i)].join("\n\n");
  const known = squash(text);
  const comments = files.flatMap((f) => readFileSync(f, "utf8").match(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/.*\n)+/gm) ?? []).map(uncomment);
  const extra = new Set();
  const parts = new Set();
  for (const notice of [...read(/^copyrightnotice/i), ...comments]) {
    const missing = copyrightLines(notice).filter((l) => !known.includes(squash(l)));
    if (missing.length && /permission is hereby granted|redistribution and use/i.test(notice)) parts.add(notice);
    else for (const line of missing) extra.add(line);
  }
  return { name, version, license, text, extra: [...extra], parts: [...parts] };
}

/** Where a package copied into another one is installed, in the version that was copied. */
function installed(name, version) {
  const dir = join(ROOT, "node_modules", name);
  if (existsSync(dir) && JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version === version) return dir;
  throw new Error(`licenses: ${name} ${version} is copied into another package and not installed, so its notice must be added by hand`);
}

function bundledPackages() {
  const dirs = new Map();
  const add = (dir, file) => dirs.set(dir, [...(dirs.get(dir) ?? []), ...(file ? [file] : [])]);
  for (const f of bundledFiles()) {
    const file = join(ROOT, f);
    add(join(ROOT, /^.*node_modules\/(?:@[^/]+\/)?[^/]+/.exec(f)[0]), file);
    // shortcut: finds copies made by a bundler that names its sources (pnpm paths), extend when another form shows up
    for (const [, at] of readFileSync(file, "utf8").matchAll(/#region \S*node_modules\/\.pnpm\/([^/\s]+)/g)) {
      const [, name, version] = /^(.+?)@(\d[^_(]*)/.exec(at);
      add(installed(name.replace("+", "/"), version));
    }
  }
  const seen = new Map();
  for (const [dir, files] of dirs) {
    const p = readPackage(dir, files);
    const id = `${p.name} ${p.version}`;
    const same = seen.get(id);
    if (same) for (const k of ["extra", "parts"]) same[k] = [...new Set([...same[k], ...p[k]])];
    else seen.set(id, p);
  }
  return [...seen.values()].sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
}

/** One block per license text: the packages, each with its copyright lines, then the text once. */
export function render(packages) {
  const groups = new Map();
  const put = (label, license, text, extra) => {
    const key = `${license} ${squash(withoutCopyright(text)).replace(/^(the )?(mit|isc) license( mit)? /, "")}`;
    groups.set(key, [...(groups.get(key) ?? []), { label, license, text, extra }]);
  };
  for (const p of packages) {
    put(`${p.name} ${p.version}`, p.license, p.text, p.extra);
    for (const part of p.parts) put(`Part of ${p.name} ${p.version}`, "own notice", part, []);
  }
  const blocks = [...groups.values()].map((group) => {
    // The same text to the letter is printed as it is. Otherwise the copyright lines move up to their package.
    const whole = group.every((g) => g.text === group[0].text);
    const names = group.map(({ label, license, text, extra }) =>
      [`${label} (${license})`,
        ...(license === "MPL-2.0" ? [`  Source code: https://www.npmjs.com/package/${label.replace(/ (?=[^ ]+$)/, "/v/")}`] : []),
        ...[...(whole ? [] : copyrightLines(text)), ...extra].map((l) => `  ${l}`)].join("\n"));
    return `${names.join("\n")}\n\n${whole ? group[0].text : withoutCopyright(group[0].text)}\n`;
  });
  return blocks.join(`\n${"-".repeat(78)}\n\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const before = readFileSync(FILE, "utf8");
  const packages = bundledPackages();
  const after = `${before.split(START)[0].trimEnd()}\n\n${START}\n${render(packages)}`;
  if (!process.argv.includes("--check")) {
    writeFileSync(FILE, after);
    console.log(`${packages.length} packages, ${Buffer.byteLength(after)} bytes`);
  } else if (before !== after) {
    const missing = packages.map((p) => `${p.name} ${p.version}`).filter((id) => !before.includes(`${id} (`));
    console.error(`public/licenses.txt is out of date, run: npm run licenses:build\nnot in it: ${missing.join(", ") || "none, but a text changed"}`);
    process.exit(1);
  }
}
