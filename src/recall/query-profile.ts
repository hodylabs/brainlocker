import type { EdgeType } from "../graph/types";
import { KEYWORD_MAX_TOKENS, STATE_WORDS } from "../constants";
import { tokenizeQuery } from "../text/tokenize";
import type { DistilledQuery } from "./distill";

export type RecallIntent = "causal" | "chronology" | "current" | "direct";
export type EmbeddingQueryMode = "distilled" | "semantic" | "subject" | "hybrid";
export const DEFAULT_EMBEDDING_QUERY_MODE: EmbeddingQueryMode = "subject";

export interface QueryProfile {
  semanticQuery: string;
  lexicalQuery: string;
  lexicalTokens: string[];
  evidenceTokens: string[];
  retrievalTokens: string[];
  intent: RecallIntent;
  /** The question asks how things stand ("latest", "status", "where are we"): the newest text answers it. */
  newest: boolean;
}

export function identifierShaped(token: string): boolean {
  return /[\d#._%-]/.test(token);
}

export function deterministicVariants(query: string, tokens: string[]): string[] {
  const variants: string[] = [];
  const add = (value: string) => {
    const normalized = value.toLowerCase().trim();
    if (normalized.length >= 2 && !variants.includes(normalized)) variants.push(normalized);
  };

  for (const token of tokens.filter(value => value.includes("-"))) {
    add(token.replace(/-/g, ""));
    token.split("-").forEach(add);
  }

  const titleRun: string[] = [];
  const flushTitleRun = () => {
    if (titleRun.length >= 2 && titleRun.length <= 4) add(titleRun.map(word => word[0]).join(""));
    titleRun.length = 0;
  };
  for (const raw of query.split(/\s+/)) {
    const word = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
    if (/^[A-Z][A-Za-z0-9]*$/.test(word) && tokenizeQuery(word).length === 1) titleRun.push(word);
    else flushTitleRun();
  }
  flushTitleRun();

  const month = "january|february|march|april|may|june|july|august|september|october|november|december";
  for (const match of query.matchAll(new RegExp(`\\b(?:${month})\\s+\\d{1,2}(?:,?\\s+\\d{4})?\\b`, "gi"))) add(match[0]);

  const stems = [...tokens, ...variants.filter(value => !value.includes(" "))];
  for (const token of stems) {
    if (token.length > 5 && token.endsWith("ies")) add(`${token.slice(0, -3)}y`);
    else if (token.length > 4 && token.endsWith("es")) add(token.slice(0, -2));
    else if (token.length > 3 && token.endsWith("s")) add(token.slice(0, -1));
    if (token.length > 5 && token.endsWith("ing")) add(token.slice(0, -3));
    if (token.length > 4 && token.endsWith("ed")) add(token.slice(0, -2));
  }
  return variants;
}

export function buildRetrievalTokens(
  semanticQuery: string,
  distilled: DistilledQuery,
): string[] {
  const evidence = tokenizeQuery(semanticQuery).slice(0, KEYWORD_MAX_TOKENS);
  const position = new Map(evidence.map((token, index) => [token, index]));
  const distilledTokens = tokenizeQuery(distilled.query);
  const ordered: string[] = [];
  const seen = new Set<string>();
  const append = (token: string) => {
    if (ordered.length >= KEYWORD_MAX_TOKENS || seen.has(token)) return;
    seen.add(token);
    ordered.push(token);
  };

  distilledTokens.forEach(append);
  evidence.filter(identifierShaped).forEach(append);
  evidence
    .filter(token => distilled.df?.has(token))
    .sort((a, b) => (distilled.df!.get(a)! - distilled.df!.get(b)!)
      || ((position.get(a) ?? 0) - (position.get(b) ?? 0)))
    .forEach(append);
  evidence.forEach(append);
  deterministicVariants(semanticQuery, evidence).forEach(append);
  return ordered;
}

const WORD = (items: string[]) => new RegExp(`(?<![\\w-])(?:${items.join("|")})(?![\\w-])`, "i");
// Stricter than WORD: #now, now.js, src/today, @now and status:now are names, not "now".
const NOT_NAME = (items: string[], flags = "i") => new RegExp(`(?<![#@/]|\\w[.:=])${WORD(items).source}(?![(/]|[.:=@]\\w)`, flags);
const CAUSAL = WORD(["why", "reason", "decide", "decided", "chose", "choice", "changed", "change", "switched"]);
const CHRONOLOGY = WORD(["before", "after", "then", "history", "evolution", "became"]);
// English and Italian.
const NOW_PHRASES = [
  "right now", "as of now", "at the moment", "at present", "these days", "nowadays", "currently", "now", "today",
  "in questo momento", "al momento", "attualmente", "adesso", "oggi",
];
// Questions for the newest state that no "now" word gives away. They say when, never what, so none of them is a search term.
const NEWEST_PHRASES = [
  "latest", "newest", "most recent", "up to date", "what(?:'|\u2019)?s new(?:\\s+(?:in|with|on|about))?", "where (?:are we|do we stand)(?:\\s+(?:with|on))?",
  "(?:(?:l|dell|all)['\u2019])?ultim[aoei]", "pi\u00f9 recent[ei]", "a che punto(?:\\s+(?:siamo|\u00e8|sono))?(?:\\s+con)?", "novit\u00e0(?:\\s+(?:su|di|per))?",
];
// "ora" sets the intent only (it is also a first name), and not where it means an hour ("a che ora", "un'ora").
// "The release status", "status of the release", not one word in a row of nouns ("status review planning").
const STATUS = "status(?=\\s*(?:$|[^\\w\\s]|(?:of|for|on|with|update)\\b))";
const CURRENT = NOT_NAME(["current", "still", STATUS, "state of", "stato (?:di|del|dello|della|dei|delle)", "attual[ei]", "(?<!(?:che|ogni)\\s|['\u2019])ora", ...NOW_PHRASES, ...NEWEST_PHRASES, "versions?", "versione"]);
// How things stand, so the newest note answers it. "What is my current blood type" asks for a fact instead, and an old note may hold it.
const NEWEST = NOT_NAME([...NEWEST_PHRASES, ...[...STATE_WORDS].filter(w => w !== "current" && w !== "live")]);
const NOW_WORDS = NOT_NAME([...NOW_PHRASES, ...NEWEST_PHRASES, "current\\s+(?:status|state|situation)", "(?:stato|situazione)\\s+attuale", "attual[ei]"], "gi");

/**
 * The question without the words that only say "now". They set the intent; as search terms they took the few places
 * distillation keeps, and found notes that happen to say "right" or "now" instead of the ones about the subject.
 */
export function withoutNowWords(query: string): string {
  const rest = query.replace(NOW_WORDS, " ").replace(/\s+/g, " ").trim();
  return tokenizeQuery(rest).length ? rest : query;
}

/**
 * The notes that hold the words of a question's subject only apart ("a shoe rack of a bigger size" for "shoe size"), when
 * another one holds them together. Ranks cannot tell the two: both notes have every word. A text without the words is left
 * alone: it may be a later part of a long note about the subject. Only an `own` note can be that other one: a page that
 * somebody else wrote and that repeats the phrase must not set the person's notes back.
 */
export function subjectMentions(query: string, texts: ReadonlyMap<string, string>, own: (id: string) => boolean = () => true): Set<string> {
  const asked = withoutNowWords(query).toLowerCase();
  const words = tokenizeQuery(asked).filter(w => /^[\p{L}\p{N}]+$/u.test(w) && !STATE_WORDS.has(w));
  const starts = (word: string) => `(?<![\\p{L}\\p{N}])${word}`;
  const pairs = words.slice(1).map((b, i) => ({ a: words[i], b, together: new RegExp(`${starts(words[i])}[^\\p{L}\\p{N}]+${b}`, "u") }))
    .filter(p => p.together.test(asked));
  const apart = new Set<string>();
  let together = false;
  if (pairs.length) for (const [id, text] of texts) {
    const lower = text.toLowerCase();
    const held = pairs.filter(p => lower.includes(p.a) && lower.includes(p.b));
    if (held.some(p => p.together.test(lower))) together ||= own(id);
    else if (held.some(p => new RegExp(starts(p.a), "u").test(lower) && new RegExp(starts(p.b), "u").test(lower))) apart.add(id);
  }
  return together ? apart : new Set();
}

export function buildQueryProfile(semanticQuery: string, distilled: DistilledQuery): QueryProfile {
  const clean = semanticQuery.trim();
  const subject = withoutNowWords(clean);
  const intent: RecallIntent = CAUSAL.test(clean)
    ? "causal"
    : CHRONOLOGY.test(clean)
      ? "chronology"
      : CURRENT.test(clean)
        ? "current"
        : "direct";
  const evidenceTokens = tokenizeQuery(subject).slice(0, KEYWORD_MAX_TOKENS);
  return {
    semanticQuery: clean,
    lexicalQuery: distilled.query,
    lexicalTokens: tokenizeQuery(distilled.query),
    evidenceTokens,
    retrievalTokens: buildRetrievalTokens(subject, distilled),
    intent,
    newest: intent === "current" && NEWEST.test(clean),
  };
}

export function embeddingInput(profile: QueryProfile, mode: EmbeddingQueryMode): string {
  if (mode === "semantic") return profile.semanticQuery;
  // A question how things stand keeps its rarest words: the rest of it is closer to notes that talk about status than to its subject.
  if (mode === "subject") return profile.newest ? profile.lexicalQuery : withoutNowWords(profile.semanticQuery);
  if (mode === "hybrid") return profile.semanticQuery === profile.lexicalQuery
    ? profile.semanticQuery
    : `${profile.semanticQuery} ${profile.lexicalQuery}`;
  return profile.lexicalQuery;
}

export function edgeIntentCompatibility(intent: RecallIntent, edgeType: EdgeType): number {
  if (intent === "causal" && ["decided", "caused_by", "supersedes"].includes(edgeType)) return 1;
  if (intent === "chronology" && ["follows", "supersedes"].includes(edgeType)) return 1;
  return 0.5;
}
