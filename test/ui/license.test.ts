/** Who uses this Brain Locker, and the license of a company (public/js/license.js). The answers have the shapes of src/license/routes.ts. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEPENDS, FROZEN } from "../../src/license/freeze";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const HERE = "D-7K3M9Q2XABCDWZ5T";
const OTHER = "D-0000111122223333";
const EVIL = `<img src=x onerror="alert(1)">'"`;
const yearly = { id: "L-1", kind: "yearly", for: HERE, to: "Example Company", from: "2027-03-01", until: "2028-03-01", ended: false, elsewhere: false };
const company = (more: object = {}) => ({ ok: true, state: "not_needed", usedBy: "company", people: 5, freeBelow: 5, daysLeft: null, clockWrong: false, license: null, deployment: HERE, ...more });
/** As src/license/routes.ts sends it while frozen, from the same table. */
const waits = [...FROZEN, ...DEPENDS];
const FAMILY = { ok: true, state: "not_needed", usedBy: "family" };
const unsaid = (state: string) => ({ ok: true, state, usedBy: "unsaid", ...(state !== "not_needed" && { people: 5, daysLeft: state === "reminder" ? 12 : null }) });

async function boot(answer: object | Reply, o: { owner?: boolean; locale?: "it"; members?: object[]; put?: (r: Sent) => Reply; patch?: Reply; lockers?: object; more?: Record<string, object> } = {}) {
  const owner = o.owner ?? true;
  let now: Reply = "status" in answer ? answer as Reply : { body: answer };
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path === "/license") return r.method === "PUT" ? o.put!(r) : now;
      if (r.method === "GET" && o.more?.[r.path]) return { body: { ok: true, ...o.more[r.path] } };
      if (r.path === "/team/members" && r.method === "GET") return { body: { ok: true, you: owner ? "u-1" : "u-2", ownerId: "u-1", members: o.members ?? [{ userId: "u-1", name: "Olga", role: "admin", teamIds: [] }] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: owner ? "u-1" : "u-2", name: "Olga", settingsOwner: owner, can: ["run", ...(o.more ? ["settings.see"] : [])] } } };
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
      if (r.path === "/health") return { body: { ok: true, team: true, admin: true } };
      if (r.path === "/config" && r.method === "PATCH") return o.patch ?? { body: { ok: true, config: {} } };
      if (r.path === "/lockers" && o.lockers) return { body: o.lockers };
      return { body: { ok: true, config: {}, defaults: {} } };
    },
  });
  // The real page has these; the harness finds nothing by a selector.
  const note = d.el("a-note-for-companies");
  const all = d.ctx.document.querySelectorAll;
  d.ctx.document.querySelectorAll = (s: string) => (s === ".license-note" ? [note] : all(s));
  await d.ctx.loadTeam();
  for (let i = 0; i < 5; i++) await settle();
  d.ctx.renderLicenseNotes();
  const text = (id: string) => (d.el(id).hidden ? null : d.el(id).textContent);
  return { ...d, text, will: (next: object) => { now = { body: next }; }, open: async () => { await d.ctx.openSettings("general", "license"); for (let i = 0; i < 5; i++) await settle(); } };
}

/** All of the page that license.js fills. */
const SAID = ["license-state", "license-detail", "license-deployment", "license-renew-last", "license-line-text", "team-add-license", "a-note-for-companies", "people-waiting-text"];

describe("who is shown what", () => {
  // Who uses it is looked at before the state: a wrong state for a family still shows nothing.
  it.each([
    ["family", "not_needed", [false, "", false], [false, "", false]],
    ["family", "frozen", [false, "", false], [false, "", false]],
    ["unsaid", "not_needed", [false, "", false], [false, "", false]],
    ["unsaid", "reminder", [false, "", true], [false, "", false]],
    ["unsaid", "frozen", [false, "", true], [false, "unsaid", false]],
    ["company", "not_needed", [true, "", false], [true, "", false]],
    ["company", "licensed", [true, "", false], [true, "", false]],
    ["company", "reminder", [true, "reminder", false], [true, "reminder", false]],
    ["company", "frozen", [true, "frozen", false], [true, "frozen", false]],
  ])("%s, %s", async (usedBy, state, forOwner, forAdmin) => {
    const d = await boot(FAMILY);
    const shows = (owner: boolean) => { const s = d.ctx.licenseShows({ usedBy, state }, owner); return [s.page, s.line, s.question]; };
    expect([shows(true), shows(false)]).toEqual([forOwner, forAdmin]);
  });

  it.each([["a family", FAMILY], ["who never chose, with 4", unsaid("not_needed")], ["who never chose, with 5", unsaid("reminder")], ["who never chose, after 30 days", unsaid("frozen")], ["who may not ask", { status: 403, body: { ok: false } }]])("%s reads no word of a license", async (_, answer) => {
    for (const locale of [undefined, "it"] as const) {
      const d = await boot(answer, { locale });
      await d.open();
      expect(d.el("general-lines").innerHTML).not.toContain("org-line-license");
      expect(d.el("license-line").hidden).toBe(true);
      expect(SAID.map((id) => d.el(id).textContent).join(" ")).not.toMatch(/licen[sz]/i);
    }
  });

  it("forgets it all when the person signs out", async () => {
    const d = await boot(company({ state: "licensed", license: yearly }));
    await d.open();
    d.el("license-text").value = "BL1.secret";
    d.ctx.forgetOrganization();
    expect(SAID.map((id) => d.el(id).textContent).join("")).toBe("");
    expect([d.el("license-text").value, d.el("license-line").hidden, d.el("who-uses").hidden]).toEqual(["", true, true]);
  });
});

describe("the page", () => {
  it.each([
    ["free", company({ people: 4 }), "Free while fewer than 5 people can sign in. Now: 4.", null, "Free"],
    ["yearly", company({ state: "licensed", license: yearly }), "Licensed to Example Company", "Yearly license, until March 1, 2028", "Licensed"],
    ["trial", company({ state: "licensed", license: { ...yearly, kind: "trial" } }), "Licensed to Example Company", "Trial license, until March 1, 2028", "Licensed"],
    ["lifetime", company({ state: "licensed", license: { ...yearly, kind: "lifetime", until: null } }), "Licensed to Example Company", "Lifetime license", "Licensed"],
    ["reminder", company({ state: "reminder", daysLeft: 1 }), "When 5 or more people of a company can sign in, it needs a license. Everything works for 1 more day.", null, "Needed in 1 day"],
    ["ended", company({ state: "reminder", daysLeft: 12, license: { ...yearly, ended: true } }), "The license ended on March 1, 2028. When 5 or more people of a company can sign in, it needs a license. Everything works for 12 more days.", null, "Needed in 12 days"],
    ["elsewhere", company({ state: "frozen", license: { ...yearly, for: OTHER, elsewhere: true } }), expect.stringMatching(/^When 5 or more .* nobody new can be added/), "This license is for another deployment (D-0000…3333). This one is D-7K3M…WZ5T. Write to licensing@brainlocker.dev.", "Needed"],
  ])("%s", async (_, answer, state, detail, line) => {
    const d = await boot(answer);
    await d.open();
    expect([d.text("license-state"), d.text("license-detail")]).toEqual([state, detail]);
    expect(d.el("general-lines").innerHTML).toMatch(new RegExp(`id="org-line-license"[^]*?>${line}</span>`));
    expect(d.text("license-deployment")).toBe(HERE);
    expect(d.el("org-page-license").hidden).toBe(false);
  });

  it("is Italian too", async () => {
    const d = await boot(company({ state: "reminder", daysLeft: 12, license: { ...yearly, ended: true } }), { locale: "it" });
    expect(d.text("license-state")).toBe("La licenza è finita il 1 marzo 2028. Quando 5 o più persone di un’azienda possono accedere, serve una licenza. Tutto funziona per altri 12 giorni.");
  });

  it("looks at a license first, saves only on the second press, and shows what is in it as text", async () => {
    const said = { ...yearly, to: EVIL };
    const d = await boot(company({ state: "frozen" }), { put: (r) => ({ body: r.body.check ? { ok: true, license: said, deployment: HERE } : company({ state: "licensed", license: said }) }) });
    await d.open();
    const puts = () => d.sent.filter((r) => r.method === "PUT").map((r) => r.body);
    d.el("license-text").value = "  BL1.a.b \n";
    await d.ctx.sendLicense(false);
    expect(puts()).toEqual([{ license: "BL1.a.b", check: true }]);
    expect([d.el("license-checked").hidden, d.el("license-check-row").hidden]).toEqual([false, true]);
    expect([d.el("license-checked-to").textContent, d.el("license-checked-kind").textContent]).toEqual([`Licensed to ${EVIL}`, "Yearly license, until March 1, 2028"]);
    await d.ctx.sendLicense(true);
    expect(puts()[1]).toEqual({ license: "BL1.a.b" });
    expect([d.text("license-state"), d.el("license-text").value, d.el("license-checked").hidden]).toEqual([`Licensed to ${EVIL}`, "", true]);
    expect(d.toasts.at(-1)!.message).toBe("License saved.");
    for (const id of [...SAID, "license-checked-to", "general-lines"]) expect(d.el(id).innerHTML ?? "").not.toContain("<img");
  });

  it("cancel, an empty field and leaving save nothing", async () => {
    const d = await boot(company(), { put: () => ({ body: { ok: true, license: yearly, deployment: HERE } }) });
    await d.open();
    await d.ctx.sendLicense(false);
    expect(d.text("license-error")).toBe("Paste the license text first.");
    d.el("license-text").value = "BL1.a.b";
    await d.ctx.sendLicense(false);
    d.ctx.cancelLicense();
    expect(d.el("license-checked").hidden).toBe(true);
    await d.ctx.sendLicense(true);
    d.ctx.closeOrgPage("general");
    expect(d.el("license-text").value).toBe("");
    expect(d.sent.filter((r) => r.method === "PUT" && !r.body.check)).toEqual([]);
  });

  it.each([
    [{ code: "license_elsewhere", error: "x", for: OTHER, here: HERE }, 409, "This license is for another deployment (D-0000…3333). This one is D-7K3M…WZ5T. Write to licensing@brainlocker.dev."],
    [{ code: "license_ended", error: "x", until: "2027-01-01" }, 409, "The license ended on January 1, 2027."],
    [{ code: "license_unreadable", error: "This is not a license." }, 400, "This is not a license."],
  ])("says why one does not count: %j", async (body, status, said) => {
    const d = await boot(company(), { put: () => ({ status, body: { ok: false, ...body } }) });
    await d.open();
    d.el("license-text").value = "BL1.a.b";
    await d.ctx.sendLicense(false);
    expect([d.text("license-error"), d.el("license-checked").hidden, d.el("license-text").value]).toEqual([said, true, "BL1.a.b"]);
  });

  it("an answer about a text that was changed meanwhile does not count", async () => {
    let d: Awaited<ReturnType<typeof boot>>;
    d = await boot(company(), { put: () => { d.el("license-text").value = "BL1.other"; return { body: { ok: true, license: yearly, deployment: HERE } }; } });
    await d.open();
    d.el("license-text").value = "BL1.a.b";
    await d.ctx.sendLicense(false);
    expect(d.el("license-checked").hidden).toBe(true);
  });

  it("saving one keeps what was typed meanwhile", async () => {
    let d: Awaited<ReturnType<typeof boot>>, saving = false;
    d = await boot(company(), { put: () => { if (saving) d.el("license-text").value = "BL1.other"; return { body: saving ? company({ state: "licensed", license: yearly }) : { ok: true, license: yearly, deployment: HERE } }; } });
    await d.open();
    d.el("license-text").value = "BL1.a.b";
    await d.ctx.sendLicense(false);
    saving = true;
    await d.ctx.sendLicense(true);
    expect(d.el("license-text").value).toBe("BL1.other");
  });
});

describe("Renew by itself", () => {
  const licensed = (more: object = {}, renew: object | null = null) => company({ state: "licensed", license: { ...yearly, ...more }, renew });
  it.each([
    ["yearly", licensed(), true], ["yearly that ended", licensed({ ended: true }), true], ["trial", licensed({ kind: "trial" }), false],
    ["lifetime", licensed({ kind: "lifetime", until: null }), false], ["elsewhere", licensed({ elsewhere: true, for: OTHER }), false], ["none", company(), false],
  ])("is offered, and off: %s, %s", async (_, answer, there) => {
    const d = await boot(answer);
    await d.open();
    expect([!d.el("license-renew").hidden, d.el("license-renew-on").checked, d.text("license-renew-last")]).toEqual([there, false, null]);
  });

  const at = Date.UTC(2028, 1, 17, 1);
  it.each([["on", null, null], ["none", "Asked on February 17, 2028: no newer license yet.", /^Richiesta il 17 febbraio 2028/], ["renewed", "Asked on February 17, 2028: the new license is entered.", /nuova licenza/],
    ["failed", "Asked on February 17, 2028: that did not work this time. Your license stays as it is.", /questa volta non ha funzionato/]] as const)("says how asking last went: %s", async (result, en, it) => {
    const d = await boot(licensed({}, { result, at }));
    expect([d.el("license-renew-on").checked, d.text("license-renew-last")]).toEqual([true, en]);
    if (it) expect((await boot(licensed({}, { result, at }), { locale: "it" })).text("license-renew-last")).toMatch(it);
  });

  it("is saved at once, both ways, and a line that is missing in the log is told", async () => {
    const d = await boot(licensed(), { put: (r) => ({ body: r.body.renew ? licensed({}, { result: "on", at }) : { ...licensed(), logged: false } }) });
    await d.open();
    await d.ctx.switchLicenseRenew(true);
    expect([d.el("license-renew-on").checked, d.el("license-renew-on").disabled, d.toasts.at(-1)!.message]).toEqual([true, false, d.ctx.t("settingsPanel.saved")]);
    await d.ctx.switchLicenseRenew(false);
    expect([d.el("license-renew-on").checked, d.toasts.at(-1)!.message]).toEqual([false, d.ctx.t("signInMethods.notLogged")]);
    expect(d.sent.filter((r) => r.method === "PUT").map((r) => r.body)).toEqual([{ renew: true }, { renew: false }]);
  });

  it("and a license text are saved one at a time, so that no older answer comes last", async () => {
    const d = await boot(licensed(), { put: () => ({ body: licensed({}, { result: "on", at }) }) });
    await d.open();
    d.el("license-text").value = "BL1.a.b.c";
    const first = d.ctx.switchLicenseRenew(true);
    expect(d.el("license-check").disabled).toBe(true);
    await d.ctx.sendLicense(false);
    await first;
    const second = d.ctx.sendLicense(false);
    expect(d.el("license-renew-on").disabled).toBe(true);
    await d.ctx.switchLicenseRenew(false);
    await second;
    expect(d.sent.filter((r) => r.method === "PUT").map((r) => Object.keys(r.body))).toEqual([["renew"], ["license", "check"]]);
    expect([d.el("license-check").disabled, d.el("license-renew-on").disabled]).toEqual([false, false]);
  });

  it("goes back when it was refused, and says why", async () => {
    const d = await boot(licensed(), { put: () => ({ status: 503, body: { ok: false, error: "Not now." } }) });
    await d.open();
    d.el("license-renew-on").checked = true;
    await d.ctx.switchLicenseRenew(true);
    expect([d.el("license-renew-on").checked, d.text("license-renew-error")]).toEqual([false, "Not now."]);
  });

  it("says beside the switch what is sent and to whom, and the button to buy knows the deployment", async () => {
    expect(HTML).toMatch(/id="license-renew-on"[^>]*aria-describedby="license-renew-about /);
    expect(HTML).toMatch(/id="license-renew-about"[^>]*>[^<]*sends the license text you have now to HodyLabs \(buy\.brainlocker\.dev\)/);
    const d = await boot(company());
    expect(d.el("license-buy").href).toBe(`https://buy.brainlocker.dev/?deployment=${HERE}`);
    d.ctx.forgetOrganization();
    expect(d.el("license-buy").href).toBe("https://buy.brainlocker.dev/");
  });

  it.each([["none", company(), false], ["trial", licensed({ kind: "trial" }), false], ["yearly", licensed(), true], ["lifetime", licensed({ kind: "lifetime", until: null }), true],
    ["yearly that ended", company({ state: "reminder", license: { ...yearly, ended: true }, daysLeft: 9 }), false]])("the button to buy is hidden beside a license that is paid: %s", async (_name, answer, hidden) => {
    const d = await boot(answer);
    await d.open();
    expect(d.el("license-buy").hidden).toBe(hidden);
  });
});

describe("Home", () => {
  // The line is the only reminder there is: nothing is sent by mail or push.
  it.each([["the owner", true], ["an admin", false]] as const)("tells %s from the first day to the last how many days are left", async (_who, owner) => {
    for (const [daysLeft, words] of [[30, /30 more days/], [1, /1 more day\b/]] as const) {
      const d = await boot(company({ state: "reminder", daysLeft }), { owner });
      expect(d.text("license-line-text")).toMatch(words);
      expect([d.el("license-line").hidden, d.el("license-line-open").hidden]).toEqual([false, false]);
    }
  });

  it("reminds an admin too, and once closed is quiet until tomorrow", async () => {
    const d = await boot(company({ state: "reminder", daysLeft: 12 }), { owner: false });
    expect(d.text("license-line-text")).toMatch(/12 more days/);
    expect([d.el("license-line").hidden, d.el("license-line-close").hidden]).toEqual([false, false]);
    d.ctx.closeLicenseLine();
    await d.ctx.loadLicense();
    expect(d.el("license-line").hidden).toBe(true);
    (d.local as Map<string, string>).set("bl-license-line-closed", "Mon Jan 01 2001");
    await d.ctx.loadLicense();
    expect(d.el("license-line").hidden).toBe(false);
    // What waits cannot be closed.
    d.ctx.closeLicenseLine();
    d.will(company({ state: "frozen" }));
    await d.ctx.loadLicense();
    expect([d.el("license-line").hidden, d.el("license-line-close").hidden]).toEqual([false, true]);
  });

  it.each([undefined, "it"] as const)("says from day 31 that the owner's answer is all it takes and a family pays nothing (%s)", async (locale) => {
    const free = locale ? /Per famiglia e amici è gratis|Basta la risposta: per famiglia e amici è gratis/ : /[Ff]or family and friends it is free/;
    const owner = await boot(unsaid("frozen"), { locale });
    expect(owner.el("who-uses-waits").hidden).toBe(false);
    const asked = owner.ctx.t("license.questionWaits");
    expect(asked).toMatch(locale ? /Basta la risposta/ : /That is all it takes/);
    if (!locale) expect(HTML).toContain(`id="who-uses-waits" data-i18n="license.questionWaits" hidden>${asked}<`);
    const admin = await boot(unsaid("frozen"), { owner: false, locale });
    const read = [admin.text("license-line-text"), admin.text("team-add-license")];
    for (const said of read) expect(said).toMatch(locale ? /il proprietario/ : /the owner says who uses/);
    for (const said of [asked, ...read]) {
      expect(said).toMatch(free);
      expect(said).not.toMatch(/licen[sz]|buy|compra/i);
    }
  });

  it.each(["family", "work"])("asks the owner who uses this, and saves %s", async (value) => {
    const d = await boot(unsaid("frozen"));
    expect([d.el("who-uses").hidden, d.el("who-uses-waits").hidden]).toEqual([false, false]);
    d.will(value === "family" ? FAMILY : company({ state: "frozen" }));
    await d.ctx.answerWhoUses(value);
    expect(d.sent.filter((r) => r.method === "PATCH").map((r) => r.body)).toEqual([{ LOCKER_WORDS: value }]);
    expect([d.el("who-uses").hidden, d.el("license-line").hidden]).toEqual([true, value === "family"]);
  });

  it("asks again when the answer was not saved", async () => {
    const d = await boot(unsaid("reminder"), { patch: { status: 503, body: { ok: false } } });
    expect(d.el("who-uses-waits").hidden).toBe(true);
    await d.ctx.answerWhoUses("family");
    expect([d.el("who-uses").hidden, d.el("who-uses-family").disabled]).toEqual([false, false]);
  });
});

describe("what waits", () => {
  it.each([
    [company({ state: "frozen" }), true, "Nobody new can be added without a license. Letting somebody back in works.", /^Without a license/],
    [unsaid("frozen"), true, "Nobody new can be added until the owner says who uses this Brain Locker, on Home. For family and friends it is free.", /^For companies\. The owner first/],
    [unsaid("not_needed"), false, null, /^For companies\. Turning this on sets/],
    [FAMILY, false, null, /^For companies\. A company is chosen/],
  ])("says so beside the button and on the pages for companies: %j", async (answer, waits, add, note) => {
    const d = await boot(answer);
    expect([d.el("team-add-btn").disabled, d.text("team-add-license")]).toEqual([waits, add]);
    expect(d.text("a-note-for-companies")).toMatch(note);
  });

  it("says nothing while all is well, or while it could not be read", async () => {
    for (const answer of [company({ state: "reminder", daysLeft: 3 }), company({ state: "licensed", license: yearly }), { status: 500, body: { ok: false } }]) {
      const d = await boot(answer);
      expect([d.el("team-add-btn").disabled, d.text("team-add-license"), d.text("a-note-for-companies")]).toEqual([false, null, null]);
    }
  });

  it("an admin lets in who waited, only once there is a license", async () => {
    const members = [{ userId: "u-1", name: "Olga", role: "admin", teamIds: [] }, { userId: "u-3", name: "Ida", role: "member", teamIds: [], suspended: true, waitsForLicense: true }];
    const d = await boot(company({ state: "frozen" }), { members });
    expect([d.text("people-waiting-text"), d.el("people-let-in").hidden]).toEqual(["1 person from your directory waits for a license.", true]);
    const page = () => { d.ctx.openPerson("u-3"); return d.el("people-one-body").innerHTML; };
    expect(page()).toContain("Waits for a license");
    expect(page()).not.toContain("person-restore");
    d.ctx.closePerson();
    d.will(company({ state: "licensed", license: yearly }));
    await d.ctx.loadLicense();
    expect(d.el("people-let-in").hidden).toBe(false);
    expect(page()).toMatch(/id="person-restore"[^]*?Let in/);
    d.ctx.closePerson();
    // The line of that person says so too, with the button in it.
    expect(d.el("team-list").innerHTML).toMatch(/id="person-line-u-3"[^]*?An admin can let them in[^]*?<\/button><button[^>]*id="person-let-in-u-3" aria-label="Let in: Ida"/);
    expect(d.el("team-list").innerHTML).not.toContain("Waits for a license");
    await d.ctx.setTeamSuspended("u-3", false);
    expect(d.sent.filter((r) => r.path === "/team/members/suspend").map((r) => r.body)).toEqual([{ id: "u-3", suspended: false }]);
    await d.ctx.letPeopleIn();
    expect(d.sent.filter((r) => r.path === "/team/members/let-in").map((r) => [r.method, r.body])).toEqual([["POST", {}]]);
  });
});

describe("the line of somebody who waits", () => {
  const members = [{ userId: "u-1", name: "Olga", role: "admin", teamIds: [] }, { userId: "u-3", name: EVIL, role: "member", teamIds: [], suspended: true, waitsForLicense: true }];
  // Not read is not the same as there: nobody may be told that they can let somebody in when that would be refused.
  it.each([["frozen", company({ state: "frozen", waits })], ["unread", { status: 500, body: { ok: false } }]])("has no button while the license is %s", async (_, answer) => {
    const list = (await boot(answer, { members })).el("team-list").innerHTML;
    expect(list).toContain("Waits for a license");
    expect(list).not.toMatch(/person-let-in|An admin can/);
  });
  it("is Italian too, and a name is text", async () => {
    const list = (await boot(company({ state: "licensed", license: yearly }), { members, locale: "it" })).el("team-list").innerHTML;
    expect(list).toMatch(/Un admin può farla entrare[^]*?id="person-let-in-u-3" aria-label="Fai entrare: /);
    // As an attribute it stays inside its quotes.
    expect(list.replace(/="[^"]*"/g, "")).not.toContain("<img");
  });
});

describe("the roles of somebody", () => {
  const members = [{ userId: "u-1", name: "Olga", role: "admin", teamIds: [] }, { userId: "u-3", name: "Ida", role: "member", teamIds: [] }];
  const picked = async (answer: object, locale?: "it") => {
    const d = await boot(answer, { members, locale });
    let asked: any;
    d.ctx.openDangerConfirm = (o: any) => { asked = o; };
    d.ctx.pickPersonRole("u-3");
    return asked.choices.options.map((o: any) => [o.value, !!o.off, o.note]);
  };
  it("say before one is picked that Auditor and People manager wait, and only while they do", async () => {
    for (const [locale, words, question] of [[undefined, /^Waits for a license\. ./, /^Waits until the owner says on Home/], ["it", /^Aspetta una licenza\. ./, /^Aspetta che il proprietario dica/]] as const) {
      const frozen = await picked(company({ state: "frozen", waits }), locale);
      expect(frozen).toEqual([["auditor", true, expect.stringMatching(words)], ["people", true, expect.stringMatching(words)], ["admin", false, expect.not.stringMatching(words)]]);
      const open = await picked(company({ state: "licensed", license: yearly }), locale);
      expect(open.map((o: any[]) => o[1])).toEqual([false, false, false]);
      expect(open.map((o: any[]) => o[2]).join()).not.toMatch(/licen[sz]/i);
      const unsure = await picked({ ...unsaid("frozen"), waits }, locale);
      expect(unsure[0]).toEqual(["auditor", true, expect.stringMatching(question)]);
      expect(JSON.stringify(unsure)).not.toMatch(/licen[sz]/i);
    }
  });
});

describe("the pages of features for companies while a license is missing", () => {
  const log = (over: object) => ({ id: "s1", kind: "splunk", name: "Logs", host: "logs.example.test", enabled: true, last_ok_at: 1, failing_since: null, error: null, ...over });
  const app = (name: string, rule: string) => ({ app: name, name, kind: "site", rule, people: 1, last_used_at: 1 });
  const group = (id: string, locker: object | null) => ({ id, name: id, people: 1, placed: 0, admins: [], locker });
  const secrets = (source: string, stale = false) => ({ settings: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"].map((name, i) => ({ name, source, stale: stale && i === 2 })) });
  const net = (on: boolean) => ({ can_change: true, on, networks: [{ range: "203.0.113.0/24", note: "" }], max: 50, suggested: null, off_by_cloudflare: false });
  const waitsHere = { id: "u-9", name: "Wanda", address: "w@example.test", seen: "x", groups: ["g"], since: "new", setBy: null };
  const none = {
    "/team/workspaces": { admin: true, teams: ["l-1", "l-2"].map((id) => ({ id, name: id, memberCount: 2, role: "owner", mode: "open" })) },
    "/settings/secrets": secrets("none"), "/settings/scim": { token: null, mayChange: true }, "/siem/streams": { streams: [] }, "/app-rules": { apps: [app("a.example", "allowed"), app("b.example", "allowed")] },
    "/networks": net(false), "/leavers": { available: true, on: false, can_change: true, kept: [] }, "/settings/scim/groups": { groups: [group("free", null), group("tied", { id: "l-1", name: "Shop" })], waiting: [waitsHere], mayChange: true },
    "/retention": { can_change: true, min_days: 30, max_days: 3650, wait_days: 7, lockers: [{ id: "l-1", name: "Shop", days: null, starts_at: null }, { id: "l-2", name: "Field", days: 90, starts_at: 1 }] },
  };
  const some = {
    ...none, "/settings/secrets": secrets("saved", true), "/settings/scim": { token: { createdAt: 1, lastUsedAt: 1 }, mayChange: true }, "/siem/streams": { streams: [log({}), log({ id: "s2", enabled: false })] },
    "/app-rules": { apps: [app("a.example", "allowed"), app("b.example", "blocked")] }, "/networks": net(true), "/leavers": { available: true, on: true, can_change: true, kept: [] },
  };
  /** The license is read last, as it can be in a browser: the pages are there before it. */
  async function pages(more: Record<string, object>, answer: object = company({ state: "frozen", waits })) {
    const d = await boot(company(), { more });
    d.run("AUTH_TOKEN = SESSION_AUTH"); // A token may not change "When somebody leaves".
    for (const section of ["security", "logs", "sign-in"]) { await d.ctx.openSettings(section); for (let i = 0; i < 4; i++) await settle(); }
    await d.ctx.loadSyncGroups();
    d.will(answer);
    await d.ctx.loadLicense();
    const off = (id: string) => d.el(id).disabled;
    const tag = (list: string, id: string) => new RegExp(`<(?:button|select)[^>]*id="${id}"[^>]*>`).exec(d.el(list).innerHTML)![0];
    const drawnOff = (list: string, id: string) => / disabled/.test(tag(list, id));
    return { ...d, off, tag, drawnOff };
  }
  const SWITCHES = ["settings-signin-save", "account-sync-create", "siem-new", "networks-on", "leavers-toggle"];

  it("has the buttons off that would turn something on, also when the license is read last", async () => {
    const d = await pages(none);
    expect(SWITCHES.map(d.off)).toEqual([true, true, true, true, true]);
    expect(["app-rule-0", "app-rule-1"].map((id) => d.drawnOff("app-rules-list", id))).toEqual([true, true]);
    expect([d.drawnOff("sync-groups-list", "sync-group-0"), d.drawnOff("sync-groups-list", "sync-group-1"), d.drawnOff("sync-waiting-list", "sync-waiting-0")]).toEqual([true, false, true]);
    // What takes away or changes stays.
    expect([d.off("network-new"), d.off("settings-google-save")]).toEqual([false, false]);
    expect(d.drawnOff("networks-list", "network-remove-0")).toBe(false);
    // Enter in a field saves without the button.
    for (const [name, value] of [["ISSUER", "https://id.example.test"], ["CLIENT_ID", "id"], ["CLIENT_SECRET", "s"]]) d.el(`settings-field-OIDC_${name}`).value = value;
    await d.ctx.saveSignInSetup();
    expect(d.sent.filter((r) => r.method === "PUT")).toEqual([]);
    // And with a license all of it is back.
    d.will(company({ state: "licensed", license: yearly }));
    await d.ctx.loadLicense();
    expect(SWITCHES.map(d.off)).toEqual([false, false, false, false, false]);
    await d.ctx.saveSignInSetup();
    expect(d.sent.filter((r) => r.method === "PUT")).toHaveLength(3);
    expect(d.el("app-rules-list").innerHTML + d.el("sync-groups-list").innerHTML + d.el("sync-waiting-list").innerHTML).not.toContain(" disabled");
  });

  it("leaves on what changes, repairs or ends something that is on", async () => {
    const d = await pages(some);
    expect(SWITCHES.map(d.off)).toEqual([false, false, false, false, false]);
    expect(["app-rule-0", "app-rule-1"].map((id) => d.drawnOff("app-rules-list", id))).toEqual([false, false]);
    expect(["siem-pause-s1", "siem-test-s1", "siem-remove-s1", "siem-pause-s2", "siem-remove-s2"].map((id) => d.drawnOff("siem-list", id))).toEqual([false, false, false, true, false]);
    // A linked group can only be let go of.
    const menu = /id="sync-group-1"[^]*?<\/select>/.exec(d.el("sync-groups-list").innerHTML)![0];
    expect(menu).toMatch(/<option value="">/);
    expect(menu).toMatch(/<option value="l-1" selected>/);
    expect(menu).toMatch(/<option value="l-2" disabled>/);
  });

  it("lets a set time be made longer or ended, and no shorter", async () => {
    const d = await pages(some);
    d.ctx.openRetentionForm(0);
    expect(d.off("retention-save")).toBe(true);
    d.ctx.openRetentionForm(1);
    const typed = (days: string) => { d.el("retention-days").value = days; d.ctx.changeRetentionDays(); return d.off("retention-save"); };
    expect([typed("90"), typed("120"), typed("60"), typed("")]).toEqual([false, false, true, false]);
    expect(d.off("retention-off")).toBe(false);
  });

  it("names the words above as the reason", async () => {
    const d = await pages({ ...none, "/siem/streams": some["/siem/streams"] });
    const notes = [...HTML.matchAll(/<p class="digest-note license-note" id="([^"]+)"/g)].map((m) => m[1]);
    expect(notes).toHaveLength(8);
    const reason = (html: string) => /aria-describedby="([^"]*)"/.exec(html)?.[1].split(" ")[0];
    const inPage = (id: string) => reason(new RegExp(`<[^>]*id="${id}"[^>]*>`).exec(HTML)![0]);
    const said = [...SWITCHES, "retention-save"].map(inPage).concat(reason(d.tag("app-rules-list", "app-rule-0")), reason(d.tag("sync-groups-list", "sync-group-0")), reason(d.tag("sync-waiting-list", "sync-waiting-0")), reason(d.tag("siem-list", "siem-pause-s2")));
    expect(new Set(said)).toEqual(new Set(notes));
  });

  it("changes nothing for a family or while nothing waits", async () => {
    for (const answer of [FAMILY, company({ state: "reminder", daysLeft: 3 }), unsaid("reminder")]) expect(SWITCHES.map((await pages(none, answer)).off)).toEqual([false, false, false, false, false]);
  });
});

describe("Used by", () => {
  const lockers = { ok: true, words: "work", unsaid: true, switches: { teams: { on: true, canChange: true }, company: { on: true, canChange: true } }, lockers: [{ id: "personal", kind: "personal", name: "", people: 1, open: true, canAdd: "yes" }], newGoesTo: { id: "personal", setBy: "none" } };
  it("says that nobody has said it yet", async () => {
    const d = await boot(unsaid("not_needed"), { lockers });
    await d.ctx.openSettings("teams");
    await settle();
    expect([d.el("settings-locker-words").value, d.el("settings-locker-words-unsaid").hidden, d.el("settings-locker-words-value").textContent]).toEqual(["", false, "Not said yet"]);
  });

  it("names what has to be turned off before it can be a family", async () => {
    const d = await boot(company(), { lockers, patch: { status: 409, body: { ok: false, code: "company_settings_on", error: "x", on: ["networks", "sso", "constructor"] } } });
    await d.ctx.openSettings("teams");
    const menu = d.el("settings-locker-words");
    menu.value = "family";
    await d.ctx.setLockerWords(menu);
    expect(d.toasts.at(-1)!.message).toBe("Turn these off first, they are for companies: Allowed networks, Single sign-on, constructor.");
  });
});

it("the x that closes the line goes away when it is hidden, whatever its class says", () => {
  expect(readFileSync(join(import.meta.dirname, "../../public/css/main.css"), "utf8")).toContain("#license-line [hidden], #people-waiting[hidden] { display: none; }");
});

it("adds no handler inside the page, and draws no HTML of its own", () => {
  const js = readFileSync(join(import.meta.dirname, "../../public/js/license.js"), "utf8");
  expect(js).not.toMatch(/innerHTML|insertAdjacentHTML|\son\w+=/);
  const tags = [...HTML.matchAll(/<[a-z0-9]+\b[^>]*\bid="(?:license-|who-uses|org-page-license|people-waiting|people-let-in|team-add-license)[^>]*>/g)].map((m) => m[0]);
  expect(tags.length).toBeGreaterThan(20);
  for (const tag of tags) expect(tag).not.toMatch(/\son\w+=/);
  // Each one that license.js listens to is on the page.
  const heard = [...js.matchAll(/^ {2}\['([\w-]+)', '(?:click|submit|input)'/gm)].map((m) => m[1]);
  expect(heard.length).toBe(9);
  for (const id of heard) expect(HTML).toContain(`id="${id}"`);
});
