/**
 * Made-up notes about one product, for questions about how things stand: an old and a new state in notes of their own, an edited note, a second product
 * that uses the same words, and lasting facts that a fresh weak note must not push away. The real pipeline runs over real SQLite and an exact
 * vector search; only the vectors are simple (one place per word), so nothing here calls a model.
 */
import { DEFAULTS } from "../../src/config";
import { FTS_READY_KV_KEY } from "../../src/constants";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { resetFtsReadyMemo } from "../../src/recall/fts";
import { recallEntries } from "../../src/recall/search";
import { chunkText } from "../../src/text/chunk";
import { tokenizeQuery } from "../../src/text/tokenize";
import { ExactVectorize } from "../eval/vectorize-emulator";
import { makeMemoryKV, makeTestEnv } from "./make-env";
import { makeSqliteD1 } from "./sqlite-d1";

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
const DIM = 512;
const ctx = { waitUntil: (_: Promise<unknown>) => {} } as unknown as ExecutionContext;

export interface Note { id: string; content: string; ageMs: number; editedMs?: number; checkedMs?: number; recalls?: number; importance?: number; tags?: string[]; indexedMs?: number; source?: string; /** Only its vector is there, as another person's is after the unfiltered fallback. */ foreign?: boolean; /** Its vector is deleted already. */ noVector?: boolean }

export function wordVector(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  const body = text.replace(/^(?:title: [^|]*\| text: |task: [^|]*\| query: )/, "");
  // Every day gets the place of one that shares it with no word here: 2026-12-28 had that of "quill", and its note won.
  for (const word of new Set(tokenizeQuery(body.replace(/[.,:;?!()]+(?=\s|$)/g, " ")).map(w => w.replace(/^\d{4}-\d\d-\d\d$/, "2026-12-27")))) {
    let h = 2166136261;
    for (let i = 0; i < word.length; i++) h = Math.imul(h ^ word.charCodeAt(i), 16777619) >>> 0;
    v[h % DIM] += 1;
  }
  if (!v.some(Boolean)) v[0] = 1;
  return v;
}

export async function makeBrain(notes: readonly Note[]) {
  const now = Date.now();
  resetDatabaseInit();
  resetFtsReadyMemo();
  const sqlite = makeSqliteD1();
  const kv = makeMemoryKV();
  const index = new ExactVectorize({ dimensions: DIM });
  const env = makeTestEnv(undefined, {
    DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv, VECTORIZE: index as unknown as Env["VECTORIZE"],
    AI: { run: async (_: string, input: { input: string[] }) => ({ data: input.input.map(wordVector) }) } as unknown as Ai,
  }) as Env;
  await initializeDatabase(env);
  for (const n of notes) {
    const createdAt = now - n.ageMs;
    const chunks = chunkText(n.content);
    const vectorIds = chunks.map((_, i) => `${n.id}-${i}`);
    if (!n.foreign) sqlite.seed({ id: n.id, content: n.content, createdAt, tags: n.tags, vectorIds, importanceScore: n.importance ?? 3, source: n.source });
    await sqlite.db.prepare(`UPDATE entries SET recall_count = ?, text_changed_at = ?, updated_at = ?, staleness_checked_at = ? WHERE id = ?`)
      .bind(n.recalls ?? 0, n.editedMs === undefined || n.checkedMs !== undefined ? null : now - n.editedMs, n.editedMs === undefined ? null : now - n.editedMs, n.checkedMs === undefined ? null : now - n.checkedMs, n.id).run();
    if (!n.noVector) await index.upsert(chunks.map((content, i) => ({
      id: vectorIds[i], values: wordVector(content),
      metadata: { parentId: n.id, content, tags: n.tags ?? [], source: n.source ?? "api", created_at: n.indexedMs === undefined ? createdAt : now - n.indexedMs, workspace_id: "" },
    })));
  }
  await kv.put(FTS_READY_KV_KEY, "1");
  return {
    sqlite,
    recall: async (query: string, topK = 10, asOf?: number) => (await recallEntries({ query, topK, synthesize: false, explain: true }, env, ctx, { ...DEFAULTS }, { asOf })),
    close: () => sqlite.close(),
  };
}

const iso = (ageMs: number) => new Date(Date.now() - ageMs).toISOString().slice(0, 10);
const pick = <T>(list: readonly T[], i: number) => list[i % list.length];

const PARTS = ["import page", "print view", "search box", "calendar link", "photo folder", "mail footer", "colour set", "export file", "login form", "price table", "word list", "map view"];
const ACTS = ["was drawn again after the talk with Mara", "needs a shorter text", "is kept as simple as it is", "moves to the left side", "was tested on the old tablet", "gets a darker border", "waits for the pictures from Teo"];
const ORDINARY = ["Bought seeds for the balcony", "The bike needs a new chain", "Dinner with the neighbours", "Moved the shelf to the hall", "The dentist called back", "Paid the water bill", "Fixed the kitchen lamp", "Notes from the parents evening"];

/** `share` of the notes name the product, as in a brain mostly about one project. */
export function backdrop(share: number, total = 240): Note[] {
  return Array.from({ length: total }, (_, i) => {
    const own = i < total * share;
    const other = !own && i % 4 === 0;
    return {
      id: `fill-${i}`, ageMs: (3 + (i * 37) % 300) * DAY, recalls: i % 3,
      content: own ? `Quill Harbor: the ${pick(PARTS, i)} ${pick(ACTS, i * 5 + 1)}. Item ${i}.`
        : other ? `Fern Hollow: the ${pick(PARTS, i)} ${pick(ACTS, i * 3 + 2)}. Item ${i}.`
        : `${pick(ORDINARY, i)}, note ${i}.`,
    };
  });
}

const OLD_STATE = (ageMs: number) => `State ${iso(ageMs)}: Quill Harbor version 0.1.0 is live. The setup page works and the help pages are half written. Sign-in with a passkey is the next thing to build, then the first public release.`;
const NEW_STATE = "Quill Harbor on the small server. The nightly job ran clean, the help pages are finished and the backup was read back without a fault. Released this morning: version 0.3.2 is live, and 0.4.0 with shared folders is being built.";
const OTHER_PRODUCT = "Fern Hollow latest release: version 2.4.0 released, what's new is the feedback board and the current status page. Ultima versione, novità e stato attuale.";

export const other: Note = { id: "other-product", content: OTHER_PRODUCT, ageMs: 40 * DAY, recalls: 4 };
export const oldState = (ageMs: number, recalls = 3): Note => ({ id: "old-state", content: OLD_STATE(ageMs), ageMs, recalls });
export const newState: Note = { id: "new-state", content: NEW_STATE, ageMs: 2 * HOUR };
/** Written long ago, its text replaced today. `indexedMs` is what the vector says: an index rebuild writes the day the note was made. */
export const editedState = (indexedMs: number): Note => ({ ...newState, ageMs: 200 * DAY, editedMs: 2 * HOUR, indexedMs });

export const STATE_QUESTIONS = [
  "Which version of Quill Harbor is live right now?",
  "latest Quill Harbor version released",
  "What is the current state of Quill Harbor?",
  "Quill Harbor current status",
  "what's new in Quill Harbor",
  "where are we with Quill Harbor",
  "newest Quill Harbor release",
  "most recent version of Quill Harbor",
  "User wants to know the Quill Harbor release status. What should I know?",
  "Quill Harbor version",
  "qual è l'ultima versione di Quill Harbor",
  "a che punto siamo con Quill Harbor",
  "stato attuale di Quill Harbor",
  "novità su Quill Harbor",
];

export const FACTS: Note[] = [
  { id: "blood", content: "My blood type is O negative, confirmed by the lab of the clinic.", ageMs: 900 * DAY, importance: 4 },
  { id: "blood-weak", content: "Read a long article today about blood pressure and which type of salt to buy.", ageMs: HOUR },
  { id: "shoe", content: "My shoe size is 43, wide fit.", ageMs: 700 * DAY },
  { id: "shoe-weak", content: "The shoe rack in the hall is full, look for one of a bigger size this week.", ageMs: HOUR },
];
export const FACT_QUESTIONS: [string, string][] = [
  ...["what is my blood type", "my current blood type", "blood type", "which blood type do I have now", "User wants to know their blood type", "latest blood type on record"].map(q => [q, "blood"] as [string, string]),
  ...["what is my shoe size", "my current shoe size", "shoe size", "what shoe size do I wear these days", "User wants to know their shoe size", "latest shoe size on record"].map(q => [q, "shoe"] as [string, string]),
];

/** A log that grows at the end, one dated paragraph a time. */
export function longLog(newestFirst = false): string {
  const days = Array.from({ length: 40 }, (_, i) => 200 - i * 5);
  const lines = days.map((d, i) => `${iso(d * DAY)}: Quill Harbor version 0.${i}.0 is live. ${pick(ACTS, i)}, and the ${pick(PARTS, i)} ${pick(ACTS, i + 3)}. Mara read it and Teo had two small remarks.`);
  lines.push(`${iso(0)}: Quill Harbor version 7.7.7 is live. The nightly job ran clean.`);
  return `Quill Harbor, a log of the work.\n\n${(newestFirst ? lines.reverse() : lines).join("\n\n")}`;
}
