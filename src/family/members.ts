/**
 * Who is a parent and who is a child. Only the owner marks people. Nobody becomes a child by that alone: a person invited as
 * one accepts a page that says "Child account", and a person who was here already has to say yes on their own screen.
 */
import { resolveConfig } from "../config";
import type { Env } from "../env";
import { requireIdentity } from "../lib/identity";
import { isFromDashboard } from "../lib/session";
import { TeamAdminError } from "../lib/team-admin";
import { ensureTenantBootstrap, OWNER_ID_SQL } from "../lib/tenancy";
import { HOLDERS_SQL, NOBODY_HOLDS_SQL, rolesHeld } from "../people/holders";
import { FAMILY_SQL } from "./sql";

const active = "u.suspended = 0 AND (u.removed_at IS NULL OR u.removed_at = 0)";

/** What an unknown path answers too, so nobody learns from it that a child or this page is there. */
export const notFound = () => new Response("Not found", { status: 404 });

export interface Caller { userId: string; owner: boolean; kind: "parent" | "child" | null; confirmed: boolean; openToParents: boolean; family: boolean }

/** The signed-in person, or the answer to give instead. A token, a key, an export token, an AI app or an emailed code is never enough. */
export async function callerOf(request: Request, env: Env): Promise<Caller | Response> {
  if (!isFromDashboard(request)) return notFound();
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  await ensureTenantBootstrap(env);
  const row = await env.DB.prepare(
    `SELECT ?1 = ${OWNER_ID_SQL} AS owner, (SELECT value FROM sign_in_state WHERE name = 'LOCKER_WORDS') AS words, f.kind, f.confirmed_at, f.open_to_parents
       FROM (SELECT 1) LEFT JOIN family_members f ON f.user_id = ?1 AND ${FAMILY_SQL}`,
  ).bind(auth.userId).first<{ owner: number; words: string | null; kind: Caller["kind"]; confirmed_at: number | null; open_to_parents: number | null }>();
  const caller: Caller = {
    userId: auth.userId, owner: !!row?.owner, kind: row?.kind ?? null, confirmed: !!row?.confirmed_at, openToParents: !!row?.open_to_parents,
    family: (row?.words ?? (await resolveConfig(env)).LOCKER_WORDS) === "family",
  };
  if (auth.auth.via === "session" && auth.auth.method !== "email") return caller;
  // Said only to those who have something to do here. Who is asked to be a child gets another code: the page has a question for them.
  if (caller.kind === "child" && !caller.confirmed) throw new TeamAdminError(403, "Sign in with a passkey, Google or single sign-on to answer a question.", "sign_in_to_answer");
  if (caller.owner || caller.kind === "parent") {
    throw new TeamAdminError(403, "Sign in with a passkey, Google or single sign-on first.", "sign_in_first");
  }
  return notFound();
}

const NOT_FAMILY = () => new TeamAdminError(409, "This is only for a family. Choose Used by: a family in Settings, Lockers first.", "not_family");

/** Writes down the family that 0.3.0 only kept in KV, so that this owner's marking counts. Changes no choice made since. */
const settleFamily = (env: Env, ownerId: string, now: number) => env.DB.prepare(
  `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'LOCKER_WORDS', 'family', ?1, ?2 WHERE ?1 = ${OWNER_ID_SQL} AND ${NOBODY_HOLDS_SQL} ON CONFLICT DO NOTHING`,
).bind(ownerId, now);

/** Such a family cannot start while somebody has a role, and then nobody can be marked. */
async function refuseWhileRolesHeld(env: Env): Promise<void> {
  const no = rolesHeld((await env.DB.prepare(`SELECT ${HOLDERS_SQL} AS held WHERE NOT ${FAMILY_SQL}`).first<{ held: string }>())?.held);
  if (no) throw no;
}

const markedEvent = (env: Env, ownerId: string, userId: string, as: string, onlyIf: string, now: number) => env.DB.prepare(
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
   SELECT ?1, ?2, ?3, '', 'family_marked', json_object('as', ?4), ?5 WHERE ${onlyIf}`,
).bind(crypto.randomUUID(), ownerId, userId, as, now);

/** For the batch that makes a new account which is a child's from the start. Its invite is where they say yes. */
export function childFromStart(env: Env, caller: Caller, userId: string): D1PreparedStatement[] {
  const now = Date.now();
  return [
    settleFamily(env, caller.userId, now),
    env.DB.prepare(
      `INSERT INTO family_members (user_id, kind, marked_by, marked_at, by_invite)
       SELECT u.id, 'child', ?2, ?3, 1 FROM users u WHERE u.id = ?1 AND u.role = 'member' AND ?2 = ${OWNER_ID_SQL} AND ${FAMILY_SQL}`,
    ).bind(userId, caller.userId, now),
    markedEvent(env, caller.userId, userId, "child", "EXISTS (SELECT 1 FROM family_members WHERE user_id = ?3 AND by_invite = 1)", now),
  ];
}

/** Who asks to make a child's account, checked before anything is made. */
export async function mayAddChild(request: Request, env: Env): Promise<Caller> {
  const caller = await callerOf(request, env);
  if (caller instanceof Response || !caller.owner) throw new TeamAdminError(403, "Only the owner can add a child account.", "owner_only");
  if (!caller.family) throw NOT_FAMILY();
  await refuseWhileRolesHeld(env);
  return caller;
}

/**
 * Marking somebody anew starts from nothing: a child has to say yes again, and a parent's own locker is closed to the other
 * parents. Marking them as what they are already changes nothing. A new parent also closes the lockers that parents had opened to
 * each other: those said yes to the parents of that day, and not to whom the owner adds later.
 */
export async function mark(env: Env, caller: Caller, userId: string, as: unknown): Promise<void> {
  if (as !== "parent" && as !== "child" && as !== "none") throw new TeamAdminError(400, 'as must be "parent", "child" or "none"');
  if (!caller.family) throw NOT_FAMILY();
  const now = Date.now();
  const isOwner = `?2 = ${OWNER_ID_SQL}`;
  if (as === "none") {
    // The line first, while the row that it is about is still there.
    await env.DB.batch([
      markedEvent(env, caller.userId, userId, as, `EXISTS (SELECT 1 FROM family_members WHERE user_id = ?3) AND ${isOwner}`, now),
      env.DB.prepare(`DELETE FROM family_members WHERE user_id = ?1 AND ${isOwner}`).bind(userId, caller.userId),
    ]);
    return;
  }
  await refuseWhileRolesHeld(env);
  const nonce = crypto.randomUUID();
  const results = await env.DB.batch<{ ok: number }>([
    settleFamily(env, caller.userId, now),
    env.DB.prepare(
      `INSERT INTO family_members (user_id, kind, marked_by, marked_at, decision)
       SELECT u.id, ?3, ?2, ?4, ?5 FROM users u WHERE u.id = ?1 AND ${active} AND ${isOwner} AND ${FAMILY_SQL} AND (?3 = 'parent' OR u.role = 'member')
       ON CONFLICT(user_id) DO UPDATE SET kind = excluded.kind, marked_by = excluded.marked_by, marked_at = excluded.marked_at, decision = excluded.decision,
         confirmed_at = NULL, by_invite = 0, open_to_parents = 0 WHERE family_members.kind <> excluded.kind`,
    ).bind(userId, caller.userId, as, now, nonce),
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?1, ?2, ?3, '', 'family_marked', json_object('as', ?4), ?5 WHERE EXISTS (SELECT 1 FROM family_members WHERE user_id = ?3 AND decision = ?6)`,
    ).bind(crypto.randomUUID(), caller.userId, userId, as, now, nonce),
    env.DB.prepare(`SELECT 1 AS ok FROM family_members WHERE user_id = ? AND kind = ?`).bind(userId, as),
    ...(as === "parent" ? [env.DB.prepare(
      `UPDATE family_members SET open_to_parents = 0 WHERE open_to_parents = 1 AND EXISTS (SELECT 1 FROM family_members n WHERE n.user_id = ?1 AND n.decision = ?2)`,
    ).bind(userId, nonce)] : []),
  ]);
  if (results[3].results?.length) return;
  const person = await env.DB.prepare(`SELECT u.role FROM users u WHERE u.id = ? AND ${active}`).bind(userId).first<{ role: string }>();
  if (!person) throw new TeamAdminError(404, "No person found with that ID");
  if (as === "child" && person.role !== "member") throw new TeamAdminError(409, "Only a plain member can be a child account.", "admin_not_child");
  throw new TeamAdminError(409, "Something changed meanwhile. Reload the page and try again.", "changed");
}

/** Said in full, since a person who is asked here had an account that was only theirs until now. */
export const CHILD_QUESTION = "The owner of this Brain Locker wants to make yours a child account. If you say yes, the parents here can open your My Locker, "
  + "see your connected AI apps and what was saved or read, change, remove and bring back your notes, disconnect your apps, and get alerts and a weekly summary. "
  + "You will not be able to delete notes for good. If you say no, nothing changes.";

/** The person's own answer, which nobody can give for them. False when nothing was asked. */
export async function answer(env: Env, caller: Caller, yes: unknown): Promise<boolean> {
  if (typeof yes !== "boolean") throw new TeamAdminError(400, "yes must be true or false");
  const now = Date.now();
  const asked = `user_id = ?1 AND kind = 'child' AND confirmed_at IS NULL AND ${FAMILY_SQL}`;
  const [logged] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?2, ?1, '', '', 'family_answered', json_object('yes', json(?3)), ?4 WHERE EXISTS (SELECT 1 FROM family_members WHERE ${asked}) RETURNING id`,
    ).bind(caller.userId, crypto.randomUUID(), String(yes), now),
    yes ? env.DB.prepare(`UPDATE family_members SET confirmed_at = ?2 WHERE ${asked}`).bind(caller.userId, now)
      : env.DB.prepare(`DELETE FROM family_members WHERE ${asked}`).bind(caller.userId),
  ]);
  return !!logged.results?.length;
}

/** A parent lets the other parents open their own My Locker, or no longer. Always about themselves. */
export async function letParentsIn(env: Env, caller: Caller, on: unknown): Promise<void> {
  if (typeof on !== "boolean") throw new TeamAdminError(400, "on must be true or false");
  const mine = `user_id = ?1 AND kind = 'parent' AND open_to_parents <> ?2 AND ${FAMILY_SQL}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
       SELECT ?3, ?1, '', '', 'family_own_locker_set', json_object('on', json(CASE ?2 WHEN 1 THEN 'true' ELSE 'false' END)), ?4 WHERE EXISTS (SELECT 1 FROM family_members WHERE ${mine})`,
    ).bind(caller.userId, on ? 1 : 0, crypto.randomUUID(), Date.now()),
    env.DB.prepare(`UPDATE family_members SET open_to_parents = ?2 WHERE ${mine}`).bind(caller.userId, on ? 1 : 0),
  ]);
}

export interface FamilyPerson { id: string; name: string; owner: boolean; admin: boolean; kind: "parent" | "child" | null; waiting: boolean; can_open: boolean }

/** The owner sees everybody, to mark them. A parent sees the parents, and the children who are children by now. */
export async function people(env: Env, caller: Caller): Promise<FamilyPerson[]> {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.name, u.role, u.id = ${OWNER_ID_SQL} AS owner, f.kind, f.confirmed_at, f.open_to_parents
       FROM users u LEFT JOIN family_members f ON f.user_id = u.id AND ${FAMILY_SQL}
      WHERE ${active} AND (?1 = 1 OR f.kind = 'parent' OR f.confirmed_at IS NOT NULL) ORDER BY u.created_at, u.id`,
  ).bind(caller.owner ? 1 : 0).all<{ id: string; name: string; role: string; owner: number; kind: Caller["kind"]; confirmed_at: number | null; open_to_parents: number | null }>();
  return (results ?? []).map((p) => ({
    id: p.id, name: p.name, owner: !!p.owner, admin: p.role === "admin", kind: p.kind,
    waiting: p.kind === "child" && !p.confirmed_at,
    can_open: caller.kind === "parent" && p.id !== caller.userId && (p.kind === "child" ? !!p.confirmed_at : p.kind === "parent" && !!p.open_to_parents),
  }));
}

// ── The invite ──────────────────────────────────────────────────────────────

/** Whether `user` was invited as a child and has not accepted yet, for the page and the email of the invite. */
export const invitedAsChildSql = (user: string) =>
  `EXISTS (SELECT 1 FROM family_members fi WHERE fi.user_id = ${user} AND fi.kind = 'child' AND fi.by_invite = 1 AND fi.confirmed_at IS NULL AND ${FAMILY_SQL})`;

/** For the batch that accepts the invite, only when its page said "Child account". `who` selects the person, and nobody if their sign-in was not made. */
export const acceptAsChild = (env: Env, who: string, ...bindings: unknown[]): D1PreparedStatement => env.DB.prepare(
  `UPDATE family_members SET confirmed_at = ? WHERE user_id = (${who}) AND kind = 'child' AND by_invite = 1 AND confirmed_at IS NULL AND ${FAMILY_SQL}`,
).bind(Date.now(), ...bindings);

/** For the batch in which the owner says a company uses this: all of it ends, and switching back brings nothing back. */
export const endFamily = (env: Env, ownerId: string): D1PreparedStatement[] => [
  env.DB.prepare(`DELETE FROM family_members WHERE ? = ${OWNER_ID_SQL}`).bind(ownerId),
  env.DB.prepare(`DELETE FROM notification_outbox WHERE status = 'pending' AND (id LIKE 'family-%' OR dedupe_key LIKE 'family-%') AND ? = ${OWNER_ID_SQL}`).bind(ownerId),
];
