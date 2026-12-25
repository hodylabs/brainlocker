import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEPENDS, FROZEN } from "../../src/license/freeze";
import { ROUTE_NEEDS } from "../../src/lib/permissions";

/**
 * Every route that writes and never waits for a license. A new route fails here until somebody decides: does it let in a person who was
 * never in, or turn on something for companies? Then it belongs in src/license/freeze.ts, and else here.
 */
const FREE = [
  "POST /append", "POST /approvals/:id/:action", "POST /automatic-updates/copy", "POST /automatic-updates/switch", "DELETE /backup-storage", "PUT /backup-storage",
  "POST /backup-storage/run", "POST /backup-storage/test", "POST /capture", "POST /chat", "POST /classify-pending", "PATCH /config", "DELETE /config/*", "POST /contradictions/answer",
  "POST /decisions/outcome", "POST /due/clear", "POST /due/snooze", "POST /error-reports/test", "POST /export-tokens", "POST /export-tokens/revoke",
  "POST /family/me/answer", "POST /family/me/open", "PUT /family/people/:id", "DELETE /family/people/:id/apps/:item", "DELETE /family/people/:id/notes/:item",
  "PATCH /family/people/:id/notes/:item", "POST /family/people/:id/notes/:item/versions/:seq/restore", "POST /family/people/:id/trash/:item/restore",
  "POST /forget", "POST /holds", "POST /holds/:id/end", "POST /import", "POST /insights/accrue", "POST /integrations/:provider/:action", "POST /leavers/continue",
  "POST /leavers/delete", "POST /leavers/finish", "POST /leavers/return", "POST /leavers/share", "POST /leavers/undo", "PUT /license", "POST /link",
  "POST /lockers/default", "POST /lockers/switch", "POST /loops/resolve", "POST /migration/reembed", "POST /migration/reset", "POST /moves", "POST /moves/continue",
  "POST /moves/finish", "POST /moves/undo", "POST /notifications/email/test", "POST /notifications/me", "POST /oauth/revoke-all", "POST /patterns/resolve",
  "POST /projects", "DELETE /projects/:slug", "PATCH /projects/:slug", "POST /push/check", "POST /push/run", "POST /push/subscribe", "POST /push/test",
  "POST /push/unsubscribe", "POST /recall", "POST /restore", "POST /resurface/dismiss", "POST /scim/v2/Groups", "DELETE /scim/v2/Groups/:id",
  "PATCH /scim/v2/Groups/:id", "PUT /scim/v2/Groups/:id", "DELETE /scim/v2/Users/:id", "POST /script-keys", "POST /script-keys/revoke", "POST /settings/email/test",
  "DELETE /settings/scim", "DELETE /settings/scim/groups/:id/link", "DELETE /settings/secrets/*", "POST /settings/secrets/reset-key", "POST /settings/sso/test",
  "POST /setup/finish", "POST /setup/start", "POST /share", "DELETE /siem/streams/:id", "POST /siem/streams/:id/test", "POST /sign-in/apps/disconnect",
  "POST /sign-in/code", "POST /sign-in/code/check", "PUT /sign-in/codes", "POST /sign-in/codes/address", "POST /sign-in/codes/confirm", "POST /sign-in/confirm",
  "POST /sign-in/disconnect-token-tools", "POST /sign-in/google/link", "POST /sign-in/link", "POST /sign-in/out", "POST /sign-in/passkey/finish",
  "POST /sign-in/passkey/new", "POST /sign-in/passkey/remove", "POST /sign-in/passkey/rename", "POST /sign-in/passkey/save", "POST /sign-in/passkey/start",
  "POST /sign-in/passkey/tool", "POST /sign-in/remove-one", "PATCH /sign-in/rules", "POST /skills", "POST /skills/:id/archive", "POST /skills/:id/copy",
  "DELETE /skills/:id/draft", "POST /skills/:id/off", "POST /skills/:id/restore", "POST /skills/:id/versions", "PUT /skills/:id/versions/:n",
  "POST /skills/:id/versions/:n/approve", "POST /skills/:id/versions/:n/publish", "POST /skills/:id/versions/:n/refuse", "POST /skills/:id/versions/:n/withdraw",
  "POST /skills/import/preview", "POST /stale/keep", "POST /standing/stop", "POST /status", "POST /team/delete", "POST /team/delete/continue",
  "POST /team/lockers/join", "POST /team/me/default-share", "POST /team/me/default-team", "POST /team/members/default-share", "POST /team/members/default-team",
  "POST /team/members/erase", "POST /team/members/invite", "POST /team/members/remove", "POST /team/members/token", "POST /team/members/unlink", "POST /team/profile", "DELETE /team/webhooks",
  "POST /team/webhooks", "POST /team/webhooks/test", "POST /team/workspaces", "POST /team/workspaces/members", "POST /team/workspaces/members/remove",
  "POST /team/workspaces/members/role", "POST /team/workspaces/mode", "POST /team/workspaces/rename", "POST /undo", "POST /undo/group", "POST /unlink",
  "POST /update", "POST /vectorize-pending", "PATCH /warnings",
];

describe("what waits for a license", () => {
  it("is decided for every route that writes, once, and for none that is gone", () => {
    const writing = [...ROUTE_NEEDS.keys()].filter((route) => !route.startsWith("GET "));
    expect([...FREE, ...FROZEN, ...DEPENDS].sort()).toEqual(writing.sort());
  });

  it("is never something that takes away, a hold, a way in, or the license itself", () => {
    for (const route of [...FROZEN, ...DEPENDS]) {
      expect(route).not.toMatch(/^(GET|DELETE) /);
      expect(route).not.toMatch(/ \/(holds|sign-in|license|setup|export|import|automatic-updates|backup-storage)\b/);
    }
  });
});

describe("what the dashboard turns off while a license is missing", () => {
  const dir = join(import.meta.dirname, "../../public/js");
  const asked = readdirSync(dir).filter((f) => f.endsWith(".js")).flatMap((f) => [...readFileSync(join(dir, f), "utf8").matchAll(/licenseWaits\('([^']+)'\)/g)].map((m) => m[1]));

  it("is what the Worker refuses, by the same names, and none is forgotten", () => {
    // Its own state says it for the first three: the buttons to add and to let in (license.js, people.js). A directory has no buttons.
    const elsewhere = ["POST /team/members", "POST /team/members/let-in", "POST /team/members/suspend", "POST /scim/v2/Users", "PATCH /scim/v2/Users/:id", "PUT /scim/v2/Users/:id"];
    expect([...new Set(asked), ...elsewhere].sort()).toEqual([...FROZEN, ...DEPENDS].sort());
  });
});
