/**
 * The scheduled backup. One run is one new folder in the bucket: numbered parts, each a file that Restore takes, then
 * manifest.json with the size, counts and SHA-256 of every part. Without the manifest a backup is not complete.
 *
 * A run goes on hour after hour from the place the last part ended. Every part is read together with the question whether
 * the owner may still read all of it: if not, the run waits, and never goes on with less. What a part was is recorded only
 * after the storage took it, so one that was sent twice has the same name, and the manifest has the last.
 *
 * With a backup key every file, the manifest too, is encrypted before it leaves (./encrypt.ts) and its name ends in .enc. The
 * key stays the same for a whole run: saving other settings ends the run.
 *
 * On the free plan Cloudflare ends a run after about 10 ms of its own work, and nothing is told. The only trace is a lease
 * that was never given back. So `room`, how many bytes one run may take, halves after that, and doubles after a run that
 * used all of it and ended well.
 */
import type { Env } from "../env";
import type { Identity } from "../lib/identity";
import { exportedEdge, exportedEntry, exportedTeams, exportPage, lastPage, type PageOf, type PageRow } from "../entries/export";
import { creatorActiveAdmin, creatorOnEveryTeam, exportTokenIdentity } from "../lib/export-tokens";
import { lockerClosedSql } from "../lib/lockers";
import type { ScopeClause } from "../lib/scope";
import { TeamAdminError } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { dashboardLink } from "../notify/link";
import { noticeStatements } from "../notify/outbox";
import { projectRowsOf } from "../projects/registry";
import { exportedSkills, exportSkillsStatements, type ExportSkill } from "../skills/backup";
import { ENCRYPTED, encryptFile, fileKey, type FileKey } from "./encrypt";
import { openKeys } from "./sealed";
import { problemOf, put, sha256, type Keys } from "./storage";

const DAY_MS = 24 * 3600_000;
export const EVERY_MS = { day: DAY_MS, week: 7 * DAY_MS };
/** Longer than Cloudflare lets a scheduled run live (15 minutes), and over before the next hour. */
const LEASE_MS = 20 * 60_000;
export const FIRST_ROOM = 512 * 1024;
const MIN_ROOM = 64 * 1024;
const MAX_ROOM = 12 * 1024 * 1024;
const MAX_PART = 2 * 1024 * 1024;
/** Four statements each, and ten in the part where the notes end and links, projects and skills follow: 40 in a run that writes them all, of the 50 D1 allows on the free plan. */
const MAX_PARTS_PER_RUN = 6;
const DEATHS_BEFORE_SAYING = 3;
const MISSED_BEFORE_TELLING = 2;
const ORDER: PageOf[] = ["entries", "edges", "projects", "skills"];

type Phase = PageOf | "manifest";
interface Row {
  host: string; region: string; bucket: string; folder: string; keys_sealed: string; team_ids: string; my_locker: number; every: keyof typeof EVERY_MS;
  next_at: number; run_id: string; run_started_at: number; phase: Phase; place: number; part_count: number; progress_at: number; room: number; grow: number;
  missed: number; told: number; my_id: string | null;
}
export interface Part { name: string; bytes: number; sha256: string; notes: number; links: number; projects: number; skills: number }

class Stopped extends Error { constructor(readonly code: string | null) { super("stopped"); } }

/** Takes the lease when there is something to do. While no storage is set this is the only statement, and changes nothing. */
async function claim(env: Env, now: number): Promise<Row | undefined> {
  const died = (then: string, otherwise: string) => `CASE WHEN lease_until IS NULL THEN ${otherwise} ELSE ${then} END`;
  const { results } = await env.DB.prepare(
    `UPDATE backup_storage SET lease_until = ?1, room = ${died(`MAX(${MIN_ROOM}, room / 2)`, "room")}, grow = ${died("0", "grow")}, deaths = ${died("deaths + 1", "deaths")},
            problem = CASE WHEN lease_until IS NOT NULL AND deaths + 1 >= ${DEATHS_BEFORE_SAYING} THEN 'stopped' ELSE problem END,
            problem_at = CASE WHEN lease_until IS NOT NULL AND deaths + 1 >= ${DEATHS_BEFORE_SAYING} THEN ?2 ELSE problem_at END
      WHERE (lease_until IS NULL OR lease_until <= ?2) AND (run_id <> '' OR next_at <= ?2)
      RETURNING host, region, bucket, folder, keys_sealed, team_ids, my_locker, every, next_at, run_id, run_started_at, phase, place,
            json_array_length(parts) AS part_count, progress_at, room, grow, missed, told,
            (SELECT m.workspace_id FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'personal' WHERE m.user_id = set_by) AS my_id`,
  ).bind(now + LEASE_MS, now).all<Row>();
  return results?.[0];
}

/** One write, only while the lease is still this run's. Else the settings were saved again or switched off, or another run took over: stop without a word. */
async function save(env: Env, lease: number, set: string, bindings: unknown[], also: D1PreparedStatement[] = []): Promise<void> {
  const results = await env.DB.batch([
    ...also, env.DB.prepare(`UPDATE backup_storage SET ${set} WHERE lease_until = ? RETURNING 1`).bind(...bindings, lease),
  ]);
  if (!results.at(-1)!.results?.length) throw new Stopped(null);
}

/**
 * When a time has come: a new run, unless one is under way that has written something since the time before, which goes on.
 * One that has not is given up, and counts as missed. After two of those the owner is told, once until a backup is complete.
 */
async function startIfDue(env: Env, row: Row, lease: number, now: number): Promise<void> {
  if (row.next_at > now) return;
  const every = EVERY_MS[row.every];
  const next = row.next_at + every * (Math.floor((now - row.next_at) / every) + 1);
  if (row.run_id && row.progress_at >= row.next_at - every) return save(env, lease, "next_at = ?", [next]);

  const missed = row.run_id ? row.missed + 1 : row.missed;
  const tell = missed >= MISSED_BEFORE_TELLING && !row.told;
  const ours = { sql: "EXISTS (SELECT 1 FROM backup_storage WHERE lease_until = ?)", bindings: [lease] };
  const run = {
    run_id: `${new Date(now).toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "")}-${crypto.randomUUID().slice(0, 8)}`,
    run_started_at: now, phase: ORDER[0], place: 0, progress_at: 0, grow: 1, next_at: next, missed, told: tell ? 1 : row.told,
  };
  await save(env, lease, `${Object.keys(run).map(column => `${column} = ?`).join(", ")}, parts = '[]', deaths = 0`, Object.values(run), tell ? [
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?, '', '', '', 'backup_failing', json_object('host', host, 'bucket', bucket), ? FROM backup_storage WHERE lease_until = ?`,
    ).bind(crypto.randomUUID(), now, lease),
    ...noticeStatements(env, { type: "backup_failing", teamId: "", teamName: "", url: await dashboardLink(env, "#settings/backup/storage") }, { teamId: "" }, { onlyIf: ours }),
  ] : []);
  Object.assign(row, run, { part_count: 0 });
}

/** The question asked in the same moment as every read: may the owner still read all of this, as an export token has to? */
const stillAllowed = (env: Env, lease: number) => env.DB.prepare(
  `SELECT set_by = ${OWNER_ID_SQL} AND ${creatorActiveAdmin("set_by")} AS owner, ${creatorOnEveryTeam("set_by", "team_ids")} AS member,
          EXISTS (SELECT 1 FROM json_each(team_ids) j WHERE ${lockerClosedSql("j.value")}) AS closed
     FROM backup_storage WHERE lease_until = ?`,
).bind(lease);

async function readAllowed(env: Env, lease: number, statements: D1PreparedStatement[]): Promise<any[][]> {
  const [allowed, ...reads] = await env.DB.batch<any>([stillAllowed(env, lease), ...statements]);
  const is = allowed.results?.[0] as { owner: number; member: number; closed: number } | undefined;
  if (!is) throw new Stopped(null);
  if (!is.owner) throw new Stopped("owner");
  if (!is.member) throw new Stopped("lockers");
  if (is.closed) throw new Stopped("closed");
  return reads.map(r => r.results ?? []);
}

/** Reads on from `row`'s place for about `bytes`, and moves the place. A small brain fits in one part, links, projects and skills too. */
async function nextPart(env: Env, row: Row, lease: number, who: Identity, lockers: string, bytes: number) {
  const part = { entries: [] as unknown[], edges: [] as unknown[], projects: [] as unknown[], skills: [] as ExportSkill[], skill_versions_left_out: 0 };
  const within = (column: string): ScopeClause => ({ clause: `${column} IN (SELECT value FROM json_each(?))`, bindings: [lockers] });
  let left = bytes;
  while (row.phase !== "manifest" && left > 0) {
    const of = row.phase;
    const [rows] = await readAllowed(env, lease, [exportPage(env, of, within("workspace_id"), row.place, left)]) as [(PageRow & Record<string, any>)[]];
    if (of === "entries") part.entries.push(...rows.map(exportedEntry));
    if (of === "edges") part.edges.push(...rows.map(exportedEdge));
    if (of === "projects") part.projects.push(...projectRowsOf(rows.map(({ at: _at, size: _size, ahead: _ahead, ...project }) => project)));
    if (of === "skills" && rows.length) {
      const scope = within("s.workspace_id");
      const [versions, [count]] = await readAllowed(env, lease, exportSkillsStatements(
        env, who, { clause: `${scope.clause} AND s.id IN (SELECT value FROM json_each(?))`, bindings: [...scope.bindings, JSON.stringify(rows.map(r => r.id))] }, true, false));
      const { skills, skill_versions_left_out } = exportedSkills(versions, count?.n ?? 0);
      part.skills.push(...skills);
      part.skill_versions_left_out += skill_versions_left_out;
    }
    const last = lastPage(rows, left);
    left -= rows.reduce((n, r) => n + r.size, 0);
    if (!last) {
      row.place = rows.at(-1)!.at;
      break;
    }
    row.phase = ORDER[ORDER.indexOf(of) + 1] ?? "manifest";
    row.place = 0;
  }
  return { part, used: bytes - left };
}

async function keysOf(env: Env, sealed: string): Promise<{ keys: Keys; encrypt: FileKey | null }> {
  try {
    const keys = await openKeys(env, sealed);
    return { keys, encrypt: keys.backupKey ? await fileKey(keys.backupKey) : null };
  } catch (e) {
    // 503: the settings key is not visible here yet (src/settings/secrets.ts), so a later run can open them.
    if (e instanceof TeamAdminError) throw new Stopped(e.status === 503 ? null : "keys");
    throw e;
  }
}

/** `ask` comes last, right before the upload: one that is under way cannot be called back. Size and hash are those of the file as it is stored. */
async function send(
  row: Row, { keys, encrypt }: { keys: Keys; encrypt: FileKey | null }, budget: { fetchesLeft: number }, plainName: string, content: unknown, ask: () => Promise<unknown>,
): Promise<{ name: string; bytes: number; sha256: string }> {
  if (budget.fetchesLeft < 1) throw new Stopped("busy");
  budget.fetchesLeft--;
  const name = encrypt ? plainName + ENCRYPTED : plainName;
  const text = new TextEncoder().encode(JSON.stringify(content));
  const body = encrypt ? await encryptFile(encrypt, row.run_id, name, text) : text;
  const hash = await sha256(body);
  await ask();
  const problem = problemOf(await put(row, keys, `${row.run_id}/${name}`, body, hash));
  if (problem) throw new Stopped(problem);
  return { name, bytes: body.byteLength, sha256: hash };
}

/** Writes parts until this run's room is used up, then the manifest if all of it is written. */
async function work(env: Env, row: Row, lease: number, budget: { fetchesLeft: number }): Promise<void> {
  if (budget.fetchesLeft < 1) throw new Stopped("busy");
  const keys = await keysOf(env, row.keys_sealed);
  const teamIds = JSON.parse(row.team_ids) as string[];
  if (row.my_locker && !row.my_id) throw new Stopped("lockers");
  const lockers = JSON.stringify(row.my_locker ? [...teamIds, row.my_id] : teamIds);
  const teams = await exportedTeams(env, teamIds, []);
  // Reads as an export token does: no drafts, and no text that nobody approved.
  const who = exportTokenIdentity(teamIds, []);

  // Saved again meanwhile, perhaps to encrypt from now on: then nothing more leaves with the old settings.
  const ask = () => readAllowed(env, lease, []);
  let room = row.room;
  for (let n = 0; n < MAX_PARTS_PER_RUN && room > 0 && row.phase !== "manifest" && budget.fetchesLeft > 0; n++) {
    const { part, used } = await nextPart(env, row, lease, who, lockers, Math.min(room, MAX_PART));
    room -= used;
    const counts = { notes: part.entries.length, links: part.edges.length, projects: part.projects.length, skills: part.skills.length };
    let written: Part[] = [];
    if (Object.values(counts).some(Boolean)) {
      const name = `part-${String(row.part_count + 1).padStart(4, "0")}.json`;
      written = [{ ...await send(row, keys, budget, name, { ok: true, exported_at: Date.now(), version: 3, ...part, teams }, ask), ...counts }];
    }
    await save(env, lease, `phase = ?, place = ?, progress_at = ?, deaths = 0, problem = '', problem_at = NULL${written.length ? ", parts = json_insert(parts, '$[#]', json(?))" : ""}`,
      [row.phase, row.place, Date.now(), ...written.map(p => JSON.stringify(p))]);
    row.part_count += written.length;
  }
  const roomNow = room <= 0 && row.grow ? Math.min(MAX_ROOM, row.room * 2) : row.room;
  if (row.phase !== "manifest" || budget.fetchesLeft < 1) return save(env, lease, "lease_until = NULL, room = ?", [roomNow]);

  const saved = await env.DB.prepare(`SELECT parts FROM backup_storage WHERE lease_until = ?`).bind(lease).first<{ parts: string }>();
  if (!saved) throw new Stopped(null);
  const parts = JSON.parse(saved.parts) as Part[];
  const sum = (of: "bytes" | "notes" | "links" | "projects" | "skills") => parts.reduce((n, p) => n + p[of], 0);
  const finishedAt = Date.now();
  const totals = { bytes: sum("bytes"), notes: sum("notes"), links: sum("links"), projects: sum("projects"), skills: sum("skills") };
  await send(row, keys, budget, "manifest.json", {
    brainlocker_backup: 1, started_at: row.run_started_at, finished_at: finishedAt, lockers: teams.map(({ id, name }) => ({ id, name })), my_locker: !!row.my_locker, ...totals, parts,
  }, ask);
  await save(env, lease, "lease_until = NULL, room = ?, run_id = '', parts = '[]', last_backup = ?, missed = 0, told = 0, deaths = 0, problem = '', problem_at = NULL",
    [roomNow, JSON.stringify({ at: finishedAt, name: row.run_id, parts: parts.length, ...totals })]);
}

/** An error's own words can quote a note (a tag that is not JSON) or a statement's values. Its kind and place cannot. */
function withoutWords(e: unknown): Error {
  const clean = new Error("the backup could not go on");
  if (e instanceof Error) {
    clean.name = e.name;
    clean.stack = `${e.name}\n${(e.stack ?? "").split("\n").filter(line => /^\s+at /.test(line)).join("\n")}`;
  }
  return clean;
}

/** The hourly part, and what "Back up now" starts. Spends at most `budget.fetchesLeft` outside requests. */
export async function runBackup(env: Env, budget: { fetchesLeft: number; backupOn?: boolean }): Promise<void> {
  if (budget.backupOn === false) return;
  const now = Date.now();
  const lease = now + LEASE_MS;
  const row = await claim(env, now);
  if (!row) return;
  try {
    await startIfDue(env, row, lease, now);
    await work(env, row, lease, budget);
  } catch (e) {
    const code = e instanceof Stopped ? e.code : "internal";
    // What was read but not written is read again: only a part the storage took moved the saved place.
    await env.DB.prepare(`UPDATE backup_storage SET lease_until = NULL, problem = COALESCE(?1, problem), problem_at = CASE WHEN ?1 IS NULL THEN problem_at ELSE ?2 END WHERE lease_until = ?3`)
      .bind(code, Date.now(), lease).run().catch(() => {});
    if (!(e instanceof Stopped)) throw withoutWords(e);
  }
}
