/** An old version that holds a key: who can read it after its note was shared, moved, or came out of a deleted locker. */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const A = "ws-design";
const B = "ws-field";
const KEY = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

let w: ApprovalTeam;
let ada: Person; // owns A and B
let bo: Person; // writes the notes; in A
let cy: Person; // only in B

const put = (who: Person, team: string, role = "member") =>
  w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 7, ?)`, who.id, team, role);
const leave = (who: Person, team: string) => w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, who.id, team);
const ok = async (answer: Promise<{ status: number; body: any }>) => { const res = await answer; expect(res.status, JSON.stringify(res.body)).toBe(200); return res; };
const edit = (id: string, content: string, who = bo) => ok(w.rest(who, "POST", "/update", { id, content }));
const move = async (id: string, body: Record<string, unknown>, status: string) =>
  expect((await ok(w.rest(bo, "POST", "/share", { id, ...body }))).body.status).toBe(status);
const share = (id: string, team: string) => move(id, { workspace: "company", team }, "shared");
const unshare = (id: string) => move(id, { workspace: "personal" }, "unshared");
/** The search of a day before any of the edits, which answers with the text of that day. */
const thatDay = async (who: Person, id: string) =>
  JSON.stringify((await w.rest(who, "GET", "/recall?query=login&as_of=2024-06-01&synthesize=false&full=1")).body.results.filter((r: { id: string }) => r.id === id));
/** A note as it was saved before keys were refused, or with the check off: one old version is only a length, the other a full copy, both with the key. */
const noteWithOldKey = async (ws: string) => {
  const id = await w.seed(bo, ws, { content: `login ${KEY}` });
  await ok(w.rest(bo, "POST", "/append", { id, addition: "one more line" }));
  await edit(id, "the login is in the password manager");
  expect(await w.rows(`SELECT seq, content IS NULL AS short, workspace_id AS ws FROM entry_versions WHERE entry_id = ? ORDER BY seq`, id))
    .toEqual([{ seq: 1, short: 1, ws }, { seq: 2, short: 0, ws }]);
  return id;
};
/** Everything this person gets about the note: "none" when no way of reading it gives any of its text, else whether the key is anywhere in it. */
const reads = async (who: Person, id: string): Promise<"none" | "clean" | "key"> => {
  const now = await w.rest(who, "GET", `/entry?id=${id}`);
  const got = [JSON.stringify(now.body), (await w.mcp(who, "history", { id })).text, await thatDay(who, id)];
  for (let seq = 1; seq <= 8; seq++) {
    got.push(JSON.stringify((await w.rest(who, "GET", `/entry/version?id=${id}&seq=${seq}`)).body));
    got.push((await w.mcp(who, "get", { id, version: seq })).text);
  }
  if (got.some((text) => text.includes(KEY))) return "key";
  return now.status === 200 || got.some((text) => text.includes("login")) ? "clean" : "none"; // "login" is in every text here
};
const del = (who: { id: string }, to: string) => ok(w.signedIn(who, "POST", "/team/delete", { team: A, to, target: B, confirmName: "Design" }));

beforeEach(async () => {
  w = await makeApprovalTeam();
  for (const [id, name, at] of [[A, "Design", 1], [B, "Field", 2]] as const)
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES (?, 'company', ?, ?)`, id, name, Date.now() + at);
  [ada, bo, cy] = [await w.person("Ada"), await w.person("Bo"), await w.person("Cy")];
  await put(ada, A, "owner"); await put(ada, B, "owner"); await put(bo, A); await put(bo, B); await put(cy, B);
});
afterEach(async () => { await w.close(); });

describe("nobody new reads it", () => {
  it("a note shared from My Locker", async () => {
    const id = await noteWithOldKey(bo.personal);
    await share(id, B); await edit(id, "login, now with a link");
    expect([await reads(bo, id), await reads(cy, id), await reads(ada, id)]).toEqual(["key", "clean", "clean"]);
    // The search is one of the ways to read it, so it must be able to find it.
    expect(await thatDay(bo, id)).toContain(KEY);
  });

  it("a share that was approved", async () => {
    const id = await noteWithOldKey(bo.personal);
    await w.setMode("approval", B); await w.setRole(ada, "approver", B);
    expect((await w.rest(bo, "POST", "/share", { id, workspace: "company", team: B })).status).toBe(202);
    const [waiting] = (await w.signedIn(ada, "GET", "/approvals?view=to_review")).body.requests;
    expect(JSON.stringify(waiting)).not.toContain(KEY);
    await ok(w.signedIn(ada, "POST", `/approvals/${waiting.id}/approve`, { version: waiting.version }));
    expect([await reads(cy, id), await reads(ada, id)]).toEqual(["clean", "clean"]);
  });

  it("moved from one locker into another, by way of My Locker or not", async () => {
    const [straight, round] = [await noteWithOldKey(A), await noteWithOldKey(A)];
    await share(straight, B);
    await unshare(round); await edit(round, "login, changed at home"); await share(round, B); await edit(round, "login, changed again");
    // Ada was in both all along, but the time at home stands between her and the older one.
    for (const [id, owner] of [[straight, "key"], [round, "clean"]] as const) expect([await reads(cy, id), await reads(ada, id)]).toEqual(["clean", owner]);
  });

  it("back in a locker after a time in another one: neither the key from there nor the texts below it", async () => {
    const id = await w.seed(bo, B, { content: "first" });
    await edit(id, "second"); await share(id, A);
    // As with the check off for a while.
    await w.run(`UPDATE entries SET content = ? WHERE id = ?`, `second ${KEY}`, id);
    await edit(id, "login, third"); await share(id, B);
    for (const change of ["", "login, fourth"]) {
      if (change) await edit(id, change);
      expect(await reads(cy, id)).toBe("clean");
      expect((await w.rest(cy, "GET", `/entry/version?id=${id}&seq=1`)).status).toBe(404);
    }
  });

  it("a locker deleted into another one", async () => {
    const id = await noteWithOldKey(A);
    await del(ada, "team"); await edit(id, "login, changed after");
    expect([await reads(cy, id), await reads(ada, id), await reads(bo, id)]).toEqual(["clean", "clean", "clean"]);
  });

  it("a locker deleted back to its authors, and the note shared again after that", async () => {
    const id = await noteWithOldKey(A);
    await del(ada, "authors");
    expect([await reads(ada, id), await reads(bo, id)]).toEqual(["none", "key"]);
    await share(id, B);
    expect([await reads(cy, id), await reads(ada, id)]).toEqual(["clean", "clean"]);
  });

  it.each(["on", "off"])("an undo by somebody who may change the note but was not there then, with the check for keys %s", async (check) => {
    const fay = await w.person("Fay"); await put(fay, B); // never in A
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, fay.id);
    const [shared, moved] = [await noteWithOldKey(bo.personal), await noteWithOldKey(A)];
    expect((await w.rest(w.admin, "PATCH", "/config", { SECRET_CHECK: check })).body.config.SECRET_CHECK).toBe(check);
    for (const id of [shared, moved]) {
      await share(id, B); await edit(id, "login, changed in the new locker");
      const undo = (body: object) => w.rest(fay, "POST", "/undo", { id, ...body });
      for (const seq of [1, 2]) expect((await undo({ to_version: seq })).status).toBe(404);
      // She may undo what was done since, and that is as far back as it goes.
      expect((await undo({})).body).toMatchObject({ status: "reverted", targetSeq: 3 });
      expect((await w.row(`SELECT content FROM entries WHERE id = ?`, id)).content).toBe("the login is in the password manager");
      for (const seq of [1, 2]) expect((await undo({ to_version: seq })).status).toBe(404);
      expect([await reads(fay, id), await reads(cy, id)]).toEqual(["clean", "clean"]);
    }
  });
});

describe("who does read it, by the rule for the note itself", () => {
  it("somebody who joins the locker later reads the history of that locker, as those who are in it do", async () => {
    const id = await noteWithOldKey(A);
    expect(await reads(cy, id)).toBe("none");
    await put(cy, A);
    expect(await reads(cy, id)).toBe("key");
  });

  it("an author who had left the locker gets the note back with its history when it is deleted to the authors", async () => {
    const id = await noteWithOldKey(A);
    await leave(bo, A);
    expect(await reads(bo, id)).toBe("none");
    await del(ada, "authors");
    expect(await reads(bo, id)).toBe("key");
  });

  it("the install's owner, not in the locker, deletes it to the authors and gets what somebody who is gone wrote", async () => {
    const id = await noteWithOldKey(A);
    expect(await reads(w.admin, id)).toBe("none");
    await w.run(`UPDATE users SET removed_at = 1 WHERE id = ?`, bo.id);
    await del(w.admin, "authors");
    expect(await reads(w.admin, id)).toBe("key");
  });
});

describe("a merge, its undo, and the My Locker of somebody who left", () => {
  const post = (who: { id: string }, path: string, body: unknown) => w.signedIn(who, "POST", path, body);
  const through = async (path: string, who: { id: string }, res: { status: number; body: any }) => {
    for (let i = 0; res.status === 202 && i < 40; i++) res = await post(who, path, { id: res.body.id });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  const merge = async () => {
    const { seen } = (await w.signedIn(ada, "GET", `/moves/preview?from=${A}&to=${B}`)).body;
    return through("/moves/continue", ada, await post(ada, "/moves", { from: A, to: B, seen }));
  };
  const undo = async (id: string) => through("/moves/continue", ada, await post(ada, "/moves/undo", { id }));

  it("leaves it behind in a merge, also when the note was elsewhere for a while", async () => {
    const straight = await noteWithOldKey(A);
    // Written in A, then with the key at home, then in A again.
    const round = await w.seed(bo, A, { content: "login first" });
    await edit(round, "login second"); await unshare(round);
    await w.run(`UPDATE entries SET content = ? WHERE id = ?`, `login second ${KEY}`, round);
    await edit(round, "login third"); await share(round, A); await edit(round, "login fourth");
    await merge();
    for (const id of [straight, round]) expect((await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = ?`, id)).ws).toBe(B);
    expect([await reads(cy, straight), await reads(cy, round)]).toEqual(["clean", "clean"]);
    expect((await w.rest(cy, "GET", `/entry/version?id=${round}&seq=1`)).status).toBe(404);
  });

  it("an undo does not bring what was written in the other locker before the merge", async () => {
    const eve = await w.person("Eve"); await put(eve, A); // never in B before
    const id = await noteWithOldKey(B);
    await share(id, A); await edit(id, "login, in the first locker");
    expect(await reads(eve, id)).toBe("clean");
    const done = await merge();
    // While the two are one she is in the other locker, and reads its history as everybody who joins it does.
    expect(await reads(eve, id)).toBe("key");
    await undo(done);
    expect((await w.row(`SELECT workspace_id AS ws FROM entries WHERE id = ?`, id)).ws).toBe(A);
    expect(await reads(eve, id)).toBe("clean");
  });

  it("nor does a My Locker that is shared after its owner left", async () => {
    await ok(post(w.admin, "/leavers/settings", { on: true }));
    const id = await noteWithOldKey(bo.personal);
    await ok(post(w.admin, "/team/members/remove", { id: bo.id }));
    await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ada.id);
    const { seen } = (await w.signedIn(ada, "GET", `/leavers/preview?id=${bo.id}&to=${B}`)).body;
    await through("/leavers/continue", ada, await post(ada, "/leavers/share", { id: bo.id, to: B, seen }));
    expect([await reads(cy, id), await reads(ada, id)]).toEqual(["clean", "clean"]);
  });
});
