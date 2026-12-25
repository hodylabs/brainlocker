/** The review queue over HTTP: who may decide, what each answer says, and what the dashboard needs to show the screen. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { buildMcpServer } from "../../src/mcp/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

let w: ApprovalTeam;
let id: string;
let r: string;
beforeEach(async () => {
  w = await makeApprovalTeam();
  id = await w.seed(w.sam, undefined, { content: "The grid is 30 ft" });
  r = (await w.rest(w.sam, "POST", "/share", { id })).body.pending.id;
});
afterEach(() => w.close());
const queue = async (who: Person) => (await w.signedIn(who, "GET", "/approvals?view=to_review")).body;

describe("the routes", () => {
  it("list, count, approve and reject for someone signed in", async () => {
    const seen = await queue(w.gina);
    expect(seen).toMatchObject({ ok: true, waiting: 1, requests: [{ id: r, text: "The grid is 30 ft", requester: "Sam Cole" }] });
    expect((await w.signedIn(w.gina, "GET", "/approvals/count")).body).toEqual({ ok: true, to_review: 1, mine: 0, reviewer: true });
    expect(await w.signedIn(w.gina, "POST", `/approvals/${r}/approve`, { version: seen.requests[0].version })).toEqual({ status: 200, body: { ok: true, status: "approved" } });
    const late = await w.signedIn(w.eli, "POST", `/approvals/${r}/reject`, { reason: "no" });
    expect(late).toMatchObject({ status: 409, body: { ok: false, status: "already_decided", decision: "approved" } });
    expect((await w.row(`SELECT workspace_id AS t FROM entries WHERE id = ?`, id)).t).toBe(w.team);
  });

  it("an approval that names nothing it saw, or something else, changes nothing", async () => {
    for (const body of [undefined, {}, { version: 5 }]) expect((await w.signedIn(w.gina, "POST", `/approvals/${r}/approve`, body)).status).toBe(400);
    expect(await w.signedIn(w.gina, "POST", `/approvals/${r}/approve`, { version: "old" })).toMatchObject({ status: 409, body: { status: "changed" } });
    expect((await w.row(`SELECT status AS s FROM share_requests`)).s).toBe("pending");
  });

  it("a token gets 403 for both, before it learns whether the request exists", async () => {
    for (const path of [`/approvals/${r}/approve`, `/approvals/${r}/reject`, "/approvals/nope/approve"]) {
      expect(await w.rest(w.gina, "POST", path, { version: "x", reason: "no" })).toEqual({ status: 403, body: { ok: false, error: "Sign in to the dashboard to approve", code: "sign_in" } });
    }
    expect((await w.rest(w.gina, "GET", "/approvals")).body).toEqual({ ok: true, requests: [], waiting: 1, blocked: "sign_in" });
    expect((await w.send("GET", "/approvals", {})).status).toBe(401);
  });

  it("a session cookie without the dashboard's header decides nothing", async () => {
    const out = await w.send("POST", `/approvals/${r}/approve`, { Cookie: "__Host-sb_session=x" }, { version: "x" });
    expect([401, 403]).toContain(out.status);
  });

  it("the author withdraws with a token; others get the answer an unknown one gets", async () => {
    const unknown = await w.rest(w.eli, "POST", "/approvals/nope/withdraw");
    expect(unknown.status).toBe(404);
    expect(await w.rest(w.eli, "POST", `/approvals/${r}/withdraw`)).toEqual(unknown);
    expect((await w.rest(w.sam, "GET", "/approvals?view=mine")).body.requests).toMatchObject([{ id: r, status: "pending", memory_id: id }]);
    expect((await w.rest(w.sam, "POST", `/approvals/${r}/withdraw`)).body).toEqual({ ok: true, status: "withdrawn" });
  });

  it("refuses a view it does not know and a body that is not JSON", async () => {
    expect((await w.rest(w.sam, "GET", "/approvals?view=all")).status).toBe(400);
    expect((await w.signedIn(w.gina, "POST", `/approvals/${r}/reject`, {})).status).toBe(400);
  });
});

describe("no AI tool can decide, or hears that it could", () => {
  it("no tool name or description speaks of approving", async () => {
    const server = buildMcpServer(w.env, w.ctx, await w.as(w.gina));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "x", version: "1" });
    await Promise.all([client.connect(a), server.connect(b)]);
    const { tools } = await client.listTools();
    // The name is what an app knows the server by; the title is only for people.
    expect(client.getServerVersion()).toMatchObject({ name: "brainlocker", title: "Brain Locker" });
    await client.close();
    for (const tool of tools) {
      expect(tool.name).not.toMatch(/approv|reject/i);
      expect(JSON.stringify(tool), tool.name).not.toMatch(/\bapprove\b|\breject\b/i);
    }
  });
});

describe("the mark on a memory that waits", () => {
  const listed = async (who: Person, memory: string) => (await w.rest(who, "GET", "/list?n=50")).body.find((e: any) => e.id === memory);
  it("is in the author's own list, for a share and for an edit, and in nobody else's answer", async () => {
    const ours = await w.seed(w.sam, w.team);
    const before = await listed(w.gina, ours);
    const asked = (await w.rest(w.sam, "POST", "/update", { id: ours, content: "New" })).body.pending.id;
    const team = { id: w.team, name: "Company" };
    expect((await listed(w.sam, id)).waiting).toEqual({ id: r, kind: "share", team });
    expect((await listed(w.sam, ours)).waiting).toEqual({ id: asked, kind: "edit", team });
    expect(await listed(w.gina, ours)).toEqual(before);
    expect(before).not.toHaveProperty("waiting");
    // Also after the team stopped reviewing, and not once it is decided.
    await w.setMode("open");
    expect((await listed(w.sam, id)).waiting.id).toBe(r);
    await w.rest(w.sam, "POST", `/approvals/${r}/withdraw`);
    expect(await listed(w.sam, id)).not.toHaveProperty("waiting");
  });
});

describe("whether the dashboard asks at all", () => {
  const teams = async (who: Person) => (await w.rest(who, "GET", "/team/workspaces")).body.teams;
  it("a team that reviews is marked for everyone, and one that no longer does only while something waits for this person", async () => {
    for (const who of [w.sam, w.gina]) expect((await teams(who))[0].reviews).toBe(true);
    await w.setMode("open");
    expect((await teams(w.gina))[0].reviews).toBe(true);
    expect((await teams(w.sam))[0].reviews).toBe(true);
    const cleo = await w.person("Cleo");
    // That something waits is not a plain member's business.
    expect((await teams(cleo))[0]).not.toHaveProperty("reviews");
    await w.rest(w.sam, "POST", `/approvals/${r}/withdraw`);
    expect((await teams(w.gina))[0]).not.toHaveProperty("reviews");
  });

  it("someone whose edit was not approved can still reach the text once the team stops reviewing", async () => {
    const own = await w.seed(w.sam, w.team);
    const asked = (await w.rest(w.sam, "POST", "/update", { id: own, content: "A long proposal" })).body.pending.id;
    await w.signedIn(w.gina, "POST", `/approvals/${asked}/reject`, { reason: "no" });
    await w.rest(w.sam, "POST", `/approvals/${r}/withdraw`);
    await w.setMode("open");
    expect((await teams(w.sam))[0].reviews).toBe(true);
    expect((await teams(w.gina))[0]).not.toHaveProperty("reviews");
    await w.rest(w.sam, "POST", `/approvals/${asked}/dismiss`);
    expect((await teams(w.sam))[0]).not.toHaveProperty("reviews");
  });

  it("someone who can approve nowhere and has no request is told so", async () => {
    const cleo = await w.person("Cleo");
    expect((await w.rest(cleo, "GET", "/approvals/count")).body).toEqual({ ok: true, to_review: 0, mine: 0, reviewer: false });
  });

  it("the Team screen hears whether approving is possible", async () => {
    expect((await w.rest(w.admin, "GET", "/team/workspaces?people=1")).body.approvals).toBe(true);
    expect((await w.rest(w.admin, "GET", "/team/workspaces")).body).not.toHaveProperty("approvals");
    const bare = await makeApprovalTeam({ oidc: false });
    expect((await bare.rest(bare.admin, "GET", "/team/workspaces?people=1")).body.approvals).toBe(false);
    await bare.close();
  });
});
