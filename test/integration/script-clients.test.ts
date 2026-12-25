/**
 * Every script client in integrations/, with a key for scripts instead of a full token: installed by its own
 * install.sh, run as its real process, answered by the real Worker. With the scopes its README lists all of its
 * calls succeed, and without one of them the calls that need it are refused.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import vm from "node:vm";
import worker from "../../src/index";
import { makeSqliteD1, type SqliteD1 } from "../helpers/sqlite-d1";
import { makeTestEnv, makeMemoryKV } from "../helpers/make-env";
import { resetDatabaseInit, initializeDatabase } from "../../src/db/init";
import { ensureTenantBootstrap } from "../../src/lib/tenancy";
import { scriptKeyScopeFor, type ScriptKeyScope } from "../../src/lib/script-key-routes";
import type { Env } from "../../src/env";
import { cleanTemp } from "../helpers/tmp";

const INTEGRATIONS = resolve(import.meta.dirname, "../../integrations");
const OWNER = "test-token"; // makeTestEnv's AUTH_TOKEN: it makes the keys here, and no client ever gets it
type Call = { route: string; status: number };
type Result = { code: number | null; stdout: string; stderr: string };

let server: Server;
let origin: string;
let calls: Call[];
let sqlite: SqliteD1;
let env: Env;
let waits: Promise<unknown>[];
let home: string;
let project: string;
const ctx = { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException() {} } as unknown as ExecutionContext;

/** One request to the Worker, exactly as the client sent it. */
async function send(method: string, path: string, authorization: string, body?: string): Promise<Response> {
  const request = new Request(`https://brain.example${path}`, {
    method, headers: { "Content-Type": "application/json", Authorization: authorization }, body: body || undefined,
  });
  const allowed = scriptKeyScopeFor(request) !== null;
  const res = await worker.fetch(request, env, ctx);
  const route = `${method} ${path.split("?")[0]}`;
  expect(allowed, `${route} is open to keys`).toBe(true);
  calls.push({ route, status: res.status });
  return res;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      send(req.method ?? "", req.url ?? "", req.headers.authorization ?? "", body)
        .then(async r => { res.writeHead(r.status, { "Content-Type": "application/json" }); res.end(await r.text()); })
        .catch(e => { calls.push({ route: String(e), status: 599 }); res.writeHead(599); res.end(); });
    });
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  origin = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));

beforeEach(async () => {
  calls = [];
  waits = [];
  home = mkdtempSync(join(tmpdir(), "sb-script-clients-"));
  project = join(home, "brain-app");
  mkdirSync(project);
  resetDatabaseInit();
  sqlite = makeSqliteD1();
  env = makeTestEnv(undefined, { DB: sqlite.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
  await initializeDatabase(env);
  await ensureTenantBootstrap(env);
});
afterEach(async () => {
  await Promise.allSettled(waits);
  sqlite.close();
  cleanTemp();
});

async function makeKey(scopes: readonly ScriptKeyScope[], locker = "personal"): Promise<string> {
  const res = await worker.fetch(new Request("https://brain.example/script-keys", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${OWNER}` },
    body: JSON.stringify({ name: "client", scopes, locker }),
  }), env, ctx);
  expect(res.status).toBe(201);
  return ((await res.json()) as { key: string }).key;
}

function run(command: string, args: string[], stdin: object | null = null, extraEnv: Record<string, string> = {}): Promise<Result> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, {
      cwd: project, stdio: "pipe",
      // Only these: the key has to come from the file the installer wrote.
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, XDG_CACHE_HOME: join(home, "cache"), ...extraEnv } as unknown as NodeJS.ProcessEnv,
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", c => { stdout += c; });
    child.stderr.on("data", c => { stderr += c; });
    child.on("error", fail);
    child.on("close", code => done({ code, stdout, stderr }));
    child.stdin.end(stdin ? JSON.stringify(stdin) : undefined);
  });
}
const install = (client: string, key: string) => run("bash", [join(INTEGRATIONS, client, "install.sh"), origin, key]);
const check = (client: string) => run("bash", [join(INTEGRATIONS, client, "install.sh"), "--check"]);
const hook = (client: string, script: string, payload: object | null, args: string[] = [], extraEnv?: Record<string, string>) =>
  run("node", [join(INTEGRATIONS, client, script), ...args], payload, extraEnv);

function transcript(client: string, name: string, ...folder: string[]): string {
  const dir = join(home, ...folder);
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(INTEGRATIONS, client, "fixtures", name), join(dir, "session.jsonl"));
  return join(dir, "session.jsonl");
}
const TURNS = [1, 2, 3].map(n => `Turn ${n}: please remember that the billing page ships on Thursday and that the rollout stays behind a flag until support has read the notes.`);
const startEvent = () => ({ session_id: "s1", conversation_id: "s1", cwd: project, workspace_roots: [project], source: "startup", hook_event_name: "SessionStart" });

/** A hook client: what recalls, what saves (if it does), run with whatever key the installer stored. */
interface HookClient { recall: (e?: Record<string, string>) => Promise<Result>; save?: (e?: Record<string, string>) => Promise<Result> }
const HOOKS: Record<string, HookClient> = {
  "claude-code-hooks": {
    recall: e => hook("claude-code-hooks", "session-start.js", startEvent(), [], e),
    save: e => hook("claude-code-hooks", "session-end.js", {
      session_id: "s1", cwd: project, reason: "other", transcript_path: transcript("claude-code-hooks", "sample-transcript.jsonl", "t"),
    }, [], e),
  },
  "codex-cli-hooks": {
    recall: e => hook("codex-cli-hooks", "session-start.js", startEvent(), [], e),
    save: e => hook("codex-cli-hooks", "capture-worker.js", null, [JSON.stringify({
      sessionId: "s1", cwd: project, transcriptPath: transcript("codex-cli-hooks", "sample-transcript.jsonl", ".codex", "sessions"),
    })], e),
  },
  "cursor-hooks": {
    recall: e => hook("cursor-hooks", "session-start.js", startEvent(), [], e),
    save: e => hook("cursor-hooks", "session-end.js", {
      conversation_id: "s1", workspace_roots: [project], transcript_path: transcript("cursor-hooks", "real-shape-transcript.jsonl", ".cursor", "projects", "p", "agent-transcripts"),
    }, ["--event=sessionEnd"], e),
  },
  "devin-hooks": {
    recall: e => hook("devin-hooks", "session-start.js", startEvent(), [], { DEVIN_PROJECT_DIR: project, ...e }),
    save: async e => {
      const at = { DEVIN_PROJECT_DIR: project, ...e };
      for (const [i, prompt] of TURNS.entries()) await hook("devin-hooks", "user-prompt.js", { session_id: "s1", prompt_id: `p${i}`, prompt }, [], at);
      return hook("devin-hooks", "session-end.js", { session_id: "s1", reason: "complete" }, [], at);
    },
  },
  "opencode-plugin": {
    recall: e => hook("opencode-plugin", "session-recall.cjs", { cwd: project, sessionId: "s1", source: "startup" }, [], e),
    save: e => hook("opencode-plugin", "session-capture.cjs", { cwd: project, sessionId: "s1", userTurns: TURNS }, [], e),
  },
  "gemini-cli-hooks": { recall: e => hook("gemini-cli-hooks", "session-start.js", startEvent(), [], e) },
  "vscode-copilot-hooks": { recall: e => hook("vscode-copilot-hooks", "session-start.js", startEvent(), [], e) },
};

const statusesOf = (route: string) => calls.filter(c => c.route === route).map(c => c.status);
const refused = () => calls.filter(c => c.status === 401).map(c => c.route);
const saved = async () => ((await sqlite.db.prepare(`SELECT e.content, w.kind FROM entries e JOIN workspaces w ON w.id = e.workspace_id`).all()) as { results: { content: string; kind: string }[] }).results;

describe.each(Object.entries(HOOKS))("%s with a key", (client, { recall, save }) => {
  const scopes: ScriptKeyScope[] = save ? ["read", "write"] : ["read"];

  it(`does everything with ${scopes.join(" and ")}`, async () => {
    const installed = await install(client, await makeKey(scopes));
    expect(installed.code, installed.stderr).toBe(0);

    const start = await recall();
    expect(start.code, start.stderr).toBe(0);
    expect(statusesOf("POST /recall")).toContain(200);
    expect(statusesOf("GET /recall"), "the search in no address").toEqual([]);
    expect(statusesOf("GET /brief")).toContain(200);
    if (save) {
      const end = await save();
      expect(end.code, end.stderr).toBe(0);
      expect(statusesOf("GET /health")).toContain(200);
      expect(statusesOf("POST /capture")).toEqual([200]);
      expect(await saved()).toHaveLength(1);
    }
    const checked = await check(client);
    expect(checked.code, checked.stderr).toBe(0);
    // A 404 is the server not knowing this project yet: the hook then asks again without it.
    expect(calls.filter(c => c.status >= 400 && c.status !== 404)).toEqual([]);
  });

  it("is refused without read, and says so", async () => {
    await install(client, await makeKey(["write", "delete", "export"]));
    const start = await recall();
    // Both: a key without the tick is told what a server from before 0.6.0 says to every key.
    expect(new Set(refused())).toEqual(new Set(["POST /recall", "GET /recall", "GET /brief"]));
    expect(start.stdout).toBe("");
    expect(start.stderr).toContain("key refused");
    expect(start.code).toBe(1);
  });

  it.runIf(save)("is refused without write, saves nothing and says so", async () => {
    await install(client, await makeKey(["read", "delete", "export"]));
    const end = await save!();
    expect(refused()).toEqual(["POST /capture"]);
    expect(await saved()).toEqual([]);
    expect(end.stdout + end.stderr).toContain("key refused");
  });
});

describe("the shared layer", () => {
  const COMPANY = { BRAINLOCKER_WORKSPACE: "company" };
  const { recall, save } = HOOKS["claude-code-hooks"];
  const teamId = async () => ((await sqlite.db.prepare(`SELECT id FROM workspaces WHERE kind = 'company'`).first()) as { id: string }).id;

  it("takes a key for the team, or for everything", async () => {
    for (const locker of ["all", await teamId()]) {
      calls = [];
      await sqlite.db.prepare(`DELETE FROM entries`).run();
      await install("claude-code-hooks", await makeKey(["read", "write"], locker));
      expect((await recall(COMPANY)).code, locker).toBe(0);
      expect((await save!(COMPANY)).code, locker).toBe(0);
      expect((await saved()).map(r => r.kind), locker).toEqual(["company"]);
    }
  });

  // The server refuses, so a session meant for a shared locker is never kept in My Locker without a word.
  it("is out of reach for a key for My Locker: nothing is saved", async () => {
    await install("claude-code-hooks", await makeKey(["read", "write"]));
    await save!(COMPANY);
    expect(calls.filter(c => c.status === 403).map(c => c.route)).toEqual(["POST /capture"]);
    expect(await saved()).toEqual([]);
  });
});

describe("bookmarklet and shortcuts with a key that can only write", () => {
  async function bookmarklet(key: string) {
    const alerts: string[] = [], toasts: string[] = [];
    const source = readFileSync(join(INTEGRATIONS, "bookmarklet.js"), "utf8").replaceAll("YOUR_WORKER_URL", "brain.example").replaceAll("YOUR_KEY", key);
    await new Promise<void>(done => vm.runInNewContext(source, {
      window: { getSelection: () => ({ toString: () => "a quote" }) }, location: { href: "https://example.com/a" },
      document: {
        title: "A page", body: { appendChild: () => done() },
        createElement: () => ({ style: {}, remove() {}, set textContent(v: string) { toasts.push(v); } }),
      },
      alert: (m: string) => { alerts.push(m); done(); }, setTimeout: () => 0,
      fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
        expect(url).toBe("https://brain.example/capture");
        return send(init.method, new URL(url).pathname, init.headers.Authorization, init.body);
      },
    }));
    return { alerts, toasts };
  }

  it("the bookmarklet saves, and shows the refusal without write", async () => {
    expect(await bookmarklet(await makeKey(["write"]))).toEqual({ alerts: [], toasts: ["✓ Saved to brain"] });
    expect(await saved()).toHaveLength(1);
    expect((await bookmarklet(await makeKey(["read", "delete", "export"]))).alerts).toEqual(["Capture failed: Unauthorized"]);
    expect(await saved()).toHaveLength(1);
  });

  // The templates are signed files, so their requests are written out here as the files hold them.
  it.each([
    { content: "dictated words", source: "voice" },
    { content: "typed words", source: "phone" },
    { content: "A page\nhttps://example.com", source: "browser", tags: ["reading"] },
  ])("the $source shortcut saves, and is refused without write", async body => {
    expect((await send("POST", "/capture", `Bearer ${await makeKey(["write"])}`, JSON.stringify(body))).status).toBe(200);
    expect((await send("POST", "/capture", `Bearer ${await makeKey(["read", "delete", "export"])}`, JSON.stringify(body))).status).toBe(401);
    expect(await saved()).toHaveLength(1);
  });
});

// The `brain` tool lives in hodylabs/brainlocker-cli, which tests that it sends these against a stand-in server.
describe("the command line tool's requests", () => {
  it.each([
    { scope: "read", method: "GET", path: "/recall?query=note&topK=5&synthesize=0&tag=work", has: "results" },
    { scope: "read", method: "POST", path: "/recall", body: { query: "note", topK: 5, synthesize: false, tag: "work" }, has: "results" },
    { scope: "read", method: "GET", path: "/list?n=10", has: "0" },
    { scope: "read", method: "GET", path: "/count", has: "count" },
    { scope: "write", method: "POST", path: "/capture", body: { content: "a second note", tags: ["work"], source: "cli" }, has: "id" },
    { scope: "write", method: "POST", path: "/append", body: { addition: "more" }, has: "id" },
    { scope: "delete", method: "POST", path: "/forget", body: {}, has: "id" },
  ] as { scope: ScriptKeyScope; method: string; path: string; body?: object; has: string }[])("$method $path needs only $scope", async ({ scope, method, path, body, has }) => {
    const first = await send("POST", "/capture", `Bearer ${await makeKey(["write"])}`, JSON.stringify({ content: "the first note", tags: ["work"], source: "cli" }));
    const { id } = await first.json() as { id: string };
    const payload = body && JSON.stringify(path === "/capture" ? body : { id, ...body });
    const others = (["read", "write", "delete", "export"] as const).filter(s => s !== scope);
    expect((await send(method, path, `Bearer ${await makeKey(others)}`, payload)).status).toBe(401);
    const ok = await send(method, path, `Bearer ${await makeKey([scope])}`, payload);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toHaveProperty(has);
  });
});
