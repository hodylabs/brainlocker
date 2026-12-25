import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect } from "vitest";

const readme = readFileSync(resolve(import.meta.dirname, "../../README.md"), "utf8");

describe("README MCP troubleshooting (#223)", () => {
  it("points readers to our own troubleshooting page", () => {
    expect(readme).toMatch(/Connecting your AI apps.*Troubleshooting/i);
    expect(readme).toMatch(/docs\/help\/troubleshooting\.md#ai-apps/i);
  });

  it("names the common failure modes covered there", () => {
    expect(readme).toMatch(/Opera warnings/i);
    expect(readme).toMatch(/Grok Build sign-in/i);
    expect(readme).toMatch(/Claude Code tool visibility/i);
    const page = readFileSync(resolve(import.meta.dirname, "../../docs/help/troubleshooting.md"), "utf8");
    for (const name of ["Opera", "Cursor", "Claude Code"]) expect(page).toContain(name);
  });
});
