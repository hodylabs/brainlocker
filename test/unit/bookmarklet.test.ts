import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";

// The file is a `javascript:` label followed by an IIFE, so it runs as plain script.
const SOURCE = readFileSync(resolve(import.meta.dirname, "../../integrations/bookmarklet.js"), "utf8");

async function run(response: { status: number; body: unknown } | "network-down") {
  const alerts: string[] = [];
  const toasts: string[] = [];
  const doc = {
    title: "A page", createElement: () => ({ style: {}, remove() {}, set textContent(v: string) { toasts.push(v); } }),
    body: { appendChild() {} },
  };
  const sandbox = {
    window: { getSelection: () => ({ toString: () => "" }) },
    document: doc, location: { href: "https://example.com" },
    alert: (m: string) => alerts.push(m), setTimeout: () => 0,
    fetch: async () => {
      if (response === "network-down") throw new Error("offline");
      return { ok: response.status < 400, status: response.status, json: async () => { if (response.body === undefined) throw new SyntaxError("Unexpected token < in JSON"); return response.body; } };
    },
  };
  vm.runInNewContext(SOURCE, sandbox);
  await new Promise((r) => setTimeout(r, 10));
  return { alerts, toasts };
}

describe("bookmarklet", () => {
  it("says saved on a 200", async () => {
    const out = await run({ status: 200, body: { ok: true } });
    expect(out.toasts).toEqual(["✓ Saved to brain"]);
    expect(out.alerts).toEqual([]);
  });

  it("shows the server's error, not a success, on a 400", async () => {
    const out = await run({ status: 400, body: { ok: false, error: "You are on more than one team." } });
    expect(out.toasts).toEqual([]);
    expect(out.alerts).toEqual(["Capture failed: You are on more than one team."]);
  });

  it("shows the message rather than a raw code on a daily limit", async () => {
    const out = await run({ status: 429, body: { ok: false, error: "daily_limit", message: "The free daily limit is used up." } });
    expect(out.alerts).toEqual(["Capture failed: The free daily limit is used up."]);
  });

  it("does not say saved when a 200 is not JSON (wrong URL, proxy page)", async () => {
    const out = await run({ status: 200, body: undefined });
    expect(out.toasts).toEqual([]);
    expect(out.alerts[0]).toContain("Capture failed");
  });

  it("stays one line once newlines are removed", () => {
    expect(() => new vm.Script(SOURCE.replace(/\n/g, ""))).not.toThrow();
  });

  it("shows the status when the error body is not JSON, and a network failure", async () => {
    expect((await run({ status: 500, body: undefined })).alerts).toEqual(["Capture failed: HTTP 500"]);
    expect((await run("network-down")).alerts[0]).toContain("offline");
  });
});
