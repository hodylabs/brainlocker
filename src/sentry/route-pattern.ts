/**
 * Every path this Worker answers, by its pattern. A path can hold an ID, a project's name or a setting's name, so a report
 * carries only what is written here, and a path that is not here is "other".
 * test/unit/error-report-content.test.ts fails when a route is missing.
 */
const PATTERNS = `
/mcp /oauth/authorize /oauth/token /oauth/register /oauth/revoke-all
/.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp /.well-known/oauth-authorization-server
/access-log /ai-usage /app-rules /append /approvals /approvals/count /approvals/:id/:action
/automatic-updates /automatic-updates/copy /automatic-updates/status /automatic-updates/switch
/backup-storage /backup-storage/run /backup-storage/test
/brief /capture /chat /classify-pending /config /config/:name /connections /contradictions/answer /count
/decisions /decisions/calibration /decisions/outcome /digest /due /due/clear /due/snooze
/entry /entry/version /error-reports /error-reports/test /export /export-tokens /export-tokens/revoke /extract/dry-run
/family /family/me /family/me/answer /family/me/open /family/people/:id /family/people/:id/activity /family/people/:id/apps
/family/people/:id/apps/:item /family/people/:id/notes /family/people/:id/notes/:item
/family/people/:id/notes/:item/versions /family/people/:id/notes/:item/versions/:seq /family/people/:id/notes/:item/versions/:seq/restore /family/people/:id/skills
/family/people/:id/skills/:item /family/people/:id/trash /family/people/:id/trash/:item/restore
/forget /graph /health /holds /holds/:id/end /import /insights/accrue /insights/dry-run /integrations /integrations/:provider/:action
/leavers /leavers/continue /leavers/delete /leavers/finish /leavers/preview /leavers/return /leavers/settings /leavers/share /leavers/undo
/license /link /list /lockers /lockers/closing /lockers/default /lockers/switch /loops /loops/resolve
/migration/estimate /migration/reembed /migration/reset /migration/status
/moves /moves/continue /moves/finish /moves/preview /moves/undo
/networks /notifications/email /notifications/email/test /notifications/failures /notifications/me
/patterns /patterns/resolve /projects /projects/:slug /prompt-capsules/core /prompt-capsules/projects/:id
/push/check /push/run /push/subscribe /push/test /push/unsubscribe /push/vapid-public-key
/recall /restore /resurface/dismiss /retention /retention/preview
/scim/v2/Groups /scim/v2/Groups/:id /scim/v2/ResourceTypes /scim/v2/ResourceTypes/Group /scim/v2/ResourceTypes/User /scim/v2/Schemas
/scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group
/scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User /scim/v2/ServiceProviderConfig /scim/v2/Users /scim/v2/Users/:id
/script-keys /script-keys/revoke
/settings/email/test /settings/scim /settings/scim/groups /settings/scim/groups/confirm /settings/scim/groups/:id /settings/scim/groups/:id/link
/settings/secrets /settings/secrets/reset-key /settings/secrets/:name /settings/sso/test
/setup /setup/finish /setup/start /share /siem/download /siem/streams /siem/streams/:id /siem/streams/:id/test
/sign-in/apps /sign-in/apps/disconnect /sign-in/callback /sign-in/code /sign-in/code/check /sign-in/codes /sign-in/codes/address /sign-in/codes/confirm
/sign-in/confirm /sign-in/disconnect-token-tools /sign-in/google/callback /sign-in/google/link /sign-in/google/start /sign-in/link
/sign-in/options /sign-in/out /sign-in/passkey /sign-in/passkey/finish /sign-in/passkey/list /sign-in/passkey/new
/sign-in/passkey/remove /sign-in/passkey/rename /sign-in/passkey/save /sign-in/passkey/start /sign-in/passkey/tool
/sign-in/methods /sign-in/remove-one /sign-in/rules /sign-in/start /sign-in/token-status
/skills /skills/import/preview /skills/:id /skills/:id/archive /skills/:id/copy /skills/:id/draft /skills/:id/export
/skills/:id/off /skills/:id/restore /skills/:id/versions /skills/:id/versions/:n /skills/:id/versions/:n/approve
/skills/:id/versions/:n/publish /skills/:id/versions/:n/refuse /skills/:id/versions/:n/withdraw
/stale /stale/keep /standing /standing/stop /stats /stats/activity /stats/graph /stats/night /stats/recalled /status /tags
/team/activity /team/delete /team/delete/continue /team/lockers/all /team/lockers/join /team/me /team/me/default-share /team/me/default-team
/team/members /team/members/default-share /team/members/default-team /team/members/erase /team/members/invite /team/members/let-in /team/members/remove /team/members/removed
/team/members/role
/team/members/suspend /team/members/token /team/members/unlink /team/profile /team/roster /team/webhooks /team/webhooks/test
/team/workspaces /team/workspaces/members /team/workspaces/members/remove /team/workspaces/members/role
/team/workspaces/mode /team/workspaces/rename
/trash /undo /undo/group /unlink /update /vectorize-pending /warnings
`.trim().split(/\s+/);

const EXACT = new Set(PATTERNS.filter((p) => !p.includes("/:")));
const WITH_PARTS = PATTERNS.filter((p) => p.includes("/:")).map((p) => p.split("/"));
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** "GET /projects/:slug". Only words from this file. */
export function routePattern(request: Request): string {
  const path = new URL(request.url).pathname;
  const parts = path.split("/");
  const pattern = EXACT.has(path) ? path
    : WITH_PARTS.find((p) => p.length === parts.length && p.every((word, i) => word.startsWith(":") || word === parts[i]))?.join("/");
  return `${METHODS.has(request.method) ? request.method : "OTHER"} ${pattern ?? "other"}`;
}
