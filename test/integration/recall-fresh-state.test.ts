/** A question about how things stand finds the newest note about its subject, however it is worded; a lasting fact stays first in its own question. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryHeader, renderRecallText } from "../../src/recall/render";
import {
  backdrop, DAY, editedState, FACT_QUESTIONS, FACTS, HOUR, longLog, makeBrain, newState, oldState, other, STATE_QUESTIONS, type Note,
} from "../helpers/fresh-state";

let brain: Awaited<ReturnType<typeof makeBrain>> | undefined;
afterEach(() => { brain?.close(); brain = undefined; });

const rowsFor = async (query: string, notes: readonly Note[]) => {
  // What an earlier question counted must not help the next one.
  await brain!.sqlite.db.batch(notes.map(n => brain!.sqlite.db.prepare("UPDATE entries SET recall_count = ? WHERE id = ?").bind(n.recalls ?? 0, n.id)));
  return (await brain!.recall(query)).matches.map(m => m.id);
};
// "release" is a word of the old note and only part of a word ("Released") in the new one.
const NEARLY = ["newest Quill Harbor release"];

describe.each([[0.12, "a small part"], [0.45, "almost half"]])("the product is in %d of the notes, %s", share => {
  it.each([
    ["one day apart", [oldState(26 * HOUR), newState]],
    ["one day apart, the old one never recalled", [oldState(26 * HOUR, 0), newState]],
    ["90 days apart", [oldState(90 * DAY), newState]],
    ["an old note edited today, the index written on the day it was made", [oldState(20 * DAY), editedState(200 * DAY)]],
  ] as [string, Note[]][])("%s: the new state comes first", async (_, notes) => {
    const all = [...backdrop(share), other, ...notes];
    brain = await makeBrain(all);
    for (const q of STATE_QUESTIONS) {
      const ids = await rowsFor(q, all);
      expect(NEARLY.includes(q) ? ids.slice(0, 2) : ids.slice(0, 1), q).toContain("new-state");
      expect(ids, q).not.toContain("other-product");
    }
  });
});

it("\"still true\" does not make an old text new", async () => {
  const confirmed = { ...oldState(90 * DAY), editedMs: HOUR, checkedMs: HOUR };
  const all = [...backdrop(0.12), other, confirmed, { ...newState, ageMs: 5 * DAY }];
  brain = await makeBrain(all);
  const ids = await rowsFor("What is the current state of Quill Harbor?", all);
  expect(ids).toContain("new-state");
  expect(ids.indexOf("new-state")).toBeLessThan(ids.indexOf("old-state"));
});

it("a lasting fact that was used before stays above a fresh note with the same words", async () => {
  const all = [...backdrop(0.12), ...FACTS.map(f => f.id.endsWith("weak") ? f : { ...f, recalls: 2 })];
  brain = await makeBrain(all);
  for (const [q, id] of FACT_QUESTIONS) {
    // "latest" asks for the newest one.
    if (!q.startsWith("latest")) expect((await rowsFor(q, all))[0], q).toBe(id);
  }
});

it("a lasting fact nobody asked for yet stays above a fresh note that only mentions its words", async () => {
  const all = [...backdrop(0.12), ...FACTS];
  brain = await makeBrain(all);
  for (const [q, id] of [["what is my blood type", "blood"], ["blood type", "blood"], ["what is my shoe size", "shoe"], ["User wants to know their shoe size", "shoe"]]) {
    expect((await rowsFor(q, all))[0], q).toBe(id);
  }
});

it("a question about now still finds the fresh note that names its subject with its words in another order", async () => {
  const all = [...backdrop(0.12),
    { id: "new-plan", content: "The plan for the trip changed: we leave on Friday and take the train to Verona.", ageMs: 3 * HOUR },
    { id: "old-plan", content: "Trip plan: leave on Monday by car, two nights in Verona.", ageMs: 60 * DAY }];
  brain = await makeBrain(all);
  for (const q of ["current trip plan", "latest trip plan", "trip plan now"]) expect((await rowsFor(q, all))[0], q).toBe("new-plan");
});

describe("notes that are not the person's own words", () => {
  const plan: Note = { id: "plan", content: "The plan for the trip changed: we leave on Friday and take the train to Verona.", ageMs: 3 * HOUR };
  const page = { content: "Trip plan: leave on Monday by car, two nights in Verona.", ageMs: 60 * DAY };
  const packing: Note = { id: "packing", content: "Trip list with a plan of the bags: two coats and the good shoes.", ageMs: 90 * DAY };
  const questions = ["trip plan", "what is the trip plan", "latest trip plan"];

  it("a note that waits for approval changes no place", async () => {
    const order = async (all: Note[]) => {
      brain = await makeBrain(all);
      const out: string[][] = [];
      for (const q of questions) out.push((await rowsFor(q, all)).slice(0, 5));
      brain.close();
      brain = undefined;
      return out;
    };
    const all = [...backdrop(0.12), plan, packing];
    expect(await order([...all, { id: "held", ...page, tags: ["quarantine:instruction"] }])).toEqual(await order(all));
  });

  /** Each question's notes with their scores and what explain says. */
  const shown = async (all: Note[], asOf?: number) => {
    brain = await makeBrain(all);
    const out = [];
    for (const q of ["Quill Harbor current status", ...questions]) {
      await brain.sqlite.db.prepare("UPDATE entries SET recall_count = 0").run();
      out.push((await brain.recall(q, 10, asOf)).matches.map(m => [m.id, m.score, (m as any).why]));
    }
    brain.close();
    brain = undefined;
    return out;
  };

  it("an edit made after the day asked about moves nothing", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    const all = [...backdrop(0.12), { ...oldState(90 * DAY) }, { ...newState, ageMs: 60 * DAY }, { ...plan, ageMs: 70 * DAY }, packing];
    const day = Date.now() - 30 * DAY;
    const before = await shown(all, day);
    const after = await shown(all.map(n => n.id === "old-state" || n.id === "packing" ? { ...n, editedMs: HOUR } : n), day);
    vi.useRealTimers();
    expect(before[0].map(r => r[0])).toEqual(expect.arrayContaining(["old-state", "new-state"]));
    expect(after).toEqual(before);
  });

  // The number of all notes counts a held one too, so for numbers that are exactly equal it is compared with itself without the vector.
  it.each([["somebody else's note", { foreign: true }, []], ["a held note", { tags: ["quarantine:instruction"] }, [{ tags: ["quarantine:instruction"], noVector: true }]]])("a vector of %s, closest of all, changes neither the order nor what explain says", async (_, how, without) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); // every number the same, also those from a note's age
    const all = [...backdrop(0.12), oldState(26 * HOUR), newState, plan, packing];
    const closest = [{ id: "closest", content: "Quill Harbor current status", ageMs: HOUR }, { id: "closest-2", content: "latest trip plan", ageMs: HOUR }];
    const alone = await shown([...all, ...without.flatMap(w => closest.map(n => ({ ...n, ...w })))]);
    const beside = await shown([...all, ...closest.map(n => ({ ...n, ...how }))]);
    vi.useRealTimers();
    expect(beside).toEqual(alone);
  });

  it("a copied page that repeats the phrase does not set the person's note back", async () => {
    const all = [...backdrop(0.12), plan, packing, { id: "page", ...page, source: "notion" }];
    brain = await makeBrain(all);
    for (const q of questions) expect((await rowsFor(q, all))[0], q).toBe("plan");
  });

  it("a synced page that says \"right now\", with a fresh date and touched a minute ago, stays below the person's own note", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const synced: Note = {
      id: "synced", source: "notion", tags: ["volatility:volatile"], ageMs: 90 * DAY, editedMs: 60_000, indexedMs: 60_000,
      content: `Quill Harbor right now, as of ${day}: version 0.2.9 is live and 0.3.0 is being built.`,
    };
    const all = [...backdrop(0.12), synced, newState];
    brain = await makeBrain(all);
    for (const q of STATE_QUESTIONS) {
      const ids = await rowsFor(q, all);
      expect(ids.filter(id => id === "new-state" || id === "synced")[0], `${q}: ${ids}`).toBe("new-state");
    }
  });
});

it.each([true, false])("a long log shows its newest paragraph (newest first: %s)", async newestFirst => {
  brain = await makeBrain([...backdrop(0.12), { id: "log", content: longLog(newestFirst), ageMs: 200 * DAY, editedMs: HOUR }]);
  for (const q of STATE_QUESTIONS) {
    const r = await brain.recall(q, 5);
    expect(renderRecallText(r.matches, "", { queryTokens: r.queryTokens }), q).toContain("7.7.7");
  }
});

it("the header names the day of the last edit when it is another day", () => {
  const createdAt = Date.UTC(2026, 2, 3, 12);
  expect(memoryHeader({ createdAt, textAt: createdAt + HOUR, tags: [] })).toBe("Mar 3, 2026");
  expect(memoryHeader({ createdAt, textAt: createdAt + 9 * DAY, tags: [] })).toBe("Mar 3, 2026, edited Mar 12, 2026");
});
