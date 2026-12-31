import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { render } from "../../scripts/build-licenses.mjs";
import { bundled, partsList } from "../../scripts/build-sbom.mjs";
import { BRAINLOCKER_VERSION, SB_VERSION } from "../../src/env";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const lock = JSON.parse(read("package-lock.json")).packages as Record<string, { version: string; integrity?: string }>;
// npm is a .cmd file on Windows, which does not start without a shell.
const npm = JSON.parse(execFileSync("npm", ["sbom", "--package-lock-only", "--sbom-format=cyclonedx"], { cwd: root, encoding: "utf8", maxBuffer: 2 ** 26, shell: process.platform === "win32", env: { ...process.env, NODE_DISABLE_COMPILE_CACHE: "1" } }));
const list = partsList(npm, read, "2026-12-24T12:00:00Z");
type Part = (typeof list.components)[number];
const id = (c: Part) => `${c.name} ${c.version}`;
const packages = list.components.filter((c: Part) => c.hashes);

// licenses-bundle.test.ts holds that list against what wrangler really bundles.
it("names every npm package in the Worker and no other, each with the hash the lock file has", () => {
  expect(packages.map(id).sort()).toEqual(bundled(read("public/licenses.txt")).sort());
  expect(packages.length).toBeGreaterThan(40);
  for (const c of packages) {
    const locked = Object.entries(lock).filter(([path, p]) => path.endsWith(`node_modules/${c.name}`) && p.version === c.version);
    const sha512 = c.hashes.find((h: { alg: string }) => h.alg === "SHA-512")!.content;
    expect(locked.map(([, p]) => p.integrity), id(c)).toContain(`sha512-${Buffer.from(sha512, "hex").toString("base64")}`);
    expect(c.purl).toBe(`pkg:npm/${c.name.replace("@", "%40")}@${c.version}`);
  }
  // A tool that only builds or tests runs in no install.
  expect(npm.components.map((c: Part) => c.name)).toContain("vitest");
  expect(packages.map((c: Part) => c.name)).not.toContain("vitest");
});

it("names the parts that come from no npm package", () => {
  expect(list.components.filter((c: Part) => !c.hashes).map(id)).toEqual([`second-brain-cloudflare ${SB_VERSION}`, "@tabler/icons-webfont 2.44.0", "DM Sans undefined", "Host Grotesk undefined", "Geist Mono undefined"]);
});

it("is about this version, and the same each time", () => {
  expect(list.metadata.component).toMatchObject({ type: "application", name: "brainlocker", version: BRAINLOCKER_VERSION });
  const later = structuredClone(npm);
  Object.assign(later, { serialNumber: "urn:uuid:another" });
  later.metadata.timestamp = "2030-01-01T00:00:00Z";
  later.metadata.component.name = "another-folder";
  expect(partsList(later, read, "2026-12-24T12:00:00Z")).toEqual(list);
});

it("points at nothing that is not in it", () => {
  const refs = [list.metadata.component, ...list.components].map((c: Part) => c["bom-ref"]);
  expect(new Set(refs).size).toBe(refs.length);
  for (const d of list.dependencies) for (const ref of [d.ref, ...d.dependsOn]) expect(refs).toContain(ref);
});

it("stops when a package in the Worker is not in the lock file", () => {
  const more = (path: string) => (path === "public/licenses.txt" ? `${read(path)}\nleft-out 1.0.0 (MIT)\n` : read(path));
  expect(() => partsList(npm, more, "")).toThrow("left-out 1.0.0");
});

it("reads the names as the licenses are written, and nothing out of a license text", () => {
  const pkg = (name: string, parts: string[] = []) => ({ name, version: "1.0.0", license: "MIT", extra: [], parts, text: `Copyright 2020 Ann\n\nas in ${name} 1.0.0 (MIT) and so on` });
  const text = `other 9.9.9 (MIT)\n${"=".repeat(78)}\nnpm packages in the Worker\n${"=".repeat(78)}\n\n${render([pkg("a", ["Copyright 2021 Bob\n\nPermission"]), pkg("@b/c")])}`;
  expect(bundled(text)).toEqual(["a 1.0.0", "@b/c 1.0.0"]);
});
