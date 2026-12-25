/**
 * No text may say that only you can see My Locker: in a family, parents can open a child's, and a parent can let the
 * other parents in. The same words stand there for everybody, because a line that differs would tell a child.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

const ALONE = new RegExp([
  "only you\\b", "just you\\b", "you alone", "yours alone", "only yours", "for you only", "only they (?:can |will )?(?:see|read|open)", "nobody else", "no one else", "no other person",
  "only (?:its|the) (?:owner|author) (?:can |may )?(?:see|read|open)s?", "visible only", "only visible", "\\bprivate(?:ly)?\\b",
  "solo tu\\b", "solo tuo", "solo tua", "solo (?:per )?te\\b", "solo quella persona", "nessun altro (?:pu|ved|legg|apr)", "nessun'altra persona", "soltanto tu", "\\bprivat[oaei]\\b",
].join("|"), "i");

/** What AI apps are told not to say. */
const NOT_PROMISED = "do not promise that nobody else can see it";

/** True, and not about who can open My Locker. */
const MAY_STAY: Record<string, string> = {
  "history.footerSharedCut": "about a note in a shared locker: its history from before is shown to its author only",
  "lockers.onlyYou": "a shared locker with one person in it; whoSees() never says it of My Locker",
  "teamAdmin.createHint": "a new shared locker, with nobody else in it yet",
  "skills.switchNote": "a switch that counts for this person's own AI apps",
  "skills.useMineNote": "the same switch",
  "ownStorage.know": "what the backup never holds: the My Locker of anybody but the owner",
  "ownStorage.knowEncrypted": "the same, while the files are encrypted",
  "settingsPage.backupFiles": "advice to keep a file private",
  "settingsPage.onlyWayIn": "the only way in, about signing in",
  "settingsPage.backupDailyAbout": "a private folder at a git site",
};
const MAY_STAY_PREFIX = ["integrationsPanel.", "integrations."]; // private numbers in a message, and a calendar's secret address

function texts(node: unknown, path = ""): [string, string][] {
  if (typeof node === "string") return [[path, node]];
  return node && typeof node === "object" ? Object.entries(node).flatMap(([k, v]) => texts(v, path ? `${path}.${k}` : k)) : [];
}

const ctx: any = { console, localStorage: { getItem: () => null, setItem() {} }, navigator: { language: "en" }, document: { documentElement: {}, querySelectorAll: () => [] } };
vm.createContext(ctx);
vm.runInContext(`${read("public/js/i18n.js")}\nglobalThis.both = [I18N_EN, I18N_IT];`, ctx);
const all: [string, string][] = [...texts(ctx.both[0]), ...texts(ctx.both[1])];

const stays = (key: string) => key in MAY_STAY || MAY_STAY_PREFIX.some((p) => key.startsWith(p)) || key.startsWith("sensitive.");

describe("nothing says that only you see My Locker", () => {
  it("not in the texts of the dashboard, in either language", () => {
    expect(all.length).toBeGreaterThan(4000);
    expect(all.filter(([key, text]) => ALONE.test(text) && !stays(key))).toEqual([]);
  });

  it("every exception is still a text that needs one", () => {
    for (const key of Object.keys(MAY_STAY)) expect([key, all.some(([k, text]) => k === key && ALONE.test(text))]).toEqual([key, true]);
  });

  it("not in the words index.html has before the texts are loaded", () => {
    const said = [...read("public/index.html").matchAll(/data-i18n="([^"]+)"[^>]*>([^<]*)</g)].map((m) => [m[1], m[2]]);
    expect(said.length).toBeGreaterThan(500);
    expect(said.filter(([key, text]) => ALONE.test(text) && !stays(key))).toEqual([]);
  });

  it("not next to My Locker in the help, the README, the changelog, or what AI apps are told", () => {
    const files = ["README.md", "CHANGELOG.md", "docs/reference.md", "src/mcp/server.ts", "src/skills/present.ts",
      ...readdirSync(resolve(ROOT, "docs/help")).filter((f) => f.endsWith(".md")).map((f) => `docs/help/${f}`),
      ...readdirSync(resolve(ROOT, "AI_Instructions")).filter((f) => f.endsWith(".md")).map((f) => `AI_Instructions/${f}`)];
    const found = files.flatMap((file) => read(file).split("\n").filter((line) => line.includes("My Locker") && ALONE.test(line.replace(NOT_PROMISED, ""))).map((line) => `${file}: ${line.slice(0, 90)}`));
    // Who approves a skill; the rule between parents; a comment; a backup that never holds anybody else's; and who can open it, said in full.
    expect(found).toEqual([
      expect.stringMatching(/^CHANGELOG\.md: - Your AI app can save a skill too/),
      expect.stringMatching(/^src\/skills\/present\.ts:   \/\*\* Null when nobody else had to/),
      expect.stringMatching(/^docs\/help\/backup-and-restore\.md: \*\*What is in it:/),
      expect.stringMatching(/^docs\/help\/lockers\.md: \*\*Who can open a My Locker:/),
      expect.stringMatching(/^docs\/help\/privacy\.md: - Nobody else here can open an adult's My Locker/),
    ]);
  });
});
