// Made by npm run help:build. Keeps the help pages readable offline. Its scope is /help/, so it never touches the app:
// public/sw.js says why the app itself is not kept. The network always comes first, so a page is never out of date online.
const CACHE = "brainlocker-help-52523c285ade";
const PATHS = [
  "/help/ai-limit-and-costs",
  "/help/backup-and-restore",
  "/help/connect-ai-apps",
  "/help/connected-apps",
  "/help/getting-started",
  "/help/git-backup",
  "/help/",
  "/help/license",
  "/help/lockers",
  "/help/logs",
  "/help/privacy",
  "/help/saving-and-finding",
  "/help/script-keys",
  "/help/security",
  "/help/signing-in",
  "/help/skills",
  "/help/teams-and-approvals",
  "/help/troubleshooting",
  "/help/updating",
  "/help/files/update-brain-locker.yml",
  "/help/files/backup.mjs",
  "/help/files/github.yml",
  "/help/files/gitlab.yml",
  "/help/files/forgejo.yml",
  "/help/help.css",
  "/help/help.js",
  "/brand-lockup.png",
  "/brand-lockup-reverse.png",
  "/sb-mark-square.svg",
  "/fonts/host-grotesk.woff2",
  "/fonts/geist-mono.woff2",
  "/fonts/dm-sans-400.ttf",
  "/fonts/dm-sans-600.ttf"
];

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
