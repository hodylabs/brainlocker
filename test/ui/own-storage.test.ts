/** Settings > Backup > Backup to your own storage (public/js/own-storage.js): the owner changes it, admins read it, members do not see it. */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

type Who = "owner" | "admin" | "member";
const HOUR = 3_600_000;
const TEAMS = [{ id: "ws-shop", name: "Shop <b>", memberCount: 4, role: "owner", mode: "open" }, { id: "ws-work", name: "Workshop", memberCount: 2, role: "owner", mode: "open" }];
const saved = (over = {}) => ({
  ok: true, on: true, host: "s3.example", region: "eu-1", bucket: "quill-backup", folder: "bl", every: "week", lockers: [{ id: "ws-shop", name: "Shop <b>" }], other_lockers: 0, my_locker: false,
  saved_at: Date.now() - 50 * HOUR, next_at: Date.now() + HOUR, running: null, last: { at: Date.now() - 2 * HOUR, name: "x", parts: 1, bytes: 9, notes: 212, links: 0, projects: 0, skills: 0 }, problem: null, missed: 0, ...over,
});
const OFF = { ok: true, on: false };

async function boot(first: Who, o: { state?: any; locale?: "en" | "it"; hash?: string; list?: boolean; handle?: (r: Sent) => Reply | undefined | Promise<Reply | undefined> } = {}) {
  let state = o.state ?? OFF;
  let who = first;
  const d = await bootDashboard({
    locale: o.locale, hash: o.hash, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", owner: who === "owner", settingsOwner: who === "owner" } } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: who !== "member" } };
      if (r.path === "/export-tokens") return { body: { ok: true, tokens: [] } };
      if (r.path === "/script-keys") return { body: { ok: true, keys: [], can_change: true } };
      if (r.path === "/backup-storage" && r.method === "PUT") state = saved({ host: new URL(r.body.endpoint.includes("://") ? r.body.endpoint : `https://${r.body.endpoint}`).host, last: null, next_at: 1 });
      if (r.path === "/backup-storage" && r.method === "DELETE") state = OFF;
      if (r.path === "/backup-storage") return { body: state };
      return { body: { ok: true } };
    },
  });
  d.el("storage-form").hidden = true;
  if (!o.hash) await d.ctx.openSettings("backup", o.list ? undefined : "storage");
  await settle();
  await settle();
  return { ...d, become: (next: Who) => { who = next; }, asked: () => d.sent.filter((r) => r.path.startsWith("/backup-storage")).map((r) => [r.method, r.path, r.body].filter((x) => x !== undefined)), writes: () => d.sent.filter((r) => r.path.startsWith("/backup-storage") && r.method !== "GET").map((r) => [r.method, r.path, r.body]) };
}
const line = (d: any) => /id="org-line-storage"[^]*?summary( org-warn)?">([^<]*)</.exec(d.el("backup-lines").innerHTML)?.slice(1).map((x) => x ?? "") ?? null;
const about = (d: any) => d.el("storage-about").innerHTML;
const buttons = (d: any) => ["new", "test", "run", "change", "off", "save", "cancel"].filter((id) => !d.el(`storage-${id}`).hidden);
const FIELDS = ["endpoint", "region", "bucket", "folder", "key_id", "secret_key"];
const fields = (d: any) => FIELDS.map((name) => d.el(`storage-field-${name}`).value);
const KEY = "8f1c02d97ab35e6640d8c7f3a1925b0e6dc4381f97ea52b08b6c2dfe03714a95", KEY_ID = "daabdf373bb180a5";
const parts = (d: any) => ["key-saved", "key-new", "know", "know-encrypted"].filter((id) => !d.el(`storage-${id}`).hidden);
const tick = (d: any, id: string, on = true) => { d.el(id).checked = on; d.ctx.syncStorageKey(); };
const type = (d: any, values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) d.el(`storage-field-${k}`).value = v; d.ctx.syncStorageKeys(); };
const NEW = { endpoint: "https://s3.example", region: "eu-1", bucket: "quill-backup", folder: "", key_id: "AKID", secret_key: "typed-secret" };

describe("the line and the page", () => {
  it.each([
    ["off", OFF, ["", "Off"], ["new"]],
    ["working", saved(), ["", "Working"], ["test", "run", "change", "off"]],
    ["nothing finished yet", saved({ last: null }), ["", "On"], ["test", "run", "change", "off"]],
    ["a problem", saved({ problem: { text: "The storage <i>refused</i> the key", at: 1 } }), [" org-warn", "Not getting through"], ["test", "run", "change", "off"]],
  ])("%s", async (_name, state, said, there) => {
    const d = await boot("owner", { state });
    expect([line(d), buttons(d), d.el("storage-form").hidden, d.el("backup-list").hidden, d.el("org-title-storage").focused]).toEqual([said, there, true, true, 1]);
  });

  it("says where it goes, what is in it, the last one, what is running, and the problem as it comes", async () => {
    const d = await boot("owner", { state: saved({ other_lockers: 2, my_locker: true, problem: { text: "The storage <i>refused</i> the key", at: 1 }, running: { name: "r", started_at: Date.now() - HOUR, parts: 1, bytes: 1, notes: 1, links: 0, projects: 0, skills: 0 } }) });
    for (const text of ["quill-backup/bl", "s3.example · Every week", "In it: Shop &lt;b&gt;, 2 more lockers, My Locker", "Last backup: 2h ago, 212 notes.", "Running, started 1h ago: 1 note so far.", '<small class="org-warn">The storage &lt;i&gt;refused&lt;/i&gt; the key</small>']) expect(about(d)).toContain(text);
    expect(about(d)).not.toMatch(/<b>[^<]*<b>|<i>/);
    expect(about(d)).not.toContain("within the hour");
    expect(about(await boot("owner", { state: saved({ last: null, next_at: 5 }) }))).toMatch(/No backup finished yet\.[^]*The next one starts within the hour\./);
  });

  it("not read is said, and offers nothing", async () => {
    const d = await boot("owner", { handle: (r) => (r.path === "/backup-storage" ? { status: 500, body: {} } : undefined) });
    expect([line(d), buttons(d)]).toEqual([[" org-warn", "Could not be read"], []]);
    expect(about(d)).toContain(d.ctx.t("organization.unread"));
  });

  it("a link opens the page, and the section's own item goes back to the list", async () => {
    const d = await boot("owner", { hash: "#settings/backup/storage" });
    expect([d.el("backup-page").hidden, d.el("org-page-storage").hidden]).toEqual([false, false]);
    await d.ctx.showSettingsSection("backup");
    expect([d.el("backup-page").hidden, d.el("backup-list").hidden]).toEqual([true, false]);
    d.ctx.openOrgPage("backup", "storage");
    d.ctx.closeOrgPage("backup");
    expect([d.el("backup-list").hidden, d.el("org-line-storage").focused]).toEqual([false, 1]);
  });
});

describe("who", () => {
  it("an admin reads it and changes nothing", async () => {
    const d = await boot("admin", { state: saved({ my_locker: true }) });
    expect([line(d), buttons(d), d.el("backup-owner-note").hidden]).toEqual([["", "Working"], [], false]);
    // Not the admin's own.
    expect(about(d)).toContain("the owner&#39;s My Locker");
    d.ctx.openStorageForm();
    expect(d.el("storage-form").hidden).toBe(true);
    await d.ctx.saveOwnStorage();
    expect(d.writes()).toEqual([]);
  });

  it("a member has the section without the line, and nothing is asked", async () => {
    for (const o of [{ list: true }, {}, { hash: "#settings/backup/storage" }]) {
      const d = await boot("member", o);
      expect([line(d), d.asked(), d.el("settings-section-backup").hidden, d.el("backup-page").hidden]).toEqual([null, [], false, true]);
    }
    expect(HTML).toMatch(/id="backup-lines"><\/div>/);
    expect(HTML).toMatch(/id="backup-page" hidden>/);
  });
});

describe("the form", () => {
  it("sets it up: nothing is picked by itself, it says what to know, and sends what was typed", async () => {
    const d = await boot("owner");
    d.ctx.openStorageForm();
    expect([buttons(d), d.el("storage-about").hidden, d.el("storage-field-endpoint").focused, d.el("storage-keys-note").textContent]).toEqual([["save", "cancel"], true, 1, "The keys are never shown again."]);
    expect(d.el("storage-lockers").innerHTML).toContain('id="storage-locker-ws-shop" /><span>Shop &lt;b&gt;</span>');
    expect(d.el("storage-lockers").innerHTML).not.toContain("checked");
    expect(HTML).toContain("Whoever can read the bucket can read these notes. Nobody else's My Locker is in it. Brain Locker never deletes anything there.");
    type(d, NEW);
    d.el("storage-every").value = "week";
    d.el("storage-locker-ws-work").checked = true;
    await d.ctx.saveOwnStorage();
    expect(d.writes()).toEqual([["PUT", "/backup-storage", { ...NEW, every: "week", lockers: ["ws-work"], my_locker: false, encrypt: false }]]);
    expect([d.el("storage-form").hidden, fields(d), line(d), d.el("storage-test").focused, d.toasts.at(-1)!.message]).toEqual([true, Array(6).fill(""), ["", "On"], 1, "Saved. A backup starts within the hour."]);
  });

  it.each([
    [{ endpoint: "" }, "Enter the endpoint and the bucket.", "storage-field-endpoint"],
    [{ bucket: " " }, "Enter the endpoint and the bucket.", "storage-field-bucket"],
    [{ endpoint: "http://s3.example" }, "The address must start with https://.", "storage-field-endpoint"],
    [{ secret_key: "" }, "Enter both the key ID and the secret key.", "storage-field-secret_key"],
    [{ key_id: "", secret_key: "" }, "Enter both the key ID and the secret key.", "storage-field-key_id"],
    [{}, "Pick at least one locker.", "storage-locker-ws-shop"],
  ])("checks before it sends: %j", async (over, said, at) => {
    const d = await boot("owner");
    d.ctx.openStorageForm();
    type(d, { ...NEW, ...over });
    const before = d.el(at).focused;
    await d.ctx.saveOwnStorage();
    expect([d.el("storage-error").textContent, d.el(at).focused - before, d.writes()]).toEqual([said, 1, []]);
  });

  it("a change starts from what is saved, and the keys may stay empty for the same host only", async () => {
    const d = await boot("owner", { state: saved() });
    d.ctx.openStorageForm();
    expect([fields(d), d.el("storage-every").value, d.el("storage-keys-note").textContent]).toEqual([["s3.example", "eu-1", "quill-backup", "bl", "", ""], "week", "Leave both keys empty to keep the saved ones."]);
    expect(d.el("storage-lockers").innerHTML).toContain('id="storage-locker-ws-shop" checked');
    // The harness does not read the drawn tick.
    d.el("storage-locker-ws-shop").checked = true;
    type(d, { endpoint: "s3.elsewhere.example" });
    expect(d.el("storage-keys-note").textContent).toBe("This is another endpoint, so enter its keys.");
    await d.ctx.saveOwnStorage();
    expect([d.el("storage-error").textContent, d.writes()]).toEqual(["Enter both the key ID and the secret key.", []]);
    type(d, { endpoint: "https://S3.example/", folder: "new" });
    expect(d.el("storage-keys-note").textContent).toBe("Leave both keys empty to keep the saved ones.");
    await d.ctx.saveOwnStorage();
    expect(d.writes()).toEqual([["PUT", "/backup-storage", { endpoint: "https://S3.example/", region: "eu-1", bucket: "quill-backup", folder: "new", every: "week", lockers: ["ws-shop"], my_locker: false, encrypt: false }]]);
  });

  it("says when saving would leave out a locker that cannot be picked here", async () => {
    const lost = async (over: object) => { const d = await boot("owner", { state: saved(over) }); d.ctx.openStorageForm(); return d.el("storage-lost").hidden ? "" : d.el("storage-lost").textContent; };
    expect(await lost({})).toBe("");
    expect(await lost({ other_lockers: 1 })).toMatch(/^1 locker .* Saving leaves it out\.$/);
    expect(await lost({ other_lockers: 1, lockers: [{ id: "ws-gone", name: "Gone" }] })).toMatch(/^2 lockers .* Saving leaves them out\.$/);
  });

  it("a refusal keeps what was typed and says why", async () => {
    const d = await boot("owner", { handle: (r) => (r.method === "PUT" ? { status: 400, body: { ok: false, error: "Enter the region of the bucket" } } : undefined) });
    d.ctx.openStorageForm();
    type(d, NEW);
    d.el("storage-mine").checked = true;
    await d.ctx.saveOwnStorage();
    expect([d.el("storage-error").textContent, d.el("storage-form").hidden, fields(d)]).toEqual(["Enter the region of the bucket", false, Object.values(NEW)]);
  });

  it("says in the person's language that somebody else changed it meanwhile", async () => {
    const d = await boot("owner", { handle: (r) => (r.method === "PUT" ? { status: 409, body: { ok: false, error: "From the server", code: "changed_meanwhile" } } : undefined) });
    d.ctx.openStorageForm();
    type(d, NEW);
    d.el("storage-mine").checked = true;
    await d.ctx.saveOwnStorage();
    expect(d.el("storage-error").textContent).toMatch(/^Something changed while this was being saved/);
  });

  it.each(["closeSettings", "hideSecrets", "forgetTypedSettings", "closeOrgPage", "openOrgPage", "showSettingsSection", "cancelStorageForm", "forgetOrganization", "startOver"])("what was typed is gone after %s", async (leave) => {
    const d = await boot("owner", { state: saved() });
    d.ctx.openStorageForm();
    type(d, NEW);
    d.el("storage-mine").checked = true;
    d.ctx[leave](leave === "showSettingsSection" ? "general" : "backup", "storage");
    expect([fields(d), d.el("storage-mine").checked, d.el("storage-lockers").innerHTML, d.el("storage-form").hidden]).toEqual([Array(6).fill(""), false, "", true]);
  });
});

describe("the buttons", () => {
  it("a test says that it arrived, or what the storage answered", async () => {
    let fail = false;
    const d = await boot("owner", { state: saved(), handle: (r) => (fail && r.path.endsWith("/test") ? { status: 502, body: { ok: false, status: 403, error: "The storage refused the key (HTTP 403)" } } : undefined) });
    await d.ctx.testOwnStorage();
    expect([d.toasts.at(-1)!.message, d.el("storage-error").textContent, d.el("storage-test").disabled]).toEqual(["A test file was written to your bucket.", "", false]);
    fail = true;
    await d.ctx.testOwnStorage();
    expect(d.el("storage-error").textContent).toBe("The storage refused the key (HTTP 403)");
  });

  it("a backup now is asked for once, and the page then says how it went", async () => {
    let state = saved({ last: null });
    const d = await boot("owner", { handle: (r) => (r.path === "/backup-storage" ? { body: state } : undefined) });
    let go = () => {};
    d.ctx.setTimeout = (fn: () => void) => { go = fn; };
    const running = d.ctx.runOwnStorage();
    await settle();
    expect([d.writes(), d.el("storage-run").disabled, d.toasts.at(-1)!.message]).toEqual([[["POST", "/backup-storage/run", {}]], true, "Started. It goes on by itself."]);
    state = saved();
    go();
    await running;
    expect([line(d), d.el("storage-run").disabled]).toEqual([["", "Working"], false]);
  });

  it("is turned off only after a question", async () => {
    const d = await boot("owner", { state: saved() });
    d.ctx.turnOffOwnStorage();
    expect([d.el("confirm-title").textContent, d.writes()]).toEqual(["Turn off this backup?", []]);
    await d.confirm();
    expect([d.writes(), line(d), buttons(d), about(d)]).toEqual([[["DELETE", "/backup-storage", undefined]], ["", "Off"], ["new"], ""]);
  });
});

it("leaves nothing for the next person, also not from an answer that is still coming", async () => {
  let hold = false;
  let go = () => {};
  const d = await boot("owner", { state: saved(), handle: async (r) => { if (hold && r.path === "/backup-storage") await new Promise<void>((done) => { go = done; }); return undefined; } });
  expect(about(d)).toContain("quill-backup");
  hold = true;
  const late = d.ctx.loadOwnStorage();
  await settle();
  d.ctx.forgetOrganization();
  go();
  await late;
  expect([about(d), d.el("backup-lines").innerHTML, d.el("backup-page").hidden, d.run("ownStorage")]).toEqual(["", "", true, null]);
});

it("a member who signs in after the owner, without a new page, sees no line and asks nothing", async () => {
  const d = await boot("owner", { state: saved() });
  expect(line(d)).toEqual(["", "Working"]);
  d.ctx.startOver();
  d.become("member");
  const before = d.asked().length;
  await d.ctx.openSettings("backup", "storage");
  await settle();
  await settle();
  expect([line(d), d.asked().length - before, d.el("settings-section-backup").hidden, d.el("backup-page").hidden, about(d)]).toEqual([null, 0, false, true, ""]);
});

describe("encryption", () => {
  it("is off by itself; a key is made here, copied, and has to be stored before anything is sent", async () => {
    const copied: string[] = [];
    const d = await boot("owner");
    d.ctx.navigator.clipboard = { writeText: async (text: string) => void copied.push(text) };
    d.ctx.openStorageForm();
    expect([d.el("storage-encrypt").checked, parts(d)]).toEqual([false, ["know"]]);
    type(d, NEW);
    d.el("storage-mine").checked = true;
    tick(d, "storage-encrypt");
    expect(parts(d)).toEqual(["key-new", "know-encrypted"]);
    await d.ctx.saveOwnStorage();
    expect([d.el("storage-error").textContent, d.el("storage-field-encryption_key").focused]).toEqual([d.ctx.t("ownStorage.keyFormat"), 1]);
    d.ctx.makeStorageKey();
    const key = d.el("storage-field-encryption_key").value;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    await d.ctx.copyStorageKey();
    await d.ctx.saveOwnStorage();
    expect([copied, d.el("storage-error").textContent, d.writes()]).toEqual([[key], d.ctx.t("ownStorage.keyStoreFirst"), []]);
    // Another key needs its own yes.
    d.el("storage-key-stored").checked = true;
    d.ctx.makeStorageKey();
    expect([d.el("storage-key-stored").checked, d.el("storage-field-encryption_key").value === key]).toEqual([false, false]);
    // So does a key that was changed by hand: the field itself says so.
    d.el("storage-key-stored").checked = true;
    const typing = /id="storage-field-encryption_key"[^>]* data-oninput="(\w+)\(\)"/.exec(HTML)?.[1];
    d.el("storage-field-encryption_key").value = KEY;
    d.ctx[typing!]();
    expect(d.el("storage-key-stored").checked).toBe(false);
    await d.ctx.saveOwnStorage();
    expect([d.el("storage-error").textContent, d.writes()]).toEqual([d.ctx.t("ownStorage.keyStoreFirst"), []]);
    d.el("storage-key-stored").checked = true;
    const last = d.el("storage-field-encryption_key").value;
    await d.ctx.saveOwnStorage();
    expect(d.writes()).toEqual([["PUT", "/backup-storage", { ...NEW, encryption_key: last, every: "day", lockers: [], my_locker: true, encrypt: true }]]);
    expect([d.el("storage-field-encryption_key").value, d.el("storage-key-stored").checked]).toEqual(["", false]);
  });

  it("says which key is in use, keeps it, and sends a key only after Use another key", async () => {
    const d = await boot("owner", { state: saved({ encrypted: KEY_ID, my_locker: true }) });
    expect(about(d)).toContain(`Encrypted with the key ${KEY_ID}.`);
    d.ctx.openStorageForm();
    expect([d.el("storage-encrypt").checked, parts(d)]).toEqual([true, ["key-saved", "know-encrypted"]]);
    await d.ctx.saveOwnStorage();
    expect(d.writes().at(-1)![2]).toMatchObject({ encrypt: true });
    expect(d.writes().at(-1)![2]).not.toHaveProperty("encryption_key");
    d.ctx.showOwnStorage(saved({ encrypted: KEY_ID, my_locker: true }));
    d.ctx.openStorageForm();
    d.ctx.changeStorageKey();
    type(d, { encryption_key: KEY });
    d.el("storage-key-stored").checked = true;
    // Unticked again: the typed key does not go out.
    tick(d, "storage-encrypt", false);
    expect(parts(d)).toEqual(["know"]);
    await d.ctx.saveOwnStorage();
    expect(d.writes().at(-1)![2]).toMatchObject({ encrypt: false });
    expect(d.writes().at(-1)![2]).not.toHaveProperty("encryption_key");
  });

  it("when the Worker needs the key again, the field for it opens", async () => {
    const d = await boot("owner", { state: saved({ encrypted: KEY_ID, my_locker: true }), handle: (r) => (r.method === "PUT" ? { status: 400, body: { ok: false, error: "Enter the key that encrypts the backup", code: "backup_key_needed" } } : undefined) });
    d.ctx.openStorageForm();
    await d.ctx.saveOwnStorage();
    expect([parts(d), d.el("storage-error").textContent]).toEqual([["key-new", "know-encrypted"], "Enter the key that encrypts the backup"]);
  });

  it("the page says that nobody opens it without the key, and who could still get at the key", () => {
    for (const text of ["Without this key nobody can open the backup, us included.", "whoever controls the Cloudflare account could still get at it"]) expect(HTML).toContain(text);
  });
});

it("speaks Italian", async () => {
  const d = await boot("owner", { locale: "it", state: saved({ my_locker: true }) });
  expect(line(d)).toEqual(["", "Funziona"]);
  expect(about(d)).toMatch(/Ogni settimana[^]*Contiene: Shop &lt;b&gt;, Il mio Locker[^]*Ultimo backup: .*, 212 note\./);
});
