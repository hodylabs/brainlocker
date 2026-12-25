import { assertLockerOpen } from "./scope";
import type { Env } from "../env";
import { credentialHoldsSql } from "./export-tokens";
import { hashToken, type Identity } from "./identity";
import { can } from "./permissions";
import { SCRIPT_KEY_PREFIX, SCRIPT_KEY_SCOPES, type ScriptKeyScope } from "./script-key-routes";
import { assertOnTeam, changedRows, generateToken, TeamAdminError } from "./team-admin";

/**
 * Keys for scripts: a bearer for a job nobody is sitting at, limited to what it was made for and always with an
 * end date. They are rows of `export_tokens` with something in `scopes`, so everything that already ends a
 * person's export tokens (a token reset, a leaked owner password, a deleted team) ends their keys too.
 *
 * What one may do is decided on every use: src/lib/script-key-routes.ts lists the routes, resolveIdentityFromKey
 * (src/lib/identity.ts) reads the person and the locker.
 */
const MAX_KEY_NAME_LENGTH = 60;
export const MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON = 10;
export const SCRIPT_KEY_DEFAULT_DAYS = 90;
export const SCRIPT_KEY_MAX_DAYS = 365;
/** Keys that are off or out of date, shown after the live ones. Live ones are never cut off. */
const LIST_ENDED_LIMIT = 20;
const DAY_MS = 86_400_000;

export interface ScriptKeyInput { name?: unknown; scopes?: unknown; locker?: unknown; days?: unknown }

/** The least a key can have, where the request leaves something out. `locker`: "personal", "all" or a team ID. */
function readInput(identity: Identity, input: ScriptKeyInput): { name: string; scopes: ScriptKeyScope[]; locker: "personal" | "all" | "team"; teamIds: string[]; days: number } {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name) throw new TeamAdminError(400, "name is required", "name_needed");
  if (name.length > MAX_KEY_NAME_LENGTH) throw new TeamAdminError(400, `Key names are limited to ${MAX_KEY_NAME_LENGTH} characters`, "name_too_long");
  const asked = input.scopes ?? ["read"];
  if (!Array.isArray(asked) || !asked.length || !asked.every(s => SCRIPT_KEY_SCOPES.includes(s))) {
    throw new TeamAdminError(400, `scopes must be a list with one or more of: ${SCRIPT_KEY_SCOPES.join(", ")}`);
  }
  const days = input.days ?? SCRIPT_KEY_DEFAULT_DAYS;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > SCRIPT_KEY_MAX_DAYS) {
    throw new TeamAdminError(400, `days must be a whole number from 1 to ${SCRIPT_KEY_MAX_DAYS}`);
  }
  const locker = input.locker ?? "personal";
  if (typeof locker !== "string" || !locker) throw new TeamAdminError(400, 'locker must be "personal", "all" or a team ID');
  const oneTeam = locker !== "personal" && locker !== "all";
  // Unknown and not-yours read the same.
  if (oneTeam) {
    assertOnTeam(identity, locker);
    assertLockerOpen(identity, locker);
  }
  return {
    name, days,
    scopes: SCRIPT_KEY_SCOPES.filter(s => asked.includes(s)),
    locker: oneTeam ? "team" : locker as "personal" | "all",
    teamIds: oneTeam ? [locker] : [],
  };
}

const LIVE_SQL = `scopes <> '' AND revoked_at IS NULL AND expires_at >`;

export interface MadeScriptKey { id: string; key: string; name: string; scopes: ScriptKeyScope[]; teamId: string; expiresAt: number }

/** `credentialHash`: as in createExportToken, what made this request. The insert requires it to still be good. */
export async function createScriptKey(env: Env, identity: Identity, input: ScriptKeyInput, credentialHash: string): Promise<MadeScriptKey> {
  const { name, scopes, locker, teamIds, days } = readInput(identity, input);
  const id = crypto.randomUUID();
  const key = SCRIPT_KEY_PREFIX + (await generateToken()).token;
  const now = Date.now();
  const expiresAt = now + days * DAY_MS;
  // Everything that can change since the identity was read is checked again here, and the cap with it, so two
  // requests at the same moment cannot both take the last place.
  const made = await env.DB.prepare(
    `INSERT INTO export_tokens (id, name, token_hash, team_ids, created_by, created_at, scopes, locker, expires_at)
     SELECT ?1, ?2, ?3, ?4, u.id, ?6, ?8, ?9, ?10 FROM users u
      WHERE u.id = ?5 AND u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)
        AND ${credentialHoldsSql()}
        AND NOT EXISTS (SELECT 1 FROM json_each(?4) j WHERE NOT EXISTS (
              SELECT 1 FROM memberships m JOIN workspaces w ON w.id = m.workspace_id AND w.kind = 'company' AND w.deleting = ''
               WHERE m.user_id = ?5 AND m.workspace_id = j.value))
        AND (SELECT COUNT(*) FROM export_tokens WHERE created_by = ?5 AND ${LIVE_SQL} ?6) < ?11`,
  ).bind(id, name, await hashToken(key), JSON.stringify(teamIds), identity.userId, now, credentialHash,
    scopes.join(","), locker, expiresAt, MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON).run();
  if (!changedRows(made)) {
    const live = await env.DB.prepare(`SELECT COUNT(*) AS n FROM export_tokens WHERE created_by = ? AND ${LIVE_SQL} ?`)
      .bind(identity.userId, now).first<{ n: number }>();
    if ((live?.n ?? 0) >= MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON) {
      throw new TeamAdminError(400, `You already have ${MAX_ACTIVE_SCRIPT_KEYS_PER_PERSON} keys. Switch one off first.`, "too_many_keys");
    }
    throw new TeamAdminError(409, "Your sign-in or your teams changed while the key was being made. Try again.", "changed");
  }
  return { id, key, name, scopes, teamId: teamIds[0] ?? "", expiresAt };
}

export interface ScriptKeySummary {
  id: string;
  name: string;
  scopes: string[];
  locker: "personal" | "team" | "all";
  /** The team's name. "" when the viewer is not on it, or it was deleted. */
  team: string;
  /** Its ID, "" as above: the page has its own name for the company's locker. */
  teamId: string;
  /** Whose key it is, for an admin looking at someone else's. */
  owner?: string;
  /** And their account: two people can have one name. */
  ownerId?: string;
  mine: boolean;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

// A person sees their own keys and an admin sees everyone's. ?1 the viewer, ?2 whether they are an admin.
const VISIBLE_SQL = `scopes <> '' AND (created_by = ?1 OR ?2 = 1)`;

/** Never the key or its hash. */
export async function listScriptKeys(env: Env, viewer: Identity): Promise<ScriptKeySummary[]> {
  type Row = Omit<ScriptKeySummary, "scopes" | "team" | "teamId" | "owner" | "ownerId" | "mine"> & { scopes: string; teamId: string | null; teamName: string | null; createdBy: string; ownerName: string | null };
  const columns = `SELECT t.id AS id, t.name AS name, t.scopes AS scopes, t.locker AS locker, w.id AS teamId, w.name AS teamName, t.created_by AS createdBy,
            u.name AS ownerName, t.created_at AS createdAt, t.expires_at AS expiresAt, t.last_used_at AS lastUsedAt, t.revoked_at AS revokedAt
       FROM (SELECT * FROM export_tokens WHERE ${VISIBLE_SQL}) t
       LEFT JOIN users u ON u.id = t.created_by
       LEFT JOIN workspaces w ON w.id = json_extract(t.team_ids, '$[0]')`;
  const args = [viewer.userId, can(viewer, "run") ? 1 : 0, Date.now()];
  const [live, ended] = await env.DB.batch<Row>([
    env.DB.prepare(`${columns} WHERE t.revoked_at IS NULL AND t.expires_at > ?3 ORDER BY t.created_at DESC, t.id DESC`).bind(...args),
    env.DB.prepare(`${columns} WHERE t.revoked_at IS NOT NULL OR t.expires_at <= ?3 ORDER BY t.created_at DESC, t.id DESC LIMIT ${LIST_ENDED_LIMIT}`).bind(...args),
  ]);
  return [...(live.results ?? []), ...(ended.results ?? [])].map(({ teamId, teamName, createdBy, ownerName, scopes, ...row }) => {
    const mine = createdBy === viewer.userId;
    const onIt = !!teamId && viewer.companyWorkspaceIds.includes(teamId);
    return {
      ...row, scopes: scopes.split(","), mine, team: onIt ? teamName ?? "" : "", teamId: onIt ? teamId : "",
      ...(mine ? {} : { owner: ownerName ?? "", ownerId: createdBy }),
    };
  });
}

/** Switches off a key the viewer can see. Anything else is one 404. Null when it was already off. */
export async function revokeScriptKey(env: Env, viewer: Identity, id: string): Promise<{ id: string; name: string; teamId: string; ownerId: string } | null> {
  const args = [viewer.userId, can(viewer, "run") ? 1 : 0, id];
  const found = await env.DB.prepare(
    `SELECT name, COALESCE(json_extract(team_ids, '$[0]'), '') AS teamId, created_by AS ownerId FROM export_tokens WHERE id = ?3 AND ${VISIBLE_SQL}`,
  ).bind(...args).first<{ name: string; teamId: string; ownerId: string }>();
  if (!found) throw new TeamAdminError(404, "No key found with that ID", "already_gone");
  const off = await env.DB.prepare(`UPDATE export_tokens SET revoked_at = ?4 WHERE id = ?3 AND revoked_at IS NULL AND ${VISIBLE_SQL}`).bind(...args, Date.now()).run();
  return changedRows(off) ? { id, ...found } : null;
}
