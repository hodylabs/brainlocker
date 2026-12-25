/**
 * What a People manager does with people: add somebody, email them an invite, suspend them and let them back in. Only with plain members,
 * and never so that they could take an account over: no answer of theirs holds a token or a link, and an invite goes only to somebody who
 * never signed in, by email, to the address on the account. Everything else about people is an admin's (src/lib/team-admin.ts).
 *
 * Each statement that writes asks all of it again: that they still have the role, that the session of this request still counts, and that
 * the person is still one they may reach. What comes with a change runs before it, on the same conditions, so a refusal changes nothing.
 */
import { liveSessionSql } from "../lib/live-session";
import { countInvite, ROOM_FOR_INVITE, tooManyInvites } from "../email-codes/codes";
import type { Env } from "../env";
import { FAMILY_SQL } from "../family/sql";
import { adminEventStatement, IF_CHANGED } from "../lib/admin-audit";
import { hashToken, ROLE_COUNTS } from "../lib/identity";
import { endSignInsOf } from "../lib/session";
import { addressNeeded, changedRows, createMember, generateToken, TeamAdminError, type TeamMember } from "../lib/team-admin";
import { HAS_SIGN_IN, INVITE_MS, PASSKEY_INVITE } from "../oidc/flow";
import { settleStatements } from "../scim/settle";

/** Who asks, and the hash of the session they ask with. */
export interface Manager { id: string; session: string }
type Action = "suspend" | "restore" | "invite";

const there = (u: string) => `(${u}.removed_at IS NULL OR ${u}.removed_at = 0)`;

/** That they are a People manager now, signed in with this session, in a way that counts for a role. No role counts in a family. */
function managerSql({ id, session }: Manager): { may: string; args: unknown[] } {
  const methods = Object.entries(ROLE_COUNTS).filter(([, counts]) => counts).map(([method]) => `'${method}'`).join(", ");
  return {
    may: `EXISTS (SELECT 1 FROM users a JOIN sessions s ON s.user_id = a.id WHERE a.id = ? AND a.role = 'people' AND a.suspended = 0 AND ${there("a")}
      AND s.id_hash = ? AND ${liveSessionSql("s", "?")} AND s.method IN (${methods}) AND NOT ${FAMILY_SQL})`,
    args: [id, session, Date.now()],
  };
}

/** Whom they reach, as the users row `u`. The manager is bound once. A child counts as one also while no family uses this. */
const REACHED = `u.role = 'member' AND u.id <> ? AND ${there("u")} AND NOT EXISTS (SELECT 1 FROM family_members fc WHERE fc.user_id = u.id AND fc.kind = 'child')`;
/**
 * That they come from a directory. Whoever suspended them, it may have switched them off since, and account sync notes that only for a
 * suspension of its own. By address too: somebody whose address is another entry's gets no row (suspend in src/scim/people.ts).
 */
const FROM_DIRECTORY = `EXISTS (SELECT 1 FROM scim_users d WHERE d.user_id = u.id OR lower(d.user_name) = lower(u.email))`;
const WHEN: Record<Action, string> = {
  suspend: "u.suspended = 0",
  restore: `u.suspended <> 0 AND NOT ${FROM_DIRECTORY}`,
  // A suspension takes the passkeys, so having none does not say that they never had one.
  invite: `u.suspended = 0 AND u.never_signed_in = 1 AND u.last_used_at IS NULL AND u.email_confirmed_at = 0 AND NOT ${HAS_SIGN_IN} AND COALESCE(u.email, '') <> ''`,
};
const maySql = (action: Action, by: Manager): [when: string, ...args: unknown[]] => {
  const { may, args } = managerSql(by);
  return [`${REACHED} AND ${WHEN[action]} AND ${may}`, by.id, ...args];
};

/** The question before a write, so that nothing at all runs for a refusal. Says why not. */
async function refuseUnless(env: Env, action: Action, by: Manager, userId: string): Promise<void> {
  const [when, ...args] = maySql(action, by);
  if (!(await env.DB.prepare(`SELECT 1 FROM users u WHERE u.id = ? AND ${when}`).bind(userId, ...args).first())) await whyNot(env, action, by, userId);
  if (action === "invite" && !(await env.DB.prepare(`SELECT 1 WHERE ${ROOM_FOR_INVITE}`).bind(null, null, Date.now()).first())) throw tooManyInvites();
}

async function whyNot(env: Env, action: Action, by: Manager, userId: string): Promise<never> {
  const { may, args } = managerSql(by);
  const u = await env.DB.prepare(
    `SELECT ${may} AS may, u.suspended, COALESCE(u.email, '') <> '' AS email, (${REACHED}) AS reached, ${FROM_DIRECTORY} AS fromDirectory
       FROM users u WHERE u.id = ? AND ${there("u")}`,
  ).bind(...args, by.id, userId).first<Record<"may" | "suspended" | "email" | "reached" | "fromDirectory", number>>();
  if (!u) throw new TeamAdminError(404, `No member found with ID: ${userId}`, "person_gone");
  if (!u.may) throw new TeamAdminError(403, "Forbidden", "role_ended");
  if (!u.reached) throw new TeamAdminError(403, "A People manager can do this only for ordinary members.", "not_plain_member");
  if (u.suspended && u.fromDirectory) throw new TeamAdminError(403, "This person comes from your directory. Only an admin can let them back in.", "from_directory");
  if (action === "invite") {
    if (u.suspended) throw new TeamAdminError(409, "This person is suspended. Restore them first", "person_suspended");
    if (!u.email) throw new TeamAdminError(409, "This person has no email address here. Ask an admin to add one or to invite them.", "no_address");
    throw new TeamAdminError(409, "This person may have signed in before. Ask an admin to invite them.", "signed_in_before");
  }
  throw changed();
}

const changed = () => new TeamAdminError(409, "Something changed meanwhile. Reload the page and try again.", "changed");
/** Why a write changed nothing that the question before it allowed. */
async function changedMeanwhile(env: Env, action: Action, by: Manager, userId: string): Promise<never> {
  await refuseUnless(env, action, by, userId);
  throw changed();
}

/** A plain member who is in no shared locker. Their token goes nowhere: not even its hash is told. */
export async function addPerson(env: Env, by: Manager, person: { name?: string; email?: string }): Promise<{ userId: string; name: string; email: string | null }> {
  if (!person.email?.trim()) throw addressNeeded();
  const { member } = await createMember(env, { ...person, manager: { id: by.id, ...managerSql(by) } }, (userId) => [
    adminEventStatement(env, { actorId: by.id, targetUserId: userId, event: "member_created", payload: { role: "member", hasEmail: !!person.email?.trim() } },
      "EXISTS (SELECT 1 FROM users WHERE id = ?)", userId),
  ]);
  return { userId: member.userId, name: member.name, email: member.email };
}

export async function setSuspended(env: Env, by: Manager, userId: string, suspended: boolean): Promise<void> {
  const action = suspended ? "suspend" : "restore";
  await refuseUnless(env, action, by, userId);
  const [when, ...args] = maySql(action, by);
  const before = suspended ? endSignInsOf(env, userId, when, ...args) : [];
  const done = await env.DB.batch([
    ...before,
    env.DB.prepare(`UPDATE users AS u SET suspended = ?, email_confirmed = '' WHERE u.id = ? AND ${when}`).bind(suspended ? 1 : 0, userId, ...args),
    adminEventStatement(env, { actorId: by.id, targetUserId: userId, event: suspended ? "member_suspended" : "member_unsuspended" }, IF_CHANGED),
    // Out of the lockers a directory group put them in, or back into them.
    ...settleStatements(env, { people: [userId] }),
  ]);
  if (!changedRows(done[before.length])) await changedMeanwhile(env, action, by, userId);
}

/**
 * An invite that `send` emails to `address`, the one the manager saw. Unlike an admin's (createInvite in src/oidc/flow.ts) it is told to
 * nobody, and how many go out in a day is limited. An earlier one goes only once this one is sent, and this one goes if it is not. `ready` is asked in between: whether an
 * email could go out now.
 */
export async function inviteByEmail(
  env: Env, by: Manager, userId: string, address: string, passkey: boolean, ready: () => Promise<(token: string, expiresAt: number) => Promise<boolean>>,
): Promise<void> {
  await refuseUnless(env, "invite", by, userId);
  const send = await ready();
  const token = `${passkey ? PASSKEY_INVITE : ""}${(await generateToken()).token}`;
  const now = Date.now();
  const [hash, expiresAt, [when, ...args]] = [await hashToken(token), now + INVITE_MS, maySql("invite", by)];
  const [made] = await env.DB.batch([
    env.DB.prepare(`INSERT INTO sign_in_invites (token_hash, user_id, created_by, expires_at) SELECT ?1, u.id, ?2, ?4 FROM users u WHERE u.id = ?5 AND lower(u.email) = lower(?6) AND ${ROOM_FOR_INVITE} AND ${when}`)
      .bind(hash, by.id, now, expiresAt, userId, address.trim(), ...args),
    countInvite(env, now),
    adminEventStatement(env, { actorId: by.id, targetUserId: userId, event: "sign_in_invited" }, IF_CHANGED),
  ]);
  if (!changedRows(made)) await changedMeanwhile(env, "invite", by, userId);
  const sent = await send(token, expiresAt).catch((e) => {
    console.error("A People manager's invite was not emailed:", e);
    return false;
  });
  // Only the ones made before it, so of two sent at the same moment the later stays. None if this one ended meanwhile.
  await (sent
    ? env.DB.prepare(`DELETE FROM sign_in_invites WHERE user_id = ?1 AND used_at IS NULL AND rowid < (SELECT n.rowid FROM sign_in_invites n WHERE n.token_hash = ?2)`).bind(userId, hash)
    : env.DB.prepare(`DELETE FROM sign_in_invites WHERE token_hash = ? AND used_at IS NULL`).bind(hash)).run();
  if (!sent) throw new TeamAdminError(502, "The email could not be sent. Try again later, or ask an admin to invite them.", "not_sent");
}

export interface Actions { may: Action[]; fromDirectory: boolean }
export const NO_ACTIONS: Actions = { may: [], fromDirectory: false };

/** What the manager may do about each person now, for the buttons. */
export async function actionsFor(env: Env, managerId: string): Promise<Map<string, Actions>> {
  const actions = Object.keys(WHEN) as Action[];
  const { results } = await env.DB.prepare(`SELECT u.id, ${actions.map((a) => `${WHEN[a]} AS "${a}"`).join(", ")}, ${FROM_DIRECTORY} AS fromDirectory FROM users u WHERE ${REACHED}`)
    .bind(managerId).all<{ id: string } & Record<Action | "fromDirectory", number>>();
  return new Map(results.map((r) => [r.id, { may: actions.filter((a) => r[a]), fromDirectory: !!r.fromDirectory }]));
}

/**
 * One person for somebody who sees people and is no admin: an Auditor, or with `actions` a People manager. Only what is named here:
 * nothing private is counted, and no locker is named.
 */
export const personForRole = (m: TeamMember & { passkeys: number; signIn?: unknown }, actions: Actions | null) => ({
  userId: m.userId, name: m.name, email: m.email, emailConfirmed: m.emailConfirmed, ...(m.child && { child: m.child }), role: m.role, suspended: m.suspended, lastUsedAt: m.lastUsedAt, seen: m.seen, passkeys: m.passkeys,
  ...(m.signIn !== undefined && { signIn: m.signIn }), ...actions,
});
