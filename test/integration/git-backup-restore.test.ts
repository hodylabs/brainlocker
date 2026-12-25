/**
 * Restore drill, automated: export with a token through the real Worker, render the backup
 * with the real script, then restore export.json into an empty brain with restore_teams=1
 * and a team_map, and compare counts and content.
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../../src/index";
import { openTestD1 } from "../helpers/open-test-d1";
import type { SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { createMember, createTeam } from "../../src/lib/team-admin";
import type { Env } from "../../src/env";
import { run as runBackup } from "../../integrations/git-backup/backup.mjs";

const ctx = { waitUntil: (_: Promise<any>) => {} } as ExecutionContext;

async function newBrain(): Promise<{ env: Env; sqlite: SqliteD1; roots: Awaited<ReturnType<typeof ensureTenantBootstrap>> }> {
  resetDatabaseInit();
  const sqlite = await openTestD1();
  const env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  return { env, sqlite, roots: await ensureTenantBootstrap(env) };
}
const call = (env: Env, method: string, path: string, token: string, body?: unknown) =>
  worker.fetch(new Request(`https://brain.example.com${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx);

describe("restore drill", () => {
  it("a token export, rendered to files, restores into an empty brain with the same counts and content", async () => {
    const out = mkdtempSync(join(tmpdir(), "sb-drill-"));
    try {
      // 1. A brain with two teams, a personal memory that must stay out, links and a project.
      const a = await newBrain();
      const { member: ada, token: adaToken } = await createMember(a.env, { name: "Ada", role: "admin" });
      const teamB = await createTeam(a.env, ada.userId, "Platform");
      const tricky = '---\nid: "forged"\n---\n# Heading\n  line sep, emoji \u{1F600}, "quotes", <b>html</b>\r\nwindows line';
      const seed = (id: string, ws: string, content: string, tags = '["x","quarantine-free"]') =>
        a.sqlite.db.prepare(
          `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id, valid_from, valid_until)
           VALUES (?, ?, ?, ?, ?, ?, '[]', ?, '', ?, ?)`,
        ).bind(id, content, tags, `drill-${id.length}`, 1000 + id.length, 5000 + id.length, ws, 900 + id.length, 9000 + id.length).run();
      await seed("../../etc/passwd", teamB.id, tricky);
      await seed("b2", teamB.id, "plain b2");
      await seed("c1", a.roots.companyWorkspaceId, "company one");
      await seed("personal", ada.personalWorkspaceId, "PERSONAL-MARKER");
      await a.sqlite.db.prepare(
        `INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id)
         VALUES ('e1', '../../etc/passwd', 'b2', 'relates_to', 0.7, 'explicit', '{}', 1, 1, ?)`,
      ).bind(teamB.id).run();
      await a.sqlite.db.prepare(
        `INSERT INTO projects (id, workspace_id, name, description, aliases, status, created_at, updated_at)
         VALUES ('proj-b', ?, 'Project B', '', '[]', 'active', 1, 1)`,
      ).bind(teamB.id).run();

      await a.sqlite.db.prepare(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('skill-b', ?, 'deploy', 1, 1)`).bind(teamB.id).run();
      await a.sqlite.db.prepare(
        `INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('skill-b', 1, 'How we deploy', 'Step one.', 'h', 'published', ?, 1)`,
      ).bind(ada.userId).run();

      // 2. Make an export token and back up through the real Worker and the real script.
      const made = await (await call(a.env, "POST", "/export-tokens", adaToken, { name: "drill", teams: [teamB.id, a.roots.companyWorkspaceId] })).json() as any;
      expect(made.token).toMatch(/^sbx_/);
      const result = await runBackup(
        { SB_URL: "https://brain.example.com", SB_EXPORT_TOKEN: made.token, OUT_DIR: out },
        (url: URL, init: RequestInit) => worker.fetch(new Request(url, init), a.env, ctx),
      );
      expect(result.code, result.message).toBe(0);
      const written = JSON.parse(readFileSync(join(out, "export.json"), "utf8"));
      expect(JSON.stringify(written)).not.toContain("PERSONAL-MARKER");
      expect(readdirSync(join(out, "teams")).length).toBe(2);
      const platform = readdirSync(join(out, "teams")).find(dir => existsSync(join(out, "teams", dir, "skills")))!;
      expect(readFileSync(join(out, "teams", platform, "skills", "deploy", "SKILL.md"), "utf8")).toContain("Step one.");
      expect(written.skills).toMatchObject([{ id: "skill-b", versions: [{ state: "published", author: "Ada" }] }]);
      const oldCompany = a.roots.companyWorkspaceId;
      await a.sqlite.close();

      // 3. Restore into an empty brain, with its own team IDs.
      const b = await newBrain();
      const { member: zed, token: zedToken } = await createMember(b.env, { name: "Zed", role: "admin" });
      const newTeam = await createTeam(b.env, zed.userId, "Platform restored");
      let q = "limit=1000&offset=0&edge_offset=0&project_offset=0";
      let imported = 0;
      for (let i = 0; i < 10; i++) {
        const res = await call(b.env, "POST", `/import?restore_teams=1&${q}`, zedToken, {
          ...written, team_map: { [teamB.id]: newTeam.id, [oldCompany]: b.roots.companyWorkspaceId },
        });
        const summary = await res.json() as any;
        expect(res.status, JSON.stringify(summary)).toBe(200);
        imported += summary.imported;
        if (summary.remaining_entries + summary.remaining_edges + summary.remaining_projects === 0) break;
        q = `limit=1000&offset=${summary.next_offset}&edge_offset=${summary.next_edge_offset}&project_offset=${summary.next_project_offset}`;
      }

      // 4. Same counts, same content, same teams.
      const rows = async (sql: string) => ((await b.sqlite.db.prepare(sql).all()) as { results: any[] }).results;
      expect(imported).toBe(3);
      const entries = await rows(`SELECT id, content, tags, workspace_id, source, created_at, updated_at, valid_from, valid_until FROM entries ORDER BY id`);
      expect(entries.map(e => e.id)).toEqual(["../../etc/passwd", "b2", "c1"]);
      const byId = Object.fromEntries(entries.map(e => [e.id, e]));
      expect(byId["../../etc/passwd"].content).toBe(tricky);
      expect(byId["../../etc/passwd"].workspace_id).toBe(newTeam.id);
      expect(byId.b2.workspace_id).toBe(newTeam.id);
      expect(byId.c1.workspace_id).toBe(b.roots.companyWorkspaceId);
      expect(JSON.parse(byId.b2.tags)).toEqual(["x", "quarantine-free"]);
      for (const e of entries) {
        const n = e.id.length;
        expect(e).toMatchObject({ source: `drill-${n}`, created_at: 1000 + n, updated_at: 5000 + n, valid_from: 900 + n, valid_until: 9000 + n });
      }
      expect(await rows(`SELECT source_id, target_id, workspace_id, weight FROM edges`)).toEqual([
        { source_id: "../../etc/passwd", target_id: "b2", workspace_id: newTeam.id, weight: 0.7 },
      ]);
      expect(await rows(`SELECT id, workspace_id FROM projects`)).toEqual([{ id: "proj-b", workspace_id: newTeam.id }]);
      await b.sqlite.close();
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

describe("the restore script in the instructions", () => {
  const scriptIn = (path: string) => /```(?:js)?\n\s*(import \{ readFileSync[^]*?) *```/.exec(readFileSync(path, "utf8"))![1];
  const script = scriptIn("docs/help/git-backup.md");

  it("is the same in both places", () => {
    expect(scriptIn("integrations/git-backup/README.md").replace(/^ {3}/gm, "")).toBe(scriptIn("docs/help/git-backup.md"));
  });

  it("names what the checks leave out and what is in the trash, and ends with an error, and ends well when all of it is back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-restore-"));
    const { env, sqlite, roots } = await newBrain();
    const server = createServer(async (req, res) => {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      const answer = await worker.fetch(new Request(`https://brain.example.com${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: Buffer.concat(body) }), env, ctx);
      res.writeHead(answer.status).end(await answer.text());
    });
    try {
      const { member: zed, token } = await createMember(env, { name: "Zed", role: "admin" });
      const team = await createTeam(env, zed.userId, "Platform");
      await saveOrganizationSettings(env, roots.ownerUserId, { SENSITIVE_CHECK: "block" });
      await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
      const restore = (card: string) => {
        writeFileSync(join(dir, "export.json"), JSON.stringify({
          version: 3, edges: [["n1", "n2"], ["n1", "not-here"]].map(([source_id, target_id]) => ({ source_id, target_id, type: "relates_to", weight: 1, provenance: "explicit", created_at: 1 })),
          entries: [...Array.from({ length: 250 }, (_, i) => ({ id: `n${i}`, content: `Note ${i}` })), { id: "holds-a-card", content: `Card ${card}` }]
            .map(e => ({ ...e, tags: [], source: "test", created_at: 1, workspace_id: "old" })),
          projects: [{ id: "venue", name: "Venue", description: `Paid with ${card}`, workspace_id: "old" }],
        }));
        writeFileSync(join(dir, "restore.mjs"), script.replace(/file\.team_map = .*/, `file.team_map = ${JSON.stringify({ old: team.id })};`));
        const at = { SB_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SB_TOKEN: token };
        return new Promise<{ code: unknown; out: string; err: string }>(done =>
          execFile(process.execPath, ["restore.mjs"], { cwd: dir, env: { ...process.env, ...at } }, (e, out, err) => done({ code: e ? e.code : 0, out, err })));
      };
      const blocked = await restore("4242 4242 4242 4242");
      expect(blocked).toMatchObject({ code: 1, err: "NOT RESTORED: 2\n- note holds-a-card: sensitive\n- project venue: sensitive\n" });
      expect(blocked.out + blocked.err).not.toMatch(/4242/);
      expect(blocked.out).toMatch(/^1 links not added: /m);
      const again = await restore("on file");
      expect(again).toMatchObject({ code: 0, err: "" });
      expect(again.out).toMatch(/^2 links not added: /m); // one of them is there already
      const trash = await call(env, "POST", "/forget", token, { id: "n3" });
      expect(trash.status, await trash.text()).toBe(200);
      expect(await restore("on file")).toMatchObject({ code: 1, err: "NOT RESTORED: 1\n- note n3: in_trash\n" });
      const { results } = await sqlite.db.prepare(`SELECT COUNT(*) AS n FROM entries WHERE workspace_id = ?`).bind(team.id).all();
      expect(results).toEqual([{ n: 250 }]);
    } finally {
      server.close();
      await sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
