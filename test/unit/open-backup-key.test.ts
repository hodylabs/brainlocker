/** The question for the key in scripts/open-backup.mjs: at a terminal nobody sees what is typed, and the terminal comes back as it was. */
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { askKey } from "../../scripts/open-backup.mjs";

const KEY = "8f1c02d97ab35e6640d8c7f3a1925b0e6dc4381f97ea52b08b6c2dfe03714a95";
function terminal(isTTY = true) {
  const raw: boolean[] = [], shown: string[] = [];
  const input = Object.assign(new PassThrough(), { isTTY, setRawMode: (on: boolean) => { raw.push(on); } });
  const output = new PassThrough();
  output.on("data", (text) => shown.push(String(text)));
  return { input, raw, shown: () => shown.join(""), asked: askKey(input as any, output as any) };
}

describe("the key of an encrypted backup", () => {
  it("is not shown while it is typed", async () => {
    const t = terminal();
    t.input.write(`${KEY}\r`);
    expect(await t.asked).toBe(KEY);
    expect(t.shown()).toBe("Key (it is not shown): \n");
    expect(t.raw).toEqual([true, false]);
  });

  it.each([["Ctrl+C", "\x03"], ["Ctrl+D", "\x04"]])("%s ends the question and gives the terminal back", async (_, pressed) => {
    const t = terminal();
    t.input.write(pressed === "\x03" ? `8f1c${pressed}` : pressed);
    await expect(t.asked).rejects.toThrow("No key was given");
    expect(t.shown()).not.toContain("8f1c");
    expect(t.raw).toEqual([true, false]);
  });

  it("can come from another program, and an end without one is said", async () => {
    const piped = terminal(false), empty = terminal(false);
    piped.input.end(`${KEY}\n`);
    empty.input.end();
    expect(await piped.asked).toBe(KEY);
    await expect(empty.asked).rejects.toThrow("No key was given");
  });
});
