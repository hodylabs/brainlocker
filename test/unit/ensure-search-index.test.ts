import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DIMENSIONS, ensureSearchIndex, errorLine, METRIC, PROPERTY } from "../../scripts/ensure-search-index.mjs";
import { DEFAULTS } from "../../src/config";

interface Index { dimensions?: number; metric?: string; vectors?: number; metadata?: string[]; late?: number }

/** A wrangler that keeps its indexes here. `deny` names the commands Cloudflare refuses. */
function fake(indexes: Record<string, Index>, deny: string[] = []) {
  const changes: string[] = [];
  const said: string[] = [];
  let waits = 0;
  const run = ([, command, name, ...rest]: string[]) => {
    const ok = (body: unknown) => ({ ok: true, out: JSON.stringify(body), error: "" });
    if (deny.includes(command!)) return { ok: false, out: "", error: "Authentication error [code: 10000]" };
    const index = indexes[name!];
    switch (command) {
      case "list": return ok(Object.entries(indexes).map(([n, i]) => ({ name: n, config: { dimensions: i.dimensions ?? 512, metric: i.metric ?? "cosine" } })));
      case "info": return ok({ vectorCount: index!.vectors ?? 0 });
      case "list-metadata-index": return ok((waits >= (index!.late ?? 0) ? index!.metadata ?? [] : []).map((propertyName) => ({ propertyName, indexType: "String" })));
      case "create": indexes[name!] = {}; break;
      case "create-metadata-index": index!.metadata = [rest[0]!.split("=")[1]!]; break;
      default: throw new Error(`unexpected: ${command}`);
    }
    changes.push([command, name, ...rest].join(" "));
    return { ok: true, out: "{}", error: "" };
  };
  const go = (name = "mine", onCloudflare = false) =>
    ensureSearchIndex({ name, run, say: (line: string) => { said.push(line); }, wait: async () => { waits++; }, onCloudflare });
  return { go, changes, said, waits: () => waits };
}
const ADD = "create-metadata-index mine --propertyName=workspace_id --type=string";

describe("the search index before a deploy", () => {
  it("makes both on a new account, under the name in the config", async () => {
    const f = fake({ "brainlocker-vectors": { vectors: 9 } });
    await f.go();
    expect(f.changes).toEqual(["create mine --dimensions=512 --metric=cosine --json", ADD]);
    expect(f.said.at(-1)).toContain("ready");
  });

  it("adds what Cloudflare's button leaves out, and waits until it is there", async () => {
    const f = fake({ mine: { late: 3 } });
    await f.go();
    expect(f.changes).toEqual([ADD]);
    expect(f.waits()).toBe(3);
    expect(f.said.at(-1)).toContain("ready");
  });

  it("says so when Cloudflare never finishes, and ends", async () => {
    const f = fake({ mine: { late: Infinity } });
    await f.go();
    expect(f.said.at(-1)).toContain("still making");
  });

  it("changes nothing when all is there", async () => {
    const f = fake({ mine: { vectors: 5, metadata: ["workspace_id"] } });
    await f.go();
    expect([f.changes, f.said]).toEqual([[], ['Search index "mine": ready.']]);
  });

  it("never adds it to an index with notes, which would hide them", async () => {
    const f = fake({ mine: { vectors: 5 } });
    await f.go();
    expect(f.changes).toEqual([]);
    expect(f.said.at(-1)).toContain("nothing was changed");
  });

  it("never replaces an index of another size", async () => {
    const f = fake({ mine: { dimensions: 384, vectors: 5, metadata: ["workspace_id"] } });
    await f.go();
    expect(f.changes).toEqual([]);
    expect(f.said[0]).toContain("384 dimensions");
  });

  it.each(["list", "create", "info", "list-metadata-index", "create-metadata-index"])("goes on without permission for %s, and says what is missing", async (command) => {
    const f = fake(command === "create" ? {} : { mine: {} }, [command]);
    await expect(f.go("mine", true)).resolves.toBeUndefined();
    expect(f.changes).toEqual([]);
    expect(f.said.at(-1)).toMatch(/Authentication error[^]*deploy goes on[^]*Vectorize > Edit/);
  });

  it("shows wrangler's reason without the account ID", () => {
    expect(errorLine(`\x1b[31mX \x1b[41m[ERROR]\x1b[0m A request to the Cloudflare API (/accounts/${"ab12".repeat(8)}/vectorize/v2/indexes) failed.\n\n  Authentication error [code: 10000]\n\n  more\n`))
      .toBe("X [ERROR] A request to the Cloudflare API (/accounts/.../vectorize/v2/indexes) failed. Authentication error [code: 10000]");
  });

  it.each([
    ["finds the renamed index in the config", `export const unstable_readConfig = () => ({ vectorize: [{ index_name: "renamed" }] });`, 'Search index "renamed": ready.'],
    ["lets the deploy go on when wrangler's config reader is gone", "export const other = 1;", "could not be checked"],
  ])("run as a command through a linked folder, it %s", (_, reader, said) => {
    const dir = mkdtempSync(join(tmpdir(), "bl-index-"));
    try {
      const wrangler = join(dir, "real/node_modules/wrangler");
      mkdirSync(join(wrangler, "bin"), { recursive: true });
      mkdirSync(join(dir, "real/scripts"));
      cpSync("scripts/ensure-search-index.mjs", join(dir, "real/scripts/ensure-search-index.mjs"));
      writeFileSync(join(wrangler, "package.json"), `{"name":"wrangler","exports":"./index.mjs"}`);
      writeFileSync(join(wrangler, "index.mjs"), reader);
      writeFileSync(join(wrangler, "bin/wrangler.js"), `console.log(JSON.stringify(process.argv[3] === "list"
        ? [{ name: "renamed", config: { dimensions: 512, metric: "cosine" } }] : [{ propertyName: "workspace_id" }]))`);
      symlinkSync(join(dir, "real"), join(dir, "link"));
      const r = spawnSync(process.execPath, [join(dir, "link/scripts/ensure-search-index.mjs")], { encoding: "utf8" });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(r.stdout).toContain(said);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("matches the Worker, and runs in the deploy command Cloudflare's button takes over", () => {
    expect([DIMENSIONS, METRIC, PROPERTY]).toEqual([DEFAULTS.EMBEDDING_DIM, "cosine", "workspace_id"]);
    expect(JSON.parse(readFileSync("package.json", "utf8")).scripts.deploy).toBe("node scripts/ensure-search-index.mjs && wrangler deploy");
  });
});

it("Cloudflare's page asks for the setup code and nothing else", () => {
  const asked = readFileSync(".dev.vars.example", "utf8").split("\n").filter((l) => l && !l.startsWith("#"));
  expect(asked).toEqual(["SETUP_CODE="]);
  expect(Object.keys(JSON.parse(readFileSync("package.json", "utf8")).cloudflare.bindings)).toEqual(["SETUP_CODE"]);
});
