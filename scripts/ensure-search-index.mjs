#!/usr/bin/env node
/**
 * Runs in `npm run deploy`, before `wrangler deploy`: the search index has to exist, with a metadata index on
 * workspace_id (src/vectorize/scope.ts filters on it). Cloudflare's deploy button makes only the first.
 *
 * Vectors written before the metadata index are missing from it, and a filter then hides them without an error. So it is
 * only added while the index is empty, like the desktop app does (installer/src-tauri/src/cf/provision.rs).
 *
 * Nothing here changes or empties an index that is there, and nothing here stops a deploy: search by words works without
 * it, and `wrangler deploy` itself refuses an index that does not exist.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const DIMENSIONS = 512;
export const METRIC = "cosine";
export const PROPERTY = "workspace_id";
/** Cloudflare took almost 3 minutes once, so 6 before giving up. */
const ATTEMPTS = 36;
const WAIT_MS = 10_000;

/** `run(args)` runs wrangler and answers with { ok, out, error }. */
export async function ensureSearchIndex({ name, run, say, wait = () => sleep(WAIT_MS), onCloudflare = false }) {
  const ask = (...args) => {
    const { ok, out, error } = run(["vectorize", ...args]);
    if (!ok) throw new Error(error);
    return out;
  };
  const read = (...args) => {
    const out = ask(...args, "--json");
    try { return JSON.parse(out); } catch { throw new Error("Cloudflare's answer could not be read"); }
  };
  const ready = () => read("list-metadata-index", name).some((m) => m.propertyName === PROPERTY);

  try {
    const found = read("list").find((index) => index.name === name);
    if (!found) {
      ask("create", name, `--dimensions=${DIMENSIONS}`, `--metric=${METRIC}`, "--json");
      say(`Search index "${name}": made.`);
    } else if (found.config?.dimensions !== DIMENSIONS || found.config?.metric !== METRIC) {
      say(`Search index "${name}" has ${found.config?.dimensions} dimensions and the metric ${found.config?.metric}. Brain Locker comes set up for ${DIMENSIONS} and ${METRIC}. Unless you chose another search model yourself, search by meaning will not work: see "Rebuild the search index" in docs/help/updating.md. Nothing was changed.`);
    }
    if (ready()) return say(`Search index "${name}": ready.`);
    if (found && read("info", name).vectorCount !== 0) {
      return say(`Search index "${name}" has notes in it but no locker index. Everything works, but search gets worse when several people save a lot. Adding it now would hide the older notes from search, so nothing was changed. See "The locker index" in docs/reference.md.`);
    }
    ask("create-metadata-index", name, `--propertyName=${PROPERTY}`, "--type=string");
    say(`Search index "${name}": locker index asked for. Waiting until Cloudflare has made it, which can take a few minutes.`);
    for (let i = 0; i < ATTEMPTS; i++) {
      if (ready()) return say(`Search index "${name}": ready.`);
      await wait();
    }
    say(`Cloudflare is still making the locker index. Save no notes until "npx wrangler vectorize list-metadata-index ${name}" lists ${PROPERTY}.`);
  } catch (e) {
    say(`The search index "${name}" could not be checked or finished: ${e.message}
The deploy goes on. One person can use Brain Locker like this. Before several people do, see "The locker index" in docs/reference.md.${onCloudflare ? `
If permission is missing: in Cloudflare, open My Profile > API Tokens, edit the token this build uses, add Account > Vectorize > Edit, and run the build again before you save notes.` : ""}`);
  }
}

/** The line that says what went wrong, without colours and without account IDs. */
export function errorLine(text) {
  const lines = text.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const at = lines.findIndex((l) => l.includes("[ERROR]"));
  // The reason ("Authentication error [code: 10000]") is on the line after it.
  return (at < 0 ? lines.slice(-1) : lines.slice(at, at + 2)).join(" ").replace(/[0-9a-f]{32}/gi, "...") || "wrangler gave no reason";
}

// The real path, or a folder reached through a link would skip all of this without a word.
if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const ROOT = resolve(import.meta.dirname, "..");
  try {
    const { unstable_readConfig } = await import("wrangler");
    // The name in the file, because people choose their own on Cloudflare's page and it is written there.
    const name = unstable_readConfig({ config: resolve(ROOT, "wrangler.jsonc") }, { hideWarnings: true }).vectorize[0].index_name;
    const wrangler = resolve(ROOT, "node_modules/wrangler/bin/wrangler.js");
    const run = (args) => {
      const r = spawnSync(process.execPath, [wrangler, ...args], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { ok: r.status === 0, out: r.stdout ?? "", error: errorLine(`${r.stderr ?? ""}\n${r.stdout ?? ""}`) };
    };
    await ensureSearchIndex({ name, run, say: (line) => console.log(line), onCloudflare: process.env.WORKERS_CI === "1" });
  } catch (e) {
    console.log(`The search index could not be checked: ${errorLine(String(e?.message ?? e))}\nThe deploy goes on. See "The locker index" in docs/reference.md.`);
  }
}
