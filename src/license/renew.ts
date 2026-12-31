import type { Env } from "../env";
import { initializeDatabase } from "../db/init";
import { adminEventStatement, IF_CHANGED, notLogged } from "../lib/admin-audit";
import { changeEvenUnlogged } from "../lib/token-sign-in";
import { changesOf } from "../memory/versions";
import { readJson, requestLimits } from "../notify/request";
import { deploymentId } from "./deployment";
import { checkLicense, dayOf, LICENSE_ROW, licenseState, RENEW_ROW, type RenewResult } from "./state";

/**
 * "Renew by itself": the nightly run fetches the next license of a yearly one, so that nobody has to paste it. Off until an admin turns
 * it on, and then the only thing this app ever sends us: the license text that is here, which is also the proof that the next one may be had.
 */
/** Here and in no setting, so that nobody can have the license sent elsewhere. */
export const RENEW_URL = "https://buy.brainlocker.dev/api/renew";
/** A yearly license runs 14 days longer than the paid year, so that long before its end it is renewed. */
const DAYS_BEFORE = 14, DAYS_AFTER = 30;
const MAX_ANSWER_BYTES = 8192;

/** On: nothing without its line in the activity log. Off: in any case. Returns whether there is a line, or the refusal. */
export async function switchRenew(env: Env, actorId: string, on: boolean): Promise<boolean | Response> {
  if (!on) return (await changeEvenUnlogged(env, [env.DB.prepare(`DELETE FROM sign_in_state WHERE name = '${RENEW_ROW}' RETURNING name`)], { actorId, event: "license_renew_off" })).logged;
  try {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('${RENEW_ROW}', 'on', ?1, ?2) ON CONFLICT DO NOTHING`).bind(actorId, Date.now()),
      adminEventStatement(env, { actorId, event: "license_renew_on" }, IF_CHANGED),
    ]);
    return true;
  } catch (e) {
    return notLogged(e);
  }
}

/** What the shop says to this license: the next text, null for none, or undefined when there was no good answer. */
async function askForNext(license: string): Promise<string | null | undefined> {
  try {
    const res = await fetch(RENEW_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ license }), ...requestLimits() });
    if (res.status !== 200) {
      await res.body?.cancel();
      return undefined;
    }
    const said = await readJson(res, MAX_ANSWER_BYTES);
    return typeof said?.text === "string" ? said.text : said?.none === true ? null : undefined;
  } catch {
    return undefined;
  }
}

/** Once a night, from the nightly run only. Off, it is one read. The answer is somebody else's text: it passes what a pasted one does, and more. */
export async function renewLicense(env: Env): Promise<void> {
  await initializeDatabase(env);
  const row = await env.DB.prepare(
    `SELECT value AS result, updated_at AS at, (SELECT value FROM sign_in_state WHERE name = '${LICENSE_ROW}') AS text,
       (SELECT updated_at FROM sign_in_state WHERE name = '${LICENSE_ROW}') AS saved FROM sign_in_state WHERE name = '${RENEW_ROW}'`,
  ).first<{ result: string; at: number; text: string | null; saved: number }>();
  const today = dayOf(Date.now());
  if (!row?.text || (row.result !== "on" && dayOf(row.at) === today)) return;
  const { usedBy, license: now } = await licenseState(env);
  if (usedBy !== "company" || now?.kind !== "yearly" || now.elsewhere) return;
  const until = dayOf(Date.parse(now.until!));
  if (today < until - DAYS_BEFORE || today > until + DAYS_AFTER) return;

  // Written down as failed before asking, so a run that is ended here does not ask again tonight. Of two runs one goes on, and none after it was turned off.
  const asked = Date.now();
  const note = (result: RenewResult, before: string, at: number) =>
    env.DB.prepare(`UPDATE sign_in_state SET value = ?1, updated_at = ?2 WHERE name = '${RENEW_ROW}' AND value = ?3 AND updated_at = ?4`).bind(result, asked, before, at);
  if (!changesOf(await note("failed", row.result, row.at).run())) return;

  const text = await askForNext(row.text);
  if (text === null) return void await note("none", "failed", asked).run();
  const next = text === undefined ? null : await checkLicense(text, await deploymentId(env));
  if (!next || next.problem !== null || next.license.kind !== "yearly" || next.license.until! <= now.until!) {
    // No error to report: a busy or closed shop is asked again the next night.
    console.warn(`The next license could not be fetched: ${next ? "what came does not count here" : "no good answer"}`);
    return;
  }
  const { id, kind, until: end } = next.license;
  // Not over one that somebody pasted meanwhile, even the same one again, and not when it was turned off meanwhile, also when it is on again.
  await env.DB.batch([
    env.DB.prepare(`UPDATE sign_in_state SET value = ?1, updated_by = '', updated_at = ?2 WHERE name = '${LICENSE_ROW}' AND value = ?3 AND updated_at = ?5
      AND EXISTS (SELECT 1 FROM sign_in_state WHERE name = '${RENEW_ROW}' AND value = 'failed' AND updated_at = ?4)`).bind(next.text, Date.now(), row.text, asked, row.saved),
    adminEventStatement(env, { actorId: "", event: "license_renewed", payload: { license: id, kind, until: end } }, IF_CHANGED),
    env.DB.prepare(`UPDATE sign_in_state SET value = CASE WHEN ${IF_CHANGED} THEN 'renewed' ELSE 'none' END WHERE name = '${RENEW_ROW}' AND value = 'failed' AND updated_at = ?1`).bind(asked),
  ]);
}
