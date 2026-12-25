/**
 * Everything 0.4.0 added for the owner, for admins or for parents, called by everybody else. The routes come from the source, so a
 * new one fails here until it says whose it is. Every call is a real one that works for whom it is meant: only the caller differs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("cloudflare:workers", () => ({ WorkerEntrypoint: class {} }));
import { saveOrganizationSettings } from "../../src/lib/organization-settings";
import { resetSettingsKeyCache } from "../../src/settings/secrets";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";
import { scanAllRoutes } from "../helpers/route-scan";

const TEAM = "ws-design";
const OTHER = "ws-field";
let w: ApprovalTeam;
let [ann, bo, kid, mum]: Person[] = [];
let ids: Record<string, string>;

type Who = "owner" | "admin" | "parent" | "mover" | "everybody";
type Call = [who: Who, path: string, body?: unknown];
const STORAGE = () => ({ endpoint: "s3.eu-central-003.example.com", region: "eu-central-003", bucket: "my-backups", folder: "b", key_id: "K", secret_key: "S", lockers: [w.team], my_locker: true, every: "day" });
const SPLUNK = { kind: "splunk", name: "Main", url: "https://splunk.example.com:8088", token: "11111111-2222-3333-4444-555555555555" };
const range = "from=2026-01-01&to=2026-01-02";
/** Whose each route is, and a request that works for them. "mover": an owner of both lockers, or the install's owner. */
const ROUTES: Record<string, () => Call> = {
  "GET /siem/streams": () => ["admin", "/siem/streams"], "POST /siem/streams": () => ["owner", "/siem/streams", SPLUNK], "PATCH /siem/streams/:id": () => ["owner", `/siem/streams/${ids.stream}`, { enabled: false }],
  "DELETE /siem/streams/:id": () => ["owner", `/siem/streams/${ids.stream}`], "POST /siem/streams/:id/test": () => ["owner", `/siem/streams/${ids.stream}/test`, {}], "GET /siem/download": () => ["owner", `/siem/download?${range}`],
  "GET /access-log": () => ["admin", "/access-log"],
  "GET /holds": () => ["admin", "/holds"], "POST /holds": () => ["owner", "/holds", { name: "n", reason: "r", scope: "all" }], "POST /holds/:id/end": () => ["owner", `/holds/${ids.hold}/end`, {}],
  "GET /retention": () => ["admin", "/retention"], "GET /retention/preview": () => ["owner", `/retention/preview?team=${TEAM}&days=30`], "POST /retention": () => ["owner", "/retention", { team: TEAM, days: 30 }],
  "GET /app-rules": () => ["admin", "/app-rules"], "PUT /app-rules": () => ["owner", "/app-rules", { app: "claude.ai", rule: "blocked" }],
  "GET /license": () => ["admin", "/license"], "PUT /license": () => ["admin", "/license", { license: "BL1.x" }],
  "GET /networks": () => ["admin", "/networks"], "PUT /networks": () => ["owner", "/networks", { on: false, networks: [{ range: "203.0.113.0/24", note: "x" }] }],
  "GET /warnings": () => ["admin", "/warnings"], "PATCH /warnings": () => ["owner", "/warnings", { on: true }],
  "GET /backup-storage": () => ["admin", "/backup-storage"], "PUT /backup-storage": () => ["owner", "/backup-storage", STORAGE()], "DELETE /backup-storage": () => ["owner", "/backup-storage"],
  "POST /backup-storage/test": () => ["owner", "/backup-storage/test"], "POST /backup-storage/run": () => ["owner", "/backup-storage/run"],
  "GET /error-reports": () => ["admin", "/error-reports"], "POST /error-reports/test": () => ["owner", "/error-reports/test"],
  "GET /settings/secrets": () => ["admin", "/settings/secrets"], "PUT /settings/secrets/*": () => ["owner", "/settings/secrets/SENTRY_DSN", { value: "https://abc@o1.ingest.sentry.io/2" }],
  "DELETE /settings/secrets/*": () => ["owner", "/settings/secrets/SENTRY_DSN"], "POST /settings/secrets/reset-key": () => ["owner", "/settings/secrets/reset-key", { confirm: true }],
  "GET /automatic-updates": () => ["everybody", "/automatic-updates"], "GET /automatic-updates/status": () => ["owner", "/automatic-updates/status"], "POST /automatic-updates/switch": () => ["owner", "/automatic-updates/switch", { on: true }],
  "POST /automatic-updates/copy": () => ["owner", "/automatic-updates/copy", { copy: "someone/brainlocker", added: true }],
  "GET /team/lockers/all": () => ["owner", "/team/lockers/all"], "POST /team/lockers/join": () => ["owner", "/team/lockers/join", { id: TEAM }],
  "POST /team/members/role": () => ["owner", "/team/members/role", { id: bo.id, role: "admin" }],
  "GET /team/members/removed": () => ["admin", "/team/members/removed"], "POST /team/members/erase": () => ["admin", "/team/members/erase", { id: ids.gone }],
  "GET /leavers": () => ["admin", "/leavers"], "POST /leavers/settings": () => ["owner", "/leavers/settings", { on: true }],
  ...Object.fromEntries(["GET /leavers/preview", "GET /leavers/undo", ...["share", "continue", "undo", "finish", "return", "delete"].map((a) => `POST /leavers/${a}`)]
    .map((r) => [r, () => ["admin", `${r.split(" ")[1]}?id=${ids.gone}&to=${TEAM}`, { id: ids.gone, to: TEAM, seen: "x" }] as Call])),
  "GET /moves": () => ["everybody", "/moves"], "GET /moves/preview": () => ["mover", `/moves/preview?from=${TEAM}&to=${OTHER}`], "POST /moves": () => ["mover", "/moves", { from: TEAM, to: OTHER, leave: [], seen: ids.seen }],
  ...Object.fromEntries(["GET /moves/undo", "POST /moves/continue", "POST /moves/undo", "POST /moves/finish"].map((r) => [r, () => ["mover", `${r.split(" ")[1]}?id=m1`, { id: "m1" }] as Call])),
  "GET /family/me": () => ["everybody", "/family/me"], "POST /family/me/answer": () => ["everybody", "/family/me/answer", { yes: true }], "POST /family/me/open": () => ["parent", "/family/me/open", { on: false }],
  "GET /family": () => ["parent", "/family"], "PUT /family/people/:id": () => ["owner", `/family/people/${kid.id}`, { as: "none" }],
  "GET /family/people/:id": () => ["parent", `/family/people/${kid.id}`],
  ...Object.fromEntries(["notes", "skills", "trash", "apps", "activity"].map((p) => [`GET /family/people/:id/${p}`, () => ["parent", `/family/people/${kid.id}/${p}`] as Call])),
  "GET /family/people/:id/notes/:item": () => ["parent", `/family/people/${kid.id}/notes/${ids.note}`], "PATCH /family/people/:id/notes/:item": () => ["parent", `/family/people/${kid.id}/notes/${ids.note}`, { content: "Changed", expected: undefined }],
  "DELETE /family/people/:id/notes/:item": () => ["parent", `/family/people/${kid.id}/notes/${ids.note}`],
  "GET /family/people/:id/notes/:item/versions": () => ["parent", `/family/people/${kid.id}/notes/${ids.note}/versions`], "GET /family/people/:id/notes/:item/versions/:seq": () => ["parent", `/family/people/${kid.id}/notes/${ids.note}/versions/1`],
  "POST /family/people/:id/notes/:item/versions/:seq/restore": () => ["parent", `/family/people/${kid.id}/notes/${ids.note}/versions/1/restore`, {}],
  "GET /family/people/:id/skills/:item": () => ["parent", `/family/people/${kid.id}/skills/${ids.skill}`], "POST /family/people/:id/trash/:item/restore": () => ["parent", `/family/people/${kid.id}/trash/${ids.trashed}/restore`, {}],
  "DELETE /family/people/:id/apps/:item": () => ["parent", `/family/people/${kid.id}/apps/none`],
  "GET /settings/scim": () => ["admin", "/settings/scim"], "POST /settings/scim": () => ["owner", "/settings/scim"], "DELETE /settings/scim": () => ["owner", "/settings/scim"],
  "GET /settings/scim/groups": () => ["admin", "/settings/scim/groups"], "PUT /settings/scim/groups/:id": () => ["owner", "/settings/scim/groups/g1", { locker: TEAM, role: "member" }], "POST /settings/scim/groups/confirm": () => ["owner", "/settings/scim/groups/confirm", { id: "nobody", seen: "[]" }], "DELETE /settings/scim/groups/:id/link": () => ["owner", "/settings/scim/groups/g2/link"],
  "POST /settings/sso/test": () => ["owner", "/settings/sso/test"], "POST /settings/email/test": () => ["owner", "/settings/email/test"],
};
const { scans } = scanAllRoutes();
const NEW = [...new Set(scans.flatMap((s) => (s.file.startsWith("../") && !s.file.includes("skills") ? s.routes : s.routes.filter((r) => /^\w+ \/(settings|automatic-updates)/.test(r)))))];

beforeEach(async () => {
  resetSettingsKeyCache();
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  w = await makeApprovalTeam();
  [ann, bo, kid, mum] = [await w.person("Ann"), await w.person("Bo"), await w.person("Kid"), await w.person("Mum")];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ann.id);
  for (const [id, name] of [[TEAM, "Design"], [OTHER, "Field"]]) await w.run(`INSERT INTO workspaces (id, kind, name, created_at, share_mode) VALUES (?, 'company', ?, ?, 'open')`, id, name, Date.now() + 1000);
  // Ann is in charge of one of the two lockers, so a merge is not hers either.
  for (const [who, team, role] of [[ann, TEAM, "owner"], [bo, TEAM, "member"], [bo, OTHER, "member"]] as const) await w.run(`INSERT INTO memberships (user_id, workspace_id, created_at, role) VALUES (?, ?, 0, ?)`, who.id, team, role);
  ids = { gone: "nobody" };
});
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); await w.close(); });

/** Everything stored, but for the time somebody was last here and the sessions the test makes. */
async function stored() {
  const tables = (await w.rows<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' AND name NOT IN ('sessions', 'user_identities', 'access_events')`)).map((t) => t.name);
  const dump: Record<string, unknown> = {};
  for (const t of tables) dump[t] = (await w.rows<any>(`SELECT * FROM ${t} ORDER BY 1`)).map(({ last_used_at: _, never_signed_in: __, ...r }) => r);
  return dump;
}
async function world(family: boolean) {
  (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }) };
  const owner = async (method: string, path: string, body?: unknown) => (await w.signedIn(w.admin, method, path, body)).body;
  ids.stream = (await owner("POST", "/siem/streams", SPLUNK)).stream.id;
  await owner("PUT", "/backup-storage", STORAGE());
  await owner("PUT", "/settings/secrets/SENTRY_DSN", { value: "https://abc@o1.ingest.sentry.io/2" });
  await w.run(`INSERT INTO holds (id, name, reason, scope, target_id, started_at, started_by) VALUES ('h1', 'n', 'r', 'person', 'u-none', 1, 'o')`);
  ids.hold = "h1";
  for (const [g, team] of [["g1", ""], ["g2", TEAM]]) await w.run(`INSERT INTO scim_groups (id, name, workspace_id, synced_at) VALUES (?, ?, ?, 1)`, g, g, team);
  if (!family) return;
  await w.family();
  await owner("PUT", `/family/people/${mum.id}`, { as: "parent" });
  await owner("PUT", `/family/people/${kid.id}`, { as: "child" });
  await w.signedIn(kid, "POST", "/family/me/answer", { yes: true });
  ids.note = (await w.rest(kid, "POST", "/capture", { content: "First words of the note" })).body.id;
  expect((await w.rest(kid, "POST", "/update", { id: ids.note, content: "Later words of the note" })).status).toBe(200);
  ids.trashed = (await w.rest(kid, "POST", "/capture", { content: "Something quite different, thrown away" })).body.id;
  await w.rest(kid, "POST", "/forget", { id: ids.trashed });
  ids.skill = "sk1";
  await w.run(`INSERT INTO skills (id, workspace_id, name, created_at, updated_at) VALUES ('sk1', ?, 'mine', 1, 1)`, kid.personal);
  await w.run(`INSERT INTO skill_versions (skill_id, number, description, text, hash, state, author_id, created_at) VALUES ('sk1', 1, 'How', 'Step', 'h', 'published', ?, 1)`, kid.id);
}
const session = (who: Person) => (method: string, path: string, body?: unknown) => w.signedIn(who, method, path, body);
const token = (who: Person) => (method: string, path: string, body?: unknown) => w.rest(who, method, path, body);

describe("what is the owner's, an admin's or a parent's", () => {
  it("covers every route there is", () => {
    expect(NEW.length).toBeGreaterThan(60);
    expect(NEW.filter((r) => !ROUTES[r])).toEqual([]);
    expect(Object.keys(ROUTES).filter((r) => !NEW.includes(r))).toEqual([]);
  });

  it.each([["an organization", false], ["a family", true]] as const)("answers nobody else, in %s, and changes nothing for them", async (_name, family) => {
    await world(family);
    const [member, memberToken, admin, adminToken] = [session(bo), token(bo), session(ann), token(ann)];
    const before = await stored();
    for (const [route, make] of Object.entries(ROUTES)) {
      const [who, path, body] = make();
      if (who === "everybody" || (route.includes("/family/people/:id/") && !family)) continue;
      const method = route.split(" ")[0];
      const send = method === "GET" || method === "DELETE" ? undefined : body ?? {};
      const callers = Object.entries({ member, memberToken, ...(who === "admin" ? {} : { admin, adminToken }), ...(who === "parent" && route !== "GET /family" ? { owner: session(w.admin), child: session(kid) } : { child: session(kid) }) });
      for (const [name, call] of callers) {
        const res = await call(method, path, send);
        expect([403, 404], `${name}: ${route} gave ${res.status} ${JSON.stringify(res.body)?.slice(0, 200)}`).toContain(res.status);
        // Whoever is not meant here does not learn that there is anything.
        if (who !== "mover" && !route.includes("/automatic-updates")) expect(res.body, `${name}: ${route}`).toBe("Not found");
      }
    }
    expect(await stored()).toEqual(before);
  });

  // These need a state of their own: leavers.test.ts and moves.test.ts.
  const reachable = Object.keys(ROUTES).filter((r) => r !== "POST /family/me/answer" && !/\/(leavers|moves)\/|POST \/moves/.test(r));
  it.each(reachable)("%s: gets past the door for whom it is meant, with the same request", async (route) => {
    await world(route.includes("/family"));
    const [who, path, body] = ROUTES[route]();
    const method = route.split(" ")[0];
    const person = { owner: w.admin, admin: ann, parent: mum, mover: w.admin, everybody: bo }[who];
    const res = await w.signedIn(person, method, path, method === "GET" || method === "DELETE" ? undefined : body ?? {});
    // A few then say what is missing (no email provider yet, nothing to reset). That is an answer nobody else gets.
    expect(res.status >= 500 || res.status === 401 || res.status === 403 || res.body === "Not found", `${res.status} ${JSON.stringify(res.body)}`).toBe(false);
  });
});
