/**
 * Answers that come late in Settings: a read while something is being saved, a save after its form was closed and opened
 * again, and a request of the person who was here before. None may change what is on screen now (orgRead, orgSave and
 * orgView in public/js/organization.js).
 */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const KINDS = ["reading", "deleting", "export", "new_access", "failed_sign_ins", "new_admin"];
const LOCKERS = [{ id: "ws-a", name: "Alpha", days: null as number | null, starts_at: null }, { id: "ws-b", name: "Beta", days: 90, starts_at: 1 }];
const kept = (id: string) => ({ id, name: id === "u1" ? "Ada" : "Bo", notes: 3, removed_at: 1 });
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

async function boot(section = "security") {
  const w = {
    rule: "allowed", networks: { on: false, networks: [] as any[], max: 50, address: "203.0.113.7", suggested: "203.0.113.7", off_by_cloudflare: false },
    warnings: false, config: { ACCESS_LOG: "off", SENSITIVE_CHECK: "off" } as any, lockers: clone(LOCKERS), leavers: false, storage: { ok: true, on: false } as any, holds: [] as any[],
  };
  const answer = (r: Sent): Reply => {
    const write = r.method !== "GET";
    if (r.path === "/settings/secrets") return { body: { ok: true, settings: [] } };
    if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "usr-o", name: "Olga", owner: true, settingsOwner: true } } };
    if (r.path === "/team/workspaces") return { body: { ok: true, teams: [{ id: "ws-a", name: "Alpha", memberCount: 2, role: "owner", mode: "open" }], admin: true } };
    if (r.path === "/team/members") return { body: { ok: true, you: "usr-o", members: [{ userId: "usr-o", name: "Olga" }, { userId: "u9", name: "Cy" }] } };
    if (r.path === "/config") { if (write) Object.assign(w.config, r.body); return { body: { ok: true, config: clone(w.config), defaults: {} } }; }
    if (r.path === "/app-rules") { if (write) w.rule = r.body.rule; return { body: { ok: true, apps: [{ app: "a.example", name: "App", kind: "site", rule: w.rule, people: 1, last_used_at: null }] } }; }
    if (r.path === "/networks") { if (write) Object.assign(w.networks, r.body); return { body: { ok: true, ...clone(w.networks) } }; }
    if (r.path === "/warnings") { if (write) w.warnings = r.body.on; return { body: { ok: true, on: w.warnings, access_log: true, kinds: KINDS.map((kind) => ({ kind, on: true })) } }; }
    if (r.path === "/retention/preview") return { body: { ok: true, would_go: 2 } };
    if (r.path === "/retention") {
      if (!write) return { body: { ok: true, min_days: 30, max_days: 3650, wait_days: 7, lockers: clone(w.lockers) } };
      const locker = w.lockers.find((l) => l.id === r.body.team)!;
      locker.days = r.body.days;
      return { body: { ok: true, locker: clone(locker) } };
    }
    if (r.path === "/leavers/settings") w.leavers = r.body.on;
    if (r.path.startsWith("/leavers")) return { body: { ok: true, available: true, can_change: true, on: w.leavers, kept: [kept("u1"), kept("u2")], moves: [] } };
    if (r.path === "/holds") { if (write) w.holds.unshift({ id: "h1", ...r.body, target: null, started_at: 1, started_by: { id: "o", name: "Olga" }, ended_at: null }); return { body: { ok: true, max: 20, holds: clone(w.holds) } }; }
    if (r.path === "/backup-storage") {
      if (write) w.storage = { ok: true, on: true, host: "s3.example", region: "", bucket: r.body.bucket, folder: "", every: "day", lockers: [], other_lockers: 0, my_locker: true, next_at: Date.now() + 9e6, last: null, running: null, problem: null };
      return { body: clone(w.storage) };
    }
    if (r.path === "/moves") return { body: { ok: true, moves: [] } };
    if (r.path === "/migration/reembed") return { body: { ok: true, done: true, total: 3, remaining: 0 } };
    if (r.path.startsWith("/team/delete")) return { body: { ok: true, status: "deleted" } };
    return { body: { ok: true } };
  };
  const waiting: { method: string; path: string; take: (r: Sent) => Promise<Reply> }[] = [];
  const d = await bootDashboard({
    stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      const at = waiting.findIndex((x) => x.method === r.method && x.path === r.path);
      return at < 0 ? answer(r) : waiting.splice(at, 1)[0].take(r);
    },
  });
  d.run("AUTH_TOKEN = SESSION_AUTH"); // A token changes nothing about merges and removed people.
  for (const id of ["network-form", "storage-form"]) d.el(id).hidden = true;
  await d.ctx.openSettings(section);
  for (let i = 0; i < 4; i++) await settle();
  /** The next such request waits for `go()`. A read says what was true when it was asked, a change happens when it is answered. */
  const late = (method: string, path: string) => {
    let go: (reply?: Reply) => void = () => { throw new Error(`${method} ${path} was not asked`); };
    waiting.push({ method, path, take: (r) => new Promise((done) => {
      const now = method === "GET" ? answer(r) : null;
      go = (reply) => done(reply ?? now ?? answer(r));
    }) });
    return async (reply?: Reply) => { go(reply); for (let i = 0; i < 3; i++) await settle(); };
  };
  const line = (id: string) => new RegExp(`id="org-line-${id}"[^]*?summary(?: org-warn)?">([^<]*)<`).exec(d.el(`${section}-lines`).innerHTML)?.[1];
  return { ...d, w, late, line, said: () => d.toasts.at(-1)?.message };
}
type D = Awaited<ReturnType<typeof boot>>;
const FAILED: Reply = { status: 500, body: { ok: false, error: "It broke" } };

/** [section, the read, the save, its request, what is shown, before, after] */
const SAVES: Record<string, { section?: string; line: string; load: string; save: (d: D) => Promise<unknown>; asks: [string, string]; read: string; before: string; after: string }> = {
  "an AI app's rule": { line: "apps", load: "loadAppRules", save: (d) => d.ctx.saveAppRule(0, "blocked"), asks: ["PUT", "/app-rules"], read: "/app-rules", before: "All allowed", after: "1 limited" },
  "allowed networks": { line: "networks", load: "loadNetworks", save: (d) => d.ctx.switchNetworks(true), asks: ["PUT", "/networks"], read: "/networks", before: "Off", after: "On" },
  "warnings": { line: "warnings", load: "loadWarnings", save: (d) => d.ctx.saveWarnings({ on: true }, "warnings-toggle"), asks: ["PATCH", "/warnings"], read: "/warnings", before: "Off", after: "On" },
  "the sensitive data check": { line: "sensitive", load: "loadOrgConfig", save: (d) => d.ctx.saveOrgConfig({ SENSITIVE_CHECK: "block" }, "sensitive-error", "sensitive-mode"), asks: ["PATCH", "/config"], read: "/config", before: "Off", after: "Block" },
  "keeping notes for a set time": { line: "retention", load: "loadRetention", save: (d) => { d.ctx.openRetentionForm(1); return d.ctx.saveRetention(null); }, asks: ["POST", "/retention"], read: "/retention", before: "1 locker", after: "Off" },
  "what happens when somebody leaves": { line: "leavers", load: "loadLeavers", save: (d) => d.ctx.saveLeavers(true), asks: ["POST", "/leavers/settings"], read: "/leavers", before: "", after: "" },
};
const shown = (d: D, id: string) => (id === "leavers" ? String(d.el("leavers-toggle").checked) : d.line(id));

describe.each(Object.entries(SAVES))("a read around the save of %s", (_name, s) => {
  const [before, after] = s.line === "leavers" ? ["false", "true"] : [s.before, s.after];
  it.each(["asked before the save", "asked during it, answered first", "asked during it, answered last"])("%s: the saved value stays", async (when) => {
    const d = await boot();
    expect(shown(d, s.line)).toBe(before);
    const [readBack, saveBack] = [d.late("GET", s.read), d.late(...s.asks)];
    const first = when.startsWith("asked before") ? d.ctx[s.load]() : null;
    const saving = s.save(d);
    await settle();
    const reading = first ?? d.ctx[s.load]();
    await settle();
    if (when.endsWith("answered first")) { await readBack(); await saveBack(); } else { await saveBack(); await readBack(); }
    await Promise.all([saving, reading]);
    expect(shown(d, s.line)).toBe(after);
  });
});

it.each(["allowed networks", "warnings"])("a read that failed during the save of %s is not said once it was saved", async (name) => {
  const d = await boot();
  const s = SAVES[name];
  const [readBack, saveBack] = [d.late("GET", s.read), d.late(...s.asks)];
  const all = [s.save(d), (await settle(), d.ctx[s.load]())];
  await settle();
  await readBack(FAILED);
  expect(d.line(s.line)).toBe("Could not be read");
  await saveBack();
  await Promise.all(all);
  expect([d.line(s.line), d.el("warnings-error").textContent, d.el("networks-stopped").textContent]).toEqual(["On", "", expect.not.stringContaining("could not")]);
});

it("a read of the switches that failed during their save takes nothing away", async () => {
  const d = await boot();
  const s = SAVES["the sensitive data check"];
  const [readBack, saveBack] = [d.late("GET", s.read), d.late(...s.asks)];
  const all = [s.save(d), (await settle(), d.ctx[s.load]())];
  await settle();
  await readBack(FAILED);
  await saveBack({ body: { ok: true, config: { SENSITIVE_CHECK: "block" } } });
  await Promise.all(all);
  expect([d.line("sensitive"), d.el("sensitive-error").textContent, d.run("orgConfig.ACCESS_LOG")]).toEqual(["Block", "", "off"]);
});

it("the answer of a test of the storage is said, also when the form was opened and closed meanwhile", async () => {
  const d = await boot("backup");
  await d.ctx.openStorageForm();
  for (const f of ["endpoint", "bucket", "key_id", "secret_key"]) d.el(`storage-field-${f}`).value = "s3.example";
  d.el("storage-mine").checked = true;
  await d.ctx.saveOwnStorage();
  const back = d.late("POST", "/backup-storage/test");
  const testing = d.ctx.testOwnStorage();
  await settle();
  d.ctx.openStorageForm();
  d.ctx.cancelStorageForm();
  await back(FAILED);
  await testing;
  expect(d.said()).toBe("It broke");
});

describe("a form that was closed and opened again while its save was on the way", () => {
  const FORMS: Record<string, { section?: string; asks: [string, string]; open: (d: D, second?: boolean) => unknown; fill: (d: D, text: string) => void; save: (d: D) => Promise<unknown>; cancel: string; field: string; form: string; error: string }> = {
    "a legal hold": { asks: ["POST", "/holds"], open: (d) => d.ctx.openHoldForm(), fill: (d, x) => { d.el("hold-name").value = x; d.el("hold-reason").value = "Why"; d.el("hold-scope").value = "all"; }, save: (d) => d.ctx.startHold(), cancel: "cancelHoldForm", field: "hold-name", form: "hold-form", error: "hold-error" },
    "a network": { asks: ["PUT", "/networks"], open: (d) => d.ctx.openNetworkForm(false), fill: (d, x) => { d.el("network-range").value = x; }, save: (d) => d.ctx.addNetwork(), cancel: "cancelNetworkForm", field: "network-range", form: "network-form", error: "networks-error" },
    "a locker's time": { asks: ["POST", "/retention"], open: (d, second) => d.ctx.openRetentionForm(second ? 0 : 1), fill: (d, x) => { d.el("retention-days").value = String(x.length * 30); }, save: (d) => d.ctx.saveRetention(null), cancel: "cancelRetentionForm", field: "retention-days", form: "retention-form", error: "retention-error" },
    "the backup storage": { section: "backup", asks: ["PUT", "/backup-storage"], open: (d) => d.ctx.openStorageForm(), fill: (d, x) => { for (const f of ["endpoint", "bucket", "key_id", "secret_key"]) d.el(`storage-field-${f}`).value = f === "bucket" ? x : "s3.example"; d.el("storage-mine").checked = true; }, save: (d) => d.ctx.saveOwnStorage(), cancel: "cancelStorageForm", field: "storage-field-bucket", form: "storage-form", error: "storage-error" },
  };
  it.each(Object.entries(FORMS).flatMap(([name, f]) => [[name, "saved", f], [name, "refused", f]] as const))("%s, %s: what is typed now stays", async (_name, how, f) => {
    const d = await boot(f.section);
    await f.open(d);
    f.fill(d, "first");
    const back = d.late(...f.asks);
    const saving = f.save(d);
    await settle();
    d.ctx[f.cancel]();
    await f.open(d, true);
    f.fill(d, "second one");
    const typed = d.el(f.field).value;
    await back(how === "refused" ? FAILED : undefined);
    await saving;
    expect([d.el(f.field).value, d.el(f.form).hidden, d.el(f.error).textContent]).toEqual([typed, false, ""]);
    if (how === "refused") expect(d.said()).toBe("It broke");
  });

  it("sharing the notes of two people who left: the one asked for last", async () => {
    const d = await boot();
    const back = d.late("GET", "/team/members");
    const first = d.ctx.openLeaverShare(0, true);
    await settle();
    await d.ctx.openLeaverShare(1, true);
    d.el("leaver-name").value = "Bo's notes";
    await back();
    await first;
    expect([d.run("leaverShare.id"), d.el("leaver-name").value]).toEqual(["u2", "Bo's notes"]);
  });
});

it("a time is not saved twice: while the notes are counted it cannot be turned off", async () => {
  const d = await boot();
  d.ctx.openRetentionForm(1);
  d.el("retention-days").value = "30";
  const back = d.late("GET", "/retention/preview");
  const counting = d.ctx.submitRetention();
  await settle();
  expect([d.el("retention-save").disabled, d.el("retention-off").disabled]).toEqual([true, true]);
  // Another number, and the form closed and opened again: still on its way.
  d.el("retention-days").value = "60";
  d.ctx.changeRetentionDays();
  expect([d.el("retention-save").disabled, d.el("retention-off").disabled]).toEqual([true, true]);
  d.ctx.cancelRetentionForm();
  d.ctx.openRetentionForm(1);
  await d.ctx.submitRetention();
  expect([d.el("retention-save").disabled, d.sent.filter((r) => r.path === "/retention/preview")]).toEqual([true, [expect.anything()]]);
  await back();
  await counting;
  expect([d.el("retention-save").disabled, d.el("retention-off").disabled]).toEqual([false, false]);
});

describe("somebody else is here by the time of the answer", () => {
  it.each(["an AI app's rule", "allowed networks", "warnings", "the sensitive data check"])("the save of %s before: they read their own, and can change it", async (name) => {
    const d = await boot();
    const s = SAVES[name];
    const saveBack = d.late(...s.asks);
    const saving = s.save(d);
    await settle();
    d.ctx.forgetOrganization();
    const readBack = d.late("GET", s.read);
    const reading = d.ctx[s.load]();
    await settle();
    await saveBack({ body: { ok: true, on: true, networks: [], kinds: [], apps: [], config: { SENSITIVE_CHECK: "block" } } });
    await readBack();
    await Promise.all([saving, reading]);
    expect([d.line(s.line), d.said()]).toEqual([s.before, undefined]);
    await s.save(d);
    expect(d.line(s.line)).toBe(s.after);
  });

  const CHANGED: Reply = { body: { ok: true, sent: true, id: "x1", key: "sbk_x", name: "Till", added: 3, stayed: 1, on: true, token: "sbs_x", results: [], remaining: 2, config: {} } };
  const GROUP = { id: "g1", name: "Sales", locker: { id: "ws-a", name: "Alpha" }, admins: [], people: 1, placed: 1 };
  const STREAM = { id: "s1", kind: "generic", name: "Audit", host: "log.example", enabled: true, failing_since: null };
  /** The whole of a sign-out, where the page goes on: the fake page never reloads, so what a late answer does shows. */
  const away = (d: D) => d.run("startOver()");
  const asked = (d: D) => { void d.ctx.runConfirmAction(); };
  const typeStream = (d: D) => { d.ctx.openSiemForm(); d.el("siem-kind").value = "generic"; d.el("siem-field-url").value = "https://log.example/in"; };
  const ASKED_AGAIN = { done: false, remaining: 2, total: 3, processed: 1, moved: 1, created: 1, cursor: "c", next_cursor: "c", status: "deleting" };
  const keysOf = (d: D) => { d.ctx.liveScriptKeys = async () => ["k1", "k2"].map((id) => ({ id, name: id, createdAt: 1 })); };
  const some = (d: D) => d.run(`teamMembers = [{ userId: "u9", name: "Cy", role: "member", privateEntries: 3 }]`);
  /** [section, what is pressed, its request, the answer if it matters]. The second part: what asks again and again, or does one thing after the other. */
  const CHANGES: Record<string, [string, (d: D) => unknown, [string, string], object?]> = {
    "confirming somebody of a directory group": ["sign-in", (d) => { d.run(`syncWaiting = [{ id: "u1", name: "Ada", address: "a@example.com", since: "before", groups: ["Sales"], seen: "1" }]`); d.ctx.askConfirmPerson(0); asked(d); }, ["POST", "/settings/scim/groups/confirm"]],
    "ending the link of a group": ["sign-in", (d) => { d.ctx.askUnlinkGroup(GROUP); asked(d); }, ["DELETE", "/settings/scim/groups/g1/link"]],
    "account sync": ["sign-in", (d) => d.ctx.changeAccountSync("POST", (r: any) => d.ctx.showToast(`token ${r.token}`)), ["POST", "/settings/scim"]],
    "a new log stream": ["logs", (d) => { typeStream(d); return d.ctx.addSiemStream(); }, ["POST", "/siem/streams"]],
    "testing a log stream": ["logs", (d) => d.ctx.testSiemStream("s1"), ["POST", "/siem/streams/s1/test"]],
    "pausing a log stream": ["logs", (d) => { d.ctx.STREAM = STREAM; d.run("siemStreams = [STREAM]"); return d.ctx.pauseSiemStream("s1"); }, ["PATCH", "/siem/streams/s1"]],
    "removing a log stream": ["logs", (d) => { d.ctx.STREAM = STREAM; d.run("siemStreams = [STREAM]"); d.ctx.removeSiemStream("s1"); asked(d); }, ["DELETE", "/siem/streams/s1"]],
    "testing error reports": ["logs", (d) => d.ctx.testErrorReports(), ["POST", "/error-reports/test"]],
    "a legal hold": ["security", async (d) => { await d.ctx.openHoldForm(); d.el("hold-name").value = d.el("hold-reason").value = "Case"; d.el("hold-scope").value = "all"; return d.ctx.startHold(); }, ["POST", "/holds"]],
    "automatic updates": ["general", (d) => { d.el("automatic-updates-select").value = "on"; return d.ctx.changeAutomaticUpdates(); }, ["POST", "/automatic-updates/switch"]],
    "who sends email": ["notifications", (d) => d.ctx.saveEmailProvider(), ["PATCH", "/config"]],
    "the sender of email": ["notifications", (d) => d.ctx.saveEmailFrom(), ["PATCH", "/config"]],
    "a test email": ["notifications", (d) => d.ctx.testEmail(), ["POST", "/settings/email/test"]],
    "the daily AI limit": ["general", (d) => d.ctx.saveAiLimit(true, 5000), ["PATCH", "/config"]],
    "a choice in Data": ["data", (d) => d.ctx.onSettingChange("setting-trash-retention", "TRASH_RETENTION_DAYS"), ["PATCH", "/config"]],
    "a default in Data": ["data", (d) => d.ctx.resetSetting("TRASH_RETENTION_DAYS"), ["DELETE", "/config/TRASH_RETENTION_DAYS"]],
    "who uses it": ["teams", (d) => { d.el("settings-locker-words").value = "family"; return d.ctx.setLockerWords(d.el("settings-locker-words")); }, ["PATCH", "/config"]],
    "two saved values": ["sign-in", (d) => d.ctx.saveSettingValues(["A", "B"], "settings-sso-error", [["A", "1"], ["B", "2"]]), ["PUT", "/settings/secrets/A"]],
    "clearing a saved value": ["sign-in", (d) => { d.ctx.clearSettingValue("RESEND_API_KEY"); asked(d); }, ["DELETE", "/settings/secrets/RESEND_API_KEY"]],
    "closing the shared lockers": ["teams", (d) => d.ctx.switchLocker("teams", false), ["GET", "/lockers/closing"]],
    "opening the shared lockers": ["teams", (d) => d.ctx.switchLocker("teams", true), ["POST", "/lockers/switch"]],
    "a new backup token": ["backup", (d) => { d.el("settings-backup-name").value = "Nightly"; d.el("settings-backup-teams").querySelectorAll = () => [{ checked: true, value: "ws-a" }]; return d.ctx.createBackupToken(); }, ["POST", "/export-tokens"]],
    "a new key for scripts": ["backup", (d) => { d.el("settings-keys-name").value = "Till"; d.el("settings-keys-scopes").querySelectorAll = () => [{ checked: true, value: "read" }]; return d.ctx.createScriptKey(); }, ["POST", "/script-keys"]],
    "ending a backup token": ["backup", (d) => { d.run(`backupTokens = [{ id: "b1", name: "Nightly" }]`); d.ctx.revokeBackupToken("b1"); asked(d); }, ["POST", "/export-tokens/revoke"]],
    "a download of the activity": ["logs", (d) => { d.el("download-from").value = "2026-12-01"; d.el("download-to").value = "2026-12-02"; d.el("download-format").value = "csv"; return d.ctx.downloadActivity(); }, ["GET", "/siem/download"]],
    "undoing a group of changes": ["general", (d) => { d.ctx.aiChangeGroupAction("grp", "undo", 9, 1); asked(d); }, ["POST", "/undo/group"]],
    "a download of the notes": ["data", (d) => d.ctx.exportMemories("json"), ["GET", "/export"]],

    "undoing several notes": ["general", (d) => d.ctx.undoMany(["a", "b"]), ["POST", "/undo"]],
    "undoing one note": ["general", (d) => { d.ctx.undoToast("Saved", "a"); void d.toasts.at(-1)!.onAction!(); }, ["POST", "/undo"]],
    "undoing the move of several notes": ["general", (d) => d.ctx.undoBulkMove([{ id: "a", from: "personal" }, { id: "b", from: "personal" }]), ["POST", "/share"]],
    "reading an app now": ["general", (d) => d.ctx.syncIntegration("notion", d.el("x")), ["POST", "/integrations/notion/sync"], ASKED_AGAIN],
    "moving what an app brought": ["general", (d) => d.ctx.moveIntegrationMemories("notion", d.el("x"), "personal"), ["POST", "/integrations/notion/move"], ASKED_AGAIN],
    "disconnecting an app with its notes": ["general", (d) => { d.ctx.disconnectIntegration("notion", d.el("x")); asked(d); }, ["POST", "/integrations/notion/disconnect"], ASKED_AGAIN],
    "making notes searchable": ["data", (d) => d.ctx.runVectorize(d.el("x")), ["POST", "/vectorize-pending"], ASKED_AGAIN],
    "making restored notes searchable": ["data", (d) => d.ctx.indexRestored(d.el("x")), ["POST", "/vectorize-pending"], ASKED_AGAIN],
    "sorting notes": ["data", (d) => d.ctx.runClassify(d.el("x")), ["POST", "/classify-pending"], ASKED_AGAIN],
    "rebuilding search": ["data", (d) => d.ctx.runRebuild(d.el("x")), ["POST", "/migration/reembed"], ASKED_AGAIN],
    "removing a person": ["general", (d) => { some(d); d.ctx.removeTeamMember("u9"); asked(d); }, ["POST", "/team/members/remove"], ASKED_AGAIN],
    "making somebody an admin": ["general", async (d) => { some(d); keysOf(d); d.run(`personOpen = "u9"; AUTH_TOKEN = SESSION_AUTH`); await d.ctx.askPersonRole("u9", "admin"); d.el("confirm-checkbox").checked = true; asked(d); }, ["POST", "/script-keys/revoke"]],
    "deleting a locker": ["teams", (d) => { d.ctx.teamDeleteReady = () => true; d.run(`teamPicked = "ws-a"; teamDeleteBackoff = 0; openTeamDelete(); confirmChoice = { value: "authors", radios: [] }`); asked(d); }, ["POST", "/team/delete"], ASKED_AGAIN],
    "a download of the list of activity": ["general", (d) => d.ctx.exportActivityCsv(d.el("x")), ["GET", "/team/activity"], { events: Array.from({ length: 50 }, () => ({ at: 1, event: "x" })) }],
    "tokens off, and the tools with them": ["sign-in", async (d) => { d.ctx.loadTokenSignIn = async () => {}; d.run(`tokenStatus = { canTurnOff: true, toolsApprovedWithToken: ["x"], people: [], owners: [] }; tokenOffFacts = () => ""`); await d.ctx.changeTokenSignIn("off"); d.el("confirm-checkbox").checked = true; asked(d); }, ["PATCH", "/config"]],
    "a new person": ["general", (d) => { d.el("team-add-name").value = "Kit"; d.el("team-add-email").value = "kit@example.test"; return d.ctx.submitNewMember(); }, ["POST", "/team/members"], { token: "sbt_x", member: { userId: "u7", name: "Kit" } }],
    "a new token for somebody": ["general", (d) => { some(d); d.ctx.rotateTeamToken("u9"); asked(d); }, ["POST", "/team/members/token"], { token: "sbt_x" }],
    "taking the access of somebody back": ["general", (d) => { some(d); d.run("setTokenSignIn(false)"); d.ctx.rotateTeamToken("u9"); asked(d); }, ["POST", "/team/members/token"], { token: undefined }],
    "an invite": ["general", (d) => { some(d); return d.ctx.copySignInInvite("u9"); }, ["POST", "/team/members/invite"], { link: "https://brain.example/i/x", expiresAt: 1 }],
    "a note that waits for the list of lockers": ["general", (d) => { d.ctx.composerCaptureTarget = async () => { await d.ctx.fetch("/team/workspaces"); return { workspace: "personal", team: "" }; }; d.el("home-field").value = "remember the milk"; return d.ctx.submitHome(); }, ["GET", "/team/workspaces"]],
    "mailing an invite": ["general", (d) => { some(d); d.run(`lastSignInFor = "u9"; lastSignInEmail = "cy@example.com"`); return d.ctx.emailSignInInvite(); }, ["POST", "/team/members/invite"], { link: "https://brain.example/i/x", emailed: true }],
    "a question about the notes": ["general", (d) => { d.el("recall-input").value = "salary"; return d.ctx.sendRecall(); }, ["POST", "/recall"], { results: [{ id: "a", content: "Salary", tags: [], score: 90, created_at: 1 }] }],
    "hiding the text of notifications": ["notifications", (d) => {
      d.ctx.currentPushSubscription = async () => { await d.ctx.fetch("/push/vapid-public-key"); return { toJSON: () => ({ endpoint: "https://push.example/1" }) }; };
      d.run("notificationsSubscribed = true");
      return d.ctx.setNotificationsContentFree(true);
    }, ["GET", "/push/vapid-public-key"]],
    "notifications on this device": ["notifications", (d) => {
      d.ctx.Notification = { requestPermission: async () => "granted" };
      d.ctx.navigator.serviceWorker = { register: async () => ({ pushManager: { subscribe: async () => ({ toJSON: () => ({ endpoint: "https://push.example/1" }) }) } }) };
      d.ctx.urlBase64ToUint8Array = () => [];
      return d.ctx.enableNotifications().catch(() => {});
    }, ["GET", "/push/vapid-public-key"], { publicKey: "A" }],
  };
  it.each(Object.entries(CHANGES).flatMap(([name, c]) => [[name, "done", c], [name, "refused", c]] as const))("%s, %s: the next person is told nothing, and nothing more is sent", async (_name, how, [section, press, asks, more]) => {
    const d = await boot(section);
    const back = d.late(...asks);
    void press(d);
    for (let i = 0; i < 3; i++) await settle();
    away(d);
    const [sent, said] = [d.sent.length, d.toasts.length];
    const downloads: unknown[] = [];
    d.ctx.downloadTextFile = (...x: unknown[]) => downloads.push(x);
    await back(how === "refused" ? FAILED : { body: { ...(CHANGED.body as object), ...more } });
    for (let i = 0; i < 3; i++) await settle();
    expect(d.toasts.slice(said)).toEqual([]);
    expect([d.sent.slice(sent).filter((r) => r.method !== "GET").map((r) => r.path), downloads]).toEqual([[], []]);
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(false);
    expect(["siem-key-value", "settings-backup-value", "settings-keys-value", "account-sync-token", "team-token-value", "team-sso-link"].map((id) => d.el(id).textContent)).toEqual(["", "", "", "", "", ""]);
  });

  /** Two notes that hold a card number: the question about them is one, and after the yes they go one by one. */
  const WARNED: Reply = { status: 409, body: { ok: false, code: "sensitive_warning", error: "sensitive_warning", kind: "payment_card", team: { id: "ws-a", name: "Alpha" } } };
  it.each<[string, (d: D) => unknown]>([
    ["moving several notes", async (d) => { d.run("TEAM_MODE = true"); await d.ctx.loadTeams(); d.run(`renderedEntries = ["a", "b"].map((id) => ({ id, content: id, workspace: "personal", tags: [] })); for (const e of renderedEntries) selectedMemoryIds.add(e.id)`); await d.ctx.confirmBulkMove(); d.run(`confirmChoice = { ...(confirmChoice || {}), value: "ws-a" }`); asked(d); }],
    ["undoing the move of several notes", (d) => d.ctx.undoBulkMove([{ id: "a", from: "ws-a" }, { id: "b", from: "ws-a" }])],
  ])("%s with a card number in them: after the yes too, the rest stays", async (_name, press) => {
    const d = await boot("general");
    const shares = () => d.sent.filter((r) => r.path === "/share").map((r) => [r.body.id, r.body.confirm_sensitive]);
    const warned = [d.late("POST", "/share"), d.late("POST", "/share")];
    void press(d);
    for (let i = 0; i < 3; i++) await settle();
    for (const back of warned) await back(WARNED);
    const first = d.late("POST", "/share");
    asked(d);
    for (let i = 0; i < 3; i++) await settle();
    expect(shares()).toEqual([["a", undefined], ["b", undefined], ["a", "ws-a"]]);
    away(d);
    const said = d.toasts.length;
    await first({ body: { ok: true, fromWorkspaceId: "personal" } });
    expect([shares().length, d.toasts.slice(said)]).toEqual([3, []]);
    // The next person can move and undo their own.
    void d.ctx.undoBulkMove([{ id: "c", from: "personal" }]);
    for (let i = 0; i < 3; i++) await settle();
    expect(shares().at(-1)).toEqual(["c", undefined]);
  });

  it("what was said to the last person is off the screen, with its Undo", async () => {
    const d = await boot("general");
    const toast = d.el("app-toast");
    toast.innerHTML = "Note “Salary”: refused";
    toast.classList.add("visible");
    away(d);
    expect([toast.innerHTML, toast.classList.contains("visible")]).toEqual(["", false]);
  });

  it("a restore stops: no more of the last person's backup goes into the lockers of the next", async () => {
    const d = await boot("backup");
    const file = { name: "b.json", arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ entries: [{ id: "a" }, { id: "b" }, { id: "c" }] })).buffer };
    d.ctx.pickBackupFile = async () => file;
    const parts = () => d.sent.filter((r) => r.path === "/import").length;
    const [first, second] = [d.late("POST", "/import"), d.late("POST", "/import")];
    const restoring = d.ctx.restoreFromBackup();
    for (let i = 0; i < 3; i++) await settle();
    asked(d);
    for (let i = 0; i < 3; i++) await settle();
    await first({ body: { ok: true, imported: 1, next_offset: 1, remaining_entries: 2 } });
    expect(parts()).toBe(2);
    away(d);
    const shown = d.el("restore-section").innerHTML;
    await second({ body: { ok: true, imported: 1, next_offset: 2, remaining_entries: 1 } });
    await restoring;
    expect([parts(), d.el("restore-section").innerHTML, d.toasts]).toEqual([2, shown, []]);
  });

  it("what was asked and found is off the screen, and a summary that comes late is not shown", async () => {
    const d = await boot("upkeep");
    let left = 1;
    d.el("recall-messages").children.push({ id: "", remove: () => left-- });
    const btn = d.el("digest-try"), back = d.late("GET", "/digest");
    void d.ctx.runDigest("pay", btn);
    await settle();
    const working = btn.innerHTML;
    away(d);
    await back({ body: { ok: true, synthesis: "Salary is 100", source_count: 2 } });
    expect([left, btn.innerHTML]).toEqual([0, working]);
  });

  it("nor is the question before a restore asked", async () => {
    const d = await boot("backup");
    d.ctx.pickBackupFile = async () => ({ name: "b.json", arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ entries: [{ id: "a" }] })).buffer });
    const back = d.late("GET", "/team/workspaces");
    const restoring = d.ctx.restoreFromBackup();
    for (let i = 0; i < 3; i++) await settle();
    away(d);
    await back();
    await restoring;
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(false);
  });

  it("nor the question about a number in a note that the last person was undoing", async () => {
    const d = await boot();
    const back = d.late("POST", "/undo");
    const undoing = d.ctx.undoMany(["a"]);
    await settle();
    away(d);
    await back({ status: 409, body: { ok: false, code: "sensitive_warning", kind: "card", team: { id: "ws-a", name: "Alpha" }, error: "raw" } });
    expect(d.el("confirm-dialog").classList.contains("open")).toBe(false);
    await undoing;
  });

  it("a question of the last person is gone, with its words", async () => {
    const d = await boot("sign-in");
    d.ctx.askUnlinkGroup(GROUP);
    d.ctx.forgetOrganization();
    expect([d.el("confirm-dialog").classList.contains("open"), d.el("confirm-title").textContent, d.el("confirm-body").textContent]).toEqual([false, "", ""]);
  });

  it("a read of the settings that was on its way is not theirs", async () => {
    const d = await boot();
    const back = d.late("GET", "/config");
    const before = d.ctx.loadOrgConfig();
    await settle();
    d.ctx.forgetOrganization();
    d.w.config.SENSITIVE_CHECK = "warn";
    await d.ctx.loadOrgConfig();
    await back();
    await before;
    expect(d.line("sensitive")).toBe("Warn");
  });
});

it("a page that opens after an answer has its own step back", async () => {
  const d = await boot();
  const steps: unknown[] = [];
  d.ctx.closeSettings();
  d.ctx.history = { replaceState() {}, pushState: (s: unknown) => steps.push(s), go() {} };
  d.run("backKept = 0; backGoing = false; pageBackButton = () => ORG_SECTIONS.some((s) => orgOpen[s]) || null");
  await d.ctx.openSettings("data", "history");
  await settle();
  expect([d.el("org-page-history").hidden, steps.length]).toEqual([false, 2]);
});

it("the activity stays away from somebody who turned out to be a member while it was being asked", async () => {
  const d = await boot();
  d.run("TEAM_MODE = null; teamMembers = []; teamIsAdmin = null; readsLogged = null");
  d.w.config.ACCESS_LOG = "on";
  const back = d.late("GET", "/config");
  const first = d.ctx.maybeRevealActivity();
  await settle();
  d.run("teamIsAdmin = false");
  d.ctx.maybeRevealActivity();
  await back();
  await first;
  expect([d.el("team-activity").style.display, d.el("settings-activity-member").textContent]).toEqual(["none", d.ctx.t("settingsPage.activityAdminOnly")]);
});

describe("log streams", () => {
  const type = (d: D, url: string) => { d.ctx.openSiemForm(); d.el("siem-kind").value = "generic"; d.el("siem-field-url").value = url; };
  const added = (key?: string): Reply => ({ body: { ok: true, stream: { id: "s1" }, ...(key ? { signing_key: key } : {}) } });

  it("a form opened since keeps what is typed, never shows the key of the first, and that is said", async () => {
    const d = await boot("logs");
    type(d, "https://one.example/in");
    const back = d.late("POST", "/siem/streams");
    const adding = d.ctx.addSiemStream();
    await settle();
    d.ctx.cancelSiemForm();
    type(d, "https://two.example/in");
    await back(added("whsec_first"));
    await adding;
    expect([d.el("siem-field-url").value, d.el("siem-form").hidden, d.el("siem-key-value").textContent]).toEqual(["https://two.example/in", false, ""]);
    expect(d.said()).toContain("To get a key, remove it and add it again.");
  });

  it("an older list does not replace a newer one", async () => {
    const d = await boot("logs");
    const list = (name: string): Reply => ({ body: { ok: true, streams: [{ id: name, kind: "generic", name, host: "log.example", enabled: true, failing_since: null }] } });
    const [first, second] = [d.late("GET", "/siem/streams"), d.late("GET", "/siem/streams")];
    const reads = [d.ctx.loadSiemStreams(), d.ctx.loadSiemStreams()];
    await settle();
    await second(list("Newer"));
    await first(list("Older"));
    await Promise.all(reads);
    expect(d.run("siemStreams.map((s) => s.name)")).toEqual(["Newer"]);
  });
});

describe("a form left when there is no room for another gives the keyboard to the title", () => {
  it.each([
    ["security", "holds", "hold-new", "cancelHoldForm"], ["security", "networks", "network-new", "cancelNetworkForm"], ["logs", "siem", "siem-new", "cancelSiemForm"],
  ])("%s, %s", async (section, page, button, cancel) => {
    const d = await boot(section);
    const full = [...Array(50)].map((_, i) => ({ id: `x${i}`, range: "192.0.2.1", kind: "generic", name: "N", host: "h", scope: "all", target: null, started_at: 1, started_by: { id: "o", name: "O" }, ended_at: null, enabled: true }));
    d.ctx.full = full;
    d.run("holds = { ok: true, max: 20, holds: full }; networks = { ...networks, networks: full }; siemStreams = full.slice(0, 3)");
    const before = [d.el(button).focused, d.el(`org-title-${page}`).focused];
    d.ctx[cancel]();
    expect(d.el(button).hidden).toBe(true);
    expect([d.el(button).focused, d.el(`org-title-${page}`).focused]).toEqual([before[0], before[1] + 1]);
  });
});

describe("a question whose answer comes late does not open", () => {
  const PREVIEW: Reply = { body: { ok: true, locker: { id: "ws-a", name: "Alpha" }, adds: [], admins: [], atLimit: 0 } };
  const open = (d: D) => d.el("confirm-dialog").classList.contains("open");

  it("over a newer question", async () => {
    const d = await boot("sign-in");
    d.run(`syncGroups = [{ id: "g1", name: "Sales", locker: null, admins: [], people: 1, placed: 0 }]`);
    const back = d.late("PUT", "/settings/scim/groups/g1");
    const picking = d.ctx.pickGroupLocker(0, "ws-a");
    await settle();
    d.ctx.openDangerConfirm({ title: "Another", body: "", confirmLabel: "Yes", onConfirm() {} });
    await back(PREVIEW);
    await picking;
    expect(d.el("confirm-title").textContent).toBe("Another");
  });

  const LATE: Record<string, [string, [string, string], (d: D) => unknown, Reply?]> = {
    "sharing the My Locker of a removed person": ["security", ["GET", "/team/members"], (d) => d.ctx.openLeaverShare(0, true)],
    "keeping notes for a while": ["security", ["GET", "/team/members"], (d) => d.ctx.openHoldForm()],
    "making somebody an admin": ["general", ["GET", "/script-keys"], (d) => { d.run(`teamMembers = [{ userId: "u9", name: "Cy" }]; personOpen = "u9"`); return d.ctx.askPersonRole("u9", "admin"); }, { body: { ok: true, keys: [] } }],
    "moving a note": ["general", ["GET", "/team/workspaces"], (d) => { d.run("moveTargets = () => ['ws-a']; teamsReady = () => fetch(`${WORKER_URL}/team/workspaces`)"); return d.ctx.openMove("m1", "personal"); }],
    "a first passkey": ["general", ["GET", "/sign-in/passkey/list"], (d) => { d.ctx.PublicKeyCredential = Object.assign(function () {}, { parseCreationOptionsFromJSON() {}, parseRequestOptionsFromJSON() {} }); d.ctx.navigator.credentials = {}; return d.ctx.offerFirstPasskey(); }, { body: { ok: true, mayAdd: true, allowed: true, passkeys: [] } }],
  };
  it.each(Object.entries(LATE))("%s: a newer question stays, and nothing opens behind it", async (_name, [section, asks, start, reply]) => {
    for (const newer of [false, true]) {
      const d = await boot(section);
      const back = d.late(...asks);
      const going = start(d);
      await settle();
      if (newer) d.ctx.openDangerConfirm({ title: "Another", body: "", confirmLabel: "Yes", onConfirm() {} });
      await back(reply);
      await going;
      const opened = [d.el("confirm-title").textContent, d.run("!!leaverShare || !!holdTargets")];
      if (newer) expect(opened).toEqual(["Another", false]);
      else expect(opened).not.toEqual(["", false]);
      expect(d.el("hold-new").disabled).toBeFalsy();
    }
  });

  it("what waits for a decision is said instead, when the page was left", async () => {
    const d = await boot();
    const back = d.late("POST", "/leavers/settings");
    const saving = d.ctx.saveLeavers(false);
    await settle();
    d.ctx.closeOrganization();
    await back({ status: 409, body: { ok: false, code: "leavers_waiting", seen: '["k1"]' } });
    await saving;
    expect([open(d), d.said()]).toEqual([false, "A My Locker still waits for a decision. Decide about it first."]);
  });
});

it("the list of people who were removed: an older answer does not bring back who was erased", async () => {
  const d = await boot();
  const shows = (name: string) => ({ body: { ok: true, sync: false, people: [{ id: name, name, email: null, removed_at: 1, stops: "" }] } });
  d.run("personOpen = 'removed'");
  const [older, newer] = [d.late("GET", "/team/members/removed"), d.late("GET", "/team/members/removed")];
  const all = [d.ctx.loadRemoved(), d.ctx.loadRemoved()];
  await settle();
  await newer(shows("Bo"));
  await older(shows("Ada"));
  await Promise.all(all);
  expect(d.el("people-gone-body").innerHTML).toMatch(/Bo/);
  expect(d.el("people-gone-body").innerHTML).not.toMatch(/Ada/);
});

it("days that are being typed stay when the page is drawn again, and go with a save, a read and the person", async () => {
  const d = await boot();
  const days = d.el("access-days");
  days.value = "30";
  d.ctx.renderSettingsValues();
  expect(days.value).toBe("30");
  await d.ctx.loadOrgConfig();
  expect(days.value).toBe("90");
  days.value = "30";
  d.ctx.forgetOrganization();
  expect(days.value).toBe("90");
});

describe("the form of a time, when the list is read again", () => {
  it.each([["90", "30", ""], ["60", "60", ""]])("with %s in it: %s, and what was counted is asked again", async (typed, shows) => {
    const d = await boot();
    d.ctx.openRetentionForm(1);
    d.el("retention-days").value = typed;
    d.run(`noteTimeSeen = 2`);
    d.el("retention-preview").textContent = "2 notes";
    d.w.lockers[1].days = 30;
    await d.ctx.loadRetention();
    expect([d.el("retention-days").value, d.run("noteTimeLocker.days"), d.run("noteTimeSeen"), d.el("retention-preview").textContent]).toEqual([shows, 30, null, ""]);
  });

  it("unchanged, it leaves the form alone", async () => {
    const d = await boot();
    d.ctx.openRetentionForm(1);
    d.el("retention-days").value = "60";
    d.run(`noteTimeSeen = 2`);
    await d.ctx.loadRetention();
    expect([d.el("retention-days").value, d.run("noteTimeSeen")]).toEqual(["60", 2]);
  });
});

describe("a change made while an older answer is on its way", () => {
  const MOVED = { id: "m1", from: { id: "ws-a", name: "Alpha" }, to: { id: "ws-b", name: "Beta" }, person: null as unknown, at: 1, until: Date.now() + 9e8, state: "moved", can_undo: true, moved: 2, doubled: 0, with_authors: 0, skills_renamed: [] };
  const UNDO = { ok: true, back: 2, people_back: 0, with_authors: 0, gone: 0, moved_on: 0, people_not_back: 0 };
  it.each([["/moves", "teams", "loadMerges", "settings-moves"], ["/leavers", "security", "loadLeavers", "leavers-moves"]])("%s: a merge that was made final does not come back", async (base, section, load, list) => {
    const d = await boot(section);
    const m = { ...MOVED, ...(base === "/leavers" ? { person: { id: "u1", name: "Ada" } } : {}) };
    const body = (x: object) => ({ body: { ok: true, available: true, can_change: true, on: true, kept: [], moves: [x] } });
    d.ctx.setMoves(base, [m]);
    expect(d.el(list).innerHTML).toContain(`data-onclick="askFinalMove('${base}', 0)"`);
    expect(d.el(list).innerHTML).toContain(`data-onclick="askUndoMove('${base}', 0)"`);
    const older = d.late("GET", base);
    const reading = d.ctx[load]();
    await settle();
    const [final, newer] = [d.late("POST", `${base}/finish`), d.late("GET", base)];
    d.ctx.askFinalMove(base, 0);
    void d.ctx.runConfirmAction();
    await settle();
    await final({ body: { ok: true, ...m, state: "final", can_undo: false } });
    await older(body(m));
    expect(d.el(list).innerHTML).not.toContain("askFinalMove");
    await newer(body({ ...m, state: "final", can_undo: false }));
    await reading;
    expect(d.el(list).innerHTML).not.toContain("askFinalMove");
  });

  it.each([["/moves", "teams", "loadMerges", "settings-moves"], ["/leavers", "security", "loadLeavers", "leavers-moves"]])("%s: one that is being undone does not get its buttons back, and is not asked for twice", async (base, section, load, list) => {
    const d = await boot(section);
    d.run("moveWait = 0");
    const m = { ...MOVED, ...(base === "/leavers" ? { person: { id: "u1", name: "Ada" } } : {}) };
    const body = (x: object) => ({ body: { ok: true, available: true, can_change: true, on: true, kept: [], moves: [x] } });
    d.ctx.setMoves(base, [m]);
    const [asks, undo] = [d.late("GET", `${base}/undo`), d.late("POST", `${base}/undo`)];
    void d.ctx.askUndoMove(base, 0);
    await settle();
    await asks({ body: UNDO });
    const older = d.late("GET", base);
    void d.ctx[load]();
    await settle();
    const last = d.late("GET", base);
    void d.ctx.runConfirmAction();
    await settle();
    await undo({ body: { ok: true, ...m, state: "undone", can_undo: false } });
    await older(body({ ...m, state: "undoing", can_undo: false }));
    expect(d.el(list).innerHTML).not.toContain("askUndoMove");
    await last(body({ ...m, state: "undone", can_undo: false }));
    expect(d.sent.filter((r) => r.path === `${base}/continue`)).toEqual([]);
  });

  const saveStorage = (d: D) => {
    d.ctx.openStorageForm();
    for (const [name, value] of Object.entries({ endpoint: "https://s3.example", bucket: "b", key_id: "K", secret_key: "S" })) d.el(`storage-field-${name}`).value = value;
    d.el("storage-mine").checked = true;
    return d.ctx.saveOwnStorage();
  };
  it.each(["the save", "turning it off"])("a backup saved and then turned off is off when %s answers last", async (last) => {
    const d = await boot("backup");
    const [saved, off] = [d.late("PUT", "/backup-storage"), d.late("DELETE", "/backup-storage")];
    void saveStorage(d);
    await settle();
    expect(d.sent.at(-1)!.path).toBe("/backup-storage");
    d.ctx.closeStorageForm();
    d.ctx.turnOffOwnStorage();
    void d.ctx.runConfirmAction();
    await settle();
    const [on, gone] = [{ body: { ok: true, on: true, host: "s3.example", region: "", bucket: "b", folder: "", every: "day", lockers: [], other_lockers: 0, my_locker: true, next_at: Date.now() + 9e6, last: null, running: null, problem: null } }, { body: { ok: true, on: false } }];
    // The Worker keeps what it was told last, whichever answer comes first.
    d.w.storage = gone.body;
    if (last === "the save") { await off(gone); await saved(on); } else { await saved(on); await off(gone); }
    expect([d.line("storage"), d.said()]).toEqual(["Off", expect.not.stringContaining("Saved")]);
  });
});
