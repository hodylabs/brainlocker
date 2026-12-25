/** The license of a company (src/license/), over the real Worker and real SQL: when it is needed, what waits without one, and what never does. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import vectors from "../fixtures/license-vectors.json";
vi.mock("../../src/license/keys", async () => ({ LIVE_LICENSE_KEYS: (await import("../fixtures/license-vectors.json")).default.keys }));
import { deploymentId } from "../../src/license/deployment";
import { DEPENDS, FROZEN } from "../../src/license/freeze";
import { companyOn, licenseState, LICENSE_ROW, NEEDED_ROW } from "../../src/license/state";
import { createScimToken } from "../../src/scim/token";
import { createMember } from "../../src/lib/team-admin";
import { runHourlyWork } from "../../src/runtime/hourly";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { signLicense } from "../helpers/license";

const DAY = 86_400_000, NOW = Date.UTC(2027, 0, 15, 12);
const date = (days: number) => new Date(NOW + days * DAY).toISOString().slice(0, 10);
const SSO = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"] as const;

let w: ApprovalTeam;
const at = (days: number) => vi.setSystemTime(NOW + days * DAY);
const saved = async (name: string) => (await w.row(`SELECT value FROM sign_in_state WHERE name = ?`, name))?.value as string | undefined;
const put = (name: string, value: string) => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, ?, '', 0) ON CONFLICT(name) DO UPDATE SET value = excluded.value`, name, value);
const usedBy = (words: "work" | "family") => put("LOCKER_WORDS", words);
const add = (name: string) => w.rest(w.admin, "POST", "/team/members", { name, email: `${name.toLowerCase()}@example.test` });
const state = async () => { const { state, daysLeft } = await licenseState(w.env); return [state, daysLeft]; };
const text = async (more: object = {}) => signLicense({ ...vectors.good[0].license, for: await deploymentId(w.env), from: date(0), until: date(100), ...more });
const enter = (license: string, check?: boolean) => w.rest(w.admin, "PUT", "/license", { license, check });
/** A company of 5 whose 30 days are over. */
async function freeze() {
  await usedBy("work");
  await createMember(w.env, { name: "Fifth" });
  expect(await state()).toEqual(["reminder", 30]);
  at(30);
  expect(await state()).toEqual(["frozen", null]);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  at(0);
  // The owner and three others, without single sign-on: that would say it is a company.
  w = await makeApprovalTeam({ oidc: false });
});
afterEach(async () => {
  await w.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("when a license is needed", () => {
  it("from the fifth person of a company on, who is let in, for 30 days that everything works", async () => {
    await usedBy("work");
    expect(await state()).toEqual(["not_needed", null]);
    expect(await saved(NEEDED_ROW)).toBeUndefined();
    expect((await add("Fifth")).status).toBe(201);
    expect(await state()).toEqual(["reminder", 30]);
    at(29);
    expect(await state()).toEqual(["reminder", 1]);
    expect((await add("Sixth")).status).toBe(201);
    at(30);
    expect(await state()).toEqual(["frozen", null]);
    expect((await add("Seventh")).body).toMatchObject({ ok: false, code: "license_needed" });
    expect((await w.row(`SELECT COUNT(*) AS n FROM users WHERE name = 'Seventh'`)).n).toBe(0);
  });

  it("not for a family of any size, which reads no word about it", async () => {
    await usedBy("family");
    for (const name of ["Five", "Six", "Seven"]) await createMember(w.env, { name });
    at(400);
    expect((await w.rest(w.admin, "GET", "/license")).body).toEqual({ ok: true, state: "not_needed", usedBy: "family" });
    expect((await enter(await text())).status).toBe(404);
    expect((await add("Eight")).status).toBe(201);
    expect(await saved(NEEDED_ROW)).toBeUndefined();
  });

  it("counts who can sign in: not somebody suspended or removed", async () => {
    await freeze();
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.sam.id);
    expect(await state()).toEqual(["not_needed", null]);
    expect((await add("Instead")).status).toBe(201);
    await w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, w.gina.id);
    expect((await licenseState(w.env)).people).toBe(4);
  });

  it("gives the 30 days once: not again after fewer people, however long, and not again by entering a license", async () => {
    await freeze();
    const first = await saved(NEEDED_ROW);
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.sam.id);
    at(200);
    expect(await state()).toEqual(["not_needed", null]);
    await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, w.sam.id);
    expect(await state()).toEqual(["frozen", null]);
    await enter(await text({ from: date(200), until: date(300) }));
    expect([await state(), await saved(NEEDED_ROW)]).toEqual([["licensed", null], first]);
    // The license taken out of the database by hand: as before it.
    await w.run(`DELETE FROM sign_in_state WHERE name = ?`, LICENSE_ROW);
    expect(await state()).toEqual(["frozen", null]);
  });

  it("gives 30 days from the end of a license, whatever the first day was, and whenever somebody looks", async () => {
    await freeze();
    await enter(await text({ until: date(100) }));
    at(100);
    expect(await state()).toEqual(["licensed", null]);
    at(101);
    expect(await state()).toEqual(["reminder", 30]);
    at(130);
    expect(await state()).toEqual(["reminder", 1]);
    at(131);
    expect(await state()).toEqual(["frozen", null]);
    expect((await licenseState(w.env)).license).toMatchObject({ ended: true, elsewhere: false });
  });

  it("gives a company its first 30 days also when a license ended long before it had 5 people", async () => {
    await usedBy("work");
    await enter(await text({ until: date(10) }));
    at(300);
    await createMember(w.env, { name: "Fifth" });
    expect(await state()).toEqual(["reminder", 30]);
  });

  it("never freezes while the clock is behind the first day, and writes nothing then", async () => {
    await freeze();
    const first = await saved(NEEDED_ROW);
    at(-3);
    expect(await licenseState(w.env)).toMatchObject({ state: "reminder", daysLeft: 30, clockWrong: true });
    expect(await saved(NEEDED_ROW)).toBe(first);
  });

  it("starts anew when the first day is damaged, and counts a damaged license as none", async () => {
    await freeze();
    await put(NEEDED_ROW, "{broken");
    await put(LICENSE_ROW, "BL1.broken");
    expect(await state()).toEqual(["reminder", 30]);
    expect(await saved(NEEDED_ROW)).toMatch(/^\d+$/);
  });

  it("writes the first day by itself, looking once a day, also when nobody opens the dashboard", async () => {
    await createMember(w.env, { name: "Fifth" });
    const hourly = async (day: number, hour: number) => {
      vi.setSystemTime(Date.UTC(2027, 0, day, hour, 30));
      await runHourlyWork(w.env, w.ctx, {} as never, { fetchesLeft: 0 } as never);
      return saved(NEEDED_ROW);
    };
    await usedBy("family");
    expect(await hourly(16, 5)).toBeUndefined();
    await usedBy("work");
    expect(await hourly(16, 6)).toBeUndefined();
    expect(await hourly(17, 5)).toBe(String(Date.UTC(2027, 0, 17) / DAY));
  });
});

describe("while nobody has said who uses this", () => {
  it("adds a person without taking that as an answer, and a family of any size adds one too", async () => {
    await w.run(`UPDATE users SET suspended = 1 WHERE id IN (?, ?)`, w.sam.id, w.gina.id);
    expect((await add("Third")).status).toBe(201);
    expect([await saved("LOCKER_WORDS"), (await licenseState(w.env)).usedBy]).toEqual([undefined, "unsaid"]);
    await usedBy("family");
    for (const name of ["Fourth", "Fifth", "Sixth"]) expect((await add(name)).status).toBe(201);
    expect(await saved("LOCKER_WORDS")).toBe("family");
  });

  it("tells the owner and every admin of a company from the first day how many days are left", async () => {
    await usedBy("work");
    const ann = await w.person("Ann");
    await w.run(`UPDATE users SET role = 'admin', created_at = created_at + 1 WHERE id = ?`, ann.id);
    while ((await licenseState(w.env)).people! < 5) await createMember(w.env, { name: "Next" });
    for (const [day, daysLeft] of [[0, 30], [29, 1]] as const) {
      at(day);
      for (const who of [w.admin, ann]) expect((await w.signedIn(who, "GET", "/license")).body).toMatchObject({ state: "reminder", daysLeft });
    }
  });

  it("runs the same 30 days about that question, and never speaks of a license", async () => {
    expect((await w.rest(w.admin, "GET", "/license")).body).toEqual({ ok: true, state: "not_needed", usedBy: "unsaid" });
    await createMember(w.env, { name: "Fifth" });
    expect((await w.rest(w.admin, "GET", "/license")).body).toEqual({ ok: true, state: "reminder", usedBy: "unsaid", people: 5, daysLeft: 30 });
    at(30);
    const { body } = await w.rest(w.admin, "GET", "/license");
    expect(body).toEqual({ ok: true, state: "frozen", usedBy: "unsaid", people: 5, daysLeft: null, waits: [...FROZEN, ...DEPENDS] });
    expect(JSON.stringify(body)).not.toMatch(/licen[sc]e/i);
    // An admin cannot answer it, so whoever is refused reads that the owner does, that this is all, and that a family pays nothing.
    const ann = await w.person("Ann");
    await w.run(`UPDATE users SET role = 'admin', created_at = created_at + 1 WHERE id = ?`, ann.id);
    for (const who of [w.admin, ann]) {
      const refused = await w.signedIn(who, "POST", "/team/members", { name: "Sixth", email: "sixth@example.com" });
      expect([refused.status, refused.body.code]).toEqual([403, "who_uses_this"]);
      expect(refused.body.error).toMatch(/^The owner has to answer one question on Home.* That is all, and for family and friends it is free\./);
      expect(refused.body.error).not.toMatch(/licen[sc]e|buy|pay/i);
    }
    expect((await w.signedIn(ann, "PATCH", "/config", { LOCKER_WORDS: "family" })).body.ok).not.toBe(true);
    expect((await enter(await text())).body.code).toBe("who_uses_this");
    await usedBy("family");
    for (const who of [w.admin, ann]) expect((await w.signedIn(who, "POST", "/team/members", { name: "Next", email: `${who.id}@example.com` })).status).toBe(201);
    expect([(await licenseState(w.env)).state, await saved(LICENSE_ROW)]).toEqual(["not_needed", undefined]);
    expect((await w.rest(w.admin, "GET", "/license")).body).not.toHaveProperty("waits");
  });

  it.each([
    ["account sync", "sync", `INSERT INTO scim_token (id, token_hash, created_by, created_at) VALUES (1, 'h', '', 0)`],
    ["a stream of the log", "logs", `INSERT INTO log_streams (id, kind, name, host, target_sealed, enabled, admin_cursor, note_cursor, access_cursor, created_by, created_at) VALUES ('s', 'webhook', '', '', '', 1, 0, 0, 0, '', 0)`],
    ["a role", "roles", `UPDATE users SET role = 'auditor' WHERE name = 'Sam Cole'`],
    ["lockers of leavers", "leavers", `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LEAVER_LOCKERS', 'on', '', 0)`],
    ["networks", "networks", `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', '{"on":true,"list":[]}', '', 0)`],
    ["damaged networks", "networks", `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', '{', '', 0)`],
    ["a rule for an app", "apps", `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('APP_RULE:other', 'blocked', '', 0)`],
    ["keeping notes for a time", "retention", `UPDATE workspaces SET retention_days = 90 WHERE kind = 'company'`],
    ["a legal hold", "holds", `INSERT INTO holds (id, name, reason, scope, started_by, started_at) VALUES ('h', '', '', 'all', '', 0)`],
  ])("takes %s that is on as the answer", async (_, name, sql) => {
    expect((await licenseState(w.env)).usedBy).toBe("unsaid");
    await w.run(sql);
    expect([(await licenseState(w.env)).usedBy, await companyOn(w.env)]).toEqual(["company", [name]]);
  });

  it("takes single sign-on as the answer when all three settings are there, in either place, and networks that are off as none", async () => {
    await put("NETWORKS", '{"on":false,"list":[]}');
    const inTheApp = (name: string) => w.run(`INSERT INTO app_secrets (name, ciphertext, iv, key_id, updated_by, updated_at) VALUES (?, 'c', 'i', 'k', '', 0)`, name);
    Object.assign(w.env, { [SSO[0]]: "https://id.example.test", [SSO[1]]: "id" });
    // The same one in both places is one.
    await inTheApp(SSO[1]);
    expect([(await licenseState(w.env)).usedBy, await companyOn(w.env)]).toEqual(["unsaid", []]);
    await inTheApp(SSO[2]);
    expect([(await licenseState(w.env)).usedBy, await companyOn(w.env)]).toEqual(["company", ["sso"]]);
  });
});

describe("entering a license", () => {
  beforeEach(freeze);

  it("ends the freeze at once, with a line in the activity log, and looking first saves nothing", async () => {
    const good = await text();
    expect((await w.rest(w.admin, "GET", "/license")).body).toMatchObject({ usedBy: "company", waits: [...FROZEN, ...DEPENDS] });
    const looked = await enter(good, true);
    expect(looked.body).toMatchObject({ ok: true, license: { to: "Example Company Ltd.", until: date(100) }, deployment: await deploymentId(w.env) });
    expect([await saved(LICENSE_ROW), await state()]).toEqual([undefined, ["frozen", null]]);
    expect((await enter(` ${good.slice(0, 80)}\n${good.slice(80)} `)).body).toMatchObject({ ok: true, state: "licensed", freeBelow: 5, license: { ended: false, elsewhere: false } });
    expect(await saved(LICENSE_ROW)).toBe(good);
    expect((await w.rest(w.admin, "GET", "/license")).body).not.toHaveProperty("waits");
    expect((await add("Sixth")).status).toBe(201);
    expect(await w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'license_entered'`))
      .toEqual([{ actor_id: w.admin.id, payload: JSON.stringify({ license: "L-7K3M9Q2X", kind: "yearly", until: date(100) }) }]);
  });

  it("refuses one that would not count here, and keeps the good one", async () => {
    const good = await text({ kind: "lifetime", until: null });
    await enter(good);
    const here = await deploymentId(w.env);
    for (const [license, status, answer] of [
      ["hello", 400, { code: "license_unreadable" }], ["", 400, { code: "license_unreadable" }],
      [await text({ kind: "monthly" }), 400, { code: "license_newer" }],
      [await text({ until: date(29) }), 409, { code: "license_ended", until: date(29) }],
      [await text({ for: "D-0000000000000000" }), 409, { code: "license_elsewhere", for: "D-0000000000000000", here }],
    ] as const) {
      for (const check of [true, false]) expect(await enter(license, check)).toMatchObject({ status, body: { ok: false, ...answer } });
    }
    expect((await w.rest(w.admin, "PUT", "/license", null)).body.code).toBe("license_unreadable");
    expect(await saved(LICENSE_ROW)).toBe(good);
  });

  it("does not count a license for another deployment that is in the database all the same", async () => {
    await put(LICENSE_ROW, await text({ for: "D-0000000000000000", from: date(300), until: date(400) }));
    expect(await licenseState(w.env)).toMatchObject({ state: "frozen", clockWrong: false, license: { elsewhere: true, ended: false } });
  });

  it("is not saved without its line in the activity log", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const license = await text();
    await w.run(`ALTER TABLE admin_events RENAME TO away`);
    expect((await enter(license)).body.code).toBe("not_logged");
    await w.run(`ALTER TABLE away RENAME TO admin_events`);
    expect(await saved(LICENSE_ROW)).toBeUndefined();
  });

  it("is for the owner and admins: nobody else sees or enters it, or learns that it is missing", async () => {
    for (const [method, path, body] of [["GET", "/license", undefined], ["PUT", "/license", { license: await text() }], ["POST", "/team/members", { name: "X" }]] as const) {
      const member = await w.rest(w.sam, method, path, body), nobody = await w.rest({ token: "wrong" }, method, path, body);
      expect([member.status, nobody.status]).toEqual([path === "/license" ? 404 : 403, 401]);
      expect(JSON.stringify([member.body, nobody.body])).not.toMatch(/licen[sc]e/i);
    }
  });
});

describe("a frozen company", () => {
  beforeEach(freeze);

  it("goes on reading, writing, searching, exporting and using its AI apps", async () => {
    expect((await w.rest(w.sam, "POST", "/capture", { content: "The supplier delivers on Tuesdays." })).body.ok).toBe(true);
    expect((await w.mcp(w.sam, "remember", { content: "The office closes at six." })).ok).toBe(true);
    expect((await w.mcp(w.sam, "recall", { query: "office" })).ok).toBe(true);
    for (const path of ["/list", "/recall?query=supplier", "/export", "/team/members", "/config", "/holds", "/automatic-updates"]) {
      expect((await w.rest(w.admin, "GET", path)).status, path).toBeLessThan(400);
    }
  });

  it("suspends, lets back in who was there before, and starts a legal hold", async () => {
    // A sixth, so that it stays frozen while one is out.
    await createMember(w.env, { name: "Sixth" });
    const did = async (method: string, path: string, body?: unknown) => {
      expect(await w.rest(w.admin, method, path, body), path).toMatchObject({ status: 200, body: { ok: true } });
      expect(await state()).toEqual(["frozen", null]);
    };
    await did("POST", "/team/members/suspend", { id: w.sam.id, suspended: true });
    await did("POST", "/team/members/suspend", { id: w.sam.id, suspended: false });
    await did("PATCH", "/config", { ACCESS_LOG: "on" });
    expect((await w.rest(w.admin, "POST", "/holds", { name: "Case", reason: "Dispute", scope: "all" })).body.ok).toBe(true);
    expect((await w.rest(w.admin, "POST", "/team/members/remove", { id: w.gina.id })).body.ok).toBe(true);
  });

  it("signs in and out, turns off account sync, and still reaches the backup", async () => {
    Object.assign(w.env, OIDC_ENV);
    expect((await w.signedIn(w.sam, "GET", "/team/me")).status).toBe(200);
    expect((await w.signedIn(w.sam, "POST", "/sign-in/out")).status).toBe(200);
    await w.run(`INSERT INTO scim_token (id, token_hash, created_by, created_at) VALUES ('token', 'h', '', 0)`);
    expect((await w.signedIn(w.admin, "DELETE", "/settings/scim")).body).toMatchObject({ ok: true });
    expect(await companyOn(w.env)).toEqual(["sso"]);
    // No storage is set here, which is what it says.
    expect((await w.signedIn(w.admin, "POST", "/backup-storage/run")).body.code).not.toMatch(/license|who_uses/);
    expect(await state()).toEqual(["frozen", null]);
  });

  it("freezes nothing when the state cannot be read, and says so in the log", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const { prepare } = w.env.DB;
    w.env.DB.prepare = ((sql: string) => { if (sql.includes(NEEDED_ROW)) throw new Error("D1_ERROR: broken by the test"); return prepare.call(w.env.DB, sql); }) as typeof prepare;
    expect((await add("Sixth")).status).toBe(201);
    expect(said.mock.calls.map(([line]) => line)).toContain("Whether a license is needed could not be read, so nothing is held up:");
  });

  it("asks one statement for the state, and none for a request of somebody at work", async () => {
    const asked: string[] = [];
    const { prepare } = w.env.DB;
    w.env.DB.prepare = ((sql: string) => { asked.push(sql); return prepare.call(w.env.DB, sql); }) as typeof prepare;
    await licenseState(w.env);
    expect(asked).toHaveLength(1);
    // One statement more for a new person, far from the 50 of the free plan.
    asked.length = 0;
    at(0);
    expect((await add("Sixth")).status).toBe(201);
    expect(asked.filter((sql) => sql.includes(NEEDED_ROW))).toHaveLength(1);
    expect(asked.length).toBeLessThan(40);
    asked.length = 0;
    await w.rest(w.sam, "POST", "/capture", { content: "A note." });
    await w.rest(w.sam, "GET", "/recall?query=note");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter((sql) => sql.includes(NEEDED_ROW))).toEqual([]);
  });
});

describe("the ID of the deployment", () => {
  it("is made once, also by two at once, and is in the pattern a license takes", async () => {
    const [a, b] = await Promise.all([deploymentId(w.env), deploymentId(w.env)]);
    expect(a).toMatch(/^D-[0-9A-HJKMNP-TV-Z]{16}$/);
    expect([b, await deploymentId(w.env)]).toEqual([a, a]);
  });

  it("is in no export, and neither is the first day or the license", async () => {
    await freeze();
    await enter(await text());
    await w.rest(w.admin, "POST", "/capture", { content: "A note to export." });
    const file = JSON.stringify((await w.rest(w.admin, "GET", "/export")).body);
    expect(file).toContain("A note to export.");
    for (const value of [await deploymentId(w.env), await saved(LICENSE_ROW), LICENSE_ROW, "DEPLOYMENT_ID"]) expect(file).not.toContain(value);
  });
});

/** What an identity provider sends, with the token of the account sync. */
async function directory() {
  const token = await createScimToken(w.env, w.admin.id);
  return async (method: string, path: string, body?: unknown) => {
    const res = await w.rest({ token }, method, `/scim/v2${path}`, body);
    return { status: res.status, body: res.body };
  };
}
const person = (name: string, more: object = {}) => ({ userName: `${name}@example.test`, externalId: name, displayName: name, ...more });
const isIn = async (id: string) => !(await w.row(`SELECT suspended FROM users WHERE id = ?`, id)).suspended;

describe("every route in the table", () => {
  /** Begins something new with this route, and answers whether it did. Asked while frozen, and again with a license. */
  type Begin = () => Promise<{ code?: string; begun: boolean }>;
  const owner = async (method: string, path: string, body: unknown, check: () => Promise<unknown>) => {
    const { code } = (await w.signedIn(w.admin, method, path, body)).body;
    return { code, begun: !!(await check()) };
  };
  const has = (sql: string, ...args: unknown[]) => () => w.row(sql, ...args);
  const waitingPerson = async () => {
    const id = (await (await directory())("POST", "/Users", person("wanda"))).body.id as string;
    expect(await isIn(id)).toBe(false);
    return id;
  };
  const group = async (member = w.sam.id) => (await (await directory())("POST", "/Groups", { displayName: "Sales", externalId: "g", members: [{ value: member }] })).body.id as string;

  const ROUTES: Record<string, () => Promise<Begin>> = {
    "POST /team/members": async () => async () => owner("POST", "/team/members", { name: "New", email: "new@example.test" }, has(`SELECT 1 FROM users WHERE name = 'New'`)),
    "POST /team/members/let-in": async () => { const id = await waitingPerson(); return () => owner("POST", "/team/members/let-in", {}, () => isIn(id)); },
    "POST /team/members/suspend": async () => { const id = await waitingPerson(); return () => owner("POST", "/team/members/suspend", { id, suspended: false }, () => isIn(id)); },
    "POST /team/members/role": async () => () => owner("POST", "/team/members/role", { id: w.sam.id, role: "auditor" }, has(`SELECT 1 FROM users WHERE role = 'auditor'`)),
    "POST /settings/scim": async () => () => owner("POST", "/settings/scim", undefined, has(`SELECT 1 FROM scim_token`)),
    "PUT /settings/scim/groups/:id": async () => {
      const id = await group();
      return () => owner("PUT", `/settings/scim/groups/${id}`, { locker: w.roots.companyWorkspaceId }, has(`SELECT 1 FROM scim_groups WHERE workspace_id <> ''`));
    },
    "POST /settings/scim/groups/confirm": async () => {
      await w.run(`UPDATE users SET email = 'sam@example.test' WHERE id = ?`, w.sam.id);
      await group();
      const { seen } = await w.row(`SELECT json_array(lower(COALESCE(u.email, '')), lower(COALESCE(u.email, '')), '') AS seen FROM users u WHERE u.id = ?`, w.sam.id) as { seen: string };
      return () => owner("POST", "/settings/scim/groups/confirm", { id: w.sam.id, seen }, has(`SELECT 1 FROM admin_events WHERE event = 'group_person_confirmed'`));
    },
    "POST /siem/streams": async () => () => owner("POST", "/siem/streams", { kind: "generic", url: "https://siem.example.com" }, has(`SELECT 1 FROM log_streams`)),
    "PATCH /siem/streams/:id": async () => {
      await w.run(`INSERT INTO log_streams (id, kind, host, target_sealed, enabled, created_by, created_at) VALUES ('off', 'splunk', 'siem.example.com', 'x', 0, '', 0)`);
      return () => owner("PATCH", "/siem/streams/off", { enabled: true }, has(`SELECT 1 FROM log_streams WHERE enabled = 1`));
    },
    "POST /retention": async () => () => owner("POST", "/retention", { team: w.roots.companyWorkspaceId, days: 90 }, has(`SELECT 1 FROM workspaces WHERE retention_days = 90`)),
    "PUT /app-rules": async () => () => owner("PUT", "/app-rules", { app: "@computer", rule: "blocked" }, has(`SELECT 1 FROM sign_in_state WHERE name LIKE 'APP_RULE:%'`)),
    "PUT /networks": async () => async () => {
      // With an address, or the check that nobody shuts themselves out answers first.
      const { body } = await w.send("PUT", "/networks", { Authorization: `Bearer ${w.admin.token}`, "CF-Connecting-IP": "203.0.113.7" }, { on: true, networks: [{ range: "203.0.113.0/24", note: "" }] });
      return { code: body.code, begun: !!(await w.row(`SELECT 1 FROM sign_in_state WHERE name = 'NETWORKS'`)) };
    },
    "POST /leavers/settings": async () => () => owner("POST", "/leavers/settings", { on: true }, has(`SELECT 1 FROM sign_in_state WHERE name = 'LEAVER_LOCKERS' AND value = 'on'`)),
    "PUT /settings/secrets/*": async () => {
      // Single sign-on is not set up here, and AUTH_TOKEN sets it up.
      for (const name of SSO) delete w.env[name];
      return async () => {
        const { code } = (await w.rest(w.admin, "PUT", "/settings/secrets/OIDC_CLIENT_ID", { value: "client" })).body;
        return { code, begun: !!(await w.row(`SELECT 1 FROM app_secrets WHERE name = 'OIDC_CLIENT_ID'`)) };
      };
    },
    ...Object.fromEntries((["PATCH", "PUT"] as const).map((method) => [`${method} /scim/v2/Users/:id`, async () => {
      const [id, send] = [await waitingPerson(), await directory()];
      const body = method === "PUT" ? person("wanda", { active: true }) : { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: true }] };
      return async () => {
        const res = await send(method, `/Users/${id}`, body);
        expect([res.status, res.body.active]).toEqual([200, await isIn(id)]);
        return { code: res.body.active ? undefined : "license_needed", begun: await isIn(id) };
      };
    }])),
    "POST /scim/v2/Users": async () => {
      const send = await directory();
      let n = 0;
      return async () => {
        const res = await send("POST", "/Users", person(`new${n++}`));
        expect([res.status, res.body.active]).toEqual([201, await isIn(res.body.id)]);
        return { code: res.body.active ? undefined : "license_needed", begun: res.body.active };
      };
    },
  };

  it("has a way to begin something here, and none is left that is not in the table", () => {
    expect(Object.keys(ROUTES).sort()).toEqual([...FROZEN, ...DEPENDS].sort());
  });

  it.each(Object.keys(ROUTES))("%s waits while frozen, and goes on with a license", async (route) => {
    await freeze();
    Object.assign(w.env, OIDC_ENV);
    const begin = await ROUTES[route]();
    expect(await state()).toEqual(["frozen", null]);
    expect(await begin()).toEqual({ code: "license_needed", begun: false });
    expect((await enter(await text())).body.ok).toBe(true);
    expect(await begin()).toEqual({ code: undefined, begun: true });
  });
});

describe("what is on, in a frozen company", () => {
  beforeEach(async () => { await freeze(); Object.assign(w.env, OIDC_ENV); });
  afterEach(async () => { expect(await state()).toEqual(["frozen", null]); });
  const did = async (method: string, path: string, body?: unknown) => expect(await w.signedIn(w.admin, method, path, body), `${method} ${path}`).toMatchObject({ body: { ok: true } });
  const waits = async (method: string, path: string, body?: unknown) => expect((await w.signedIn(w.admin, method, path, body)).body.code, `${method} ${path}`).toBe("license_needed");

  it("can be repaired, changed and turned off", async () => {
    await createScimToken(w.env, w.admin.id);
    await did("POST", "/settings/scim");
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('APP_RULE:@computer', 'blocked', '', 0), ('LEAVER_LOCKERS', 'on', '', 0)`);
    await did("PUT", "/app-rules", { app: "example.com", rule: "blocked" });
    await did("PUT", "/app-rules", { app: "example.com", rule: "allowed" });
    await did("PUT", "/app-rules", { app: "@computer", rule: "allowed" });
    await did("POST", "/leavers/settings", { on: true });
    await did("POST", "/leavers/settings", { on: false });
    await did("PUT", "/networks", { on: false, networks: [] });
    const team = w.roots.companyWorkspaceId;
    await w.run(`UPDATE workspaces SET retention_days = 90 WHERE id = ?`, team);
    await did("POST", "/retention", { team, days: 90 });
    await did("POST", "/retention", { team, days: 365 });
    await waits("POST", "/retention", { team, days: 90 });
    await did("POST", "/retention", { team, days: null });
    await waits("POST", "/retention", { team, days: 365 });
  });

  /** `change` happens just before the batch that has `sql` in it. */
  const justBefore = (sql: string, change: () => Promise<unknown>) => {
    const db = w.env.DB as any, { batch, prepare } = db;
    let near = false;
    db.prepare = (text: string) => { near ||= text.includes(sql); return prepare.call(db, text); };
    db.batch = async (all: unknown[]) => { if (near) { Object.assign(db, { batch, prepare }); await change(); } return batch.call(db, all); };
  };

  it("waits like anything new when it was turned off while the request was under way", async () => {
    const networks = [{ range: "203.0.113.0/24", note: "" }], put = (on: boolean, list = networks) => w.send("PUT", "/networks", { Authorization: `Bearer ${w.admin.token}`, "CF-Connecting-IP": "203.0.113.7" }, { on, networks: list });
    const saved = async () => JSON.parse((await w.row(`SELECT value FROM sign_in_state WHERE name = 'NETWORKS'`)).value);
    const save = (on: boolean) => w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', ?, '', 0)`, JSON.stringify({ on, list: networks }));
    await save(true);
    const other = [...networks, { range: "198.51.100.0/24", note: "" }];
    expect((await put(true, other)).body.ok).toBe(true);
    expect((await saved()).list).toHaveLength(2);
    justBefore("'NETWORKS', ?2", () => save(false));
    expect((await put(true, other)).body.code).toBe("license_needed");
    expect(await saved()).toEqual({ on: false, list: networks });
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'networks_on'`)).toEqual([]);
  });

  it.each(["{", "{}", "[]", "null", '{"on":true}', '{"on":"no","list":[]}', '{"on":false,"list":"x"}', '{"on":null,"list":[]}'])("a damaged list counts as on, so repairing it does not wait: %s", async (value) => {
    w.env.ALLOWED_NETWORKS = "off"; // the way back in
    await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', ?, '', 0)`, value);
    const networks = [{ range: "203.0.113.0/24", note: "" }];
    const res = await w.send("PUT", "/networks", { Authorization: `Bearer ${w.admin.token}`, "CF-Connecting-IP": "203.0.113.7" }, { on: true, networks });
    expect(res.body).toMatchObject({ ok: true, on: true, networks });
    expect((await w.rows(`SELECT event FROM admin_events WHERE event LIKE 'networks_%'`)).map((e: any) => e.event)).toEqual(["networks_changed"]);
  });

  it("and so does a time for notes that was turned off or made longer meanwhile", async () => {
    const team = w.roots.companyWorkspaceId, days = async () => (await w.row(`SELECT retention_days AS n FROM workspaces WHERE id = ?`, team)).n;
    for (const meanwhile of [0, 400]) {
      await w.run(`UPDATE workspaces SET retention_days = 90 WHERE id = ?`, team);
      justBefore("SET retention_days", () => w.run(`UPDATE workspaces SET retention_days = ? WHERE id = ?`, meanwhile, team));
      await waits("POST", "/retention", { team, days: 365 });
      expect(await days()).toBe(meanwhile);
    }
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event = 'retention_set'`)).toEqual([]);
  });

  it("a time that was saved is told as saved, also when others change it and change it back at that moment", async () => {
    const team = w.roots.companyWorkspaceId, set = (n: number) => w.run(`UPDATE workspaces SET retention_days = ? WHERE id = ?`, n, team);
    await enter(await text());
    await set(90);
    const db = w.env.DB as any, { batch, prepare } = db;
    let saves = 0, near = false;
    db.prepare = (sql: string) => { near ||= sql.includes("SET retention_days = ?3"); return prepare.call(db, sql); };
    db.batch = async (all: unknown[]) => {
      if (!near) return batch.call(db, all);
      near = false;
      if (saves === 1) await set(365); // before the second save, which then finds nothing to change
      const done = await batch.call(db, all);
      if (++saves === 1) await set(400); // after the first
      return done;
    };
    const res = await w.signedIn(w.admin, "POST", "/retention", { team, days: 365 });
    Object.assign(db, { batch, prepare });
    await w.run(`DELETE FROM sign_in_state WHERE name = ?`, LICENSE_ROW);
    expect([saves, res.body]).toMatchObject([2, { ok: true, changed: true, locker: { days: 365 } }]);
  });

  /** Set up while there was a license, which is gone since. */
  const before = async (set: () => Promise<unknown>) => {
    await enter(await text());
    await set();
    await w.run(`DELETE FROM sign_in_state WHERE name = ?`, LICENSE_ROW);
  };

  it("gives a log stream that is on a new key, in its place, and nothing else", async () => {
    const stream = (more: object = {}) => ({ kind: "elastic", url: "https://siem.example.com/a", index: "brain", api_key: "OLD", ...more });
    await before(() => did("POST", "/siem/streams", stream()));
    const sent = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 401 }));
    let day = 30;
    const inUse = async () => {
      at(++day); // one test a minute
      await w.signedIn(w.admin, "POST", `/siem/streams/${(await w.row(`SELECT id FROM log_streams`)).id}/test`);
      const [url, init] = sent.mock.calls.at(-1)!;
      return [new URL(String(url)).pathname, (init!.headers as Record<string, string>).Authorization];
    };
    await did("POST", "/siem/streams", stream({ api_key: "NEW" }));
    expect(await inUse()).toEqual(["/a/brain/_bulk", "ApiKey NEW"]);
    for (const other of [{ url: "https://other.example.com/a" }, { url: "https://siem.example.com/b" }, { index: "other" }]) await waits("POST", "/siem/streams", stream({ api_key: "X", ...other }));
    await waits("POST", "/siem/streams", { kind: "splunk", url: "https://siem.example.com/a", token: "X" });
    expect(await inUse()).toEqual(["/a/brain/_bulk", "ApiKey NEW"]);
    expect((await w.rows(`SELECT event FROM admin_events WHERE event LIKE 'log_stream%' ORDER BY rowid`)).map((e: any) => e.event)).toEqual(["log_stream_added", "log_stream_key"]);
    // One that is off is not repaired: that would be turning it on.
    await w.run(`UPDATE log_streams SET enabled = 0`);
    await waits("POST", "/siem/streams", stream({ api_key: "X" }));
    // The settings key is lost: nothing opens any more, so the same system is known by its kind and host.
    await w.run(`UPDATE log_streams SET enabled = 1, target_sealed = 'lost'`);
    await waits("POST", "/siem/streams", stream({ url: "https://other.example.com/a" }));
    await did("POST", "/siem/streams", stream({ api_key: "AGAIN" }));
    expect((await w.row(`SELECT COUNT(*) AS n FROM log_streams`)).n).toBe(1);
  });

  it("gives a new key to the right one of two log streams on the same host, or to none", async () => {
    const stream = (path: string, token: string) => ({ kind: "splunk", url: `https://siem.example.com/${path}`, token });
    await before(async () => { for (const path of ["a", "b"]) await did("POST", "/siem/streams", stream(path, "OLD")); });
    const sealed = async () => (await w.rows(`SELECT target_sealed AS s FROM log_streams ORDER BY rowid`)).map((r: any) => r.s);
    await w.run(`UPDATE log_streams SET target_sealed = 'lost' WHERE rowid = (SELECT MIN(rowid) FROM log_streams)`);
    const [, b] = await sealed();
    await did("POST", "/siem/streams", stream("b", "NEW"));
    const now = await sealed();
    expect([now[0], now[1] === b]).toEqual(["lost", false]);
    await w.run(`UPDATE log_streams SET target_sealed = 'lost'`);
    const res = await w.signedIn(w.admin, "POST", "/siem/streams", stream("b", "NEWER"));
    expect([res.status, res.body.code, await sealed()]).toEqual([409, "which_stream", ["lost", "lost"]]);
    // With the other one removed it is clear.
    await did("DELETE", `/siem/streams/${(await w.row(`SELECT id FROM log_streams ORDER BY rowid`)).id}`);
    await did("POST", "/siem/streams", stream("b", "NEWER"));
    expect(await sealed()).not.toContain("lost");
  });

  it("lets a log stream be paused, and going on with one that is on changes nothing", async () => {
    await before(() => did("POST", "/siem/streams", { kind: "splunk", url: "https://siem.example.com", token: "T" }));
    const path = `/siem/streams/${(await w.row(`SELECT id FROM log_streams`)).id}`;
    await did("PATCH", path, { enabled: true });
    await did("PATCH", path, { enabled: false });
    await waits("PATCH", path, { enabled: true });
  });

  it("keeps the old key of a log stream when the line cannot be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const body = (token: string) => ({ kind: "splunk", url: "https://siem.example.com", token });
    await before(() => did("POST", "/siem/streams", body("OLD")));
    const was = await w.rows(`SELECT * FROM log_streams`);
    await w.run(`ALTER TABLE admin_events RENAME TO away`);
    await w.signedIn(w.admin, "POST", "/siem/streams", body("NEW")).catch(() => null);
    await w.run(`ALTER TABLE away RENAME TO admin_events`);
    expect(await w.rows(`SELECT * FROM log_streams`)).toEqual(was);
  });

  it("takes a new secret for single sign-on that is set up, and for account sync", async () => {
    const save = (name: string, value: string) => w.rest(w.admin, "PUT", `/settings/secrets/${name}`, { value });
    await before(async () => {
      for (const name of SSO) delete w.env[name];
      for (const name of SSO) expect((await save(name, OIDC_ENV[name])).body.ok, name).toBe(true);
      await createScimToken(w.env, w.admin.id);
    });
    const secret = async () => (await w.row(`SELECT ciphertext FROM app_secrets WHERE name = 'OIDC_CLIENT_SECRET'`)).ciphertext;
    const old = await secret();
    expect((await save("OIDC_CLIENT_SECRET", "a-new-client-secret")).body.ok).toBe(true);
    expect(await secret()).not.toBe(old);
    expect((await w.rest(w.admin, "POST", "/settings/scim")).body.ok).toBe(true);
  });

  it("has roles that end, and new admins and members", async () => {
    await w.run(`UPDATE users SET role = 'auditor' WHERE id = ?`, w.sam.id);
    await did("POST", "/team/members/role", { id: w.sam.id, role: "member" });
    await waits("POST", "/team/members/role", { id: w.sam.id, role: "people" });
    await w.run(`UPDATE users SET created_at = ? WHERE id = ?`, NOW + DAY, w.sam.id); // newer than the owner's, as an admin's has to be
    await did("POST", "/team/members/role", { id: w.sam.id, role: "admin" });
  });

  it("answers nobody else that a license is missing", async () => {
    for (const [method, path, body] of [["POST", "/team/members/let-in", {}], ["POST", "/settings/scim", undefined], ["POST", "/retention", { team: w.roots.companyWorkspaceId, days: 90 }],
      ["PUT", "/app-rules", { app: "@computer", rule: "blocked" }], ["POST", "/siem/streams", { kind: "generic", url: "https://siem.example.com" }], ["POST", "/team/members/role", { id: w.gina.id, role: "auditor" }]] as const) {
      const res = await w.signedIn(w.sam, method, path, body);
      expect([403, 404], path).toContain(res.status);
      expect(JSON.stringify(res.body ?? ""), path).not.toMatch(/licen[sc]e/i);
    }
  });
});

describe("somebody the directory adds to a frozen company", () => {
  let send: Awaited<ReturnType<typeof directory>>, id: string;
  const active = (value: boolean) => send("PATCH", `/Users/${id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value }] });
  const mark = async () => (await w.row(`SELECT suspended_by_sync AS mark FROM scim_users WHERE user_id = ?`, id)).mark;
  const admin = (path: string, body: object = {}) => w.signedIn(w.admin, "POST", path, body);
  beforeEach(async () => {
    await freeze();
    Object.assign(w.env, OIDC_ENV);
    send = await directory();
    const made = await send("POST", "/Users", person("wanda", { active: true }));
    expect([made.status, made.body.active]).toEqual([201, false]);
    id = made.body.id;
  });

  it("waits, is shown as waiting, and does not count", async () => {
    const { body } = await w.signedIn(w.admin, "GET", "/team/members");
    expect(body.members.filter((m: any) => m.waitsForLicense).map((m: any) => m.userId)).toEqual([id]);
    expect((await licenseState(w.env)).people).toBe(5);
    expect((await active(true)).body.active).toBe(false);
    // Renaming goes on, and asking often writes nothing in the log.
    const lines = (await w.rows(`SELECT 1 FROM admin_events WHERE target_user_id = ?`, id)).length;
    await active(true); await active(true);
    expect((await w.rows(`SELECT 1 FROM admin_events WHERE target_user_id = ?`, id)).length).toBe(lines);
  });

  it("does not get in around it: off and on, by an admin, deleted and added again, or removed and brought back", async () => {
    await active(false);
    expect(await mark()).toBe(3);
    expect((await active(true)).body.active).toBe(false);
    expect(await mark()).toBe(2);
    await admin("/team/members/suspend", { id, suspended: true });
    expect(await mark()).toBe(4);
    expect((await admin("/team/members/suspend", { id, suspended: false })).body.code).toBe("license_needed");
    expect((await active(true)).body.active).toBe(false);
    await w.run(`UPDATE scim_users SET suspended_by_sync = 2 WHERE user_id = ?`, id);
    expect((await send("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await send("POST", "/Users", person("wanda"))).body).toMatchObject({ id, active: false });
    expect(await mark()).toBe(2);
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LEAVER_LOCKERS', 'on', '', 0)`);
    expect((await admin("/team/members/remove", { id, keep: true })).body.ok).toBe(true);
    expect((await admin("/leavers/return", { id })).body.ok).not.toBe(true);
    expect(await isIn(id)).toBe(false);
  });

  it.each(["on", "off"])("removed while they wait, with the keeping of lockers %s: nothing is kept, and no refusal about it", async (keeping) => {
    await put("LEAVER_LOCKERS", keeping);
    expect((await admin("/team/members/remove", { id, keep: true })).body.ok).toBe(true);
    expect(await w.rows(`SELECT id FROM locker_moves`)).toEqual([]);
  });

  it("let in at the moment they are removed: what they wrote is kept, as for anybody", async () => {
    await put("LEAVER_LOCKERS", "on");
    const mine = (await w.row(`SELECT w.id FROM workspaces w JOIN memberships m ON m.workspace_id = w.id WHERE m.user_id = ? AND w.kind = 'personal'`, id)).id;
    const db = w.env.DB as any, batch = db.batch;
    db.batch = async (list: { sourceSql?(): string }[]) => {
      if (list.some((s) => /UPDATE users AS target\s+SET removed_at/.test(s.sourceSql?.() ?? ""))) {
        db.batch = batch;
        await w.run(`UPDATE scim_users SET suspended_by_sync = 0 WHERE user_id = ?`, id);
        await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, id);
        await w.seed({ id } as any, mine, { id: "theirs", content: "written just now" });
      }
      return batch.call(db, list);
    };
    expect((await admin("/team/members/remove", { id, keep: true })).body.ok).toBe(true);
    expect(db.batch).toBe(batch);
    expect(await w.rows(`SELECT leaver, state FROM locker_moves`)).toEqual([{ leaver: id, state: "kept" }]);
    expect(await w.rows(`SELECT id FROM entries WHERE id = 'theirs'`)).toHaveLength(1);
  });

  it.each([[false, 3], [true, 2]])("deleted and added again by two requests at once: the one that comes too late changes nothing (the other says active: %s)", async (wanted, kept) => {
    expect((await send("DELETE", `/Users/${id}`)).status).toBe(204);
    const db = w.env.DB as any, batch = db.batch;
    db.batch = async (list: { sourceSql?(): string }[]) => {
      if (list.some((s) => /^UPDATE scim_users SET user_name = \?2/.test(s.sourceSql?.() ?? ""))) {
        db.batch = batch;
        expect((await send("POST", "/Users", person("wanda", { active: wanted }))).body.id).toBe(id);
      }
      return batch.call(db, list);
    };
    expect((await send("POST", "/Users", person("wanda", { active: !wanted }))).status).toBe(503);
    expect(db.batch).toBe(batch);
    expect(await mark()).toBe(kept);
    await enter(await text());
    await admin("/team/members/let-in");
    expect(await isIn(id)).toBe(wanted);
  });

  it("is let in with everybody who waits once there is a license, with a line for each, and nobody who does not wait", async () => {
    const second = (await send("POST", "/Users", person("will"))).body.id as string;
    const off = (await send("POST", "/Users", person("olga", { active: false }))).body.id as string;
    await w.run(`UPDATE users SET suspended = 1 WHERE id = ?`, w.gina.id);
    await enter(await text());
    // Not by itself.
    expect(await isIn(id)).toBe(false);
    expect((await admin("/team/members/let-in")).body).toEqual({ ok: true, let_in: 2 });
    expect([await isIn(id), await isIn(second), await isIn(off), await isIn(w.gina.id)]).toEqual([true, true, false, false]);
    expect((await w.rows(`SELECT target_user_id AS t FROM admin_events WHERE event = 'member_unsuspended' AND actor_id = ?`, w.admin.id)).map((r: any) => r.t).sort()).toEqual([id, second].sort());
    expect((await admin("/team/members/let-in")).body).toEqual({ ok: true, let_in: 0 });
    expect((await send("GET", `/Users/${id}`)).body.active).toBe(true);
    expect((await send("PATCH", `/Users/${off}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "replace", path: "active", value: true }] })).body.active).toBe(true);
    await w.run(`UPDATE users SET suspended = 0 WHERE id = ?`, w.gina.id);
  });

  it("nobody is let in when the lines cannot be written", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await enter(await text());
    await w.run(`ALTER TABLE admin_events RENAME TO away`);
    await admin("/team/members/let-in").catch(() => null);
    await w.run(`ALTER TABLE away RENAME TO admin_events`);
    expect(await isIn(id)).toBe(false);
  });

  it("while somebody who was in before goes out and comes back", async () => {
    await enter(await text());
    await admin("/team/members/let-in");
    await w.run(`DELETE FROM sign_in_state WHERE name = ?`, LICENSE_ROW);
    expect(await state()).toEqual(["frozen", null]);
    expect((await active(false)).body.active).toBe(false);
    expect((await active(true)).body.active).toBe(true);
    await admin("/team/members/suspend", { id, suspended: true });
    expect((await admin("/team/members/suspend", { id, suspended: false })).body.ok).toBe(true);
    expect(await isIn(id)).toBe(true);
  });
});
