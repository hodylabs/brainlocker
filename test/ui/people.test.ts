/**
 * The People screen and the order of Settings: a short line for each person, a page for each, who
 * is offered what there, and the way back on a phone.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lockersBody, type StubTeam } from "./_lockers-stub";
import { bootDashboard, HTML, ORIGIN, settle, type Dashboard, type Reply, type Sent } from "./_dashboard-harness";

const DAY = Date.UTC(2026, 0, 3, 12);
const EVIL = `<img src=x onerror=alert(1)>`;
const member = (userId: string, name: string, over: object = {}) => ({ userId, name, email: `${userId}@example.test`, role: "member", suspended: false, privateEntries: 0, lastUsedAt: DAY, teamIds: ["ws-a"], passkeys: 0, ...over });
const PEOPLE = () => [
  member("own", "Olga", { role: "admin" }),
  member("adm", "Ada", { role: "admin", passkeys: 1, passkeysAt: [DAY] }),
  member("bo", "Bo", { signIn: { linked: true, label: "bo@idp.test", linkedAt: DAY }, passkeys: 2, passkeysAt: [DAY, DAY + 40 * 86_400_000] }),
  member("cy", "Cy", { suspended: true }),
  member("di", "Di", { lastUsedAt: null, email: null }),
];
const key = (id: string, ownerId: string, over: object = {}) => ({ id, name: `Copy ${id}`, scopes: ["read"], locker: "all", team: "", teamId: "", owner: "Bo", ownerId, mine: false, createdAt: DAY, expiresAt: Date.now() + 86_400_000, lastUsedAt: null, revokedAt: null, ...over });
const COMPANY: StubTeam = { id: "ws-a", name: "Acme", memberCount: 5, root: true, role: "owner" } as StubTeam;

const ALL = ["logs", "settings.see", "people.see", "people.manage", "run"];
type World = { you?: string; people?: any[]; keys?: any; answer?: (r: Sent) => Reply | undefined; locale?: "en" | "it"; status?: Reply; admin?: boolean; /** What /team/me says this sign-in may do; null is an older Worker. */ can?: string[] | null; words?: "family" };
async function open(w: World = {}) {
  const you = w.you ?? "own";
  const admin = w.admin ?? true;
  const people = w.people ?? PEOPLE();
  const d = await bootDashboard({
    locale: w.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      const given = w.answer?.(r);
      if (given) return given;
      if (r.path === "/health") return { body: { ok: true, vectorize: { ok: true }, team: true } };
      if (r.path === "/sign-in/options") return { body: { oidc: true } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { ...people.find((m) => m.userId === you), settingsOwner: you === "own", ...(w.can === null ? {} : { can: w.can ?? (admin ? ALL : []) }) } } };
      if (r.path === "/team/members") return admin ? { body: { ok: true, members: people, you, ownerId: "own" } } : { status: 403, body: { ok: false } };
      if (r.path === "/team/roster") return { body: { ok: true, you, admin: false, teams: [{ id: "ws-a", name: "Acme" }], members: people.map(({ userId, name, role }) => ({ userId, name, role })) } };
      if (r.path === "/team/workspaces") return { body: { ok: true, admin, teams: [COMPANY] } };
      if (r.path === "/lockers") return { body: lockersBody([COMPANY], { canChange: admin, ...(w.words && { words: w.words }) } as any) };
      if (r.path === "/settings/secrets") return w.status ?? (admin ? { body: { ok: true, settings: [] } } : { status: 403, body: { ok: false } });
      if (r.path === "/script-keys") return w.keys === null ? { status: 500, body: {} } : { body: { ok: true, can_change: true, keys: w.keys ?? [] } };
      if (r.path === "/list") return { body: [] };
      return { body: { ok: true } };
    },
  });
  await d.ctx.loadTeam();
  d.ctx.switchTab("team");
  await settle();
  await settle();
  return d;
}
const at = (d: Dashboard, id: string): string => { d.ctx.openPerson(id); return d.el("people-one-body").innerHTML; };
const buttons = (html: string) => [...html.matchAll(/id="person-([a-z]+)"/g)].map((m) => m[1]);
const posts = (d: Dashboard) => d.sent.filter((r) => r.method === "POST").map((r) => [r.path, r.body]);
/** Every text of the lists under the question, a row on one line. */
const words = (el: any): string => (el.children.length ? el.children.map(words).join(el.className === "confirm-fact" || !el.className && el.children.every((c: any) => c.children.length) ? "\n" : ": ") : el.textContent);
const ask = async (d: Dashboard, id: string, role = "admin") => { d.ctx.openPerson(id); await d.ctx.askPersonRole(id, role); return [d.el("confirm-body").textContent, ...d.el("confirm-facts").children.map(words)].join("\n"); };
/** As after a passkey or single sign-on: the role route takes no token. */
const session = (d: Dashboard) => d.run("AUTH_TOKEN = SESSION_AUTH");

it("says Never used only of somebody who never signed in, in the list and on their page", async () => {
  for (const [admin, can] of [[true, ALL], [true, ["people.see"]]] as [boolean, string[]][]) {
    const d = await open({ admin, can, people: [member("own", "Olga", { role: "admin" }), member("di", "Di", { lastUsedAt: null, seen: false }), member("eve", "Eve", { lastUsedAt: null, seen: true })] });
    const list = d.el("team-list").innerHTML;
    expect(list.split("Never used").length - 1, String(can)).toBe(1);
    expect([at(d, "di").includes("Never used"), at(d, "eve").includes("Never used"), at(d, "eve").includes("Last used")]).toEqual([true, false, false]);
  }
});
const asked = (d: Dashboard) => d.el("confirm-dialog").classList.contains("open");

describe("the list", () => {
  it("is one line for each, and says only what is out of the ordinary", async () => {
    const d = await open();
    const lines = [...d.el("team-list").innerHTML.matchAll(/id="person-line-(\w+)".*?category-summary[^>]*>([^<]*)</g)].map((m: any) => [m[1], m[2]]);
    expect(lines).toEqual([["own", "Owner"], ["adm", "Admin"], ["bo", ""], ["cy", "suspended"], ["di", "Never used"]]);
    expect(d.el("team-list").innerHTML).not.toContain("digest-btn");
  });

  it("has a search from ten people on, and says when nobody fits", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => member(i ? `u${i}` : "own", `Person ${i}`));
    expect((await open({ people: many(9) })).el("people-find").hidden).toBe(true);
    const d = await open({ people: many(12) });
    expect(d.el("people-find").hidden).toBe(false);
    d.el("people-find").value = "u11@";
    d.ctx.renderPeople();
    expect(d.el("team-list").innerHTML.match(/person-line-/g)).toHaveLength(1);
    d.el("people-find").value = "nobody";
    d.ctx.renderPeople();
    expect(d.el("team-list").innerHTML).toContain('role="status"');
  });

  it("a member reads names, and opens nobody", async () => {
    const d = await open({ you: "bo", admin: false });
    expect(d.el("team-member-view").innerHTML).toContain("Olga");
    expect(d.el("team-member-view").innerHTML).not.toContain("openPerson(");
    d.ctx.openPerson("own");
    expect(d.run("personOpen")).toBe("");
  });
});

describe("another email address", () => {
  const change = (d: Dashboard, id: string, to: string) => { d.ctx.openPerson(id); d.ctx.askPersonEmail(id); d.el("person-email-new").value = to; return d.ctx.runConfirmAction(); };
  const sent = (d: Dashboard) => posts(d).filter(([path]) => path === "/team/profile").map(([, body]) => body);
  const answers = (reply: Reply) => ({ answer: (r: Sent) => (r.path === "/team/profile" ? reply : undefined) });
  const shown = (d: Dashboard) => d.el("person-email-extra").style.display !== "none";

  it("asks with the address there is, says what goes on, and saves the new one", async () => {
    const d = await open(answers({ body: { ok: true, invites_ended: 0, needs_invite: false } }));
    d.ctx.openPerson("bo");
    d.ctx.askPersonEmail("bo");
    expect([asked(d), shown(d), d.el("person-email-new").value, d.el("person-email-new").focused]).toEqual([true, true, "bo@example.test", 1]);
    expect(d.el("confirm-body").textContent).toContain("codes by email");
    expect(d.el("confirm-facts").children.map(words).join()).toContain("remove");
    d.el("person-email-new").value = "  bo.new@example.test ";
    // Enter saves, as in any form.
    await d.el("person-email-new").onkeydown({ key: "Enter" });
    await settle();
    expect(sent(d)).toEqual([{ id: "bo", email: "bo.new@example.test" }]);
    expect([asked(d), shown(d), d.el("person-email-new").value, d.toasts.at(-1)!.message]).toEqual([false, false, "", "Address saved"]);
  });

  it("keeps the question open with the reason, in the person's language, and sends nothing for an empty or an equal one", async () => {
    for (const [code, status, en, it] of [["email_taken", 409, "already belongs", "appartiene già"], ["email_invalid", 400, "look like an email", "non sembra"], ["admin_protected", 403, "Only the owner", "Solo il proprietario"]] as const) {
      for (const [locale, words] of [["en", en], ["it", it]] as const) {
        const d = await open({ locale, ...answers({ status, body: { ok: false, code, error: "worker words" } }) });
        await change(d, "bo", "x@example.test");
        expect([asked(d), d.el("person-email-error").textContent]).toEqual([true, expect.stringContaining(words)]);
        expect([d.el("confirm-accept-btn").disabled, d.el("person-email-new").value]).toEqual([false, "x@example.test"]);
      }
    }
    const d = await open();
    await change(d, "bo", " ");
    expect([asked(d), d.el("person-email-error").textContent, sent(d)]).toEqual([true, "Give the person an email address.", []]);
    await change(d, "bo", "bo@example.test");
    expect([asked(d), sent(d)]).toEqual([false, []]);
  });

  it("offers the link somebody needs, when their invite ended with the address or only codes let them in", async () => {
    const ended = await open(answers({ body: { ok: true, invites_ended: 1, needs_invite: true } }));
    await change(ended, "di", "di@example.test");
    expect(ended.toasts.at(-1)!.message).toContain("1 old invite for them stopped working.");
    await ended.toasts.at(-1)!.onAction!();
    expect(posts(ended).at(-1)).toEqual(["/team/members/invite", { id: "di" }]);
    const coded = await open({ people: [...PEOPLE(), member("eve", "Eve", { emailConfirmed: true })], ...answers({ body: { ok: true, invites_ended: 0, needs_invite: false } }) });
    coded.ctx.openPerson("eve");
    coded.ctx.askPersonEmail("eve");
    expect(coded.el("confirm-facts").children.map(words).join()).toContain("will need a sign-in link");
    await change(coded, "eve", "eve.new@example.test");
    expect([coded.toasts.at(-1)!.message, typeof coded.toasts.at(-1)!.onAction]).toEqual([expect.stringContaining("They need a sign-in link"), "function"]);
  });

  it("may be emptied for a child account only", async () => {
    const d = await open({ people: [...PEOPLE(), member("kid", "Kid", { child: true })], ...answers({ body: { ok: true, invites_ended: 0 } }) });
    await change(d, "kid", "");
    expect(sent(d)).toEqual([{ id: "kid", email: null }]);
  });

  it("is not offered for the owner to another admin, for another admin, for oneself, or to a role", async () => {
    const admin = await open({ you: "adm", people: [...PEOPLE(), member("eve", "Eve", { role: "admin" }), member("fay", "Fay", { role: "auditor" })] });
    expect(["own", "eve", "fay", "adm", "bo"].map((id) => buttons(at(admin, id)).includes("email"))).toEqual([false, false, false, false, true]);
    const role = await open({ admin: false, can: ["people.see", "people.manage"], people: [member("own", "Olga", { role: "admin" }), member("bo", "Bo", { may: ["suspend", "invite"] })], you: "own" });
    expect(role.el("people-one-body").innerHTML).not.toContain("askPersonEmail");
  });

  it("leaves nothing behind when it is cancelled, and says nothing after somebody else signed in", async () => {
    const d = await open();
    d.ctx.openPerson("bo");
    d.ctx.askPersonEmail("bo");
    d.el("person-email-new").value = "half@";
    d.ctx.closeConfirm();
    expect([shown(d), d.el("person-email-new").value, sent(d)]).toEqual([false, "", []]);
  });
});

describe("a person's page", () => {
  it("gives the focus to the name, and back to their line", async () => {
    const d = await open();
    d.ctx.openPerson("bo");
    expect([d.el("people-one-title").textContent, d.el("people-one-title").focused]).toEqual(["Bo", 1]);
    d.ctx.closePerson();
    expect([d.run("personOpen"), d.el("person-line-bo").focused]).toEqual(["", 1]);
  });

  it("offers the owner everything, the dangerous ones last, and nothing dangerous about themselves", async () => {
    const d = await open();
    expect(buttons(at(d, "bo"))).toEqual(["role", "reset", "email", "suspend", "remove"]);
    expect(buttons(at(d, "adm"))).toEqual(["role", "reset", "email", "suspend", "remove"]);
    expect(at(d, "adm")).toContain("pickPersonRole('adm')");
    // Somebody suspended comes back first.
    expect(buttons(at(d, "cy"))).toEqual(["restore", "reset", "email", "remove"]);
    expect(buttons(at(d, "own"))).toEqual([]);
  });

  it("gives an admin no control over roles, over the owner, or over how another admin signs in", async () => {
    const d = await open({ you: "adm", people: [...PEOPLE(), member("eve", "Eve", { role: "admin", signIn: { linked: true, label: "eve@idp.test", linkedAt: DAY } }), member("fay", "Fay", { role: "admin", suspended: true })] });
    expect(buttons(at(d, "bo"))).toEqual(["reset", "email", "suspend", "remove"]);
    expect(buttons(at(d, "own"))).toEqual([]);
    const eve = at(d, "eve");
    expect(buttons(eve)).toEqual(["suspend", "remove"]);
    expect(eve).not.toMatch(/unlinkSignIn|SignInInvite|rotateTeamToken|askPersonRole/);
    expect(eve).toContain(d.ctx.escHtml(d.ctx.t("team.adminProtected")));
    // Only the owner lets another admin back in.
    expect(buttons(at(d, "fay"))).toEqual(["remove"]);
    expect(at(d, "fay")).toContain(d.ctx.t("team.restoreByOwner"));
    expect(buttons(at(d, "cy"))).toEqual(["restore", "reset", "email", "remove"]);
    // Their own page is theirs.
    expect(at(d, "adm")).not.toContain(d.ctx.escHtml(d.ctx.t("team.adminProtected")));
  });

  it("names only the lockers both are in, and says that there can be others", async () => {
    const d = await open({ people: [...PEOPLE(), member("gus", "Gus", { teamIds: ["ws-a", "ws-hidden"] })] });
    const html = at(d, "gus");
    expect(html).toContain("openLocker('ws-a', 'people')");
    expect(html).not.toContain("ws-hidden");
    expect(html).toContain(d.ctx.t("people.lockersNote"));
    expect(at(d, "own")).not.toContain(d.ctx.t("people.lockersNote"));
  });

  it("shows no day for a sign-in that has none", async () => {
    const d = await open({ people: [...PEOPLE(), member("hal", "Hal", { signIn: { linked: true, label: null, linkedAt: 0 } })] });
    expect(at(d, "hal")).toContain("Single sign-on linked");
    expect(at(d, "hal")).not.toContain("1970");
  });

  it("shows a name and an address as text", async () => {
    const d = await open({ people: [...PEOPLE(), member("evil", EVIL, { email: EVIL })] });
    expect(at(d, "evil")).not.toContain("<img");
    expect(d.el("people-one-title").textContent).toBe(EVIL);
    d.ctx.closePerson();
    expect(d.el("team-list").innerHTML).not.toContain("<img");
  });

  it("offers Admin for somebody new to the owner only", async () => {
    for (const [you, there] of [["own", true], ["adm", false]] as const) {
      const d = await open({ you });
      d.ctx.openAddPerson();
      expect(d.el("team-add-role").innerHTML.includes('value="admin"')).toBe(there);
    }
  });
});

describe("making somebody an admin", () => {
  it("asks first, with what stops and how they sign in, to check that it is them", async () => {
    const d = await open();
    const said = await ask(d, "bo");
    expect(d.el("confirm-title").textContent).toContain("Bo");
    for (const part of ["Check that these are theirs", "Email address: bo@example.test", "Single sign-on: bo@idp.test · Jan 3, 2026", "Passkeys: Jan 3, 2026; Feb 12, 2026", "Stops now", "sign-in token, the AI apps connected with it, and notifications on their devices"]) expect(said).toContain(part);
    expect([d.el("confirm-more").style.display, d.el("confirm-more").href]).toEqual(["", "/help/teams-and-approvals#make-somebody-an-admin-or-end-it"]);
    expect(readFileSync("public/help/teams-and-approvals.html", "utf8")).toContain('id="make-somebody-an-admin-or-end-it"');
    expect(said).not.toContain("script key");
    expect(posts(d)).toEqual([]);
    d.ctx.closeConfirm();
    expect(posts(d)).toEqual([]);
  });

  it("says when there is no address and no way to sign in", async () => {
    const d = await open();
    const said = await ask(d, "di");
    expect(said).toContain(d.ctx.t("person.makeNoEmail"));
    expect(said).toContain(d.ctx.t("person.makeNoSignIn"));
    expect(said).not.toContain(d.ctx.t("person.makeCheck"));
  });

  it("names their live script keys, by account and not by name, and leaves them on unless asked", async () => {
    const d = await open({
      keys: [key("k1", "bo", { lastUsedAt: DAY + 86_400_000 }), key("k2", "bo"), key("k3", "bo", { revokedAt: DAY }), key("k4", "bo", { expiresAt: DAY }), key("k5", "other-bo"), key("k6", "own", { mine: true })],
      answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true } } : undefined),
    });
    session(d);
    const said = await ask(d, "bo");
    expect(said).toContain("2 script keys go on, as an admin’s\n");
    expect(said).toContain("Copy k1: Made Jan 3, 2026 · ");
    expect(said).toContain("Jan 4, 2026");
    expect(said).toMatch(/Copy k2: Made Jan 3, 2026 · /);
    expect(said).not.toMatch(/k3|k4|k5|k6/);
    expect([d.el("confirm-check-row").style.display, d.el("confirm-check-label").textContent]).toEqual(["", "Switch these 2 script keys off first"]);
    await d.confirm();
    expect(posts(d)).toEqual([["/team/members/role", { id: "bo", role: "admin" }]]);
  });

  it("gives three or more keys one line, so that the buttons stay on a phone", async () => {
    const d = await open({ keys: ["k1", "k2", "k3", "k4", "k5", "k6"].map((id) => key(id, "bo")) });
    session(d);
    const said = await ask(d, "bo");
    expect(said).toContain("6 script keys go on");
    expect(said).toContain("Copy k1, Copy k2, Copy k3, Copy k4, 2 more");
    expect(said).not.toContain("Copy k5");
  });

  it("switches the keys off before the change when asked, and says so", async () => {
    const d = await open({ keys: [key("k1", "bo"), key("k2", "bo")], answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true } } : undefined) });
    session(d);
    await ask(d, "bo");
    d.el("confirm-checkbox").checked = true;
    await d.confirm();
    expect(posts(d)).toEqual([["/script-keys/revoke", { id: "k1" }], ["/script-keys/revoke", { id: "k2" }], ["/team/members/role", { id: "bo", role: "admin" }]]);
    expect(d.toasts.at(-1)!.message).toContain("2 script keys are switched off.");
  });

  it("does not go on when a key stays on, and says which part was done", async () => {
    const d = await open({ keys: [key("k1", "bo"), key("k2", "bo")], answer: (r) => (r.path === "/script-keys/revoke" && r.body.id === "k2" ? { status: 500, body: { ok: false, error: "Try later." } } : undefined) });
    session(d);
    await ask(d, "bo");
    d.el("confirm-checkbox").checked = true;
    await d.confirm();
    expect(posts(d).map(([path]) => path)).toEqual(["/script-keys/revoke", "/script-keys/revoke"]);
    expect(d.toasts.at(-1)!.message).toBe("Try later. One script key is switched off.");
  });

  it("offers no switching off to an owner who came in with a token, whose change would be refused", async () => {
    const d = await open({ keys: [key("k1", "bo")], answer: (r) => (r.path === "/team/members/role" ? { status: 403, body: { ok: false, code: "sign_in_first" } } : undefined) });
    expect(await ask(d, "bo")).toContain("Copy k1");
    expect(d.el("confirm-check-row").style.display).toBe("none");
    await d.confirm();
    expect(posts(d).map(([path]) => path)).toEqual(["/team/members/role"]);
  });

  it("a change refused after that says both: why, and that the keys are off", async () => {
    const d = await open({ keys: [key("k1", "bo")], answer: (r) => (r.path === "/team/members/role" ? { status: 409, body: { ok: false, code: "changed" } } : undefined) });
    session(d);
    await ask(d, "bo");
    d.el("confirm-checkbox").checked = true;
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toMatch(/^.+ One script key is switched off\.$/);
  });

  it("a list that does not say whose the keys are counts as not read", async () => {
    const d = await open({ keys: [key("k1", "bo", { ownerId: undefined })] });
    expect(await ask(d, "bo")).toContain(d.ctx.t("person.makeKeysUnread"));
  });

  it("says so when the keys could not be read, and never lets an old tick count", async () => {
    let down = false;
    const d = await open({ keys: [key("k1", "bo")], answer: (r) => (down && r.path === "/script-keys" ? { status: 500, body: {} } : undefined) });
    session(d);
    await ask(d, "bo");
    expect(d.el("confirm-check-row").style.display).toBe("");
    d.el("confirm-checkbox").checked = true;
    d.ctx.closeConfirm();
    down = true;
    expect(await ask(d, "bo")).toContain(d.ctx.t("person.makeKeysUnread"));
    expect(d.el("confirm-check-row").style.display).toBe("none");
    await d.confirm();
    expect(posts(d).map(([path]) => path)).toEqual(["/team/members/role"]);
  });

  it("asks nothing when the page was left while the keys were read", async () => {
    let answer = (_: Reply) => {};
    const d = await open({ answer: (r) => (r.path === "/script-keys" ? (new Promise<Reply>((ok) => { answer = ok; }) as any) : undefined) });
    d.ctx.openPerson("bo");
    const asking = d.ctx.askPersonRole("bo", "admin");
    d.ctx.closePerson();
    answer({ body: { ok: true, keys: [] } });
    await asking;
    expect(asked(d)).toBe(false);
  });

  it("offers the sign-in link they need, right away", async () => {
    const d = await open({ answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true, needs_invite: true, invites_ended: 1 } } : r.path === "/team/members/invite" ? { body: { ok: true, link: "https://x" } } : undefined) });
    await ask(d, "di");
    await d.confirm();
    const toast = d.toasts.at(-1)!;
    expect(toast.message).toContain(d.ctx.t("person.needsInvite"));
    expect(toast.action).toBe(d.ctx.t("signIn.invite"));
    const before = posts(d).length;
    void toast.onAction!();
    await settle();
    expect(posts(d).length).toBe(before + 1);
  });

  it("ending it asks first, reads no keys, and says which lockers they own from then on", async () => {
    const d = await open({ answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true, made_owner: [{ id: "x", name: "Studio" }], backup_tokens_ended: 2 } } : undefined) });
    expect(await ask(d, "adm", "member")).toBe(d.ctx.t("person.endBody"));
    expect(d.el("confirm-more").style.display).toBe("none");
    expect(d.sent.some((r) => r.path === "/script-keys")).toBe(false);
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toContain("Studio");
    expect(d.toasts.at(-1)!.action).toBeUndefined();
  });

  it("puts every refusal in the person's language", async () => {
    const codes = ["sign_in_first", "is_owner", "person_suspended", "person_removed", "locker_waits", "child_account", "child_asked", "before_owner", "roles_not_in_family", "changed"];
    for (const locale of ["en", "it"] as const) {
      const said = new Set<string>();
      for (const code of codes) {
        const d = await open({ locale, answer: (r) => (r.path === "/team/members/role" ? { status: 409, body: { ok: false, code, error: "SERVER WORDS" } } : undefined) });
        await ask(d, "bo");
        await d.confirm();
        said.add(d.toasts.at(-1)!.message);
      }
      expect(said.size).toBe(codes.length);
      expect([...said].join()).not.toContain("SERVER WORDS");
    }
  });

  it("an older Worker, which knows nothing of it, is named as the reason", async () => {
    const d = await open({ answer: (r) => (r.path === "/team/members/role" ? { status: 404, body: {} } : undefined) });
    await ask(d, "bo");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toBe(d.ctx.t("person.errOld"));
  });
});

describe("the role of a person", () => {
  const HELD = () => [...PEOPLE(), member("aud", "Audrey", { role: "auditor", passkeys: 1, passkeysAt: [DAY] }), member("pat", "Pat", { role: "people" }), member("zed", "Zed", { role: "chief" }), member("sus", "Sue", { role: "auditor", suspended: true })];
  const offered = (d: Dashboard) => d.el("confirm-choices").children.map((row: any) => [row.children[0].value, row.children[1].textContent, row.children[2].textContent]);
  const choose = async (d: Dashboard, role: string) => {
    const radio = d.el("confirm-choices").children.map((row: any) => row.children[0]).find((r: any) => r.value === role);
    radio.checked = true;
    radio.onchange();
    await d.confirm();
    await settle();
  };

  it("is a word in the list, for whoever is not a plain member", async () => {
    const d = await open({ people: HELD() });
    const states = Object.fromEntries([...d.el("team-list").innerHTML.matchAll(/id="person-line-(\w+)".*?category-summary[^>]*>([^<]*)</g)].map((m: any) => [m[1], m[2]]));
    expect(states).toMatchObject({ bo: "", adm: "Admin", aud: "Auditor", pat: "People manager", zed: "Another role", sus: "suspended · Auditor" });
  });

  it("is one line for the owner, and asks with a sentence for each other role", async () => {
    const d = await open({ people: HELD() });
    expect(at(d, "bo")).toMatch(/id="person-role".*?>Role<.*?>Member</);
    d.ctx.pickPersonRole("bo");
    const all = offered(d);
    expect(all.map(([value, label]: string[]) => [value, label])).toEqual([["auditor", "Auditor"], ["people", "People manager"], ["admin", "Admin"]]);
    for (const [, , note] of all) expect(note).toMatch(/^[A-Z].+\.$/);
    expect(d.el("confirm-body").textContent).toBe("Now: Member.");
    expect(posts(d)).toEqual([]);
    const other = await open({ people: HELD() });
    other.ctx.pickPersonRole("zed");
    expect(offered(other).map(([value]: string[]) => value)).toEqual(["member", "auditor", "people", "admin"]);
  });

  it("offers only members and admins in a family, and on an older Worker", async () => {
    for (const w of [{ words: "family" }, { can: null }] as World[]) {
      const d = await open(w);
      d.ctx.pickPersonRole("bo");
      expect(offered(d).map(([value]: string[]) => value)).toEqual(["admin"]);
    }
  });

  it("asks before giving one: that they keep their lockers, how they sign in, and what stops", async () => {
    const d = await open({ keys: [key("k1", "bo")], answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true, invites_ended: 1, made_invites_ended: 0, needs_invite: false } } : undefined) });
    session(d);
    d.ctx.openPerson("bo");
    d.ctx.pickPersonRole("bo");
    await choose(d, "people");
    expect(d.el("confirm-title").textContent).toBe("Give Bo the role People manager?");
    const said = [d.el("confirm-body").textContent, ...d.el("confirm-facts").children.map(words)].join("\n");
    for (const part of ["They keep the lockers they are in.", "only while they are signed in with a passkey or single sign-on", "Email address: bo@example.test", "Single sign-on: bo@idp.test · Jan 3, 2026", "Passkeys: Jan 3, 2026; Feb 12, 2026", "Stops now", "sign-ins with a code by email, open invites for them", "only if codes are on for “Admins too”", "their Google account needs two-step verification"]) expect(said).toContain(part);
    expect(said).not.toMatch(/stop being an admin|script key/);
    expect(d.el("confirm-check-row").style.display).toBe("none");
    const [page, anchor] = d.el("confirm-more").href.split("#");
    expect(readFileSync(`public${page}.html`, "utf8")).toContain(`id="${anchor}"`);
    expect(posts(d)).toEqual([]);
    await d.confirm();
    expect(posts(d)).toEqual([["/team/members/role", { id: "bo", role: "people" }]]);
    expect(d.toasts.at(-1)!.message).toBe("Bo has the role People manager now. 1 old invite for them stopped working.");
  });

  it("says it in Italian, where an Auditor is not called like an approver", async () => {
    const d = await open({ locale: "it", people: [...PEOPLE(), member("aud", "Audrey", { role: "auditor", addedBy: "Pat" })] });
    session(d);
    const said = await ask(d, "bo", "auditor");
    expect(d.el("confirm-title").textContent).toContain("Auditor");
    for (const part of ["gli inviti aperti per questa persona", "“Anche gli amministratori”", "verifica in due passaggi"]) expect(said).toContain(part);
    const page = at(d, "aud");
    expect(page).toContain("Auditor");
    expect(page).toContain("persona aggiunta da Pat");
    expect(page).not.toMatch(/Revisore|Locker condiviso/);
    expect([d.ctx.t("family.errRoles"), d.ctx.t("lockers.errRolesHeld")].join()).not.toContain("Revisore");
  });

  it("says nothing of codes and Google before somebody becomes an admin", async () => {
    const d = await open();
    session(d);
    expect(await ask(d, "bo")).not.toMatch(/code by email|two-step/);
  });

  it("says what an admin loses with it, and offers the link somebody needs", async () => {
    const d = await open({ answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true, made_owner: [{ id: "x", name: "Studio" }], backup_tokens_ended: 1, made_invites_ended: 2, invites_ended: 0, needs_invite: true } } : undefined) });
    expect(await ask(d, "adm", "auditor")).toContain("They stop being an admin.");
    await d.confirm();
    const toast = d.toasts.at(-1)!;
    for (const part of ["Ada has the role Auditor now.", "Studio", "1 backup token ended.", "2 unused invites", "They need a sign-in link"]) expect(toast.message).toContain(part);
    expect(toast.action).toBe(d.ctx.t("signIn.invite"));
  });

  it("can only be ended while somebody is suspended", async () => {
    const d = await open({ people: HELD(), answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true } } : undefined) });
    session(d);
    expect(buttons(at(d, "sus"))).toEqual(["role", "restore", "reset", "email", "remove"]);
    await d.ctx.pickPersonRole("sus");
    expect(d.el("confirm-title").textContent).toBe("End the role Auditor of Sue?");
    expect(d.el("confirm-body").textContent).toBe(`${d.ctx.t("person.endRoleBody")} ${d.ctx.t("person.endSuspended")}`);
    await d.confirm();
    expect(posts(d)).toEqual([["/team/members/role", { id: "sus", role: "member" }]]);
    // It is true of an admin too, and said in Italian.
    const it = await open({ locale: "it", people: [...PEOPLE(), member("sus", "Sue", { role: "admin", suspended: true })] });
    at(it, "sus");
    await it.ctx.pickPersonRole("sus");
    expect(it.el("confirm-body").textContent).toBe(`${it.ctx.t("person.endBody")} ${it.ctx.t("person.endSuspended")}`);
    expect(it.ctx.t("person.endSuspended")).toContain("gruppo della directory");
  });

  it("puts the focus on the name when the line that opened the question is gone, also while the closed question still has it", async () => {
    const d = await open({ people: HELD() });
    at(d, "sus");
    const title = d.el("people-one-title"), before = title.focused;
    const inside = (open: boolean) => ({ isConnected: true, closest: (q: string) => (q === "#confirm-dialog:not(.open)" && !open ? {} : null) });
    d.ctx.document.activeElement = inside(true);
    d.ctx.keepPersonFocus();
    expect(title.focused).toBe(before);
    d.ctx.document.activeElement = inside(false);
    d.ctx.keepPersonFocus();
    expect(title.focused).toBe((before ?? 0) + 1);
  });

  it("asks before ending one", async () => {
    const d = await open({ people: HELD(), answer: (r) => (r.path === "/team/members/role" ? { body: { ok: true, changed: true, invites_ended: 1, made_invites_ended: 1 } } : undefined) });
    expect(await ask(d, "pat", "member")).toBe(d.ctx.t("person.endRoleBody"));
    expect(d.el("confirm-title").textContent).toBe("End the role People manager of Pat?");
    await d.confirm();
    expect(d.toasts.at(-1)!.message).toMatch(/^Pat is a member now\. 1 unused invite of theirs/);
  });

  it("keeps an admin from everything about how they sign in, and from restoring them", async () => {
    const d = await open({ you: "adm", people: HELD() });
    for (const id of ["aud", "pat", "zed"]) {
      expect([id, buttons(at(d, id))]).toEqual([id, ["suspend", "remove"]]);
      expect(at(d, id)).toContain(d.ctx.t("team.adminProtected"));
    }
    expect(buttons(at(d, "sus"))).toEqual(["remove"]);
    expect(buttons(at(await open({ people: HELD() }), "sus"))).toEqual(["role", "restore", "reset", "email", "remove"]);
  });
});

describe("whose screens these are", () => {
  // A role may read some of what an admin reads (more in auditor.test.ts).
  const world = (can: string[] | null): World => ({ you: "bo", can, answer: (r) => (r.path === "/settings/secrets" ? { body: { ok: true, settings: [] } } : undefined) });
  it("says `can`, and not that the Worker answered", async () => {
    const d = await open(world([]));
    expect([d.run("teamView"), d.run("teamIsAdmin"), d.el("team-list").innerHTML]).toEqual(["member", false, ""]);
    await d.ctx.loadSettingsStatus();
    expect(d.run("[settingsStatusState, settingsStatus]")).toEqual(["refused", null]);

    const sees = await open(world(["logs", "settings.see", "people.see"]));
    expect([sees.run("teamView"), sees.run("teamIsAdmin")]).toEqual(["role", false]);
    await sees.ctx.loadSettingsStatus();
    expect(sees.run("settingsStatusState")).toBe("ok");
  });

  it("shows nobody the view of an admin while their own profile cannot be read", async () => {
    let down = true;
    const d = await open({ you: "bo", can: ["people.see", "people.manage"], answer: (r) => (down && r.path === "/team/me" ? { status: 500, body: {} } : undefined) });
    expect([d.run("teamView"), d.run("teamIsAdmin"), d.el("team-list").innerHTML, d.el("people-add-btn").style.display]).toEqual(["member", false, "", "none"]);
    down = false;
    await d.ctx.loadTeam();
    expect(d.run("teamView")).toBe("role");
    // A Worker that answers without `can` is an older one, and answers admins only.
    expect((await open({ can: null })).run("teamView")).toBe("admin");
  });

  /** What the Worker answers a People manager: nobody's lockers or private notes, and what they may do with each. */
  const manager = (over: World = {}): World => {
    const line = (userId: string, name: string, may: string[], more: object = {}) => ({ userId, name, email: `${userId}@example.test`, role: "member", suspended: false, lastUsedAt: null, passkeys: 0, signIn: { linked: false }, may, ...more });
    return {
      you: "bo", admin: false, can: ["people.see", "people.manage"],
      people: [line("own", "Olga", [], { role: "admin" }), line("bo", "Bo", [], { role: "people", passkeys: 1 }), line("new", EVIL, ["suspend", "invite"]), line("old", "Cy", ["suspend"], { lastUsedAt: DAY }), line("off", "Di", ["restore"], { suspended: true }), line("dir", "Eve", [], { suspended: true })],
      ...over,
      answer: (r) => over.answer?.(r) ?? (r.path === "/team/members" && r.method === "GET" ? { body: { ok: true, members: w().people, you: "bo", singleSignOn: true, googleSignIn: false } } : undefined),
    };
    function w() { return manager(over); }
  };

  it("a People manager has a page for each person, with only what the Worker allows there", async () => {
    const d = await open(manager());
    expect([d.run("teamView"), d.run("teamIsAdmin"), d.el("people-add-btn").style.display, d.el("team-body").style.display, d.el("team-member-view").style.display]).toEqual(["role", false, "", "", "none"]);
    expect(Object.fromEntries(["own", "bo", "new", "old", "off", "dir"].map((id) => [id, buttons(at(d, id))]))).toEqual({ own: [], bo: [], new: ["suspend"], old: ["suspend"], off: ["restore"], dir: [] });
    expect(["own", "bo", "new", "old", "off", "dir"].filter((id) => at(d, id).includes("mailInvite("))).toEqual(["new"]);
    expect(at(d, "new")).not.toContain("<img");
    for (const id of ["own", "new", "old"]) for (const key of ["people.sharedLockers", "person.role"]) expect(at(d, id)).not.toContain(d.ctx.t(key));
    expect(at(d, "new")).not.toContain("My Locker");
    expect(at(d, "old")).toContain(d.ctx.t("people.adminInvites"));
    expect(at(d, "dir")).toContain(d.ctx.t("people.adminRestores"));
  });

  it("the question before a suspension says who can end it, for somebody from the directory", async () => {
    const w = manager();
    w.people!.find((m) => m.userId === "old").fromDirectory = true;
    const d = await open({ ...w, answer: (r) => (r.path === "/team/members" ? { body: { ok: true, members: w.people, you: "bo" } } : undefined) });
    for (const [id, said] of [["old", true], ["new", false]] as const) {
      d.ctx.openPerson(id);
      d.ctx.setTeamSuspended(id, true);
      expect(d.el("confirm-body").textContent.includes(d.ctx.t("team.suspendDirectory")), id).toBe(said);
      d.ctx.dismissConfirmSheet();
    }
  });

  it("an Auditor's list has no button at all", async () => {
    const w = manager({ can: ["people.see"], people: manager().people!.map((m) => ({ ...m, may: [] })) });
    const d = await open(w);
    expect(d.el("people-add-btn").style.display).toBe("none");
    expect(at(d, "old")).toContain("old@example.test");
    for (const { userId } of w.people!) expect(buttons(at(d, userId)), userId).toEqual([]);
    expect(at(d, "dir")).not.toContain(d.ctx.t("people.adminRestores"));
    d.ctx.openPerson("add");
    expect(d.el("people-add").style.display).toBe("none");
  });

  it("a People manager adds by name and address only, and then sees that person", async () => {
    const d = await open(manager({ answer: (r) => (r.path === "/team/members" && r.method === "POST" ? { status: 201, body: { ok: true, member: { userId: "new", name: "Kit", email: "kit@example.test" } } } : undefined) }));
    d.ctx.openPerson("add");
    expect([d.el("team-add-role").hidden, d.el("team-add-team").style.display, d.el("team-add-note").textContent]).toEqual([true, "none", d.ctx.t("people.addNote")]);
    d.el("team-add-name").value = "Kit";
    d.el("team-add-email").value = "kit@example.test";
    await d.ctx.submitNewMember();
    expect(posts(d)).toEqual([["/team/members", { name: "Kit", email: "kit@example.test" }]]);
    expect(d.run("personOpen")).toBe("new");
    expect([d.el("team-token-reveal").style.display, d.el("team-sso-reveal").style.display]).toEqual(["none", "none"]);
  });

  it("a People manager's invite sends the address on the page, and a refusal is said", async () => {
    let answer: Reply = { status: 201, body: { ok: true, id: "new", emailed: true } };
    const d = await open(manager({ answer: (r) => (r.path === "/team/members/invite" ? answer : undefined) }));
    d.ctx.openPerson("new");
    await d.ctx.mailInvite("new");
    expect(posts(d)).toEqual([["/team/members/invite", { id: "new", email: "new@example.test" }]]);
    expect(d.toasts.at(-1)!.message).toContain(d.ctx.t("signIn.inviteSent", { email: "new@example.test" }));
    // Made an admin meanwhile, and answered as one: nothing was sent, and the link stays off the screen.
    answer = { status: 201, body: { ok: true, id: "new", link: "https://x.test/secret", expiresAt: DAY, emailed: false, emailError: "The provider is down" } };
    await d.ctx.mailInvite("new");
    expect(d.toasts.at(-1)!.message).toContain("The provider is down");
    expect([d.toasts.at(-1)!.message.includes("secret"), d.el("team-sso-link").textContent.includes("secret")]).toEqual([false, false]);
    answer = { status: 409, body: { ok: false, error: "Email is not set up here. Ask an admin to invite them.", code: "email_not_set_up" } };
    await d.ctx.mailInvite("new");
    expect(d.toasts.at(-1)!.message).toContain("Ask an admin to invite them");
  });

  it.each([
    ["inviting", (d: any) => d.ctx.mailInvite("new"), "new"],
    ["adding", async (d: any) => { d.ctx.openPerson("add"); d.el("team-add-name").value = "Kit"; d.el("team-add-email").value = "kit@example.test"; await d.ctx.submitNewMember(); }, "add"],
    ["suspending", async (d: any) => { d.ctx.setTeamSuspended("new", true); await d.ctx.runConfirmAction(); }, "new"],
    ["restoring", (d: any) => d.ctx.setTeamSuspended("off", false), "off"],
  ])("a People manager whose role ended meanwhile is told so on %s, and has no button left", async (_, act, page) => {
    let over = false;
    const world: World = manager({ answer: (r) => (!over ? undefined : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "bo", can: [] } } } : r.path.startsWith("/team/members") ? { status: 403, body: { ok: false, error: "Forbidden" } } : undefined) });
    const d = await open(world);
    d.ctx.openPerson(page);
    over = true;
    await act(d);
    await settle(); await settle();
    expect(d.toasts.at(-1)!.message).toBe(d.ctx.t("people.roleOver"));
    expect(d.el("team-page-title").focused).toBeGreaterThan(0);
    expect([d.run("teamView"), d.run("personOpen"), d.el("people-one-body").innerHTML, d.el("people-add").style.display, d.el("people-add-btn").style.display]).toEqual(["member", "", "", "none", "none"]);
  });

  it("a refused new person leaves the focus on the button that was pressed", async () => {
    const d = await open(manager({ answer: (r) => (r.path === "/team/members" && r.method === "POST" ? { status: 409, body: { ok: false } } : undefined) }));
    d.ctx.openPerson("add");
    d.el("team-add-name").value = "Kit";
    d.el("team-add-email").value = "kit@example.test";
    await d.ctx.submitNewMember();
    expect([d.el("team-add-error").textContent, d.el("team-add-btn").focused]).toEqual([d.ctx.t("team.duplicateEmail"), 1]);
  });

  it("goes by the answer where an older Worker does not say it", async () => {
    const d = await open(world(null));
    await d.ctx.loadSettingsStatus();
    expect([d.run("teamView"), d.run("teamIsAdmin"), d.run("settingsStatusState")]).toEqual(["admin", true, "ok"]);
  });

  it("an admin whose role ends while the page is open loses the screen at the next read", async () => {
    const w: World = { you: "adm" };
    const d = await open(w);
    expect(d.run("teamView")).toBe("admin");
    w.can = [];
    await d.ctx.loadTeam();
    expect([d.run("teamView"), d.el("team-list").innerHTML]).toEqual(["member", ""]);
  });
});

describe("switching to a family while somebody has a role", () => {
  it("says who, and changes nothing", async () => {
    const d = await open({ answer: (r) => (r.method === "PATCH" && r.path === "/config" ? { status: 409, body: { ok: false, code: "roles_held", people: ["Audrey", "Pat"], error: "x" } } : undefined) });
    const saved = await d.run(`setTeamConfigValue('settings-locker-words', 'LOCKER_WORDS', 'family', (v) => (v === 'family' ? 'family' : 'work'))`);
    expect(saved).toBe(false);
    expect(d.toasts.at(-1)!.message).toContain("Audrey, Pat");
  });
});

describe("against the Worker of 0.3.2, while an update is under way", () => {
  it("every one of these screens still opens, without what that Worker does not know", async () => {
    const NEW = /^\/(family|leavers|siem|access-log|holds|moves|merges|retention|warnings|app-rules|networks|directory-groups|error-reports|own-storage|account-sync)/;
    const old = PEOPLE().map(({ passkeysAt, ...m }: any) => m);
    const lost: unknown[] = [];
    const onLost = (e: unknown) => lost.push(e);
    process.on("unhandledRejection", onLost);
    const d = await open({ people: old, answer: (r) => (NEW.test(r.path) || r.path === "/team/members/role" ? { status: 404, body: {} } : r.path === "/brief" ? { body: { ok: true, total: 3, activity: [], sources: [], topics: [], patterns: [], attention: {} } } : undefined) });
    for (const id of ["own", "adm", "bo", "cy", "di"]) expect(at(d, id)).toContain("people-role");
    // Passkeys without their days are still counted.
    expect(await ask(d, "bo")).toContain("2 passkeys");
    d.ctx.closeConfirm();
    for (const id of ["general", "sign-in", "notifications", "teams", "integrations", "backup", "data", "activity", "logs", "security"]) {
      await d.ctx.openSettings(id);
      await settle();
      expect([id, d.el("settings-sheet").classList.contains("open")]).toEqual([id, true]);
    }
    d.ctx.openLocker("ws-a", "people");
    await settle();
    expect(d.run("teamPicked")).toBe("ws-a");
    process.off("unhandledRejection", onLost);
    expect(lost).toEqual([]);
  });
});

describe("the order of Settings", () => {
  const menu = HTML.slice(HTML.indexOf('id="settings-menu"'), HTML.indexOf('class="settings-sections"'));
  it("has every section once, in four groups with a heading each", () => {
    const groups = menu.split('class="settings-nav-group"').slice(1).map((g) => [/<h3[^>]*>([^<]*)</.exec(g)![1], ...[...g.matchAll(/id="settings-nav-([a-z-]+)"/g)].map((m) => m[1])]);
    expect(groups).toEqual([
      ["You", "general", "sign-in", "notifications"],
      ["Sharing", "teams", "family"],
      ["Memories", "integrations", "backup", "data", "upkeep"],
      ["Oversight", "activity", "logs", "security"],
    ]);
    expect(menu.match(/role="group" aria-labelledby="settings-group-\w+"/g)).toHaveLength(4);
  });

  it("shows a member their few without the headings", async () => {
    for (const [you, admin] of [["own", true], ["bo", false]] as const) {
      const d = await open({ you, admin });
      await d.ctx.openSettings();
      await settle();
      expect(d.el("settings-menu").classList.contains("settings-nav--plain")).toBe(!admin);
    }
  });

  it("on a phone: the list first, then a section, and the phone's back button goes the same way", async () => {
    const d = await open();
    const stack: any[] = [null];
    d.ctx.matchMedia = () => ({ matches: true, addEventListener() {} });
    d.ctx.history = { replaceState() {}, pushState: (s: any) => stack.push(s), go: (n: number) => { stack.length += n; } };
    const back = async () => { stack.pop(); await d.fire("popstate", { state: stack.at(-1) }); };
    const now = () => [d.el("settings-sheet").classList.contains("open"), d.el("settings-sheet").classList.contains("settings-menu"), stack.length - 1];
    await d.ctx.openSettings();
    d.ctx.syncBack();
    expect(now()).toEqual([true, true, 1]);
    await d.ctx.showSettingsSection("backup");
    d.ctx.syncBack();
    expect(now()).toEqual([true, false, 2]);
    await back();
    expect(now()).toEqual([true, true, 1]);
    await back();
    expect(now()).toEqual([false, false, 0]);
    // By name it goes straight to the section, as links and buttons elsewhere do.
    await d.ctx.openSettings("backup");
    expect(now().slice(0, 2)).toEqual([true, false]);
  });

  it("back answers an open question with no, and the page under it stays", async () => {
    const d = await open();
    d.ctx.history = { replaceState() {}, pushState() {}, go() {} };
    await d.ctx.openSettings("backup");
    d.ctx.syncBack();
    d.ctx.openDangerConfirm({ title: "?", body: "?", confirmLabel: "Yes", onConfirm() {} });
    await d.fire("popstate", { state: null });
    expect([asked(d), d.el("settings-sheet").classList.contains("open")]).toEqual([false, true]);
  });
});
