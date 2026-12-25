/**
 * Skills: a name, a description and a text in one locker, for AI apps to read. People write them in the dashboard. An AI
 * app can only save one for its person (saveSkill): in use at once in My Locker, and never by itself in a shared one.
 *
 * Every write decides in the database at the moment it lands, never from what was read before: one batch, whose
 * first statement holds every condition and leaves its own mark on the skill, and whose others only follow that
 * mark. So of two people who act at once one decides, and an approver who was just removed does not.
 */
import { cameWithCode } from "../email-codes/limits";
import { ACTIVE, approverSql } from "../approvals/requests";
import { noteRead } from "../access-log/log";
import { resolveConfig } from "../config";
import type { Env } from "../env";
import { keptMessage, keptSkillSql, KEPT_UNDONE } from "../hold/condition";
import { lookupActorLabels, resolveActorLabel } from "../lib/actors";
import type { AdminEventName } from "../lib/admin-audit";
import type { Identity } from "../lib/identity";
import { organizationSettings } from "../lib/organization-settings";
import { ROOT_TEAM_SQL, teamClosedSql } from "../lib/lockers";
import { readableWorkspaces, scopeWrite, ScopeWriteError } from "../lib/scope";
import { changedRows, TeamAdminError } from "../lib/team-admin";
import { TEAM_RESTRICTED_MESSAGE, teamUnavailable } from "../lib/team-policy";
import { clampClientLabel } from "../mcp/client-label";
import { Params } from "../memory/versions";
import { passkeysMayApprove } from "../oauth/sign-in-settings";
import { refuseSecrets, writableLabel } from "../secrets/guard";
import { findSensitive, labelIsSensitive, recordSavedAnyway, refuseSensitive, type Confirmation, type SensitiveKind } from "../secrets/sensitive";
import type { PublishedSkill, PublishedSkillSummary, SavedSkill } from "./present";
import { findingsIn, skillHash, validateSkill, type Finding } from "./skill-md";

export const MAX_PUBLISHED_PER_LOCKER = 100;
export const MAX_DRAFTS_PER_PERSON = 20;
export const MAX_REASON_CHARS = 500;

export type VersionState = "draft" | "waiting" | "published" | "refused" | "replaced";
export type SkillLocker = PublishedSkillSummary["locker"];
export type SkillAction = "draft" | "publish";

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  locker: SkillLocker;
  /** The published one, or null. */
  version: number | null;
  state: "published" | "waiting" | "draft" | "archived";
  has_waiting: boolean;
  /** This person may approve the waiting version now, so it is never their own. */
  waiting_for_me: boolean;
  waiting_mine: boolean;
  /** This person's own draft that an AI app wrote, where nobody else has to approve it. Publishing it can still need a better sign-in. */
  ai_draft_for_me: boolean;
  author: string;
  /** Null when nobody else had to approve. */
  approved_by: string | null;
  /** Which of the names here stand for a removed person. */
  former?: string[];
  updated_at: number;
  off_for_me: boolean;
}

export interface SkillVersion {
  number: number;
  description: string;
  text: string;
  hash: string;
  state: VersionState;
  /** The number of the published version it was written from, 0 for none. */
  base_version: number;
  author: string;
  /** The AI app that wrote it for the author, by the name it gave itself, or "" when a person did. Proves nothing. */
  client: string;
  created_at: number;
  /** The second person. Null when it was published without one. */
  decided_by: string | null;
  former?: string[];
  decided_at: number | null;
  reason: string | null;
}

/** `line` counts inside the part it is in: the description when it says so, else the text. */
export type SkillFinding = Finding & { part?: "description" };

export interface Skill extends SkillSummary {
  current: SkillVersion | null;
  /** Only for its author and for those who may approve it. Others see `has_waiting`. */
  waiting: SkillVersion | null;
  my_draft: SkillVersion | null;
  /** `needs_sign_in`: they could publish alone, but not signed in as they are now. */
  may: { edit: boolean; approve: boolean; publish_alone: boolean; needs_sign_in: boolean; archive: boolean };
  /** For the waiting version. Without one, for this person's own draft that an AI app wrote (`ai_draft_for_me`). */
  findings: SkillFinding[];
  /** Only in the answer to publishing: what that did, whatever has become of it since. */
  outcome?: "published" | "waiting";
}

/** A locker this person may write a skill in now. A hint for the page: publishing decides again. */
export interface WritableLocker extends SkillLocker { publish_alone: boolean; needs_sign_in: boolean; approvers: string[] }
export interface SkillInput { description: string; text: string }
export interface LockerChoice { kind: SkillLocker["kind"]; team_id: string | null }

/** An AI app reads the description as well as the text, so both are looked through. */
export const findingsOf = ({ description, text }: SkillInput): SkillFinding[] =>
  [...findingsIn(description).map(f => ({ ...f, part: "description" as const })), ...findingsIn(text)];

// ── Who may do what, as SQL ──────────────────────────────────────────────
// `ws` and `person` are SQL for a workspace id and a user id. False for a locker that is closed or being deleted.

const memberSql = (ws: string, person: string, shared = "1") =>
  `EXISTS (SELECT 1 FROM memberships sm JOIN users su ON su.id = sm.user_id JOIN workspaces sw ON sw.id = sm.workspace_id
            WHERE sm.workspace_id = ${ws} AND sm.user_id = ${person} AND ${ACTIVE("su")} AND sw.deleting = ''
              AND (sw.kind = 'personal' OR (sw.kind = 'company' AND NOT ${teamClosedSql("sw.id")} AND (${shared}))))`;
/** Whoever may add a note now: teamWriteDecision, with a locker that reviews counted as yes, because a skill waits there anyway. */
export const writerSql = (ws: string, person: string) =>
  memberSql(ws, person, `sw.share_mode IN ('open', 'approval') OR sm.role = 'contributor' OR ${approverSql("sw.id", "su.id")}`);
/** Whoever may approve there. In My Locker, its owner. */
const deciderSql = (ws: string, person: string) => memberSql(ws, person, approverSql("sw.id", "su.id"));
/** Nobody else has to look: it is their My Locker, or they are the only one who may approve in it. `review`: mayReview, which approving needs too. */
export const aloneSql = (ws: string, person: string, review: boolean) => memberSql(ws, person,
  `${review ? "" : "0 AND "}${approverSql("sw.id", "su.id")} AND NOT EXISTS (SELECT 1 FROM memberships om WHERE om.workspace_id = sw.id AND om.user_id <> su.id AND ${approverSql("sw.id", "om.user_id")})`);

const versionSql = (skill: string, condition: string) =>
  `EXISTS (SELECT 1 FROM skill_versions x WHERE x.skill_id = ${skill} AND ${condition})`;
const publishedNumberSql = (skill: string) =>
  `COALESCE((SELECT c.number FROM skill_versions c WHERE c.skill_id = ${skill} AND c.state = 'published'), 0)`;
const roomLeftSql = (ws: string) =>
  `(SELECT COUNT(*) FROM skills rs JOIN skill_versions rv ON rv.skill_id = rs.id AND rv.state = 'published' WHERE rs.workspace_id = ${ws} AND rs.archived_at IS NULL) < ${MAX_PUBLISHED_PER_LOCKER}`;
/** shortcut: only a new draft is counted, so taking back what waits can go past it. Count there too if somebody makes a habit of it. */
export const draftRoomSql = (ws: string, person: string) =>
  `(SELECT COUNT(*) FROM skills ds JOIN skill_versions dv ON dv.skill_id = ds.id AND dv.state = 'draft' WHERE ds.workspace_id = ${ws} AND dv.author_id = ${person}) < ${MAX_DRAFTS_PER_PERSON}`;
/** An app in a loop must not fill Review for those who approve: as many as drafts, for what an app saves. */
const waitingRoomSql = (ws: string, person: string) =>
  `(SELECT COUNT(*) FROM skills ws JOIN skill_versions wv ON wv.skill_id = ws.id AND wv.state = 'waiting' WHERE ws.workspace_id = ${ws} AND wv.author_id = ${person}) < ${MAX_DRAFTS_PER_PERSON}`;
/** Nothing is left of this skill but drafts of people who are no longer in its locker: nobody can see it. Being suspended is not leaving. */
export const leftoverSql = (skill: string) =>
  `(${versionSql(`${skill}.id`, "1")} AND NOT ${versionSql(`${skill}.id`, `(x.state <> 'draft' OR EXISTS (SELECT 1 FROM memberships lm JOIN users lu ON lu.id = lm.user_id
      WHERE lm.workspace_id = ${skill}.workspace_id AND lm.user_id = x.author_id AND (lu.removed_at IS NULL OR lu.removed_at = 0)))`)} AND NOT ${keptSkillSql(skill)})`;
/** The locker has room for one more published skill, or this one has its place already. */
const roomSql = (ws: string, skill: string) => `(${versionSql(skill, "x.state = 'published'")} OR ${roomLeftSql(ws)})`;

/**
 * Whether this person signed in the way an approval needs, the same as for notes (mayDecide), except that a token
 * never does. An AI app may hold the token of someone who approves, so without this it is not given the unread text.
 */
export async function mayReview(env: Env, { auth }: Identity): Promise<boolean> {
  return auth.via === "session" && (auth.method === "oidc" || ((auth.method === "passkey" || auth.method === "google") && (await passkeysMayApprove(env))));
}

const stmt = (env: Env, build: (p: Params) => string): D1PreparedStatement => {
  const p = new Params();
  const sql = build(p);
  return env.DB.prepare(sql).bind(...p.values());
};

// ── Reading ──────────────────────────────────────────────────────────────

interface LockerRow { workspace_id: string; locker: string; kind: string; root: number }
interface SkillRow extends LockerRow {
  id: string; name: string; archived_at: number | null; updated_at: number;
  can_write: number; can_decide: number; alone: number; only_one: number; off: number; ai_draft: number;
  published: number | null; waiting: number | null; waiting_author: string | null;
  description: string; author_id: string; decided_by: string | null;
}

/**
 * Which versions this person may read: what is or was in use, and signed in to the dashboard also their own, and what
 * waits or was refused if they decide about it. A token or a key may be in the hands of an AI app, which must not read a
 * text nobody approved, its owner's own included. The same rule as GET /export.
 */
const readableSql = (p: Params, identity: Identity, v: string, decides: string) => `(${v}.state IN ('published', 'replaced')
  ${identity.auth.via === "session" ? `OR ${v}.author_id = ${p.add(identity.userId)} OR (${v}.state IN ('waiting', 'refused') AND ${decides})` : ""})`;
const inLockersSql = (p: Params, identity: Identity) => `s.workspace_id IN (SELECT value FROM json_each(${p.add(JSON.stringify(readableWorkspaces(identity)))}))`;

/** The skills this person can see: those with a version they may read. */
async function readSkills(env: Env, identity: Identity, review: boolean, only: { id?: string; archived?: boolean }): Promise<SkillRow[]> {
  const { results } = await stmt(env, p => {
    const me = p.add(identity.userId);
    const decides = review ? deciderSql("s.workspace_id", me) : "0";
    const aiDraft = versionSql("s.id", `x.state = 'draft' AND x.author_id = ${me} AND x.client <> ''`);
    return `SELECT s.id, s.name, s.workspace_id, s.archived_at, s.updated_at, w.name AS locker, w.kind, s.workspace_id = ${ROOT_TEAM_SQL} AS root,
        ${writerSql("s.workspace_id", me)} AS can_write, ${deciderSql("s.workspace_id", me)} AS can_decide, ${aloneSql("s.workspace_id", me, review)} AS alone, ${aloneSql("s.workspace_id", me, true)} AS only_one,
        EXISTS (SELECT 1 FROM skills_off o WHERE o.user_id = ${me} AND o.skill_id = s.id) AS off,
        ${aiDraft} AS ai_draft,
        cur.number AS published, q.number AS waiting, q.author_id AS waiting_author, v.description, v.author_id, v.decided_by
      FROM skills s JOIN workspaces w ON w.id = s.workspace_id
      LEFT JOIN skill_versions cur ON cur.skill_id = s.id AND cur.state = 'published'
      LEFT JOIN skill_versions q ON q.skill_id = s.id AND q.state = 'waiting'
      JOIN skill_versions v ON v.skill_id = s.id AND v.number = COALESCE(cur.number,
        (SELECT x.number FROM skill_versions x WHERE x.skill_id = s.id AND ${readableSql(p, identity, "x", decides)} ORDER BY x.state = 'waiting' DESC, x.number DESC LIMIT 1))
      WHERE ${inLockersSql(p, identity)}
        ${only.id === undefined ? "" : `AND s.id = ${p.add(only.id)}`} ${only.id !== undefined || only.archived ? "" : "AND s.archived_at IS NULL"}
      ORDER BY s.name, s.id`;
  }).all<SkillRow>();
  return results ?? [];
}

const lockerOf = (row: LockerRow): SkillLocker => row.kind === "personal"
  ? { kind: "personal", team_id: null, name: "My Locker" }
  : { kind: row.root ? "company" : "team", team_id: row.workspace_id, name: row.locker || "Unnamed locker" };

type Names = Awaited<ReturnType<typeof lookupActorLabels>>;
const named = (names: Names, id: string | null) => (id === null ? null : resolveActorLabel(id, names));
/** Which of these names stand for somebody who was removed: the page says that in its own language. */
const formerOf = (names: Names, ids: Record<string, string | null>) => {
  const former = Object.keys(ids).filter(k => ids[k] && !names.has(ids[k]!));
  return former.length ? { former } : {};
};
const people = (rows: { author_id: string; decided_by: string | null }[]) => rows.flatMap(r => [r.author_id, r.decided_by ?? ""]);

function summary(row: SkillRow, { userId, auth }: Identity, review: boolean, names: Names): SkillSummary {
  // For the page, which offers to read it and take it back: not without a session.
  const waitingMine = auth.via === "session" && row.waiting !== null && row.waiting_author === userId;
  return {
    id: row.id, name: row.name, description: row.description, locker: lockerOf(row), version: row.published,
    state: row.archived_at !== null ? "archived" : row.published !== null ? "published" : row.waiting !== null ? "waiting" : "draft",
    has_waiting: row.waiting !== null,
    waiting_for_me: review && row.waiting !== null && !waitingMine && !!row.can_decide && row.archived_at === null,
    waiting_mine: waitingMine,
    ai_draft_for_me: auth.via === "session" && !!row.ai_draft && !!row.only_one && row.archived_at === null,
    author: resolveActorLabel(row.author_id, names), approved_by: row.published === null ? null : named(names, row.decided_by),
    ...formerOf(names, { author: row.author_id, approved_by: row.published === null ? null : row.decided_by }),
    updated_at: row.updated_at, off_for_me: !!row.off,
  };
}

/** Where this person may write a skill now, and who else approves there. Names only: an address used as a name is cut at the @. */
async function writableLockers(env: Env, identity: Identity, review: boolean): Promise<WritableLocker[]> {
  // Only the browser writes, and only its page needs these names.
  if (identity.auth.via !== "session") return [];
  const { results } = await stmt(env, p => {
    const me = p.add(identity.userId);
    return `SELECT s.workspace_id, w.name AS locker, w.kind, w.id = ${ROOT_TEAM_SQL} AS root, ${aloneSql("w.id", me, review)} AS alone, ${aloneSql("w.id", me, true)} AS only_one,
        (SELECT json_group_array(u.name) FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = w.id AND u.id <> ${me} AND ${approverSql("w.id", "u.id")}) AS approvers
      FROM memberships s JOIN workspaces w ON w.id = s.workspace_id WHERE s.user_id = ${me} AND ${inLockersSql(p, identity)} AND ${writerSql("w.id", me)}
      ORDER BY w.kind = 'personal' DESC, root DESC, w.name, w.id`;
  }).all<LockerRow & { alone: number; only_one: number; approvers: string }>();
  return (results ?? []).map(row => ({
    ...lockerOf(row), publish_alone: !!row.alone, needs_sign_in: !!row.only_one && !row.alone,
    approvers: (JSON.parse(row.approvers) as string[]).map(name => name.replace(/@.*$/s, "")).sort(),
  }));
}

export async function listSkills(env: Env, identity: Identity, opts: { archived?: boolean } = {}): Promise<{ skills: SkillSummary[]; lockers: WritableLocker[] }> {
  const review = await mayReview(env, identity);
  const [rows, lockers] = await Promise.all([readSkills(env, identity, review, { archived: opts.archived }), writableLockers(env, identity, review)]);
  const names = await lookupActorLabels(env, people(rows));
  return { skills: rows.map(row => summary(row, identity, review, names)), lockers };
}

async function visible(env: Env, identity: Identity, id: string): Promise<SkillRow> {
  const [row] = await readSkills(env, identity, await mayReview(env, identity), { id });
  if (!row) throw new TeamAdminError(404, "This skill does not exist, or you cannot see it.");
  return row;
}

interface VersionRow extends Omit<SkillVersion, "author"> { author_id: string }

/** Newest first. shortcut: the last 100, add pages when somebody has more. */
async function readVersions(env: Env, identity: Identity, id: string, live = false): Promise<VersionRow[]> {
  const review = await mayReview(env, identity);
  const { results } = await stmt(env, p =>
    `SELECT v.number, v.description, v.text, v.hash, v.state, v.base_version, v.author_id, v.client, v.created_at, v.decided_by, v.decided_at, v.reason
       FROM skills s JOIN skill_versions v ON v.skill_id = s.id
      WHERE s.id = ${p.add(id)} AND ${inLockersSql(p, identity)} AND ${readableSql(p, identity, "v", review ? deciderSql("s.workspace_id", p.add(identity.userId)) : "0")}
        ${live ? "AND v.state IN ('published', 'waiting', 'draft')" : ""} ORDER BY v.number DESC LIMIT 100`).all<VersionRow>();
  return results ?? [];
}

const version = ({ author_id, ...row }: VersionRow, names: Names): SkillVersion =>
  ({ ...row, author: resolveActorLabel(author_id, names), decided_by: named(names, row.decided_by), ...formerOf(names, { author: author_id, decided_by: row.decided_by }) });

export async function getSkill(env: Env, identity: Identity, id: string): Promise<Skill> {
  const row = await visible(env, identity, id);
  const versions = await readVersions(env, identity, id, true);
  const names = await lookupActorLabels(env, people([row, ...versions]));
  const one = (state: VersionState) => { const v = versions.find(x => x.state === state); return v ? version(v, names) : null; };
  const base = summary(row, identity, await mayReview(env, identity), names);
  const browser = identity.auth.via === "session";
  const edit = browser && !!row.can_write && row.archived_at === null;
  const waiting = one("waiting"), draft = one("draft");
  // What this person has to read before it is in use: a change that waits, or else what an AI app wrote for them.
  const toRead = waiting ?? (base.ai_draft_for_me ? draft : null);
  return {
    ...base, current: one("published"), waiting, my_draft: draft,
    may: { edit, approve: base.waiting_for_me, publish_alone: edit && !!row.alone, needs_sign_in: edit && !!row.only_one && !row.alone, archive: browser && !!row.can_decide && !cameWithCode(identity.auth) },
    findings: toRead ? findingsOf(toRead) : [],
  };
}

export async function listVersions(env: Env, identity: Identity, id: string): Promise<SkillVersion[]> {
  const { workspace_id } = await visible(env, identity, id);
  noteRead(identity, [{ workspace_id }]);
  const versions = await readVersions(env, identity, id);
  const names = await lookupActorLabels(env, people(versions));
  return versions.map(v => version(v, names));
}

async function readPublished(env: Env, identity: Identity, only: { name?: string; word?: string }): Promise<PublishedSkill[]> {
  const wanted = only.word?.trim().toLowerCase();
  const { results } = await stmt(env, p =>
    `SELECT s.id, s.name, s.workspace_id, w.name AS locker, w.kind, s.workspace_id = ${ROOT_TEAM_SQL} AS root,
        v.number, v.description, ${only.name === undefined ? "''" : "v.text"} AS text, v.author_id, v.client, v.decided_by, COALESCE(v.decided_at, v.created_at) AS date
      FROM skills s JOIN workspaces w ON w.id = s.workspace_id JOIN skill_versions v ON v.skill_id = s.id AND v.state = 'published'
      WHERE s.archived_at IS NULL AND ${inLockersSql(p, identity)}
        AND NOT EXISTS (SELECT 1 FROM skills_off o WHERE o.user_id = ${p.add(identity.userId)} AND o.skill_id = s.id)
        ${only.name === undefined ? "" : `AND s.name = ${p.add(only.name)}`}
      ORDER BY s.name, w.kind = 'personal' DESC, w.name, s.id`,
  ).all<LockerRow & { id: string; name: string; description: string; number: number; text: string; author_id: string; client: string; decided_by: string | null; date: number }>();
  // Not in SQL: lower() there knows only a to z. A locker has at most 100 of them.
  const rows = (results ?? []).filter(r => !wanted || r.name.includes(wanted) || r.description.toLowerCase().includes(wanted));
  const names = await lookupActorLabels(env, people(rows));
  return rows.map(r => ({
    id: r.id, name: r.name, description: r.description, locker: lockerOf(r), version: r.number,
    author: resolveActorLabel(r.author_id, names), client: r.client, approved_by: named(names, r.decided_by), date: r.date, text: r.text,
  }));
}

/** For an AI app: the published skills with this name in the person's lockers that they have not switched off. */
export const findPublished = (env: Env, identity: Identity, name: string): Promise<PublishedSkill[]> => readPublished(env, identity, { name });
export const listPublished = async (env: Env, identity: Identity, word?: string): Promise<PublishedSkillSummary[]> =>
  (await readPublished(env, identity, { word })).map(({ text: _text, ...rest }) => rest);

// ── Writing ──────────────────────────────────────────────────────────────

/** For every write but saveSkill, before anything is read: no token, connected app or script key gets any further. */
export function assertBrowser({ auth }: Identity): void {
  if (auth.via !== "session") throw new TeamAdminError(403, "Only a person signed in to the dashboard can change skills.", "sign_in");
}

async function assertMayReview(env: Env, identity: Identity): Promise<void> {
  assertBrowser(identity);
  if (!(await mayReview(env, identity))) throw new TeamAdminError(403, "Sign in to the dashboard to approve", "sign_in");
}

/** True for the statements after a claim that landed with one of these marks, and for no other attempt's. */
const landedSql = (p: Params, id: string, ...marks: string[]) =>
  `EXISTS (SELECT 1 FROM skills f WHERE f.id = ${p.add(id)} AND f.decision IN (${marks.map(m => p.add(m)).join(", ")}))`;

type SkillEvent = Extract<AdminEventName, `skill_${string}`>;
/**
 * Saved with the change itself, and without the text. `state` finds the version it is about, none for the whole skill.
 * One about My Locker is called own_skill_*, and GET /team/activity leaves those out: they are nobody else's business.
 */
const recordStatement = (env: Env, me: string, id: string, mark: string, event: SkillEvent, state?: VersionState): D1PreparedStatement => stmt(env, p =>
  `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
   SELECT ${p.add(crypto.randomUUID())}, ${p.add(me)}, COALESCE(NULLIF(v.author_id, ${p.add(me)}), ''), s.workspace_id, CASE w.kind WHEN 'personal' THEN 'own_' ELSE '' END || ${p.add(event)},
          json_object('teamId', s.workspace_id, 'skill', s.name, 'version', v.number), ${p.add(Date.now())}
     FROM skills s JOIN workspaces w ON w.id = s.workspace_id LEFT JOIN skill_versions v ON v.skill_id = s.id AND v.state = ${p.add(state ?? "")}
    WHERE s.id = ${p.add(id)} AND ${landedSql(p, id, mark)}`);

/** The published version makes room, and then one other takes its place. */
const publishStatements = (env: Env, id: string, mark: string, which: (p: Params) => string, decidedBy: string | null): D1PreparedStatement[] => [
  stmt(env, p => `UPDATE skill_versions SET state = 'replaced' WHERE skill_id = ${p.add(id)} AND state = 'published' AND ${landedSql(p, id, mark)}`),
  stmt(env, p => `UPDATE skill_versions SET state = 'published', decided_by = ${p.add(decidedBy)}, decided_at = ${p.add(Date.now())}
                   WHERE skill_id = ${p.add(id)} AND ${which(p)} AND ${landedSql(p, id, mark)}`),
];

/** How a new version is saved: the marks its claim can leave, which one, when it may, and what follows from it. */
interface Way {
  marks: string[];
  mark(p: Params, ws: string): string;
  allowed(p: Params, ws: string, skill: string): string;
  after: D1PreparedStatement[];
  /** True when it stays a draft, which is its author's alone: saving one must not show as a change of the skill. */
  hidden(p: Params, ws: string): string;
}

function drafting(me: string): Way {
  const draft = `draft:${crypto.randomUUID()}`;
  return { marks: [draft], mark: p => p.add(draft), allowed: (p, ws) => draftRoomSql(ws, p.add(me)), after: [], hidden: () => "1" };
}

/**
 * A person's draft on its way out. The claim leaves one of two marks: which of the two it is, is decided there, in the
 * same statement that checks the rest, so an approver who comes or goes at that moment counts or does not, but never half.
 */
function sending(env: Env, me: string, id: string, review: boolean): Way {
  const run = crypto.randomUUID();
  const published = `published:${run}`, waiting = `waiting:${run}`;
  const mine = (p: Params) => `state = 'draft' AND author_id = ${p.add(me)}`;
  return {
    marks: [published, waiting],
    mark: (p: Params, ws: string) => `CASE WHEN ${aloneSql(ws, p.add(me), review)} THEN ${p.add(published)} ELSE ${p.add(waiting)} END`,
    /**
     * Room is needed only by what is published now: a version that waits is checked when it is approved. The only one who
     * may approve is refused when this sign-in may not: sent instead, it would wait for nobody.
     */
    allowed: (p: Params, ws: string, skill: string) =>
      `(NOT ${aloneSql(ws, p.add(me), true)} OR (${aloneSql(ws, p.add(me), review)} AND ${roomSql(ws, skill)})) AND NOT ${versionSql(skill, "x.state = 'waiting'")}`,
    after: [
      ...publishStatements(env, id, published, mine, null),
      stmt(env, p => `UPDATE skill_versions SET state = 'waiting' WHERE skill_id = ${p.add(id)} AND ${mine(p)} AND ${landedSql(p, id, waiting)}`),
      recordStatement(env, me, id, published, "skill_published", "published"),
      recordStatement(env, me, id, waiting, "skill_sent", "waiting"),
    ],
    hidden: () => "0",
  };
}

/**
 * What an AI app saves goes the way of a sign-in that may not approve: in use in My Locker, and waiting in a shared one.
 * For the only one who may approve there it would wait for nobody, so it stays their draft until they publish it themselves.
 */
function saving(env: Env, me: string, id: string): Way {
  const send = sending(env, me, id, false), draft = drafting(me);
  const own = (p: Params, ws: string) => `(${aloneSql(ws, p.add(me), true)} AND NOT ${aloneSql(ws, p.add(me), false)})`;
  return {
    marks: [...send.marks, ...draft.marks],
    mark: (p, ws) => `CASE WHEN ${own(p, ws)} THEN ${draft.mark(p, ws)} ELSE ${send.mark(p, ws)} END`,
    allowed: (p, ws, skill) => `CASE WHEN ${own(p, ws)} THEN ${draft.allowed(p, ws, skill)} ELSE (${send.allowed(p, ws, skill)} AND ${waitingRoomSql(ws, p.add(me))}) END`,
    after: send.after,
    hidden: own,
  };
}

/** One claim on the skill, and what follows from it. The results when the claim landed, and null when it did not. */
async function claim(
  env: Env, id: string, decision: (p: Params) => string, conditions: (p: Params) => string[], after: D1PreparedStatement[],
  { also = () => "", hidden = () => "0" }: { also?: (p: Params) => string; hidden?: (p: Params) => string } = {},
): Promise<D1Result[] | null> {
  const results = await env.DB.batch([
    stmt(env, p => `UPDATE skills SET decision = ${decision(p)}, updated_at = CASE WHEN ${hidden(p)} THEN updated_at ELSE ${p.add(Date.now())} END${also(p)} WHERE id = ${p.add(id)} AND ${conditions(p).join(" AND ")}`),
    ...after,
  ]);
  return changedRows(results[0]) > 0 ? results : null;
}

/**
 * What was on screen when somebody decided: the text, the published version it was compared with, and the row itself.
 * A draft that was discarded and saved again can have the same number and the same text, but not the same moment.
 */
export type Seen = Pick<SkillVersion, "hash" | "base_version" | "created_at">;
const seenSql = (p: Params, number: number, seen: Seen) =>
  `x.number = ${p.add(number)} AND x.hash = ${p.add(seen.hash)} AND x.base_version = ${p.add(seen.base_version)} AND x.created_at = ${p.add(seen.created_at)}`;
const isSeen = (now: SkillVersion, seen: Seen) => now.hash === seen.hash && now.base_version === seen.base_version && now.created_at === seen.created_at;

/**
 * The skill as it is now, after `results` of a batch that ended with sending(): `outcome` is what this write itself did,
 * because somebody may have decided about it since. The last statement there records that it was sent.
 */
const sent = async (env: Env, identity: Identity, id: string, results: D1Result[]): Promise<Skill> =>
  ({ ...(await getSkill(env, identity, id)), outcome: changedRows(results.at(-1)!) > 0 ? "waiting" : "published" });

const NOT_AS_SEEN = "This is not the text you were shown any more. Open the skill again and read it once more.";
const ANOTHER_WAITS = "Another change is waiting for approval. It has to be decided first.";
const NEWER_OUT = "A newer version was published while you were writing. Open the skill again to see it.";
const fullLocker = () => new TeamAdminError(409, `This locker already has ${MAX_PUBLISHED_PER_LOCKER} published skills. Archive one first.`, "full");
const fullOfDrafts = () => new TeamAdminError(409, `You already have ${MAX_DRAFTS_PER_PERSON} drafts in this locker. Publish or discard one first.`, "full");
const signInToPublish = () => new TeamAdminError(403, "To publish here without a second person, sign in with single sign-on. A passkey is not enough while single sign-on is set up.", "sign_in_alone");
const hasDraftRoom = async (env: Env, ws: string, me: string): Promise<boolean> =>
  !!(await stmt(env, p => `SELECT ${draftRoomSql(p.add(ws), p.add(me))} AS room`).first<{ room: number }>())?.room;
const hasRoom = async (env: Env, ws: string): Promise<boolean> =>
  !!(await stmt(env, p => `SELECT ${roomLeftSql(p.add(ws))} AS room`).first<{ room: number }>())?.room;

/**
 * What a claim refused, in words. Read after the fact: it explains, it never decides. `known`: the reason the caller has
 * found already. `publish`: for an approval, and for sending, which publishes only when nobody else has to look.
 */
async function refusal(env: Env, identity: Identity, id: string, need: "write" | "decide" | "member", known: string | null, publish = false): Promise<never> {
  const row = await visible(env, identity, id);
  const unavailable = row.kind === "personal" ? null : await teamUnavailable(env.DB, row.workspace_id);
  if (unavailable) throw unavailable;
  if (need === "write" && !row.can_write) throw new ScopeWriteError(403, TEAM_RESTRICTED_MESSAGE, "locker_rules");
  if (need === "decide" && !row.can_decide) throw new TeamAdminError(403, "Only somebody who may approve in this locker can do that.");
  if (row.archived_at !== null) throw new TeamAdminError(409, "This skill is archived. Restore it first.", "archived");
  if (need === "write" && publish && row.only_one && !row.alone) throw signInToPublish();
  if (!known && publish && (need === "decide" || row.alone) && row.published === null && !(await hasRoom(env, row.workspace_id))) throw fullLocker();
  throw new TeamAdminError(409, known ?? "The skill changed while saving. Look at it again.", "changed");
}

/** The checks on a text before it is saved, and its hash. */
async function checked(env: Env, parts: { name: string; description: string; text: string }): Promise<string> {
  const errors = validateSkill(parts);
  if (errors.length) throw new TeamAdminError(400, errors.join(" "));
  refuseSecrets(await resolveConfig(env), parts.name, parts.description, parts.text);
  return skillHash(parts);
}

/** For card numbers and the like, once the locker is known. A draft too: it is kept in the locker, for whoever publishes it. */
const checkedFor = (env: Env, ws: string, { name, description, text }: SkillInput & { name: string }, confirmed: Confirmation): Promise<SensitiveKind | null> =>
  refuseSensitive(env, ws, findSensitive(name, description, text), confirmed);

/**
 * The same for a text that is there already and is about to be used by others: saved before the setting, or by somebody
 * who said yes for themselves. `hash` names the one text the claim accepts, so what is checked is what is published.
 */
async function checkedVersion(env: Env, identity: Identity, id: string, number: number, hash: string, confirmed: Confirmation): Promise<{ ws: string; kind: SensitiveKind | null }> {
  if ((await organizationSettings(env)).SENSITIVE_CHECK === "off") return { ws: "", kind: null };
  const row = await stmt(env, p => `SELECT s.workspace_id, s.name, v.description, v.text FROM skills s JOIN skill_versions v ON v.skill_id = s.id
    WHERE s.id = ${p.add(id)} AND v.number = ${p.add(number)} AND v.hash = ${p.add(hash)} AND ${memberSql("s.workspace_id", p.add(identity.userId))}`)
    .first<{ workspace_id: string; name: string; description: string; text: string }>();
  // Not there: the claim refuses it, and says why.
  return row ? { ws: row.workspace_id, kind: await refuseSensitive(env, row.workspace_id, findSensitive(row.name, row.description, row.text), confirmed, "share") } : { ws: "", kind: null };
}

/** The check was for one locker, and a merge can move the skill since. `ws` is "" when nothing was checked. */
const checkedIn = (p: Params, ws: string): string[] => (ws ? [`skills.workspace_id = ${p.add(ws)}`] : []);

const insertDraft = (env: Env, me: string, id: string, input: SkillInput, hash: string, base: number, marks: string[], client: string): D1PreparedStatement => stmt(env, p =>
  `INSERT INTO skill_versions (skill_id, number, description, text, hash, state, base_version, author_id, client, created_at)
   SELECT ${p.add(id)}, COALESCE((SELECT MAX(number) FROM skill_versions WHERE skill_id = ${p.add(id)}), 0) + 1,
          ${p.add(input.description)}, ${p.add(input.text)}, ${p.add(hash)}, 'draft', ${p.add(base)}, ${p.add(me)}, ${p.add(client)}, ${p.add(Date.now())}
    WHERE ${landedSql(p, id, ...marks)}`);

async function workspaceFor(env: Env, identity: Identity, { kind, team_id }: LockerChoice): Promise<string> {
  if (kind === "personal") return identity.personalWorkspaceId;
  const team = kind === "company" ? (await env.DB.prepare(`SELECT ${ROOT_TEAM_SQL} AS id`).first<{ id: string }>())?.id : team_id;
  return scopeWrite(identity, "company", team ?? "");
}

/** A skill with its first version, when it may be made there under this name. `only`: one more condition. `last` runs in the same batch. */
async function insertSkill(
  env: Env, me: string, id: string, ws: string, input: SkillInput & { name: string }, hash: string, way: Way,
  { client = "", only = () => "", last = [] }: { client?: string; only?: (p: Params) => string; last?: D1PreparedStatement[] } = {},
): Promise<D1Result[] | null> {
  const allowed = (p: Params, at: string) => `${writerSql(at, p.add(me))} AND ${way.allowed(p, at, p.add(id))} ${only(p)}`;
  const [, made, ...rest] = await env.DB.batch([
    // A draft nobody can see any more gives its name up, but only to a skill that is really made by the next statement.
    // hold: asks (leftoverSql)
    stmt(env, p => {
      const at = p.add(ws);
      // The new ID is in it by name, because D1 refuses a bound value that nothing uses, and not every `allowed` uses it.
      return `DELETE FROM skills WHERE workspace_id = ${at} AND name = ${p.add(input.name)} AND id <> ${p.add(id)} AND ${leftoverSql("skills")} AND ${allowed(p, at)}`;
    }),
    stmt(env, p => {
      const at = p.add(ws), now = p.add(Date.now());
      return `INSERT INTO skills (id, workspace_id, name, created_at, updated_at, decision)
        SELECT ${p.add(id)}, ${at}, ${p.add(input.name)}, ${now}, ${now}, ${way.mark(p, at)}
         WHERE ${allowed(p, at)}
        ON CONFLICT (workspace_id, name) DO NOTHING`;
    }),
    insertDraft(env, me, id, input, hash, 0, way.marks, client),
    ...way.after, ...last,
  ]);
  return changedRows(made) > 0 ? rest : null;
}

/** One more version of a skill, written from the published version `base`. */
const insertVersion = (
  env: Env, me: string, id: string, ws: string, input: SkillInput, hash: string, base: number, way: Way,
  { client = "", only = () => [], last = [] }: { client?: string; only?: (p: Params) => string[]; last?: D1PreparedStatement[] } = {},
): Promise<D1Result[] | null> => claim(env, id, p => way.mark(p, "skills.workspace_id"), p => [
  "archived_at IS NULL", writerSql("skills.workspace_id", p.add(me)), `${publishedNumberSql("skills.id")} = ${p.add(base)}`,
  // One of either: with a draft next to their waiting version, taking that back would make two.
  `NOT ${versionSql("skills.id", `x.state IN ('draft', 'waiting') AND x.author_id = ${p.add(me)}`)}`,
  way.allowed(p, "skills.workspace_id", "skills.id"), ...checkedIn(p, ws), ...only(p),
], [insertDraft(env, me, id, input, hash, base, way.marks, client), ...way.after, ...last], { hidden: p => way.hidden(p, "skills.workspace_id") });

/** `from`: the published version this is a copy of. It has to be in use still, and the person still in its locker. */
export async function createSkill(
  env: Env, identity: Identity, locker: LockerChoice, input: SkillInput & { name: string }, action: SkillAction, confirmed: Confirmation = false, from?: { id: string; hash: string },
): Promise<Skill> {
  assertBrowser(identity);
  const hash = await checked(env, input);
  const ws = await workspaceFor(env, identity, locker);
  const sensitive = await checkedFor(env, ws, input, confirmed);
  const me = identity.userId;
  const id = crypto.randomUUID();
  const review = await mayReview(env, identity);
  const send = action === "publish";
  const made = await insertSkill(env, me, id, ws, input, hash, send ? sending(env, me, id, review) : drafting(me), {
    only: p => (from ? `AND EXISTS (SELECT 1 FROM skills s JOIN skill_versions v ON v.skill_id = s.id AND v.state = 'published'
                                  WHERE s.id = ${p.add(from.id)} AND s.archived_at IS NULL AND v.hash = ${p.add(from.hash)} AND ${memberSql("s.workspace_id", p.add(me))})` : ""),
  });
  if (made) {
    await recordSavedAnyway(env, undefined, me, ws, sensitive);
    return send ? sent(env, identity, id, made) : getSkill(env, identity, id);
  }

  const unavailable = ws === identity.personalWorkspaceId ? null : await teamUnavailable(env.DB, ws);
  if (unavailable) throw unavailable;
  const now = await stmt(env, p => `SELECT ${writerSql(p.add(ws), p.add(me))} AS writes, EXISTS (SELECT 1 FROM skills WHERE workspace_id = ${p.add(ws)} AND name = ${p.add(input.name)}) AS taken,
      ${aloneSql(p.add(ws), p.add(me), true)} AND NOT ${aloneSql(p.add(ws), p.add(me), review)} AS sign_in, ${aloneSql(p.add(ws), p.add(me), review)} AS alone`)
    .first<{ writes: number; taken: number; sign_in: number; alone: number }>();
  if (!now?.writes) throw new ScopeWriteError(403, TEAM_RESTRICTED_MESSAGE, "locker_rules");
  if (now.taken) throw new TeamAdminError(409, "This name is taken in this locker. Archived skills and drafts keep their names too.", "name_taken");
  if (from) await copySource(env, identity, from.id, from.hash);
  if (send && now.sign_in) throw signInToPublish();
  if (!send && !(await hasDraftRoom(env, ws, me))) throw fullOfDrafts();
  if (send && now.alone && !(await hasRoom(env, ws))) throw fullLocker();
  throw new TeamAdminError(409, NOT_AS_SEEN, "changed");
}

/** `base`: the number of the published version it was written from, 0 for a skill that never had one. */
export async function addVersion(env: Env, identity: Identity, id: string, input: SkillInput, base: number, action: SkillAction, confirmed: Confirmation = false): Promise<Skill> {
  assertBrowser(identity);
  const { name, workspace_id } = await visible(env, identity, id); // the name never changes
  const hash = await checked(env, { name, ...input });
  const sensitive = await checkedFor(env, workspace_id, { name, ...input }, confirmed);
  const me = identity.userId;
  const send = action === "publish";
  const made = await insertVersion(env, me, id, workspace_id, input, hash, base, send ? sending(env, me, id, await mayReview(env, identity)) : drafting(me));
  if (made) {
    await recordSavedAnyway(env, undefined, me, workspace_id, sensitive);
    return send ? sent(env, identity, id, made) : getSkill(env, identity, id);
  }

  const now = await getSkill(env, identity, id);
  if (!send && now.may.edit && (now.version ?? 0) === base && !now.my_draft && !now.waiting_mine && !(await hasDraftRoom(env, workspace_id, me))) throw fullOfDrafts();
  return refusal(env, identity, id, "write", (now.version ?? 0) !== base ? NEWER_OUT
    : now.waiting_mine ? "Your last change is still waiting for approval. Withdraw it to change it."
    : now.my_draft ? "You already have a draft of this skill. Change that one, or publish it."
    : send && now.has_waiting ? ANOTHER_WAITS : null, send);
}

// ── Saving for an AI app ─────────────────────────────────────────────────

/** For an app that gives no name: "" would say that a person wrote it. */
export const UNNAMED_APP = "an AI app";
/** The name an AI app gave itself, or a backup file gives it: short, on one line, and nothing in it that does not show. */
export const clientName = (raw: unknown): string => (clampClientLabel(raw) ?? "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "").trim();

interface NameFacts { id: string; archived: number; published: number; draft: number; waiting: number; other_waiting: number; known: number; off: number }
/** What is there under this name, for this person. No text: the caller may be an AI app. */
const factsOf = (env: Env, ws: string, name: string, person: string): Promise<NameFacts | null> => stmt(env, p => {
  const me = p.add(person);
  const mine = (state: string) => versionSql("s.id", `x.state = '${state}' AND x.author_id = ${me}`);
  return `SELECT s.id, s.archived_at IS NOT NULL AS archived, ${publishedNumberSql("s.id")} AS published, ${mine("draft")} AS draft, ${mine("waiting")} AS waiting,
      ${versionSql("s.id", "x.state = 'waiting'")} AS other_waiting, ${knownSql("s.id", me)} AS known,
      EXISTS (SELECT 1 FROM skills_off o WHERE o.user_id = ${me} AND o.skill_id = s.id) AS off
    FROM skills s WHERE s.workspace_id = ${p.add(ws)} AND s.name = ${p.add(name)} AND NOT ${leftoverSql("s")}`;
}).first<NameFacts>();
/** They wrote a version of it, or one is or was in use. Any other skill is somebody else's text that nobody approved: only its name is taken. */
const knownSql = (skill: string, person: string) => versionSql(skill, `(x.state IN ('published', 'replaced') OR x.author_id = ${person})`);

/** Why an AI app's skill was not saved, in words it can act on. Read after the fact: it explains, it never decides. */
async function notSaved(env: Env, me: string, ws: string, shared: boolean, name: string, base: number): Promise<Error> {
  const unavailable = shared ? await teamUnavailable(env.DB, ws) : null;
  if (unavailable) return unavailable;
  const now = await stmt(env, p => `SELECT ${writerSql(p.add(ws), p.add(me))} AS writes, ${aloneSql(p.add(ws), p.add(me), true)} AS only_one,
      ${waitingRoomSql(p.add(ws), p.add(me))} AS waiting_room`).first<{ writes: number; only_one: number; waiting_room: number }>();
  if (!now?.writes) return new ScopeWriteError(403, TEAM_RESTRICTED_MESSAGE, "locker_rules");
  const refused = (message: string) => new TeamAdminError(409, `Not saved: ${message}`, "not_saved");
  const there = await factsOf(env, ws, name, me);
  if (there && !there.known) return refused("this name is taken in this locker. Choose another name.");
  if (there?.archived) return refused("a skill with this name is archived in this locker. The person can restore it on the Skills page in Brain Locker, or you choose another name.");
  if (there?.waiting) return refused("this person's last change of this skill still waits for approval. They can withdraw it on the Skills page in Brain Locker, then save again.");
  if (there?.draft) return refused("this person already has a draft of this skill. They approve or discard it on the Review page in Brain Locker, or open it on the Skills page, then save again.");
  if (there?.published && there.published !== base) {
    return refused(`this locker already has a skill with this name, and version ${there.published} is in use. `
      + (there.off ? "It is switched off for this person, so get_skill does not show it: they first have to switch it on, on the Skills page in Brain Locker. " : "Read it with get_skill first. ")
      + `To change it, call save_skill again with replaces_version ${there.published}. For a different skill, choose another name.`);
  }
  if (base && !there?.published) return refused(`no skill with this name is in use in this locker, so there is no version ${base} to replace. Leave out replaces_version to save a new skill.`);
  if (shared && now.only_one) { if (!(await hasDraftRoom(env, ws, me))) return refused(`this person already has ${MAX_DRAFTS_PER_PERSON} drafts in this locker. They approve or discard one on the Review or Skills page in Brain Locker first.`); }
  else if (there?.other_waiting) return refused("another change of this skill waits for approval in this locker. It has to be decided first.");
  else if (!now.waiting_room) return refused(`${MAX_DRAFTS_PER_PERSON} skills of this person wait for approval in this locker already. Some have to be decided or withdrawn first.`);
  else if (!shared && !there?.published && !(await hasRoom(env, ws))) return refused(`this locker already has ${MAX_PUBLISHED_PER_LOCKER} published skills. The person archives one on the Skills page in Brain Locker first.`);
  return refused("something changed at the same moment. Try once more.");
}

/**
 * The one write that is not made in the dashboard: an AI app saves a skill for its person. `locker`: what list_skills
 * prints, nothing for My Locker. `replaces`: the version in use that this one is written from, 0 for a new skill.
 * The answer comes out of the same batch, because reading the skill back would hide from the app what it just saved.
 */
export async function saveSkill(
  env: Env, identity: Identity, app: string | undefined, locker: string | undefined, parts: SkillInput & { name: string }, replaces = 0, confirmed: Confirmation = false,
): Promise<SavedSkill> {
  // The two ways in that `remember` has. A script key or an export token is neither.
  if (identity.auth.via !== "token" && identity.auth.via !== "grant") throw new TeamAdminError(403, "Only a connected AI app can save a skill this way.");
  const input = { name: parts.name, description: parts.description.replace(/\r\n/g, "\n"), text: parts.text.replace(/\r\n/g, "\n") };
  const hash = await checked(env, input);
  const kind = !locker || locker === "personal" ? "personal" : locker === "company" ? "company" : "team";
  const ws = await workspaceFor(env, identity, { kind, team_id: locker ?? null }).catch((e: unknown) => {
    throw e instanceof ScopeWriteError && e.status === 400 ? new TeamAdminError(400, "Not saved: locker must be personal, company, or the ID of a locker this person is in. Call list_teams to see them.") : e;
  });
  const sensitive = await checkedFor(env, ws, input, confirmed);
  const me = identity.userId;
  const there = await factsOf(env, ws, input.name, me);
  const id = there?.id ?? crypto.randomUUID();
  const way = saving(env, me, id);
  // An app may call itself anything, a key too. That is no reason to refuse the skill, only to leave the name out.
  const client = (await labelIsSensitive(env, ws, clientName(app)) ? "" : writableLabel(await resolveConfig(env), clientName(app))) || UNNAMED_APP;
  const last = [stmt(env, p => `SELECT v.number, v.state, s.workspace_id, w.name AS locker, w.kind, s.workspace_id = ${ROOT_TEAM_SQL} AS root,
      EXISTS (SELECT 1 FROM skills_off o WHERE o.user_id = ${p.add(me)} AND o.skill_id = s.id) AS off
    FROM skills s JOIN workspaces w ON w.id = s.workspace_id JOIN skill_versions v ON v.skill_id = s.id
    WHERE s.id = ${p.add(id)} AND v.author_id = ${p.add(me)} AND ${landedSql(p, id, ...way.marks)} ORDER BY v.number DESC LIMIT 1`)];
  const results = there
    ? await insertVersion(env, me, id, ws, input, hash, replaces, way, { client, last, only: p => [knownSql("skills.id", p.add(me))] })
    : replaces ? null : await insertSkill(env, me, id, ws, input, hash, way, { client, last });
  const saved = results?.at(-1)?.results[0] as (LockerRow & { number: number; state: SavedSkill["state"]; off: number }) | undefined;
  if (!saved) throw await notSaved(env, me, ws, kind !== "personal", input.name, replaces);
  await recordSavedAnyway(env, undefined, me, ws, sensitive);
  return {
    name: input.name, locker: lockerOf(saved), version: saved.number, state: saved.state, replaces, off: !!saved.off,
    findings: [...new Set(findingsOf(input).map(f => f.kind))],
  };
}

/**
 * `base`: the number of the published version that was on screen, which becomes the draft's own. `seen`: the hash of the
 * draft that was opened. A number is used again after a discard, so by itself it could mean a draft an AI app saved since.
 */
export async function editDraft(env: Env, identity: Identity, id: string, number: number, seen: string, input: SkillInput, base: number, confirmed: Confirmation = false): Promise<Skill> {
  assertBrowser(identity);
  const { name, workspace_id } = await visible(env, identity, id);
  const hash = await checked(env, { name, ...input });
  const sensitive = await checkedFor(env, workspace_id, { name, ...input }, confirmed);
  const saved = await stmt(env, p => {
    const me = p.add(identity.userId);
    // The words are the person's now, also where an AI app wrote the draft.
    // hold: not asked: editing goes on under a hold, and a draft nobody was given has no history to keep
    return `UPDATE skill_versions SET description = ${p.add(input.description)}, text = ${p.add(input.text)}, hash = ${p.add(hash)}, client = '',
        base_version = ${p.add(base)}, created_at = ${p.add(Date.now())}
      WHERE skill_id = ${p.add(id)} AND number = ${p.add(number)} AND state = 'draft' AND author_id = ${me} AND hash = ${p.add(seen)}
        AND ${publishedNumberSql("skill_versions.skill_id")} = ${p.add(base)}
        AND EXISTS (SELECT 1 FROM skills s WHERE s.id = skill_versions.skill_id AND s.archived_at IS NULL AND s.workspace_id = ${p.add(workspace_id)} AND ${writerSql("s.workspace_id", me)})`;
  }).run();
  if (changedRows(saved)) {
    await recordSavedAnyway(env, undefined, identity.userId, workspace_id, sensitive);
    return getSkill(env, identity, id);
  }
  const now = await assertMyDraft(env, identity, id, number);
  return refusal(env, identity, id, "write", (now.version ?? 0) !== base ? NEWER_OUT : now.my_draft!.hash !== seen ? NOT_AS_SEEN : null);
}

/**
 * Removes a person's own draft for good, and the skill with it when nothing else is left of it. Null when they no longer
 * see the skill: one answer, whether it is gone or somebody else has a draft of it. Not in the activity log, as saving
 * a draft is not: the name of a skill nobody else ever saw is not for its readers.
 */
export async function discardDraft(env: Env, identity: Identity, id: string, hash: string): Promise<Skill | null> {
  assertBrowser(identity);
  const member = (p: Params) => `EXISTS (SELECT 1 FROM skills s WHERE s.id = ${p.add(id)} AND ${memberSql("s.workspace_id", p.add(identity.userId))})`;
  const [gone] = await env.DB.batch([
    // hold: asks
    stmt(env, p => `DELETE FROM skill_versions WHERE skill_id = ${p.add(id)} AND state = 'draft' AND author_id = ${p.add(identity.userId)} AND hash = ${p.add(hash)} AND ${member(p)}
      AND NOT EXISTS (SELECT 1 FROM skills k WHERE k.id = skill_versions.skill_id AND ${keptSkillSql("k")})`),
    // Every skill has a version, so one without any has just lost its last to the line above. hold: asks
    stmt(env, p => `DELETE FROM skills WHERE id = ${p.add(id)} AND NOT ${versionSql("skills.id", "1")} AND ${member(p)} AND NOT ${keptSkillSql("skills")}`),
  ]);
  const left = (await readSkills(env, identity, await mayReview(env, identity), { id })).length ? await getSkill(env, identity, id) : null;
  if (changedRows(gone)) return left;
  if (left?.my_draft && left.my_draft.hash !== hash) throw new TeamAdminError(409, NOT_AS_SEEN, "changed");
  // Still the draft that was on screen: a hold, or they left the locker meanwhile.
  if (left?.my_draft && await env.DB.prepare(`SELECT 1 FROM skills k WHERE k.id = ?1 AND ${keptSkillSql("k")}`).bind(id).first()) throw new TeamAdminError(409, keptMessage(KEPT_UNDONE.draft), "on_hold");
  throw new TeamAdminError(404, "You have no draft of this skill.");
}

/** One answer for a draft that is not there and for somebody else's. */
async function assertMyDraft(env: Env, identity: Identity, id: string, number: number): Promise<Skill> {
  const now = await getSkill(env, identity, id);
  if (now.my_draft?.number !== number) throw new TeamAdminError(404, "You have no draft with this number.");
  return now;
}

export async function publishDraft(env: Env, identity: Identity, id: string, number: number, seen: Seen, confirmed: Confirmation = false): Promise<Skill> {
  assertBrowser(identity);
  const me = identity.userId;
  const sensitive = await checkedVersion(env, identity, id, number, seen.hash, confirmed);
  const send = sending(env, me, id, await mayReview(env, identity));
  const landed = await claim(env, id, p => send.mark(p, "skills.workspace_id"), p => [
    "archived_at IS NULL", writerSql("skills.workspace_id", p.add(me)), send.allowed(p, "skills.workspace_id", "skills.id"), ...checkedIn(p, sensitive.ws),
    versionSql("skills.id", `${seenSql(p, number, seen)} AND x.state = 'draft' AND x.author_id = ${p.add(me)} AND x.base_version = ${publishedNumberSql("skills.id")}`),
  ], send.after);
  if (landed) {
    await recordSavedAnyway(env, undefined, me, sensitive.ws, sensitive.kind);
    return sent(env, identity, id, landed);
  }
  const now = await assertMyDraft(env, identity, id, number);
  return refusal(env, identity, id, "write", !isSeen(now.my_draft!, seen) ? NOT_AS_SEEN : now.has_waiting ? ANOTHER_WAITS
    : now.my_draft!.base_version !== (now.version ?? 0) ? "A newer version was published after you wrote this draft. Compare the two, save your draft again, and then publish it." : null, true);
}

/** Two people have to agree on one exact change: it waits, it is what this person saw, and somebody else wrote it. */
const mayDecideSql = (p: Params, me: string, number: number, seen: Seen) => [
  "archived_at IS NULL", deciderSql("skills.workspace_id", p.add(me)),
  versionSql("skills.id", `${seenSql(p, number, seen)} AND x.state = 'waiting' AND x.author_id <> ${p.add(me)}`),
];

async function undecided(env: Env, identity: Identity, id: string, number: number, seen: Seen, approving = false): Promise<never> {
  if ((await visible(env, identity, id)).waiting_author === identity.userId) {
    throw new TeamAdminError(403, "Somebody else has to decide about your own change.", "own_change");
  }
  const { waiting } = await getSkill(env, identity, id);
  return refusal(env, identity, id, "decide", waiting?.number === number && isSeen(waiting, seen) ? null : NOT_AS_SEEN, approving);
}

/** The person who wrote it is active and still in the locker, as for notes. It can be refused without that. */
const authorHereSql = (skill: string, ws: string) => versionSql(skill, `x.state = 'waiting' AND ${memberSql(ws, "x.author_id")}`);

export async function approveVersion(env: Env, identity: Identity, id: string, number: number, seen: Seen, confirmed: Confirmation = false): Promise<Skill> {
  await assertMayReview(env, identity);
  const me = identity.userId;
  const sensitive = await checkedVersion(env, identity, id, number, seen.hash, confirmed);
  const mark = `approved:${crypto.randomUUID()}`;
  const landed = await claim(env, id, p => p.add(mark), p => [
    ...mayDecideSql(p, me, number, seen), ...checkedIn(p, sensitive.ws), roomSql("skills.workspace_id", "skills.id"), authorHereSql("skills.id", "skills.workspace_id"),
    versionSql("skills.id", `x.state = 'waiting' AND x.base_version = ${publishedNumberSql("skills.id")}`),
  ], [...publishStatements(env, id, mark, () => "state = 'waiting'", me), recordStatement(env, me, id, mark, "skill_approved", "published")]);
  if (landed) {
    await recordSavedAnyway(env, undefined, me, sensitive.ws, sensitive.kind);
    return getSkill(env, identity, id);
  }
  const gone = await stmt(env, p =>
    `SELECT 1 FROM skills WHERE id = ${p.add(id)} AND ${mayDecideSql(p, me, number, seen).join(" AND ")} AND NOT ${authorHereSql("skills.id", "skills.workspace_id")}`).first();
  if (gone) {
    throw new TeamAdminError(409, "Whoever wrote this is suspended or no longer in this locker, so it cannot be approved. Refuse it. To keep the text, open the skill after that and send it in your own name.", "author_gone");
  }
  return undecided(env, identity, id, number, seen, true);
}

export async function refuseVersion(env: Env, identity: Identity, id: string, number: number, seen: Seen, reason: string, confirmed: Confirmation = false): Promise<Skill> {
  await assertMayReview(env, identity);
  const why = reason.trim();
  if (!why || why.length > MAX_REASON_CHARS) throw new TeamAdminError(400, `Say why, in up to ${MAX_REASON_CHARS} characters.`);
  refuseSecrets(await resolveConfig(env), why);
  // The reason stays with the version in the shared locker, for its author and everybody who reviews there, now or later.
  const { workspace_id } = await visible(env, identity, id);
  const sensitive = await refuseSensitive(env, workspace_id, findSensitive(why), confirmed);
  const me = identity.userId;
  const mark = `refused:${crypto.randomUUID()}`;
  const landed = await claim(env, id, p => p.add(mark), p => [...mayDecideSql(p, me, number, seen), ...checkedIn(p, workspace_id)], [
    recordStatement(env, me, id, mark, "skill_refused", "waiting"),
    stmt(env, p => `UPDATE skill_versions SET state = 'refused', decided_by = ${p.add(me)}, decided_at = ${p.add(Date.now())}, reason = ${p.add(why)}
                     WHERE skill_id = ${p.add(id)} AND state = 'waiting' AND ${landedSql(p, id, mark)}`),
  ]);
  if (!landed) return undecided(env, identity, id, number, seen);
  await recordSavedAnyway(env, undefined, me, workspace_id, sensitive);
  return getSkill(env, identity, id);
}

/** The author takes a waiting version back: it is their draft again. */
export async function withdrawVersion(env: Env, identity: Identity, id: string, number: number, hash: string): Promise<Skill> {
  assertBrowser(identity);
  const me = identity.userId;
  const mark = `withdrawn:${crypto.randomUUID()}`;
  const landed = await claim(env, id, p => p.add(mark), p => [
    "archived_at IS NULL", memberSql("skills.workspace_id", p.add(me)),
    versionSql("skills.id", `x.number = ${p.add(number)} AND x.state = 'waiting' AND x.author_id = ${p.add(me)} AND x.hash = ${p.add(hash)}`),
  ], [
    recordStatement(env, me, id, mark, "skill_withdrawn", "waiting"),
    stmt(env, p => `UPDATE skill_versions SET state = 'draft' WHERE skill_id = ${p.add(id)} AND state = 'waiting' AND ${landedSql(p, id, mark)}`),
  ]);
  if (landed) return getSkill(env, identity, id);
  const now = await getSkill(env, identity, id);
  return refusal(env, identity, id, "member", now.waiting_mine && now.waiting?.number === number && now.waiting.hash !== hash ? NOT_AS_SEEN : "You have no change with this number waiting.");
}

/** Puts a skill away for everybody, or back. */
export async function setArchived(env: Env, identity: Identity, id: string, archived: boolean): Promise<Skill> {
  assertBrowser(identity);
  // First, so that nobody can put away a skill they cannot see.
  const before = await visible(env, identity, id);
  if ((before.archived_at !== null) === archived) return getSkill(env, identity, id);
  const me = identity.userId;
  const mark = `${archived ? "archived" : "restored"}:${crypto.randomUUID()}`;
  const landed = await claim(env, id, p => p.add(mark), p => [
    `archived_at IS ${archived ? "" : "NOT "}NULL`, deciderSql("skills.workspace_id", p.add(me)),
    ...(archived ? [] : [`(NOT ${versionSql("skills.id", "x.state = 'published'")} OR ${roomLeftSql("skills.workspace_id")})`]),
  ], [recordStatement(env, me, id, mark, archived ? "skill_archived" : "skill_restored")],
  { also: p => `, archived_at = ${archived ? p.add(Date.now()) : "NULL"}` });
  if (landed) return getSkill(env, identity, id);
  if (before.can_decide && !archived && before.published !== null && !(await hasRoom(env, before.workspace_id))) throw fullLocker();
  return refusal(env, identity, id, "decide", null);
}

/** A person's own switch: their AI apps no longer get this skill. */
export async function setOff(env: Env, identity: Identity, id: string, off: boolean): Promise<Skill> {
  assertBrowser(identity);
  if ((await visible(env, identity, id)).published === null) throw new TeamAdminError(409, "This skill is not published, so no AI app has it.", "not_published");
  // hold: not asked: a person's own switch, no part of the skill
  await (off
    ? stmt(env, p => `INSERT OR IGNORE INTO skills_off (user_id, skill_id) SELECT ${p.add(identity.userId)}, s.id FROM skills s WHERE s.id = ${p.add(id)} AND ${memberSql("s.workspace_id", p.add(identity.userId))}`)
    : env.DB.prepare(`DELETE FROM skills_off WHERE user_id = ? AND skill_id = ?`).bind(identity.userId, id)).run();
  return getSkill(env, identity, id);
}

/** The text to copy, if it is still the one in use that the person saw. */
async function copySource(env: Env, identity: Identity, id: string, hash: string): Promise<SkillInput & { name: string }> {
  const { current, name, state } = await getSkill(env, identity, id);
  if (!current || state === "archived") throw new TeamAdminError(409, "Only a published skill can be copied.", "not_published");
  if (current.hash !== hash) throw new TeamAdminError(409, NOT_AS_SEEN, "changed");
  return { name, description: current.description, text: current.text };
}

/** The published text, as the person saw it, as a new skill somewhere else and by that locker's own rules. */
export async function copySkill(env: Env, identity: Identity, id: string, locker: LockerChoice, hash: string, name?: string, confirmed: Confirmation = false): Promise<Skill> {
  assertBrowser(identity);
  const source = await copySource(env, identity, id, hash);
  return createSkill(env, identity, locker, { ...source, name: name ?? source.name }, "publish", confirmed, { id, hash });
}
