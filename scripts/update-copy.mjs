#!/usr/bin/env node
// Brings a copy of this repository to a release, for people who used the Deploy to Cloudflare button.
//   node update-copy.mjs v0.3.0      in the copy, with the release fetched as refs/brainlocker/release and our main as
//                                    refs/brainlocker/main (integrations/easy-update/github.yml, docs/reference.md)
//
// It makes one commit and pushes nothing. The button gives the copy no history in common with ours, so a merge cannot
// work. Instead, a file counts as ours when our history knows its content, and as the person's when it does not.
// RESULT is "none" (nothing to do), "push" (nothing of the person's is touched) or "review" (a person should look first).
//
// People paste github.yml once and keep it, so later releases must keep this file's place, its argument, the two refs
// and the RESULT values. "push" goes online with nobody looking when automatic updates are on.
//
// It runs from the release, before anything is installed: Node's own modules only.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const RELEASE = "refs/brainlocker/release";
const MAIN = "refs/brainlocker/main";
const CONFIG = "wrangler.jsonc";
const WORKFLOWS = ".github/workflows/";
const TEMPLATE = "integrations/easy-update/github.yml";

const git = (args, input) => execFileSync("git", args, { input, encoding: "utf8", maxBuffer: 2 ** 30, stdio: ["pipe", "pipe", "pipe"] });
const show = (ref, path) => git(["show", `${ref}:${path}`]);

/** JSON with comments and trailing commas. Strings are matched first, so nothing inside one is taken for a comment. */
export function parseJsonc(text) {
  const keepStrings = (pattern) => (s) => s.replace(new RegExp(`("(?:\\\\.|[^"\\\\])*")|${pattern}`, "g"), (_, string) => string ?? "");
  return JSON.parse(keepStrings(",(?=\\s*[}\\]])")(keepStrings("//[^\\n]*|/\\*[\\s\\S]*?\\*/")(text)));
}

const isBindings = (v) => Array.isArray(v) && v.every((item) => typeof item?.binding === "string");

/**
 * The person's settings with what the release brings. `past` holds every config of ours: a value found there was never
 * the person's choice, so the release may change it. Every other value stays. `notes` says what a person should look at.
 */
export function mergeConfig(theirs, release, past) {
  const config = { ...theirs };
  const notes = [];
  const wasOurs = (value, read) => past.some((p) => isDeepStrictEqual(read(p), value));
  const added = (what) => notes.push(`\`${CONFIG}\`: this version adds ${what}.`);

  for (const [key, value] of Object.entries(theirs)) {
    if (key !== "name" && !(key in release) && wasOurs(value, (p) => p[key])) delete config[key];
  }
  for (const [key, value] of Object.entries(release)) {
    if (key === "name" && theirs.name) continue;
    if (key === "observability") {
      // Keeps searches out of the logs. Nobody has to look at that first: whether there are logs stays the person's choice,
      // and with no block of their own a deploy leaves them off, as ours does.
      config[key] = { ...(theirs[key] ?? value), redact_query_string: theirs[key]?.redact_query_string ?? value.redact_query_string };
    } else if (!(key in theirs)) {
      config[key] = value;
      added(`\`${key}\``);
    } else if (isBindings(value) && isBindings(theirs[key])) {
      const mine = new Map(theirs[key].map((item) => [item.binding, item]));
      config[key] = theirs[key].map((item) => ({ ...value.find((v) => v.binding === item.binding), ...item }));
      for (const item of value) {
        const own = mine.get(item.binding);
        if (!own) {
          config[key].push(item);
          added(`\`${item.binding}\` to \`${key}\``);
          continue;
        }
        // It names something that holds the person's data, so it stays even when it is an old default of ours.
        for (const [prop, v] of Object.entries(item)) {
          const before = (p) => p[key]?.find?.((o) => o.binding === item.binding)?.[prop];
          if (prop in own && !isDeepStrictEqual(own[prop], v) && wasOurs(own[prop], before)) {
            notes.push(`\`${CONFIG}\`: \`${item.binding}\` keeps \`${prop}\` ${JSON.stringify(own[prop])}. This version comes with ${JSON.stringify(v)}: read its release notes.`);
          }
        }
      }
    } else if (key === "vars") {
      config.vars = { ...theirs.vars };
      for (const [name, v] of Object.entries(value)) {
        if (!(name in theirs.vars)) added(`the variable \`${name}\``);
        else if (!wasOurs(theirs.vars[name], (p) => p.vars?.[name])) continue;
        config.vars[name] = v;
      }
    } else if (!isDeepStrictEqual(theirs[key], value)) {
      if (wasOurs(theirs[key], (p) => p[key])) config[key] = value;
      else notes.push(`\`${CONFIG}\`: you changed \`${key}\`, and yours is kept. This version comes with \`${JSON.stringify(value)}\`.`);
    }
  }
  return { config, notes, changed: !isDeepStrictEqual(config, theirs) };
}

const version = (ref) => {
  let env = "";
  try { env = show(ref, "src/env.ts"); } catch { /* said below */ }
  const found = /\bBRAINLOCKER_VERSION\s*=\s*"(\d+\.\d+\.\d+)"/.exec(env);
  if (!found) throw new Error(ref === "HEAD" ? "This does not look like a copy of Brain Locker: src/env.ts has no version." : "The release has no version in src/env.ts.");
  return found[1];
};

const isNewer = (a, b) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
};

/** path -> content id of every file in a commit. */
const files = (ref) =>
  new Map(git(["ls-tree", "-r", "-z", ref]).split("\0").filter(Boolean).map((line) => {
    const [meta, path] = line.split("\t");
    return [path, meta.split(" ")[2]];
  }));

const NAME = /^(\s*"name":\s*)"[^"]*"/m;

/** Makes the commit in the current folder. Answers with { result, text }. */
export function updateCopy(tag) {
  process.chdir(git(["rev-parse", "--show-toplevel"]).trim());
  if (git(["status", "--porcelain", "--untracked-files=no"])) throw new Error("There are changes that are not committed yet. Commit or undo them first.");

  const next = version(RELEASE);
  if (tag !== `v${next}`) throw new Error(`The release ${tag} says it is version ${next}. Nothing was changed.`);
  // The caller checks this too, before it runs this file: code cannot vouch for itself.
  try { git(["merge-base", "--is-ancestor", RELEASE, MAIN]); } catch { throw new Error(`The release ${tag} is not part of Brain Locker's main branch. Nothing was changed.`); }

  const now = version("HEAD");
  if (!isNewer(next, now)) return { result: "none", text: `Nothing to do: this copy has version ${now}, and the newest release is ${next}.` };

  const mine = files("HEAD");
  const release = files(RELEASE);
  if (!mine.has(CONFIG)) throw new Error(`This copy has no ${CONFIG}, so its database cannot be told. Nothing was changed.`);

  const ourContent = new Set(git(["rev-list", "--objects", RELEASE]).split("\n").map((line) => line.split(" ", 1)[0]));
  // Not from rev-list: it gives each content one path only, and so forgets the old place of a file that was moved.
  const ourPaths = new Set(git(["log", "-m", "--format=", "--name-only", "-z", "--no-renames", RELEASE]).split("\0"));

  // Cloudflare writes the Worker's name into package.json. That alone is not a change of the person's.
  const packageName = NAME.exec(mine.has("package.json") ? show("HEAD", "package.json") : "")?.[0];
  if (packageName) {
    const plain = show("HEAD", "package.json").replace(NAME, '$1"brainlocker"');
    mine.set("package.json", git(["hash-object", "--stdin"], plain).trim());
  }

  const replaced = [];
  const kept = [];
  const gone = [];
  for (const [path, id] of mine) {
    if (path === CONFIG || path.startsWith(WORKFLOWS)) continue;
    if (!ourContent.has(id)) (release.has(path) ? replaced : ourPaths.has(path) ? kept : []).push(path);
    else if (!release.has(path) && ourPaths.has(path)) gone.push(path);
  }

  // A file this version came with, that the copy no longer has. From the first commit of the version: one we added later
  // may not have been there yet when the button was pressed.
  const start = git(["log", "--reverse", "--format=%H", `-SBRAINLOCKER_VERSION = "${now}"`, RELEASE, "--", "src/env.ts"]).split("\n")[0];
  const back = start ? [...files(start).keys()].filter((path) => !mine.has(path) && release.has(path) && path !== CONFIG && !path.startsWith(WORKFLOWS)) : [];

  let theirs;
  try { theirs = parseJsonc(show("HEAD", CONFIG)); } catch { throw new Error(`${CONFIG} in this copy cannot be read, so its settings cannot be kept. Nothing was changed.`); }
  const past = git(["log", "--format=%H", RELEASE, "--", CONFIG]).split("\n").filter(Boolean).flatMap((commit) => {
    try { return [parseJsonc(show(commit, CONFIG))]; } catch { return []; }
  });
  const { config, notes, changed } = mergeConfig(theirs, parseJsonc(show(RELEASE, CONFIG)), past);

  if (gone.length) git(["rm", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"], gone.map((p) => `:(literal)${p}`).join("\0"));
  git(["checkout", "-q", RELEASE, "--", ".", `:(exclude)${CONFIG}`, `:(exclude)${WORKFLOWS}`]);
  if (packageName) writeFileSync("package.json", readFileSync("package.json", "utf8").replace(NAME, () => packageName));
  if (changed) writeFileSync(CONFIG, `${JSON.stringify(config, null, "\t")}\n`);
  git(["add", "--", "package.json", CONFIG]);

  const list = (paths) => paths.map((p) => `- \`${p}\``).join("\n");
  // Without the lines that Settings fills in for automatic updates (public/js/automatic-updates.js).
  const same = (text) => text.replace(/\r/g, "").replace(/^[ #]*(schedule:|- cron:|ADDRESS:).*\n/gm, "").trim();
  const button = [...mine.keys()].find((p) => p.startsWith(WORKFLOWS) && /^name: Update Brain Locker\s*$/m.test(show("HEAD", p)));
  const review = replaced.length + kept.length + back.length + notes.length > 0;
  const text = [
    `Update Brain Locker from ${now} to ${next}`,
    `What is new: https://github.com/hodylabs/brainlocker/releases/tag/${tag}`,
    review && "**Please look at this before you merge.**",
    replaced.length && `You changed these files. This update puts our version in their place, so your changes in them are gone after you merge:\n\n${list(replaced)}`,
    kept.length && `You changed these files, and this version no longer has them. They were left as they are:\n\n${list(kept)}`,
    back.length && `You deleted these files of ours. This update brings them back:\n\n${list(back)}`,
    notes.length && notes.map((n) => `- ${n}`).join("\n"),
    `Your names, IDs and own variables in \`${CONFIG}\` are kept.${changed ? " The file was written again, without its comments." : ""}`,
    `Files in \`${WORKFLOWS}\` were left as they are: GitHub does not let an update change them.`,
    button && release.has(TEMPLATE) && same(show("HEAD", button)) !== same(show(RELEASE, TEMPLATE)) &&
      `The update button itself has a newer version. To get it, replace the text of \`${button}\` with ${/^ *ADDRESS: *"?https:/m.test(show("HEAD", button)) ? "the file from **Settings > General > Updates** in Brain Locker, once this version is online." : `https://github.com/hodylabs/brainlocker/blob/${tag}/${TEMPLATE}`}`,
  ].filter(Boolean).join("\n\n");
  git(["commit", "-q", "-F", "-", "--cleanup=verbatim"], text);
  return { result: review ? "review" : "push", text };
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  try {
    const { result, text } = updateCopy(process.argv[2]);
    console.log(text);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n\n`);
    if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, `RESULT=${result}\n`);
  } catch (e) {
    console.log(`${process.env.GITHUB_ACTIONS ? "::error::" : ""}${e.message}`);
    process.exitCode = 1;
  }
}
