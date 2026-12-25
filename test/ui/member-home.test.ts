/** What only an admin gets is not asked for a member: GET /health says who it is, and an older Worker does not. */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Sent } from "./_dashboard-harness";

const ADMIN_ONLY = ["/team/members", "/stats", "/stats/graph"];

async function home(role: "admin" | "member", says = true) {
  const w = { role };
  const d = await bootDashboard({
    stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r: Sent) => {
      if (r.path === "/health") return { body: { ok: true, team: true, ...(says ? { admin: w.role === "admin" } : {}) } };
      if (r.path === "/team/roster") return { body: { ok: true, admin: w.role === "admin", you: "me", members: [], teams: [] } };
      if (ADMIN_ONLY.includes(r.path)) return w.role === "admin" ? { body: { ok: true, members: [], edgeTypes: {} } } : { status: 403, body: { ok: false, error: "Forbidden" } };
      if (r.path === "/brief") return { body: { ok: true, total: 3, activity: [] } };
      return { body: { ok: true } };
    },
  });
  for (let i = 0; i < 6; i++) await settle();
  return { d, w, asked: () => ADMIN_ONLY.filter((p) => d.paths().includes(p)) };
}

describe("the requests of Home", () => {
  it("a member's asks for nothing that would be refused, and still has the Lockers screen", async () => {
    const { d, asked } = await home("member");
    expect(asked()).toEqual([]);
    expect(d.el("tab-team").style.display).toBe("");
  });

  it("an admin's asks as before, without the roster", async () => {
    const { d, asked } = await home("admin");
    expect(asked()).toEqual(ADMIN_ONLY);
    expect(d.paths()).not.toContain("/team/roster");
  });

  it("asks when the Worker does not say who it is", async () => {
    expect((await home("member", false)).asked()).toContain("/team/members");
  });

  it("somebody made an admin while the page is open gets the admin's list on the next visit", async () => {
    const { d, w, asked } = await home("member");
    w.role = "admin";
    await d.ctx.loadTeam();
    expect(asked()).toEqual(["/team/members"]);
    expect(d.run("teamIsAdmin")).toBe(true);
  });

  it("a member is told in Upkeep that patterns wait, without asking for an admin's chores", async () => {
    for (const [admin, asks] of [[false, []], [true, ["/stats"]]] as const) {
      const d = await bootDashboard({ stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: (r: Sent) => ({ body: r.path === "/health" ? { ok: true, team: true, admin } : r.path === "/patterns" ? { ok: true, total: 3, patterns: [] } : { ok: true } }) });
      for (let i = 0; i < 6; i++) await settle();
      // Left from when this person was an admin.
      d.el("vectorize-section").style.display = "";
      const before = d.paths().length;
      await d.ctx.loadMenuStats();
      expect(d.paths().slice(before).filter((p) => p !== "/patterns")).toEqual(asks);
      expect([d.el("patterns-section").style.display, d.el("vectorize-section").style.display, d.el("upkeep-group").hidden]).toEqual(["", "none", false]);
    }
  });
});

/** The desktop app's window stays when somebody signs out, so what was asked for one person can come back to the next. */
describe("an answer about the person who was here before", () => {
  it.each([["/health", "checkVectorize"], ["/team/members", "loadTeam"], ["/team/roster", "loadTeam"]])("%s does not say who the next one is", async (held, load) => {
    for (const [from, to] of [["ada", "bo"], ["bo", "ada"]]) {
      let [holding, asked, release] = [false, 0, () => {}];
      const d = await bootDashboard({
        desktop: true, stored: { sb_url: ORIGIN, sb_token: from },
        answer: async (r: Sent) => {
          const name = (r.headers.get("Authorization") ?? "").slice(7);
          const admin = name === "ada";
          if (holding && name === from && r.path === held) { asked++; await new Promise<void>((done) => { release = done; }); }
          if (r.path === "/health") return { body: { ok: true, team: true, admin } };
          if (r.path === "/team/members") return admin ? { body: { ok: true, you: name, members: [{ userId: name, name }] } } : { status: 403, body: { ok: false } };
          if (r.path === "/team/roster") return { body: { ok: true, admin, you: name, members: [{ userId: name, name }], teams: [] } };
          return { body: { ok: true } };
        },
      });
      for (let i = 0; i < 6; i++) await settle();
      holding = true;
      void d.ctx[load]();
      await settle();
      // Only an admin is asked about with one of the two lists, and only a member with the other.
      expect([held, from, asked]).toEqual([held, from, held === "/health" || (held === "/team/members") === (from === "ada") ? 1 : 0]);
      d.run(`startOver(); AUTH_TOKEN = '${to}'; showApp()`);
      const seen = [];
      for (let i = 0; i < 6; i++) await settle();
      seen.push(d.run("[teamIsAdmin, teamYouId]"));
      release();
      for (let i = 0; i < 6; i++) await settle();
      seen.push(d.run("[teamIsAdmin, teamYouId]"));
      expect([from, ...seen]).toEqual([from, [to === "ada", to], [to === "ada", to]]);
    }
  });
});
