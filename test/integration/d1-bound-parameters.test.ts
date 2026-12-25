/** D1 takes 100 bound values in a statement. These lists come from what people stored, so they can be longer. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lookupActorLabels } from "../../src/lib/actors";
import { runNightlyCompression } from "../../src/compression/nightly";
import { FTS_READY_KV_KEY, MAX_TEAMS_PER_PERSON } from "../../src/constants";
import { resetFtsReadyMemo } from "../../src/recall/fts";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";

let t: ApprovalTeam;
beforeEach(async () => { t = await makeApprovalTeam(); });
afterEach(() => t.close());

it("the names of more than 100 people", async () => {
  const ids = Array.from({ length: 230 }, (_, i) => `u-${i}`);
  await t.run(`INSERT INTO users (id, name, role, token_hash, created_at) SELECT value, 'Name of ' || value, 'member', 'h-' || value, 0 FROM json_each(?)`, JSON.stringify(ids));
  const names = await lookupActorLabels(t.env, [...ids, ...ids, "nobody"]);
  expect(names.size).toBe(230);
  expect(names.get("u-229")).toBe("Name of u-229");
});

it("a full page of 100 insights, each with its source", async () => {
  const source = await t.seed(t.admin, undefined, { content: "Where it came from" });
  for (let i = 0; i < 100; i++) {
    const id = await t.seed(t.admin, undefined, { tags: '["auto-insight"]' });
    await t.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, 'drawn_from', 1, 'system', '{}', 1, 1, ?)`, `e-${i}`, id, source, t.admin.personal);
  }
  const page = await t.rest(t.admin, "GET", "/patterns?limit=100");
  expect(page.status).toBe(200);
  expect(page.body.patterns).toHaveLength(100);
  for (const p of page.body.patterns) expect(p.sources).toEqual([{ id: source, content: "Where it came from" }]);
});

it("a person on the most teams there can be, in a project of 40 names, gets an answer everywhere", async () => {
  const slug = "atlas";
  const teams = [t.team, ...Array.from({ length: MAX_TEAMS_PER_PERSON - 1 }, (_, i) => `team-${i}`)];
  for (const id of teams.slice(1)) {
    await t.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?1, 'company', ?1, 0)`, id);
    await t.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'approver', 0)`, t.sam.id, id);
  }
  // Three teams each have the project with 13 names of their own: 39 and the project's own tag.
  for (const [n, id] of teams.slice(0, 3).entries()) {
    await t.run(`INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at) VALUES (?, ?, 'Atlas', '', ?, 'active', 1)`,
      slug, id, JSON.stringify(Array.from({ length: 13 }, (_, i) => `name-${n}-${i}`)));
  }
  const old = Date.now() - 200 * 24 * 3600 * 1000;
  const notes: string[] = [];
  for (let i = 0; i < 30; i++) {
    notes.push(await t.seed(t.sam, teams[i % 3], { content: `Kerosene delivery ${i} for the harbour`, tags: JSON.stringify([`name-${i % 3}-${i % 13}`, `project:${slug}`, "work", "kind:semantic"]), created_at: old + i }));
  }
  for (let i = 1; i < 30; i++) {
    await t.run(`INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, 'relates_to', 1, 'explicit', '{}', 1, 1, ?)`, `x-${i}`, notes[i], notes[i % 3], teams[i % 3]);
  }
  t.query.mockResolvedValue({ matches: notes.slice(0, 20).map((id, i) => ({ id, score: 0.9 - i / 100, metadata: { parentId: id, created_at: old + i } })) });
  const failed = vi.spyOn(console, "error"), warned = vi.spyOn(console, "warn");
  const when = `after=${old - 1}&before=${Date.now()}`;
  for (const ready of ["1", "0"]) {
    await t.env.OAUTH_KV.put(FTS_READY_KV_KEY, ready);
    resetFtsReadyMemo();
    for (const path of [
      `/list?tag=work&project=${slug}&${when}&n=100`,
      `/recall?query=kerosene+harbour&tag=work&project=${slug}&kind=semantic&hops=2&topK=20&${when}`,
      `/recall?query=kerosene+delivery+harbour`,
      `/graph?project=${slug}`,
      `/brief?project=${slug}`,
      `/brief`,
    ]) {
      const answer = await t.rest(t.sam, "GET", path);
      expect([path, answer.status]).toEqual([path, 200]);
      if (!path.startsWith("/brief")) expect(JSON.stringify(answer.body), path).toContain("Kerosene delivery");
    }
  }
  expect((await t.mcp(t.sam, "recall", { query: "kerosene harbour", project: slug })).text).toContain("Kerosene delivery");
  expect((await t.mcp(t.sam, "brief", { project: slug })).ok).toBe(true);
  expect((await t.mcp(t.sam, "digest", { tag: slug })).ok).toBe(true);
  await runNightlyCompression(t.env, t.ctx);
  await t.flush();
  const refused = [...failed.mock.calls, ...warned.mock.calls].map(c => c.map(String).join(" ")).filter(line => /D1_ERROR|SQLITE|too many/i.test(line));
  failed.mockRestore(); warned.mockRestore();
  expect(refused).toEqual([]);
});
