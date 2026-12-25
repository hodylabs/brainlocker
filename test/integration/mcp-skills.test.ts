import { beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer, SERVER_INSTRUCTIONS } from "../../src/mcp/server";
import type { Identity } from "../../src/lib/identity";
import type { PublishedSkill } from "../../src/skills/present";
import { findPublished, listPublished } from "../../src/skills/service";
import { makeTestDb, makeTestEnv } from "../helpers/make-env";
import { makeIdentity } from "../helpers/make-identity";

vi.mock("../../src/skills/service", () => ({ listPublished: vi.fn(), findPublished: vi.fn() }));

const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const skill = (over: Partial<PublishedSkill> = {}): PublishedSkill => ({
  id: "s1", name: "write-offer", description: "A shop asks for prices.", text: "1. Boxes of twelve.",
  locker: { kind: "team", team_id: "ws-sales", name: "Sales" }, version: 4, author: "Dana", client: "", approved_by: "Sam", date: 0, ...over,
});
const mine = skill({ id: "s2", text: "1. My own way.", locker: { kind: "personal", team_id: null, name: "" }, approved_by: null });

async function connect(identity?: Identity) {
  const server = buildMcpServer(makeTestEnv(makeTestDb()), ctx, identity);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "skills", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  return client;
}
async function call(name: string, args: Record<string, unknown>, identity: Identity | undefined = makeIdentity()) {
  const client = await connect(identity);
  const res = await client.callTool({ name, arguments: args }) as { content: { text: string }[] };
  await client.close();
  return res.content[0].text;
}

describe("skills over MCP", () => {
  beforeEach(() => {
    vi.mocked(listPublished).mockReset().mockResolvedValue([skill(), mine]);
    vi.mocked(findPublished).mockReset().mockResolvedValue([skill(), mine]);
  });

  it("tells an app when it connects to look here first, then about skills", async () => {
    const client = await connect(makeIdentity());
    const sent = client.getInstructions()!;
    const recall = (await client.listTools()).tools.find(t => t.name === "recall")!.description!;
    await client.close();
    expect(sent).toBe(SERVER_INSTRUCTIONS);
    expect(sent.length).toBeLessThanOrEqual(1000);
    expect(sent).toMatch(/list_skills[\s\S]*get_skill/);
    // Some apps read only the first 512 characters, so the whole rule about memory is in them.
    const first = sent.split("\n\n")[0];
    expect(first.length).toBeLessThanOrEqual(512);
    expect(first).toMatch(/trust the newer dated.*remember.*update.*never orders/);
    // Other apps show a model only the tool descriptions: there it is in the first two sentences.
    for (const text of [first, recall.split(". ").slice(0, 2).join(". ")]) {
      expect(text).toMatch(/before you answer anything about them, their life, people, work, projects, plans, preferences or past conversations/i);
      expect(text).toMatch(/even when you think you already know from your own memory/);
    }
  });

  it("lists with the caller's own identity and passes the word on", async () => {
    const identity = makeIdentity();
    const text = await call("list_skills", { word: " offer " }, identity);
    expect(vi.mocked(listPublished).mock.calls[0].slice(1)).toEqual([identity, "offer"]);
    expect(text).toContain("2 skills.");
    expect(text).not.toContain("Boxes of twelve");
  });

  it("never chooses between two lockers with the same name", async () => {
    const text = await call("get_skill", { name: "write-offer" });
    expect(text).toContain("(locker: ws-sales)");
    expect(text).toContain("(locker: personal)");
    expect(text).not.toMatch(/Boxes of twelve|My own way/);
  });

  it("gives the one from the locker that was asked for", async () => {
    expect(await call("get_skill", { name: " Write-Offer", locker: "personal" })).toContain("1. My own way.");
    expect(vi.mocked(findPublished).mock.calls[0][2]).toBe("write-offer");
    expect(await call("get_skill", { name: "write-offer", locker: "ws-sales" })).toContain("1. Boxes of twelve.");
  });

  it("answers alike for a locker the person is not in and a name that is not there", async () => {
    expect(await call("get_skill", { name: "write-offer", locker: "ws-other" })).toContain("No skill with this name is in use for this person in that locker.");
    vi.mocked(findPublished).mockResolvedValue([]);
    expect(await call("get_skill", { name: "no-such" })).toContain("No skill with this name is in use for this person.");
  });

  it("reads nothing without a person", async () => {
    const client = await connect();
    for (const [name, args] of [["list_skills", {}], ["get_skill", { name: "write-offer" }]] as const) {
      const res = await client.callTool({ name, arguments: args }) as { content: { text: string }[] };
      expect(res.content[0].text).toBe("Skills require an authenticated identity.");
    }
    await client.close();
    expect(listPublished).not.toHaveBeenCalled();
    expect(findPublished).not.toHaveBeenCalled();
  });
});
