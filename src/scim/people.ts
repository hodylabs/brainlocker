import { resolveConfig } from "../config";
import type { Env } from "../env";
import { setAddressSql } from "../email-codes/address";
import { endSignInsOf } from "../lib/session";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { withoutLink } from "../notify/text";
import { findSecret } from "../secrets/guard";
import { changedRows, createMember, EMAIL_SHAPE, MAX_MEMBER_EMAIL_LENGTH, MAX_MEMBER_NAME_LENGTH, TeamAdminError } from "../lib/team-admin";
import { OFF_BY_SYNC, WAITS } from "../license/waiting";
import { ScimError, type Change, type Filter, type Profile } from "./request";
import { endConfirmation, mayNameSql, settleStatements } from "./settle";

/**
 * People, as an identity provider's account sync sees and changes them.
 *
 * What a sync can do: add a plain member, rename one, change their email, suspend them, and lift a suspension
 * it made itself. What it cannot: see or touch the owner, change a role, learn a credential, lift an admin's
 * suspension, or erase anything. DELETE suspends and hides the person from the sync; their memories stay
 * until an admin removes them on the Team screen.
 *
 * Every member with an email is visible, so a provider can take over people who were here before it.
 */
export interface Person {
  id: string;
  name: string;
  active: boolean;
  /** The directory added them, and they could never sign in yet (../license/waiting.ts). */
  neverIn: boolean;
  createdAt: number;
  updatedAt: number;
  profile: Profile;
  /** The one their account has here. */
  address: string | null;
  /** Whether the address the directory gave is the userName, or it gave none. */
  byName: boolean;
  /** Our row for them as it was read, or null. A write goes ahead only while it is still this. */
  stored: { userName: string; externalId: string | null; profile: string } | null;
}

const NOT_REMOVED = "(u.removed_at IS NULL OR u.removed_at = 0)";
/** The people this sync may touch: ?1 is the owner when the request came, and whoever is the owner when the statement runs is out of reach too. */
const REACHABLE = `u.id <> ?1 AND u.id <> ${OWNER_ID_SQL} AND ${NOT_REMOVED}`;
const FROM = `FROM users u LEFT JOIN scim_users s ON s.user_id = u.id
  WHERE ${REACHABLE} AND COALESCE(s.user_name, u.email, '') <> ''`;
const COLUMNS = `u.id, u.name, u.email, u.suspended, u.created_at AS createdAt, s.synced_at AS updatedAt,
  s.user_name AS userName, s.external_id AS externalId, s.profile, s.suspended_by_sync AS mark`;
/** What the provider can see: not the people it deleted. */
const SHOWN = "s.deleted_at IS NULL";
const WHERE: Record<Filter["by"], string> = {
  id: "u.id = ?2",
  userName: "lower(COALESCE(s.user_name, u.email)) = lower(?2)",
  externalId: "s.external_id = ?2",
  // The address resource() sends back, which for someone the sync has written is not always the one notices go to.
  email: "lower(CASE WHEN s.user_id IS NULL THEN u.email ELSE COALESCE(json_extract(s.profile, '$.email'), CASE WHEN lower(u.email) <> lower(s.user_name) THEN u.email END) END) = lower(?2)",
};

interface Row {
  id: string; name: string; email: string | null; suspended: number; createdAt: number; updatedAt: number | null;
  userName: string | null; externalId: string | null; profile: string | null; mark: number | null;
}

function toPerson(row: Row): Person {
  const profile: Profile = row.userName === null
    ? { userName: row.email ?? "", displayName: row.name, ...(row.email && { email: row.email }) } // here before the sync
    : { ...JSON.parse(row.profile ?? "{}") as Omit<Profile, "userName">, userName: row.userName, ...(row.externalId && { externalId: row.externalId }) };
  const byName = row.userName === null || (profile.email ?? profile.userName).toLowerCase() === profile.userName.toLowerCase();
  // None from the directory, but one they or an admin entered here. One that is only the userName is not repeated.
  if (!profile.email && row.email && row.email.toLowerCase() !== profile.userName.toLowerCase()) profile.email = row.email;
  return { id: row.id, name: row.name, active: !row.suspended, neverIn: (row.mark ?? 0) > 1, createdAt: row.createdAt, updatedAt: row.updatedAt ?? row.createdAt, profile, address: row.email, byName,
    stored: row.userName === null ? null : { userName: row.userName, externalId: row.externalId, profile: row.profile ?? "{}" } };
}

/** The name shown here. Ours are shorter than a provider may send; the full value stays in the profile. */
function memberName(p: Profile): string {
  const full = withoutLink(p.displayName || p.formatted || [p.givenName, p.familyName].filter(Boolean).join(" ") || p.userName);
  let name = "";
  for (const character of full || withoutLink(p.userName)) { // whole characters, counted the way createMember counts
    if (name.length + character.length > MAX_MEMBER_NAME_LENGTH) break;
    name += character;
  }
  return name.trim();
}

const FIELDS = ["userName", "externalId", "displayName", "formatted", "givenName", "familyName", "email"] as const satisfies (keyof Profile)[];
const isAddress = (email: string) => email.length <= MAX_MEMBER_EMAIL_LENGTH && EMAIL_SHAPE.test(email);
/** The address notices go to: the one sent, else a userName that is one. */
function memberEmail(p: Profile): string | null {
  const email = (p.email ?? p.userName).trim();
  return isAddress(email) ? email : null;
}

const lastAdmin = () => new ScimError(400, "This is the last active admin, so they cannot be suspended", "mutability");
const taken = () => new ScimError(409, "Someone here already has that userName or email. Ask an admin of this Brain Locker: the People screen shows which account has that address. They can change its address with POST /team/profile or, if the account was removed, erase its name and address", "uniqueness");
const isTaken = (e: unknown) => (e instanceof TeamAdminError && e.status === 409)
  || /UNIQUE constraint failed/i.test(String((e as { message?: string })?.message ?? e));

export async function findPeople(
  env: Env, ownerId: string, filter: Filter | null, start: number, count: number,
): Promise<{ total: number; people: Person[] }> {
  const where = filter ? ` AND ${WHERE[filter.by]}` : "";
  const args = filter ? [ownerId, filter.value] : [ownerId];
  const n = args.length;
  const [total, page] = await env.DB.batch<Row & { n: number }>([
    env.DB.prepare(`SELECT COUNT(*) AS n ${FROM} AND ${SHOWN}${where}`).bind(...args),
    env.DB.prepare(`SELECT ${COLUMNS} ${FROM} AND ${SHOWN}${where} ORDER BY u.created_at, u.id LIMIT ?${n + 1} OFFSET ?${n + 2}`).bind(...args, count, start - 1),
  ]);
  return { total: total.results[0].n, people: page.results.map(toPerson) };
}

export async function getPerson(env: Env, ownerId: string, id: string): Promise<Person> {
  const row = await env.DB.prepare(`SELECT ${COLUMNS} ${FROM} AND ${SHOWN} AND ${WHERE.id}`).bind(ownerId, id).first<Row>();
  if (!row) throw new ScimError(404, `No user with id ${id}`);
  return toPerson(row);
}

/** Refuses an address that is not one, a value that is a password or key (the Team screen refuses those too), and a userName or email that is someone else's, whatever its case. */
async function assertUsable(env: Env, userId: string, p: Profile): Promise<void> {
  // A userName that is an address becomes theirs, so one with a character nobody sees must not pass as another name either.
  if ((p.email !== undefined && !isAddress(p.email.trim())) || (p.userName.includes("@") && /[\p{C}\p{DI}\u2800]/u.test(p.userName))) throw new ScimError(400, "That does not look like an email address", "invalidValue");
  if (findSecret(await resolveConfig(env), ...FIELDS.map((f) => p[f]))) {
    throw new ScimError(400, "One of these values looks like a password or key, so it was not saved", "invalidValue");
  }
  const clash = await env.DB.prepare(
    `SELECT 1 FROM users u LEFT JOIN scim_users s ON s.user_id = u.id
      WHERE u.id <> ?1 AND ${NOT_REMOVED}
        AND (lower(COALESCE(s.user_name, u.email)) = lower(?2) OR lower(u.email) = lower(?3)) LIMIT 1`,
  ).bind(userId, p.userName, memberEmail(p) ?? p.userName).first();
  if (clash) throw taken();
}

const columnsOf = ({ userName, externalId, ...rest }: Profile) => [userName, externalId ?? null, JSON.stringify(rest)] as const;

/** Their row, for someone who has none yet. `trust`: whether the sync makes the account with it, or found it here (certainSql in settle.ts). */
function newRow(env: Env, ownerId: string, userId: string, profile: Profile, orIgnore = false, trust: "here" | "sync" = "here"): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT ${orIgnore ? "OR IGNORE " : ""}INTO scim_users (user_id, user_name, external_id, profile, suspended_by_sync, synced_at, trust)
     SELECT u.id, ?3, ?4, ?5, 0, ?6, ?7 FROM users u WHERE u.id = ?2 AND ${REACHABLE}`,
  ).bind(ownerId, userId, ...columnsOf(profile), Date.now(), trust);
}

/** Placed right after another write in a batch: only if that one changed a row. D1 runs a batch on one connection, in order. */
const ifLanded = (after: boolean) => (after ? " AND changes() > 0" : "");

/** The last statement of restoreStatements and of suspendStatements, for the write of the row itself: only that one says whether this request was still the latest. */
const restoreMark = ({ active, newWait }: { active: boolean; newWait: boolean }) => {
  const [from, to] = active ? [OFF_BY_SYNC, newWait ? WAITS : OFF_BY_SYNC] : [WAITS, OFF_BY_SYNC];
  return `, suspended_by_sync = CASE suspended_by_sync WHEN ${from} THEN ${to} ELSE suspended_by_sync END`;
};

/** Lifting a suspension this sync made. Never an admin's, and never for someone the provider has deleted. With `newWait` somebody who was never in waits instead. */
const restoreStatements = (env: Env, ownerId: string, userId: string, newWait: boolean, after = false): D1PreparedStatement[] => [
  env.DB.prepare(
    `UPDATE users AS u SET suspended = 0 WHERE u.id = ?2 AND ${REACHABLE} AND u.suspended = 1
        AND EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = u.id AND s.suspended_by_sync IN (1${newWait ? "" : `, ${WAITS}, ${OFF_BY_SYNC}`}) AND s.deleted_at IS NULL)${ifLanded(after)}`,
  ).bind(ownerId, userId),
  env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = 0 WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.suspended = 0)`).bind(userId),
  ...(newWait && !after ? [env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = ${WAITS} WHERE user_id = ? AND suspended_by_sync = ${OFF_BY_SYNC} AND deleted_at IS NULL`).bind(userId)] : []),
];

/** Never the owner, and never the last active admin. The rule is in the write, so two at once cannot both pass. */
function suspendStatements(env: Env, ownerId: string, userId: string, after = false): D1PreparedStatement[] {
  const maySuspend = `u.id = ?2 AND ${REACHABLE} AND u.suspended = 0 AND (u.role <> 'admin' OR EXISTS (
      SELECT 1 FROM users o WHERE o.id <> u.id AND o.role = 'admin' AND o.suspended = 0 AND (o.removed_at IS NULL OR o.removed_at = 0)))`;
  return [
    env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = 1 WHERE user_id = ?2 AND EXISTS (SELECT 1 FROM users u WHERE ${maySuspend})${ifLanded(after)}`).bind(ownerId, userId),
    env.DB.prepare(`UPDATE users AS u SET suspended = 1, email_confirmed = '' WHERE ${maySuspend}${ifLanded(after)}`).bind(ownerId, userId),
    ...endSignInsOf(env, userId, `u.suspended = 1 AND u.id <> ${OWNER_ID_SQL}`),
    // Whoever waited for a license is not wanted any more.
    ...(after ? [] : [env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = ${OFF_BY_SYNC} WHERE user_id = ? AND suspended_by_sync = ${WAITS}`).bind(userId)]),
  ];
}

/** What a change did, for the audit trail. */
export type Effect = "created" | "renamed" | "readdressed" | "suspended" | "restored" | "refused";
/** `oldAddress`: the one they had, when that was changed. `invitesEnded`: how many unused invites ended with it. */
export type OnEffect = (userId: string, effect: Effect, oldAddress?: string, invitesEnded?: number) => void;

/**
 * Suspends, and with `andHide` marks them deleted in the same batch, so nothing can switch them on in between.
 * Someone who was here before the sync has no row to note this in yet. If one cannot be made (their address differs
 * from another person's only by case), they are suspended all the same, and only an admin can lift it.
 */
async function suspend(env: Env, ownerId: string, person: Person, record: OnEffect, andHide = false): Promise<void> {
  const done = await env.DB.batch([
    newRow(env, ownerId, person.id, person.profile, true),
    ...suspendStatements(env, ownerId, person.id),
    // Out of the lockers a group put them in. They stay in the group, so they come back with their account.
    ...settleStatements(env, { people: [person.id] }),
    // Deleted, they are in no group: the provider adds them again if it brings them back.
    ...(andHide ? [env.DB.prepare(
      `DELETE FROM scim_group_members WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.suspended = 1)`,
    ).bind(person.id), env.DB.prepare(
      `UPDATE scim_users SET deleted_at = ?2 WHERE user_id = ?1 AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?1 AND u.suspended = 1)`,
    ).bind(person.id, Date.now())] : []),
  ]);
  if (changedRows(done[2])) record(person.id, "suspended");
  const now = await env.DB.prepare(`SELECT u.suspended FROM users u WHERE u.id = ?2 AND ${REACHABLE}`).bind(ownerId, person.id).first<{ suspended: number }>();
  // Gone, or the owner since this request came.
  if (!now) throw new ScimError(404, `No user with id ${person.id}`);
  // The one refusal left for someone who is there and still active: nobody else could run the place.
  if (!now.suspended) throw lastAdmin();
  if (andHide && !changedRows(done[done.length - 1])) {
    throw new ScimError(409, "They are suspended, but cannot be hidden: someone else here has the same email in other letters. An admin can remove one of them");
  }
}

/**
 * A directory that sends no address does not take away the one we have, also with a PUT, which replaces everything else. Another userName that
 * is one counts as sent, where the one before was the userName too. So one that is the userName is not written down as sent: it goes with the next userName.
 */
const keepAddress = (before: Person, sent: Profile): Profile =>
  sent.email !== undefined || !before.address || (before.byName && sent.userName !== before.profile.userName && memberEmail(sent)) ? sent
    : before.address.toLowerCase() === sent.userName.toLowerCase() ? { ...sent } : { ...sent, email: before.address };

/**
 * Writes the profile if their row is still the one that was read, and says whether it was. With `restore`, someone the
 * provider had deleted is shown again, and switched on (if they may be) or off, in the same batch: all of it or none.
 */
async function writeProfile(
  env: Env, ownerId: string, before: Person, sent: Profile, record: OnEffect, restore?: { active: boolean; newWait: boolean },
): Promise<boolean> {
  const profile = keepAddress(before, sent);
  await assertUsable(env, before.id, profile);
  // Only what the provider changed is written, so a name an admin edited here survives an unrelated update.
  const name = memberName(profile) === memberName(before.profile) ? null : memberName(profile);
  const email = memberEmail(profile);
  const emailChanged = profile === sent && email !== memberEmail(before.profile);
  // Without an externalId only the name says that somebody who comes back is the same person, so a group waits for the owner again.
  const row = before.stored
    ? env.DB.prepare(
      `UPDATE scim_users SET user_name = ?2, external_id = ?3, profile = ?4, synced_at = ?5${restore ? `, deleted_at = NULL, trust = CASE WHEN ?3 IS NULL AND trust NOT IN ('here', 'ended') THEN '' ELSE trust END${restoreMark(restore)}` : ""}
        WHERE user_id = ?1 AND user_name = ?6 AND external_id IS ?7 AND profile = ?8 AND deleted_at IS ${restore ? "NOT " : ""}NULL`,
    ).bind(before.id, ...columnsOf(profile), Date.now(), before.stored.userName, before.stored.externalId, before.stored.profile)
    : newRow(env, ownerId, before.id, profile);
  // Lands only with the row above: what it wrote is there to be seen.
  const landed = `EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = u.id AND s.user_name = ?6 AND s.external_id IS ?7 AND s.profile = ?8 AND s.deleted_at IS NULL)`;
  const named = `(?3 IS NOT NULL AND ${mayNameSql("u.id")})`;
  try {
    const access = !restore ? [] : restore.active ? restoreStatements(env, ownerId, before.id, restore.newWait, true) : suspendStatements(env, ownerId, before.id, true);
    // `other`: against the address here, which can be one the person typed: the same in other letters is not one the directory gave them.
    const had = emailChanged ? [env.DB.prepare(`SELECT email, lower(COALESCE(email, '')) <> lower(COALESCE(?2, '')) AS other FROM users WHERE id = ?1`).bind(before.id, email)] : [];
    // Before the change, which it compares with. An invite went to whoever had the old address.
    const invites = emailChanged ? [env.DB.prepare(
      `DELETE FROM sign_in_invites WHERE user_id = ?2 AND used_at IS NULL
          AND EXISTS (SELECT 1 FROM users u WHERE u.id = ?2 AND ${REACHABLE} AND lower(COALESCE(u.email, '')) <> lower(COALESCE(?5, '')) AND ${landed}) RETURNING user_id`,
    ).bind(ownerId, before.id, null, null, email, ...columnsOf(profile))] : [];
    const written = 1 + access.length + had.length + invites.length;
    const done = await env.DB.batch<{ email: string | null; other: number }>([
      row,
      ...access,
      ...had,
      ...invites,
      env.DB.prepare(
        `UPDATE users AS u SET name = CASE WHEN ${named} THEN ?3 ELSE u.name END, ${setAddressSql("CASE WHEN ?4 = 1 THEN ?5 ELSE u.email END", "u")}
          WHERE u.id = ?2 AND ${REACHABLE} AND (${named} OR ?4 = 1) AND ${landed}`,
      ).bind(ownerId, before.id, name, emailChanged ? 1 : 0, email, ...columnsOf(profile)),
      // The person in the directory or the address is another one now: that ends what the owner confirmed about them.
      ...(restore || emailChanged || profile.userName !== before.profile.userName || profile.externalId !== before.profile.externalId ? [endConfirmation(env, before.id), ...settleStatements(env, { people: [before.id] })] : []),
    ]);
    if (!changedRows(done[0])) return false;
    if (changedRows(done[written])) {
      const was = emailChanged ? done[written - 2].results?.[0] : undefined;
      record(before.id, was?.other ? "readdressed" : "renamed", was?.email && was.email !== email ? was.email : undefined, emailChanged ? done[written - 1].results?.length : 0);
    }
    if (restore && changedRows(done[restore.active ? 1 : 2])) record(before.id, restore.active ? "restored" : "suspended");
    return true;
  } catch (e) {
    if (!isTaken(e)) throw e;
    // Their own row, made by a request beside this one, is a change to look at again. Anyone else's is a clash.
    if (/scim_users\.user_id/.test(String((e as { message?: string })?.message))) return false;
    throw taken();
  }
}

const TRIES = 4;
const busy = () => new ScimError(503, "This person is being changed by another request. Try again");

/** `newPeopleWait`: whether somebody who was never in may not come in now. They are added all the same, suspended: after an error a provider asks again for weeks, and then stops. */
export async function createPerson(env: Env, ownerId: string, change: Change, record: OnEffect, newPeopleWait: () => Promise<boolean>): Promise<Person> {
  const { profile } = change;
  const newWait = change.active !== false && await newPeopleWait();
  // Someone the provider deleted before comes back as themselves, with their memories. Only with the same externalId:
  // a userName can be given to someone new, who must not get the last holder's account.
  const gone = await env.DB.prepare(`SELECT ${COLUMNS} ${FROM} AND s.deleted_at IS NOT NULL AND ${WHERE.userName}`)
    .bind(ownerId, profile.userName).first<Row>();
  const same = gone && (gone.externalId ?? "") === (profile.externalId ?? "");
  if (gone && same) {
    if (!(await writeProfile(env, ownerId, toPerson(gone), profile, record, { active: change.active !== false, newWait }))) throw busy();
    const back = await getPerson(env, ownerId, gone.id);
    if (change.active === false && back.active) throw lastAdmin();
    return back;
  }
  // Someone new with an old name. If an admin has the last holder switched on, that person is using it.
  if (gone && !gone.suspended) throw taken();

  await assertUsable(env, gone?.id ?? "", profile);
  // Without one they are asked for it when they sign in.
  const email = memberEmail(profile);
  // A removed person keeps their row for the audit trail. It must not hold their address against a new one.
  await env.DB.prepare(`UPDATE users SET ${setAddressSql("NULL")} WHERE lower(email) = lower(?) AND removed_at <> 0`).bind(email).run();
  // The last holder stays suspended and hidden, and lets go of the name and address in the new person's own batch: if
  // that fails, nothing about them has changed. The new address can only be written after.
  const handOver = (userId: string) => gone ? [
    env.DB.prepare(
      `UPDATE users SET ${setAddressSql("NULL")} WHERE id = ?1 AND suspended = 1
          AND EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = users.id AND s.user_name = ?2 AND s.deleted_at IS NOT NULL)`,
    ).bind(gone.id, gone.userName),
    env.DB.prepare(
      `UPDATE scim_users SET user_name = user_name || ' ' || user_id
        WHERE user_id = ?1 AND user_name = ?2 AND deleted_at IS NOT NULL AND EXISTS (SELECT 1 FROM users u WHERE u.id = scim_users.user_id AND u.suspended = 1)`,
    ).bind(gone.id, gone.userName),
    endConfirmation(env, gone.id),
    env.DB.prepare(`UPDATE users SET ${setAddressSql("?1")} WHERE id = ?2`).bind(email, userId),
  ] : [];
  try {
    // The sign-in token createMember makes is dropped here: nobody ever sees it. An admin invites the person instead.
    const { member } = await createMember(env, { name: memberName(profile), email: gone ? null : email, role: "member" }, (userId) => [
      ...handOver(userId),
      newRow(env, ownerId, userId, profile, false, "sync"),
      ...(change.active === false || newWait ? [
        ...suspendStatements(env, ownerId, userId),
        env.DB.prepare(`UPDATE scim_users SET suspended_by_sync = ${newWait ? WAITS : OFF_BY_SYNC} WHERE user_id = ?`).bind(userId),
      ] : []),
    ]);
    record(member.userId, "created");
    return await getPerson(env, ownerId, member.userId);
  } catch (e) {
    if (isTaken(e)) throw taken();
    throw e;
  }
}

/**
 * `active` is applied first when it is false, and stands on its own: nothing else in the request can keep someone in.
 * `read` turns the person's current profile into the change, and runs again if another request got there first, so
 * two changes to different things both stay.
 */
export async function changePerson(
  env: Env, ownerId: string, id: string, active: boolean | undefined, read: (current: Profile) => Change, record: OnEffect, newPeopleWait: () => Promise<boolean>,
): Promise<Person> {
  let person = await getPerson(env, ownerId, id);
  if (active === false) {
    await suspend(env, ownerId, person, record);
    person = await getPerson(env, ownerId, id);
  }
  for (let tries = 1; ; tries++) {
    const { profile } = read(person.profile);
    const kept = keepAddress(person, profile);
    if (FIELDS.every((f) => kept[f] === person.profile[f]) || await writeProfile(env, ownerId, person, profile, record)) break;
    if (tries === TRIES) throw busy();
    person = await getPerson(env, ownerId, id);
  }
  if (active === true) {
    const [restored] = await env.DB.batch([...restoreStatements(env, ownerId, id, !person.active && person.neverIn && await newPeopleWait()), ...settleStatements(env, { people: [id] })]);
    if (changedRows(restored)) record(id, "restored");
  }
  return getPerson(env, ownerId, id);
}

/** Suspends the person and hides them from the sync. Nothing of theirs is erased. */
export async function deletePerson(env: Env, ownerId: string, id: string, record: OnEffect): Promise<void> {
  await suspend(env, ownerId, await getPerson(env, ownerId, id), record, true);
}
