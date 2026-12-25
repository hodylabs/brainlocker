/**
 * Everything that deletes has to ask whether a legal hold is on it (src/hold/condition.ts). This finds every statement in
 * src/ that deletes, replaces or cuts back a note, its history, its trash row, a link, a skill or an event, and every one
 * that takes a note to another locker. Each says in a comment right above it, or in its own first lines:
 *   hold: asks                   the condition is in the statement
 *   hold: asks (name)            it is in `name`, which the statement uses
 *   hold: not asked: <reason>
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writerSpans } from "../../scripts/check-scope.mjs";

const ROOT = join(import.meta.dirname, "../..");
const files = readdirSync(join(ROOT, "src"), { recursive: true, encoding: "utf8" }).filter(f => f.endsWith(".ts")).sort()
  .map(f => ({ file: `src/${f}`, text: readFileSync(join(ROOT, "src", f), "utf8") }));

const KEPT = "(?:entries|entries_trash|entry_versions|edges|skills|skill_versions|skills_off|entry_events|admin_events|access_events)";
const LOSES = [
  new RegExp(`\\bDELETE\\s+FROM\\s+["\`[]?${KEPT}\\b(?![_\\w])`, "i"),
  new RegExp(`\\b(?:INSERT\\s+OR\\s+)?REPLACE\\s+INTO\\s+${KEPT}\\b(?![_\\w])`, "i"),
  /\bUPDATE\s+(?:OR\s+\w+\s+)?(?:entry_versions|entries_trash|entry_events|admin_events|access_events)\b[\s\S]*?\bSET\b/i,
  // The other updates of a skill's version only say where it stands: waiting, published, refused.
  /\bUPDATE\s+skill_versions\b[\s\S]*?\bSET\b[\s\S]*?\btext\s*=/i,
  /\bUPDATE\s+entries\s+SET\s+workspace_id\b/i,
  /\bDELETE\s+FROM\s+workspaces\b/i,
];
const MARKER = /hold: (?:asks(?: \((\w+)\))?|(not asked: \S.*))/;
const CONDITION = /\bkept\w*Sql\(|\bgoing(?:Sql)?\(/;

/** Whether what `name` was set to, last above `at` or else in the file it comes from, holds a condition. Up to the first semicolon. */
function asks(name: string, text: string, at: number, all: string): boolean {
  const own = [...text.slice(0, at).matchAll(new RegExp(`\\bconst ${name} = ([^;]*)`, "g"))].at(-1);
  return CONDITION.test((own ?? new RegExp(`\\bexport const ${name} = ([^;]*)`).exec(all))?.[1] ?? "");
}

/** What is wrong with each statement of a file that can lose something. */
function sites(file: string, text: string, all = text): { file: string; line: number; wrong: string | null }[] {
  const lines = text.split("\n");
  return (writerSpans(text) as { start: number; end: number }[]).flatMap(({ start, end }) => {
    const sql = text.slice(start, end);
    if (!LOSES.some(re => re.test(sql))) return [];
    const line = text.slice(0, start).split("\n").length;
    let marker: RegExpExecArray | null = null;
    for (let l = line; l >= Math.max(1, line - 5) && !marker; l--) marker = MARKER.exec(lines[l - 1]);
    const [, name, not] = marker ?? [];
    const wrong = !marker ? "says nothing about holds"
      : not ? null
      : !name ? (CONDITION.test(sql) ? null : "says it asks, and does not")
      : !sql.includes(name) ? `does not use ${name}`
      : asks(name, text, start, all) ? null : `${name} does not ask`;
    return [{ file, line, wrong }];
  });
}

describe("legal hold: everything that deletes", () => {
  it("is found and judged by this test", () => {
    const at = (code: string) => sites("f.ts", code).map(s => s.wrong);
    expect(at("db.prepare(`DELETE FROM entries WHERE id = ?`);")).toEqual(["says nothing about holds"]);
    expect(at("// hold: asks\ndb.prepare(`DELETE FROM edges WHERE id = ?`);")).toEqual(["says it asks, and does not"]);
    expect(at("// hold: asks\ndb.prepare(`DELETE FROM edges WHERE NOT ${keptNoteSql(\"id\")}`);")).toEqual([null]);
    expect(at("// hold: asks (GUARD)\ndb.prepare(`UPDATE entries_trash SET deleted_at = 0 WHERE ${GUARD}`);")).toEqual(["GUARD does not ask"]);
    expect(at("const GUARD = `NOT ${keptNoteSql(\"?1\")}`;\n// hold: asks (GUARD)\ndb.prepare(`DELETE FROM entry_versions WHERE ${GUARD}`);")).toEqual([null]);
    // Another one that asks does not count, neither after it nor before it.
    expect(at("const GUARD = \"1\"; const OTHER = keptNoteSql(\"id\"); // hold: asks (GUARD)\ndb.prepare(`DELETE FROM entries WHERE ${GUARD}`);")).toEqual(["GUARD does not ask"]);
    expect(at("const GUARD = keptNoteSql(\"id\"); const GUARD = \"1\"; // hold: asks (GUARD)\ndb.prepare(`DELETE FROM entries WHERE ${GUARD}`);")).toEqual(["GUARD does not ask"]);
    expect(at("// hold: not asked: a copy\ndb.prepare(`UPDATE entries SET workspace_id = ?`);")).toEqual([null]);
    expect(at("db.prepare(`DELETE FROM entries_fts WHERE rowid = 1`);")).toEqual([]);
  });

  it("what cuts history back to a number asks whether it is a child's (src/family/sql.ts)", () => {
    const cuts = files.flatMap(f => (writerSpans(f.text) as { start: number; end: number }[]).map(({ start, end }) => f.text.slice(start, end)))
      .filter(sql => /DELETE FROM entry_versions/.test(sql) && /MAX\([a-z]\.seq\)[^]*?\) - \$\{p\.add/.test(sql));
    expect(cuts.length).toBe(4);
    // Only what cuts synced versions alone does not: a sync wrote those, not the child.
    expect(cuts.filter(sql => !sql.includes("${childHistorySql(")).map(sql => sql.includes("reason <> 'mirror'"))).toEqual([true]);
  });

  it("asks, or says why not", () => {
    const all = files.map(f => f.text).join("\n");
    const found = files.flatMap(f => sites(f.file, f.text, all));
    expect(found.filter(s => s.wrong).map(s => `${s.file}:${s.line} ${s.wrong}`)).toEqual([]);
    // A statement that this test no longer sees is worse than one it complains about.
    expect(found.length).toBe(50);
  });
});
