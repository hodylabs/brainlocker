#!/usr/bin/env node
// Bundles a test/eval TypeScript entry with esbuild and runs it under node.
// Usage: node scripts/eval-run-ts.mjs <entry.ts> [args...]
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const [entry, ...args] = process.argv.slice(2);
if (!entry) {
  console.error("usage: node scripts/eval-run-ts.mjs <entry.ts> [args...]");
  process.exit(2);
}
const outDir = resolve(root, ".eval-cache/bundles");
mkdirSync(outDir, { recursive: true });
// A name of its own: the variants of a replay run side by side, and one must not read the bundle another is still writing.
const outfile = resolve(outDir, `${basename(entry, ".ts")}.${process.pid}.mjs`);
await build({
  entryPoints: [resolve(root, entry)],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: "inline",
  logLevel: "error",
  // The local embedding runtime is native (onnxruntime-node) and loads from node_modules at run time.
  external: ["wrangler", "node:*", "@huggingface/transformers", "onnxruntime-*", "sharp"],
  // The IMAP client is only imported here, never called: node has no cloudflare:sockets.
  alias: { "cloudflare:sockets": resolve(root, "scripts/ux-harness/stubs/cloudflare-sockets.ts") },
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});
const run = spawnSync(process.execPath, ["--enable-source-maps", outfile, ...args], {
  stdio: "inherit",
  cwd: root,
  env: { ...process.env, SB_EVAL_ROOT: root },
});
rmSync(outfile, { force: true });
process.exit(run.status ?? 2);
