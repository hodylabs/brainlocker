/** A key is never sent in the clear: the install scripts refuse a plain http address, and so do hooks with an old one saved. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const hasBash = process.platform !== "win32" && spawnSync("bash", ["--version"]).status === 0;
const scripts = (ext: string) => [
  ...readdirSync(join(ROOT, "integrations")).map((d) => `integrations/${d}/install.${ext}`).filter((p) => existsSync(join(ROOT, p))),
  `scripts/connect-ai-clients.${ext}`,
];
const REFUSED = ["http://brain.example", "http://localhost.evil.example", "http://localhost:1@evil.example", "http://127.0.0.1.evil.example/", "ftp://brain.example", "brain.example"];
const ALLOWED = ["https://brain.example", "http://localhost", "http://localhost:8787", "http://127.0.0.1:8787/", "http://[::1]:8787"];

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "bl-https-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

it("finds all the scripts", () => expect([scripts("sh").length, scripts("ps1").length]).toEqual([8, 8]));

describe.runIf(hasBash)("the shell scripts", () => {
  for (const script of scripts("sh")) {
    it(`${script} asks for https and saves nothing`, () => {
      const { HOME: _h, ...env } = process.env;
      const run = spawnSync("bash", [join(ROOT, script), "http://brain.example", "sbk_x"], { env: { ...env, HOME: home, BRAINLOCKER_NODE: process.execPath }, encoding: "utf8" });
      expect([run.status, run.stderr]).toEqual([1, expect.stringContaining("must start with https://")]);
      expect(existsSync(join(home, ".config/brainlocker/config.json"))).toBe(false);
    });
    it(`${script} still takes http on this computer`, () => {
      const pattern = readFileSync(join(ROOT, script), "utf8").match(/HTTPS_OR_LOCAL='(.+)'/)![1];
      const takes = (url: string) => spawnSync("bash", ["-c", '[[ "$1" =~ $2 ]]', "_", url, pattern]).status === 0;
      expect([REFUSED.filter(takes), ALLOWED.filter(takes)]).toEqual([[], ALLOWED]);
    });
  }
});

it.each(scripts("ps1"))("%s has the same rule", (script) => {
  const pattern = new RegExp(readFileSync(join(ROOT, script), "utf8").match(/-notmatch '(\^\(https.+?)'/)![1]);
  expect([REFUSED.filter((u) => pattern.test(u)), ALLOWED.filter((u) => pattern.test(u))]).toEqual([[], ALLOWED]);
});

it.each(["integrations/claude-code-hooks/session-start.js", "integrations/claude-code-hooks/check.js"])("%s with a plain http address saved sends nothing and says to use https", (script) => {
  const run = spawnSync(process.execPath, [join(ROOT, script)], { input: "{}", encoding: "utf8", env: { ...process.env, HOME: home, XDG_CACHE_HOME: home, BRAINLOCKER_URL: "http://brain.example", BRAINLOCKER_TOKEN: "sbk_secret" } });
  expect([run.status, run.stdout]).toEqual([1, ""]);
  expect(run.stderr).toContain("must start with https://");
  expect(run.stderr).not.toMatch(/recall failed|sbk_secret/);
});
