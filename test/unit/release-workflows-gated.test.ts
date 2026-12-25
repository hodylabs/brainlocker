import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";

const read = (file: string) => readFileSync(resolve(import.meta.dirname, "../../.github/workflows", file), "utf8");

// A sync with upstream could drop these lines, and the next tag would then publish for real.
it.each([
  ["installer-release.yml", "build", "if: ${{ !startsWith(github.ref, 'refs/tags/') || vars.PUBLISH_DESKTOP_APP == 'true' }}"],
  ["mcp-registry-publish.yml", "publish", "if: startsWith(github.ref, 'refs/tags/installer-v') && vars.PUBLISH_DESKTOP_APP == 'true'"],
  ["release-tag.yml", "tag", "if: vars.PUBLISH_DESKTOP_APP == 'true'"],
])("%s publishes nothing until PUBLISH_DESKTOP_APP is set", (file, job, gate) => {
  expect(read(file)).toContain(`jobs:\n  ${job}:\n    ${gate}\n`);
});

it("the installer's publish job waits for the gated build job", () => {
  expect(read("installer-release.yml")).toContain("  publish:\n    if: startsWith(github.ref, 'refs/tags/installer-v')\n    needs: build\n");
});

// Anybody can open a pull request here. These are the ways its author could reach a secret, a write token or a machine of ours.
it.each(readdirSync(resolve(import.meta.dirname, "../../.github/workflows")))("%s gives a stranger's pull request nothing", (file) => {
  const text = read(file).replace(/^\s*#.*$/gm, "");
  expect(text).not.toMatch(/pull_request_target|workflow_run|issue_comment|^ {2}issues:|self-hosted|secrets: inherit/m);
  // Text a stranger chooses must never become part of a script.
  expect(text).not.toMatch(/\$\{\{[^}]*(\.title|\.body|\.head\.(ref|label)|head_ref|\.message|\.display_title)/);
  expect(text).toMatch(/^permissions:$|^ {4}permissions:$/m);
  if (/^ {2}pull_request:/m.test(text)) expect(text).not.toMatch(/secrets\.|contents: write|id-token/);
  // Somebody else's action is pinned to a commit, not to a name that can move.
  for (const [, action] of text.matchAll(/uses: (\S+)/g)) expect(action).toMatch(/^actions\/[\w-]+@|@[0-9a-f]{40}$/);
});
