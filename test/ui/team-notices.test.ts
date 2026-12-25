/** A team's webhooks and failed notices on the Team screen, the email settings, and each person's own choice. */
import { describe, expect, it } from "vitest";
import { bootDashboard, HTML, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

const HOOK = { id: "h1", format: "teams", name: "<b>Site</b> channel", host: "x.environment.api.powerplatform.com", last: null };
type State = { role?: string; mode?: string; hooks?: object[]; ready?: boolean; failures?: object[]; config?: object; missing?: object; me?: object; admin?: boolean; team?: boolean; locale?: "en" | "it"; on?: (r: Sent) => Reply | undefined };

async function page(s: State = {}) {
  const d = await bootDashboard({
    locale: s.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      const given = s.on?.(r);
      if (given) return given;
      if (r.path === "/health") return { body: { ok: true, team: s.team ?? true } };
      if (r.path === "/team/workspaces") return { body: { ok: true, approvals: true, teams: [{ id: "ws-t", name: "Design", memberCount: 2, role: s.role ?? "owner", mode: s.mode ?? "approval", ...(s.mode && s.mode !== "approval" ? {} : { reviews: true }), people: [] }] } };
      if (r.path === "/team/members") return s.admin === false ? { status: 403, body: { ok: false } } : { body: { ok: true, you: "u1", members: [] } };
      if (r.path === "/team/webhooks" && r.method === "GET") return { body: { ok: true, ready: s.ready ?? true, webhooks: s.hooks ?? [] } };
      if (r.path === "/notifications/failures") return { body: { ok: true, failures: s.failures ?? [] } };
      if (r.path === "/config" && r.method === "GET") return { body: { ok: true, config: { EMAIL_PROVIDER: "off", EMAIL_FROM: "", ...s.config }, defaults: {} } };
      if (r.path === "/notifications/email") return { body: { ok: true, missing: { resend: "RESEND_API_KEY", smtp2go: null, cloudflare: "EMAIL", ...s.missing } } };
      if (r.path === "/notifications/me") return { body: { ok: true, email: true, available: true, ...s.me } };
      if (r.path === "/list") return { body: [] };
      return { body: { ok: true } };
    },
  });
  await settle();
  return d;
}
const openTeam = async (d: any) => { d.ctx.openLocker(d.run("teamWorkspaces[0].id")); await settle(); };
const shown = (d: any, id: string) => d.el(id).style.display !== "none";
const hooksSent = (d: any) => d.sent.filter((r: Sent) => r.path.startsWith("/team/webhooks") && r.method !== "GET").map((r: Sent) => [r.method, new URL(r.url).pathname + new URL(r.url).search, r.body]);
const last = (d: any) => d.toasts.at(-1)?.message;

describe("a team's webhooks", () => {
  it("are for its owners, and are asked for only on a team that reviews, or when the owner wants to see them", async () => {
    const member = await page({ role: "approver" });
    await openTeam(member);
    expect(member.el("team-one-lines").innerHTML).toBe("");
    // Not by its address either.
    member.ctx.openTeamPane("ws-t", "hooks");
    expect(member.el("team-part-hooks").hidden).toBe(true);
    const open = await page({ mode: "open" });
    await openTeam(open);
    expect(open.el("team-one-lines").innerHTML).toContain("openTeamPane('ws-t', 'hooks')");
    for (const d of [member, open]) expect(d.paths().filter((p: string) => /webhooks|failures/.test(p))).toEqual([]);
    await open.ctx.loadTeamNotices("ws-t");
    expect(open.paths().filter((p: string) => /webhooks|failures/.test(p))).toEqual(["/team/webhooks", "/notifications/failures"]);
    const reviews = await page();
    await openTeam(reviews); await openTeam(reviews);
    expect(reviews.paths().filter((p: string) => p === "/team/webhooks")).toHaveLength(1);
  });

  it("have a page of their own, reached from their locker's, that shows them at once", async () => {
    const d = await page({ mode: "open", hooks: [HOOK] });
    await openTeam(d);
    expect(d.el("team-part-hooks").hidden).toBe(true);
    d.ctx.openTeamPane("ws-t", "hooks");
    await settle();
    expect([d.el("team-part-main").hidden, d.el("team-part-hooks").hidden]).toEqual([true, false]);
    expect(d.el("team-hooks-list").innerHTML).toContain("channel");
    d.ctx.closeTeamPane();
    expect(d.el("team-one-lines").innerHTML).toMatch(/id="team-line-hooks".*?integration-category-summary">1</s);
  });

  it("show name, app, host and the last result, as text", async () => {
    const d = await page({ hooks: [HOOK, { ...HOOK, id: "h2", format: "generic", last: { ok: true, at: 1 } }, { ...HOOK, id: "h3", format: "discord", last: { ok: false, at: 1, error: "HTTP <500>" } }] });
    await openTeam(d);
    const html = d.el("team-hooks-list").innerHTML;
    for (const part of ["&lt;b&gt;Site&lt;/b&gt; channel", "Microsoft Teams", "Your own service", "Discord", "x.environment.api.powerplatform.com", "Nothing sent yet", "Delivered", "Not delivered: HTTP &lt;500&gt;"]) expect(html).toContain(part);
    expect(html).not.toContain("<b>");
  });

  it("adds one, forgets the address at once, and shows a signing key once", async () => {
    const d = await page({ on: (r) => (r.path === "/team/webhooks" && r.method === "POST" ? { status: 201, body: { ok: true, webhook: HOOK, signing_key: "KEY-1" } } : undefined) });
    await openTeam(d);
    d.el("team-hook-format").value = "generic";
    await d.ctx.submitWebhook();
    expect(d.el("team-hook-error").textContent).toContain("address");
    expect(hooksSent(d)).toEqual([]);
    d.el("team-hook-name").value = " Site ";
    d.el("team-hook-url").value = " https://hooks.example.com/secret ";
    await d.ctx.submitWebhook();
    await settle();
    expect(hooksSent(d)).toEqual([["POST", "/team/webhooks", { team: "ws-t", format: "generic", name: "Site", url: "https://hooks.example.com/secret" }]]);
    expect([d.el("team-hook-url").value, d.el("team-hook-name").value]).toEqual(["", ""]);
    expect(d.el("team-hook-key-value").textContent).toBe("KEY-1");
    expect(shown(d, "team-hook-key")).toBe(true);
    d.ctx.hideSecrets();
    expect([shown(d, "team-hook-key"), d.el("team-hook-key-value").textContent]).toEqual([false, ""]);
  });

  it("a refusal keeps what was typed and says why beside the form", async () => {
    const d = await page({ on: (r) => (r.path === "/team/webhooks" && r.method === "POST" ? { status: 400, body: { ok: false, error: "The address must start with https://" } } : undefined) });
    await openTeam(d);
    d.el("team-hook-url").value = "http://x";
    await d.ctx.submitWebhook();
    expect(d.el("team-hook-error").textContent).toBe("The address must start with https://");
    expect(d.el("team-hook-url").value).toBe("http://x");
  });

  it("tests one and says what came back; removes one only after asking", async () => {
    let ok = true;
    const d = await page({ hooks: [HOOK], on: (r) => (r.path === "/team/webhooks/test" ? (ok ? { body: { ok: true } } : { status: 502, body: { ok: false, error: "HTTP 404" } }) : undefined) });
    await openTeam(d);
    await d.ctx.testWebhook("h1");
    expect(last(d)).toBe("Test sent. Look in the channel.");
    ok = false;
    await d.ctx.testWebhook("h1");
    expect(last(d)).toContain("HTTP 404");
    d.ctx.removeWebhook("h1");
    expect(hooksSent(d).filter((c: any) => c[0] === "DELETE")).toEqual([]);
    expect(d.el("confirm-title").textContent).toContain("<b>Site</b> channel");
    await d.confirm();
    expect(hooksSent(d).at(-1)).toEqual(["DELETE", "/team/webhooks?team=ws-t&id=h1", undefined]);
  });

  it("need no NOTIFY_KEY: the form is offered and the key is never named, even when an older Worker says not ready", async () => {
    const d = await page({ ready: false });
    await openTeam(d);
    expect(shown(d, "team-hook-form")).toBe(true);
    expect(d.el("team-hooks-note").textContent).not.toContain("NOTIFY_KEY");
  });

  it("lists what could not be delivered for this team only", async () => {
    const f = (over: object) => ({ id: "f", channel: "email", type: "approval_waiting", team: { id: "ws-t", name: "Design" }, error: "Resend: <x> (HTTP 403)", attempts: 5, created_at: 1, ...over });
    const d = await page({ failures: [f({}), f({ channel: "webhook", type: "approval_reminder", error: "HTTP 410" }), f({ team: { id: "other", name: "Other" }, error: "OTHER" })] });
    await openTeam(d);
    const html = d.el("team-failures").innerHTML;
    for (const part of ["Email", "Webhook", "new request", "reminder", "Resend: &lt;x&gt; (HTTP 403)", "HTTP 410"]) expect(html).toContain(part);
    expect(html).not.toContain("OTHER");
  });

  it("says when they could not be read, and speaks Italian", async () => {
    const down = await page({ on: (r) => (r.path === "/team/webhooks" ? { status: 500, body: { ok: false } } : undefined) });
    await openTeam(down);
    expect(down.el("team-hooks-note").textContent).toContain("could not be loaded");
    const d = await page({ locale: "it", hooks: [HOOK] });
    await openTeam(d);
    for (const part of ["Ancora nessun invio", "Prova", "Rimuovi"]) expect(d.el("team-hooks-list").innerHTML).toContain(part);
  });
});

describe("the email settings", () => {
  /** The owner, an admin, or a member, as GET /settings/secrets and GET /team/me answer them. */
  const as = (who: "owner" | "admin" | "member", s: State = {}): State => ({
    ...s,
    on: (r) => s.on?.(r) ?? (r.path === "/settings/secrets" ? (who === "member" ? { status: 404, body: "Not found" } : { body: { ok: true, settings: [] } })
      : r.path === "/team/me" ? { body: { ok: true, profile: { userId: "u1", name: "Olga", owner: who === "owner", settingsOwner: who === "owner" } } } : undefined),
  });
  const open = async (d: any) => { await d.ctx.openSettings("notifications"); await settle(); };
  it("moved from the menu to Settings, Notifications, for the owner, read-only for an admin, and cost nothing until opened", async () => {
    expect(HTML).not.toContain('id="menu-email-btn"');
    const at = (id: string) => HTML.indexOf(`id="${id}"`);
    for (const id of ["email-provider", "email-from", "email-test"]) {
      expect([id, at(id) > at("settings-section-notifications") && at(id) < at("settings-section-integrations")]).toEqual([id, true]);
    }
    for (const [who, visible, editable] of [["owner", true, true], ["admin", true, false], ["member", false, false]] as const) {
      const d = await page(as(who));
      // Settings opens on General: nothing about email is read until Notifications is shown.
      await d.ctx.openSettings();
      await settle();
      expect(d.paths()).not.toContain("/notifications/email");
      await open(d);
      expect([who, d.el("settings-notify-body").hidden === false, d.paths().includes("/notifications/email")]).toEqual([who, visible, visible]);
      // A member's whole body is hidden, so what is inside it does not matter.
      expect([who, visible && !d.el("settings-email-actions").hidden, visible && !d.el("email-provider").disabled]).toEqual([who, editable, editable]);
    }
  });

  it("save the provider and the sender, and show the key or the binding each provider needs", async () => {
    const d = await page(as("owner"));
    await open(d);
    expect(d.el("email-missing").textContent).toBe("");
    d.el("email-provider").value = "resend";
    await d.ctx.saveEmailProvider();
    expect([d.el("settings-row-RESEND_API_KEY").hidden, d.el("settings-row-SMTP2GO_API_KEY").hidden]).toEqual([false, true]);
    expect(d.el("email-missing").textContent).toBe("");
    d.el("email-provider").value = "cloudflare";
    await d.ctx.saveEmailProvider();
    expect([d.el("settings-row-RESEND_API_KEY").hidden, d.el("settings-row-SMTP2GO_API_KEY").hidden]).toEqual([true, true]);
    expect(d.el("email-missing").textContent).toContain("EMAIL");
    d.el("email-from").value = " Brain <brain@example.com> ";
    await d.ctx.saveEmailFrom();
    expect(d.sent.filter((r: Sent) => r.method === "PATCH").map((r: Sent) => r.body)).toEqual([{ EMAIL_PROVIDER: "resend" }, { EMAIL_PROVIDER: "cloudflare" }, { EMAIL_FROM: "Brain <brain@example.com>" }]);
    expect(last(d)).toBe("Saved");
  });

  it("a refused value goes back, and a test says what the provider answered", async () => {
    const d = await page(as("owner", { config: { EMAIL_PROVIDER: "smtp2go" }, on: (r) => (r.method === "PATCH" ? { status: 400, body: { ok: false } } : r.path === "/settings/email/test" ? { status: 502, body: { ok: false, error: "SMTP2GO: HTTP 401" } } : undefined) }));
    await open(d);
    expect(d.el("email-provider").value).toBe("smtp2go");
    d.el("email-provider").value = "off";
    await d.ctx.saveEmailProvider();
    expect(d.el("email-provider").value).toBe("smtp2go");
    expect(d.el("email-error").textContent).not.toBe("");
    await d.ctx.testEmail();
    expect(d.el("email-error").textContent).toContain("SMTP2GO: HTTP 401");
  });
});

describe("each person's own choice of email", () => {
  const open = async (d: any) => { await d.ctx.openSettings("notifications"); await settle(); };
  it("is offered in Settings, Notifications where email can reach them, and saved", async () => {
    const d = await page();
    await open(d);
    expect(shown(d, "notifications-email-row")).toBe(true);
    expect(d.el("notifications-email-toggle").checked).toBe(true);
    await d.ctx.setEmailNotices(false);
    expect(d.sent.at(-1)).toMatchObject({ method: "POST", path: "/notifications/me", body: { email: false } });
    const none = await page({ me: { available: false } });
    await open(none);
    expect(shown(none, "notifications-email-row")).toBe(false);
  });

  it("goes back when it could not be saved", async () => {
    const d = await page({ on: (r) => (r.path === "/notifications/me" && r.method === "POST" ? { status: 500, body: { ok: false } } : undefined) });
    d.el("notifications-email-toggle").checked = false;
    await d.ctx.setEmailNotices(false);
    expect(d.el("notifications-email-toggle").checked).toBe(true);
  });

  it("is not asked for on a brain without a team, or where no team reviews: nothing sends an email there", async () => {
    for (const s of [{ team: false }, { mode: "open" }]) {
      const d = await page(s);
      await open(d);
      expect(d.paths()).not.toContain("/notifications/me");
      expect(shown(d, "notifications-email-row")).toBe(false);
    }
  });
});
