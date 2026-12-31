/** Every route in src/routes, src/skills/routes.ts, src/sentry/routes.ts, src/siem/routes.ts, src/access-log/routes.ts, src/hold/routes.ts, src/retention/routes.ts, src/moves/routes.ts, src/leavers/routes.ts, src/app-rules/routes.ts, src/networks/routes.ts, src/backup/routes.ts, src/warnings/routes.ts, src/license/routes.ts, src/family/routes.ts, src/people/role.ts, src/people/lockers.ts and src/people/erase.ts, read from the source. For write-route-inventory.test.ts and the walk in script-keys.test.ts. */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROUTES = join(import.meta.dirname, "../../src/routes");

/** Conditions that match a path through a variable. A new one fails the scan until it is named here. */
const PATH_VARIABLES: Record<string, string> = {
  isCollection: "/projects", item: "/projects/:slug", integrationRoute: "/integrations/:provider/:action", decision: "/approvals/:id/:action", ending: "/holds/:id/end",
};
/** Lines about a path or method that are not themselves an `if (path && method)` route check. Exact text: anything else is reported. */
const UNDERSTOOD = [
  `const isCollection = url.pathname === "/projects";`, `const item = PROJECT_PATH.exec(url.pathname);`,
  String.raw`const integrationRoute = url.pathname.match(/^\/integrations\/([a-z0-9-]+)\/(start|connect|sync|disconnect|layer|move)$/);`,
  String.raw`const decision = url.pathname.match(/^\/approvals\/([^/]+)\/(approve|reject|withdraw|dismiss)$/);`,
  `const removing = url.pathname.endsWith("/remove");`, `const key = decodeURIComponent(url.pathname.slice("/config/".length));`,
  `request.method === "OPTIONS"`,
  // The setting a PUT or DELETE /settings/secrets/* names; anything not on the list is refused by name.
  `const name = url.pathname.slice(PREFIX.length);`,
  // The browser sign-in page for AI clients, before any account is known.
  `if (url.pathname === "/oauth/authorize") {`,
  // GET /brief and the capsule routes, written as early returns: listed in ELSEWHERE.
  `if (url.pathname !== "/brief" || request.method !== "GET") return null;`,
  `if (url.pathname !== "/export-tokens" && url.pathname !== "/export-tokens/revoke") return null;`,
  `if (url.pathname !== "/script-keys" && url.pathname !== "/script-keys/revoke") return null;`,
  // The sign-in routes are one switch over "METHOD /path": its cases are read below.
  "const route = `${request.method} ${url.pathname}`;",
  // Account sync, the same way: its token is checked before the switch, and one path carries an id.
  String.raw`const item = /^\/scim\/v2\/(Users|Groups)\/([^/]+)$/.exec(url.pathname);`, "const route = `${request.method} ${item ? `/scim/v2/${item[1]}/:id` : url.pathname}`;",
  // The owner's side of directory groups, the same way.
  String.raw`const part = /^\/settings\/scim\/groups\/(?!confirm$)([^/]+)(\/link)?$/.exec(url.pathname);`, 'const route = `${request.method} ${part ? `/settings/scim/groups/:id${part[2] ?? ""}` : url.pathname}`;',
  String.raw`if (/^\/settings\/scim\/groups(\/|$)/.test(url.pathname)) return answerGroupSettings(request, url, env, ctx);`,
  `if (url.pathname.startsWith("/scim/v2/")) {`,
  // Skills: the same switch. Everything but a GET is refused to whoever is not in a browser, before the switch.
  `if (url.pathname !== "/skills" && !url.pathname.startsWith("/skills/")) return null;`, `if (request.method !== "GET") assertBrowser(identity);`,
  `const version = VERSION_PATH.exec(url.pathname);`,
  `const [, id = "", rest = ""] = version ?? (url.pathname === "/skills/import/preview" ? [] : SKILL_PATH.exec(url.pathname)) ?? [];`,
  'const route = `${request.method} ${version ? `/skills/:id/versions/:n${version[3] ?? ""}` : id ? `/skills/:id${rest}` : url.pathname}`;',
  // The activity log to a SIEM: the same switch.
  `if (!url.pathname.startsWith("/siem/")) return null;`, `const [, id = "", rest = ""] = STREAM_PATH.exec(url.pathname) ?? [];`, 'const route = `${request.method} ${id ? `/siem/streams/:id${rest}` : url.pathname}`;',
  `const ending = END_PATH.exec(url.pathname);`,
  // The rules for AI apps: the same switch.
  `if (url.pathname !== "/app-rules") return null;`,
  // Merging lockers: the same switch.
  `if (url.pathname !== "/moves" && !url.pathname.startsWith("/moves/")) return null;`, "switch (`${request.method} ${url.pathname}`) {",
  // The My Locker of removed people: the same switch, over the same words kept in a name.
  `if (url.pathname !== "/leavers" && !url.pathname.startsWith("/leavers/")) return null;`, "const route = `${request.method} ${url.pathname}`;",
  // The allowed networks: the same switch, and before it the check on the sign-in steps, which are routes of other files.
  `if (url.pathname !== "/networks") return null;`, "const step = `${request.method} ${url.pathname}`;",
  // Family Controls: the same switch, over a path that names a person.
  `if (url.pathname !== "/family" && !url.pathname.startsWith("/family/")) return null;`, `const [, rawId, part, rawItem, rest = "", seq = ""] = PERSON_PATH.exec(url.pathname) ?? [];`,
  'const route = `${request.method} ${rawId ? `/family/people/:id${part ? `/${part}` : ""}${rawItem ? "/:item" : ""}${rest.replace(/\\d+/, ":seq")}` : url.pathname}`;',
  // An early return before the switch, so other paths do not pay for reading the saved settings.
  `if (!url.pathname.startsWith("/sign-in/") && !url.pathname.startsWith("/team/members/")) return null;`, `if (!url.pathname.startsWith("/sign-in/passkey")) return null;`, `if (!url.pathname.startsWith("/sign-in/code")) return null;`, `if (!url.pathname.startsWith("/setup")) return null;`, `const inviting = url.pathname.endsWith("/invite");`,
  `function parseTarget(pathname: string)`, `if (pathname === CORE_PATH)`, `if (!pathname.startsWith(PROJECT_PATH_PREFIX))`,
  `pathname.slice(PROJECT_PATH_PREFIX.length)`, `parseTarget(url.pathname)`,
  `if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();`,
  `if (request.method !== "HEAD") return response;`, `request.method === "HEAD" ? null : built.bodyText`,
];
const ELSEWHERE = ["GET /brief", "GET /prompt-capsules/*"];

/** Every route in one file, plus any line about a path or method this scan cannot explain. */
export function scanRoutes(source: string): { routes: string[]; unexplained: string[] } {
  const code = source.split("\n").filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  const routes: string[] = [];
  let rest = code;
  for (const m of code.matchAll(/\bif \(((?:[^(){}]|\([^()]*\))*?request\.method === "(\w+)"(?:[^(){}]|\([^()]*\))*)\)\s*\{/g)) {
    const [whole, condition, method] = m;
    const paths = [
      ...[...condition.matchAll(/url\.pathname === "([^"]+)"/g)].map(p => p[1]),
      ...[...condition.matchAll(/url\.pathname\.startsWith\("([^"]+)"\)/g)].map(p => `${p[1]}*`),
      ...Object.entries(PATH_VARIABLES).filter(([name]) => new RegExp(`\\b${name}\\b`).test(condition)).map(([, path]) => path),
    ];
    if (!paths.length || (condition.match(/request\.method/g) ?? []).length !== 1) continue;
    rest = rest.replace(whole, "");
    routes.push(...paths.map(p => `${method} ${p}`));
  }
  for (const [whole, key] of code.matchAll(/case ["'`]((?:GET|POST|PUT|PATCH|DELETE) \/[^"'`]*)["'`]:/g)) {
    rest = rest.replace(whole, "");
    routes.push(key);
  }
  for (const known of UNDERSTOOD) rest = rest.split(known).join("");
  return { routes, unexplained: rest.split("\n").filter(l => /\.method\b|\bpathname\b|["'`](POST|PUT|PATCH|DELETE)["'`]/.test(l)).map(l => l.trim()) };
}

export function scanAllRoutes() {
  const scans = [...readdirSync(ROUTES).filter(f => f.endsWith(".ts")), "../skills/routes.ts", "../sentry/routes.ts", "../siem/routes.ts", "../access-log/routes.ts", "../hold/routes.ts", "../retention/routes.ts", "../moves/routes.ts", "../leavers/routes.ts", "../app-rules/routes.ts", "../networks/routes.ts", "../backup/routes.ts", "../warnings/routes.ts", "../license/routes.ts", "../family/routes.ts", "../people/role.ts", "../people/lockers.ts", "../people/erase.ts"]
    .map(f => ({ file: f, ...scanRoutes(readFileSync(join(ROUTES, f), "utf8")) }));
  return { scans, found: [...scans.flatMap(s => s.routes), ...ELSEWHERE] };
}
