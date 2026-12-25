/**
 * The public halves of the keys that sign licenses for a company, by the name in the license text: 32 bytes, base64url.
 * `a` signs. `b` is the spare: its private half is kept offline, so that a stolen `a` can be replaced without an update of the app.
 *
 * An empty one accepts nothing, and scripts/ci/license-keys.mjs stops a release.
 * Only live keys belong here. The test key is in test/fixtures/license-vectors.json, and a license signed with it must be refused.
 */
export const LIVE_LICENSE_KEYS: Readonly<Record<string, string>> = {
  a: "mg_i1prR8nNp1Mcu1LQKEQIS21yKV_INOQhRrAY-eog",
  b: "AtoWnkUEWKgcUGK7kqJxVIGZux5sc0KO2wzrSWM0apg",
};
