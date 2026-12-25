/**
 * Street addresses, phone numbers and card or ID numbers in a child's note, for an alert to the parents. It never stops a
 * save, so unlike src/secrets/sensitive.ts a false alarm costs one message. Every repeat below is bounded.
 */
import { newSensitiveKinds } from "../secrets/sensitive";

export type PersonalKind = "address" | "phone" | "card" | "id_number";

// +39 333 123 4567, (212) 555-0142, 212-555-0142. The look around keeps out dates, versions and longer numbers.
const PHONE = /(?<![\w.+-])(?:\+\d{1,3}(?:[ .()\u00a0-]{0,2}\d{1,5}){2,6}|(?:1[ .-])?(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4})(?![\w-]|\.\d)/g;
// Any other 8 to 11 digits only beside a word for it.
const PHONE_WORD = /\b(?:phone|cell|mobile|tel|telephone|call|text|whatsapp|telefono|cellulare|chiama(?:mi)?|numero di)\b[^\d\n+]{0,25}((?:\d[ .-]?){7,10}\d)(?![\d-])/gi;
const EN_STREET = "street|avenue|road|boulevard|lane|drive|court|terrace|parkway|square|highway|st|ave|rd|blvd|ln|dr|ct|pkwy|hwy";
// 12 Main Street, 4b north 5th ave. "2 people in the street" is not one: the small words cannot stand in a street's name.
const EN_ADDRESS = new RegExp(`(?<![\\w.,/-])\\d{1,5}[a-z]?,? (?:(?!(?:a|an|the|in|on|at|of|to|by|for|from|and|my|our|your|his|her|their|this|that|every|per|minutes?|mins?|hours?|people|miles?|km)\\b)[\\p{L}\\d'.-]{1,25} ){1,4}(?:${EN_STREET})\\b`, "giu");
// Via Roma 12, piazza Dante Alighieri, 3/A. The name starts with a capital: "via email 3" is English.
const IT_ADDRESS = /(?<![\p{L}\d])(?:[Vv]ia|[Vv]iale|[Pp]iazza|[Pp]iazzale|[Cc]orso|[Ll]argo|[Vv]icolo|[Ss]trada)(?: (?:d(?:ei|el|ella|elle|egli|i|a)|dell'|XX|\d{1,2})){0,2} ?\p{Lu}[\p{L}'.]{1,25}(?: [\p{L}'.]{1,25}){0,4},? ?(?:n\.? ?)?\d{1,4}(?![\d.:%])/gu;

function* found(text: string): Generator<[PersonalKind, string]> {
  if (!/\d/.test(text)) return;
  const digits = (s: string) => s.replace(/\D/g, "");
  for (const m of text.matchAll(PHONE)) if (digits(m[0]).length >= 8 && digits(m[0]).length <= 15) yield ["phone", digits(m[0])];
  for (const m of text.matchAll(PHONE_WORD)) yield ["phone", digits(m[1])];
  for (const re of [EN_ADDRESS, IT_ADDRESS]) for (const m of text.matchAll(re)) yield ["address", m[0].toLowerCase()];
}

/** The kinds in `now` that `before`, what the note said until then, did not have. */
export function newPersonalKinds(before: string, now: string): PersonalKind[] {
  const old = new Set([...found(before)].map(([kind, value]) => `${kind}:${value}`));
  const kinds = new Set([...found(now)].filter(([kind, value]) => !old.has(`${kind}:${value}`)).map(([kind]) => kind));
  for (const number of newSensitiveKinds([before], now)) kinds.add(number === "payment_card" ? "card" : "id_number");
  return [...kinds];
}
