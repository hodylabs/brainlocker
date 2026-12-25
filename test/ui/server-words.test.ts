import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bootDashboard, ORIGIN } from "./_dashboard-harness";

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(f => (f.isDirectory() ? files(join(dir, f.name)) : [join(dir, f.name)]));

/** Only a request that no screen makes gets these, or no person reads them. */
const NOT_ON_A_SCREEN = new Set([
  "bad_enabled", "bad_format", "bad_json", "bad_kind", "bad_kinds", "bad_networks", "bad_on", "bad_rule", "bad_scope", "bad_switch", "nothing_to_change",
  "https_only", "internal_error", "invalid_prompt_capsule", "invalid_request", "invalid_token", "unauthenticated", "too_many_candidates",
  "app_blocked", "sync_off",
  // The skill that could not be saved is named beside it (js/skills.js).
  "not_saved",
]);

const boot = async (locale: "en" | "it", status: number, body: unknown) =>
  bootDashboard({ locale, stored: { sb_url: ORIGIN, sb_token: "tok" }, answer: ({ path }) => (path === "/refused" ? { status, body } : undefined) });

describe("the Worker's refusals in the reader's language", () => {
  it("every code the Worker sends has words in Italian, or a screen that has its own", async () => {
    const d = await boot("it", 400, {});
    const words = d.run("I18N_REFUSED.it") as Record<string, string>;
    const screens = files("public/js").filter(f => !f.endsWith("i18n.js")).map(f => readFileSync(f, "utf8")).join("\n");
    const codes = new Set(files("src").flatMap(f => [...readFileSync(f, "utf8").matchAll(/(?:\bcode: |\bbad\(.*?, |(?:TeamAdminError|InvalidProjectInputError|Scope\w+Error)\([^;\n]*?, )"([a-z]+(?:_[a-z]+)+)"/g)].map(m => m[1])));
    expect(codes.size).toBeGreaterThan(100);
    expect([...codes].filter(c => !words[c] && !NOT_ON_A_SCREEN.has(c) && !screens.includes(`'${c}'`) && !new RegExp(`\\b${c}:`).test(screens)).sort()).toEqual([]);
  });

  it("puts them in the answer, with the number or the name in the Worker's sentence", async () => {
    const answer = async (locale: "en" | "it", body: unknown) => {
      const d = await boot(locale, 400, body);
      return d.run("fetch(WORKER_URL + '/refused').then(r => r.json().then(b => ({ ...b, status: r.status })))") as Promise<Record<string, unknown>>;
    };
    const full = { ok: false, code: "too_many_webhooks", error: "A team can have at most 10 webhooks. Remove one first" };
    expect(await answer("it", full)).toEqual({ ok: false, status: 400, code: "too_many_webhooks", error: "Un Locker può avere al massimo 10 webhook. Prima togline uno." });
    expect(await answer("en", full)).toEqual({ ...full, status: 400 });
    expect((await answer("it", { ok: false, code: "locker_closed", error: "What is this is closed. Nothing in it was changed." })).error).toMatch(/^What is this è chiuso\./);
    expect((await answer("it", { ok: false, code: "code_not_enough", error: "You signed in with a code from an email." })).error).toMatch(/^Hai effettuato l’accesso con un codice/);
    // Whoever never said who uses this may be a family: the answer is all it takes, it is free, and no word of a license.
    const asked = (await answer("it", { ok: false, code: "who_uses_this", error: "x" })).error;
    expect(asked).toMatch(/il proprietario deve rispondere.*Basta questo, e per famiglia e amici è gratis/);
    expect(asked).not.toMatch(/licenz|compra/i);
    // No name to put in, no words for the code, no code: as it came.
    for (const body of [{ code: "not_connected", error: "Something else" }, { code: "constructor", error: "Odd" }, { error: "Plain" }]) {
      expect((await answer("it", body)).error).toBe(body.error);
    }
  });

  it("names the lockers a digest left out in the reader's language", async () => {
    const d = await boot("it", 400, {});
    const left = JSON.stringify({ teams_left_out: [{ id: "a", name: "Studio" }, { id: "b", name: "" }], message: "Left out because they limit who can add: Studio, Unnamed team." });
    expect(d.run(`digestLeftOut(${left})`)).toBe("Esclusi perché limitano chi può aggiungere: Studio, Un Locker senza nome.");
    expect(d.run("digestLeftOut({ message: 'As it came' }) + digestLeftOut({})")).toBe("As it came");
  });
});
