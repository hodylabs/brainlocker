import { describe, expect, it } from "vitest";
import { covers, parseAddress, parseRange, show } from "../../src/networks/address";

const range = (text: string) => { const r = parseRange(text); return r && show(r); };
const inside = (r: string, a: string) => covers(parseRange(r)!, parseAddress(a)!);

describe("addresses and ranges", () => {
  it("are kept in one way of writing", () => {
    for (const [written, kept] of [
      ["203.0.113.5", "203.0.113.5"], ["203.0.113.5/32", "203.0.113.5"], ["203.0.113.77/24", "203.0.113.0/24"], ["128.1.2.3/1", "128.0.0.0/1"], ["10.0.0.0/0", "0.0.0.0/0"],
      ["2001:DB8:0:0:0:0:0:1", "2001:db8::1"], ["2001:db8::1/128", "2001:db8::1"], ["2001:db8:1:2:3:4:5:6/64", "2001:db8:1:2::/64"], ["2001:db8:ffff::/33", "2001:db8:8000::/33"], ["::/0", "::/0"], ["::1", "::1"], ["1::", "1::"],
      ["::ffff:203.0.113.5", "203.0.113.5"], ["::ffff:cb00:7105", "203.0.113.5"], ["0:0:0:0:0:ffff:203.0.113.5", "203.0.113.5"], ["::ffff:203.0.113.5/120", "203.0.113.0/24"], ["::ffff:0:0/96", "0.0.0.0/0"],
      ["64:ff9b::192.0.2.1", "64:ff9b::c000:201"],
    ]) expect([written, range(written!)]).toEqual([written, kept]);
  });

  it("are refused when they can be read in two ways or not at all", () => {
    for (const bad of [
      "", " ", "/", "/24", "203.0.113", "203.0.113.5.6", "203.0.113.256", "203.0.113.05", "0x7f.0.0.1", "2130706433", "203.0.113.5/33", "203.0.113.5/-1", "203.0.113.5/08", "203.0.113.5/", "203.0.113.5/24/1", "203.0.113.5/2 4",
      "::ffff:203.0.113.5/95", "2001:db8::1::2", "2001:db8", ":::", "1:2:3:4:5:6:7:8:9", "1:2:3:4:5:6:7::8", "1:2:3:4:5:6:7:8::", "12345::", "g::1", "fe80::1%eth0", "[::1]", "2001:db8::/129", "::ffff:1.2.3", "::1.2.3.4.5", "localhost", "*",
    ]) expect([bad, parseRange(bad)]).toEqual([bad, null]);
    expect(parseAddress("203.0.113.5, 10.0.0.1")).toBeNull();
  });

  it("a range covers its first and last address and its own kind only", () => {
    for (const [r, a, yes] of [
      ["203.0.113.0/24", "203.0.113.0", true], ["203.0.113.0/24", "203.0.113.255", true], ["203.0.113.0/24", "203.0.114.0", false], ["203.0.113.0/24", "203.0.112.255", false],
      ["203.0.113.0/24", "::ffff:203.0.113.9", true], ["::ffff:203.0.113.0/120", "203.0.113.9", true], ["2001:db8::/64", "2001:db8::ffff:1", true], ["2001:db8::/64", "2001:db8:0:1::1", false],
      ["::/1", "1.2.3.4", false], ["0.0.0.0/1", "::1", false], ["203.0.113.5", "203.0.113.5", true], ["203.0.113.5", "203.0.113.6", false],
    ] as const) expect([r, a, inside(r, a)]).toEqual([r, a, yes]);
  });
});
