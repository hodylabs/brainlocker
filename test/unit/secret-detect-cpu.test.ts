/**
 * Cold-process CPU pin for the credential detector at the 128 KB content limit, measured as
 * test/unit/quarantine-cold-cpu.test.ts measures the scorer: thread CPU, 9 ms, three tries. Its own file,
 * so each text is the first thing to run these rules in the process, as on a cold Worker.
 * Wall-clock timings of the same calls (node, 128 KB): prose 0.3 ms, repeated sk- 0.7 ms, repeated ://
 * 2.3 ms, a 128 KB token 2.7 ms, the worst of those cold 3.8 ms. threadCpuUsage can read in coarse steps
 * (16.00 once for a call that took 2.3 ms by the wall clock, 0.00 on the retry); the retry below absorbs that.
 */
import { describe, it, expect } from "vitest";
import { cpus, loadavg } from "node:os";
import { detectSecret } from "../../src/secrets/detect";

const cpuMs = (): number => {
  const u = (process as unknown as { threadCpuUsage?: () => NodeJS.CpuUsage }).threadCpuUsage?.() ?? process.cpuUsage();
  return (u.user + u.system) / 1000;
};

/** Same measure and bound as test/unit/quarantine-cold-cpu.test.ts: thread CPU, 9 ms, three tries. */
async function underBudget(label: string, text: string, ctx: { skip: (a: boolean, b: string) => void }) {
  if (process.env.COVERAGE === "1") { ctx.skip(true, "CPU budget not meaningful under v8 coverage"); return; }
  const cores = cpus().length;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const t0 = cpuMs();
    const hit = detectSecret(text);
    const ms = cpuMs() - t0;
    console.log(`secret detector, ${label}: ${ms.toFixed(2)} ms CPU (attempt ${attempt}, load ${loadavg()[0].toFixed(1)} over ${cores} cores)`);
    expect(hit).toBeNull();
    if (ms < 9 || attempt === 3) { expect(ms).toBeLessThan(9); return; }
    await new Promise(r => setTimeout(r, 300));
  }
}

describe("cost at the 128 KB content limit, first call in the process", () => {
  const LIMIT = 128 * 1024;
  const prose = "The quarterly planning notes mention the rollout, the owners and a few open risks. ";
  // Each text is the first user of its own prefixes, so these are cold for the rules they exercise.
  it("ordinary prose", async (ctx) => {
    await underBudget("128 KB prose", prose.repeat(Math.ceil(LIMIT / prose.length)).slice(0, LIMIT), ctx);
  });
  it("128 KB of repeated sk-", async (ctx) => {
    await underBudget("128 KB of sk-", "sk-".repeat(Math.ceil(LIMIT / 3)).slice(0, LIMIT), ctx);
  });
  it("128 KB of repeated :// and prefixes", async (ctx) => {
    await underBudget("128 KB of ://", "a://".repeat(Math.ceil(LIMIT / 4)).slice(0, LIMIT), ctx);
    await underBudget("128 KB of private key headers", "-----BEGIN PRIVATE KEY----- ".repeat(Math.ceil(LIMIT / 27)).slice(0, LIMIT), ctx);
    await underBudget("128 KB of ghp_ AKIA AIza", "ghp_AKIAAIza-----BEGIN ".repeat(Math.ceil(LIMIT / 23)).slice(0, LIMIT), ctx);
  });
});
