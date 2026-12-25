#!/usr/bin/env node
// Our own commits carry the project's name, never a person's. CI runs this on our pull requests (a branch in this
// repository, so somebody with write access) and on main. It does not run on a pull request from a fork: other people
// use their own names. The log is public, so it names the commit and the field, never what stands there.
//
//   node scripts/ci/commit-identity.mjs <git range, or a single commit for all of its history> [--first-parent]
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const UPSTREAM = "https://github.com/rahilp/second-brain-cloudflare.git";

const ours = (name, email) => name === "HodyLabs" && email === "noreply@brainlocker.dev";
const bot = (email) => /^\d+\+[\w-]+\[bot\]@users\.noreply\.github\.com$/.test(email);
// Dependabot signs its messages with GitHub's own address.
const dependabot = (name, email) => name === "dependabot[bot]" && email === "support@github.com";

/** What is wrong with one commit, as words that are safe to print. */
export function problems({ authorName, authorEmail, committerName, committerEmail, message }) {
  const found = [];
  if (!ours(authorName, authorEmail) && !bot(authorEmail)) found.push("author");
  if (!ours(committerName, committerEmail) && !bot(committerEmail) && committerEmail !== "noreply@github.com") found.push("committer");
  for (const [, name, email] of message.matchAll(/^(?:co-authored-by|signed-off-by):\s*(.*?)\s*<([^>]*)>/gim)) {
    if (!ours(name, email) && !bot(email) && !dependabot(name, email)) found.push("a name in the last lines of the message");
  }
  return found;
}

export function check(range, options = [], { upstream = UPSTREAM, cwd = process.cwd() } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 2 ** 28 });
  const bad = (...not) => git("log", ...options, "--format=%H%x00%an%x00%ae%x00%cn%x00%ce%x00%B%x01", range, ...not).split("\x01").map((c) => c.trimStart()).filter(Boolean)
    .map((c) => { const [hash, authorName, authorEmail, committerName, committerEmail, message] = c.split("\0"); return { hash, problems: problems({ authorName, authorEmail, committerName, committerEmail, message }) }; })
    .filter((c) => c.problems.length);
  let found = bad();
  if (found.length) { // a sync brings upstream's commits, under their authors' names
    git("fetch", "--quiet", "--no-tags", upstream, "main");
    found = bad("^FETCH_HEAD");
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [range, ...options] = process.argv.slice(2);
  if (!/^[0-9a-f]{40}(\.\.[0-9a-f]{40})?$/.test(range ?? "") || options.some((o) => o !== "--first-parent")) throw new Error("usage: commit-identity.mjs <sha>[..<sha>] [--first-parent]");
  // Git writes 40 zeros for "there was nothing before", on the first push of a branch.
  const found = check(range.replace(/^0{40}\.\./, ""), options);
  for (const c of found) console.log(`${c.hash.slice(0, 10)}: ${c.problems.join(", ")}`);
  if (found.length) {
    console.log(`\n${found.length} commit(s) do not carry the project's name. Set it in this clone, then write them again:
  git config user.name HodyLabs && git config user.email noreply@brainlocker.dev
  git commit --amend --no-edit --reset-author     (the last commit only)
Older ones: make the branch again. Never rebase a branch that holds a sync, it would rewrite upstream's commits too.
A merge on main? Merge with .github/workflows/merge.yml, not with GitHub's button (docs/FORK.md).
Somebody else's work? Merge their own pull request, do not copy it into a branch of ours.`);
    process.exitCode = 1;
  }
}
