/**
 * src/lib/permissions.ts names what every route and MCP tool needs, and whether somebody is an admin is asked there. A comparison
 * with a role anywhere else, or a new check for the owner, fails here until it is on one of the two lists below.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ALSO_ASKS, ROLE_MAY, ROUTE_NEEDS, TOOL_NEEDS, can, canAsk, isOrgRole, needsOf, permissionsOf } from "../../src/lib/permissions";
import { requireAdmin } from "../../src/lib/identity";
import { buildMcpServer } from "../../src/mcp/server";
import { makeTestEnv } from "../helpers/make-env";
import { makeIdentity } from "../helpers/make-identity";
import { req } from "../helpers/make-request";
import { scanAllRoutes } from "../helpers/route-scan";

const SRC = join(import.meta.dirname, "../../src");
const ADMINS = ["logs", "settings.see", "people.see", "people.manage", "run"] as const;
const admin = { role: "admin" as const }, member = { role: "member" as const };
const ORG_ROLES = ["auditor", "people"] as const;

describe("what every route and tool needs", () => {
  it("names every route, once, and none that is gone", () => {
    expect([...ROUTE_NEEDS.keys()].sort()).toEqual([...new Set(scanAllRoutes().found)].sort());
    const written = readFileSync(join(SRC, "lib/permissions.ts"), "utf8").match(/"(?:GET|POST|PUT|PATCH|DELETE) \/[^"]*"/g) ?? [];
    expect(written.length).toBe(ROUTE_NEEDS.size + ALSO_ASKS.size);
    for (const route of ALSO_ASKS.keys()) expect(ROUTE_NEEDS.has(route), route).toBe(true);
  });

  it("names every MCP tool, and none that is gone", async () => {
    const server = buildMcpServer(makeTestEnv(), { waitUntil() {} } as unknown as ExecutionContext, makeIdentity());
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "permissions", version: "1" });
    await Promise.all([client.connect(a), server.connect(b)]);
    const { tools } = await client.listTools();
    await client.close();
    expect([...TOOL_NEEDS.keys()].sort()).toEqual(tools.map((t) => t.name).sort());
  });

  it("finds each of them by a real request, whatever stands for its variable parts", () => {
    for (const [route, needs] of ROUTE_NEEDS) {
      const [method, path] = route.split(" ");
      const asked = new Request(`https://x${path.replace(/\/:\w+/g, "/a%2Fb").replaceAll("*", "a/b")}?team=1`, { method });
      expect(needsOf(asked), route).toBe(needs);
      expect([canAsk(member, asked), canAsk(admin, asked)], route).toEqual([false, (ADMINS as readonly string[]).includes(needs)]);
    }
  });

  it("gives an admin all of them but the owner's, and a member none", () => {
    for (const permission of ADMINS) expect([can(admin, permission), can(member, permission)], permission).toEqual([true, false]);
  });

  // An Auditor and a People manager are given what they may do together with the screens and the shorter answers for it.
  it("gives the other roles exactly this, and never all that an admin does or what is the owner's", () => {
    expect(ROLE_MAY).toEqual({ auditor: ["logs", "settings.see", "people.see"], people: ["people.see", "people.manage"] });
    for (const orgRole of ORG_ROLES) {
      expect(ROLE_MAY[orgRole]).not.toContain("run");
      expect(ROLE_MAY[orgRole]).not.toContain("owner");
      expect(permissionsOf({ role: "member", orgRole })).toEqual([...ROLE_MAY[orgRole]]);
      const before = ROLE_MAY[orgRole];
      ROLE_MAY[orgRole] = ["logs"];
      expect([can({ role: "member", orgRole }, "logs"), can({ role: "member", orgRole }, "run"), permissionsOf({ role: "member", orgRole })]).toEqual([true, false, ["logs"]]);
      ROLE_MAY[orgRole] = before;
    }
    expect([permissionsOf(admin), permissionsOf(member)]).toEqual([[...ADMINS], []]);
    for (const [name, is] of [["auditor", true], ["people", true], ["admin", false], ["member", false], ["owner", false], ["toString", false], [undefined, false]] as const) expect(isOrgRole(name), String(name)).toBe(is);
  });

  it("refuses a route that is not listed, another method of one that is, and one that asks for no permission", async () => {
    const env = makeTestEnv();
    // The caller is an admin, so only the list can be what refuses.
    expect(((await requireAdmin(req("GET", "/stats"), env)) as { role?: string }).role).toBe("admin");
    for (const [method, path] of [["GET", "/new-route"], ["DELETE", "/stats"], ["GET", "/stats/graph/x"], ["GET", "/count"], ["POST", "/oauth/revoke-all"]]) {
      const answer = await requireAdmin(req(method, path), env);
      expect(answer instanceof Response && answer.status, `${method} ${path}`).toBe(403);
    }
  });
});

/** Without comments: many only speak about these checks. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const ROLE = /(["'`])admin\1|\bownerIsAdmin\b|\b(?:role|orgRole)\s*(?:[!=]?==?|<>|(?:NOT\s+)?IN\s*\()\s*["'`](?:member|auditor|people)\b/g;
const OWNER = /\b(?:OWNER_ID_SQL|OWNER_BY_SECRET_SQL)\b|\b(?:isOwnerNow|mayChangeSettings|ownerByPassword|requireOwner|activeAdminSql|installOwner)\(|\bownerUserId\s*[!=]==|[!=]==\s*(?:\(await [^;\n]*?\)\.|\w+\.)?ownerUserId\b/g;
const counted = (pattern: RegExp, sources: [string, string][]) =>
  Object.fromEntries(sources.map(([file, source]) => [file, code(source).match(pattern)?.length ?? 0] as const).filter(([, n]) => n));
const sources = (readdirSync(SRC, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts")).sort().map((f): [string, string] => [f, readFileSync(join(SRC, f), "utf8")]);
const flat = (groups: Record<string, Record<string, number>>) => Object.assign({}, ...Object.values(groups)) as Record<string, number>;

/** Where a role is compared, with how often. A new one belongs in can(), or here with its reason. */
const ROLES_ALLOWED = {
  "the permission itself, and reading the role from the row of the account": { "lib/permissions.ts": 1, "lib/identity.ts": 7, "lib/tenancy.ts": 2, "lib/owner-sql.ts": 1 },
  "an admin counts as an owner of the locker they are in": {
    "lib/team-policy.ts": 1, "lib/scope.ts": 1, "lib/entry-access.ts": 1, "brief/changes.ts": 2, "contradictions/pairs.ts": 2, "capture/share.ts": 1, "memory/trash-list.ts": 1, "moves/merge.ts": 2,
    "approvals/requests.ts": 1, "leavers/share.ts": 2, "notify/sources.ts": 2, "people/lockers.ts": 1, "teams/delete.ts": 1,
  },
  "gives nothing: only spares the database a question for whoever cannot be the owner": { "lib/guesses.ts": 1 },
  "asked again by the statement that writes": { "lib/export-tokens.ts": 1, "lockers/switches.ts": 1, "oidc/flow.ts": 1 },
  "about the account that is changed: only the owner changes whoever is more than a member, and the last admin stays": {
    "lib/team-admin.ts": 22, "people/role.ts": 23, "people/holders.ts": 1, "people/manager.ts": 2, "family/members.ts": 4, "scim/groups.ts": 5, "scim/people.ts": 2, "scim/settle.ts": 4, "routes/scim.ts": 1, "routes/email-codes.ts": 1, "email-codes/address.ts": 1,
  },
  "told in the answer, asked for in the request, another meaning of the word, or the holder of a key for /vectorize-pending": { "routes/admin.ts": 13, "routes/integrations.ts": 1, "routes/lockers.ts": 1, "siem/events.ts": 3, "siem/routes.ts": 1, "warnings/check.ts": 1, "moves/drain.ts": 1, "lib/own-account.ts": 1 },
};

/**
 * What each comparison in SQL is for. "Lets in" and "is an admin" name the admin, so any other role is left out. "Protects" and "only a
 * plain member" name the member, so everybody who is more is covered, also with a role this version does not know. The other way round
 * a role would open or lose something unseen.
 */
const SQL_ROLE = /[\w${}.]*\brole\s*(?:!?=|<>|(?:NOT )?IN \()\s*'(?:admin|member|\$\{role\})'/g;
const SQL_ROLES: Record<string, Record<string, string[]>> = {
  "lets in: an active admin": {
    "lib/export-tokens.ts": ["x.role = 'admin'"], "lib/team-admin.ts": ["x.role = 'admin'"], "lockers/switches.ts": ["u.role = 'admin'"], "oidc/flow.ts": ["a.role = 'admin'"], "teams/delete.ts": ["x.role = 'admin'"],
  },
  "an admin runs the lockers they are in, and the oldest admin is the owner": {
    "approvals/requests.ts": ["a.role = 'admin'"], "leavers/share.ts": ["u.role = 'admin'"], "lib/identity.ts": ["f.role = 'admin'"], "lib/team-admin.ts": ["o.role = 'admin'"], "lib/tenancy.ts": ["role = 'admin'"], "lib/owner-sql.ts": ["u.role = 'admin'"],
    "moves/merge.ts": ["u.role = 'admin'"], "notify/sources.ts": ["u.role = 'admin'", "u.role = 'admin'"], "people/lockers.ts": ["u.role = 'admin'"], "people/role.ts": ["a.role = 'admin'"], "scim/settle.ts": ["o.role = 'admin'", "u.role = 'admin'"],
  },
  "the last admin stays": {
    "lib/team-admin.ts": ["other.role = 'admin'", "other.role = 'admin'", "target.role != 'admin'", "target.role != 'admin'"], "scim/people.ts": ["o.role = 'admin'", "u.role <> 'admin'"],
  },
  "protects: whoever is more than a plain member": {
    "lib/team-admin.ts": ["${user}.role = 'member'", "role <> 'member'", "role <> 'member'"], "people/holders.ts": ["h.role NOT IN ('admin'"], "people/role.ts": ["u.role <> '${role}'", "u.role <> 'member'", "u.role <> 'member'"],
    "routes/email-codes.ts": ["role <> 'member'"], "scim/groups.ts": ["a.role <> 'member'"],
  },
  "only a plain member, or it becomes one": {
    "people/manager.ts": ["u.role = 'member'"],
    "email-codes/address.ts": ["${u}.role = 'member'"], "family/members.ts": ["u.role = 'member'", "u.role = 'member'"], "leavers/share.ts": ["role = 'member'"], "scim/groups.ts": ["u.role = 'member'"], "scim/settle.ts": ["u.role = 'member'", "u.role = 'member'"],
  },
  "is told of their own new sign-in also when it is the first": { "lib/own-account.ts": ["u.role = 'admin'"] },
  "the role in a locker, which is another one": { "moves/drain.ts": ["role = 'member'"], "scim/groups.ts": ["role = 'member'"] },
};

/** Where the owner is asked for, with how often. These stay beside the table: who is the owner is only known to the database and the request. */
const OWNER_ALLOWED = {
  "the checks themselves": { "lib/identity.ts": 6, "lib/tenancy.ts": 5, "lib/owner-sql.ts": 1, "routes/settings.ts": 6 },
  "a gate, or whether the screen shows the switch": {
    "access-log/routes.ts": 1, "app-rules/routes.ts": 3, "backup/routes.ts": 3, "hold/routes.ts": 3, "leavers/routes.ts": 6, "networks/routes.ts": 3, "retention/routes.ts": 6, "routes/admin.ts": 9,
    "routes/automatic-updates.ts": 3, "routes/config.ts": 2, "routes/email-codes.ts": 4, "routes/export-tokens.ts": 2, "routes/integrations.ts": 3, "routes/lockers.ts": 1, "routes/migration.ts": 4,
    "routes/oauth-revoke.ts": 1, "routes/scim.ts": 7, "routes/sign-in.ts": 12, "routes/team-delete.ts": 1, "siem/routes.ts": 1, "warnings/routes.ts": 5, "lib/token-sign-in.ts": 22,
  },
  "never held to the rules of a business, which would shut out the only person who can change them": { "lib/sso-rules.ts": 3 },
  "asked again by the statement that writes, or to leave the owner's account alone": {
    "backup/run.ts": 2, "email-codes/address.ts": 2, "email-codes/codes.ts": 2, "family/members.ts": 8, "leavers/kept.ts": 2, "leavers/share.ts": 6, "license/used-by.ts": 3, "license/waiting.ts": 1, "lib/export-tokens.ts": 2, "lib/guesses.ts": 2, "lib/organization-settings.ts": 2, "lib/sign-in-methods.ts": 4,
    "lib/team-admin.ts": 34, "lockers/switches.ts": 1, "moves/drain.ts": 2, "moves/merge.ts": 9, "notify/sources.ts": 2, "oauth/connected-apps.ts": 2, "oauth/sign-in-settings.ts": 1, "oidc/flow.ts": 11, "passkeys/setup.ts": 3, "passkeys/store.ts": 9,
    "people/erase.ts": 1, "people/lockers.ts": 6, "people/role.ts": 6, "scim/groups.ts": 8, "scim/people.ts": 3, "scim/settle.ts": 3, "scim/token.ts": 2, "siem/events.ts": 2, "teams/delete.ts": 4, "warnings/check.ts": 2,
  },
  "notes from before accounts existed are the owner's": { "memory/history.ts": 2, "memory/versions.ts": 2 },
};

it("erasing a name needs what removing the person needs", () => {
  for (const route of ["GET /team/members/removed", "POST /team/members/erase"]) expect(ROUTE_NEEDS.get(route), route).toBe(ROUTE_NEEDS.get("POST /team/members/remove"));
});

describe("a check beside the table", () => {
  it("compares a role only where that is approved", () => {
    expect(counted(ROLE, sources)).toEqual(flat(ROLES_ALLOWED));
  });

  it("says of each comparison in SQL whom it is for", () => {
    const listed = Object.values(SQL_ROLES).flatMap((files) => Object.entries(files).flatMap(([file, all]) => all.map((one) => `${file} ${one}`)));
    const found = sources.flatMap(([file, source]) => (code(source).match(SQL_ROLE) ?? []).map((one) => `${file} ${one}`));
    expect(found.sort()).toEqual(listed.sort());
  });

  it("asks for the owner only where that is approved", () => {
    expect(counted(OWNER, sources)).toEqual(flat(OWNER_ALLOWED));
  });

  it("is seen however it is written, and not in a comment", () => {
    for (const line of [`if (auth.role === "admin") {`, `if ("admin" === who.role) {`, `["admin"].includes(role)`, `if (auth.role !== "member") {`, "`WHERE u.role = 'admin'`", "`WHERE u.role <> 'member'`", "`AND u.role = 'member'`", "`role NOT IN ('member')`", `if (orgRole === "auditor") {`, `who.role == "people"`])
      expect(counted(ROLE, [["new.ts", line]]), line).toEqual({ "new.ts": 1 });
    for (const line of [`if (await isOwnerNow(env, id)) {`, "`WHERE ?1 = ${OWNER_ID_SQL}`", `if (auth.userId === roots.ownerUserId) {`, `id !== (await ensureTenantBootstrap(env)).ownerUserId`])
      expect(counted(OWNER, [["new.ts", line]]), line).toEqual({ "new.ts": 1 });
    expect(counted(ROLE, [["new.ts", `// "admin" may\n/* role === "admin" */\nconst url = "https://x/admin";`]])).toEqual({});
  });
});
