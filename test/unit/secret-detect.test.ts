/**
 * The credential detector. Every sample key is built by joining strings, so no secret scanner flags
 * this file and no real-looking key sits in the repo as one literal.
 */
import { describe, it, expect } from "vitest";
import { detectSecret, secretMessage, SecretRefusedError, SECRET_LABELS, type SecretKind } from "../../src/secrets/detect";

const j = (...parts: string[]) => parts.join("");
/** n characters of a fixed mixed-case alphanumeric run. Not filler: no repeats, no keyboard runs. */
const body = (n: number) => "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0Fs".repeat(Math.ceil(n / 32)).slice(0, n);
const bodyDash = (n: number) => body(n).replace(/Z/g, "-").replace(/L/g, "_");
const bodyUs = (n: number) => body(n).replace(/L/g, "_");

describe("detectSecret: one match and one near miss per kind", () => {
  const rows: { kind: SecretKind; hit: string; miss: string }[] = [
    { kind: "private_key", hit: j("-----BEGIN ", "RSA ", "PRIVATE KEY-----\n", body(40)), miss: "-----BEGIN CERTIFICATE-----\nMIIB" },
    { kind: "private_key", hit: j("-----BEGIN ", "PRIVATE KEY-----\n", body(64)), miss: "-----BEGIN PUBLIC KEY-----" },
    // A header alone is a note about keys; it counts only with a base64 body of 40+ characters right after it.
    { kind: "private_key", hit: j("-----BEGIN ", "PGP ", "PRIVATE KEY BLOCK-----\nVersion: 1\n\n", body(64)), miss: j("-----BEGIN ", "RSA ", "PRIVATE KEY-----") },
    { kind: "private_key", hit: j("-----BEGIN ", "PRIVATE KEY-----\n", body(64)), miss: j("-----BEGIN ", "PRIVATE KEY-----\n", "your key goes here, then the end line") },
    { kind: "private_key", hit: j("-----BEGIN ", "PRIVATE KEY-----\n", body(64)), miss: j("-----BEGIN ", "PRIVATE KEY-----\n", "A".repeat(64)) },
    { kind: "private_key", hit: j("-----BEGIN ", "PRIVATE KEY-----\n", body(64)), miss: j("-----BEGIN ", "PRIVATE KEY-----\n", "yourprivatekeygoeshereyourprivatekeygoeshere") },
    { kind: "aws_access_key", hit: j("key AK", "IA", "7Q2XK9PL4MZB3WNT here"), miss: j("key AK", "IA", "7Q2XK9PL4MZB3WN here") },
    { kind: "aws_access_key", hit: j("AS", "IA", "7Q2XK9PL4MZB3WNT"), miss: j("AK", "IA", "7q2xk9pl4mzb3wnt") },
    { kind: "github_token", hit: j("token gh", "p_", body(36)), miss: j("token gh", "p_", body(35)) },
    { kind: "github_token", hit: j("gh", "s_", body(40)), miss: j("gh", "x_", body(40)) },
    { kind: "github_token", hit: j("github", "_pat_", bodyUs(70)), miss: j("github", "_pat_", bodyUs(59)) },
    { kind: "gitlab_token", hit: j("gl", "pat-", bodyDash(24)), miss: j("gl", "pat-", bodyDash(19)) },
    { kind: "slack_token", hit: j("xo", "xb-", "1234-5678-", body(20)), miss: j("xo", "xb-", body(19)) },
    { kind: "slack_token", hit: j("xo", "xp-", body(24)), miss: j("xo", "xz-", body(24)) },
    { kind: "anthropic_key", hit: j("sk-", "ant-", bodyDash(30)), miss: j("sk-", "ant-", bodyDash(19)) },
    { kind: "openai_key", hit: j("sk-", "proj-", bodyDash(30)), miss: j("sk-", "proj-", bodyDash(19)) },
    { kind: "openai_key", hit: j("sk-", body(48)), miss: j("sk-", body(47)) },
    { kind: "openai_key", hit: j("sk-", "svcacct-", bodyDash(30)), miss: j("sk-", "svcacct-", bodyDash(19)) },
    { kind: "openai_key", hit: j("sk-", "admin-", bodyDash(30)), miss: j("sk-", "admin-", bodyDash(19)) },
    { kind: "google_api_key", hit: j("AI", "za", body(35)), miss: j("AI", "za", body(34)) },
    { kind: "stripe_key", hit: j("sk", "_live_", body(24)), miss: j("sk", "_live_", body(19)) },
    { kind: "stripe_key", hit: j("rk", "_live_", body(24)), miss: j("sk", "_test_", body(24)) },
    { kind: "url_password", hit: j("postgres://app:", "Zq8Lm5Xp7V", "@db.internal:5432/main"), miss: "postgres://app@db.internal:5432/main" },
    { kind: "url_password", hit: j("redis://:", "Zq8Lm5Xp7V", "@cache.internal:6379"), miss: "redis://cache.internal:6379" },
    { kind: "url_password", hit: j("postgres://app:pa", "$", "sW0rd@db.internal/main"), miss: "postgres://app:$DB_PASS@db.internal/main" },
    { kind: "url_password", hit: j("mysql://app:Zq8", "'", "Lm5Xp7@db.internal/main"), miss: "mysql://app:<password>@db.internal/main" },
    { kind: "url_password", hit: j("mysql://app:Zq8!Lm5Xp7@db.internal/main"), miss: "mysql://app:<your-password>@db.internal/main" },
    // Placeholder words with extras: a few digits are still a placeholder, a symbol or a year is a password.
    { kind: "url_password", hit: "https://app:MySecret!2024@db.internal/main", miss: "https://app:password123@db.internal/main" },
    { kind: "url_password", hit: "https://app:Password#77@db.internal/main", miss: "https://app:your_password@db.internal/main" },
    // A port-looking password is a placeholder on http(s) and ws(s) only.
    { kind: "url_password", hit: "postgres://app:5432!Zq8@db.internal/main", miss: "http://localhost:3000?email=me@example.com" },
  ];
  for (const row of rows) {
    it(`${row.kind}: refuses a match`, () => expect(detectSecret(row.hit)).toBe(row.kind));
    it(`${row.kind}: passes a near miss`, () => expect(detectSecret(row.miss)).toBeNull());
  }

  it("finds a token right after an escaped line break, tab or %XX escape", () => {
    const key = j("gh", "p_", body(36));
    for (const glue of ["\\n", "\\r", "\\t", "%0A", "%20"]) expect(detectSecret(`line one${glue}${key} line two`), glue).toBe("github_token");
    expect(detectSecret(`snake${key}`)).toBeNull();
  });

  it("does not read the next field of JSON, HTML or CSV as a URL login", () => {
    for (const text of ['{"url":"https://example.com","email":"me@example.com"}', '["http://localhost:3000","me@example.com"]', "['http://localhost:3000','me@example.com']",
      '<a href="http://localhost:3000">me@example.com</a>', '"http://host:8080","jane@example.com"', '"http://"+u+":"+p+"@"+h']) {
      expect(detectSecret(text), text).toBeNull();
    }
    // Given up on purpose: a password with a raw double quote, angle bracket or backtick in it.
    expect(detectSecret(j("mysql://app:Zq8", '"', "Lm5Xp7@db.internal/main"))).toBeNull();
  });

  it("a password after $ is a template only as $UPPER, ${..}, $1 or $env:NAME", () => {
    for (const pw of ["$DB_PASS", "${db}", "$1", "$env:DB_PASS"]) expect(detectSecret(`postgres://app:${pw}@db/main`), pw).toBeNull();
    expect(detectSecret("postgres://app:$Zq8Lm5Xp7@db/main")).toBe("url_password");
  });

  it("finds a token in the middle of prose", () => {
    expect(detectSecret(j("Deploy notes.\nexport GH_TOKEN=gh", "p_", body(36), "\nthen run it."))).toBe("github_token");
  });
});

describe("detectSecret: ordinary text passes", () => {
  const passes = [
    "postgres://user:<password>@host/db",
    "postgres://user:${DB_PASSWORD}@host/db",
    "postgres://user:{{db_pass}}@host/db",
    "postgres://user:***@host/db",
    "https://user:password@example.com/x",
    "mysql://root:changeme@localhost/app",
    "postgres://postgres:postgres@localhost:5432/dev",
    "use sk-... as the key and ghp_... for GitHub",
    j("sk-", "x".repeat(48)),
    j("gh", "p_", "x".repeat(36)),
    j("gh", "p_", "1234567890abcdefghijklmnopqrstuvwxyz"),
    j("AK", "IA", "IOSFODNN7EXAMPLE"),
    "commit 3f2a9c81b7d4e0a5c6f1b2d3e4a5b6c7d8e9f0a1 fixed it",
    "request 9b2f4c1e-7a3d-4e58-b6a1-0d2c8f4e9a17 failed",
    "pip install sk-learn is wrong, use scikit-learn",
    "https://host:8080/path@2x.png",
    j("data:image/png;base64,", body(600).replace(/[LZ]/g, "A"), "=="),
    "-----BEGIN is where the header starts; PRIVATE KEY blocks end with -----END",
    "***", "xxxx", "<...>", "${TOKEN}", "{{ secrets.TOKEN }}", "password", "changeme",
    "",
  ];
  for (const text of passes) it(`passes: ${text.slice(0, 50)}`, () => expect(detectSecret(text)).toBeNull());
});

describe("detectSecret: ignoreBefore", () => {
  const key = j("gh", "p_", body(36));
  it("ignores a match that ends inside the old text", () => {
    expect(detectSecret(`old ${key} then new`, `old ${key}`.length)).toBeNull();
    expect(detectSecret(`old ${key} then new`)).toBe("github_token");
  });
  it("counts a match that reaches into the new text", () => {
    const half = key.slice(0, 20);
    expect(detectSecret(half + key.slice(20), half.length)).toBe("github_token");
  });
});

describe("detectSecret: tighter rules", () => {
  it("sk-admin- and sk-svcacct- need a digit in the body", () => {
    expect(detectSecret(j("sk-", "admin-", "Zqrstlmnopqxwvbtnwchdjgya"))).toBeNull();
    expect(detectSecret(j("sk-", "svcacct-", "Zqrstlmnopqxwvbtnwchdjgya"))).toBeNull();
    expect(detectSecret(j("sk-", "admin-", "Zqrstlmnopqxwvbtn9wchdjgya"))).toBe("openai_key");
  });

  it("a private key body is not hex, not slashes, and not past the next -----", () => {
    const head = j("-----BEGIN ", "PRIVATE KEY-----\n");
    expect(detectSecret(head + "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08")).toBeNull();
    expect(detectSecret(head + "/".repeat(64))).toBeNull();
    expect(detectSecret(head + "-----END PRIVATE KEY-----\n" + body(64))).toBeNull();
    expect(detectSecret(head + body(64))).toBe("private_key");
  });

  it("filler is judged on the first 20 characters of a token body", () => {
    expect(detectSecret(j("gh", "p_", "x".repeat(20), body(30)))).toBeNull();
    expect(detectSecret(j("gh", "p_", body(30), "x".repeat(20)))).toBe("github_token");
  });
});

describe("detectSecret: an append glued to a key at the end of the old text", () => {
  const key = j("gh", "p_", body(36));
  it("is not refused for a key that was already there", () => {
    const old = `token ${key}`;
    expect(detectSecret(old + "Rotated on Friday.", old.length)).toBeNull();
  });
  it("is still refused when the addition holds a key of its own", () => {
    const old = `token ${key}`;
    expect(detectSecret(`${old} and ${j("gh", "s_", body(36))}`, old.length)).toBe("github_token");
    expect(detectSecret(old + "\n" + j("AK", "IA", "7Q2XK9PL4MZB3WNT"), old.length)).toBe("aws_access_key");
  });
});

describe("messages", () => {
  it("names the kind and never a value", () => {
    for (const kind of Object.keys(SECRET_LABELS) as SecretKind[]) {
      expect(secretMessage(kind)).toBe(`Not saved: this looks like it contains ${SECRET_LABELS[kind]}. Remove it and save again.`);
    }
    const err = new SecretRefusedError("github_token");
    expect(err.kind).toBe("github_token");
    expect(err.message).toBe(secretMessage("github_token"));
    expect(err).toBeInstanceOf(Error);
  });
});
