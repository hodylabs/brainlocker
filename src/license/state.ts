import type { Env } from "../env";
import { resolveConfig } from "../config";
import { APP_RULE } from "../app-rules/apps";
import { ANY_KEPT_SQL } from "../hold/condition";
import { LEAVERS_ON_SQL } from "../leavers/kept";
import { NETWORKS } from "../networks/sql";
import { OIDC_NAMES } from "../oidc/client";
import { NOBODY_HOLDS_SQL } from "../people/holders";
import { DEPLOYMENT_ROW } from "./deployment";
import { readLicense, type License, type LicenseProblem } from "./text";

/** A company with fewer people than this needs no license. */
export const FREE_BELOW = 5;
/** How long a company that needs one and has none is only reminded. */
export const REMINDER_DAYS = 30;
/**
 * Rows of sign_in_state: the text as it was entered, and the first day (since 1970, UTC) on which a license was needed and missing. That day is
 * written once and never moves: not when people leave and come back, and not when a license is entered.
 */
export const LICENSE_ROW = "LICENSE";
export const NEEDED_ROW = "LICENSE_NEEDED_FROM";
/** There while "Renew by itself" is on: what came of asking last, and in updated_at when that was. "on": not asked yet. */
export const RENEW_ROW = "LICENSE_RENEW";
export type RenewResult = "on" | "none" | "renewed" | "failed";
const DAY_MS = 86_400_000;

export interface LicenseState {
  /**
   * not_needed: a family, or fewer than FREE_BELOW people. licensed: one that counts here is entered, needed or not. reminder: one is needed
   * and missing, and everything works. frozen: that was so for REMINDER_DAYS, so new people and new company settings have to wait (./freeze.ts).
   */
  state: "not_needed" | "licensed" | "reminder" | "frozen";
  /** unsaid: nobody chose yet. Then reminder and frozen are about the question who uses this, and nothing may speak of a license. */
  usedBy: "family" | "company" | "unsaid";
  /** Who can sign in, an invited person too. */
  people: number;
  /** With "reminder" only, 1 to REMINDER_DAYS. */
  daysLeft: number | null;
  /** The one that is entered. It counts when it has not ended and is not for another deployment (`elsewhere`). */
  license: (License & { ended: boolean; elsewhere: boolean }) | null;
  /** This clock is behind what was written down before. It never freezes anything. */
  clockWrong: boolean;
  /** Null while "Renew by itself" is off (./renew.ts). */
  renew: { result: RenewResult; at: number } | null;
}

export const dayOf = (at: number): number => Math.floor(at / DAY_MS);
/** The last day of a license counts to its end. */
export const hasEnded = (license: License): boolean => license.until !== null && dayOf(Date.now()) > dayOf(Date.parse(license.until));

/** What a text has to pass before it is saved, whoever brings it. `text` is what to save. */
export async function checkLicense(pasted: string, here: string): Promise<{ problem: LicenseProblem } | { problem: "elsewhere" | "ended" | null; license: License; text: string }> {
  const license = await readLicense(pasted);
  if (typeof license === "string") return { problem: license };
  return { problem: license.for !== here ? "elsewhere" : hasEnded(license) ? "ended" : null, license, text: pasted.replace(/\s+/g, "") };
}

/**
 * Whether each feature for companies is on, as SQL. One that is on says who uses this as well as an answer would. Single sign-on is asked apart, below:
 * its settings can be in Cloudflare. The networks are JSON, and a damaged row counts as on, as it does where it is read.
 */
const FEATURES = {
  sync: `EXISTS (SELECT 1 FROM scim_token)`,
  logs: `EXISTS (SELECT 1 FROM log_streams)`,
  roles: `NOT ${NOBODY_HOLDS_SQL}`,
  leavers: LEAVERS_ON_SQL,
  holds: ANY_KEPT_SQL,
  retention: `EXISTS (SELECT 1 FROM workspaces lw WHERE lw.kind = 'company' AND lw.retention_days > 0)`,
  networks: `EXISTS (SELECT 1 FROM sign_in_state ln WHERE ln.name = '${NETWORKS}' AND CASE WHEN json_valid(ln.value) THEN COALESCE(json_extract(ln.value, '$.on'), 1) <> 0 ELSE 1 END)`,
  apps: `EXISTS (SELECT 1 FROM sign_in_state lr WHERE lr.name >= '${APP_RULE}' AND lr.name < 'APP_RULE;')`,
};
export type CompanyFeature = keyof typeof FEATURES | "sso";
/** Any of them but single sign-on, for a statement that writes. */
export const COMPANY_ON_SQL = `(${Object.values(FEATURES).join(" OR ")})`;
/** The same without the lockers of leavers, which a change to a family ends by itself (endLeavers in src/leavers/kept.ts). */
export const NOT_FOR_FAMILY_SQL = `(${Object.entries(FEATURES).filter(([name]) => name !== "leavers").map(([, sql]) => sql).join(" OR ")})`;

const inCloudflare = (env: Env) => OIDC_NAMES.filter((name) => env[name]?.trim());
/** How many of its settings are saved in the app and not in Cloudflare too. `?1` is the list of those that are there. */
const SSO_SAVED_SQL = `(SELECT COUNT(*) FROM app_secrets ls WHERE ls.name IN (${OIDC_NAMES.map((name) => `'${name}'`).join(", ")}) AND ls.name NOT IN (SELECT value FROM json_each(?1)))`;

/** The features for companies that are on, by name. */
export async function companyOn(env: Env): Promise<CompanyFeature[]> {
  const there = inCloudflare(env);
  const { sso, ...on } = (await env.DB.prepare(`SELECT ${Object.entries(FEATURES).map(([name, sql]) => `${sql} AS ${name}`).join(", ")}, ${SSO_SAVED_SQL} AS sso`)
    .bind(JSON.stringify(there)).first<Record<CompanyFeature, number>>())!;
  return [...(Object.keys(on) as (keyof typeof on)[]).filter((name) => on[name]), ...(there.length + sso === OIDC_NAMES.length ? ["sso" as const] : [])];
}

const PEOPLE_SQL = `(SELECT COUNT(*) FROM users lu WHERE lu.suspended = 0 AND (lu.removed_at IS NULL OR lu.removed_at = 0))`;
const row = (name: string) => `(SELECT value FROM sign_in_state WHERE name = '${name}')`;

/** The last text and what it said, so that the signature is checked once in each isolate. */
let known: { text: string; said: License | LicenseProblem } | undefined;
async function saidBy(text: string): Promise<License | LicenseProblem> {
  if (known?.text !== text) known = { text, said: await readLicense(text) };
  return known.said;
}

/**
 * The one place that says whether this deployment needs a license, has one, and what follows. One statement, a second one once,
 * and only for whoever asks: no request of somebody at work does. It throws when the database does; ./freeze.ts then freezes nothing.
 */
export async function licenseState(env: Env): Promise<LicenseState> {
  const there = inCloudflare(env);
  const read = await env.DB.prepare(
    `SELECT ${PEOPLE_SQL} AS people, ${row("LOCKER_WORDS")} AS words, ${row(LICENSE_ROW)} AS text, ${row(DEPLOYMENT_ROW)} AS here, ${row(NEEDED_ROW)} AS needed,
       (SELECT json_object('result', value, 'at', updated_at) FROM sign_in_state WHERE name = '${RENEW_ROW}') AS renew,
       ${COMPANY_ON_SQL} AS business, ${SSO_SAVED_SQL} AS sso`,
  ).bind(JSON.stringify(there)).first<{ people: number; words: string | null; text: string | null; here: string | null; needed: string | null; renew: string | null; business: number; sso: number }>();
  const { people, words, text, here, needed, business, sso } = read!;
  const renew: LicenseState["renew"] = read!.renew ? JSON.parse(read!.renew) : null;
  const said = text === null ? null : await saidBy(text);
  const license = said && typeof said === "object" ? { ...said, ended: hasEnded(said), elsewhere: said.for !== here } : null;
  // What 0.3.0 left in KV counts while there is no row. "work" there cannot be told from the default, so that owner is asked as well.
  const family = words === null ? (await resolveConfig(env)).LOCKER_WORDS === "family" : words === "family";
  const usedBy: LicenseState["usedBy"] = family ? "family" : words !== null || business || there.length + sso === OIDC_NAMES.length ? "company" : "unsaid";
  const answer = { usedBy, people, daysLeft: null, license, clockWrong: false, renew };
  if (family) return { ...answer, state: "not_needed" };
  if (license && !license.ended && !license.elsewhere) return { ...answer, state: "licensed" };
  if (people < FREE_BELOW) return { ...answer, state: "not_needed" };

  const today = dayOf(Date.now());
  const saved = needed && /^\d+$/.test(needed) ? Number(needed) : null;
  if (saved !== null && saved > today) return { ...answer, state: "reminder", daysLeft: REMINDER_DAYS, clockWrong: true };
  if (saved === null) await noteNeeded(env, today);
  // Once for each deployment, and once more after the end of a license of its own.
  const ended = license && !license.elsewhere && license.until ? dayOf(Date.parse(license.until)) + 1 : 0;
  const daysLeft = REMINDER_DAYS - (today - Math.max(saved ?? today, ended));
  return daysLeft > 0 ? { ...answer, state: "reminder", daysLeft } : { ...answer, state: "frozen" };
}

/** Lost, it is written by the next one who asks. Of two at once the first stays, and a value that is no day is replaced. */
async function noteNeeded(env: Env, today: number): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('${NEEDED_ROW}', ?1, '', ?2)
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE value = '' OR value GLOB '*[^0-9]*'`,
    ).bind(String(today), Date.now()).run();
  } catch (e) {
    console.error("Noting that a license is needed failed (non-fatal):", e);
  }
}
