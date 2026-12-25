/** AWS's own examples of Signature Version 4 (https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html), through the function a backup signs with, and through the fake bucket that checks it. */
import { describe, expect, it } from "vitest";
import { sha256, signed } from "../../src/backup/storage";
import { wrongSignature } from "../helpers/fake-bucket";

const keys = { keyId: "AKIAIOSFODNN7EXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" };
const at = new Date("2013-05-24T00:00:00.000Z");
const host = "examplebucket.s3.amazonaws.com";
const bytes = (text: string) => new TextEncoder().encode(text);

const examples: [string, { method: string; path: string; query?: Record<string, string>; headers?: Record<string, string>; body?: string }, string, string][] = [
  ["GET an object", { method: "GET", path: "/test.txt", headers: { Range: "bytes=0-9" } }, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41", `https://${host}/test.txt`],
  ["PUT an object", { method: "PUT", path: "/test$file.text", headers: { Date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" }, body: "Welcome to Amazon S3." }, "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd", `https://${host}/test%24file.text`],
  ["GET bucket lifecycle", { method: "GET", path: "/", query: { lifecycle: "" } }, "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543", `https://${host}/?lifecycle=`],
  ["GET bucket (list objects)", { method: "GET", path: "/", query: { prefix: "J", "max-keys": "2" } }, "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7", `https://${host}/?max-keys=2&prefix=J`],
];

describe("AWS's examples", () => {
  it.each(examples)("%s", async (_name, { body = "", ...request }, signature, url) => {
    const made = await signed({ ...request, host, bodyHash: await sha256(bytes(body)) }, "us-east-1", keys, at);
    expect(made.url).toBe(url);
    expect(made.headers.Authorization).toContain(`Signature=${signature}`);
    expect(made.headers.Authorization).toContain("Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request");
    const sent = { method: request.method, url: made.url, headers: made.headers, body: bytes(body) };
    expect(wrongSignature(sent, keys)).toBeNull();
    // And the fake bucket does refuse what is wrong.
    expect(wrongSignature(sent, { ...keys, secret: "other" })).toBe("SignatureDoesNotMatch");
    expect(wrongSignature({ ...sent, method: "DELETE" }, keys)).toBe("SignatureDoesNotMatch");
    expect(wrongSignature({ ...sent, url: `${made.url}x` }, keys)).toBe("SignatureDoesNotMatch");
    expect(wrongSignature({ ...sent, body: bytes("other") }, keys)).toBe("XAmzContentSHA256Mismatch");
  });
});
