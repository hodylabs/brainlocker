/** Web addresses in notes as links (public/js/clickable-links.js). Off by default, and never a link that hides where it goes. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../..", path), "utf8");
const HTML = read("public/index.html");
const SOURCE = read("public/js/clickable-links.js");

function load(stored?: string) {
  const store = new Map(stored === undefined ? [] : [["sb_clickable_links", stored]]);
  const listeners: Record<string, () => void> = {};
  const view = { innerHTML: "", textContent: "" };
  const toggle = { checked: false, addEventListener: (kind: string, fn: () => void) => { listeners[kind] = fn; } };
  const cards: any[] = [];
  const ctx: any = {
    URL, localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) },
    document: { getElementById: (id: string) => ({ "view-content-text": view, "clickable-links-on": toggle })[id] ?? null, querySelectorAll: () => cards },
  };
  vm.createContext(ctx);
  vm.runInContext(read("public/utils.js"), ctx);
  vm.runInContext(SOURCE, ctx);
  const card = () => {
    const made: any = { links: "", querySelector: (what: string) => what === ".card-links"
      ? made.links ? { remove: () => { made.links = ""; } } : null
      : { insertAdjacentHTML: (_where: string, html: string) => { made.links = html; } } };
    cards.push(made);
    return made;
  };
  const press = (on: boolean) => { toggle.checked = on; listeners.change(); };
  return { ctx, store, view, toggle, card, press };
}
const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [m[1], m[2]]);
const linksIn = (text: string) => links(load().ctx.textWithLinks(text));

describe("the switch", () => {
  it("is off until somebody turns it on, and then a note reads as before", () => {
    const { ctx, view, toggle, card } = load();
    const made = card();
    ctx.showNoteText("See https://example.com/a");
    ctx.showCardLinks(made, "See https://example.com/a");
    expect([toggle.checked, view.textContent, view.innerHTML, made.links]).toEqual([false, "See https://example.com/a", "", ""]);
  });

  it("changes the open note and the cards at once, both ways, and is remembered", () => {
    const { ctx, store, view, card, press } = load();
    const made = card();
    ctx.showNoteText("See https://example.com");
    ctx.showCardLinks(made, "See https://example.com");
    press(true);
    expect([store.get("sb_clickable_links"), links(view.innerHTML), links(made.links)]).toEqual(["1", [["https://example.com/", "https://example.com/"]], [["https://example.com/", "https://example.com/"]]]);
    press(false);
    expect([store.get("sb_clickable_links"), view.textContent, made.links]).toEqual(["0", "See https://example.com", ""]);
    expect(load("1").toggle.checked).toBe(true);
  });

  it("has a name and no script in the page, which the page policy would not run", () => {
    const input = /<input[^>]*id="clickable-links-on"[^>]*>/.exec(HTML)![0];
    expect(input).toContain('aria-labelledby="clickable-links-label"');
    expect(input).not.toMatch(/\son\w+=/);
    expect(SOURCE).not.toMatch(/\son\w+=["']/);
    expect(HTML.indexOf("js/clickable-links.js")).toBeGreaterThan(-1);
    expect(HTML.indexOf("js/recall.js")).toBeGreaterThan(HTML.indexOf("js/clickable-links.js"));
  });
});

describe("what becomes a link", () => {
  it("opens in a new tab that knows nothing of this one", () => {
    expect(load().ctx.textWithLinks("https://example.com/a")).toContain('target="_blank" rel="noopener noreferrer"');
  });

  it("is http and https only", () => {
    for (const text of ["javascript:alert(1)", "data:text/html,x", "file:///etc/hosts", "ftp://example.com", "javascript:https", "www.example.com"]) expect([text, linksIn(text)]).toEqual([text, []]);
  });

  it("leaves the sentence around an address alone", () => {
    const at = (text: string) => linksIn(text).map(([href]) => href);
    expect(at("(see https://example.com/a).")).toEqual(["https://example.com/a"]);
    expect(at("https://en.wikipedia.org/wiki/Pipe_(shape), https://example.com/b?x[]=1&y=2!")).toEqual(["https://en.wikipedia.org/wiki/Pipe_(shape)", "https://example.com/b?x[]=1&amp;y=2"]);
    expect(at("**https://example.com/a**")).toEqual(["https://example.com/a"]);
    expect(at("[https://[::1]], https://[2001:db8::1]. https://[::1]:8443/a]")).toEqual(["https://[::1]/", "https://[2001:db8::1]/", "https://[::1]:8443/a"]);
  });

  it("keeps every other character of the note as text", () => {
    expect(load().ctx.textWithLinks('<img src=x onerror=alert(1)> https://example.com/a"onmouseover=alert(1) & more'))
      .toMatch(/^&lt;img src=x onerror=alert\(1\)&gt; <a [^>]*>https:\/\/example\.com\/a<\/a>&quot;onmouseover=alert\(1\) &amp; more$/);
  });
});

describe("a long note", () => {
  /** A text that counts how many characters are looked at or copied. */
  const counted = (text: string) => {
    const work = { n: 0 };
    const wrap = (s: string): any => new Proxy({}, { get: (_t, key) => {
      if (key === "length") return s.length;
      if (typeof key === "string" && /^\d+$/.test(key)) { work.n++; return s[Number(key)]; }
      return (...args: any[]) => {
        const out = (s as any)[key](...args);
        work.n += key === "slice" ? out.length : s.length;
        return typeof out === "string" && out.length > 1 ? wrap(out) : out;
      };
    } });
    return { work, text: wrap(text) };
  };

  it("takes the marks off an address in work that grows with its length and no faster", () => {
    const cost = (n: number) => { const c = counted(`https://a.example/${")".repeat(n)}`); load().ctx.trimAddress(c.text); return c.work.n; };
    expect(cost(4000)).toBeGreaterThan(4000);
    expect(cost(16_000)).toBeLessThan(5 * cost(4000));
  });

  it("leaves an address of more than 2,000 characters as text, whatever comes after it", () => {
    const at = (n: number) => `https://a.example/${"x".repeat(n - 18)}`;
    expect(linksIn(`${at(2000)}${")".repeat(500)} b`)).toEqual([[at(2000), at(2000)]]);
    const long = `${at(2001)} b https://b.example/`;
    expect(linksIn(long)).toEqual([["https://b.example/", "https://b.example/"]]);
    expect(load().ctx.textWithLinks(long).startsWith(`${at(2001)} b `)).toBe(true);
  });

  it("reads no more addresses for a card than it shows", () => {
    const { ctx, card } = load("1");
    let read = 0;
    ctx.URL = class extends URL { constructor(raw: string) { super(raw); read++; } };
    ctx.showCardLinks(card(), Array.from({ length: 5000 }, (_, i) => `https://a.example/${i}`).join(" "));
    expect(read).toBe(3);
  });
});

describe("a link never hides where it goes", () => {
  it("opens an address with a backslash in it as it is written", () => {
    expect(linksIn("https://example.com/?q=a\\b")).toEqual([["https://example.com/?q=a\\b", "https://example.com/?q=a\\b"]]);
  });

  it("says exactly what it opens, whatever a note calls it", () => {
    for (const text of ["[your bank](https://other.example/a)", "[https://bank.example](https://other.example/a)", "https:\/\/bank.example\\@other.example/a", "HTTPS://Example.COM/A"]) {
      const found = linksIn(text);
      expect(found.length).toBeGreaterThan(0);
      for (const [href, shown] of found) expect(shown).toBe(href);
    }
    expect(linksIn("[https://bank.example](https://other.example/a)").map(([href]) => href)).toEqual(["https://bank.example/", "https://other.example/a"]);
    // A browser reads a backslash as a slash, so this one opens the bank, and says so.
    expect(linksIn("https://bank.example\\@other.example/a")).toEqual([["https://bank.example/@other.example/a", "https://bank.example/@other.example/a"]]);
  });

  it("does not open an address with a user name or a password in it", () => {
    for (const text of ["https://bank.example@other.example/", "https://bank.example:443@other.example", "https://:x@other.example"]) expect([text, linksIn(text)]).toEqual([text, []]);
  });

  it("shows letters that only look Latin, and characters nobody can see", () => {
    expect(linksIn("https://b\u0430nk.example/")).toEqual([["https://xn--bnk-6cd.example/", "https://xn--bnk-6cd.example/"]]);
    const [[href, shown]] = linksIn("https://example.com/\u202Egpj.exe\u200B");
    expect([href, shown]).toEqual(["https://example.com/%E2%80%AEgpj.exe%E2%80%8B", "https://example.com/%E2%80%AEgpj.exe%E2%80%8B"]);
    expect(read("public/css/main.css")).toMatch(/\.note-link \{[^}]*direction: ltr;[^}]*unicode-bidi: isolate;/);
  });

  it("cuts a long address on a card only after the whole name of the site", () => {
    const { ctx, card } = load("1");
    const host = `https://${"bank.example.".repeat(12)}other.example`;
    const made = card();
    ctx.showCardLinks(made, `${host}/${"a".repeat(300)} https://example.com/${"b".repeat(300)} https://c.example https://c.example https://d.example`);
    const shown = links(made.links).map(([, text]) => text);
    expect(shown).toHaveLength(3);
    expect(shown[0]).toBe(`${host}/…`);
    expect([shown[1].length, shown[1].endsWith("…"), shown[2]]).toEqual([101, true, "https://c.example/"]);
  });
});
