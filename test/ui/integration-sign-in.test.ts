/**
 * An app one signs in to: the button leads to the app, and only the tab that began it can finish it.
 */
import { describe, expect, it } from "vitest";
import { makeEl, setupProjects } from "./_projects-harness";

const SCRIPTS = [
  "public/utils.js", "public/js/i18n.js", "public/js/state.js", "public/js/toast.js", "public/js/confirm-sheet.js",
  "public/js/api.js", "public/js/teams.js", "public/js/integrations.js",
];
const KEPT = { provider: "termynl", state: "s1", keep: { client: "dcr_1", verifier: "v1" }, target: { workspace: "personal" } };

async function open(search = "", kept: unknown = null, over: object = {}) {
  const store = new Map<string, string>(kept ? [["sb_connect", JSON.stringify(kept)]] : []);
  const went: string[] = [], replaced: string[] = [];
  const button = makeEl();
  const h = setupProjects({
    teamMode: false, lenient: true, scripts: SCRIPTS,
    extra: {
      refreshAll: async () => {}, loadRecent() {}, loadGraph() {}, backToMenu() {}, openSettings: async () => {},
      sessionStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) },
      history: { replaceState: (_: unknown, __: unknown, to: string) => replaced.push(to) },
    },
    routes: {
      "GET /integrations": { body: { ok: true, admin: true, owner: true, integrations: [{ provider: "termynl", name: "termynl", category: "knowledge", connected: false, signIn: true, itemCount: 0, ...over }] } },
      "POST /integrations/termynl/start": { body: { ok: true, url: "https://api.termynl.com/oauth/authorize?x=1", state: "s1", keep: KEPT.keep } },
      "POST /integrations/termynl/connect": { body: { ok: true } },
    },
  });
  Object.assign(h.ctx.location, { origin: "http://localhost", search, pathname: "/", assign: (to: string) => went.push(to) });
  const err = makeEl("err-termynl", true);
  h.els.set("err-termynl", err);
  h.run("document").querySelector = (q: string) => (q.includes("connectIntegration") ? button : null);
  await h.ctx.loadIntegrations();
  h.run(`currentCategory = "knowledge"; renderIntegrations()`);
  return { h, err, button, store, went, replaced, connects: () => h.calls.filter((c: any) => String(c.url ?? c.path).includes("/connect")) };
}

describe("connecting an app with its own sign-in", () => {
  it("shows a button and no field, and goes to the app", async () => {
    const w = await open();
    const html = w.h.els.get("integrations-list").innerHTML as string;
    expect(html).toContain("connectIntegration('termynl'");
    expect(html).not.toContain("tok-termynl");
    await w.h.ctx.connectIntegration("termynl", w.button);
    expect(w.went).toEqual(["https://api.termynl.com/oauth/authorize?x=1"]);
    expect(JSON.parse(w.store.get("sb_connect")!)).toEqual(KEPT);
  });

  it("asks for an address only when it is self-hosted, and its name leads to the one that is connected", async () => {
    const w = await open("", null, { selfHosted: true });
    const card = w.h.els.get("integrations-list").innerHTML as string;
    expect(card).toMatch(/value="cloud" checked><span>termynl Cloud</);
    expect(card).toMatch(/id="own-termynl"><span>Self-hosted</);
    const field = makeEl("addr-termynl", true), own = makeEl("own-termynl", true);
    w.h.els.set("addr-termynl", field); w.h.els.set("own-termynl", own);
    const asked = () => w.h.calls.filter((c: any) => String(c.url ?? c.path).includes("/start")).map((c: any) => c.body);
    own.checked = true; field.value = " ";
    await w.h.ctx.connectIntegration("termynl", w.button);
    expect(asked()).toEqual([]);
    expect(w.err.textContent).toContain("Enter the address");
    field.value = " termynl.example.org ";
    await w.h.ctx.connectIntegration("termynl", w.button);
    // Typed, and then back to the cloud.
    own.checked = false;
    await w.h.ctx.connectIntegration("termynl", w.button);
    expect(asked()).toEqual([{ address: "termynl.example.org" }, { address: "" }]);
    const there = await open("", null, { selfHosted: true, connected: true, connectAgain: true, site: "https://termynl.example.org" });
    const html = there.h.els.get("integrations-list").innerHTML as string;
    expect(html).toContain('href="https://termynl.example.org"');
    expect(html).not.toMatch(/addr-termynl|host-choice/);
  });

  it("finishes in the tab that began it, once, and takes the code out of the address", async () => {
    const w = await open("?connect=termynl&code=c1&state=s1&iss=https%3A%2F%2Fapi.termynl.com", KEPT);
    await w.h.ctx.handleConnectLink();
    expect(w.replaced).toEqual(["/"]);
    expect(w.store.size).toBe(0);
    const [sent] = w.connects() as any[];
    expect(sent.body.workspace).toBe("personal");
    expect(JSON.parse(sent.body.token)).toEqual({ client: "dcr_1", verifier: "v1", code: "c1", iss: "https://api.termynl.com" });
  });

  it.each([
    ["a link somebody sent", "?connect=termynl&code=c1&state=s1", null],
    ["another state", "?connect=termynl&code=c1&state=other", KEPT],
    ["another app", "?connect=termynl&code=c1&state=s1", { ...KEPT, provider: "notion" }],
    ["a refusal at the app", "?connect=termynl&error=access_denied&state=s1", KEPT],
  ])("sends nothing for %s", async (_, search, kept) => {
    const w = await open(search, kept);
    await w.h.ctx.handleConnectLink();
    expect(w.connects()).toEqual([]);
    expect(w.err.textContent).toContain("was not finished");
  });

  it("says the access has ended, with the button to connect again", async () => {
    const w = await open("", null, { connected: true, connectAgain: true, workspaceName: "Acme" });
    const html = w.h.els.get("integrations-list").innerHTML as string;
    expect(html).toContain("The access has ended");
    expect(html).toContain("connectIntegration('termynl'");
  });
});
