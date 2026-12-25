import type { Env } from "../env";

/**
 * Whether a token signs anybody in, as SQL (TOKEN_SIGN_IN, src/lib/token-sign-in.ts). No row means on. Kept in D1, not in
 * KV like the settings beside it: whoever looks a token up asks this in the same statement, so off is off everywhere at
 * once and there is no unreadable setting to guess about. This file imports nothing that runs, because src/lib/identity.ts
 * and src/lib/tenancy.ts import each other and both build their SQL from it when they load.
 */
export const TOKENS_ON_SQL = `NOT EXISTS (SELECT 1 FROM sign_in_state WHERE name = 'TOKEN_SIGN_IN' AND value = 'off')`;

export const tokensOff = async (env: Env): Promise<boolean> =>
  !!(await env.DB.prepare(`SELECT 1 FROM sign_in_state WHERE name = 'TOKEN_SIGN_IN' AND value = 'off'`).first());

/**
 * The ways to sign in that can be switched off (src/lib/sign-in-methods.ts), by the kind of session each gives, and the row of each
 * beside the one above. Only 'off' counts: no row, or anything else in it, is on. In D1 for the same reasons as that one. If it cannot
 * be read, nobody is signed in at all, because sessions and people are there too: so there is no "not known" that opens or shuts one.
 */
export const METHOD_ROWS = { passkey: "PASSKEY_SIGN_IN", google: "GOOGLE_SIGN_IN", oidc: "SSO_SIGN_IN" } as const;
export type Method = keyof typeof METHOD_ROWS;
/** The owner's switch that lets admins change these. Only 'on' counts. Here and not with its readers: sign-in-methods.ts reads it while it loads. */
export const ADMINS_MAY = "ADMINS_CHANGE_SIGN_IN";
/** Whether the one whose row is named `row`, an SQL expression, is on. */
export const rowOnSql = (row: string) => `NOT EXISTS (SELECT 1 FROM sign_in_state sm WHERE sm.name = ${row} AND sm.value = 'off')`;
export const methodOnSql = (method: Method) => rowOnSql(`'${METHOD_ROWS[method]}'`);
/** The rows of those that are off, joined with commas, or null. */
export const METHODS_OFF_SQL = `(SELECT group_concat(sm.name) FROM sign_in_state sm WHERE sm.name IN ('${Object.values(METHOD_ROWS).join("', '")}') AND sm.value = 'off')`;
/** Whether each is off, in one read. */
export async function methodsOffNow(env: Env): Promise<(method: Method) => boolean> {
  const off = (await env.DB.prepare(`SELECT ${METHODS_OFF_SQL} AS off`).first<{ off: string | null }>())?.off?.split(",") ?? [];
  return (method) => off.includes(METHOD_ROWS[method]);
}
export const methodOff = async (env: Env, method: Method): Promise<boolean> =>
  !!(await env.DB.prepare(`SELECT 1 FROM sign_in_state WHERE name = ? AND value = 'off'`).bind(METHOD_ROWS[method]).first());

/** From this length on a random value cannot be guessed: for SETUP_CODE the least it takes, for AUTH_TOKEN what the owner is told (src/lib/guesses.ts). */
export const LONG_ENOUGH = 32;

/** SETUP_CODE while it can be used at all, or null. It is no token: src/passkeys/setup.ts is the only place that accepts it. */
export function setupCode(env: Env): string | null {
  const code = env.SETUP_CODE?.trim();
  if (!code) return null;
  if (code.length >= LONG_ENOUGH && code !== env.AUTH_TOKEN?.trim()) return code;
  console.error(`SETUP_CODE counts as not set: it has to be at least ${LONG_ENOUGH} characters, and not the same as AUTH_TOKEN.`);
  return null;
}

/**
 * The used setup codes a second time, outside the database: turning D1 back to an earlier moment also turns back
 * setup_codes_used. Only the hash, under a prefix of its own that nothing lists or cleans up, and without an end date.
 * KV can lag by about a minute, so setup_codes_used stays what lets a code through once.
 */
const spentCodeKey = (hash: string) => `setup-code-used:${hash}`;

/** Throws when KV cannot be read: then nobody can tell. */
export const spentCodeKept = async (env: Env, hash: string): Promise<boolean> => (await env.OAUTH_KV.get(spentCodeKey(hash))) !== null;

/** Tries twice. False when it is not written down. */
export async function keepSpentCode(env: Env, hash: string): Promise<boolean> {
  const put = () => env.OAUTH_KV.put(spentCodeKey(hash), String(Date.now()));
  return put().catch(put).then(() => true, (e) => {
    console.error("The used setup code could not be written down outside the database:", e);
    return false;
  });
}
