/**
 * This page, and a Worker from before 0.4.0 behind it: for a moment during an update, or after going back while the page stays open.
 * Such a Worker answers a path it does not know with 404 and "Not found", and leaves out what it does not know of the others
 * (test/upgrade asks a real one). Nothing that was typed goes, and nothing is said to have happened that did not.
 */
import { describe, expect, it } from "vitest";
import { lockersBody, type StubTeam } from "./_lockers-stub";
import { bootDashboard, ORIGIN, settle } from "./_dashboard-harness";

const OLD_PAGE = "Nothing was changed. This page may be out of date: copy what you typed, then reload it.";
const TEAMS: StubTeam[] = [{ id: "ws-all", name: "Quillberry", root: true, memberCount: 2, role: "owner" }, { id: "ws-shop", name: "Shop", memberCount: 2, role: "owner" }];
const NEW_PATHS = /^\/(networks|holds|retention|siem|backup-storage|app-rules|warnings|moves|leavers|family)(\/|$)/;

async function boot(words: "work" | "family" = "work", kept = false, old = false) {
  const w = { old };
  const d = await bootDashboard({
    stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (w.old && NEW_PATHS.test(r.path)) return { status: 404, body: "Not found" };
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "usr-me", name: "Olga", owner: true, settingsOwner: true } } };
      if (r.path === "/health") return { body: { ok: true, team: true } };
      if (r.path === "/config") return { body: { ok: true, config: {}, defaults: {} } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: true } };
      if (r.path === "/lockers") {
        const body = lockersBody(TEAMS);
        return { body: { ...body, words, lockers: body.lockers.map((l) => (l.kind === "personal" && kept && !w.old ? { ...l, keptIfRemoved: true } : l)) } };
      }
      if (r.path === "/team/members" && r.method === "GET") return { body: { ok: true, you: "usr-me", members: [{ userId: "usr-me", name: "Olga" }, { userId: "u1", name: "Bram", privateEntries: 7 }] } };
      if (r.path === "/retention") return { body: { ok: true, can_change: true, min_days: 30, max_days: 3650, wait_days: 7, per_night: 400, lockers: [{ id: "ws-shop", name: "Shop", days: null, starts_at: null }] } };
      if (r.path === "/holds") return { body: { ok: true, can_change: true, max: 20, holds: [] } };
      if (r.path === "/networks") return { body: { ok: true, can_change: true, on: false, networks: [], max: 50, address: "203.0.113.7", suggested: "203.0.113.7", off_by_cloudflare: false } };
      if (r.path === "/siem/streams") return { body: { ok: true, streams: [] } };
      if (r.path === "/backup-storage") return { body: { ok: true, on: false } };
      if (r.path === "/family/me") return { body: { ok: true, owner: true, kind: null, question: null } };
      return { body: { ok: true } };
    },
  });
  await settle();
  const open = async (section: string, page: string) => { await d.ctx.openSettings(section, page); for (let i = 0; i < 5; i++) await settle(); };
  const typed = (values: Record<string, string>) => { for (const [id, value] of Object.entries(values)) d.el(id).value = value; };
  const writes = () => d.sent.filter((r) => r.method !== "GET").map((r) => r.path);
  return { ...d, w, open, typed, writes };
}
type Page = Awaited<ReturnType<typeof boot>>;

describe("this page and an older Worker", () => {
  const forms: [string, string, string, (d: Page) => unknown, Record<string, string>, (d: Page) => unknown, string][] = [
    ["a legal hold", "security", "holds", (d) => d.ctx.openHoldForm(), { "hold-name": "Case 8", "hold-reason": "Asked for by the court", "hold-scope": "locker", "hold-target": "ws-shop" }, (d) => d.ctx.startHold(), "hold-error"],
    ["a network", "security", "networks", (d) => d.ctx.openNetworkForm(false), { "network-range": "198.51.100.0/24", "network-note": "The office" }, (d) => d.ctx.addNetwork(), "networks-error"],
    ["where logs go", "logs", "siem", () => {}, { "siem-kind": "generic", "siem-name": "Ours", "siem-field-url": "https://siem.example" }, (d) => d.ctx.addSiemStream(), "siem-error"],
    ["a storage", "backup", "storage", () => {}, { "storage-field-endpoint": "https://s3.example", "storage-field-region": "eu", "storage-field-bucket": "b", "storage-field-key_id": "K", "storage-field-secret_key": "typed", "storage-every": "day" }, (d) => { d.el("storage-mine").checked = true; return d.ctx.saveOwnStorage(); }, "storage-error"],
  ];
  it.each(forms)("%s: what was typed stays, and it says to reload", async (_name, section, page, start, values, save, error) => {
    const d = await boot();
    await d.open(section, page);
    await start(d);
    d.typed(values);
    d.w.old = true;
    await save(d);
    await settle();
    expect(d.writes()).toHaveLength(1);
    expect(d.el(error).textContent).toBe(OLD_PAGE);
    expect(Object.fromEntries(Object.keys(values).map((id) => [id, d.el(id).value]))).toEqual(values);
  });

  it("the name of a locker for the notes of somebody who left stays too", async () => {
    const d = await boot();
    await d.open("security", "leavers");
    d.run(`leavers = { available: true, on: true, can_change: true, kept: [{ id: "p1", name: "Tobin", removed_at: 1, notes: 5 }], moves: [] }`);
    await d.ctx.openLeaverShare(0, true);
    d.typed({ "leaver-name": "From Tobin" });
    d.w.old = true;
    await d.ctx.submitLeaverShare();
    expect([d.el("leaver-error").textContent, d.el("leaver-name").value, d.writes()])
      .toEqual(["This is not there any more, or you can no longer change it. Open the page again.", "From Tobin", []]);
  });

  it("opened there, it says what it could not read, and offers nothing to fill in", async () => {
    const d = await boot("work", false, true);
    await d.open("security", "holds");
    const line = (id: string, section: string) => new RegExp(`id="org-line-${id}"[^]*?summary( org-warn)?">([^<]*)<`).exec(d.el(`${section}-lines`).innerHTML)?.[2];
    expect(["apps", "networks", "holds", "retention", "warnings"].map((id) => line(id, "security"))).toEqual(Array(5).fill("Could not be read"));
    expect([d.el("holds-note").textContent, d.el("hold-new").hidden]).toEqual(["Could not read the holds. Try again in a moment.", true]);
    await d.open("logs", "siem");
    expect(line("siem", "logs")).toBe("Could not be read");
    expect(d.writes()).toEqual([]);
  });

  it("does not say that a hold has ended", async () => {
    const d = await boot();
    await d.open("security", "holds");
    d.run(`holds = { can_change: true, max: 20, holds: [{ id: "h1", name: "Case 7", reason: "x", scope: "all", target: null, started_at: 1, started_by: null, ended_at: null }] }`);
    d.w.old = true;
    d.ctx.endHold(0);
    await d.confirm();
    await settle();
    expect(d.toasts.at(-1)?.message).toBe(OLD_PAGE);
  });

  it("removes nobody whose My Locker it said would be kept", async () => {
    const d = await boot("work", true);
    d.run(`teamMembers = [{ userId: "u1", name: "Bram", privateEntries: 7 }]`);
    await d.ctx.removeTeamMember("u1");
    expect(d.el("confirm-body").textContent).toContain("waits in Settings");
    d.w.old = true;
    await d.confirm();
    await settle();
    expect([d.writes(), d.toasts.at(-1)?.message]).toEqual([[], "Nobody was removed. Their My Locker may not be kept any more: reload the page and look again."]);
  });

  it("makes no ordinary account of somebody who was to be a child", async () => {
    const d = await boot("family");
    expect(d.el("team-add-role").innerHTML).toContain(`<option value="child"`);
    d.typed({ "team-add-role": "child", "team-add-name": "Kit", "team-add-email": "kit@quillberry.example", "team-add-team": "ws-shop" });
    d.w.old = true;
    await d.ctx.submitNewMember();
    expect([d.writes(), d.el("team-add-error").textContent, d.el("team-add-name").value]).toEqual([[], OLD_PAGE, "Kit"]);
  });

  it("says that a skill waits where that Worker only says whose it is", async () => {
    const d = await boot();
    const said = (more: string) => d.run(`skillSaid({ locker: { kind: "team", id: "ws-shop", name: "Shop" }, ${more} })`);
    expect(said("waiting: {}, waiting_mine: true")).toContain("Waiting for approval");
    expect(said("waiting: null, waiting_mine: false")).toBe(d.ctx.t("skills.publishedToast"));
    expect(said("waiting: null, waiting_mine: false, outcome: 'waiting'")).toContain("Waiting for approval");
  });
});
