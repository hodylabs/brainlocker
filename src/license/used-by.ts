import { resolveConfig } from "../config";
import type { Env } from "../env";
import { adminEventStatement, notLogged } from "../lib/admin-audit";
import { json } from "../lib/http";
import type { Identity } from "../lib/identity";
import { TeamAdminError } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import type { CompanyFeature } from "./state";

/** Features for companies need "Used by: a company". ./freeze.ts asks these two around its own question, the first before it and the second after. */

const WORDS_SQL = `SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS'`;
const familyRefused = () => json({ ok: false, code: "family_not_company", error: 'This is for companies. A company is chosen under "Used by" in Settings > Lockers.' }, 409);

/** Straight from the row, not from what an isolate remembers for a minute. What 0.3.0 left in KV counts while there is no row. */
export async function refuseFamily(env: Env): Promise<Response | null> {
  const words = (await env.DB.prepare(WORDS_SQL).first<{ value: string }>())?.value ?? (await resolveConfig(env)).LOCKER_WORDS;
  return words === "family" ? familyRefused() : null;
}

/** Turning one on says that a company uses this, so that is written down first, with its line in the log. A choice that is there stays. */
export async function noteCompany(env: Env, auth: Identity): Promise<Response | null> {
  try {
    const [, , now] = await env.DB.batch<{ value: string }>([
      adminEventStatement(env, { actorId: auth.userId, event: "used_by_set", payload: { by: "company" } }, `NOT EXISTS (${WORDS_SQL}) AND ? = ${OWNER_ID_SQL}`, auth.userId),
      env.DB.prepare(
        `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'LOCKER_WORDS', 'work', ?1, ?2 WHERE ?1 = ${OWNER_ID_SQL} ON CONFLICT DO NOTHING`,
      ).bind(auth.userId, Date.now()),
      env.DB.prepare(WORDS_SQL),
    ]);
    return now.results[0]?.value === "family" ? familyRefused() : null;
  } catch (e) {
    return notLogged(e);
  }
}

const NAMES: Record<CompanyFeature, string> = {
  sync: "account sync", logs: "sending logs", roles: "Auditor or People manager", leavers: "keeping My Locker of people you remove", holds: "legal hold",
  retention: "keeping notes for a set time", networks: "allowed networks", apps: "AI app rules", sso: "single sign-on",
};

/** What to throw when "family" is chosen while these are on. */
export function companyStillOn(on: CompanyFeature[]): TeamAdminError | null {
  if (!on.length) return null;
  return Object.assign(new TeamAdminError(409, `Turn these off first, they are for companies: ${on.map((name) => NAMES[name]).join(", ")}.`, "company_settings_on"), { on });
}
