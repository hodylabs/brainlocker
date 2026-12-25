import type { Identity } from "./identity";

/**
 * What somebody can be allowed to do for the whole organization, apart from the rights they have in a locker. An admin has all of
 * them but "owner", a member has none, and a role of the owner's has those of ROLE_MAY. The owner cannot be told from an Identity: requireOwner (./identity.ts) and mayChangeSettings
 * (../routes/settings.ts) ask the database, and whether it is their own session or AUTH_TOKEN.
 */
export type Permission = "logs" | "settings.see" | "people.see" | "people.manage" | "run" | "owner";
export type RouteNeeds = Permission | "locker" | "self" | "public" | "sync";
type AdminPermission = Exclude<Permission, "owner">;
const ADMIN_PERMISSIONS: readonly AdminPermission[] = ["logs", "settings.see", "people.see", "people.manage", "run"];

/** The roles the owner can give beside admin: an Auditor and a People manager, as `users.role` holds them. */
export type OrgRole = "auditor" | "people";
/**
 * What each of them allows, on top of what a member may. Never "run": that holds how everybody signs in. A permission here opens every
 * place that asks can() for it, so an answer behind one is put together anew for whoever has it without "run" (src/people/auditor.ts,
 * src/people/manager.ts), and a write asks for the role again in its own statement.
 */
export const ROLE_MAY: Record<OrgRole, readonly Exclude<AdminPermission, "run">[]> = {
  auditor: ["logs", "settings.see", "people.see"],
  people: ["people.see", "people.manage"],
};
export const isOrgRole = (role: unknown): role is OrgRole => typeof role === "string" && Object.hasOwn(ROLE_MAY, role);

type Who = Pick<Identity, "role" | "orgRole">;
/** The one place that says what being an admin of the organization, or having one of the roles, allows. */
export const can = (identity: Who, permission: AdminPermission): boolean =>
  identity.role === "admin" || (!!identity.orgRole && (ROLE_MAY[identity.orgRole] as readonly AdminPermission[]).includes(permission));
/** All of it, for the screens. */
export const permissionsOf = (identity: Who): AdminPermission[] => ADMIN_PERMISSIONS.filter((permission) => can(identity, permission));

/**
 * Every route, under what it needs. requireAdmin and allowed() look the request up here, so for the permissions this list decides; the
 * other four words say who decides instead. A route that is not here fails test/unit/permissions.test.ts.
 */
const ROUTES: Record<RouteNeeds, readonly string[]> = {
  // Who changed, read and searched.
  "logs": [
    "GET /access-log", "GET /team/activity",
  ],
  // How things are set, never a key or password. Changing them is the owner's.
  "settings.see": [
    "GET /app-rules", "GET /backup-storage", "GET /error-reports", "GET /holds", "GET /networks", "GET /notifications/email", "GET /retention", "GET /settings/scim",
    "GET /settings/scim/groups", "GET /settings/secrets", "GET /siem/streams", "GET /sign-in/methods", "GET /warnings",
  ],
  // Everybody, and whether they can sign in.
  "people.see": [
    "GET /team/members",
  ],
  // Add, invite, suspend, restore.
  "people.manage": [
    "POST /team/members", "POST /team/members/invite", "POST /team/members/suspend",
  ],
  // All else an admin does.
  "run": [
    "POST /classify-pending", "PATCH /config", "DELETE /config/*", "GET /export-tokens", "POST /export-tokens", "POST /export-tokens/revoke", "GET /extract/dry-run",
    "POST /insights/accrue", "GET /insights/dry-run", "POST /integrations/:provider/:action", "GET /leavers", "POST /leavers/continue", "POST /leavers/delete",
    "POST /leavers/finish", "GET /leavers/preview", "POST /leavers/return", "POST /leavers/share", "GET /leavers/undo", "POST /leavers/undo", "GET /license", "PUT /license", "GET /lockers/closing",
    "POST /lockers/switch", "POST /notifications/email/test", "POST /push/run", "POST /push/test", "GET /stats", "GET /stats/graph", "POST /team/members/default-share",
    "POST /team/members/default-team", "POST /team/members/erase", "POST /team/members/let-in", "POST /team/members/remove", "GET /team/members/removed", "POST /team/members/token", "POST /team/members/unlink", "POST /team/workspaces", "POST /vectorize-pending",
  ],
  // What only the owner does.
  "owner": [
    "PUT /app-rules", "POST /automatic-updates/copy", "GET /automatic-updates/status", "POST /automatic-updates/switch", "DELETE /backup-storage", "PUT /backup-storage",
    "POST /backup-storage/run", "POST /backup-storage/test", "POST /error-reports/test", "PUT /family/people/:id", "POST /holds", "POST /holds/:id/end", "POST /leavers/settings",
    "GET /migration/estimate", "POST /migration/reembed", "POST /migration/reset", "GET /migration/status", "PUT /networks", "POST /oauth/revoke-all", "POST /retention",
    "GET /retention/preview", "POST /settings/email/test", "DELETE /settings/scim", "POST /settings/scim", "PUT /settings/scim/groups/:id", "DELETE /settings/scim/groups/:id/link",
    "POST /settings/scim/groups/confirm", "DELETE /settings/secrets/*", "PUT /settings/secrets/*", "POST /settings/secrets/reset-key", "POST /settings/sso/test",
    "GET /siem/download", "POST /siem/streams", "DELETE /siem/streams/:id", "PATCH /siem/streams/:id", "POST /siem/streams/:id/test", "PUT /sign-in/codes",
    "POST /sign-in/disconnect-token-tools", "PATCH /sign-in/rules", "GET /sign-in/token-status", "GET /team/lockers/all", "POST /team/lockers/join", "POST /team/members/role",
    "PATCH /warnings",
  ],
  // Decided by the rights in the locker concerned, or for a child's locker by who its parent is.
  "locker": [
    "POST /append", "GET /approvals", "POST /approvals/:id/:action", "GET /approvals/count", "GET /brief", "POST /capture", "POST /chat", "POST /contradictions/answer", "GET /connections", "GET /count",
    "GET /decisions", "GET /decisions/calibration", "POST /decisions/outcome", "GET /digest", "GET /due", "POST /due/clear", "POST /due/snooze", "GET /entry", "GET /entry/version",
    "GET /export", "GET /family", "GET /family/people/:id", "GET /family/people/:id/activity", "GET /family/people/:id/apps",
    "DELETE /family/people/:id/apps/:item", "GET /family/people/:id/notes", "DELETE /family/people/:id/notes/:item", "GET /family/people/:id/notes/:item",
    "PATCH /family/people/:id/notes/:item", "GET /family/people/:id/notes/:item/versions", "GET /family/people/:id/notes/:item/versions/:seq",
    "POST /family/people/:id/notes/:item/versions/:seq/restore", "GET /family/people/:id/skills", "GET /family/people/:id/skills/:item", "GET /family/people/:id/trash",
    "POST /family/people/:id/trash/:item/restore", "POST /forget", "GET /graph", "POST /import", "POST /link", "GET /list", "GET /loops", "POST /loops/resolve", "GET /moves",
    "POST /moves", "POST /moves/continue", "POST /moves/finish", "GET /moves/preview", "GET /moves/undo", "POST /moves/undo", "GET /notifications/failures", "GET /patterns",
    "POST /patterns/resolve", "GET /projects", "POST /projects", "DELETE /projects/:slug", "PATCH /projects/:slug", "GET /prompt-capsules/*", "GET /recall", "POST /recall", "POST /restore",
    "POST /resurface/dismiss", "POST /share", "GET /skills", "POST /skills", "GET /skills/:id", "POST /skills/:id/archive", "POST /skills/:id/copy", "DELETE /skills/:id/draft",
    "GET /skills/:id/export", "POST /skills/:id/off", "POST /skills/:id/restore", "GET /skills/:id/versions", "POST /skills/:id/versions", "PUT /skills/:id/versions/:n",
    "POST /skills/:id/versions/:n/approve", "POST /skills/:id/versions/:n/publish", "POST /skills/:id/versions/:n/refuse", "POST /skills/:id/versions/:n/withdraw",
    "POST /skills/import/preview", "GET /stale", "POST /stale/keep", "GET /standing", "POST /standing/stop", "GET /stats/activity", "GET /stats/night", "GET /stats/recalled",
    "POST /status", "GET /tags", "POST /team/delete", "POST /team/delete/continue", "GET /team/roster", "DELETE /team/webhooks", "GET /team/webhooks", "POST /team/webhooks",
    "POST /team/webhooks/test", "GET /team/workspaces", "POST /team/workspaces/members", "POST /team/workspaces/members/remove", "POST /team/workspaces/members/role",
    "POST /team/workspaces/mode", "POST /team/workspaces/rename", "GET /trash", "POST /undo", "POST /undo/group", "POST /unlink", "POST /update",
  ],
  // Their own account, or what everybody signed in may see. For somebody else's account or keys the route asks for "run" itself.
  "self": [
    "GET /ai-usage", "GET /config", "GET /family/me", "POST /family/me/answer", "POST /family/me/open", "GET /health", "GET /integrations", "GET /lockers", "POST /lockers/default",
    "GET /notifications/me", "POST /notifications/me", "POST /push/check", "POST /push/subscribe", "POST /push/unsubscribe", "GET /push/vapid-public-key", "GET /script-keys",
    "POST /script-keys", "POST /script-keys/revoke", "GET /sign-in/apps", "POST /sign-in/apps/disconnect", "GET /sign-in/codes", "POST /sign-in/codes/address",
    "POST /sign-in/codes/confirm", "POST /sign-in/google/link", "POST /sign-in/link", "POST /sign-in/out", "GET /sign-in/passkey/list", "POST /sign-in/passkey/new", "POST /sign-in/passkey/remove",
    "POST /sign-in/passkey/rename", "POST /sign-in/passkey/save", "POST /sign-in/remove-one", "GET /team/me", "POST /team/me/default-share", "POST /team/me/default-team", "POST /team/profile",
  ],
  // Before anybody is signed in: a code, a passkey or a form of their own opens these.
  "public": [
    "GET /automatic-updates", "GET /setup", "POST /setup/finish", "POST /setup/start", "GET /sign-in/callback", "GET /sign-in/code", "POST /sign-in/code",
    "POST /sign-in/code/check", "POST /sign-in/confirm", "GET /sign-in/google/callback", "GET /sign-in/google/start", "GET /sign-in/options", "GET /sign-in/passkey",
    "POST /sign-in/passkey/finish", "POST /sign-in/passkey/start", "POST /sign-in/passkey/tool", "GET /sign-in/start",
  ],
  // The account sync token opens these, and no person.
  "sync": [
    "GET /scim/v2/Groups", "POST /scim/v2/Groups", "DELETE /scim/v2/Groups/:id", "GET /scim/v2/Groups/:id", "PATCH /scim/v2/Groups/:id", "PUT /scim/v2/Groups/:id",
    "GET /scim/v2/ResourceTypes", "GET /scim/v2/ResourceTypes/Group", "GET /scim/v2/ResourceTypes/User", "GET /scim/v2/Schemas",
    "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group", "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User", "GET /scim/v2/ServiceProviderConfig",
    "GET /scim/v2/Users", "POST /scim/v2/Users", "DELETE /scim/v2/Users/:id", "GET /scim/v2/Users/:id", "PATCH /scim/v2/Users/:id", "PUT /scim/v2/Users/:id",
  ],
};
export const ROUTE_NEEDS: ReadonlyMap<string, RouteNeeds> = new Map(
  (Object.entries(ROUTES) as [RouteNeeds, readonly string[]][]).flatMap(([needs, routes]) => routes.map((route) => [route, needs] as const)),
);

/**
 * The routes that need no permission, or are the owner's, and still ask can() for one: for somebody else's account or keys, or to
 * answer more. A role that is given one of these permissions gets more there too. test/integration/permissions.test.ts holds the list to what they ask.
 */
export const ALSO_ASKS: ReadonlyMap<string, AdminPermission> = new Map([
  ["GET /integrations", "run"], ["GET /lockers", "run"], ["GET /notifications/failures", "run"], ["GET /script-keys", "run"], ["GET /sign-in/codes", "settings.see"], ["GET /siem/download", "logs"],
  ["PUT /sign-in/codes", "run"], ["PATCH /sign-in/rules", "run"],
  ["POST /script-keys/revoke", "run"], ["POST /team/profile", "run"],
]);

/** ":id" is one part of a path, a "*" at the end is all that follows. */
const fits = (pattern: string, asked: string): boolean =>
  pattern.endsWith("*") ? asked.startsWith(pattern.slice(0, -1))
    : pattern.includes(":") && pattern.split("/").length === asked.split("/").length && pattern.split("/").every((part, i) => part.startsWith(":") || part === asked.split("/")[i]);

/** What this request needs, or undefined for one that no route answers. */
export function needsOf(request: Request): RouteNeeds | undefined {
  const asked = `${request.method} ${new URL(request.url).pathname}`;
  return ROUTE_NEEDS.get(asked) ?? [...ROUTE_NEEDS].find(([pattern]) => fits(pattern, asked))?.[1];
}

/** The permission this request needs that admins have. Undefined for everything else, also for a route that is not in the table. */
export function adminNeedOf(request: Request): AdminPermission | undefined {
  const needs = needsOf(request);
  return ADMIN_PERMISSIONS.find((permission) => permission === needs);
}

/** Whether the answer to this request can hang on a permission. */
export const hangsOnPermission = (request: Request): boolean =>
  !!adminNeedOf(request) || ALSO_ASKS.has(`${request.method} ${new URL(request.url).pathname}`);

/** Whether this person has the permission this request needs. "owner" is never answered with yes here. */
export function canAsk(identity: Who, request: Request): boolean {
  const needs = adminNeedOf(request);
  return !!needs && can(identity, needs);
}

/**
 * The tools of an AI app. All of them work in lockers, none with a permission for the whole organization. Nothing asks this list while
 * the Worker runs, only test/unit/permissions.test.ts does: a tool with another permission has to ask can() itself.
 */
export const TOOL_NEEDS: ReadonlyMap<string, RouteNeeds> = new Map([
  "append", "brief", "connections", "digest", "explore_memory", "forget", "get", "get_prompt_capsule", "get_skill", "history", "link", "list_projects",
  "list_recent", "list_skills", "list_teams", "recall", "remember", "resolve", "save_skill", "set_status", "share", "undo", "unlink", "update",
].map((tool) => [tool, "locker"] as const));
