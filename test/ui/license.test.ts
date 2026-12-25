/** Who uses this Brain Locker, and the license of a company (public/js/license.js). The answers have the shapes of src/license/routes.ts. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const HERE = "D-7K3M9Q2XABCDWZ5T";
const OTHER = "D-0000111122223333";
const EVIL = `<img src=x onerror="alert(1)">'"`;
const yearly = { id: "L-1", kind: "yearly", for: HERE, to: "Example Company", from: "2027-03-01", until: "2028-03-01", ended: false, elsewhere: false };
const company = (more: object = {}) => ({ ok: true, state: "not_needed", usedBy: "company", people: 5, freeBelow: 5, daysLeft: null, clockWrong: false, license: null, deployment: HERE, ...more });
const FAMILY = { ok: true, state: "not_needed", usedBy: "family" };
const unsaid = (state: string) => ({ ok: true, state, usedBy: "unsaid", ...(state !== "not_needed" && { people: 5, daysLeft: state === "reminder" ? 12 : null }) });

async function boot(answer: object | Reply, o: { owner?: boolean; locale?: "it"; members?: object[]; put?: (r: Sent) => Reply; patch?: Reply; lockers?: object } = {}) {
  const owner = o.owner ?? true;
  let now: Reply = "status" in answer ? answer as Reply : { body: answer };
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path === "/license") return r.method === "PUT" ? o.put!(r) : now;
      if (r.path === "/team/members" && r.method === "GET") return { body: { ok: true, you: owner ? "u-1" : "u-2", ownerId: "u-1", members: o.members ?? [{ userId: "u-1", name: "Olga", role: "admin", teamIds: [] }] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: owner ? "u-1" : "u-2", name: "Olga", settingsOwner: owner, can: ["run"] } } };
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
const SAID = ["license-state", "license-detail", "license-deployment", "license-line-text", "team-add-license", "a-note-for-companies", "people-waiting-text"];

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
    await d.ctx.letPeopleIn();
    expect(d.sent.filter((r) => r.path === "/team/members/let-in").map((r) => [r.method, r.body])).toEqual([["POST", {}]]);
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
