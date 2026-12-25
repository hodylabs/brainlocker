/**
 * An install in use that is updated to this code, and one that goes back. `npm run test:upgrade`; without the bundles it is skipped.
 * Each older version has a test file of its own that calls this, so that they run side by side.
 */
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENTRY_TEXT_CHANGED_TRIGGER_DDL, textAtSql } from "../../src/memory/entry-columns";
import { Authenticator } from "../helpers/fake-authenticator";
import { cleanTemp } from "../helpers/tmp";
import { switchOn } from "./everything";
import { fill, type Filled } from "./fill";
import { differences, look, openTab, type Seen } from "./use";
import { as, bearer, connect, enrol, mailedCode, mcp, must, open, ORIGIN, OWNER_TOKEN, refresh, signIn, throughProvider, tool, withCode, WORK, type Install, type Version, type Who } from "./versions";

/** r050, r051 and r060 are 0.5.0, 0.5.1 and 0.6.0 as released, and v050 is the code in this folder. The ones before stay, since people skip versions. GO_BACK_TO: those that know nothing of what 0.4.0 added. */
const EVERY = ["r060", "r051", "r050", "v040", "v033", "v032", "v020"];
const before040 = (from: string) => ["v033", "v032", "v020"].includes(from);
const VARS: Record<string, Record<string, string>> = { v020: { SETUP_CODE: "" } };
const CRONS = ["30 * * * *", "0 1 * * *", "45 1 * * *", "15 2 * * SUN", "45 2 * * SUN"];
const NEW_TABLES = ["log_streams", "access_events", "holds", "app_use", "backup_storage", "family_members", "warning_signs", "scim_groups", "scim_group_members", "locker_moves", "locker_move_twins"];
const DAY = 24 * 3600_000;

/** No more than this many installs run at once in one file. Each is a workerd, and node has to talk to all of them. */
const AT_ONCE = 4;
let free = AT_ONCE;
const waiting: (() => void)[] = [];
const inTurn = async <T>(use: () => Promise<T>): Promise<T> => {
  if (free) free--; else await new Promise<void>((go) => waiting.push(go));
  try { return await use(); } finally { const next = waiting.shift(); if (next) next(); else free++; }
};

export const anInstallOf = (version: string) => describe.runIf(WORK).concurrent("an install in use", () => {
  const FROM = [version], NEWEST = FROM.filter((v) => v.startsWith("r")), WITH_PASSKEYS = FROM.filter((v) => v !== "v020" && !NEWEST.includes(v)), GO_BACK_TO: string[] = FROM.filter((v) => v === "v033" || v === "v032");
  const filled: Record<string, Filled> = {};
  beforeAll(async () => {
    for (const v of EVERY) expect(existsSync(join(import.meta.dirname, `${v}.test.ts`)), `${v} has a file here`).toBe(true);
    for (const from of FROM) {
      const at = await open([from], `state/${from}`, undefined, VARS[from]);
      try {
        filled[from] = await fill(at, at.on[from], from === "v020");
        // A bundle in the wrong folder would prove nothing.
        const { product_version } = must(await as(at.on[from], filled[from].people.owner, "GET", "/health")).body;
        expect(product_version.split(".").slice(0, 3).join("")).toBe(from.slice(1));
        if (before040(from)) for (const t of NEW_TABLES) expect(await at.rows(`SELECT name FROM sqlite_master WHERE name = ?`, t), `${from} knows ${t}`).toEqual([]);
      } finally { await at.close(); }
    }
  });
  afterAll(cleanTemp);

  let copies = 0;
  /** On a copy of the install that `from` filled. */
  const run = async <T>(from: string, names: string[], use: (at: Install, f: Filled) => Promise<T>, vars?: Record<string, string>) => {
    const copy = `state/copy-${++copies}`;
    return inTurn(async () => {
      const at = await open(names, copy, `state/${from}`, { ...VARS[from], ...vars });
      try { return await use(at, filled[from]); } finally { await at.close(); rmSync(join(tmpdir(), copy), { recursive: true, force: true }); }
    });
  };
  const schema = (at: Install) => at.rows(`SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type, name`);
  const tablesOf = async (at: Install) => (await schema(at)).filter((x) => x.type === "table" && !/_fts|vocab/.test(x.name)).map((x) => x.name as string);
  /** Every row of `tables`. A new column is left out only while it says "off". Between two copies new IDs differ; on one, no ID may change. */
  const data = async (at: Install, tables: string[], twoCopies = false) => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, (await at.rows(`SELECT * FROM ${t}`))
    .filter((r) => !String(r.name).startsWith("OWNER_PLACE:")) // 0.8.0 writes down where the owner's token was accepted (src/lib/guesses.ts)
    .map((r) => JSON.stringify(r).replace(/,"(by_group|retention_days|retention_from|retention_ran_at)":0(?=[,}])/g, "").replace(/,"trust":""/g, "").replace(/,\\?"text_changed_at\\?":null/g, "").replace(',"email_confirmed":"","email_confirmed_at":0', "").replace(',"never_signed_in":0,"added_by":""', "").replace(/\b1[78]\d{11}\b/g, "T")).map((r) => !twoCopies ? r : r.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22}|\b[0-9a-f]{32}\b/g, "ID")).sort()])));
  const changesSchema = (sql: string[]) => sql.filter((q) => /^(CREATE|DROP|ALTER)/.test(q));
  const me = async (v: Version, f: Filled) => { await v.bill(); const a = await as(v, f.people.owner, "GET", "/team/me"); return { status: a.status, ...(await v.bill()) }; };
  const statuses = (seen: Seen) => Object.fromEntries(Object.entries(seen).map(([k, x]) => [k, x.status]));
  /** What was there before and is not, or not like that. What is only new does not count. */
  const lost = (a: Seen, b: Seen) => Object.keys(a).flatMap((k) => differences(a[k], withoutNewSettings(a[k], b[k]), k)).filter((d) => !/: nothing -> |\.product_version: /.test(d) && !onlySaysGoogle(d));
  /** The list of settings is compared by place, so one that is new in it would move the rest. */
  const withoutNewSettings = (a: Seen[string], b: Seen[string]): Seen[string] => {
    const [old, now] = [a, b].map((x) => (x?.body as any)?.settings);
    if (!Array.isArray(old) || !Array.isArray(now)) return b;
    return { ...b, body: { ...(b.body as object), settings: now.filter((n) => old.some((o) => o.name === n.name) || !/^GOOGLE_CLIENT_(ID|SECRET)$/.test(n.name)) } };
  };
  /** A sentence that names the ways to sign in, and now Google too. */
  const onlySaysGoogle = (d: string) => {
    const [, was, is] = /: (".*") -> (".*")$/.exec(d) ?? [];
    return !!was && was !== is && was.replace("passkey or single sign-on", "passkey, Google or single sign-on") === is;
  };

  /** The notes in each answer of that path, by ID. `lost` does not say when there is one more. */
  const ids = (seen: Seen, path: string) => Object.entries(seen).filter(([k]) => k.endsWith(path)).map(([k, x]) => [k, [x.body, (x.body as any)?.entries].filter(Array.isArray).flat().map((e: any) => e.id).sort()]);
  /** Everybody can read the same notes as before, no more and no fewer. */
  const sameNotes = (before: Seen, after: Seen) => {
    for (const path of ["GET /list?n=100", "GET /export"]) expect(ids(after, path)).toEqual(ids(before, path));
    expect(ids(after, "GET /list?n=100").filter(([, l]) => l.length > 5).length).toBe(3);
  };

  /** The answer to a search, and how often each note was found. */
  const SEARCHED = /^[^.]* (GET \/recall\?|app recall\.)|\.recall_count: \d+ -> \d+$/;
  type Hit = { id: string; content: string };
  /** What each search found, in the browser, with a script key and in an AI app. The app gets it as text. */
  const hits = (seen: Seen) => Object.entries(seen).flatMap(([k, x]) => {
    const who = /^(.*?) (?:GET \/recall\?|app recall$)/.exec(k)?.[1], body = x.body as any;
    if (!who || x.status !== 200) return [];
    const texts = k.endsWith("app recall") ? [...body.result.content[0].text.matchAll(/^ID: (\S+)\n(.*?)\n\n(?=\d+\. \[|$(?![^]))/gms)].map(([, id, content]) => ({ id, content })) : body.results;
    return [{ k, word: k.includes("passport") ? "passport" : "spare key", found: texts as Hit[], list: seen[`${who} GET /list?n=100`].body as (Hit & { workspace: string })[] }];
  });
  /**
   * The note that was looked for comes first, for everybody who has one. The others are hardly a match, and how those are ranked
   * has changed since: which of them fill up the list may differ, but not how many, and each one is a note that this person finds
   * in their list too, with the same text.
   */
  const sameFound = (before: Seen, after: Seen) => {
    const was = hits(before), is = hits(after);
    expect(is.map(({ k, found }) => [k, found.length])).toEqual(was.map(({ k, found }) => [k, found.length]));
    const first = (all: typeof is) => all.filter(({ word, list }) => list.some((n) => n.content.includes(word))).map(({ k, word, found }) => [k, found[0].id, found[0].content.includes(word)]);
    expect(first(is)).toEqual(first(was));
    expect(first(is).filter(([, , right]) => !right)).toEqual([]);
    for (const k of ["Bo GET /recall?query=spare", "Bo GET /recall?query=passport", "Bo app recall", "key read GET /recall"]) expect(first(is).filter(([x]) => String(x).startsWith(k)).length, k).toBe(1);
    expect(is.flatMap(({ k, found, list }) => found.filter((h) => !list.some((n) => n.id === h.id && n.content === h.content)).map((h) => [k, h]))).toEqual([]);
    // Cy has fewer notes than fit in an answer, so the shared ones are always in it.
    const shared = is.filter(({ found, list }) => found.some((h) => list.some((n) => n.id === h.id && n.workspace === "company"))).map(({ k }) => k);
    expect(shared).toEqual(expect.arrayContaining([expect.stringContaining("Cy GET /recall"), "Cy app recall"]));
  };

  it.each([...NEWEST, ...WITH_PASSKEYS])("%s: every person, app and key reads what it read before", async (from) => {
    const before = await run(from, [from], (at, f) => look(at.on[from], f)), after = await run(from, ["v050"], (at, f) => look(at.on.v050, f));
    expect(statuses(after)).toEqual(statuses(before));
    // So that "as before" does not mean "refused as before".
    for (const k of ["key read GET /list?n=100", "key save GET /list?n=100", "key backup GET /export", "Bo app recall", "Bo app refresh", "Bo passkey", "account sync Users"]) expect(after[k].status, k).toBe(200);
    sameNotes(before, after);
    sameFound(before, after);
    // When somebody last used it counts every way in since 0.7.0: it may be later than before, or there for the first time. Never earlier or gone.
    const seenLater = (d: string) => { const [, was, is] = /\/team\/members\.body\.members\[\d+\]\.lastUsedAt: (null|\d+) -> (\d+)$/.exec(d) ?? []; return !!is && (was === "null" || +is > +was); };
    // The words that tell an AI app what a tool is for may change, and the version of the original project this one is level with.
    expect(lost(before, after).filter((d) => !/app tools.*\.description: | GET \/health\.body\.version: /.test(d) && !SEARCHED.test(d) && !seenLater(d))).toEqual([]);
  });

  if (version === "v020") it("0.2.0: the same, straight to this version", async () => {
    const before = await run("v020", ["v020"], (at, f) => look(at.on.v020, f)), after = await run("v020", ["v050"], (at, f) => look(at.on.v050, f));
    for (const k of Object.keys(before).filter((k) => k.includes("/skills"))) { delete before[k]; delete after[k]; } // new in 0.3.0
    expect(statuses(after)).toEqual(statuses(before));
    sameNotes(before, after);
    sameFound(before, after);
    expect(lost(before, after).filter((d) => !/app |\/recall|\/health.*version|recall_count/.test(d))).toEqual([]);
    const tools = (seen: Seen) => (seen["Bo app tools"].body as any).result.tools.map((t: any) => t.name);
    expect(tools(after)).toEqual(expect.arrayContaining(tools(before)));
  });

  it.each(FROM)("%s: a page that stays open writes as before, and where it cannot it says to reload", async (from) => {
    const before = await run(from, [from], (at, f) => openTab(at.on[from], f)), after = await run(from, ["v050"], (at, f) => openTab(at.on.v050, f));
    const other = Object.keys(before).filter((k) => before[k].status !== after[k].status);
    // A skill is decided on by its exact text and time, which that page does not send. The next version of the first one then waits for its draft.
    const reload = ["publish a skill draft", "approve a skill", "refuse a skill"];
    expect(other).toEqual(!before040(from) ? [] : [...(from !== "v020" ? ["publish a skill draft", "a new skill version", "approve a skill", "refuse a skill"] : []), "Ada: words", "Ada: words back"]);
    if (GO_BACK_TO.includes(from)) for (const k of reload) expect((after[k].body as any).error, k).toContain("Reload the page");
    // Only the owner says whether a family or a company uses this, since 0.4.0.
    expect(after["Ada: words"].status).toBe(403);
  });

  it.each(FROM)("%s: the first request costs little, twice at once is fine, and cut off anywhere the next one finishes it", async (from) => {
    const [whole, calls] = await run(from, ["v050a", "v050b"], async (at, f) => {
      const first = await me(at.on.v050a, f);
      expect(first.status).toBe(200);
      expect(first.calls).toBeLessThanOrEqual(45);
      expect(first.written).toBeLessThanOrEqual(14); // note_clashes is three (D1 counts it since it goes in a batch, not in exec), a new trigger is one, however many notes there are, and so is the index of the links, made anew
      expect(changesSchema((await me(at.on.v050a, f)).sql)).toEqual([]);
      expect(await me(at.on.v050b, f)).toMatchObject({ status: 200, written: 0 });
      return [await schema(at), first.calls];
    });
    await run(from, ["v050a", "v050b"], async (at, f) => {
      const both = [at.on.v050a, at.on.v050b];
      for (const v of both) await v.cut({ slow: 15 });
      expect((await Promise.all(both.map((v) => me(v, f)))).map((a) => a.status)).toEqual([200, 200]);
      expect(await schema(at)).toEqual(whole);
    });
    const answers: number[] = [];
    await Promise.all(Array.from({ length: calls * 2 }, (_, i) => [(i >> 1) + 1, i % 2 === 1] as const).map(([n, after]) => run(from, ["v050a", "v050b"], async (at, f) => {
      const where = `call ${n}, ${after ? "answer lost" : "not done"}`;
      const tables = (await tablesOf(at)).filter((t) => !/^(sign_in_state|ai_use|users|sessions)$/.test(t)), before = await data(at, tables);
      await at.on.v050a.cut({ at: n, after, dead: true });
      answers.push((await me(at.on.v050a, f)).status);
      await at.on.v050a.cut(null);
      // The same Worker, or another one.
      expect((await me(n % 2 ? at.on.v050a : at.on.v050b, f)).status, where).toBe(200);
      expect(await schema(at), where).toEqual(whole);
      expect(await data(at, tables), where).toEqual(before);
    })));
    // Some calls are work behind an answer that may be out already. Every other cut was felt: 503 says that the database is not ready.
    expect(answers.filter((s) => s === 1101 || s === 503).length).toBeGreaterThan(calls);
    expect(answers.every((s) => s === 1101 || s === 503 || s === 200)).toBe(true);
  });

  it.each([...NEWEST, ...WITH_PASSKEYS])("%s: both versions answer for a while, and neither gets in the other's way", async (from) => {
    const both = [from, "v050"];
    /** Every request to the other one than the last. */
    const turns = (a: Version, b: Version): Version => { let n = 0; return { ...a, send: (...x) => (n++ % 2 ? a : b).send(...x) }; };
    await run(from, both, async (at, f) => {
      expect(changesSchema((await me(at.on.v050, f)).sql)).not.toEqual([]);
      for (const name of [...both, ...both]) { const a = await me(at.on[name], f); expect([name, a.status, a.written, changesSchema(a.sql)]).toEqual([name, 200, 0, []]); }
    });
    const reads = await run(from, [from], (at, f) => look(at.on[from], f)), writes = await run(from, [from], (at, f) => openTab(at.on[from], f));
    const updated = (use: (v: Version, f: Filled) => Promise<Seen>) => run(from, both, async (at, f) => { await me(at.on.v050, f); return use(at.on[from], f); });
    const readsNow = await updated(look);
    expect(lost(reads, readsNow)).toEqual([]);
    sameNotes(reads, readsNow);
    expect(statuses(await updated(openTab))).toEqual(statuses(writes));
    expect(statuses(await run(from, both, (at, f) => look(turns(at.on[from], at.on.v050), f)))).toEqual(statuses(reads));
  });

  /**
   * One locker has its turn each night, and which one goes by random IDs, so the test says which. In that locker, notes without
   * links are searched for. 0.3 does that before the clean-up of the night and 0.4.0 after it, and the clean-up empties the locker
   * that is being deleted and that of the removed person. So of these notes, and no others, another set is turned into vectors,
   * and only the units of "search" differ, by exactly what those texts cost. The rest has to be the same.
   */
  it.each(FROM)("%s: a run by the clock may come first, does what it did, and switches nothing on", async (from) => {
    const { people, dee, lockers } = filled[from], NIGHT = CRONS[1];
    const priceOf = (calls: string[][]) => calls.flat().reduce((sum, text) => sum + Math.ceil(new TextEncoder().encode(text.replace("title: none | text: ", "")).length / 4) * 154, 0);
    const go = (name: string, crons: string[], turn: string) => run(from, [name], async (at, f) => {
      const tables = await tablesOf(at), v = at.on[name];
      const myLocker = async (who: Who) => (await at.rows(`SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE m.user_id = ? AND w.kind = 'personal'`, who.id))[0].id as string;
      const lockerOf: Record<string, string> = { "being deleted": lockers.old, "of the removed person": await myLocker(dee), "that gets notes": await myLocker(people.bo), "left alone": lockers.field };
      await at.rows(`UPDATE maintenance_cursor SET workspace_id = COALESCE((SELECT MAX(workspace_id) FROM entries WHERE workspace_id < ?), '~')`, lockerOf[turn]);
      const cleaned = (await at.rows(`SELECT content FROM entries WHERE workspace_id IN (?, ?)`, lockers.old, lockerOf["of the removed person"])).map((r) => r.content as string);
      // Started sign-ins run out in minutes: for both versions they have, however long the tests before this one took.
      if (tables.includes("sign_in_attempts")) await at.rows(`UPDATE sign_in_attempts SET expires_at = 1`);
      const since = Date.now();
      await v.bill();
      for (const cron of crons) expect(await v.cron(cron), cron).toBe("ok");
      expect((await v.bill()).failed, `${name}: ${crons}`).toEqual([]);
      if (name === "v050" && before040(from)) for (const t of NEW_TABLES) expect(await at.rows(`SELECT * FROM ${t}`), t).toEqual([]);
      if (crons.includes(NIGHT)) expect(await at.rows(`SELECT workspace_id FROM maintenance_cursor`), "whose turn it was").toEqual([{ workspace_id: lockerOf[turn] }]);
      const embedded = await at.embedded(since);
      expect((await as(v, f.people.owner, "GET", "/team/me")).status).toBe(200);
      // New in 0.8.0: vectors the index does not show are written down for the next night. Only of notes that no longer list them.
      const listed = (await at.rows(`DELETE FROM sign_in_state WHERE name LIKE 'VECTORS_TO_DELETE:%' RETURNING value`)).flatMap((r) => JSON.parse(r.value as string).flatMap((o: { vectorIds: string[] }) => o.vectorIds));
      if (name !== "v050") expect(listed).toEqual([]);
      expect((await at.rows(`SELECT vector_ids FROM entries`)).flatMap((r) => JSON.parse(r.vector_ids as string)).filter((id) => listed.includes(id)), "still in use").toEqual([]);
      const search = (await at.rows(`SELECT day, units FROM ai_usage WHERE job = 'search'`));
      await at.rows(`UPDATE ai_usage SET units = 0 WHERE job = 'search'`);
      return {
        same: { data: await data(at, tables, true), sent: (await at.sent()).map((s) => s.url), searchDays: search.map((r) => r.day) },
        units: Math.round(search.reduce((sum, r) => sum + r.units, 0) * 1e6), price: priceOf(embedded),
        // Without the notes that the clean-up of this night takes away or moves.
        gone: embedded.flat().filter((t) => cleaned.some((c) => t.endsWith(c))).length,
        embedded: embedded.flat().filter((t) => !cleaned.some((c) => t.endsWith(c))).sort(),
      };
    });
    const cases: [string[], string][] = [...CRONS.filter((c) => c !== NIGHT).map((c): [string[], string] => [[c], "left alone"]),
      ...["being deleted", "of the removed person", "that gets notes", "left alone"].map((turn): [string[], string] => [[NIGHT], turn]), [CRONS, "being deleted"]];
    for (const [crons, turn] of cases) {
      const now = await go("v050", crons, turn), before = await go(from, crons, turn), where = `${crons.join()}, ${turn}`;
      expect(now.same, where).toEqual(before.same);
      expect(now.embedded, where).toEqual(before.embedded);
      expect(now.units - now.price, where).toBe(before.units - before.price);
      if (turn === "left alone" || !before040(from)) expect(now.units, where).toBe(before.units);
      // So that the reason above is the one, and not a night on which nothing happened.
      if (before040(from) && (turn === "being deleted" || turn === "of the removed person")) expect(before.gone, where).toBeGreaterThan(now.gone);
    }
  });

  /** For a moment during an update, or while a page stays open after going back. What the page says then: test/ui/older-worker.test.ts. */
  it.each(GO_BACK_TO)("a page of this version in front of %s: what that does not know it refuses and does not half do", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, bo } = f.people, { field, design } = f.lockers;
      must(await as(now, owner, "PATCH", "/config", { LOCKER_WORDS: "work" }));
      must(await as(now, owner, "POST", "/leavers/settings", { on: true }));
      const tables = (await tablesOf(at)).filter((t) => !/^(ai_use|users|sessions)$/.test(t)), before = await data(at, tables);
      const refused: [string, string, unknown][] = [
        ["PUT", "/app-rules", { app: "claude.ai", rule: "blocked" }], ["POST", "/holds", { name: "Case", reason: "r", scope: "all" }], ["PUT", "/networks", { on: true, networks: [{ range: "203.0.113.0/24", note: "" }] }],
        ["POST", "/retention", { team: field, days: 30 }], ["POST", "/siem/streams", { kind: "generic", url: "https://siem.example.com" }], ["PATCH", "/warnings", { on: true }],
        ["PUT", "/backup-storage", { endpoint: "s3.example.com", region: "eu", bucket: "b", folder: "", key_id: "K", secret_key: "S", lockers: [field], my_locker: true, every: "day" }],
        ["POST", "/moves", { from: field, to: design, leave: [], seen: "x" }], ["POST", "/leavers/settings", { on: false }], ["POST", "/leavers/share", { id: bo.id, to: field, seen: "x" }], ["POST", "/leavers/delete", { id: bo.id }],
        ["PUT", `/family/people/${bo.id}`, { as: "child" }], ["POST", "/family/me/answer", { yes: true }], ["GET", "/family/me", undefined], ["PUT", "/settings/scim/groups/g", { locker: field }],
      ];
      for (const [method, path, body] of refused) {
        const a = await as(old, owner, method, path, body);
        expect([path, a.status, a.body?.error ?? a.text]).toEqual([path, 404, "Not found"]);
      }
      const withReason: [string, string, unknown][] = [
        ["PATCH", "/config", { ACCESS_LOG: "on" }], ["PATCH", "/config", { SENSITIVE_CHECK: "block" }], ["PATCH", "/config", { LOCKER_WORDS: "family", erase: '["x"]' }],
        ["PUT", "/settings/secrets/SENTRY_DSN", { value: "https://0123456789abcdef0123456789abcdef@o1.ingest.de.sentry.io/42" }],
      ];
      for (const [method, path, body] of withReason) {
        const a = await as(old, owner, method, path, body);
        expect([a.status, typeof a.body?.error], JSON.stringify(body)).toEqual([400, "string"]);
      }
      expect(await data(at, tables)).toEqual(before);

      // And what it answers with "done" without a word about the rest. So the page asks first, or looks at more than that.
      // "A family uses this" on its own is only a word there, kept where 0.4.0 no longer looks: whoever is kept stays kept.
      const word = async (v: Version) => must(await as(v, owner, "GET", "/config")).body.config.LOCKER_WORDS;
      must(await as(old, owner, "PATCH", "/config", { LOCKER_WORDS: "family" }));
      expect([await word(old), await word(now)]).toEqual(["family", "work"]);
      expect(await data(at, tables)).toEqual(before);
      const mine = async (v: Version) => (await as(v, owner, "GET", "/lockers")).body.lockers.find((l: any) => l.kind === "personal").keptIfRemoved;
      expect([await mine(now), await mine(old)]).toEqual([true, undefined]);
      must(await as(old, owner, "PATCH", "/config", { LOCKER_WORDS: "work" }));
      expect([await mine(now), await mine(old)]).toEqual([true, undefined]);
      expect((await as(old, owner, "POST", "/team/members", { name: "Kit", email: "kit@example.test", role: "member", child: true })).status).toBe(201);
      const sent = await as(old, bo, "POST", "/skills", { locker: { kind: "team", team_id: design }, name: "from-a-new-page", description: "Use this to try.", text: "1. Try.", action: "publish" });
      expect(must(sent).body).toMatchObject({ waiting_mine: true });
      expect(sent.body.outcome).toBeUndefined();
    });
  });

  it.each(([["v040", 20_000], ["v033", 5_000], ["v033", 20_000], ["v032", 20_000]] as const).filter(([from]) => from === version))("%s with %i notes: the update does not depend on how many there are", async (from, notes) => {
    await run(from, [from, "v050"], async (at, f) => {
      const [{ id: ws }] = await at.rows(`SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE m.user_id = ? AND w.kind = 'personal'`, f.people.owner.id);
      // By hand, since 20,000 requests take an hour. Each row is a copy of one that 0.3.2 wrote.
      const many = async (table: string, set: Record<string, string>, where: string) => {
        const columns = (await at.rows(`SELECT name FROM pragma_table_info('${table}')`)).map((c) => c.name as string);
        await at.rows(`WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < 1000) INSERT INTO ${table} (${columns.join(", ")}) SELECT ${columns.map((c) => set[c] ?? `t.${c}`).join(", ")} FROM i, (SELECT * FROM ${table} WHERE ${where} LIMIT 1) t`);
      };
      for (let k = 0; k < notes / 1000; k++) {
        const id = `'big-${k}-' || i.n`, time = `${Date.now() - 90 * DAY} + i.n * 60000`;
        await many("entries", { id, content: `'Note ' || i.n || ' of part ${k} about the garden. ' || hex(randomblob(150))`, workspace_id: `'${ws}'`, actor_id: `'${f.people.owner.id}'`, created_at: time, updated_at: time }, `content LIKE 'Marta moved%'`);
        await many("entry_versions", { id: "NULL", entry_id: id, workspace_id: `'${ws}'` }, "1 = 1");
      }
      const first = await me(at.on.v050, f);
      expect(first).toMatchObject({ status: 200 });
      expect(first.calls).toBeLessThanOrEqual(45);
      expect(first.read).toBeLessThan(2000);
      expect(first.statements).toBeLessThan(150);
      expect(first.written).toBeLessThanOrEqual(12); // note_clashes is three, a new trigger is one, however many notes there are, and so is the index of the links, made anew
    });
  });

  /** What docs/help/updating.md says about going back. */
  it.each(GO_BACK_TO)("back to %s with everything on, and forward again", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, ada, bo, cy } = f.people, { field } = f.lockers;
      const on = await switchOn(now, f);
      const personal = (id: string) => `(SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id AND w.kind = 'personal' WHERE m.user_id = '${id}')`;
      const notesIn = async (locker: string) => (await at.rows(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id = ${locker}`))[0].n as number;
      const doors = async (v: Version) => ({
        "blocked app": (await tool(v, bo.access!, "recall", { query: "garden" })).status,
        "blocked app, saving": (await tool(v, bo.access!, "remember", { content: `The gate is green, says ${v.name}.` })).status,
        "other network": (await v.send("GET", "/team/me", { "CF-Connecting-IP": "198.51.100.9", Cookie: owner.cookie!, "X-SB-Session": "1" })).status,
        "script key, other network": (await v.send("GET", "/list?n=1", { "CF-Connecting-IP": "198.51.100.9", Authorization: `Bearer ${f.keys.read}` })).status,
        "card number in a shared locker": (await as(v, bo, "POST", "/capture", { content: `The card is 4111 1111 1111 1111, says ${v.name}.`, workspace: "company", team: field })).status,
        "person who was removed": (await as(v, cy, "GET", "/team/me")).status,
        "groups": (await bearer(v, f.sync, "GET", "/scim/v2/Groups")).body.totalResults,
      });
      const closed = { "blocked app": 403, "blocked app, saving": 403, "other network": 403, "script key, other network": 403, "card number in a shared locker": 422, "person who was removed": 401, "groups": 1 };
      expect(await doors(now)).toEqual(closed);
      // One that may only read can write there too, and is held to it again afterwards.
      const rule = async (r: string) => must(await as(now, owner, "PUT", "/app-rules", { app: "claude.ai", rule: r }), r);
      const app = async (v: Version) => { const read = await tool(v, bo.access!, "recall", { query: "garden" }), save = await tool(v, bo.access!, "remember", { content: `The hedge is cut, says ${v.name}.` }); return [read, save].map((a) => (a.status === 200 && !a.body?.result?.isError && !a.body?.error ? "yes" : "no")); };
      await rule("allowed");
      expect(await app(now)).toEqual(["yes", "yes"]);
      await rule("read-only");
      expect([await app(now), await app(old), await app(now)]).toEqual([["yes", "no"], ["yes", "yes"], ["yes", "no"]]);
      await rule("blocked");
      const held = `SELECT id FROM entries_trash WHERE workspace_id = '${field}'`;
      await at.rows(`UPDATE entries_trash SET deleted_at = ? WHERE workspace_id = '${field}'`, Date.now() - 40 * DAY);
      expect(await at.rows(held)).toHaveLength(1);
      // With what the deletion of Old, under way since before, still brings them.
      const comes = async (id: string) => (await at.rows(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id = ? AND actor_id = ?`, f.lockers.old, id))[0].n as number;
      const authors = [await notesIn(personal(owner.id)) + await comes(owner.id), await notesIn(personal(bo.id)) + await comes(bo.id)];

      // The older version starts, and everybody who is here reads their notes.
      expect(await me(old, f)).toMatchObject({ status: 200, written: 0 });
      const reads = await look(old, { ...f, people: { owner, ada, bo }, devices: {} } as unknown as Filled);
      expect(Object.entries(reads).filter(([k, x]) => x.status >= 400 && !/\/entry\?|\/skills\/|\/connections\?|\/team\/webhooks/.test(k) && k.startsWith("Owner"))).toEqual([]);
      // These rules are 0.4.0's alone.
      expect(await doors(old)).toEqual({ ...closed, "blocked app": 200, "blocked app, saving": 200, "other network": 200, "script key, other network": 200, "card number in a shared locker": 200, "groups": 0 });

      const places = async () => (await at.rows(`SELECT m.user_id, m.workspace_id, m.role FROM memberships m`)).map((m) => Object.values(m).join(" "));
      const outside = (x: { url: string }) => /siem\.example|s3\.example/.test(x.url), hosts = async (from = 0) => [...new Set((await at.sent()).slice(from).filter(outside).map((x) => new URL(x.url).host))].sort();
      const placesBefore = await places(), sentBefore = (await at.sent()).length;
      for (let night = 0; night < 12; night++) for (const cron of CRONS) expect(await old.cron(cron)).toBe("ok");
      expect((await places()).filter((p) => !placesBefore.includes(p)), "who got into a locker by that").toEqual([]);
      expect(await hosts(sentBefore), "logs and backups").toEqual([]);
      expect(await at.rows(held), "what a hold kept in the trash").toEqual([]);
      // Notes on their way arrive in the locker that was chosen, not in anybody's My Locker.
      expect([await notesIn(`'${on.rests.to}'`), await notesIn(`'${on.half.to}'`), await notesIn(`'${on.back.to}'`)]).toEqual([24, 24, 24]);
      expect([await notesIn(personal(owner.id)), await notesIn(personal(bo.id))]).toEqual(authors);
      expect(await at.rows(`SELECT id FROM workspaces WHERE id IN (?, ?, ?)`, on.rests.from, on.half.from, on.back.from), "lockers that were merged").toEqual([]);
      expect(await notesIn(personal(cy.id)), "My Locker that waits").toBe(2);
      expect((await as(old, owner, "POST", "/team/members/suspend", { id: cy.id, suspended: false })).status, "letting them in again").toBe(409);
      expect((await as(old, cy, "GET", "/team/me")).status).toBe(401);
      expect((await as(old, owner, "POST", "/team/members/remove", { id: ada.id })).status, "somebody who leaves now").toBe(200);
      expect(await notesIn(personal(ada.id))).toBe(0);

      // And forward again: every rule holds as before, and nothing offers what is gone.
      expect(await doors(now)).toEqual(closed);
      expect((await as(now, owner, "GET", "/leavers")).body.kept).toMatchObject([{ id: cy.id, notes: 2 }]);
      const { moves } = (await as(now, owner, "GET", "/moves")).body;
      expect(moves.map((m: any) => [m.state, m.can_undo])).toEqual([["final", false], ["final", false], ["final", false]]);
      for (const m of moves) expect((await as(now, owner, "POST", "/moves/undo", { id: m.id })).status).toBe(409);
      // The nights there sent nothing outside, and not because there was nothing to send.
      const sentAgain = (await at.sent()).length;
      for (const cron of CRONS) expect(await now.cron(cron)).toBe("ok");
      expect(await hosts(sentAgain), "0.4.0 sends both").toEqual(["s3.example.com", "siem.example.com"]);
    });
  });

  it.each(GO_BACK_TO)("a family goes back to %s, and forward again", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, ada, bo } = f.people, id = f.ids["Bo-own"];
      const call = async (v: Version, who: typeof bo, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), path).body;
      await call(now, owner, "PATCH", "/config", { LOCKER_WORDS: "family" });
      await call(now, owner, "PUT", `/family/people/${owner.id}`, { as: "parent" });
      await call(now, owner, "PUT", `/family/people/${bo.id}`, { as: "child" });
      await call(now, bo, "POST", "/family/me/answer", { yes: true });
      for (let i = 0; i < 25; i++) await call(now, bo, "POST", "/update", { id, content: `Bo keeps the spare key in place ${i}.` });
      const versions = async () => (await at.rows(`SELECT COUNT(*) AS n FROM entry_versions WHERE entry_id = ?`, id))[0].n;
      const all = await versions();
      expect(all).toBeGreaterThan(25);
      const forGood = async (v: Version, note: string) => {
        await call(v, bo, "POST", "/forget", { id: note });
        const { nonce } = (await call(v, bo, "GET", "/trash?limit=50")).items.find((t: any) => t.id === note);
        return (await as(v, bo, "POST", "/forget", { id: note, permanent: true, confirm: note, nonce })).status;
      };
      const save = async (v: Version, content: string) => (await call(v, bo, "POST", "/capture", { content, workspace: "personal" })).id as string;
      expect(await forGood(now, await save(now, "Bo writes this on 0.4.0."))).toBeGreaterThanOrEqual(400);

      expect((await as(old, owner, "GET", `/family/people/${bo.id}`)).status).toBe(404);
      expect(await forGood(old, await save(old, "Bo writes this on 0.3."))).toBe(200);
      await call(old, bo, "POST", "/update", { id, content: "Bo keeps the spare key at home." });
      expect(await versions(), "earlier versions of a child's note").toBeLessThan(all);

      expect((await as(now, owner, "GET", `/family/people/${bo.id}/notes`)).status).toBe(200);

      // Who opened whose locker: only the owner reads that here, and every admin does there.
      const lines = async (v: Version, who: Who) => (await call(v, who, "GET", "/team/activity?limit=100")).events.filter((e: any) => e.event.startsWith("family_")).length;
      expect(await lines(now, owner)).toBeGreaterThan(2);
      expect([await lines(now, ada), await lines(old, ada)]).toEqual([0, await lines(now, owner)]);

      // An invite for a child's account, opened there: it says nothing about that, so they are asked first afterwards.
      const kit = await call(now, owner, "POST", "/team/members", { name: "Kit", email: "kit@example.test", role: "member", child: true });
      const link = new URL(kit.invite.link), says = async (v: Version) => /child account/i.test((await v.send("GET", link.pathname + link.search)).text);
      expect([await says(now), await says(old)]).toEqual([true, false]);
      const child: Who = { id: kit.member.userId, name: "Kit", cookie: await enrol(old, new Authenticator(ORIGIN), { invite: link.searchParams.get("invite")! }) };
      expect((await call(now, child, "GET", "/family/me")).question).toContain("wants to make yours a child account");
      expect((await as(now, owner, "GET", `/family/people/${child.id}/notes`)).status).toBe(404);
    });
  });

  it.each(GO_BACK_TO)("back to %s: who can read or do more there", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, ada, bo, cy } = f.people, { field } = f.lockers;
      const own = f.ids["Cy-own"];
      for (const workspace of ["company", "personal"]) must(await as(now, cy, "POST", "/share", { id: own, workspace, ...(workspace === "company" && { team: field }) }));
      must(await as(now, cy, "POST", "/update", { id: own, content: "Cy keeps the spare key at home." }));
      const bos = must(await as(now, bo, "POST", "/capture", { content: "Bo keeps the ladder in the shed.", workspace: "personal" })).body.id as string;
      for (const workspace of ["company", "personal", "company"]) must(await as(now, bo, "POST", "/share", { id: bos, workspace, ...(workspace === "company" && { team: field }) }));
      await switchOn(now, f);
      // Everybody reads the same notes there, and no more of any note, its versions and its history.
      const here = { ...f, people: { owner, ada, bo }, devices: {} } as unknown as Filled;
      const known = new Set((await at.rows(`SELECT id FROM entries UNION SELECT id FROM entries_trash UNION SELECT id FROM skills`)).map((r) => r.id as string));
      const ids = (x: unknown) => new Set((JSON.stringify(x).match(/[0-9a-f]{8}-[0-9a-f-]{27}/g) ?? []).filter((i) => known.has(i)));
      const there = await look(old, here), afterwards = await look(now, here);
      const missing = Object.keys(there).map((k) => { const has = ids(afterwards[k].body); return [k, [...ids(there[k].body)].filter((i) => !has.has(i))] as const; }).filter(([, gone]) => gone.length);
      // This version ranks in another way than the old one, so of the notes that hardly match, which fill up the list, it may show others. Then the
      // same person can still open the old one's here. One version gives the same order each time: test/integration/recall-same-order.test.ts.
      const opens = async (k: string, gone: string[]) => {
        const who = [owner, ada, bo].find((p) => k.startsWith(`${p.name} GET `));
        // A key opens no single note, whatever it may read: it finds them in its list.
        if (!who) { const listed = ids(afterwards[k.replace(/ GET .*/, " GET /list?n=100")]?.body ?? null); return gone.every((i) => listed.has(i)); }
        return (await Promise.all(gone.map((id) => as(now, who, "GET", `/entry?id=${id}`)))).every((a) => a.status === 200);
      };
      const more: string[] = [];
      for (const [k, gone] of missing) if (!(/ GET \/recall\?/.test(k) && await opens(k, gone))) more.push(k);
      // Only the AI apps, since theirs is blocked on 0.4.0.
      expect([...new Set(more.map((k) => k.replace(/ (recall|list_recent)$/, "")))]).toEqual(["Ada app", "Bo app"]);
      expect(Object.keys(there).filter((k) => afterwards[k].status >= 400 && there[k].status < 400 && !/ app /.test(k))).toEqual([]);

      // The My Locker of somebody who left, shared: admins see there when its notes had been shared before.
      const { seen } = must(await as(now, owner, "GET", `/leavers/preview?id=${cy.id}&to=&people=${bo.id}`)).body;
      must(await as(now, owner, "POST", "/leavers/share", { id: cy.id, to: "", name: "From Cy", people: [bo.id], seen }));
      const days = async (v: Version, id = own) => must(await as(v, owner, "GET", "/team/activity?limit=100")).body.events.filter((e: any) => e.entryId === id).length;
      expect([await days(now, bos), await days(old, bos)], "shared, taken back and shared again").toEqual([3, 3]);
      expect([await days(now), await days(old)]).toEqual([1, 3]);
      const history = async (v: Version) => must(await as(v, bo, "GET", `/entry?id=${own}&history=1`)).body.entry;
      // This version also marks who it was, for the reader's language. Beside that it is the same.
      const { shared_cut_kind, ...footer } = (await history(now)).history.footer;
      expect(shared_cut_kind).toBe("former");
      expect((await history(old)).history).toEqual({ ...(await history(now)).history, footer });
      expect((await history(old)).timeline).toEqual((await history(now)).timeline);

      // A group of the account sync: a person taken out of it there stays in its locker, also afterwards.
      const inField = async () => (await at.rows(`SELECT 1 FROM memberships WHERE workspace_id = ? AND user_id = ?`, field, f.ids.ann)).length;
      const [{ id: group }] = await at.rows(`SELECT id FROM scim_groups`);
      expect(await inField()).toBe(1);
      expect((await bearer(old, f.sync, "PATCH", `/scim/v2/Groups/${group}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "remove", path: `members[value eq "${f.ids.ann}"]` }] })).status).toBeGreaterThanOrEqual(400);
      expect((await as(now, owner, "GET", "/team/me")).status).toBe(200);
      expect(await inField()).toBe(1);

      // What a hold keeps.
      const remove = (v: Version) => as(v, owner, "POST", "/team/delete", { team: field, to: "authors", confirmName: "Field" });
      expect((await remove(now)).body.code).toBe("on_hold");
      expect((await remove(old)).status).toBe(200);
    });
  });

  it.each(GO_BACK_TO)("back to %s: admins, the owner's visits, and a My Locker that waits", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, ada, bo, cy } = f.people;
      const call = async (v: Version, who: Who, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), path).body;
      const zed = (await call(now, owner, "POST", "/team/members", { name: "Zed", email: "zed@example.test", role: "admin" })).member.userId as string;
      const admins = async (v: Version) => {
        const tries: [string, unknown][] = [["/team/members", { name: "Yan", email: `yan-${v.name}@example.test`, role: "admin" }], ["/team/members/invite", { id: zed }], ["/team/members/token", { id: zed }],
          ["/team/members/unlink", { id: zed }], ["/team/profile", { id: zed, email: `zed-${v.name}@example.test` }]];
        const out: Record<string, any> = {};
        for (const [path, body] of tries) out[path] = await as(v, ada, "POST", path, body);
        return out;
      };
      expect(Object.values(await admins(now)).map((a) => a.status)).toEqual([403, 403, 403, 403, 403]);
      await call(now, owner, "PATCH", "/config", { LOCKER_WORDS: "work" });
      const made = await admins(old);
      expect(Object.values(made).map((a) => a.status)).toEqual([201, 201, 200, 200, 200]);
      const again = (await as(old, ada, "POST", "/team/members/invite", { id: zed })).body.link as string;
      expect((await as(old, ada, "PATCH", "/config", { LOCKER_WORDS: "family" })).status).toBe(200);
      // Afterwards: whom they made an admin is one, and an invite they made still opens. What the owner chose for "Used by" counts.
      expect((await at.rows(`SELECT role FROM users WHERE id = ?`, made["/team/members"].body.member.userId))[0].role).toBe("admin");
      expect(await enrol(now, new Authenticator(ORIGIN), { invite: new URL(again).searchParams.get("invite")! })).not.toBe("");
      expect((await call(now, owner, "GET", "/lockers")).words).toBe("work");

      // ── The owner in a locker of others ──
      const locker = async (name: string) => { const { id } = (await call(now, ada, "POST", "/team/workspaces", { name })).team; await call(now, ada, "POST", "/team/workspaces/members", { team: id, id: bo.id }); return id as string; };
      const page = async (id: string) => (await call(now, bo, "GET", "/team/workspaces")).teams.find((t: any) => t.id === id);
      const people = (v: Version, path: string, team: string) => call(v, owner, "POST", `/team/workspaces/members${path}`, { team, id: owner.id });
      const quiet = await locker("Quiet"), sent = (await at.sent()).length;
      await people(old, "", quiet);
      expect((await call(old, owner, "GET", "/team/workspaces")).teams.some((t: any) => t.id === quiet)).toBe(true);
      for (const v of [old, now]) expect(await v.cron(CRONS[0])).toBe("ok");
      expect((await at.sent()).slice(sent).filter((x) => /resend|push/.test(x.url)), "nobody is told").toEqual([]);
      expect(await page(quiet)).toMatchObject({ memberCount: 3 });
      expect((await page(quiet)).ownerVisits ?? [], "not afterwards either").toEqual([]);
      // Came on 0.4.0 and left there: that visit has ended, and being added by an admin later is not one.
      const visited = await locker("Visited");
      const sentThen = (await at.sent()).length;
      await call(now, owner, "POST", "/team/lockers/join", { team: visited, id: visited });
      expect(await now.cron(CRONS[0])).toBe("ok");
      expect((await at.sent()).slice(sentThen).filter((x) => /resend|push/.test(x.url)).length, "here they are told").toBeGreaterThan(0);
      expect((await page(visited)).ownerVisits).toMatchObject([{ name: "Owner", leftAt: null }]);
      await people(old, "/remove", visited);
      expect((await page(visited)).ownerVisits).toMatchObject([{ name: "Owner", leftAt: expect.any(Number) }]);
      await call(now, ada, "POST", "/team/workspaces/members", { team: visited, id: owner.id });
      expect((await page(visited)).ownerVisits).toMatchObject([{ name: "Owner", leftAt: expect.any(Number) }]);

      // ── A My Locker that waits ──
      await call(now, owner, "POST", "/leavers/settings", { on: true });
      const remove = (v: Version) => as(v, ada, "POST", "/team/members/remove", { id: cy.id });
      const waits = async () => (await call(now, owner, "GET", "/leavers")).kept.map((k: any) => k.name);
      const cyKey = (await call(old, cy, "POST", "/script-keys", { name: "Cy's", scopes: ["read"], locker: "all", days: 90 })).key as string;
      const opens = async (v: Version) => [(await as(v, cy, "GET", "/list?n=5")).status, (await bearer(v, cyKey, "GET", "/list?n=5")).status, (await signIn(v, f.devices.Cy)).status === 200,
        await tool(v, cy.access!, "list_recent").then((a) => a.status === 200, () => false)];
      expect(await opens(old)).toEqual([200, 200, true, true]);
      const had: Record<string, Record<string, unknown>[]> = {};
      for (const [t, person] of [["sessions", "user_id"], ["passkeys", "user_id"], ["export_tokens", "created_by"]]) expect((had[t] = await at.rows(`SELECT * FROM ${t} WHERE ${person} = ?`, cy.id)).length, t).toBeGreaterThan(0);
      expect((await remove(now)).status).toBe(200);
      expect((await remove(now)).status, "a second time").toBe(404);
      expect(await waits()).toEqual(["Cy"]);
      expect((await at.rows(`SELECT removed_at FROM users WHERE id = ?`, cy.id))[0].removed_at).toBeLessThan(0);
      // Nothing they had opens anything there, also not when it is still in the database: open page, script key, passkey and AI app.
      for (const [t, rows] of Object.entries(had)) for (const row of rows) await at.rows(`INSERT OR REPLACE INTO ${t} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, ...Object.values(row) as any[]);
      expect(await opens(old)).toEqual([401, 401, false, false]);
      expect((await at.rows(`SELECT 1 FROM sessions WHERE user_id = ?`, cy.id)).length, "the old version saw a session").toBeGreaterThan(0);
      expect((await as(old, owner, "POST", "/team/members/invite", { id: cy.id })).status).toBe(404);
      expect((await as(old, owner, "POST", "/team/members/token", { id: cy.id })).status).toBe(404);
      const listed = await call(old, owner, "GET", "/team/members");
      expect(JSON.stringify(listed), "nothing there offers to remove them").not.toContain(cy.id);
      expect((await remove(old)).status, "from a page that was open before").toBe(200);
      expect(await waits()).toEqual([]);
    });
  });

  // The roles beside admin came with 0.6.0. To every version before, somebody with one is a plain member (docs/help/updating.md).
  it.each([...NEWEST, ...WITH_PASSKEYS].filter((v) => v !== "r060"))("back to %s: an Auditor and a People manager", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, ada, bo } = f.people;
      const role = async (id: string) => (await at.rows(`SELECT role FROM users WHERE id = ?`, id))[0].role;
      const resets = (v: Version, id: string) => as(v, ada, "POST", "/team/members/token", { id });
      must(await as(now, owner, "PATCH", "/config", { LOCKER_WORDS: "work" })); // a family has no roles
      for (const given of ["auditor", "people"]) {
        const { member, invite } = must(await as(now, owner, "POST", "/team/members", { name: `Rae ${given}`, email: `rae-${given}@example.test` })).body;
        const device = new Authenticator(ORIGIN), id = member.userId as string;
        await enrol(now, device, { invite: new URL(invite.link).searchParams.get("invite")! });
        expect(must(await as(now, owner, "POST", "/team/members/role", { id, role: given })).body).toMatchObject({ role: given, changed: true });
        const lockers = JSON.stringify(await at.rows(`SELECT * FROM memberships WHERE user_id = ? ORDER BY workspace_id`, id));
        expect((await resets(now, id)).body.code).toBe("admin_protected");

        // There: signed in as before, and refused what Bo, a member, is refused.
        const rae: Who = { id, name: "Rae", cookie: must(await signIn(old, device)).cookie };
        expect((await as(old, rae, "GET", "/team/me")).body.profile.userId).toBe(id);
        const asks: [string, string, unknown?][] = [["GET", "/team/members"], ["GET", "/settings/secrets"], ["GET", "/siem"], ["GET", "/access-log"], ["GET", "/holds"], ["GET", "/config"], ["GET", "/team/activity"],
          ["PATCH", "/config", { TEAM_INSIGHTS: "on" }], ["POST", "/team/members", { name: "No", email: "no@example.test" }], ["POST", "/team/members/suspend", { id: bo.id }], ["POST", "/team/members/role", { id, role: "admin" }]];
        const answers = (who: Who) => Promise.all(asks.map(async ([method, path, body]) => [path, (await as(old, who, method, path, body)).status]));
        const got = await answers(rae);
        expect(got).toEqual(await answers(bo));
        expect(got.filter(([, status]) => status === 403).length).toBeGreaterThan(3);

        // It counts again here, with the lockers they had. Only here can it be ended.
        await as(old, owner, "POST", "/team/members/role", { id, role: "member" });
        expect(await role(id)).toBe(given);
        expect((await resets(now, id)).body.code).toBe("admin_protected");
        expect(JSON.stringify(await at.rows(`SELECT * FROM memberships WHERE user_id = ? ORDER BY workspace_id`, id))).toBe(lockers);
        // What the help warns of: any admin there can reset how they sign in.
        expect((await resets(old, id)).status).toBe(200);
        expect(must(await as(now, owner, "POST", "/team/members/role", { id, role: "member" })).body.changed).toBe(true);
        expect((await resets(now, id)).status).toBe(200);
      }
    });
  });

  // The switches of passkeys, Google and single sign-on came after 0.5.0, which knows only those of codes and tokens.
  it.each(version === "v040" ? ["r051", "r050"] : [])("back to %s: what was switched off opens again, but for codes, and is off again here", async (to) => {
    await run("v040", [to, "v050"], async (at, f) => {
      const { [to]: old, v050: now } = at.on, { owner, ada, bo } = f.people;
      const call = async (v: Version, who: Who, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), path).body;
      const status = async (v: Version, who: Who) => (await as(v, who, "GET", "/team/me")).status;
      const google = (v: Version) => throughProvider(v, "/sign-in/google/start", "Ada");
      const sso = (v: Version) => throughProvider(v, "/sign-in/start", "Bo");
      expect((await as(old, owner, "GET", "/health")).body.product_version).toMatch(to === "r051" ? /^0\.5\.1\./ : /^0\.5\.0\./);
      // A search in the body is new here.
      const search = async (v: Version) => (await as(v, owner, "POST", "/recall", { query: "key", synthesize: false })).status;
      expect([await search(now), await search(old)]).toEqual([200, 404]);
      for (const name of ["ID", "SECRET"]) await call(now, owner, "PUT", `/settings/secrets/GOOGLE_CLIENT_${name}`, { value: `g-${name}` });
      await call(now, owner, "PATCH", "/config", { TOKEN_SIGN_IN: "on" });
      const boss: Who = { id: owner.id, name: "Owner", token: OWNER_TOKEN };
      for (const [who, issuer] of [[ada, "google"], [bo, SSO.OIDC_ISSUER]] as const)
        await at.rows(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, ?, ?, 1)`, issuer, who.name, who.id);
      const passkey = async (v: Version) => (await signIn(v, f.devices.Ada)).status;
      const before = { google: { ...ada, cookie: must(await google(now)).cookie }, sso: { ...bo, cookie: must(await sso(now)).cookie }, passkey: ada };
      for (const [name, who] of Object.entries(before)) expect([name, await status(now, who), await status(old, who)]).toEqual([name, 200, 200]);

      await call(now, boss, "PATCH", "/config", { ADMINS_CHANGE_SIGN_IN: "on" });
      for (const name of ["PASSKEY_SIGN_IN", "GOOGLE_SIGN_IN", "SSO_SIGN_IN"]) expect(await call(now, boss, "PATCH", "/config", { [name]: "off" })).toMatchObject({ ok: true });
      const closed = async () => {
        expect(await passkey(now)).toBe(401);
        for (const begin of [google, sso]) expect((await begin(now)).cookie).toBe("");
      };
      await closed();

      // There: all three open again, and what ended here stays ended.
      expect(await passkey(old)).toBe(200);
      for (const begin of [google, sso]) expect(must(await begin(old)).cookie).not.toBe("");
      for (const [name, who] of Object.entries(before)) expect([name, await status(old, who)]).toEqual([name, 401]);
      // It does not know who may move them, and an admin there still moves none.
      const admin: Who = { ...ada, cookie: must(await signIn(old, f.devices.Ada)).cookie };
      expect((await as(old, admin, "PATCH", "/config", { TOKEN_SIGN_IN: "off" })).status).toBe(403);
      expect((await as(old, boss, "PATCH", "/config", { PASSKEY_SIGN_IN: "on" })).status).toBe(400);
      await closed();
      expect(await status(now, admin), "a session made there with what is off here").toBe(401);
      expect(await status(now, boss)).toBe(200);
    }, SSO);
  });

  // Two links on one account, and what people with single sign-on may also use, came after 0.5.1, whose readers ask for "the" link.
  it.each(version === "v040" ? ["r051", "r050"] : [])("back to %s: somebody with Google and single sign-on stays who they are, and the rules hold again here", async (to) => {
    await run("v040", [to, `${to}b`, "v050", "v050b"], async (at, f) => {
      const { [to]: warm, [`${to}b`]: old, v050: now, v050b: other } = at.on, { owner, ada, bo, cy, eve } = f.people;
      const call = async (v: Version, who: Who, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), path).body;
      const whoIs = async (v: Version, cookie: string) => { const a = cookie ? await as(v, { id: "", name: "", cookie }, "GET", "/team/me") : { status: 401, body: null }; return a.status === 200 ? a.body.profile.userId : a.status; };
      const app = async (v: Version, a: { access: string }) => (await mcp(v, a.access, "tools/list")).status;
      const google = (v: Version, sub: string, query = "") => throughProvider(v, `/sign-in/google/start${query && `?return=oauth&${query}`}`, sub);
      const sso = (v: Version, sub: string) => throughProvider(v, "/sign-in/start", sub);
      const index = async () => (await at.rows(`SELECT sql FROM sqlite_master WHERE name = 'idx_user_identities_user'`))[0].sql as string;
      const links = (id: string) => at.rows(`SELECT issuer, subject FROM user_identities WHERE user_id = ? ORDER BY issuer`, id);

      // That version first, with its own index, and then this version, which makes it one of each. Only the first request writes the schema.
      await me(warm, f);
      expect(await index()).not.toContain("'google'");
      expect(changesSchema((await me(now, f)).sql).filter((q) => /identities/.test(q))).not.toEqual([]);
      const wanted = await index();
      expect(wanted).toContain("'google'");
      expect(changesSchema((await me(other, f)).sql)).toEqual([]);

      for (const name of ["ID", "SECRET"]) await call(now, owner, "PUT", `/settings/secrets/GOOGLE_CLIENT_${name}`, { value: `g-${name}` });
      await at.rows(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES (?, 'Bo', ?, 1), ('google', 'Cy', ?, 2), ('google', 'Eve-at-Google', ?, 3), (?, 'Eve', ?, 4)`, SSO.OIDC_ISSUER, bo.id, cy.id, eve.id, SSO.OIDC_ISSUER, eve.id);
      await call(now, owner, "POST", "/team/members/suspend", { id: eve.id, suspended: false });
      const first = must(await sso(now, "Bo")).cookie;
      must(await throughProvider(now, must(await as(now, { ...bo, cookie: first }, "POST", "/sign-in/google/link", {})), "Bo-at-Google"));
      expect(await links(bo.id)).toEqual([{ issuer: "google", subject: "Bo-at-Google" }, { issuer: SSO.OIDC_ISSUER, subject: "Bo" }]);
      const browser = { sso: must(await sso(now, "Bo")).cookie, google: must(await google(now, "Bo-at-Google")).cookie };
      const apps = { sso: await connect(now, bo, "Bo"), google: await connect(now, bo, (q) => google(now, "Bo-at-Google", q)) };
      const eves = { cookie: must(await sso(now, "Eve")).cookie, app: await connect(now, eve, "Eve") };
      for (const [name, a] of Object.entries({ ...apps, eves: eves.app })) expect([name, await app(now, a)]).toEqual([name, 200]);

      // ── That version, started on this database, and one that was running all along ──
      for (const v of [old, warm]) expect(changesSchema((await me(v, f)).sql)).toEqual([]);
      expect(await index()).toBe(wanted);
      // It sees the first of the two, which by the index is single sign-on. That goes on; Google waits, and opens nothing.
      expect([await whoIs(old, must(await sso(old, "Bo")).cookie), await whoIs(old, browser.sso), await app(old, apps.sso)]).toEqual([bo.id, bo.id, 200]);
      expect([await whoIs(old, must(await google(old, "Bo-at-Google")).cookie), await whoIs(old, browser.google), await app(old, apps.google)]).toEqual([401, 401, 401]);
      // The same for whoever linked Google first.
      expect([await whoIs(old, must(await sso(old, "Eve")).cookie), await whoIs(old, must(await google(old, "Eve-at-Google")).cookie)]).toEqual([eve.id, 401]);
      expect([await whoIs(old, eves.cookie), await app(old, eves.app)]).toEqual([eve.id, 200]);
      expect([await whoIs(now, browser.sso), await whoIs(now, browser.google), await app(now, apps.sso), await app(now, apps.google)]).toEqual([bo.id, bo.id, 200, 200]);
      // It gives nobody a second one, nor somebody else's, and an account it does not know opens nothing.
      expect((await as(old, { ...bo, cookie: must(await sso(old, "Bo")).cookie }, "POST", "/sign-in/google/link", {})).status).toBeGreaterThanOrEqual(400);
      expect(must(await as(old, ada, "GET", "/team/me")).body.profile.userId).toBe(ada.id);
      const cross = await as(old, ada, "POST", "/sign-in/google/link", {});
      if (cross.status < 400) expect((await throughProvider(old, cross, "Bo-at-Google")).status).toBeGreaterThanOrEqual(400);
      expect(await links(ada.id)).toEqual([]);
      expect((await google(old, "stranger")).cookie).toBe("");
      expect(await links(bo.id)).toHaveLength(2);

      // ── The rules, there and back ──
      const rule = (body: unknown) => call(now, owner, "PATCH", "/sign-in/rules", body);
      await rule({ google: false });
      expect((await google(now, "Bo-at-Google")).cookie).toBe("");
      const loose = must(await google(old, "Bo-at-Google")).cookie; // that version does not know the rule
      expect(loose).not.toBe("");
      expect([await whoIs(now, loose), await whoIs(now, browser.google), await app(now, apps.google), await app(now, apps.sso), await whoIs(now, browser.sso)]).toEqual([401, 401, 401, 200, bo.id]);
      await rule({ google: true });
      // A link that that version made says no domain: it waits for the next sign-in, and is not taken for a good one.
      const cys = must(await google(old, "Cy")).cookie;
      await rule({ google_domains: ["corp.example"] });
      expect([await whoIs(old, cys), await whoIs(now, cys), (await google(now, "Cy")).cookie]).toEqual([cy.id, 401, ""]);
      await rule({ google_domains: [] });

      // ── An admin there takes the sign-in away: both links, and nothing of it opens here ──
      const open = [must(await sso(now, "Bo")).cookie, must(await google(now, "Bo-at-Google")).cookie];
      for (const cookie of open) expect(await whoIs(now, cookie)).toBe(bo.id);
      await call(old, owner, "POST", "/team/members/unlink", { id: bo.id });
      expect(await links(bo.id)).toEqual([]);
      for (const cookie of [...open, ...Object.values(browser)]) expect(await whoIs(now, cookie)).toBe(401);
      for (const [name, a] of Object.entries(apps)) expect([name, await app(now, a)]).toEqual([name, 401]);
      for (const begin of [sso(now, "Bo"), google(now, "Bo-at-Google")]) expect((await begin).cookie).toBe("");

      // ── The owner is no exception there: single sign-on and the token open, Google does not, and removing the sign-in takes both ──
      const own = must(await as(now, owner, "GET", "/team/me")).body.profile.userId as string;
      await at.rows(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('google', 'Own-at-Google', ?, 5), (?, 'Own', ?, 6)`, own, SSO.OIDC_ISSUER, own);
      const mine = { sso: must(await sso(now, "Own")).cookie, google: must(await google(now, "Own-at-Google")).cookie };
      for (const cookie of Object.values(mine)) expect(await whoIs(now, cookie)).toBe(own);
      expect([await whoIs(old, mine.google), await whoIs(old, must(await google(old, "Own-at-Google")).cookie)]).toEqual([401, 401]);
      expect([await whoIs(old, mine.sso), await whoIs(old, must(await sso(old, "Own")).cookie), (await as(old, owner, "GET", "/team/me")).status]).toEqual([own, own, 200]);
      expect(await links(own)).toHaveLength(2);
      await call(old, { ...owner, cookie: mine.sso }, "POST", "/team/members/unlink", { id: own });
      expect(await links(own)).toEqual([]);
      for (const cookie of Object.values(mine)) expect(await whoIs(now, cookie)).toBe(401);
      expect((await as(now, owner, "GET", "/team/me")).status).toBe(200);
      expect(await index()).toBe(wanted);
      expect(changesSchema((await me(now, f)).sql)).toEqual([]);
    }, SSO);
  });

  // Google, codes by email and confirmed addresses came with 0.5.0. Before it, every session that is not from a passkey counted as single sign-on.
  const SSO = { OIDC_ISSUER: "https://saved.example.test", OIDC_CLIENT_ID: "brain", OIDC_CLIENT_SECRET: "secret" };
  it.each(WITH_PASSKEYS.flatMap((from) => [[from, "without", {}], [from, "beside", SSO]] as [string, string, Record<string, string>][]))("back to %s, %s single sign-on: Google, codes by email and confirmed addresses", async (from, beside, vars) => {
    const sso = beside === "beside", newCode = "T".repeat(40);
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, ada, bo } = f.people;
      const call = async (v: Version, who: Who, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), path).body;
      const status = async (v: Version, who: Who) => (await as(v, who, "GET", "/team/me")).status;
      const app = async (v: Version, a: { access: string }) => (await mcp(v, a.access, "tools/list")).status;
      const google = (v: Version, sub: string, query = "") => throughProvider(v, `/sign-in/google/start${query && `?return=oauth&${query}`}`, sub);
      const before = await look(now, f);
      for (const name of ["ID", "SECRET"]) await call(now, owner, "PUT", `/settings/secrets/GOOGLE_CLIENT_${name}`, { value: `g-${name}` });
      await call(now, owner, "PUT", "/sign-in/codes", { on: true, admins: true });
      // This install began without tokens. With them on, AUTH_TOKEN is another way in for the owner.
      const withToken: Who = { id: owner.id, name: "Owner", token: OWNER_TOKEN };
      await call(now, owner, "PATCH", "/config", { TOKEN_SIGN_IN: "on" });
      expect(await status(now, withToken)).toBe(200);

      // ── People, each with an invite ──
      const add = async (name: string, role = "member") => {
        const { member, invite } = await call(now, owner, "POST", "/team/members", { name, email: `${name.toLowerCase()}@example.test`, role });
        return { who: { id: member.userId, name } as Who, email: `${name.toLowerCase()}@example.test`, invite: new URL(invite.link).searchParams.get("invite")! };
      };
      type Added = Awaited<ReturnType<typeof add>>;
      /** Takes up the invite with what this install has beside Google. */
      const joins = async (v: Version, p: Added, device = new Authenticator(ORIGIN)) => p.who.cookie = sso ? must(await throughProvider(v, `/sign-in/start?chosen=1&invite=${p.invite}`, p.who.name)).cookie : await enrol(v, device, { invite: p.invite });
      const confirms = async (p: Added) => {
        const sent = (await at.sent()).length;
        await call(now, p.who, "POST", "/sign-in/codes/address", {});
        await call(now, p.who, "POST", "/sign-in/codes/confirm", { code: await mailedCode(at, sent) });
      };
      // Only Google: a member and an admin. The owner has it beside their passkey.
      const gil = await add("Gil"), gia = await add("Gia", "admin");
      for (const p of [gil, gia]) p.who.cookie = must(await throughProvider(now, `/sign-in/google/start?invite=${p.invite}`, p.who.name)).cookie;
      must(await throughProvider(now, must(await as(now, owner, "POST", "/sign-in/google/link", {})), "Owner"));
      const boss: Who = { ...owner, cookie: must(await google(now, "Owner")).cookie };
      // A confirmed address: an admin and members.
      const kim = await add("Kim", "admin"), kay = await add("Kay"), others = [] as Added[];
      for (const name of ["Paused", "Reset", "Unlinked", "Moved"]) others.push(await add(name));
      for (const p of [kim, kay, ...others]) {
        await joins(now, p);
        await confirms(p);
      }
      // Only codes: she took away her passkey, or her link is of a provider that was used before.
      if (sso) await at.rows(`UPDATE user_identities SET issuer = 'https://former.example.test' WHERE user_id = ?`, kay.who.id);
      else await call(now, kay.who, "POST", "/sign-in/passkey/remove", { id: (await at.rows(`SELECT id FROM passkeys WHERE user_id = ?`, kay.who.id))[0].id });
      const coded: Who[] = [];
      for (const p of [kim, kay]) coded.push({ ...p.who, cookie: must((await withCode(at, now, p.email))!).cookie });
      const [ivo, plain] = [await add("Ivo"), await add("Plain")];
      const newer: [string, Who][] = [["member with Google", gil.who], ["admin with Google", gia.who], ["owner with Google", boss], ["admin with a code", coded[0]], ["member with a code", coded[1]]];
      for (const [name, who] of newer) expect(await as(now, who, "GET", "/team/me").then((a) => [a.status, a.body.profile?.userId]), name).toEqual([200, who.id]);
      const apps = {
        "admin's app with Google": await connect(now, gia.who, (q) => google(now, "Gia", q)),
        "admin's app with a code": await connect(now, kim.who, async (q) => (await withCode(at, now, kim.email, q))!),
        "member's app with a code": await connect(now, kay.who, async (q) => (await withCode(at, now, kay.email, q))!),
      };
      for (const [name, a] of Object.entries(apps)) expect(await app(now, a), name).toBe(200);
      const note = (await call(now, gia.who, "POST", "/capture", { content: "Gia keeps the spare bulbs in the attic.", workspace: "personal" })).id as string;

      // ── The older version ──
      const opensNothing = async (name: string, who: Who) => {
        const [pair, value] = [who.cookie!, who.cookie!.split("=")[1]];
        const [{ id_hash }] = await at.rows(`SELECT id_hash FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`, who.id);
        for (const cookie of [pair, ...[value.slice(2), id_hash, id_hash.slice(2)].map((c) => pair.replace(value, c))]) expect(await status(old, { ...who, cookie }), `${name}: ${cookie === pair ? "as it is" : "edited by hand"}`).toBe(401);
        expect((await as(old, who, "PATCH", "/config", { TIMEZONE: "UTC" })).status, name).toBe(401);
        expect((await as(old, who, "GET", "/approvals?view=to_review")).status, name).toBe(401);
      };
      for (const [name, who] of newer) await opensNothing(name, who);
      const kv = await at.mf.getKVNamespace("OAUTH_KV", from);
      for (const required of sso ? [false, true] : [false]) {
        if (required) await kv.put("config:REQUIRE_SSO", "on");
        for (const [name, a] of Object.entries(apps)) {
          expect(await app(old, a), `${name}, required ${required}`).toBeGreaterThanOrEqual(400);
          const renewed = await refresh(old, a);
          if (renewed.status !== 200) continue;
          Object.assign(a, { access: renewed.body.access_token, refresh: renewed.body.refresh_token });
          expect(await app(old, a), `${name}, renewed, required ${required}`).toBeGreaterThanOrEqual(400);
        }
      }
      await kv.delete("config:REQUIRE_SSO");
      // They cannot sign in there, nor finish what they began here.
      expect((await google(old, "Gil")).status).toBe(404);
      expect((await old.send("POST", "/sign-in/code", { "Content-Type": "application/x-www-form-urlencoded" }, `email=${kay.email}`)).status).toBe(404);
      const begun = [(q: string) => throughProvider(now, `/sign-in/google/start?return=oauth&${q}`, "Gia", old), async (q: string) => (await withCode(at, now, kim.email, q, old))!];
      for (const begin of begun) await expect(connect(now, gia.who, begin)).rejects.toThrow(/^ 400 /);
      // Everybody with another way comes in as before.
      for (const who of [owner, ada, bo]) expect([who.name, await status(old, who), (await signIn(old, f.devices[who.name])).status]).toEqual([who.name, 200, 200]);
      expect(await app(old, bo as { access: string })).toBe(200);
      expect(await status(old, withToken)).toBe(200);
      expect(await status(old, kim.who)).toBe(200);
      if (sso) expect(must(await throughProvider(old, "/sign-in/start", "Kim")).cookie).not.toBe("");
      const fromCode = await enrol(old, new Authenticator(ORIGIN), { code: newCode });
      expect(await as(old, { ...owner, cookie: fromCode }, "GET", "/team/me").then((a) => a.body.profile.userId)).toBe(owner.id);
      // An open invite is for its person, as here.
      await joins(old, ivo);
      expect((await as(old, ivo.who, "GET", "/team/me")).body.profile).toMatchObject({ userId: ivo.who.id });
      // The account sync answers alike whether an address was confirmed or not.
      const asks = async (email: string) => {
        const a = await bearer(old, f.sync, "POST", "/scim/v2/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: email, displayName: "Somebody", active: true });
        return [a.status, a.body?.detail];
      };
      expect(await asks(kay.email)).toEqual(await asks(plain.email));
      sameNotes(before, await look(old, f));

      // What ends a way in there.
      const [paused, reset, unlinked, moved] = others.map((p) => p.who);
      for (const suspended of [true, false]) await call(old, owner, "POST", "/team/members/suspend", { id: paused.id, suspended });
      await call(old, owner, "POST", "/team/members/token", { id: reset.id });
      await call(old, owner, "POST", "/team/members/unlink", { id: unlinked.id });
      for (const email of ["thief@example.test", others[3].email]) await call(old, owner, "POST", "/team/profile", { id: moved.id, email });
      for (const cron of CRONS) expect(await old.cron(cron), cron).toBe("ok");
      const night = await look(old, f);

      // ── And forward again ──
      for (const [name, who] of newer) expect(await status(now, who), name).toBe(200);
      for (const [name, a] of Object.entries(apps)) {
        const renewed = await refresh(now, a);
        expect([name, renewed.status, renewed.status === 200 && await app(now, { access: renewed.body.access_token })]).toEqual([name, 200, 200]);
      }
      expect(must(await google(now, "Gil")).cookie).not.toBe("");
      expect((await withCode(at, now, kay.email))?.cookie).toBeTruthy();
      for (const p of others) expect(await withCode(at, now, p.email), `${p.who.name}: no code opens it`).toBeNull();
      expect((await call(now, gia.who, "GET", `/entry?id=${note}`)).entry.content).toContain("spare bulbs");
      // The nights there write notes of their own and go on deleting the locker Old, so nothing is lost and the rest is as they left it.
      const after = await look(now, f);
      sameNotes(night, after);
      for (const path of ["GET /list?n=100", "GET /export"]) for (const [k, had] of ids(before, path)) expect(ids(after, path).find(([other]) => other === k)![1], k as string).toEqual(expect.arrayContaining(had as string[]));
    }, { ...vars, SETUP_CODE: newCode });
  });

  // The older version writes its log line after the change, and goes on without it.
  it.each(WITH_PASSKEYS.flatMap((from) => ["with", "without"].flatMap((lines) => [[from, lines, "a passkey", {}], [from, lines, "single sign-on", SSO]] as [string, string, string, Record<string, string>][])))("back to %s, %s its log lines, codes beside %s: who is unlinked, reset or suspended there gets in with no code here", async (from, lines, beside, vars) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner } = f.people;
      const call = async (v: Version, who: Who, method: string, path: string, body?: unknown) => must(await as(v, who, method, path, body), path).body;
      await call(now, owner, "PUT", "/sign-in/codes", { on: true, admins: true });
      const people: { name: string; who: Who; email: string }[] = [];
      const add = async (kind: "codes" | "codes, signed out" | "passkey" | "sso", what: string) => {
        const name = `${kind.replace(/\W+/g, "-")}-${what}`, email = `${name}@example.test`;
        const { member, invite } = await call(now, owner, "POST", "/team/members", { name, email, role: "member" });
        const who: Who = { id: member.userId, name }, secret = new URL(invite.link).searchParams.get("invite")!;
        who.cookie = kind === "sso" ? must(await throughProvider(now, `/sign-in/start?chosen=1&invite=${secret}`, name)).cookie : await enrol(now, new Authenticator(ORIGIN), { invite: secret });
        const sent = (await at.sent()).length;
        await call(now, who, "POST", "/sign-in/codes/address", {});
        await call(now, who, "POST", "/sign-in/codes/confirm", { code: await mailedCode(at, sent) });
        // As somebody comes to have only codes: they take away their own last passkey.
        if (kind.startsWith("codes")) {
          await call(now, who, "POST", "/sign-in/passkey/remove", { id: (await at.rows(`SELECT id FROM passkeys WHERE user_id = ?`, who.id))[0].id });
          who.cookie = must((await withCode(at, now, email))!).cookie;
          if (kind === "codes, signed out") must(await as(now, who, "POST", "/sign-in/out", {}));
        }
        people.push({ name, who, email });
        return who.id;
      };
      const ways: Record<string, (id: string) => Promise<unknown>> = {
        unlink: (id) => call(old, owner, "POST", "/team/members/unlink", { id }),
        token: (id) => call(old, owner, "POST", "/team/members/token", { id }),
        suspend: async (id) => { for (const suspended of [true, false]) await call(old, owner, "POST", "/team/members/suspend", { id, suspended }); },
      };
      const todo: [string, string][] = [], sso = beside === "single sign-on";
      for (const kind of sso ? ["sso"] as const : ["codes", "passkey"] as const) for (const what of ["unlink", "token"]) todo.push([await add(kind, what), what]);
      if (!sso) for (const what of ["token", "suspend"]) todo.push([await add("codes, signed out", what), what]);
      const kept = await add(sso ? "sso" : "codes", "kept"), traceless = sso ? "" : await add("codes, signed out", "unlink");
      if (lines === "without") await at.rows(`CREATE TRIGGER no_lines BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'no lines today'); END`);
      const logged = async () => (await at.rows(`SELECT COUNT(*) AS n FROM admin_events`))[0].n as number, had = await logged();
      for (const [id, what] of todo) await ways[what](id);
      if (traceless) await ways.unlink(traceless);
      await new Promise((done) => setTimeout(done, 300));
      expect((await logged()) > had, "log lines").toBe(lines === "with");
      if (lines === "without") await at.rows(`DROP TRIGGER no_lines`);

      for (const { name, who, email } of people) {
        // The one that docs/help/updating.md names: nothing there says that they were unlinked, so they have to be suspended.
        const opens = who.id === kept || who.id === traceless;
        expect(!!(await withCode(at, now, email)), name).toBe(opens);
        if (who.id !== traceless) expect((await as(now, who, "GET", "/team/me")).status, `${name}: the session from before`).toBe(opens ? 200 : 401);
      }
    }, vars);
  });

  it.each(GO_BACK_TO)("back to %s: a notice that this version had not sent yet", async (from) => {
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { owner, bo } = f.people, { design } = f.lockers;
      const queue = async (...calls: [Who, string, unknown][]) => {
        await at.rows(`DELETE FROM notification_outbox`);
        for (const [who, path, body] of calls) must(await as(now, who, "POST", path, body), path);
        await new Promise((done) => setTimeout(done, 500));
        await at.rows(`DELETE FROM notification_outbox WHERE channel <> 'fanout' OR dedupe_key LIKE 'approval_reminder%'`);
        await at.rows(`UPDATE notification_outbox SET status = 'pending', attempts = 0, lease_until = NULL, next_at = 1`);
        const sent = (await at.sent()).length;
        for (let hour = 0; hour < 6; hour++) { expect(await old.cron(CRONS[0])).toBe("ok"); await at.rows(`UPDATE notification_outbox SET next_at = 1 WHERE status = 'pending'`); }
        return (await at.sent()).slice(sent).filter((x) => x.url.includes("resend")).length;
      };
      const request: [Who, string, unknown] = [bo, "/capture", { content: "Bo proposes a yellow logo.", workspace: "company", team: design }];
      expect(await queue(request), "on its own").toBeGreaterThan(0);
      must(await as(now, owner, "POST", "/team/workspaces/members/remove", { team: design, id: owner.id }));
      expect(await queue([bo, "/capture", { content: "Bo proposes a red logo.", workspace: "company", team: design }], [owner, "/team/lockers/join", { team: design, id: design }]), "beside the owner's visit").toBeGreaterThan(0);
      must(await as(now, owner, "PATCH", "/config", { LOCKER_WORDS: "work" })); // a set time is for companies since 0.6.0, and this install is a family
      expect(await queue([bo, "/capture", { content: "Bo proposes a grey logo.", workspace: "company", team: design }], [owner, "/retention", { team: design, days: 30 }]), "beside a set time").toBe(0);
    });
  });

  /** text_changed_at and its trigger, which 0.3.3 brought. 0.3.2 does not know the column, but the trigger stays in the database. */
  it.each([...NEWEST, ...WITH_PASSKEYS])("%s: the day each text was last edited, whichever version writes", async (from) => {
    const files: any[] = [];
    await run(from, [from, "v050"], async (at, f) => {
      const { [from]: old, v050: now } = at.on, { bo } = f.people, id = f.ids["Bo-own"], knows = (v: Version) => v.name !== "v032";
      const post = async (v: Version, path: string, body: unknown) => must(await as(v, bo, "POST", path, body), `${v.name} ${path}`).body;
      const all = () => at.rows(from === "v032" ? `SELECT id, content, tags, created_at, updated_at, vector_ids FROM entries ORDER BY id` : `SELECT * FROM entries ORDER BY id`);
      const trigger = async () => (await at.rows(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'entries_text%'`)).map((r) => r.sql.replace(/IF NOT EXISTS |\s+/g, " ").replace(/\s+/g, " "));
      const wanted = [ENTRY_TEXT_CHANGED_TRIGGER_DDL.replace(/IF NOT EXISTS |\s+/g, " ").replace(/\s+/g, " ")];
      const row = async (i: string) => (await at.rows(`SELECT content, tags, text_changed_at AS stamp, updated_at, ${textAtSql()} AS day FROM entries WHERE id = ?`, i))[0];
      const recent = () => Date.now() - 60_000, DAY_AGO = (n: number) => Date.now() - n * DAY;
      const before = await all();
      if (from !== "v032") expect(await trigger()).toEqual(wanted);
      const first = await me(now, f);
      expect(changesSchema(first.sql).filter((q) => /text_changed/.test(q)).map((q) => q.split(" ")[0])).toEqual(from === "v032" ? ["ALTER", "DROP", "CREATE"] : []);
      expect(await all()).toEqual(before);

      const turn = async (v: Version, round: string) => {
        const { sql } = await me(v, f);
        expect(changesSchema(sql), round).toEqual([]);
        expect(await trigger(), round).toEqual(wanted);
        const day = DAY_AGO(20), i = (await post(v, "/capture", { content: `The ${round} kettle is in the hall cupboard.`, workspace: "personal" })).id as string;
        const setDay = () => at.rows(`UPDATE entries SET text_changed_at = ?, updated_at = ? WHERE id = ?`, day, day, i);
        const attic = `The ${round} kettle is in the attic.`;
        await setDay();
        await post(v, "/update", { id: i, content: attic });
        expect((await row(i)).stamp, `${round}: edited`).toBeGreaterThan(recent());
        await setDay();
        await post(v, "/undo", { id: i });
        expect(await row(i), `${round}: undone`).toMatchObject({ content: expect.stringContaining("hall"), stamp: expect.toSatisfy((t: number) => t > recent()) });
        await post(v, "/update", { id: i, content: attic });
        await setDay();
        await post(v, "/update", { id: i, content: attic, tags: ["kitchen"] });
        expect(await row(i), `${round}: another tag`).toMatchObject({ stamp: day, updated_at: expect.toSatisfy((t: number) => t > recent()) });
        await post(v, "/share", { id: i, workspace: "company", team: f.lockers.field });
        await post(v, "/share", { id: i, workspace: "personal" });
        expect((await row(i)).stamp, `${round}: shared and taken back`).toBe(day);
        // In the trash and back: with the day, but in 0.3.2 without it. Then it reads as the last time anything was written to it.
        const throwAndRestore = async (one: Version, other: Version) => {
          await post(one, "/forget", { id: i });
          const { nonce } = (await as(other, bo, "GET", "/trash?limit=50")).body.items.find((x: any) => x.id === i);
          await post(other, "/restore", { id: i, nonce });
          return (await row(i)).stamp;
        };
        expect(await throwAndRestore(v, v), `${round}: restored`).toBe(knows(v) ? day : null);
        if (!knows(v)) expect((await row(i)).day).toBeGreaterThan(day);
        await setDay();
        for (const [one, other] of [[now, old], [old, now]]) {
          expect(await throwAndRestore(one, other), `${round}: thrown away on ${one.name}, restored on ${other.name}`).toBe(knows(now) && knows(old) ? day : null);
          await setDay();
        }
        // In a backup, and put back: also a file of the other version.
        const file = must(await as(v, bo, "GET", "/export")).body, e = file.entries.find((x: any) => x.id === i);
        expect(e.text_changed_at, `${round}: in the backup`).toBe(knows(v) ? day : undefined);
        files.push({ ...file, edges: [], entries: [e] });
        for (const [n, x] of files.entries()) {
          await post(v, "/import", { ...x, entries: [{ ...x.entries[0], id: `${round}-${n}` }] });
          expect((await row(`${round}-${n}`)).stamp ?? undefined, `${round}: file ${n} put back`).toBe(knows(v) ? x.entries[0].text_changed_at : undefined);
        }
        // Typed by hand, the mark of a digest is a new text.
        await setDay();
        await post(v, "/update", { id: i, content: `${attic}\n\n[Digest: d9]` });
        expect((await row(i)).stamp, `${round}: a typed mark`).toBeGreaterThan(recent());

        // A digest of the night marks the notes it sums up.
        const bulbs: string[] = [];
        for (let n = 0; n < 12; n++) bulbs.push((await post(v, "/capture", { content: `${round}: bed ${n} has ${n * 7 + 3} bulbs of kind ${"abcdefghijkl"[n].repeat(5)}.`, tags: [`bulbs-${round}`], workspace: "personal" })).id);
        await at.rows(`UPDATE entries SET text_changed_at = ?, importance_score = 1 WHERE id IN (SELECT value FROM json_each(?))`, day, JSON.stringify(bulbs));
        await at.rows(`UPDATE maintenance_cursor SET workspace_id = COALESCE((SELECT MAX(workspace_id) FROM entries WHERE workspace_id < (SELECT workspace_id FROM entries WHERE id = ?)), '~')`, i);
        await v.bill();
        expect(await v.cron(CRONS[1])).toBe("ok");
        expect((await v.bill()).failed).toEqual([]);
        for (const b of bulbs) expect(await row(b), `${round}: in a digest`).toMatchObject({ content: expect.stringContaining("[Digest: "), stamp: day });
      };
      await turn(now, "first");
      await turn(old, "second");
      await turn(now, "third");

      // Both at the same moment: one of the two texts, and its day.
      await at.rows(`UPDATE entries SET text_changed_at = ? WHERE id = ?`, DAY_AGO(20), id);
      const texts = [old, now].map((v) => `Bo keeps the spare key under the pot of ${v.name}.`);
      const both = await Promise.all([old, now].map((v, k) => as(v, bo, "POST", "/update", { id, content: texts[k] })));
      const ok = texts.filter((_, k) => both[k].status === 200);
      expect(ok.length).toBeGreaterThan(0);
      expect(both.every((a) => a.status < 500)).toBe(true);
      expect(ok).toContain((await row(id)).content);
      expect((await row(id)).stamp).toBeGreaterThan(recent());
      for (const v of [old, now]) expect((await as(v, bo, "GET", "/recall?query=spare+key+pot+of&synthesize=0")).body.results[0].id).toBe(id);
    });
  });

  if (version === "v020") it("0.2.0, then 0.3.3, then this version: the same as straight to this one", async () => {
    const end = (names: string[]) => run("v020", names, async (at, f) => {
      for (const name of names) expect((await me(at.on[name], f)).status).toBe(200);
      return { schema: await schema(at), notes: await at.rows(`SELECT * FROM entries ORDER BY id`), seen: await look(at.on.v050, f) };
    });
    const [straight, slow] = [await end(["v050"]), await end(["v033", "v050"])];
    expect(slow.schema).toEqual(straight.schema);
    expect(slow.notes).toEqual(straight.notes);
    expect(statuses(slow.seen)).toEqual(statuses(straight.seen));
    expect(lost(straight.seen, slow.seen)).toEqual([]);
  });
});

/** Single sign-on in use, as 0.3.3 left it: who was signed in and which app was connected stay so, as long as nobody touches the provider's address. */
export const singleSignOn = () => describe.runIf(WORK).concurrent("single sign-on in use", () => {
  afterAll(cleanTemp);
  const values = (issuer: string) => ({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: "brain", OIDC_CLIENT_SECRET: "secret" });
  const sso = (issuer: string) => ({ ...(!issuer.includes("saved") && values(issuer)), SETUP_CODE: "" });
  it.each([
    // Saved in Settings and not set as variables of the Worker, which is how most have it.
    ["https://saved.example.test", ""],
    ["https://plain.example.test", "https://plain.example.test/"],
    ["https://slash.example.test/", "https://slash.example.test"],
    ["https://case.example.test/Tenants/ACME", "https://case.example.test/tenants/acme"],
  ])("%s", async (issuer, respelled) => {
    const state = `state/sso-${new URL(issuer).host}`;
    const at = await open(["v033"], state, undefined, sso(issuer));
    let ownInvite = "";
    const people: Record<string, Who> = {}, apps: Record<string, Awaited<ReturnType<typeof connect>>> = {};
    try {
      const v = at.on.v033, owner: Who = { id: "", name: "owner", token: OWNER_TOKEN };
      if (!respelled) for (const [name, value] of Object.entries(values(issuer))) must(await as(v, owner, "PUT", `/settings/secrets/${name}`, { value }), name);
      must(await throughProvider(v, must(await as(v, owner, "POST", "/sign-in/link", {}), "linking the owner"), "owner"), "the owner at the provider");
      const made = must(await as(v, owner, "POST", "/team/members", { name: "Bo", email: "bo@example.test" })).body;
      const invite = made.invite?.link ?? must(await as(v, owner, "POST", "/team/members/invite", { id: made.member.userId })).body.link;
      must(await throughProvider(v, `${new URL(invite).pathname}${new URL(invite).search}`, "bo"), "Bo's invite");
      // An admin with only a token could invite themselves in 0.3.3. That invite is still open when the update comes.
      const ada = must(await as(v, owner, "POST", "/team/members", { name: "Ada", email: "ada@example.test", role: "admin" })).body;
      const own = new URL(must(await as(v, { id: ada.member.userId, name: "ada", token: ada.token }, "POST", "/team/members/invite", { id: ada.member.userId }), "Ada's own invite").body.link);
      ownInvite = `${own.pathname}${own.search}`;
      for (const name of ["owner", "bo"]) {
        const { cookie } = must(await throughProvider(v, "/sign-in/start", name), name);
        people[name] = { id: "", name, cookie };
        people[name].id = must(await as(v, people[name], "GET", "/team/me")).body.profile.userId;
        apps[name] = await connect(v, people[name], name);
        must(await mcp(v, apps[name].access, "tools/list"));
      }
      expect(await at.rows(`SELECT DISTINCT issuer FROM user_identities`)).toEqual([{ issuer }]);
    } finally { await at.close(); }

    const seen = async (v: Version, name: string) => {
      const me = await as(v, people[name], "GET", "/team/me");
      const app = (await mcp(v, apps[name].access, "tools/list")).status;
      const renewed = await refresh(v, apps[name]);
      const after = renewed.status === 200 ? (await mcp(v, renewed.body.access_token, "tools/list")).status : 0;
      return [me.status === 200 && me.body.profile.userId !== people[name].id ? "somebody else" : me.status, app, renewed.status, after];
    };
    const updated = async <T>(to: string, use: (at: Install) => Promise<T>) => {
      const copy = await open(["v050"], `${state}-copy`, state, sso(to));
      try { return await use(copy); } finally { await copy.close(); rmSync(join(tmpdir(), `${state}-copy`), { recursive: true, force: true }); }
    };
    for (const required of [false, true]) {
      // The same address: everything goes on, and so does signing in.
      await updated(issuer, async ({ on: { v050: v } }) => {
        if (required) must(await as(v, people.owner, "PATCH", "/config", { REQUIRE_SSO: "on" }));
        for (const name of ["owner", "bo"]) expect([required, name, ...(await seen(v, name))]).toEqual([required, name, 200, 200, 200, 200]);
        const refused = await throughProvider(v, ownInvite, "ada");
        expect([refused.status, refused.text]).toEqual([403, expect.stringContaining("Ask an admin for a new one, or the owner if you are an admin yourself.")]);
        const again = must(await throughProvider(v, "/sign-in/start", "bo"));
        expect((await as(v, { ...people.bo, cookie: again.cookie }, "GET", "/team/me")).body.profile.userId).toBe(people.bo.id);
      });
      if (!respelled) continue;
      // Spelled in another way since: the provider does not answer to that, so nobody can sign in through it. Sessions end, and an app waits.
      await updated(respelled, async ({ on: { v050: v }, mf }) => {
        if (required) await (await mf.getKVNamespace("OAUTH_KV", "v050")).put("config:REQUIRE_SSO", "on");
        expect([required, ...(await seen(v, "bo"))]).toEqual([required, 401, ...(required ? [503, 200, 503] : [200, 200, 200])]);
        expect((await throughProvider(v, "/sign-in/start", "bo")).status).toBeGreaterThanOrEqual(400);
      });
    }
  });
});
