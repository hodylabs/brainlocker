#!/usr/bin/env node
// Prints the parts list (SBOM, CycloneDX) of what an install runs. The release workflow attaches it to each release:
//   node scripts/build-sbom.mjs > brainlocker-0.6.0.cdx.json
//
// npm writes the list from the lock file alone, so nothing is installed and no package runs. It then holds the tools for
// building and testing too. Only what is in the Worker stays, by the names in public/licenses.txt, and a test holds
// those against what wrangler really bundles. The same commit and npm give the same file, so anybody can compare it.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

/** "name version" of every npm package in the Worker, as scripts/build-licenses.mjs wrote them down. */
export const bundled = (licenses) =>
  [...licenses.split("\nnpm packages in the Worker\n")[1].matchAll(/^((?:@[^\s/]+\/)?[^\s/]+ \d\S*) \([^)]+\)$/gm)].map(([, id]) => id);

const found = (text, pattern) => {
  const match = pattern.exec(text);
  if (!match) throw new Error(`parts list: nothing matches ${pattern}`);
  return match[1];
};

/** What is in an install and in no lock file. The fonts carry no version we could name. */
const others = (read) => {
  const upstream = found(read("src/env.ts"), /SB_VERSION = "([\d.]+)"/);
  const icons = found(read("public/css/tabler-icons.min.css"), /Tabler Icons ([\d.]+)/);
  const part = (name, version, license, purl, url) => ({
    "bom-ref": purl ?? name, type: purl ? "library" : "file", name, ...(version && { version }), licenses: [{ license: { id: license } }], ...(purl && { purl }), externalReferences: [{ type: "website", url }],
  });
  return [
    part("second-brain-cloudflare", upstream, "MIT", `pkg:github/rahilp/second-brain-cloudflare@installer-v${upstream}`, "https://github.com/rahilp/second-brain-cloudflare"),
    part("@tabler/icons-webfont", icons, "MIT", `pkg:npm/%40tabler/icons-webfont@${icons}`, "https://github.com/tabler/tabler-icons"),
    part("DM Sans", undefined, "OFL-1.1", undefined, "https://github.com/googlefonts/dm-fonts"),
    part("Host Grotesk", undefined, "OFL-1.1", undefined, "https://github.com/Element-Type/HostGrotesk"),
    part("Geist Mono", undefined, "OFL-1.1", undefined, "https://github.com/vercel/geist-font"),
  ];
};

/** `npm` is what `npm sbom` printed, `read` gives the text of a file here, `timestamp` is the time of the commit. */
export function partsList(npm, read, timestamp) {
  const wanted = new Set(bundled(read("public/licenses.txt")));
  const packages = npm.components.filter((c) => wanted.delete(`${c.name} ${c.version}`));
  if (wanted.size) throw new Error(`parts list: in the Worker and not in the lock file: ${[...wanted].join(", ")}`);
  const { serialNumber: _, ...rest } = npm; // a random number
  const { version, "bom-ref": ref, licenses } = npm.metadata.component;
  const kept = new Set([ref, ...packages.map((c) => c["bom-ref"])]);
  return {
    ...rest,
    metadata: {
      ...npm.metadata,
      timestamp,
      component: { "bom-ref": ref, type: "application", name: "brainlocker", version, purl: `pkg:github/hodylabs/brainlocker@v${version}`, licenses },
    },
    components: [...packages, ...others(read)],
    dependencies: npm.dependencies.filter((d) => kept.has(d.ref)).map((d) => ({ ...d, dependsOn: d.dependsOn.filter((r) => kept.has(r)) })),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const run = (command, ...args) => execFileSync(command, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 2 ** 26 });
  const npm = JSON.parse(run("npm", "sbom", "--package-lock-only", "--sbom-format=cyclonedx"));
  const time = new Date(run("git", "log", "-1", "--format=%cI").trim()).toISOString();
  console.log(JSON.stringify(partsList(npm, (path) => readFileSync(join(ROOT, path), "utf8"), time), null, 2));
}
