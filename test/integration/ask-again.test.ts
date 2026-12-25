/**
 * The two questions that name what they are about, with the dashboard's own scripts and the real Worker: a yes counts for
 * what was asked, and what changed until then is asked again.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { bootDashboard, ORIGIN, settle, type Dashboard } from "../ui/_dashboard-harness";

const CARD = "Pay with 4242 4242 4242 4242";
const SIDE = "ws-side";
let w: ApprovalTeam;
let d: Dashboard;

const byOwner = async (method: string, path: string, body?: unknown) => {
  const res = await w.signedIn(w.admin, method, path, body);
  expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBeLessThan(300);
  return res.body;
};
/** Until the page has its answer: the Worker takes longer than a stand-in. */
const until = async (there: () => unknown) => { for (let i = 0; i < 200 && !there(); i++) await settle(); expect(there()).toBeTruthy(); };
const asked = () => (d.el("confirm-dialog").classList.contains("open") ? d.el("confirm-body").textContent as string : "");
const sent = (path: string) => d.sent.filter((r) => r.path === path && r.method !== "GET").map((r) => r.body);

beforeEach(async () => {
  w = await makeApprovalTeam();
  await w.setMode("open");
  await w.run(`INSERT INTO workspaces (id, kind, name, share_mode, created_at) VALUES (?, 'company', 'Side', 'open', ?)`, SIDE, Date.now() + 1000);
  await w.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'owner', 1)`, w.admin.id, SIDE);
  d = await bootDashboard({
    stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => w.signedIn(w.admin, r.method, r.url.slice(ORIGIN.length), r.body),
  });
  d.run("AUTH_TOKEN = SESSION_AUTH"); // As the answers are: with a token the switch is not offered.
  await d.ctx.loadTeams();
});
afterEach(() => w.close());

it.each(["the switch", "becoming a family"])("%s: somebody who came to wait since the question is asked about too", async (way) => {
  const [lea, bob]: Person[] = [await w.person("Lea"), await w.person("Bob")];
  const waiting = () => w.rows(`SELECT id, leaver FROM locker_moves WHERE state = 'kept'`);
  await byOwner("POST", "/leavers/settings", { on: true });
  await byOwner("POST", "/team/members/remove", { id: lea.id });
  const path = way === "the switch" ? "/leavers/settings" : "/config";
  if (way === "the switch") {
    d.ctx.openSettings("security");
    await until(() => d.el("leavers-toggle").checked);
    await d.ctx.saveLeavers(false);
  }
  else {
    // Single sign-on is for companies: nobody can choose a family while it is set up.
    Object.assign(w.env, { OIDC_ISSUER: undefined, OIDC_CLIENT_ID: undefined, OIDC_CLIENT_SECRET: undefined });
    d.el("settings-locker-words").value = "family";
    await d.ctx.saveLockerWords(d.el("settings-locker-words"));
  }
  expect(asked()).toContain("The My Locker of 1 removed person is deleted for good.");

  await byOwner("POST", "/team/members/remove", { id: bob.id });
  await d.confirm();
  await until(() => asked().includes("The My Lockers of 2 removed people are deleted for good."));
  const kept = await waiting();
  expect(kept.map((k: any) => k.leaver).sort()).toEqual([lea.id, bob.id].sort());

  await d.confirm();
  await until(() => !asked());
  expect(await waiting()).toEqual([]);
  expect(sent(path).map((b) => (b.erase ? JSON.parse(b.erase).sort() : undefined))).toEqual([undefined, [kept.find((k: any) => k.leaver === lea.id).id], kept.map((k: any) => k.id).sort()]);
});

it("sensitive data: a note that went to another locker since the question is asked about for that one", async () => {
  const { id } = await byOwner("POST", "/capture", { content: "The venue", workspace: "company", team: w.team });
  await byOwner("PATCH", "/config", { SENSITIVE_CHECK: "warn" });
  const note = () => w.row(`SELECT content, workspace_id AS at FROM entries WHERE id = ?`, id);
  d.run(`pendingAppendId = ${JSON.stringify(id)}`);
  d.el("append-textarea").value = CARD;
  const adding = d.ctx.saveAppend();
  await until(asked);
  expect(asked()).toContain(`Everyone who can open ${d.ctx.lockerName(w.team)} `);

  await byOwner("POST", "/share", { id, workspace: "company", team: SIDE });
  await d.confirm();
  await until(() => asked().includes("Everyone who can open Side "));
  expect(await note()).toEqual({ content: "The venue", at: SIDE });

  await d.confirm();
  await adding;
  expect(await note()).toEqual({ content: expect.stringContaining(CARD), at: SIDE });
  expect(sent("/append").map((b) => b.confirm_sensitive)).toEqual([undefined, w.team, SIDE]);
});
