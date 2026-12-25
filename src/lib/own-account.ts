/** What GET /team/me says of the account of whoever asks. */
import { addressConfirmedSql } from "../email-codes/address";
import type { Env } from "../env";
import { CHILD_ACCOUNT_SQL } from "../family/sql";

const NEW_SIGN_IN_MS = 7 * 86_400_000;
/**
 * The newest way to sign in of `u` since ?2, told on the dashboard as well as by mail (tellSignInAdded). Not somebody's only one: whoever
 * just accepted an invite knows. An admin hears of a first one too.
 */
const NEW_SIGN_IN_SQL = `(SELECT json_object('way', n.way, 'at', n.at) FROM (
    SELECT 'passkey' AS way, k.created_at AS at FROM passkeys k WHERE k.user_id = u.id
    UNION ALL SELECT CASE i.issuer WHEN 'google' THEN 'google' ELSE 'sso' END, i.created_at FROM user_identities i WHERE i.user_id = u.id) n
  WHERE n.at > ?2 AND (u.role = 'admin' OR (SELECT COUNT(*) FROM passkeys k WHERE k.user_id = u.id) + (SELECT COUNT(*) FROM user_identities i WHERE i.user_id = u.id) > 1)
  ORDER BY n.at DESC LIMIT 1)`;

export async function ownAccount(env: Env, userId: string) {
  const row = await env.DB.prepare(
    `SELECT u.id AS userId, u.name, u.email, u.role, ${addressConfirmedSql("u")} AS emailConfirmed, ${CHILD_ACCOUNT_SQL("u.id")} AS child, ${NEW_SIGN_IN_SQL} AS newSignIn
       FROM users u WHERE u.id = ?1 AND (u.removed_at IS NULL OR u.removed_at = 0)`,
  ).bind(userId, Date.now() - NEW_SIGN_IN_MS).first<{ userId: string; name: string; email: string | null; role: string; emailConfirmed: number; child: number; newSignIn: string | null }>();
  if (!row) return null;
  const { emailConfirmed, child, newSignIn, ...rest } = row;
  return { ...rest, emailConfirmed: !!emailConfirmed, ...(child && { child: true }), ...(newSignIn && { newSignIn: JSON.parse(newSignIn) as { way: string; at: number } }) };
}
