import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { leftovers, renameText } from "../../scripts/rename-upstream.mjs";

describe("rename-upstream", () => {
  it("maps each spelling and keeps upstream's own names", () => {
    const input = [
      "Second Brain", "second-brain-db", "SECOND_BRAIN_URL", "SecondBrain", "com.secondbrain.desktop",
      "https://github.com/rahilp/second-brain-cloudflare/releases", "io.github.rahilp/second-brain",
      "https://github.com/rahilp/second-brain-cloudflare/wiki/Setup", "npm i -g second-brain-cf-cli",
      "~/.config/second-brain/config.json",
    ].join("\n");
    const out = renameText(input);
    expect(out).toBe([
      "Brain Locker", "brainlocker-db", "BRAINLOCKER_URL", "BrainLocker", "com.brainlocker.desktop",
      "https://github.com/hodylabs/brainlocker/releases", "io.github.hodylabs/brainlocker",
      "https://github.com/rahilp/second-brain-cloudflare/wiki/Setup", "npm i -g second-brain-cf-cli",
      "~/.config/brainlocker/config.json",
    ].join("\n"));
    expect(renameText(out)).toBe(out);
    expect(leftovers(out)).toEqual([]);
  });

  it("moves upstream's oranges to the kit's", () => {
    expect(renameText("color: #FD540A; background: rgba(253, 84, 10, 0.1)")).toBe("color: #e97414; background: rgba(233, 116, 20, 0.1)");
    expect(leftovers("--accent: #cc4109")).toHaveLength(1);
    expect(renameText("rgba(253,  84,10, 1) rgba(253, 84, 100, 1)")).toBe("rgba(233, 116, 20, 1) rgba(253, 84, 100, 1)");
    expect(renameText("RGB(253, 84, 10)")).toBe("RGB(233, 116, 20)");
    expect(renameText("const at = [253, 84, 10]")).toBe("const at = [253, 84, 10]");
  });

  it("keeps other forks' names, and the check catches an upstream address", () => {
    expect(renameText("see guoyingwei6/second-brain-cloudflare")).toBe("see guoyingwei6/second-brain-cloudflare");
    expect(leftovers("https://github.com/rahilp/second-brain-cloudflare/releases")).toHaveLength(1);
    expect(leftovers("https://github.com/rahilp/second-brain-cloudflare/wiki/Setup")).toEqual([]);
  });

  it("keeps the credit to the project we are built on, and still renames the name beside it", () => {
    const credit = "[Second Brain](https://github.com/rahilp/second-brain-cloudflare), the project Brain Locker is built on";
    expect(renameText(credit)).toBe(credit);
    expect(leftovers(credit)).toEqual([]);
    expect(leftovers(`${credit}. Second Brain`)).toHaveLength(1);
    expect(renameText(`${credit}. Second Brain`)).toBe(`${credit}. Brain Locker`);
  });

  it("finds no leftover in this tree, as CI asks", () => {
    expect(execFileSync("node", ["scripts/rename-upstream.mjs", "--check"], { encoding: "utf8" })).toContain("No leftovers.");
  });
});
