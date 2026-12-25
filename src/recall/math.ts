import { CHUNK_OVERLAP_CHARS } from "../constants";
import { getStatus } from "../memory/status";
import { getVolatility } from "../memory/volatility";
import { hasStaleAsOf } from "../memory/stale";
import { RETRACTED_SOURCE_TAG } from "../memory/validity";
import { isWorkerOwnedTag } from "../tags/system";
import { DEFAULTS, type Config } from "../config";
import { sourceClass, sourceWeight } from "./source-trust";
import type { RecallIntent } from "./query-profile";

export interface VectorizeMatch {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
  values?: number[] | Float32Array | Float64Array;
}

export interface RerankOptions {
  useRecallFrequency?: boolean;
  /** D1's source column, keyed by parentId. Wins over Vectorize metadata's `source`, exactly as d1Tags wins over metadata tags (4.2). */
  d1Sources?: Map<string, string>;
  /** The query's classified intent (spec 14 5.8/B6): stale_penalty applies only under "current". */
  intent?: RecallIntent;
  /** The question asks how things stand (QueryProfile.newest): the newest text counts for more. */
  newest?: boolean;
  /** Notes that only mention the subject (subjectMentions). They never gain from "newest", and nothing from being new when a question asks for a fact. */
  mentions?: ReadonlySet<string>;
  /** When the text of one of the person's own notes last changed, from D1, keyed by parentId. A vector's own created_at only says when it was last written. */
  textAt?: Map<string, number>;
  /** The date a note's text gives for itself ("As of September 3, 2026"), keyed by parentId: it is no newer than that, whenever it was saved. */
  statedAt?: Map<string, number>;
  /**
   * The query tags the person typed as `#hashtags` (inferQueryTagSignals' `typed`).
   * Only these may match a row through their pre-4.2.1 spelling (queryTagOverlap);
   * a tag the vocabulary fallback inferred from plain words never does. Empty or
   * absent: exact tag matches only.
   */
  typedHashtags?: readonly string[];
}

// Recency-decay floors: the minimum fraction of its semantic relevance a memory
// keeps regardless of age (applied in rerankWithTimeDecay). Because decay now
// bottoms out at a floor instead of exp()-ing toward zero, recency becomes a
// tie-breaker rather than a gate — a strong old match can no longer be buried
// under a fresh weak one. Durability sets the floor via volatility: (preferred)
// or legacy proxies (canonical / importance / task). Time-triggered staleness
// warnings use stale:as-of tags set by the nightly pass.
export const RECENCY_FLOOR = 0.6;
export const RECENCY_FLOOR_DURABLE = 0.9;
export const RECENCY_FLOOR_VOLATILE = 0.15;

// MMR diversity: how much the final top-K trades relevance for variety. Higher =
// more relevance-focused, lower = more diverse. 0.7 keeps the top hit intact while
// stopping near-duplicate (usually recent) memories from taking every slot.
export const MMR_LAMBDA = 0.7;

// What a brand new volatile note gains when the question is about now. It fades with the note's age like recency
// does, so an old volatile note gains nothing and keeps its low floor.
export const CURRENT_STATE_LIFT = 0.5;
// What a note written this moment gains when the question asks how things stand: half of it after a day, a quarter after three.
// The half-lives below are weeks long, so to them today and yesterday are the same, and one earlier recall fills the cap
// whatever the age. This comes on top of the cap, and only as far as the note matches as well as the best one does: a fresh
// note that shares a word with the question must not pass the old one that answers it.
export const NEWEST_LIFT = 0.5;
const DAY_MS = 24 * 60 * 60 * 1000;

export function getRecencyFloor(tags: string[], imp: number, config: Readonly<Config> = DEFAULTS): number {
  if (getStatus(tags) === "canonical" || imp >= 4) return config.RECENCY_FLOOR_DURABLE;
  const vol = getVolatility(tags);
  if (vol === "durable") return config.RECENCY_FLOOR_DURABLE;
  if (vol === "volatile") return config.RECENCY_FLOOR_VOLATILE;
  if (vol === "state") return config.RECENCY_FLOOR;
  if (tags.includes("task")) return config.RECENCY_FLOOR_VOLATILE;
  return config.RECENCY_FLOOR;
}

export function getHalfLifeMs(tags: string[]): number {
  if (tags.includes("task")) return 7 * 24 * 60 * 60 * 1000;
  if (tags.includes("context")) return 180 * 24 * 60 * 60 * 1000;
  if (tags.includes("work")) return 90 * 24 * 60 * 60 * 1000;
  return 30 * 24 * 60 * 60 * 1000;
}

export function cosineSim(a: ArrayLike<number>, b: ArrayLike<number>): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

/**
 * The factors rerankWithTimeDecay applied, reported per match (data only: see WhyTrace in types.ts).
 * combined * importance * tag_boost * append_penalty * rolled_up_penalty is the score's multiplier.
 */
export interface RankMultipliers {
  recency: number;
  frequency: number;
  /** min(1, recency x frequency), the cap the score actually used; a fresh note may pass 1 under a "current" intent. */
  combined: number;
  importance: number;
  tag_boost: number;
  append_penalty: number;
  rolled_up_penalty: number;
  /** The source-class demotion (4.2); 1.0 for direct and for any canonical row regardless of class. */
  source_weight: number;
  /** Mild demotion for a stale:as-of row under a "current" query intent (spec 14 5.8/B6); 1.0 otherwise. */
  stale_penalty: number;
}

type RerankArgs = [
  matches: VectorizeMatch[],
  recallCounts: Map<string, number>,
  importanceScores: Map<string, number>,
  queryTags: string[],
  contradictionWins: Map<string, number>,
  contradictionLosses: Map<string, number>,
  d1Tags: Map<string, string[]>,
  config: Readonly<Config>,
  options: Readonly<RerankOptions>,
];

const rerankDefaults = (args: Partial<RerankArgs>): RerankArgs => [
  args[0] ?? [], args[1] ?? new Map(), args[2] ?? new Map(), args[3] ?? [],
  args[4] ?? new Map(), args[5] ?? new Map(), args[6] ?? new Map(), args[7] ?? DEFAULTS, args[8] ?? {},
];

/**
 * The tag a hyphenated query tag was stored as before 4.2.1, or null.
 *
 * Until 4.2.1 a captured `#motion-idea` became the tag `motion` (the hashtag
 * pattern stopped at the first hyphen), so a brain holds both spellings of the
 * same intent: old rows carry `motion`, new rows `motion-idea`. The legacy
 * spelling is always the first hyphen-separated segment. It must itself be
 * something capture could have minted: it has a letter or underscore (`#2026-q1`
 * never produced a tag `2026`), and it is not one of the Worker's own markers.
 */
export function legacyHashtagAlias(queryTag: string): string | null {
  const dash = queryTag.indexOf("-");
  if (dash <= 0) return null;
  const head = queryTag.slice(0, dash);
  if (!/^\w+$/.test(head) || !/[A-Za-z_]/.test(head) || isWorkerOwnedTag(head)) return null;
  return head;
}

/**
 * How many of the query's tags an entry carries, counting a hyphenated query tag the
 * person typed as a `#hashtag` (one of typedHashtags) as present when the entry
 * carries its pre-4.2.1 spelling (legacyHashtagAlias) instead.
 *
 * Only typed hashtags get the alias, because only a typed `#motion-idea` was ever
 * captured as `motion`. A tag the vocabulary fallback inferred from plain words
 * (`notes about ai-agents` naming the known tag `ai-agents`) says nothing about a
 * legacy spelling: aliasing it would boost every row tagged `ai` (`project-alpha`
 * to `project`, `follow-up` to `follow`, `e-mail` to `e`). With typedHashtags empty
 * this is exactly the exact-match count origin/main used.
 *
 * The alias lives here, in the comparison, and NOT as an extra inferred tag in
 * inferQueryTags' result, on purpose. Appending `motion` next to `motion-idea`
 * there would change every consumer's arithmetic: a new row tagged `motion-idea`
 * would match one of two query tags instead of one of one (search.ts's root
 * tagAlignment divides by queryTags.length), and a row carrying both spellings
 * would get two boost steps for one intent. Counting per query tag instead:
 *
 * - each distinct query tag contributes at most 1, whichever spelling matched,
 *   so a row with both spellings scores exactly what a row with either does;
 * - an alias only counts when the query does not also name that tag outright
 *   (`#motion #motion-idea` on a row tagged `motion` is one match, not two);
 * - a row tag counts once in total: a legacy tag is consumed by the first query tag
 *   that aliases to it (`#motion-idea #motion-art` on a row tagged `motion` is one
 *   match, not two: that row carries one old tag, not two intents), or by a query tag
 *   the row also carries outright (`motion-art` on a row tagged `motion`, `motion-art`),
 *   so that row too scores what a row with either spelling does;
 * - with no hyphenated typed hashtag this is exactly the old entry-side count.
 *
 * Nothing filters on query tags today; this is ranking only, so the alias can
 * widen which rows get the boost but can never narrow or widen a result set.
 */
export function queryTagOverlap(tags: readonly string[], queryTags: readonly string[], typedHashtags: readonly string[] = []): number {
  if (!queryTags.length || !tags.length) return 0;
  const have = new Set(tags);
  const asked = new Set(queryTags);
  const typed = new Set(typedHashtags);
  let overlap = 0;
  // Legacy row tags already accounted for: the old spelling of a query tag the row also
  // carries outright, or one an earlier query tag's alias consumed.
  const consumed = new Set<string>();
  for (const q of asked) {
    if (!have.has(q)) continue;
    overlap++;
    const alias = typed.has(q) ? legacyHashtagAlias(q) : null;
    if (alias) consumed.add(alias);
  }
  for (const q of asked) {
    if (have.has(q) || !typed.has(q)) continue;
    const alias = legacyHashtagAlias(q);
    if (!alias || asked.has(alias) || !have.has(alias) || consumed.has(alias)) continue;
    consumed.add(alias);
    overlap++;
  }
  return overlap;
}

/**
 * May the newest-first lift raise this match? Not a mere mention, nor copied text (mail, calendar, a synced page), which
 * others write.
 */
function canLift(match: VectorizeMatch, d1Tags: Map<string, string[]>, options: Readonly<RerankOptions>): boolean {
  const meta = match.metadata as any;
  const id = (meta?.parentId ?? match.id) as string;
  return options.newest === true && options.mentions?.has(id) !== true && typeof (options.textAt?.get(id) ?? meta?.created_at) === "number"
    && sourceClass(options.d1Sources?.get(id) ?? (typeof meta?.source === "string" ? meta.source : undefined), d1Tags.get(id) ?? (Array.isArray(meta?.tags) ? meta.tags : [])) === "direct";
}

/** The best score among the notes the lift may raise: another note's score says nothing about how near these are to the best. */
const bestLiftable = (matches: VectorizeMatch[], d1Tags: Map<string, string[]>, options: Readonly<RerankOptions>) =>
  options.newest ? matches.reduce((b, m) => m.score > b && canLift(m, d1Tags, options) ? m.score : b, Number.MIN_VALUE) : 1;

/** The multiplier the score actually applied, plus the age-known flag `why` reports: shared by both entry points below. */
function scoredMultiplier(
  match: VectorizeMatch,
  recallCounts: Map<string, number>,
  importanceScores: Map<string, number>,
  queryTags: string[],
  contradictionWins: Map<string, number>,
  contradictionLosses: Map<string, number>,
  d1Tags: Map<string, string[]>,
  config: Readonly<Config>,
  options: Readonly<RerankOptions>,
  bestScore: number,
) {
  const now = Date.now();
  const meta = match.metadata as any;
  const parentId = (meta?.parentId ?? match.id) as string;
  const ageKnown = typeof (options.textAt?.get(parentId) ?? meta?.created_at) === "number";
  // An appended update is newer than the date its note opens with.
  const statedAt = meta?.isUpdate === true ? undefined : options.statedAt?.get(parentId);
  const createdAt = Math.min(options.textAt?.get(parentId) ?? meta?.created_at ?? now, statedAt ?? Infinity, now);
  const metaTags: string[] = Array.isArray(meta?.tags) ? meta.tags : [];
  const tags: string[] = d1Tags.get(parentId) ?? metaTags;
  const ageMs = now - createdAt;
  const rc = recallCounts.get(parentId) ?? 0;

  const halfLifeMs = getHalfLifeMs(tags);
  const imp = importanceScores.get(parentId) ?? 0;

  // Fused ranks lie close together (first and fifteenth are about a fifth apart), so the plain floor would let a new note that
  // only shares a word pass the old one that answers. Age counts in full when the question is about now, and for notes made to
  // fade: tasks, volatile ones, and deprecated ones, which would hold a place and then not be shown.
  const plainFloor = getRecencyFloor(tags, imp, config);
  const recencyFloor = options.intent !== undefined && options.intent !== "current" && plainFloor >= config.RECENCY_FLOOR && getStatus(tags) !== "deprecated" && !tags.includes("task")
    ? Math.max(plainFloor, config.RECENCY_FLOOR_DURABLE) : plainFloor;
  const mention = options.mentions?.has(parentId) === true;
  const decay = mention && options.intent !== "current" ? 0 : Math.exp(-ageMs / halfLifeMs);
  const source = options.d1Sources?.get(parentId) ?? (typeof meta?.source === "string" ? meta.source : undefined);
  const cls = sourceClass(source, tags);
  const newest = canLift(match, d1Tags, options)
    ? 1 + NEWEST_LIFT / (1 + ageMs / DAY_MS) * (match.score / bestScore) ** 2 : 1;
  const lift = options.intent === "current" && cls === "direct" && getVolatility(tags) === "volatile" ? 1 + CURRENT_STATE_LIFT * decay : 1;
  const recency = (recencyFloor + (1 - recencyFloor) * decay) * lift;
  const frequency = options.useRecallFrequency === false ? 1 : 1 + Math.log1p(rc);
  const combined = Math.min(lift, recency * frequency) * newest;
  // metadata.isUpdate marks an append's own chunk; "-update-" is 3.7's deterministic id for one.
  // Short text sits close to any question, so an update alone counts little; but the score is the whole note's, so not when
  // the note's own text was found too, nor when the question is about now, which is what an update answers.
  const isShortAppend = (meta?.isUpdate === true || match.id.includes("-update-")) &&
    typeof meta?.content === "string" && meta.content.length < CHUNK_OVERLAP_CHARS &&
    meta.ownTextFound !== true && options.intent !== "current";
  const appendPenalty = isShortAppend ? 0.2 : 1.0;
  const rolledUpPenalty = tags.includes("rolled-up") ? 0.4 : 1.0;

  const wins = contradictionWins.get(parentId) ?? 0;
  const losses = contradictionLosses.get(parentId) ?? 0;
  const net = wins - losses;
  let importance: number;
  if (imp === 0 && net === 0) {
    importance = 1.0;
  } else {
    const base = imp === 0 ? 3 : imp;
    const adj = Math.sign(net) * Math.log1p(Math.abs(net)) * config.CONTRADICTION_IMPORTANCE_STEP;
    const effectiveImp = Math.max(1, Math.min(5, base + adj));
    importance = 0.8 + (effectiveImp / 5) * 0.4;
  }

  const overlap = queryTagOverlap(tags, queryTags, options.typedHashtags);
  const tagBoost = overlap ? Math.min(config.TAG_BOOST_MAX, 1 + overlap * config.TAG_BOOST_STEP) : 1.0;

  const srcWeight = getStatus(tags) === "canonical" ? 1.0 : sourceWeight(cls, config);

  const stalePenalty = options.intent === "current" && hasStaleAsOf(tags) && !tags.includes(RETRACTED_SOURCE_TAG)
    ? config.STALE_PENALTY
    : 1.0;

  return {
    factor: combined * appendPenalty * rolledUpPenalty * importance * tagBoost * srcWeight * stalePenalty,
    recency, frequency, combined, importance, tagBoost, appendPenalty, rolledUpPenalty, ageKnown, srcWeight, stalePenalty,
  };
}

/**
 * Standalone: explain off never builds a RankMultipliers or ageKnown value for a match it is
 * about to throw away. Same ordering and scores as rerankWithTimeDecayTraced.
 */
export function rerankWithTimeDecay(...args: Partial<RerankArgs>): VectorizeMatch[] {
  const [matches, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, config, options] = rerankDefaults(args);
  const best = bestLiftable(matches, d1Tags, options);
  return matches
    .map(match => {
      const { factor } = scoredMultiplier(match, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, config, options, best);
      return { ...match, score: match.score * factor };
    })
    .sort((a, b) => b.score - a.score);
}

/** Same ordering and scores as rerankWithTimeDecay, with the multipliers that shaped each score alongside it. */
export function rerankWithTimeDecayTraced(...args: Partial<RerankArgs>): { match: VectorizeMatch; multipliers: RankMultipliers; ageKnown: boolean }[] {
  const [matches, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, config, options] = rerankDefaults(args);
  const best = bestLiftable(matches, d1Tags, options);
  return matches
    .map(match => {
      const m = scoredMultiplier(match, recallCounts, importanceScores, queryTags, contradictionWins, contradictionLosses, d1Tags, config, options, best);
      return {
        match: { ...match, score: match.score * m.factor },
        multipliers: { recency: m.recency, frequency: m.frequency, combined: m.combined, importance: m.importance, tag_boost: m.tagBoost, append_penalty: m.appendPenalty, rolled_up_penalty: m.rolledUpPenalty, source_weight: m.srcWeight, stale_penalty: m.stalePenalty },
        ageKnown: m.ageKnown,
      };
    })
    .sort((a, b) => b.match.score - a.match.score);
}

export function mmrRerank<T extends VectorizeMatch>(candidates: T[], lambda: number, k: number): T[] {
  if (candidates.length <= 1 || k <= 1) return candidates.slice(0, k);
  const pool = [...candidates].sort((a, b) => b.score - a.score);
  const maxRel = pool[0].score || 1;
  const rel = (m: VectorizeMatch) => (maxRel > 0 ? m.score / maxRel : 0);

  const selected: T[] = [pool.shift()!];
  while (selected.length < k && pool.length) {
    let bestIdx = 0;
    let bestMmr = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const cand = pool[i];
      let maxSim = 0;
      if (cand.values) {
        for (const s of selected) {
          if (s.values) maxSim = Math.max(maxSim, cosineSim(cand.values, s.values));
        }
      }
      const mmr = lambda * rel(cand) - (1 - lambda) * maxSim;
      if (mmr > bestMmr) { bestMmr = mmr; bestIdx = i; }
    }
    selected.push(pool.splice(bestIdx, 1)[0]);
  }
  return selected;
}
