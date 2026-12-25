/**
 * When a person's email address may sign them in.
 *
 * The rule: an address counts only after its holder confirmed it with a code sent to it, while signed in with a passkey, single
 * sign-on or AUTH_TOKEN itself. Whoever types an address for somebody (an admin, the account sync, the person) gives no way in by that:
 *  - Any change by anybody ends the confirmation, in the statement that changes it, and the old address is told if email is set up.
 *    Changing it back does not bring the confirmation back.
 *  - What was confirmed is stored as an address, and compared with the one on the account. A write that forgot to end it still ends it.
 *  - It ends with the person's passkeys: a removal, a suspension, a token reset, an unlink, or "end everything else" at /setup. So an
 *    address freed by a removal is nobody's way in, and somebody brought back confirms again.
 *  - 0.4.0 and older know nothing of this. While one of them runs on the database, triggers end a confirmation for the same reasons
 *    (address_confirmation_* in src/db/init.ts). One case leaves them no trace: an unlink of somebody who has no link, no passkey and
 *    no session. docs/help/updating.md says to suspend that person.
 *  - Two accounts whose addresses differ only in upper and lower case (possible before 0.5.0) are one mailbox: neither may use it.
 *  - The account sync acts for the owner, who alone makes its token. It can end a confirmation, an admin's too, and never makes one.
 *    That the sync matched an account by its address, or that the owner agreed to such a match, is no confirmation here, and a
 *    confirmation here says nothing to the sync: the two never read each other.
 *    By hand only the owner and the admin themselves change an admin's address (signInBySql).
 *  - Everything else hangs on the account and never on the address: passkeys, the links of Google and single sign-on, a token, and what
 *    they opened. So another address shuts nobody out, and lets nobody in: not who holds the old one, nor who holds the new one. Whoever
 *    does not trust a way in that is there has to remove it. Unused invites went to the old address and end with it.
 *  - Somebody the directory sent stays the same person by the names it gave them, whatever address is typed here. Somebody it never sent
 *    is found by address: after a change its old address is somebody new, and the new one is this account. The sync signs nobody in either way.
 *  - A child account never uses its address: a parent may read a child's mail, and what the child answers has to be the child's own.
 */

import { FAMILY_SQL } from "../family/sql";
import { besideSsoSql } from "../lib/sso-rules";
import { OWNER_ID_SQL } from "../lib/tenancy";

/**
 * `value` as an address to write, on every path that writes one. If somebody else here has the same mailbox in other letters, it is
 * their spelling, which idx_users_email refuses: so two writes at the same time cannot both land, and the whole batch is undone.
 * That index cannot ignore case itself: it could not be built where two such accounts are left from before 0.5.0.
 * `person`: the users row that is written, which keeps the address it has. Without it, a new one.
 */
export const oneMailboxSql = (value: string, person?: string) => `COALESCE((SELECT other.email FROM users other
  WHERE lower(other.email) = lower(${value}) AND (other.removed_at IS NULL OR other.removed_at = 0)${person ? ` AND other.id <> ${person}.id AND ${person}.email IS NOT ${value}` : ""} LIMIT 1), ${value})`;

/** For the SET of an UPDATE of `users`, called `person` there: the new address, `value`, and the end of the confirmation if it is another one. `value` is used more than once, so number its parameters. */
export const setAddressSql = (value: string, person = "users") =>
  `email = ${oneMailboxSql(value, person)}, email_confirmed = CASE WHEN ${person}.email IS ${value} THEN email_confirmed ELSE '' END`;

/** Whether the address on the users row `u` was confirmed, still stands, and is one person's only. Who may use it is asked elsewhere. */
export const addressConfirmedSql = (u: string) => `(${u}.email_confirmed <> '' AND ${u}.email_confirmed = lower(${u}.email)
  AND NOT EXISTS (SELECT 1 FROM users twin WHERE twin.id <> ${u}.id AND lower(twin.email) = lower(${u}.email) AND (twin.removed_at IS NULL OR twin.removed_at = 0)))`;

/** The row of the owner's switch. No row is off, "on" is for members, "admins" for admins too. */
export const EMAIL_CODES = "EMAIL_CODES";

/**
 * Whether the person on the users row `u` is one codes are for. Never the owner, whatever is switched on: a mailbox would open
 * everything here, and be a way around the setup code. Nor somebody who has single
 * sign-on while the owner allows them no codes beside it (src/lib/sso-rules.ts), nor somebody who is, or is asked to be, a child in a family.
 */
export const codesForSql = (u: string, sso: string) => `(${u}.suspended = 0 AND (${u}.removed_at IS NULL OR ${u}.removed_at = 0) AND ${u}.id <> ${OWNER_ID_SQL}
  AND EXISTS (SELECT 1 FROM sign_in_state ec WHERE ec.name = '${EMAIL_CODES}' AND (ec.value = 'admins' OR (ec.value = 'on' AND ${u}.role = 'member')))
  AND ${besideSsoSql("email", `${u}.id`, sso)}
  AND NOT EXISTS (SELECT 1 FROM family_members ef WHERE ef.user_id = ${u}.id AND ef.kind = 'child' AND ${FAMILY_SQL}))`;

/** Whether a code opens the account on the users row `u`. Asked again by everything a code opened: a session, an AI app. `sso` as in src/lib/sso-rules.ts, in both. */
export const codeOpensSql = (u: string, sso: string) => `(${codesForSql(u, sso)} AND ${addressConfirmedSql(u)})`;
