/**
 * What a business allows people who have single sign-on: whether they may also come in with a passkey, Google or an emailed code, and
 * from which Google Workspace domains "Sign in with Google" is accepted for everybody.
 *
 * Kept as rows of `sign_in_state`, like the switches of each way (src/lib/token-setting.ts), and asked in the same statement that looks
 * the person up, so a rule holds at once for sessions and AI apps from before it. No row is today's behaviour: everything is allowed.
 *
 * "Has single sign-on" is a link to the provider that is set up now, switched on or not. One to a provider from before opens nothing, so it
 * binds nobody either. The owner is exempt from all of it, or one wrong rule could shut out the only person who can change it.
 *
 * This is not REQUIRE_SSO, which refuses every other way for everybody, also for people who have no single sign-on.
 */
import type { Env } from "../env";
import type { GOOGLE_ISSUER, GOOGLE_LINK } from "../oidc/client";
import { OWNER_ID_SQL } from "./owner-sql";

export const BESIDE_SSO_ROWS = { passkey: "SSO_ALSO_PASSKEY", google: "SSO_ALSO_GOOGLE", email: "SSO_ALSO_CODES" } as const;
export type BesideSso = keyof typeof BESIDE_SSO_ROWS;
/** What links of accounts at Google are filed under: those of "Sign in with Google", and those of single sign-on where Google is its provider (src/oidc/client.ts, which loads after this file). */
const AT_GOOGLE = ["google", "https://accounts.google.com"] as const satisfies readonly [typeof GOOGLE_LINK, typeof GOOGLE_ISSUER];
/** The allowed domains, joined with commas. No row, or an empty one: any Google account. */
export const GOOGLE_DOMAINS = "GOOGLE_DOMAINS";

/**
 * `user` is SQL for a person's ID, in all of these, and `sso` is the place where ssoIssuerNow (src/oidc/client.ts) is bound: "" while no
 * provider is set up, null when that cannot be read, and then any link counts.
 */
const bound = (user: string, sso: string) => `(EXISTS (SELECT 1 FROM user_identities si WHERE si.user_id = ${user} AND si.issuer <> 'google' AND si.issuer = COALESCE(${sso}, si.issuer)) AND ${user} <> ${OWNER_ID_SQL})`;

/** Whether `user` may use this way, as far as these rules go. */
export const besideSsoSql = (way: BesideSso, user: string, sso: string) =>
  `NOT (EXISTS (SELECT 1 FROM sign_in_state sr WHERE sr.name = '${BESIDE_SSO_ROWS[way]}' AND sr.value = 'off') AND ${bound(user, sso)})`;

/** The rows of `methods` that are off for everybody and those of these rules that are off for whoever has a link of single sign-on, as `user` has, joined with commas, or null. Of which provider is asked by whoever reads it (src/lib/identity.ts). */
export const waysOffSql = (methods: readonly string[], user: string) =>
  `(SELECT group_concat(sm.name) FROM sign_in_state sm WHERE sm.value = 'off' AND (sm.name IN ('${methods.join("', '")}')
     OR (sm.name IN ('${Object.values(BESIDE_SSO_ROWS).join("', '")}') AND ${bound(user, "NULL")})))`;

/** How the domain `hd` stands with `domains`, joined with commas: null when it is one of them. `hd` is what Google signed (src/oidc/client.ts), "" for an account of no domain. */
export const domainStandsSql = (hd: string, domains: string) =>
  `CASE WHEN ${hd} IS NULL THEN 'unknown' WHEN ${hd} <> '' AND instr(',' || ${domains} || ',', ',' || ${hd} || ',') > 0 THEN NULL ELSE 'refused' END`;
/**
 * How a link to `issuer` of `user` stands with the allowed domains: null when it may be used, as every link that is not to Google may,
 * "unknown" when Google has not said its domain since this version came, "refused" otherwise. The one question about domains, for the
 * button and for Google as single sign-on.
 */
export const domainSql = (issuer: string, hd: string, user: string) =>
  `(SELECT ${domainStandsSql(hd, "gd.value")}
     FROM sign_in_state gd WHERE gd.name = '${GOOGLE_DOMAINS}' AND gd.value <> '' AND ${issuer} IN ('${AT_GOOGLE.join("', '")}') AND ${user} <> ${OWNER_ID_SQL})`;

/** Whether these rules let the person use their link, the row `i` of user_identities. `sso` as above. */
export const linkAllowedSql = (i: string, sso: string) =>
  `(${domainSql(`${i}.issuer`, `${i}.hd`, `${i}.user_id`)} IS NULL AND (${i}.issuer <> 'google' OR ${besideSsoSql("google", `${i}.user_id`, sso)}))`;

type Way = BesideSso | "oidc";
const linkRefused = (user: string, issuers: string) =>
  `EXISTS (SELECT 1 FROM user_identities di WHERE di.user_id = ${user} AND ${issuers} AND ${domainSql("di.issuer", "di.hd", "di.user_id")} = 'refused')`;
/** What these rules refuse `user` right now, in SQL. A domain that is not known yet is no refusal: that sign-in waits. `sso` as above. */
const refusedSql = (user: string, sso: string): Record<Way, string> => ({
  passkey: `NOT ${besideSsoSql("passkey", user, sso)}`,
  google: `(NOT ${besideSsoSql("google", user, sso)} OR ${linkRefused(user, "di.issuer = 'google'")})`,
  email: `NOT ${besideSsoSql("email", user, sso)}`,
  oidc: linkRefused(user, "di.issuer <> 'google'"),
});
const anyRefused = (way: string, user: string, sso: string) => `(${Object.entries(refusedSql(user, sso)).map(([w, sql]) => `(${way} = '${w}' AND ${sql})`).join(" OR ")})`;

/** With a person's ID: the row that says until when a connection of theirs, approved this way, has ended. Asked for with the person (src/lib/identity.ts). */
export const ruleCutoffRow = (way: Way) => `RULE_CUTOFF:${way}:`;

/**
 * Ends what the rules refuse right now: the sessions, and with a row for each person their AI apps, which only KV lists. It goes before
 * whatever can make them refuse less: another rule, another provider, another domain. So whoever was refused signs in again, and nothing
 * comes back by itself. Two statements however many people there are. `userId`: only theirs. The end is now and not 0, or the
 * confirmed address would go too (address_confirmation_session in src/db/init.ts).
 */
export const endRefused = (env: Env, sso: string | null, userId: string | null = null): D1PreparedStatement[] => {
  const now = Date.now();
  return [
    env.DB.prepare(`UPDATE sessions SET expires_at = ?1 WHERE expires_at > ?1 AND (?3 IS NULL OR user_id = ?3) AND ${anyRefused("sessions.method", "sessions.user_id", "?2")}`).bind(now, sso, userId),
    env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at)
       SELECT 'RULE_CUTOFF:' || w.way || ':' || u.id, CAST(?1 AS TEXT), '', ?1 FROM users u, (SELECT 'passkey' AS way UNION ALL SELECT 'google' UNION ALL SELECT 'email' UNION ALL SELECT 'oidc') w
        WHERE (?3 IS NULL OR u.id = ?3) AND ${anyRefused("w.way", "u.id", "?2")}
       ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        WHERE CAST(excluded.value AS INTEGER) > CAST(sign_in_state.value AS INTEGER)`,
    ).bind(now, sso, userId),
  ];
};
