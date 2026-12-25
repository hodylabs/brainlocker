/**
 * SETUP_CODE: how the owner gets in when nothing else lets them, on a new install or after losing every way in. It does one
 * thing, once: make a passkey for whoever is the owner at that moment (restored, if they were suspended), and open its session. It is no token and opens no
 * other route. A used code is remembered for good, in the database (setup_codes_used) and outside it (keepSpentCode), so it
 * stays used even if the secret is left in place and the database is turned back.
 *
 * Whoever can set a Cloudflare secret can already change this Worker and its database, so the code gives nobody new power.
 */
import { initializeDatabase } from "../db/init";
import type { Env } from "../env";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { ensureIdentityReady, hashToken } from "../lib/identity";
import { endSessionsOf } from "../lib/session";
import { generateToken, TeamAdminError } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { keepSpentCode, METHOD_ROWS, methodOff, setupCode, spentCodeKept } from "../lib/token-setting";
import { revokeTools } from "../oauth/authorize";
import { readSignInSetting, SIGN_IN_DEFAULTS, writeSignInSetting } from "../oauth/sign-in-settings";
import { settingsState } from "../settings/secrets";
import { finishEnrolment, listPasskeys, MAX_PASSKEYS, startEnrolment, type Enroller } from "./store";

/** In KV, like the marks themselves, so that turning the database back does not undo it. */
export const SPENT_CODES_KEPT_KEY = "migration:setup-codes-kept:v1";
const RETRY_MS = 5 * 60_000;
let spentCodesKept = false;
let tryAfter = 0;

/** Test seam: forget what this isolate knows. */
export function resetSpentCodesKept(): void {
  spentCodesKept = false;
  tryAfter = 0;
}

/**
 * Once per install: codes used before 0.3.0 are only in the database, so write them down outside it too. Runs after the
 * answer to a request (src/index.ts) and never throws. Only a run that wrote down every one of them counts as done; until
 * then each isolate tries again every few minutes, and nobody waits for a run in progress.
 */
export async function keepEarlierSpentCodes(env: Env): Promise<void> {
  if (spentCodesKept || Date.now() < tryAfter) return;
  tryAfter = Date.now() + RETRY_MS;
  try {
    if (!(await env.OAUTH_KV.get(SPENT_CODES_KEPT_KEY))) {
      await initializeDatabase(env);
      const { results } = await env.DB.prepare(`SELECT hash FROM setup_codes_used`).all<{ hash: string }>();
      for (const { hash } of results) if (!(await spentCodeKept(env, hash)) && !(await keepSpentCode(env, hash))) return;
      await env.OAUTH_KV.put(SPENT_CODES_KEPT_KEY, String(Date.now()));
    }
    spentCodesKept = true;
  } catch (e) {
    console.error("Writing down the setup codes used earlier failed (tried again later):", e);
  }
}

/** One answer for a wrong code, a used one and none at all. */
export const CODE_REFUSED = "That setup code does not work here. If you have just set it in Cloudflare, it can take up to two minutes to arrive: try the same one again. Otherwise set a new SETUP_CODE there, of at least 32 characters.";
const NOT_NOW = "The settings cannot be read right now. Nothing was used up. Try again in a minute.";
const TOO_MANY = `You already have ${MAX_PASSKEYS} passkeys, which is the most there can be. Tick "Somebody else may have got in: end everything else of mine" to replace them. The code is still good.`;

/** The owner, if this is the code and it was never used. Asked at the start and again at the save. */
async function codeHolder(env: Env, sent: unknown): Promise<{ who: Enroller; hash: string; suspended: boolean }> {
  await ensureIdentityReady(env);
  const code = setupCode(env);
  // Hashes, so that how long the comparison takes says nothing about the code.
  const [hash, wanted] = await Promise.all([hashToken(typeof sent === "string" ? sent.trim() : ""), hashToken(code ?? "")]);
  const right = `u.id = ${OWNER_ID_SQL} AND NOT EXISTS (SELECT 1 FROM setup_codes_used WHERE hash = ?)`;
  const owner = code && hash === wanted
    ? await env.DB.prepare(`SELECT u.id, u.suspended FROM users u WHERE ${right}`).bind(hash).first<{ id: string; suspended: number }>() : null;
  if (!owner) throw new TeamAdminError(403, CODE_REFUSED);
  // Only for the right code, so a wrong one costs no KV read and learns nothing.
  const kept = await spentCodeKept(env, hash).catch((e) => {
    console.error("Setup: whether the code was used before could not be read:", e);
    throw new TeamAdminError(503, NOT_NOW);
  });
  if (kept) throw new TeamAdminError(403, CODE_REFUSED);
  return { hash, suspended: !!owner.suspended, who: { userId: owner.id, by: "setup", sql: right, bindings: [hash] } };
}

/** Whether REQUIRE_SSO, which refuses passkeys, has to go. Nothing goes on while nobody can tell. */
async function ssoInTheWay(env: Env): Promise<boolean> {
  const stored = await readSignInSetting(env, "REQUIRE_SSO");
  if ("problem" in stored && stored.problem === "unreadable") throw new TeamAdminError(503, NOT_NOW);
  return !("value" in stored && stored.value === "off");
}

/**
 * After a save that failed: REQUIRE_SSO "on" again, unless the code turns out to be spent, which would lock the owner out.
 * Asked after the write too: another setup may save its passkey in between, and it turns the setting off after its own save,
 * so whichever of the two comes last leaves it off. False when it stays off.
 */
async function ssoBackOn(env: Env, hash: string): Promise<boolean> {
  try {
    const spent = () => env.DB.prepare(`SELECT 1 FROM setup_codes_used WHERE hash = ?`).bind(hash).first();
    if (await spent()) return false;
    await writeSignInSetting(env, "REQUIRE_SSO", "on");
    if (!(await spent())) return true;
    await writeSignInSetting(env, "REQUIRE_SSO", SIGN_IN_DEFAULTS.REQUIRE_SSO);
    return false;
  } catch (e) {
    console.error("Setup: REQUIRE_SSO could not be turned on again:", e);
    return false;
  }
}

export async function startSetup(request: Request, env: Env, code: unknown) {
  const { who } = await codeHolder(env, code);
  await ssoInTheWay(env);
  return startEnrolment(request, env, who);
}

/** Saves the passkey and spends the code in one transaction: never one without the other. `onSsoOff` writes the line for that later: when it fails and REQUIRE_SSO stays turned off, or was saved without its lines. */
export async function finishSetup(
  request: Request, env: Env, body: { code?: unknown; response?: unknown; endOthers?: unknown }, name: string, onSsoOff: (userId: string) => void,
): Promise<{ userId: string; id: string; endedOthers: boolean; keyMissing: boolean; restored: boolean; deleteCode: boolean }> {
  const { who, hash, suspended } = await codeHolder(env, body.code);
  const { userId } = who;
  const endOthers = body.endOthers === true;
  const turnOff = await ssoInTheWay(env);
  if (!endOthers && (await listPasskeys(env, userId)).length >= MAX_PASSKEYS) throw new TeamAdminError(409, TOO_MANY, "too_many_passkeys");
  const now = Date.now();
  // A hash of something nobody knows, for the owner's stored token and as the newest AUTH_TOKEN: the one in use now, which
  // whoever got in may have, then counts as replaced (src/lib/tenancy.ts), and only a value never used here opens anything.
  const { tokenHash: nobodys } = await generateToken();
  const landed = "EXISTS (SELECT 1 FROM passkeys WHERE id = ?)";
  const wasOn = turnOff && await readSignInSetting(env, "REQUIRE_SSO").then((stored) => "value" in stored && stored.value === "on");
  let turnedOff = false;
  let withLines = true;
  const { id } = await finishEnrolment(request, env, who, body.response, name, {
    noLimit: endOthers,
    evenUnlogged: turnOff || await methodOff(env, "passkey"),
    // Before the code is spent: if this fails, the code still works. The other way round could spend it on a passkey that
    // REQUIRE_SSO refuses.
    before: async () => {
      if (!turnOff) return;
      await writeSignInSetting(env, "REQUIRE_SSO", SIGN_IN_DEFAULTS.REQUIRE_SSO).catch((e) => {
        console.error("Setup: REQUIRE_SSO could not be turned off:", e);
        throw new TeamAdminError(503, NOT_NOW);
      });
      turnedOff = true;
    },
    alongside: (made, logged) => { withLines = logged; return [
      // Passkeys are on again, or the one made here would open nothing: whoever can set the code can change that setting too. Also when the
      // log cannot be written: this is the owner's last way back.
      env.DB.prepare(`UPDATE sign_in_state SET value = 'on', updated_by = ?, updated_at = ? WHERE name = '${METHOD_ROWS.passkey}' AND value = 'off' AND ${landed}`).bind(userId, now, made),
      ...(logged ? [adminEventStatement(env, { actorId: userId, event: "setting_changed", payload: { name: METHOD_ROWS.passkey, old: "off", new: "on" } }, IF_CHANGED)] : []),
      ...(logged && turnedOff ? [adminEventStatement(env, { actorId: userId, targetUserId: userId, event: "setup_code_sso_off" }, landed, made)] : []),
      env.DB.prepare(`INSERT INTO setup_codes_used (hash, used_at, user_id) SELECT ?, ?, ? WHERE ${landed}`).bind(hash, now, userId, made),
      // Without settleStatements (src/scim/settle.ts), unlike any other restore: this is the owner, whom no group puts in a locker or takes out of one.
      env.DB.prepare(`UPDATE users SET suspended = 0 WHERE id = ? AND suspended = 1 AND ${landed}`).bind(userId, made),
      ...(endOthers ? [
        env.DB.prepare(`UPDATE users SET token_hash = ? WHERE id = ? AND ${landed}`).bind(nobodys, userId, made),
        // Never older than the one it replaces, whatever this Worker's clock says. Nobody's, so that the new value the owner may
        // set next is only written down: as a change of theirs it would end the passkey made here (src/lib/tenancy.ts).
        env.DB.prepare(`INSERT INTO owner_secrets (hash, user_id, created_at) SELECT ?, '', MAX(?, COALESCE((SELECT MAX(created_at) FROM owner_secrets), 0)) WHERE ${landed}`).bind(nobodys, now, made),
        env.DB.prepare(`UPDATE export_tokens SET revoked_at = ? WHERE created_by = ? AND revoked_at IS NULL AND ${landed}`).bind(now, userId, made),
        env.DB.prepare(`DELETE FROM user_identities WHERE user_id = ? AND ${landed}`).bind(userId, made),
        ...endSessionsOf(env, userId, landed, made),
        // What stops the AI tools they approved with a token (resolveIdentityByUserId). The others stop with the link and the passkeys.
        // The moment of this save, not of the request: an approval that got through with the old token until now is older.
        // Five seconds more, because approvals are dated by the Worker's clock and this by the database's. No good token exists yet.
        env.DB.prepare(
          `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'TOKEN_TOOLS_CUTOFF:' || ?1, CAST(MAX(?2, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) + 5000 AS TEXT), ?1, ?2 WHERE EXISTS (SELECT 1 FROM passkeys WHERE id = ?3)
           ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at
            WHERE CAST(excluded.value AS INTEGER) > CAST(sign_in_state.value AS INTEGER)`,
        ).bind(userId, now, made),
        env.DB.prepare(`DELETE FROM passkeys WHERE user_id = ? AND id <> ? AND ${landed}`).bind(userId, made, made),
      ] : []),
    ]; },
  }).catch(async (e) => {
    if (turnedOff && !(wasOn && await ssoBackOn(env, hash))) onSsoOff(userId);
    throw e;
  });
  if (turnedOff && !withLines) onSsoOff(userId);
  // The passkey is made: never fail now. The page then asks the owner to delete the secret instead.
  const deleteCode = !(await keepSpentCode(env, hash));
  // Again, now that the code is spent: another try that failed may have turned it back on meanwhile (ssoBackOn).
  await writeSignInSetting(env, "REQUIRE_SSO", SIGN_IN_DEFAULTS.REQUIRE_SSO).catch((e) => console.error("Setup: REQUIRE_SSO could not be turned off again:", e));
  // Only tidying up: none of these opens anything any more.
  if (endOthers) for (const holder of [userId, "owner"]) await revokeTools(env, holder, "all");
  // Passkeys sign nobody in until the owner resets a lost key, which only this session may be able to do. The passkey is made: never fail now.
  const keyMissing = await settingsState(env).then((state) => state.keyMissing, () => false);
  return { userId, id, endedOthers: endOthers, keyMissing, restored: suspended, deleteCode };
}

/** Whether the owner has anything that "end everything else" would end, for the page. */
export async function ownerHasOthers(env: Env): Promise<boolean> {
  await initializeDatabase(env);
  return !!(await env.DB.prepare(
    `SELECT 1 FROM users u WHERE u.id = ${OWNER_ID_SQL} AND (u.last_used_at IS NOT NULL OR EXISTS (SELECT 1 FROM passkeys x WHERE x.user_id = u.id)
        OR EXISTS (SELECT 1 FROM user_identities x WHERE x.user_id = u.id) OR EXISTS (SELECT 1 FROM export_tokens x WHERE x.created_by = u.id AND x.revoked_at IS NULL)
        OR EXISTS (SELECT 1 FROM setup_codes_used) OR EXISTS (SELECT 1 FROM owner_secrets))`,
  ).first());
}
