import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { check, problems } from "../../scripts/ci/commit-identity.mjs";

const US = { authorName: "HodyLabs", authorEmail: "noreply@brainlocker.dev", committerName: "HodyLabs", committerEmail: "noreply@brainlocker.dev", message: "x" };

describe("who a commit of ours may name", () => {
  it.each([
    ["us", {}, []],
    ["merge.yml", { authorName: "github-actions[bot]", authorEmail: "41898282+github-actions[bot]@users.noreply.github.com", committerName: "GitHub", committerEmail: "noreply@github.com" }, []],
    ["our name with the address of a person's account", { authorEmail: "123+someone@users.noreply.github.com", committerName: "GitHub", committerEmail: "noreply@github.com" }, ["author"]],
    ["the merge button", { authorName: "jo", authorEmail: "123+someone@users.noreply.github.com", committerName: "GitHub", committerEmail: "noreply@github.com" }, ["author"]],
    ["our name with a person's address", { authorEmail: "jo@example.com" }, ["author"]],
    ["a person as committer", { committerName: "Jo", committerEmail: "jo@example.com" }, ["committer"]],
    ["Dependabot", { authorName: "dependabot[bot]", authorEmail: "49699333+dependabot[bot]@users.noreply.github.com", committerName: "GitHub", committerEmail: "noreply@github.com", message: "x\n\nSigned-off-by: dependabot[bot] <support@github.com>" }, []],
    ["a person with GitHub's address", { message: "x\n\nSigned-off-by: Jo <support@github.com>" }, ["a name in the last lines of the message"]],
    ["a person in the last lines", { message: "x\n\nCo-Authored-By: Jo <jo@example.com>" }, ["a name in the last lines of the message"]],
  ])("%s", (_, change, expected) => {
    expect(problems({ ...US, ...change })).toEqual(expected);
  });
});

describe("a range of commits", () => {
  const dir = mkdtempSync(join(tmpdir(), "identity-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } as unknown as NodeJS.ProcessEnv;
  const git = (repo: string, ...args: string[]) => execFileSync("git", args, { cwd: join(dir, repo), env, encoding: "utf8" }).trim();
  const commit = (repo: string, name: string, email: string) => {
    git(repo, "-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-q", "--allow-empty", "-m", `by ${name}`);
    return git(repo, "rev-parse", "HEAD");
  };

  it("lets upstream's own commits in, finds a person's, and prints no name", () => {
    execFileSync("git", ["init", "-q", "-b", "main", join(dir, "up")], { env });
    const base = commit("up", "Rahil", "rahil@example.com");
    execFileSync("git", ["clone", "-q", join(dir, "up"), join(dir, "us")], { env });
    commit("up", "Rahil", "rahil@example.com");
    git("us", "fetch", "-q");
    commit("us", "HodyLabs", "noreply@brainlocker.dev");
    git("us", "-c", "user.name=HodyLabs", "-c", "user.email=noreply@brainlocker.dev", "merge", "-q", "--no-edit", "origin/main");
    const upstream = { cwd: join(dir, "us"), upstream: join(dir, "up") };
    expect(check(`${base}..HEAD`, [], upstream)).toEqual([]);

    const jo = commit("us", "Jo Person", "jo@example.com");
    expect(check(`${base}..HEAD`, [], upstream)).toEqual([{ hash: jo, problems: ["author", "committer"] }]);
    // Only commit hashes reach git.
    const script = resolve(import.meta.dirname, "../../scripts/ci/commit-identity.mjs");
    expect(() => execFileSync(process.execPath, [script, "main; id"], { cwd: join(dir, "us"), env, stdio: "pipe" })).toThrow(/usage/);
  });
});
