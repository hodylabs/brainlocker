import { D1_MAX_BOUND_PARAMS } from "../constants";
import type { Env } from "../env";
import type { Identity } from "./identity";
import { listRoster } from "./team-admin";

const SYSTEM_SOURCES = new Set(["system"]);

/**
 * What the product calls itself when it is the author.
 *
 * "System" named a category; this names the writer. A member reading
 * "Shared · System" on a company-layer insight has been told which
 * subsystem wrote it, which is not a fact they can use — spec 4.5 asks for
 * the attribution a reader can, and it is the product's name.
 *
 * One constant in one function, so the memories card, the detail sheet,
 * recall results and the graph cannot disagree about it. It is a name, so it is
 * the same in every language; "Owner" and "Former member" are not (actorFields).
 *
 * NOT INSIGHT-SPECIFIC, deliberately. This branch labels digests and
 * rolled-up entries too, and a source-specific special case would leave a
 * digest reading "System" and an insight reading "Brain Locker" on the same
 * list — two names for one author.
 */
export const SYSTEM_ACTOR_LABEL = "Brain Locker";

/** The one refusal an actor filter can give, so both surfaces say it identically. */
const NOT_A_TEAM_MEMBER = "actor must be a member of your team";

/**
 * Batch-resolve user ids to display names. Soft-deleted members (removed_at set)
 * are omitted so callers fall through to "Former member" in resolveActorLabel.
 */
export async function lookupActorLabels(env: Env, actorIds: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(actorIds.filter(Boolean))];
  if (!unique.length) return new Map();
  const names = new Map<string, string>();
  for (let i = 0; i < unique.length; i += D1_MAX_BOUND_PARAMS) {
    const chunk = unique.slice(i, i + D1_MAX_BOUND_PARAMS);
    const { results } = await env.DB.prepare(
      `SELECT id, name FROM users WHERE id IN (${chunk.map(() => "?").join(", ")}) AND (removed_at IS NULL OR removed_at = 0)`,
    ).bind(...chunk).all<{ id: string; name: string }>();
    for (const r of results ?? []) names.set(r.id, r.name);
  }
  return names;
}

/**
 * Turn an actor_id (+ optional source) into a human label for recall, lists, and
 * entry detail. Empty actor_id is the legacy single-owner brain — "Owner".
 */
export function resolveActorLabel(
  actorId: string,
  labelMap: Map<string, string>,
  opts?: { viewerId?: string; source?: string },
): string {
  if (opts?.source && SYSTEM_SOURCES.has(opts.source.toLowerCase())) return SYSTEM_ACTOR_LABEL;
  if (opts?.viewerId && actorId === opts.viewerId) return "You";
  if (!actorId) return "Owner";
  return labelMap.get(actorId) ?? "Former member";
}

export interface ActorFields { actor_name: string; actor_is_you?: true; actor_kind?: "owner" | "former" }

/**
 * The author as the dashboard's rows carry it. `actor_is_you` is there only on the viewer's own, so a page can say
 * "you" in its own language without trusting the name: a colleague may be called "You". `actor_kind` does the same for
 * "Owner" and "Former member".
 */
export function actorFields(...args: Parameters<typeof resolveActorLabel>): ActorFields {
  const [actorId, labelMap, opts] = args;
  // With no names to look up, only the viewer's own id still answers "You".
  const isYou = resolveActorLabel(actorId, new Map(), opts) === "You";
  const isSystem = !!opts?.source && SYSTEM_SOURCES.has(opts.source.toLowerCase());
  const kind = isYou || isSystem ? undefined : !actorId ? "owner" : labelMap.has(actorId) ? undefined : "former";
  return { actor_name: resolveActorLabel(...args), ...(isYou && { actor_is_you: true as const }), ...(kind && { actor_kind: kind }) };
}

/**
 * What a version or event's own `channel` is called when there is no client name to show instead
 * (BE-8/BE-11, T-0101.1.1/T-0101.3.1/T-0101.3.2) — "via {client}" when one is recorded, else
 * "via {channelNoun(channel)}". Not a full sentence: callers decide their own "via"/"in" wording.
 */
export function channelNoun(channel: string): string {
  if (channel === "mcp") return "an AI tool";
  if (channel === "rest") return "the dashboard";
  if (channel === "system:digest") return "the nightly digest";
  if (channel === "system:insight") return "an automatic insight";
  if (channel === "system:mirror") return "sync";
  return channel;
}

/**
 * The resolved form of an `actor` filter: either one user id to bind, or the
 * message the surface should show. Never a list and never a set of ids, because
 * what reaches SQL has to stay ONE predicate with ONE binding — see below.
 */
export type ActorFilter = { ok: true; actorId: string } | { ok: false; error: string };

/**
 * Turn what a caller typed — a user id, a display name as printed in the
 * header, or `me` — into the single `actor_id` a listing may filter on.
 *
 * One vocabulary with three spellings, resolved in one place: the dashboard
 * holds ids, MCP holds the names it prints, a person holds "me", and the SQL
 * only ever sees an id. Both read surfaces (`GET /list`, the `list_recent`
 * tool) call this, so a name means the same thing in each.
 *
 * `me` costs nothing: the answer is already on the resolved identity, so the
 * common case issues no statement at all.
 *
 * Everything else resolves through `listRoster` rather than a `SELECT … FROM
 * users`, and that choice is the security property. The roster is scoped
 * through `memberships` to the caller's OWN company workspaces, so a name or an
 * id belonging to a team the caller is not in cannot resolve here — the answer
 * is the same "not a member" a typo gets, which is why the failure is a refusal
 * rather than an empty list: an empty list would confirm that person exists.
 * It also adds no SQL statement of its own, and it inherits the roster's
 * three-column allowlist for free.
 *
 * A duplicate display name resolves to the first in the roster's own
 * `ORDER BY u.name COLLATE NOCASE, u.id` order — deterministic, and the same
 * row the roster screen lists first.
 */
export async function resolveActorFilter(
  env: Env,
  identity: Identity,
  raw: string,
): Promise<ActorFilter> {
  const value = raw.trim();
  // A blank value is not a person, and it must not fall through to the name
  // comparison below: `"" === ""` would match any roster member carrying an
  // empty name, so a blank filter would silently resolve to an arbitrary
  // colleague. Both name-write paths coerce "" to "Member" today; this does not
  // rely on that. Deciding that a blank filter means NO filter is the calling
  // surface's job, and both surfaces make that decision before calling here.
  if (!value) return { ok: false, error: NOT_A_TEAM_MEMBER };
  if (value.toLowerCase() === "me") return { ok: true, actorId: identity.userId };

  const roster = await listRoster(env, identity.companyWorkspaceIds);
  const byId = roster.find((r) => r.userId === value);
  if (byId) return { ok: true, actorId: byId.userId };
  const lower = value.toLowerCase();
  const byName = roster.find((r) => r.name.toLowerCase() === lower);
  if (byName) return { ok: true, actorId: byName.userId };

  return { ok: false, error: NOT_A_TEAM_MEMBER };
}
