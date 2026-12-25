/**
 * The session hooks redact before they upload; the Worker refuses what is left. If the two ever drift, one key
 * in a session costs the whole session (a 422 on the capture), so this pins them together: every kind the
 * detector knows, in every shape the redaction has to cover, comes out of both hook copies as text the detector
 * accepts. Both copies are checked (core.js, and the one Claude Code ships in session-end.js).
 */
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { detectSecret, SECRET_LABELS, type SecretKind } from "../../src/secrets/detect";
import { expectLinear } from "../helpers/quick";

const require = createRequire(import.meta.url);
const copies: Record<string, (text: string, token?: string) => string> = {
  "agent-hooks-core/core.js": require("../../integrations/agent-hooks-core/core.js").redactSecrets,
  "claude-code-hooks/session-end.js": require("../../integrations/claude-code-hooks/session-end.js").redactSecrets,
};

const j = (...parts: string[]) => parts.join("");
const body = (n: number) => "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0Fs".repeat(Math.ceil(n / 32)).slice(0, n);
const pem = (type: string) => j("-----BEGIN ", type, "PRIVATE KEY-----\n", body(64), "\n", body(64), "\n");

const samples: Record<SecretKind, string[]> = {
  private_key: [
    `${pem("RSA ")}-----END RSA PRIVATE KEY-----`,
    pem("OPENSSH "), // no END line: cut off
    j("-----BEGIN PGP ", "PRIVATE KEY BLOCK-----\nVersion: 1\n\n", body(80)),
    `here it is: ${pem("")}and then some more text that follows`,
  ],
  aws_access_key: [j("AK", "IA", "7Q2XK9PL4MZB3WNT"), j("AS", "IA", "7Q2XK9PL4MZB3WNT")],
  github_token: [j("gh", "p_", body(36)), j("gh", "o_", body(36)), j("github", "_pat_", body(70).replace(/L/g, "_"))],
  gitlab_token: [j("gl", "pat-", body(24).replace(/Z/g, "-"))],
  slack_token: [j("xo", "xb-1234-5678-", body(24)), j("xo", "xp-", body(24))],
  anthropic_key: [j("sk-", "ant-api03-", body(40).replace(/Z/g, "-"))],
  openai_key: [j("sk-", "proj-", body(40)), j("sk-", "svcacct-", body(40)), j("sk-", "admin-", body(40)), j("sk-", body(48))],
  google_api_key: [j("AI", "za", body(35))],
  stripe_key: [j("sk", "_live_", body(24)), j("rk", "_live_", body(24))],
  url_password: [
    j("postgres://app:", "Zq8Lm5Xp7V", "@db.internal:5432/main"),
    "postgres://app:ab@db.internal/main", // shorter than three characters is still a password
    "redis://:Zq8Lm5Xp7V@cache.internal:6379", // no user
    j("postgres://app:pa", "$", "sW0rd@db.internal/main"),
    j("mysql://app:Zq8", "'", "Lm5Xp7@db.internal/main"),
  ],
};

describe("every kind the detector knows is a kind the hooks redact", () => {
  it("covers every kind", () => {
    expect(Object.keys(samples).sort()).toEqual(Object.keys(SECRET_LABELS).sort());
  });

  for (const [kind, list] of Object.entries(samples)) {
    list.forEach((sample, i) => {
      for (const [name, redact] of Object.entries(copies)) {
        // The same sample, bare and after an escaped line break or a URL escape, as JSON and query strings glue it.
        for (const [shape, text] of [["bare", `note: ${sample} end`], ["after \\n", `line one\\n${sample}`], ["after %0A", `q=a%0A${sample}`]] as const) {
          it(`${kind} #${i} (${shape}) through ${name}`, () => {
            expect(detectSecret(text), "the sample is a credential to the detector").toBe(kind);
            expect(detectSecret(redact(text))).toBeNull();
          });
        }
      }
    });
  }
});

describe("prose around a private key header", () => {
  for (const [name, redact] of Object.entries(copies)) {
    it(`${name}: a header that is only mentioned, or a cut-off key, does not take the rest of the text with it`, () => {
      const mention = "The file starts with -----BEGIN PRIVATE KEY----- and you should keep it safe. More prose follows, and a token stays: next.";
      expect(redact(mention)).toBe(mention);
      const cut = `intro\n${pem("RSA ")}Thanks, that is the key above.\nNext line`;
      expect(redact(cut)).toBe("intro\n[redacted]\nThanks, that is the key above.\nNext line");
      expect(redact(`${pem("")}-----END PRIVATE KEY-----\nafter`)).toBe("[redacted]\nafter");
    });
  }
});

describe("a private key comes out whole, however it was pasted", () => {
  const line = (seed: number) => Array.from({ length: 64 }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(seed * 31 + i * i * 7 + i * 13) % 64]).join("");
  const lines = [line(1), line(2), line(3), "Zq8Lm5Xp7Vb3T9w="];
  const head = j("-----BEGIN ", "PRIVATE KEY-----");
  const foot = j("-----END ", "PRIVATE KEY-----");
  const shapes: Record<string, (rows: string[]) => string> = {
    "plain lines": (r) => r.join("\n"),
    "Windows line ends": (r) => r.join("\r\n"),
    "escaped \\n": (r) => `"${r.join("\\n")}"`,
    "escaped \\r\\n": (r) => `"${r.join("\\r\\n")}"`,
    "twice escaped": (r) => `"${r.join("\\\\n")}"`,
    "indented": (r) => r.map((x) => `    ${x}`).join("\n"),
    "quoted with >": (r) => r.map((x) => `> ${x}`).join("\n"),
    "trailing spaces": (r) => r.map((x) => `${x}  `).join("\n"),
    "joined strings": (r) => r.map((x) => `"${x}\\n" +`).join("\n"),
    "one line": (r) => r.join(""),
    "spaces for line ends": (r) => r.join(" "),
  };
  for (const [name, redact] of Object.entries(copies)) {
    for (const [shape, lay] of Object.entries(shapes)) {
      for (const ended of [true, false]) {
        it(`${name}: ${shape}, ${ended ? "with" : "without"} an END line`, () => {
          const out = redact(`before\n${lay([head, ...lines, ...(ended ? [foot] : [])])}\nWe decided to bill monthly from now on.`);
          for (const l of lines) for (let i = 0; i + 12 <= l.length; i += 4) expect(out).not.toContain(l.slice(i, i + 12));
          expect(out).toContain("before");
          expect(out).toContain("We decided to bill monthly from now on.");
        });
      }
    }

    it(`${name}: a header that is only mentioned keeps the prose before a later key`, () => {
      const out = redact(`We search for ${head} in files. Decision: bill monthly.\n${head}\n${lines.join("\n")}\n${foot}\nafter`);
      expect(out).toBe(`We search for ${head} in files. Decision: bill monthly.\n[redacted]\nafter`);
    });

    it(`${name}: a labelled sentence right after a cut-off key is kept`, () => {
      expect(redact(`${head}\n${lines.slice(0, 2).join("\n")}\nDecision: bill monthly.`)).toBe("[redacted]\nDecision: bill monthly.");
    });

    it(`${name}: what the detector calls a key is gone even when words sit between it and the header`, () => {
      const text = `${head} then the body is ${line(4)} ok`;
      expect(detectSecret(text)).toBe("private_key");
      expect(redact(text)).not.toContain(line(4).slice(0, 12));
      expect(detectSecret(redact(text))).toBeNull();
    });

    it(`${name}: thousands of bare headers stay quick`, () => {
      const many = `${head} `.repeat(16_000);
      expect(redact(many)).toBe(many);
      expectLinear(redact, `${head} `.repeat(4_000), many, name, 400);
    });
  }
});
