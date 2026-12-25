/** That src/lib/permissions.ts tells the truth: what a route asks for is what the table says, and a refusal is a refusal. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeApprovalTeam, type ApprovalTeam, type Person } from "../helpers/approval-team";

const asked: string[] = [];
vi.mock("../../src/lib/permissions", async (original) => {
  const real = await original<typeof import("../../src/lib/permissions")>();
  return {
    ...real,
    can: (who: any, permission: any) => { asked.push(permission); return real.can(who, permission); },
    canAsk: (who: any, request: Request) => { asked.push(String(real.needsOf(request))); return real.canAsk(who, request); },
  };
});
const { ALSO_ASKS, ROUTE_NEEDS } = await import("../../src/lib/permissions");
const { allowed } = await import("../../src/routes/settings");

let w: ApprovalTeam, ann: Person, bo: Person;
beforeEach(async () => {
  asked.length = 0;
  w = await makeApprovalTeam();
  (w.env as any).OAUTH_PROVIDER = { listUserGrants: async () => ({ items: [] }) };
  [ann, bo] = [await w.person("Ann", "owner"), await w.person("Bo")];
  await w.run(`UPDATE users SET role = 'admin' WHERE id = ?`, ann.id);
});
afterEach(() => w.close());

const under = (...needs: string[]) => [...ROUTE_NEEDS].filter(([, n]) => needs.includes(n)).map(([route, n]) => ({ route, needs: n }));
const call = (send: (who: Person, method: string, path: string, body?: unknown) => Promise<{ status: number }>, who: Person, route: string) => {
  const [method, path] = route.replace(":provider", "notion").replace(":action", "sync").replace(/\/:\w+/g, "/x").replaceAll("*", "x").split(" ");
  return send(who, method, path, method === "GET" ? undefined : {});
};

describe("the table and the routes", () => {
  it.each(under("logs", "settings.see", "people.see", "people.manage", "run"))("$route asks for $needs, and a member does not have it", async ({ route, needs }) => {
    await call(w.signedIn, ann, route);
    expect(asked).toContain(needs);
    for (const send of [w.signedIn, w.rest]) expect([403, 404]).toContain((await call(send, bo, route)).status);
  });

  it.each(under("owner"))("$route is refused to an admin and to a member", async ({ route }) => {
    for (const who of [ann, bo]) for (const send of [w.signedIn, w.rest]) expect([403, 404]).toContain((await call(send, who, route)).status);
  });

  it("a route that is not in the table is not opened by the owner's stored token, which an admin may have reset", async () => {
    const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("stored-token"))).toString("hex");
    await w.run(`UPDATE users SET token_hash = ? WHERE id = ?`, hash, w.admin.id);
    const as = async (token: string, path: string) => {
      const answer = await allowed(new Request(`http://localhost${path}`, { headers: { Authorization: `Bearer ${token}` } }), w.env);
      return answer instanceof Response ? answer.status : answer.userId;
    };
    expect(await as("stored-token", "/warnings")).toBe(w.admin.id);
    for (const path of ["/new-route", "/count", "/health", "/siem/download"]) {
      for (const token of ["stored-token", ann.token]) expect(await as(token, path), path).toBe(404);
      expect(await as(w.admin.token, path), path).toBe(w.admin.id);
    }
  });

  // For these a permission only adds something, so one that is asked for has to be on the list, and the other way round.
  it.each(under("locker", "self", "public", "sync"))("$route does not go by the table, and asks for nothing that ALSO_ASKS does not name", async ({ route }) => {
    const bodies: Record<string, unknown> = { "POST /team/profile": { id: w.sam.id, name: "Sam" }, "POST /script-keys/revoke": { id: "x" } };
    for (const who of [ann, bo]) await call((p, method, path, body) => w.signedIn(p, method, path, bodies[route] ?? body), who, route);
    expect([...new Set(asked)]).toEqual([ALSO_ASKS.get(route)].filter(Boolean));
  });

  it("names nothing else there but the owner's download, which an Auditor gets a shorter one of, and codes and the rules beside single sign-on, which an admin may change while the owner lets them", async () => {
    const rest = [...ALSO_ASKS].filter(([route]) => !["locker", "self"].includes(ROUTE_NEEDS.get(route)!));
    expect(rest).toEqual([["GET /siem/download", "logs"], ["PUT /sign-in/codes", "run"], ["PATCH /sign-in/rules", "run"]]);
    await w.run(`UPDATE users SET role = 'auditor' WHERE id = ?`, bo.id);
    await w.signedIn(bo, "GET", "/siem/download");
    expect(asked).toContain("logs");
  });
});
