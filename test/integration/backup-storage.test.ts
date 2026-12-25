/** The scheduled backup to the install's own storage (src/backup/), through the real routes and the real hourly cron, against a bucket that checks every signature itself. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../src/index";
import { FIRST_ROOM, runBackup } from "../../src/backup/run";
import type { Env } from "../../src/env";
import { INTEGRATION_SYNC_CRON } from "../../src/integrations/mirror";
import { createSession } from "../../src/lib/session";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { OIDC_ENV } from "../helpers/fake-oidc";
import { FakeBucket } from "../helpers/fake-bucket";
import { open } from "../../src/notify/secret-box";
import { encryptFile, fileKey } from "../../src/backup/encrypt";
import { openBackup, openFile, readKey } from "../../scripts/open-backup.mjs";
import { makeNotifyWorld, TEAM_B, type NotifyWorld } from "../helpers/notify-env";

const HOUR = 3600_000, DAY = 24 * HOUR;
const T0 = Date.UTC(2027, 0, 10, 10, 5);
const KEYS = { keyId: "0012a9KEYIDMARK", secret: "K001SECRETMARK/abc+def=" };
const HOST = "s3.eu-central-003.backblazeb2.com";

let w: NotifyWorld;
let bucket: FakeBucket;
let pending: Promise<unknown>[];
let logged: string;
let company: string;
let clock: number;

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} }) as unknown as ExecutionContext;
const drain = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
const call = async (method: string, path: string, body?: unknown, token: string | null = w.env.AUTH_TOKEN!, env = w.env) => {
  const res = await worker.fetch(new Request(`http://localhost${path}`, {
    method, headers: { ...(token && (token.startsWith("__Host") ? { Cookie: token, "X-SB-Session": "1", Origin: "http://localhost" } : { Authorization: `Bearer ${token}` })), "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  }), env, ctx());
  await drain();
  const text = await res.text();
  return { status: res.status, text, body: (() => { try { return JSON.parse(text); } catch { return null; } })() as any };
};
/** A dashboard session, for `call` in place of a token. */
const signIn = async (world: NotifyWorld, userId: string) => {
  Object.assign(world.env, OIDC_ENV);
  await world.run(`INSERT INTO user_identities (issuer, subject, user_id, created_at) VALUES ('https://id.example.test', ?1, ?1, 1)`, userId);
  return (await createSession(world.env, userId, "oidc"))!.cookie.split(";")[0];
};
/** An hour goes by, and the cron runs. */
const hour = async (n = 1) => {
  for (let i = 0; i < n; i++) {
    clock += HOUR;
    await worker.scheduled({ cron: INTEGRATION_SYNC_CRON, scheduledTime: clock } as ScheduledEvent, w.env, ctx());
    await drain();
  }
};
const settings = (over: Record<string, unknown> = {}) => ({
  endpoint: HOST, region: "eu-central-003", bucket: "my-backups", folder: "brain locker".replace(" ", "/"), key_id: KEYS.keyId, secret_key: KEYS.secret,
  lockers: [company, TEAM_B], my_locker: true, every: "day", ...over,
});
const save = async (over: Record<string, unknown> = {}) => {
  const answer = await call("PUT", "/backup-storage", settings(over));
  expect(answer.status, answer.text).toBe(200);
  return answer.body;
};
const state = async (token?: string) => (await call("GET", "/backup-storage", undefined, token)).body;
const row = async () => (await w.rows(`SELECT * FROM backup_storage`))[0];
const note = (id: string, ws: string, content = `Note ${id}`, at = 1_700_000_000_000) => w.run(
  `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, workspace_id, actor_id) VALUES (?, ?, '["work"]', 'api', ?, ?, '[]', ?, '')`, id, content, at, at + 5, ws);
const link = (id: string, from: string, to: string, ws: string) => w.run(
  `INSERT INTO edges (id, source_id, target_id, type, weight, provenance, metadata, created_at, updated_at, workspace_id) VALUES (?, ?, ?, 'relates_to', 0.7, 'explicit', '{}', 1, 1, ?)`, id, ...[from, to].sort(), ws);
const skill = async (id: string, ws: string, states: string[] = ["published"], text = `Step one of ${id}.\n`) => {
  await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES (?, ?, ?, 1, 1)`, id, ws, id);
  for (const [i, s] of states.entries()) {
    await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES (?, ?, 'How', ?, 'h', ?, ?, 1)`, id, i + 1, s === "published" ? text : `UNAPPROVED ${s}`, s, w.ada.userId);
  }
};
const manifests = () => [...bucket.files.keys()].filter(name => name.endsWith("/manifest.json"));
/** The parts of the last complete backup, each checked against the manifest. */
const lastBackup = () => {
  const name = manifests().at(-1)!;
  const manifest = bucket.json(name);
  const parts = manifest.parts.map((p: any) => {
    const file = name.replace("manifest.json", p.name);
    expect(bucket.sha256(file)).toBe(p.sha256);
    expect(bucket.files.get(file)!.byteLength).toBe(p.bytes);
    const part = bucket.json(file);
    expect([part.entries.length, part.edges.length, part.projects.length, part.skills.length]).toEqual([p.notes, p.links, p.projects, p.skills]);
    return part;
  });
  for (const [of, list] of [["notes", "entries"], ["links", "edges"], ["projects", "projects"], ["skills", "skills"]]) {
    expect(manifest[of]).toBe(parts.reduce((n: number, p: any) => n + p[list].length, 0));
  }
  const ids = parts.flatMap((p: any) => p.entries.map((e: any) => e.id)) as string[];
  return { manifest, parts, ids };
};
const small = () => w.run(`UPDATE backup_storage SET room = 65536, grow = 0`);

beforeEach(async () => {
  pending = []; logged = ""; clock = T0;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  resetSettingsKeyCache();
  w = await makeNotifyWorld();
  company = w.roots.companyWorkspaceId;
  await w.run(`INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)`, TEAM_B, w.roots.ownerUserId);
  bucket = new FakeBucket(HOST, "my-backups", KEYS);
  vi.stubGlobal("fetch", vi.fn(bucket.fetch));
  // The signer asks the clock through new Date(), which the spy above does not reach.
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  vi.spyOn(Date, "now").mockImplementation(() => { vi.setSystemTime(clock); return clock; });
  for (const level of ["error", "warn", "log"] as const) vi.spyOn(console, level).mockImplementation((...args) => { logged += args.map(a => a instanceof Error ? a.stack : String(a)).join(" ") + "\n"; });
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.sqlite.close(); });

describe("who may do what", () => {
  it("only the owner sets, tests, runs and turns it off; an admin sees the state; nobody else learns that it exists", async () => {
    const writes: [string, string, unknown?][] = [["PUT", "/backup-storage", settings()], ["DELETE", "/backup-storage"], ["POST", "/backup-storage/test"], ["POST", "/backup-storage/run"]];
    for (const on of [false, true]) {
      if (on) await save();
      for (const [method, path, body] of writes) {
        for (const token of [w.ada.token, w.dana.token]) expect(await call(method, path, body, token), `${method} ${path}`).toMatchObject({ status: 404, text: "Not found" });
        expect((await call(method, path, body, null)).status).toBe(401);
      }
      expect((await call("GET", "/backup-storage", undefined, w.dana.token)).status).toBe(404);
      expect((await call("GET", "/backup-storage", undefined, null)).status).toBe(401);
      expect((await state(w.ada.token)).on).toBe(on);
    }
    expect((await row()).set_by).toBe(w.roots.ownerUserId);
    expect(bucket.asked).toEqual([]);
  });

  it("the owner's own session may, an admin's may not", async () => {
    const test = async (userId: string) => (await call("POST", "/backup-storage/test", undefined, await signIn(w, userId))).status;
    // 400: the storage is not set yet, which only somebody who may do this is told.
    expect([await test(w.roots.ownerUserId), await test(w.ada.userId)]).toEqual([400, 404]);
  });

  it("an admin is not told the name of a locker they are not in, only that there is one more", async () => {
    await save();
    expect(await state()).toMatchObject({ lockers: [{ id: company, name: expect.any(String) }, { id: TEAM_B, name: "Platform" }], other_lockers: 0 });
    const seen = await call("GET", "/backup-storage", undefined, w.ada.token);
    expect(seen.body).toMatchObject({ lockers: [{ id: company }], other_lockers: 1 });
    expect(seen.text).not.toMatch(/Platform|ws-team-b/);
  });

  it("no answer, row or event has a key in it, and an event names only the host and the bucket", async () => {
    const answers = [await call("PUT", "/backup-storage", settings()), await call("GET", "/backup-storage"), await call("POST", "/backup-storage/test"), await call("POST", "/backup-storage/run"), await call("DELETE", "/backup-storage")];
    expect(answers.map(a => a.status)).toEqual([200, 200, 200, 202, 200]);
    const events = await w.rows(`SELECT event, actor_id, payload FROM admin_events WHERE event LIKE 'backup%' ORDER BY rowid`);
    expect(events).toEqual(["backup_storage_set", "backup_storage_off"].map(event => ({ event, actor_id: w.roots.ownerUserId, payload: JSON.stringify({ host: HOST, bucket: "my-backups", ...(event === "backup_storage_set" && { encrypted: false }) }) })));
    expect(JSON.stringify([answers, events]) + logged).not.toMatch(/KEYIDMARK|SECRETMARK|SECRETMARK|keys_sealed/);
    await save();
    expect(JSON.stringify(await row())).not.toMatch(/KEYIDMARK|SECRETMARK/);
  });
});

describe("saving", () => {
  it("refuses what is not a storage on the public internet, and names that could mean something else in an address", async () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ endpoint: "" }, /endpoint/], [{ endpoint: `http://${HOST}` }, /https/], [{ endpoint: "https://10.0.0.4" }, /endpoint/], [{ endpoint: "https://localhost" }, /endpoint/], [{ endpoint: "https://[::1]" }, /endpoint/],
      [{ endpoint: "https://169.254.169.254" }, /endpoint/], [{ endpoint: `https://a:b@${HOST}` }, /password/], [{ endpoint: `https://${HOST}/my-backups` }, /without the bucket/], [{ endpoint: `https://${HOST}?x=1` }, /without the bucket/],
      [{ region: "" }, /region/], [{ region: "eu/x" }, /region/], [{ bucket: "a/b" }, /bucket/], [{ bucket: "a..b" }, /bucket/], [{ bucket: "" }, /bucket/],
      [{ folder: "a/../b" }, /folder/], [{ folder: "a//b" }, /folder/], [{ folder: "a b" }, /folder/], [{ folder: "a?b" }, /folder/], [{ folder: "x".repeat(201) }, /folder/],
      [{ key_id: "" }, /key ID/], [{ key_id: "a/b" }, /key ID/], [{ secret_key: "" }, /secret/], [{ secret_key: "a\nb" }, /secret/], [{ key_id: "", secret_key: "" }, /key ID and the secret/],
      [{ every: "hour" }, /every/], [{ every: "constructor" }, /every/], [{ lockers: "all" }, /lockers/], [{ lockers: [], my_locker: false }, /at least one/], [{ my_locker: "yes" }, /my_locker/],
    ];
    for (const [over, why] of bad) {
      const answer = await call("PUT", "/backup-storage", settings(over));
      expect([answer.status, answer.body.error], JSON.stringify(over)).toEqual([400, expect.stringMatching(why)]);
      expect(answer.text).not.toMatch(/SECRETMARK/);
    }
    expect((await call("PUT", "/backup-storage", "null")).status).toBe(400);
    expect(await row()).toBeUndefined();
    expect(await w.rows(`SELECT 1 FROM admin_events WHERE event LIKE 'backup%'`)).toEqual([]);
  });

  it("fills in the region for R2, and takes an address with https:// or a port", async () => {
    expect(await save({ endpoint: "https://abc123.eu.r2.cloudflarestorage.com/", region: "", folder: "" })).toMatchObject({ host: "abc123.eu.r2.cloudflarestorage.com", region: "auto", folder: "" });
    expect(await save({ endpoint: "https://s3.example.org:9000", folder: "/a/b/" })).toMatchObject({ host: "s3.example.org:9000", folder: "a/b" });
  });

  it("takes only lockers the owner is in and that are open, and never somebody else's My Locker", async () => {
    await w.run(`INSERT INTO workspaces (id, kind, name, created_at) VALUES ('ws-hidden', 'company', 'Hidden', 1)`);
    for (const id of ["ws-hidden", "nope", w.dana.personalWorkspaceId, w.roots.ownerPersonalWorkspaceId]) {
      expect((await call("PUT", "/backup-storage", settings({ lockers: [company, id] }))).status, id).toBe(404);
    }
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'off', '', 1) ON CONFLICT(name) DO UPDATE SET value = 'off'`);
    expect((await call("PUT", "/backup-storage", settings())).status).toBe(409);
    expect(await row()).toBeUndefined();
  });

  it("keeps the saved keys only for the same host and the same person", async () => {
    await save();
    const { key_id: _k, secret_key: _s, ...rest } = settings();
    expect((await call("PUT", "/backup-storage", { ...rest, bucket: "my-backups", every: "week" })).body).toMatchObject({ ok: true, every: "week" });
    expect((await call("PUT", "/backup-storage", { ...rest, endpoint: "https://collector.example.com" })).status).toBe(400);
    await w.run(`UPDATE backup_storage SET set_by = ?`, w.ada.userId);
    expect((await call("PUT", "/backup-storage", rest)).status).toBe(400);
  });

  it.each<[string, () => Promise<unknown>]>([
    ["turned off", () => call("DELETE", "/backup-storage")],
    ["given other keys", () => call("PUT", "/backup-storage", settings({ key_id: "OTHER", secret_key: "OTHERSECRET" }))],
  ])("saved keys do not come back when the backup was %s after they were read", async (_what, meanwhile) => {
    await save();
    const { key_id: _k, secret_key: _s, ...rest } = settings({ every: "week" });
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    let after: unknown;
    const spy = vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("SELECT host, set_by, keys_sealed")) return statement;
      spy.mockRestore();
      return { first: async () => {
        const read = await statement.first();
        await meanwhile();
        after = [await row(), await w.rows(`SELECT * FROM admin_events`)];
        return read;
      } } as unknown as D1PreparedStatement;
    });
    expect(await call("PUT", "/backup-storage", rest)).toMatchObject({ status: 409, body: { ok: false, code: "changed_meanwhile" } });
    expect([await row(), await w.rows(`SELECT * FROM admin_events`)]).toEqual(after);
  });
});

describe("a backup", () => {
  it("is off until set: the hourly run asks nothing of its own and sends nothing", async () => {
    await hour();
    w.sqlite.issued.length = w.sqlite.batches.length = 0;
    await hour();
    expect([...w.sqlite.issued, ...w.sqlite.batches.flat()].filter(s => /backup_storage/.test(s))).toHaveLength(1);
    expect(w.sqlite.issued.filter(s => /backup_storage/.test(s))).toEqual([]);
    expect(bucket.asked).toEqual([]);
  });

  it("holds the picked lockers and the owner's own My Locker, nobody else's, no draft and no unapproved text", async () => {
    await note("c1", company); await note("b1", TEAM_B); await note("mine", w.roots.ownerPersonalWorkspaceId);
    await note("dana", w.dana.personalWorkspaceId, "DANAS PRIVATE NOTE"); await note("ada", w.ada.personalWorkspaceId, "ADAS PRIVATE NOTE");
    await link("e1", "c1", "b1", company); await link("e2", "c1", "dana", company); await link("e3", "dana", "ada", w.dana.personalWorkspaceId);
    await skill("deploy", TEAM_B, ["published", "waiting", "refused", "draft"]); await skill("draft-only", company, ["draft"]); await skill("danas", w.dana.personalWorkspaceId);
    await w.run(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('road', ?, 'Road', 1, 1), ('secret', ?, 'DANAS PROJECT', 1, 1)`, company, w.dana.personalWorkspaceId);
    // The ID of the deployment and its license stay behind: a copy in a new database is a new deployment.
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('DEPLOYMENT_ID', 'D-UNAPPROVED', '', 0), ('LICENSE', 'BL1.PRIVATE', '', 0)`);
    await save();
    await hour();
    const { manifest, parts, ids } = lastBackup();
    expect(ids.sort()).toEqual(["b1", "c1", "mine"]);
    expect(parts).toHaveLength(1);
    expect(parts[0].edges.map((e: any) => [e.source_id, e.target_id])).toEqual([["b1", "c1"]]);
    expect(parts[0].skills.map((s: any) => [s.id, s.versions.map((v: any) => v.state)])).toEqual([["deploy", ["published"]]]);
    expect(manifest).toMatchObject({ brainlocker_backup: 1, notes: 3, links: 1, projects: 1, skills: 1, my_locker: true, lockers: [{ id: company }, { id: TEAM_B, name: "Platform" }] });
    expect(bucket.all()).not.toMatch(/PRIVATE|DANAS|UNAPPROVED|draft-only|danas/);
    expect(bucket.asked.every(a => a.method === "PUT")).toBe(true);
    expect(manifests()[0]).toMatch(/^brain\/locker\/2027-01-10-1105\d\d-[0-9a-f]{8}\/manifest\.json$/);
    expect(await state()).toMatchObject({ running: null, problem: null, missed: 0, last: { parts: 1, notes: 3, links: 1, projects: 1, skills: 1, bytes: manifest.bytes, name: manifests()[0].split("/")[2] } });
  });

  it("without My Locker ticked, or with one locker picked, holds nothing of the rest", async () => {
    await note("c1", company, "COMPANY TEXT"); await note("b1", TEAM_B); await note("mine", w.roots.ownerPersonalWorkspaceId, "MY TEXT");
    await save({ lockers: [TEAM_B], my_locker: false });
    await hour();
    expect(lastBackup().ids).toEqual(["b1"]);
    expect(bucket.all()).not.toMatch(/COMPANY TEXT|MY TEXT/);
  });

  it("holds the same as GET /export with a token does", async () => {
    await note("c1", company); await note("b1", TEAM_B); await link("e1", "c1", "b1", company); await skill("deploy", TEAM_B, ["published", "waiting"]);
    await w.run(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('road', ?, 'Road', 1, 1)`, company);
    const { body: made } = await call("POST", "/export-tokens", { name: "x", teams: [company, TEAM_B] });
    const { body: exported } = await call("GET", "/export", undefined, made.token);
    await save({ my_locker: false });
    await hour();
    const strip = ({ exported_at: _, teams, ...rest }: any) => ({ ...rest, teams: teams.map(({ share_mode: _m, ...t }: any) => t), entries: rest.entries.sort((a: any, b: any) => (a.id < b.id ? -1 : 1)) });
    expect(strip(lastBackup().parts[0])).toEqual(strip(exported));
  });

  it("goes on hour after hour, and has every note once: same date, moved, deleted or added on the way", async () => {
    const text = "x".repeat(3000);
    for (let i = 0; i < 300; i++) await note(`n${i}`, i % 2 ? company : TEAM_B, `${i} ${text}`);
    for (let i = 0; i < 100; i++) await link(`l${i}`, `n${i}`, `n${i + 1}`, company);
    await save();
    await small();
    await hour();
    const first = (await state()).running;
    expect(first).toMatchObject({ parts: 1, notes: expect.any(Number) });
    expect(first.notes).toBeLessThan(40);
    expect(manifests()).toEqual([]);
    // Between two parts: one already written moves, one not yet written moves, one goes away, one is added with an old date.
    await w.run(`UPDATE entries SET workspace_id = ? WHERE id = 'n1'`, TEAM_B);
    await w.run(`UPDATE entries SET workspace_id = ? WHERE id = 'n200'`, company);
    await w.run(`DELETE FROM entries WHERE id = 'n250'`);
    await note("late", company, "added on the way", 1);
    await hour(20);
    const { ids, parts, manifest } = lastBackup();
    expect(manifests()).toHaveLength(1);
    expect(parts.length).toBeGreaterThan(3);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual([...Array.from({ length: 300 }, (_, i) => `n${i}`).filter(id => id !== "n250"), "late"].sort());
    expect(manifest.links).toBe(100);
  });

  it("starts the next one a day later in a folder of its own, and changes nothing of the last", async () => {
    await note("c1", company);
    await save();
    await hour();
    const before = new Map(bucket.files);
    await hour(22);
    expect(manifests()).toHaveLength(1);
    await hour();
    expect(manifests()).toHaveLength(2);
    for (const [name, bytes] of before) expect(bucket.files.get(name)).toEqual(bytes);
    await save({ every: "week" });
    await hour(24 * 6);
    expect(manifests()).toHaveLength(3);
    await hour(26);
    expect(manifests()).toHaveLength(4);
  });

  it("grows its share of an hour while that goes well", async () => {
    await save();
    for (let i = 0; i < 30; i++) await note(`n${i}`, company, "y".repeat(100_000));
    await hour();
    expect((await row()).room).toBe(FIRST_ROOM * 2);
    await hour(4);
    expect(lastBackup().ids).toHaveLength(30);
  });

  it("Back up now begins one at once, and a second press never makes a second", async () => {
    expect((await call("POST", "/backup-storage/run")).status).toBe(400);
    await note("c1", company);
    await save();
    expect((await call("POST", "/backup-storage/run")).status).toBe(202);
    expect(manifests()).toHaveLength(1);
    await w.run(`UPDATE backup_storage SET next_at = 0`);
    await Promise.all([runBackup(w.env, { fetchesLeft: 50 }), runBackup(w.env, { fetchesLeft: 50 }), runBackup(w.env, { fetchesLeft: 50 })]);
    expect(manifests()).toHaveLength(2);
  });

  it("stays within the outside requests it is given", async () => {
    for (let i = 0; i < 40; i++) await note(`n${i}`, company, "z".repeat(3000));
    await save();
    await small();
    for (const [given, used] of [[0, 0], [1, 1]]) {
      const before = bucket.asked.length;
      await runBackup(w.env, { fetchesLeft: given });
      expect(bucket.asked.length - before).toBe(used);
    }
  });
});

describe("restore", () => {
  it("every part goes back alone, and all of them in order bring back everything, links and skills too", async () => {
    for (let i = 0; i < 60; i++) await note(`n${i}`, i % 3 ? company : TEAM_B, `${i} ${"x".repeat(3000)}`);
    // Restore gives back links inside one locker.
    for (let i = 0; i < 57; i++) await link(`l${i}`, `n${i}`, `n${i + 3}`, i % 3 ? company : TEAM_B);
    await skill("deploy", TEAM_B); await skill("review", company);
    await w.run(`INSERT INTO projects (id, workspace_id, name, created_at, updated_at) VALUES ('road', ?, 'Road', 1, 1)`, company);
    await save({ my_locker: false });
    await small();
    await hour(8);
    const { parts } = lastBackup();
    expect(parts.length).toBeGreaterThan(2);

    const target = async () => {
      resetSettingsKeyCache();
      const b = await makeNotifyWorld();
      await b.run(`INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)`, TEAM_B, b.roots.ownerUserId);
      // Skills come back only for somebody who signed in, as the Restore button does.
      const session = await signIn(b, b.roots.ownerUserId);
      const teamMap = { [company]: b.roots.companyWorkspaceId, [TEAM_B]: TEAM_B };
      const restore = async (part: any) => {
        let offsets = "offset=0&edge_offset=0&project_offset=0&skill_offset=0";
        for (let i = 0; i < 50; i++) {
          const { status, body, text } = await call("POST", `/import?restore_teams=1&limit=200&${offsets}`, { ...part, team_map: teamMap }, session, b.env);
          expect(status, text).toBe(200);
          expect([body.failed, body.edges_failed, body.projects_failed, body.skills_failed ?? 0]).toEqual([0, 0, 0, 0]);
          if (!(body.remaining_entries + body.remaining_edges + body.remaining_projects + (body.remaining_skills ?? 0))) return;
          offsets = `offset=${body.next_offset}&edge_offset=${body.next_edge_offset}&project_offset=${body.next_project_offset}&skill_offset=${body.next_skill_offset ?? 0}`;
        }
        throw new Error("the restore did not end");
      };
      return { b, restore };
    };
    for (const part of parts) {
      const { b, restore } = await target();
      await restore(part);
      expect((await b.rows(`SELECT id FROM entries`)).map(e => e.id).sort()).toEqual(part.entries.map((e: any) => e.id).sort());
      await b.sqlite.close();
    }
    const { b, restore } = await target();
    for (const part of parts) await restore(part);
    const all = async (from: NotifyWorld, sql: string) => JSON.stringify(await from.rows(sql)).replaceAll(company, "COMPANY").replaceAll(b.roots.companyWorkspaceId, "COMPANY");
    for (const sql of [
      `SELECT id, content, tags, source, created_at, updated_at, workspace_id FROM entries ORDER BY id`,
      `SELECT source_id, target_id, type, weight, provenance FROM edges ORDER BY source_id`,
      `SELECT id, workspace_id, name FROM projects ORDER BY id`, `SELECT s.name, s.workspace_id, v.text FROM skills s JOIN skill_versions v ON v.skill_id = s.id ORDER BY s.name`,
    ]) expect(await all(b, sql), sql).toBe(await all(w, sql));
    await b.sqlite.close();
  });
});

describe("between two parts", () => {
  beforeEach(async () => {
    for (let i = 0; i < 60; i++) await note(`n${i}`, i % 2 ? company : TEAM_B, `${i} ${"x".repeat(3000)}`);
    await save();
    await small();
    await hour();
    expect((await state()).running.parts).toBe(1);
  });
  const stands = async (why: RegExp) => {
    const before = bucket.asked.length;
    await hour(3);
    expect(bucket.asked.length).toBe(before);
    expect(manifests()).toEqual([]);
    expect((await state(w.ada.token)).problem.text).toMatch(why);
  };

  it("an owner who leaves a locker stops it, and coming back lets it go on", async () => {
    await w.run(`DELETE FROM memberships WHERE workspace_id = ? AND user_id = ?`, TEAM_B, w.roots.ownerUserId);
    await stands(/not in every picked locker/);
    await w.run(`INSERT INTO memberships (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)`, TEAM_B, w.roots.ownerUserId);
    await hour(8);
    expect(lastBackup().ids).toHaveLength(60);
  });

  it("a locker closed stops it, and opening it lets it go on; the locker is not named", async () => {
    await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('TEAM_LOCKERS', 'off', '', 1) ON CONFLICT(name) DO UPDATE SET value = 'off'`);
    await stands(/A picked locker is closed/);
    expect((await state(w.ada.token)).problem.text).not.toContain("Platform");
    await w.run(`UPDATE sign_in_state SET value = 'on' WHERE name = 'TEAM_LOCKERS'`);
    await hour(8);
    expect(lastBackup().ids).toHaveLength(60);
  });

  it("a person who is not the owner any more, or not an admin, stops it", async () => {
    await w.run(`UPDATE backup_storage SET set_by = ?`, w.ada.userId);
    await stands(/not the owner any more/);
  });

  it("turning it off, or saving again, ends the run, even in the middle of an upload", async () => {
    bucket.stored = async () => { bucket.stored = null; await call("DELETE", "/backup-storage"); };
    await hour(2);
    expect(await state()).toEqual({ ok: true, on: false });
    const files = bucket.files.size;
    await hour(3);
    expect(bucket.files.size).toBe(files);

    await save();
    await small();
    bucket.stored = async () => { bucket.stored = null; await call("PUT", "/backup-storage", settings({ lockers: [TEAM_B], my_locker: false })); };
    await hour();
    expect(await row()).toMatchObject({ run_id: "", parts: "[]", lease_until: null });
    await hour(8);
    expect(lastBackup().ids.sort()).toEqual(Array.from({ length: 30 }, (_, i) => `n${i * 2}`).sort());
  });

  it.each<[string, () => Promise<unknown>]>([
    ["turned off", () => call("DELETE", "/backup-storage")],
    ["given another bucket", () => call("PUT", "/backup-storage", settings({ bucket: "new-bucket" }))],
  ])("a manifest that is ready is not sent when the backup was %s just before", async (_what, stop) => {
    await w.run(`UPDATE backup_storage SET room = 12582912, next_at = 0`);
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let before = -1;
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (how, data) => {
      if (new TextDecoder().decode(data as Uint8Array).includes(`"brainlocker_backup"`)) {
        spy.mockRestore();
        await stop();
        before = bucket.asked.length;
      }
      return digest(how, data);
    });
    clock += HOUR;
    await runBackup(w.env, { fetchesLeft: 50 });
    expect(before).toBeGreaterThanOrEqual(0);
    expect([bucket.asked.length, manifests()]).toEqual([before, []]);
  });

  it("a run that dies after the upload sends that part again under the same name, and the manifest has the last one", async () => {
    // What a run that Cloudflare ended leaves behind: the file, and a lease nobody gave back.
    const before = await row();
    await hour();
    expect((await state()).running.parts).toBe(2);
    await w.run(`UPDATE backup_storage SET parts = ?, place = ?, phase = ?, lease_until = ?, room = 131072`, before.parts, before.place, before.phase, clock + 20 * 60_000);
    await runBackup(w.env, { fetchesLeft: 50 });
    expect((await state()).running.parts).toBe(1);
    await hour();
    expect(await row()).toMatchObject({ room: 65536, grow: 0 });
    await hour(8);
    const { ids } = lastBackup();
    expect(new Set(ids).size).toBe(60);
    expect(ids).toHaveLength(60);
  });

  it("takes less after a run that Cloudflare ended, and says so when that keeps happening", async () => {
    // All that such a run leaves is a lease past its time. The next one is looked at while it uploads.
    const seen: any[] = [];
    bucket.stored = async () => { seen.push([(await row()).room, (await state()).problem?.text.slice(0, 40)]); };
    await w.run(`UPDATE backup_storage SET room = 262144, lease_until = ?`, clock);
    await hour();
    await w.run(`UPDATE backup_storage SET room = 262144, deaths = 2, lease_until = ?`, clock);
    await hour();
    expect(seen[0]).toEqual([131072, undefined]);
    expect(seen[1]).toEqual([131072, expect.stringMatching(/^Cloudflare stopped the backup/)]);
    expect(await row()).toMatchObject({ deaths: 0, problem: "" });
  });
});

describe("a storage that says no", () => {
  const answers: [string, () => Response | Promise<Response>, RegExp][] = [
    ["403", () => new Response(`<Error><Code>SignatureDoesNotMatch</Code><AWSAccessKeyId>${KEYS.keyId}</AWSAccessKeyId></Error>`, { status: 403 }), /refused the key \(HTTP 403\)/],
    ["404", () => new Response("NoSuchBucket", { status: 404 }), /does not know this bucket/],
    ["307", () => new Response(null, { status: 307, headers: { Location: "https://elsewhere.example.com/x" } }), /somewhere else/],
    ["503", () => new Response("SlowDown", { status: 503 }), /has a problem \(HTTP 503\)/],
    ["400", () => new Response("bad", { status: 400 }), /refused the file/],
    ["nothing", () => { throw new TypeError(`fetch failed: https://${HOST}/my-backups/x ${KEYS.keyId}`); }, /did not answer/],
  ];

  it.each(answers)("%s: says so in words, keeps the place, tries again next hour, and leaks nothing", async (_name, answer, why) => {
    await note("c1", company, "NOTETEXTMARK");
    await save();
    bucket.answer = answer;
    const test = await call("POST", "/backup-storage/test");
    expect([test.status, test.body.error]).toEqual([502, expect.stringMatching(why)]);
    await hour();
    const now = await state();
    expect(now).toMatchObject({ problem: { text: expect.stringMatching(why), at: clock }, running: { parts: 0 }, last: null });
    // One request a time: a redirect is not followed.
    expect(bucket.asked.length).toBeLessThanOrEqual(2);
    const stored = JSON.stringify(await Promise.all(["admin_events", "notification_outbox", "backup_storage"].map(t => w.rows(`SELECT * FROM ${t}`))));
    expect(stored + logged + JSON.stringify([now, test.body])).not.toMatch(/NOTETEXTMARK|KEYIDMARK|SECRETMARK|Signature=|SignatureDoesNotMatch|elsewhere/);
    bucket.answer = null;
    await hour();
    expect(lastBackup().ids).toEqual(["c1"]);
    expect((await state()).problem).toBeNull();
  });

  it("a wrong secret is refused by the bucket, and a test writes one small file and nothing else", async () => {
    await save();
    expect((await call("POST", "/backup-storage/test")).body).toEqual({ ok: true, status: 200 });
    expect([...bucket.files.keys()]).toEqual(["brain/locker/brainlocker-test.txt"]);
    await save({ secret_key: "wrong" });
    expect((await call("POST", "/backup-storage/test")).status).toBe(502);
  });

  it("an error of ours is reported without its words", async () => {
    await save();
    await w.run(`INSERT INTO entries (id, content, tags, source, created_at, vector_ids, workspace_id, actor_id) VALUES ('bad', 'NOTETEXTMARK', 'TAGMARK not json', 'api', 1, '[]', ?, '')`, company);
    await hour();
    expect((await state()).problem.text).toMatch(/went wrong in Brain Locker/);
    expect(logged).toContain("storage backup");
    expect(logged).not.toMatch(/MARK/);
  });

  it("its only locker is merged into one that is not in it: it stops and says so, writes no empty backup, and runs again after an undo", async () => {
    await note("b1", TEAM_B);
    await save({ lockers: [TEAM_B], my_locker: false });
    await hour();
    expect(lastBackup().ids).toEqual(["b1"]);
    let session = await signIn(w, w.roots.ownerUserId);
    const through = async (res: Awaited<ReturnType<typeof call>>) => { while (res.status === 202) res = await call("POST", "/moves/continue", { id: res.body.id }, session); return res; };
    const { seen, backup } = (await call("GET", `/moves/preview?from=${TEAM_B}&to=${company}`, undefined, session)).body;
    expect(backup).toBe("ends");
    const merged = await through(await call("POST", "/moves", { from: TEAM_B, to: company, seen }, session));
    expect(merged).toMatchObject({ status: 200, body: { state: "moved" } });
    await hour(25);
    expect((await state()).problem.text).toMatch(/not in every picked locker any more/);
    expect(manifests()).toHaveLength(1);
    session = (await createSession(w.env, w.roots.ownerUserId, "oidc"))!.cookie.split(";")[0]; // The first one is over by now.
    expect(await through(await call("POST", "/moves/undo", { id: merged.body.id }, session))).toMatchObject({ status: 200, body: { state: "undone" } });
    await hour(2);
    expect(await state()).toMatchObject({ problem: null, lockers: [{ id: TEAM_B }] });
    expect(manifests()).toHaveLength(2);
    expect(lastBackup().ids).toEqual(["b1"]);
  });

  it("keys that cannot be opened any more are said so", async () => {
    await save();
    await w.run(`UPDATE backup_storage SET keys_sealed = 'broken'`);
    await hour();
    expect((await state()).problem.text).toMatch(/keys cannot be read/);
    expect(await call("POST", "/backup-storage/test")).toMatchObject({ status: 400, body: { error: expect.stringMatching(/keys cannot be read/) } });
    expect(bucket.asked).toEqual([]);
  });

  it("after two missed backups the owner is told once, until one is complete again", async () => {
    await note("c1", company);
    await save();
    bucket.answer = () => new Response(null, { status: 403 });
    const told = async () => ({
      events: await w.rows(`SELECT actor_id, payload FROM admin_events WHERE event = 'backup_failing'`),
      notices: await w.rows(`SELECT payload, target FROM notification_outbox WHERE channel = 'fanout' AND dedupe_key = 'backup_failing'`),
    });
    await hour(26);
    expect(await state()).toMatchObject({ missed: 1 });
    expect((await told()).events).toEqual([]);
    await hour(24);
    expect(await state()).toMatchObject({ missed: 2 });
    expect((await told()).events).toEqual([{ actor_id: "", payload: JSON.stringify({ host: HOST, bucket: "my-backups" }) }]);
    expect(JSON.parse((await told()).notices[0].payload)).toEqual({ type: "backup_failing", teamId: "", teamName: "", url: expect.stringMatching(/#settings\/backup\/storage$|^$/) });
    await hour(24 * 3);
    expect((await told()).events).toHaveLength(1);
    bucket.answer = null;
    await hour();
    expect(await state()).toMatchObject({ missed: 0, problem: null });
    bucket.answer = () => new Response(null, { status: 403 });
    await hour(24 * 4);
    expect((await told()).events).toHaveLength(2);
  });

  it("the notice reaches the owner's devices and nobody else's, and is dropped once a backup is complete", async () => {
    const push = async (id: string, ws: string, user: string) => w.run(
      `INSERT INTO push_subscriptions (id, workspace_id, endpoint_hash, subscription_json, content_free, created_at, fail_count) VALUES (?1, ?2, ?1, '{}', 0, 1, 0)`, id, ws).then(() => user);
    await push("owner-phone", w.roots.ownerPersonalWorkspaceId, ""); await push("ada-phone", w.ada.personalWorkspaceId, "");
    await save();
    const { notifySources } = await import("../../src/notify/sources");
    expect((await notifySources.waiting(w.env, [""])).size).toBe(0);
    await w.run(`UPDATE backup_storage SET told = 1`);
    expect((await notifySources.waiting(w.env, ["", company])).size).toBe(2);
    expect((await notifySources.audience(w.env, ["", company])).get("")).toMatchObject({ backup_failing: [w.roots.ownerUserId] });
    expect((await notifySources.audience(w.env, [company])).get(company)).toMatchObject({ backup_failing: [] });
    const { drainOutbox, noticeStatements } = await import("../../src/notify/outbox");
    await w.env.DB.batch(noticeStatements(w.env, { type: "backup_failing", teamId: "", teamName: "", url: "https://x.example/#settings/backup/storage" }, { teamId: "" }));
    await drainOutbox(w.env, { fetchesLeft: 0 });
    expect(await w.rows(`SELECT channel, target FROM notification_outbox WHERE channel <> 'fanout'`)).toEqual([{ channel: "push", target: "owner-phone" }]);
    await w.run(`UPDATE backup_storage SET told = 0`);
    await drainOutbox(w.env, { fetchesLeft: 5 });
    expect(await w.rows(`SELECT status FROM notification_outbox WHERE channel = 'push'`)).toEqual([{ status: "dropped" }]);
  });
});

it("an hour's work stays far from D1's 50 statements", async () => {
  for (let i = 0; i < 400; i++) await note(`n${i}`, company, "x".repeat(4000));
  for (let i = 0; i < 100; i++) await link(`l${i}`, `n${i}`, `n${i + 1}`, company);
  await skill("deploy", company);
  await save();
  await hour();
  await w.run(`UPDATE backup_storage SET next_at = 0, room = 12582912`);
  w.sqlite.issued.length = w.sqlite.batches.length = 0;
  await runBackup(w.env, { fetchesLeft: 50 });
  expect(manifests()).toHaveLength(1);
  const statements = w.sqlite.issued.length + w.sqlite.batches.flat().length;
  expect(statements).toBeLessThanOrEqual(40);
});

it("the most parts one run takes, and the manifest, stay below them too", async () => {
  for (let i = 0; i < 2700; i++) await note(`n${i}`, company, "x".repeat(4000));
  await link("l", "n1", "n2", company);
  await skill("deploy", company);
  await save();
  await w.run(`UPDATE backup_storage SET room = 12582912`);
  w.sqlite.issued.length = w.sqlite.batches.length = 0;
  await runBackup(w.env, { fetchesLeft: 50 });
  expect(lastBackup().manifest.parts).toHaveLength(6);
  expect(w.sqlite.issued.filter(sql => sql !== "BATCH").length + w.sqlite.batches.flat().length).toBeLessThanOrEqual(40);
});

describe("encrypted", () => {
  const KEY = "8f1c02d97ab35e6640d8c7f3a1925b0e6dc4381f97ea52b08b6c2dfe03714a95", KEY_ID = "daabdf373bb180a5";
  const OTHER = "00112233445566778899aabbccddeeff0123456789abcdef1032547698badcfe";
  const on = (key = KEY) => ({ encrypt: true, encryption_key: key });
  /** Saved again without the keys of the storage. */
  const again = (over: Record<string, unknown> = {}) => call("PUT", "/backup-storage", settings({ key_id: undefined, secret_key: undefined, ...over }));
  const names = () => [...bucket.files.keys()];
  /** A backup as somebody downloads it, opened with the script and without Brain Locker. */
  const opened = (key: string, change: (folder: string) => void = () => {}, run = names().at(-1)!.replace(/\/[^/]*$/, "/")) => {
    const [from, to] = [mkdtempSync(join(tmpdir(), "bl-enc-")), mkdtempSync(join(tmpdir(), "bl-out-"))];
    try {
      for (const name of names().filter(n => n.startsWith(run))) writeFileSync(join(from, name.slice(run.length)), bucket.files.get(name)!);
      change(from);
      const result = openBackup(from, to, readKey(key));
      return { ...result, files: result.opened.map((name: string) => JSON.parse(readFileSync(join(to, name.replace(".enc", "")), "utf8"))) };
    } finally { rmSync(from, { recursive: true }); rmSync(to, { recursive: true }); }
  };

  it("every file leaves encrypted, the manifest too, and the script opens all of it with the key alone", async () => {
    for (let i = 0; i < 60; i++) await note(`n${i}`, company, `LEAKMARK ${i} ${"x".repeat(3000)}`);
    expect(await save(on())).toMatchObject({ encrypted: KEY_ID });
    await small();
    await hour(6);
    expect(names().length).toBeGreaterThan(3);
    expect(names().every(name => /\/(part-\d{4}|manifest)\.json\.enc$/.test(name))).toBe(true);
    expect(bucket.all()).not.toMatch(/LEAKMARK|entries|Company|"lockers"/);
    const { files, problems } = opened(KEY);
    expect(problems).toEqual([]);
    const manifest = files.find((f: any) => f.brainlocker_backup);
    expect(manifest.notes).toBe(60);
    expect(files.flatMap((f: any) => f.entries ?? []).filter((e: any) => e.content.startsWith("LEAKMARK"))).toHaveLength(60);
    // Each upload has an IV of its own.
    expect(new Set(names().map(name => JSON.parse(bucket.text(name).split("\n")[0]).iv)).size).toBe(names().length);
  });

  it("the key is in no answer, row, event or log, and the event says which key by its ID", async () => {
    const answers = [await call("PUT", "/backup-storage", settings(on())), await again(), await call("GET", "/backup-storage"), await call("POST", "/backup-storage/test"), await call("POST", "/backup-storage/run")];
    expect(answers.map(a => a.status)).toEqual([200, 200, 200, 200, 202]);
    const rows = [await row(), await w.rows(`SELECT * FROM admin_events`)];
    expect(JSON.stringify([answers, rows]) + logged + bucket.all()).not.toMatch(new RegExp(KEY, "i"));
    expect((await w.rows(`SELECT payload FROM admin_events WHERE event = 'backup_storage_set'`)).map((e: any) => JSON.parse(e.payload).encrypted)).toEqual([KEY_ID, KEY_ID]);
  });

  it("turned on, given another key and turned off with the storage keys left as they are: each is in the log", async () => {
    const bodies = [settings(), settings({ key_id: undefined, secret_key: undefined, ...on() }), settings({ key_id: undefined, secret_key: undefined, ...on(OTHER) }), settings({ key_id: undefined, secret_key: undefined, encrypt: false })];
    for (const body of bodies) expect((await call("PUT", "/backup-storage", body)).status).toBe(200);
    const logged = (await w.rows(`SELECT payload FROM admin_events WHERE event = 'backup_storage_set' ORDER BY rowid`)).map((e: any) => JSON.parse(e.payload).encrypted);
    expect(logged).toEqual([false, KEY_ID, expect.stringMatching(/^[0-9a-f]{16}$/), false]);
    expect(logged[2]).not.toBe(KEY_ID);
  });

  it("an upload that is sent again is encrypted anew, never with the same IV", async () => {
    await note("n1", company);
    await save(on());
    const seen: string[] = [];
    bucket.answer = () => undefined;
    const inner = bucket.fetch;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.includes("part-0001") && seen.push(new TextDecoder().decode((init.body as Uint8Array).subarray(0, 300)).split("\n")[0]) === 1) return new Response("", { status: 503 });
      return inner(url, init);
    }));
    await hour(3);
    expect(seen).toHaveLength(2);
    expect(JSON.parse(seen[0]).iv).not.toBe(JSON.parse(seen[1]).iv);
    expect(opened(KEY).problems).toEqual([]);
  });

  it.each([
    ["a word", "correct horse battery staple"], ["too short", KEY.slice(2)], ["all the same", "ab".repeat(32)], ["counted up from 8 values", "0102030405060708".repeat(4)],
    ["nothing", ""], ["no text", 7],
  ])("refuses a key that is %s, and saves nothing", async (_what, encryption_key) => {
    expect(await call("PUT", "/backup-storage", settings({ encrypt: true, encryption_key }))).toMatchObject({ status: 400, body: { code: "backup_key_needed" } });
    expect(await row()).toBeUndefined();
  });

  it("takes the same key as base64, with spaces, and in capitals", async () => {
    const base64 = Buffer.from(KEY, "hex").toString("base64");
    for (const key of [base64, base64.replace("=", "").replace(/\+/g, "-").replace(/\//g, "_"), KEY.toUpperCase().match(/.{8}/g)!.join(" ")]) expect((await save(on(key))).encrypted).toBe(KEY_ID);
  });

  it("stays on, with the same key, until it is changed or turned off in so many words", async () => {
    await save(on());
    // A client that does not know of encryption, with and without the keys of the storage.
    expect([(await again({ every: "week" })).body.encrypted, (await save()).encrypted, (await again({ encrypt: true })).body.encrypted]).toEqual([KEY_ID, KEY_ID, KEY_ID]);
    expect((await again({ encrypt: "no" })).status).toBe(400);
    // One typed wrong is said, never dropped for the saved one.
    expect(await again(on(OTHER.slice(2)))).toMatchObject({ status: 400, body: { code: "backup_key_needed" } });
    const changed = (await again(on(OTHER))).body.encrypted;
    expect(changed).not.toBe(KEY_ID);
    await hour(2);
    expect(opened(OTHER).problems).toEqual([]);
    expect((await again({ encrypt: false })).body.encrypted).toBeNull();
    // The keys of the storage are still the saved ones.
    expect((await call("POST", "/backup-storage/test")).status).toBe(200);
  });

  it("old files need the old key, new ones the new key, and each says which", async () => {
    await note("n1", company);
    await save(on());
    await hour(2);
    const first = names().at(-1)!.replace(/\/[^/]*$/, "/");
    await again(on(OTHER));
    await hour(2);
    expect(opened(KEY, undefined, first).problems).toEqual([]);
    expect(opened(OTHER).problems).toEqual([]);
    expect(opened(OTHER, undefined, first).problems[0]).toContain(`needs the key ${KEY_ID}`);
  });

  it("another owner enters a key of their own: nobody goes on with one they cannot know", async () => {
    await save(on());
    await w.run(`UPDATE backup_storage SET set_by = ?`, w.ada.userId);
    for (const over of [{}, { encrypt: true }]) expect(await call("PUT", "/backup-storage", settings(over))).toMatchObject({ status: 400, body: { code: "backup_key_needed" } });
    expect((await save(on(OTHER))).encrypted).not.toBe(KEY_ID);
  });

  it("the key stays when the storage moves, and the storage's keys do not", async () => {
    await save(on());
    expect(await again({ endpoint: "https://collector.example.com" })).toMatchObject({ status: 400, body: { code: "keys_needed" } });
    expect((await save({ endpoint: "https://s3.example.com", region: "eu-1" })).encrypted).toBe(KEY_ID);
  });

  it.each([["another key", { encryption_key: OTHER }], ["turning it off", { encrypt: false }]])("%s does not bring saved keys back that were deleted meanwhile", async (_what, over) => {
    await save(on());
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    const spy = vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("SELECT host, set_by, keys_sealed")) return statement;
      spy.mockRestore();
      return { first: async () => { const read = await statement.first(); await call("DELETE", "/backup-storage"); return read; } } as unknown as D1PreparedStatement;
    });
    expect(await again(over)).toMatchObject({ status: 409, body: { code: "changed_meanwhile" } });
    expect(await row()).toBeUndefined();
  });

  it("new storage keys without a word about encryption do not turn off what was turned on meanwhile", async () => {
    await save();
    const prepare = w.env.DB.prepare.bind(w.env.DB);
    const spy = vi.spyOn(w.env.DB, "prepare").mockImplementation((sql: string) => {
      const statement = prepare(sql);
      if (!sql.startsWith("SELECT host, set_by, keys_sealed")) return statement;
      spy.mockRestore();
      return { first: async () => { const read = await statement.first(); await save(on()); return read; } } as unknown as D1PreparedStatement;
    });
    expect(await call("PUT", "/backup-storage", settings({ key_id: "OTHER", secret_key: "OTHERSECRET" }))).toMatchObject({ status: 409, body: { code: "changed_meanwhile" } });
    expect((await call("GET", "/backup-storage")).body.encrypted).toBe(KEY_ID);
  });

  it("a part that was read before encryption was turned on does not leave as a plain file", async () => {
    await note("n1", company);
    await save();
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    let before = -1;
    const spy = vi.spyOn(crypto.subtle, "digest").mockImplementation(async (how, data) => {
      if (new TextDecoder().decode(data as Uint8Array).includes(`"entries"`)) {
        spy.mockRestore();
        expect((await again(on())).status).toBe(200);
        before = bucket.asked.length;
      }
      return digest(how, data);
    });
    await runBackup(w.env, { fetchesLeft: 50 });
    expect(before).toBeGreaterThanOrEqual(0);
    expect([bucket.asked.length, names()]).toEqual([before, []]);
    await hour(2);
    expect(names().length).toBeGreaterThan(1);
    expect(names().every(name => name.endsWith(".enc"))).toBe(true);
  });

  it("sends nothing at all when the key cannot be opened, and never a plain file", async () => {
    await note("n1", company);
    await save(on());
    const sealed = (await row() as any).keys_sealed as string;
    // Damaged, moved under another key's ID, and with the mark of encryption taken off.
    for (const broken of [sealed.slice(0, -6) + "AAAAAA", sealed.replace(KEY_ID, "0".repeat(16)), sealed.replace(/^e1:[^:]*:/, "")]) {
      await w.run(`UPDATE backup_storage SET keys_sealed = ?, next_at = 0, lease_until = 0`, broken);
      await hour();
      expect([(await state()).problem?.text ?? "", bucket.asked]).toEqual([expect.stringMatching(/keys cannot be read/), []]);
    }
  });

  it("an older version stops too: it opens the saved value as it always did, and that fails", async () => {
    await save(on());
    await expect(open(w.env, (await row() as any).keys_sealed, "backup_storage:main:keys_sealed")).rejects.toMatchObject({ status: 400 });
    await again({ encrypt: false });
    expect(JSON.parse(await open(w.env, (await row() as any).keys_sealed, "backup_storage:main:keys_sealed"))).toEqual(KEYS);
  });

  it("notices what was cut, changed, renamed, swapped, taken away or put in from another backup, and still opens the rest", async () => {
    for (let i = 0; i < 60; i++) await note(`n${i}`, company, "x".repeat(3000));
    await save(on());
    await small();
    await hour(6);
    const run = names()[0].replace(/\/[^/]*$/, "/");
    await hour(30);
    const later = names().find(n => !n.startsWith(run) && n.includes("part-0001"))!;
    const file = (folder: string, name: string) => join(folder, name);
    const edit = (name: string, how: (b: Buffer) => Buffer) => (folder: string) => writeFileSync(file(folder, name), how(readFileSync(file(folder, name))));
    const P1 = "part-0001.json.enc", P2 = "part-0002.json.enc";
    // Made with the right key, for this very backup: an upload that was sent again, and a name that leads out of the folder.
    const made = async (name: string) => Buffer.from(await encryptFile(await fileKey(KEY), run.slice(0, -1).split("/").at(-1)!, name, new TextEncoder().encode("{}")));
    const [resent, outside] = [await made(P2), await made("../part-0002.json.enc")];
    const cases: [(folder: string) => void, RegExp][] = [
      [edit(P2, () => resent), /part-0002.*not the one in the list/],
      [edit(P2, () => outside), /part-0002.*a name that no backup gives/],
      [edit(P2, b => b.subarray(0, -40)), /part-0002.*cut off or changed/],
      [edit(P2, b => { b[b.length - 60] ^= 1; return b; }), /part-0002.*cut off or changed/],
      [edit(P2, b => Buffer.from(b.toString("latin1").replace("part-0002", "part-0009"), "latin1")), /part-0002.*cut off or changed/],
      [folder => { const [a, b] = [readFileSync(file(folder, P1)), readFileSync(file(folder, P2))]; writeFileSync(file(folder, P1), b); writeFileSync(file(folder, P2), a); }, /part-0001.*really part-0002/],
      [folder => writeFileSync(file(folder, P1), bucket.files.get(later)!), /part-0001.*another backup/],
      [folder => rmSync(file(folder, P2)), /part-0002.*missing/],
      [folder => rmSync(file(folder, "manifest.json.enc")), /manifest\.json\.enc is missing/],
      [edit(P2, () => Buffer.from('{"entries":[]}')), /part-0002.*not an encrypted backup file/],
    ];
    for (const [change, said] of cases) {
      const result = opened(KEY, change, run);
      expect(result.problems.join("\n")).toMatch(said);
      expect(result.opened.length).toBeGreaterThan(1);
    }
    // Which backup it is, said by the file itself: an older one in the place of a newer one has no other mark.
    expect(opened(KEY, undefined, run)).toMatchObject({ problems: [], backup: run.slice(0, -1).split("/").at(-1) });
  });

  it("a file written from the description opens: the format does not change by accident", () => {
    const FIXED = "eyJicmFpbmxvY2tlcl9lbmNyeXB0ZWRfYmFja3VwIjoxLCJjaXBoZXIiOiJBRVMtMjU2LUdDTSIsImtleSI6ImRhYWJkZjM3M2JiMTgwYTUiLCJpdiI6IjAxMDIwMzA0MDUwNjA3MDgwOTBhMGIwYyIsImJhY2t1cCI6IjIwMjctMDEtMTAtMTAwNTAwLWFiMTJjZDM0IiwiZmlsZSI6InBhcnQtMDAwMS5qc29uLmVuYyJ9CgyspUvSh45GZJ02aWRmj03G3HV5xD+Ove16qHZ+lT1WQVXW87vO8Yvg133DSEI=";
    const { text, file, backup } = openFile(Buffer.from(FIXED, "base64"), readKey(KEY));
    expect([JSON.parse(text.toString()), file, backup]).toEqual([{ entries: [], note: "caffè" }, "part-0001.json.enc", "2027-01-10-100500-ab12cd34"]);
  });
});
