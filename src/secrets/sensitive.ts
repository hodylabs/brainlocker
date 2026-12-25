/**
 * Card numbers, ID numbers and the like in a shared locker (SENSITIVE_CHECK: off, warn or block). Asked at the same
 * places as the credential check (guard.ts), and after it: a confirmation never lets a credential through.
 *
 * refuseSensitive and sensitiveMode decide by the locker the text ENDS in. The text is looked at first, so a text
 * without a hit costs no statement, and a hit on its way to My Locker never asks for the setting.
 *
 * Few false alarms matter more than finding everything: each format has a check digit or an exact form, and one that
 * other numbers share needs a word beside it. Not found: numbers in words, in other digits, or split in unusual places,
 * and a card inside a row of 8 or more groups of four that is not cards throughout, unless a word about cards is near.
 * The patterns have no nested repeats and every look around a match is bounded, so the time grows with the text only.
 *
 * Where the formats come from:
 * - cards: ISO/IEC 7812 (prefix, length, Luhn) and the networks' ranges, https://en.wikipedia.org/wiki/Payment_card_number
 * - US SSN: https://www.ssa.gov/employer/randomizationfaqs.html (areas 000, 666 and 900 up, group 00 and serial 0000 are never given out)
 * - IBAN: the SWIFT IBAN Registry, https://www.swift.com/swift-resource/11971/download?language=en
 * - USPS parcel numbers, to leave them out: USPS Publication 199, section 4.6
 * - codice fiscale: decree of 23 December 1976, as the Agenzia delle Entrate explains it ("Informazioni sulla codificazione delle persone fisiche")
 */
import type { Env } from "../env";
import { writeAdminEvent } from "../lib/admin-audit";
import { organizationSettings } from "../lib/organization-settings";
import { SecretRefusedError, type SecretAction } from "./detect";

export type SensitiveKind = "payment_card" | "us_ssn" | "iban" | "codice_fiscale";

export const SENSITIVE_LABELS: Record<SensitiveKind, string> = {
  payment_card: "a payment card number",
  us_ssn: "a US Social Security number",
  iban: "a bank account number (IBAN)",
  codice_fiscale: "an Italian tax code (codice fiscale)",
};

/** `value`: in one spelling, only to compare two texts. It never leaves this file. `end`: where the number itself ends. */
interface Match { kind: SensitiveKind; value: string; end: number }

// Between printed groups: spaces (no-break ones too), a dot, a hyphen or dash. Never a line break.
const SEP = "[ \\u00a0\\u202f.\\u2010-\\u2015-]";
const SEP_CHAR = new RegExp(SEP);
const isSep = (c: string | undefined) => c !== undefined && SEP_CHAR.test(c);
const around = (text: string, from: number, to: number, before: number, after: number) => text.slice(Math.max(0, from - before), from) + " " + text.slice(to, to + after);

// ── Cards ─────────────────────────────────────────────────────────────────

// Not inside a word or a name with underscores, but in Markdown's _italics_.
const OPEN = "(?<![A-Za-z0-9])(?<![A-Za-z0-9]_)", CLOSE = "(?![A-Za-z0-9]|_[A-Za-z0-9])";
const CARD_RUN = new RegExp(`${OPEN}(?<!\\d\\.)\\d{14,19}${CLOSE}(?!\\.\\d)`, "g");
const CARD_GROUPS = new RegExp(`${OPEN}\\d{4}(?:${SEP}{1,3}\\d{4}(?!\\d)){3,}`, "g");
const CARD_GROUPS_SHORT = new RegExp(`${OPEN}\\d{4}${SEP}\\d{6}${SEP}\\d{4,5}${CLOSE}`, "g");
/** Groups in a row from which one card among them no longer counts. */
const LONG_ROW = 8;
const TWO_MORE = new RegExp(`^${SEP}(\\d{2})(?![A-Za-z0-9])`);
const REST = new RegExp(`^${SEP}(\\d{1,3})(?!\\w)`);
const CARD_WORD = /\b(?:cards?|visa|mastercard|maestro|amex|american express|discover|diners|jcb|unionpay|cvv|cvc|credit|debit|carta|karte|tarjeta|carte)\b/i;
/** What stands right before a long number that is not a card. Asked for an unbroken number only: nobody prints an order number in fours. */
const OTHER_NUMBER = /\b(?:order|tracking|invoice|ticket|shipment|parcel|reference|ref|case|imei|serial|sku|id)\b[ .:#=]{0,3}(?:no|nr|number|code|id)?[ .:#=]{0,3}$/i;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    const d = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
    sum += d > 9 ? d - 9 : d;
  }
  return sum % 10 === 0;
}

/** A USPS parcel number: 20 or 22 digits from 91 to 95, the last one a check digit (USPS Publication 199, 4.6). */
function isParcel(digits: string): boolean {
  if (!/^9[1-5](?:\d{18}|\d{20})$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i++) sum += Number(digits[digits.length - 1 - i]) * (i % 2 ? 3 : 1);
  return sum % 10 === 0;
}

/** "word": only with a word about cards beside it, since IDs and timestamps have these lengths. */
function cardPrefix(d: string): "yes" | "word" | null {
  const n = d.length, two = Number(d.slice(0, 2)), three = Number(d.slice(0, 3)), four = Number(d.slice(0, 4));
  if (n === 14) return two === 36 || two === 38 || two === 39 || (three >= 300 && three <= 305) || four === 3095 ? "word" : null;
  if (n === 15) return two === 34 || two === 37 ? "yes" : null;
  const long = d[0] === "4" || two === 62 || two === 65 || four === 6011 || (three >= 644 && three <= 649);
  if (n === 16) {
    return long || (two >= 51 && two <= 55) || (four >= 2221 && four <= 2720) || (four >= 3528 && four <= 3589)
      || two === 36 || two === 38 || two === 39 || (three >= 300 && three <= 305) || four === 3095 ? "yes" : null;
  }
  return n > 16 && n <= 19 && long ? "word" : null;
}

function isCard(text: string, digits: string, from: number, to: number): boolean {
  const prefix = cardPrefix(digits);
  return prefix !== null && luhn(digits) && (prefix === "yes" || CARD_WORD.test(around(text, from, to, 60, 40)));
}

function* cards(text: string): Generator<Match> {
  for (const m of text.matchAll(CARD_RUN)) {
    const from = m.index, end = from + m[0].length;
    if (!isCard(text, m[0], from, end)) continue;
    const before = text.slice(Math.max(0, from - 200), from);
    // Part of a web address, or named as something else.
    if (/:\/\/\S*$/.test(before) || (OTHER_NUMBER.test(before.slice(-40)) && !CARD_WORD.test(around(text, from, end, 60, 40)))) continue;
    yield { kind: "payment_card", value: m[0], end };
  }
  for (const m of text.matchAll(CARD_GROUPS)) {
    const groups = [...m[0].matchAll(/\d{4}/g)].map((g) => ({ from: m.index + g.index, digits: g[0] }));
    const runEnd = m.index + m[0].length, all = groups.map((g) => g.digits).join("");
    const named = CARD_WORD.test(around(text, m.index, runEnd, 60, 40));
    if (!named && isParcel(all + (TWO_MORE.exec(text.slice(runEnd, runEnd + 4))?.[1] ?? ""))) continue;
    // Every place: a year or an amount may stand before, between and after the cards.
    let places = groups.slice(3).map((_, i) => i);
    // A long row is more often figures than cards, and 1 in 10 of any digits passes the check digit. So it has to read as a list of cards.
    if (!named && groups.length >= LONG_ROW) {
      places = [0, 1, 2, 3].map((first) => places.filter((i) => i % 4 === first))
        .find((list) => list.every((i) => isCard(text, all.slice(i * 4, i * 4 + 16), groups[i].from, groups[i + 3].from + 4))) ?? [];
    }
    for (const i of places) {
      const from = groups[i].from, end = groups[i + 3].from + 4;
      const digits = groups.slice(i, i + 4).map((g) => g.digits).join("");
      if (isCard(text, digits, from, end)) { yield { kind: "payment_card", value: digits, end }; continue; }
      const more = i + 4 === groups.length ? REST.exec(text.slice(end, end + 6)) : null;
      if (more && isCard(text, digits + more[1], from, end + more[0].length)) yield { kind: "payment_card", value: digits + more[1], end: end + more[0].length };
    }
  }
  for (const m of text.matchAll(CARD_GROUPS_SHORT)) {
    const digits = m[0].replace(/\D/g, ""), end = m.index + m[0].length;
    if (isCard(text, digits, m.index, end)) yield { kind: "payment_card", value: digits, end };
  }
}

// ── US Social Security numbers ────────────────────────────────────────────

const SSN_DASHED = /(?<!\w)(?<!\d[.-])(\d{3})[-\u2010-\u2013](\d{2})[-\u2010-\u2013](\d{4})(?!\w)(?![.-]\d)/g;
const SSN_OTHER = /(?<!\w)(?<!\d[.-])(\d{3})([ .\u00a0]?)(\d{2})\2(\d{4})(?!\w)(?![.-]\d)/g;
const SSN_WORD = /\bssn\b|\bsocial security\b|\bsoc\.? sec\b/i;
const ssnGiven = (area: string, group: string, serial: string) => area !== "000" && area !== "666" && area[0] !== "9" && group !== "00" && serial !== "0000";

function* ssns(text: string): Generator<Match> {
  for (const m of text.matchAll(SSN_DASHED)) {
    if (ssnGiven(m[1], m[2], m[3])) yield { kind: "us_ssn", value: m[1] + m[2] + m[3], end: m.index + m[0].length };
  }
  for (const m of text.matchAll(SSN_OTHER)) {
    const end = m.index + m[0].length;
    if (ssnGiven(m[1], m[3], m[4]) && SSN_WORD.test(around(text, m.index, end, 45, 25))) yield { kind: "us_ssn", value: m[1] + m[3] + m[4], end };
  }
}

// ── IBAN ──────────────────────────────────────────────────────────────────

const IBAN_LENGTHS: Record<number, string> = {
  15: "NO", 16: "BE", 18: "DK FI FK FO GL NL SD", 19: "MK SI", 20: "AT BA EE KZ LT LU MN XK", 21: "CH HR LI LV",
  22: "BG BH CR DE GB GE IE ME RS VA", 23: "AE GI IL IQ OM SO TL", 24: "AD CZ ES MD PK RO SA SE SK TN VG", 25: "LY PT ST", 26: "IS TR",
  27: "BI DJ FR GR IT MC MR SM", 28: "AL AZ BY CY DO GT HN HU LB NI PL SV", 29: "BR EG PS QA UA", 30: "JO KW MU YE", 31: "MT SC", 32: "LC", 33: "RU",
};
const IBAN_LENGTH = new Map(Object.entries(IBAN_LENGTHS).flatMap(([n, codes]) => codes.split(" ").map((c) => [c, Number(n)] as const)));
const IBAN_HEAD = /(?<![A-Za-z0-9])[A-Za-z]{2}\d{2}/g;
const isAlnum = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);

function* ibans(text: string): Generator<Match> {
  for (const m of text.matchAll(IBAN_HEAD)) {
    const length = IBAN_LENGTH.get(m[0].slice(0, 2).toUpperCase());
    if (!length) continue;
    // Unbroken, or in fours as it is printed.
    const grouped = isSep(text[m.index + 4]);
    let value = m[0], i = m.index + 4;
    while (value.length < length) {
      if (grouped && value.length % 4 === 0 && isSep(text[i])) i++;
      else if (grouped && value.length % 4 === 0) break;
      if (!isAlnum(text[i])) break;
      value += text[i++];
    }
    if (value.length < length || isAlnum(text[i])) continue;
    value = value.toUpperCase();
    let rest = 0;
    for (const c of value.slice(4) + value.slice(0, 4)) {
      const n = parseInt(c, 36);
      rest = (rest * (n > 9 ? 100 : 10) + n) % 97;
    }
    if (rest === 1) yield { kind: "iban", value, end: i };
  }
}

// ── Codice fiscale ────────────────────────────────────────────────────────

// Two people who would get the same code: digits become letters, from the right, by this list (0 is L ... 9 is V).
const OMOCODIA = "LMNPQRSTUV";
const N = `[0-9${OMOCODIA}]`;
const CF = new RegExp(`(?<![A-Za-z0-9])[A-Z]{3} ?[A-Z]{3} ?${N}{2}[ABCDEHLMPRST]${N}{2} ?[A-Z]${N}{3} ?[A-Z](?![A-Za-z0-9])`, "gi");
/** By 0-9 and by A-Z, for the characters in odd places. In even places a digit counts as itself and a letter as its place in the alphabet. */
const CF_ODD = [1, 0, 5, 7, 9, 13, 15, 17, 19, 21, 2, 4, 18, 20, 11, 3, 6, 8, 12, 14, 16, 10, 22, 25, 24, 23];
const cfIndex = (c: string) => (c >= "A" ? c.charCodeAt(0) - 65 : Number(c));

function* codiciFiscali(text: string): Generator<Match> {
  for (const m of text.matchAll(CF)) {
    const value = m[0].replace(/ /g, "").toUpperCase();
    // shortcut: a code with all seven digits turned into letters is taken for words, until somebody has one.
    if (!/\d/.test(value)) continue;
    const day = Number([...value.slice(9, 11)].map((c) => (c >= "A" ? OMOCODIA.indexOf(c) : c)).join(""));
    if (!((day >= 1 && day <= 31) || (day >= 41 && day <= 71))) continue;
    // Over the characters as written, the ones that became letters too.
    const sum = [...value.slice(0, 15)].reduce((s, c, i) => s + (i % 2 ? cfIndex(c) : CF_ODD[cfIndex(c)]), 0);
    if (String.fromCharCode(65 + (sum % 26)) === value[15]) yield { kind: "codice_fiscale", value, end: m.index + m[0].length };
  }
}

// ── Looking ───────────────────────────────────────────────────────────────

function* matches(text: string): Generator<Match> {
  if (!/\d/.test(text)) return;
  yield* ibans(text);
  yield* codiciFiscali(text);
  yield* ssns(text);
  yield* cards(text);
}

/** The first kind in this text. `ignoreBefore`: a number that ends in the old text is not what this write adds. */
export function detectSensitive(text: string, ignoreBefore = 0): SensitiveKind | null {
  for (const m of matches(text)) if (m.end > ignoreBefore) return m.kind;
  return null;
}

const strings = (texts: unknown[]) => [...new Set(texts.flat().filter((t): t is string => typeof t === "string"))];

/** Strings and arrays of strings; anything else is ignored. As findSecret, the kind only. */
export const findSensitive = (...texts: unknown[]): SensitiveKind | null => findNewSensitive([], ...texts);

/** The same, but a number that is in `known` already (what the note says now) is nothing new. */
export function findNewSensitive(known: unknown[], ...texts: unknown[]): SensitiveKind | null {
  for (const kind of newSensitiveKinds(known, ...texts)) return kind;
  return null;
}

/** Each of them, so the same kind more than once. */
export function* newSensitiveKinds(known: unknown[], ...texts: unknown[]): Generator<SensitiveKind> {
  let old: Set<string> | null = null;
  for (const t of strings(texts)) {
    for (const m of matches(t)) {
      old ??= new Set(strings(known).flatMap((k) => [...matches(k)].map((o) => o.value)));
      if (!old.has(m.value)) yield m.kind;
    }
  }
}

const UPDATE_HEADER = /\n\n\[Update [^\]\n]{1,30}\]: /g;
const TAIL_CHARS = 400;

/**
 * `stored`: the dated header and the addition. Read as it will be stored, and once more without the headers, so that a
 * number of which one part is in the note already is seen.
 */
export function findSensitiveInAppend(existing: string, stored: string): SensitiveKind | null {
  const tail = existing.slice(-TAIL_CHARS);
  const old = tail.replace(UPDATE_HEADER, " ").trimEnd(), added = stored.replace(UPDATE_HEADER, "").trimStart();
  return detectSensitive(tail + stored, tail.length) ?? detectSensitive(`${old} ${added}`, old.length) ?? detectSensitive(old + added, old.length);
}

/** What an edit adds: only what the note (`live`) does not have yet. */
export function sensitiveInEdit(live: { text: string; tags: string[]; source: string | null }, text: string, tags: string[]): SensitiveKind | null {
  return (text.startsWith(live.text) ? findSensitiveInAppend(live.text, text.slice(live.text.length)) : null) ?? findNewSensitive([live.text, live.tags, live.source], text, tags);
}

// ── Deciding ──────────────────────────────────────────────────────────────

const PERSON = {
  save: ["Not saved", "Save it anyway?"], restore: ["Not restored", "Put it back anyway?"], share: ["Not shared", "Share it anyway?"],
} satisfies Record<SecretAction, [string, string]>;

/** Mode block: refused wherever a credential is, with its own words. */
export class SensitiveBlockedError extends SecretRefusedError {
  readonly code = "sensitive_blocked";
  constructor(kind: SensitiveKind, action: SecretAction = "save") {
    super(kind, action, `${PERSON[action][0]}: this looks like it contains ${SENSITIVE_LABELS[kind]}, and that is not allowed in a shared locker. Remove it first.`);
    this.name = "SensitiveBlockedError";
  }
}

/** Mode warn, not confirmed. The message is what an AI app reads; `forPerson` is what the dashboard shows. */
export class SensitiveWarningError extends Error {
  readonly code = "sensitive_warning";
  readonly forPerson: string;
  /** `lockerId`: the shared locker the text would end in. */
  constructor(public readonly kind: SensitiveKind, public readonly lockerId: string, action: SecretAction = "save") {
    const found = `this looks like it contains ${SENSITIVE_LABELS[kind]}, and other people can read this locker.`;
    super(`${PERSON[action][0]} yet (sensitive_warning, ${kind}): ${found} Ask the person. Only after they say yes, make the same call again with confirm_sensitive: "${lockerId}".`);
    this.name = "SensitiveWarningError";
    this.forPerson = `T${found.slice(1)} ${PERSON[action][1]}`;
  }
}

// A locker never changes its kind, so one read is enough for as long as the isolate lives.
const sharedLockers = new WeakMap<object, Map<string, boolean>>();
async function isShared(env: Env, workspaceId: string): Promise<boolean> {
  let known = sharedLockers.get(env.DB);
  if (!known) sharedLockers.set(env.DB, known = new Map());
  const before = known.get(workspaceId);
  if (before !== undefined) return before;
  const row = await env.DB.prepare(`SELECT kind FROM workspaces WHERE id = ?`).bind(workspaceId).first<{ kind: string }>();
  // One that is not there (yet) is checked, and asked for again.
  if (row) known.set(workspaceId, row.kind !== "personal");
  return row?.kind !== "personal";
}

/** What happens to a text with `kind` in it that ends in this locker. "off" for My Locker, and for no kind. */
export async function sensitiveMode(env: Env, workspaceId: string, kind: SensitiveKind | null): Promise<"off" | "warn" | "block"> {
  return kind && await isShared(env, workspaceId) ? (await organizationSettings(env)).SENSITIVE_CHECK : "off";
}

/**
 * One call's answer to the warning. `locker`: the one that the person was warned about, so the answer does not count for
 * another that the note went to since. "background": nobody is there to ask.
 */
export type Confirmation = false | "background" | { locker: string };
/** What a request says: the ID from the warning. A plain `true` names no locker, so it is no answer, and nobody can send "background". */
export const confirmation = (sent: unknown): Confirmation => (typeof sent === "string" ? { locker: sent } : false);

/**
 * Throws, or returns the kind a person confirmed, for recordSavedAnyway once the write has landed. `confirmed` is this
 * one call's and is kept nowhere, so it can answer only for the text that came with it. "background": saved in mode
 * warn, and nobody confirmed it, so nothing is returned to record.
 */
export async function refuseSensitive(
  env: Env, workspaceId: string, kind: SensitiveKind | null, confirmed?: Confirmation, action?: SecretAction,
): Promise<SensitiveKind | null> {
  const mode = await sensitiveMode(env, workspaceId, kind);
  if (!kind || mode === "off") return null;
  if (mode === "block") throw new SensitiveBlockedError(kind, action);
  if (confirmed === "background") return null;
  if (!confirmed || confirmed.locker !== workspaceId) throw new SensitiveWarningError(kind, workspaceId, action);
  return kind;
}

/** The locker a warning is about, for the question to the person. Read only once there is one; without a name it can still be asked. */
export async function warnedLocker(env: Env, { lockerId: id }: SensitiveWarningError): Promise<{ id: string; name: string }> {
  const row = await env.DB.prepare(`SELECT name FROM workspaces WHERE id = ?`).bind(id).first<{ name: string | null }>()
    .catch((e: unknown) => { console.error("Locker name lookup failed (non-fatal):", e); return null; });
  return { id, name: row?.name ?? "" };
}

/** A date's label quotes the text it was drawn from. As writableLabel: left out, not refused. */
export const labelIsSensitive = async (env: Env, workspaceId: string, label: unknown): Promise<boolean> =>
  await sensitiveMode(env, workspaceId, findSensitive(label)) !== "off";

/** A project's ID is typed by a person and is in the activity log: empty there when it is a card number or the like. */
export const slugForLog = (slug: string): string => (findSensitive(slug) ? "" : slug);

/** Somebody saved it after the warning. Who, where and which kind, not which note. */
export async function recordSavedAnyway(
  env: Env, ctx: { waitUntil(promise: Promise<unknown>): void } | undefined, actorId: string, workspaceId: string, kind: SensitiveKind | null,
): Promise<void> {
  if (!kind) return;
  // The write is done, so a lost line in the log must not answer it with an error.
  const written = writeAdminEvent(env, { actorId, workspaceId, event: "sensitive_saved_anyway", payload: { teamId: workspaceId, kind } })
    .catch((e: unknown) => console.error("admin_events insert failed (non-fatal):", e));
  if (ctx) ctx.waitUntil(written); else await written;
}
