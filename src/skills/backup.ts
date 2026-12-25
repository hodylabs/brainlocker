/**
 * Skills in a backup file: what GET /export writes, and how POST /import puts it back.
 *
 * Nothing the file says about who wrote or approved a skill can be checked, and in a shared locker those two
 * names decide what AI apps follow. So the person who restores is the author, as with notes, and nobody is
 * recorded as having approved. Only where this person could publish alone does a skill come back in use and with
 * its history. Anywhere else one text comes back, to be approved like any other: the newest that was in use
 * or waited, or else the newest. The answer counts the rest.
 */
import type { Config } from "../config";
import type { Env } from "../env";
import type { Identity } from "../lib/identity";
import { unreadLockerSql } from "../lib/lockers";
import { stoppedModes, teamRoleOf, teamUnavailable } from "../lib/team-policy";
import { changedRows } from "../lib/team-admin";
import type { ScopeClause } from "../lib/scope";
import { findSecret } from "../secrets/guard";
import { findSensitive, labelIsSensitive, sensitiveMode } from "../secrets/sensitive";
import { aloneSql, clientName, draftRoomSql, leftoverSql, MAX_DRAFTS_PER_PERSON, MAX_PUBLISHED_PER_LOCKER, mayReview, UNNAMED_APP, writerSql, type VersionState } from "./service";
import { skillHash, validateSkill } from "./skill-md";

/** Every skill is a batch of its own, so a page is small whatever the caller asks for. */
export const IMPORT_SKILLS_PAGE = 10;
/** Of one skill: the version in use and the newest others, as many as the history shows. */
const MAX_VERSIONS = 100;
const MAX_REASON_CHARS = 1000;
const NO_DRAFT_ROOM = `The draft was left out: you already have ${MAX_DRAFTS_PER_PERSON} drafts in this locker. Publish or discard some and restore the file again.`;

export interface ExportSkillVersion {
  number: number; description: string; text: string; hash: string; state: VersionState; base_version: number;
  author: string | null; client: string; created_at: number;
  decided_by: string | null; decided_at: number | null; reason: string | null;
}
export interface ExportSkill {
  id: string; workspace_id: string; name: string; created_at: number; updated_at: number; archived_at: number | null;
  off_for_me: boolean; versions: ExportSkillVersion[];
}

/**
 * The skills of these lockers as this person sees them: a draft only when it is theirs, and a waiting or refused
 * version when they wrote it or, with `reviews`, may approve there. A text nobody approved goes only to a person who is
 * signed in: every token and key, an export token too, gets what is or was in use. The second statement counts every
 * other version this person could read when signed in to approve, for an export token what waits or was refused.
 */
export function exportSkillsStatements(env: Env, who: Identity, scope: ScopeClause, isToken: boolean, reviews: boolean): D1PreparedStatement[] {
  const approves = who.companyWorkspaceIds.filter(id => isToken || ["approver", "owner"].includes(teamRoleOf(who, id) ?? ""));
  const unapproved = `(v.author_id = ? OR (v.state IN ('waiting', 'refused') AND s.workspace_id IN (SELECT value FROM json_each(?))))`;
  const readable = `${scope.clause} AND NOT ${unreadLockerSql("s.workspace_id")}`;
  // scope-checked: `scope` is the caller's own readable lockers, over s.workspace_id
  return [env.DB.prepare(
    `SELECT s.id, s.workspace_id, s.name, s.created_at AS skill_created_at, s.updated_at AS skill_updated_at, s.archived_at,
            EXISTS (SELECT 1 FROM skills_off o WHERE o.skill_id = s.id AND o.user_id = ?) AS off_for_me,
            v.number, v.description, v.text, v.hash, v.state, v.base_version, a.name AS author, v.client, v.created_at,
            d.name AS decided_by, v.decided_at, v.reason
       FROM skills s JOIN skill_versions v ON v.skill_id = s.id
       LEFT JOIN users a ON a.id = v.author_id LEFT JOIN users d ON d.id = v.decided_by
      WHERE ${readable} AND (v.state IN ('published', 'replaced') OR ${unapproved})
      ORDER BY s.workspace_id, s.name, v.number`,
  ).bind(who.userId, ...scope.bindings, who.auth.via === "session" ? who.userId : "", JSON.stringify(reviews ? approves : [])),
  // scope-checked: the same scope as above
  env.DB.prepare(
    `SELECT COUNT(*) AS n FROM skills s JOIN skill_versions v ON v.skill_id = s.id
      WHERE ${readable} AND v.state NOT IN ('published', 'replaced') AND ${unapproved}`,
  ).bind(...scope.bindings, who.userId, JSON.stringify(approves))];
}

type ExportRow = ExportSkillVersion & Pick<ExportSkill, "id" | "workspace_id" | "name" | "archived_at"> & { skill_created_at: number; skill_updated_at: number; off_for_me: number };

/** `readable`: what the second statement counted. */
export function exportedSkills(rows: readonly unknown[], readable: number): { skills: ExportSkill[]; skill_versions_left_out: number } {
  const skills = new Map<string, ExportSkill>();
  for (const { id, workspace_id, name, archived_at, skill_created_at, skill_updated_at, off_for_me, ...version } of rows as ExportRow[]) {
    let skill = skills.get(id);
    if (!skill) {
      skill = { id, workspace_id, name, created_at: skill_created_at, updated_at: skill_updated_at, archived_at, off_for_me: !!off_for_me, versions: [] };
      skills.set(id, skill);
    }
    skill.versions.push(version);
  }
  const given = (rows as ExportRow[]).filter(v => v.state !== "published" && v.state !== "replaced").length;
  return { skills: [...skills.values()], skill_versions_left_out: readable - given };
}

// ── Restore ──────────────────────────────────────────────────────────────

interface FileVersion {
  number: number; description: string; text: string; hash: string; state: VersionState; base: number;
  /** The hash in the file is not the one of its text: it was changed after it was exported, and is a draft at most. */
  altered: boolean;
  author: string; client: string; approver: string; createdAt: number; decidedAt: number | null; reason: string | null;
}
interface FileSkill { id: string; name: string; createdAt: number; changedAt: number; archivedAt: number | null; off: boolean; versions: FileVersion[]; total: number }

const STATES: readonly VersionState[] = ["published", "waiting", "draft", "refused", "replaced"];
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const nameIn = (raw: unknown): string => (isObject(raw) && typeof raw.name === "string" ? raw.name.slice(0, 64) : "");
const claimed = (v: unknown): string => (typeof v === "string" ? v.slice(0, 100) : "");

/** One skill of a backup file, held to the rules of a save. A string says what is wrong with it. */
async function parseSkill(raw: unknown, now: number): Promise<FileSkill | string> {
  if (!isObject(raw)) return "skill must be an object";
  const { id, name } = raw;
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return "id is missing or not valid";
  if (typeof name !== "string") return "name must be a string";
  if (!Array.isArray(raw.versions) || !raw.versions.length) return "versions must be a list with at least one version";
  // A date ahead of now would keep a skill on top for ever.
  const time = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.trunc(v), now) : null);
  const all = raw.versions as unknown[];
  const order = (v: unknown): number => (!isObject(v) || typeof v.number !== "number" ? Infinity : v.state === "published" ? Number.MAX_VALUE : v.number);
  const versions: FileVersion[] = [];
  for (const v of all.length > MAX_VERSIONS ? [...all].sort((a, b) => order(b) - order(a) || 0).slice(0, MAX_VERSIONS) : all) {
    if (!isObject(v) || typeof v.description !== "string" || typeof v.text !== "string") return "a version has no description or text";
    if (typeof v.number !== "number" || !Number.isInteger(v.number) || v.number < 1 || v.number > 1_000_000) return "a version has no valid number";
    const state = STATES.find(s => s === v.state);
    if (!state) return "a version has no valid state";
    if (versions.some(other => other.number === v.number || (other.state === state && ["published", "waiting", "draft"].includes(state)))) {
      return "two versions have the same number, or are both in use, waiting or a draft";
    }
    const parts = { name, description: v.description, text: v.text };
    const [error] = validateSkill(parts);
    if (error) return error;
    const hash = await skillHash(parts);
    versions.push({
      number: v.number, description: v.description, text: v.text, hash, state, altered: v.hash !== hash, base: Number.isInteger(v.base_version) ? Number(v.base_version) : 0,
      author: claimed(v.author), client: clientName(v.client), approver: claimed(v.decided_by), createdAt: time(v.created_at) ?? now, decidedAt: time(v.decided_at),
      reason: typeof v.reason === "string" ? v.reason.slice(0, MAX_REASON_CHARS) : null,
    });
  }
  return { id, name, createdAt: time(raw.created_at) ?? now, changedAt: time(raw.updated_at) ?? now, archivedAt: time(raw.archived_at), off: raw.off_for_me === true, versions, total: all.length };
}

interface Plan { publish: boolean; wait: boolean }
type Kept = { v: FileVersion; state: VersionState };

/** What comes back, and as what: never more than it was. The rest is left out, and the answer says how many. */
function settle({ versions, archivedAt }: FileSkill, { publish, wait }: Plan): Kept[] {
  const newest = [...versions].sort((a, b) => b.number - a.number);
  if (wait) {
    const sent = newest.find(v => !v.altered && (v.state === "published" || v.state === "waiting"));
    return [{ v: sent ?? newest[0], state: sent && archivedAt === null ? "waiting" : "draft" }];
  }
  const kept: Kept[] = [], rest: FileVersion[] = [];
  for (const v of newest) {
    if (!v.altered && (v.state === "replaced" || v.state === "refused" || (v.state === "published" && publish))) kept.push({ v, state: v.state });
    else rest.push(v);
  }
  // A person has one draft of a skill: what was in use, or else what waited, or else the newest.
  const draft = rest.find(v => v.state === "published") ?? rest.find(v => v.state === "waiting") ?? rest[0];
  return draft ? [...kept, { v: draft, state: "draft" }] : kept;
}

export interface SkillImportResult { skill: string; status: "imported" | "skipped" | "failed"; reason?: string; detail?: string }
export interface SkillImportCounts {
  /** Also a skill that was here already and got the draft that had no room before. */
  skills_imported: number;
  /** Already here, in this locker or another one: left as it is. */
  skills_present: number;
  skills_failed: number;
  skills_skipped_credential: number;
  /** Going to a shared locker with a card number or the like: skipped in mode block, or imported in mode warn. */
  skills_skipped_sensitive: number;
  skills_saved_sensitive: number;
  /** Of the imported ones, those that were in use in the file and are not now. */
  skills_unpublished: number;
  skills_name_taken: number;
  /** Drafts without room, because this person has all the drafts they may have there. What was in use comes back without its draft. */
  skills_drafts_full: number;
  /** Versions of imported skills that did not come back. A draft without room is counted above instead. */
  skill_versions_left_out: number;
  /** Not looked at: only a person who is signed in may write a skill. */
  skills_need_sign_in: number;
}

/** One attempt, all or nothing: the first statement holds every condition, and the others follow the mark it leaves. */
async function insertSkill(env: Env, who: Identity, workspaceId: string, skill: FileSkill, kept: Kept[], review: boolean): Promise<boolean> {
  const mark = crypto.randomUUID();
  const shared = workspaceId !== who.personalWorkspaceId;
  const inUse = kept.find(k => k.state === "published")?.v;
  const history = kept.some(k => k.state === "published" || k.state === "replaced" || k.state === "refused");
  const newest = kept.reduce((a, b) => (b.v.number > a.v.number ? b : a)).v;
  const mine = `EXISTS (SELECT 1 FROM skills WHERE id = ? AND decision = ?)`;
  const conditions = [
    // As for every other write. Also false once the locker is closed or being deleted.
    writerSql("?2", "?8"),
    ...(history && shared ? [aloneSql("?2", "?8", review)] : []),
    ...(kept.some(k => k.state === "draft") ? [draftRoomSql("?2", "?8")] : []),
    ...(inUse && !skill.archivedAt
      ? [`(SELECT COUNT(*) FROM skills c JOIN skill_versions cv ON cv.skill_id = c.id AND cv.state = 'published' WHERE c.workspace_id = ?2 AND c.archived_at IS NULL) < ${MAX_PUBLISHED_PER_LOCKER}`]
      : []),
  ];
  const values = [skill.id, workspaceId, skill.name, skill.createdAt, skill.changedAt, skill.archivedAt, mark, who.userId];
  const [, first] = await env.DB.batch([
    // As createSkill does: a draft nobody can see any more gives its name up.
    // scope-checked: the same locker and the same conditions as the next statement. hold: asks (leftoverSql)
    env.DB.prepare(
      `DELETE FROM skills WHERE workspace_id = ?2 AND name = ?3 AND ${leftoverSql("skills")}
         AND NOT EXISTS (SELECT 1 FROM skills o WHERE o.id = ?1 AND o.id <> skills.id) AND ${conditions.join(" AND ")}`,
    ).bind(...values),
    // scope-checked: workspace_id is the one locker the caller resolved for this person, checked again in the statement
    env.DB.prepare(
      `INSERT INTO skills (id, workspace_id, name, created_at, updated_at, archived_at, decision)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
        WHERE NOT EXISTS (SELECT 1 FROM skills WHERE id = ?1 OR (workspace_id = ?2 AND name = ?3)) AND ${conditions.join(" AND ")}`,
    ).bind(...values),
    ...kept.map(({ v, state }) => {
      const open = state === "waiting" || state === "draft";
      return env.DB.prepare(
        `INSERT INTO skill_versions (skill_id, number, description, text, hash, state, base_version, author_id, client, created_at, decided_by, decided_at, reason)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ? WHERE ${mine}`,
      ).bind(
        // Zero for a draft written from a version that is not the one in use: it is compared before it is published.
        skill.id, v.number, v.description, v.text, v.hash, state, open && v.base !== inUse?.number ? 0 : v.base, who.userId, v.client, v.createdAt,
        open ? null : v.decidedAt, state === "refused" ? v.reason : null, skill.id, mark,
      );
    }),
    ...(skill.off ? [env.DB.prepare(`INSERT OR IGNORE INTO skills_off (user_id, skill_id) SELECT ?, ? WHERE ${mine}`).bind(who.userId, skill.id, skill.id, mark)] : []),
    // Never the text, nothing about My Locker, and no draft: the owner reads this record. The two names are only what the file says.
    ...(shared && kept.some(k => k.state !== "draft") ? [env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) SELECT ?, ?, '', ?, 'skill_from_backup', ?, ? WHERE ${mine}`,
    ).bind(
      crypto.randomUUID(), who.userId, workspaceId,
      JSON.stringify({ teamId: workspaceId, skill: skill.name, in_use: !!inUse, file_author: newest.author, file_approved_by: newest.approver }), Date.now(), skill.id, mark,
    )] : []),
  ]);
  return changedRows(first) > 0;
}

/**
 * A skill in use comes back without its draft when there is no room for one. A later restore adds it, in one statement
 * that holds every condition: still the same skill in the same locker with the same text in use, and no draft or waiting
 * text of this person. It takes the next number when its own is taken, so it never replaces anything.
 */
async function addMissingDraft(env: Env, who: Identity, workspaceId: string, skill: FileSkill, kept: Kept[]): Promise<"added" | "full" | "no"> {
  const inUse = kept.find(k => k.state === "published")?.v, draft = kept.find(k => k.state === "draft")?.v;
  if (!inUse || !draft) return "no";
  const missing = `FROM skills s JOIN skill_versions c ON c.skill_id = s.id AND c.state = 'published'
    WHERE s.id = ?1 AND s.workspace_id = ?2 AND c.number = ?4 AND c.hash = ?5 AND (s.archived_at IS NULL) = ?6 AND ${writerSql("?2", "?3")}
      AND NOT EXISTS (SELECT 1 FROM skill_versions o WHERE o.skill_id = s.id AND o.author_id = ?3 AND o.state IN ('draft', 'waiting'))`;
  const values = [skill.id, workspaceId, who.userId, inUse.number, inUse.hash, skill.archivedAt === null ? 1 : 0];
  // scope-checked: the one locker the caller resolved for this person, checked again in the statement
  const added = await env.DB.prepare(
    `INSERT INTO skill_versions (skill_id, number, description, text, hash, state, base_version, author_id, client, created_at)
     SELECT s.id, MAX(?7, (SELECT MAX(n.number) + 1 FROM skill_versions n WHERE n.skill_id = s.id)), ?8, ?9, ?10, 'draft', ?11, ?3, ?13, ?12
       ${missing} AND ${draftRoomSql("?2", "?3")}`,
  ).bind(...values, draft.number, draft.description, draft.text, draft.hash, draft.base === inUse.number ? draft.base : 0, draft.createdAt, draft.client).run();
  if (changedRows(added) > 0) return "added";
  // scope-checked: as above. It is missing still, so it is the room that it lacks.
  return (await env.DB.prepare(`SELECT 1 AS missing ${missing}`).bind(...values).first()) ? "full" : "no";
}

/** One page of skills. `movedFrom` says whether the file's locker is a shared one that this row is not going back to. */
export async function importSkillsPage(
  env: Env, who: Identity | undefined, page: readonly unknown[],
  placeOf: (exported: unknown) => string, movedFrom: (exported: unknown) => boolean, config: Readonly<Config>, results: unknown[],
): Promise<SkillImportCounts & { redirected: number }> {
  const counts = {
    skills_imported: 0, skills_present: 0, skills_failed: 0, skills_skipped_credential: 0, skills_skipped_sensitive: 0, skills_saved_sensitive: 0, skills_unpublished: 0, skills_name_taken: 0, skills_drafts_full: 0,
    skill_versions_left_out: 0, skills_need_sign_in: 0, redirected: 0,
  };
  if (!page.length) return counts;
  if (!who) { counts.skills_need_sign_in = page.length; return counts; }
  const say = (raw: unknown, result: Omit<SkillImportResult, "skill">): void => {
    const name = nameIn(raw);
    results.push({ skill: findSecret(config, name) ? "" : name, ...result } satisfies SkillImportResult);
  };
  const lockerOf = (raw: unknown): unknown => (isObject(raw) ? raw.workspace_id : undefined);
  const teams = [...new Set(page.map(raw => placeOf(lockerOf(raw))))].filter(id => id !== who.personalWorkspaceId);
  const review = await mayReview(env, who);
  const { results: soloRows } = teams.length
    // scope-checked: the teams come from placeOf, which only gives this person's own
    ? await env.DB.prepare(`SELECT w.id AS id FROM workspaces w WHERE w.id IN (SELECT value FROM json_each(?1)) AND ${aloneSql("w.id", "?2", review)}`)
      .bind(JSON.stringify(teams), who.userId).all<{ id: string }>()
    : { results: [] };
  const solo = new Set(soloRows.map(r => r.id));

  for (const raw of page) {
    const skill = await parseSkill(raw, Date.now());
    if (typeof skill === "string") {
      counts.skills_failed++;
      say(raw, { status: "failed", reason: "invalid_skill", detail: skill });
      continue;
    }
    if (findSecret(config, skill.id, skill.name, ...skill.versions.flatMap(v => [v.description, v.text, v.reason, v.author, v.approver]))) {
      counts.skills_skipped_credential++;
      say(raw, { status: "skipped", reason: "credential" });
      continue;
    }
    // A bad app name is left out, and costs nobody the skill.
    for (const v of skill.versions) if (findSecret(config, v.client)) v.client = UNNAMED_APP;
    const workspaceId = placeOf(lockerOf(raw));
    const sensitive = await sensitiveMode(env, workspaceId, findSensitive(skill.id, skill.name, ...skill.versions.flatMap(v => [v.description, v.text, v.reason, v.author, v.approver])));
    if (sensitive === "block") {
      counts.skills_skipped_sensitive++;
      say(raw, { status: "skipped", reason: "sensitive" });
      continue;
    }
    for (const v of skill.versions) if (await labelIsSensitive(env, workspaceId, v.client)) v.client = UNNAMED_APP;
    const shared = workspaceId !== who.personalWorkspaceId;
    const moved = !shared && movedFrom(lockerOf(raw));
    const published = skill.versions.find(v => v.state === "published");
    const wait = shared && !solo.has(workspaceId);
    // Approved for another locker, or not the text that was approved: the person looks at it first.
    let publish = !!published && !published.altered && !moved && !wait;
    try {
      let kept = settle(skill, { publish, wait });
      let landed = await insertSkill(env, who, workspaceId, skill, kept, review), draftsFull = false, draftLeft = 0;
      if (!landed) {
        // scope-exempt: by-id: only whether the ID or the name is taken; an ID in another locker reads as present, and the reply never says where
        const there = await env.DB.prepare(`SELECT MAX(id = ?1) AS same, ${draftRoomSql("?2", "?4")} AS room FROM skills WHERE id = ?1 OR (workspace_id = ?2 AND name = ?3)`)
          .bind(skill.id, workspaceId, skill.name, who.userId).first<{ same: number | null; room: number }>();
        if (there?.same) {
          const draft = await addMissingDraft(env, who, workspaceId, skill, kept);
          counts[draft === "added" ? "skills_imported" : "skills_present"]++;
          if (draft === "added") say(raw, { status: "imported", reason: "draft_added" });
          if (draft === "full") { counts.skills_drafts_full++; say(raw, { status: "skipped", reason: "drafts_full", detail: NO_DRAFT_ROOM }); }
          continue;
        }
        if (there?.same === 0) {
          counts.skills_name_taken++;
          say(raw, { status: "skipped", reason: "name_taken" });
          continue;
        }
        draftsFull = !there?.room;
        if (draftsFull) {
          // What is in use does not need its draft. Any other skill is left out whole, so that the file can bring it back later.
          const fits = kept.some(k => k.state === "published") ? kept.filter(k => k.state !== "draft") : [];
          draftLeft = kept.length - fits.length;
          kept = fits;
        } else {
          // The locker is full, or somebody else may approve there by now. A draft is right in both.
          publish = false;
          kept = settle(skill, { publish, wait: shared }).map(k => (shared ? { ...k, state: "draft" } : k));
        }
        landed = kept.length > 0 && await insertSkill(env, who, workspaceId, skill, kept, review);
      }
      if (landed) {
        const left = skill.total - kept.length - draftLeft;
        const unpublished = !!published && !publish;
        counts.skills_imported++;
        if (sensitive === "warn") counts.skills_saved_sensitive++;
        counts.skill_versions_left_out += left;
        counts.skills_drafts_full += draftLeft;
        if (moved) counts.redirected++;
        if (unpublished) counts.skills_unpublished++;
        say(raw, { status: "imported", ...(unpublished && { reason: "not_in_use" }), ...(left && { detail: `Versions left out: ${left}` }), ...(draftLeft && { reason: "drafts_full", detail: NO_DRAFT_ROOM }) });
        continue;
      }
      const why = shared ? await teamUnavailable(env.DB, workspaceId, stoppedModes(who, workspaceId)) : null;
      if (draftsFull && !why) {
        counts.skills_drafts_full++;
        say(raw, { status: "skipped", reason: "drafts_full", detail: NO_DRAFT_ROOM });
        continue;
      }
      counts.skills_failed++;
      say(raw, { status: "failed", reason: why?.code ?? "insert_error", detail: why?.message ?? "The skill was not saved. Restore the file again." });
    } catch (e) {
      console.error("skill restore failed:", e);
      counts.skills_failed++;
      say(raw, { status: "failed", reason: "insert_error" });
    }
  }
  return counts;
}
