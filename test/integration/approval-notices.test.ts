/** Who hears what when a request is made or decided, over the real Worker and real SQLite. Every send is faked. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { drainOutbox } from "../../src/notify/outbox";
import { notifySources } from "../../src/notify/sources";
import { sealWebhook } from "../../src/notify/webhooks";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

vi.mock("../../src/push/crypto", async (orig) => ({
  ...(await orig<typeof import("../../src/push/crypto")>()),
  encryptWebPush: vi.fn(async ({ plaintext }: { plaintext: Uint8Array }) => ({ body: plaintext })),
}));
vi.mock("../../src/push/vapid", async (orig) => ({
  ...(await orig<typeof import("../../src/push/vapid")>()),
  vapidAuthHeader: vi.fn(async () => "test"),
}));

const HOUR = 3_600_000;
const SECRET = "ZEBRA-PLAN";
let w: ApprovalTeam;
let fetchSpy: ReturnType<typeof vi.fn>;

const device = (who: Person, id = `d-${who.name}`) => w.run(
  `INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count) VALUES (?1, ?2, ?1, ?3, 0, 1, 0)`,
  id, who.personal, JSON.stringify({ endpoint: `https://push.example/${id}`, keys: { p256dh: "AA", auth: "AA" } }));
/** What went out, and to whom. */
const sent = () => fetchSpy.mock.calls.map(([url, init]) => {
  const body = JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body));
  return { to: body.to ? body.to[0] : decodeURI(String(url).split("/").pop()!), text: (body.body ?? body.text) as string, raw: JSON.stringify(body) };
});
const to = () => sent().map(s => s.to).sort();
const ask = async (who: Person, content = SECRET) => (await w.rest(who, "POST", "/capture", { content, workspace: "company", team: w.team })).body.pending.id as string;
const decide = async (who: Person, id: string, action: "approve" | "reject") => {
  const { requests } = (await w.signedIn(who, "GET", "/approvals")).body;
  return w.signedIn(who, "POST", `/approvals/${id}/${action}`, action === "approve" ? { version: requests.find((r: any) => r.id === id)?.version ?? "x" } : { reason: "REASON-WORDS" });
};
const later = (ms: number) => { const now = Date.now() + ms; vi.spyOn(Date, "now").mockReturnValue(now); };
const drain = () => drainOutbox(w.env, { fetchesLeft: 50 });

beforeEach(async () => {
  w = await makeApprovalTeam();
  (w.env as any).NOTIFY_KEY = "k".repeat(43);
  await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ DASHBOARD_URL: "https://brain.example" }));
  fetchSpy = vi.fn(async () => new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetchSpy);
  for (const who of [w.sam, w.gina, w.eli, w.admin]) await device(who);
});
afterEach(async () => { await w.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("a new request", () => {
  it("tells the approvers at once, with who, which team, how many and a link, and not its author", async () => {
    await ask(w.sam);
    expect(to()).toEqual(["d-Eli Ross", "d-Gina Park"]);
    expect(sent()[0].text).toBe("A memory from Sam Cole is waiting for approval in Company.");
    expect(JSON.parse(sent()[0].raw).path).toBe("/#review");
    later(HOUR);
    fetchSpy.mockClear();
    await ask(w.sam, "Another");
    await ask(w.sam, "And one more");
    expect(to()).toEqual(["d-Eli Ross", "d-Gina Park"]);
    later(HOUR);
    fetchSpy.mockClear();
    await drain();
    expect(sent()[0].text).toBe("3 memories are waiting for approval in Company. The newest is from Sam Cole.");
  });

  it("for a share and an edit too, and once for the team's webhook", async () => {
    const sealed = await sealWebhook(w.env, "h", { url: "https://hooks.example.com/x", signingKey: "k" });
    await w.run(`INSERT INTO team_webhooks (id, team_id, format, url_sealed, url_hint, signing_key_sealed, created_by, created_at) VALUES ('h', ?, 'generic', ?, ?, ?, 'x', 1)`,
      w.team, sealed.url_sealed, sealed.url_hint, sealed.signing_key_sealed);
    const [own, ours] = [await w.seed(w.sam), await w.seed(w.sam, w.team)];
    await w.rest(w.sam, "POST", "/share", { id: own });
    expect(to()).toEqual(["d-Eli Ross", "d-Gina Park", "x"]);
    later(HOUR);
    fetchSpy.mockClear();
    await w.rest(w.sam, "POST", "/update", { id: ours, content: SECRET });
    expect(to()).toEqual(["d-Eli Ross", "d-Gina Park", "x"]);
  });

  it("goes to the owners when the team has no approver, then to the admins, and never to the one who asked", async () => {
    await w.setRole(w.gina, "member");
    await w.setRole(w.admin, "member");
    await w.setRole(w.eli, "owner");
    const first = await ask(w.sam);
    expect(to()).toEqual(["d-Eli Ross"]);
    await w.rest(w.sam, "POST", `/approvals/${first}/withdraw`);
    await w.setRole(w.eli, "member");
    later(HOUR);
    fetchSpy.mockClear();
    const second = await ask(w.sam);
    expect(to()).toEqual(["d-Owner"]);
    // Sam becomes the only approver while only his own request waits: that is nothing he can do.
    await w.setRole(w.sam, "approver");
    const told = async () => (await notifySources.audience(w.env, [w.team])).get(w.team)!.approval_waiting;
    expect(await told()).toEqual([w.admin.id]);
    await ask(w.eli);
    expect(await told()).toEqual([w.sam.id]);
    await w.rest(w.sam, "POST", `/approvals/${second}/withdraw`);
    expect(await told()).toEqual([w.sam.id]);
  });

  it("is told of again once, after 24 hours, also to the owners", async () => {
    const olga = await w.person("Olga", "owner");
    await device(olga);
    await ask(w.sam);
    expect(to()).toEqual(["d-Eli Ross", "d-Gina Park"]);
    fetchSpy.mockClear();
    later(24 * HOUR);
    await drain();
    expect(to()).toEqual(["d-Eli Ross", "d-Gina Park", "d-Olga", "d-Owner"]);
    expect(sent()[0].text).toBe("1 memory is still waiting for approval in Company.");
    fetchSpy.mockClear();
    later(72 * HOUR);
    await drain();
    expect(to()).toEqual([]);
  });

  it("a refused one tells nobody", async () => {
    const id = await w.seed(w.sam, undefined, { tags: '["quarantine:instruction","status:draft"]' });
    expect((await w.rest(w.sam, "POST", "/share", { id })).status).toBe(400);
    const twice = await w.seed(w.sam);
    await w.rest(w.sam, "POST", "/share", { id: twice });
    await w.run(`DELETE FROM notification_outbox`);
    fetchSpy.mockClear();
    expect((await w.rest(w.sam, "POST", "/share", { id: twice })).status).toBe(409);
    expect(await w.rows(`SELECT * FROM notification_outbox`)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("a decision", () => {
  it.each([["approve", "Your memory was approved for Company."], ["reject", "Your memory was not approved for Company. Open the dashboard to see why."]] as const)("to %s tells the author only, once", async (action, text) => {
    const id = await ask(w.sam);
    fetchSpy.mockClear();
    expect((await decide(w.gina, id, action)).status).toBe(200);
    expect(sent().map(s => [s.to, s.text])).toEqual([["d-Sam Cole", text]]);
    await decide(w.eli, id, action);
    later(HOUR);
    await drain();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("an approved edit tells its author too", async () => {
    const ours = await w.seed(w.sam, w.team);
    const { id } = (await w.rest(w.sam, "POST", "/update", { id: ours, content: "New" })).body.pending;
    fetchSpy.mockClear();
    await decide(w.gina, id, "approve");
    expect(to()).toEqual(["d-Sam Cole"]);
  });

  it("that is refused, or a withdrawal, or an ending nobody decided, tells nobody", async () => {
    const [a, b] = [await ask(w.sam, "One"), await ask(w.sam, "Two")];
    await w.run(`DELETE FROM notification_outbox`);
    fetchSpy.mockClear();
    const memory = (await w.row(`SELECT entry_id AS e FROM share_requests WHERE id = ?`, a)).e;
    await w.run(`UPDATE entries SET content = 'changed' WHERE id = ?`, memory);
    expect((await decide(w.gina, a, "approve")).status).toBe(409);
    await w.rest(w.sam, "POST", `/approvals/${b}/withdraw`);
    expect(await w.rows(`SELECT * FROM notification_outbox`)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("drops an alert that was still to go out, whether someone decided or the request ended by itself", async () => {
    for (const end of [(id: string) => w.rest(w.sam, "POST", `/approvals/${id}/withdraw`), (id: string) => w.run(`DELETE FROM entries WHERE id = (SELECT entry_id FROM share_requests WHERE id = ?)`, id)]) {
      fetchSpy.mockImplementation(async () => new Response(null, { status: 503 }));
      const id = await ask(w.sam, `Note ${Math.random()}`);
      await end(id);
      fetchSpy.mockClear();
      later(HOUR);
      await drain();
      expect(fetchSpy).not.toHaveBeenCalled();
      later(HOUR);
    }
  });
});

describe("what leaves the brain", () => {
  it("no memory text and no reason, in any channel or in the queue", async () => {
    await w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ EMAIL_PROVIDER: "resend", EMAIL_FROM: "b@example.com", DASHBOARD_URL: "https://brain.example" }));
    (w.env as any).RESEND_API_KEY = "x";
    fetchSpy.mockImplementation(async () => Response.json({ id: "m" }));
    for (const who of [w.sam, w.gina]) await w.run(`UPDATE users SET email = ? WHERE id = ?`, `${who.id}@example.com`, who.id);
    const id = await ask(w.sam, `${SECRET} for Elm`);
    await decide(w.gina, id, "reject");
    const emails = sent().filter(s => s.to.includes("@"));
    expect(emails.map(e => e.to)).toEqual([`${w.gina.id}@example.com`, `${w.sam.id}@example.com`]);
    expect(emails[0].raw).toContain("https://brain.example/#review");
    const everything = JSON.stringify(sent()) + JSON.stringify(await w.rows(`SELECT * FROM notification_outbox`));
    expect(everything).not.toMatch(/ZEBRA|Elm|REASON-WORDS/);
  });
});
