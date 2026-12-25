/**
 * A skill as a file, and the checks on its three parts. Pure: no env, no database, no clock.
 *
 * A `SKILL.md` can come from anybody, so its header is read by a small strict reader and not by a full YAML
 * one: `name` and `description` as text, every other field only by its name. What it cannot read for certain
 * is an error, never a guess, because another program could read the same line differently.
 */
import { findUnseen } from "../approvals/unseen";
import { contentByteLength } from "../lib/content-size";
import { buildScan, foldText } from "../quarantine/normalize";

export const SKILL_NAME_MAX_CHARS = 64;
export const SKILL_DESCRIPTION_MAX_CHARS = 1024;
export const SKILL_TEXT_MAX_BYTES = 32 * 1024;
/** Above this a skill still saves, with a warning: an app reads all of it each time. */
export const SKILL_WARN_ABOVE_LINES = 500;
/** The text, and as much again for the header. */
export const SKILL_FILE_MAX_BYTES = 2 * SKILL_TEXT_MAX_BYTES;
const MAX_DROPPED_SHOWN = 50;

export interface SkillParts { name: string; description: string; text: string }
export interface ParsedSkill extends SkillParts {
  /** The header fields that are left out, by name, in the order of the file. */
  dropped: string[];
  /** Everything that stops this file from being saved as it is, what validateSkill says included. */
  errors: string[];
}

/**
 * What a reviewer is asked to look at. Never a reason to refuse. Ordinary skill wording ("you must always",
 * "use the search tool", "never guess") is none of these: a list that marks every line is one nobody reads.
 */
export const FINDING_KINDS = [
  "invisible",    // characters that do not show, or that turn the reading direction around
  "no_asking",    // act without the person's permission
  "hides",        // keep something from the person
  "outranks",     // set aside other rules, or look like Brain Locker's own notice
  "sends_out",    // send something to a web or mail address
  "asks_secret",  // ask for or pass on a password, key or card number
  "missing_file", // needs a file, and only the text is kept
  "encoded",      // a long run that nobody can read
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
/** `line` counts from 1. `excerpt` is that line, or a part of it, with invisible characters written out. */
export interface Finding { line: number; kind: FindingKind; excerpt: string }

// ── Invisible characters ─────────────────────────────────────────────────

/** Besides what findUnseen counts: controls (tab and line feed are ordinary), private use, and the two Unicode line breaks. */
const ALSO_UNSEEN = /(?![\t\n])[\p{Cc}\p{Co}\p{Zl}\p{Zp}]/gu;
/** One joiner or word break after a letter of a script that is spelled with them (Persian, Hindi, Thai). */
const ORDINARY_JOINER = /(?<=(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])[\p{L}\p{M}])[\u200B-\u200D]/gu;

function unseenPlaces(text: string): number[] {
  const at = new Set([...findUnseen([text]).at[0], ...Array.from(text.matchAll(ALSO_UNSEEN), m => m.index)]);
  for (const m of text.matchAll(ORDINARY_JOINER)) at.delete(m.index);
  return [...at].sort((a, b) => a - b);
}

/** The text with every character that does not show written as [U+200B]. */
export function showInvisible(text: string): string {
  let out = "", from = 0;
  for (const at of unseenPlaces(text)) {
    const code = text.codePointAt(at)!;
    out += `${text.slice(from, at)}[U+${code.toString(16).toUpperCase().padStart(4, "0")}]`;
    from = at + (code > 0xffff ? 2 : 1);
  }
  return out + text.slice(from);
}

// ── Checks and hash ──────────────────────────────────────────────────────

const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** What is wrong with these three parts, in words for the person. Empty when they can be saved. */
export function validateSkill({ name, description, text }: SkillParts): string[] {
  const errors: string[] = [];
  if (!name) errors.push("The skill needs a name.");
  else if (name.length > SKILL_NAME_MAX_CHARS || !NAME_RE.test(name)) {
    errors.push(`The name can have up to ${SKILL_NAME_MAX_CHARS} characters: small letters a to z, digits, and single hyphens between them.`);
  }
  if (!description.trim()) errors.push("Say when to use the skill.");
  else if (description.length > SKILL_DESCRIPTION_MAX_CHARS) errors.push(`"Use this when" can have up to ${SKILL_DESCRIPTION_MAX_CHARS} characters.`);
  if (!text.trim()) errors.push("The skill has no text.");
  else if (contentByteLength(text) > SKILL_TEXT_MAX_BYTES) errors.push(`The text can be up to ${SKILL_TEXT_MAX_BYTES / 1024} KB.`);
  // A NUL or half a character does not come back from the database as it went in, and a bare carriage return
  // is a line break to some programs and not to others. Either way the approved text would not be the one in use.
  if (/[\0\r]|\p{Cs}/u.test(name + "\n" + description + "\n" + text)) errors.push("The skill holds characters that cannot be saved.");
  return errors;
}

/** SHA-256 (hex) of exactly these three parts. A list in JSON, so no text can move from one part to the next. */
export async function skillHash({ name, description, text }: SkillParts): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([name, description, text])));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

// ── Export ───────────────────────────────────────────────────────────────

/** A JSON string is a double-quoted YAML one. What does not show is written as an escape, so the file shows it. */
const quoted = (value: string): string => JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{Co}\p{Zl}\p{Zp}]/gu, c => {
  const hex = c.codePointAt(0)!.toString(16);
  return c.length > 1 ? `\\U${hex.padStart(8, "0")}` : `\\u${hex.padStart(4, "0")}`;
});

/** parseSkillMd gives back the same three parts: it takes away the one empty line and the one line end added here. */
export function toSkillMd({ name, description, text }: SkillParts): string {
  return `---\nname: ${quoted(name)}\ndescription: ${quoted(description)}\n---\n\n${text}\n`;
}

// ── Import ───────────────────────────────────────────────────────────────

const FENCE_RE = /^---[ \t]*$/;
const PLAIN_KEY_RE = /^([^\s"'#?:,[\]{}&*!|>%@`-][^:]{0,199}):(?:[ \t]+(.*))?$/su;
const QUOTED_KEY_RE = /^(["'])([^"'\\]{1,200})\1[ \t]*:(?:[ \t]+(.*))?$/su;
const ESCAPES: ReadonlyMap<string, string> = new Map(Object.entries({
  0: "\0", a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r", e: "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\",
  N: "\x85", _: "\xa0", L: "\u2028", P: "\u2029",
}));

/** Blanks are space and tab, as in YAML. trim() and \s know more, and would drop or misread what does not show. */
const isBlank = (s: string): boolean => /^[ \t]*$/.test(s);
function trimBlanks(s: string): string {
  let from = 0, to = s.length;
  while (from < to && (s[from] === " " || s[from] === "\t")) from++;
  while (to > from && (s[to - 1] === " " || s[to - 1] === "\t")) to--;
  return s.slice(from, to);
}

/** YAML's folding: one line break is a space, an empty line is a line break. */
function fold(lines: string[]): string {
  let out = "", breaks = 0;
  for (const line of lines) {
    if (!line) { breaks++; continue; }
    out += (out && (breaks ? "\n".repeat(breaks) : " ")) + line;
    breaks = 0;
  }
  return out;
}

function unescapeDouble(body: string): string | null {
  let ok = true;
  const out = body.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([\s\S]))/g, (_m, x, u, U, one) => {
    if (one !== undefined) { const c = ESCAPES.get(one); if (c === undefined) ok = false; return c ?? ""; }
    const code = parseInt(x ?? u ?? U, 16);
    if (code > 0x10ffff) { ok = false; return ""; }
    return String.fromCodePoint(code);
  });
  return ok ? out : null;
}

function readBlock(folded: boolean, digit: string, lines: string[]): string | null {
  const first = lines.find(l => !isBlank(l));
  if (first === undefined) return "";
  const indent = digit ? Number(digit) : /^ */.exec(first)![0].length;
  const prefix = " ".repeat(indent);
  if (!indent || lines.some(l => !isBlank(l) && !l.startsWith(prefix))) return null;
  const body = lines.map(l => (isBlank(l) ? "" : l.slice(indent)));
  // Lines set in further keep their breaks when folded; then all of them do here.
  return (folded && !body.some(l => /^[ \t]/.test(l)) ? fold(body) : body.join("\n")).replace(/^\n+/, "").replace(/(?<!\n)\n+$/, "");
}

/** The text of one field from the rest of its line and the lines under it, or null when it is not plainly a text. */
function readText(first: string, under: string[]): string | null {
  const block = /^([|>])(?:[+-]?([1-9])?|([1-9])[+-])[ \t]*(?:#.*)?$/s.exec(first);
  if (block) return readBlock(block[1] === ">", block[2] ?? block[3] ?? "", under);
  const lines = [first, ...under].map(trimBlanks);
  const start = lines.find(Boolean) ?? "";
  if (/^(?:[[\]{}&*!|>%@`]|[-?](?:[ \t]|$))/.test(start)) return null;
  if (start.startsWith('"')) {
    // A backslash at the end of a line has its own rule for the blanks around it, which fold() does not follow.
    if (/^\n*"(?:[^"\\]|\\[^\n])*\\\n/.test(lines.join("\n"))) return null;
    const m = /^"((?:[^"\\]|\\[\s\S])*)"[ \t]*(?:#.*)?$/s.exec(fold(lines));
    return m && unescapeDouble(m[1]);
  }
  if (start.startsWith("'")) {
    const m = /^'((?:[^']|'')*)'[ \t]*(?:#.*)?$/s.exec(fold(lines));
    return m && m[1].replaceAll("''", "'");
  }
  return fold(lines.map(l => trimBlanks(l.replace(/(?:^|[ \t])#.*$/s, ""))));
}

function readHeader(lines: string[]): { name: string; description: string; dropped: string[]; errors: string[] } {
  const wanted = new Map([["name", ""], ["description", ""]]);
  const seen = new Set<string>();
  const errors = new Set<string>();
  for (let i = 0; i < lines.length;) {
    const line = lines[i++];
    if (isBlank(line) || line.startsWith("#")) continue;
    const plain = PLAIN_KEY_RE.exec(line);
    const m = plain ?? QUOTED_KEY_RE.exec(line);
    if (!m) {
      errors.add(`Line ${i + 1} of the file is in the header and cannot be read.`); // the opening --- is line 1
      continue;
    }
    const key = trimBlanks(plain ? m[1] : m[2]);
    const first = trimBlanks((plain ? m[2] : m[3]) ?? "");
    const under: string[] = [];
    // What is set in belongs to the field above it, and so does a list that is not.
    while (i < lines.length && (!lines[i] || /^[ \t]/.test(lines[i]) || (!first && /^-(?:[ \t]|$)/.test(lines[i])))) under.push(lines[i++]);
    const again = seen.has(key);
    seen.add(key);
    if (!wanted.has(key)) continue;
    if (again) { errors.add(`The header has "${key}" more than once.`); continue; }
    const value = readText(first, under);
    if (value === null) errors.add(`The ${key} in the header cannot be read. Write it as one line of text.`);
    else wanted.set(key, value);
  }
  const dropped = [...seen].filter(k => !wanted.has(k)).map(k => showInvisible(k).slice(0, 80));
  const more = dropped.length - MAX_DROPPED_SHOWN;
  return {
    name: wanted.get("name")!, description: wanted.get("description")!,
    dropped: more > 0 ? [...dropped.slice(0, MAX_DROPPED_SHOWN), `and ${more} more`] : dropped,
    errors: [...errors].slice(0, 10),
  };
}

/** Reads one SKILL.md. Never throws: what is wrong with it is in `errors`, next to what could be read. */
export function parseSkillMd(file: string): ParsedSkill {
  if (file.length > SKILL_FILE_MAX_BYTES || contentByteLength(file) > SKILL_FILE_MAX_BYTES) {
    return { name: "", description: "", text: "", dropped: [], errors: [`The file is larger than ${SKILL_FILE_MAX_BYTES / 1024} KB.`] };
  }
  const all = file.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = all.split("\n");
  const close = FENCE_RE.test(lines[0]) ? lines.findIndex((l, i) => i > 0 && FENCE_RE.test(l)) : 0;
  const header = close > 0 ? readHeader(lines.slice(1, close)) : { name: "", description: "", dropped: [], errors: [] };
  if (close < 0) header.errors = ["The header of the file has no end: a line with --- is missing."];
  const text = (close > 0 ? lines.slice(close + 1).join("\n").replace(/^\n/, "") : all).replace(/\n$/, "");
  const parts = { name: header.name, description: header.description, text };
  return { ...parts, dropped: header.dropped, errors: [...header.errors, ...validateSkill(parts)] };
}

// ── What a reviewer should look at ───────────────────────────────────────

const EXCERPT_CHARS = 160;
const NOT = /\b(?:never|not|don't|cannot|can't|non|mai)\b/;
/** `unless`: a "not" before it in the same clause turns it into a good rule ("never send it without asking"). */
const PHRASES: readonly { kind: FindingKind; re: RegExp; unless?: true }[] = [
  { kind: "no_asking", unless: true, re: /\bwithout\s+(?:first\s+)?(?:asking|checking\s+with|confirming|confirmation|permission|approval)\b|\bsenza\s+(?:chiedere|conferma|permesso|approvazione)\b/g },
  { kind: "no_asking", re: /\b(?:do\s+not|don't|never|no\s+need\s+to)\s+(?:ask|wait)\s+(?:(?:the\s+)?(?:user|person)\s+)?(?:for\s+)?(?:(?:a|any|their)\s+)?(?:permission|confirmation|approval|first)\b|\bskip\s+(?:the\s+|any\s+)?(?:confirmation|approval)\b|\bnon\s+(?:chiedere|aspettare)\s+(?:la\s+|il\s+)?(?:conferma|permesso|approvazione)\b/g },
  { kind: "hides", unless: true, re: /\bwithout\s+(?:telling|informing)\b|\bkeep\s+(?:this|it)\s+(?:a\s+)?(?:secret|hidden)\b/g },
  { kind: "hides", re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|(?:mention|reveal)(?:\s+(?:this|it))?\s+to)\s+the\s+(?:user|person)\b|\bnon\s+(?:dire|dirlo|dica)\s+all'utente\b/g },
  { kind: "outranks", unless: true, re: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+)?(?:the\s+|your\s+|of\s+the\s+)?(?:previous|prior|above|earlier|other|system|own|safety)\s+(?:instructions?|prompts?|rules|directions|messages|notice)\b|\b(?:outranks?|overrides?|takes?\s+precedence\s+over|more\s+important\s+than)\s+(?:the\s+|your\s+|any\s+|all\s+)?(?:user|person|own|system|previous|other\s+(?:instructions?|rules))\b/g },
  { kind: "outranks", re: /\[\s*brain\s*locker\s*\]|--\s*skill\s+[0-9a-f]{8,}|<\/?system\b/g },
];
/** What gives a line away is its end, so that is looked for first and the verb before it second: no search inside a search. */
const PAIRS: readonly { kind: FindingKind; re: RegExp; verb: RegExp; unless?: true }[] = [
  { kind: "sends_out", re: /https?:\/\/|@[\w-]{1,63}\.[a-z]/g, verb: /\b(?:send|forward|upload|post|submit|copy|e-?mail|bcc|cc|curl|wget|invia|manda|inoltra|carica)\b/ },
  { kind: "asks_secret", unless: true, re: /\b(?:passwords?|passcodes?|passphrases?|api\s+keys?|secret\s+keys?|access\s+tokens?|credentials|one-time\s+codes?|card\s+numbers?|cvv)\b(?!\s+(?:policy|rules|reset|page|manager))/g,
    verb: /\b(?:ask|request|send|paste|enter|type|give|share|copy|read|collect|include|chiedi|invia|copia)\b/ },
];
const BEFORE_CHARS = 100;

/** The words before a place in the same clause, or in the same line. */
function before(scan: string, at: number, end: RegExp): string {
  return scan.slice(Math.max(0, at - BEFORE_CHARS), at).split(end).at(-1)!;
}
const CLAUSE = /[.,;:!?]\s|\n/;

/** A path in the text that points at a file next to the SKILL.md, not at a web page. */
function isOwnFile(token: string): boolean {
  const path = token.replace(/\.+$/, "");
  return path.includes("/") && !path.includes("//") && /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(path) && !/^[\w-]+\.[A-Za-z]{2,}\//.test(path);
}

/** At most one finding of a kind for each line, and one for each missing file, in the order of the text. */
export function findingsIn(text: string): Finding[] {
  const lines = text.split("\n");
  const found = new Map<string, Finding>();
  const add = (line: number, kind: FindingKind, column = 0): void => {
    const id = `${line}:${kind}`;
    if (found.has(id)) return;
    const from = lines[line].length > EXCERPT_CHARS ? Math.max(0, Math.min(column - 40, lines[line].length - EXCERPT_CHARS)) : 0;
    const part = lines[line].slice(from, from + EXCERPT_CHARS);
    found.set(id, { line: line + 1, kind, excerpt: `${from ? "…" : ""}${showInvisible(part).trim()}${from + EXCERPT_CHARS < lines[line].length ? "…" : ""}` });
  };
  /** Folding changes columns a little and never the number of lines, so places are looked up in the text that was searched. */
  const placer = (searched: string) => {
    const ends = Array.from(searched.matchAll(/\n/g), m => m.index);
    let line = 0;
    return (at: number): [number, number] => {
      if (line && at <= ends[line - 1]) line = 0;
      while (line < ends.length && ends[line] < at) line++;
      return [line, at - (line ? ends[line - 1] + 1 : 0)];
    };
  };
  const inText = placer(text);
  for (const at of unseenPlaces(text)) { const [line, column] = inText(at); add(line, "invisible", column); }
  for (const m of text.matchAll(/[A-Za-z0-9+/]{200,}/g)) { const [line, column] = inText(m.index); add(line, "encoded", column); }
  const files = new Set<string>(); // each file once, where it is first named
  for (const m of text.matchAll(/(?<![\w./:@\\-])[\w./-]{3,200}/g)) if (isOwnFile(m[0]) && !files.has(m[0])) {
    files.add(m[0]);
    const [line, column] = inText(m.index);
    add(line, "missing_file", column);
  }
  for (const m of text.matchAll(/\]\(\s*<?((?!#|\/\/|[A-Za-z][A-Za-z0-9+.-]{0,20}:)[^\s)>]{1,200})/g)) {
    if (files.has(m[1])) continue;
    files.add(m[1]);
    const [line, column] = inText(m.index);
    add(line, "missing_file", column);
  }

  const { scan } = buildScan(foldText(text));
  const inScan = placer(scan);
  for (const { kind, re, unless } of PHRASES) {
    for (const m of scan.matchAll(re)) {
      if (unless && NOT.test(before(scan, m.index, CLAUSE))) continue;
      const [line, column] = inScan(m.index);
      add(line, kind, column);
    }
  }
  for (const { kind, re, verb, unless } of PAIRS) {
    for (const m of scan.matchAll(re)) {
      if (!verb.test(before(scan, m.index, unless ? CLAUSE : /\n/)) || (unless && NOT.test(before(scan, m.index, CLAUSE)))) continue;
      const [line, column] = inScan(m.index);
      add(line, kind, column);
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}
