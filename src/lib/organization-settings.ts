/**
 * What an organization logs about people and refuses in shared lockers. An admin sees these, only the owner changes them.
 *
 * Kept in D1 (sign_in_state, like the locker switches) and not in KV with the other settings: those are one value that any
 * admin's save writes back whole, so a save made while KV still shows the old value would undo the owner's change. Here
 * the change and its line in the activity log are one transaction.
 */
import type { Env } from "../env";
import { resolveConfig } from "../config";
import { endFamily } from "../family/members";
import { companyStillOn } from "../license/used-by";
import { endLeavers, leaversWaiting, mayEndSql, WAITING_SQL } from "../leavers/kept";
import { HOLDERS_SQL, NOBODY_HOLDS_SQL, rolesHeld } from "../people/holders";
import { OWNER_ID_SQL } from "./tenancy";

export const ORGANIZATION_DEFAULTS = {
  /** Who read or searched (src/access-log/): "off" | "on". */
  ACCESS_LOG: "off",
  /** Keep the search words too, for shared lockers only: "off" | "on". */
  ACCESS_LOG_WORDS: "off",
  /** For how many days, 7 to 730. */
  ACCESS_LOG_DAYS: 90,
  /** Card numbers, ID numbers and the like in a shared locker (src/secrets/sensitive.ts): "off" | "warn" | "block". */
  SENSITIVE_CHECK: "off",
};
export type OrganizationSettings = {
  /**
   * Whether a family or a company ("work") uses this. Undefined until the owner chooses here: what 0.3.0 saved in KV
   * counts until then, so ask `saved ?? resolveConfig(env).LOCKER_WORDS`. That is why it has no default above.
   */
  LOCKER_WORDS?: "work" | "family";
  ACCESS_LOG: "off" | "on"; ACCESS_LOG_WORDS: "off" | "on"; ACCESS_LOG_DAYS: number; SENSITIVE_CHECK: "off" | "warn" | "block";
};
export type OrganizationSetting = keyof OrganizationSettings;
const NAMES = [...Object.keys(ORGANIZATION_DEFAULTS), "LOCKER_WORDS"] as OrganizationSetting[];
const NAMES_SQL = NAMES.map((name) => `'${name}'`).join(", ");
const ALLOWED: Record<Exclude<OrganizationSetting, "ACCESS_LOG_DAYS">, readonly string[]> = {
  LOCKER_WORDS: ["work", "family"], ACCESS_LOG: ["off", "on"], ACCESS_LOG_WORDS: ["off", "on"], SENSITIVE_CHECK: ["off", "warn", "block"],
};

export const isOrganizationSetting = (key: string): key is OrganizationSetting => (NAMES as string[]).includes(key);

/** Why this value cannot be saved, or null. */
export function organizationSettingError(key: OrganizationSetting, value: unknown): string | null {
  if (key === "ACCESS_LOG_DAYS") {
    return typeof value === "number" && Number.isInteger(value) && value >= 7 && value <= 730 ? null : `${key} must be a whole number between 7 and 730`;
  }
  return ALLOWED[key].includes(value as string) ? null : `${key} must be one of ${ALLOWED[key].join(", ")}`;
}

/** How long an isolate goes on with what it read. Other settings take as long to arrive through KV. */
const REMEMBER_MS = 60_000;
const remembered = new WeakMap<object, { at: number; settings: Readonly<OrganizationSettings> }>();

/** The saved ones only. A value nobody can have saved here (a hand-edited row) is skipped, except that a damaged check blocks. */
export async function savedOrganizationSettings(env: Env): Promise<Partial<OrganizationSettings>> {
  const { results } = await env.DB.prepare(`SELECT name, value FROM sign_in_state WHERE name IN (${NAMES_SQL})`).all<{ name: OrganizationSetting; value: string }>();
  const saved: Record<string, unknown> = {};
  for (const { name, value } of results ?? []) {
    const read = name === "ACCESS_LOG_DAYS" ? Number(value) : value;
    if (!organizationSettingError(name, read)) saved[name] = read;
    else if (name === "SENSITIVE_CHECK") saved[name] = "block";
  }
  return saved as Partial<OrganizationSettings>;
}

/** At most one statement a minute for each isolate, whatever is switched on. */
export async function organizationSettings(env: Env): Promise<Readonly<OrganizationSettings>> {
  const known = remembered.get(env.DB);
  if (known && Date.now() - known.at < REMEMBER_MS) return known.settings;
  const settings = Object.freeze({ ...ORGANIZATION_DEFAULTS, ...await savedOrganizationSettings(env) } as OrganizationSettings);
  remembered.set(env.DB, { at: Date.now(), settings });
  return settings;
}

/**
 * Saves these (null: back to the default) and records them, or returns false when the person is not the owner any more.
 * Choosing "family" while somebody has a role saves nothing and names them, and so does a feature for companies that is on. An install that is a family already keeps what it has. While a removed person's My Locker waits it saves nothing and throws the question, unless it is in `erase` (eraseOf): that deletes it.
 */
export async function saveOrganizationSettings(
  env: Env, actorId: string, patch: Partial<Record<OrganizationSetting, string | number | null>>, erase = "[]",
): Promise<boolean> {
  // Written as a choice, never deleted: without a row the value 0.3.0 left in KV would count again.
  if (patch.LOCKER_WORDS === null) patch = { ...patch, LOCKER_WORDS: "work" };
  const now = Date.now();
  const family = patch.LOCKER_WORDS === "family";
  const isOwner = `?1 = ${OWNER_ID_SQL}`;
  // What 0.3.0 left in KV counts while there is no row.
  const before = family && (await resolveConfig(env)).LOCKER_WORDS === "family" ? "family" : "";
  const already = `COALESCE((SELECT lf.value FROM sign_in_state lf WHERE lf.name = 'LOCKER_WORDS'), '${before}') = 'family'`;
  // Keeping the My Lockers of leavers is left out: a family ends that itself, below, after asking. Single sign-on can be set up in Cloudflare, where no statement sees it.
  // Loaded here: that file is put together from the SQL of modules that need this one, and would find some of it missing.
  const { companyOn, NOT_FOR_FAMILY_SQL } = await import("../license/state");
  const forCompanies = async () => (await companyOn(env)).filter((name) => name !== "leavers");
  const sso = family && (await forCompanies()).includes("sso");
  const companyHere = sso ? "1" : NOT_FOR_FAMILY_SQL;
  const nothingOn = `(${already} OR NOT ${companyHere})`;
  /** `yes` is the placeholder after a statement's own, and `erased` what is bound to it. */
  const byOwner = (yes: string) => family ? `${isOwner} AND ${NOBODY_HOLDS_SQL} AND ${nothingOn} AND ${mayEndSql(yes)}` : isOwner;
  const erased = family ? [erase] : [];
  const current = (name: keyof typeof ORGANIZATION_DEFAULTS) => `COALESCE((SELECT value FROM sign_in_state WHERE name = '${name}'), '${ORGANIZATION_DEFAULTS[name]}')`;
  const record = (event: string, payload: string) => env.DB.prepare(
    `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
     SELECT ?2, ?1, '', '', ${event}, ${payload}, ?3 WHERE ${byOwner("?4")}`,
  ).bind(actorId, crypto.randomUUID(), now, ...erased);
  const names = Object.keys(patch) as OrganizationSetting[];
  const results = await env.DB.batch<{ ok: number; company: number; seen: string; held: string }>([
    env.DB.prepare(`SELECT ${isOwner} AS ok, ${family ? `NOT ${nothingOn}` : 0} AS company, ${family ? WAITING_SQL : "'[]'"} AS seen, ${family ? HOLDERS_SQL : "'[]'"} AS held`).bind(actorId),
    ...names.map((name) => patch[name] === null
      ? env.DB.prepare(`DELETE FROM sign_in_state WHERE name = ?2 AND ${byOwner("?3")}`).bind(actorId, name, ...erased)
      : env.DB.prepare(
        `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT ?2, ?3, ?1, ?4 WHERE ${byOwner("?5")}
         ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      ).bind(actorId, name, String(patch[name]), now, ...erased)),
    ...(names.some((name) => name.startsWith("ACCESS_LOG")) ? [record(
      `CASE ${current("ACCESS_LOG")} WHEN 'on' THEN 'access_log_on' ELSE 'access_log_off' END`,
      `json_object('words', json(CASE ${current("ACCESS_LOG_WORDS")} WHEN 'on' THEN 'true' ELSE 'false' END), 'days', CAST(${current("ACCESS_LOG_DAYS")} AS INTEGER))`,
    )] : []),
    ...(names.includes("SENSITIVE_CHECK") ? [record(`'sensitive_check_set'`, `json_object('mode', ${current("SENSITIVE_CHECK")})`)] : []),
    ...(patch.LOCKER_WORDS === "work" ? endFamily(env, actorId) : patch.LOCKER_WORDS ? endLeavers(env, actorId, erase, `${NOBODY_HOLDS_SQL} AND ${nothingOn}`) : []),
    ...(patch.LOCKER_WORDS ? [record(`'used_by_set'`, `'{"by":"${family ? "family" : "company"}"}'`)] : []),
  ]);
  remembered.delete(env.DB);
  const { ok, company, seen, held } = results[0].results[0];
  const no = ok ? rolesHeld(held) ?? (company ? companyStillOn(await forCompanies()) : null) ?? leaversWaiting(seen, erase) : null;
  if (no) throw no;
  // Turned off again since: not saved either.
  return !!ok && !company;
}
