import { describe, expect, it } from "vitest";
import {
  buildQueryProfile,
  edgeIntentCompatibility,
  DEFAULT_EMBEDDING_QUERY_MODE,
  embeddingInput,
  subjectMentions,
  withoutNowWords,
} from "../../src/recall/query-profile";

describe("recall query profile", () => {
  it.each([
    ["why did the backend change", "causal"],
    ["what happened before the launch", "chronology"],
    ["what is the current archive direction", "current"],
    ["quartz archive architecture", "direct"],
    ["who runs the archive right now", "current"],
    ["how is the archive doing today", "current"],
    ["what is happening with the archive at the moment", "current"],
    ["is the archive currently open", "current"],
    ["a che punto è l'archivio in questo momento", "current"],
    ["qual è lo stato attuale dell'archivio", "current"],
    ["chi segue l'archivio adesso", "current"],
    ["come va oggi l'archivio", "current"],
    ["dove siamo ora con l'archivio", "current"],
    ["a che ora apre l'archivio", "direct"],
  ] as const)("classifies %s", (query, intent) => {
    expect(buildQueryProfile(query, { query: "backend platform", df: null, total: null, distillSource: "shortcut" }).intent).toBe(intent);
  });

  it.each([
    ["who runs the archive right now, current status", "who runs the archive ,"],
    ["explain the #now policy now.", "explain the #now policy ."],
    ["what do now.json, src/today and @now hold today?", "what do now.json, src/today and @now hold ?"],
    ["qual è lo stato attuale dell'archivio adesso", "qual è lo dell'archivio"],
    ["what is the current supplier", "what is the current supplier"],
    ["when is Ora's birthday", "when is Ora's birthday"],
    ["right now", "right now"],
  ])("takes the words that only say now out of the search terms: %s", (query, terms) => {
    expect(withoutNowWords(query)).toBe(terms);
  });

  it.each([
    ["explain #latest policy", false, "direct"],
    ["explain #current policy", false, "direct"],
    ["what does latest.json hold", false, "direct"],
    ["who wrote src/current", false, "direct"],
    ["ask @newest for the key", false, "direct"],
    ["explain the latest policy", true, "current"],
    ["what is the latest?", true, "current"],
  ] as const)("a name is not a question for the newest state: %s", (query, newest, intent) => {
    const profile = buildQueryProfile(query, { query, df: null, total: null, distillSource: "shortcut" });
    expect([profile.newest, profile.intent]).toEqual([newest, intent]);
  });

  it("searches for a name that has now in it", () => {
    const query = "explain the #now policy now";
    expect(buildQueryProfile(query, { query, df: null, total: null, distillSource: "shortcut" }).evidenceTokens).toEqual(["explain", "#now", "policy"]);
  });

  it("keeps semantic and lexical representations separate", () => {
    const profile = buildQueryProfile(
      "why did we change the quartz ledger direction",
      { query: "quartz ledger", df: null, total: null, distillSource: "shortcut" },
    );
    expect(profile.semanticQuery).toBe("why did we change the quartz ledger direction");
    expect(profile.lexicalQuery).toBe("quartz ledger");
    expect(profile.evidenceTokens).toEqual(["change", "quartz", "ledger", "direction"]);
    expect(embeddingInput(profile, "distilled")).toBe("quartz ledger");
    expect(embeddingInput(profile, "semantic")).toBe(profile.semanticQuery);
    expect(embeddingInput(profile, "hybrid")).toBe(
      "why did we change the quartz ledger direction quartz ledger",
    );
  });

  it.each([
    ["who fixes the boiler at the lake house", "boiler lake", "who fixes the boiler at the lake house"],
    ["what is my blood type right now", "blood type", "what is my blood type"],
    // How things stand: the rarest words name the subject, the rest is closer to notes that talk about status.
    ["what is the latest on the boiler repair", "boiler repair", "boiler repair"],
  ])("searches by meaning with the question itself, unless it asks how things stand: %s", (query, rare, expected) => {
    expect(embeddingInput(buildQueryProfile(query, { query: rare, df: null, total: null, distillSource: "shortcut" }), DEFAULT_EMBEDDING_QUERY_MODE)).toBe(expected);
  });

  it("bounds full cleaned-query evidence tokens deterministically", () => {
    const query = Array.from({ length: 20 }, (_, index) => `signal${index}`).join(" ");

    expect(buildQueryProfile(query, { query: "signal19 signal18 signal17", df: null, total: null, distillSource: "shortcut" }).evidenceTokens)
      .toEqual(Array.from({ length: 16 }, (_, index) => `signal${index}`));
  });

  it("keeps distilled terms first and adds rarer full-query anchors", () => {
    const df = new Map([
      ["quartz", 90], ["ledger", 4], ["support", 8], ["protocol", 12],
    ]);
    const profile = buildQueryProfile(
      "why did the quartz ledger change for support protocol",
      { query: "ledger", df, total: 100, distillSource: "like" },
    );

    expect(profile.retrievalTokens).toEqual(["ledger", "support", "protocol", "quartz", "change"]);
  });

  it("preserves identifier-shaped anchors within the existing token cap", () => {
    const query = "why issue #311 changed v2.3.2 "
      + Array.from({ length: 30 }, (_, index) => `signal${index}`).join(" ");
    const tokens = buildQueryProfile(query, { query: "changed", df: null, total: null, distillSource: "shortcut" }).retrievalTokens;

    expect(tokens).toEqual(expect.arrayContaining(["#311", "v2.3.2"]));
    expect(tokens).toHaveLength(16);
  });

  it("retains underscored and percent-bearing anchors without fabricating stripped variants", () => {
    const query = "why ERR_TLS_90412 DATABASE_URL 50%_off "
      + Array.from({ length: 20 }, (_, index) => `signal${index}`).join(" ");
    const profile = buildQueryProfile(query, { query: "signal0", df: null, total: null, distillSource: "shortcut" });
    expect(profile.retrievalTokens.slice(0, 4)).toEqual(["signal0", "err_tls_90412", "database_url", "50%_off"]);
    expect(profile.retrievalTokens).not.toEqual(expect.arrayContaining(["errtls90412", "databaseurl", "50off"]));
  });

  it("uses bounded deterministic variants without replacing original evidence", () => {
    const tokens = buildQueryProfile(
      "Did North Harbor teams review launch-plans on June 3?",
      { query: "review", df: null, total: null, distillSource: "shortcut" },
    ).retrievalTokens;

    expect(tokens.slice(0, 6)).toEqual(["review", "launch-plans", "north", "harbor", "teams", "june"]);
    expect(tokens).toEqual(expect.arrayContaining([
      "launchplans", "launch", "plans", "nh", "june 3", "team", "plan",
    ]));
    expect(tokens.length).toBeLessThanOrEqual(16);
  });

  it("never lets variants displace the capped original token set", () => {
    const query = Array.from({ length: 20 }, (_, index) => `records${index}`).join(" ");
    const tokens = buildQueryProfile(query, { query: "records19", df: null, total: null, distillSource: "shortcut" }).retrievalTokens;

    expect(tokens).toHaveLength(16);
    expect(tokens[0]).toBe("records19");
    expect(tokens).not.toContain("record19");
  });

  it("uses edge types as soft intent compatibility", () => {
    expect(edgeIntentCompatibility("causal", "caused_by")).toBeGreaterThan(
      edgeIntentCompatibility("causal", "relates_to"),
    );
    expect(edgeIntentCompatibility("chronology", "follows")).toBeGreaterThan(
      edgeIntentCompatibility("chronology", "relates_to"),
    );
    expect(edgeIntentCompatibility("direct", "decided")).toBe(0.5);
  });
});

describe("notes that only mention the subject", () => {
  const texts = (o: Record<string, string>) => new Map(Object.entries(o));
  it("are those that hold its words apart while another note holds them together", () => {
    const notes = texts({ fact: "My shoe-size: 43", weak: "The shoe rack is full, look for a bigger size.", part: "Version 4 is live.", inside: "Snowshoe of any size" });
    expect([...subjectMentions("what is my shoe size", notes)]).toEqual(["weak"]);
    notes.delete("fact");
    expect(subjectMentions("what is my shoe size", notes).size).toBe(0);
  });
  it("need two words of the subject side by side in the question", () => {
    const notes = texts({ a: "Harbor version", b: "The version of the harbor" });
    for (const q of ["harbor version", "harbor", "harbor and quay", "c++ [size"]) expect(subjectMentions(q, notes).size, q).toBe(0);
  });
});
