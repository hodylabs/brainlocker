/** A merge, and taking it back, that are ended halfway go on where they were: every note, link, event and vector once, as when nothing happened. */
import { afterEach, describe, expect, it } from "vitest";
import { drainPendingVectorDeletes } from "../../src/vectorize/batch";
import { drainTeamDeletion } from "../../src/teams/delete";
import { endedAfter } from "../helpers/ended";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const A = "ws-design";
const B = "ws-field";
let w: ApprovalTeam;
let ada: Person;
let vectors: Map<string, any>;
/** Every point on SQLite. On workerd, where each database takes a second or more, every ninth. */
const STRIDE = process.env.EVAL_WORKERD === "1" ? 9 : 1;
afterEach(async () => { await w?.close(); });

async function world() {
  w = await makeApprovalTeam();
  ada = await w.person("Ada");
  for (const [i, id] of [A, B].entries()) {
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, id, Date.now() + 1000 + i);
    await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, 'owner')`, ada.id, id);
  }
  vectors = new Map();
  Object.assign(w.env.VECTORIZE, {
    getByIds: async (ids: string[]) => ids.filter(i => vectors.has(i)).map(i => structuredClone(vectors.get(i))),
    upsert: async (list: any[]) => { for (const v of list) vectors.set(v.id, structuredClone(v)); return { mutationId: "m" }; },
    deleteByIds: async (ids: string[]) => { for (const i of ids) vectors.delete(i); return { mutationId: "m" }; },
  });
  const note = async (ws: string, id: string, content: string) => {
    vectors.set(`${id}-v`, { id: `${id}-v`, values: [1], metadata: { parentId: id, workspace_id: ws } });
    await w.seed(ada, ws, { id, content, vector_ids: `["${id}-v"]` });
  };
  await note(A, "a1", "only in A"); await note(A, "a2", "in both"); await note(A, "a3", "also only in A"); await note(B, "b1", "in both");
  await w.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES ('e', 'a1', 'a2', 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, A);
  await w.env.OAUTH_KV.put("integrations:notion", JSON.stringify({ provider: "notion", status: "connected", credentials: { token: "s" }, config: { mirrorWorkspace: "company", mirrorTeamId: A }, itemMap: {}, createdAt: 1, updatedAt: 1 }));
}
const post = (path: string, body: unknown) => w.signedIn(ada, "POST", path, body);
/** The claim alone: the first step of the work finds the storage down. */
async function claimed(path: string, body: unknown) {
  const list = w.env.OAUTH_KV.list;
  (w.env.OAUTH_KV as any).list = async () => { throw new Error("down"); };
  const res = await post(path, body);
  (w.env.OAUTH_KV as any).list = list;
  expect(res.status).toBe(202);
  return res.body.id as string;
}
const claimMerge = async () => claimed("/moves", { from: A, to: B, seen: (await w.signedIn(ada, "GET", `/moves/preview?from=${A}&to=${B}`)).body.seen });
const steps = async (env: any) => { for (let i = 0; i < 20; i++) if ((await drainTeamDeletion(env, A, { ctx: w.ctx })).done) return; };

async function state() {
  await steps(w.env); await w.flush();
  await drainPendingVectorDeletes(w.env);
  const notes = await w.rows(`SELECT id, workspace_id, content, vector_ids FROM entries ORDER BY id`);
  const thrown = await w.rows(`SELECT id, workspace_id FROM entries_trash ORDER BY id`);
  for (const n of notes) for (const v of JSON.parse(n.vector_ids)) expect(vectors.get(v)?.metadata.workspace_id, v).toBe(n.workspace_id);
  // A note in the trash keeps none in the index: coming back, it gets new ones.
  const listed = new Set(notes.flatMap((n: any) => JSON.parse(n.vector_ids)));
  expect([...vectors.keys()].filter(v => !listed.has(v))).toEqual([]);
  return {
    notes: notes.map(({ vector_ids: _, ...n }: any) => n), thrown: thrown.map((n: any) => [n.id, n.workspace_id]),
    links: await w.rows(`SELECT id, source_id, target_id, workspace_id FROM edges ORDER BY id`),
    events: await w.rows(`SELECT entry_id, event, COUNT(*) AS n FROM entry_events GROUP BY 1, 2 ORDER BY 1, 2`),
    log: await w.rows(`SELECT event, workspace_id, COUNT(*) AS n FROM admin_events GROUP BY 1, 2 ORDER BY 1, 2`),
    app: JSON.parse((await w.env.OAUTH_KV.get("integrations:notion"))!).config,
  };
}

describe("ended halfway, and gone on with", () => {
  for (const [name, start] of [
    ["a merge", claimMerge],
    ["taking a merge back", async () => { const id = await claimMerge(); await steps(w.env); await claimed("/moves/undo", { id }); }],
  ] as const) it(name, { timeout: 60_000 }, async () => {
    await world(); await start();
    const whole = await state();
    expect(whole.notes.length).toBe(name === "a merge" ? 3 : 4);
    await w.close();
    for (let n = 0; ; n += STRIDE) {
      await world(); await start();
      const { ended } = await endedAfter(w.env, n, steps);
      if (!ended) break;
      expect(await state(), `ended after ${n}`).toEqual(whole);
      await w.close();
    }
  });
});
