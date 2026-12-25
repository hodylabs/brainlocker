/**
 * Sensitive data check: a card number does not get into a shared locker unnoticed, on any write path. Off by default, and
 * nothing in My Locker is ever checked. The number is a published test number that belongs to nobody.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importExportPayload } from "../../src/entries/import";
import { loadIntegration, notionProvider, saveIntegration } from "../../src/integrations";
import { makeMirrorStore, settleProgress } from "../../src/integrations/mirror";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { undoGroup } from "../../src/memory/undo";
import { resolveConfig } from "../../src/config";
import { drainTeamDeletion } from "../../src/teams/delete";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const CARD = "4242 4242 4242 4242";
const TEXT = `Pay the venue with ${CARD} on Friday.`;
const KEY = ["gh", "p_", "Kq8Zr2Lm5Xp7Vb3Tn9Wc1Hd4Jg6Ya0Fs8Kq8Zr2Lm"].join("");
/** In any way of writing it. */
const LEAK = /4242[ -]?4242/;
const SIDE = "ws-side";

let t: ApprovalTeam;
let logged: string[];

const mode = (value: "off" | "warn" | "block") => saveOrganizationSettings(t.env, t.admin.id, { SENSITIVE_CHECK: value });
const saved = () => t.rows(`SELECT actor_id, workspace_id, payload FROM admin_events WHERE event = 'sensitive_saved_anyway'`);
/** The tables a note, project or skill of this locker can be in, as text. */
async function inLocker(ws: string): Promise<string> {
  return JSON.stringify([
    await t.rows(`SELECT * FROM entries WHERE workspace_id = ?`, ws), await t.rows(`SELECT * FROM projects WHERE workspace_id = ?`, ws),
    await t.rows(`SELECT v.*, s.name FROM skill_versions v JOIN skills s ON s.id = v.skill_id WHERE s.workspace_id = ?`, ws),
    await t.rows(`SELECT * FROM entry_versions WHERE workspace_id = ?`, ws),
  ]);
}
const content = async (id: string) => (await t.row(`SELECT content FROM entries WHERE id = ?`, id))?.content as string | undefined;
const inShared = (extra: Record<string, unknown> = {}, who: Person = t.admin) => t.seed(who, t.team, extra);

beforeEach(async () => {
  logged = [];
  for (const level of ["log", "info", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(a => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" ")); });
  }
  t = await makeApprovalTeam();
  await t.setMode("open");
  await t.run(`INSERT INTO workspaces (id, kind, name, share_mode, created_at) VALUES (?, 'company', 'Side', 'open', ?)`, SIDE, Date.now() + 1000);
  await t.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'owner', 1)`, t.admin.id, SIDE);
});
afterEach(async () => {
  try {
    expect(logged.join("\n")).not.toMatch(LEAK);
    expect(JSON.stringify(await t.rows(`SELECT * FROM admin_events`))).not.toMatch(LEAK);
  } finally {
    try { await t.close(); } finally { vi.restoreAllMocks(); }
  }
});

/** One write by the owner that would put the number into the shared locker. `send(confirm)` makes the call; `prepare` runs once, before the setting. */
interface Path { name: string; prepare?: () => Promise<unknown>; send: (confirm?: unknown) => Promise<{ status: number; body: any }> }
let id = "";
const post = (path: string, body: () => Record<string, unknown>, method = "POST") =>
  (confirm?: unknown) => t.rest(t.admin, method, path, { ...body(), ...(confirm === undefined ? {} : { confirm_sensitive: confirm }) });
const browser = (path: () => string, body: () => Record<string, unknown> | Promise<Record<string, unknown>>, method = "POST") =>
  async (confirm?: unknown) => t.signedIn(t.admin, method, path(), { ...await body(), ...(confirm === undefined ? {} : { confirm_sensitive: confirm }) });
const skill = (text = TEXT) => ({ description: "How we pay.", text });
const draftOf = async () => (await t.row(`SELECT hash, created_at FROM skill_versions WHERE skill_id = ? AND state = 'draft'`, id))!;
const newSkill = async (text: string, action = "draft") => { id = (await t.signedIn(t.admin, "POST", "/skills", { locker: { kind: "company" }, name: "pay", ...skill(text), action })).body.id; };

const PATHS: Path[] = [
  { name: "POST /capture", send: post("/capture", () => ({ content: TEXT, workspace: "company", team: t.team })) },
  { name: "POST /capture, in a tag", send: post("/capture", () => ({ content: "The venue", tags: ["4242424242424242"], workspace: "company", team: t.team })) },
  { name: "POST /capture, put together by taking out a hashtag", send: post("/capture", () => ({ content: "Pay with 4242 4242 #venue 4242 4242", workspace: "company", team: t.team })) },
  { name: "POST /capture, as the name of a project", send: post("/capture", () => ({ content: "The venue", project: "4242-4242-4242-4242", workspace: "company", team: t.team })) },
  { name: "POST /capture, as the source", send: post("/capture", () => ({ content: "The venue", source: "4242424242424242", workspace: "company", team: t.team })) },
  { name: "POST /share, in the source", prepare: async () => { id = await t.seed(t.admin, undefined, { source: "4242424242424242" }); }, send: post("/share", () => ({ id, workspace: "company", team: t.team })) },
  { name: "POST /update, in a tag", prepare: async () => { id = await inShared(); }, send: post("/update", () => ({ id, content: "The venue", tags: ["4242-4242-4242-4242"] })) },
  { name: "POST /update", prepare: async () => { id = await inShared(); }, send: post("/update", () => ({ id, content: TEXT })) },
  { name: "POST /append", prepare: async () => { id = await inShared(); }, send: post("/append", () => ({ id, addition: TEXT })) },
  { name: "POST /append, across the join", prepare: async () => { id = await inShared({ content: "Pay with 4242 4242" }); }, send: post("/append", () => ({ id, addition: "4242 4242" })) },
  { name: "POST /share", prepare: async () => { id = await t.seed(t.admin, undefined, { content: TEXT }); }, send: post("/share", () => ({ id, workspace: "company", team: t.team })) },
  { name: "POST /undo", prepare: async () => { id = await inShared({ content: TEXT }); expect((await t.rest(t.admin, "POST", "/update", { id, content: "Clean" })).status).toBe(200); }, send: post("/undo", () => ({ id })) },
  { name: "POST /restore", prepare: async () => { id = await inShared({ content: TEXT }); expect((await t.rest(t.admin, "POST", "/forget", { id })).status).toBe(200); }, send: post("/restore", () => ({ id })) },
  { name: "POST /restore, in the source", prepare: async () => { id = await inShared({ source: "4242424242424242" }); expect((await t.rest(t.admin, "POST", "/forget", { id })).status).toBe(200); }, send: post("/restore", () => ({ id })) },
  { name: "POST /decisions/outcome", prepare: async () => { id = await inShared({ tags: '["ledger:decision"]' }); }, send: post("/decisions/outcome", () => ({ id, result: "right", note: TEXT })) },
  { name: "POST /projects", send: post("/projects", () => ({ id: "venue", name: "Venue", description: TEXT, workspace: "company", team: t.team })) },
  { name: "PATCH /projects/:id", prepare: async () => { expect((await t.rest(t.admin, "POST", "/projects", { id: "venue", name: "Venue", workspace: "company", team: t.team })).status).toBeLessThan(300); }, send: post("/projects/venue", () => ({ description: TEXT, workspace: "company", team: t.team }), "PATCH") },
  { name: "POST /skills", send: browser(() => "/skills", () => ({ locker: { kind: "company" }, name: "pay", ...skill(), action: "publish" })) },
  { name: "POST /skills as a draft", send: browser(() => "/skills", () => ({ locker: { kind: "company" }, name: "pay", ...skill(), action: "draft" })) },
  { name: "PUT /skills/:id/versions/:n", prepare: () => newSkill("Clean"), send: browser(() => `/skills/${id}/versions/1`, async () => ({ ...skill(), hash: (await draftOf()).hash, base_version: 0 }), "PUT") },
  { name: "POST /skills/:id/versions/:n/publish", prepare: () => newSkill(TEXT), send: browser(() => `/skills/${id}/versions/1/publish`, async () => ({ ...await draftOf(), base_version: 0 })) },
  { name: "POST /skills/:id/copy from My Locker", prepare: async () => { id = (await t.signedIn(t.admin, "POST", "/skills", { locker: { kind: "personal" }, name: "pay", ...skill(), action: "publish" })).body.id; },
    send: browser(() => `/skills/${id}/copy`, async () => ({ locker: { kind: "company" }, hash: (await t.row(`SELECT hash FROM skill_versions WHERE skill_id = ?`, id))!.hash })) },
];

describe.each(PATHS)("$name", ({ prepare, send }) => {
  beforeEach(async () => { id = ""; await t.setRole(t.admin, "owner"); await prepare?.(); });

  it("warn: asks, saves nothing, and saves the same call once the person said yes", async () => {
    await mode("warn");
    const before = await inLocker(t.team);
    const teamName = (await t.row(`SELECT name FROM workspaces WHERE id = ?`, t.team)).name;
    expect(teamName).toBeTruthy();
    for (const confirm of [undefined, false, true, "true", 1, "background", SIDE]) {
      const res = await send(confirm);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toEqual({ ok: false, error: expect.stringMatching(/^This looks like it contains a payment card number, and other people can read this locker\. .+\?$/), code: "sensitive_warning", kind: "payment_card", team: { id: t.team, name: teamName } });
    }
    expect(await inLocker(t.team)).toBe(before);
    expect(await saved()).toEqual([]);

    const yes = await send(t.team);
    expect(yes.status, JSON.stringify(yes.body)).toBeLessThan(300);
    expect(await inLocker(t.team)).toMatch(/4242/);
    const events = await saved();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_id: t.admin.id, workspace_id: t.team });
    expect(JSON.parse(events[0].payload)).toEqual({ teamId: t.team, kind: "payment_card" });
  });

  it("block: refused, also when it is confirmed", async () => {
    await mode("block");
    const before = await inLocker(t.team);
    for (const confirm of [undefined, t.team]) {
      const res = await send(confirm);
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(res.body).toEqual({ ok: false, error: expect.stringContaining("that is not allowed in a shared locker"), code: "sensitive_blocked", kind: "payment_card" });
    }
    expect(await inLocker(t.team)).toBe(before);
    expect(await saved()).toEqual([]);
  });

  it("off: saved as always, and nothing is recorded", async () => {
    const res = await send();
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    expect(await inLocker(t.team)).toMatch(/4242/);
    expect(await saved()).toEqual([]);
  });
});

describe("what the check leaves alone", () => {
  /** How often the setting was read. */
  function settingReads() {
    const prepare = vi.spyOn(t.env.DB, "prepare");
    return () => prepare.mock.calls.filter(([sql]) => sql.includes("'SENSITIVE_CHECK'")).length;
  }

  it("My Locker: never checked, and the setting is not even read", async () => {
    await mode("block");
    const reads = settingReads();
    const out = await t.rest(t.admin, "POST", "/capture", { content: TEXT, workspace: "personal" });
    expect(out.status).toBe(200);
    expect((await t.rest(t.admin, "POST", "/append", { id: out.body.id, addition: TEXT })).status).toBe(200);
    expect((await t.rest(t.admin, "POST", "/update", { id: out.body.id, content: `${TEXT} Again.` })).status).toBe(200);
    expect((await t.signedIn(t.admin, "POST", "/skills", { locker: { kind: "personal" }, name: "pay", ...skill(), action: "publish" })).status).toBe(200);
    expect(reads()).toBe(0);
  });

  it("taking a note back to My Locker", async () => {
    id = await inShared({ content: TEXT });
    await mode("block");
    expect((await t.rest(t.admin, "POST", "/share", { id, workspace: "personal" })).status).toBe(200);
  });

  it("a text with nothing in it: no statement for the setting", async () => {
    await mode("block");
    const reads = settingReads();
    expect((await t.rest(t.admin, "POST", "/capture", { content: "Order 1234567890123 ships on 2026-12-01", workspace: "company", team: t.team })).status).toBe(200);
    expect(reads()).toBe(0);
  });

  it("an addition to a note that has the number already", async () => {
    id = await inShared({ content: TEXT });
    await mode("block");
    expect((await t.rest(t.admin, "POST", "/append", { id, addition: "Paid." })).status).toBe(200);
  });

  it.each([["the text", { content: TEXT }], ["a tag", { tags: '["4242424242424242"]' }], ["the source", { source: "4242424242424242" }]])("an edit of a note that has the number in %s already, but not another number", async (_where, extra) => {
    id = await inShared(extra);
    const update = (content: string) => t.rest(t.admin, "POST", "/update", { id, content });
    await mode("block");
    expect(await update(`${TEXT} And with 5555 5555 5555 4444.`)).toMatchObject({ status: 422, body: { code: "sensitive_blocked" } });
    expect((await update(`Changed. ${TEXT}`)).status).toBe(200);
    expect((await t.mcp(t.admin, "update", { id, content: `Again. ${TEXT}` })).ok).toBe(true);
    await mode("warn");
    expect((await update(`Once more. ${TEXT}`)).status).toBe(200);
    expect(await saved()).toEqual([]);
  });

  it("but not when somebody took the number out while the edit was on its way", async () => {
    id = await inShared({ content: TEXT });
    await mode("block");
    const { batch } = t.env.DB;
    t.env.DB.batch = (async (statements: (D1PreparedStatement & { sourceSql?(): string })[]) => {
      if (statements.some((s) => s.sourceSql?.().startsWith("UPDATE entries AS e SET content"))) {
        t.env.DB.batch = batch;
        await t.run(`UPDATE entries SET content = 'Clean' WHERE id = ?`, id);
      }
      return batch.call(t.env.DB, statements);
    }) as typeof batch;
    expect(await t.rest(t.admin, "POST", "/update", { id, content: `Changed. ${TEXT}` })).toMatchObject({ status: 422, body: { code: "sensitive_blocked" } });
    expect(await content(id)).toBe("Clean");
  });
});

it("a confirmation never lets a credential through", async () => {
  await mode("warn");
  const before = await t.stored();
  const res = await t.rest(t.admin, "POST", "/capture", { content: `${TEXT} ${KEY}`, workspace: "company", team: t.team, confirm_sensitive: t.team });
  expect(res.status).toBe(422);
  expect(res.body).toHaveProperty("code", "secret_refused");
  expect(await t.stored()).toBe(before);
});

it.each([["content", TEXT], ["tags", JSON.stringify([CARD])], ["source", CARD], ["when_label", CARD]])("a share takes only the %s that was checked", async (column, value) => {
  id = await t.seed(t.admin, undefined, { content: "Clean" });
  await mode("block");
  const { batch, prepare } = t.env.DB;
  let moving = false;
  t.env.DB.prepare = (sql: string) => { moving ||= sql.startsWith("UPDATE entries SET workspace_id"); return prepare.call(t.env.DB, sql); };
  t.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
    if (moving) {
      Object.assign(t.env.DB, { batch, prepare });
      await t.run(`UPDATE entries SET ${column} = ? WHERE id = ?`, value, id);
    }
    return batch.call(t.env.DB, statements);
  }) as typeof batch;
  expect((await t.rest(t.admin, "POST", "/share", { id, workspace: "company", team: t.team })).status).toBe(409);
  expect(await inLocker(t.team)).not.toMatch(LEAK);
});

it.each([["tags", JSON.stringify([CARD])], ["source", CARD], ["when_label", CARD]])("a request is made only after the %s it has now was checked", async (column, value) => {
  id = await t.seed(t.sam, undefined, { content: "Clean" });
  await t.setMode("approval"); await mode("block");
  const { batch } = t.env.DB;
  t.env.DB.batch = (async (statements: (D1PreparedStatement & { sourceSql?(): string })[]) => {
    if (statements.some((s) => s.sourceSql?.().includes("INSERT INTO share_requests"))) {
      t.env.DB.batch = batch;
      await t.run(`UPDATE entries SET ${column} = ? WHERE id = ?`, value, id);
    }
    return batch.call(t.env.DB, statements);
  }) as typeof batch;
  expect((await t.rest(t.sam, "POST", "/share", { id, team: t.team })).status).toBe(column === "when_label" ? 202 : 422);
  expect(JSON.stringify(await t.rows(`SELECT * FROM share_requests`))).not.toMatch(LEAK);
  expect(await t.rows(`SELECT 1 FROM share_requests`)).toHaveLength(column === "when_label" ? 1 : 0);
});

it("a note comes back from the trash only into the locker it was looked at for", async () => {
  id = await inShared({ content: "Clean" });
  expect((await t.rest(t.admin, "POST", "/forget", { id })).status).toBe(200);
  const { batch } = t.env.DB;
  t.env.DB.batch = (async (statements: (D1PreparedStatement & { sourceSql?(): string })[]) => {
    if (statements.some((s) => s.sourceSql?.().includes("DELETE FROM entries_trash"))) {
      t.env.DB.batch = batch;
      await t.run(`UPDATE entries_trash SET workspace_id = ?1, row_json = json_set(row_json, '$.workspace_id', ?1) WHERE id = ?2`, SIDE, id);
    }
    return batch.call(t.env.DB, statements);
  }) as typeof batch;
  expect((await t.rest(t.admin, "POST", "/restore", { id })).status).toBe(409);
  expect(await t.rows(`SELECT 1 FROM entries WHERE id = ?`, id)).toHaveLength(0);
  expect(await t.row(`SELECT workspace_id AS ws FROM entries_trash WHERE id = ?`, id)).toEqual({ ws: SIDE });
});

/** The next append reads the note, and then this lands before its write. */
function afterTheRead(then: () => Promise<unknown>) {
  const prepare = t.env.DB.prepare;
  t.env.DB.prepare = (sql: string) => {
    const statement = prepare.call(t.env.DB, sql);
    if (!sql.startsWith("SELECT content, tags, source, vector_ids")) return statement;
    t.env.DB.prepare = prepare;
    return { bind: (...args: unknown[]) => ({ first: async () => { const row = await statement.bind(...args).first(); await then(); return row; } }) } as unknown as D1PreparedStatement;
  };
}
it.each([
  ["a card number", "4242 4242", "4242 4242", "sensitive_blocked"],
  ["a private key", ["-----BEGIN", "PRIVATE KEY-----"].join(" "), KEY.slice(3) + KEY.slice(3), "secret_refused"],
])("two additions at the same moment that each hold half of %s", async (_name, first, second, code) => {
  id = await inShared({ content: "Hello" });
  // The first change by a person adds a tag, and a changed tag is a new attempt anyway. The next ones change no tag.
  expect((await t.rest(t.admin, "POST", "/append", { id, addition: "Pay with" })).status).toBe(200);
  await mode("block");
  let landed: number | undefined;
  afterTheRead(async () => { landed = (await t.rest(t.admin, "POST", "/append", { id, addition: first })).status; });
  const res = await t.rest(t.admin, "POST", "/append", { id, addition: second });
  expect(landed).toBe(200);
  expect(res.status).toBe(422);
  expect(res.body.code).toBe(code);
  expect(await content(id)).not.toContain(second === first ? `${first} ${first}` : second);
  expect(await t.rows(`SELECT seq FROM entry_versions WHERE entry_id = ?`, id)).toHaveLength(2);
});

/** A save that the model merges into the note `into`. */
async function captureMerged(into: string, merged: string, body: Record<string, unknown>) {
  expect((await t.rest(t.admin, "PATCH", "/config", { AUTO_REWRITE_SIMILAR: "on" })).status).toBe(200);
  t.query.mockResolvedValue({ matches: [{ id: into, score: 0.93, metadata: { parentId: into, workspace_id: t.team } }] });
  t.state.ai = JSON.stringify({ action: "merge", target_id: into, merged_content: merged });
  return t.rest(t.admin, "POST", "/capture", { ...body, workspace: "company", team: t.team });
}

it("undoing a merge does not bring back a note with the number in its source", async () => {
  id = await inShared({ content: "The venue is in Rome" });
  const merged = await captureMerged(id, "The venue is in Rome, by the river", { content: "The venue is by the river", source: "4242424242424242" });
  expect(merged.body.id).toBe(id);
  await mode("block");
  expect(await t.rest(t.admin, "POST", "/undo", { id })).toMatchObject({ status: 422, body: { code: "sensitive_blocked" } });
  expect(await t.rows(`SELECT id FROM entries WHERE workspace_id = ?`, t.team)).toHaveLength(1);
});

it("a credential in the source is not shared, not restored, and not moved with a deleted locker", async () => {
  id = await t.seed(t.admin, undefined, { source: KEY });
  expect((await t.rest(t.admin, "POST", "/share", { id, workspace: "company", team: t.team })).status).toBe(422);
  id = await inShared({ source: KEY });
  expect((await t.rest(t.admin, "POST", "/forget", { id })).status).toBe(200);
  expect((await t.rest(t.admin, "POST", "/restore", { id })).status).toBe(422);
  id = await t.seed(t.sam, SIDE, { source: KEY });
  await t.run(`UPDATE workspaces SET deleting = ? WHERE id = ?`, JSON.stringify({ to: "team", target: t.team, by: t.admin.id, at: Date.now(), nonce: "n" }), SIDE);
  for (let i = 0; i < 5 && !(await drainTeamDeletion(t.env, SIDE)).done; i++);
  expect((await t.row(`SELECT workspace_id FROM entries WHERE id = ?`, id)).workspace_id).toBe(t.sam.personal);
});

it.each(["block", "off"] as const)("a model that puts a number together out of two notes, in mode %s", async (value) => {
  const other = await inShared({ content: "The first half is 4242 4242" });
  await mode(value);
  const res = await captureMerged(other, `The first half is 4242 4242, the number ${CARD}`, { content: "The second half is 4242 4242" });
  // In mode block both notes stay as they are.
  expect(res.body.id === other).toBe(value === "off");
  expect(LEAK.test((await content(other))!.replace(/^The first half is 4242 4242/, ""))).toBe(value === "off");
});

describe("AI apps", () => {
  const TOOLS: [string, () => Promise<Record<string, unknown>>][] = [
    ["remember", async () => ({ content: TEXT, workspace: "company", team: t.team })],
    ["append", async () => ({ id: await inShared(), addition: TEXT })],
    ["update", async () => ({ id: await inShared(), content: TEXT })],
    ["share", async () => ({ id: await t.seed(t.admin, undefined, { content: TEXT }), workspace: "company", team: t.team })],
    ["resolve", async () => ({ id: await inShared({ tags: '["ledger:decision"]' }), action: "outcome", result: "right", note: TEXT })],
    ["save_skill", async () => ({ name: "pay", ...skill(), locker: "company" })],
    ["undo", async () => { id = await inShared({ content: TEXT }); await t.rest(t.admin, "POST", "/update", { id, content: "Clean" }); return { id }; }],
  ];
  it.each(TOOLS)("%s: told to ask the person, then saved; blocked in mode block", async (tool, prepare) => {
    const args = await prepare();
    const before = await inLocker(t.team);
    await mode("block");
    const no = await t.mcp(t.admin, tool, { ...args, confirm_sensitive: t.team });
    expect(no.ok).toBe(false);
    expect(no.text).toContain("not allowed in a shared locker");
    await mode("warn");
    const ask = await t.mcp(t.admin, tool, args);
    expect(ask.ok).toBe(false);
    expect(ask.text).toMatch(/sensitive_warning, payment_card.*Only after they say yes, make the same call again with confirm_sensitive: "[^" ]+"\.$/);
    expect(await inLocker(t.team)).toBe(before);
    const yes = await t.mcp(t.admin, tool, { ...args, confirm_sensitive: t.team });
    expect(yes.ok, yes.text).toBe(true);
    expect(await inLocker(t.team)).toMatch(/4242/);
    expect(await saved()).toHaveLength(1);
    expect(no.text + ask.text).not.toMatch(LEAK);
  });
});

describe("a yes counts for the locker it was given for", () => {
  /** The first batch that writes the outcome finds the note in the other locker. */
  const movedMeanwhile = () => {
    const { batch } = t.env.DB;
    t.env.DB.batch = (async (statements: (D1PreparedStatement & { sourceSql?(): string })[]) => {
      if (statements.some((s) => s.sourceSql?.().startsWith("UPDATE entries AS e SET content"))) {
        t.env.DB.batch = batch;
        await t.run(`UPDATE entries SET workspace_id = ? WHERE id = ?`, SIDE, id);
      }
      return batch.call(t.env.DB, statements);
    }) as typeof batch;
  };
  it("an outcome of a note that goes to another locker while it is saved", async () => {
    id = await inShared({ tags: '["ledger:decision"]' }); await mode("warn");
    movedMeanwhile();
    const outcome = (confirm_sensitive: unknown) => t.rest(t.admin, "POST", "/decisions/outcome", { id, result: "right", note: TEXT, confirm_sensitive });
    expect(await outcome(t.team)).toMatchObject({ status: 409, body: { code: "sensitive_warning", team: { id: SIDE } } });
    expect(await inLocker(SIDE)).not.toMatch(LEAK);
    expect((await outcome(SIDE)).status).toBe(200);
  });
});

describe("a skill that goes to another locker between the check and the write", () => {
  /** Moves it just before the statement that holds `part`, in a batch or on its own. */
  const moveBefore = (part: string) => {
    const db = t.env.DB as any; const { prepare, batch } = db;
    const move = async () => { db.prepare = prepare; db.batch = batch; await t.run(`UPDATE skills SET workspace_id = ? WHERE id = ?`, SIDE, id); };
    db.batch = async (list: { sourceSql?(): string }[]) => { if (list.some((s) => s.sourceSql?.().includes(part))) await move(); return batch.call(db, list); };
    db.prepare = (sql: string) => {
      const made = prepare.call(db, sql);
      if (!sql.includes(part)) return made;
      const bind = made.bind.bind(made);
      made.bind = (...values: unknown[]) => { const bound = bind(...values); const run = bound.run.bind(bound); bound.run = async () => { await move(); return run(); }; return bound; };
      return made;
    };
  };
  const NEW = "INSERT INTO skill_versions", CLAIM = "UPDATE skills SET decision", EDIT = "UPDATE skill_versions SET description";
  const waiting = async (text: string) => {
    for (const who of [t.sam, t.gina]) await t.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'owner', 1)`, who.id, SIDE);
    const made = (await t.signedIn(t.sam, "POST", "/skills", { locker: { kind: "company" }, name: "pay", ...skill(text), action: "publish" })).body;
    id = made.id;
    return { hash: made.waiting.hash, created_at: made.waiting.created_at, base_version: 0 };
  };
  const yes = () => ({ confirm_sensitive: t.team });
  const inUse = async () => { await newSkill("Clean"); await t.run(`UPDATE skill_versions SET state = 'published' WHERE skill_id = ?`, id); };

  it.each<[string, string, () => Promise<() => Promise<{ status: number; body: any }>>]>([
    ["a new version", NEW, async () => { await inUse(); return () => t.signedIn(t.admin, "POST", `/skills/${id}/versions`, { ...skill(), base_version: 1, action: "draft", ...yes() }); }],
    ["a changed draft", EDIT, async () => { await newSkill("Clean"); const { hash } = await draftOf(); return () => t.signedIn(t.admin, "PUT", `/skills/${id}/versions/1`, { ...skill(), hash, base_version: 0, ...yes() }); }],
    ["a published draft", CLAIM, async () => { await newSkill(TEXT); const seen = await draftOf(); return () => t.signedIn(t.admin, "POST", `/skills/${id}/versions/1/publish`, { ...seen, base_version: 0, ...yes() }); }],
    ["an approval", CLAIM, async () => { const seen = await waiting(TEXT); return () => t.signedIn(t.gina, "POST", `/skills/${id}/versions/1/approve`, { ...seen, ...yes() }); }],
    ["a refusal", CLAIM, async () => { const seen = await waiting("Clean"); return () => t.signedIn(t.gina, "POST", `/skills/${id}/versions/1/refuse`, { ...seen, reason: TEXT, ...yes() }); }],
  ])("%s is not saved there with the yes for the first one", async (_name, part, prepare) => {
    const send = await prepare();
    const versions = () => t.rows(`SELECT number, state, text, reason FROM skill_versions WHERE skill_id = ? ORDER BY number`, id);
    const were = await versions();
    await mode("warn");
    moveBefore(part);
    expect(await send()).toMatchObject({ status: 409, body: { code: "changed" } });
    expect(await t.row(`SELECT workspace_id FROM skills WHERE id = ?`, id)).toEqual({ workspace_id: SIDE });
    expect(await versions()).toEqual(were);
    expect(await saved()).toEqual([]);
  });

  it("nor one that an AI app saves", async () => {
    await inUse();
    await mode("warn");
    moveBefore(NEW);
    const res = await t.mcp(t.admin, "save_skill", { name: "pay", ...skill(), locker: "company", replaces_version: 1, confirm_sensitive: t.team });
    expect(res).toMatchObject({ ok: false, text: expect.stringContaining("no skill with this name is in use in this locker") }); // Asked again, it is not there.
    expect(await t.row(`SELECT workspace_id FROM skills WHERE id = ?`, id)).toEqual({ workspace_id: SIDE }); // it did move meanwhile
    expect(await inLocker(SIDE)).not.toMatch(LEAK);
    expect(await saved()).toEqual([]);
  });
});

describe("a locker that reviews", () => {
  const requests = () => t.rows(`SELECT id, version, status, content FROM share_requests`).catch(() => t.rows(`SELECT * FROM share_requests`));
  beforeEach(() => t.setMode("approval"));

  it("asks before the save to My Locker, so the text is not saved twice", async () => {
    await mode("warn");
    const send = (extra = {}) => t.rest(t.sam, "POST", "/capture", { content: TEXT, workspace: "company", team: t.team, ...extra });
    expect((await send()).status).toBe(409);
    expect((await t.mcp(t.sam, "remember", { content: TEXT, workspace: "company", team: t.team })).ok).toBe(false);
    expect(await t.rows(`SELECT id FROM entries`)).toEqual([]);
    expect((await send({ confirm_sensitive: t.team })).status).toBe(202);
    expect(await t.rows(`SELECT id FROM entries`)).toHaveLength(1);
    expect(await requests()).toHaveLength(1);
    // It is in no shared locker yet.
    expect(await saved()).toEqual([]);
  });

  it("a change of a note that has the number already goes to review, one with another number does not", async () => {
    id = await inShared({ content: TEXT }, t.sam);
    await mode("block");
    const send = (content: string) => t.rest(t.sam, "POST", "/update", { id, content });
    expect(await send(`${TEXT} And with 5555 5555 5555 4444.`)).toMatchObject({ status: 422, body: { code: "sensitive_blocked" } });
    expect(await requests()).toEqual([]);
    expect((await send(`Changed. ${TEXT}`)).status).toBe(202);
    expect(await requests()).toHaveLength(1);
  });

  it.each([["a tag", { tags: '["4242424242424242"]' }], ["the source", { source: "4242424242424242" }]])("the same when it has the number in %s, for whoever approves it too", async (_where, extra) => {
    id = await inShared(extra, t.sam);
    await mode("block");
    expect((await t.rest(t.sam, "POST", "/update", { id, content: "Changed." })).status).toBe(202);
    const [request] = (await t.signedIn(t.gina, "GET", "/approvals")).body.requests ?? await requests();
    expect((await t.signedIn(t.gina, "POST", `/approvals/${request.id}/approve`, { version: request.version })).status).toBe(200);
    expect(await content(id)).toBe("Changed.");
  });

  it("the approver is asked for themselves, and block refuses what waited already", async () => {
    id = await t.seed(t.sam, undefined, { content: TEXT });
    expect((await t.rest(t.sam, "POST", "/share", { id, team: t.team })).status).toBe(202);
    const [request] = (await t.signedIn(t.gina, "GET", "/approvals")).body.requests;
    const approve = (extra = {}) => t.signedIn(t.gina, "POST", `/approvals/${request.id}/approve`, { version: request.version, ...extra });
    await mode("block");
    expect(await approve({ confirm_sensitive: t.team })).toMatchObject({ status: 422, body: { code: "sensitive_blocked" } });
    await mode("warn");
    expect(await approve()).toMatchObject({ status: 409, body: { code: "sensitive_warning", kind: "payment_card", team: { id: t.team } } });
    expect(await inLocker(t.team)).not.toMatch(LEAK);
    expect((await approve({ confirm_sensitive: t.team })).status).toBe(200);
    expect(await saved()).toMatchObject([{ actor_id: t.gina.id, workspace_id: t.team }]);
  });

  it("so is whoever approves a skill", async () => {
    const made = (await t.signedIn(t.sam, "POST", "/skills", { locker: { kind: "company" }, name: "pay", ...skill(), action: "publish" })).body;
    expect(made.state).toBe("waiting");
    const approve = (extra = {}) => t.signedIn(t.gina, "POST", `/skills/${made.id}/versions/1/approve`, { hash: made.waiting.hash, created_at: made.waiting.created_at, base_version: 0, ...extra });
    await mode("block");
    expect((await approve({ confirm_sensitive: t.team })).status).toBe(422);
    await mode("warn");
    expect(await approve()).toMatchObject({ status: 409, body: { code: "sensitive_warning", team: { id: t.team } } });
    expect((await approve({ confirm_sensitive: t.team })).body.state).toBe("published");
    expect(await saved()).toMatchObject([{ actor_id: t.gina.id }]);
  });

  it("so is whoever refuses a skill, for the reason they give", async () => {
    const made = (await t.signedIn(t.sam, "POST", "/skills", { locker: { kind: "company" }, name: "pay", ...skill(), text: "Clean", description: "Clean", action: "publish" })).body;
    expect(made.state).toBe("waiting");
    const refuse = (extra = {}) => t.signedIn(t.gina, "POST", `/skills/${made.id}/versions/1/refuse`, { hash: made.waiting.hash, created_at: made.waiting.created_at, base_version: 0, reason: TEXT, ...extra });
    await mode("block");
    expect(await refuse({ confirm_sensitive: t.team })).toMatchObject({ status: 422, body: { code: "sensitive_blocked" } });
    await mode("warn");
    expect(await refuse()).toMatchObject({ status: 409, body: { code: "sensitive_warning", kind: "payment_card", team: { id: t.team } } });
    expect(await inLocker(t.roots?.companyWorkspaceId ?? made.locker?.team_id ?? t.team)).not.toMatch(LEAK);
    expect((await refuse({ confirm_sensitive: t.team })).status).toBe(200);
    expect(await saved()).toMatchObject([{ actor_id: t.gina.id }]);
  });
});

describe("in the background", () => {
  const file = () => ({
    version: 1,
    entries: [{ id: "a", content: TEXT, tags: [], source: "test", created_at: 1, workspace_id: t.team }, { id: "b", content: "Clean", tags: [], source: "test", created_at: 2, workspace_id: t.team }],
    projects: [{ id: "venue", name: "Venue", description: TEXT }],
  }) as any;
  const restore = (workspaceId: string) => importExportPayload(t.env, file(), { writeCtx: { workspaceId, actorId: t.admin.id } } as any);

  it.each([
    ["warn", { imported: 2, skipped: 0, saved_sensitive: 1, skipped_sensitive: 0, projects_saved_sensitive: 1, projects_skipped_sensitive: 0 }],
    ["block", { imported: 1, skipped: 1, saved_sensitive: 0, skipped_sensitive: 1, projects_saved_sensitive: 0, projects_skipped_sensitive: 1 }],
    ["off", { imported: 2, skipped: 0, saved_sensitive: 0, skipped_sensitive: 0, projects_saved_sensitive: 0, projects_skipped_sensitive: 0 }],
  ] as const)("an import in mode %s", async (value, counts) => {
    await mode(value);
    const summary = await restore(t.team);
    expect(summary).toMatchObject(counts);
    expect(JSON.stringify(summary)).not.toMatch(LEAK);
    expect(LEAK.test(await inLocker(t.team))).toBe(value !== "block");
    expect(await saved()).toEqual([]);
  });

  it("an import into My Locker is not checked", async () => {
    await mode("block");
    expect(await restore(t.admin.personal)).toMatchObject({ imported: 2, skipped_sensitive: 0, projects_skipped_sensitive: 0 });
  });

  it("a sync: skipped in mode block, saved and counted in mode warn", async () => {
    const store = makeMirrorStore(t.env, { workspaceId: t.team, actorId: t.admin.id });
    const mirror = await inShared({ source: "notion" });
    await mode("block");
    expect(await store.createEntry(TEXT, ["notion"], "notion")).toBe("");
    expect(await store.updateEntry(mirror, TEXT)).toBe("skipped");
    expect(await inLocker(t.team)).not.toMatch(LEAK);
    await mode("warn");
    expect(await store.createEntry(TEXT, ["notion"], "notion")).not.toBe("");
    expect(await store.updateEntry(mirror, TEXT)).toBe("updated");
    expect(store.takeSavedSensitive!()).toBe(2);
    expect(store.takeSavedSensitive!()).toBe(0);
    // A note that was moved to My Locker since is the person's own again.
    await mode("block");
    const own = await t.seed(t.admin, undefined, { source: "notion" });
    expect(await store.updateEntry(own, TEXT)).toBe("updated");
  });

  it("the count reaches the sync's answer and the connection", async () => {
    await mode("warn");
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/search")) {
        return Response.json({ results: [{ object: "page", id: "page-a", url: "https://notion.so/a", last_edited_time: "2026-01-01T00:00:00Z", archived: false, properties: { title: { type: "title", title: [{ plain_text: "Venue" }] } } }], has_more: false, next_cursor: null });
      }
      return Response.json({ results: [{ id: "x", type: "paragraph", has_children: false, paragraph: { rich_text: [{ plain_text: TEXT }] } }], has_more: false, next_cursor: null });
    }));
    try {
      await t.env.OAUTH_KV.put("integrations:notion", JSON.stringify({
        provider: "notion", authKind: "token", credentials: { token: "t" }, config: { mirrorWorkspace: "company" },
        status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 1, updatedAt: 1,
      }));
      const store = makeMirrorStore(t.env, { workspaceId: t.team, actorId: t.admin.id }, undefined, "notion");
      expect(await notionProvider.sync(t.env as any, store)).toMatchObject({ ok: true, created: 1, savedSensitive: 1 });
      expect((await loadIntegration(t.env as any, "notion"))!.savedSensitive).toBe(1);
    } finally { vi.unstubAllGlobals(); }
  });

  const connect = (provider: string, config: object) => saveIntegration(t.env, {
    provider, authKind: "token", credentials: { token: "t" }, config, status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: {}, createdAt: 7, updatedAt: 1,
  } as any);
  const toTeam = () => ({ mirrorWorkspace: "company", mirrorTeam: t.team });

  it.each(["notion", "email-gmail"])("what a sync of %s saved is counted once, also when the sync could not save its count", async (provider) => {
    await mode("warn");
    await connect(provider, toTeam());
    const begin = async () => makeMirrorStore(t.env, { workspaceId: t.team, actorId: t.admin.id }, undefined, provider, await loadIntegration(t.env, provider));
    const entry = await (await begin()).createEntry(TEXT, [provider], provider, { key: "a", version: "1" });
    await (await begin()).createEntry("Clean", [provider], provider, { key: "b", version: "1" });
    // The sync ends here. Its rows are what the next one begins with.
    const rows = await t.rows(`SELECT * FROM sign_in_state WHERE name LIKE 'SYNC:%'`);
    expect(await settleProgress(t.env, provider)).toBe(true);
    const after = (await loadIntegration(t.env, provider))!;
    expect(after.savedSensitive).toBe(1);
    if (provider === "notion") expect(after.itemMap.a).toEqual({ entryId: entry, version: "1" });
    // Saved, and ended before the rows were removed: they are there once more.
    for (const r of rows) await t.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, ?, '', 1)`, r.name, r.value);
    await settleProgress(t.env, provider);
    expect((await loadIntegration(t.env, provider))!.savedSensitive).toBe(1);
  });

  it("mode block: an item is not left out for good when the connection got another target meanwhile", async () => {
    await mode("block");
    await connect("notion", toTeam());
    const store = makeMirrorStore(t.env, { workspaceId: t.team, actorId: t.admin.id }, undefined, "notion", await loadIntegration(t.env, "notion"));
    await connect("notion", { mirrorWorkspace: "personal" });
    await expect(store.createEntry(TEXT, ["notion"], "notion", { key: "a", version: "1" })).rejects.toThrow();
    expect(await t.rows(`SELECT name FROM sign_in_state WHERE name LIKE 'SYNC:%'`)).toEqual([]);
  });

  it.each(["block", "warn"] as const)("moving a connection's notes in mode %s", async (value) => {
    const own = await t.seed(t.admin, undefined, { content: TEXT, source: "notion" });
    await t.env.OAUTH_KV.put("integrations:notion", JSON.stringify({
      provider: "notion", authKind: "token", credentials: { token: "t" }, config: { mirrorWorkspace: "company" },
      status: "connected", workspaceName: "ws", lastSyncedAt: null, lastSyncError: null, itemMap: { p: { entryId: own, version: "1" } }, createdAt: 1, updatedAt: 1,
    }));
    await mode(value);
    const res = await t.rest(t.admin, "POST", "/integrations/notion/move", { workspace: "company" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject(value === "block" ? { moved: 0, refused: 1 } : { moved: 1, refused: 0, savedSensitive: 1 });
  });

  it.each(["block", "warn"] as const)("deleting a locker into another one in mode %s, with the number in the source", async (value) => {
    id = await t.seed(t.sam, SIDE, { source: "4242424242424242" });
    const trashed = await t.seed(t.sam, SIDE, { source: "4242424242424242" });
    expect((await t.rest(t.admin, "POST", "/forget", { id: trashed })).status).toBe(200);
    await mode(value);
    await t.run(`UPDATE workspaces SET deleting = ? WHERE id = ?`, JSON.stringify({ to: "team", target: t.team, by: t.admin.id, at: Date.now(), nonce: "n" }), SIDE);
    for (let i = 0; i < 5 && !(await drainTeamDeletion(t.env, SIDE)).done; i++);
    const at = value === "block" ? t.sam.personal : t.team;
    expect((await t.row(`SELECT workspace_id FROM entries WHERE id = ?`, id)).workspace_id).toBe(at);
    expect((await t.row(`SELECT workspace_id FROM entries_trash WHERE id = ?`, trashed)).workspace_id).toBe(at);
  });

  it.each(["block", "warn"] as const)("deleting a locker into another one in mode %s", async (value) => {
    id = await t.seed(t.sam, SIDE, { content: TEXT });
    await mode(value);
    await t.run(`UPDATE workspaces SET deleting = ? WHERE id = ?`, JSON.stringify({ to: "team", target: t.team, by: t.admin.id, at: Date.now(), nonce: "n" }), SIDE);
    for (let i = 0; i < 5 && !(await drainTeamDeletion(t.env, SIDE)).done; i++);
    expect((await t.row(`SELECT workspace_id FROM entries WHERE id = ?`, id)).workspace_id).toBe(value === "block" ? t.sam.personal : t.team);
  });
});

it("undoing a group: a note that would bring the number back stays in the trash, whatever was confirmed", async () => {
  const { getChanges } = await import("../../src/brief/changes");
  const cfg = { ...await resolveConfig(t.env), QUARANTINE_STATUS_BURST: 3, QUARANTINE_WRITE_BURST: 3 };
  const ids = [await inShared({ content: TEXT }), await inShared(), await inShared(), await inShared()];
  for (const one of ids) expect((await t.mcp(t.admin, "forget", { id: one })).ok).toBe(true);
  await mode("warn");
  const who = await t.as(t.admin);
  const group = (await getChanges(t.env, who, undefined, cfg)).items.find((i: any) => i.kind === "group") as any;
  expect(group).toBeTruthy();
  const result = await undoGroup(t.env, who, group.group, { actorId: who.userId, channel: "mcp", confirmSensitive: { locker: t.team } }, cfg);
  expect(result!.results).toContainEqual({ id: ids[0], result: "sensitive" });
  expect(await content(ids[0])).toBeUndefined();
  expect(await content(ids[1])).toBeDefined();
});
