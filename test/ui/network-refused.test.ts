/**
 * The owner allows only some networks (src/networks/check.ts), and somebody is on another one: the dashboard says so
 * and signs nobody out. On every way in, and while it is open.
 */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply } from "./_dashboard-harness";

const SENTENCE = "This Brain Locker can only be used from the networks its owner allows. Tell the owner the address you have now: 198.51.100.9";
const REFUSED: Reply = { status: 403, body: { ok: false, error: SENTENCE, code: "network_not_allowed" } };
const banner = (d: any) => d.el("daily-limit-banner");
const said = (d: any) => (banner(d).hidden ? "" : banner(d).innerHTML);

async function open(stored: Record<string, string> | undefined, allowed = false) {
  const net = { allowed };
  const d = await bootDashboard({ stored, answer: (r) => {
    if (r.path === "/sign-in/options") return { body: { oidc: true } };
    if (!r.path || r.path.startsWith("/help/")) return { body: { ok: true } };
    return net.allowed ? { body: r.path === "/team/me" ? { ok: true, profile: { userId: "usr-1", name: "Olga" } } : { ok: true } } : REFUSED;
  } });
  await settle();
  return { ...d, net };
}
const TOKEN = { sb_url: ORIGIN, sb_token: "tok" };

describe("on a network the owner does not allow", () => {
  it("with a token: the sentence stands above the page, and the token stays", async () => {
    const d = await open(TOKEN);
    expect(said(d)).toContain(SENTENCE);
    expect([d.local.get("sb_token"), d.run("AUTH_TOKEN"), d.el("auth-overlay").style.display]).toEqual(["tok", "tok", "none"]);
  });
  it("with a session: the sign-in screen says why, and the session is not ended", async () => {
    const d = await open(undefined);
    expect([d.el("auth-error").textContent, d.sent.filter((r) => r.method !== "GET")]).toEqual([SENTENCE, []]);
  });
  it("connecting with a token: the sentence, not an error number", async () => {
    const d = await open(undefined);
    d.el("auth-url").value = ORIGIN;
    d.el("auth-token").value = "tok";
    await d.ctx.connect();
    expect(d.el("auth-error").textContent).toBe(SENTENCE);
  });
  it("in the middle: said until the Worker answers again, whatever another host says", async () => {
    const d = await open(TOKEN, true);
    expect(said(d)).toBe("");
    d.net.allowed = false;
    await d.ctx.fetch(`${ORIGIN}/list`);
    await settle();
    expect([said(d).includes(SENTENCE), d.run("AUTH_TOKEN")]).toEqual([true, "tok"]);
    for (const open of ["https://elsewhere.example/x", `${ORIGIN}/sign-in/options`, `${ORIGIN}/help/files/update.yml`]) await d.ctx.fetch(open);
    expect(said(d)).toContain(SENTENCE);
    d.net.allowed = true;
    await d.ctx.fetch(`${ORIGIN}/list`);
    expect(said(d)).toBe("");
  });
  it("in the middle of a session: the same, and the session stays", async () => {
    const d = await open(undefined, true);
    const signedIn = d.run("AUTH_TOKEN");
    d.net.allowed = false;
    await d.ctx.fetch(`${ORIGIN}/list`, { headers: { Authorization: `Bearer ${signedIn}` } });
    await settle();
    expect([!!signedIn, said(d).includes(SENTENCE), d.run("AUTH_TOKEN") === signedIn]).toEqual([true, true, true]);
  });
  it("Settings does not take the owner for a member, and another 403 says nothing", async () => {
    const d = await open(TOKEN);
    await d.ctx.openSettings("sign-in");
    expect(d.run("settingsStatusState")).toBe("failed");
    const other = await bootDashboard({ stored: TOKEN, answer: () => ({ status: 403, body: { ok: false, error: "<b>no</b>" } }) });
    expect(banner(other).innerHTML).toBe("");
  });
});
