import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it } from "vitest";

const workflow = readFileSync(resolve(import.meta.dirname, "../../.github/workflows/release-files.yml"), "utf8");
const text = workflow.replace(/^\s*#.*$/gm, "");
const script = workflow.split("        run: |\n")[1].split(/\n {6}- /)[0].replace(/^ {10}/gm, "");
const dir = mkdtempSync(join(tmpdir(), "release-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
/** A repository of ours and a fresh copy of it, as the workflow gets one. */
function copy(name: string, version: string, prepare?: (origin: string) => void, unfinished?: string) {
  const origin = join(dir, `${name}-origin`);
  mkdirSync(join(origin, "src"), { recursive: true });
  mkdirSync(join(origin, "scripts/ci"), { recursive: true });
  // Their own tests are license-text.test.ts and licenses.test.ts.
  for (const check of ["license-keys", "license-texts"]) writeFileSync(join(origin, `scripts/ci/${check}.mjs`), `process.exit(${unfinished === check ? 1 : 0});\n`);
  writeFileSync(join(origin, "src/env.ts"), `export const SB_VERSION = "4.2.4";\nexport const BRAINLOCKER_VERSION = "${version}";\n`);
  writeFileSync(join(origin, "scripts/build-sbom.mjs"), `console.log("parts");\n`);
  git(origin, "init", "-q", "-b", "main");
  git(origin, "add", ".");
  git(origin, "commit", "-qm", "one");
  prepare?.(origin);
  const to = join(dir, name);
  git(dir, "clone", "-q", "--depth=1", `file://${origin}`, to);
  return to;
}
const run = (cwd: string) => {
  const r = spawnSync("bash", ["-e", "-c", script], { cwd, encoding: "utf8" });
  let files: string[] = [];
  try { files = readdirSync(join(cwd, "release-files")).sort(); } catch { /* none were made */ }
  return { code: r.status, out: r.stdout, files };
};

it("makes the archive of the commit it runs on, and the parts list", () => {
  const cwd = copy("fine", "0.7.0");
  writeFileSync(join(cwd, "src/env.ts"), `${readFileSync(join(cwd, "src/env.ts"), "utf8")}// not in the commit\n`);
  expect(run(cwd)).toMatchObject({ code: 0, files: ["brainlocker-0.7.0.cdx.json", "brainlocker-0.7.0.tar.gz"] });
  const inside = (...args: string[]) => execFileSync("tar", [...args, "-f", join(cwd, "release-files/brainlocker-0.7.0.tar.gz")], { encoding: "utf8" });
  expect(inside("-tz")).toContain("brainlocker-0.7.0/src/env.ts\n");
  expect(execFileSync("tar", ["-xzOf", join(cwd, "release-files/brainlocker-0.7.0.tar.gz"), "brainlocker-0.7.0/src/env.ts"], { encoding: "utf8" })).not.toContain("not in the commit");
  expect(readFileSync(join(cwd, "release-files/brainlocker-0.7.0.cdx.json"), "utf8")).toBe("parts\n");
});

it("signs nothing under the number of a release that has other code", () => {
  const moved = copy("moved", "0.7.0", (origin) => {
    git(origin, "tag", "v0.7.0");
    git(origin, "commit", "-qm", "two", "--allow-empty");
  });
  expect(run(moved)).toMatchObject({ code: 1, files: [] });
  expect(run(moved).out).toContain("v0.7.0 exists already");
  const annotated = (after: (origin: string) => void) => (origin: string) => { git(origin, "tag", "-a", "v0.7.0", "-m", "x"); after(origin); };
  expect(run(copy("annotated", "0.7.0", annotated(() => {}))).code).toBe(0);
  expect(run(copy("annotated-moved", "0.7.0", annotated((origin) => git(origin, "commit", "-qm", "two", "--allow-empty"))))).toMatchObject({ code: 1, files: [] });
  // The same commit again is no danger, and neither is another release.
  expect(run(copy("again", "0.7.0", (origin) => git(origin, "tag", "v0.7.0"))).code).toBe(0);
  expect(run(copy("next", "0.7.1", (origin) => { git(origin, "tag", "v0.7.0"); git(origin, "commit", "-qm", "two", "--allow-empty"); })).code).toBe(0);
});

it.each(["license-keys", "license-texts"])("makes no file while %s finds something", (check) => {
  expect(run(copy(`un-${check}`, "0.7.0", undefined, check))).toMatchObject({ code: 1, files: [] });
});

it("stops when it cannot ask for the tags, and when the version is no version", () => {
  const alone = copy("alone", "0.7.0");
  git(alone, "remote", "set-url", "origin", join(dir, "nowhere"));
  expect(run(alone)).toMatchObject({ files: [] });
  expect(run(alone).code).not.toBe(0);
  for (const [i, version] of ["", "0.7", "0.7.0-rc.1", "../../x", "0.7.0;id"].entries()) expect(run(copy(`bad${i}`, version)), version).toMatchObject({ code: 1, files: [] });
});

it("is started by hand only, on main, with no right to change the code or a release", () => {
  expect(text).toMatch(/\non:\n {2}workflow_dispatch:\n\npermissions: \{\}\n/);
  expect(text).toContain("    if: github.repository == 'hodylabs/brainlocker' && github.ref == 'refs/heads/main'\n");
  expect(text.match(/^ +[\w-]+: (?:write|read)\b/gm)!.map((l) => l.trim()).sort()).toEqual(["attestations: write", "contents: read", "id-token: write"]);
  expect(text).toContain("persist-credentials: false");
  expect(text).not.toMatch(/secrets\.|\$\{\{|github\.token/);
});

it("runs no package beside the right to sign, and only actions that cannot be exchanged", () => {
  expect(text).not.toMatch(/npm (ci|install|i|exec|run)\b|npx/);
  expect(text).toContain("package-manager-cache: false");
  const actions = [...text.matchAll(/uses: (\S+)/g)].map(([, a]) => a);
  expect(actions.length).toBe(4);
  for (const a of actions) expect(a).toMatch(/^actions\/[\w-]+@[0-9a-f]{40}$/);
});

// Without the branch and the commit, a changed workflow on another branch, or other code with the same number, would pass.
it.each(["docs/help/updating.md", "docs/FORK.md"])("%s checks a file against this workflow, main and the commit", (file) => {
  const doc = readFileSync(resolve(import.meta.dirname, "../..", file), "utf8");
  expect(doc).toMatch(/gh attestation verify \S+ -R hodylabs\/brainlocker --signer-workflow hodylabs\/brainlocker\/\.github\/workflows\/release-files\.yml --source-ref refs\/heads\/main --source-digest COMMIT/);
});

it("the steps publish nothing when the check of one file fails", () => {
  const doc = readFileSync(resolve(import.meta.dirname, "../../docs/FORK.md"), "utf8");
  const steps = [...doc.split("## Making a release")[1].split("\n## ")[0].matchAll(/```bash\n([^]*?)```/g)].slice(1).map(([, s]) => s).join("");
  const cwd = join(dir, "steps");
  mkdirSync(join(cwd, "release-files"), { recursive: true });
  for (const f of ["a", "b"]) writeFileSync(join(cwd, "release-files", f), "");
  // Typed into a shell, which goes on after a command that failed.
  const said = (bad: string) => spawnSync("bash", ["-c", `gh() { echo "$1 $2 $3"; [ "$3" != "${bad}" ]; }\n${steps}`], { cwd, encoding: "utf8" }).stdout;
  expect(said("none")).toContain("release create v0.7.0");
  for (const bad of ["release-files/a", "release-files/b"]) expect(said(bad)).not.toContain("release create");
});
