/**
 * Three pages behind lines of Settings: Security > AI app rules and Allowed networks, and Sign-in > Directory groups.
 * The answers have the shapes of src/app-rules/routes.ts, src/networks/routes.ts and src/routes/scim.ts.
 */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const TEAMS = [{ id: "ws-all", name: "Quillberry Toys", root: true, role: "owner", mode: "open" }, { id: "ws-shop", name: "Shop", role: "owner", mode: "open" }, { id: "ws-other", name: "Not mine", role: "member", mode: "open" }];
const APPS = [
  { app: "claude.ai", name: "Claude (Anthropic)", kind: "site", rule: "allowed", people: 3, last_used_at: Date.UTC(2026, 11, 20, 12) },
  { app: "@computer", name: "Apps on a computer", kind: "computer", rule: "read-only", people: 1, last_used_at: Date.UTC(2026, 11, 19, 12) },
  { app: "x');alert(1)//.example", name: "x');alert(1)//.example", kind: "site", rule: "blocked", people: 0, last_used_at: null },
];
const group = (over = {}) => ({ id: "grp-1", name: "Sales <b>", role: "member", people: 7, placed: 0, syncedAt: 1, locker: null, admins: [], ...over });
type Handle = (r: Sent) => Reply | undefined | Promise<Reply | undefined>;

async function boot(first: string, o: { who?: "owner" | "admin" | "member"; hash?: string; locale?: "it"; token?: object | null; networks?: object; groups?: object[]; waiting?: object[]; handle?: Handle } = {}) {
  const who = o.who ?? "owner";
  const net = { on: false, networks: [] as any[], max: 50, address: "203.0.113.7", suggested: "203.0.113.7", off_by_cloudflare: false, ...o.networks };
  const d = await bootDashboard({
    hash: o.hash, locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", settingsOwner: who === "owner" } } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: true } };
      if (r.path === "/health") return { body: { ok: true, team: true } };
      if (r.path === "/config") return { body: { ok: true, config: {}, defaults: {} } };
      if (r.path === "/app-rules") return { body: { ok: true, can_change: true, apps: r.method === "PUT" ? APPS.map((a) => (a.app === r.body.app ? { ...a, rule: r.body.rule } : a)) : APPS } };
      if (r.path === "/networks") { if (r.method === "PUT") Object.assign(net, r.body); return { body: { ok: true, can_change: true, ...net } }; }
      if (r.path === "/settings/scim") return { body: r.method === "DELETE" ? { ok: true, stayed: 4 } : { ok: true, mayChange: who === "owner", token: o.token === undefined ? { createdAt: 1, lastUsedAt: 2 } : o.token } };
      if (r.path === "/settings/scim/groups") return { body: { ok: true, mayChange: who === "owner", groups: o.groups ?? [group()], waiting: o.waiting ?? [] } };
      return { body: { ok: true } };
    },
  });
  for (const id of ["network-form", "sign-in-page"]) d.el(id).hidden = true;
  if (!o.hash) await d.ctx.openSettings(first);
  for (let i = 0; i < 4; i++) await settle();
  const writes = (path: string) => d.sent.filter((r) => r.method !== "GET" && r.path.startsWith(path)).map((r) => [r.method, r.url.slice(ORIGIN.length), r.body]);
  return { ...d, net, writes };
}
const line = (d: any, section: string, id: string) => new RegExp(`id="org-line-${id}"[^]*?summary( org-warn)?">([^<]*)<`).exec(d.el(`${section}-lines`).innerHTML)?.slice(1).map((x) => x ?? "");
const question = (d: any) => [d.el("confirm-title").textContent, d.el("confirm-body").textContent];

describe("AI app rules", () => {
  it("one row for each app, with who uses it and its rule, and no text of the app in what a click runs", async () => {
    const d = await boot("security");
    const html = d.el("app-rules-list").innerHTML;
    for (const text of ["Claude (Anthropic)", "claude.ai · 3 people · last used Dec 20, 2026", "Apps on a computer, and apps connected with a token", "1 person", "Nobody uses it now"]) expect(html).toContain(text);
    expect([...html.matchAll(/data-onchange="([^"]*)"/g)].map((m: string[]) => m[1])).toEqual([0, 1, 2].map((i) => `saveAppRule(${i}, this.value)`));
    expect([...html.matchAll(/value="([a-z-]+)" selected/g)].map((m: string[]) => m[1])).toEqual(["allowed", "read-only", "blocked"]);
    expect(line(d, "security", "apps")).toEqual(["", "2 limited"]);
  });
  it("saves one rule, and shows what the Worker answers", async () => {
    const d = await boot("security");
    await d.ctx.saveAppRule(0, "blocked");
    expect(d.writes("/app-rules")).toEqual([["PUT", "/app-rules", { app: "claude.ai", rule: "blocked" }]]);
    expect([line(d, "security", "apps"), d.toasts.at(-1)?.message]).toEqual([["", "3 limited"], "Saved"]);
  });
  it("goes back to the saved rule and says why when it was not saved", async () => {
    const d = await boot("security", { handle: (r) => (r.path === "/app-rules" && r.method === "PUT" ? { status: 400, body: { ok: false, error: "No." } } : undefined) });
    await d.ctx.saveAppRule(0, "blocked");
    expect([d.el("app-rules-error").textContent, line(d, "security", "apps")]).toEqual(["No.", ["", "2 limited"]]);
  });
  it("an admin reads it and changes nothing; a failed read says so", async () => {
    const d = await boot("security", { who: "admin" });
    await d.ctx.saveAppRule(0, "blocked");
    expect([d.writes("/app-rules"), (d.el("app-rules-list").innerHTML.match(/<select[^>]* disabled/g) ?? []).length]).toEqual([[], 3]);
    const failed = await boot("security", { handle: (r) => (r.path === "/app-rules" ? { status: 500, body: {} } : undefined) });
    expect([line(failed, "security", "apps"), failed.el("app-rules-note").hidden]).toEqual([[" org-warn", "Could not be read"], false]);
  });
});

describe("allowed networks", () => {
  const refuse: Handle = (r) => (r.path === "/networks" && r.method === "PUT" && !r.body.networks.some((n: any) => n.range.startsWith("203.0.113")) ? { status: 409, body: { ok: false, code: "own_address_missing", error: "x", address: "203.0.113.7" } } : undefined);
  it("adds a network with the switch as it is, and keeps the others", async () => {
    const d = await boot("security", { networks: { networks: [{ range: "198.51.100.0/24", note: "Office" }] } });
    d.ctx.openNetworkForm(true);
    expect([d.el("network-range").value, d.el("network-note").focused]).toEqual(["203.0.113.7", 1]);
    d.el("network-note").value = "Home";
    await d.ctx.addNetwork();
    expect(d.writes("/networks")).toEqual([["PUT", "/networks", { on: false, networks: [{ range: "198.51.100.0/24", note: "Office" }, { range: "203.0.113.7", note: "Home" }] }]]);
    expect([d.el("network-form").hidden, d.el("network-range").value, d.el("network-own").hidden, d.el("network-new").hidden]).toEqual([true, "", true, false]);
    await d.ctx.removeNetwork(0);
    expect(d.net.networks).toEqual([{ range: "203.0.113.7", note: "Home" }]);
  });
  it("offers the owner's own network when they would lock themselves out, and sends the same change with it", async () => {
    const d = await boot("security", { handle: refuse, networks: { networks: [{ range: "198.51.100.0/24", note: "" }] } });
    await d.ctx.switchNetworks(true);
    expect([d.el("networks-on").checked, d.el("networks-error").textContent, d.el("networks-fix").hidden, d.el("networks-fix").textContent, d.el("network-own").hidden]).toEqual([false, "Your own address, 203.0.113.7, would be locked out.", false, "Add 203.0.113.7", true]);
    await d.ctx.addOwnNetwork();
    expect([d.net.on, d.net.networks.map((n: any) => n.range), d.el("networks-fix").hidden, line(d, "security", "networks")]).toEqual([true, ["198.51.100.0/24", "203.0.113.7"], true, ["", "On"]]);
  });
  it("adds the network of an IPv6 address, not the address, and has no button when nothing is known", async () => {
    const six = (address: string | null, suggested: string | null) => boot("security", { networks: { address, suggested }, handle: (r) => (r.path === "/networks" && r.method === "PUT" ? { status: 409, body: { ok: false, code: "own_address_missing", error: "x", address } } : undefined) });
    const d = await six("2001:db8::7", "2001:db8::/64");
    await d.ctx.switchNetworks(true);
    expect(d.el("networks-fix").textContent).toBe("Add 2001:db8::/64");
    const unknown = await six(null, null);
    await unknown.ctx.switchNetworks(true);
    expect([unknown.el("networks-fix").hidden, unknown.el("networks-error").textContent]).toEqual([true, "Your own address cannot be seen, so you could lock yourself out."]);
  });
  it("says when Cloudflare has it off, and how to get back in otherwise", async () => {
    const d = await boot("security", { networks: { on: true, off_by_cloudflare: true } });
    expect([line(d, "security", "networks"), d.el("networks-stopped").textContent]).toEqual([[" org-warn", "Stopped in Cloudflare"], expect.stringContaining("Not in force")]);
    expect((await boot("security")).el("networks-stopped").textContent).toContain("ALLOWED_NETWORKS with the value off");
  });
  it("an admin sees the list without buttons, and leaving the page forgets what was typed", async () => {
    const d = await boot("security", { who: "admin", networks: { networks: [{ range: "<i>", note: "<b>" }] } });
    expect([d.el("networks-list").innerHTML.includes("<button"), d.el("networks-list").innerHTML.includes("<i>"), d.el("network-new").hidden, d.el("networks-on").disabled]).toEqual([false, false, true, true]);
    const owner = await boot("security");
    owner.ctx.openNetworkForm(false);
    owner.el("network-range").value = "typed";
    owner.ctx.closeOrgPage("security");
    expect([owner.el("network-range").value, owner.el("network-form").hidden]).toEqual(["", true]);
  });
});

describe("directory groups", () => {
  const preview = { ok: true, preview: true, group: { id: "grp-1", name: "Sales <b>" }, locker: { id: "ws-shop", name: "Shop" }, adds: ["Ada", "Bo", "Cy", "Di", "Ed", "Flo", "Gus"].map((name) => ({ id: name, name })), admins: [{ id: "a", name: "Suki" }], already: 0, suspended: 0, atLimit: 1, seesAllNotes: true };
  const link: Handle = (r) => {
    if (r.method === "PUT" && r.path === "/settings/scim/groups/grp-1") return { body: r.url.endsWith("?preview=1") ? preview : { ok: true, group: group(), added: 6, stayed: 2 } };
    if (r.method === "DELETE" && r.path.endsWith("/link")) return { body: { ok: true, group: group(), stayed: 1 } };
  };
  it("has a line only while account sync is on, and offers only lockers this person manages", async () => {
    expect(line(await boot("sign-in", { token: null }), "sign-in", "groups")).toBeUndefined();
    const d = await boot("sign-in", { groups: [group({ placed: 2, locker: { id: "ws-shop", name: "Shop" }, admins: [{ id: "a", name: "Suki" }] })] });
    expect(line(d, "sign-in", "groups")).toEqual(["", "1 linked"]);
    const html = d.el("sync-groups-list").innerHTML;
    for (const text of ["Sales &lt;b&gt;", "7 people · 2 came in by it", "Admins to add by hand: Suki", 'value="ws-shop" selected']) expect(html).toContain(text);
    expect(html).not.toContain("Not mine");
  });
  it("asks first who comes in, what they see and whom to add by hand, and links only then", async () => {
    const d = await boot("sign-in", { handle: link });
    await d.ctx.pickGroupLocker(0, "ws-shop");
    expect(d.writes("/settings/scim")).toEqual([["PUT", "/settings/scim/groups/grp-1?preview=1", { locker: "ws-shop" }]]);
    expect(question(d)).toEqual(["Link Sales <b> to Shop?", "Ada, Bo, Cy, Di, Ed and 2 more come in. They will see all notes there.\n\nA group never brings in admins. Add them by hand: Suki.\n\n1 person cannot come in: they are in as many lockers as allowed."]);
    await d.confirm();
    expect(d.writes("/settings/scim").at(-1)).toEqual(["PUT", "/settings/scim/groups/grp-1", { locker: "ws-shop" }]);
    expect(d.toasts.at(-1)?.message).toBe("Linked. 6 people came in. 2 people stay in their lockers. Remove them by hand if needed.");
  });
  const waits = (over = {}) => ({ id: "usr-m", name: "Cora <b>", address: "cora@x.test", directoryName: "cora@x.test", groups: ["Sales <b>"], since: "before", seen: "[1]", setBy: { who: "self", name: "Cora", at: Date.UTC(2026, 11, 20, 12) }, ...over });
  it("names apart who waits for the owner, before linking", async () => {
    const d = await boot("sign-in", { handle: (r) => (r.url.endsWith("?preview=1") ? { body: { ...preview, adds: [], waiting: [waits()], admins: [], atLimit: 0 } } : undefined) });
    await d.ctx.pickGroupLocker(0, "ws-shop");
    expect(question(d)[1]).toBe("Nobody comes in now. Whoever joins the group later will see all notes there.\n\nCora <b> (cora@x.test) does not come in yet. The directory did not make this account, or that is not known. After linking, check and confirm them on this page.");
  });
  it("shows the owner whose account waits and why, and confirms only after a question, what was shown", async () => {
    const waiting = [waits(), waits({ id: "usr-n", name: "Ned", address: null, directoryName: "ned@x.test", since: "changed", setBy: null }), waits({ id: "usr-o", since: "unknown", setBy: { who: "admin", name: null, at: Date.UTC(2026, 11, 20, 12) } })];
    const d = await boot("sign-in", { waiting, handle: (r) => (r.path.endsWith("/confirm") ? { body: { ok: true, added: 1 } } : undefined) });
    expect([line(d, "sign-in", "groups"), d.el("sync-waiting").hidden]).toEqual([[" org-warn", "None linked · 3 wait for you"], false]);
    const html = d.el("sync-waiting-list").innerHTML;
    for (const text of ["Cora &lt;b&gt;", "cora@x.test", "Was here before the directory", "They set this address themselves, Dec 20, 2026", "Groups: Sales &lt;b&gt;", "No address", "In the directory: ned@x.test", "has changed since", "It is not known who set this address", "Somebody who is no longer here set this address"]) expect(html).toContain(text);
    expect([html.includes("<b>Cora <b>"), html.includes("In the directory: cora")]).toEqual([false, false]);
    expect([...html.matchAll(/data-onclick="([^"]*)"/g)].map((m: string[]) => m[1])).toEqual([0, 1, 2].map((i) => `askConfirmPerson(${i})`));
    d.ctx.askConfirmPerson(0);
    expect(d.writes("/settings/scim")).toEqual([]);
    expect(question(d)).toEqual(["Does this account belong to Cora <b>?", expect.stringContaining("cora@x.test")]);
    expect(question(d)[1]).toContain("They set this address themselves");
    await d.confirm();
    expect([d.writes("/settings/scim"), d.toasts.at(-1)?.message]).toEqual([[["POST", "/settings/scim/groups/confirm", { id: "usr-m", seen: "[1]" }]], "Confirmed. They came into 1 locker."]);
  });
  it("ends a link after a question, and says who stays", async () => {
    const d = await boot("sign-in", { handle: link, groups: [group({ locker: { id: "ws-shop", name: "Shop" } })] });
    await d.ctx.pickGroupLocker(0, "");
    expect([question(d)[0], d.writes("/settings/scim")]).toEqual(["End the link between Sales <b> and Shop?", []]);
    await d.confirm();
    expect([d.writes("/settings/scim"), d.toasts.at(-1)?.message]).toEqual([[["DELETE", "/settings/scim/groups/grp-1/link", undefined]], "Link ended. 1 person stays in the locker. Remove them by hand if needed."]);
  });
  it("says why a locker cannot be linked, and asks nothing then or after the page was left", async () => {
    const d = await boot("sign-in", { handle: (r) => (r.url.endsWith("?preview=1") ? { status: 409, body: { ok: false, code: "locker_closed", error: "Shop is closed" } } : undefined) });
    await d.ctx.pickGroupLocker(0, "ws-shop");
    expect([d.el("sync-groups-error").textContent, question(d)[0]]).toEqual(["Shop is closed", ""]);
    let go = (_: Reply) => {};
    const slow = await boot("sign-in", { handle: (r) => (r.url.endsWith("?preview=1") ? new Promise<Reply>((ok) => { go = ok; }) : undefined) });
    const asking = slow.ctx.pickGroupLocker(0, "ws-shop");
    slow.ctx.closeOrgPage("sign-in");
    go({ body: preview });
    await asking;
    expect(question(slow)[0]).toBe("");
  });
  it("an admin sees the links without controls, and a locker they are not in without its name", async () => {
    const d = await boot("sign-in", { who: "admin", groups: [group({ locker: { id: "ws-x", name: null } })] });
    const html = d.el("sync-groups-list").innerHTML;
    expect([html.includes("<select"), html.includes("another locker"), d.el("sign-in-owner-note").hidden]).toEqual([false, true, false]);
  });
  it("offers the lockers also when they are read after the groups", async () => {
    let unread = true;
    const d = await boot("sign-in", { handle: (r) => (unread && r.path === "/team/workspaces" ? { status: 500, body: {} } : undefined) });
    expect(d.el("sync-groups-list").innerHTML).not.toContain("ws-shop");
    unread = false;
    await d.ctx.loadTeams();
    expect(d.el("sync-groups-list").innerHTML).toContain('value="ws-shop"');
  });
  it("a link opens the page, and opening it drops an account sync token that was shown", async () => {
    const d = await boot("", { hash: "#settings/sign-in/groups" });
    expect([d.el("sign-in-list").hidden, d.el("org-page-groups").hidden, d.el("org-title-groups").focused]).toEqual([true, false, 1]);
    d.ctx.closeOrgPage("sign-in");
    d.run("accountSyncToken = 'sbs_x'; renderAccountSync()");
    d.ctx.openOrgPage("sign-in", "groups");
    expect(d.el("account-sync-token").textContent).toBe("");
  });
  it("turning account sync off says how many people stay", async () => {
    const d = await boot("sign-in");
    d.ctx.revokeAccountSyncToken();
    await d.confirm();
    expect(d.toasts.at(-1)?.message).toBe("4 people stay in their lockers. Remove them by hand if needed.");
  });
});

it("a member sees none of the three, and nothing is asked, also from a link", async () => {
  for (const o of [{}, { hash: "#settings/security/apps" }, { hash: "#settings/security/networks" }, { hash: "#settings/sign-in/groups" }]) {
    const d = await boot("sign-in", { who: "member", handle: (r) => (r.path === "/settings/scim" ? { status: 404, body: "Not found" } : undefined), ...o });
    expect(d.paths().filter((p) => ["/app-rules", "/networks", "/settings/scim/groups"].includes(p))).toEqual([]);
    expect([d.el("sign-in-lines").innerHTML.match(/org-line-[a-z-]+/g), d.el("settings-nav-security").hidden]).toEqual([["org-line-passkeys", "org-line-ai-apps"], true]);
  }
});

it("nothing of the three stays for the next person", async () => {
  const d = await boot("sign-in");
  await d.ctx.showSettingsSection("security");
  await settle();
  d.ctx.forgetOrganization();
  expect([d.run("[appRules, networks, networksRefused, syncGroups, accountSyncState].every((x) => x === null)"), ...["app-rules-list", "networks-list", "sync-groups-list"].map((id) => d.el(id).innerHTML)]).toEqual([true, "", "", ""]);
});

it("in Italian too", async () => {
  const d = await boot("security", { locale: "it" });
  expect([line(d, "security", "apps"), d.el("app-rules-list").innerHTML.includes("Sola lettura")]).toEqual([["", "2 limitate"], true]);
});
