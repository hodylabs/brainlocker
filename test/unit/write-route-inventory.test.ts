/**
 * Every route and every MCP tool is one of three things: a case in the team-write matrix, a
 * reader that the matrix file runs and proves changes nothing, or exempt here with a reason.
 * GET and `readOnlyHint` are not taken as proof: GET /digest writes. All lists are checked
 * against the source and the built server, so a new route or tool fails this test until
 * someone decides.
 */
import { describe, it, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildMcpServer } from "../../src/mcp/server";
import { READ_ROUTES, READ_TOOLS, WRITE_CASES } from "../helpers/team-write-cases";
import { makeTestEnv } from "../helpers/make-env";
import { makeIdentity } from "../helpers/make-identity";
import { scanAllRoutes, scanRoutes } from "../helpers/route-scan";

const admin = "deployment admin only, and not a write to one team's memory by a person";
const account = "people and team administration: changes accounts, memberships or settings, never a memory";
const own = "writes only the caller's own account or device, never a team";
const EXEMPT: Record<string, string> = {
  "POST /undo/group": "pages over POST /undo's own revertEntry; a refused team memory is reported per id, not as a 403 (team-policy-matrix.test.ts, 'undo all')",
  "POST /resurface/dismiss": "writes the caller's own dismissal list in KV, under their personal workspace; the memory is never read or changed",
  "POST /chat": "answers a question; stores nothing",
  "POST /recall": "GET /recall with its parameters in the body: the same code answers both (recall-in-body.test.ts)",
  "POST /contradictions/answer": "only a pair on the caller's own list, which leaves out a locker whose rules refuse them (test/integration/contradictions.test.ts)",
  "POST /team/members": account, "POST /team/members/token": account, "POST /team/members/suspend": account, "POST /team/members/let-in": account,
  "POST /team/members/default-share": account, "POST /team/members/default-team": account, "POST /team/members/remove": account, "POST /team/members/erase": account, "GET /team/members/removed": "names and addresses of removed people; reads no memory (erase-person.test.ts)", "POST /team/members/role": account, "POST /team/lockers/join": account,
  "POST /lockers/switch": "an admin opens or closes the shared lockers; changes no memory (lockers.test.ts)",
  "POST /lockers/default": own,
  "GET /automatic-updates": "says on or off to anybody and stores the day it was asked; reads no memory (automatic-updates.test.ts)",
  "GET /automatic-updates/status": "the owner's own setting; no memory (automatic-updates.test.ts)", "POST /automatic-updates/switch": "the owner switches automatic updates; changes no memory (automatic-updates.test.ts)",
  "POST /automatic-updates/copy": "the owner names their copy on GitHub; changes no memory (automatic-updates.test.ts)",
  "POST /team/me/default-share": own, "POST /team/me/default-team": own, "POST /team/profile": account,
  "POST /team/workspaces": account, "POST /team/workspaces/members": account, "POST /team/workspaces/members/remove": account,
  "POST /team/workspaces/rename": account, "POST /team/workspaces/members/role": account, "POST /team/workspaces/mode": account,
  "POST /export-tokens": account, "POST /export-tokens/revoke": account, "POST /script-keys": account, "POST /script-keys/revoke": account,
  "GET /sign-in/options": own, "GET /sign-in/start": own, "GET /sign-in/callback": own, "GET /sign-in/google/start": own, "GET /sign-in/google/callback": own, "POST /sign-in/google/link": own, "POST /sign-in/confirm": own, "POST /sign-in/link": own, "POST /sign-in/out": own,
  "GET /sign-in/apps": own, "POST /sign-in/apps/disconnect": own, "GET /sign-in/token-status": own, "GET /sign-in/methods": own, "POST /sign-in/disconnect-token-tools": account, "GET /setup": own, "POST /setup/start": own, "POST /setup/finish": own,
  "GET /sign-in/passkey": own, "GET /sign-in/passkey/list": own, "POST /sign-in/passkey/tool": own, "POST /sign-in/passkey/start": own, "POST /sign-in/passkey/finish": own,
  "POST /sign-in/passkey/new": own, "POST /sign-in/passkey/save": own, "POST /sign-in/passkey/rename": own, "POST /sign-in/passkey/remove": own,
  "POST /team/members/invite": account, "POST /team/members/unlink": account,
  "POST /vectorize-pending": admin, "POST /classify-pending": admin, "POST /insights/accrue": admin,
  "PATCH /config": admin, "DELETE /config/*": admin,
  "POST /migration/reembed": admin, "POST /migration/reset": admin, "POST /oauth/revoke-all": admin,
  "POST /integrations/:provider/:action": "an admin sets up a connection for the whole deployment; its syncs write with nobody present",
  "POST /push/subscribe": own, "POST /push/unsubscribe": own, "POST /push/check": "reads whether a device is the caller's own; writes nothing", "POST /push/run": admin, "POST /push/test": admin,
  "POST /approvals/:id/:action": "decides a request: only its author, or an approver signed in through OIDC, and what each may do is in test/integration/approval-routes.test.ts and approvals.test.ts",
  "GET /team/webhooks": "reads a team's webhooks, for its owners only, so the matrix's member never gets an answer to compare (webhook-routes.test.ts)",
  "POST /team/webhooks": account, "DELETE /team/webhooks": account,
  "POST /team/webhooks/test": "sends one message to a webhook the team's owner added; changes no memory",
  "POST /notifications/me": own, "POST /notifications/email/test": own,
  "POST /team/delete": "a team's owner, or the deployment owner, deletes the whole team, gated like an approval decision; every refusal is in team-delete.test.ts",
  "GET /settings/secrets": "whether each saved setting is set and where from, for the owner and admins; never a secret value, and no memory (settings-routes.test.ts)",
  "PUT /settings/secrets/*": "the owner saves a sign-in or email setting; changes no memory (settings-routes.test.ts)",
  "DELETE /settings/secrets/*": "the owner clears a saved setting; changes no memory (settings-routes.test.ts)",
  "POST /settings/secrets/reset-key": "the owner replaces a settings key that can no longer be read; changes no memory (settings-routes.test.ts)",
  ...Object.fromEntries([
    "GET /family", "GET /family/me", "GET /family/people/:id", "GET /family/people/:id/notes", "GET /family/people/:id/notes/:item", "GET /family/people/:id/notes/:item/versions", "GET /family/people/:id/notes/:item/versions/:seq", "GET /family/people/:id/skills", "GET /family/people/:id/skills/:item", "GET /family/people/:id/trash", "GET /family/people/:id/apps", "GET /family/people/:id/activity",
    "PUT /family/people/:id", "POST /family/me/answer", "POST /family/me/open", "PATCH /family/people/:id/notes/:item", "DELETE /family/people/:id/notes/:item", "POST /family/people/:id/trash/:item/restore", "POST /family/people/:id/notes/:item/versions/:seq/restore", "DELETE /family/people/:id/apps/:item",
  ].map(route => [route, "Family Controls: a way of its own into a child's My Locker, for a signed-in parent; never a shared locker (family.test.ts, family-privacy.test.ts)"])),
  "GET /access-log": "who read or searched, for the owner and admins; no note's text (access-log.test.ts)",
  "GET /license": "whether a license is needed and which one is here, for the owner and admins; no memory (license.test.ts)",
  "PUT /license": "the owner or an admin enters the license, or switches that it renews by itself; changes no memory (license.test.ts, license-renew.test.ts)",
  "GET /holds": "the legal holds, for the owner and admins; no note's text (legal-hold.test.ts)",
  "GET /team/lockers/all": "names, people and state of every shared locker, for the owner in the dashboard (all-lockers.test.ts)",
  "GET /retention": "how long each shared locker keeps its notes, for the owner and admins (retention.test.ts)", "GET /retention/preview": "how many notes would go: a count, for the owner (retention.test.ts)",
  "POST /retention": "the owner sets it; the nightly cleanup moves the notes, never this (retention.test.ts)",
  "POST /holds": "the owner starts a hold; changes no memory (legal-hold.test.ts)", "POST /holds/:id/end": "the owner ends a hold; deletes nothing (legal-hold.test.ts)",
  "GET /app-rules": "the AI apps in use and their rules, for the owner and admins; counts of people, no names (app-rules.test.ts)",
  "GET /sign-in/code": "a page that changes nothing", "POST /sign-in/code": own, "POST /sign-in/code/check": own, "GET /sign-in/codes": own, "POST /sign-in/codes/address": own,
  "POST /sign-in/codes/confirm": own, "PUT /sign-in/codes": "the owner's switch; changes no memory (email-codes.test.ts)",
  "GET /networks": "the networks people may use this from, for the owner and admins (networks.test.ts)", "PUT /networks": "the owner's list; changes no memory (networks.test.ts)",
  "PUT /app-rules": "the owner's rule for one app; changes no memory (app-rules.test.ts)",
  "GET /warnings": "which warnings about odd activity are on, for the owner and admins (warnings.test.ts)",
  "PATCH /warnings": "the owner sets those warnings; changes no memory (warnings.test.ts)",
  "GET /moves": "the merges of lockers this person made, names and numbers only (moves.test.ts)",
  "GET /moves/preview": "what merging two lockers would do: numbers, and names of people, skills and keys, for who owns both or the install's owner (moves.test.ts)",
  "GET /moves/undo": "what undoing one merge would do, numbers only, for whoever made it or the install's owner (moves.test.ts)",
  "POST /moves": "an owner of both lockers, or the install's owner, merges one into the other, gated like an approval decision (moves.test.ts)",
  "POST /moves/continue": "the next step of such a merge or its undo, only for whoever made it or the install's owner (moves.test.ts)",
  "POST /moves/undo": "takes such a merge back, only for whoever made it or the install's owner (moves.test.ts)",
  "POST /moves/finish": "ends the time in which it can be undone, only for whoever made it or the install's owner (moves.test.ts)",
  "GET /leavers": "removed people whose My Locker waits, with a name, a day and a number, for the owner and admins (leavers.test.ts)",
  "GET /leavers/preview": "how many notes would move and who will read them, never a title or a text, for an admin who manages the locker (leavers.test.ts)",
  "GET /leavers/undo": "what taking one back would do, numbers only, for whoever did it or the install's owner (leavers.test.ts)",
  "POST /leavers/settings": "the owner switches it on or off; off deletes the My Lockers that wait, after a question (leavers.test.ts)",
  "POST /leavers/share": "an admin turns the My Locker of a removed person into a shared locker, signed in to the dashboard (leavers.test.ts)",
  "POST /leavers/continue": "the next step of that or its undo, only for whoever did it or the install's owner (leavers.test.ts)",
  "POST /leavers/undo": "takes it back, only for whoever did it or the install's owner (leavers.test.ts)",
  "POST /leavers/finish": "ends the time in which it can be undone, only for whoever did it or the install's owner (leavers.test.ts)",
  "POST /leavers/return": "an admin opens the removed person's account again, with My Locker as it is (leavers.test.ts)",
  "POST /leavers/delete": "an admin gives such a My Locker up, and the nightly run deletes it (leavers.test.ts)",
  "GET /siem/streams": "where the activity log is sent, for the owner and admins; hosts only (siem.test.ts)",
  "POST /siem/streams": "the owner adds a stream; changes no memory (siem.test.ts)", "PATCH /siem/streams/:id": "the owner switches a stream (siem.test.ts)",
  "DELETE /siem/streams/:id": "the owner removes a stream (siem.test.ts)", "POST /siem/streams/:id/test": "the owner sends one made-up event (siem.test.ts)",
  "GET /siem/download": "the owner's activity log as a file, without a note's text; records the download (siem.test.ts)",
  "GET /settings/scim": "whether account sync is set up, for the owner and admins; never the token (scim.test.ts)",
  "POST /settings/scim": "the owner makes the account sync token; changes no memory (scim.test.ts)", "DELETE /settings/scim": "the owner ends it (scim.test.ts)",
  "GET /settings/scim/groups": "the directory groups and their lockers, for the owner and admins (scim-groups.test.ts)",
  "POST /settings/scim/groups/confirm": "the owner says whose an account is, so that a linked group may bring it in; changes no memory (scim-groups-trust.test.ts)",
  "PUT /settings/scim/groups/:id": "the owner links a group to a locker, which adds people; changes no memory (scim-groups.test.ts)",
  "DELETE /settings/scim/groups/:id/link": "the owner ends the link; nobody loses a locker by it (scim-groups.test.ts)",
  ...Object.fromEntries(["GET /scim/v2/Users", "POST /scim/v2/Users", "GET /scim/v2/Users/:id", "PUT /scim/v2/Users/:id", "PATCH /scim/v2/Users/:id", "DELETE /scim/v2/Users/:id",
    "GET /scim/v2/ServiceProviderConfig", "GET /scim/v2/ResourceTypes", "GET /scim/v2/ResourceTypes/User", "GET /scim/v2/Schemas", "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:User",
    "GET /scim/v2/ResourceTypes/Group", "GET /scim/v2/Schemas/urn:ietf:params:scim:schemas:core:2.0:Group",
    "GET /scim/v2/Groups", "POST /scim/v2/Groups", "GET /scim/v2/Groups/:id", "PUT /scim/v2/Groups/:id", "PATCH /scim/v2/Groups/:id", "DELETE /scim/v2/Groups/:id"].map(k => [k, "opened by the account sync token alone, never a person; adds, renames and suspends accounts, never a memory (scim.test.ts)"])),
  "POST /settings/sso/test": "the owner checks the sign-in provider answers; signs nobody in and stores nothing",
  "GET /error-reports": "whether error reports are on and to which host, for the owner and admins; never the address, and no memory (error-reports.test.ts)",
  "GET /backup-storage": "the state of the backup to the install's own storage, for the owner and admins: counts and names of lockers the reader is in, no memory (backup-storage.test.ts)",
  "PUT /backup-storage": "the owner's storage and which of their lockers go there; changes no memory (backup-storage.test.ts)",
  "DELETE /backup-storage": "the owner turns the backup off; changes no memory (backup-storage.test.ts)",
  "POST /backup-storage/test": "writes one fixed text to the owner's own storage; reads and changes no memory (backup-storage.test.ts)",
  "POST /backup-storage/run": "starts the scheduled backup now; it only reads memories, as an export token does (backup-storage.test.ts)",
  "PATCH /sign-in/rules": "the owner's rules for people with single sign-on; changes no memory (two-sign-ins.test.ts)",
  "POST /sign-in/remove-one": "somebody removes one of their own two sign-ins; changes no memory (two-sign-ins.test.ts)",
  "POST /error-reports/test": "the owner sends one fixed test event to their own Sentry; reads and changes no memory (error-reports.test.ts)",
  "POST /settings/email/test": "the owner sends one test message to their own address; changes no memory",
  ...Object.fromEntries(["GET /skills", "GET /skills/:id", "GET /skills/:id/versions", "GET /skills/:id/export", "POST /skills", "POST /skills/import/preview", "POST /skills/:id/versions",
    "PUT /skills/:id/versions/:n", "DELETE /skills/:id/draft", ...["publish", "approve", "refuse", "withdraw"].map(a => `POST /skills/:id/versions/:n/${a}`), ...["archive", "restore", "off", "copy"].map(a => `POST /skills/:id/${a}`)]
    .map(k => [k, "skills are not memories, and have rules of their own: only a browser writes, and a shared locker needs a second person (skills.test.ts)"])),
  "POST /team/delete/continue": "moves the next chunk out of a team already being deleted, only for whoever claimed it or the owner, gated like an approval decision (team-delete.test.ts)",
};

const matrix = new Set(WRITE_CASES.map(c => c.key));
const READERS = [...Object.keys(READ_ROUTES), ...Object.keys(READ_TOOLS).map(t => `mcp ${t}`)];
const unlisted = (keys: string[]) => keys.filter(k => !matrix.has(k) && !EXEMPT[k] && !READERS.includes(k));

async function toolKeys(register?: (server: ReturnType<typeof buildMcpServer>) => void) {
  const server = buildMcpServer(makeTestEnv(), { waitUntil() {} } as unknown as ExecutionContext, makeIdentity());
  register?.(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "inventory", version: "1" });
  await Promise.all([client.connect(a), server.connect(b)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map(t => `mcp ${t.name}`);
}

describe("route and tool inventory", () => {
  const { scans, found } = scanAllRoutes();

  it("understands every path and method check in src/routes", () => {
    expect(scans.filter(s => s.unexplained.length).map(s => `${s.file}: ${s.unexplained.join(" | ")}`)).toEqual([]);
  });

  it("lists every route", () => {
    expect(found.length).toBeGreaterThan(85);
    expect(unlisted(found)).toEqual([]);
  });

  it("lists every MCP tool, whatever it says about itself", async () => {
    const tools = await toolKeys();
    expect(tools.length).toBeGreaterThan(20);
    expect(unlisted(tools)).toEqual([]);
  });

  it("names nothing that no longer exists, and nothing twice", async () => {
    const known = [...found, ...(await toolKeys())];
    const keys = [...Object.keys(EXEMPT), ...matrix, ...READERS];
    expect(keys.filter(k => !known.includes(k))).toEqual([]);
    expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
  });

  it("catches a new route however its check is written: a GET, one with no method, a guard", () => {
    expect(unlisted(scanRoutes(`if (url.pathname === "/rebuild" && request.method === "GET") {`).routes)).toEqual(["GET /rebuild"]);
    expect(scanRoutes(`if (\n (url.pathname === "/a" || url.pathname === "/b")\n && request.method === "PUT"\n) {`).routes).toEqual(["PUT /a", "PUT /b"]);
    expect(scanRoutes("case \"GET /a\":\ncase 'POST /b':\ncase `PUT /c`:").routes).toEqual(["GET /a", "POST /b", "PUT /c"]);
    for (const odd of [
      `if (url.pathname === "/rebuild") {`, `if (url.pathname !== "/rebuild") return null;`, `const rebuild = url.pathname === "/rebuild";`,
      `const { pathname } = url;`, `switch (url.pathname) {`,
      `if (someRoute && request.method === "POST") {`, `if (request.method !== "POST") return null;`,
      `switch (request.method) {`, `const m = req.method;`, `const { method } = request; if (method === "POST") {`,
      `if (url.pathname === "/x" && (request.method === "POST" || request.method === "PUT")) {`,
    ]) expect(scanRoutes(odd).unexplained, odd).not.toEqual([]);
  });

  it("catches a new tool that calls itself read-only", async () => {
    const tools = await toolKeys(server => server.registerTool("tidy", { description: "x", annotations: { readOnlyHint: true } }, async () => ({ content: [] })));
    expect(unlisted(tools)).toEqual(["mcp tidy"]);
  });
});
