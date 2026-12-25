/**
 * Credential detector. It knows ten formats and nothing else: no entropy guessing, so a note that only talks
 * about keys (`sk-...`, placeholders, hashes, ids) is not refused, and a key in a format it does not know is
 * missed. Pure, no dependencies. It returns the kind of what it found, never the value.
 *
 * Cost: each token rule runs its pattern only when one of its literal prefixes is in the text (`includes`), the
 * URL rule only when `://` is, and the patterns have no nested repeats, so 128 KB stays well inside the free
 * plan's 10 ms (test/unit/secret-detect-cpu.test.ts measures it cold).
 * The formats follow redactSecrets in integrations/agent-hooks-core/core.js, which the Worker cannot import;
 * test/unit/hooks-redaction-contract.test.ts keeps the two in step.
 */

export type SecretKind =
  | "private_key" | "aws_access_key" | "github_token" | "gitlab_token" | "slack_token"
  | "anthropic_key" | "openai_key" | "google_api_key" | "stripe_key" | "url_password";

export const SECRET_LABELS: Record<SecretKind, string> = {
  private_key: "a private key",
  aws_access_key: "an AWS access key",
  github_token: "a GitHub token",
  gitlab_token: "a GitLab token",
  slack_token: "a Slack token",
  anthropic_key: "an Anthropic API key",
  openai_key: "an OpenAI API key",
  google_api_key: "a Google API key",
  stripe_key: "a Stripe key",
  url_password: "a password in a URL",
};

/** What was being attempted, for the wording: a save, a restore (undo, trash), or a share into a team. */
export type SecretAction = "save" | "restore" | "share";

/** The reply text, on every surface. Names the kind, never the value. */
export function secretMessage(kind: SecretKind, action: SecretAction = "save"): string {
  const label = SECRET_LABELS[kind];
  if (action === "restore") return `Not restored: this memory contains ${label}. It was left as it is.`;
  if (action === "share") return `Not shared: this memory contains ${label}. Remove it first, then share it.`;
  return `Not saved: this looks like it contains ${label}. Remove it and save again.`;
}

export class SecretRefusedError extends Error {
  /** `message`: for a refusal that is not about a credential (sensitive.ts), which every caller treats the same. */
  constructor(public kind: string, public action: SecretAction = "save", message = secretMessage(kind as SecretKind, action)) {
    super(message);
    this.name = "SecretRefusedError";
  }
}

// Documentation fillers: a body that is one repeated character, only x/*/./-/_, starts with "your", holds a run
// of 8 of one character, or is a keyboard-order run. A real key is random and never looks like this.
const isFiller = (body: string): boolean =>
  /^[xX*._-]+$/.test(body) || /^(.)\1*$/s.test(body) || /^your/i.test(body) || /(.)\1{7}/s.test(body)
  || /0123456789|1234567890|abcdefghij/i.test(body);

interface Rule {
  kind: SecretKind;
  /** Any one literal must be present before the pattern runs. */
  prefixes: readonly string[];
  /** Global; group 1 or 2 is the part checked for filler, when present. */
  re: RegExp;
  /** The documented AWS sample key and similar fixed examples. */
  skip?: (match: string) => boolean;
  /** After the pattern matched: the offset where the key ends, or -1 when what follows is not a key. */
  confirm?: (text: string, m: RegExpExecArray) => number;
  /** `re` anchored at the start of a string, built on first use. */
  anchored?: RegExp;
}

// A token must not sit inside a longer word or base64 run. An escaped line break (\n, \r, \t) or a %XX escape
// just before it is a separator, not part of the word: JSON and URL-encoded text glue them to the next token.
const B = "(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt])|(?<=%[0-9A-Fa-f]{2}))";

/** A private key header alone is a note about keys. It counts with a base64 body of 40+ characters right after it. */
const PEM_WINDOW = 400;
// Headers examined per text. A real note has a handful; a text made of thousands of them is not worth 400 characters
// of scanning apiece (shortcut: a key after the 50th unconfirmed header is not seen).
const PEM_HEADERS_MAX = 50;
const PEM_RUN = /[A-Za-z0-9+/=]{40,}/g;
function pemBody(text: string, m: RegExpExecArray): number {
  const from = m.index + m[0].length;
  // The window stops at the next ----- (an END line, or another header), so a body is never found past its block.
  let window = text.slice(from, from + PEM_WINDOW);
  const stop = window.indexOf("-----");
  if (stop >= 0) window = window.slice(0, stop);
  PEM_RUN.lastIndex = 0;
  for (let run = PEM_RUN.exec(window); run; run = PEM_RUN.exec(window)) {
    // Not a key body: filler, only hex (a hash or a fingerprint), or only slashes and equals (a path or a rule line).
    if (isFiller(run[0].slice(0, 20)) || /^[0-9a-fA-F]+$/.test(run[0]) || /^[/=]+$/.test(run[0])) continue;
    return from + run.index + 40;
  }
  return -1;
}

const RULES: readonly Rule[] = [
  { kind: "private_key", prefixes: ["-----BEGIN"], re: /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-----/g, confirm: pemBody },
  { kind: "aws_access_key", prefixes: ["AKIA", "ASIA"], re: new RegExp(`${B}(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])`, "g"), skip: m => m.endsWith("EXAMPLE") },
  { kind: "github_token", prefixes: ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_"], re: new RegExp(`${B}(?:gh[pousr]_([A-Za-z0-9]{36,})|github_pat_([A-Za-z0-9_]{60,}))`, "g") },
  { kind: "gitlab_token", prefixes: ["glpat-"], re: new RegExp(`${B}glpat-([A-Za-z0-9_-]{20,})`, "g") },
  { kind: "slack_token", prefixes: ["xox"], re: new RegExp(`${B}xox[abprs]-([A-Za-z0-9-]{20,})`, "g") },
  { kind: "anthropic_key", prefixes: ["sk-ant-"], re: new RegExp(`${B}sk-ant-([A-Za-z0-9_-]{20,})`, "g") },
  // sk-svcacct- and sk-admin- are plain words in a lot of text, so their body must hold a digit like a real key does.
  { kind: "openai_key", prefixes: ["sk-"], re: new RegExp(`${B}sk-(?:(?:proj|svcacct|admin)-([A-Za-z0-9_-]{20,})|([A-Za-z0-9]{48})(?![A-Za-z0-9]))`, "g"), skip: m => /^sk-(?:svcacct|admin)-/.test(m) && !/\d/.test(m) },
  { kind: "google_api_key", prefixes: ["AIza"], re: new RegExp(`${B}AIza([A-Za-z0-9_-]{35})(?![A-Za-z0-9_-])`, "g") },
  { kind: "stripe_key", prefixes: ["_live_"], re: new RegExp(`${B}[rs]k_live_([A-Za-z0-9]{20,})`, "g") },
];

/** A match that is not an example key and whose body is not filler. */
function qualifies(rule: Rule, m: RegExpExecArray): boolean {
  if (rule.skip?.(m[0])) return false;
  const body = m[1] ?? m[2];
  return body === undefined || !isFiller(body.slice(0, 20));
}

function matches(rule: Rule, text: string, ignoreBefore: number): boolean {
  rule.re.lastIndex = 0;
  let confirms = 0;
  for (let m = rule.re.exec(text); m; m = rule.re.exec(text)) {
    if (!qualifies(rule, m)) continue;
    if (rule.confirm && ++confirms > PEM_HEADERS_MAX) return false;
    const end = rule.confirm ? rule.confirm(text, m) : m.index + m[0].length;
    if (end < 0 || end <= ignoreBefore) continue;
    // A match that starts in the old text and only runs into the new because the open-ended body grabbed the
    // first characters of the addition was already there.
    if (!rule.confirm && m.index < ignoreBefore) {
      rule.anchored ??= new RegExp(rule.re.source, rule.re.flags.replace("g", "") + "y");
      rule.anchored.lastIndex = 0;
      const head = rule.anchored.exec(text.slice(m.index, ignoreBefore));
      if (head && qualifies(rule, head)) continue;
    }
    return true;
  }
  return false;
}

// user may be empty (redis://:secret@host). The password may hold $, quotes and <; templates are told apart below.
// Quotes, angle brackets and backticks end the user and the password: in JSON, HTML and CSV they close the URL, and
// the next "@" belongs to the next field ({"url":"https://x.com","email":"me@x.com"}). A password with a raw one of
// them is not seen. $ and ' inside a password are.
const URL_CREDS = /([^\s:@/"'`<>]*):([^\s@/"`<>]+)@/y;
// What is left of a password after dropping everything but letters: documentation fillers, with the usual
// your / my / db / the prefixes and a plural, so `%(password)s`, `<your-password>`, `$DB_PASS`, `REDACTED` all land here.
const PLACEHOLDER_WORD = /^(?:your|my|db|the)?(?:password|passwd|pass|pwd|secret|token|changeme|redacted|example|user|xxx+)s?$/;
// A template or a bracketed stand-in: <x>, ${x}, {{x}}, {x}, [x], $NAME, %(x)s.
const TEMPLATE = /^(?:<.*>|\$\{.*\}?|\{.*\}|\[.*\]|\$[A-Z_][A-Z0-9_]*|\$\d+|\$(?:env|ENV|Env):\w+|%\(.*\)s)$/s;
// A lowercase shell or PHP variable that names what it holds: $pass, $dbPass, $redis_password.
const NAMED_VARIABLE = /^\$\w*(?:pass|passwd|password|pwd|secret|token)$/i;
// "3000?email=me" or "8443,jane" or "3000]" or "3000" before text in a script with no spaces: a port, then something else.
const PORT_THEN_MORE = /^\d{1,5}[^A-Za-z0-9]/;
// Only where a port is a normal thing to find: other schemes (postgres://u:5432!x@h) keep their passwords.
const PORT_SCHEMES = new Set(["http", "https", "ws", "wss"]);

const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isSchemeChar = (c: number) => isLetter(c) || (c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46;

/** A word from the list, with at most three digits after it or between separators: password123 yes, Password#77 and MySecret!2024 no. */
function isPlaceholderWord(password: string): boolean {
  const bare = password.replace(/[_\-.\s]/g, "");
  return PLACEHOLDER_WORD.test(bare.replace(/[^A-Za-z]/g, "").toLowerCase()) && /^\d{0,3}$/.test(bare.replace(/[A-Za-z]/g, ""));
}

function isPlaceholderPassword(scheme: string, user: string, password: string): boolean {
  return password === user || isFiller(password) || TEMPLATE.test(password) || NAMED_VARIABLE.test(password)
    || (PORT_SCHEMES.has(scheme) && PORT_THEN_MORE.test(password)) || isPlaceholderWord(password);
}

/** `scheme://user:password@host`. Found from each `://`, so the scan is linear in the text. */
function urlPassword(text: string, ignoreBefore: number): boolean {
  for (let at = text.indexOf("://"); at !== -1; at = text.indexOf("://", at + 3)) {
    let s = at;
    while (s > 0 && at - s < 20 && isSchemeChar(text.charCodeAt(s - 1))) s--;
    // A scheme starts with a letter: digits, + . - left over from what sits just before it ("%0Apostgres") are not part of it.
    while (s < at && !isLetter(text.charCodeAt(s))) s++;
    if (s === at) continue;
    URL_CREDS.lastIndex = at + 3;
    const m = URL_CREDS.exec(text);
    if (!m || at + 3 + m[0].length <= ignoreBefore) continue;
    // docker://alpine:3.18@sha256:... is an image reference, not a login.
    if (/^sha(?:256|512):/.test(text.slice(at + 3 + m[0].length, at + 3 + m[0].length + 7))) continue;
    // https://x.com;mailto:me@x.com: an address after a link.
    if (/mailto$/i.test(m[1])) continue;
    if (isPlaceholderPassword(text.slice(s, at).toLowerCase(), m[1], m[2])) continue;
    return true;
  }
  return false;
}

/**
 * The kind of the first credential in `text`, or null.
 * `ignoreBefore`: a match that ends at or before this offset is ignored. An append checks the tail of
 * the old text plus the new text, and the old tail may already hold a key that is not this write's doing.
 */
export function detectSecret(text: string, ignoreBefore = 0): SecretKind | null {
  for (const rule of RULES) {
    if (rule.prefixes.some(p => text.includes(p)) && matches(rule, text, ignoreBefore)) return rule.kind;
  }
  return text.includes("://") && urlPassword(text, ignoreBefore) ? "url_password" : null;
}
