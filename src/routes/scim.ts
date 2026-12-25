/**
 * Account sync: SCIM 2.0 (RFC 7643, 7644) for an identity provider at /scim/v2, and the owner's controls for its
 * token and groups at /settings/scim. What a sync may do is in src/scim/people.ts and src/scim/groups.ts.
 */
import { tellOldAddress } from "../email-codes/notice";
import type { Env } from "../env";
import { json } from "../lib/http";
import { adminAuditEvent } from "../lib/admin-audit";
import { requireIdentity } from "../lib/identity";
import { mayBegin, newPeopleWait } from "../license/freeze";
import { companyOn } from "../license/state";
import { can } from "../lib/permissions";
import { TeamAdminError } from "../lib/team-admin";
import { ensureTenantBootstrap, isOwnerNow } from "../lib/tenancy";
import { changeGroup, confirmPerson, createGroup, deleteGroup, findGroups, getGroup, groupLinks, linkGroup, previewLink, unlinkGroup, waitingPeople, type Group } from "../scim/groups";
import { changePerson, createPerson, deletePerson, findPeople, getPerson, type Effect, type OnEffect, type Person } from "../scim/people";
import { readActive, readFilter, readGroup, readGroupFilter, readGroupPatch, readPatch, readUser, ScimError, wantsMembers, type Profile } from "../scim/request";
import { createScimToken, resolveScimToken, revokeScimToken, scimTokenStatus } from "../scim/token";
import { mayChangeSettings } from "./settings";

const BASE = "/scim/v2";
const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const MESSAGE = "urn:ietf:params:scim:api:messages:2.0:";
const MAX_BODY_BYTES = 64 * 1024;
/** A provider may send a whole group at once, at some 150 bytes a person. */
const MAX_GROUP_BYTES = 1024 * 1024;
const MAX_PAGE = 200;
const notFound = () => new Response("Not found", { status: 404 });

/** No CORS headers, unlike json(): a provider is a server, and no web page has a reason to call this. */
function reply(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status, headers: { "Content-Type": "application/scim+json", "Cache-Control": "no-store", ...headers },
  });
}
const list = (resources: unknown[], total = resources.length, startIndex = 1) =>
  reply({ schemas: [`${MESSAGE}ListResponse`], totalResults: total, startIndex, itemsPerPage: resources.length, Resources: resources });
const refuse = (e: ScimError, headers?: Record<string, string>) =>
  reply({ schemas: [`${MESSAGE}Error`], status: String(e.status), ...(e.scimType && { scimType: e.scimType }), detail: e.message }, e.status, headers);

/** What is left out of `person` is left out of the answer. */
function resource(person: Pick<Person, "id" | "profile"> & Partial<Person>, origin: string) {
  const { userName, externalId, displayName, formatted, givenName, familyName, email } = person.profile;
  const name = { ...(formatted && { formatted }), ...(givenName && { givenName }), ...(familyName && { familyName }) };
  return {
    schemas: [USER], id: person.id, userName, active: person.active,
    ...(externalId && { externalId }), ...(displayName && { displayName }), ...(Object.keys(name).length && { name }),
    ...(email && { emails: [{ value: email, type: "work", primary: true }] }),
    meta: {
      resourceType: "User",
      ...(person.createdAt !== undefined && { created: new Date(person.createdAt).toISOString() }),
      ...(person.updatedAt !== undefined && { lastModified: new Date(person.updatedAt).toISOString() }),
      location: `${origin}${BASE}/Users/${encodeURIComponent(person.id)}`,
    },
  };
}

const groupResource = (group: Group, origin: string) => ({
  schemas: [GROUP], id: group.id, displayName: group.name, ...(group.externalId && { externalId: group.externalId }),
  ...(group.members && { members: group.members.map((m) => ({ value: m.id, display: m.name, type: "User" })) }),
  meta: { resourceType: "Group", lastModified: new Date(group.syncedAt).toISOString(), location: `${origin}${BASE}/Groups/${encodeURIComponent(group.id)}` },
});

async function readBody(request: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  const tooLarge = () => new ScimError(413, "The request is too large");
  if (Number(request.headers.get("Content-Length")) > limit) throw tooLarge();
  // Counted while it arrives: a chunked body has no length to check up front.
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  const reader = request.body?.getReader();
  for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) {
    bytes += part.value.byteLength;
    if (bytes > limit) { await reader?.cancel(); throw tooLarge(); }
    text += decoder.decode(part.value, { stream: true });
  }
  try { return JSON.parse(text + decoder.decode()); } catch { throw new ScimError(400, "Invalid JSON", "invalidSyntax"); }
}

function pageNumber(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  if (!/^-?\d{1,9}$/.test(raw)) throw new ScimError(400, `${name} must be a whole number`, "invalidValue");
  return Number(raw);
}

const attribute = (name: string, type = "string", more: Record<string, unknown> = {}) =>
  ({ name, type, multiValued: false, required: false, caseExact: false, mutability: "readWrite", returned: "default", uniqueness: "none", ...more });
const USER_SCHEMA = {
  id: USER, name: "User", description: "A person", schemas: ["urn:ietf:params:scim:schemas:core:2.0:Schema"],
  attributes: [
    attribute("userName", "string", { required: true, uniqueness: "server" }), attribute("displayName"), attribute("active", "boolean"),
    attribute("name", "complex", { subAttributes: ["formatted", "givenName", "familyName"].map((n) => attribute(n)) }),
    attribute("emails", "complex", { multiValued: true, subAttributes: [attribute("value"), attribute("type"), attribute("primary", "boolean")] }),
  ],
  meta: { resourceType: "Schema", location: `${BASE}/Schemas/${USER}` },
};
const USER_TYPE = {
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", schema: USER,
  meta: { resourceType: "ResourceType", location: `${BASE}/ResourceTypes/User` },
};
const GROUP_SCHEMA = {
  id: GROUP, name: "Group", description: "A group", schemas: USER_SCHEMA.schemas,
  attributes: [
    attribute("displayName", "string", { required: true, uniqueness: "server" }),
    // One group comes with its people unasked, a list of groups only when they are asked for.
    attribute("members", "complex", { multiValued: true, returned: "request", subAttributes: [attribute("value"), attribute("display", "string", { mutability: "readOnly" }), attribute("type", "string", { mutability: "readOnly" })] }),
  ],
  meta: { resourceType: "Schema", location: `${BASE}/Schemas/${GROUP}` },
};
const GROUP_TYPE = {
  schemas: USER_TYPE.schemas, id: "Group", name: "Group", endpoint: "/Groups", schema: GROUP,
  meta: { resourceType: "ResourceType", location: `${BASE}/ResourceTypes/Group` },
};
const off = { supported: false };
const PROVIDER_CONFIG = {
  schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
  patch: { supported: true }, bulk: { ...off, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: MAX_PAGE },
  changePassword: off, sort: off, etag: off,
  authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "The account sync token made in Settings" }],
};

const EVENTS = { created: "member_created", renamed: "member_profile_updated", readdressed: "member_profile_updated", suspended: "member_suspended", restored: "member_unsuspended", refused: "owner_change_refused" } as const satisfies Record<Effect, string>;
/** No actor: a program did this, not a person. The payload says which, and the activity feed names it. */
const auditor = (env: Env, ctx: ExecutionContext, host: string): OnEffect => (targetUserId, effect, oldAddress, invitesEnded) => {
  adminAuditEvent(env, ctx, { actorId: "", targetUserId, event: EVENTS[effect], payload: { via: "scim", ...(EVENTS[effect] === "member_profile_updated" && { email: effect === "readdressed", ...(invitesEnded && { invites: invitesEnded }) }) } });
  if (oldAddress) ctx.waitUntil(tellOldAddress(env, targetUserId, oldAddress, host));
};

/** Everything the provider may ask, once the token is known to be good. */
async function answer(request: Request, url: URL, env: Env, ctx: ExecutionContext, ownerId: string): Promise<Response> {
  const item = /^\/scim\/v2\/(Users|Groups)\/([^/]+)$/.exec(url.pathname);
  let id = "";
  try { id = decodeURIComponent(item?.[2] ?? ""); } catch { throw new ScimError(404, "Not found"); }
  const record = auditor(env, ctx, url.host);
  const newWait = () => newPeopleWait(request, env, ctx);
  // Reads leave the owner out, and nothing of theirs changes. A directory that wants to change them still gets a success,
  // because after an error it asks again for weeks, but nothing about them: no body, or for a PUT, which needs one, its own words.
  const owner = item?.[1] === "Users" && (await isOwnerNow(env, id));
  // Once a day is enough: a directory that keeps wanting the change must not fill the activity log.
  const refused = async () => {
    const noted = await env.DB.prepare(`SELECT 1 FROM admin_events WHERE created_at > ? AND event = 'owner_change_refused' AND target_user_id = ? LIMIT 1`)
      .bind(Date.now() - 86_400_000, id).first();
    if (!noted) record(id, "refused");
  };
  const route = `${request.method} ${item ? `/scim/v2/${item[1]}/:id` : url.pathname}`;
  const page = () => ({ start: Math.max(1, pageNumber(url, "startIndex", 1)), count: Math.min(MAX_PAGE, Math.max(0, pageNumber(url, "count", 100))) });
  switch (route) {
    case "GET /scim/v2/Users": {
      const filter = readFilter(url.searchParams.get("filter"));
      const { start, count } = page();
      const { total, people } = await findPeople(env, ownerId, filter, start, count);
      return list(people.map((p) => resource(p, url.origin)), total, start);
    }
    case "POST /scim/v2/Users": {
      const made = resource(await createPerson(env, ownerId, readUser(await readBody(request)), record, newWait), url.origin);
      return reply(made, 201, { Location: made.meta.location });
    }
    case "GET /scim/v2/Users/:id":
      return reply(resource(await getPerson(env, ownerId, id), url.origin));
    case "PUT /scim/v2/Users/:id":
    case "PATCH /scim/v2/Users/:id": {
      const whole = route.startsWith("PUT ");
      if (owner && !whole) { await refused(); return reply(null, 204); }
      const body = await readBody(request);
      if (owner) {
        const sent = readUser(body);
        await refused();
        return reply(resource({ id, ...sent }, url.origin));
      }
      const read = whole ? () => readUser(body) : (current: Profile) => readPatch(body, current);
      return reply(resource(await changePerson(env, ownerId, id, readActive(body, whole), read, record, newWait), url.origin));
    }
    case "DELETE /scim/v2/Users/:id":
      if (owner) await refused();
      else await deletePerson(env, ownerId, id, record);
      return reply(null, 204);
    case "GET /scim/v2/ServiceProviderConfig":
      return reply(PROVIDER_CONFIG);
    case "GET /scim/v2/ResourceTypes":
      return list([USER_TYPE, GROUP_TYPE]);
    case "GET /scim/v2/ResourceTypes/User":
      return reply(USER_TYPE);
    case "GET /scim/v2/ResourceTypes/Group":
      return reply(GROUP_TYPE);
    case "GET /scim/v2/Schemas":
      return list([USER_SCHEMA, GROUP_SCHEMA]);
    case "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User":
      return reply(USER_SCHEMA);
    case "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group":
      return reply(GROUP_SCHEMA);
    case "GET /scim/v2/Groups": {
      const filter = readGroupFilter(url.searchParams.get("filter"));
      const { start, count } = page();
      const { total, groups } = await findGroups(env, filter, start, count, wantsMembers(url.searchParams, false));
      return list(groups.map((g) => groupResource(g, url.origin)), total, start);
    }
    case "POST /scim/v2/Groups": {
      const made = groupResource(await createGroup(env, readGroup(await readBody(request, MAX_GROUP_BYTES))), url.origin);
      return reply(made, 201, { Location: made.meta.location });
    }
    case "GET /scim/v2/Groups/:id":
      return reply(groupResource(await getGroup(env, id, wantsMembers(url.searchParams)), url.origin));
    case "PUT /scim/v2/Groups/:id":
      await changeGroup(env, id, readGroup(await readBody(request, MAX_GROUP_BYTES)));
      return reply(groupResource(await getGroup(env, id, wantsMembers(url.searchParams)), url.origin));
    // No body unless it is asked for: Entra wants none and Okta takes it, and a group can be big.
    case "PATCH /scim/v2/Groups/:id":
      await changeGroup(env, id, readGroupPatch(await readBody(request, MAX_GROUP_BYTES)));
      return url.searchParams.has("attributes") ? reply(groupResource(await getGroup(env, id, wantsMembers(url.searchParams)), url.origin)) : reply(null, 204);
    case "DELETE /scim/v2/Groups/:id":
      await deleteGroup(env, id);
      return reply(null, 204);
    default:
      throw new ScimError(404, "Not found");
  }
}

/** The groups the provider sent, and the locker each is linked to. Admins may look; only the owner links, as with the token. */
async function answerGroupSettings(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  const part = /^\/settings\/scim\/groups\/(?!confirm$)([^/]+)(\/link)?$/.exec(url.pathname);
  const route = `${request.method} ${part ? `/settings/scim/groups/:id${part[2] ?? ""}` : url.pathname}`;
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  const mayChange = await mayChangeSettings(request, env, auth);
  if (!mayChange && route !== "GET /settings/scim/groups") return notFound();
  let id = "";
  try { id = decodeURIComponent(part?.[1] ?? ""); } catch { return notFound(); }
  try {
    switch (route) {
      case "GET /settings/scim/groups": {
        const { ownerUserId } = await ensureTenantBootstrap(env);
        const owner = auth.userId === ownerUserId;
        if (!can(auth, "settings.see") && !owner) return notFound();
        return json({ ok: true, groups: await groupLinks(env, owner ? "all" : auth.companyWorkspaceIds), waiting: owner ? await waitingPeople(env) : [], mayChange });
      }
      // The owner says that an account which was here first is the directory's person. `seen` is what they were shown.
      case "POST /settings/scim/groups/confirm": {
        let body: { id?: unknown; seen?: unknown } | null;
        try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
        if (typeof body?.id !== "string" || typeof body.seen !== "string") return json({ ok: false, error: "id and seen are required" }, 400);
        const wait = await mayBegin(request, env, ctx, auth);
        if (wait) return wait;
        return json({ ok: true, ...(await confirmPerson(env, auth.userId, body.id, body.seen)) });
      }
      case "PUT /settings/scim/groups/:id": {
        let body: { locker?: unknown; role?: unknown } | null;
        try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
        if (typeof body?.locker !== "string" || !body.locker) return json({ ok: false, error: "locker is required" }, 400);
        if (body.role !== undefined && body.role !== "member") return json({ ok: false, error: 'role must be "member"' }, 400);
        if (url.searchParams.get("preview") === "1") return json({ ok: true, preview: true, ...(await previewLink(env, auth.userId, id, body.locker)) });
        const wait = await mayBegin(request, env, ctx, auth);
        if (wait) return wait;
        return json({ ok: true, ...(await linkGroup(env, auth.userId, id, body.locker)) });
      }
      case "DELETE /settings/scim/groups/:id/link":
        return json({ ok: true, ...(await unlinkGroup(env, auth.userId, id)) });
      default:
        return notFound();
    }
  } catch (e) {
    if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
    throw e;
  }
}

export async function handleScimRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname.startsWith("/scim/v2/")) {
    try {
      const ownerId = await resolveScimToken(request, env);
      if (!ownerId) return refuse(new ScimError(401, "This needs the account sync token from Settings"), { "WWW-Authenticate": "Bearer" });
      return await answer(request, url, env, ctx, ownerId);
    } catch (e) {
      if (e instanceof ScimError) return refuse(e);
      if (e instanceof TeamAdminError) return refuse(new ScimError(e.status, e.message));
      throw e; // a daily database limit is answered in src/index.ts
    }
  }

  // The owner's controls for the token. Admins may see whether there is one; anyone else gets what an unknown path gets.
  if (url.pathname === "/settings/scim" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const { ownerUserId } = await ensureTenantBootstrap(env);
    if (!can(auth, "settings.see") && auth.userId !== ownerUserId) return notFound();
    return json({ ok: true, token: await scimTokenStatus(env, ownerUserId), mayChange: await mayChangeSettings(request, env, auth) });
  }
  if (url.pathname === "/settings/scim" && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    if (!(await mayChangeSettings(request, env, auth))) return notFound();
    // A new token while the sync is on is a repair: somebody may know the old one.
    const wait = !(await companyOn(env)).includes("sync") && await mayBegin(request, env, ctx, auth);
    if (wait) return wait;
    const token = await createScimToken(env, auth.userId);
    // The only time the value is ever shown. Only its hash is stored.
    const res = json({ ok: true, token }, 201);
    res.headers.set("Cache-Control", "no-store");
    return res;
  }
  if (url.pathname === "/settings/scim" && request.method === "DELETE") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    if (!(await mayChangeSettings(request, env, auth))) return notFound();
    const { stayed } = await revokeScimToken(env, auth.userId);
    return json({ ok: true, stayed });
  }
  if (/^\/settings\/scim\/groups(\/|$)/.test(url.pathname)) return answerGroupSettings(request, url, env, ctx);
  return null;
}
