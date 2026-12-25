/**
 * The daily run of integrations/easy-update/github.yml, whole: every step with its own `if`, as GitHub would run it, on local
 * git repositories with made-up releases. Only `gh` and `curl` are stand-ins. The file is the one Settings gives out.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const TEMPLATE = read("integrations/easy-update/github.yml");
const page: any = vm.createContext({ URL, URLSearchParams });
vm.runInContext(read("public/js/automatic-updates.js"), page);
const ADDRESS = "https://my-brain.someone.workers.dev";
const FILLED: string = page.updateFileFor(ADDRESS, TEMPLATE);
/** The long file that people pasted up to 0.2.0 and keep. Everything here has to stay true for it as well. */
const LONG: string = page.updateFileFor(ADDRESS, read("test/fixtures/update-button-0.2.0.yml"));
/** The one in the copies, for the tests that run once with each. */
let inCopy = FILLED;
const BUTTON = ".github/workflows/update-brain-locker.yml";

const dir = mkdtempSync(join(tmpdir(), "automatic-updates-"));
const ours = join(dir, "ours");
const bin = join(dir, "bin");
const HOURS = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOURS).toISOString().replace(/\.\d+Z$/, "Z");
/** The runner's clock at hour 0 of a test. */
const NOW = 1_800_000_000;
/** What a runner has: nobody's name for git, so the workflow has to bring one. */
const RUNNER: Record<string, string> = { PATH: `${bin}:${process.env.PATH}`, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" };
const ENV: Record<string, string> = {
  ...RUNNER,
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
const git = (cwd: string, args: string[], env = {}) => execFileSync("git", args, { cwd, env: { ...ENV, ...env } as any, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function commit(cwd: string, files: Record<string, string>, hoursAgo = 1000) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "x"], { GIT_COMMITTER_DATE: ago(hoursAgo) });
}
const version = (v: string) => ({ "src/env.ts": `export const BRAINLOCKER_VERSION = "${v}";\n`, "src/a.ts": `${v}\n` });
const CONFIG = '{\n\t"name": "brainlocker",\n\t"d1_databases": [{ "binding": "DB", "database_name": "brainlocker-db" }]\n}\n';
const FIRST = { ...version("0.2.0"), "package.json": '{\n  "name": "brainlocker"\n}\n', "wrangler.jsonc": CONFIG, "scripts/update-copy.mjs": read("scripts/update-copy.mjs"), "scripts/update-button.sh": read("scripts/update-button.sh"), "integrations/easy-update/github.yml": TEMPLATE };

beforeAll(() => {
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), '#!/bin/sh\n[ "$1" = auth ] || printf "%s\\n" "$RELEASES"\n', { mode: 0o755 });
  writeFileSync(join(bin, "curl"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$ASKED"\nprintf "$ANSWER"\nexit "$CURL_EXIT"\n', { mode: 0o755 });
  writeFileSync(join(bin, "date"), '#!/bin/sh\n[ "$*" = +%s ] && echo "$CLOCK"\n', { mode: 0o755 });
  mkdirSync(ours);
  git(ours, ["init", "-q", "-b", "main"]);
  commit(ours, FIRST);
  git(ours, ["tag", "v0.2.0"]);
  // Every commit here says it is weeks old. That must never count.
  commit(ours, { ...version("0.2.1"), "scripts/update-button.sh": read("scripts/update-button.sh").replace("set -euo pipefail", "set -euo pipefail\necho the script of 0.2.1") });
  git(ours, ["tag", "-a", "-m", "x", "v0.2.1"]);
  commit(ours, { "src/b.ts": "moved\n" });
  git(ours, ["tag", "v0.2.1b"]);
  commit(ours, version("0.2.2"));
  git(ours, ["tag", "v0.2.2"]);
  commit(ours, version("0.3.0"));
  git(ours, ["tag", "v0.3.0"]);
  git(ours, ["checkout", "-q", "-b", "elsewhere", "v0.2.1"]);
  commit(ours, { ...version("0.2.3"), "scripts/update-copy.mjs": 'throw new Error("this must never run")\n' });
  git(ours, ["tag", "v0.2.3"]);
  git(ours, ["checkout", "-q", "main"]);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The parts of the workflow that decide what runs. It has one job with steps that are only `run`. */
const steps = (file: string) => file.slice(file.indexOf("\n    steps:\n")).split(/\n {6}- name: /).slice(1).map((text) => ({
  name: text.split("\n")[0],
  if: /^ {8}if: (.+)$/m.exec(text)?.[1],
  cwd: /^ {8}working-directory: (.+)$/m.exec(text)?.[1] ?? "",
  env: Object.fromEntries([...text.matchAll(/^ {10}([A-Z_]+): "?([^"\n]*)"?$/gm)].map((m) => [m[1], m[2]]).filter(([, v]) => !v.includes("${{"))),
  run: /^ {8}run: (?:\|\n)?([^]*)/m.exec(text)![1].replace(/^ {10}/gm, ""),
}));

let n = 0;
/** The person's repository on GitHub, bare as it is there. */
function copy(files: Record<string, string> = {}) {
  const work = join(dir, `work-${n}`);
  mkdirSync(work);
  git(work, ["init", "-q", "-b", "main"]);
  commit(work, { ...FIRST, "wrangler.jsonc": CONFIG.replace('"name": "brainlocker"', '"name": "my-brain"'), [BUTTON]: inCopy, ...files });
  git(dir, ["clone", "-q", "--bare", work, `github-${n}.git`]);
  return join(dir, `github-${n++}.git`);
}
const heads = (repo: string) => git(repo, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]).trim().split("\n");
const online = (repo: string) => /"(.+)"/.exec(git(repo, ["show", "main:src/env.ts"]))![1];

const commitOf = (tag: string) => git(ours, ["rev-parse", `${tag}^{commit}`]).trim();
const seen = (repo: string) => git(repo, ["show", "-s", "--format=%B", "refs/brainlocker/seen"]).trim().split("\n");
const writeNote = (repo: string, text: string) =>
  git(repo, ["update-ref", "refs/brainlocker/seen", git(repo, ["commit-tree", "-m", text, git(repo, ["rev-parse", "main^{tree}"]).trim()]).trim()]);
/** Somebody moves a tag of ours while `during` runs. */
function withTag(tag: string, to: string, during: () => void) {
  const before = git(ours, ["rev-parse", `refs/tags/${tag}`]).trim();
  git(ours, ["update-ref", `refs/tags/${tag}`, commitOf(to)]);
  try { during(); } finally { git(ours, ["update-ref", `refs/tags/${tag}`, before]); }
}
/** The first run writes down what it saw. This gives the second one, when the wait is over. */
const later = (repo: string, how: Run = {}) => { run(repo, { ...how, at: 0 }); return run(repo, { ...how, at: 49 }); };

interface Run { at?: number; file?: string; event?: string; backup?: boolean; releases?: string; answer?: string; exit?: number; number?: number }
/** One run of the workflow, up to the first step that fails. */
function run(repo: string, { file = inCopy, event = "schedule", backup = false, at = 0, releases = "v0.2.1\nv0.2.0", answer = "on", exit = 0, number = 1 }: Run = {}) {
  const cwd = mkdtempSync(join(dir, "run-"));
  const [out, summary, asked] = ["env", "summary", "asked"].map((name) => join(cwd, name));
  for (const path of [out, summary, asked]) writeFileSync(path, "");
  const urls = [[`url.${ours}.insteadOf`, "https://github.com/hodylabs/brainlocker.git"], [`url.${repo}.insteadOf`, "https://github.com/me/copy.git"]];
  // What GitHub knows of a run by the schedule does not include the repository, and a value that is not there is "" to it.
  const github = { event: event === "schedule" ? { schedule: "23 4 * * *" } : { repository: { default_branch: "main" } }, ref_name: "main" };
  const branch = vm.runInNewContext(/^ {6}BRANCH: \$\{\{ (.+) \}\}$/m.exec(file)![1].replaceAll(".", "?."), { github }) ?? "";
  const env: Record<string, string> = {
    ...RUNNER, RELEASES: releases, ANSWER: answer, CURL_EXIT: String(exit), ASKED: asked, CLOCK: String(NOW + at * 3600), GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "user.useConfigOnly", GIT_CONFIG_VALUE_2: "true",
    ...Object.fromEntries(urls.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
    SOURCE: "hodylabs/brainlocker", BRANCH: branch, GITHUB_REPOSITORY: "me/copy", GITHUB_SERVER_URL: "https://github.com", GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: event, GITHUB_RUN_NUMBER: String(number), GITHUB_ENV: out, GITHUB_STEP_SUMMARY: summary,
  };
  const ran: string[] = [];
  let [log, failed] = ["", false];
  for (const step of steps(file)) {
    const saved = Object.fromEntries(readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    // GitHub's conditions, as far as this file uses them, read the same in JavaScript. A variable that is not set is "".
    const condition = step.if!.replace(/env\.([A-Z]+)/g, (_, name) => JSON.stringify(saved[name] ?? ""));
    if (!vm.runInNewContext(condition, { github: { event_name: event }, inputs: { backup } })) continue;
    ran.push(step.name);
    const r = spawnSync("bash", ["-e", "-c", step.run], { cwd: join(cwd, step.cwd), encoding: "utf8", env: { ...env, ...saved, ...step.env } });
    log += r.stdout + r.stderr;
    if (r.status !== 0) { failed = true; break; }
  }
  return { ran, log, failed, summary: readFileSync(summary, "utf8"), asked: readFileSync(asked, "utf8"), codeOfRelease: existsSync(join(cwd, "update-copy.mjs")) };
}
const QUESTION = "Are automatic updates on?";

describe.each([["the short file", FILLED], ["the long file of 0.2.0", LONG]])("the daily run with %s", (_, file) => {
  beforeAll(() => { inCopy = file; });
  afterAll(() => { inCopy = FILLED; });

  it("puts a release that is old enough online when the switch is on, and then has nothing left to do", () => {
    const repo = copy();
    const first = later(repo);
    expect([first.failed, online(repo), heads(repo)], first.log).toEqual([false, "0.2.1", ["main"]]);
    expect(first.asked.split("\n")).toContain(`${ADDRESS}/automatic-updates`);
    expect(first.asked.split("\n")).toEqual(expect.arrayContaining(["--fail", "--proto", "=https"]));
    expect(git(repo, ["show", "main:wrangler.jsonc"])).toContain('"name": "my-brain"');
    expect(git(repo, ["show", `main:${BUTTON}`])).toBe(file);
    const before = git(repo, ["rev-parse", "main"]);
    const second = run(repo, { at: 72 });
    expect([second.failed, git(repo, ["rev-parse", "main"])]).toEqual([false, before]);
    expect(second.summary).toContain("Nothing to do");
  });

  it.each([
    ["off", { answer: "off" }], ["nothing", { answer: "" }], ["a page", { answer: "<!doctype html><title>on</title>" }], ["more than the word", { answer: "on\\nAUTO=on" }],
    ["another spelling", { answer: "ON" }], ["a not found page", { answer: "", exit: 22 }], ["no answer in time", { answer: "", exit: 28 }],
    ["a command for GitHub", { answer: "::error::x" }],
  ] as [string, Run][])("stops quietly after %s", (_, how) => {
    const repo = copy();
    const r = run(repo, how);
    expect([r.failed, r.ran, r.codeOfRelease, online(repo), heads(repo)]).toEqual([false, [QUESTION], false, "0.2.0", ["main"]]);
    expect(git(repo, ["for-each-ref", "refs/brainlocker"])).toBe("");
    expect(r.log).toBe("Automatic updates are off, or Brain Locker could not be asked. Nothing was changed.\n");
    expect(r.summary).toBe("");
  });

  it("asks nobody when the file has no address, or one that is not a plain https origin", () => {
    for (const address of ["", "http://a.example", "https://a.example/x", "https://a.example$(id)", "-o/x", "https://"]) {
      const r = run(copy(), { file: file.replace(ADDRESS, () => address) });
      expect([r.failed, r.ran, r.asked], address).toEqual([false, [QUESTION], ""]);
    }
  });

  it("waits 48 hours from when the copy first saw the release, whatever date its commit has", () => {
    const repo = copy();
    expect([run(repo, { at: 0 }).failed, online(repo), heads(repo)]).toEqual([false, "0.2.0", ["main"]]);
    const note = seen(repo);
    expect(note).toEqual([`v0.2.1 ${commitOf("v0.2.1")} ${NOW}`, `v0.2.0 ${commitOf("v0.2.0")} ${NOW}`]);
    const early = run(repo, { at: 47.9 });
    expect([early.failed, early.codeOfRelease, online(repo), seen(repo)]).toEqual([false, false, "0.2.0", note]);
    expect(early.log).toContain("No release has finished its 48 hours of waiting. Nothing was changed.");
    expect([run(repo, { at: 48 }).failed, online(repo)]).toEqual([false, "0.2.1"]);
  });

  it("starts the wait again when the tag is moved to other code", () => {
    const repo = copy();
    const only = { releases: "v0.2.1" };
    run(repo, { ...only, at: 0 });
    withTag("v0.2.1", "v0.2.1b", () => {
      expect([run(repo, { ...only, at: 60 }).codeOfRelease, online(repo)]).toEqual([false, "0.2.0"]);
      expect(seen(repo)[0]).toBe(`v0.2.1 ${commitOf("v0.2.1b")} ${NOW + 60 * 3600}`);
      expect([run(repo, { ...only, at: 107 }).codeOfRelease, online(repo)]).toEqual([false, "0.2.0"]);
    });
    // Back to the first code: that was not there all the time, so it waits as well.
    expect([run(repo, { ...only, at: 110 }).codeOfRelease, online(repo)]).toEqual([false, "0.2.0"]);
    run(repo, { ...only, at: 158 });
    expect(online(repo)).toBe("0.2.1");
  });

  it("skips a release while its repair waits, and takes the repair", () => {
    const repo = copy();
    const both = "v0.2.2\nv0.2.1\nv0.2.0";
    run(repo, { at: 0 });
    run(repo, { at: 24, releases: both });
    for (const at of [48, 71]) {
      const r = run(repo, { at, releases: both });
      expect([r.failed, r.codeOfRelease, online(repo)]).toEqual([false, false, "0.2.0"]);
      expect(r.log).toContain("No release has finished its 48 hours of waiting. Nothing was changed.");
    }
    run(repo, { at: 72, releases: both });
    expect(online(repo)).toBe("0.2.2");
  });

  it("takes the release after all when its repair is withdrawn while it waits", () => {
    const repo = copy();
    run(repo, { at: 0 });
    run(repo, { at: 24, releases: "v0.2.2\nv0.2.1\nv0.2.0" });
    run(repo, { at: 49 });
    expect(online(repo)).toBe("0.2.1");
  });

  it("is not held back by a newer minor version that waits", () => {
    const repo = copy();
    run(repo, { at: 0, releases: "v0.2.2\nv0.2.1" });
    run(repo, { at: 24, releases: "v0.3.0\nv0.2.2\nv0.2.1" });
    run(repo, { at: 48, releases: "v0.3.0\nv0.2.2\nv0.2.1" });
    expect(online(repo)).toBe("0.2.2");
    run(repo, { at: 72, releases: "v0.3.0\nv0.2.2\nv0.2.1" });
    expect(online(repo)).toBe("0.3.0");
  });

  it("does not take a release that was withdrawn, and starts again when it comes back", () => {
    const repo = copy();
    run(repo, { at: 0 });
    run(repo, { at: 30, releases: "v0.2.0" });
    expect([run(repo, { at: 50 }).failed, online(repo)]).toEqual([false, "0.2.0"]);
    run(repo, { at: 98 });
    expect(online(repo)).toBe("0.2.1");
  });

  it("does not go back when the person already has a newer version", () => {
    const repo = copy();
    run(repo, { at: 0, releases: "v0.2.1" });
    run(repo, { at: 40, releases: "v0.3.0\nv0.2.1", event: "workflow_dispatch", backup: true });
    const r = run(repo, { at: 49, releases: "v0.3.0\nv0.2.1" });
    expect([r.failed, r.codeOfRelease, online(repo)]).toEqual([false, true, "0.3.0"]);
  });

  it("counts from now when the clock was ahead, or the note is missing or cannot be read", () => {
    const line = (time: string | number) => `v0.2.1 ${commitOf("v0.2.1")} ${time}`;
    for (const note of [line(NOW + 1), line("9999999999"), line("0"), line("08"), line("a[$(touch hacked)]"), line(`${NOW - 900_000} x`), "v0.2.1", "", commitOf("v0.2.1")]) {
      const repo = copy();
      writeNote(repo, note);
      const r = run(repo, { at: 0 });
      expect([r.failed, r.codeOfRelease, online(repo), seen(repo)[0]], note).toEqual([false, false, "0.2.0", line(NOW)]);
    }
    // The clock went back after the note was written.
    const repo = copy();
    run(repo, { at: 100 });
    run(repo, { at: 0 });
    expect(seen(repo)[0]).toBe(line(NOW));
    expect([run(repo, { at: 47 }).codeOfRelease, online(repo)]).toEqual([false, "0.2.0"]);
  });

  it("updates nothing and says so when the note cannot be saved, even for a release that waited long enough", () => {
    const repo = copy();
    run(repo, { at: 0 });
    writeFileSync(join(repo, "hooks/update"), '#!/bin/sh\ncase "$1" in refs/brainlocker/*) exit 1;; esac\n', { mode: 0o755 });
    const r = run(repo, { at: 50, releases: "v0.2.2\nv0.2.1\nv0.2.0" });
    expect([r.failed, r.codeOfRelease, online(repo)]).toEqual([true, false, "0.2.0"]);
    expect(r.log).toContain("::error::It could not be written down in this copy which releases it saw");
  });

  it("refuses a release that is not on our main branch before any of it runs", () => {
    const repo = copy();
    const r = later(repo, { releases: "v0.2.3" });
    expect([r.failed, r.codeOfRelease, online(repo)]).toEqual([true, false, "0.2.0"]);
    expect(r.log).toContain("not part of Brain Locker's main branch");
  });

  it("proposes once for a release when the person changed our code, and fails that one run so that GitHub writes to them", () => {
    const repo = copy({ "src/a.ts": "mine\n" });
    const first = later(repo);
    expect([first.failed, online(repo), heads(repo)]).toEqual([true, "0.2.0", ["main", "update-brain-locker-v0.2.1"]]);
    expect(first.log).toContain("::error::v0.2.1 is not online yet");
    expect(first.summary).toContain("https://github.com/me/copy/compare/main...update-brain-locker-v0.2.1?quick_pull=1");
    const proposal = git(repo, ["rev-parse", "update-brain-locker-v0.2.1"]);
    const second = run(repo, { number: 2, at: 72 });
    expect([second.failed, second.codeOfRelease, heads(repo), git(repo, ["rev-parse", "update-brain-locker-v0.2.1"])]).toEqual([false, false, ["main", "update-brain-locker-v0.2.1"], proposal]);
  });

  it("does not propose again what a run by hand proposed, and is not confused by a longer number", () => {
    const repo = copy({ "src/a.ts": "mine\n" });
    git(repo, ["branch", "update-brain-locker-v0.2.10"]);
    expect(run(repo, { event: "workflow_dispatch", backup: true, number: 7 }).failed).toBe(false);
    expect(heads(repo)).toContain("update-brain-locker-v0.2.1-7");
    const r = later(repo);
    expect([r.failed, r.codeOfRelease, heads(repo).length]).toEqual([false, false, 3]);
    const other = copy({ "src/a.ts": "mine\n" });
    git(other, ["branch", "update-brain-locker-v0.2.10"]);
    expect([later(other).failed, heads(other)]).toEqual([true, ["main", "update-brain-locker-v0.2.1", "update-brain-locker-v0.2.10"]]);
  });

  it("proposes when the main branch cannot be changed", () => {
    const repo = copy();
    writeFileSync(join(repo, "hooks/update"), '#!/bin/sh\n[ "$1" != refs/heads/main ]\n', { mode: 0o755 });
    expect([later(repo).failed, online(repo), heads(repo)]).toEqual([true, "0.2.0", ["main", "update-brain-locker-v0.2.1"]]);
    expect(run(repo, { at: 72 }).failed).toBe(false);
  });
});

describe("a run by hand", () => {
  it.each([["the plain file", TEMPLATE], ["the file from Settings", FILLED], ["the long file of 0.2.0", LONG]])("works as before with %s: no question, no wait, and only with the backup box", (_, file) => {
    const repo = copy();
    const releases = "v0.2.1";
    const without = run(repo, { file, event: "workflow_dispatch", releases, answer: "off" });
    expect([without.failed, without.ran, online(repo)]).toEqual([true, ["Is there a backup?"], "0.2.0"]);
    const done = run(repo, { file, event: "workflow_dispatch", releases, answer: "off", backup: true });
    expect([done.failed, done.ran.includes(QUESTION), done.asked, online(repo)], done.log).toEqual([false, false, "", "0.2.1"]);
    expect(git(repo, ["for-each-ref", "refs/brainlocker"])).toBe("");
  });
});

describe("the script in the copy", () => {
  it("is the one the copy has, never that of a release it is only looking at", () => {
    const repo = copy();
    const [first, second] = [run(repo, { at: 0 }), run(repo, { at: 49 })];
    expect([first.log + second.log, online(repo)]).toEqual([expect.not.stringContaining("the script of 0.2.1"), "0.2.1"]);
    expect(run(repo, { at: 72 }).log).toContain("the script of 0.2.1");
  });

  it("gives the code of the release no token", () => {
    const tokens = FILLED.split(/\n {6}- name: /).filter((step) => step.includes("github.token")).map((step) => step.split("\n")[0]);
    expect(tokens).toEqual(["Get the newest release", "Save it"]);
  });

  it("is missing in an older copy: nothing changes, and the run says what to do instead", () => {
    const old = copy();
    const work = mkdtempSync(join(dir, "old-"));
    git(work, ["clone", "-q", old, "."]);
    git(work, ["rm", "-q", "scripts/update-button.sh"]);
    git(work, ["commit", "-qm", "x"]);
    git(work, ["push", "-q", "origin", "main"]);
    const r = run(old, { event: "workflow_dispatch", backup: true });
    expect([r.failed, r.codeOfRelease, online(old)]).toEqual([true, false, "0.2.0"]);
    expect(r.log).toContain("https://github.com/hodylabs/brainlocker/blob/main/docs/reference.md#update-a-copy-made-by-the-button");
  });
});

describe("the file", () => {
  it("fits into the address of GitHub's page for a new file, also when that has to go through the sign-in page", () => {
    const url: string = page.newUpdateFileUrl(`${"o".repeat(39)}/${"r".repeat(100)}`, page.updateFileFor(`https://${"a".repeat(63)}.${"b".repeat(63)}.workers.dev`, TEMPLATE));
    // Seen on 23 December 2026: a sign-in address of 5,400 characters works, one of 6,600 is an error.
    expect(encodeURIComponent(url).length).toBeLessThan(6000);
    expect(new URL(url).searchParams.get("value")).toContain("on:\n  workflow_dispatch:");
    expect(new URL(url).searchParams.get("filename")).toBe(BUTTON);
  });

  it("from Settings differs from the plain one in the daily run and the address alone", () => {
    const [plain, filled] = [TEMPLATE.split("\n"), FILLED.split("\n")];
    expect(filled).toHaveLength(plain.length);
    expect(filled.filter((line, i) => line !== plain[i])).toEqual(["  schedule:", '    - cron: "23 4 * * *"', `          ADDRESS: "${ADDRESS}"`]);
    expect(page.updateFileFor(ADDRESS, "something else")).toBeNull();
  });

  it("takes only the origin of a plain https address", () => {
    expect(page.updateFileOrigin("https://Brain.Example:8443/x?y#z")).toBe("https://brain.example:8443");
    for (const bad of ["", "http://brain.example", "tauri://localhost", "javascript:alert(1)", 'https://a"b.example', "https://a.example$(id)", "https://${{github.token}}", "https://[::1]"]) {
      expect(page.updateFileOrigin(bad), bad).toBeNull();
    }
  });

  it("leaves out a release that was marked as a pre-release", () => {
    expect(read("scripts/update-button.sh")).toContain("--jq '.[] | select((.draft or .prerelease) | not) | .tag_name')");
  });

  it("never lets a step run unasked, and gives the question no token", () => {
    const all = steps(FILLED);
    expect(all.map((s) => s.if)).toEqual([
      "github.event_name == 'schedule'", "github.event_name != 'schedule' && !inputs.backup", "github.event_name != 'schedule' || env.AUTO == 'on'",
      "env.TAG != ''", "env.RESULT == 'push' || env.RESULT == 'review'",
    ]);
    expect(FILLED.slice(0, FILLED.indexOf("Is there a backup?"))).not.toMatch(/token \}\}|GH_TOKEN/);
  });

  it("is not called old by an update because of its address", () => {
    const repo = copy();
    expect(later(repo).summary).not.toContain("newer version");
    const old = copy({ [BUTTON]: `${FILLED}# old\n` });
    expect(later(old).summary).toContain("the file from **Settings > General > Updates** in Brain Locker");
  });
});
