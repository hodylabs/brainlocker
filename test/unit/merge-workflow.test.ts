import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";

// Runs the script inside merge.yml against a stand-in gh that writes down what it was asked.
const workflow = readFileSync(resolve(import.meta.dirname, "../../.github/workflows/merge.yml"), "utf8");
const script = workflow.split("        run: |\n")[1].replace(/^ {10}/gm, "");
const dir = mkdtempSync(join(tmpdir(), "merge-"));
const log = join(dir, "log");
const bash = execFileSync("/bin/sh", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> "$LOG"\n[ "$2" = view ] && { echo "$BASE"; exit; }\n[ "$1" != "$FAILS" ]\n`);
chmodSync(join(dir, "gh"), 0o755);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const HEAD = "a".repeat(40);
const run = (PR: string, head: string, FAILS = "", BASE = "main") => {
  rmSync(log, { force: true });
  const r = spawnSync(bash, ["-e", "-c", script], { env: { PATH: dir, LOG: log, PR, HEAD: head, FAILS, BASE } as unknown as NodeJS.ProcessEnv, encoding: "utf8" });
  return { code: r.status, out: r.stdout, asked: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
};
const VIEW = "pr view 12 --json baseRefName --jq .baseRefName";
const MERGE = `pr merge 12 --merge --match-head-commit ${HEAD}`;
const CI = "workflow run ci.yml --ref main -f after_merge=true";

it("merges the reviewed commit, then starts CI on main", () => {
  expect(run("12", HEAD)).toEqual({ code: 0, out: "", asked: [VIEW, MERGE, CI] });
});

it.each([["", HEAD], ["12", ""], ["12", "abc"], ["12", HEAD.toUpperCase()], ["--admin", HEAD], ["12 --admin", HEAD], ["12\n13", HEAD], ["https://github.com/a/b/pull/1", HEAD], ["$(id)", HEAD], ["12", `${HEAD}; id`]])("asks GitHub nothing for %j, %j", (pr, head) => {
  expect(run(pr, head)).toMatchObject({ code: 1, asked: [] });
});

it("leaves a pull request alone that goes into another branch", () => {
  const other = run("12", HEAD, "", "next");
  expect(other).toMatchObject({ code: 1, asked: [VIEW] });
  expect(other.out).toContain("does not go into main");
});

it("starts no CI when GitHub refuses the merge, and says so when only CI did not start", () => {
  expect(run("12", HEAD, "pr")).toMatchObject({ code: 1, asked: [VIEW, MERGE] });
  const merged = run("12", HEAD, "workflow");
  expect(merged).toMatchObject({ code: 1, asked: [VIEW, MERGE, CI] });
  expect(merged.out).toContain("Merged, but CI did not start on main");
});

it("is started by hand only, on main, and brings no code or secret into the job that may write", () => {
  const text = workflow.replace(/^\s*#.*$/gm, "");
  expect(text).toMatch(/\non:\n {2}workflow_dispatch:\n {4}inputs:\n/);
  expect(text.match(/^ {2}\w+:$/gm)).toEqual(["  workflow_dispatch:", "  merge:"]);
  expect(text).toMatch(/if: github\.repository == 'hodylabs\/brainlocker' && .*github\.ref == 'refs\/heads\/main'\n/);
  expect(text).not.toMatch(/uses:|secrets\.|--admin|--auto/);
  // The inputs reach the script as variables, never as text in it.
  expect(script).not.toContain("${{");
});
