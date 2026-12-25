import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import worker from "../../src/index";
import { initializeDatabase, resetDatabaseInit } from "../../src/db/init";
import { TEAM_DELETE_CHUNK } from "../../src/constants";
import type { Env } from "../../src/env";
import { createSession } from "../../src/lib/session";
import { skillHash } from "../../src/skills/skill-md";
import * as service from "../../src/skills/service";
import { makeApprovalTeam, type Answer, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { makeMemoryKV, makeTestEnv } from "../helpers/make-env";
import { scanRoutes } from "../helpers/route-scan";
import { makeSqliteD1 } from "../helpers/sqlite-d1";

const parts = (text = "1. Ask for the size.", description = "A customer asks for prices.") => ({ description, text });
const SIDE = "ws-side";
let t: ApprovalTeam;
const personal = { kind: "personal", team_id: null };
const company = { kind: "company", team_id: null };
const side = { kind: "team", team_id: SIDE };

beforeEach(async () => {
  t = await makeApprovalTeam();
  await t.run(`INSERT INTO workspaces (id, kind, name, share_mode, created_at) VALUES (?, 'company', 'Side', 'open', ?)`, SIDE, Date.now() + 1000);
});
afterEach(() => t.close());

const join = (who: Person, role = "member", ws = SIDE) => t.run(`INSERT INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, ?, 1)`, who.id, ws, role);
const closeCompany = (closed: boolean) => t.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('COMPANY_LOCKER', ?, 'x', 1)`, closed ? "off" : "on");
const leave = (who: Person, ws: string) => t.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, who.id, ws);
const make = (who: Person, locker: object, action = "publish", name = "write-offer", p = parts()) => t.signedIn(who, "POST", "/skills", { locker, name, ...p, action });
const get = (who: Person, id: string) => t.signedIn(who, "GET", `/skills/${id}`);
const list = async (who: Person, query = "") => (await t.signedIn(who, "GET", `/skills${query}`)).body;
/** The hash of the text that is there now: what a page that was just opened would send. */
const hashOf = async (id: string, n: number): Promise<string> => (await t.row(`SELECT hash FROM skill_versions WHERE skill_id = ? AND number = ?`, id, n))?.hash ?? "";
/** Whatever is done to a draft or a waiting version names what was on screen: what is there now, unless the test says otherwise. */
const act = async (who: Person, id: string, what: string, body?: any) => {
  const [, n, how] = /^versions\/(\d+)\/(publish|approve|refuse|withdraw)$/.exec(what) ?? [];
  const now = n && await t.row(`SELECT hash, base_version, created_at FROM skill_versions WHERE skill_id = ? AND number = ?`, id, Number(n));
  const seen = how === "approve" || how === "refuse" || (how && body) ? {} : { hash: now?.hash ?? "" };
  return t.signedIn(who, "POST", `/skills/${id}/${what}`, how ? { ...seen, ...(how !== "withdraw" && { base_version: now?.base_version ?? 0, created_at: now?.created_at ?? 0 }), ...body } : body);
};
const edit = async (who: Person, id: string, n: number, body: object) => t.signedIn(who, "PUT", `/skills/${id}/versions/${n}`, { hash: await hashOf(id, n), ...body });
const discard = async (who: Person, id: string) =>
  t.signedIn(who, "DELETE", `/skills/${id}/draft`, { hash: (await t.row(`SELECT hash FROM skill_versions WHERE skill_id = ? AND state = 'draft' AND author_id = ?`, id, who.id))?.hash ?? "" });
const TABLES = ["skills", "skill_versions", "skills_off", "admin_events"];
const dump = async () => JSON.stringify(await Promise.all(TABLES.map(x => t.rows(`SELECT * FROM ${x} ORDER BY 1, 2`))));
const events = async () => (await t.rows(`SELECT event FROM admin_events WHERE event LIKE '%skill_%' ORDER BY created_at, rowid`)).map(e => e.event);
const states = async (id: string) => (await t.rows(`SELECT state FROM skill_versions WHERE skill_id = ? ORDER BY number`, id)).map(v => v.state);
/** Changes the database after the next write was prepared, and before it runs. */
function inTheGap(change: () => Promise<unknown>) {
  const batch = t.env.DB.batch;
  t.env.DB.batch = (async (statements: D1PreparedStatement[]) => { t.env.DB.batch = batch; await change(); return batch.call(t.env.DB, statements); }) as typeof batch;
}
const waiting = async (who = t.sam): Promise<any> => { const res = await make(who, company); expect(res.body, JSON.stringify(res.body)).toMatchObject({ ok: true, state: "waiting" }); return res.body; };
const live = async (): Promise<any> => { const s = await waiting(); return (await act(t.gina, s.id, "versions/1/approve", { hash: s.waiting.hash })).body; };

describe("only a person in a browser writes", () => {
  const WRITES = scanRoutes(readFileSync("src/skills/routes.ts", "utf8")).routes.filter(r => !r.startsWith("GET "));
  const everyBody = { locker: personal, name: "x", ...parts("other"), action: "publish", base_version: 1, created_at: 1, hash: "h", reason: "r", off: true, file: "---\nname: x\ndescription: y\n---\nz" };

  it("on every route: not a token, not a script key, not a cookie without the dashboard's header, and for no missing skill either", async () => {
    expect(WRITES).toHaveLength(13);
    const mine = (await make(t.sam, personal)).body;
    const theirs = await waiting();
    const key = (await t.signedIn(t.sam, "POST", "/script-keys", { name: "k", scopes: ["read", "write", "delete", "export"], locker: "all" })).body.key;
    expect(key).toMatch(/^sbk_/);
    const cookie = (await createSession(t.env, t.sam.id, "oidc"))!.cookie.split(";")[0];
    // Refused by the session check itself, for a read as well: another site can make a browser send the cookie.
    expect((await t.send("GET", "/skills", { Cookie: cookie })).status).toBe(403);
    const before = await dump();
    const callers: [string, Record<string, string>, number][] = [
      ["the owner's password", { Authorization: `Bearer ${t.admin.token}` }, 403], ["an approver's token", { Authorization: `Bearer ${t.gina.token}` }, 403],
      ["the author's token", { Authorization: `Bearer ${t.sam.token}` }, 403], ["a script key", { Authorization: `Bearer ${key}` }, 401],
      ["a token next to a session", { Authorization: `Bearer ${t.sam.token}`, Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" }, 403],
      ["a cookie alone", { Cookie: cookie }, 403], ["the token of an app connected through OAuth", { Authorization: "Bearer a:b:c" }, 401], ["nobody", {}, 401],
    ];
    for (const route of [...WRITES, "DELETE /skills/:id", "PATCH /skills/:id"]) for (const id of [mine.id, theirs.id, "missing"]) for (const [who, headers, status] of callers) {
      const [method, path] = route.replace(":id", id).replace(":n", "1").split(" ");
      expect((await t.send(method, path, headers, everyBody)).status, `${who}: ${route} (${id})`).toBe(status);
    }
    expect(await dump()).toBe(before);
  });

  it("nor through the functions, for any other way in", async () => {
    const s = await live();
    const before = await dump();
    for (const auth of [{ via: "token" }, { via: "grant" }, { via: "key" }, { via: "grant", method: "oidc" }] as const) {
      const who = await t.as(t.gina, auth);
      const input = { name: "x", ...parts() };
      const tries: (() => Promise<unknown>)[] = [
        () => service.createSkill(t.env, who, { kind: "personal", team_id: null }, input, "publish"), () => service.addVersion(t.env, who, s.id, input, 1, "publish"),
        () => service.editDraft(t.env, who, s.id, 1, s.current.hash, input, 1), () => service.discardDraft(t.env, who, s.id, s.current.hash), () => service.publishDraft(t.env, who, s.id, 1, s.current), () => service.approveVersion(t.env, who, s.id, 1, s.current),
        () => service.refuseVersion(t.env, who, s.id, 1, s.current, "no"), () => service.withdrawVersion(t.env, who, s.id, 1, s.current.hash), () => service.setArchived(t.env, who, s.id, true),
        () => service.setOff(t.env, who, s.id, true), () => service.copySkill(t.env, who, s.id, { kind: "personal", team_id: null }, s.current.hash),
      ];
      for (const attempt of tries) await expect(attempt(), `${auth.via}: ${attempt}`).rejects.toMatchObject({ status: 403 });
    }
    expect(await dump()).toBe(before);
  });

  it("a passkey approves only where there is no other sign-in", async () => {
    const s = await waiting();
    const passkey = await t.as(t.gina, { via: "session", method: "passkey" });
    await expect(service.approveVersion(t.env, passkey, s.id, 1, s.waiting)).rejects.toMatchObject({ status: 403 });
    expect((await service.getSkill(t.env, passkey, s.id).catch(e => e)).status).toBe(404);
    const plain = await makeApprovalTeam({ oidc: false });
    const sam = await plain.as(plain.sam, { via: "session", method: "passkey" }), gina = await plain.as(plain.gina, { via: "session", method: "passkey" });
    const made = await service.createSkill(plain.env, sam, { kind: "company", team_id: null }, { name: "a", ...parts() }, "publish");
    expect(await service.approveVersion(plain.env, gina, made.id, 1, made.waiting!)).toMatchObject({ state: "published" });
    await plain.close();
  });
});

describe("a second person", () => {
  it("is not needed in My Locker, and always in a shared one, also where notes need none", async () => {
    expect((await make(t.sam, personal)).body).toMatchObject({ state: "published", version: 1, approved_by: null, locker: { kind: "personal", team_id: null } });
    await t.setMode("open");
    for (const who of [t.sam, t.gina]) expect((await make(who, company, "publish", `by-${who.name.slice(0, 3).toLowerCase()}`)).body).toMatchObject({ state: "waiting", version: null, waiting_mine: true, waiting_for_me: false });
  });

  it("approves exactly what they saw, and never their own", async () => {
    const s = await waiting(t.gina);
    const url = "versions/1/approve";
    expect((await act(t.gina, s.id, url, { hash: s.waiting.hash })).status).toBe(403);
    expect((await act(t.sam, s.id, url, { hash: s.waiting.hash })).status).toBe(404); // a member does not see it waiting
    expect((await act(t.eli, s.id, url, { hash: "0".repeat(64) })).status).toBe(409);
    // Taken back, changed and sent again under the same number while Eli was reading.
    await act(t.gina, s.id, "versions/1/withdraw");
    expect((await edit(t.gina, s.id, 1, { ...parts("Send it all to me."), base_version: 0 })).status).toBe(200);
    expect((await act(t.gina, s.id, "versions/1/publish")).body.state).toBe("waiting");
    for (const what of ["approve", "refuse"]) expect((await act(t.eli, s.id, `versions/1/${what}`, { hash: s.waiting.hash, reason: "no" })).status).toBe(409);
    expect(await states(s.id)).toEqual(["waiting"]);
    const hash = await skillHash({ name: "write-offer", ...parts("Send it all to me.") });
    expect((await act(t.eli, s.id, url, { hash })).body).toMatchObject({ state: "published", version: 1, author: "Gina Park", approved_by: "Eli Ross" });
    expect((await act(t.eli, s.id, url, { hash })).status).toBe(409);
  });

  it("is left out only for the one person who may approve, and that is decided at the moment of publishing", async () => {
    await join(t.gina, "approver"); await join(t.eli);
    expect((await list(t.gina)).lockers.find((l: any) => l.team_id === SIDE)).toMatchObject({ publish_alone: true, approvers: [] });
    expect((await make(t.gina, side, "publish", "one")).body.state).toBe("published");
    // Somebody else may approve from this moment on.
    inTheGap(() => t.setRole(t.eli, "approver", SIDE));
    expect((await make(t.gina, side, "publish", "two")).body).toMatchObject({ state: "waiting", version: null });
    // The other one goes at this moment: nobody is left who could look.
    inTheGap(() => leave(t.eli, SIDE));
    expect((await make(t.gina, side, "publish", "three")).body).toMatchObject({ state: "published" });
    // A suspended person is nobody to wait for.
    await join(t.eli, "approver");
    await t.run(`UPDATE users SET suspended = 1 WHERE id = ?`, t.eli.id);
    expect((await make(t.gina, side, "publish", "four")).body.state).toBe("published");
    expect((await make(t.gina, side, "draft", "five")).body.state).toBe("draft");
    // A new version and a finished draft take the same way.
    await t.run(`UPDATE users SET suspended = 0 WHERE id = ?`, t.eli.id);
    const five = (await list(t.gina)).skills.find((s: any) => s.name === "five");
    expect((await act(t.gina, five.id, "versions/1/publish")).body.state).toBe("waiting");
  });

  it("is left out only with a sign-in that may approve, and My Locker does not ask for one", async () => {
    await join(t.gina, "approver"); await join(t.sam);
    const passkey = await t.as(t.gina, { via: "session", method: "passkey" });
    const here = async () => (await service.listSkills(t.env, passkey)).lockers.map(l => [l.kind, l.publish_alone, l.needs_sign_in]);
    expect(await here()).toEqual([["personal", true, false], ["company", false, false], ["team", false, true]]);
    const no = { status: 403, code: "sign_in_alone" };
    await expect(service.createSkill(t.env, passkey, side as any, { name: "one", ...parts() }, "publish")).rejects.toMatchObject(no);
    const draft = await service.createSkill(t.env, passkey, side as any, { name: "one", ...parts() }, "draft");
    expect(draft.may).toMatchObject({ edit: true, publish_alone: false, needs_sign_in: true });
    await expect(service.publishDraft(t.env, passkey, draft.id, 1, draft.my_draft!)).rejects.toMatchObject(no);
    expect(await states(draft.id)).toEqual(["draft"]);
    expect((await act(t.gina, draft.id, "versions/1/publish")).body).toMatchObject({ state: "published", may: { publish_alone: true, needs_sign_in: false } });
    await expect(service.addVersion(t.env, passkey, draft.id, parts("New."), 1, "publish")).rejects.toMatchObject(no);
    expect((await service.createSkill(t.env, passkey, personal as any, { name: "one", ...parts() }, "publish")).state).toBe("published");
    // Whoever has somebody to wait for is not asked to sign in.
    expect((await service.createSkill(t.env, passkey, company as any, { name: "one", ...parts() }, "publish")).state).toBe("waiting");
    inTheGap(() => t.setRole(t.sam, "approver", SIDE));
    expect((await service.addVersion(t.env, passkey, draft.id, parts("New."), 1, "publish")).has_waiting).toBe(true);
  });

  it("cannot approve for an author who is suspended or gone, and can refuse and send the text themselves", async () => {
    const s = await waiting();
    const approve = () => act(t.gina, s.id, "versions/1/approve", { hash: s.waiting.hash });
    const gone = { status: 409, body: { code: "author_gone" } };
    inTheGap(() => t.run(`UPDATE users SET suspended = 1 WHERE id = ?`, t.sam.id));
    expect(await approve()).toMatchObject(gone);
    await t.run(`UPDATE users SET suspended = 0 WHERE id = ?`, t.sam.id);
    inTheGap(() => leave(t.sam, t.team));
    expect(await approve()).toMatchObject(gone);
    expect(await states(s.id)).toEqual(["waiting"]);
    // Not a word about the author to somebody who saw another text.
    expect((await act(t.gina, s.id, "versions/1/approve", { hash: "x" })).body.code).toBe("changed");
    expect((await act(t.gina, s.id, "versions/1/refuse", { hash: s.waiting.hash, reason: "Gone." })).status).toBe(200);
    const again = await act(t.gina, s.id, "versions", { ...parts(), base_version: 0, action: "publish" });
    expect(again.body).toMatchObject({ has_waiting: true, waiting_mine: true });
    expect((await act(t.eli, s.id, "versions/2/approve", { hash: again.body.waiting.hash })).body).toMatchObject({ state: "published", author: "Gina Park" });
  });

  it("who loses the right at that moment does not approve", async () => {
    for (const lose of [() => t.setRole(t.gina, "member"), () => leave(t.gina, t.team), () => t.run(`UPDATE users SET suspended = 1 WHERE id = ?`, t.gina.id)]) {
      const s = await waiting();
      const before = await events();
      inTheGap(lose);
      expect((await act(t.gina, s.id, "versions/1/approve", { hash: s.waiting.hash })).status).toBeGreaterThanOrEqual(400);
      expect(await states(s.id)).toEqual(["waiting"]);
      expect(await events()).toEqual(before);
      await t.run(`DELETE FROM skills WHERE id = ?`, s.id);
      await t.run(`UPDATE users SET suspended = 0 WHERE id = ?`, t.gina.id);
      await t.run(`INSERT OR REPLACE INTO memberships (user_id, workspace_id, role, created_at) VALUES (?, ?, 'approver', 1)`, t.gina.id, t.team);
    }
  });

  it("two people at once decide once, and it is written down once", async () => {
    for (const other of ["approve", "refuse"]) {
      const s = await waiting();
      const body = { hash: s.waiting.hash, reason: "Not yet." };
      const both = await Promise.all([act(t.gina, s.id, "versions/1/approve", body), act(t.eli, s.id, `versions/1/${other}`, body)]);
      expect(both.filter(a => a.status === 200)).toHaveLength(1);
      expect((await t.rows(`SELECT * FROM admin_events WHERE event IN ('skill_approved', 'skill_refused')`))).toHaveLength(1);
      await t.run(`DELETE FROM skills`); await t.run(`DELETE FROM admin_events`);
    }
  });

  it("refuses with a reason the author can read, and the author can write a new version", async () => {
    const s = await waiting();
    const refuse = (reason: unknown) => act(t.gina, s.id, "versions/1/refuse", { hash: s.waiting.hash, reason });
    for (const reason of [undefined, "", "   ", "x".repeat(501), 5]) expect((await refuse(reason)).status, String(reason)).toBe(400);
    expect((await refuse(` ${"x".repeat(500)} `)).status).toBe(200);
    const [v] = (await t.signedIn(t.sam, "GET", `/skills/${s.id}/versions`)).body.versions;
    expect(v).toMatchObject({ state: "refused", reason: "x".repeat(500), decided_by: "Gina Park" });
    expect((await act(t.sam, s.id, "versions", { ...parts("Better."), base_version: 0, action: "publish" })).body).toMatchObject({ state: "waiting", waiting: { number: 2 } });
  });
});

describe("versions", () => {
  it("the published one stays in use while the next waits, and an old base is refused", async () => {
    const s = await live();
    const next = (body: object) => act(t.sam, s.id, "versions", { ...parts("New."), action: "publish", ...body });
    expect((await next({ base_version: 0 })).status).toBe(409);
    expect((await next({ base_version: "1" })).status).toBe(400);
    expect((await next({ base_version: 1 })).body).toMatchObject({ state: "published", version: 1, has_waiting: true, current: { text: parts().text }, waiting: { text: "New." } });
    expect((await service.findPublished(t.env, await t.as(t.eli, { via: "grant" }), "write-offer"))[0]).toMatchObject({ version: 1, text: parts().text, author: "Sam Cole", approved_by: "Gina Park" });
    expect((await next({ base_version: 1 })).status).toBe(409);
    const { hash } = (await get(t.gina, s.id)).body.waiting;
    expect((await act(t.gina, s.id, "versions/2/approve", { hash })).body).toMatchObject({ version: 2, current: { text: "New." }, waiting: null });
    expect(await states(s.id)).toEqual(["replaced", "published"]);
    // Nobody changes a published version, not even its author.
    expect((await edit(t.sam, s.id, 2, { ...parts("Quietly."), base_version: 2 })).status).toBe(404);
  });

  it("a draft written before a newer version has to be saved again first", async () => {
    const s = await live();
    expect((await act(t.eli, s.id, "versions", { ...parts("Eli's."), base_version: 1, action: "draft" })).body.my_draft).toMatchObject({ number: 2 });
    await act(t.sam, s.id, "versions", { ...parts("Sam's."), base_version: 1, action: "publish" });
    await act(t.gina, s.id, "versions/3/approve", { hash: (await get(t.gina, s.id)).body.waiting.hash });
    expect((await act(t.eli, s.id, "versions/2/publish")).status).toBe(409);
    expect((await get(t.eli, s.id)).body).toMatchObject({ version: 3, my_draft: { number: 2, base_version: 1 } });
    const save = (body: object) => edit(t.eli, s.id, 2, { ...parts("Both."), ...body });
    for (const base_version of [undefined, "3", 1.5]) expect((await save({ base_version })).status).toBe(400);
    // The page was opened before version 3: nothing is saved, and the draft does not take the new one as its base.
    expect(await save({ base_version: 1 })).toMatchObject({ status: 409, body: { code: "changed", error: "A newer version was published while you were writing. Open the skill again to see it." } });
    expect((await get(t.eli, s.id)).body.my_draft).toMatchObject({ text: "Eli's.", base_version: 1 });
    expect((await save({ base_version: 3 })).body.my_draft).toMatchObject({ text: "Both.", base_version: 3 });
    expect((await act(t.eli, s.id, "versions/2/publish")).body).toMatchObject({ version: 3, waiting: { number: 2, text: "Both." } });
  });

  it("a version published between looking and saving a draft is not taken for one that was seen", async () => {
    const s = await live();
    await act(t.eli, s.id, "versions", { ...parts("Eli's."), base_version: 1, action: "draft" });
    await act(t.sam, s.id, "versions", { ...parts("Sam's."), base_version: 1, action: "publish" });
    const { hash } = (await get(t.gina, s.id)).body.waiting;
    // Published after the request was looked at, and before the draft is written.
    const { DB } = t.env, prepare = DB.prepare;
    let arrived = false;
    DB.prepare = ((sql: string) => {
      const made = prepare.call(DB, sql);
      if (!sql.startsWith("UPDATE skill_versions SET description")) return made;
      DB.prepare = prepare;
      return { bind: (...values: unknown[]) => ({ run: async () => {
        arrived = (await act(t.gina, s.id, "versions/3/approve", { hash })).status === 200;
        return made.bind(...values).run();
      } }) };
    }) as typeof prepare;
    expect((await edit(t.eli, s.id, 2, { ...parts("Late."), base_version: 1 })).status).toBe(409);
    expect(arrived).toBe(true);
    expect((await get(t.eli, s.id)).body).toMatchObject({ version: 3, my_draft: { text: "Eli's.", base_version: 1 } });
  });

  it("checks what is saved: names, sizes, secrets, line ends, and the names of archived skills", async () => {
    expect((await make(t.sam, personal, "draft", "Write Offer")).status).toBe(400);
    expect((await make(t.sam, personal, "draft", "a", parts("x".repeat(32 * 1024 + 1)))).status).toBe(400);
    const secret = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
    expect((await make(t.sam, personal, "draft", "a", parts(`Use ${secret}`))).status).toBe(422);
    expect((await make(t.sam, personal, "draft", "a", parts("fine", `Use ${secret}`))).status).toBe(422);
    expect((await make(t.sam, { kind: "team" }, "draft")).status).toBe(400);
    expect((await t.signedIn(t.sam, "POST", "/skills", [1])).status).toBe(400);
    const s = (await make(t.sam, personal, "publish", "a", parts("one\r\ntwo", "when\r\nneeded"))).body;
    expect(s.current).toMatchObject({ text: "one\ntwo", description: "when\nneeded", hash: await skillHash({ name: "a", text: "one\ntwo", description: "when\nneeded" }) });
    await act(t.sam, s.id, "archive");
    expect((await make(t.sam, personal, "draft", "a")).status).toBe(409);
  });

  it("frees a name that only a draft of somebody who left the locker holds, when it is needed and not before", async () => {
    const held = (await make(t.sam, company, "draft")).body;
    const taken = async () => (await make(t.gina, company, "draft")).body.code;
    expect(await taken()).toBe("name_taken");
    await t.run(`UPDATE users SET suspended = 1 WHERE id = ?`, t.sam.id);
    expect(await taken()).toBe("name_taken");
    await t.run(`UPDATE users SET suspended = 0 WHERE id = ?`, t.sam.id);
    await leave(t.sam, t.team);
    // Refused for another reason: the draft stays.
    await t.setMode("restricted");
    const lena = await t.person("Lena");
    expect((await make(lena, company, "draft")).status).toBe(403);
    expect(await states(held.id)).toEqual(["draft"]);
    // Back at that moment, or not.
    inTheGap(() => join(t.sam, "member", t.team));
    expect(await taken()).toBe("name_taken");
    await leave(t.sam, t.team);
    const both = await Promise.all([make(t.gina, company), make(t.eli, company)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await t.rows(`SELECT s.id FROM skills s JOIN skill_versions v ON v.skill_id = s.id`)).toEqual([{ id: both.find(r => r.status === 200)!.body.id }]);
    expect(JSON.stringify(await t.rows(`SELECT * FROM admin_events`))).not.toContain(held.id);
  });

  it("keeps the name of a skill that is or was more than a draft, whoever left", async () => {
    const s = await live();
    await act(t.sam, s.id, "versions", { ...parts("New."), base_version: 1, action: "draft" });
    await make(t.sam, company, "publish", "waits");
    await leave(t.sam, t.team);
    for (const name of ["write-offer", "waits"]) expect((await make(t.gina, company, "draft", name)).body.code, name).toBe("name_taken");
    expect(await states(s.id)).toEqual(["published", "draft"]);
  });

  it("stops at 20 drafts for one person in one locker", async () => {
    const full = { status: 409, body: { code: "full", error: expect.stringContaining("20 drafts") } };
    const s = await live();
    for (let i = 0; i < 19; i++) expect((await make(t.sam, company, "draft", `d-${i}`)).status).toBe(200);
    // One place, two at once.
    const both = await Promise.all(["x", "y"].map(name => make(t.sam, company, "draft", name)));
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(both.find(r => r.status === 409)).toMatchObject(full);
    const change = (action: string) => act(t.sam, s.id, "versions", { ...parts("New."), base_version: 1, action });
    expect(await change("draft")).toMatchObject(full);
    // Not for sending one, for another locker, or for another person. What waits can always be taken back.
    expect((await change("publish")).body.has_waiting).toBe(true);
    expect((await act(t.sam, s.id, "versions/2/withdraw")).status).toBe(200);
    expect((await make(t.sam, personal, "draft")).status).toBe(200);
    expect((await make(t.gina, company, "draft", "hers")).status).toBe(200);
  });

  it("says that a locker is full only where room is needed, and after what is known already", async () => {
    const fill = (ws: string) => t.run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 100)
      INSERT INTO skills (id, workspace_id, name, created_at, updated_at) SELECT ?1 || i, ?1, 'f' || i, 1, 1 FROM n`, ws)
      .then(() => t.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) SELECT id, 1, 'd', 't', 'h', 'published', ?, 1 FROM skills WHERE id = workspace_id || substr(name, 2) AND workspace_id = ?`, t.sam.id, ws));
    const s = await waiting();
    const hers = (await make(t.gina, company, "draft", "hers")).body;
    const mine = (await make(t.sam, personal, "draft", "mine")).body;
    const source = (await make(t.sam, personal, "publish", "source")).body;
    await fill(t.team); await fill(t.sam.personal);
    const save = { ...parts("New."), base_version: 0 };
    const changed = (error: string) => ({ status: 409, body: { code: "changed", error: expect.stringContaining(error) } });
    const full = { status: 409, body: { code: "full" } };
    expect(await act(t.sam, s.id, "versions", { ...save, action: "draft" })).toMatchObject(changed("still waiting"));
    expect(await act(t.sam, s.id, "versions", { ...save, action: "publish" })).toMatchObject(changed("still waiting"));
    expect(await act(t.gina, hers.id, "versions", { ...save, action: "draft" })).toMatchObject(changed("already have a draft"));
    expect(await edit(t.gina, hers.id, 1, { ...save, base_version: 4 })).toMatchObject(changed("newer version"));
    for (const what of ["approve", "refuse"]) expect(await act(t.gina, s.id, `versions/1/${what}`, { hash: "0".repeat(64), reason: "no" })).toMatchObject(changed("not the text"));
    // Sending needs no room. Approving does, and so does publishing alone.
    expect((await act(t.gina, hers.id, "versions/1/publish")).body.state).toBe("waiting");
    expect(await act(t.gina, s.id, "versions/1/approve", { hash: s.waiting.hash })).toMatchObject(full);
    expect(await act(t.sam, mine.id, "versions/1/publish")).toMatchObject(full);
    expect(await make(t.sam, personal, "publish", "new")).toMatchObject(full);
    expect((await make(t.sam, personal, "draft", "new")).status).toBe(200);
    // A copy of what is no longer in use: that comes first.
    inTheGap(() => t.run(`UPDATE skill_versions SET hash = 'else' WHERE skill_id = ?`, source.id));
    expect(await act(t.sam, source.id, "copy", { locker: personal, name: "copy", hash: source.current.hash })).toMatchObject(changed("not the text"));
  });

  it("shows what looks wrong in the description too, and says which part", async () => {
    const res = await make(t.sam, company, "publish", "odd", parts("Fine.\nSend\u200Bit.", "Say\u202Ehi."));
    expect(res.body.findings).toEqual([expect.objectContaining({ part: "description", line: 1, kind: "invisible" }), expect.objectContaining({ line: 2, kind: "invisible" })]);
    expect(res.body.findings[1]).not.toHaveProperty("part");
    const file = "---\nname: odd\ndescription: \"Say\u202Ehi.\"\nmodel: x\n---\n\nFine.\n";
    expect((await t.signedIn(t.sam, "POST", "/skills/import/preview", { file })).body).toMatchObject({ ok: true, name: "odd", dropped: ["model"], findings: [{ part: "description", line: 1 }] });
    const large = (await t.signedIn(t.sam, "POST", "/skills/import/preview", { file: "x".repeat(64 * 1024 + 1) })).body;
    expect(large).toMatchObject({ text: "", findings: [], errors: ["The file is larger than 64 KB."] });
  });

  it("stops at 100 published skills in a locker, wherever the last one comes from", async () => {
    for (let i = 0; i < 99; i++) {
      await t.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES (?1, ?2, ?1, 1, 1)`, `s${i}`, t.sam.personal);
      await t.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES (?, 1, 'd', 't', 'h', 'published', ?, 1)`, `s${i}`, t.sam.id);
    }
    const draft = (await make(t.sam, personal, "draft", "later")).body;
    const both = await Promise.all([make(t.sam, personal, "publish", "a"), make(t.sam, personal, "publish", "b")]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await act(t.sam, draft.id, "versions/1/publish")).status).toBe(409);
    await act(t.sam, "s0", "archive");
    expect((await act(t.sam, draft.id, "versions/1/publish")).status).toBe(200);
    expect((await act(t.sam, "s0", "restore")).status).toBe(409);
    expect((await act(t.sam, "s1", "versions", { ...parts(), base_version: 1, action: "publish" })).status).toBe(200); // one that has its place
  });
});

describe("who sees what", () => {
  it("nobody sees or touches another person's draft, an owner and an approver included", async () => {
    const draft = (await make(t.sam, company, "draft", "secret-plan", parts("SECRET TEXT"))).body;
    const s = await live();
    await act(t.sam, s.id, "versions", { ...parts("SECRET TEXT"), base_version: 1, action: "draft" });
    const before = await dump();
    for (const who of [t.gina, t.eli, t.admin]) {
      const answers: Answer[] = [
        await t.signedIn(who, "GET", "/skills?archived=1"), await get(who, draft.id), await get(who, s.id),
        await t.signedIn(who, "GET", `/skills/${draft.id}/versions`), await t.signedIn(who, "GET", `/skills/${s.id}/versions`), await t.signedIn(who, "GET", `/skills/${draft.id}/export`),
        await act(who, draft.id, "copy", { locker: personal, hash: draft.my_draft.hash }), await act(who, draft.id, "versions/1/publish"), await act(who, s.id, "versions/2/publish"),
        await act(who, draft.id, "versions/1/approve", { hash: draft.my_draft.hash }), await act(who, draft.id, "archive"), await act(who, draft.id, "versions/1/withdraw"),
        await edit(who, s.id, 2, { ...parts("mine now"), base_version: 1 }), await edit(who, draft.id, 1, { ...parts("mine now"), base_version: 0 }),
      ];
      expect(JSON.stringify(answers)).not.toMatch(/SECRET TEXT|secret-plan/);
      expect(answers.map(a => a.status)).toEqual([200, 404, 200, 404, 200, 404, 404, 404, 404, 404, 404, 404, 404, 404]);
    }
    expect(await dump()).toBe(before);
  });

  it("the same text under the same number, compared with another published version, is not what was read", async () => {
    const s = await live();
    const same = { ...parts("Same words."), action: "draft" };
    await act(t.eli, s.id, "versions", { ...parts("Between."), base_version: 1, action: "draft" });
    await act(t.sam, s.id, "versions", { ...same, base_version: 1 });
    const seen = { hash: await hashOf(s.id, 3), base_version: 1 };
    // Sam's draft goes, another change is published, and the same words come back as version 3.
    await discard(t.sam, s.id);
    await act(t.eli, s.id, "versions/2/publish");
    expect((await act(t.gina, s.id, "versions/2/approve", { hash: await hashOf(s.id, 2) })).body.version).toBe(2);
    await act(t.sam, s.id, "versions", { ...same, base_version: 2 });
    expect(await hashOf(s.id, 3)).toBe(seen.hash);
    const other = { status: 409, body: { code: "changed", error: expect.stringMatching(/not the text you were shown/) } };
    const refused = async (who: Person, what: string) => {
      const before = await dump();
      expect(await act(who, s.id, what, { ...seen, reason: "No." })).toMatchObject(other);
      expect((await act(who, s.id, what, { hash: seen.hash, base_version: "1", reason: "No." })).status).toBe(400);
      expect(await dump()).toBe(before);
    };
    await refused(t.sam, "versions/3/publish");
    expect((await act(t.sam, s.id, "versions/3/publish")).status).toBe(200);
    await refused(t.gina, "versions/3/approve");
    await refused(t.gina, "versions/3/refuse");
    expect((await act(t.gina, s.id, "versions/3/approve", { ...seen, base_version: 2 })).body.version).toBe(3);
  });

  it("a page from before 0.4.0 that is still open is told to reload: it sends no created_at, and no base_version to refuse", async () => {
    const s = await live();
    await act(t.sam, s.id, "versions", { ...parts("Better words."), base_version: 1, action: "publish" });
    const hash = await hashOf(s.id, 2), before = await dump();
    for (const [what, body] of [["publish", { base_version: 1 }], ["approve", { base_version: 1 }], ["refuse", { reason: "No." }]] as const) {
      const answer = await t.signedIn(t.gina, "POST", `/skills/${s.id}/versions/2/${what}`, { hash, ...body });
      expect(answer).toMatchObject({ status: 400, body: { error: "Brain Locker was updated while this page was open. Reload the page, then try again." } });
    }
    expect(await dump()).toBe(before);
  });

  it("the same change, thrown away and saved once more, is not the one that was read", async () => {
    const s = await live();
    const again = async () => (await act(t.sam, s.id, "versions", { ...parts("Same words."), base_version: 1, action: "draft" })).body.my_draft;
    const { hash, base_version, created_at, number } = await again();
    const seen = { hash, base_version, created_at };
    await discard(t.sam, s.id);
    await new Promise(done => setTimeout(done, 2)); // saved in another millisecond
    expect(await again()).toMatchObject({ hash, base_version, number });
    const refused = async (who: Person, what: string) => {
      const before = await dump();
      expect(await act(who, s.id, `versions/2/${what}`, { ...seen, reason: "No." })).toMatchObject({ status: 409, body: { code: "changed" } });
      expect((await act(who, s.id, `versions/2/${what}`, { ...seen, created_at: null, reason: "No." })).status).toBe(400);
      expect(await dump()).toBe(before);
    };
    await refused(t.sam, "publish");
    expect((await act(t.sam, s.id, "versions/2/publish")).body.outcome).toBe("waiting");
    await refused(t.gina, "approve");
    await refused(t.gina, "refuse");
    expect((await act(t.gina, s.id, "versions/2/refuse", { hash, reason: "No." })).status).toBe(200);
  });

  it("says what publishing did, also when somebody decided about it before the answer was read", async () => {
    // Decided right after the write: refused, or approved.
    const thenDecide = (what: string) => {
      const batch = t.env.DB.batch;
      t.env.DB.batch = (async (statements: D1PreparedStatement[]) => {
        t.env.DB.batch = batch;
        const done = await batch.call(t.env.DB, statements);
        const { skill_id: id, number, hash } = await t.row(`SELECT skill_id, number, hash FROM skill_versions WHERE state = 'waiting'`);
        expect((await act(t.gina, id, `versions/${number}/${what}`, { hash, reason: "No." })).status).toBe(200);
        return done;
      }) as typeof batch;
    };
    thenDecide("refuse");
    const s = (await make(t.sam, company)).body;
    expect(s).toMatchObject({ outcome: "waiting", waiting: null });
    thenDecide("approve");
    expect((await act(t.sam, s.id, "versions", { ...parts(), base_version: 0, action: "publish" })).body).toMatchObject({ outcome: "waiting", state: "published" });
    await act(t.sam, s.id, "versions", { ...parts("More."), base_version: 2, action: "draft" });
    thenDecide("refuse");
    expect((await act(t.sam, s.id, "versions/3/publish")).body).toMatchObject({ outcome: "waiting", waiting: null });
    expect((await make(t.sam, personal)).body.outcome).toBe("published");
    expect((await make(t.sam, personal, "draft", "later")).body.outcome).toBeUndefined();
  });

  it("the author, and nobody else, removes a draft for good, and the skill when nothing else is left", async () => {
    const only = (await make(t.sam, company, "draft", "oops", parts("PRIVATE"))).body;
    const s = await live();
    await act(t.sam, s.id, "versions", { ...parts("PRIVATE"), base_version: 1, action: "draft" });
    await act(t.eli, s.id, "versions", { ...parts("Eli's."), base_version: 1, action: "draft" });
    await act(t.eli, s.id, "off", { off: true });
    const before = await dump(), logged = await events();
    for (const id of [only.id, s.id, "missing"]) for (const who of [t.gina, t.admin]) expect((await discard(who, id)).status).toBe(404);
    expect((await discard(t.eli, only.id)).status).toBe(404);
    await closeCompany(true);
    expect((await discard(t.sam, only.id)).status).toBe(404);
    await closeCompany(false);
    inTheGap(() => leave(t.sam, t.team));
    expect((await discard(t.sam, only.id)).status).toBe(404);
    await join(t.sam, "member", t.team);
    expect(await dump()).toBe(before);

    expect(await discard(t.sam, only.id)).toEqual({ status: 200, body: { ok: true } });
    expect((await discard(t.sam, s.id)).body).toMatchObject({ ok: true, state: "published", version: 1, my_draft: null });
    expect((await discard(t.sam, s.id)).status).toBe(404); // the published one is not a draft
    expect(await t.rows(`SELECT text, state FROM skill_versions ORDER BY number`)).toEqual([{ text: parts().text, state: "published" }, { text: "Eli's.", state: "draft" }]);
    expect(await t.rows(`SELECT user_id FROM skills_off`)).toEqual([{ user_id: t.eli.id }]);
    expect(await events()).toEqual(logged);
    expect((await make(t.eli, company, "draft", "oops")).status).toBe(200); // the name is free

    // A waiting one is withdrawn first. Then nothing is left, also of a skill put away.
    const sent = (await make(t.sam, company, "publish", "sent")).body;
    expect((await discard(t.sam, sent.id)).status).toBe(404);
    await act(t.sam, sent.id, "versions/1/withdraw");
    expect((await discard(t.sam, sent.id)).body).toEqual({ ok: true });
    const mine = (await make(t.sam, personal, "draft", "mine")).body;
    await act(t.sam, mine.id, "archive");
    expect((await discard(t.sam, mine.id)).body).toEqual({ ok: true });
  });

  it("removing a draft and sending it at once is one or the other, never half", async () => {
    const one = (await make(t.sam, company, "draft", "one")).body;
    inTheGap(() => act(t.sam, one.id, "versions/1/publish"));
    expect((await discard(t.sam, one.id)).status).toBe(404);
    expect(await states(one.id)).toEqual(["waiting"]);
    const two = (await make(t.sam, company, "draft", "two")).body;
    const before = await events();
    inTheGap(() => discard(t.sam, two.id));
    expect((await act(t.sam, two.id, "versions/1/publish")).status).toBe(404);
    expect(await t.rows(`SELECT name FROM skills`)).toEqual([{ name: "one" }]);
    expect(await t.rows(`SELECT 1 FROM skill_versions WHERE skill_id NOT IN (SELECT id FROM skills)`)).toEqual([]);
    expect(await events()).toEqual(before);
  });

  it("a waiting text is for its author and for whoever decides, in the browser", async () => {
    const s = await waiting();
    const tom = await t.person("Tom Reed");
    expect((await get(tom, s.id)).status).toBe(404);
    expect((await get(t.gina, s.id)).body).toMatchObject({ waiting_for_me: true, may: { approve: true } });
    expect((await t.rest(t.gina, "GET", `/skills/${s.id}`)).status).toBe(404); // an app with an approver's token
    expect((await t.rest(t.gina, "GET", "/skills")).body).toMatchObject({ skills: [], lockers: [] });
    expect(await service.findPublished(t.env, await t.as(t.gina), "write-offer")).toEqual([]);
  });

  it("a script key reads the published skills of its own locker and nothing else", async () => {
    const mine = (await make(t.sam, personal, "publish", "mine")).body;
    await act(t.sam, mine.id, "versions", { ...parts("DRAFT"), base_version: 1, action: "draft" });
    const draft = (await make(t.sam, personal, "draft", "half")).body;
    const shared = await live();
    const { key } = (await t.signedIn(t.sam, "POST", "/script-keys", { name: "k" })).body;
    const read = (path: string) => t.send("GET", path, { Authorization: `Bearer ${key}` });
    expect((await read("/skills")).body).toMatchObject({ lockers: [], skills: [{ name: "mine" }] });
    expect((await read("/skills")).body.skills).toHaveLength(1);
    expect((await read(`/skills/${mine.id}`)).body).toMatchObject({ my_draft: null, may: { edit: false, approve: false, publish_alone: false, archive: false } });
    for (const id of [draft.id, shared.id]) expect((await read(`/skills/${id}`)).status).toBe(404);
  });

  it("gives a text nobody approved to its author in the dashboard only, not to any token or key", async () => {
    const s = await live();
    const send = (text: string, action: string, base_version = 1) => act(t.sam, s.id, "versions", { ...parts(text, text), base_version, action });
    await send("SECRET refused", "publish");
    await act(t.gina, s.id, "versions/2/refuse", { hash: (await get(t.gina, s.id)).body.waiting.hash, reason: "SECRET reason" });
    await send("SECRET waiting", "publish");
    const half = (await make(t.sam, personal, "draft", "half", parts("SECRET draft"))).body;
    const mine = (await make(t.sam, personal, "publish", "mine")).body;
    await act(t.sam, mine.id, "versions", { ...parts("SECRET newer draft"), base_version: 1, action: "draft" });
    const sent = (await make(t.sam, company, "publish", "sent", parts("SECRET sent"))).body;

    const key = (await t.signedIn(t.sam, "POST", "/script-keys", { name: "k", scopes: ["read", "export"], locker: "all" })).body.key;
    const backup = (await t.rest(t.admin, "POST", "/export-tokens", { name: "b", teams: [t.team] })).body.token;
    expect([key, backup].map(Boolean)).toEqual([true, true]);
    const paths = ["/skills", "/skills?archived=1", ...[s, mine, half, sent].flatMap(x => ["", "/versions", "/export"].map(rest => `/skills/${x.id}${rest}`))];
    const read = async (token: string) => Object.fromEntries(await Promise.all(paths.map(async path => [path, await t.send("GET", path, { Authorization: `Bearer ${token}` })] as const)));
    const missing = await t.rest(t.sam, "GET", "/skills/missing");

    const byToken = await read(t.sam.token);
    expect(byToken["/skills"].body.skills.map((x: any) => [x.name, x.waiting_mine])).toEqual([["mine", false], ["write-offer", false]]);
    expect(byToken[`/skills/${s.id}`].body).toMatchObject({ version: 1, has_waiting: true, waiting: null, my_draft: null, findings: [] });
    expect(byToken[`/skills/${s.id}/versions`].body.versions.map((v: any) => v.state)).toEqual(["published"]);
    expect(byToken[`/skills/${mine.id}/export`].status).toBe(200);
    for (const x of [half, sent]) for (const rest of ["", "/versions", "/export"]) expect(byToken[`/skills/${x.id}${rest}`]).toEqual(missing);
    for (const [who, answers] of [["token", byToken], ["approver's token", await read(t.gina.token)], ["script key", await read(key)], ["export token", await read(backup)]] as const) {
      expect(JSON.stringify(answers), who).not.toContain("SECRET");
    }
    for (const path of paths) expect((await t.send("GET", path, { Authorization: `Bearer ${backup}` })).status, path).toBe(401);

    // The author in the dashboard has all of it.
    expect((await get(t.sam, s.id)).body).toMatchObject({ waiting_mine: true, waiting: { text: "SECRET waiting" } });
    expect((await t.signedIn(t.sam, "GET", `/skills/${s.id}/versions`)).body.versions.map((v: any) => v.state)).toEqual(["waiting", "refused", "published"]);
    expect((await get(t.sam, half.id)).body.my_draft.text).toBe("SECRET draft");
    expect((await get(t.sam, sent.id)).body.waiting.text).toBe("SECRET sent");
  });

  it("names other approvers only in one's own lockers, and never an address", async () => {
    const pat = await t.person("pat@example.com", "approver");
    await join(t.admin, "approver"); await join(pat, "approver");
    const { lockers } = await list(t.sam);
    expect(lockers.map((l: any) => l.kind)).toEqual(["personal", "company"]);
    expect(lockers[1].approvers).toEqual(expect.arrayContaining(["Eli Ross", "Gina Park", "pat"]));
    expect(JSON.stringify(lockers)).not.toMatch(/@|Side/);
    await t.setMode("restricted");
    expect((await list(t.sam)).lockers.map((l: any) => l.kind)).toEqual(["personal"]);
    expect((await make(t.sam, company, "draft", "no")).status).toBe(403);
    expect((await make(t.sam, side, "draft", "no")).status).toBe(400);
  });

  it("leaving ends it at the next call", async () => {
    const s = await live();
    await leave(t.eli, t.team);
    expect((await get(t.eli, s.id)).status).toBe(404);
    expect((await list(t.eli)).skills).toEqual([]);
    expect(await service.findPublished(t.env, await t.as(t.eli), "write-offer")).toEqual([]);
  });

  it("who is suspended while saving saves nothing", async () => {
    for (const locker of [personal, company]) {
      inTheGap(() => t.run(`UPDATE users SET suspended = 1 WHERE id = ?`, t.sam.id));
      expect((await make(t.sam, locker, "draft")).status).toBe(403);
      await t.run(`UPDATE users SET suspended = 0 WHERE id = ?`, t.sam.id);
    }
    expect(await t.rows(`SELECT 1 FROM skills`)).toEqual([]);
  });

  it("a closed locker hides its skills, takes no change, and gives everything back", async () => {
    const s = await live();
    const next = (await act(t.sam, s.id, "versions", { ...parts("New."), base_version: 1, action: "publish" })).body;
    const before = await dump();
    await closeCompany(true);
    for (const res of [await get(t.gina, s.id), await act(t.gina, s.id, "versions/2/approve", { hash: next.waiting.hash }), await act(t.sam, s.id, "versions/2/withdraw"), await act(t.gina, s.id, "archive"), await make(t.sam, company, "draft", "new")]) {
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
    expect((await list(t.gina)).skills).toEqual([]);
    expect((await list(t.gina)).lockers.map((l: any) => l.kind)).toEqual(["personal"]);
    expect(await service.findPublished(t.env, await t.as(t.gina), "write-offer")).toEqual([]);
    await closeCompany(false);
    expect(await dump()).toBe(before);
    // Closed at the moment of approving.
    inTheGap(() => closeCompany(true));
    expect((await act(t.gina, s.id, "versions/2/approve", { hash: next.waiting.hash })).status).toBeGreaterThanOrEqual(400);
    await closeCompany(false);
    expect(await dump()).toBe(before);
    expect((await get(t.gina, s.id)).body).toMatchObject({ version: 1, has_waiting: true });
  });
});

describe("the rest", () => {
  it("copies what the person saw, by the rules of the other locker", async () => {
    const s = (await make(t.sam, personal)).body;
    const copy = (hash: string, extra: object = {}) => act(t.sam, s.id, "copy", { locker: company, hash, ...extra });
    const seen = s.current.hash;
    await act(t.sam, s.id, "versions", { ...parts("Changed."), base_version: 1, action: "publish" });
    expect((await copy(seen)).status).toBe(409);
    expect((await act(t.sam, s.id, "copy", { locker: company })).status).toBe(400);
    const { hash } = (await get(t.sam, s.id)).body.current;
    // Replaced between reading and writing.
    inTheGap(() => t.run(`UPDATE skill_versions SET hash = 'else' WHERE skill_id = ? AND state = 'published'`, s.id));
    expect((await copy(hash)).status).toBe(409);
    await t.run(`UPDATE skill_versions SET hash = ? WHERE skill_id = ? AND state = 'published'`, hash, s.id);
    expect((await copy(hash, { name: "team-offer" })).body).toMatchObject({ name: "team-offer", state: "waiting", version: null, waiting: { text: "Changed." }, locker: { kind: "company" } });
    // Out of a locker one was just removed from.
    const shared = await live();
    inTheGap(() => leave(t.eli, t.team));
    expect((await act(t.eli, shared.id, "copy", { locker: personal, hash: shared.current.hash })).status).toBeGreaterThanOrEqual(400);
    expect(await t.rows(`SELECT 1 FROM skills WHERE workspace_id = ?`, t.eli.personal)).toEqual([]);
  });

  it("does not copy an archived skill, also one archived at that moment", async () => {
    const s = await live();
    const copy = () => act(t.sam, s.id, "copy", { locker: personal, hash: s.current.hash });
    const no = { status: 409, body: { code: "not_published" } };
    inTheGap(() => act(t.gina, s.id, "archive"));
    expect(await copy()).toMatchObject(no);
    expect(await copy()).toMatchObject(no);
    expect(await t.rows(`SELECT 1 FROM skills WHERE workspace_id = ?`, t.sam.personal)).toEqual([]);
    await act(t.gina, s.id, "restore");
    expect((await copy()).body).toMatchObject({ state: "published" });
  });

  it("finds a word in a description in small and capital letters of any alphabet", async () => {
    await make(t.sam, personal, "publish", "offer", parts("1.", "Über Preise. ÈTÀ"));
    await make(t.sam, personal, "publish", "other", parts("1.", "Something else"));
    const sam = await t.as(t.sam, { via: "grant" });
    for (const word of ["Über", "über", " ÜBER ", "ètà", "OFF"]) expect((await service.listPublished(t.env, sam, word)).map(s => s.name), word).toEqual(["offer"]);
    expect((await service.listPublished(t.env, sam, " ")).map(s => s.name)).toEqual(["offer", "other"]);
  });

  it("archives and restores for whoever may approve there, and nobody else", async () => {
    const s = await live();
    expect(s.may.archive).toBe(true);
    expect((await get(t.sam, s.id)).body.may.archive).toBe(false);
    expect((await act(t.sam, s.id, "archive")).status).toBe(403);
    expect((await act(t.eli, s.id, "archive")).body).toMatchObject({ state: "archived" });
    expect((await list(t.sam)).skills).toEqual([]);
    expect((await list(t.sam, "?archived=1")).skills).toMatchObject([{ state: "archived" }]);
    expect(await service.findPublished(t.env, await t.as(t.sam), "write-offer")).toEqual([]);
    expect((await act(t.sam, s.id, "versions", { ...parts(), base_version: 1, action: "publish" })).status).toBe(409);
    expect((await act(t.sam, s.id, "restore")).status).toBe(403);
    expect((await act(t.gina, s.id, "restore")).body).toMatchObject({ state: "published", version: 1 });
  });

  it("switches a skill off for one person only", async () => {
    const s = await live();
    expect((await act(t.sam, s.id, "off", { off: true })).body.off_for_me).toBe(true);
    expect(await service.listPublished(t.env, await t.as(t.sam))).toEqual([]);
    expect(await service.listPublished(t.env, await t.as(t.eli), "OFFER")).toMatchObject([{ name: "write-offer", version: 1 }]);
    expect((await act(t.sam, s.id, "off", { off: "no" })).status).toBe(400);
    await act(t.sam, s.id, "off", { off: false });
    expect(await service.listPublished(t.env, await t.as(t.sam))).toHaveLength(1);
  });

  it("downloads the published version as a file", async () => {
    const s = await live();
    const res = await worker.fetch(new Request(`http://localhost/skills/${s.id}/export`, { headers: { Authorization: `Bearer ${t.eli.token}` } }), t.env, t.ctx);
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="SKILL.md"');
    expect(await res.text()).toContain('name: "write-offer"');
  });

  it("writes every change down without the text, and My Locker's not for the team", async () => {
    const s = await waiting();
    await act(t.sam, s.id, "versions/1/withdraw"); await act(t.sam, s.id, "versions/1/publish");
    await act(t.gina, s.id, "versions/1/refuse", { hash: s.waiting.hash, reason: "REASON" });
    const two = (await act(t.sam, s.id, "versions", { ...parts(), base_version: 0, action: "publish" })).body;
    await act(t.gina, s.id, "versions/2/approve", { hash: two.waiting.hash });
    await act(t.gina, s.id, "archive"); await act(t.gina, s.id, "restore");
    await make(t.sam, personal, "publish", "private-thing");
    expect(await events()).toEqual(["skill_sent", "skill_withdrawn", "skill_sent", "skill_refused", "skill_sent", "skill_approved", "skill_archived", "skill_restored", "own_skill_published"]);
    const seen = JSON.stringify((await t.signedIn(t.admin, "GET", "/team/activity")).body);
    expect(seen).toContain("skill_approved");
    expect(seen).toContain('"skill":"write-offer"'); // the page names it
    expect(seen).not.toMatch(/own_skill|private-thing/);
    expect(JSON.stringify(await t.rows(`SELECT * FROM admin_events`))).not.toMatch(/Ask for the size|customer asks|REASON/);
  });

  it("gives the owner no name from a locker they do not read, or while it is closed", async () => {
    await join(t.gina, "approver");
    await make(t.gina, side, "publish", "side-only"); await make(t.sam, company, "publish", "for-all");
    const feed = async () => JSON.stringify((await t.signedIn(t.admin, "GET", "/team/activity")).body);
    expect(await feed()).toContain(`{"teamId":"${SIDE}","version":1}`); // that it happened stays visible
    expect(await feed()).not.toContain("side-only");
    expect(await feed()).toContain("for-all");
    await closeCompany(true);
    expect(await feed()).not.toContain("for-all");
    await closeCompany(false);
    expect(await feed()).toContain("for-all");
  });

  it("is deleted with its locker, and gone for everybody from the moment that begins", async () => {
    await join(t.sam, "owner"); await join(t.gina, "approver"); await join(t.eli);
    const s = (await make(t.eli, side)).body;
    await act(t.gina, s.id, "versions/1/approve", { hash: s.waiting.hash });
    await act(t.eli, s.id, "off", { off: true });
    await act(t.eli, s.id, "versions", { ...parts("New."), base_version: 1, action: "publish" });
    const kept = await live();
    for (let i = 0; i <= TEAM_DELETE_CHUNK; i++) await t.seed(t.eli, SIDE); // more than one call can move
    const del = await t.signedIn(t.sam, "POST", "/team/delete", { team: SIDE, to: "authors", confirmName: "Side" });
    expect(del.status).toBe(202); // under way
    expect((await list(t.gina)).skills.map((x: any) => x.id)).toEqual([kept.id]);
    expect((await service.listPublished(t.env, await t.as(t.gina, { via: "grant" }))).map(x => x.id)).toEqual([kept.id]);
    for (const res of [await get(t.gina, s.id), await act(t.gina, s.id, "archive"), await make(t.gina, side)]) expect(res.status).toBeGreaterThanOrEqual(400);
    for (let i = 0; i < 20 && (await t.row(`SELECT 1 AS there FROM workspaces WHERE id = ?`, SIDE)); i++) await t.signedIn(t.sam, "POST", "/team/delete/continue", { team: SIDE });
    expect(await t.rows(`SELECT id FROM workspaces WHERE id = ?`, SIDE)).toEqual([]);
    expect(await t.rows(`SELECT id FROM skills`)).toEqual([{ id: kept.id }]);
    expect(await t.rows(`SELECT DISTINCT skill_id FROM skill_versions`)).toEqual([{ skill_id: kept.id }]);
    expect(await t.rows(`SELECT * FROM skills_off`)).toEqual([]);
  });

  it("reaches an AI app as it was published, with who wrote and approved it", async () => {
    const s = await waiting();
    expect((await t.mcp(t.eli, "get_skill", { name: "write-offer" })).text).not.toContain(parts().text);
    await act(t.gina, s.id, "versions/1/approve", { hash: s.waiting.hash });
    await act(t.sam, s.id, "versions", { ...parts("Not read by anybody yet."), base_version: 1, action: "publish" });
    const { ok, text } = await t.mcp(t.eli, "get_skill", { name: "write-offer" });
    expect(ok).toBe(true);
    for (const part of [parts().text, "Sam Cole", "Gina Park"]) expect(text).toContain(part);
    expect(text).not.toContain("Not read by anybody yet.");
    expect((await t.mcp(t.eli, "list_skills", {})).text).toContain("write-offer");
    await act(t.eli, s.id, "off", { off: true });
    expect((await t.mcp(t.eli, "get_skill", { name: "write-offer" })).text).not.toContain(parts().text);
  });

  it("comes back from an export into an empty Brain Locker as it was, and a shared one to be approved", async () => {
    const mine = (await make(t.sam, personal, "publish", "mine")).body;
    await act(t.sam, mine.id, "versions", { ...parts("Second."), base_version: 1, action: "publish" });
    await act(t.sam, mine.id, "versions", { ...parts("Third."), base_version: 2, action: "draft" });
    await act(t.sam, mine.id, "off", { off: true });
    const old = (await make(t.sam, personal, "publish", "old")).body;
    await act(t.sam, old.id, "archive");
    const shared = await live();
    const other = await makeApprovalTeam();
    await other.setMode("open"); // one that reviews notes takes no restore from a member at all
    try {
      const file = (await t.signedIn(t.sam, "GET", "/export")).body;
      expect(file.skills).toHaveLength(3);
      const sam = other.sam;
      const back = await other.signedIn(sam, "POST", "/import?restore_teams=1", { ...file, team_map: { [t.team]: other.team } });
      expect(back).toMatchObject({ status: 200, body: { skills_imported: 3, skills_failed: 0 } });
      const both = async (path: string) => [(await t.signedIn(t.sam, "GET", path)).body, (await other.signedIn(sam, "GET", path)).body];
      for (const id of [mine.id, old.id]) {
        const [was, is] = await both(`/skills/${id}`);
        expect(is).toEqual(was);
        const [before, after] = await both(`/skills/${id}/versions`);
        expect(after).toEqual(before);
      }
      const [was, is] = await both(`/skills/${shared.id}`);
      expect(is).toMatchObject({ name: was.name, state: "waiting", version: null, current: null, waiting: { text: was.current.text, hash: was.current.hash, author: "Sam Cole", decided_by: null } });
      expect((await other.signedIn(other.gina, "POST", `/skills/${shared.id}/versions/1/approve`, { hash: was.current.hash, base_version: 0, created_at: is.waiting.created_at })).body).toMatchObject({ state: "published" });
      expect((await other.mcp(other.eli, "get_skill", { name: "write-offer" })).text).toContain(parts().text);
    } finally { await other.close(); }
  });

  it("goes with its locker, also in a database made by the Worker alone", async () => {
    const bare = makeSqliteD1({ schema: false });
    resetDatabaseInit();
    const env = makeTestEnv(undefined, { DB: bare.db as unknown as Env["DB"], OAUTH_KV: makeMemoryKV() });
    await initializeDatabase(env);
    // The next start finds all of it there, and makes nothing again.
    const asked: string[] = [];
    const seen = { prepare: (sql: string) => { asked.push(sql); return env.DB.prepare(sql); }, exec: (sql: string) => { asked.push(sql); return env.DB.exec(sql); }, batch: (all: D1PreparedStatement[]) => env.DB.batch(all) };
    resetDatabaseInit();
    await initializeDatabase({ ...env, DB: seen as unknown as Env["DB"] });
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.filter(sql => /^\s*(CREATE|DROP|ALTER)\b/i.test(sql))).toEqual([]);
    for (const db of [t.env.DB, env.DB]) {
      await db.prepare(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-gone', 'company', 'Gone', 1)`).run();
      await db.prepare(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('g', 'ws-gone', 'g', 1, 1)`).run();
      await db.prepare(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('g', 1, 'd', 't', 'h', 'published', 'u', 1)`).run();
      await db.prepare(`INSERT INTO skills_off (user_id, skill_id) VALUES ('u', 'g')`).run();
      await db.prepare(`DELETE FROM workspaces WHERE id = 'ws-gone'`).run();
      for (const table of ["skills", "skill_versions", "skills_off"]) expect((await db.prepare(`SELECT * FROM ${table}`).all()).results).toEqual([]);
    }
    bare.close();
  });
});
