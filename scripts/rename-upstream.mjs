#!/usr/bin/env node
// Renames upstream's product name ("Second Brain") to ours in every tracked text file and path.
// Run it on our tree once, and on a copy of upstream's tree before taking their changes, so their
// commits arrive already renamed (docs/FORK.md). Running it twice changes nothing the second time.
//
//   node scripts/rename-upstream.mjs           rewrite files in place
//   node scripts/rename-upstream.mjs --check   list leftovers, exit 1 if any (CI)
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

export const NAME = "Brain Locker";
const JOINED = NAME.replace(" ", ""); // in identifiers: SecondBrain
const REPO = "hodylabs/brainlocker";

// Upstream's addresses that must point at ours: releases, raw files, update checks, registry name.
// Their wiki stays theirs until we have our own docs.
const POINTERS = [
  [/io\.github\.rahilp\/second-brain\b(?!-)/g, "io.github.hodylabs/brainlocker"],
  [/rahilp\/second-brain-cloudflare(?!\/wiki|-)/g, REPO],
];

// Files left exactly as upstream wrote them.
export const SKIP_FILES = [
  /^LICENSE$/, // upstream's MIT notice stays (in our tree it is LICENSE-UPSTREAM)
  /^(NOTICE|public\/licenses\.txt)$/, // name the project it was developed from
  /^CHANGELOG\.md$/, // ours; names the release each of ours is built on
  /^public\/credits\.js$/,
  /^installer\/src-tauri\/src\/credits\.rs$/,
  /^test\/eval\/(data|corpus|legacy)\//, // recall eval sets are locked by hash
  /^test\/fixtures\/recall-root-quality-hidden\.ts$/, // sealed by a digest
  /^test\/unit\/distill-query\.test\.ts$/, // needs "second" and "brain" as two common words
  /^scripts\/rename-upstream\.mjs$/,
  /^scripts\/ci\/commit-identity\.mjs$/, // fetches upstream's repo
  /^test\/unit\/rename-upstream\.test\.ts$/,
  /^docs\/FORK\.md$/,
  /^(scripts\/build-sbom\.mjs|test\/unit\/sbom\.test\.ts)$/, // the list of parts names Second Brain as one of them
];

// Our own words that name Second Brain as the project we are built on. Whole phrases, so that nothing in upstream's text matches.
const CREDITS = [
  /\[Second Brain\]\(https:\/\/github\.com\/rahilp\/second-brain-cloudflare\), the project Brain Locker is built on/g,
  /Brain Locker is built on Second Brain, the project by \[Rahil Pirani\]/g,
  /and also Second Brain, the icons and the fonts/g,
];

// Text that keeps the old name on purpose, wherever it appears.
export const KEEP = [
  /[\w.-]*rahilp\/second-brain[\w-]*/g, // upstream's wiki and other repos (after POINTERS ran)
  /[\w-]+\/second-brain-cloudflare/g, // other people's forks, named in attributions
  /\/home\/rahil\/[\w\/.-]*/g, // a path on upstream's own machine
  /thesecondbrain\.dev/g, // upstream's site
  /rahilp%2Fsecond-brain[\w-]*/g, // the same, URL-encoded (badges)
  // Upstream's separate CLI on npm. shortcut: we do not publish a CLI yet; theirs reads
  // ~/.config/second-brain, ours writes ~/.config/brainlocker, so fork it before relying on it.
  /Second Brain Sync for Obsidian/g, // upstream's Obsidian plugin
  /second-brain-sync/g,
  /second-brain-cf-cli/g,
  /second-brain-cli/g,
];

// Upstream's orange family to the HodyLabs kit's. Each replacement has at least the text contrast
// of the colour it replaces, on white and on the dark theme's backgrounds (checked 2026-12-21).
const COLORS = [
  [/#fd540a/gi, "#e97414"], // brand
  [/#fd6f12/gi, "#fd8d27"],
  [/#cc4109/gi, "#b84e00"], // accent text on light
  [/#bd410e/gi, "#b84e00"],
  [/#a63508/gi, "#963f00"], // pressed
  [/#ff9a61/gi, "#fd8d27"], // accent on dark
  [/#ff7a3d/gi, "#fd8d27"],
  [/(?<=rgba?\(\s*)253,\s*84,\s*10\b(?!\.)/gi, "233, 116, 20"], // the brand colour inside rgba()
];

const OLD = /second([-_ ]?)brain/gi;

function replacement(match, sep) {
  const [s, b] = [match[0], match[match.length - 5]];
  if (s === "S" && b === "B" && match === match.toUpperCase()) return JOINED.toUpperCase(); // SECOND_BRAIN
  if (sep === " ") return NAME; // "Second Brain", "second brain"
  if (s === "S") return JOINED; // SecondBrain
  return JOINED.toLowerCase(); // second-brain, second_brain, secondbrain
}

export function renameText(text) {
  const kept = [];
  let masked = text;
  const keep = (patterns) => {
    for (const re of patterns) masked = masked.replace(re, (m) => `\u0000${kept.push(m) - 1}\u0000`);
  };
  keep(CREDITS);
  for (const [re, to] of [...POINTERS, ...COLORS]) masked = masked.replace(re, to);
  keep(KEEP);
  return masked
    .replace(/second-brain-cloudflare/g, REPO.split("/")[1]) // their repo name, wherever it stands alone
    .replace(OLD, replacement)
    .replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}

export function leftovers(text) {
  let masked = text;
  for (const re of CREDITS) masked = masked.replace(re, "");
  const pointers = [...POINTERS, ...COLORS].flatMap(([re]) => masked.match(re) ?? []); // must be ours by now
  for (const re of KEEP) masked = masked.replace(re, "");
  return [...pointers, ...(masked.match(OLD) ?? [])];
}

const skipped = (path) => SKIP_FILES.some((re) => re.test(path));

function trackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0")
    .filter(Boolean);
}

function main(check) {
  let changed = 0;
  const left = [];
  for (const path of trackedFiles()) {
    if (skipped(path) || !lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue; // moved, not yet staged
    const buf = readFileSync(path);
    if (buf.includes(0)) continue; // binary
    const text = buf.toString("utf8");
    const newPath = renameText(path);
    if (check) {
      const hits = [...leftovers(text), ...leftovers(path)];
      if (hits.length) left.push(`${path}: ${hits.length}`);
      continue;
    }
    const out = renameText(text);
    if (out !== text) writeFileSync(path, out);
    if (newPath !== path) {
      mkdirSync(dirname(newPath), { recursive: true });
      renameSync(path, newPath);
    }
    if (out !== text || newPath !== path) changed++;
  }
  if (check && left.length) {
    console.error(`Old name still present in ${left.length} file(s):\n${left.join("\n")}`);
    process.exit(1);
  }
  console.log(check ? "No leftovers." : `Renamed ${changed} file(s).`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.includes("--check"));
