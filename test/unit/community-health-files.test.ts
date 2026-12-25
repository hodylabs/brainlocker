import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");

const FILES = [
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
  ".github/ISSUE_TEMPLATE/config.yml",
  ".github/pull_request_template.md",
  ".github/SUPPORT.md",
];

describe("community health files", () => {
  it.each(FILES)("%s is present", (file) => {
    const text = readFileSync(resolve(ROOT, file), "utf8");
    expect(text.trim().length).toBeGreaterThan(0);
  });

  it("keeps vulnerability reports off the public issue tracker", () => {
    const text = readFileSync(resolve(ROOT, "SECURITY.md"), "utf8");
    expect(text).toContain("Do not open a public issue");
    expect(text).toContain(
      "https://github.com/hodylabs/brainlocker/security/advisories/new",
    );
    expect(text).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  });

  it("uses Contributor Covenant 2.1 without a contact placeholder", () => {
    const text = readFileSync(resolve(ROOT, "CODE_OF_CONDUCT.md"), "utf8");
    expect(text).toContain("version 2.1");
    expect(text).toContain("https://www.contributor-covenant.org/version/2/1/code_of_conduct.html");
    expect(text).toContain("https://github.com/contact/report-content");
    expect(text).not.toMatch(/INSERT CONTACT/i);
    expect(text).not.toMatch(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  });

  it("sends security problems to a private report, and everything else through a form that warns", () => {
    const config = readFileSync(resolve(ROOT, ".github/ISSUE_TEMPLATE/config.yml"), "utf8");
    expect(config).toContain("blank_issues_enabled: false");
    expect(config.match(/url: .*/g)).toEqual(["url: https://github.com/hodylabs/brainlocker/security/advisories/new"]);
    for (const form of ["bug_report", "feature_request"]) {
      expect(readFileSync(resolve(ROOT, `.github/ISSUE_TEMPLATE/${form}.yml`), "utf8")).toMatch(/\*\*Everybody can read this\.\*\* Leave out your notes, keys/);
    }
  });

  it("asks for the contributor terms in every pull request", () => {
    const text = readFileSync(resolve(ROOT, ".github/pull_request_template.md"), "utf8");
    expect(text).toContain("CONTRIBUTING.md#rights-in-what-you-contribute");
    expect(readFileSync(resolve(ROOT, "CONTRIBUTING.md"), "utf8")).toContain("\n## Rights in what you contribute\n");
  });

  // A sync with upstream could bring them back. FUNDING.yml collects money for somebody else. The Deploy to Cloudflare
  // button copies dependabot.yml, and then every person gets update pull requests in their own copy.
  it.each([".github/FUNDING.yml", ".github/dependabot.yml", ".github/dependabot.yaml"])("%s stays out", (file) => {
    expect(existsSync(resolve(ROOT, file))).toBe(false);
  });
});
