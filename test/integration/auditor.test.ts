/**
 * What an Auditor sees, changes and is on record for. The first install has a word of its own in every place they must not
 * read, so an answer that lets one out names it. And whatever is not a read is answered as to a member, with nothing changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { resolveIdentityByUserId, resolveIdentityFromToken } from "../../src/lib/identity";
import type { AdminEventName } from "../../src/lib/admin-audit";
import { ALSO_ASKS, can, ROLE_MAY, ROUTE_NEEDS, TOOL_NEEDS } from "../../src/lib/permissions";
import worker from "../../src/index";
import { createSession } from "../../src/lib/session";
import { SIGN_IN_DEFAULTS } from "../../src/oauth/sign-in-settings";
import { AUDITOR_EVENTS, noteLogsOpened } from "../../src/people/auditor";
import { makeApprovalTeam, type Answer, type ApprovalTeam, type Person } from "../helpers/approval-team";

let w: ApprovalTeam, aud: Person, ada: Person, n = 0;
const OTHER = "ws-other";
const build = async (role = "auditor") => {
  w = await makeApprovalTeam();
  n = 0;
  (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }) };
  [aud, ada] = [await w.person("Aud"), await w.person("Ada")];
  await w.run(`UPDATE users SET created_at = 1 WHERE id = ?`, w.admin.id);
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ada.id);
  await w.run(`UPDATE users SET role = ? WHERE id = ?`, role, aud.id);
  await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', 'Finance', 9999999999999, 'open')`, OTHER);
  await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, 'contributor')`, w.sam.id, OTHER);
};
beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  await build();
});
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); await w.close(); });

const line = (event: string, payload: unknown = {}, workspace = "", target = "", at = Date.now()) =>
  w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, `line-${++n}`, w.sam.id, target, workspace, event, JSON.stringify(payload), at);
const noteLine = (entry: string, event: string, payload: unknown = {}) =>
  w.run(`INSERT INTO entry_events (id, entry_id, actor_id, event, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`, `note-line-${++n}`, entry, w.sam.id, event, JSON.stringify(payload), Date.now());
const read = (lockers: string[], entries: (string | null)[], count: number, words = "") =>
  w.run(`INSERT INTO access_events (created_at, actor_id, action, channel, client, workspace_ids, entry_ids, words, count) VALUES (?, ?, 'searched', 'mcp', 'Claude', ?, ?, ?, ?)`, Date.now(), w.sam.id, JSON.stringify(lockers), JSON.stringify(entries), words, count);
const get = async (path: string, who: { id: string } = aud): Promise<Answer> => w.signedIn(who, "GET", path);
const lines = async (event = "logs_opened") => (await w.rows(`SELECT actor_id AS by, payload FROM admin_events WHERE event = ?`, event));
const today = () => new Date().toISOString().slice(0, 10);
const FILE = () => `/siem/download?from=${today()}&to=${today()}`;
const under = (...needs: string[]) => [...ROUTE_NEEDS].filter(([, need]) => needs.includes(need)).map(([route]) => route);
const pathOf = (route: string) => route.split(" ")[1].replace(":provider", "notion").replace(":action", "sync").replace(/\/:\w+/g, "/x").replace("*", "x");

/** Each is in one place only that no answer to them may name. 7331 and up are numbers that count notes in a My Locker. */
const SECRET = {
  "a note in somebody's My Locker": "zzprivatenote", "its ID": "zz-private-id", "a note in a locker they are not in": "zzfinancenote", "that one's ID": "zz-finance-id",
  "a skill of a locker they are not in": "zzskill", "a skill of a My Locker": "zzownskill", "a project": "zzproject", "search words": "zzsearchwords",
  "a hold": "zzholdname", "its reason": "zzholdreason", "its ID, ": "zz-hold-id", "a line of Family Controls": "zzfamily", "a passkey": "zzpasskey", "a key": "zzkeyname", "an app": "zzappname",
  "an event nobody knows": "zzunknown", "the address and key of a stream": "zzsealed", "a field nobody knows": "zzfield", "the number in a read": "7331", "in an export": "7332", "in a warning": "7333", "in a backup": "7334", "in a running one": "7335", "of a move": "7336",
};
/** A number only by itself: the random IDs and times in an answer can have the same four digits in them. */
const names = (text: string, word: string) => (/^\d+$/.test(word) ? new RegExp(`(?<![\\w-])${word}(?![\\w-])`).test(text) : text.includes(word));
const TEAM_NOTE = "zzteamnote", TEAM_ID = "zz-team-id";
async function plant() {
  await w.seed(w.sam, w.sam.personal, { id: "zz-private-id", content: "zzprivatenote" });
  await w.seed(w.sam, OTHER, { id: "zz-finance-id", content: "zzfinancenote" });
  // One they can read as a member, and still not named in what a role opens.
  await w.seed(w.sam, w.team, { id: TEAM_ID, content: TEAM_NOTE });
  await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('zz-hold-id', 'zzholdname', 'zzholdreason', 'person', ?, 5, ?)`, w.sam.id, w.admin.id);
  await line("hold_started", { hold: "zz-hold-id", scope: "person" });
  await line("skill_published", { teamId: OTHER, skill: "zzskill", version: 2, zz: "zzfield" }, OTHER);
  await line("skill_from_backup", { teamId: OTHER, skill: "zzskill", file_author: "zzfield", file_approved_by: "zzfield" }, OTHER);
  await line("skill_published", { teamId: w.team, skill: "House style", version: 1 }, w.team);
  await line("own_skill_published", { skill: "zzownskill" }, w.sam.personal);
  await line("project_created", { slug: "zzproject" }, w.team);
  await line("member_created", { role: "member" }, w.sam.personal); // no event of a My Locker, whatever it is
  for (const event of ["family_marked", "family_note_changed", "family_locker_opened"]) await line(event, { what: "zzfamily" });
  await line("passkey_added", { name: "zzpasskey" }); await line("script_key_created", { name: "zzkeyname", keyId: "zzfield" }); await line("app_disconnected", { name: "zzappname" });
  await line("event_of_tomorrow", { name: "zzunknown" });
  for (const kind of ["reading", "deleting", "export"]) await line("odd_activity", { kind, count: 7333 }, "", w.sam.id);
  await line("integration_memories_moved", { provider: "notion", moved: 7336 }, w.team);
  await line("locker_merged", { name: "Finance", into: w.team, intoName: "Company", notes: 4, joined: 2 }, OTHER);
  for (const [id, place] of [["zz-private-id", w.sam.personal], ["zz-finance-id", OTHER], [TEAM_ID, w.team]]) await noteLine(id, "shared", { workspaceId: place, fromWorkspaceId: w.sam.personal, channel: "rest" });
  await read(["personal"], [], 7331); await read(["personal"], [], 7332);
  await read([w.team, "personal"], [TEAM_ID, null], 7331);
  await read([OTHER, "personal"], [], 7331);
  await read([OTHER], ["zz-finance-id"], 1, "zzsearchwords");
  await w.run(`INSERT INTO passkeys (id, credential_id, user_id, rp_id, public_key, counter, name, created_at) VALUES ('pk', 'pk', ?, 'localhost', 'k', 0, 'zzpasskey', 0)`, w.sam.id);
  await w.run(`INSERT INTO backup_storage (id, host, region, bucket, keys_sealed, team_ids, my_locker, set_by, saved_at, next_at, run_id, run_started_at, room, parts, last_backup)
     VALUES ('storage', 's3.example.test', 'eu', 'copies', 'sealed', ?, 1, ?, 1, 2, 'run-1', 3, 100, '[{"bytes":7335,"notes":7335,"links":7335}]', '{"at":4,"notes":7334,"bytes":7334}')`, JSON.stringify([w.team, OTHER]), w.admin.id);
  // So that no list among the settings is empty.
  await w.run(`INSERT INTO app_use (user_id, app, last_used_at) VALUES (?, 'claude.ai', 5)`, w.sam.id);
  await w.run(`INSERT INTO log_streams (id, kind, name, host, target_sealed, last_ok_at, failing_since, last_error, created_by, created_at) VALUES ('stream', 'generic', 'Collector', 'collect.example.test', 'zzsealed', 1, 2, '{"code":"refused","status":403}', ?, 1)`, w.admin.id);
  await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES ('group', 'Everybody', ?, 1)`, w.team);
  await w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('NETWORKS', ?, '', 0)`, JSON.stringify({ on: false, list: [{ range: "203.0.113.0/24", note: "Office" }] }));
  for (const key of ["ACCESS_LOG", "ACCESS_LOG_WORDS"]) await w.run(`INSERT OR REPLACE INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, 'on', '', 0)`, key);
}
/** An answer with only its fields, each list by the fields its items have together. */
const both = (a: any, b: any): any => a === undefined || a === "null" ? b : b === undefined || b === "null" ? a : typeof a === "object" && typeof b === "object" ? Array.isArray(a) ? [both(a[0], b[0])].filter((item) => item !== undefined)
  : Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].sort().map((key) => [key, both(a[key], b[key])])) : a;
const fields = (value: any): any => Array.isArray(value) ? (value.length ? [value.map(fields).reduce(both)] : [])
  : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, fields(inner)])) : typeof value === "object" ? "null" : typeof value;

describe("what is in an answer", () => {
  it.each(["auditor", "people"])("no read of an %s names what is private", async (role) => {
    await w.close();
    await build(role);
    await plant();
    const mine = { "GET /siem/download": FILE() } as Record<string, string>;
    const opened: string[] = [];
    for (const route of [...ROUTE_NEEDS.keys()].filter((r) => r.startsWith("GET "))) {
      for (const query of ["", "?id=zz-private-id", "?id=zz-finance-id"]) {
        if (query && mine[route]) continue;
        const { status, body } = await get(mine[route] ?? pathOf(route) + query);
        // Some repeat the ID they were asked for.
        const text = (JSON.stringify(body) ?? "").replaceAll(query.slice(4) || "?", "?");
        for (const [what, word] of Object.entries(SECRET)) expect(names(text, word), `${route} names ${what}`).toBe(false);
        if (["logs", "settings.see", "people.see"].includes(ROUTE_NEEDS.get(route)!) || mine[route]) {
          for (const word of [TEAM_NOTE, TEAM_ID]) expect(text.includes(word), `${route} names ${word}`).toBe(false);
          if (status === 200 && !query) opened.push(route);
        }
      }
    }
    expect(opened.sort()).toEqual(role === "auditor" ? [...under("logs", "settings.see", "people.see"), "GET /siem/download"].sort() : ["GET /team/members"]);
  }, 60_000);

  it("the same words are in the owner's, so they were there to be found", async () => {
    await plant();
    const owner = JSON.stringify(await Promise.all(["/team/activity?limit=100", "/access-log", "/holds", "/backup-storage", FILE()].map((path) => get(path, w.admin))));
    for (const word of ["zzsearchwords", "zz-finance-id", "zzholdname", "zzholdreason", "zz-hold-id", "zzfamily", "zzpasskey", "zzkeyname", "zzappname", "zzunknown", "7331", "7332", "7333", "7334", "7335", "7336"]) expect(names(owner, word), word).toBe(true);
  });

  it("each has exactly these fields", async () => {
    await plant();
    const seen: Record<string, unknown> = {};
    for (const route of under("logs", "settings.see", "people.see")) seen[route.slice(4)] = fields((await get(pathOf(route))).body);
    expect(Object.keys((await get("/sign-in/codes")).body.settings).sort(), "GET /sign-in/codes").toEqual(["admins", "can_change", "failed_at", "mail_ready", "only_sso"]);
    expect(seen).toMatchInlineSnapshot(`
      {
        "/access-log": {
          "events": [
            {
              "action": "string",
              "app": "string",
              "at": "number",
              "channel": "string",
              "count": "number",
              "id": "number",
              "lockers": [
                {
                  "id": "string",
                  "name": "string",
                },
              ],
              "my_locker": "boolean",
              "notes": [],
              "person": {
                "id": "string",
                "name": "string",
              },
              "words": "null",
            },
          ],
          "next": "null",
          "ok": "boolean",
        },
        "/app-rules": {
          "apps": [
            {
              "app": "string",
              "kind": "string",
              "last_used_at": "number",
              "name": "string",
              "people": "number",
              "rule": "string",
            },
          ],
          "can_change": "boolean",
          "ok": "boolean",
        },
        "/backup-storage": {
          "bucket": "string",
          "encrypted": "null",
          "every": "string",
          "folder": "string",
          "host": "string",
          "last": {
            "at": "number",
          },
          "lockers": [
            {
              "id": "string",
              "name": "string",
            },
          ],
          "missed": "number",
          "my_locker": "boolean",
          "next_at": "number",
          "ok": "boolean",
          "on": "boolean",
          "other_lockers": "number",
          "problem": "null",
          "region": "string",
          "running": {
            "started_at": "number",
          },
          "saved_at": "number",
        },
        "/error-reports": {
          "host": "null",
          "ok": "boolean",
          "on": "boolean",
          "problem": "null",
          "source": "string",
          "updatedAt": "null",
        },
        "/holds": {
          "can_change": "boolean",
          "ok": "boolean",
          "open": "number",
        },
        "/networks": {
          "address": "null",
          "can_change": "boolean",
          "max": "number",
          "networks": [
            {
              "note": "string",
              "range": "string",
            },
          ],
          "off_by_cloudflare": "boolean",
          "ok": "boolean",
          "on": "boolean",
          "suggested": "null",
        },
        "/notifications/email": {
          "missing": {
            "cloudflare": "string",
            "resend": "string",
            "smtp2go": "string",
          },
          "ok": "boolean",
        },
        "/retention": {
          "can_change": "boolean",
          "lockers": [
            {
              "days": "null",
              "id": "string",
              "name": "string",
              "starts_at": "null",
            },
          ],
          "max_days": "number",
          "min_days": "number",
          "ok": "boolean",
          "per_night": "number",
          "wait_days": "number",
        },
        "/settings/scim": {
          "mayChange": "boolean",
          "ok": "boolean",
          "token": "null",
        },
        "/settings/scim/groups": {
          "groups": [
            {
              "admins": [],
              "id": "string",
              "locker": {
                "id": "string",
                "name": "string",
              },
              "name": "string",
              "people": "number",
              "placed": "number",
              "role": "string",
              "syncedAt": "number",
            },
          ],
          "mayChange": "boolean",
          "ok": "boolean",
          "waiting": [],
        },
        "/settings/secrets": {
          "keyMissing": "boolean",
          "ok": "boolean",
          "onlyWayIn": "null",
          "settings": [
            {
              "name": "string",
              "source": "string",
              "updatedAt": "null",
              "updatedBy": "null",
            },
          ],
        },
        "/siem/streams": {
          "can_change": "boolean",
          "max": "number",
          "ok": "boolean",
          "streams": [
            {
              "created_at": "number",
              "enabled": "boolean",
              "error": {
                "code": "string",
                "status": "number",
              },
              "failing_since": "number",
              "host": "string",
              "id": "string",
              "kind": "string",
              "last_ok_at": "number",
              "name": "string",
            },
          ],
        },
        "/sign-in/methods": {
          "admins_may": "boolean",
          "code": {
            "only_way": "number",
          },
          "google": {
            "on": "boolean",
            "only_way": "number",
            "set_up": "boolean",
          },
          "may": "null",
          "ok": "boolean",
          "passkey": {
            "on": "boolean",
            "only_way": "number",
          },
          "rules": {
            "email": "boolean",
            "google": "boolean",
            "google_domains": [],
            "passkey": "boolean",
          },
          "sso": {
            "on": "boolean",
            "only_way": "number",
            "set_up": "boolean",
          },
          "token": {
            "only_way": "number",
          },
        },
        "/team/activity": {
          "events": [
            {
              "actor": "string",
              "at": "number",
              "detail": {
                "intoName": "string",
                "kind": "string",
                "name": "string",
                "provider": "string",
                "skill": "string",
                "teamId": "string",
                "version": "number",
              },
              "entryId": "null",
              "event": "string",
              "kind": "string",
              "locker": "string",
              "subject": "string",
              "title": "null",
            },
          ],
          "limit": "number",
          "offset": "number",
          "ok": "boolean",
        },
        "/team/members": {
          "googleSignIn": "boolean",
          "members": [
            {
              "email": "null",
              "emailConfirmed": "boolean",
              "lastUsedAt": "number",
              "name": "string",
              "passkeys": "number",
              "role": "string",
              "seen": "boolean",
              "signIn": {
                "label": "null",
                "linked": "boolean",
                "linkedAt": "number",
              },
              "suspended": "boolean",
              "userId": "string",
            },
          ],
          "ok": "boolean",
          "ownerId": "string",
          "singleSignOn": "boolean",
          "you": "string",
        },
        "/warnings": {
          "access_log": "boolean",
          "can_change": "boolean",
          "kinds": [
            {
              "kind": "string",
              "on": "boolean",
            },
          ],
          "ok": "boolean",
          "on": "boolean",
        },
      }
    `);
    const file = (await get(FILE())).body.trim().split("\n").map((l: string) => JSON.parse(l));
    expect(fields(file)).toMatchInlineSnapshot(`
      [
        {
          "actor": {
            "id": "string",
            "name": "string",
          },
          "app": "string",
          "at": "string",
          "detail": {
            "channel": "string",
            "count": "number",
            "intoName": "string",
            "kind": "string",
            "lockers": [
              {
                "id": "string",
                "name": "string",
              },
            ],
            "name": "string",
            "provider": "string",
            "skill": "string",
            "teamId": "string",
            "version": "number",
          },
          "event": "string",
          "id": "string",
          "locker": {
            "id": "string",
            "name": "string",
          },
          "source": "string",
          "subject": {
            "id": "string",
            "name": "string",
          },
        },
      ]
    `);
  });
});

describe("the activity", () => {
  const events = async (who = aud, query = "") => (await get(`/team/activity?limit=100${query}`, who)).body.events as any[];

  it("is that of every shared locker, by its name, and of notes only that something was done where they are", async () => {
    await plant();
    const seen = await events();
    expect(seen.filter((e) => e.event === "skill_published").map((e) => [e.locker, e.detail])).toEqual([[w.team === OTHER ? "" : expect.any(String), { teamId: w.team, skill: "House style", version: 1 }], ["Finance", { teamId: OTHER, version: 2 }]]);
    expect(seen.filter((e) => e.kind === "entry")).toEqual([{ at: expect.any(Number), kind: "entry", event: "shared", actor: "Sam Cole", subject: null, entryId: null, title: null, locker: expect.any(String), detail: {} }]);
    expect(seen.filter((e) => e.event === "locker_merged").map((e) => e.detail)).toEqual([{ name: "Finance", intoName: "Company" }]);
    expect(seen.filter((e) => e.event === "odd_activity").map((e) => [e.subject, e.detail])).toEqual(["export", "deleting", "reading"].map((kind) => ["Sam Cole", { kind }]));
    // An admin who is in one locker reads of that one.
    expect((await events(ada)).some((e) => e.detail?.teamId === OTHER)).toBe(false);
  });

  it("keeps the number of a warning that counts no notes", async () => {
    for (const kind of ["new_access", "failed_sign_ins"]) await line("odd_activity", { kind, count: 51 });
    expect((await events()).filter((e) => e.event === "odd_activity").map((e) => e.detail)).toEqual([{ kind: "failed_sign_ins", count: 51 }, { kind: "new_access", count: 51 }]);
  });

  it("goes on page by page without a gap, however many lines are left out in between", async () => {
    const at = Date.now();
    for (let i = 0; i < 9; i++) { await line("setting_saved", { name: `S${i}` }, "", "", at + i); await line("hold_started", {}, "", "", at + i); await line("family_marked", {}, "", "", at + i); }
    const pages = [];
    for (let offset = 0; offset < 12; offset += 3) pages.push(...(await get(`/team/activity?limit=3&offset=${offset}`)).body.events);
    expect(pages.filter((e) => e.event === "setting_saved").map((e) => e.detail.name)).toEqual(["S8", "S7", "S6", "S5", "S4", "S3", "S2", "S1", "S0"]);
  });

  it("shows nothing of a note from before it came to a locker they are in, or of one with the same ID that is gone", async () => {
    await w.seed(w.sam, w.team, { id: "moved" });
    await noteLine("moved", "insight_confirmed"); await noteLine("moved", "shared", { workspaceId: w.team, fromWorkspaceId: OTHER });
    await w.seed(w.sam, w.team, { id: "again" });
    await noteLine("again", "insight_confirmed"); await noteLine("again", "purged");
    expect((await events()).filter((e) => e.kind === "entry").map((e) => [e.event, e.detail])).toEqual([["shared", {}]]);
    const file = (await get(FILE())).body.trim().split("\n").map((l: string) => JSON.parse(l)).filter((e: any) => e.source === "note");
    expect(file.map((e: any) => [e.event, e.subject, e.detail])).toEqual([["shared", null, {}]]);
  });

  it("shows nothing of a note that has left for a place they cannot read", async () => {
    for (const [id, to] of [["left", OTHER], ["taken", w.sam.personal]]) {
      await w.seed(w.sam, to, { id });
      await noteLine(id, "insight_confirmed"); await noteLine(id, to === OTHER ? "shared" : "unshared", { workspaceId: to, fromWorkspaceId: w.team });
    }
    expect((await events()).filter((e) => e.kind === "entry")).toEqual([]);
    expect((await get(FILE())).body).not.toContain('"source":"note"');
  });

  it("shows no line of a My Locker, also once that is gone, and those of a shared locker that is gone", async () => {
    await line("sensitive_saved_anyway", { teamId: w.sam.personal, kind: "card" }, w.sam.personal);
    await line("sensitive_saved_anyway", { teamId: "ws-was-private", kind: "card" }, "ws-was-private");
    await line("team_deleted", { name: "Old team" }, "ws-was-shared");
    await line("sensitive_saved_anyway", { teamId: OTHER, kind: "card" }, OTHER);
    const want = [["sensitive_saved_anyway", "Finance", { teamId: OTHER, kind: "card" }], ["team_deleted", null, { name: "Old team" }]];
    const LOOKS = ["logs_opened", "activity_downloaded"];
    expect((await events()).filter((e) => !LOOKS.includes(e.event)).map((e) => [e.event, e.locker, e.detail])).toEqual(want);
    const file = (await get(FILE())).body.trim().split("\n").map((l: string) => JSON.parse(l)).filter((e: any) => !LOOKS.includes(e.event));
    expect(file.map((e: any) => [e.event, e.locker?.name ?? null, e.detail]).reverse()).toEqual(want);
  });

  it("names no locker of a note line when they are not in it", async () => {
    await w.seed(w.sam, w.team, { id: "away" });
    await noteLine("away", "unshared", { workspaceId: w.team, fromWorkspaceId: OTHER });
    expect((await events()).filter((e) => e.kind === "entry").every((e) => e.locker !== "Finance")).toBe(true);
  });

  it("has a decision for each event there is", () => {
    const hidden: AdminEventName[] = ["hold_started", "hold_ended", "family_marked", "family_answered", "family_own_locker_set", "family_locker_opened", "family_note_changed", "family_app_disconnected"];
    for (const event of hidden) expect(AUDITOR_EVENTS).not.toContain(event);
    for (const event of ["constructor", "toString", "project_created", "own_skill_published"]) expect(AUDITOR_EVENTS).not.toContain(event);
    expect(AUDITOR_EVENTS).toContain("logs_opened");
  });
});

describe("reads and searches", () => {
  it("are all there, and the number leaves out what is in a My Locker", async () => {
    await plant();
    const name = (await w.row(`SELECT name FROM workspaces WHERE id = ?`, w.team)).name;
    const { body } = await get("/access-log");
    expect(body.events.map((e: any) => [e.lockers.map((l: any) => l.name), e.my_locker, e.count, e.notes, e.words])).toEqual([
      [["Finance"], false, 1, [], null], [["Finance"], true, null, [], null], [[name], true, 1, [], null], [[], true, null, [], null], [[], true, null, [], null],
    ]);
    const page = (await get("/access-log?limit=2")).body;
    expect((await get(`/access-log?limit=2&before=${page.next}`)).body.events.map((e: any) => e.id)).toEqual(body.events.slice(2, 4).map((e: any) => e.id));
    const file = (await get(FILE())).body.trim().split("\n").map((l: string) => JSON.parse(l)).filter((e: any) => e.source === "access");
    expect(file.map((e: any) => e.detail.count ?? null)).toEqual([null, null, 1, null, 1]);
  });
});

const familyStarts = () => w.run(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('LOCKER_WORDS', 'family', '', 0)`);

describe("the download", () => {
  it("is logged each time, also as CSV, and is the owner's and theirs only", async () => {
    for (const format of ["csv", "jsonl"]) expect((await get(`${FILE()}&format=${format}`)).status).toBe(200);
    expect((await lines("activity_downloaded")).map((l) => [l.by, JSON.parse(l.payload).format])).toEqual([[aud.id, "csv"], [aud.id, "jsonl"]]);
    for (const who of [ada, w.sam]) expect((await get(FILE(), who)).status).toBe(404);
    expect((await w.rest(aud, "GET", FILE())).status).toBe(404);
    expect(await lines("activity_downloaded")).toHaveLength(2);
    expect((await get(FILE(), w.admin)).status).toBe(200);
  });

  it("leaves out the same lines when it is asked for from a place in it", async () => {
    await plant();
    await new Promise((done) => setTimeout(done, 5)); // the file ends just before now, and these lines are from now
    const day = Date.parse(today());
    for (const kind of ["admin", "note", "access"]) for (const format of ["jsonl", "csv"]) {
      const text = String((await get(`${FILE()}&format=${format}&after=${kind}.${day}.0.${Date.now()}`)).body);
      expect(text).toMatch(kind === "admin" ? /skill_published/ : /access/);
      expect(Object.entries(SECRET).filter(([, word]) => names(text, word)).map(([what]) => what), kind).toEqual([]);
    }
  });

  it("is the same shorter file when it is asked for from a place in it", async () => {
    const day = Date.parse(today());
    const now = Date.now();
    const rest = `${FILE()}&after=admin.${day}.0.${now}`;
    await w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) VALUES ('one', '', '', '', 'setting_saved', '{"name":"S"}', ?)`, now - 1);
    const ids = async (path: string) => String((await get(path)).body).split("\n").filter((l: string) => l && !l.includes("activity_downloaded")).map((l: string) => JSON.parse(l).id);
    expect(await ids(rest)).toContain("admin:one");
    expect(await ids(rest)).toEqual(await ids(FILE()));
    for (const who of [ada, w.sam]) expect((await get(rest, who)).status).toBe(404);
  });

  it.each([
    ["the role ends", () => w.run(`UPDATE users SET role = 'member' WHERE id = ?`, aud.id)], ["a family starts to use this", () => familyStarts()],
  ])("breaks off when %s while it is made", async (_, change) => {
    const now = Date.now();
    await w.run(`INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
      WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 5000) SELECT 'many-' || i, '', '', '', 'setting_saved', json_object('name', 'S' || i), ? FROM c`, now - 1000);
    await get("/team/me");
    const cookie = (await createSession(w.env, aud.id, "oidc"))!.cookie.split(";")[0];
    const res = await worker.fetch(new Request(`http://localhost${FILE()}`, { headers: { Cookie: cookie, "X-SB-Session": "1", Origin: "http://localhost" } }), w.env, w.ctx);
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let text = new TextDecoder().decode((await reader.read()).value);
    await change();
    await expect((async () => { for (;;) { const { done, value } = await reader.read(); if (done) return; text += new TextDecoder().decode(value); } })()).rejects.toThrow();
    expect(text).toContain('"S1"');
    expect(text).not.toContain('"S5000"');
  });
});

describe("the line that says somebody looked", () => {
  it("is one a day for each Auditor, whichever log they open, and none for anybody else", async () => {
    for (const path of ["/team/activity", "/access-log", "/team/activity?offset=50", "/access-log"]) expect((await get(path)).status).toBe(200);
    for (const who of [w.admin, ada, w.sam]) for (const path of ["/team/activity", "/access-log"]) await get(path, who);
    expect(await lines()).toEqual([{ by: aud.id, payload: "{}" }]);
    const eve = await w.person("Eve");
    await w.run(`UPDATE users SET role = 'auditor' WHERE id = ?`, eve.id);
    await get("/access-log", eve);
    expect((await lines()).map((l) => l.by)).toEqual([aud.id, eve.id]);
    await w.run(`UPDATE admin_events SET created_at = created_at - 86400000 WHERE event = 'logs_opened'`);
    await get("/team/activity");
    expect(await lines()).toHaveLength(3);
    // The owner and an admin read it.
    for (const who of [w.admin, ada]) expect((await get("/team/activity", who)).body.events.filter((e: any) => e.event === "logs_opened").map((e: any) => e.actor)).toContain("Aud");
  });

  it.each([
    ["the role has ended", () => w.run(`UPDATE users SET role = 'member' WHERE id = ?`, aud.id)], ["a family uses this", () => familyStarts()],
  ])("is not written once %s", async (_, change) => {
    await change();
    await noteLogsOpened(w.env, { userId: aud.id, orgRole: "auditor" });
    expect(await lines()).toEqual([]);
  });

  it("is not written for a question that is refused, and without it there is no answer", async () => {
    for (const path of ["/team/activity?limit=x", "/access-log?limit=0"]) expect((await get(path)).status).toBe(400);
    expect(await lines()).toEqual([]);
    await w.run(`CREATE TRIGGER no_line BEFORE INSERT ON admin_events BEGIN SELECT RAISE(ABORT, 'full'); END`);
    for (const path of ["/team/activity", "/access-log"]) await expect(get(path), path).rejects.toThrow();
  });
});

describe("the People list", () => {
  it("is one answer for both roles, and only a People manager gets what they may do and only an Auditor who the owner is", async () => {
    const [auditor, person] = [(await get("/team/members")).body, async () => Object.keys((await get("/team/members")).body.members.find((m: any) => m.userId === w.sam.id))];
    const fields = await person();
    await w.run(`UPDATE users SET role = 'people' WHERE id = ?`, aud.id);
    const manager = (await get("/team/members")).body;
    expect([auditor.ownerId, "ownerId" in manager]).toEqual([w.admin.id, false]);
    expect(await person()).toEqual([...fields, "may", "fromDirectory"]);
  });

  it("has who is here and how they sign in, and not how much they keep to themselves", async () => {
    await w.seed(w.sam); await w.seed(w.sam);
    await w.run(`UPDATE users SET email = 'sam@example.test' WHERE id = ?`, w.sam.id);
    const { body } = await get("/team/members");
    expect(body.members.find((m: any) => m.userId === w.sam.id)).toEqual({
      userId: w.sam.id, name: "Sam Cole", email: "sam@example.test", emailConfirmed: false, role: "member", suspended: false, lastUsedAt: null, seen: false, passkeys: 0, signIn: { linked: false, label: null, linkedAt: null },
    });
    expect((await get("/team/members", ada)).body.members.find((m: any) => m.userId === w.sam.id).privateEntries).toBe(2);
  });
});

/** Runs `then` right after the first statement that fits has been answered, as when somebody else's request comes in between. */
function justAfter(fits: (sql: string) => boolean, then: () => Promise<unknown>) {
  const db = w.env.DB as any, prepare = db.prepare.bind(db);
  let done = false;
  db.prepare = (sql: string) => {
    const wrap = (statement: any): any => new Proxy(statement, { get(target, key) {
      const value = target[key];
      if (typeof value !== "function") return value;
      if (key === "bind") return (...args: unknown[]) => wrap(value.apply(target, args));
      if (!["first", "all", "run"].includes(String(key))) return value.bind(target);
      return async (...args: unknown[]) => {
        const answer = await value.apply(target, args);
        if (!done) { done = true; await then(); }
        return answer;
      };
    } });
    return !done && fits(sql) ? wrap(prepare(sql)) : prepare(sql);
  };
  return () => { db.prepare = prepare; return done; };
}
const end = (role = "member") => () => w.env.DB.prepare(`UPDATE users SET role = ? WHERE id = ?`).bind(role, aud.id).run();
const IDENTITY = (sql: string) => sql.includes("FROM sessions") && sql.includes("users");

describe("a role that ends between the check and the read", () => {
  const routes = [...new Set([...under("logs", "settings.see", "people.see"), ...ALSO_ASKS.keys()])].filter((route) => route.startsWith("GET "));
  it.each(routes)("%s answers as to a member", async (route) => {
    await plant();
    const path = route === "GET /siem/download" ? FILE() : pathOf(route);
    await w.signedIn(aud, "GET", "/health");
    const asRole = await get(path);
    const over = justAfter(IDENTITY, end());
    const answer = await get(path);
    expect(over()).toBe(true);
    expect((await w.row(`SELECT role FROM users WHERE id = ?`, aud.id)).role).toBe("member");
    expect(answer).toEqual(await get(path));
    if (!["locker", "self"].includes(ROUTE_NEEDS.get(route)!)) { expect(asRole.status).toBe(200); expect([403, 404]).toContain(answer.status); }
  });

  /** Runs `change` right before the page of a file that has the lines of notes. */
  const beforeNotes = (change: () => Promise<unknown>) => {
    const db = w.env.DB as any, batch = db.batch;
    let done = false;
    db.batch = async (list: { sourceSql?(): string }[]) => {
      if (list.some((s) => /FROM entry_events/.test(s.sourceSql?.() ?? ""))) { db.batch = batch; done = true; await change(); }
      return batch.call(db, list);
    };
    return () => done;
  };

  it.each([
    ["removed, with their locker not kept", () => w.rest(w.admin, "POST", "/team/members/remove", { id: aud.id })],
    ["suspended", () => w.rest(w.admin, "POST", "/team/members/suspend", { id: aud.id, suspended: true })],
    ["made a member", end()],
  ])("a file that is being made breaks off when they are %s", async (_what, change) => {
    await plant();
    const changed = beforeNotes(change);
    await expect(get(FILE())).rejects.toThrow("The role ended");
    expect(changed()).toBe(true);
  });

  it("a file that is being made has no notes of a locker they are taken out of meanwhile", async () => {
    await plant();
    const notes = async () => ((await get(FILE())).body as string).trim().split("\n").map((l) => JSON.parse(l)).filter((l) => l.source === "note").length;
    expect(await notes()).toBeGreaterThan(0);
    const changed = beforeNotes(() => w.run(`DELETE FROM memberships WHERE user_id = ? AND workspace_id = ?`, aud.id, w.team));
    expect(await notes()).toBe(0);
    expect(changed()).toBe(true);
  });

  it("the People list answers a People manager as a member too", async () => {
    await w.run(`UPDATE users SET role = 'people' WHERE id = ?`, aud.id);
    expect((await get("/team/members")).body.members[0]).toHaveProperty("may");
    const over = justAfter(IDENTITY, end());
    expect((await get("/team/members")).status).toBe(403);
    expect(over()).toBe(true);
  });

  it("answers an Auditor who was made an admin meanwhile as an admin, and one who was suspended not at all", async () => {
    await get("/holds");
    let over = justAfter(IDENTITY, end("admin"));
    expect((await get("/holds")).body).toHaveProperty("holds");
    over();
    await end("auditor")();
    over = justAfter(IDENTITY, () => w.env.DB.prepare(`UPDATE users SET suspended = 1 WHERE id = ?`).bind(aud.id).run());
    expect((await get("/holds")).status).toBe(401);
    over();
  });

  it("asks nothing more of anybody without a role, and nothing where a role gives nothing", async () => {
    const asked = async (who: { id: string }, path: string) => {
      await get(path, who);
      const db = w.env.DB as any, prepare = db.prepare; let times = 0;
      db.prepare = function (sql: string) { if (IDENTITY(sql)) times++; return prepare.call(this, sql); };
      await get(path, who);
      db.prepare = prepare;
      return times;
    };
    const once = await asked(ada, "/holds");
    expect(await asked(aud, "/holds")).toBeGreaterThan(once);
    for (const [who, path] of [[ada, "/team/activity"], [w.sam, "/lockers"], [w.sam, "/count"], [aud, "/count"]] as const) expect(await asked(who, path), path).toBe(once);
  });
});

/** Every row and key as they are, with what is new each time written as a word. `role` is the one thing the twins differ in. */
async function everything(me: Person) {
  const tables = (await w.rows<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name`)).map((t) => t.name).filter((t) => !["sessions", "user_identities"].includes(t));
  const dump: unknown[] = [];
  for (const table of tables) dump.push(...(await w.rows(`SELECT * FROM ${table}`)).map((row) => [table, table === "users" ? { ...row, role: row.id === me.id ? "" : row.role, last_used_at: 0 } : row]));
  const kv = w.env.OAUTH_KV as any;
  dump.push(...await Promise.all((await kv.list()).keys.map(async ({ name }: { name: string }) => ["kv", name, await kv.get(name)])));
  return dump.map((row) => plain(row, me)).sort();
}
const plain = (value: unknown, me: Person) => JSON.stringify(value).replaceAll(me.id, "ME").replaceAll(me.personal, "MINE").replaceAll(me.token, "TOKEN")
  .replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{64}|[0-9a-f]{32}/g, "ID").replace(/ID:[0-9a-f]{8}:/g, "ID:").replace(/[\w-]{43,}/g, "RANDOM").replace(/\b1[5-9]\d{11}\b|\d{4}-\d\d-\d\dT[\d:.]+Z/g, "TIME");

/** Bodies that would do something for somebody who may. The rest get an empty one. */
const BODIES = (): Record<string, unknown> => ({
  "POST /team/members/role": { id: aud.id, role: "admin" }, "POST /team/members": { name: "New", email: "new@x.test", role: "member" }, "POST /team/members/suspend": { id: w.sam.id, suspended: true },
  "POST /team/members/remove": { id: w.sam.id }, "POST /team/members/invite": { id: w.sam.id }, "POST /team/members/token": { id: w.sam.id }, "POST /team/members/unlink": { id: w.sam.id },
  "POST /team/profile": { id: w.sam.id, name: "Changed", email: "changed@example.test" }, "POST /team/workspaces": { name: "New locker" }, "POST /team/lockers/join": { id: OTHER, workspaceId: OTHER, teamId: OTHER },
  "POST /team/workspaces/members": { teamId: OTHER, workspaceId: OTHER, id: aud.id, userId: aud.id }, "POST /team/workspaces/members/role": { teamId: w.team, workspaceId: w.team, id: aud.id, userId: aud.id, role: "owner" },
  "POST /team/workspaces/mode": { teamId: w.team, workspaceId: w.team, mode: "open" }, "POST /team/workspaces/rename": { teamId: w.team, workspaceId: w.team, name: "Changed" }, "POST /team/delete": { teamId: OTHER, id: OTHER },
  "POST /lockers/switch": { which: "teams", on: false }, "PATCH /config": { CLASSIFY: "off", REQUIRE_SSO: "on" }, "POST /holds": { name: "Hold", reason: "Reason", scope: "all" }, "POST /holds/:id/end": {},
  "PATCH /warnings": { on: true }, "PUT /networks": { on: true, networks: [{ range: "203.0.113.0/24" }] }, "POST /retention": { id: w.team, teamId: w.team, days: 30 }, "PUT /app-rules": { app: "claude.ai", rule: "off" },
  "POST /siem/streams": { kind: "generic", url: "https://collect.example.test/in" }, "PUT /sign-in/codes": { value: "on", on: true }, "POST /export-tokens": { name: "Export", teamIds: [w.team] },
  "POST /export-tokens/revoke": { id: "zz" }, "POST /script-keys/revoke": { id: "hers" }, "POST /family/me/answer": { yes: true }, "PUT /backup-storage": { endpoint: "https://s3.example.test", bucket: "b" },
  "POST /capture": { content: "A note of mine" }, "POST /recall": { query: "zzprivatenote", synthesize: false }, "POST /forget": { id: "zz-finance-id" }, "POST /update": { id: "zz-finance-id", content: "Changed" }, "POST /share": { id: "zz-private-id", workspaceId: w.team },
  "POST /leavers/settings": { on: true }, "POST /leavers/share": { id: w.sam.id }, "POST /moves": { from: OTHER, to: w.team },
});

describe("what is not a read", () => {
  it.each([...ROUTE_NEEDS.keys()].filter((route) => !route.startsWith("GET ")))("%s is answered as to a member, and changes no more", async (route) => {
    const twins = [];
    for (const role of ["auditor", "member"]) {
      await w.close();
      await build(role);
      await plant();
      await w.run(`INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, scopes, locker, expires_at) VALUES ('hers', 'zzkeyname', 'h', '[]', ?, 0, 'read', 'all', 9999999999999)`, w.sam.id);
      await get("/team/me");
      const before = await everything(aud);
      const answer = await w.signedIn(aud, route.split(" ")[0], pathOf(route), BODIES()[route] ?? {});
      const after = await everything(aud);
      twins.push({ answer: plain(answer, aud), after });
      if (!["locker", "self", "public", "sync"].includes(ROUTE_NEEDS.get(route)!)) { expect([401, 403, 404]).toContain(answer.status); expect(after).toEqual(before); }
    }
    expect(twins[0]).toEqual(twins[1]);
  }, 30_000);

  it.each(["auditor", "people"])("a search in the body finds an %s only what a member finds", async (role) => {
    await w.close();
    await build(role);
    await plant();
    for (const send of [w.signedIn, w.rest]) {
      const found = async (query: string) => (await send(aud, "POST", "/recall", { query, synthesize: false })).body.results.map((r: any) => r.id);
      expect(await found(TEAM_NOTE)).toEqual([TEAM_ID]); // of a locker they are in
      for (const query of ["zzprivatenote", "zzfinancenote", "zzsearchwords"]) expect(await found(query), query).toEqual([]);
    }
  });

  it("no rule of signing in is changed or taken back", async () => {
    await get("/team/me");
    const before = await everything(aud);
    for (const key of Object.keys(SIGN_IN_DEFAULTS)) {
      expect((await w.signedIn(aud, "PATCH", "/config", { [key]: key === "MAX_SIGN_IN_AGE_DAYS" ? 7 : "on" })).status, key).toBe(403);
      expect((await w.signedIn(aud, "DELETE", `/config/${key}`)).status, key).toBe(403);
    }
    expect(await everything(aud)).toEqual(before);
  });
});

describe("any other way in", () => {
  it("a token or a connected app of theirs has no role", async () => {
    for (const identity of [await resolveIdentityFromToken(aud.token, w.env), await resolveIdentityByUserId(w.env, aud.id)]) {
      expect(identity!.userId).toBe(aud.id);
      expect(identity!.orgRole).toBeUndefined();
      for (const permission of ["logs", "settings.see", "people.see"] as const) expect(can(identity!, permission)).toBe(false);
    }
    for (const route of under("logs", "settings.see", "people.see")) expect([403, 404], route).toContain((await w.rest(aud, "GET", pathOf(route))).status);
  });

  it.each([...TOOL_NEEDS.keys()])("the tool %s answers as to a member", async (tool) => {
    const twins = [];
    for (const role of ["auditor", "member"]) {
      await w.close();
      await build(role);
      await plant();
      const args = { id: "zz-finance-id", from: "zz-finance-id", to: "zz-private-id", source_id: "zz-finance-id", target_id: TEAM_ID, query: "zzfinancenote", content: "Something new", name: "zzskill", status: "canonical", topic: "zzfinancenote", type: "relates_to", addition: "More", workspace: "company" };
      const { ok, text } = await w.mcp(aud, tool, args);
      for (const word of ["zzprivatenote", "zzholdname", "zzsearchwords", "zzownskill"]) expect(text).not.toContain(word);
      twins.push({ ok, text: plain(text, aud), after: await everything(aud) });
    }
    expect(twins[0]).toEqual(twins[1]);
  }, 30_000);
});
