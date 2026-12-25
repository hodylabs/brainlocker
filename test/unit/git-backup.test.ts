import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync, linkSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { renderBackup, hasMeaningfulChange, shrinkError, run, teamFolder } from "../../integrations/git-backup/backup.mjs";
import { parseSkillMd, toSkillMd } from "../../src/skills/skill-md";

const TOKEN = "sbx_SECRET-TOKEN-VALUE";
const entry = (id: string, workspace_id: string, extra: Record<string, unknown> = {}) => ({
  id, workspace_id, content: `content of ${id}`, tags: ["a"], source: "test", created_at: 1000, updated_at: 1000,
  recall_count: 0, importance_score: 0, contradiction_wins: 0, contradiction_losses: 0, valid_from: null, valid_until: null,
  ...extra,
});
const payload = (entries: any[] = [entry("m1", "ws-a"), entry("m2", "ws-b", { created_at: 2000 })]) => ({
  ok: true, exported_at: 5, version: 3, entries, edges: [], projects: [],
  teams: [{ id: "ws-a", name: "Alpha" }, { id: "ws-b", name: "Beta" }],
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "sb-backup-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function files(root = dir): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(relative(root, p).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}
const snapshot = () => Object.fromEntries(files().map(f => [f, readFileSync(join(dir, f), "utf8")]));

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers });
const env = (extra: Record<string, string> = {}) => ({ SB_URL: "https://brain.example.com", SB_EXPORT_TOKEN: TOKEN, OUT_DIR: dir, ...extra });
const serving = (res: () => Response) => async () => res();

describe("renderBackup", () => {
  it("writes export.json and one Markdown file per memory in a folder per team", () => {
    const out = renderBackup(payload());
    const paths = [...out.keys()];
    expect(paths).toContain("export.json");
    expect(paths.filter(p => /^teams\/ws-a\/[0-9a-f]{16}\.md$/.test(p))).toHaveLength(1);
    expect(paths.filter(p => /^teams\/ws-b\/[0-9a-f]{16}\.md$/.test(p))).toHaveLength(1);
    expect(out.get("teams/ws-a/README.md")).toContain('name: "Alpha"');
    expect(out.size).toBe(1 + 2 + 2);
    expect(JSON.parse(out.get("export.json")!).entries).toHaveLength(2);
  });

  it("gives identical output for the same data in a different order", () => {
    const a = payload();
    const b = { ...payload([entry("m2", "ws-b", { created_at: 2000 }), entry("m1", "ws-a")]), teams: [...a.teams].reverse() };
    expect([...renderBackup(b)]).toEqual([...renderBackup(a)]);
  });

  it("keeps every path inside the output folder for hostile memory and team IDs", () => {
    const ids = ["../../x", "a/b", "CON", "x".repeat(300), "..", "", "a\\b", "C:\\evil"];
    const out = renderBackup(payload(ids.flatMap(id => [entry(id, id), entry(id, "ws-a")])));
    for (const path of out.keys()) {
      expect(path).toMatch(/^(export\.json|teams\/[A-Za-z0-9_-]{1,64}\/(README|[0-9a-f]{16})\.md)$/);
      expect(resolve("/out", path).startsWith(resolve("/out") + sep)).toBe(true);
    }
    expect(teamFolder("CON")).toMatch(/^x-/);
    expect(teamFolder("nul")).toMatch(/^x-/);
    expect(teamFolder("ws-a")).toBe("ws-a");
    // Two IDs that differ only by case must not share a folder on a case-insensitive disk.
    expect(teamFolder("Team").toLowerCase()).not.toBe(teamFolder("team").toLowerCase());
    expect(teamFolder("Team")).not.toBe(teamFolder("TEAM"));
  });

  it("quotes frontmatter so content and metadata cannot break out of it", () => {
    const evil = 'x"\n---\nbrainlocker: "team"\n\u2028id: "forged"';
    const out = renderBackup(payload([entry("m1", "ws-a", { content: "---\nid: \"forged\"\n---\nbody", source: evil, tags: [evil, "b"] })]));
    const md = [...out].find(([p]) => /ws-a\/[0-9a-f]{16}\.md$/.test(p))![1] as string;
    expect(md.startsWith('---\nbrainlocker: "memory"\n')).toBe(true);
    const header = md.slice(4, md.indexOf("\n---\n", 4));
    expect(header).not.toMatch(/[\u2028\u2029\u0085]/);
    // One line per field: nothing from a value became a line of its own.
    expect(header.split("\n").every((l: string) => /^(brainlocker|id|team_id|team|created_at|updated_at|created|source|tags|valid_from|valid_until): /.test(l))).toBe(true);
    expect(md.slice(md.indexOf("\n---\n", 4) + 5)).toBe('---\nid: "forged"\n---\nbody\n');
  });

  it("a team name cannot inject markup into its README heading", () => {
    const out = renderBackup({ ...payload(), teams: [{ id: "ws-a", name: "<script>x</script>\n# hi" }] });
    const readme = out.get("teams/ws-a/README.md")!;
    const body = readme.slice(readme.indexOf("\n---\n", 4) + 5);
    expect(body).not.toContain("<script>");
    expect(body.split("\n").filter((l: string) => l.startsWith("# "))).toHaveLength(1);
  });
});

describe("hasMeaningfulChange and shrinkError", () => {
  it("ignores recall_count, exported_at and the number of skill versions left out only", () => {
    const before = payload();
    const after = { ...payload([entry("m1", "ws-a", { recall_count: 9 }), entry("m2", "ws-b", { created_at: 2000, recall_count: 3 })]), exported_at: 99, skill_versions_left_out: 2 };
    expect(hasMeaningfulChange(before, after)).toBe(false);
    expect(hasMeaningfulChange(before, payload([entry("m1", "ws-a", { content: "edited" }), entry("m2", "ws-b", { created_at: 2000 })]))).toBe(true);
    expect(hasMeaningfulChange(before, payload([entry("m1", "ws-a")]))).toBe(true);
    expect(hasMeaningfulChange(null, before)).toBe(true);
  });

  it("flags a drop over the limit only", () => {
    expect(shrinkError(100, 79, 20)).toEqual(expect.stringContaining("shrank"));
    expect(shrinkError(100, 80, 20)).toBeNull();
    expect(shrinkError(0, 0, 20)).toBeNull();
    expect(shrinkError(10, 15, 20)).toBeNull();
  });
});

describe("run", () => {
  const ok = (p: any = payload()) => serving(() => reply(200, p));

  it("writes the backup, and a second run with only a new export time changes nothing", async () => {
    expect((await run(env(), ok())).code).toBe(0);
    const first = snapshot();
    expect(Object.keys(first)).toContain("export.json");
    expect((await run(env(), ok({ ...payload(), exported_at: 77 }))).code).toBe(0);
    expect(snapshot()).toEqual(first);
  });

  it("a change in recall counts alone rewrites nothing, a real change does", async () => {
    await run(env(), ok());
    const first = snapshot();
    await run(env(), ok(payload([entry("m1", "ws-a", { recall_count: 50 }), entry("m2", "ws-b", { created_at: 2000 })])));
    expect(snapshot()).toEqual(first);
    await run(env(), ok(payload([entry("m1", "ws-a", { content: "new words" }), entry("m2", "ws-b", { created_at: 2000 })])));
    expect(Object.values(snapshot()).join("")).toContain("new words");
  });

  for (const [label, response] of [
    ["401", () => reply(401, { ok: false, error: "Unauthorized" })],
    ["500", () => reply(500, "boom")],
    ["invalid JSON", () => reply(200, "<html>not json")],
    ["a wrong shape", () => reply(200, { ok: true, entries: "no" })],
    ["a memory with no id", () => reply(200, { ...payload(), entries: [{ content: "x" }] })],
  ] as [string, () => Response][]) {
    it(`${label}: non-zero exit, existing files unchanged, token never printed`, async () => {
      await run(env(), ok());
      const before = snapshot();
      const out = await run(env(), serving(response));
      expect(out.code).not.toBe(0);
      expect(out.message).not.toContain(TOKEN);
      expect(snapshot()).toEqual(before);
    });
  }

  it("a network error or timeout fails without writing", async () => {
    const out = await run(env(), async () => { throw Object.assign(new Error("x"), { name: "TimeoutError" }); });
    expect(out.code).toBe(1);
    expect(out.message).toContain("timed out");
    expect(existsSync(join(dir, "export.json"))).toBe(false);
  });

  it("refuses a non-https SB_URL except localhost, and a missing token", async () => {
    let called = 0;
    const spy = async () => { called++; return reply(200, payload()); };
    for (const url of ["http://brain.example.com", "ftp://x", "not a url", "http://localhost.evil.com"]) {
      expect((await run(env({ SB_URL: url }), spy)).code, url).toBe(1);
    }
    expect((await run(env({ SB_EXPORT_TOKEN: "" }), spy)).code).toBe(1);
    expect(called).toBe(0);
    expect((await run(env({ SB_URL: "http://localhost:8787" }), spy)).code).toBe(0);
    expect((await run(env({ SB_URL: "http://127.0.0.1:8787/" }), spy)).code).toBe(0);
  });

  it("does not follow a redirect to another host, and follows one on the same origin", async () => {
    const seen: string[] = [];
    const away = async (url: URL) => { seen.push(String(url)); return reply(302, "", { location: "https://evil.example.net/export" }); };
    expect((await run(env(), away)).code).toBe(1);
    expect(seen).toEqual(["https://brain.example.com/export"]);

    const same: string[] = [];
    const within = async (url: URL, init: any) => {
      same.push(String(url));
      expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      return same.length === 1 ? reply(301, "", { location: "/v2/export" }) : reply(200, payload());
    };
    expect((await run(env(), within)).code).toBe(0);
    expect(same).toEqual(["https://brain.example.com/export", "https://brain.example.com/v2/export"]);
  });

  it("refuses a sudden large drop, allows it with ALLOW_SHRINK=1 or a higher limit", async () => {
    const many = Array.from({ length: 10 }, (_, i) => entry(`m${i}`, "ws-a", { created_at: i }));
    await run(env(), ok(payload(many)));
    const before = snapshot();
    const blocked = await run(env(), ok(payload(many.slice(0, 7))));
    expect(blocked.code).toBe(1);
    expect(blocked.message).toContain("ALLOW_SHRINK=1");
    expect(snapshot()).toEqual(before);
    expect((await run(env({ SHRINK_LIMIT_PERCENT: "50" }), ok(payload(many.slice(0, 7))))).code).toBe(0);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok(payload(many.slice(0, 2))))).code).toBe(0);
    expect(files().filter(f => f.endsWith(".md") && !f.endsWith("README.md"))).toHaveLength(2);
    expect((await run(env({ SHRINK_LIMIT_PERCENT: "abc" }), ok())).code).toBe(1);
  });

  it("removes files of memories that are gone, but only ours, only under teams/", async () => {
    await run(env(), ok());
    const gone = files().find(f => /ws-b\/[0-9a-f]{16}\.md$/.test(f))!;
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, ".git", "config"), "keep");
    writeFileSync(join(dir, "README.md"), "mine");
    writeFileSync(join(dir, "docs", "aaaaaaaaaaaaaaaa.md"), '---\nbrainlocker: "memory"\n---\n');
    writeFileSync(join(dir, "teams", "ws-b", "notes.txt"), "keep");
    writeFileSync(join(dir, "teams", "ws-b", "bbbbbbbbbbbbbbbb.md"), "my own file with a lookalike name");
    writeFileSync(join(dir, "teams", "ws-b", "cccccccccccccccc.md"), '---\nbrainlocker: "memory"\nid: "old"\n---\nold');
    mkdirSync(join(dir, "teams", "ws-old"));
    writeFileSync(join(dir, "teams", "ws-old", "dddddddddddddddd.md"), '---\nbrainlocker: "memory"\nid: "old2"\n---\nold');

    expect((await run(env({ ALLOW_SHRINK: "1" }), ok(payload([entry("m1", "ws-a")])))).code).toBe(0);

    const now = files();
    expect(now).not.toContain(gone);
    expect(now).not.toContain("teams/ws-b/cccccccccccccccc.md");
    expect(now).not.toContain("teams/ws-old/dddddddddddddddd.md");
    for (const kept of [".git/config", "README.md", "docs/aaaaaaaaaaaaaaaa.md", "teams/ws-b/notes.txt", "teams/ws-b/bbbbbbbbbbbbbbbb.md"]) {
      expect(now, kept).toContain(kept);
    }
    expect(existsSync(join(dir, "teams", "ws-old"))).toBe(false);
  });

  it("repairs a half-written backup on the next run, even when the data did not change", async () => {
    await run(env(), ok());
    const whole = snapshot();
    const md = Object.keys(whole).filter(f => /[0-9a-f]{16}\.md$/.test(f));
    rmSync(join(dir, md[0]));
    writeFileSync(join(dir, md[1]), whole[md[1]].slice(0, 20));
    expect((await run(env(), ok())).code).toBe(0);
    expect(snapshot()).toEqual(whole);
  });

  it("a damaged or missing export.json switches the shrink guard off, so it fails unless ALLOW_SHRINK=1", async () => {
    await run(env(), ok());
    const whole = snapshot();
    writeFileSync(join(dir, "export.json"), '{"entries": [');
    const damaged = snapshot();
    const blocked = await run(env(), ok());
    expect(blocked.code).toBe(1);
    expect(blocked.message).toContain("ALLOW_SHRINK=1");
    expect(snapshot()).toEqual(damaged);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok())).code).toBe(0);
    expect(snapshot()).toEqual(whole);

    rmSync(join(dir, "export.json"));
    expect((await run(env(), ok())).code).toBe(1);
    expect(existsSync(join(dir, "export.json"))).toBe(false);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok())).code).toBe(0);
    expect(snapshot()).toEqual(whole);
  });

  it("a first run into an empty folder needs no flag", async () => {
    expect((await run(env(), ok())).code).toBe(0);
  });

  it("export.json that is not a regular file is refused", async () => {
    mkdirSync(join(dir, "export.json"));
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok())).code).toBe(1);
  });

  it("leaves no temporary file behind", async () => {
    await run(env(), ok());
    expect(files().filter(f => !/^(export\.json|teams\/.+\.md)$/.test(f))).toEqual([]);
  });

  it("fails when a team of the last export is gone, unless ALLOW_SHRINK=1", async () => {
    await run(env(), ok());
    const before = snapshot();
    const without = { ...payload([entry("m1", "ws-a")]), teams: [{ id: "ws-a", name: "Alpha" }] };
    const out = await run(env(), ok(without));
    expect(out.code).toBe(1);
    expect(out.message).toContain("ws-b");
    expect(snapshot()).toEqual(before);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok(without))).code).toBe(0);
  });

  it("applies the percentage limit per team, with a small-number allowance", async () => {
    const many = (ws: string, n: number) => Array.from({ length: n }, (_, i) => entry(`${ws}-${i}`, ws, { created_at: i }));
    await run(env(), ok(payload([...many("ws-a", 10), ...many("ws-b", 10)])));
    const before = snapshot();
    // Total 20 -> 16 is exactly 20 percent, but team a lost 40 percent of its memories.
    const out = await run(env(), ok(payload([...many("ws-a", 6), ...many("ws-b", 10)])));
    expect(out.code).toBe(1);
    expect(out.message).toContain("ws-a");
    expect(snapshot()).toEqual(before);
    // One deletion in a small team is allowed.
    await run(env({ ALLOW_SHRINK: "1" }), ok(payload([...many("ws-a", 3), ...many("ws-b", 10)])));
    expect((await run(env(), ok(payload([...many("ws-a", 2), ...many("ws-b", 10)])))).code).toBe(0);
  });

  it("fails when links or projects drop to zero, unless ALLOW_SHRINK=1", async () => {
    const edge = { source_id: "m1", target_id: "m2", type: "relates_to", weight: 1, workspace_id: "ws-a" };
    const proj = { id: "p1", workspace_id: "ws-a", name: "P" };
    const withExtras = { ...payload(), edges: [edge, edge, edge], projects: [proj, proj, proj] };
    await run(env(), ok(withExtras));
    const before = snapshot();
    expect((await run(env(), ok({ ...withExtras, edges: [] }))).code).toBe(1);
    expect((await run(env(), ok({ ...withExtras, projects: [] }))).code).toBe(1);
    expect(snapshot()).toEqual(before);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok({ ...withExtras, edges: [] }))).code).toBe(0);
  });

  it("links or projects dropping from one or two to zero does not stop the backup", async () => {
    const edge = { source_id: "m1", target_id: "m2", type: "relates_to", weight: 1, workspace_id: "ws-a" };
    const proj = { id: "p1", workspace_id: "ws-a", name: "P" };
    await run(env(), ok({ ...payload(), edges: [edge, { ...edge, type: "other" }], projects: [proj] }));
    expect((await run(env(), ok({ ...payload(), edges: [], projects: [] }))).code).toBe(0);
  });

  it("export.json is replaced, not rewritten in place: a hard link keeps the old bytes", async (ctx) => {
    await run(env(), ok());
    const link = join(dir, "..", `sb-hardlink-${process.pid}.json`);
    try {
      try { linkSync(join(dir, "export.json"), link); } catch { ctx.skip(); return; }
      const old = readFileSync(link, "utf8");
      await run(env(), ok(payload([entry("m1", "ws-a", { content: "changed" }), entry("m2", "ws-b", { created_at: 2000 })])));
      expect(readFileSync(link, "utf8")).toBe(old);
      expect(readFileSync(join(dir, "export.json"), "utf8")).toContain("changed");
    } finally { rmSync(link, { force: true }); }
  });

  it("the temporary file is created exclusively: a planted symlink is neither followed nor deleted", async (ctx) => {
    const victim = join(tmpdir(), `sb-victim3-${process.pid}.txt`);
    writeFileSync(victim, "precious");
    const tmp = join(dir, `export.json.tmp-${process.pid}`);
    try {
      try { symlinkSync(victim, tmp, "file"); } catch { ctx.skip(); return; }
      const out = await run(env(), ok());
      expect(out.code).not.toBe(0);
      expect(readFileSync(victim, "utf8")).toBe("precious");
      expect(lstatSync(tmp).isSymbolicLink()).toBe(true);
    } finally { rmSync(victim, { force: true }); }
  });

  it("refuses a token with a line break or other unsafe character, before fetching", async () => {
    let called = 0;
    const spy = async () => { called++; return reply(200, payload()); };
    for (const bad of ["sbx_abc\ndef", "sbx_abc def", "sbx_\u00e9", "sbx_a\r"]) {
      const out = await run(env({ SB_EXPORT_TOKEN: bad }), spy);
      expect(out.code).toBe(1);
      expect(out.message).not.toContain("abc");
    }
    expect(called).toBe(0);
  });

  it("refuses credentials in SB_URL and never prints them", async () => {
    const out = await run(env({ SB_URL: "https://user:hunter2@brain.example.com" }), async () => reply(200, payload()));
    expect(out.code).toBe(1);
    expect(out.message).not.toContain("hunter2");
  });

  it("prints a fixed message for a fetch error, never the error text", async () => {
    const leaky = async () => { throw Object.assign(new TypeError(`bad header value ${TOKEN} https://user:pw@h`), { cause: { code: "ECONNREFUSED" } }); };
    const out = await run(env(), leaky);
    expect(out.code).toBe(1);
    expect(out.message).toContain("ECONNREFUSED");
    expect(out.message).not.toContain(TOKEN);
    expect(out.message).not.toContain("pw@");
  });

  it("will not write through a symlinked file", async (ctx) => {
    await run(env(), ok());
    const md = files().find(f => /[0-9a-f]{16}\.md$/.test(f))!;
    const victim = join(tmpdir(), `sb-victim-${process.pid}.txt`);
    writeFileSync(victim, "precious");
    try {
      rmSync(join(dir, md));
      try { symlinkSync(victim, join(dir, md), "file"); } catch { ctx.skip(); return; }
      expect((await run(env(), ok())).code).toBe(1);
      expect(readFileSync(victim, "utf8")).toBe("precious");
    } finally { rmSync(victim, { force: true }); }
  });

  it("will not write through a symlinked export.json", async (ctx) => {
    const victim = join(tmpdir(), `sb-victim2-${process.pid}.txt`);
    writeFileSync(victim, "precious");
    try {
      try { symlinkSync(victim, join(dir, "export.json"), "file"); } catch { ctx.skip(); return; }
      expect((await run(env({ ALLOW_SHRINK: "1" }), ok())).code).toBe(1);
      expect(readFileSync(victim, "utf8")).toBe("precious");
    } finally { rmSync(victim, { force: true }); }
  });

  it("will not write through a symlinked teams folder", async (ctx) => {
    const elsewhere = mkdtempSync(join(tmpdir(), "sb-elsewhere-"));
    try {
      try { symlinkSync(elsewhere, join(dir, "teams"), "junction"); } catch { ctx.skip(); return; }
      expect((await run(env(), ok())).code).toBe(1);
      expect(readdirSync(elsewhere)).toEqual([]);
    } finally { rmSync(elsewhere, { recursive: true, force: true }); }
  });
});

describe("the script itself", () => {
  it("runs as a command against a local server and exits non-zero on 401", async () => {
    let seenAuth = "";
    const server = createServer((req, res) => {
      seenAuth = String(req.headers.authorization);
      if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401).end("{}"); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(payload()));
    });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    const script = resolve(import.meta.dirname, "../../integrations/git-backup/backup.mjs");
    const exec = promisify(execFile);
    const envFor = (token: string) => ({ PATH: process.env.PATH, SB_URL: `http://127.0.0.1:${port}`, SB_EXPORT_TOKEN: token, OUT_DIR: dir }) as unknown as NodeJS.ProcessEnv;
    try {
      const good = await exec(process.execPath, [script], { env: envFor(TOKEN) });
      expect(good.stdout).toContain("Backed up 2 memories");
      expect(seenAuth).toBe(`Bearer ${TOKEN}`);
      expect(files()).toContain("export.json");
      const before = snapshot();
      await expect(exec(process.execPath, [script], { env: envFor("sbx_wrong") }))
        .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("HTTP 401") });
      expect(snapshot()).toEqual(before);
    } finally { server.close(); }
  });
});

describe("CI templates", () => {
  const dirOf = resolve(import.meta.dirname, "../../integrations/git-backup/templates");
  for (const name of ["github.yml", "gitlab.yml", "forgejo.yml"]) {
    it(`${name}: only the host's own checkout, the token from the secret store, never echoed, no force push`, () => {
      const text = readFileSync(join(dirOf, name), "utf8");
      for (const m of text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) expect(m[1]).toMatch(/^actions\/checkout@v\d+$/);
      expect(text).not.toMatch(/set -x|echo[^\n]*(TOKEN|SB_EXPORT)|--force|push -f|\bcurl\b/);
      expect(text).toMatch(/git add -A -- export\.json teams/);
      expect(text).toMatch(/git diff --cached --quiet/);
      expect(text).toMatch(/git pull --rebase/);
      expect(text).toMatch(/ALLOW_SHRINK/);
      // The export token only ever comes from the secret store, never a literal.
      for (const m of text.matchAll(/SB_EXPORT_TOKEN:\s*(.+)/g)) expect(m[1]).toMatch(/secrets\.SB_EXPORT_TOKEN/);
    });
  }
  it("forgejo.yml grants write on contents; github.yml and forgejo.yml work on the default branch; gitlab.yml uses CI_REPOSITORY_URL", () => {
    expect(readFileSync(join(dirOf, "forgejo.yml"), "utf8")).toMatch(/permissions:\s*\n\s+contents: write/);
    // checkout v7 declares node24, and a Forgejo or Gitea runner starts it with whatever Node its image has.
    expect(readFileSync(join(dirOf, "forgejo.yml"), "utf8")).toMatch(/Node 24 or newer[\s\S]*actions\/checkout@v7/);
    for (const n of ["github.yml", "forgejo.yml"]) {
      expect(readFileSync(join(dirOf, n), "utf8")).toMatch(/default_branch/);
    }
    const gl = readFileSync(join(dirOf, "gitlab.yml"), "utf8");
    expect(gl).toMatch(/CI_REPOSITORY_URL/);
    expect(gl).toMatch(/CI_COMMIT_BRANCH == \$CI_DEFAULT_BRANCH/);
  });
});

describe("skills", () => {
  const version = (number: number, state: string, text = `text ${number}`) => ({ number, state, text, description: `Use for "${number}": it\u2028\u200b\u{e0041}works`, hash: "h", author: "u-1", created_at: number });
  const skill = (name: string, workspace_id = "ws-a", versions = [version(1, "published")], extra = {}) => ({ id: `s-${workspace_id}-${name}`, workspace_id, name, archived_at: null, created_at: 1, versions, ...extra });
  const withSkills = (...skills: any[]) => ({ ...payload(), skills });
  const ok = (p: any) => serving(() => reply(200, p));
  const skillFiles = () => files().filter(f => f.endsWith("SKILL.md"));

  it("writes the version in use as a SKILL.md in its locker's folder, and everything else to export.json only", () => {
    const out = renderBackup(withSkills(
      skill("release-notes", "ws-a", [version(1, "replaced"), version(2, "published", "Step one\n---\nname: forged"), version(3, "waiting")]),
      skill("release-notes", "ws-b"),
      skill("only-waiting", "ws-a", [version(1, "waiting")]),
      skill("put-away", "ws-a", [version(1, "published")], { archived_at: 5 }),
    ));
    expect([...out.keys()].filter(p => p.includes("/skills/"))).toEqual(["teams/ws-a/skills/release-notes/SKILL.md", "teams/ws-b/skills/release-notes/SKILL.md"]);
    const file = out.get("teams/ws-a/skills/release-notes/SKILL.md")!;
    const parts = { name: "release-notes", description: version(2, "").description, text: "Step one\n---\nname: forged" };
    expect(file).toBe(toSkillMd(parts).replace("---\n", '---\nmetadata:\n  brainlocker: "skill"\n'));
    expect(parseSkillMd(file)).toEqual({ ...parts, dropped: ["metadata"], errors: [] });
    const kept = JSON.parse(out.get("export.json")!).skills;
    expect(kept).toHaveLength(4);
    expect(kept.find((s: any) => s.workspace_id === "ws-a" && s.name === "release-notes").versions.map((v: any) => v.state)).toEqual(["replaced", "published", "waiting"]);
  });

  it("keeps every path inside the folder for a hostile skill name", () => {
    for (const name of ["../../x", "a/b", "nul", "UPPER", "", "x".repeat(65), "..", "x-0123456789abcdef", "a--b"]) {
      const [path] = [...renderBackup(withSkills(skill(name))).keys()].filter(p => p.endsWith("SKILL.md"));
      expect(path).toMatch(/^teams\/ws-a\/skills\/x-[0-9a-f]{16}\/SKILL\.md$/);
    }
  });

  it("leaves an export from before skills as it was, and refuses one whose skills are not skills", async () => {
    expect(JSON.parse(renderBackup(payload()).get("export.json")!)).not.toHaveProperty("skills");
    expect((await run(env(), ok({ ...payload(), skills: [{ name: "x" }] }))).code).toBe(1);
    expect(files()).toEqual([]);
  });

  it("removes the file of a skill that is gone or put away, but never a person's own files", async () => {
    await run(env(), ok(withSkills(skill("one"), skill("two"), skill("three"))));
    expect(skillFiles()).toHaveLength(3);
    writeFileSync(join(dir, "teams/ws-a/skills/two/mine.txt"), "mine");
    mkdirSync(join(dir, "teams/ws-a/skills/own"));
    writeFileSync(join(dir, "teams/ws-a/skills/own/SKILL.md"), "---\nname: own\n---\n");
    const done = await run(env(), ok(withSkills(skill("one"), skill("three", "ws-a", [version(1, "published")], { archived_at: 9 }))));
    expect(done.code, done.message).toBe(0);
    expect(skillFiles()).toEqual(["teams/ws-a/skills/one/SKILL.md", "teams/ws-a/skills/own/SKILL.md"]);
    expect(existsSync(join(dir, "teams/ws-a/skills/two/mine.txt"))).toBe(true);
    expect(existsSync(join(dir, "teams/ws-a/skills/three"))).toBe(false);
  });

  it("stops when every skill disappears, unless ALLOW_SHRINK=1", async () => {
    await run(env(), ok(withSkills(skill("one"), skill("two"), skill("three"))));
    expect((await run(env(), ok(withSkills()))).message).toMatch(/no skills now/);
    expect(skillFiles()).toHaveLength(3);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok(withSkills()))).code).toBe(0);
    expect(skillFiles()).toHaveLength(0);
  });

  it("stops when many skills are gone, in all or in one locker, and says so", async () => {
    const many = (n: number, ws: string) => Array.from({ length: n }, (_, i) => skill(`s-${i}`, ws));
    await run(env(), ok(withSkills(...many(30, "ws-a"), ...many(5, "ws-b"))));
    const before = snapshot();
    expect(await run(env(), ok(withSkills(...many(20, "ws-a"), ...many(5, "ws-b"))))).toMatchObject({ code: 1, message: expect.stringMatching(/^The export shrank from 35 to 25 skills/) });
    // A small locker: too few to show in the total.
    expect(await run(env(), ok(withSkills(...many(30, "ws-a"), ...many(2, "ws-b"))))).toMatchObject({ code: 1, message: expect.stringMatching(/^Team "ws-b": The export shrank from 5 to 2 skills/) });
    expect(snapshot()).toEqual(before);
    // One or two never count, and a skill put away is still in the export.
    expect((await run(env(), ok(withSkills(...many(30, "ws-a").map(s => ({ ...s, archived_at: 9 })), ...many(3, "ws-b"))))).code).toBe(0);
    expect((await run(env({ ALLOW_SHRINK: "1" }), ok(withSkills(...many(3, "ws-a"))))).code).toBe(0);
  });

  it("stops when the server does not report skills or projects at all, however few there were", async () => {
    const project = { id: "p1", workspace_id: "ws-a", name: "P" };
    const full = { ...withSkills(skill("one")), projects: [project] };
    await run(env(), ok(full));
    const before = snapshot();
    for (const k of ["skills", "projects"] as const) {
      const { [k]: _, ...older } = full;
      const { code, message } = await run(env(), ok(older));
      expect(code, k).toBe(1);
      expect(message).toMatch(new RegExp(`does not report ${k}.*older version.*left untouched`));
      expect(snapshot()).toEqual(before);
    }
    // One that says there are none is believed, as for one or two of anything.
    expect((await run(env(), ok({ ...full, skills: [] }))).code).toBe(0);
    expect(skillFiles()).toEqual([]);
    const { skills: _, ...before030 } = full;
    expect((await run(env(), ok(before030))).code).toBe(0);
  });

  it("will not write or delete through a symlinked skills folder", async (ctx) => {
    const outside = mkdtempSync(join(tmpdir(), "sb-outside-"));
    try {
      mkdirSync(join(outside, "gone"));
      const theirs = '---\nmetadata:\n  brainlocker: "skill"\nname: gone\n';
      writeFileSync(join(outside, "gone/SKILL.md"), theirs);
      mkdirSync(join(dir, "teams/ws-a"), { recursive: true });
      try { symlinkSync(outside, join(dir, "teams/ws-a/skills")); } catch { return ctx.skip(); }
      expect((await run(env(), ok(payload()))).code).toBe(0);
      expect(readFileSync(join(outside, "gone/SKILL.md"), "utf8")).toBe(theirs);
      expect((await run(env(), ok(withSkills(skill("one"))))).code).toBe(1);
      expect(readdirSync(outside)).toEqual(["gone"]);
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });
});
