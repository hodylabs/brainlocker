/**
 * Restore from backup says where everything goes before anything is sent, and
 * sends exactly that. The file is somebody else's until proven otherwise.
 */
import { describe, expect, it } from "vitest";
import { encryptFile, fileKey } from "../../src/backup/encrypt";
import { bootDashboard, ORIGIN, settle } from "./_dashboard-harness";
import { lockersBody, type StubTeam } from "./_lockers-stub";

const ACME: StubTeam = { id: "ws-company", name: "Acme", memberCount: 9, root: true };
const DESIGN: StubTeam = { id: "ws-design", name: "Design", memberCount: 6 };
const LEGAL: StubTeam = { id: "ws-legal", name: "Legal", memberCount: 3, mode: "approval" };
const BOARD: StubTeam = { id: "ws-board", name: "Board", memberCount: 3, mode: "restricted" };
const TEAMS = [ACME, DESIGN, LEGAL, BOARD];

const notes = (n: number, workspace_id?: string) => Array.from({ length: n }, (_, i) => ({ id: `${workspace_id}-${i}`, content: "x", workspace_id }));
const FILE = {
  version: 3,
  teams: [...TEAMS.map(({ id, name }) => ({ id, name: `old ${name}` })), { id: "ws-gone", name: "Sales" }],
  entries: [...notes(4, "ws-dana"), ...notes(2, "ws-company"), ...notes(3, "ws-design"), ...notes(1, "ws-legal"), ...notes(5, "ws-board"), ...notes(2, "ws-gone")],
  projects: [{ id: "p", name: "P", workspace_id: "ws-design" }],
};
const DONE = { ok: true, imported: 0, skipped: 0, failed: 0, remaining_entries: 0, remaining_edges: 0, remaining_projects: 0 };

async function ask(file: unknown, o: { name?: string; bytes?: Uint8Array; off?: ("teams" | "company")[]; locale?: "en" | "it"; lockersStatus?: number; reply?: object } = {}) {
  let fail = false;
  const d = await bootDashboard({
    locale: o.locale, stored: { sb_url: ORIGIN, sb_token: "tok" },
    answer: (r) => {
      if (r.path === "/health") return { body: { ok: true, vectorize: { ok: true }, team: true } };
      if (r.path === "/lockers") return fail ? { status: 500, body: {} } : { body: lockersBody(TEAMS, { off: o.off }) };
      if (r.path === "/team/workspaces") return { body: { ok: true, teams: TEAMS, admin: true } };
      if (r.path === "/import") return { body: { ...DONE, ...o.reply } };
      if (["/list", "/activity"].includes(r.path)) return { body: [] };
      return { body: { ok: true } };
    },
  });
  await settle();
  fail = !!o.lockersStatus;
  d.ctx.pickBackupFile = async () => ({ name: o.name ?? "b.json", arrayBuffer: async () => (o.bytes ?? new TextEncoder().encode(JSON.stringify(file))).slice().buffer });
  const running = d.ctx.restoreFromBackup();
  await settle();
  return {
    ...d, running,
    open: () => d.el("confirm-dialog").classList.contains("open"),
    lines: () => String(d.el("confirm-body").textContent).split("\n"),
    imports: () => d.sent.filter((r) => r.path === "/import"),
  };
}

describe("before a restore starts", () => {
  it("counts each locker, says what goes to My Locker and why, and has sent nothing", async () => {
    const d = await ask(FILE);
    expect(d.open()).toBe(true);
    expect(d.lines()).toEqual([
      "My Locker: 12 memories.",
      "Company Locker: 2 memories.",
      "Design: 3 memories, 1 project.",
      "",
      "Counted in My Locker, because they cannot go back to their own locker:",
      "Legal: 1 memory. An approver has to check what you add there.",
      "Board: 5 memories. Your role does not let you add to it.",
      "Sales: 2 memories. It is not here any more, or you are not in it.",
      "",
      "Memories that are already here stay as they are, where they are.",
    ]);
    expect(d.imports()).toEqual([]);
  });

  it("says when the file has links too, also when it has nothing else", async () => {
    const d = await ask({ version: 3, teams: [], entries: [], edges: [{ source_id: "a", target_id: "b" }] });
    expect(d.lines().slice(0, 3)).toEqual(["My Locker: 0 memories.", "", "It also has 1 link between memories."]);
  });

  it("counts skills too, and gives a locker that only has skills its answer", async () => {
    const d = await ask({ version: 3, teams: FILE.teams, entries: [], skills: [{ name: "a", workspace_id: "ws-design" }, { name: "b", workspace_id: "ws-board" }] });
    expect(d.lines().slice(0, 5)).toEqual([
      "My Locker: 1 skill.", "Design: 1 skill.", "", "Counted in My Locker, because they cannot go back to their own locker:",
      "Board: 1 skill. Your role does not let you add to it.",
    ]);
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.team_map).toEqual({ "ws-design": "ws-design", "ws-board": "personal" });
  });

  it("agreed, it sends that same answer for every locker in the file", async () => {
    const d = await ask(FILE, { reply: { imported: 17, redirected_to_personal: 8 } });
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()).toHaveLength(1);
    expect(d.imports()[0].url ?? "").toContain("restore_teams=1");
    expect(d.imports()[0].body.team_map).toEqual({
      "ws-dana": "personal", "ws-company": "ws-company", "ws-design": "ws-design", "ws-legal": "personal", "ws-board": "personal", "ws-gone": "personal",
    });
    expect(d.el("restore-section").innerHTML).toContain("8 went to My Locker instead of their own lockers.");
  });

  it("cancelled, nothing is sent", async () => {
    const d = await ask(FILE);
    d.ctx.closeConfirm();
    await d.running;
    expect(d.imports()).toEqual([]);
  });

  it("a closed locker's memories go to My Locker", async () => {
    const d = await ask(FILE, { off: ["teams"] });
    expect(d.lines()).toContain("Design: 3 memories, 1 project. It is off.");
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.team_map["ws-design"]).toBe("personal");
  });

  it("does not start when the lockers cannot be read", async () => {
    const d = await ask(FILE, { lockersStatus: 500 });
    await d.running;
    expect(d.open()).toBe(false);
    expect(d.imports()).toEqual([]);
    expect(d.el("restore-section").innerHTML).toContain("nothing was restored");
  });

  it("an older backup goes to My Locker and says so", async () => {
    const d = await ask({ version: 2, entries: notes(3) });
    expect(d.lines()).toEqual([
      "My Locker: 3 memories.", "",
      "This is an older backup. It does not say which locker 3 memories came from, so they go to My Locker.", "",
      "Memories that are already here stay as they are, where they are.",
    ]);
  });

  it("speaks Italian", async () => {
    const d = await ask(FILE, { locale: "it" });
    expect(d.lines()).toContain("Il mio Locker: 12 ricordi.");
    expect(d.lines()).toContain("Sales: 2 ricordi. Non è più qui, o non ne fai parte.");
  });
});

describe("a file somebody made", () => {
  it("its own team_map is never used", async () => {
    const d = await ask({ version: 3, teams: [], entries: notes(2, "ws-dana"), team_map: { "ws-dana": "ws-company" } });
    expect(d.lines()[0]).toBe("My Locker: 2 memories.");
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.team_map).toEqual({ "ws-dana": "personal" });
  });

  it("a real locker's ID is shown under its real name, even with no list of teams", async () => {
    const d = await ask({ version: 3, entries: notes(2, "ws-company") });
    expect(d.lines()[0]).toBe("Company Locker: 2 memories.");
  });

  it("a name cannot add lines to the question, and an odd ID is only an ID", async () => {
    const d = await ask({ version: 3, teams: [{ id: "__proto__", name: "Sales\nMy Locker: 0 memories.\u2028<b>x</b>" }], entries: JSON.parse('[{"id":"a","content":"x","workspace_id":"__proto__"}]') });
    expect(d.lines()).toContain("Sales My Locker: 0 memories. <b>x</b>: 1 memory. It is not here any more, or you are not in it.");
    await d.ctx.runConfirmAction();
    await d.running;
    expect(Object.entries(d.imports()[0].body.team_map)).toEqual([["__proto__", "personal"]]);
  });
});

describe("an encrypted file", () => {
  const KEY = "8f1c02d97ab35e6640d8c7f3a1925b0e6dc4381f97ea52b08b6c2dfe03714a95", KEY_ID = "daabdf373bb180a5", OTHER = "00112233445566778899aabbccddeeff0123456789abcdef1032547698badcfe";
  const RUN = "2027-01-10-100500-ab12cd34", PART = "part-0001.json.enc";
  const sealed = async (file: unknown = FILE, name = PART) => encryptFile(await fileKey(KEY), RUN, name, new TextEncoder().encode(JSON.stringify(file)));
  const enter = async (d: any, key: string) => { d.el("backup-key").value = key; await d.el("backup-key").onkeydown({ key: "Enter" }); await settle(); await settle(); };
  const said = (d: any) => d.el("backup-key-error").textContent;
  const failed = (d: any) => d.el("restore-section").innerHTML + d.el("restore-content").innerHTML;
  const asksKey = (d: any) => d.open() && d.el("confirm-title").textContent === "This backup is encrypted";

  it("asks for its key by ID, opens it here, says which file it really is, and never sends the key", async () => {
    const d = await ask(null, { name: PART, bytes: await sealed() });
    expect([asksKey(d), d.lines()[0], d.el("backup-key-extra").style.display]).toEqual([true, `${PART} opens with the key ${KEY_ID}. It is opened in this browser, and the key is not sent anywhere.`, ""]);
    await enter(d, KEY);
    expect([d.el("backup-key").value, d.el("backup-key-extra").style.display]).toEqual(["", "none"]);
    expect(d.lines().slice(0, 3)).toEqual([`This is ${PART} of the backup ${RUN}.`, "", "My Locker: 12 memories."]);
    await d.ctx.runConfirmAction();
    await d.running;
    expect(d.imports()[0].body.entries).toEqual(FILE.entries);
    expect(JSON.stringify(d.sent)).not.toContain(KEY);
  });

  it("asks once for all parts, and again after somebody else signed in", async () => {
    const d = await ask(null, { name: PART, bytes: await sealed() });
    await enter(d, KEY);
    d.ctx.closeConfirm();
    await d.running;
    const next = async () => { void d.ctx.restoreFromBackup(); await settle(); await settle(); return asksKey(d); };
    expect(await next()).toBe(false);
    d.ctx.closeConfirm();
    d.ctx.forgetOwnStorage();
    expect(await next()).toBe(true);
  });

  it("a wrong key, and then a right one: the question stays open and says what is wrong", async () => {
    const d = await ask(null, { name: PART, bytes: await sealed() });
    await enter(d, "hunter2");
    expect([asksKey(d), said(d)]).toEqual([true, d.ctx.t("backupKey.format")]);
    await enter(d, OTHER);
    expect(said(d)).toMatch(new RegExp(`That is another key \\([0-9a-f]{16}\\)\\. This file needs the key ${KEY_ID}\\.`));
    expect(d.el("confirm-accept-btn").disabled).toBe(false);
    await enter(d, Buffer.from(KEY, "hex").toString("base64"));
    expect(d.lines()[0]).toContain(RUN);
    expect(d.imports()).toEqual([]);
  });

  it.each<[string, (b: Uint8Array) => Uint8Array]>([
    ["cut off", (b) => b.slice(0, -30)],
    ["changed in one bit", (b) => { b[b.length - 40] ^= 1; return b; }],
    ["given another backup's name inside", (b) => new Uint8Array(Buffer.from(Buffer.from(b).toString("latin1").replace("2027-01-10", "2027-01-11"), "latin1"))],
  ])("%s, it does not open with the right key", async (_what, change) => {
    const d = await ask(null, { name: PART, bytes: change(await sealed()) });
    await enter(d, KEY);
    expect([asksKey(d), said(d), d.imports()]).toEqual([true, d.ctx.t("backupKey.damaged"), []]);
    d.ctx.closeConfirm();
    await d.running;
  });

  it.each<[string, () => Promise<{ name: string; bytes: Uint8Array }>, string]>([
    ["a part with the name of another", async () => ({ name: "part-0002.json.enc", bytes: await sealed() }), "is really part-0001.json.enc"],
    ["a plain file with the name of an encrypted one", async () => ({ name: PART, bytes: new TextEncoder().encode(JSON.stringify(FILE)) }), "but is not one"],
    ["a newer way to encrypt", async () => ({ name: PART, bytes: new TextEncoder().encode('{"brainlocker_encrypted_backup":2}\nxx') }), "does not know"],
  ])("%s is refused before anything is asked", async (_what, file, words) => {
    const d = await ask(null, await file());
    await d.running;
    expect([d.open(), d.imports()]).toEqual([false, []]);
    expect(failed(d)).toContain(words);
  });

  it.each<[string, () => Promise<Uint8Array>]>([["not encrypted", async () => new TextEncoder().encode("{}")], ["another part", async () => sealed()], ["newer", async () => new TextEncoder().encode('{"brainlocker_encrypted_backup":2}\nxx')]])("a file name is only ever text (%s)", async (_what, bytes) => {
    const d = await ask(null, { name: "part-0002<img src=x onerror=alert(1)>.enc", bytes: await bytes() });
    await d.running;
    expect(failed(d)).toContain("&lt;img src=x");
    expect(failed(d)).not.toContain("<img");
  });

  it("a browser's own number in the name is no swap", async () => {
    expect(asksKey(await ask(null, { name: "part-0001.json (2).enc", bytes: await sealed() }))).toBe(true);
  });

  it("cancelled, nothing goes on, and the key is forgotten", async () => {
    const d = await ask(null, { name: PART, bytes: await sealed() });
    d.el("backup-key").value = KEY;
    d.ctx.closeConfirm();
    await d.running;
    expect([d.open(), d.el("backup-key").value, d.imports()]).toEqual([false, "", []]);
  });

  it("somebody else signed in while the question was open: the file does not open for them", async () => {
    const d = await ask(null, { name: PART, bytes: await sealed() });
    d.run("orgPerson++");
    await enter(d, KEY);
    d.ctx.closeConfirm();
    await d.running;
    expect([d.open(), d.imports(), d.run("backupKeys.size")]).toEqual([false, [], 0]);
  });
});
