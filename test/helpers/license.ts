import vectors from "../fixtures/license-vectors.json";

/** A license signed with the key of the tests. */
export async function signLicense(license: object, key = "test"): Promise<string> {
  const signer = await crypto.subtle.importKey("pkcs8", Buffer.from(vectors.testPrivateKeyPkcs8, "base64url"), "Ed25519", false, ["sign"]);
  const head = `BL1.${key}.${Buffer.from(JSON.stringify(license)).toString("base64url")}`;
  return `${head}.${Buffer.from(await crypto.subtle.sign("Ed25519", signer, new TextEncoder().encode(head))).toString("base64url")}`;
}
