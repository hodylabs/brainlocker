import type { Env } from "../env";
import { mayDecide } from "../approvals/requests";
import { KEPT_UNDONE, keptMessage } from "../hold/condition";
import { json } from "../lib/http";
import { requireIdentity, type Identity } from "../lib/identity";
import { TEAM_DELETE_SIGN_IN_MESSAGE } from "../lib/scope";
import { ensureTenantBootstrap } from "../lib/tenancy";
import { sendSoon } from "../notify/outbox";
import { claimTeamDeletion, drainTeamDeletion, NOT_FOUND, teamDeletionClaimer, teamDeletionRemaining, type DrainResult } from "../teams/delete";

type Body = { team?: unknown; to?: unknown; target?: unknown; confirmName?: unknown };

/**
 * Until the team is empty: 202 and what is left, for the dashboard to call continue, plus lastError and stuckSince
 * while Vectorize keeps it from finishing, or code on_hold while a legal hold does. Then 200 and how many moved.
 */
const answer = (r: DrainResult) => r.done
  ? json({ ok: true, status: "deleted", moved: r.moved })
  : json({ ok: true, status: "deleting", remaining: r.remaining, ...r.stuck, ...(r.kept && { code: "on_hold", message: keptMessage(KEPT_UNDONE.rest) }) }, 202);

/**
 * A chunk that fails once the claim has landed is not a failed deletion: the team is already out of every list,
 * and continue or the nightly run finishes it. Logged, and answered 202 so the dashboard keeps calling continue.
 */
async function drained(env: Env, team: string, ctx: ExecutionContext): Promise<Response> {
  try {
    // The claim and the moves can each have something to tell about the owner (visitNotice in src/people/lockers.ts).
    return answer(await drainTeamDeletion(env, team, { ctx }));
  } catch (e) {
    console.error("Team deletion chunk failed; continue or the nightly run picks it up:", e);
    return answer({ done: false, remaining: await teamDeletionRemaining(env, team).catch(() => 0), moved: 0, rowsWritten: 0 });
  } finally {
    sendSoon(env, ctx);
  }
}

/** Who is asking, through the same gate as an approval decision, and the team they name; or the refusal. */
async function gate(request: Request, env: Env): Promise<Response | { auth: Identity; body: Body | null; team: string }> {
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  // Signed in on the dashboard, or a token where the brain lets tokens approve.
  if (!(await mayDecide(env, auth))) return json({ ok: false, error: TEAM_DELETE_SIGN_IN_MESSAGE }, 403);
  let body: Body | null;
  try { body = await request.json(); } catch { return json({ ok: false, error: "Invalid JSON" }, 400); }
  const team = typeof body?.team === "string" ? body.team.trim() : "";
  if (!team) return json({ ok: false, error: "team is required" }, 400);
  return { auth, body, team };
}

/** Deleting a team (src/teams/delete.ts). A TeamAdminError becomes its own status in src/index.ts. */
export async function handleTeamDeleteRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  // POST /team/delete { team, to: "team" | "authors", target?, confirmName }: the claim, then the first chunk.
  if (url.pathname === "/team/delete" && request.method === "POST") {
    const g = await gate(request, env);
    if (g instanceof Response) return g;
    const { auth, body, team } = g;
    await claimTeamDeletion(env, auth, {
      team,
      to: typeof body?.to === "string" ? body.to : "",
      target: typeof body?.target === "string" ? body.target.trim() : undefined,
      confirmName: typeof body?.confirmName === "string" ? body.confirmName : undefined,
    });
    return drained(env, team, ctx);
  }

  // POST /team/delete/continue { team }: the claim took everyone's membership, so no team check can pass now.
  // Only whoever claimed it, or the owner; anyone else gets the answer an unknown team gets.
  if (url.pathname === "/team/delete/continue" && request.method === "POST") {
    const g = await gate(request, env);
    if (g instanceof Response) return g;
    const claimer = await teamDeletionClaimer(env, g.team);
    if (!claimer || (claimer !== g.auth.userId && g.auth.userId !== (await ensureTenantBootstrap(env)).ownerUserId)) {
      return json({ ok: false, error: NOT_FOUND }, 404);
    }
    return drained(env, g.team, ctx);
  }
  return null;
}
