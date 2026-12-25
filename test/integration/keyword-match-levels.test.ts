/**
 * Ids first, text last: the keyword arm's rows carry no note text, only how each term sits in the note (src/recall/keyword-rows.ts).
 * The levels must be what the Worker used to compute by scanning the text, on both routes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { FTS_READY_KV_KEY, LEAD_CHARS } from "../../src/constants";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import type { Env } from "../../src/env";
import { resetFtsReadyMemo } from "../../src/recall/fts";
import { keywordSearch } from "../../src/recall/search";
import { mulberry32 } from "../eval/stats";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeIdentity } from "../helpers/make-identity";

let sqlite: SqliteD1;
afterEach(() => { sqlite?.close(); sqlite = undefined as unknown as SqliteD1; });

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What fusion used to compute over the whole text: 0 absent, 1 only inside longer words, 2 at a word boundary, 3 at one in the opening. */
function reference(content: string, term: string): 0 | 1 | 2 | 3 {
  const lc = content.toLowerCase(), needle = term.toLowerCase();
  if (!lc.includes(needle)) return 0;
  const at = lc.search(new RegExp(`(?<![\\w])${escapeRegExp(needle)}(?![\\w])`));
  return at < 0 ? 1 : Array.from(lc.slice(0, at)).length < LEAD_CHARS ? 3 : 2;
}

async function boot(ftsReady: boolean): Promise<Env> {
  resetDatabaseInit(); resetFtsReadyMemo();
  sqlite = makeSqliteD1();
  const kv = makeMemoryKV();
  const env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: kv }) as Env;
  await initializeDatabase(env);
  if (ftsReady) await kv.put(FTS_READY_KV_KEY, "1");
  resetFtsReadyMemo();
  return env;
}

const TERMS = ["cat", "v1.9", "#149", "kv7", "Zorvane"];
const VOCAB = ["the", "quiet", "harbour", "morning", "ledger", "walked", "slowly", "around", "market", "again", "plan", "notes"];
const AROUND = ["", " ", "x", "_", "-", ".", "(", ")", "9", "\n", "é"];

/** Notes with each term 0-2 times, glued to random neighbours, so every level shows up. At most two occurrences keeps the notes inside what the SQL decides exactly. */
function notes(seed: number, n: number) {
  const rand = mulberry32(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  return Array.from({ length: n }, (_, i) => {
    const parts = Array.from({ length: 6 + Math.floor(rand() * 8) }, () => pick(VOCAB));
    for (const t of TERMS) {
      const times = Math.floor(rand() * 3);
      for (let k = 0; k < times; k++) parts.splice(Math.floor(rand() * parts.length), 0, `${pick(AROUND)}${rand() < 0.5 ? t : t.toUpperCase()}${pick(AROUND)}`);
    }
    return { id: `n${i}`, content: parts.join(" ") };
  });
}

describe("keyword rows are ids first, text last", () => {
  for (const ftsReady of [false, true]) {
    it(`carry per-term levels equal to a scan of the text, and no text (${ftsReady ? "FTS" : "LIKE"} route)`, async () => {
      const env = await boot(ftsReady);
      const corpus = notes(7, 120);
      corpus.forEach((n, i) => sqlite.seed({ id: n.id, content: n.content, createdAt: 1000 + i }));
      const byId = new Map(corpus.map(n => [n.id, n.content]));
      const { rows, route } = await keywordSearch(TERMS.map(t => t.toLowerCase()), env, 500);
      expect(route).toMatch(ftsReady ? /^fts/ : /^like/);
      expect(rows.length).toBeGreaterThan(50);
      let boundary = 0, inside = 0;
      for (const row of rows) {
        expect(row.content).toBeUndefined();
        for (const t of TERMS.map(x => x.toLowerCase())) {
          const want = reference(byId.get(row.id)!, t);
          expect(row.hits!.get(t), `${row.id} / ${t}: ${JSON.stringify(byId.get(row.id))}`).toBe(want);
          if (want >= 2) boundary++; else if (want === 1) inside++;
        }
      }
      expect(boundary).toBeGreaterThan(20); // the corpus really exercises both levels
      expect(inside).toBeGreaterThan(20);
    });
  }

  it("marks a word in the opening only up to LEAD_CHARS, on a second occurrence too", async () => {
    const env = await boot(true);
    const pad = (n: number) => "é".repeat(n - 1) + " ";
    sqlite.seed({ id: "in", content: `${pad(LEAD_CHARS - 1)}needle`, createdAt: 1 });
    sqlite.seed({ id: "out", content: `${pad(LEAD_CHARS)}needle`, createdAt: 2 });
    sqlite.seed({ id: "second", content: "needles and a needle", createdAt: 3 });
    const { rows } = await keywordSearch(["needle"], env, 500);
    expect(Object.fromEntries(rows.map(r => [r.id, r.hits!.get("needle")]))).toEqual({ in: 3, out: 2, second: 3 });
    expect(reference(`${pad(LEAD_CHARS - 1)}needle`, "needle")).toBe(3);
    expect(reference(`${pad(LEAD_CHARS)}needle`, "needle")).toBe(2);
  });

  it("returns a small row for a huge note", async () => {
    const env = await boot(true);
    sqlite.seed({ id: "big", content: `${"filler words ".repeat(5000)} needle ${"more filler ".repeat(5000)}`, createdAt: 1 });
    const { rows } = await keywordSearch(["needle"], env, 500);
    expect(JSON.stringify(rows).length).toBeLessThan(500);
    expect(rows[0].hits!.get("needle")).toBe(2);
  });

  it("finds a full-width term, which SQLite does not fold", async () => {
    const env = await boot(false);
    sqlite.seed({ id: "wide", content: "Ｚｏｒｖａｎｅ 123 was here", createdAt: 1 });
    const { rows } = await keywordSearch(["Ｚｏｒｖａｎｅ"], env, 500);
    expect(rows.map(r => r.id)).toEqual(["wide"]);
    expect(rows[0].hits!.get("Ｚｏｒｖａｎｅ")).toBeGreaterThan(0);
  });

  // LIKE folds ASCII case only, so it never proposed an upper-case non-ASCII note; the FTS route does, and the levels must agree with the scan
  const FOLDS: [string, string, string][] = [
    ["accented capitals", "CAFÉ au lait", "café"],
    ["capitalised accent", "Café au lait", "café"],
    ["accented capitals inside a word", "CAFÉS au lait", "café"],
    ["Greek capitals", "ΑΘΗΝΑ ΕΛΛΑΔΑ", "αθηνα"],
    ["Greek capitals, accented", "ΆΘΗΝΑ ΕΛΛΑΔΑ", "άθηνα"],
    ["Cyrillic capitals", "МОСКВА и Питер", "москва"],
    ["Cyrillic title case", "Москва и Питер", "москва"],
    ["typed upper, note lower", "café au lait", "CAFÉ"],
    ["second occurrence in another case", "xCAFÉ CAFÉ", "café"],
    ["second occurrence, first inside a word", "cafés and CAFÉ", "café"],
    ["mixed case inside the word", "cAFÉ au lait", "café"],
    ["mixed case, inside a longer word", "xcAFÉ au lait", "café"],
    ["mixed case second occurrence", "xcafé cAFÉ", "café"],
    ["opening in another case, a later one as typed", `CAFÉ${" ".repeat(LEAD_CHARS + 10)}café`, "café"],
  ];
  for (const [name, content, term] of FOLDS) {
    it(`folds non-ASCII case as the text scan did: ${name} (FTS route)`, async () => {
      const env = await boot(true);
      sqlite.seed({ id: "n", content, createdAt: 1 });
      const { rows } = await keywordSearch([term], env, 500);
      expect(rows.map(r => r.id)).toEqual(["n"]);
      expect(rows[0].hits!.get(term)).toBe(reference(content, term));
    });
  }

  // A level of 2 found through an UPPERCASE form is not what the old scan found: it lowercased the note, and these do not round-trip
  const NO_ROUNDTRIP: [string, string, string][] = [
    ["sharp s against SS", "anchor SS", "ß"],
    ["fi ligature against FI", "anchor FI", "ﬁ"],
    ["sigma against a capital sigma", "anchor ΟΣ", "σ"],
    ["final sigma against a capital sigma", "anchor ΟΣΑ", "ς"],
    ["sigma against the word it ends", "anchor ΑΣΑ", "σ"],
  ];
  for (const [name, content, term] of NO_ROUNDTRIP) {
    it(`does not read a level the text scan would not: ${name} (FTS route)`, async () => {
      const env = await boot(true);
      sqlite.seed({ id: "n", content, createdAt: 1 });
      const { rows } = await keywordSearch(["anchor", term], env, 500);
      expect(rows.map(r => r.id)).toEqual(["n"]);
      expect(rows[0].hits!.get(term)).toBe(reference(content, term));
    });
  }

  // Two characters lowercase into ASCII (Kelvin sign to k, dotted capital İ to i plus a mark), which SQLite's lower() leaves alone
  const TO_ASCII: [string, string, string][] = [
    ["Kelvin sign for k", "anchor \u212A", "k"],
    ["dotted capital I for i", "anchor \u0130", "i"],
    ["Kelvin sign inside a word", "anchor \u212Aite", "kite"],
    ["Kelvin sign beside a term", "anchor cat\u212A", "cat"],
    ["dotted capital I beside a term", "anchor cat\u0130", "cat"],
    ["Kelvin sign before a term", "anchor \u212Acat", "cat"],
  ];
  for (const [name, content, term] of TO_ASCII) {
    it(`reads ${name} as the text scan did (FTS route)`, async () => {
      const env = await boot(true);
      sqlite.seed({ id: "n", content, createdAt: 1 });
      const { rows } = await keywordSearch(["anchor", term], env, 500);
      expect(rows.map(r => r.id)).toEqual(["n"]);
      expect(rows[0].hits!.get(term)).toBe(reference(content, term));
    });
  }

  it("settles a mixed-script note term by term", async () => {
    const env = await boot(true);
    const content = "Москва is not CAFÉ, and xΑΘΗΝΑ ΑΘΗΝΑ stays; cAFÉ too";
    sqlite.seed({ id: "n", content, createdAt: 1 });
    const terms = ["москва", "café", "αθηνα", "athens"];
    const { rows } = await keywordSearch(terms, env, 500);
    expect(rows.map(r => r.id)).toEqual(["n"]);
    for (const t of terms) expect(rows[0].hits!.get(t)).toBe(reference(content, t));
    expect(rows[0].hits!.get("αθηνα")).toBe(3);
  });

  it("reads note text only for a non-ASCII term, and only for the rows still undecided", async () => {
    const env = await boot(true);
    sqlite.seed({ id: "decided", content: "café society", createdAt: 1 });
    sqlite.seed({ id: "open", content: "xCAFÉ CAFÉ", createdAt: 2 });
    sqlite.seed({ id: "none", content: "tea only, cafeteria", createdAt: 3 });
    const sqls: string[] = [];
    const prepare = env.DB.prepare.bind(env.DB);
    (env.DB as { prepare: unknown }).prepare = (sql: string) => { sqls.push(sql); return prepare(sql); };
    await keywordSearch(["cat", "tea"], env, 500);
    expect(sqls.filter(s => /^SELECT id, content FROM entries/.test(s))).toEqual([]);
    sqls.length = 0;
    const { rows } = await keywordSearch(["café"], env, 500);
    const reads = sqls.filter(s => /^SELECT id, content FROM entries WHERE id IN/.test(s));
    expect(reads.length).toBeLessThanOrEqual(1);
    for (const r of rows) expect(r.hits!.get("café")).toBe(reference({ decided: "café society", open: "xCAFÉ CAFÉ", none: "tea only, cafeteria" }[r.id]!, "café"));
    expect(rows.find(r => r.id === "open")!.hits!.get("café")).toBe(3);
  });

  it("decides on the first two occurrences of a term: a boundary occurrence only after two inside-word ones reads as inside", async () => {
    const env = await boot(false);
    sqlite.seed({ id: "late", content: "concat concats and finally cat", createdAt: 1 });
    const { rows } = await keywordSearch(["cat"], env, 500);
    expect(reference("concat concats and finally cat", "cat")).toBe(3);
    expect(rows[0].hits!.get("cat")).toBe(1);
  });

  it("binds each term once, so sixteen terms and a scope stay far under D1's 100 bound values", async () => {
    const env = await boot(false);
    sqlite.seed({ id: "a", content: "alpha", createdAt: 1 });
    const terms = Array.from({ length: 16 }, (_, i) => (i === 0 ? "alpha" : `term${i}`));
    const issued: unknown[][] = [];
    const db = env.DB as any;
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => { const st = prepare(sql); const bind = st.bind.bind(st); st.bind = (...b: unknown[]) => { issued.push(b); return bind(...b); }; return st; };
    await keywordSearch(terms, env, 500, {}, makeIdentity({ userId: "u", role: "member", personalWorkspaceId: "p", companyWorkspaceIds: ["c1", "c2"], defaultShare: "" as const }));
    const max = Math.max(...issued.map(b => b.length));
    expect(max).toBeGreaterThan(30);
    expect(max).toBeLessThan(60);
  });
});

describe("which matches come first, and which are left out at the limit", () => {
  const reader = makeIdentity({ personalWorkspaceId: "mine" });
  /** What the reader gets for `terms` with `others` notes in somebody else's locker. */
  async function found(terms: string[], limit: number, others: { content: string; times: number }[], mine: string[], df?: Record<string, number>) {
    sqlite?.close();
    const env = await boot(true);
    mine.forEach((content, i) => sqlite.seed({ id: `m${String(i).padStart(3, "0")}`, content, createdAt: i + 1 }));
    await env.DB.prepare(`UPDATE entries SET workspace_id = 'mine'`).run();
    for (const [i, { content, times }] of others.entries()) for (let n = 0; n < times; n++) sqlite.seed({ id: `o${i}-${n}`, content, createdAt: 5 });
    await env.DB.prepare(`UPDATE entries SET workspace_id = 'theirs' WHERE id LIKE 'o%'`).run();
    const { rows, route } = await keywordSearch(terms, env, limit, {}, reader, undefined, undefined, df && { df: new Map(Object.entries(df)), total: 100 });
    expect(route).toBe("fts");
    return rows.map((r) => r.id);
  }

  it("does not depend on what is in somebody else's locker", async () => {
    const mine = Array.from({ length: 60 }, (_, i) => `${["harbour ledger", "ledger", "harbour", "walked around the harbour once more in the morning"][i % 4]} ${"note ".repeat(i % 7)}`);
    const df = { harbour: 45, ledger: 30 };
    for (const weights of [undefined, df]) {
      const alone = await found(["harbour", "ledger"], 25, [], mine, weights);
      expect(alone).toHaveLength(25);
      for (const others of [[{ content: "harbour", times: 300 }], [{ content: "ledger", times: 300 }], [{ content: `ledger ${"long text ".repeat(200)}`, times: 80 }]]) {
        expect(await found(["harbour", "ledger"], 25, others, mine, weights)).toEqual(alone);
      }
    }
  });

  it("the rarer word, the word that is there more often and the shorter note count more", async () => {
    const filler = " and a good many other words that say nothing about it".repeat(12);
    expect(await found(["harbour", "ledger"], 9, [], ["harbour", "ledger"], { harbour: 40, ledger: 1 })).toEqual(["m001", "m000"]);
    expect(await found(["harbour"], 9, [], [`harbour${filler}`, "harbour", `harbour harbour harbour${filler}`])).toEqual(["m001", "m002", "m000"]);
    // lower() leaves the first letter of a sentence in Cyrillic as it is.
    expect(await found(["москва"], 9, [], [`москва${filler}`, "Москва"])).toEqual(["m001", "m000"]);
  });
});
