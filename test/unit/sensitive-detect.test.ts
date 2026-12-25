/** Which numbers the sensitive data check finds, and the real-looking ones it leaves alone. */
import { describe, expect, it } from "vitest";
import { detectSensitive, findNewSensitive, findSensitiveInAppend, type SensitiveKind } from "../../src/secrets/sensitive";
import { expectLinear } from "../helpers/quick";

// Numbers made for testing: the card numbers a payment processor publishes, the one the Social Security Board printed on
// a pamphlet of its own, the examples of the IBAN Registry, and tax codes made up from letters that are nobody's name.
const FOUND: [SensitiveKind, string, string][] = [
  ["payment_card", "Visa", "4242424242424242"],
  ["payment_card", "Visa, in fours", "Card: 4000 0566 5566 5556, exp 12/29"],
  ["payment_card", "Mastercard, hyphens", "5555-5555-5555-4444"],
  ["payment_card", "Mastercard, 2 series", "2223003122003222"],
  ["payment_card", "Mastercard, dots", "5200.8282.8282.8210."],
  ["payment_card", "no-break spaces", "5105\u00a01051\u00a00510\u00a05100"],
  ["payment_card", "Amex", "378282246310005"],
  ["payment_card", "Amex as printed", "3714 496353 98431"],
  ["payment_card", "Discover", "pay with 6011111111111117 please"],
  ["payment_card", "Diners, 16 digits", "3056930009020004"],
  ["payment_card", "Diners, 14 digits, with a word", "Diners 36227206271667"],
  ["payment_card", "Diners as printed", "card 3622 720627 1667"],
  ["payment_card", "JCB", "3566002020360505"],
  ["payment_card", "UnionPay", "6200000000000005"],
  ["payment_card", "UnionPay, 19 digits, with a word", "UnionPay 6205500000000000004"],
  ["payment_card", "a year before it", "2024 4242 4242 4242 4242"],
  ["payment_card", "numbers on both sides", "2024 4242 4242 4242 4242 1229"],
  ["payment_card", "the security code after it", "4242 4242 4242 4242 123"],
  ["payment_card", "in the middle of seven groups", "1250 2015 4242 4242 4242 4242 2016"],
  ["payment_card", "a list of cards", "4242 4242 4242 4242 5555 5555 5555 4444 4000 0566 5566 5556"],
  ["payment_card", "a list of cards, a year before and an amount after", "2026 4242 4242 4242 4242 5555 5555 5555 4444 1250"],
  ["payment_card", "in the middle of a long row, with a card word", "visa 2015 2016 2017 4242 4242 4242 4242 2018 2019 2020"],
  ["payment_card", "called an order, but with a card word", "order 4242424242424242 visa"],
  ["payment_card", "a year before two cards", "2026 4242 4242 4242 4242 5555 5555 5555 4444"],
  ["payment_card", "a group from 9 before it", "9000 4242 4242 4242 4242"],
  ["payment_card", "the form of a parcel number, but with a wrong check digit", "9400 4242 4242 4242 4242 00"],
  ["payment_card", "the form of a parcel number, but with a card word", "card 9400 4242 4242 4242 4242 07"],
  ["payment_card", "in Markdown italics", "_4242 4242 4242 4242_ and _more_"],
  ["payment_card", "a month and a year before it", "May26 4242 4242 4242 4242"],
  ["payment_card", "in a Markdown table", "| 4242 4242 4242 4242 |"],
  ["us_ssn", "dashed", "219-09-9999"],
  ["us_ssn", "with the word, unbroken", "SSN: 219099999"],
  ["us_ssn", "with the word, spaces", "her social security number is 219 09 9999."],
  ["iban", "unbroken", "IT60X0542811101000000123456"],
  ["iban", "as printed", "IBAN IT60 X054 2811 1010 0000 0123 456"],
  ["iban", "small letters", "it60x0542811101000000123456"],
  ["iban", "United Kingdom", "GB29NWBK60161331926819"],
  ["iban", "Germany, as printed, text after it", "DE89 3704 0044 0532 0130 00 by Friday"],
  ["iban", "Norway, the shortest", "NO9386011117947"],
  ["codice_fiscale", "plain", "XQZWKJ80A01H501H"],
  ["codice_fiscale", "small letters, spaces", "xqz wkj 80a01 h501h"],
  ["codice_fiscale", "last digit turned into a letter", "XQZWKJ80A01H50MZ"],
];

const LEFT_ALONE: [string, string][] = [
  ["order number", "Order 1002345678901234"],
  ["order number that passes the card check", "order no. 4242424242424242"],
  ["16 digits that fail the check digit", "4242424242424241"],
  ["16 digits with a prefix no card has", "1234567890123452"],
  ["phone numbers", "+1 415 555 2671, (415) 555-2671, 415-555-2671, +39 06 6982 1234, 0044 20 7946 0958"],
  ["UPS", "1Z999AA10123456784"],
  ["USPS, in fours", "9400 1000 0000 0000 0000 00"],
  ["USPS, with a card's digits in it", "9400 4242 4242 4242 4242 07"],
  ["USPS, the example in its guide", "9212 3912 3456 7812 3456 70"],
  ["years and small amounts", "2015 2016 2017 2018 2019 2020 2021 2022 2023 2024 2025 2026 1250 1310 1405 1290"],
  ["one card in the middle of a long row of figures", "2015 2016 2017 2018 4242 4242 4242 4242 2019 2020 2021 2022"],
  ["a card and a row of figures", "4242 4242 4242 4242 1111 2222 3333 4444"],
  ["USPS, unbroken", "9400100000000000000000"],
  ["FedEx", "FedEx 449044304137821"],
  ["DHL", "JD014600003828392837"],
  ["UUIDs", "550e8400-e29b-41d4-a716-446655440000 f47ac10b-58cc-4372-a567-0e02b2c3d479"],
  ["a UUID of digits only", "42424242-4242-4242-8242-424242424242"],
  ["times", "1766491200 1766491200123 1766491200123456 1766491200123456789 20261223120000 2026-12-23T12:00:00.000Z"],
  ["dates", "2026-12-23, 23.12.2026, 12/23/26, 2023 2024 2025 2026"],
  ["ISBN", "ISBN 978-3-16-148410-0, 9780306406157, 0-306-40615-2"],
  ["EAN on a product", "4006381333931"],
  ["git hashes", "3f786850e387550fdab836ed7e6dc881de23001b 89e6c98d92887913cadf06b2adb97f26cde4849b"],
  ["a hash that holds a card number", "ab4242424242424242cd"],
  ["snowflake IDs", "4611686018427387904 175928847299117063"],
  ["IMEI", "IMEI 356938035643809"],
  ["a decimal number", "0.4242424242424242 and 3.14159265358979"],
  ["a number in a web address", "https://example.com/orders/4242424242424242"],
  ["IP and MAC addresses", "192.168.100.200 10.0.0.1 00:1A:2B:3C:4D:5E"],
  ["amounts", "4,242,424,242,424,242 and 1.000.000,00"],
  ["SSN areas never given out", "000-12-3456 666-12-3456 987-65-4320"],
  ["SSN with an empty group or serial", "219-00-9999 219-09-0000"],
  ["nine digits without the word", "219099999 and 219 09 9999"],
  ["part of a longer number", "1219-09-9999 219-09-99991 219-09-9999-1"],
  ["IBAN with a wrong digit", "IT60X0542811101000000123457"],
  ["IBAN of the wrong length", "GB29NWBK6016133192681"],
  ["words that begin like an IBAN", "IT60 people came, DE89 is a part number"],
  ["VAT number", "IT12345678901 DE123456789"],
  ["codice fiscale with a wrong check letter", "XQZWKJ80A01H501A"],
  ["codice fiscale with day 32", "XQZWKJ80A32H501P"],
  ["codice fiscale with a month that is not used", "XQZWKJ80F01H501T"],
  ["16 letters", "INTERNATIONALIZE ABCDEFGHIJKLMNOP"],
  ["coordinates", "41.902782, 12.496366"],
  ["version and build", "v2.1.207 build 20261223.4242"],
];

describe("sensitive data", () => {
  it.each(FOUND)("finds %s: %s", (kind, _name, text) => {
    expect(detectSensitive(text)).toBe(kind);
    expect(detectSensitive(`Note for the team.\n- ${text}\nThanks`)).toBe(kind);
  });
  it.each(LEFT_ALONE)("leaves alone: %s", (_name, text) => {
    expect(detectSensitive(text)).toBeNull();
    expect(detectSensitive(`Note for the team.\n- ${text}\nThanks`)).toBeNull();
  });

  // Known limit: 4-digit figures side by side with only a space between them look like a list of cards, and 1 in 10 of any
  // digits passes the check digit. A table with | or tabs, and figures of other lengths, are left alone.
  it.each([[4, 0.04], [7, 0.13], [8, 0.1], [12, 0.02], [20, 0.005]])("a row of %i figures in fours is seldom taken for a card", (length, most) => {
    let seed = 7, hits = 0;
    const figure = () => 1000 + ((seed = (seed * 48271) % 2147483647) % 9000);
    for (let i = 0; i < 4000; i++) if (detectSensitive(Array.from({ length }, figure).join(" "))) hits++;
    expect(hits / 4000).toBeLessThan(most);
    expect(detectSensitive("| 4242 | 4242 | 4242 | 4242 |\n4242\t4242\t4242\t4242")).toBeNull();
  });

  it("counts only a number the note does not have yet", () => {
    const old = "Card 4242 4242 4242 4242";
    expect(findNewSensitive([old], "Card 4242424242424242, renewed")).toBeNull();
    expect(findNewSensitive([old], "Card 5555 5555 5555 4444")).toBe("payment_card");
    expect(findNewSensitive([old], ["tag", "219-09-9999"], undefined, 7)).toBe("us_ssn");
  });

  const HEAD = "\n\n[Update Dec 23, 2026]: ";
  it.each([
    ["a card in two halves", "Card 4242 4242", "4242 4242"],
    ["a card split inside a group", "Card 424242", "4242424242"],
    ["the word in the note, the digits after", "Her SSN is", "219099999"],
    ["an IBAN", "IT60 X054 2811 ", "1010 0000 0123 456"],
    ["a card over three saves", `4242 4242${HEAD}4242`, "4242"],
  ])("append: %s", (_name, existing, addition) => {
    expect(findSensitiveInAppend(existing, HEAD + addition)).not.toBeNull();
  });
  it("append: what is in the note already does not stop an unrelated addition", () => {
    expect(findSensitiveInAppend("Card 4242 4242 4242 4242", `${HEAD}renewed in May`)).toBeNull();
    expect(findSensitiveInAppend("Paid 4242", `${HEAD}and 4242 more`)).toBeNull();
  });

  it("the time grows with the text only", () => {
    const fill = (unit: string, kb: number) => unit.repeat(Math.ceil((kb * 1024) / unit.length)).slice(0, kb * 1024);
    for (const unit of ["4", "4 ", "4242 ", "4242 4242 4242 424 ", "42424242424241 ", "4242-", "219-09-", "219 09 9998 ", "IT60 ", "IT60X054", "GB29NWBK60161331926818 ", "XQZWKJ80A01H501A ", "ABC DEF ", "://4242424242424242", "ssn "]) {
      expectLinear(detectSensitive, fill(unit, 8), fill(unit, 32), JSON.stringify(unit), 150);
    }
  });
});
