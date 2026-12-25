import { describe, expect, it } from "vitest";
import { newPersonalKinds } from "../../src/family/detect";
import { expectLinear } from "../helpers/quick";

const kinds = (now: string, before = "") => newPersonalKinds(before, now).sort();

describe("what a child's note is looked at for", () => {
  it.each([
    "Call me on +39 333 123 4567", "+393331234567", "my cell is 212-555-0142", "(212) 555-0142", "1-212-555-0142", "+44 20 7946 0958",
    "telefono: 0612345678", "il mio cellulare è 333 1234567",
  ])("a phone number: %s", (text) => expect(kinds(text)).toEqual(["phone"]));

  it.each([
    "We live at 12 Main Street", "4b North 5th Ave, second floor", "221 Baker St.", "Abito in Via Roma 12", "piazza Dante Alighieri, 3", "corso XX Settembre 7",
    "Viale dei Mille n. 20",
  ])("a street address: %s", (text) => expect(kinds(text)).toEqual(["address"]));

  it("a card or an ID number, with the check of the shared lockers", () => {
    expect(kinds("card 4111 1111 1111 1111")).toEqual(["card"]);
    expect(kinds("IBAN DE89 3704 0044 0532 0130 00")).toContain("id_number");
    expect(kinds("card 4111 1111 1111 1111, SSN 219-09-9999").sort()).toEqual(["card", "id_number"]);
  });

  it.each([
    "", "Homework: chapter 12, page 340", "On 2026-12-23 at 18:30", "version 10.0.19045.3803", "1700000000000", "12 people in the street", "5 minutes to drive",
    "I sent it via email 3 times", "It took 20 minutes on the road", "score 21-14, 28-7", "pi is 3.14159265358979", "10 ways to cross a street", "192.168.100.200",
  ])("nothing: %s", (text) => expect(kinds(text)).toEqual([]));

  it("only what the note did not say before", () => {
    const before = "Grandma: +39 333 123 4567, Via Roma 12";
    expect(kinds(`${before}. Buy milk`, before)).toEqual([]);
    expect(kinds(`${before}. New: +39 333 765 4321`, before)).toEqual(["phone"]);
  });

  it("takes no time on a long note made to slow it down", () => {
    const say = (unit: string, size: number) => unit.repeat(size / unit.length);
    for (const unit of ["1 a ", "Via A", "+1 1 1 ", "12 Main ", "call 1 ", "9".repeat(50) + " "]) expectLinear((text) => newPersonalKinds("", text), say(unit, 32_000), say(unit, 128_000), unit);
  });
});
