/** Settings > Backup, Sign-in, General, Data and retention, Notifications: short lists, a page for each line (public/js/organization.js). */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

type Who = "owner" | "admin" | "member";
const DAY = 86_400_000;
const SSO = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"];
const saved = (names: string[], over = {}) => names.map((name) => ({ name, source: "saved", updatedAt: 1, ...over }));

async function boot(section: string, first: Who, o: { hash?: string; page?: string; locale?: "en" | "it"; settings?: any[]; keyMissing?: boolean; token?: string; handle?: (r: Sent) => Reply | undefined | Promise<Reply | undefined> } = {}) {
  let who = first;
  const d = await bootDashboard({
    locale: o.locale, hash: o.hash, stored: o.token ? { sb_url: ORIGIN, sb_token: o.token } : {}, // none: signed in with a passkey
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      const admin = who !== "member";
      if (r.path === "/sign-in/options") return { body: { passkeys: true } };
      if (r.path === "/settings/secrets") return admin ? { body: { ok: true, settings: o.settings ?? [], keyMissing: !!o.keyMissing } } : { status: 404, body: "Not found" };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", owner: who === "owner", settingsOwner: who === "owner" } } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: [{ id: "ws-shop", name: "Shop", memberCount: 4, role: "owner", mode: "open" }], admin } };
      if (r.path === "/export-tokens") return admin ? { body: { ok: true, tokens: [] } } : { status: 403, body: { ok: false } };
      if (r.path === "/script-keys") return { body: { ok: true, keys: [], can_change: true } };
      if (r.path === "/backup-storage") return { body: { ok: true, on: false } };
      if (r.path === "/sign-in/passkey/list") return { body: { ok: true, mayAdd: true, allowed: true, passkeys: [{ id: "k1", name: "Laptop", createdAt: 1, host: "brain.example" }] } };
      if (r.path === "/sign-in/apps") return { body: { ok: true, apps: [{ id: "a1", name: "Claude", site: "claude.ai", connectedAt: 1, approvedWith: "passkey" }], next: "" } };
      if (r.path === "/sign-in/token-status") return who === "owner" ? { body: { ok: true, tokenSignIn: "on", canTurnOff: true } } : { status: 403, body: {} };
      if (r.path === "/settings/scim") return admin ? { body: { ok: true, token: null, mayChange: who === "owner" } } : { status: 404, body: "Not found" };
      if (r.path === "/config") return { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, TOKEN_SIGN_IN: "on" } } };
      return { body: { ok: true } };
    },
  });
  const before = d.sent.length;
  if (!o.hash) void d.ctx.openSettings(section, o.page);
  await settle();
  await settle();
  return { ...d, become: (next: Who) => { who = next; }, asked: () => d.sent.slice(o.hash ? 0 : before).map((r) => `${r.method} ${r.path}`).sort() };
}

/** [name, state, whether the state is in the warning colour] of each line, in order. */
const lines = (d: any, section: string) => [...d.el(`${section}-lines`).innerHTML.matchAll(/id="org-line-([a-z-]+)"[^]*?category-name">([^<]*)<[^]*?summary( org-warn)?">([^<]*)</g)].map((m: any) => [m[1], m[4], ...(m[3] ? [true] : [])]);
const openPages = (d: any, section: string) => [...HTML.slice(HTML.indexOf(`id="settings-section-${section}"`)).split("</section>\n\n")[0].matchAll(/id="org-page-([a-z-]+)"/g)].map((m) => m[1]).filter((id) => !d.el(`org-page-${id}`).hidden);

it("every line has its page once, under its own section, with a heading that takes the focus", async () => {
  const d = await boot("backup", "owner");
  for (const { section, id, go } of d.run("ORG_PAGES.map(({ section, id, go }) => ({ section, id, go }))")) {
    // A line that leads to another section or page has none of its own, and leads to one that is there.
    if (go) {
      expect([id, HTML.includes(`id="org-page-${id}"`), HTML.includes(go[1] ? `id="org-page-${go[1]}"` : `id="settings-section-${go[0]}"`)]).toEqual([id, false, true]);
      continue;
    }
    const at = HTML.indexOf(`id="org-page-${id}"`);
    expect([id, HTML.split(`id="org-page-${id}"`).length, HTML.split(`id="org-title-${id}" tabindex="-1"`).length]).toEqual([id, 2, 2]);
    expect([id, at > HTML.indexOf(`id="${section}-page"`), HTML.lastIndexOf('id="settings-section-', at) === HTML.indexOf(`id="settings-section-${section}"`)]).toEqual([id, true, true]);
  }
  const ids = [...HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
});

describe("Backup", () => {
  const token = (over = {}) => ({ id: "x1", name: "Nightly", teams: [], createdAt: 1, lastUsedAt: null, revokedAt: null, ...over });
  const key = (over = {}) => ({ id: "k1", name: "Copier", scopes: ["read"], locker: "personal", mine: true, createdAt: 1, expiresAt: Date.now() + DAY, lastUsedAt: null, revokedAt: null, ...over });
  const answers = (tokens: any[], keys: any[]) => (r: Sent) =>
    r.method !== "GET" ? undefined : r.path === "/export-tokens" ? { body: { ok: true, tokens } } : r.path === "/script-keys" ? { body: { ok: true, keys, can_change: true } } : undefined;

  it("everybody has the list; the line to one's own storage is for the owner and admins; no request more than before", async () => {
    const all = ["export", "restore", "storage", "git", "cloudflare", "keys"];
    const asks = ["GET /export-tokens", "GET /patterns", "GET /script-keys", "GET /settings/secrets", "GET /stats"];
    for (const [who, more] of [["owner", ["GET /backup-storage", "GET /migration/status", "GET /team/me"]], ["admin", ["GET /backup-storage", "GET /team/me"]], ["member", []]] as [Who, string[]][]) {
      const d = await boot("backup", who);
      expect([who, lines(d, "backup").map((l) => l[0])]).toEqual([who, who === "member" ? all.filter((id) => id !== "storage") : all]);
      expect([who, d.asked()]).toEqual([who, [...asks, ...more].sort()]);
      expect([d.el("backup-list").hidden, d.el("backup-page").hidden]).toEqual([false, true]);
    }
  });

  it("says in the line what is known, and what could not be read", async () => {
    const of = async (handle: any) => Object.fromEntries(lines(await boot("backup", "owner", { handle }), "backup").map(([id, ...state]) => [id, state]));
    expect(await of(answers([], []))).toMatchObject({ export: [""], restore: [""], git: ["Off"], cloudflare: [""], keys: [""] });
    expect(await of(answers([token(), token({ id: "x2", revokedAt: 5, lastUsedAt: 5 })], [key(), key({ id: "k2", revokedAt: 5 }), key({ id: "k3", expiresAt: 5 })]))).toMatchObject({ git: ["Never used"], keys: ["1 key"] });
    expect(await of(answers([token({ lastUsedAt: Date.UTC(2026, 11, 3, 12) })], [key(), key({ id: "k2" })]))).toMatchObject({ git: ["Last used Dec 3"], keys: ["2 keys"] });
    expect(await of((r: Sent) => (["/export-tokens", "/script-keys"].includes(r.path) ? { status: 500, body: {} } : undefined))).toMatchObject({ git: ["Could not be read", true], keys: ["Could not be read", true] });
    expect(lines(await boot("backup", "member"), "backup").find((l) => l[0] === "git")).toEqual(["git", ""]);
  });

  it("the lines are there before it is known who this is", async () => {
    const d = await boot("backup", "owner", { handle: (r) => (r.path === "/settings/secrets" ? new Promise<Reply>(() => {}) : undefined) });
    expect(lines(d, "backup").map((l) => l[0])).toEqual(["export", "restore", "git", "cloudflare", "keys"]);
    expect(d.ctx.openOrgPage("backup", "export")).toBe(true);
  });

  it("a link opens a page for a member too, once, and not one that is not theirs", async () => {
    const d = await boot("backup", "member", { hash: "#settings/backup/export" });
    expect([openPages(d, "backup"), d.el("org-title-export").focused, d.el("backup-list").hidden]).toEqual([["export"], 1, true]);
    expect(openPages(await boot("backup", "member", { hash: "#settings/backup/storage" }), "backup")).toEqual([]);
    expect(openPages(await boot("backup", "owner", { page: "keys" }), "backup")).toEqual(["keys"]);
    expect(HTML).toContain(`data-onclick="openSettings('backup', 'export')" data-i18n="automaticUpdates.backupFirst"`);
  });

  it("a link that needs to know who this is does not take over a page opened meanwhile", async () => {
    let known: (r: Reply) => void = () => {};
    const d = await boot("backup", "owner", { page: "storage", handle: (r) => (r.path === "/settings/secrets" ? new Promise<Reply>((done) => { known = done; }) : undefined) });
    d.ctx.openOrgPage("backup", "keys");
    known({ body: { ok: true, settings: [] } });
    await settle();
    await settle();
    expect(openPages(d, "backup")).toEqual(["keys"]);
  });

  it.each([
    ["backup", "git", "showBackupToken('sbx_1', 'Nightly')", "copyBackupToken()"],
    ["keys", "keys", "showScriptKey('sbk_1', 'Copier')", "copyScriptKey()"],
  ])("a new one in %s goes from the screen when its page is left, with what was typed", async (part, page, show, copy) => {
    const copied: string[] = [];
    const d = await boot("backup", "owner", { page });
    d.ctx.navigator.clipboard.writeText = (s: string) => void copied.push(s);
    d.run(show);
    d.el(`settings-${part}-name`).value = "typed";
    expect(d.el(`settings-${part}-value`).textContent).toMatch(/^sb/);
    d.ctx.closeOrgPage("backup");
    d.run(copy);
    expect([d.el(`settings-${part}-value`).textContent, d.el(`settings-${part}-reveal`).hidden, d.el(`settings-${part}-new`).hidden, copied, d.el(`org-line-${page}`).focused]).toEqual(["", true, true, [], 1]);
  });

  it("a token or key that is made after its page was left is ended, unseen", async () => {
    for (const [make, path, body, value] of [
      ["createBackupToken", "/export-tokens", { ok: true, id: "n1", token: "sbx_1", name: "N" }, "settings-backup-value"],
      ["createScriptKey", "/script-keys", { ok: true, id: "n1", key: "sbk_1", name: "N" }, "settings-keys-value"],
    ] as const) {
      let done: (r: Reply) => void = () => {};
      const d = await boot("backup", "owner", { page: make === "createBackupToken" ? "git" : "keys", handle: (r) => (r.method === "POST" && r.path === path ? new Promise<Reply>((ok) => { done = ok; }) : undefined) });
      d.el("settings-backup-name").value = d.el("settings-keys-name").value = "N";
      for (const id of ["settings-backup-teams", "settings-keys-scopes"]) d.el(id).querySelectorAll = () => [{ checked: true, value: "read" }];
      const making = d.ctx[make]();
      await settle();
      d.ctx.closeOrgPage("backup");
      done({ status: 201, body });
      await making;
      expect([d.el(value).textContent, d.sent.at(-1)?.path, d.sent.at(-1)?.body]).toEqual(["", `${path}/revoke`, { id: "n1" }]);
    }
  });

  it("nothing of it stays for the next person, who may be a member", async () => {
    const d = await boot("backup", "owner", { handle: answers([token()], [key()]) });
    d.ctx.openOrgPage("backup", "storage");
    d.ctx.forgetOrganization();
    expect([lines(d, "backup"), d.el("settings-backup-tokens").innerHTML, d.el("settings-keys-list").innerHTML, openPages(d, "backup")]).toEqual([[], "", "", []]);
  });

  it("an admin who is one no longer is taken back to the list", async () => {
    const d = await boot("backup", "admin", { page: "storage" });
    expect(openPages(d, "backup")).toEqual(["storage"]);
    d.become("member");
    await d.ctx.loadSettingsStatus();
    expect([openPages(d, "backup"), d.el("backup-list").hidden]).toEqual([[], false]);
  });

  it("keeps every sentence that saves notes or keeps a file private, each on its own page", () => {
    const page = (id: string) => HTML.slice(HTML.indexOf(`id="org-page-${id}"`)).split('id="org-page-')[1];
    for (const [id, ...keys] of [
      ["export", "backupAbout", "backupFiles", "backupContents"], ["restore", "backupRestoreNote", "backupHelp"], ["cloudflare", "backupCloudflareNote", "backupHelp"],
      ["git", "backupDailyAbout", "backupStep1", "backupStep2", "backupStep3", "backupTechNote", "tokenWarning"], ["keys", "keysAbout", "keyWarning", "keySignIn"],
    ]) for (const k of keys) expect([id, k, page(id).includes(`data-i18n="settingsPage.${k}"`)]).toEqual([id, k, true]);
    expect(page("storage")).toContain('id="backup-owner-note"');
  });

  it("in Italian too", async () => {
    const d = await boot("backup", "owner", { locale: "it", handle: answers([token()], [key()]) });
    expect(d.el("backup-lines").innerHTML).toMatch(/Scarica tutto<[^]*Una copia giornaliera in git<[^]*Mai usato[^]*Indietro nel tempo con Cloudflare<[^]*1 chiave</);
  });
});

describe("Sign-in", () => {
  const on = (path: string, body: object) => (r: Sent) => (r.method === "GET" && r.path === path ? { body: { ok: true, ...body } } : undefined);
  const config = (over: object) => on("/config", { config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, TOKEN_SIGN_IN: "on", ...over } });
  const scim = (token: object | null) => on("/settings/scim", { token, mayChange: true });
  const state = async (id: string, o: object = {}, who: Who = "owner") => lines(await boot("sign-in", who, o), "sign-in").find((l) => l[0] === id)?.slice(1);

  it("everybody has their passkeys and AI apps, the owner and admins the rest; one request for each part and no more", async () => {
    const asks = ["GET /patterns", "GET /settings/secrets", "GET /sign-in/apps", "GET /sign-in/codes", "GET /sign-in/passkey/list", "GET /stats"];
    const setup = ["GET /config", "GET /settings/scim", "GET /sign-in/methods", "GET /team/me"];
    for (const [who, ids, more] of [["owner", ["tokens", "sso", "google", "sync"], [...setup, "GET /migration/status", "GET /sign-in/token-status"]], ["admin", ["tokens", "sso", "google", "sync"], setup], ["member", [], []]] as [Who, string[], string[]][]) {
      const d = await boot("sign-in", who);
      expect([who, lines(d, "sign-in").map((l) => l[0])]).toEqual([who, ["passkeys", "ai-apps", ...ids]]);
      expect([who, d.asked()]).toEqual([who, [...asks, ...more].sort()]);
      expect([d.el("sign-in-list").hidden, d.el("sign-in-page").hidden, d.el("settings-signin-member").hidden]).toEqual([false, true, who !== "member"]);
    }
  });

  it("counts passkeys and apps, and says when they could not be read", async () => {
    expect([await state("passkeys"), await state("ai-apps")]).toEqual([["1"], ["1"]]);
    const down = { handle: (r: Sent) => (r.path.startsWith("/sign-in/") && r.path !== "/sign-in/options" ? { status: 500, body: {} } : undefined) };
    for (const id of ["passkeys", "ai-apps", "tokens"]) expect([id, await state(id, down)]).toEqual([id, ["Could not be read", true]]);
    expect(await state("ai-apps", { token: "a-token" })).toEqual([""]);
  });

  it("token sign-in: on or off, a setup code to look at first, and no line without the switch", async () => {
    const status = (body: object) => ({ handle: on("/sign-in/token-status", { tokenSignIn: "on", canTurnOff: true, ...body }) });
    expect(await state("tokens")).toEqual(["On"]);
    expect(await state("tokens", {}, "admin")).toEqual(["On"]);
    expect(await state("tokens", { handle: (r: Sent) => status({ tokenSignIn: "off" }).handle(r) ?? config({ TOKEN_SIGN_IN: "off" })(r) })).toEqual(["Off"]);
    expect(await state("tokens", status({ setupCodeUnused: true }))).toEqual(["Check the setup code", true]);
    expect(await state("tokens", status({ tokenShort: true }))).toEqual(["Can be guessed", true]);
    expect(await state("tokens", status({ tokenSignIn: "off", secretChangedWhileOff: true }))).toEqual(["Off, secret changed"]);
    expect(await state("tokens", status({ setupCodeNotKept: true }))).toEqual(["Check the setup code", true]);
    expect(await state("tokens", { handle: (r: Sent) => (r.path === "/sign-in/token-status" ? { status: 404, body: "Not found" } : undefined) })).toBeUndefined();
  });

  it("single sign-on: off, set up, or what is wrong with it", async () => {
    expect(await state("sso")).toEqual(["Off"]);
    expect(await state("sso", { settings: saved(SSO) })).toEqual(["Set up"]);
    expect(await state("sso", { settings: saved(SSO.slice(1)) })).toEqual(["Not complete", true]);
    expect(await state("sso", { settings: saved(SSO, { stale: true }) })).toEqual(["Not complete", true]);
    expect(await state("sso", { settings: saved(SSO, { unavailable: true }) })).toEqual(["Could not be read", true]);
  });

  it("account sync: off, waiting, on or unread, with directory groups only while there is a token", async () => {
    expect([await state("sync"), await state("groups")]).toEqual([["Off"], undefined]);
    expect(await state("sync", { handle: scim({ createdAt: 1, lastUsedAt: null }) })).toEqual(["Never used"]);
    const live = { handle: scim({ createdAt: 1, lastUsedAt: 2 }) };
    expect([await state("sync", live), (await state("groups", live))?.length]).toEqual([["On"], 2]);
    expect(await state("sync", { handle: (r: Sent) => (r.path === "/settings/scim" ? { status: 500, body: {} } : undefined) })).toEqual(["Could not be read", true]);
  });

  it("the rules: a line while one can be set or is on, in the warning colour when it does not hold", async () => {
    expect(await state("rules")).toBeUndefined();
    expect(await state("rules", { handle: config({ MAX_SIGN_IN_AGE_DAYS: 30 }) })).toEqual(["30 days"]);
    expect(await state("rules", { handle: config({ REQUIRE_SSO: "on" }) })).toEqual(["Not working", true]);
    expect(await state("rules", { handle: config({ REQUIRE_SSO: null }) })).toEqual(["Could not be read", true]);
    const d = await boot("sign-in", "owner", { handle: config({ REQUIRE_SSO: "on" }), page: "rules" });
    expect([openPages(d, "sign-in"), d.el("team-require-sso-broken").style.display]).toEqual([["rules"], ""]);
    d.run("SINGLE_SIGN_ON = true; renderOrgLists()");
    expect(lines(d, "sign-in").at(-1)).toEqual(["rules", "Single sign-on required"]);
  });

  it("a link opens each page for whoever has it, with the focus on its heading, and the list for anybody else", async () => {
    for (const page of ["passkeys", "ai-apps", "tokens", "sso", "google", "sync"]) {
      const d = await boot("", "owner", { hash: `#settings/sign-in/${page}` });
      expect([openPages(d, "sign-in"), d.el(`org-title-${page}`).focused]).toEqual([[page], 1]);
      const own = page === "passkeys" || page === "ai-apps";
      expect([page, openPages(await boot("sign-in", "member", { page }), "sign-in")]).toEqual([page, own ? [page] : []]);
    }
    expect(HTML).toContain(`data-onclick="openSettings('sign-in', 'passkeys')" data-i18n="family.addPasskey"`);
  });

  it("Reset saved keys stands above the list, for the owner, and only while the key is known to be gone", async () => {
    const list = HTML.slice(HTML.indexOf('id="sign-in-list"'), HTML.indexOf('id="sign-in-page"'));
    expect([list.includes('data-onclick="resetSettingsKeys()"'), list.includes('data-i18n="settingsPage.keyMissing"')]).toEqual([true, true]);
    const d = await boot("sign-in", "owner", { keyMissing: true });
    expect(d.el("settings-key-reset").hidden).toBe(false);
    expect((await boot("sign-in", "admin", { keyMissing: true })).el("settings-key-reset").hidden).toBe(true);
    d.become("member");
    await d.ctx.loadSettingsStatus();
    expect(d.el("settings-key-reset").hidden).toBe(true);
  });

  it("leaving a page drops what was typed and a token shown once, and gives the focus back to its line", async () => {
    const d = await boot("sign-in", "owner", { page: "sso" });
    d.el("settings-field-OIDC_CLIENT_SECRET").value = "typed";
    d.ctx.closeOrgPage("sign-in");
    expect([d.el("settings-field-OIDC_CLIENT_SECRET").value, d.el("org-line-sso").focused]).toEqual(["", 1]);
    d.ctx.openOrgPage("sign-in", "sync");
    d.run("accountSyncToken = 'sbs_x'; renderAccountSync()");
    expect(d.el("account-sync-token").textContent).toBe("sbs_x");
    d.ctx.closeOrgPage("sign-in");
    expect([d.el("account-sync-token").textContent, d.el("account-sync-reveal").hidden]).toEqual(["", true]);
  });

  it("saving the three values does not leave the page or lose its place", async () => {
    const d = await boot("sign-in", "owner", { page: "sso", handle: (r) => (r.method === "PUT" ? { body: { ok: true, settings: saved(SSO) } } : undefined) });
    SSO.forEach((name, i) => { d.el(`settings-field-${name}`).value = ["https://id.example", "client", "secret"][i]; });
    await d.ctx.saveSignInSetup();
    expect([openPages(d, "sign-in"), lines(d, "sign-in").find((l) => l[0] === "sso")]).toEqual([["sso"], ["sso", "Set up"]]);
  });

  it("nothing of it stays for the next person, also not an answer that comes late", async () => {
    const d = await boot("sign-in", "owner", { page: "passkeys" });
    d.run("fetch = (f => (url, o) => String(url).includes('/sign-in/passkey/list') ? new Promise((ok) => { globalThis.late = ok }) : f(url, o))(fetch)");
    void d.ctx.loadPasskeys();
    d.ctx.forgetOrganization();
    d.run("late({ ok: true, status: 200, json: async () => ({ ok: true, passkeys: [{ id: 'k', name: 'Hers', createdAt: 1, host: 'x' }] }) })");
    await settle();
    expect([lines(d, "sign-in"), openPages(d, "sign-in"), d.el("settings-passkeys-list").innerHTML, d.el("settings-ai-apps-list").innerHTML]).toEqual([[], [], "", ""]);
    expect(d.run("[passkeyState, aiApps, tokenStatus, accountSyncState, teamSignInSettings].every((x) => x == null)")).toBe(true);
  });

  it("the owner note stands on the page it is about", () => {
    const page = (id: string) => HTML.slice(HTML.indexOf(`id="org-page-${id}"`)).split('id="org-page-')[1];
    for (const [id, note] of [["sso", "settings-signin-readonly"], ["sync", "account-sync-readonly"], ["groups", "sign-in-owner-note"]]) expect([id, page(id).includes(`id="${note}"`)]).toEqual([id, true]);
  });

  it("in Italian too", async () => {
    const d = await boot("sign-in", "owner", { locale: "it", settings: saved(SSO.slice(1)) });
    expect(d.el("sign-in-lines").innerHTML).toMatch(/Accesso con token<[^]*Attivo<[^]*Incompleto</);
  });
});

describe("General", () => {
  const updates = (o: { on?: boolean; latest?: string; status?: number } = {}) => (r: Sent): Reply | undefined =>
    r.path === "/automatic-updates/status" ? { status: o.status ?? 200, body: { ok: true, on: !!o.on, lastAsked: null, copy: "me/brain", added: true } }
      : r.path === "/health" ? { body: { ok: true, product_version: "0.4.0.4.2.4" } }
      : r.url.startsWith("https://raw.githubusercontent.com/") ? (o.latest ? { body: `const SB_VERSION = "4.2.4";\nconst BRAINLOCKER_VERSION = "${o.latest}";` } : { status: 503, body: "" }) : undefined;

  it("the line says that an update is ready, or the version and whether updates are automatic", async () => {
    const line = async (o: Parameters<typeof updates>[0], locale?: "it") => lines(await boot("general", "owner", { handle: updates(o), locale }), "general");
    expect(await line({ latest: "0.4.0" })).toEqual([["updates", "0.4.0, automatic off"]]);
    expect(await line({ latest: "0.4.0", on: true })).toEqual([["updates", "0.4.0, automatic on"]]);
    expect(await line({ latest: "0.5.0", on: true })).toEqual([["updates", "Update ready", true]]);
    expect(await line({ latest: "0.5.0" }, "it")).toEqual([["updates", "Aggiornamento pronto", true]]);
    // Not knowing whether a newer one is out is no news.
    expect(await line({})).toEqual([["updates", "0.4.0, automatic off"]]);
    expect(await line({ status: 500 })).toEqual([["updates", "Could not be read", true]]);
    expect(await line({ status: 403 })).toEqual([]);
  });

  it("everybody finds the version and the source code, one step from the page", async () => {
    const d = await boot("general", "member", { page: "about", handle: updates({ status: 403 }) });
    expect([openPages(d, "general"), d.el("org-title-about").focused, d.el("general-list").hidden]).toEqual([["about"], 1, true]);
    d.ctx.closeOrgPage("general");
    expect([openPages(d, "general"), d.el("org-line-about").focused]).toEqual([[], 1]);
    expect(HTML).toContain('data-i18n="menu.aboutLine">About and source code<');
  });

  it("a link opens Updates for the owner before GitHub has answered, and leaves anybody else at the list", async () => {
    const waits = (r: Sent) => (r.url.startsWith("https://raw.") ? new Promise<Reply>(() => {}) : updates()(r));
    const d = await boot("general", "owner", { hash: "#settings/general/updates", handle: waits });
    expect([openPages(d, "general"), d.el("org-title-updates").focused]).toEqual([["updates"], 1]);
    expect(openPages(await boot("general", "member", { hash: "#settings/general/updates", handle: updates({ status: 403 }) }), "general")).toEqual([]);
    expect(openPages(await boot("general", "owner", { hash: "#settings/general", handle: updates() }), "general")).toEqual([]);
  });

  it("nothing of it stays for the next person, also not a late answer", async () => {
    const d = await boot("general", "owner", { page: "updates", handle: updates({ latest: "0.5.0" }) });
    d.el("update-copy-address").value = "https://github.com/me/brain";
    const late = d.ctx.loadAutomaticUpdates();
    d.ctx.forgetOrganization();
    await late;
    await settle();
    expect([lines(d, "general"), openPages(d, "general"), d.el("update-copy-address").value, d.el("update-copy-name").textContent, d.el("update-ready").hidden, d.run("[automaticUpdates, updateIsReady]")]).toEqual([[], [], "", "", true, [undefined, false]]);
  });
});

describe("Data and retention", () => {
  const usage = (over = {}) => ({ limit: 8000, resets_at: "2026-12-24T00:00:00.000Z", free_daily: 10_000, today: { total: 1234, by_job: {}, extra_usd: 0 }, last_7: { total: 1, per_day: 1, by_job: {} }, last_30: { total: 1, per_day: 1, by_job: {} }, ...over });
  const jobs = { search: 0, ranking: 0, sorting: 0, insights: 0, chat: 0 };
  const answers = (o: { usage?: any; days?: number } = {}) => (r: Sent): Reply | undefined => {
    if (r.path === "/config") return { body: { ok: true, config: { TRASH_RETENTION_DAYS: o.days ?? 14, VERSION_KEEP: 20, AI_DAILY_LIMIT: "on", AI_DAILY_LIMIT_NEURONS: 8000 } } };
    if (r.path === "/ai-usage") {
      const u = o.usage ?? usage();
      return u === 500 ? { status: 500, body: {} } : { body: { ...u, today: { ...u.today, by_job: jobs }, last_7: { ...u.last_7, by_job: jobs }, last_30: { ...u.last_30, by_job: jobs } } };
    }
    if (r.path === "/retention") return { body: { ok: true, min_days: 30, max_days: 3650, wait_days: 7, lockers: [{ id: "ws-shop", name: "Shop", days: 365, starts_at: 1 }] } };
    return undefined;
  };

  it("has a line for each, and only the owner and admins see the one for the set time", async () => {
    for (const who of ["owner", "admin", "member"] as Who[]) {
      const d = await boot("data", who, { handle: answers() });
      expect([who, lines(d, "data")]).toEqual([who, [
        ["history", "14 days"], ["ai-use", "1,234 of 8,000 today"], ...(who === "member" ? [] : [["data-retention", "1 locker"]]), ["data-backup", "Download or restore"],
      ]]);
      expect([who, d.asked().includes("GET /retention")]).toEqual([who, who !== "member"]);
    }
  });

  it("says when the AI limit is reached, when there is none, and when it could not be read", async () => {
    const ai = async (u: any) => lines(await boot("data", "owner", { handle: answers({ usage: u }) }), "data").find((l) => l[0] === "ai-use");
    expect(await ai(usage({ today: { total: 8000, extra_usd: 0 } }))).toEqual(["ai-use", "8,000 of 8,000 today", true]);
    expect(await ai(usage({ limit: 0 }))).toEqual(["ai-use", "1,234 units today"]);
    expect(await ai(500)).toEqual(["ai-use", "Could not be read", true]);
  });

  it("the line follows a change of how long the trash keeps notes", async () => {
    const d = await boot("data", "owner", { page: "history", handle: answers() });
    expect(openPages(d, "data")).toEqual(["history"]);
    d.el("setting-trash-retention").value = "30";
    await d.ctx.onSettingChange("setting-trash-retention", "TRASH_RETENTION_DAYS");
    d.ctx.closeOrgPage("data");
    expect([lines(d, "data")[0], d.el("org-line-history").focused]).toEqual([["history", "30 days"], 1]);
  });

  it("the lines for the set time and for backups lead to the page that has it", async () => {
    const d = await boot("data", "owner", { handle: answers() });
    const click = (id: string) => d.run(d.el("data-lines").innerHTML.match(new RegExp(`id="org-line-${id}" data-onclick="([^"]+)"`))![1]);
    void click("data-retention");
    await settle();
    await settle();
    expect([d.el("settings-section-security").hidden, openPages(d, "security")]).toEqual([false, ["retention"]]);
    void click("data-backup");
    await settle();
    expect([d.el("settings-section-backup").hidden, openPages(d, "backup")]).toEqual([false, []]);
    expect(d.ctx.openOrgPage("data", "data-backup")).toBe(false);
  });

  it("the older ways in still work: #settings/data at the list, openSettingsSheet at the trash", async () => {
    expect(openPages(await boot("data", "member", { hash: "#settings/data", handle: answers() }), "data")).toEqual([]);
    const d = await boot("general", "member", { handle: answers() });
    void d.ctx.openSettingsSheet();
    await settle();
    expect(openPages(d, "data")).toEqual(["history"]);
  });
});

describe("Notifications", () => {
  const email = (provider: string, from = "Brain <brain@example.com>", missing = {}) => (r: Sent): Reply | undefined =>
    r.path === "/config" ? { body: { ok: true, config: { EMAIL_PROVIDER: provider, EMAIL_FROM: from } } } : r.path === "/notifications/email" ? { body: { ok: true, missing } } : undefined;

  it("email is a line for the owner and admins, with the provider or what is wrong", async () => {
    const line = async (handle: any, settings: any[] = [], who: Who = "owner") => lines(await boot("notifications", who, { handle, settings }), "notifications");
    expect(await line(email("off"))).toEqual([["email", "Off"]]);
    expect(await line(email("resend"), saved(["RESEND_API_KEY"]), "admin")).toEqual([["email", "Resend"]]);
    expect(await line(email("resend"))).toEqual([["email", "Resend, not finished", true]]);
    expect(await line(email("cloudflare", "", { cloudflare: "EMAIL" }))).toEqual([["email", "Cloudflare, not finished", true]]);
    expect(await line((r: Sent) => (r.path === "/notifications/email" ? Promise.reject(new Error("offline")) : undefined))).toEqual([["email", "Could not be read", true]]);
    expect(await line(email("resend"), [], "member")).toEqual([]);
  });

  it("a link opens it for the owner, not for a member, and it does not stay for the next person", async () => {
    const d = await boot("notifications", "owner", { hash: "#settings/notifications/email", handle: email("resend"), settings: saved(["RESEND_API_KEY"]) });
    expect([openPages(d, "notifications"), d.el("email-from").value]).toEqual([["email"], "Brain <brain@example.com>"]);
    const late = d.ctx.loadEmailSettings();
    d.ctx.forgetOrganization();
    await late;
    expect([lines(d, "notifications"), openPages(d, "notifications"), d.el("email-from").value, d.run("emailSettings.from")]).toEqual([[], [], "", ""]);
    expect(openPages(await boot("notifications", "member", { hash: "#settings/notifications/email" }), "notifications")).toEqual([]);
  });
});
