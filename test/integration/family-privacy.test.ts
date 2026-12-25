/**
 * "My Locker stays private" has one exception, the Family Controls page. So every MCP tool and every reading route is called
 * here as a parent, and none may answer with anything of the child's. The vector index of this test ignores its filter: what
 * keeps the child's notes out has to be Brain Locker's own reads.
 */
import "../helpers/auto-rewrite-on";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { buildMcpServer } from "../../src/mcp/server";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { makeIdentity } from "../helpers/make-identity";
import { makeTestEnv } from "../helpers/make-env";
import { scanAllRoutes } from "../helpers/route-scan";
import { READ_ROUTES, READ_TOOLS } from "../helpers/team-write-cases";

const MARK = "zebrakid"; // in every text, title, name and tag of the child
const SECRET = "quillpear"; // beside it everywhere, and never in a question: whoever answers with it has it from the child
let w: ApprovalTeam;
let mum: Person;
let kid: Person;
let trashed: string;

/** The other tools and reading routes, with calls that aim at the child's own IDs. */
const MORE_TOOLS: Record<string, (id: string) => Record<string, unknown>[]> = {
  remember: () => [{ content: "A thought about homework" }], append: id => [{ id, addition: "x" }], update: id => [{ id, content: "x" }],
  set_status: id => [{ id, status: "canonical" }], share: id => [{ id, workspace: "company" }], forget: id => [{ id }], undo: id => [{ id }, { id: trashed }],
  link: id => [{ source_id: id, target_id: id }], unlink: id => [{ source_id: id, target_id: id }], resolve: id => [{ id, reason: "x" }],
  save_skill: () => [{ name: "other", description: "d", text: "t" }],
};
const MORE_ROUTES: Record<string, (id: string) => string[]> = {
  "GET /list": () => ["/list", "/list?workspace=personal", `/list?tag=${MARK}`], "GET /recall": () => ["/recall?query=homework", `/recall?query=homework&tag=${MARK}`],
  "GET /digest": () => [`/digest?tag=${MARK}`, "/digest?tag=homework"], "GET /access-log": () => ["/access-log"],
  "GET /skills": () => ["/skills"], "GET /skills/:id": () => ["/skills/sk-kid"], "GET /skills/:id/versions": () => ["/skills/sk-kid/versions"], "GET /skills/:id/export": () => ["/skills/sk-kid/export"],
  "GET /entry/version": id => [`/entry/version?id=${id}&seq=1`, `/entry/version?id=${trashed}&seq=1`],
  "GET /siem/download": () => ["/siem/download?days=30&format=csv", "/siem/download?format=json"], "GET /siem/streams": () => ["/siem/streams"],
  "GET /error-reports": () => ["/error-reports"], "GET /sign-in/apps": () => ["/sign-in/apps"], "GET /sign-in/token-status": () => ["/sign-in/token-status"], "GET /sign-in/methods": () => ["/sign-in/methods"], "GET /sign-in/passkey/list": () => ["/sign-in/passkey/list"],
  "GET /settings/secrets": () => ["/settings/secrets"], "GET /settings/scim": () => ["/settings/scim"], "GET /team/webhooks": () => [`/team/webhooks?id=${w.team}`],
  "GET /settings/scim/groups": () => ["/settings/scim/groups"], "GET /app-rules": () => ["/app-rules"], "GET /networks": () => ["/networks"], "GET /license": () => ["/license"], "GET /sign-in/codes": () => ["/sign-in/codes"], "GET /warnings": () => ["/warnings"], "GET /holds": () => ["/holds"], "GET /team/lockers/all": () => ["/team/lockers/all"], "GET /moves": () => ["/moves"], "GET /moves/preview": () => [`/moves/preview?from=${w.team}&to=${w.team}`], "GET /moves/undo": () => ["/moves/undo?id=x"], "GET /team/members/removed": () => ["/team/members/removed"], "GET /leavers": () => ["/leavers"], "GET /leavers/preview": () => [`/leavers/preview?id=${kid.id}&to=${w.team}`], "GET /leavers/undo": () => ["/leavers/undo?id=x"], "GET /retention": () => ["/retention"], "GET /retention/preview": () => [`/retention/preview?team=${w.team}&days=30`], "GET /backup-storage": () => ["/backup-storage"],
  "GET /standing": () => ["/standing"], "GET /automatic-updates/status": () => ["/automatic-updates/status"],
};
/** Pages of a sign-in, and an outside service with a token of its own: they know no signed-in person. */
const NOBODYS = /^GET \/(scim\/v2\/|setup$|sign-in\/((google\/)?(start|callback)|options|passkey|code)$|automatic-updates$)/;

async function toolNames(): Promise<string[]> {
  const server = buildMcpServer(makeTestEnv(), { waitUntil() {} } as unknown as ExecutionContext, makeIdentity());
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "inventory", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map(t => t.name);
}

let note: string;
beforeEach(async () => {
  w = await makeApprovalTeam();
  [mum, kid] = [await w.person("Mum"), await w.person("Kid")];
  await w.family();
  await saveOrganizationSettings(w.env, w.admin.id, { ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on" });
  for (const parent of [mum, w.admin]) await w.signedIn(w.admin, "PUT", `/family/people/${parent.id}`, { as: "parent" });
  await w.signedIn(w.admin, "PUT", `/family/people/${kid.id}`, { as: "child" });
  await w.signedIn(kid, "POST", "/family/me/answer", { yes: true });

  const save = async (content: string, tags: string[]) => (await w.rest(kid, "POST", "/capture", { content: `${content} ${MARK} ${SECRET} homework`, tags: [MARK, SECRET, ...tags] })).body.id as string;
  note = await save("First", ["status:canonical", "project:roadmap"]);
  await w.rest(kid, "POST", "/update", { id: note, content: `Second ${MARK} ${SECRET} homework` });
  for (const tags of [["task"], ["standing:active"], ["ledger:decision"], ["stale:as-of"], ["auto-insight"], ["homework"], ["weekly-sync"]]) await save(tags[0], tags);
  for (const tags of [["task"], ["auto-insight"], ["standing:active"]]) await w.seed(kid, kid.personal, { content: `Due ${MARK} ${SECRET} homework`, tags: JSON.stringify([MARK, SECRET, ...tags]), when_at: Date.now() - 1000, when_kind: "due", when_source: "explicit" });
  await w.rest(kid, "POST", "/link", { source_id: note, target_id: await save("Linked", []) });
  await w.rest(kid, "GET", `/recall?query=${MARK}`);
  await w.rest(kid, "POST", "/projects", { name: `Project ${MARK} ${SECRET}` });
  trashed = await save("Trashed", []);
  await w.rest(kid, "POST", "/update", { id: trashed, content: `Trashed twice ${MARK} ${SECRET}` });
  await w.rest(kid, "POST", "/forget", { id: trashed });
  await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('sk-kid', ?, ?, 1, 1)`, kid.personal, `skill-${MARK}-${SECRET}`);
  await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('sk-kid', 1, ?1, ?1, 'h', 'published', ?2, 1)`, `${MARK} ${SECRET}`, kid.id);
  const ids = (await w.rows<{ id: string }>(`SELECT id FROM entries WHERE workspace_id = ?`, kid.personal)).map(r => r.id);
  w.query.mockImplementation(async () => ({ matches: ids.map((id, i) => ({ id, score: 0.95 - i / 100, metadata: { parentId: id, workspace_id: kid.personal } })) }));
  (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }), lookupClient: async () => null };
});
afterEach(async () => { vi.restoreAllMocks(); await w.close(); });

/** Calls everything as this parent. Returns what answered with something of the child's, and how many calls answered at all. */
async function leaks(parent: Person): Promise<{ found: string[]; answered: number }> {
  const found: string[] = [];
  let answered = 0;
  const secret = (text: string) => text.includes(SECRET) || text.includes(MARK);
  for (const [tool, calls] of Object.entries({ ...READ_TOOLS, ...MORE_TOOLS })) {
    for (const args of [...calls(note), ...(READ_TOOLS[tool] ? calls(trashed) : [])]) {
      const { ok, text } = await w.mcp(parent, tool, args);
      if (ok) answered++;
      if (secret(text)) found.push(`mcp ${tool} ${JSON.stringify(args)}`);
    }
  }
  for (const [route, calls] of Object.entries({ ...READ_ROUTES, ...MORE_ROUTES })) {
    for (const path of new Set([...calls(note), ...calls(trashed)])) {
      for (const answer of [await w.signedIn(parent, "GET", path), await w.rest(parent, "GET", path)]) {
        if (answer.status === 200) answered++;
        // What the parent asked with may come back: then only the word they did not send is a leak.
        const text = JSON.stringify(answer.body).split(path).join("");
        if (path.includes(MARK) ? text.includes(SECRET) : secret(text)) found.push(`${route} ${path}`);
      }
    }
  }
  return { found, answered };
}

const stored = async () => [
  await w.rows(`SELECT id, content, tags, workspace_id, updated_at FROM entries WHERE workspace_id = ? ORDER BY id`, kid.personal),
  await w.rows(`SELECT id, content FROM entries_trash WHERE workspace_id = ? ORDER BY id`, kid.personal),
];

describe("a parent's own answers never hold a child's notes", () => {
  it("knows every MCP tool and every reading route", async () => {
    const tools = Object.keys({ ...READ_TOOLS, ...MORE_TOOLS });
    expect((await toolNames()).filter(t => !tools.includes(t))).toEqual([]);
    const routes = Object.keys({ ...READ_ROUTES, ...MORE_ROUTES });
    const reading = [...new Set(scanAllRoutes().found)].filter(r => r.startsWith("GET ") && !r.startsWith("GET /family") && !NOBODYS.test(r));
    expect(reading.filter(r => !routes.includes(r))).toEqual([]);
  });

  it("the same calls do find it for the child, and Family Controls opens it for the parent", async () => {
    expect((await leaks(kid)).found.length).toBeGreaterThan(20);
    expect(JSON.stringify((await w.signedIn(mum, "GET", `/family/people/${kid.id}/notes`)).body)).toContain(MARK);
  });

  it.each([["a member", () => mum], ["the owner", () => w.admin]])("no tool and no route, for a parent who is %s, also after they looked, edited and brought back", async (_, who) => {
    const parent = who();
    const before = JSON.stringify(await Promise.all(["/count", "/tags?counts=1"].map(p => w.rest(parent, "GET", p))));
    const first = await leaks(parent);
    expect(first.found).toEqual([]);
    expect(first.answered).toBeGreaterThan(60);
    const child = `/family/people/${kid.id}`;
    for (const page of ["", "/notes", `/notes/${note}`, "/skills", "/skills/sk-kid", "/trash", "/activity"]) expect((await w.signedIn(parent, "GET", child + page)).status).toBe(200);
    expect((await w.signedIn(parent, "PATCH", `${child}/notes/${note}`, { content: `By a parent ${MARK} ${SECRET} homework` })).status).toBe(200);
    const { nonce } = await w.row(`SELECT nonce FROM entries_trash WHERE id = ?`, trashed);
    expect((await w.signedIn(parent, "POST", `${child}/trash/${trashed}/restore`, { nonce })).status).toBe(200);
    // The parent is now the one who wrote the last version: that must open or undo nothing either.
    const after = await stored();
    expect((await leaks(parent)).found).toEqual([]);
    expect(await stored()).toEqual(after);
    expect(before).not.toContain(MARK);
  });

  it("nothing a parent called changed a note of the child", async () => {
    const before = await stored();
    await leaks(mum);
    expect(await stored()).toEqual(before);
  });
});
