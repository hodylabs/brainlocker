/**
 * Characters that do not show. An approver answers for the text they read, so text that holds more than they can
 * see is refused, and the few that are ordinary are counted and pointed at. Stricter than the hold scorer on
 * purpose: that one looks for likely attacks, this one for anything a person would have missed.
 */

/** Format characters that do show: the signs written around Arabic, Syriac and Kaithi numbers. */
const VISIBLE_FORMAT = String.raw`\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}`;
/**
 * Unicode's own list of characters with no visible form, the format characters, and the blank Braille cell.
 * Vertical tab and form feed are here and not in NEVER because Word and terminals paste them.
 */
const UNSEEN = new RegExp(String.raw`(?![${VISIBLE_FORMAT}\u00AD])[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\u000B\u000C]`, "gu");
/**
 * One is enough to refuse: direction controls, tag characters and selectors that can spell anything, controls other
 * than tab and line breaks, annotation marks, and private use characters, which show as a box or as nothing.
 */
const NEVER = /[\u202A-\u202E\u2066-\u2069\u{E0000}-\u{E01EF}\uFFF9-\uFFFB\p{Co}\u0000-\u0008\u000E-\u001F\u007F-\u009F]/u;
/** Counted, never refused: a soft hyphen is what a browser or a PDF puts in a long word, and an unassigned one may be an emoji newer than this runtime's Unicode version. */
const COUNTED_ONLY = /\u00AD|(?!\p{Default_Ignorable_Code_Point})\p{Cn}/gu;
/** England, Scotland and Wales: the only flags spelled with tag characters. */
const FLAGS = /\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}/gu;
/** An emoji with its own selector, joined to others. A keycap counts; a digit with a bare selector does not. */
const EMOJI = /[0-9#*]\uFE0F\u20E3|\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})?)*/gu;

const LETTER = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{M}]/gu;
/** Scripts whose ordinary spelling needs joiners and marks: Arabic (Persian too), Hebrew, the Indic ones, Khmer, Myanmar, Mongolian, and Thai and Lao, which mark where words end. */
const JOINING = new RegExp(
  `(?!\\p{Default_Ignorable_Code_Point})(?=[\\p{L}\\p{M}])[${["Arabic", "Hebrew", "Devanagari", "Bengali", "Gurmukhi", "Gujarati", "Oriya", "Tamil",
    "Telugu", "Kannada", "Malayalam", "Sinhala", "Khmer", "Myanmar", "Mongolian", "Thai", "Lao"].map(s => `\\p{Script=${s}}`).join("")}]`, "gu",
);
const MOST = 3;

const count = (texts: string[], re: RegExp) => texts.reduce((n, t) => n + (t.match(re)?.length ?? 0), 0);

/** `at` holds, for each text, where its unseen characters are. */
export function findUnseen(texts: string[]): { refused: boolean; count: number; at: number[][] } {
  // Same length, so the places found below are places in the text itself.
  const bare = texts.map(t => t.replace(FLAGS, m => " ".repeat(m.length)).replace(EMOJI, m => " ".repeat(m.length)));
  const places = (t: string, re: RegExp) => [...t.matchAll(re)].map(m => m.index);
  const unseen = bare.map(t => places(t, UNSEEN));
  const at = bare.map((t, i) => [...unseen[i], ...places(t, COUNTED_ONLY)].sort((a, b) => a - b));
  const total = (lists: number[][]) => lists.reduce((n, a) => n + a.length, 0);
  if (bare.some(t => NEVER.test(t))) return { refused: true, count: total(at), at };
  if (!total(unseen)) return { refused: false, count: total(at), at };
  const joining = count(texts, JOINING);
  const limit = joining * 2 > count(texts, LETTER) ? Math.max(MOST, Math.floor(joining / 5)) : MOST;
  return { refused: total(unseen) > limit, count: total(at), at };
}
