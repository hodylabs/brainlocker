/** Settings > Sign-in: the switches of passkeys, Google and single sign-on, and the owner's one for admins. The answers have the shapes of src/routes/config.ts and sign-in.ts. */
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN, settle, type Reply, type Sent } from "./_dashboard-harness";

type May = "settings" | "switches" | null;
const PAGE = { passkey: "passkeys", google: "google", sso: "sso" } as const;
const FIELD: Record<string, string> = { PASSKEY_SIGN_IN: "passkey", GOOGLE_SIGN_IN: "google", SSO_SIGN_IN: "sso" };
const names = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];

async function boot(o: { may: May; locale?: "it"; off?: string[]; setUp?: boolean; adminsMay?: boolean; only?: number; tokens?: "on" | "off"; handle?: (r: Sent) => Reply | undefined }) {
  const owner = o.may === "settings";
  const only_way = o.only ?? 0;
  const set_up = o.setUp ?? true;
  const ways: any = {
    ok: true, may: o.may, admins_may: o.adminsMay ?? o.may === "switches", code: { only_way }, token: { only_way },
    passkey: { on: true, only_way }, google: { on: true, set_up, only_way }, sso: { on: true, set_up, only_way },
  };
  for (const way of o.off ?? []) ways[way].on = false;
  const codes: any = { ok: true, on: true, mine: null, settings: { admins: false, can_change: owner, mail_ready: true, only_sso: false, failed_at: null } };
  const d = await bootDashboard({
    locale: o.locale, stored: {},
    answer: (r) => {
      const special = o.handle?.(r);
      if (special) return special;
      if (r.path === "/sign-in/options") return { body: { passkeys: true, tokens: (o.tokens ?? "on") === "on" } };
      if (r.path === "/settings/secrets") return { body: { ok: true, settings: set_up ? names.map((name) => ({ name, source: "saved", updatedAt: 1 })) : [] } };
      if (r.path === "/team/me") return { body: { ok: true, profile: { userId: "u1", name: "Olga", settingsOwner: owner } } };
      if (r.path === "/sign-in/methods") return { body: ways };
      if (r.path === "/sign-in/passkey/list") return { body: { ok: true, mayAdd: true, allowed: ways.passkey.on, ...(ways.passkey.on ? {} : { switchedOff: true }), passkeys: [] } };
      if (r.path === "/sign-in/token-status") return owner ? { body: { ok: true, tokenSignIn: "on", canTurnOff: true } } : { status: 403, body: { ok: false } };
      if (r.path === "/sign-in/codes") { if (r.method === "PUT") codes.on = r.body.on; return { body: codes }; }
      if (r.path === "/config" && r.method === "PATCH") {
        for (const [key, value] of Object.entries(r.body)) FIELD[key] ? (ways[FIELD[key]].on = value === "on") : key === "ADMINS_CHANGE_SIGN_IN" && (ways.admins_may = value === "on");
        return { body: { ok: true, config: {} } };
      }
      if (r.path === "/config") return { body: { ok: true, config: { REQUIRE_SSO: "off", MAX_SIGN_IN_AGE_DAYS: 0, TOKEN_SIGN_IN: o.tokens ?? "on" } } };
      return { body: { ok: true } };
    },
  });
  await d.ctx.openSettings("sign-in");
  for (let i = 0; i < 5; i++) await settle();
  const line = (id: string) => new RegExp(`id="org-line-${id}"[^]*?summary( org-warn)?">([^<]*)<`).exec(d.el("sign-in-lines").innerHTML)?.[2];
  const writes = () => d.sent.filter((r) => r.method !== "GET" && ["/config", "/sign-in/codes"].includes(r.path)).map((r) => r.body);
  const says = () => d.toasts.at(-1)?.message;
  return { ...d, ways, line, writes, says };
}

describe("a switch for each way in", () => {
  it("the owner turns one off after a question that says what happens and to how many, and on again without one", async () => {
    for (const [way, setting] of [["passkey", "PASSKEY_SIGN_IN"], ["google", "GOOGLE_SIGN_IN"], ["sso", "SSO_SIGN_IN"]] as const) {
      const d = await boot({ may: "settings", only: 3 });
      expect([way, d.el(`sign-in-method-${way}`).hidden, d.el(`sign-in-${way}-on`).checked, d.el(`sign-in-${way}-on`).disabled]).toEqual([way, false, true, false]);
      await d.ctx.switchSignInWay(way, false);
      const body = d.el("confirm-body").textContent;
      for (const said of ["is signed out", "are disconnected at their next request", "Nothing you set up is deleted", "3 people have no other way in here. Only a token would still let them in.", "you are signed out too"]) expect(body).toContain(said);
      expect(body.includes("can approve what waits")).toBe(way === "sso");
      expect(d.writes()).toEqual([]);
      await d.confirm();
      expect(d.writes()).toEqual([{ [setting]: "off" }]);
      expect([way, d.line(PAGE[way]), d.el(`sign-in-${way}-on`).checked, d.says()]).toEqual([way, "Off", false, "Saved"]);
      expect(d.el(`sign-in-${way}-note`).textContent).toContain("are kept");
      await d.ctx.switchSignInWay(way, true);
      expect(d.writes().at(-1)).toEqual({ [setting]: "on" });
      expect(d.line(PAGE[way])).not.toBe("Off");
    }
  });

  it("closing the question leaves it on, and the count is read again when asked", async () => {
    const d = await boot({ may: "settings", only: 0, tokens: "off" });
    d.ways.google.only_way = 1;
    d.el("sign-in-google-on").checked = false;
    await d.ctx.switchSignInWay("google", false);
    expect(d.el("confirm-body").textContent).toContain("1 person has no other way in here.");
    expect(d.el("confirm-body").textContent).not.toContain("Only a token");
    d.run("closeConfirm()");
    expect([d.writes(), d.el("sign-in-google-on").checked]).toEqual([[], true]);
  });

  it("nothing to switch before Google or single sign-on is set up", async () => {
    const d = await boot({ may: "settings", setUp: false });
    expect(["passkey", "google", "sso"].map((way) => d.el(`sign-in-method-${way}`).hidden)).toEqual([false, true, true]);
  });

  it.each([
    ["last_way_in", 409, "This is the last way in"], ["sign_in_with_link", 409, "Sign in once with it, then try again"], ["sso_required", 409, "Stop requiring it first"], ["settings_unread", 503, "cannot be read right now"], ["owner_only", 403, "Only the owner can do this."],
  ])("a refusal is said in words and the switch goes back: %s", async (code, status, words) => {
    const d = await boot({ may: "settings", handle: (r) => (r.method === "PATCH" ? { status, body: { ok: false, code, error: "x" } } : undefined) });
    await d.ctx.switchSignInWay("google", false);
    await d.confirm();
    expect(d.says()).toContain(words);
    expect([d.el("sign-in-google-on").checked, d.el("sign-in-google-on").disabled]).toEqual([true, false]);
  });

  it("says when it is done but not in the activity log", async () => {
    const d = await boot({ may: "settings", handle: (r) => (r.method === "PATCH" ? { body: { ok: true, logged: false } } : undefined) });
    await d.ctx.switchSignInWay("google", false);
    await d.confirm();
    expect(d.says()).toContain("The activity log could not be written");
  });
});

it.each([[undefined, 1], [false, 0]])("whoever turned off the way they signed in with gets the sign-in screen as it is now, or the word that it is not in the log (logged: %s)", async (logged, times) => {
  let off = false;
  const d = await boot({ may: "settings", handle: (r) => {
    if (r.method === "PATCH") { off = true; return logged === undefined ? undefined : { body: { ok: true, logged } }; }
    return off && r.path !== "/sign-in/options" ? { status: 401, body: { ok: false } } : undefined;
  } });
  const before = d.reloads.length + d.replaced.length;
  await d.ctx.switchSignInWay("passkey", false);
  await d.confirm();
  await settle();
  expect([d.run("AUTH_TOKEN"), d.reloads.length + d.replaced.length - before]).toEqual(["", times]);
  if (!times) expect(d.toasts.map((x) => x.message).join()).toContain("activity log");
});

describe("admins", () => {
  it("see the states and change none until the owner lets them", async () => {
    const d = await boot({ may: null, off: ["google"] });
    for (const id of ["sign-in-passkey-on", "sign-in-google-on", "sign-in-sso-on", "email-codes-on", "token-sign-in-select"]) expect([id, d.el(id).disabled]).toEqual([id, true]);
    expect([d.line("google"), d.el("sign-in-google-on").checked, d.el("sign-in-admins-row").hidden]).toEqual(["Off", false, true]);
    expect(d.el("sign-in-passkey-note").textContent).toBe("Only the owner can change this.");
  });

  it("allowed, move the switches and nothing else: not their own permission, not codes for admins", async () => {
    const d = await boot({ may: "switches", only: 2 });
    for (const id of ["sign-in-passkey-on", "sign-in-google-on", "sign-in-sso-on", "email-codes-on", "token-sign-in-select"]) expect([id, d.el(id).disabled]).toEqual([id, false]);
    expect([d.el("sign-in-admins-row").hidden, d.el("sign-in-admins").disabled, d.el("email-codes-admins").disabled, d.el("settings-google-actions").hidden]).toEqual([true, true, true, true]);
    await d.ctx.switchEmailCodes(false);
    expect(d.el("confirm-body").textContent).toContain("work again once codes are on again");
    expect(d.el("confirm-body").textContent).not.toContain("connected again");
    expect(d.el("confirm-body").textContent).toContain("2 people have no other way in here.");
    await d.confirm();
    await d.ctx.changeTokenSignIn("off");
    expect(d.el("confirm-body").textContent).toContain("2 people have no other way in here.");
    await d.confirm();
    expect(d.writes()).toEqual([{ on: false, admins: false }, { TOKEN_SIGN_IN: "off" }]);
  });

  it("hear that it is the owner's last way in, not theirs", async () => {
    const d = await boot({ may: "switches", handle: (r) => (r.method === "PATCH" ? { status: 409, body: { ok: false, code: "last_way_in", error: "x" } } : undefined) });
    await d.ctx.switchSignInWay("passkey", false);
    await d.confirm();
    expect(d.says()).toContain("the owner’s last way in");
  });

  it("the owner alone has the switch for it", async () => {
    const d = await boot({ may: "settings" });
    expect([d.el("sign-in-admins-row").hidden, d.el("sign-in-admins").checked]).toEqual([false, false]);
    await d.ctx.switchSignInAdmins(true);
    expect([d.writes(), d.el("sign-in-admins").checked]).toEqual([[{ ADMINS_CHANGE_SIGN_IN: "on" }], true]);
  });
});

it("everybody else reads that passkeys are off, and nothing of the last person stays", async () => {
  const d = await boot({ may: null, off: ["passkey"], handle: (r) => (r.path === "/sign-in/methods" || r.path === "/settings/secrets" ? { status: 404, body: "Not found" } : undefined) });
  expect([d.el("settings-passkeys-note").textContent, d.line("passkeys"), d.sent.some((r) => r.path === "/sign-in/methods")]).toEqual(["Signing in with a passkey is off here. Yours are kept.", "Off", false]);
  const owner = await boot({ may: "settings" });
  owner.run("forgetSignIn()");
  expect([owner.run("signInWays"), owner.el("sign-in-admins-row").hidden, owner.el("sign-in-method-google").hidden]).toEqual([null, true, true]);
});

it("in Italian too", async () => {
  const d = await boot({ may: "settings", only: 1, locale: "it" });
  expect(d.el("sign-in-google-label").textContent).toBe("Consenti di accedere con Google");
  await d.ctx.switchSignInWay("google", false);
  expect(d.el("confirm-body").textContent).toContain("1 persona non ha un altro modo di accedere qui.");
});
