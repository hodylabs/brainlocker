/** "Not said yet", a family or a company (src/license/used-by.ts), over the real Worker and real SQL. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveIdentityByUserId } from "../../src/lib/identity";
import { noteCompany, refuseFamily } from "../../src/license/used-by";
import { makeApprovalTeam, type ApprovalTeam } from "../helpers/approval-team";

let w: ApprovalTeam;
beforeEach(async () => { w = await makeApprovalTeam({ oidc: false }); });
afterEach(async () => { await w.close(); vi.restoreAllMocks(); });

const words = async () => (await w.row(`SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS'`))?.value;
const lines = async () => (await w.rows(`SELECT payload FROM admin_events WHERE event = 'used_by_set'`)).map((r) => JSON.parse(r.payload));
const choose = (value: string, more: object = {}) => w.rest(w.admin, "PATCH", "/config", { LOCKER_WORDS: value, ...more });
const inKv = () => w.env.OAUTH_KV.put("config:overrides", JSON.stringify({ LOCKER_WORDS: "family" }));
const who = async (id: string) => (await resolveIdentityByUserId(w.env, id))!;
const keepFor = (days: number) => w.run(`UPDATE workspaces SET retention_days = ? WHERE kind = 'company'`, days);

describe("not said yet", () => {
  const unsaid = async () => (await w.rest(w.admin, "GET", "/lockers")).body.unsaid;
  it("is told apart from a choice", async () => {
    expect((await w.rest(w.admin, "GET", "/lockers")).body).toMatchObject({ words: "work", unsaid: true });
    for (const value of ["work", "family"]) {
      expect((await choose(value)).status).toBe(200);
      expect(await unsaid()).toBeUndefined();
    }
  });

  it("a family that only 0.3.0 wrote down has said it", async () => {
    await inKv();
    expect(await unsaid()).toBeUndefined();
  });
});

describe("a feature for companies", () => {
  it("is not for a family, also one that only 0.3.0 wrote down", async () => {
    expect(await refuseFamily(w.env)).toBeNull();
    await inKv();
    expect((await refuseFamily(w.env))!.status).toBe(409);
    await choose("work"); // counts over the old value
    expect(await refuseFamily(w.env)).toBeNull();
    await choose("family");
    expect(await (await refuseFamily(w.env))!.json()).toMatchObject({ ok: false, code: "family_not_company" });
  });

  it("writes down that a company uses this, once, with its line, and only for the owner", async () => {
    expect(await noteCompany(w.env, await who(w.sam.id))).toBeNull();
    expect([await words(), await lines()]).toEqual([undefined, []]);
    const owner = await who(w.admin.id);
    expect([await noteCompany(w.env, owner), await noteCompany(w.env, owner)]).toEqual([null, null]);
    expect([await words(), await lines()]).toEqual(["work", [{ by: "company" }]]);
  });

  it("does not go on when a family was chosen in between, or when its line cannot be written", async () => {
    const owner = await who(w.admin.id);
    await choose("family");
    expect((await noteCompany(w.env, owner))!.status).toBe(409);
    expect(await words()).toBe("family");
    await w.run(`DELETE FROM sign_in_state WHERE name = 'LOCKER_WORDS'`);
    await w.run(`ALTER TABLE admin_events RENAME TO gone`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await noteCompany(w.env, owner))!.status).toBe(503);
    expect(await words()).toBeUndefined();
  });
});

describe("choosing a family", () => {
  it("is refused while something for companies is on, names it, and saves nothing of the request", async () => {
    await keepFor(90);
    await choose("work");
    const before = await lines();
    expect(await choose("family", { SENSITIVE_CHECK: "warn" })).toMatchObject({ status: 409, body: { code: "company_settings_on", on: ["retention"], error: "Turn these off first, they are for companies: keeping notes for a set time." } });
    expect([await words(), await lines()]).toEqual(["work", before]);
    expect(await w.row(`SELECT value FROM sign_in_state WHERE name = 'SENSITIVE_CHECK'`)).toBeFalsy();
    await keepFor(0);
    expect((await choose("family")).status).toBe(200);
  });

  it("sees single sign-on that is set up in Cloudflare", async () => {
    Object.assign(w.env, { OIDC_ISSUER: "https://id.example.test", OIDC_CLIENT_ID: "a", OIDC_CLIENT_SECRET: "b" });
    expect(await choose("family")).toMatchObject({ status: 409, body: { on: ["sso"] } });
  });

  it("goes on for whoever is a family already and had it before", async () => {
    await choose("family");
    await keepFor(90);
    expect((await choose("family", { SENSITIVE_CHECK: "warn" })).status).toBe(200);
    expect((await w.row(`SELECT value FROM sign_in_state WHERE name = 'SENSITIVE_CHECK'`)).value).toBe("warn");
  });

  it("also for one that only 0.3.0 wrote down, but not once a company was chosen over it", async () => {
    await inKv(); await keepFor(90);
    expect((await choose("family")).status).toBe(200);
    await choose("work");
    expect((await choose("family")).body).toMatchObject({ code: "company_settings_on" });
  });

  it("sees one that is turned on at the same moment, and saves nothing", async () => {
    const db = w.env.DB as any, batch = db.batch;
    db.batch = async (statements: { sourceSql?(): string }[]) => {
      if (statements.some((s) => s.sourceSql?.().includes("used_by_set"))) { db.batch = batch; await keepFor(90); }
      return batch.call(db, statements);
    };
    expect(await choose("family")).toMatchObject({ status: 409, body: { on: ["retention"] } });
    expect([await words(), await lines()]).toEqual([undefined, []]);
  });

  it("tells nothing of it to somebody who is not the owner", async () => {
    await keepFor(90);
    const said = await w.rest(w.sam, "PATCH", "/config", { LOCKER_WORDS: "family" });
    expect(said.status).toBe(403);
    expect(said.body).not.toHaveProperty("on");
  });
});
