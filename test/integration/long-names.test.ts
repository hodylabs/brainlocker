/**
 * D1 refuses a LIKE pattern of more than 50 bytes. A tag, a project or a word that makes a longer one must still be found,
 * and found exactly as a short one is: the case of A to Z does not count, that of every other letter does, and `_`, `%`,
 * quotes and backslashes are plain characters. With EVAL_WORKERD=1 the same tests run on workerd's own D1.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runNightlyCompression } from "../../src/compression/nightly";
import { D1_MAX_LIKE_BYTES, FTS_READY_KV_KEY, likeSql, likeValue } from "../../src/constants";
import { tagLikePattern, tagLikeSql } from "../../src/memory/tag-sql";
import { resetFtsReadyMemo } from "../../src/recall/fts";
import { makeSqliteD1 } from "../helpers/sqlite-d1";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";
import { openD1, type EvalD1 } from "../eval/d1";

const LONG = "x".repeat(60);

describe("likeSql", () => {
  // Each needle once as it is and once too long for LIKE; the texts carry the same ending.
  const needles = ["Quarter", "a_b", "50%", "it's", 'say "hi"', "c:\\dir", "über", "Ünal", "🎉 party", "kelvin", "[a-z]*"];
  const texts = [...needles, ...needles.map(n => n.toUpperCase()), ...needles.map(n => n.toLowerCase()), "axb", "50 percent", "\u212Aelvin", "cdir"];

  it("answers the same for a long value as LIKE does for a short one", async () => {
    const { db, close } = makeSqliteD1();
    for (const needle of needles) {
      const hits = async (prefix: string) => {
        const wanted = prefix + needle, found: string[] = [];
        for (const text of texts) {
          const row = await db.prepare(`SELECT ${likeSql("t", wanted)} AS hit FROM (SELECT ? AS t)`).bind(likeValue(wanted), `before ${prefix}${text} after`).first() as { hit: number };
          if (row.hit) found.push(text);
        }
        return found;
      };
      const short = await hits("");
      expect(short).toContain(needle);
      expect(likeSql("t", LONG + needle)).toContain("instr");
      expect(await hits(LONG), needle).toEqual(short);
    }
    close();
  });

  it("uses LIKE up to exactly the limit, counted in bytes with the escapes", () => {
    const bytes = (s: string) => Buffer.byteLength(likeValue(s));
    expect(likeSql("t", "x".repeat(48))).toContain("LIKE");
    expect(bytes("x".repeat(48))).toBe(D1_MAX_LIKE_BYTES);
    expect(likeSql("t", "x".repeat(49))).not.toContain("LIKE");
    expect(likeSql("t", "ü".repeat(24))).toContain("LIKE");
    expect(likeSql("t", "ü".repeat(25))).not.toContain("LIKE");
    expect(likeSql("t", "_".repeat(24))).toContain("LIKE");
    expect(likeSql("t", "_".repeat(25))).not.toContain("LIKE");
  });

  it("matches a long tag whole, never a part of one", async () => {
    const { db, close } = makeSqliteD1();
    const tag = `Client_${LONG}`;
    const hit = async (stored: string[]) => (await db.prepare(`SELECT ${tagLikeSql(tag, "t")} AS hit FROM (SELECT ? AS t)`).bind(tagLikePattern(tag), JSON.stringify(stored)).first() as { hit: number }).hit;
    expect(await hit(["a", tag.toLowerCase()])).toBe(1);
    expect(await hit([`${tag}y`])).toBe(0);
    expect(await hit([`my ${tag}`])).toBe(0);
    expect(await hit([tag.replace("_", "x")])).toBe(0);
    close();
  });
});

describe("a long tag, project name and search word", () => {
  let d1: EvalD1 | undefined;
  let t: ApprovalTeam;
  const tag = "Follow-up_with the north-side Suppliers about 50% rates";
  const project = "north-side-warehouse-renovation-and-extension-phase-two";
  const word = "Donaudampfschifffahrtsgesellschaftskapitänsmützenabzeichen";
  const ids = (body: unknown) => {
    const b = body as { results?: { id: string }[]; entries?: { id: string }[] } | { id: string }[];
    return (Array.isArray(b) ? b : b.results ?? b.entries ?? []).map(r => r.id).sort();
  };

  beforeEach(async () => {
    d1 = process.env.EVAL_WORKERD === "1" ? await openD1("workerd") : undefined;
    t = await makeApprovalTeam(d1 && { db: d1.db });
  });
  afterEach(async () => { await t.close(); await d1?.close(); });

  /** The search index says it is ready, or the search reads the notes themselves. */
  const indexReady = async (ready: boolean) => { await t.env.OAUTH_KV.put(FTS_READY_KV_KEY, ready ? "1" : "0"); resetFtsReadyMemo(); };

  it.each([["the search index ready", true], ["no search index yet", false]])("are found by every way of asking for them, with %s", async (_, ready) => {
    await indexReady(ready);
    expect((await t.rest(t.sam, "POST", "/projects", { id: project, name: "North side" })).status).toBeLessThan(300);
    const tagged = await t.seed(t.sam, undefined, { content: "Paint note", tags: JSON.stringify([tag]) });
    await t.seed(t.sam, undefined, { content: "Paint note", tags: JSON.stringify([`${tag}!`]) });
    const inProject = await t.seed(t.sam, undefined, { content: "Paint note", tags: JSON.stringify([`project:${project}`]) });
    const worded = await t.seed(t.sam, undefined, { content: `The ${word} went to Vienna` });
    await t.seed(t.sam, undefined, { content: `The ${word.slice(0, 50)} went to Vienna` });
    const get = async (path: string) => {
      const answer = await t.rest(t.sam, "GET", path);
      expect([path, answer.status]).toEqual([path, 200]);
      return answer.body;
    };

    for (const asked of [tag, tag.toUpperCase()]) {
      expect(ids(await get(`/list?tag=${encodeURIComponent(asked)}`))).toEqual([tagged]);
      expect(ids(await get(`/recall?query=paint&tag=${encodeURIComponent(asked)}`))).toEqual([tagged]);
    }
    expect(ids(await get(`/list?project=${project}`))).toEqual([inProject]);
    expect(ids(await get(`/recall?query=paint&project=${project}`))).toEqual([inProject]);
    const other = await t.seed(t.sam, undefined, { content: "Roof", tags: JSON.stringify([`project:${project}`]) });
    await t.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e1', ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, inProject, other, t.sam.personal);
    expect(JSON.stringify(await get(`/graph?project=${project}`))).toContain(inProject);
    await get(`/brief?project=${project}`);
    for (const asked of [word, word.replace("Donau", "dONAU")]) {
      expect(ids(await get(`/recall?query=${encodeURIComponent(asked)}`))).toEqual([worded]);
      expect(ids(await get(`/recall?query=${encodeURIComponent(`${asked} Vienna`)}`))).toContain(worded);
    }
  });

  it("get their nightly summary", async () => {
    await t.rest(t.sam, "POST", "/projects", { id: project, name: "North side" });
    const old = Date.now() - 200 * 24 * 3600 * 1000;
    for (const name of [tag, `project:${project}`]) {
      for (let i = 0; i < 12; i++) await t.seed(t.sam, undefined, { tags: JSON.stringify([name]), created_at: old + i });
    }
    const failed = vi.spyOn(console, "error");
    const { digestsWritten } = await runNightlyCompression(t.env, t.ctx);
    await t.flush();
    expect(failed.mock.calls.filter(c => String(c[0]).includes("Compression failed"))).toEqual([]);
    failed.mockRestore();
    expect(digestsWritten).toBe(2);
    expect((await t.row(`SELECT count(*) AS n FROM entries WHERE tags LIKE '%"rolled-up"%'`)).n).toBe(24);
    // Neither is summed up again the next night.
    expect((await runNightlyCompression(t.env, t.ctx)).digestsWritten).toBe(0);
  });
});
