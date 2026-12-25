/** The policy a browser gets with the dashboard: public/_headers. The Worker's own pages send theirs (src/oauth/pages.ts). */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PASSKEY_PAGE_HEADERS } from "../../src/passkeys/pages";
import { SIGN_IN_HEADERS } from "../../src/oauth/pages";

const PUBLIC = resolve(import.meta.dirname, "../../public");
const RULES = readFileSync(resolve(PUBLIC, "_headers"), "utf8");
const line = RULES.split("\n").find((l) => /^\s+Content-Security-Policy:/.test(l)) ?? "";
const parse = (policy: string) => Object.fromEntries(policy.split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
const policy = parse(line.replace(/^\s+Content-Security-Policy:/, ""));

describe("the policy of the dashboard", () => {
  it("is on every file, in one line Cloudflare takes", () => {
    expect(RULES.split("\n").filter((l) => /^\S/.test(l) && !l.startsWith("#"))).toEqual(["/*"]);
    expect([line.length > 0, line.length < 2000]).toEqual([true, true]);
  });

  it("runs only the scripts of this address", () => {
    expect([policy["default-src"], policy["script-src"], policy["base-uri"], policy["object-src"]]).toEqual([["'none'"], ["'self'"], ["'none'"], undefined]);
    expect(Object.keys(policy)).not.toContain("script-src-attr");
  });

  it("is in no other page, and sends forms nowhere else", () => {
    expect([policy["frame-ancestors"], policy["form-action"]]).toEqual([["'none'"], ["'self'"]]);
  });

  it("connects only to this address and to the two places at GitHub that say what is new", () => {
    const [self, ...rest] = policy["connect-src"];
    expect(self).toBe("'self'");
    const js = readdirSync(resolve(PUBLIC, "js")).map((f) => readFileSync(resolve(PUBLIC, "js", f), "utf8")).join("\n");
    const banner = /UPDATE_BANNER_SOURCE = '([^']+)'/.exec(js)![1], repo = /SB_REPO = '([^']+)'/.exec(js)![1];
    expect(rest).toEqual([banner, `https://api.github.com/repos/${repo}/releases/latest`]);
  });
});

describe("the pages the Worker makes", () => {
  it.each([["sign-in", SIGN_IN_HEADERS], ["passkey", PASSKEY_PAGE_HEADERS]])("%s: no script in the page, no frame", (_name, headers) => {
    const own = parse(headers["Content-Security-Policy"]);
    expect([own["default-src"], own["frame-ancestors"], own["base-uri"]]).toEqual([["'none'"], ["'none'"], ["'none'"]]);
    expect((own["script-src"] ?? []).filter((v) => v !== "'self'")).toEqual([]);
  });
});
