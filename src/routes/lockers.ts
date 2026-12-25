import type { Env } from "../env";
import { resolveConfig } from "../config";
import { INTEGRATION_PROVIDERS, loadIntegration } from "../integrations";
import { narrowMirrorLayer, narrowMirrorTeam } from "../integrations/framework";
import { adminAuditEvent } from "../lib/admin-audit";
import { json } from "../lib/http";
import { requireAdmin, requireIdentity, resolveIdentityByUserId, type Identity } from "../lib/identity";
import { can } from "../lib/permissions";
import type { LockerSwitch } from "../lib/lockers";
import {
  assertLockerOpen, effectiveWriteTarget, fellBackFrom, FOREIGN_TEAM_MESSAGE, primaryCompanyWorkspaceId, scopeWrite, ScopeWriteError,
} from "../lib/scope";
import { changedRows, listTeamWorkspaces } from "../lib/team-admin";
import { needsApproval, teamRefusal, teamStillLive, teamUnavailable } from "../lib/team-policy";
import { ensureTenantBootstrap } from "../lib/tenancy";
import { ACCRUAL_CURSOR_KEY, keepAccrualForClosed } from "../insight/candidates";
import { closingSummary, readSwitches, setSwitch } from "../lockers/switches";
import { isPerson } from "./script-keys";

/** What the dashboard needs to show a person's lockers: the ones they are on, open or closed, and where a new memory goes. */
async function lockersOf(request: Request, env: Env, auth: Identity) {
  const [config, on, teams, roots] = await Promise.all([
    resolveConfig(env), readSwitches(env), listTeamWorkspaces(env, auth.companyWorkspaceIds), ensureTenantBootstrap(env),
  ]);
  const canChange = can(auth, "run") && isPerson(request, env, auth);
  // From the switches just read, not from the identity: this also answers the request that changed one.
  const isOpen = (id: string) => (id === roots.companyWorkspaceId ? on.company : on.teams);
  const now: Identity = {
    ...auth, closedLockers: teams.filter((t) => !isOpen(t.id)).map(({ id, name }) => ({ id, name })),
    teamsClosed: !on.teams && teams.some((t) => t.id !== roots.companyWorkspaceId),
  };
  return json({
    ok: true,
    words: on.words ?? config.LOCKER_WORDS,
    // Nobody chose: "work" is only the default then.
    ...(on.words === undefined && config.LOCKER_WORDS !== "family" && { unsaid: true }),
    switches: { teams: { on: on.teams, canChange }, company: { on: on.company, canChange } },
    lockers: [
      { id: "personal", kind: "personal", name: "", people: 1, open: true, canAdd: "yes", ...(on.leavers && { keptIfRemoved: true }) },
      ...teams.map((t) => ({
        id: t.id, kind: t.id === roots.companyWorkspaceId ? "company" : "team", name: t.name, people: t.memberCount, open: isOpen(t.id),
        canAdd: needsApproval(auth, t.id, "create") ? "approval" : teamRefusal(auth, t.id, "create") === null ? "yes" : "no",
      })),
    ],
    newGoesTo: newGoesTo(now, config.TEAM_DEFAULT_WORKSPACE),
  });
}

/** `id` is empty when the default is a shared locker, they have several and chose none: such a save is refused until they do. */
function newGoesTo(identity: Identity, orgDefault: string) {
  const setBy = identity.defaultShare ? "you" : orgDefault === "company" ? "admin" : "none";
  const fellBack = fellBackFrom(identity, undefined, orgDefault);
  let id = "personal";
  if (effectiveWriteTarget(identity, undefined, orgDefault) === "company") {
    try {
      const to = scopeWrite(identity, "company");
      if (to !== identity.personalWorkspaceId) id = to;
    } catch (e) {
      if (!(e instanceof ScopeWriteError)) throw e;
      id = "";
    }
  }
  return { id, setBy, ...(fellBack && { fellBackFrom: fellBack }) };
}

/** Connected apps that save into a locker of this kind, by name. */
async function savingInto(env: Env, which: LockerSwitch): Promise<string[]> {
  const roots = await ensureTenantBootstrap(env);
  const providers = Object.values(INTEGRATION_PROVIDERS);
  const records = await Promise.all(providers.map((p) => loadIntegration(env, p.id)));
  const shared = records.map((r) => narrowMirrorLayer(r?.config?.mirrorWorkspace) === "company");
  if (!shared.some(Boolean)) return [];
  const owner = await resolveIdentityByUserId(env, roots.ownerUserId);
  return providers.filter((_, i) => {
    const to = narrowMirrorTeam(records[i]?.config) ?? (owner && primaryCompanyWorkspaceId(owner));
    return shared[i] && !!to && (to === roots.companyWorkspaceId) === (which === "company");
  }).map((p) => p.name);
}

const isSwitch = (value: unknown): value is LockerSwitch => value === "teams" || value === "company";
const WHICH = { ok: false, error: 'which must be "teams" or "company"' };

export async function handleLockersRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/lockers" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    return auth instanceof Response ? auth : lockersOf(request, env, auth);
  }

  // GET /lockers/closing?which=, what the question before closing says. The numbers are for all lockers of the kind, because
  // all of them close; a team this admin is not on is counted and not named, unless they are the deployment's owner.
  if (url.pathname === "/lockers/closing" && request.method === "GET") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    const which = url.searchParams.get("which");
    if (!isSwitch(which)) return json(WHICH, 400);
    const owner = auth.userId === (await ensureTenantBootstrap(env)).ownerUserId;
    const [summary, integrations] = await Promise.all([
      closingSummary(env, which, owner ? "all" : auth.companyWorkspaceIds, (await resolveConfig(env)).TEAM_DEFAULT_WORKSPACE),
      savingInto(env, which),
    ]);
    return json({ ok: true, ...summary, integrations });
  }

  if (url.pathname === "/lockers/switch" && request.method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    if (!isPerson(request, env, auth)) return json({ ok: false, error: "Sign in to the dashboard to open or close lockers.", code: "sign_in_first" }, 403);
    let body: { which?: unknown; on?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const which = body?.which;
    if (!isSwitch(which)) return json(WHICH, 400);
    if (typeof body?.on !== "boolean") return json({ ok: false, error: "on must be true or false" }, 400);
    const accrual = await env.OAUTH_KV.get(ACCRUAL_CURSOR_KEY).catch(() => null);
    const changed = await setSwitch(env, auth.userId, which, body.on);
    if (changed === null) return json({ ok: false, error: "Forbidden" }, 403);
    // Opening what is open already tries again what failed the last time.
    if (changed || body.on) await keepAccrualForClosed(env, which, body.on, accrual);
    return lockersOf(request, env, auth);
  }

  // POST /lockers/default { id }, where the caller's own new memories go: both choices of /team/me/default-share and default-team at once.
  if (url.pathname === "/lockers/default" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    let body: { id?: unknown } | null;
    try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
    const id = body?.id;
    if (typeof id !== "string" || !id) return json({ ok: false, error: 'id must be "personal" or a locker\'s ID' }, 400);
    const team = id === "personal" ? "" : id;
    if (team) {
      if (!auth.companyWorkspaceIds.includes(team)) return json({ ok: false, error: FOREIGN_TEAM_MESSAGE }, 400);
      assertLockerOpen(auth, team);
      const live = teamStillLive(team);
      const saved = await env.DB.prepare(
        `UPDATE users SET default_share = 'company', default_team = ? WHERE id = ? AND (removed_at IS NULL OR removed_at = 0)
            AND EXISTS (SELECT 1 FROM memberships WHERE user_id = users.id AND workspace_id = ?) AND ${live.sql}`,
      ).bind(team, auth.userId, team, ...live.bindings).run();
      // They left the team, or it closed, after the identity was read.
      if (!changedRows(saved)) throw (await teamUnavailable(env.DB, team)) ?? new ScopeWriteError(400, FOREIGN_TEAM_MESSAGE);
    } else {
      await env.DB.prepare(`UPDATE users SET default_share = 'personal' WHERE id = ?`).bind(auth.userId).run();
    }
    adminAuditEvent(env, ctx, {
      actorId: auth.userId, targetUserId: auth.userId, event: "member_default_share_set", payload: { default: team ? "company" : "personal", self: true },
    });
    if (team && team !== auth.defaultTeamId) {
      adminAuditEvent(env, ctx, {
        actorId: auth.userId, targetUserId: auth.userId, workspaceId: team, event: "member_default_team_set", payload: { teamId: team, cleared: false, self: true },
      });
    }
    return lockersOf(request, env, { ...auth, defaultShare: team ? "company" : "personal", ...(team && { defaultTeamId: team }) });
  }

  return null;
}
