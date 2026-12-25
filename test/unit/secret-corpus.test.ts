/**
 * False positives matter as much as misses: developers write about keys all day. Every note here is
 * ordinary developer text that must be saved. The detector knows formats only, so none of this may trip it.
 * Sample keys elsewhere are built by joining strings; nothing here is a real credential.
 */
import { describe, it, expect } from "vitest";
import { detectSecret } from "../../src/secrets/detect";

const j = (...parts: string[]) => parts.join("");
const hex = (n: number) => "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08".repeat(Math.ceil(n / 64)).slice(0, n);
const b64 = (n: number) => "dGhpcyBpcyBqdXN0IGEgbG9uZyBiYXNlNjQgYmxvYiBvZiBub3RoaW5n".repeat(Math.ceil(n / 56)).slice(0, n);

const notes: Record<string, string> = {
  "env example": [
    "Copy .env.example to .env and fill it in:",
    "  DATABASE_URL=postgres://user:<password>@localhost:5432/app",
    "  OPENAI_API_KEY=sk-...",
    "  GITHUB_TOKEN=" + j("gh", "p_", "x".repeat(18), "x".repeat(18)),
    "  STRIPE_SECRET_KEY=sk_test_...",
    "  AWS_ACCESS_KEY_ID=" + j("AK", "IA", "IOSFODNN7EXAMPLE"),
    "  AWS_SECRET_ACCESS_KEY=<your secret>",
  ].join("\n"),
  "docker compose": [
    "services:",
    "  db:",
    "    image: postgres:16",
    "    environment:",
    "      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}",
    "      DATABASE_URL: postgres://postgres:postgres@db:5432/app",
    "  cache:",
    "    image: redis:7",
    "    command: redis-server --requirepass changeme",
  ].join("\n"),
  "rotation runbook": "To rotate the deploy token: open Settings > Tokens, revoke the old one, create a new one with repo scope, then update the secret in the vault. Never paste it into a ticket. The old format started with ghp_ and the new fine-grained ones start with github_pat_.",
  "curl with placeholder": 'curl -H "Authorization: Bearer $TOKEN" https://api.example.com/v1/items\ncurl -u "$USER:$PASS" https://api.example.com/\ncurl https://user:password@example.com/feed',
  "git": `commit ${hex(40)}\nAuthor: Dev <dev@example.com>\n\n    fix: handle sk-learn import\n\nmerge ${hex(7)}..${hex(7)} into main; ssh remote is git@github.com:org/repo.git`,
  "lockfile": `"node_modules/left-pad": { "version": "1.3.0", "integrity": "sha512-${b64(86)}==", "resolved": "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz" }`,
  "docker digest": `FROM node@sha256:${hex(64)}`,
  "uuid and ids": "request 3f2a9c81-b7d4-4e0a-95c6-f1b2d3e4a5b6 for tenant 00000000-0000-0000-0000-000000000000, build 20261216.4, arn:aws:iam::123456789012:role/deploy",
  "ssh public key": `Add this to authorized_keys: ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ${b64(300)} dev@laptop`,
  "pem certificate": `-----BEGIN CERTIFICATE-----\n${b64(120)}\n-----END CERTIFICATE-----\n-----BEGIN PUBLIC KEY-----\n${b64(80)}\n-----END PUBLIC KEY-----`,
  "pem mention": "The service reads its key from a file that starts with a BEGIN PRIVATE KEY line; keep that file out of the repo.",
  "data uri": `<img src="data:image/png;base64,${b64(2000)}" alt="logo">`,
  "kubernetes secret": "apiVersion: v1\nkind: Secret\ndata:\n  password: cGFzc3dvcmQ=\n  token: <base64 token here>",
  "urls": "See https://github.com/org/repo/pull/123, http://localhost:3000/api@v2/items, https://cdn.example.com/img@2x.png, mongodb+srv://cluster0.example.net/app, ftp://ftp.example.com/pub, redis://localhost:6379, mailto:dev@example.com, https://host:8080/path@2x",
  "long identifiers": "ThisIsAVeryLongCamelCaseIdentifierThatGoesOnAndOnForeverAndEver_and_snake_case_names_that_are_also_quite_long_indeed",
  "hyphenated slugs": "branch task-force-planning-notes-for-the-team-offsite, risk-based-review-checklist-for-vendors, disk-usage-alerts-on-the-build-server",
  "config knobs": "SECRET_CHECK=on, API_KEY=, TOKEN_TTL=3600, PASSWORD_MIN_LENGTH=12, set --api-key=$KEY, password: ******",
  "stack trace": "TypeError: Cannot read properties of undefined (reading 'token')\n    at refresh (/app/src/auth.ts:42:17)\n    at async Promise.all (index 0)",
  "sql": "INSERT INTO users (id, email, password_hash) VALUES ('u1', 'a@example.com', '$2b$12$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz0123');",
  "jwt mention": "The token is a JWT: header.payload.signature, three base64url parts. Decode the payload to read the exp claim.",
  // What the session hooks leave behind (core.js and claude-code-hooks/session-end.js redactSecrets): a captured session passes.
  "hook redaction output": "Connect with postgres://app:[redacted]@db.internal:5432/main then set GH_TOKEN=[redacted] and send Authorization: Bearer [redacted]",
  // Strings that look like a URL login and are not.
  "localhost query with an email": "Open http://localhost:3000?email=me@example.com to try the sign-in form",
  "port then a list": "Hosts: https://intranet:8443,jane@example.com and https://intranet:8443;bob@example.com",
  "a link, then a mail link": "https://x.com;mailto:me@x.com and [a](https://x.com),[m](mailto:me@x.com)",
  "markdown mailto on a local url": "[http://localhost:3000](http://localhost:3000)[mail me](mailto:jane@example.com) and (http://localhost:8080)[x](mailto:b@example.com)",
  "table row": "| http://localhost:3000 | jane@example.com | https://host:8443|bob@example.com |",
  "chinese without spaces": "访问http://localhost:3000请联系me@example.com或者https://intranet:8443，jane@example.com",
  "image reference": "FROM docker://alpine:3.18@sha256:" + hex(64) + "\nimage: registry.example.com/app:1.2@sha256:" + hex(64),
  "json, html and csv with a url and then an email": [
    '{"url":"https://example.com","email":"me@example.com"}', '["http://localhost:3000","me@example.com"]', "['http://localhost:3000','me@example.com']",
    '<a href="http://localhost:3000">me@example.com</a>', '"http://host:8080","jane@example.com"', '"http://"+u+":"+p+"@"+h',
  ].join("\n"),
  "listed placeholders": [
    "postgres://app:<your-password>@db/main", "postgres://app:yourpassword@db/main", "postgres://app:your_password@db/main",
    "postgres://app:my-password@db/main", "postgres://app:dbpass@db/main", "postgres://app:%(password)s@db/main",
    "postgres://app:REDACTED@db/main", "postgres://app:[redacted]@db/main", "postgres://app:token@db/main",
    "mysql://$user:$pass@$host/app", "mysql://app:$dbPass@db/main", "redis://app:$redis_password@cache", "mysql://app:$password@db/main",
    "postgres://app:$DB_PASS@db/main", "postgres://app:${DB_PASSWORD}@db/main", "postgres://app:{{ db_pass }}@db/main",
    "postgres://app:xxxxxxxx@db/main", "redis://:password@cache:6379",
  ].join("\n"),
  "prose about keys": "The AKIA prefix marks an AWS access key, ASIA marks a temporary one, and AIza starts a Google API key. Slack tokens begin with xoxb- and GitLab tokens with glpat-.",
};

describe("ordinary developer notes are saved", () => {
  for (const [name, text] of Object.entries(notes)) {
    it(name, () => expect(detectSecret(text)).toBeNull());
  }
});
