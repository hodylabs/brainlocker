import type { Env } from "../env";
import { noteRead } from "../access-log/log";
import { approveRequest, countRequests, dismissRequest, listRequests, rejectRequest, withdrawRequest, type DecisionResult } from "../approvals/requests";
import { json } from "../lib/http";
import { requireIdentity } from "../lib/identity";
import { teamRoleOf } from "../lib/team-policy";
import { confirmation } from "../secrets/sensitive";

/** The review queue (src/approvals/requests.ts). Deciding needs someone signed in; a TeamAdminError becomes its own status in src/index.ts. */
export async function handleApprovalsRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  // GET /approvals?view=to_review|mine
  if (url.pathname === "/approvals" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const view = url.searchParams.get("view") ?? "to_review";
    // By the locker it would join, without the note's ID: until somebody approves it, the note is in the author's My Locker.
    if (view === "to_review") {
      const list = await listRequests(env, auth, view);
      noteRead(auth, list.requests.map(r => ({ workspace_id: r.team.id })));
      return json({ ok: true, ...list });
    }
    if (view === "mine") {
      const list = await listRequests(env, auth, view);
      noteRead(auth, list.requests.length, { covered: [auth.personalWorkspaceId] });
      return json({ ok: true, ...list });
    }
    return json({ ok: false, error: "view must be to_review or mine" }, 400);
  }

  // GET /approvals/count: whether to show the screen, and the number on it.
  if (url.pathname === "/approvals/count" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const reviewer = auth.teams.some((t) => t.mode === "approval" && ["approver", "owner"].includes(teamRoleOf(auth, t.id) ?? ""));
    return json({ ok: true, ...(await countRequests(env, auth)), reviewer });
  }

  // POST /approvals/<id>/approve { version, confirm_sensitive? }, /reject { reason }, /withdraw, /dismiss
  const decision = url.pathname.match(/^\/approvals\/([^/]+)\/(approve|reject|withdraw|dismiss)$/);
  if (decision && request.method === "POST") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    const [, id, action] = decision;
    if (action === "withdraw") return answer(await withdrawRequest(env, ctx, auth, id));
    if (action === "dismiss") return answer(await dismissRequest(env, auth, id));
    let body: { version?: unknown; reason?: unknown; confirm_sensitive?: unknown } | null = null;
    try { body = await request.json(); } catch { /* answered by the checks below */ }
    if (action === "reject") return answer(await rejectRequest(env, ctx, auth, id, typeof body?.reason === "string" ? body.reason : ""));
    return answer(await approveRequest(env, ctx, auth, id, typeof body?.version === "string" ? body.version : "", confirmation(body?.confirm_sensitive)));
  }

  return null;
}

function answer(result: DecisionResult): Response {
  switch (result.status) {
    case "not_found": return json({ ok: false, status: result.status, error: "No request found with that ID", code: "already_gone" }, 404);
    case "changed": return json({ ok: false, status: result.status, error: "The memory changed since you opened it. Look at it again.", code: "changed" }, 409);
    case "already_decided": return json({ ok: false, status: result.status, decision: result.decision, error: `This request was already ${result.decision}.`, code: "already_decided" }, 409);
    default: return json({ ok: true, status: result.status });
  }
}
