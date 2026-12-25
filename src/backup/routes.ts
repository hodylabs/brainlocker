/**
 * The scheduled backup to the install's own storage: its state, for the owner and admins, and its settings, a test and a run,
 * for the owner. No key is ever shown again, and of the address only the host.
 */
import type { Env } from "../env";
import { MAX_TEAMS_PER_PERSON } from "../constants";
import { creatorActiveAdmin, creatorOnEveryTeam } from "../lib/export-tokens";
import { json } from "../lib/http";
import type { Identity } from "../lib/identity";
import { can } from "../lib/permissions";
import { lockerClosedSql } from "../lib/lockers";
import { assertLockerOpen } from "../lib/scope";
import { assertOnTeam, TeamAdminError } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { sealingKey } from "../notify/secret-box";
import { allowed, mayChangeSettings } from "../routes/settings";
import { jobFailed } from "../sentry/report";
import { needBackupKey, parseBackupKey } from "./encrypt";
import { EVERY_MS, FIRST_ROOM, runBackup } from "./run";
import { encryptedWith, openKeys, sealKeys, type SavedKeys } from "./sealed";
import { parseKeys, parsePlace, problemCode, problemOf, problemText, put, sha256, type Place } from "./storage";

/** What "Back up now" may send before the hourly run goes on: two parts and the manifest. */
const FETCHES_NOW = 3;
const OFF = "The backup to your own storage is off. Save your storage first";

const asList = (raw: string | null): { id: string; name: string }[] => JSON.parse(raw ?? "[]");

/** `counts`: whether to say how much is in it, which counts the notes of the owner's My Locker too. */
async function state(env: Env, viewer: Identity, counts = true) {
  const total = (of: string) => `COALESCE((SELECT SUM(value ->> '${of}') FROM json_each(parts)), 0) AS ${of}`;
  const row = await env.DB.prepare(
    `SELECT host, region, bucket, folder, keys_sealed, every, my_locker, saved_at, next_at, run_id, run_started_at, last_backup, problem, problem_at, missed,
            json_array_length(parts) AS parts, ${["bytes", "notes", "links", "projects", "skills"].map(total).join(", ")}, json_array_length(team_ids) AS picked,
            (SELECT json_group_array(json_object('id', w.id, 'name', w.name)) FROM json_each(team_ids) j JOIN workspaces w ON w.id = j.value
              WHERE w.id IN (SELECT value FROM json_each(?))) AS lockers
       FROM backup_storage`,
  ).bind(JSON.stringify(viewer.companyWorkspaceIds)).first<Record<string, any>>();
  if (!row) return { ok: true, on: false };
  // Only the lockers the viewer is in are named: an admin is not told which others exist, only how many are in the backup.
  const lockers = asList(row.lockers);
  return {
    ok: true, on: true, host: row.host, region: row.region, bucket: row.bucket, folder: row.folder, every: row.every,
    lockers, other_lockers: row.picked - lockers.length, my_locker: !!row.my_locker, encrypted: encryptedWith(row.keys_sealed), saved_at: row.saved_at, next_at: row.next_at,
    running: row.run_id && !counts ? { started_at: row.run_started_at } : row.run_id
      ? { name: row.run_id, started_at: row.run_started_at, parts: row.parts, bytes: row.bytes, notes: row.notes, links: row.links, projects: row.projects, skills: row.skills }
      : null,
    last: !row.last_backup ? null : counts ? JSON.parse(row.last_backup) : { at: JSON.parse(row.last_backup).at },
    problem: row.problem ? { code: problemCode(row.problem), text: problemText(row.problem), at: row.problem_at } : null,
    missed: row.missed,
  };
}

/**
 * What is sealed for this save, from what was entered and what is kept, and the settings key it was sealed with (null when nothing
 * was). `encrypt` left out changes nothing about the encryption, so a client that does not know of it cannot turn it off by accident.
 */
async function keysFor(env: Env, auth: Identity, host: string, body: Record<string, unknown>, old: { host: string; set_by: string; keys_sealed: string } | null) {
  const entered = parseKeys(body);
  if (body.encrypt !== undefined && typeof body.encrypt !== "boolean") throw new TeamAdminError(400, "encrypt must be true or false");
  const typed = typeof body.encryption_key === "string" && body.encryption_key.trim() ? parseBackupKey(body.encryption_key) : undefined;
  if (typed === null) throw needBackupKey();
  const wasOn = !!old && encryptedWith(old.keys_sealed) !== null;
  const encrypt = body.encrypt ?? (typed ? true : wasOn);

  const mine = old?.set_by === auth.userId;
  // The saved keys are for that host, and were entered by that person: they are never sent anywhere else.
  if (!entered && !(mine && old.host === host)) throw new TeamAdminError(400, "Enter the key ID and the secret key", "keys_needed");
  // Another person cannot know the key that is saved, and would have backups nobody here can open.
  const keepsBackupKey = encrypt && !typed;
  if (keepsBackupKey && !(mine && wasOn)) throw needBackupKey();
  if (!entered && !typed && encrypt === wasOn) return { sealed: old!.keys_sealed, keyId: null, keeps: true };

  let saved: SavedKeys | null = null;
  if (!entered || keepsBackupKey) {
    try {
      saved = await openKeys(env, old!.keys_sealed);
    } catch (e) {
      if (!(e instanceof TeamAdminError) || e.status === 503) throw e;
      throw entered ? needBackupKey() : new TeamAdminError(400, problemText("keys"), problemCode("keys"));
    }
  }
  const { keyId, secret } = entered ?? saved!;
  const backupKey = encrypt ? typed ?? saved!.backupKey : undefined;
  const box = await sealingKey(env);
  return { sealed: await sealKeys(env, { keyId, secret, ...(backupKey && { backupKey }) }, box.key), keyId: box.keyId, keeps: !!saved };
}

async function save(env: Env, auth: Identity, body: Record<string, unknown>): Promise<void> {
  const place = parsePlace(body);
  if (typeof body.every !== "string" || !Object.hasOwn(EVERY_MS, body.every)) throw new TeamAdminError(400, 'every must be "day" or "week"');
  if (!Array.isArray(body.lockers) || !body.lockers.every(id => typeof id === "string")) throw new TeamAdminError(400, "lockers must be a list of locker IDs");
  if (typeof body.my_locker !== "boolean") throw new TeamAdminError(400, "my_locker must be true or false");
  const teamIds = [...new Set(body.lockers as string[])];
  if (!teamIds.length && !body.my_locker) throw new TeamAdminError(400, "Pick at least one locker", "pick_locker");
  if (teamIds.length > MAX_TEAMS_PER_PERSON) throw new TeamAdminError(400, `A backup can cover at most ${MAX_TEAMS_PER_PERSON} lockers`, "too_many_covered");
  for (const id of teamIds) {
    assertOnTeam(auth, id);
    assertLockerOpen(auth, id);
  }

  const old = await env.DB.prepare(`SELECT host, set_by, keys_sealed FROM backup_storage`).first<{ host: string; set_by: string; keys_sealed: string }>();
  const { sealed, keyId, keeps } = await keysFor(env, auth, place.host, body, old);

  const now = Date.now();
  // Asked in the write itself: the person may have lost the ownership or a locker, or the settings key been replaced, since the checks above.
  // Saved keys (?4) are kept only while they are still the ones here: no two seals are alike, so a backup turned off or given other keys meanwhile stays so.
  const may = `?1 = ${OWNER_ID_SQL} AND ${creatorActiveAdmin("?1")} AND ${creatorOnEveryTeam("?1", "?2")}
      AND NOT EXISTS (SELECT 1 FROM json_each(?2) j WHERE ${lockerClosedSql("j.value")}) AND (?3 IS NULL OR EXISTS (SELECT 1 FROM app_settings_key WHERE id = ?3))
      AND (?4 IS NULL OR EXISTS (SELECT 1 FROM backup_storage WHERE keys_sealed = ?4))`;
  const who = [auth.userId, JSON.stringify(teamIds), keyId, keeps ? old!.keys_sealed : null];
  const [, written] = await env.DB.batch([
    // First, while the keys that `may` asks for are still there: the next statement replaces them.
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?5, ?1, '', '', 'backup_storage_set', json_object('host', ?6, 'bucket', ?7, 'encrypted', json(?9)), ?8 WHERE ${may}`,
    ).bind(...who, crypto.randomUUID(), place.host, place.bucket, now, JSON.stringify(encryptedWith(sealed) ?? false)),
    // A run under way ends here, and a new one begins: its lease is gone, so nothing it still does is recorded.
    env.DB.prepare(
      `INSERT INTO backup_storage (id, set_by, team_ids, host, region, bucket, folder, keys_sealed, my_locker, every, saved_at, next_at, room)
       SELECT 'main', ?1, ?2, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ${FIRST_ROOM} WHERE ${may}
       ON CONFLICT(id) DO UPDATE SET set_by = excluded.set_by, team_ids = excluded.team_ids, host = excluded.host, region = excluded.region, bucket = excluded.bucket,
         folder = excluded.folder, keys_sealed = excluded.keys_sealed, my_locker = excluded.my_locker, every = excluded.every, saved_at = excluded.saved_at,
         next_at = excluded.next_at, lease_until = NULL, run_id = '', parts = '[]', deaths = 0, problem = '', problem_at = NULL, missed = 0, told = 0,
         last_backup = CASE WHEN host = excluded.host AND bucket = excluded.bucket AND folder = excluded.folder THEN last_backup ELSE '' END
       RETURNING 1`,
    ).bind(...who, place.host, place.region, place.bucket, place.folder, sealed, body.my_locker ? 1 : 0, body.every, now),
  ]);
  if (!written.results?.length) throw new TeamAdminError(409, "Something changed while this was being saved. Load the page again and try once more", "changed_meanwhile");
}

async function test(env: Env): Promise<Response> {
  const row = await env.DB.prepare(`SELECT host, region, bucket, folder, keys_sealed FROM backup_storage`).first<Place & { keys_sealed: string }>();
  if (!row) return json({ ok: false, error: OFF, code: "storage_off" }, 400);
  let keys: SavedKeys;
  try {
    keys = await openKeys(env, row.keys_sealed);
  } catch (e) {
    if (e instanceof TeamAdminError && e.status !== 503) return json({ ok: false, error: problemText("keys"), code: problemCode("keys") }, 400);
    throw e;
  }
  const body = new TextEncoder().encode("Brain Locker wrote this file to test the connection. You can delete it.\n");
  const status = await put(row, keys, "brainlocker-test.txt", body, await sha256(body));
  const problem = problemOf(status);
  return problem ? json({ ok: false, status, error: problemText(problem), code: problemCode(problem) }, 502) : json({ ok: true, status });
}

export async function handleBackupStorageRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/backup-storage" && request.method === "GET") {
    const auth = await allowed(request, env);
    return auth instanceof Response ? auth : json(await state(env, auth, can(auth, "run") || (await mayChangeSettings(request, env, auth))));
  }

  if (url.pathname === "/backup-storage" && request.method === "PUT") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    let body: Record<string, unknown> | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    await save(env, auth, body !== null && typeof body === "object" ? body : {});
    return json(await state(env, auth));
  }

  // DELETE /backup-storage: off, with the keys gone. The files stay in the bucket.
  if (url.pathname === "/backup-storage" && request.method === "DELETE") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
         SELECT ?, ?, '', '', 'backup_storage_off', json_object('host', host, 'bucket', bucket), ? FROM backup_storage`,
      ).bind(crypto.randomUUID(), auth.userId, Date.now()),
      env.DB.prepare(`DELETE FROM backup_storage`),
    ]);
    return json({ ok: true, on: false });
  }

  // POST /backup-storage/test: writes one small file now, and says what the storage answered.
  if (url.pathname === "/backup-storage/test" && request.method === "POST") {
    const auth = await allowed(request, env);
    return auth instanceof Response ? auth : test(env);
  }

  // POST /backup-storage/run: begins a backup now, or goes on with the one under way. The hourly run does what is left.
  if (url.pathname === "/backup-storage/run" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const { results } = await env.DB.prepare(`UPDATE backup_storage SET next_at = CASE WHEN run_id = '' THEN MIN(next_at, ?) ELSE next_at END RETURNING 1`).bind(Date.now()).all();
    if (!results?.length) return json({ ok: false, error: OFF, code: "storage_off" }, 400);
    ctx.waitUntil(runBackup(env, { fetchesLeft: FETCHES_NOW }).catch(e => jobFailed(env, ctx, "storage backup", e)));
    return json({ ok: true, started: true }, 202);
  }

  return null;
}
