import {
  INTEGRATION_PROVIDERS,
  getProvider,
  loadIntegration,
  saveIntegration,
  updateIntegration,
  deleteIntegration,
  integrationStatus,
  narrowMirrorLayer,
} from "../integrations";
import type { IntegrationRecord } from "../integrations";
import { dropAppSecret, isMovedSecret, readAppSecrets, retireAppSecrets, saveAppSecret, type AppSecretRef } from "../settings/secrets";
import { isCurrent, JUST_CHANGED, secretRef, SIGN_IN_ENDED } from "../integrations/app-secret";
import { classifyD1DailyLimitError } from "../lib/daily-limit";
import type { Env } from "../env";
import { json } from "../lib/http";
import { logFirst, notLogged, writeAdminEvent, type AdminEvent } from "../lib/admin-audit";
import { requireAdmin, requireIdentity, resolveIdentityByUserId, type Identity } from "../lib/identity";
import { can } from "../lib/permissions";
import { listRoster, listTeamWorkspaces, TeamAdminError } from "../lib/team-admin";
import {
  dropProgress,
  makeMirrorStore,
  settleProgress,
  syncOnce,
  writeContextOrRefusal,
  MIRROR_OWNER_LEFT_MESSAGE,
  MIRROR_STORED_TEAM_MESSAGE,
  MIRROR_UNNAMED_TEAM_MESSAGE,
  liveEntries,
} from "../integrations/mirror";
import { moveEntry, restampVectorWorkspace } from "../capture/share";
import { SecretRefusedError } from "../secrets/detect";
import { ensureTenantBootstrap } from "../lib/tenancy";
import { DISCONNECT_PURGE_PAGE, VECTORIZE_GET_BY_IDS_BATCH } from "../constants";
import { trashMirroredEntries } from "../memory/trash";
import { assertLockerOpen, FOREIGN_TEAM_MESSAGE, openTeams, primaryCompanyWorkspaceId, readTeamParam, scopeWhere } from "../lib/scope";
import { countMirrored, mirrorTargetKey, narrowMirrorTeam } from "../integrations/framework";

// Batch size for POST /integrations/:provider/move. No external fetch on this
// path (unlike a sync batch), so the item-count ceiling is sized for D1 cost
// (2 executions per moved entry) — but per-entry Vectorize cost varies with
// how many chunks an entry has, so the item count alone cannot bound the
// call's total subrequests (see move-subrequest-budget.test.ts, which proved
// a batch of 10 long multi-chunk entries can blow past the free plan's
// ceiling on Vectorize alone). The re-stamp step below additionally bounds
// itself by projected cost, so D1 moves for the whole item-count batch always
// commit, but a re-stamp is only attempted while it still fits the budget —
// skipped entries count toward vectorFailures and repair themselves on a
// later call via moveEntry's no_change branch.
const MOVE_BATCH_SIZE = 10;
// Same ceiling move-subrequest-budget.test.ts and cron-subrequest-budget.test.ts
// both size against — the Workers free plan's per-invocation subrequest limit.
const FREE_PLAN_SUBREQUESTS = 50;

type MirrorTarget = { layer: "company" | "personal"; team: string | null };

const refuse = (error: string) => json({ ok: false, error }, 400);

/**
 * Where a connect or layer request will save, or the 400 to send back.
 *
 * Everything synced belongs to the deployment owner, so a named team must be one the owner is on, and the
 * admin changing it must be on it too (an admin off the team is told what they would be told for a team
 * that does not exist). With no team named, a stored one is kept; with none stored the target is the
 * owner's oldest team, and the admin must be on that.
 */
async function resolveTarget(
  env: Env,
  admin: Identity,
  layer: "company" | "personal",
  named: unknown,
  current: MirrorTarget | null,
): Promise<MirrorTarget | Response> {
  const isNamed = named !== undefined && named !== null;
  const stored = current?.team ?? null;
  if (layer === "personal" && !stored && current?.layer !== "company") {
    return isNamed ? refuse('team is only valid when workspace is "company"') : { layer, team: null };
  }
  const roots = await ensureTenantBootstrap(env);
  const owner = await resolveIdentityByUserId(env, roots.ownerUserId);
  // The team the connection saves to now is the stored one, or for a company connection with none the owner's
  // oldest. An admin outside it may not clear or replace it while the owner is in it, closed or not: they can
  // close it themselves. They may disconnect. Once the
  // owner has left it the connection is stuck, so any admin may retarget it under the checks below.
  const saving = stored ?? (current?.layer === "company" && owner ? primaryCompanyWorkspaceId(owner) : "");
  if (saving && owner?.companyWorkspaceIds.includes(saving) && !admin.companyWorkspaceIds.includes(saving)) {
    return refuse(MIRROR_STORED_TEAM_MESSAGE);
  }
  if (layer === "personal") {
    return isNamed ? refuse('team is only valid when workspace is "company"') : { layer, team: null };
  }
  if (!owner) return refuse("The connection's owner could not be found, so no team can be chosen");
  if (isNamed) {
    const parsed = readTeamParam(named, admin, "company");
    if (parsed.error) return refuse(parsed.error);
    if (!owner.companyWorkspaceIds.includes(parsed.teamId!)) return refuse("The connection's owner is not in this locker");
    return { layer, team: parsed.teamId! };
  }
  const writesTo = stored ?? primaryCompanyWorkspaceId(owner);
  if (writesTo && !admin.companyWorkspaceIds.includes(writesTo)) return refuse(MIRROR_UNNAMED_TEAM_MESSAGE);
  assertLockerOpen(admin, writesTo);
  return { layer, team: stored };
}

/**
 * Audit rows for a change of target. admin_events shows a row only to admins on the team in its
 * workspace_id, so each team gets its own row naming only itself: an admin must not learn of a team
 * they are not on from the other side of the change. No named team on either side is one row for all admins.
 */
function targetChangeEvents(actorId: string, provider: string, from: MirrorTarget, to: MirrorTarget) {
  const base = { provider, from: from.layer, to: to.layer };
  const teams = [...new Set([from.team, to.team].filter((t): t is string => !!t))];
  if (!teams.length) return [{ actorId, event: "integration_layer_changed" as const, payload: base }];
  return teams.map((team) => ({
    actorId,
    workspaceId: team,
    event: "integration_layer_changed" as const,
    payload: { ...base, ...(from.team === team ? { fromTeam: team } : {}), ...(to.team === team ? { toTeam: team } : {}) },
  }));
}

const targetOf = (config: Record<string, unknown> | undefined): MirrorTarget =>
  ({ layer: narrowMirrorLayer(config?.mirrorWorkspace), team: narrowMirrorTeam(config) });

/** Same keys back in the record; a team is only stored while one is named. */
function withTeam(config: Record<string, unknown>, team: string | null): Record<string, unknown> {
  const { mirrorTeamId: _old, ...rest } = config;
  return team ? { ...rest, mirrorTeamId: team } : rest;
}

const changedMeanwhile = (more: { logged?: false } = {}) =>
  json({ ok: false, error: "This connection was changed while you were saving. Reload and try again.", code: "changed", ...more }, 409);

/** Whether `live` is another connection than `mine`: each connect has a secret of its own, and another account a new `createdAt` too. Only moving the old plain secret makes no new one. */
const isAnother = (live: IntegrationRecord, mine: IntegrationRecord) => {
  const [now, before] = [live.credentials?.secretId, mine.credentials?.secretId];
  return live.createdAt !== mine.createdAt || (now !== before && !(isMovedSecret(now) && (!before || isMovedSecret(before))));
};

export async function handleIntegrationsRoutes(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  // GET /integrations — provider list + connection status (never the token)
  if (url.pathname === "/integrations" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const integrations = [];
    const ended = new Set<string>();
    const sealed: AppSecretRef[] = [];
    for (const provider of Object.values(INTEGRATION_PROVIDERS)) {
      const record = await loadIntegration(env, provider.id);
      if (record && !record.credentials?.token) sealed.push(secretRef(provider.id, record));
      if (record?.lastSyncError === SIGN_IN_ENDED) ended.add(provider.id);
      // The route swaps the id for `mirrorTeam` below; integrationStatus itself never carries a team.
      integrations.push({ ...integrationStatus(provider, record), mirrorTeamId: narrowMirrorTeam(record?.config) });
    }
    // Only whether it can be read, never the secret. Asked now, so a reset of the saved keys shows before the next sync.
    const secrets = sealed.length ? await readAppSecrets(env, sealed).catch(() => []) : [];
    const lost = new Set(sealed.filter((_, i) => { const s = secrets[i]; return typeof s === "object" && "stale" in s; }).map((ref) => ref.provider));
    // Who connected it, as a NAME. Resolved through listRoster, not
    // lookupActorLabels: the id comes out of a KV blob rather than from an
    // already-scoped read, and the roster is the only people-list in this
    // codebase that is scoped to the caller's own teams. A connector who is not
    // the caller's teammate resolves to null and the client omits the line,
    // which is also what a solo brain gets, and what a brain whose connecting
    // admin has since been removed gets.
    //
    // Resolved at read time rather than snapshotted at connect time so a rename
    // propagates and a departure degrades to null instead of to a stale name —
    // the same rule lookupActorLabels's soft-delete filter enforces elsewhere.
    const ids = integrations.map((i) => i.connectedByUserId).filter(Boolean) as string[];
    const roster = ids.length ? await listRoster(env, auth.companyWorkspaceIds) : [];
    const nameOf = new Map(roster.map((r) => [r.userId, r.name]));
    // Whether this caller is the tenant owner — the only identity #347's move
    // route will run for, since mirrored memories live in the owner's
    // workspace. Cheap: ensureTenantBootstrap memoises per DB binding.
    const roots = await ensureTenantBootstrap(env);
    // A team's id and name go only to someone on it: everyone else learns that a team is set and nothing more.
    const teamNames = integrations.some((i) => i.mirrorTeamId)
      ? new Map((await listTeamWorkspaces(env, auth.companyWorkspaceIds)).map((t) => [t.id, t.name]))
      : new Map<string, string>();
    // What an admin may point a connection at: synced memories belong to the owner, so a team both are on.
    // `unnamedTeam` is where one that names no team saves. Never a team the caller is not on.
    let choices: { ownerTeams: string[]; unnamedTeam: string | null } | undefined;
    if (can(auth, "run")) {
      const owner = auth.userId === roots.ownerUserId ? auth : await resolveIdentityByUserId(env, roots.ownerUserId);
      const ownerTeams = (owner?.companyWorkspaceIds ?? []).filter((id) => openTeams(auth).includes(id));
      const unnamed = owner ? primaryCompanyWorkspaceId(owner) : "";
      choices = { ownerTeams, unnamedTeam: ownerTeams.includes(unnamed) ? unnamed : null };
    }
    // Read is open to every member; the write actions below are not. The flag
    // lets the dashboard render a member the connection state without also
    // rendering Connect and Disconnect buttons that can only answer 403.
    return json({
      ok: true,
      // connectedByUserId is destructured OUT: the response carries a name or
      // null and never an id, because a member has no use for a colleague's
      // user id and the roster's allowlist argument applies to every
      // people-shaped field this codebase publishes.
      integrations: integrations.map(({ connectedByUserId, mirrorTeamId, ...rest }) => ({
        ...rest,
        ...((lost.has(rest.provider) || ended.has(rest.provider)) && { connectAgain: true }),
        mirrorTeam: !mirrorTeamId
          ? null
          : auth.companyWorkspaceIds.includes(mirrorTeamId)
            ? { id: mirrorTeamId, name: teamNames.get(mirrorTeamId) ?? "", onTeam: true }
            : { onTeam: false },
        connectedBy: connectedByUserId ? nameOf.get(connectedByUserId) ?? null : null,
      })),
      admin: auth.role === "admin",
      owner: auth.userId === roots.ownerUserId,
      ...choices,
    });
  }

  // POST /integrations/:provider/(connect|sync|disconnect)
  //
  // Admin-only, because an integration is one connection for the whole
  // deployment: `integrations:<provider>` is a single KV blob, so "connect" is
  // not a member adding their own Notion but a member REPLACING the org's, token
  // and all, with nothing in the response to either party saying so. Disconnect
  // removed it for everyone. Read stays open below — a member can see what is
  // connected and when it last synced, just not change it.
  //
  // If per-member connections land later, this gate is what comes off, together
  // with the storage key. test/integration/integrations-tenancy.test.ts pins the
  // current contract either way.
  const integrationRoute = url.pathname.match(/^\/integrations\/([a-z0-9-]+)\/(start|connect|sync|disconnect|layer|move)$/);
  if (integrationRoute && request.method === "POST") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;
    const provider = getProvider(integrationRoute[1]);
    if (!provider) return json({ ok: false, error: `Unknown integration: ${integrationRoute[1]}` }, 404);
    const action = integrationRoute[2];

    // start: where the browser goes to sign in. It comes back to the dashboard, which then calls connect.
    if (action === "start") {
      if (!provider.signIn) return json({ ok: false, error: `${provider.name} has no sign-in` }, 400);
      try {
        const { address } = await request.json<{ address?: unknown }>().catch(() => ({ address: undefined }));
        // Connecting again without naming an address is at the same place.
        const site = address ?? (await loadIntegration(env, provider.id))?.config?.site;
        return json({ ok: true, ...(await provider.signIn.start(url.origin, site)) });
      } catch (e) {
        return json({ ok: false, error: e instanceof Error ? e.message : String(e), code: "connect_failed" }, 502);
      }
    }

    // connect — validate the pasted token against the provider's API
    // (server-side; the browser can't for CORS reasons) and store it only if
    // it works.
    if (action === "connect") {
      let body: { token?: string; workspace?: string; team?: unknown };
      try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
      let token = body.token?.trim();
      if (!token) return json({ ok: false, error: "token is required" }, 400);
      // A reconnect that names no workspace keeps the stored layer (and so its team); one that names a
      // workspace takes it, and keeps the team only for "company".
      const layerFor = (rec: IntegrationRecord | null) =>
        body.workspace === undefined && rec ? narrowMirrorLayer(rec.config?.mirrorWorkspace) : narrowMirrorLayer(body.workspace);

      // An early read, for a fast refusal before the provider is asked anything.
      const early = await loadIntegration(env, provider.id);
      const refused = await resolveTarget(env, auth, layerFor(early), body.team, early ? targetOf(early.config) : null);
      if (refused instanceof Response) return refused;

      let workspaceName: string;
      /** Ends, at the app, an access nobody will use: the new one of a connect that is refused, or the one it replaced. */
      const end = (secret: unknown) => { if (provider.signIn && typeof secret === "string") ctx.waitUntil(provider.signIn.end(secret)); };
      let issued: string | undefined;
      try {
        if (provider.signIn) token = issued = await provider.signIn.finish(token, url.origin);
        workspaceName = await provider.validateToken(token);
      } catch (e) {
        end(issued);
        return json({ ok: false, error: e instanceof Error ? e.message : String(e), code: "connect_failed" }, 400);
      }

      // The provider call is outside our control and takes time: the layer, the team or the item map may have
      // changed meanwhile, so everything saved below comes from a fresh read and the target is resolved again.
      // Preserve the item map across reconnects so already-mirrored items update in place instead of duplicating.
      const orEnd = (e: unknown): never => { end(issued); throw e; };
      const existing = await loadIntegration(env, provider.id).catch(orEnd);
      if (existing?.disconnecting) {
        end(issued);
        return json({ ok: false, error: `${provider.name} is being disconnected`, code: "disconnecting" }, 409);
      }
      // A token for another account would make every synced item look deleted at the source, and the next sync would
      // trash them all. A calendar's name is its own title or host and changes with the same account, so those are not compared.
      const otherAccount = provider.category !== "calendar" && !!existing?.workspaceName && existing.workspaceName !== workspaceName;
      if (otherAccount && Object.keys(existing!.itemMap).length > 0) {
        end(issued);
        // Both names come from outside, so they are capped; the dashboard prints the message as text.
        const cap = (s: string) => (s.length > 60 ? `${s.slice(0, 60)}...` : s);
        return json({
          ok: false,
          error: `This is a different account (${cap(workspaceName)}, was ${cap(existing!.workspaceName!)}). Disconnect first, then connect it. Memories already synced are kept.`,
          code: "different_account",
        }, 409);
      }
      const mirrorWorkspace = layerFor(existing);
      const target = await resolveTarget(env, auth, mirrorWorkspace, body.team, existing ? targetOf(existing.config) : null).catch(orEnd);
      if (target instanceof Response) { end(issued); return target; }
      const replaced = provider.signIn && existing ? (await readAppSecrets(env, [secretRef(provider.id, existing)]).catch(() => []))[0] : undefined;

      // The trail, not the blob. `connectedByUserId` below answers "who
      // connected the thing that is connected NOW" and is overwritten by the
      // next reconnect; it cannot answer "who connected it in March and who
      // disconnected it in April". `mirrorWorkspace` is in the payload because
      // where a connector's content lands is the visibility decision the
      // connect makes. The token is not, and nothing that is or contains a
      // credential ever will be: the rule member_token_rotated set.
      const events: AdminEvent[] = [{
        actorId: auth.userId,
        event: "integration_connected",
        // A named team rides on the row's own team column, so only admins on it see the id.
        ...(target.team ? { workspaceId: target.team } : {}),
        // provider.id, not `provider`: the local is the registry OBJECT here,
        // and JSON.stringify of it would put the provider's display name and
        // category in the trail instead of the id an auditor filters on.
        payload: { provider: provider.id, mirrorWorkspace, ...(target.team ? { mirrorTeam: target.team } : {}) },
      }];
      // A reconnect that points at a different team leaves a change row for the old one too.
      if (existing && narrowMirrorTeam(existing.config) !== target.team) events.push(...targetChangeEvents(auth.userId, provider.id, targetOf(existing.config), target));

      // Refused with its own reason when it cannot be encrypted now, and then nothing changes. The lines go with it: the record
      // that makes it count is in KV, right after, so a line can stand for a connect that failed there and never the other way.
      let secretId: string;
      try {
        secretId = await saveAppSecret(env, provider.id, token, auth.userId, events);
      } catch (e) {
        end(issued);
        if (e instanceof TeamAdminError || classifyD1DailyLimitError(e)) throw e;
        return notLogged(e);
      }

      const now = Date.now();
      const record: IntegrationRecord = {
        provider: provider.id,
        authKind: "token",
        credentials: { token: "", secretId },
        // connectedByUserId is written on EVERY connect, reconnects included:
        // the person who last handed the deployment a token is the person to
        // ask about it, so it names the current connector rather than the
        // original one. It lives in `config` beside mirrorWorkspace — the
        // documented escape hatch, carried across reconnects by the spread, and
        // one place to look for connection policy.
        config: withTeam({ ...(existing?.config ?? {}), mirrorWorkspace, connectedByUserId: auth.userId, site: provider.signIn?.siteOf?.(token) }, target.team),
        status: "connected",
        workspaceName,
        lastSyncedAt: existing?.lastSyncedAt ?? null,
        lastSyncError: null,
        itemMap: existing?.itemMap ?? {},
        createdAt: otherAccount ? now : existing?.createdAt ?? now,
        updatedAt: now,
      };
      // This one write is the switch: until then the old record goes with its own secret.
      try {
        await saveIntegration(env, record);
      } catch (e) {
        end(issued);
        await dropAppSecret(env, provider.id, secretId).catch((err) => console.error(`An unused secret of ${provider.id} was not removed:`, err));
        throw e;
      }
      // A disconnect that began in between emptied it: that one wins, and no record stays without its secret.
      const [own] = await readAppSecrets(env, [secretRef(provider.id, record)]).catch(() => []);
      if (typeof own === "object" && "replaced" in own) {
        const live = await loadIntegration(env, provider.id);
        if (live?.credentials.secretId === record.credentials.secretId) await deleteIntegration(env, provider.id);
        end(issued);
        return changedMeanwhile();
      }
      await retireAppSecrets(env, provider.id, { old: existing?.credentials?.secretId, keep: record.credentials.secretId })
        .catch((e) => console.error(`Old secrets of ${provider.id} were not removed:`, e));
      end(replaced);
      return json({ ok: true, provider: provider.id, workspaceName, mirrorWorkspace, ...(target.team ? { mirrorTeam: target.team } : {}) });
    }

    // sync — one bounded batch; callers loop while `remaining` > 0 (same
    // pattern as POST /vectorize-pending).
    if (action === "sync") {
      const record = await loadIntegration(env, provider.id);
      if (!record) {
        return json({ ok: false, error: `${provider.name} is not connected`, code: "not_connected" }, 404);
      }
      if (record.disconnecting) {
        return json({ ok: false, error: `${provider.name} is being disconnected`, code: "disconnecting" }, 409);
      }
      // The same context the nightly cron uses. Built from the caller before,
      // which meant one connection mirrored into different workspaces depending
      // on who pressed "Sync now" — so a page synced by hand and the same page
      // synced overnight landed in two different people's private space.
      const target = await writeContextOrRefusal(env, provider.id, record);
      if (!("ctx" in target)) return json({ ok: false, error: target.error, code: target.code }, target.status);
      const result = await syncOnce(env, provider, makeMirrorStore(env, target.ctx, undefined, provider.id, record));
      return json(result, result.ok ? 200 : 502);
    }

    // layer — move where FUTURE syncs land, without touching the token or
    // anything already mirrored (moving those is #347). No token needed, so
    // this is the route that replaces the disconnect+reconnect dance.
    if (action === "layer") {
      // Body first, THEN the record, so the read below is only ever a moment
      // old. That read decides `changed`; the write itself is a mutator on a
      // freshly read record (updateIntegration), so a sync's itemMap or
      // email's checkpoint/ingestedIds landing in between is never written
      // back over (#348). The 404 below doesn't depend on the body, so
      // parsing it first costs nothing.
      let body: { workspace?: string; team?: unknown };
      try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
      const record = await loadIntegration(env, provider.id);
      if (!record) {
        return json({ ok: false, error: `${provider.name} is not connected`, code: "not_connected" }, 404);
      }
      // Same narrowing on the way in as connect uses, and the same narrowing
      // applied to the STORED value before comparing — a malformed config
      // blob must not look like a change (or a non-change) that it isn't.
      const next = narrowMirrorLayer(body.workspace);
      const from = targetOf(record.config);
      // The layer control sends only the layer, so company with no team named keeps a stored team
      // instead of wiping it. Personal has no team, so moving to it clears one.
      const named = body.team !== undefined && body.team !== null;
      // No team id in either no-change answer: the caller may not be on the team that is stored. A team that
      // is named is checked first, even when it turns out to be the stored one.
      if (next === from.layer && !named) return json({ ok: true, provider: provider.id, mirrorWorkspace: from.layer, changed: false });
      const to = await resolveTarget(env, auth, next, body.team, from);
      if (to instanceof Response) return to;
      if (to.layer === from.layer && to.team === from.team) return json({ ok: true, provider: provider.id, mirrorWorkspace: from.layer, changed: false });
      // The change was authorized against the record read above. If the target moved since, or it is another connection now, leave
      // it alone. Asked before the line is written, and again in the write.
      const fresh = await loadIntegration(env, provider.id);
      // Gone: nothing is written, because a connection that came back before the write would change without a line.
      if (!fresh) return json({ ok: false, error: `${provider.name} is not connected`, code: "not_connected" }, 404);
      if (isAnother(fresh, record) || mirrorTargetKey(fresh.config) !== mirrorTargetKey(record.config) || !(await isCurrent(env, provider.id, fresh))) return changedMeanwhile();
      // Own event name, not integration_connected with a boolean: the
      // member_suspended/member_unsuspended precedent (see disconnect below).
      const unlogged = await logFirst(env, targetChangeEvents(auth.userId, provider.id, from, to));
      if (unlogged) return unlogged;
      let raced = false;
      // KV has no compare-and-set: a connect that lands between this last look and the save right after it is still overwritten.
      const saved = await updateIntegration(env, provider.id, (r) => {
        if (isAnother(r, fresh) || mirrorTargetKey(r.config) !== mirrorTargetKey(record.config)) { raced = true; return; }
        r.config = withTeam({ ...r.config, mirrorWorkspace: to.layer }, to.team);
        r.updatedAt = Date.now();
      });
      if (!saved && !(await loadIntegration(env, provider.id))) return json({ ok: false, error: `${provider.name} is not connected`, code: "not_connected" }, 404);
      if (!saved || raced) return changedMeanwhile();
      return json({ ok: true, provider: provider.id, mirrorWorkspace: to.layer, changed: true, ...(to.team ? { mirrorTeam: to.team } : {}) });
    }

    // move — walk a connection's itemMap, moving already-mirrored memories
    // into the connection's CURRENT layer (never a request parameter — the
    // same narrowMirrorLayer read the layer route itself uses, so this can
    // never disagree with what a future sync will write).
    //
    // Owner only, no impersonation (#347 locked decision 1). Mirrored rows
    // live in the tenant owner's workspace, so moveEntry's own scoped SELECT —
    // run against a non-owner admin's identity — would silently match nothing
    // and report "moved 0" as if it had succeeded. Refusing here, before any
    // work, is what tells the caller the truth instead. This is why the
    // refusal response below carries none of the count fields: a completed
    // zero-item move and a refused attempt must not look alike.
    if (action === "move") {
      let body: { cursor?: string; expectedTarget?: string; expectedTeam?: string } = {};
      try { body = await request.json(); } catch { /* empty body — start from the beginning */ }

      const roots = await ensureTenantBootstrap(env);
      if (auth.userId !== roots.ownerUserId) {
        return json(
          { ok: false, error: "Only the owner of this Brain Locker can move memories this connection already synced: they are in the owner's My Locker." },
          403,
        );
      }

      const settled = !!body.cursor || await settleProgress(env, provider.id);
      const record = await loadIntegration(env, provider.id);
      if (!record) return json({ ok: false, error: `${provider.name} is not connected`, code: "not_connected" }, 404);
      // The map does not have everything yet, and what it lacks would stay behind.
      if (!settled) return json({ ok: false, error: JUST_CHANGED, code: "changed" }, 409);

      const { layer: target, team } = targetOf(record.config);

      // The client captures the layer it showed the user at confirmation time
      // and sends it on every page of the drain (#347 review item 5) — if it
      // disagrees with the connection's CURRENT layer, the layer changed
      // mid-drain and this page must not silently move into the new target.
      // Nothing moves for this page; the caller must re-confirm. The team is
      // part of the target: a client that names a layer must name the team too.
      // The owner already left the stored team: moveEntry would refuse each memory one by one. Said first,
      // so the real reason is not hidden behind a target-changed answer.
      if (team && !auth.companyWorkspaceIds.includes(team)) {
        return json({ ok: false, error: MIRROR_OWNER_LEFT_MESSAGE, code: "owner_left" }, 409);
      }
      // Said once for the whole move, not counted as an error for each memory.
      if (target === "company") assertLockerOpen(auth, team ?? primaryCompanyWorkspaceId(auth));
      const sent = body.expectedTarget !== undefined || body.expectedTeam !== undefined;
      if (sent && ((body.expectedTarget && body.expectedTarget !== target) || (body.expectedTeam ?? null) !== team)) {
        return json(
          { ok: false, error: "The locker changed since this move was confirmed. Reconfirm to continue.", code: "changed" },
          409,
        );
      }

      // Stateless cursor: no progress is ever written back to the integration
      // record (#348 is about that record's own writers; this feature adds no
      // new one). The cursor is resolved by POSITION in the itemMap's own
      // sorted keys, not Array.indexOf — a key deleted by a concurrent sync
      // must resume after where it WAS, not restart the whole drain at 0.
      const keys = Object.keys(record.itemMap).sort();
      let startIndex = 0;
      if (body.cursor) {
        const idx = keys.findIndex((k) => k > body.cursor!);
        startIndex = idx === -1 ? keys.length : idx;
      }
      const batchKeys = keys.slice(startIndex, startIndex + MOVE_BATCH_SIZE);

      // moveEntry (src/capture/share.ts) is reused as-is — no new SQL. It runs
      // with the CALLER's identity, which by this point is confirmed to be the
      // owner, so its scoped SELECT sees exactly the workspaces mirrored
      // memories actually live in.
      let moved = 0;
      let alreadyThere = 0;
      let missing = 0;
      let refused = 0;
      let kept = 0; // of the refused ones: under a legal hold
      let errored = 0;
      let savedSensitive = 0;
      // D1 executions already spent this call: the roots lookup above, plus
      // one per moveEntry SELECT and one more for each that actually wrote.
      let d1Spent = 1;
      const toRestamp: { vectorIds: string[]; workspaceId: string }[] = [];
      for (const key of batchKeys) {
        const mapped = record.itemMap[key];
        // An item whose text held a credential has no entry (SECRET_CHECK), so there is nothing to move.
        if (!mapped.entryId) continue;
        try {
          // The owner is a deployment admin, so a team's sharing mode never refuses this move.
          // The owner's oldest team, as a sync writes it, unless a team is named. With no team moveEntry leaves a memory
          // already in one of their teams where it is; with one it moves it there, even from another team.
          const result = await moveEntry(mapped.entryId, target, env, { ...auth, defaultTeamId: primaryCompanyWorkspaceId(auth) }, { actorId: auth.userId, channel: "rest", confirmSensitive: "background" }, team ?? undefined, ctx);
          d1Spent += 1;
          switch (result.status) {
            case "shared":
            case "unshared":
              moved++;
              d1Spent += 1;
              if ("savedSensitive" in result) savedSensitive++;
              toRestamp.push({ vectorIds: result.vectorIds, workspaceId: result.workspaceId });
              break;
            case "no_change":
              // Carries vectorIds/workspaceId too (share.ts) so a re-run over
              // an already-moved entry can still repair a stale Vectorize
              // stamp left by a previous failed/skipped re-stamp.
              // moveEntry can reach no_change straight off its read (cost 1,
              // already counted above) or after a missed batch whose liveness
              // re-read found the row already at the target (cost 3: read +
              // batch + re-read). The status alone doesn't say which; charge
              // the worst case so the vectorize loop below never overspends.
              alreadyThere++;
              d1Spent += 2;
              toRestamp.push({ vectorIds: result.vectorIds, workspaceId: result.workspaceId });
              break;
            case "not_found":
              // A stale itemMap pointer (deleted elsewhere), an entry outside the
              // owner's own readable set (cost 1, already counted above), or a
              // row gone by the time a missed batch's liveness re-read ran (cost
              // 3). Same can't-tell-which-path reasoning as no_change above.
              missing++;
              d1Spent += 2;
              break;
            case "forbidden":
              refused++;
              break;
            case "on_hold":
              // Found by the same reads as a conflict, and one more.
              refused++;
              kept++;
              d1Spent += 3;
              break;
            case "conflict":
              // The row moved (or was forgotten and re-captured) between this call's read and its
              // batch — the same class of transient race the disconnect-purge tests already cover
              // elsewhere in this route. Counted as missing for this pass; the next sync's own
              // fresh read retries it. Always reached after a missed batch, so it always costs 3:
              // the read, the batch, and the widened liveness re-read.
              missing++;
              d1Spent += 2;
              break;
          }
        } catch (e) {
          // An old memory that holds a key, or a card number in mode block, stays where it is: counted as refused, the rest of the batch moves.
          if (e instanceof SecretRefusedError) { refused++; d1Spent += 1; continue; }
          // Same per-item catch precedent as the purge loop below: one row's
          // D1 hiccup must not lose the rest of the batch or 500 the request.
          console.error("moveEntry threw for", mapped.entryId, e);
          errored++;
          d1Spent += 1;
        }
      }

      // Awaited, not deferred into ctx.waitUntil the way /share does it — the
      // response must not claim a move that scoped recall cannot see yet.
      // Bounded by projected cost, not just item count: per-entry Vectorize
      // cost varies with how many chunks an entry has, so a fixed batch size
      // alone cannot guarantee the free-plan subrequest ceiling. Once
      // attempting the next entry's re-stamp would exceed it, that entry (and
      // any not yet attempted) is left un-restamped, counted as a vector
      // failure rather than attempted — self-healing on the next call, since
      // no_change now also carries vectorIds/workspaceId.
      // Reserve one execution for the audit write below, which always runs
      // regardless of restamp outcome.
      const d1Reserved = d1Spent + 1;
      let vectorizeSpent = 0;
      // Codex review class A (T-0089.4.2): restampVectorWorkspace's own held-row re-check spends
      // one D1 read per call (one per entry here, not per chunk — it combines every getByIds
      // batch's parent ids into a single read), which this projection has to count alongside the
      // Vectorize cost or the self-throttling below stops protecting the real ceiling.
      let restampD1Spent = 0;
      let vectorFailures = 0;
      for (const entry of toRestamp) {
        if (!entry.vectorIds.length) continue;
        const chunks = Math.ceil(entry.vectorIds.length / VECTORIZE_GET_BY_IDS_BATCH);
        const projectedVectorizeCost = chunks * 2; // one getByIds + one upsert per chunk
        const projectedD1Cost = 1; // restampVectorWorkspace's own held-row re-check
        if (d1Reserved + restampD1Spent + projectedD1Cost + vectorizeSpent + projectedVectorizeCost > FREE_PLAN_SUBREQUESTS) {
          vectorFailures++;
          continue;
        }
        vectorizeSpent += projectedVectorizeCost;
        restampD1Spent += projectedD1Cost;
        const restamp = await restampVectorWorkspace(env, entry.vectorIds, entry.workspaceId);
        if (!restamp.ok) vectorFailures++;
      }

      const processedThrough = startIndex + batchKeys.length;
      const remaining = keys.length - processedThrough;
      const cursor = remaining > 0 && batchKeys.length > 0 ? batchKeys[batchKeys.length - 1] : null;

      // Its own try/catch: an audit-write failure must never turn an
      // already-committed move into a 500. Awaited (not adminAuditEvent's
      // fire-and-forget ctx.waitUntil) so the row is committed before the
      // response returns when it succeeds — the same "don't claim what
      // hasn't landed yet" reasoning as the vector re-stamp above — but a
      // failure here is non-fatal to the response.
      try {
        await writeAdminEvent(env, {
          actorId: auth.userId,
          event: "integration_memories_moved",
          ...(team ? { workspaceId: team } : {}),
          payload: { provider: provider.id, target, ...(team ? { targetTeam: team } : {}), moved, alreadyThere, missing, refused, errored, vectorFailures },
        });
      } catch (e) {
        console.error("admin_events insert failed for integration_memories_moved (non-fatal):", e);
      }

      return json({
        ok: true,
        provider: provider.id,
        target,
        ...(team ? { team } : {}),
        moved,
        alreadyThere,
        missing,
        refused,
        ...(kept ? { kept } : {}),
        errored,
        ...(savedSensitive ? { savedSensitive } : {}),
        vectorFailures,
        remaining,
        cursor,
      });
    }

    // disconnect — remove the connection. Mirrored memories are kept
    // (they're the user's data) unless purge=true.
    let body: { purge?: boolean; cursor?: unknown } = {};
    try { body = await request.json(); } catch { /* empty body — keep memories */ }
    const began = Date.now();
    const settled = body.cursor !== undefined || await settleProgress(env, provider.id);
    let record = await loadIntegration(env, provider.id);
    if (!record) return json({ ok: false, error: `${provider.name} is not connected`, code: "not_connected" }, 404);
    // As above. Only for deleting its notes: disconnecting alone needs no map, and must not wait.
    if (body.purge && !settled) return json({ ok: false, error: JUST_CHANGED, code: "changed" }, 409);

    // A purge goes through the trash in bounded, resumable pages: at most DISCONNECT_PURGE_PAGE ids a call,
    // each answered 202 { done: false, next_cursor } until the last page, which removes the connection.
    let purged = 0;
    let skipped = 0;
    if (body.purge) {
      if (body.cursor !== undefined && typeof body.cursor !== "string") {
        return json({ ok: false, error: "cursor must be a string" }, 400);
      }
      const cursor = body.cursor;
      // A repeat with the SAME cursor (the response to this exact page was lost, and the client
      // retried with the cursor it already had) must not reprocess: the ids on this page are
      // already trashed from the first, successful attempt, and re-adding them to the persisted
      // tally double-counts them (round 2 adversary — a 600-item purge reporting 800). Return the
      // same answer this page already produced, unchanged.
      const repeat = cursor !== undefined && record.disconnecting?.fromCursor === cursor;
      if (repeat && record.disconnecting!.nextCursor !== undefined) {
        const { purged: p, skipped: s, nextCursor } = record.disconnecting!;
        return json({ ok: true, done: false, purged: p, skipped: s, next_cursor: nextCursor }, 202);
      }
      if (repeat) {
        ({ purged, skipped } = record.disconnecting!);
      } else {
        // A restart without a cursor (the dashboard reloaded mid-purge and called back in from
        // scratch) resets the running total to zero, not to `record`'s own disconnecting field —
        // that field is this same record, loaded before the reset below runs, so it still carries
        // the PREVIOUS run's totals. Using it here double-counted already-purged pages as skipped
        // on every restart (ADV-trash-9).
        const tally = cursor === undefined ? { purged: 0, skipped: 0 } : (record.disconnecting ?? { purged: 0, skipped: 0 });
        if (cursor === undefined) {
          // Syncs skip a record marked disconnecting, so none re-creates memories mid-purge.
          const marked = await updateIntegration(env, provider.id, (r) => { r.disconnecting = { purged: 0, skipped: 0 }; }, record);
          if (!marked) return changedMeanwhile();
          record = marked;
        } else if (!(await isCurrent(env, provider.id, record))) {
          return changedMeanwhile();
        }
        const { itemMap } = record;
        const keys = Object.keys(itemMap).sort();
        const remainingKeys = cursor === undefined ? keys : keys.filter((k) => k > cursor);
        const page = remainingKeys.slice(0, DISCONNECT_PURGE_PAGE);
        // An item skipped for holding a credential has no entry to purge.
        const mapped = page.map((k) => itemMap[k]).filter((e) => e.entryId);
        // A restart without a cursor re-walks pages this same purge already finished (its own trash
        // rows, not a foreign delete): trashMirroredEntries only sees "not live" and would count them
        // as skipped, understating purged and overstating kept on every restart (ADV-trash-9). Ids
        // this purge already trashed are counted purged directly; only the rest are processed again.
        const scope = scopeWhere(auth);
        const { results: already } = await env.DB.prepare(
          `SELECT id FROM entries_trash WHERE reason = 'disconnect' AND id IN (SELECT value FROM json_each(?)) AND ${scope.clause}`,
        ).bind(JSON.stringify(mapped.map((e) => e.entryId)), ...scope.bindings).all<{ id: string }>();
        const alreadyTrashed = new Set((already ?? []).map((r) => r.id));
        // One a person deleted is neither purged nor kept, unless it was restored since the sync marked it.
        const live = await liveEntries(env, mapped.filter((e) => e.removed).map((e) => e.entryId));
        const toProcess = mapped.filter((e) => !alreadyTrashed.has(e.entryId) && (!e.removed || live.has(e.entryId))).map((e) => e.entryId);
        const result = await trashMirroredEntries(env, auth, toProcess, { provider: provider.id }, ctx);
        purged = tally.purged + alreadyTrashed.size + result.purged;
        skipped = tally.skipped + result.skipped;
        if (remainingKeys.length > page.length) {
          const nextCursor = page[page.length - 1];
          if (!(await updateIntegration(env, provider.id, (r) => { r.disconnecting = { purged, skipped, fromCursor: cursor, nextCursor }; }, record))) return changedMeanwhile();
          return json({ ok: true, done: false, purged, skipped, next_cursor: nextCursor }, 202);
        }
      }
    }
    const live = await loadIntegration(env, provider.id);
    if (live && isAnother(live, record)) return changedMeanwhile();
    const restored = body.purge ? 0 : (await liveEntries(env, Object.values(record.itemMap).filter((e) => e.removed).map((e) => e.entryId))).size;
    // The secret first: while it cannot be removed the connection stays, so pressing again works. Without it the connection is over,
    // so the line is in the same transaction, unless it is the line that fails: ending a connection does not wait for the log. A separate name rather than integration_connected with a boolean, for the
    // reason member_suspended/member_unsuspended already gives: an auditor
    // scanning for "when did this stop mirroring" should not have to read a
    // payload to find out.
    const access = provider.signIn ? (await readAppSecrets(env, [secretRef(provider.id, record)]).catch(() => []))[0] : undefined;
    const secrets = { old: record.credentials?.secretId, upTo: began, moved: true };
    let logged = true as boolean;
    try {
      await retireAppSecrets(env, provider.id, secrets, { actorId: auth.userId, event: "integration_disconnected", payload: { provider: provider.id } }).catch(async (e) => {
        await retireAppSecrets(env, provider.id, secrets);
        console.error("integration_disconnected is not in the activity log, and was done all the same:", e);
        logged = false;
      });
    } catch (e) {
      if (classifyD1DailyLimitError(e)) throw e; // src/index.ts names the limit
      console.error(`The secret of ${provider.id} was not removed:`, e);
      return json({ ok: false, error: `The saved secret could not be removed, so ${provider.name} is still connected. Try again in a minute.`, code: "still_connected" }, 503);
    }
    if (provider.signIn && typeof access === "string") ctx.waitUntil(provider.signIn.end(access));
    // Another connection made meanwhile stays. KV has no compare-and-set: one saved between this look and the delete, or not shown here yet, still goes.
    const now = await loadIntegration(env, provider.id);
    if (now && isAnother(now, record)) return changedMeanwhile(logged ? {} : { logged: false });
    await deleteIntegration(env, provider.id);
    await dropProgress(env, provider.id).catch((e) => console.error(`What the syncs of ${provider.id} had written down was not removed:`, e));
    // `kept` counts what is deliberately left behind: everything, when no purge was
    // asked for, plus anything a purge was not allowed to touch.
    return json({
      ok: true,
      done: true,
      ...(!logged && { logged }),
      purged,
      kept: body.purge ? skipped : countMirrored(record.itemMap) + restored,
    });
  }

  return null;
}
