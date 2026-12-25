/** Characters an approver cannot see: which texts are refused for them, and which are shown with a count. */
import { describe, expect, it } from "vitest";
import { findUnseen } from "../../src/approvals/unseen";
import { expectLinear } from "../helpers/quick";

const cp = (...codes: number[]) => String.fromCodePoint(...codes);
const spread = (hidden: number[], every = "a") => hidden.map(c => every + cp(c)).join("");

describe("findUnseen", () => {
  it.each<[string, string]>([
    ["variation selectors between letters", spread([0xfe00, 0xfe01, 0xfe02, 0xfe03])],
    ["emoji selectors after digits and letters", spread([0xfe0f, 0xfe0f, 0xfe0e, 0xfe0f], "1")],
    ["zero-width characters between letters", spread([0x200b, 0x200c, 0x200d, 0x2060])],
    ["a run of LRM", `a${cp(...Array(8).fill(0x200e))}b`],
    ["a run of RLM and ALM", `a${cp(0x200f, 0x200f, 0x61c, 0x61c)}b`],
    ["Hangul fillers and a Mongolian separator", `a${cp(0xffa0)}b${cp(0x3164)}c${cp(0x115f)}d${cp(0x180e)}`],
    ["one tag character", `lunch${cp(0xe0041)}`],
    ["one direction override", `a${cp(0x202e)}b`],
    ["one direction isolate", `a${cp(0x2066)}b`],
    ["one supplementary selector", `a${cp(0xe0100)}`],
    ["a flag that is not one of the three", `${cp(0x1f3f4, 0xe0075, 0xe0073, 0xe007f)}`],
    ["a control character", "a\u0001b"],
    ["a next-line control", "a\u0085b"],
    ["an annotation mark", "a\uFFF9b"],
    ["a private use character", "a\uE000b"],
    ["a run of blank Braille", `a${"\u2800".repeat(4)}b`],
    ["too many for a Persian text", `${"سلام".repeat(5)}${cp(...Array(5).fill(0x200c))}`],
    ["too many for a Thai text", `${"กรุงเทพ".repeat(3)}${cp(...Array(5).fill(0x200b))}`],
  ])("refuses %s", (_name, text) => {
    expect(findUnseen([text]).refused).toBe(true);
    // Anywhere in the text, and in any of the published texts.
    expect(findUnseen(["plain", `${"words ".repeat(20_000)}${text}`]).refused).toBe(true);
  });

  it("adds up what is spread over several texts", () => {
    expect(findUnseen(["a\u200Bb", "a\u200Bb", "a\u200Bb", "a\u200Bb"]).refused).toBe(true);
  });

  it.each<[string, string]>([
    ["a note with emoji", "Site visit ☀\uFE0F with the team 👨\u200D👩\u200D👧\u200D👦 👩🏽\u200D💻 ❤\uFE0F 1\uFE0F\u20E3 🏳\uFE0F\u200D🌈, done ✔\uFE0E"],
    ["the three subdivision flags", [0x65, 0x73, 0x77].map(a => cp(0x1f3f4, 0xe0067, 0xe0062, 0xe0000 + a, ...(a === 0x65 ? [0xe006e, 0xe0067] : a === 0x73 ? [0xe0063, 0xe0074] : [0xe006c, 0xe0073]), 0xe007f)).join(" ")],
    ["Arabic number signs", "\u0600\u0661 \u06DD \u08E2 \u{110BD}"],
    ["text with tabs and line breaks", "a\tb\r\nc"],
    ["plain text", "The structural grid is 30 ft. Città, naïve, 東京"],
  ])("finds nothing in %s", (_name, text) => expect(findUnseen([text])).toEqual({ refused: false, count: 0, at: [[]] }));

  it.each<[string, string]>([
    ["one-word Persian", "می\u200Cشود"],
    ["Persian", "می\u200Cخواهم کتاب\u200Cها را به دفتر بیاورم و نقشه\u200Cهای جدید را ببینم، چون جلسه فردا برگزار می\u200Cشود و همه باید آماده باشند"],
    ["Hindi", "क्\u200Dया हम कल की बैठक में नए नक्शे देख सकते हैं? सभी को समय पर पहुँचना चाहिए और श्री\u200Cमान से बात करनी चाहिए"],
  ])("lets a %s note through and counts what does not show", (_name, text) => {
    const found = findUnseen([text]);
    expect(found.refused).toBe(false);
    expect(found.count).toBeGreaterThan(0);
  });

  it("counts an allowed one and says where it is", () => {
    expect(findUnseen(["ab\u200Bc ❤\uFE0F \u200E", "tag"])).toEqual({ refused: false, count: 2, at: [[2, 8], []] });
  });

  it("counts what Word and a terminal paste, and one blank Braille cell, without refusing them", () => {
    expect(findUnseen(["a\u000Bb\fc\u2800"])).toEqual({ refused: false, count: 3, at: [[1, 3, 5]] });
  });

  it.each([["Persian", "سلام", 0x200c], ["Thai", "กรุงเ", 0x200b], ["Lao", "ສະບາຍ", 0x200b]])("allows one for every 5 letters in %s, and not one more", (_name, word, joiner) => {
    const note = word.repeat(20);
    const limit = Math.floor([...note].length / 5);
    expect(findUnseen([note + cp(joiner).repeat(limit)])).toMatchObject({ refused: false, count: limit });
    expect(findUnseen([note + cp(joiner).repeat(limit + 1)]).refused).toBe(true);
  });

  it("counts soft hyphens, however many, and never refuses them or takes them out of the allowance", () => {
    expect(findUnseen([`hy\u00ADphen${"a\u00AD".repeat(9)}`])).toMatchObject({ refused: false, count: 10 });
    expect(findUnseen([`${"a\u00AD".repeat(9)}b\u200Bc\u200Bd\u200B`])).toMatchObject({ refused: false, count: 12 });
  });

  it("counts unassigned code points, however many, and never refuses them: they may be newer than this runtime", () => {
    expect(findUnseen(["\u{1FBFF}".repeat(5)])).toMatchObject({ refused: false, count: 5 });
  });

  it("is quick on 128 KB of the worst kind", () => {
    for (const unit of ["👩🏽\u200D", "a\u200B", "1\uFE0F", "می\u200C"]) {
      const times = Math.floor(131_072 / new TextEncoder().encode(unit).length);
      expectLinear((text) => findUnseen([text]), unit.repeat(times / 4), unit.repeat(times), JSON.stringify(unit), 500);
    }
  });
});
