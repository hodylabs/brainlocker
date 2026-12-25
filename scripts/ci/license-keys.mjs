#!/usr/bin/env node
// Stops a pull request to main (ci.yml) and a release (release-files.yml) while src/license/keys.ts has no real keys, or has a test key: a company could not enter its license then, or anybody
// could make one. An update takes main as it is.
//
//   node scripts/ci/license-keys.mjs
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** SHA-256 of test keys that are used outside this repository: the one of the test copy of the license page. The key itself is never written down here. */
const TEST_KEY_HASHES = ["4a8be2b2cc51c0fb2f4080bc8972ae5cf9d6034f3ed2dc7efae019548214728a"];

/** What is wrong with these keys. `testKeys`: the public ones of the test fixtures. */
export function problems(source, testKeys, hashes = TEST_KEY_HASHES) {
  const found = [];
  const keys = [...source.matchAll(/^\s*(\w+): "([^"]*)",?$/gm)].map(([, name, key]) => ({ name, key }));
  if (keys.map((k) => k.name).join() !== "a,b") found.push("there must be two keys, a and b");
  for (const { name, key } of keys) {
    if (!key) found.push(`${name} is empty`);
    // 32 bytes in base64url. Never print the value.
    else if (!/^[\w-]{42}[AEIMQUYcgkosw048]$/.test(key)) found.push(`${name} is no public Ed25519 key`);
    if (testKeys.includes(key) || hashes.includes(createHash("sha256").update(key).digest("hex"))) found.push(`${name} is a test key`);
  }
  if (keys.length === 2 && keys[0].key && keys[0].key === keys[1].key) found.push("a and b are the same");
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../../", import.meta.url);
  const read = (path) => readFileSync(new URL(path, root), "utf8");
  const found = problems(read("src/license/keys.ts"), Object.values(JSON.parse(read("test/fixtures/license-vectors.json")).keys));
  for (const problem of found) console.error(`::error file=src/license/keys.ts::The license keys: ${problem}`);
  process.exit(found.length ? 1 : 0);
}
