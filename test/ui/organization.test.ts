/**
 * Settings > Logs & SIEM and Settings > Security: a line for each feature and a page behind it. The owner changes,
 * admins read, and for anybody else the two are not there. Who read or searched is a choice in the activity.
 */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const NAMES = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "RESEND_API_KEY", "SMTP2GO_API_KEY", "SENTRY_DSN"];
const TEAMS = [{ id: "ws-all", name: "Quillberry Toys", memberCount: 4, root: true, role: "owner", mode: "open" }];
const DAY = 86_400_000;
type Who = "owner" | "admin" | "member";
const stream = (over = {}) => ({ id: "s1", kind: "splunk", name: null, host: "splunk.quillberry.example", enabled: true, last_ok_at: Date.now() - 60_000, failing_since: null, error: null, ...over });
const read = (over = {}) => ({ id: 7, at: Date.now() - 60_000, person: { id: "usr-bram", name: "Bram" }, action: "searched", channel: "mcp", app: "Claude", lockers: [{ id: "ws-all", name: "Quillberry Toys" }], my_locker: false, notes: [], count: 3, words: "oak price", ...over });

async function boot(who: Who, o: { streams?: any[]; events?: any[]; config?: object; reports?: object; dsn?: boolean; locale?: "en" | "it"; hash?: string; first?: string; handle?: (r: Sent) => Reply | undefined | Promise<Reply | undefined> } = {}) {
  const w = { streams: o.streams ?? [], config: { ACCESS_LOG: "off", ACCESS_LOG_WORDS: "off", ACCESS_LOG_DAYS: 90, SENSITIVE_CHECK: "off", ...o.config } as any, dsn: o.dsn ?? false };
  const d = await bootDashboard({
    locale: o.locale, hash: o.hash, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: async (r) => {
      const special = await o.handle?.(r);
      if (special) return special;
      const settings = () => NAMES.map((name) => ({ name, source: name === "SENTRY_DSN" && w.dsn ? "saved" : "none", updatedBy: null, updatedAt: null }));
      if (r.path === "/settings/secrets") return who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: settings() } };
      if (r.path === "/settings/secrets/SENTRY_DSN") { w.dsn = r.method === "PUT"; return { body: { ok: true, settings: settings() } }; }
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: `usr-${who}`, name: "Olga", owner: who === "owner", settingsOwner: who === "owner" } } };
      if (r.path === "/team/members") return who === "member" ? { status: 403, body: { ok: false } } : { body: { ok: true, you: `usr-${who}`, ownerId: "usr-owner", members: [{ userId: "usr-owner", name: "Olga", role: "admin" }, { userId: "usr-bram", name: "Bram", role: "member" }] } };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: who !== "member" } };
      if (r.path === "/config" && r.method === "PATCH") { Object.assign(w.config, r.body); return { body: { ok: true, config: w.config } }; }
      if (r.path === "/config") return { body: { ok: true, config: w.config, defaults: {} } };
      if (r.path === "/siem/streams" && r.method === "GET") return { body: { ok: true, streams: w.streams } };
      if (r.path === "/access-log") return { body: { ok: true, events: o.events ?? [] } };
      if (r.path === "/warnings") return { body: { ok: true, on: false, access_log: false, kinds: [] } };
      if (r.path === "/error-reports") return { body: { ok: true, on: w.dsn, host: w.dsn ? "o1.ingest.example" : null, problem: null, ...o.reports } };
      if (r.path === "/app-rules") return { body: { ok: true, can_change: who === "owner", apps: [] } };
      if (r.path === "/networks") return { body: { ok: true, can_change: who === "owner", on: false, networks: [], max: 50, address: "203.0.113.7", suggested: "203.0.113.7", off_by_cloudflare: false } };
      return { body: { ok: true } };
    },
  });
  // The harness starts every element shown: these ship hidden.
  for (const id of ["siem-form", "siem-key", "siem-new"]) d.el(id).hidden = true;
  if (!o.hash) await d.ctx.openSettings(o.first ?? "logs");
  await settle();
  await settle();
  return { ...d, w, writes: () => d.sent.filter((r) => r.method !== "GET").map((r) => [r.method, r.path, r.body]), asked: () => d.paths().filter((p) => /^\/(siem|access-log|error-reports)/.test(p)) };
}
/** [id, name, warning colour, state] of each line. */
const lines = (d: any, section: string) => [...d.el(`${section}-lines`).innerHTML.matchAll(/id="org-line-([a-z]+)"[^]*?name">([^<]*)<[^]*?summary( org-warn)?">([^<]*)</g)].map((m: string[]) => [m[1], m[2], m[3] ?? "", m[4]]);
/** What of a section is on screen: its list, or a page. */
const shown = (d: any, section: string) => ["list", "page"].filter((x) => !d.el(`${section}-${x}`).hidden).concat((section === "logs" ? ["siem", "access", "download", "errors"] : ["sensitive", "apps", "networks", "holds", "retention"]).filter((x) => !d.el(`org-page-${x}`).hidden));
const fill = (d: any, values: Record<string, string>) => { for (const [k, v] of Object.entries(values)) d.el(`siem-field-${k}`).value = v; };

describe("who has the section", () => {
  it("a member does not, and nothing about it is asked, also from a link", async () => {
    for (const s of ["logs", "security"]) expect(HTML).toMatch(new RegExp(`id="settings-nav-${s}"[^>]* hidden>`));
    for (const o of [{ first: "logs" }, { first: "security" }, { hash: "#settings/logs/siem" }, { hash: "#settings/security/sensitive" }]) {
      const d = await boot("member", o);
      expect(d.paths().filter((p) => /^\/(networks|app-rules|holds|retention|warnings)/.test(p))).toEqual([]);
      expect([d.asked(), ...["settings-nav-logs", "settings-nav-security", "settings-section-logs", "settings-section-security", "settings-section-general"].map((id) => d.el(id).hidden)]).toEqual([[], true, true, true, true, false]);
    }
  });

  it("an admin reads all of it and can change none", async () => {
    const d = await boot("admin", { streams: [stream()], config: { ACCESS_LOG: "on" }, dsn: true });
    expect([d.el("settings-nav-logs").hidden, d.el("settings-nav-security").hidden]).toEqual([false, false]);
    expect(d.el("siem-list").innerHTML).toContain("Working. Last delivered");
    expect(d.el("siem-list").innerHTML).not.toContain("<button");
    expect([d.el("logs-owner-note").hidden, d.el("siem-new").hidden, d.el("error-reports-test").hidden, d.el("settings-field-SENTRY_DSN").hidden]).toEqual([false, true, true, true]);
    for (const id of ["access-toggle", "access-words", "access-days", "sensitive-mode"]) expect([id, d.el(id).disabled]).toEqual([id, true]);
    await d.ctx.saveOrgConfig({ ACCESS_LOG: "off" }, "access-error", "access-toggle");
    expect(d.writes()).toEqual([]);
    // Only the owner can download: no line, and a link to it stays on the list.
    expect(lines(d, "logs").map(([id]) => id)).toEqual(["siem", "access", "errors"]);
    expect([d.ctx.openOrgPage("logs", "download"), d.el("logs-list").hidden, d.el("org-page-download").hidden]).toEqual([false, false, true]);
  });
});

describe("the lists", () => {
  it("one line for each feature, and nothing else", async () => {
    const d = await boot("owner");
    expect(lines(d, "logs")).toEqual([["siem", "Send logs to a SIEM", "", "Off"], ["access", "Read and search log", "", "Off"], ["download", "Download the activity log", "", ""], ["errors", "Error reports", "", "Off"]]);
    expect(lines(d, "security")).toEqual([["sensitive", "Sensitive data check", "", "Off"], ["warnings", "Odd activity warnings", "", ""], ["apps", "AI app rules", "", ""], ["networks", "Allowed networks", "", ""], ["holds", "Legal hold", "", ""], ["retention", "Keep notes for a set time", "", ""]]);
    expect(shown(d, "logs")).toEqual(["list"]);
    for (const s of ["logs", "security"]) expect(HTML).toMatch(new RegExp(`<div id="${s}-list">\\s*<h2[^>]*>[^<]*</h2>\\s*<div id="${s}-lines"></div>\\s*</div>`));
  });

  it.each([
    ["working", { streams: [stream()], config: { ACCESS_LOG: "on", SENSITIVE_CHECK: "warn" }, dsn: true }, ["Working", "On", "On", "Warn"], []],
    ["not working", { streams: [stream(), stream({ id: "s2", failing_since: 5 })], config: { SENSITIVE_CHECK: "block" }, dsn: true, reports: { on: false, problem: "x" } }, ["Not getting through", "Off", "Not working", "Block"], ["siem", "errors"]],
    ["nothing delivered yet", { streams: [stream({ last_ok_at: null })] }, ["On", "Off", "Off", "Off"], []],
    ["paused", { streams: [stream({ enabled: false, failing_since: 5 })] }, ["Off", "Off", "Off", "Off"], []],
    ["not read", { handle: (r: Sent) => (["/config", "/siem/streams"].includes(r.path) ? { status: 500, body: {} } : undefined) }, ["Could not be read", "Could not be read", "Off", "Could not be read"], ["siem", "access", "sensitive"]],
  ])("the state at the right: %s", async (_name, o, states, warned) => {
    const all = await boot("owner", o as object).then((d) => [...lines(d, "logs"), ...lines(d, "security")].filter(([id]) => !["download", "warnings", "apps", "networks", "holds", "retention"].includes(id)));
    expect(all.map((l) => l[3])).toEqual(states);
    expect(all.filter((l) => l[2]).map(([id]) => id)).toEqual(warned);
  });

  it("a line opens its page, with the focus on its title, and back returns to that line", async () => {
    const d = await boot("owner");
    d.ctx.openOrgPage("logs", "errors");
    expect([shown(d, "logs"), d.el("org-title-errors").focused]).toEqual([["page", "errors"], 1]);
    d.ctx.closeOrgPage("logs");
    expect([shown(d, "logs"), d.el("org-line-errors").focused]).toEqual([["list"], 1]);
    // The section's own item in the menu goes back to the list too.
    d.ctx.openOrgPage("logs", "siem");
    await d.ctx.showSettingsSection("logs");
    expect(shown(d, "logs")).toEqual(["list"]);
  });

  it("a link opens the page, and one to a page that is not there opens the list", async () => {
    const at = async (hash: string, section: string) => shown(await boot("owner", { hash }), section);
    expect(await at("#settings/logs/siem", "logs")).toEqual(["page", "siem"]);
    expect(await at("#settings/security/sensitive", "security")).toEqual(["page", "sensitive"]);
    expect(await at("#settings/logs/sensitive", "logs")).toEqual(["list"]);
    expect(await at("#settings/logs", "logs")).toEqual(["list"]);
  });

  it("asks only for what the section shows", async () => {
    const security = await boot("owner", { first: "security" });
    expect([security.asked(), security.paths().filter((p) => ["/app-rules", "/holds", "/networks", "/retention"].includes(p)).sort()]).toEqual([[], ["/app-rules", "/holds", "/networks", "/retention"]]);
    expect((await boot("owner")).asked().sort()).toEqual(["/error-reports", "/siem/streams"]);
  });
});

describe("the activity log to a SIEM", () => {
  it("says that search words are sent only while they are kept", async () => {
    for (const [config, said] of [[{ ACCESS_LOG: "on", ACCESS_LOG_WORDS: "on" }, true], [{ ACCESS_LOG: "on" }, false], [{ ACCESS_LOG_WORDS: "on" }, false]] as const) {
      expect((await boot("owner", { config })).el("siem-words").hidden).toBe(!said);
    }
  });

  it("says of each whether it works, since when it fails and why, or that it is paused", async () => {
    const d = await boot("owner", { streams: [
      stream(), stream({ id: "s2", kind: "sentinel", failing_since: Date.now() - DAY, error: { code: "refused", status: 403, type: "<b>x</b>" } }), stream({ id: "s3", kind: "generic", enabled: false, name: "Night watch" }),
    ] });
    const html = d.el("siem-list").innerHTML;
    for (const text of ["Splunk", "splunk.quillberry.example", "Microsoft Sentinel", "Not getting through since", "it does not accept this key (HTTP 403, &lt;b&gt;x&lt;/b&gt;)", "Paused. What happens meanwhile is sent when you resume.", "Night watch", 'aria-label="Resume Night watch"']) expect(html).toContain(text);
    expect(html).not.toContain("<b>x");
    expect([d.el("siem-new").hidden, d.el("siem-full").hidden]).toEqual([true, false]);
  });

  it("shows the fields of the chosen system, empties the others, and checks before it sends", async () => {
    const d = await boot("owner");
    d.ctx.openSiemForm();
    fill(d, { url: "https://splunk.example", token: "typed-for-splunk" });
    d.el("siem-kind").value = "elastic";
    d.ctx.syncSiemForm();
    const open = ["url", "token", "tenant", "app_id", "secret", "endpoint", "rule_id", "stream", "api_key", "index"].filter((n) => !d.el(`siem-row-${n}`).hidden);
    expect([open, d.el("siem-field-token").value]).toEqual([["url", "api_key", "index"], ""]);
    await d.ctx.addSiemStream();
    expect(d.el("siem-error").textContent).toBe("Fill in every empty field before saving.");
    fill(d, { url: "http://elastic.example", api_key: "k", index: "logs" });
    await d.ctx.addSiemStream();
    expect(d.el("siem-error").textContent).toBe("The address must start with https://.");
    expect(d.writes()).toEqual([]);
    fill(d, { url: " https://elastic.example " });
    await d.ctx.addSiemStream();
    expect(d.writes()).toEqual([["POST", "/siem/streams", { kind: "elastic", name: "", url: "https://elastic.example", api_key: "k", index: "logs" }]]);
    expect([d.el("siem-form").hidden, d.el("siem-field-api_key").value]).toEqual([true, ""]);
  });

  it("opens empty again after Cancel, with the first system", async () => {
    const d = await boot("owner");
    d.ctx.openSiemForm();
    d.el("siem-kind").value = "generic";
    d.ctx.syncSiemForm();
    fill(d, { url: "https://hook.example" });
    d.el("siem-name").value = "Ours";
    d.ctx.cancelSiemForm();
    d.ctx.openSiemForm();
    expect([d.el("siem-kind").value, d.el("siem-field-url").value, d.el("siem-name").value, d.el("siem-row-token").hidden]).toEqual(["splunk", "", "", false]);
  });

  it("a refusal keeps what was typed", async () => {
    const d = await boot("owner", { handle: (r) => (r.method === "POST" ? { status: 400, body: { ok: false, error: "That address is private." } } : undefined) });
    d.ctx.openSiemForm();
    d.el("siem-kind").value = "generic";
    fill(d, { url: "https://10.0.0.1" });
    await d.ctx.addSiemStream();
    expect([d.el("siem-error").textContent, d.el("siem-field-url").value, d.el("siem-form").hidden]).toEqual(["That address is private.", "https://10.0.0.1", false]);
  });

  it("the signing key shows once and leaves with the section, also when its answer comes late", async () => {
    let go = () => {};
    let wait: Promise<void> | undefined;
    const d = await boot("owner", { handle: async (r) => { if (r.method !== "POST") return undefined as any; await wait; return { body: { ok: true, stream: stream({ kind: "generic" }), signing_key: "whsec_shown_once" } }; } });
    const add = () => { d.ctx.openSiemForm(); d.el("siem-kind").value = "generic"; fill(d, { url: "https://hook.example" }); return d.ctx.addSiemStream(); };
    await add();
    expect([d.el("siem-key").hidden, d.el("siem-key-value").textContent]).toEqual([false, "whsec_shown_once"]);
    await d.ctx.showSettingsSection("general");
    expect([d.el("siem-key").hidden, d.el("siem-key-value").textContent]).toEqual([true, ""]);
    await d.ctx.showSettingsSection("logs");
    d.ctx.openOrgPage("logs", "siem");
    await add();
    d.ctx.closeOrgPage("logs");
    expect([d.el("siem-key").hidden, d.el("siem-key-value").textContent]).toEqual([true, ""]);
    wait = new Promise((r) => { go = r; });
    const adding = add();
    await settle();
    d.ctx.closeSettings();
    go();
    await adding;
    expect([d.el("siem-key").hidden, d.el("siem-key-value").textContent]).toEqual([true, ""]);
  });

  it.each(["closeSettings", "hideSecrets", "forgetTypedSettings", "closeOrgPage", "openOrgPage", "showSettingsSection"])("a key typed and not saved is gone after %s", async (leave) => {
    const d = await boot("owner");
    d.ctx.openOrgPage("logs", "siem");
    d.ctx.openSiemForm();
    fill(d, { url: "https://splunk.example", token: "hec-secret" });
    d.el("settings-field-SENTRY_DSN").value = "https://key@o1.ingest.example/1";
    d.ctx[leave]("logs", "errors");
    if (leave !== "hideSecrets") expect(d.el("settings-field-SENTRY_DSN").value).toBe("");
    expect([d.el("siem-field-token").value, d.el("siem-field-url").value, d.el("siem-form").hidden]).toEqual(["", "", true]);
  });

  it("tests, pauses and removes one, the last only after a question", async () => {
    const d = await boot("owner", { streams: [stream()], handle: (r) => (r.path.endsWith("/test") ? { body: { ok: true, sent: false, error: { code: "no_answer", status: null, type: null } } } : undefined) });
    await d.ctx.testSiemStream("s1");
    expect(d.toasts.at(-1)!.message).toBe("The test did not arrive: it did not answer");
    await d.ctx.pauseSiemStream("s1");
    d.ctx.removeSiemStream("s1");
    expect(d.el("confirm-title").textContent).toBe("Stop sending to Splunk?");
    expect(d.writes()).toHaveLength(2);
    await d.confirm();
    expect(d.writes()).toEqual([["POST", "/siem/streams/s1/test", {}], ["PATCH", "/siem/streams/s1", { enabled: false }], ["DELETE", "/siem/streams/s1", undefined]]);
  });
});

describe("the download", () => {
  it("checks the dates here, and asks for the days and the format", async () => {
    const d = await boot("owner", { handle: (r) => (r.path === "/siem/download" ? { body: "when,who\n" } : undefined) });
    const saved: unknown[][] = [];
    d.ctx.downloadTextFile = (_doc: unknown, ...rest: unknown[]) => void saved.push(rest);
    const go = async (from: string, to: string) => { d.el("download-from").value = from; d.el("download-to").value = to; d.el("download-format").value = "csv"; await d.ctx.downloadActivity(); return d.el("download-error").textContent; };
    expect(await go("2026-12-02", "2026-12-01")).toBe("Pick two days, the first one before the second.");
    expect(await go("", "2026-12-01")).toBe("Pick two days, the first one before the second.");
    expect(await go("2026-11-01", "2026-12-02")).toBe("Pick 31 days or fewer.");
    expect(d.paths()).not.toContain("/siem/download");
    expect(await go("2026-12-01", "2026-12-31")).toBe("");
    expect(d.sent.at(-1)!.url).toBe(`${ORIGIN}/siem/download?from=2026-12-01&to=2026-12-31&format=csv`);
    expect(saved).toEqual([["when,who\n", "brainlocker-activity-2026-12-01-2026-12-31.csv", "text/csv"]]);
  });

  describe("of a long file", () => {
    const stop = (after: string, format: string) => (format === "csv" ? `"incomplete:${after}","2026-12-01",""\r\n` : `{"id":"incomplete:${after}","detail":{}}\n`);
    const run = async (format: string, rest: Reply, locale?: "it") => {
      const d = await boot("owner", { ...(locale && { locale }), handle: (r: any) => {
        if (r.path !== "/siem/download") return undefined;
        const after = new URL(r.url).searchParams.get("after");
        return after === null ? { body: `one\n${stop("admin.1.2.3", format)}` } : after === "admin.1.2.3" ? { body: `two\n${stop("note.4.5.3", format)}` } : rest;
      } } as any);
      const saved: string[] = [];
      d.ctx.downloadTextFile = (_doc: unknown, text: string) => void saved.push(text);
      d.el("download-from").value = d.el("download-to").value = "2026-12-01"; d.el("download-format").value = format;
      await d.ctx.downloadActivity();
      return { saved, error: d.el("download-error").textContent, asked: d.sent.filter((r) => r.path === "/siem/download").length };
    };

    it.each(["csv", "jsonl"])("puts the parts together, without the lines between them (%s)", async (format) => {
      expect(await run(format, { body: "three\n" })).toEqual({ saved: ["one\ntwo\nthree\n"], error: "", asked: 3 });
      // Nothing more was left.
      expect((await run(format, { body: "" })).saved).toEqual(["one\ntwo\n"]);
    });

    it("keeps what came when the rest does not, and says so on the screen", async () => {
      const kept = [`one\ntwo\n${stop("note.4.5.3", "csv")}`];
      expect(await run("csv", { status: 500, body: {} })).toEqual({ saved: kept, error: "The file is not complete. Its last line says so. Pick fewer days, or try again in a moment.", asked: 3 });
      expect((await run("csv", { status: 500, body: {} }, "it")).error).toContain("Il file non è completo");
    });

    it("saves nothing once the role has ended", async () => {
      expect((await run("csv", { status: 404, body: {} })).saved).toEqual([]);
    });
  });
});

describe("the switches", () => {
  it("sends only the setting that changed, and shows the answer without reading again", async () => {
    const d = await boot("owner");
    expect(d.el("access-options").hidden).toBe(true);
    const reads = d.sent.filter((r) => r.path === "/config" && r.method === "GET").length;
    await d.ctx.saveOrgConfig({ ACCESS_LOG: "on" }, "access-error", "access-toggle");
    await d.ctx.saveOrgConfig({ SENSITIVE_CHECK: "warn" }, "sensitive-error", "sensitive-mode");
    await d.ctx.saveAccessDays("30");
    expect(d.writes().map((w) => w[2])).toEqual([{ ACCESS_LOG: "on" }, { SENSITIVE_CHECK: "warn" }, { ACCESS_LOG_DAYS: 30 }]);
    expect([d.el("access-toggle").checked, d.el("access-options").hidden, d.el("access-days").value]).toEqual([true, false, "30"]);
    expect(d.el("sensitive-about").textContent).toContain("Asks before saving.");
    expect(d.sent.filter((r) => r.path === "/config" && r.method === "GET")).toHaveLength(reads);
  });

  it("a refusal puts the control back and says why, and a bad number is not sent", async () => {
    const d = await boot("owner", { handle: (r) => (r.method === "PATCH" ? { status: 403, body: { ok: false, code: "owner_only", error: "x" } } : undefined) });
    d.el("sensitive-mode").value = "block";
    await d.ctx.saveOrgConfig({ SENSITIVE_CHECK: "block" }, "sensitive-error", "sensitive-mode");
    expect([d.el("sensitive-mode").value, d.el("sensitive-error").textContent]).toEqual(["off", d.ctx.t("settingsPage.ownerChange")]);
    for (const days of ["6", "731", "7.5", ""]) await d.ctx.saveAccessDays(days);
    expect(d.writes()).toHaveLength(1);
    expect(d.el("access-error").textContent).toBe("Type a whole number from 7 to 730.");
  });
});

describe("who read or searched", () => {
  it("one line for each: person, what, locker, how much, the words, and the app. My Locker only how much", async () => {
    const d = await boot("owner", { config: { ACCESS_LOG: "on" }, events: [read({ words: "<i>oak</i>" }), read({ action: "read", lockers: [], my_locker: true, words: null, count: 1, app: null, channel: "dashboard" }), read({ lockers: [{ id: "ws-x", name: "Workshop" }], count: null, words: null }), read({ person: { id: "export-token", name: null }, action: "exported", channel: "script", app: null, words: null, count: 9 })] });
    await d.ctx.loadAccessLog();
    const html = d.el("access-list").innerHTML;
    expect(html).toContain("Bram · searched · Company Locker · 3 memories · “&lt;i&gt;oak&lt;/i&gt;”");
    expect(html).toContain("Bram · read · My Locker · 1 memory<");
    expect(html).toContain("Bram · searched · Workshop<");
    expect(html).toContain("Export token · exported · ");
    expect(html).toContain("· Claude<");
    expect(html).toContain("· the dashboard<");
  });

  it("filters by person and by what they did, and shows more from where the list ends", async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => read({ id: 9_000 - i }));
    const d = await boot("owner", { config: { ACCESS_LOG: "on" }, handle: (r) => (r.path === "/access-log" ? { body: { ok: true, events: r.url.includes("before=") ? [read({ words: "last one" })] : page1, next: r.url.includes("before=") ? null : 8951 } } : undefined) });
    await d.ctx.loadAccessLog();
    expect(d.el("access-person").innerHTML).toContain(">Bram</option>");
    d.el("access-person").value = "usr-bram";
    d.el("access-action").value = "searched";
    await d.ctx.loadAccessLog();
    expect(d.el("access-more").hidden).toBe(false);
    await d.ctx.loadAccessLog({ more: true });
    expect(d.sent.at(-1)!.url).toBe(`${ORIGIN}/access-log?limit=50&before=8951&person=usr-bram&action=searched`);
    expect(d.el("access-list").innerHTML).toContain("last one");
    expect([d.el("access-list").innerHTML.match(/activity-row/g)!.length, d.el("access-more").hidden]).toEqual([51, true]);
  });
});

describe("the read list in the activity", () => {
  const visit = async (d: any) => { await d.ctx.openSettings("activity"); await settle(); await settle(); };
  const choice = (d: any) => !d.el("activity-filter-reads").hidden;
  it("is a choice only while the log is on or has rows", async () => {
    for (const [o, there] of [[{ config: { ACCESS_LOG: "on" } }, true], [{ events: [read()] }, true], [{}, false]] as const) {
      const d = await boot("owner", { ...o, events: [...("events" in o ? o.events : [])], first: "general" });
      d.el("activity-filter-reads").hidden = true;
      await visit(d);
      expect(choice(d)).toBe(there);
    }
  });
  it("a member is not asked about it", async () => {
    const d = await boot("member", { first: "general", config: { ACCESS_LOG: "on" } });
    await visit(d);
    expect(d.asked()).toEqual([]);
  });
  it("takes the place of the history, also when the history answers later, and gives it back", async () => {
    const d = await boot("owner", { config: { ACCESS_LOG: "on" }, events: [read()] });
    const parts = () => [d.el("activity-history").hidden, d.el("activity-reads").hidden];
    d.ctx.setActivityFilter("reads", d.el("activity-filter-reads"));
    await settle();
    d.ctx.renderActivity();
    expect([parts(), d.el("access-list").innerHTML.includes("Bram · searched")]).toEqual([[true, false], true]);
    d.ctx.setActivityFilter("all", d.el("activity-filter-all"));
    expect(parts()).toEqual([false, true]);
  });
  it("the page of the log leads there, also for somebody alone, whose activity is not shown otherwise", async () => {
    const alone = (r: Sent) => (r.path === "/team/members" ? { body: { ok: true, you: "usr-owner", ownerId: "usr-owner", members: [{ userId: "usr-owner", name: "Olga", role: "admin" }] } } : r.path === "/team/workspaces" ? { body: { ok: true, teams: [], admin: true } } : undefined);
    const d = await boot("owner", { config: { ACCESS_LOG: "on" }, events: [read()], handle: alone });
    d.run("TEAM_MODE = false");
    d.ctx.openOrgPage("logs", "access");
    d.ctx.openReadList();
    await settle();
    await settle();
    expect([d.el("settings-sheet").classList.contains("open"), d.el("team-activity").style.display, d.el("activity-reads").hidden, d.el("access-list").innerHTML.includes("Bram · searched")]).toEqual([true, "", false, true]);
  });
});

describe("error reports", () => {
  it("saves the DSN like the other secrets, says where it goes, and tests it", async () => {
    const d = await boot("owner");
    expect(d.el("error-reports-state").textContent).toBe("Off.");
    d.el("settings-field-SENTRY_DSN").value = " https://key@o1.ingest.example/1 ";
    await d.ctx.saveErrorReports();
    expect(d.writes()).toEqual([["PUT", "/settings/secrets/SENTRY_DSN", { value: "https://key@o1.ingest.example/1" }]]);
    expect([d.el("error-reports-state").textContent, d.el("settings-field-SENTRY_DSN").value, d.el("error-reports-test").hidden, d.el("error-reports-save").hidden]).toEqual(["On. Sent to o1.ingest.example.", "", false, true]);
    await d.ctx.testErrorReports();
    expect(d.toasts.at(-1)!.message).toBe("Test sent. Look for it in Sentry.");
  });
  it("can be replaced and cleared with the buttons, and the page follows at once", async () => {
    const d = await boot("owner", { dsn: true });
    const shown = () => [d.el("error-reports-state").textContent, d.el("settings-field-SENTRY_DSN").hidden, d.el("error-reports-save").hidden, d.el("error-reports-test").hidden];
    expect(shown()).toEqual(["On. Sent to o1.ingest.example.", true, true, false]);
    d.ctx.replaceSettingValue("SENTRY_DSN");
    expect(shown()).toEqual(["On. Sent to o1.ingest.example.", false, false, false]);
    d.ctx.clearSettingValue("SENTRY_DSN");
    await d.confirm();
    expect(shown()).toEqual(["Off.", false, false, true]);
  });
  it("says when what is saved cannot work", async () => {
    const d = await boot("owner", { dsn: true, reports: { on: false, host: null, problem: "It must start with https://" } });
    expect(d.el("error-reports-state").textContent).toBe("Not working: It must start with https://");
  });
});

describe("the line on My Locker", () => {
  const note = (d: any) => !d.el("mem-logged-note").hidden;
  it("shows there only, while the log is on, and is asked for once", async () => {
    const d = await boot("member", { first: "general", config: { ACCESS_LOG: "on" } });
    const reads = () => d.sent.filter((r) => r.path === "/config").length;
    const before = reads();
    d.run(`TEAM_MODE = true; memoryLayerFilter = ""`);
    await d.ctx.syncLoggedNote();
    expect([note(d), reads()]).toEqual([false, before]);
    d.run(`memoryLayerFilter = "personal"`);
    await d.ctx.syncLoggedNote();
    await d.ctx.syncLoggedNote();
    expect([note(d), reads()]).toEqual([true, before + 1]);
    d.run(`memoryLayerFilter = "company"`);
    await d.ctx.syncLoggedNote();
    expect(note(d)).toBe(false);
  });
  it("is gone the moment the owner turns the log off", async () => {
    const d = await boot("owner", { config: { ACCESS_LOG: "on" } });
    d.run(`memoryLayerFilter = "personal"`);
    await d.ctx.syncLoggedNote();
    expect(note(d)).toBe(true);
    await d.ctx.saveOrgConfig({ ACCESS_LOG: "off" }, "access-error", "access-toggle");
    expect(note(d)).toBe(false);
  });
});

it("leaves nothing for the next person, also not from an answer that is still coming", async () => {
  let release = () => {};
  let hold = false;
  const d = await boot("owner", {
    streams: [stream({ name: "Night watch" })], config: { ACCESS_LOG: "on" }, dsn: true, events: [read()],
    handle: async (r) => { if (hold && r.method === "GET") await new Promise<void>((go) => { const before = release; release = () => { before(); go(); }; }); return undefined; },
  });
  const left = () => ["siem-list", "access-list", "access-person"].map((id) => d.el(id).innerHTML).join("") + d.el("error-reports-state").textContent;
  await d.ctx.loadAccessLog();
  d.ctx.openOrgPage("logs", "siem");
  expect(left()).toMatch(/Night watch[^]*oak price[^]*o1\.ingest/);
  hold = true;
  const late = d.ctx.loadOrganization("logs");
  const row = d.ctx.loadAccessLog();
  d.ctx.setActivityFilter("reads", d.el("activity-filter-reads"));
  await settle();
  d.ctx.forgetOrganization();
  release();
  await Promise.all([late, row]);
  expect(left()).not.toMatch(/Night watch|oak price|Bram|o1\.ingest/);
  expect([shown(d, "logs"), d.el("activity-filter-reads").hidden, d.el("activity-reads").hidden, d.run("activityFilter")]).toEqual([["list"], true, true, "all"]);
  expect(d.run(`JSON.stringify([orgConfig, siemStreams, errorReports, accessRows])`)).toBe("[null,null,null,[]]");
});

it("speaks Italian", async () => {
  const d = await boot("owner", { locale: "it", streams: [stream({ enabled: false })], config: { ACCESS_LOG: "on", SENSITIVE_CHECK: "block" }, events: [read()] });
  expect(d.el("siem-list").innerHTML).toContain("In pausa. Quello che succede intanto viene inviato quando riprendi.");
  await d.ctx.loadAccessLog();
  expect(lines(d, "logs").map((l) => l[3])).toEqual(["Spento", "Attivo", "", "Spento"]);
  expect(d.el("access-list").innerHTML).toContain("Bram · ha cercato · Locker aziendale · 3 ricordi");
  expect(d.el("sensitive-about").textContent).toContain("Non lo salva mai.");
});
