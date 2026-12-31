#!/usr/bin/env node
// Turns docs/help/*.md into the static help pages in public/help/ (npm run help:build). The output is committed,
// because nothing builds before `wrangler deploy`; test/unit/help-pages.test.ts fails when the two differ.
//
// It knows only the Markdown the pages use: headings, paragraphs, lists, fenced code, bold, inline code and links.
// Every character of the text is escaped, so a page can never carry HTML, and a link it does not know stops the build.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SOURCE = join(ROOT, "docs/help");
const OUT = join(ROOT, "public/help");

/** Files a reader needs from the repository, which may be private: copied beside the pages. Link text in Markdown -> name here. */
const DOWNLOADS = {
  "../../integrations/easy-update/github.yml": "update-brain-locker.yml",
  "../../integrations/git-backup/backup.mjs": "backup.mjs",
  "../../integrations/git-backup/templates/github.yml": "github.yml",
  "../../integrations/git-backup/templates/gitlab.yml": "gitlab.yml",
  "../../integrations/git-backup/templates/forgejo.yml": "forgejo.yml",
};

export const escapeHtml = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** The same ids GitHub gives headings, so a link to a section works in both places. */
export const slug = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s/g, "-");

function link(label, href) {
  if (DOWNLOADS[href]) return `<a href="/help/files/${DOWNLOADS[href]}" download>${label}</a>`;
  const page = /^(?:([a-z-]+)\.md)?(#[\p{L}\p{N}-]+)?$/u.exec(href);
  if (href && page) return `<a href="${page[1] ? (page[1] === "index" ? "/help/" : `/help/${page[1]}`) : ""}${page[2] ?? ""}">${label}</a>`;
  if (/^https:\/\/[^\s"'<>\\]+$/.test(href)) return `<a href="${href}" rel="noopener noreferrer">${label}</a>`;
  throw new Error(`help: link not allowed: ${href}`);
}

/** Code spans first, so nothing inside them is read as bold or a link. */
function inline(text) {
  return text
    .split(/(`[^`]+`)/)
    .map((part, i) =>
      i % 2
        ? `<code>${escapeHtml(part.slice(1, -1))}</code>`
        : escapeHtml(part)
            .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => link(label, href))
            .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>"),
    )
    .join("");
}

/** Markdown to { title, summary, html }. The summary is the first paragraph, for the description. */
export function renderPage(markdown) {
  const lines = markdown.replace(/\r/g, "").split("\n");
  const html = [];
  let title = "";
  let summary = "";
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    const heading = /^(#{1,3}) (.+)$/.exec(line);
    const list = /^(- |\d+\. )/.exec(line);
    if (!line.trim()) {
      i++;
    } else if (heading) {
      if (heading[1] === "#") title = heading[2];
      html.push(`<h${heading[1].length} id="${slug(heading[2])}">${inline(heading[2])}</h${heading[1].length}>`);
      i++;
    } else if (line.startsWith("```")) {
      const end = lines.indexOf("```", i + 1);
      if (end < 0) throw new Error("help: a code block is not closed");
      // Focusable, so a long line can be scrolled with the keyboard.
      html.push(`<pre tabindex="0"><code>${escapeHtml(lines.slice(i + 1, end).join("\n"))}</code></pre>`);
      i = end + 1;
    } else if (list) {
      const ordered = list[1] !== "- ";
      const item = ordered ? /^\d+\. / : /^- /;
      const items = [];
      for (; i < lines.length && item.test(lines[i]); i++) items.push(`  <li>${inline(lines[i].replace(item, ""))}</li>`);
      const start = ordered ? Number.parseInt(line, 10) : 1;
      html.push(ordered ? `<ol${start > 1 ? ` start="${start}"` : ""}>\n${items.join("\n")}\n</ol>` : `<ul>\n${items.join("\n")}\n</ul>`);
    } else if (/^[|>\s]/.test(line)) {
      throw new Error(`help: this Markdown is not supported: ${line}`);
    } else {
      const paragraph = [];
      for (; i < lines.length && lines[i].trim() && !/^(#|```|- |\d+\. )/.test(lines[i]); i++) paragraph.push(lines[i]);
      if (!paragraph.length) throw new Error(`help: this Markdown is not supported: ${line}`);
      const text = paragraph.join(" ");
      summary ||= text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/[`*]/g, "");
      html.push(`<p>${inline(text)}</p>`);
    }
  }
  if (!title) throw new Error("help: a page needs a # title");
  return { title, summary, html: html.join("\n") };
}

function document(page, name, nav) {
  const home = name === "index";
  return `<!doctype html>
<!-- Made from docs/help/${name}.md by npm run help:build. Do not edit it here. -->
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="description" content="${escapeHtml(page.summary)}" />
  <title>${escapeHtml(home ? page.title : `${page.title} · Brain Locker help`)}</title>
  <link rel="icon" href="/sb-mark-square.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/help/help.css" />
  <script src="/help/help.js"></script>
</head>
<body>
<a class="skip" href="#main">Skip to the text</a>
<header>
  <a class="brand" href="/help/"><img class="light" src="/brand-lockup.png" alt="Brain Locker" width="864" height="86" /><img class="dark" src="/brand-lockup-reverse.png" alt="Brain Locker" width="864" height="86" /> <span>Help</span></a>
  <a class="open" href="/">Open Brain Locker</a>
</header>
<div class="columns">
<main id="main" tabindex="-1">
${page.html}
</main>
${home ? "" : `<nav aria-labelledby="all-help">\n<h2 id="all-help">All help pages</h2>\n<ul>\n${nav(name)}\n</ul>\n</nav>\n`}</div>
</body>
</html>
`;
}

/** Offline copies of the help pages only. The app's own worker (public/sw.js) keeps no copies, on purpose. */
function serviceWorker(paths, version) {
  return `// Made by npm run help:build. Keeps the help pages readable offline. Its scope is /help/, so it never touches the app:
// public/sw.js says why the app itself is not kept. The network always comes first, so a page is never out of date online.
const CACHE = "brainlocker-help-${version}";
const PATHS = ${JSON.stringify(paths, null, 2)};

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(PATHS.map((path) => new Request(path, { cache: "reload" })))));
});

self.addEventListener("activate", (event) => {
  const old = (key) => key.startsWith("brainlocker-help-") && key !== CACHE;
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter(old).map((key) => caches.delete(key)))));
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== self.location.origin || !PATHS.includes(url.pathname)) return;
  event.respondWith(fetch(event.request).catch(async () => (await caches.match(url.pathname)) || Response.error()));
});
`;
}

/** Every file under public/help/ that is made here: path -> content. help.css and help.js are written by hand. */
export function buildHelp() {
  const names = readdirSync(SOURCE).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
  const pages = new Map(names.map((name) => [name, renderPage(readFileSync(join(SOURCE, `${name}.md`), "utf8"))]));
  if (!pages.has("index")) throw new Error("help: docs/help/index.md is missing");
  // The start page's own order.
  const listed = [...new Set([...readFileSync(join(SOURCE, "index.md"), "utf8").matchAll(/\]\(([a-z-]+)\.md\)/g)].map((m) => m[1]))];
  const missing = names.filter((name) => name !== "index" && !listed.includes(name));
  if (missing.length) throw new Error(`help: not listed in index.md: ${missing.join(", ")}`);
  const nav = (current) =>
    listed
      .map((name) => `  <li><a href="/help/${name}"${name === current ? ' aria-current="page"' : ""}>${escapeHtml(pages.get(name).title)}</a></li>`)
      .join("\n");

  const files = new Map();
  for (const [name, page] of pages) files.set(`${name}.html`, document(page, name, nav));
  for (const [source, name] of Object.entries(DOWNLOADS)) files.set(`files/${name}`, readFileSync(resolve(SOURCE, source), "utf8"));

  const byHand = ["help.css", "help.js"];
  const hash = createHash("sha256");
  for (const text of [...files.values(), ...byHand.map((f) => readFileSync(join(OUT, f), "utf8"))]) hash.update(text);
  const paths = [
    ...names.map((name) => (name === "index" ? "/help/" : `/help/${name}`)),
    ...Object.values(DOWNLOADS).map((name) => `/help/files/${name}`),
    ...byHand.map((f) => `/help/${f}`),
    "/brand-lockup.png", "/brand-lockup-reverse.png", "/sb-mark-square.svg",
    "/fonts/host-grotesk.woff2", "/fonts/geist-mono.woff2", "/fonts/dm-sans-400.ttf", "/fonts/dm-sans-600.ttf",
  ];
  files.set("sw.js", serviceWorker(paths, hash.digest("hex").slice(0, 12)));
  return files;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  for (const f of readdirSync(OUT)) if (f.endsWith(".html")) rmSync(join(OUT, f));
  for (const [name, content] of buildHelp()) {
    mkdirSync(dirname(join(OUT, name)), { recursive: true });
    writeFileSync(join(OUT, name), content);
  }
  console.log("help: public/help/ is up to date");
}
