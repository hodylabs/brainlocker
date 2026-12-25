import type { Env } from "../env";
import { keptMessage } from "../hold/condition";
import { json } from "../lib/http";
import { sendSoon } from "../notify/outbox";
import { requireIdentity, type Identity } from "../lib/identity";
import { mayReview } from "../skills/service";
import { drainTeamDeletion, teamDeletionRemaining, type DrainResult } from "../teams/delete";
import { claimMerge, claimUndo, heldBy, listMerges, makeFinal, mergeOf, previewMerge, previewUndo, shownMerge, type MoveRow } from "./merge";

const SIGN_IN_MESSAGE = "Sign in to the dashboard to merge lockers";
/** A hold that started after the claim: what is left waits. */
const KEPT_WAITS = "What has not moved yet stays where it is. It goes on when that has ended.";
export type Body = { from?: unknown; to?: unknown; leave?: unknown; seen?: unknown; id?: unknown; on?: unknown; erase?: unknown; name?: unknown; people?: unknown };

/**
 * Who is asking, signed in the way an approval needs, and what they sent; or the refusal. Never a token, whatever APPROVALS_WITHOUT_SSO
 * says: an AI app may hold it, and this lets people read notes they could not. Deleting a locker (src/routes/team-delete.ts) still takes one.
 */
export async function gate(request: Request, env: Env, message = SIGN_IN_MESSAGE): Promise<Response | { auth: Identity; body: Body }> {
  const auth = await requireIdentity(request, env);
  if (auth instanceof Response) return auth;
  if (!(await mayReview(env, auth))) return json({ ok: false, error: message, code: "sign_in_first" }, 403);
  let body: Body | null;
  try { body = await request.json(); } catch { body = null; }
  return body && typeof body === "object" ? { auth, body } : json({ ok: false, error: "Invalid JSON" }, 400);
}
export const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";

/**
 * One step of a merge or an undo. 202 and how many notes are left until it is done, for the dashboard to call continue; then
 * 200 and how it went. A step that fails is not a failed merge: continue, or the nightly run, goes on with it.
 */
export async function step(env: Env, auth: Identity, id: string, ctx: ExecutionContext, leavers = false): Promise<Response> {
  const row = await mergeOf(env, auth, id, leavers);
  let r: Pick<DrainResult, "done" | "remaining" | "stuck" | "kept"> = { done: true, remaining: 0 };
  if (await heldBy(env, row)) {
    try {
      r = await drainTeamDeletion(env, row.from_id, { ctx });
    } catch (e) {
      console.error("Locker merge step failed; continue or the nightly run picks it up:", e);
      r = { done: false, remaining: await teamDeletionRemaining(env, row.from_id).catch(() => 0) };
    }
  }
  // What the merge, or its undo, has to say about the owner (visitNotice in src/people/lockers.ts).
  if (r.done && !leavers) sendSoon(env, ctx);
  const now: MoveRow = await mergeOf(env, auth, id, leavers);
  return r.done ? json({ ok: true, ...shownMerge(now) }) : json({ ok: true, ...shownMerge(now), can_undo: false, left: r.remaining, ...r.stuck, ...(r.kept && { code: "on_hold", message: keptMessage(KEPT_WAITS) }) }, 202);
}

/** Merging a shared locker into another (src/moves/merge.ts). A TeamAdminError becomes its own status in src/index.ts. */
export async function handleMovesRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname !== "/moves" && !url.pathname.startsWith("/moves/")) return null;
  const asked = (name: string) => url.searchParams.get(name)?.trim() ?? "";
  switch (`${request.method} ${url.pathname}`) {
    case "GET /moves": {
      const auth = await requireIdentity(request, env);
      return auth instanceof Response ? auth : json({ ok: true, may_change: await mayReview(env, auth), moves: (await listMerges(env, auth)).map(shownMerge) });
    }
    case "GET /moves/preview": {
      const auth = await requireIdentity(request, env);
      return auth instanceof Response ? auth : json(await previewMerge(env, auth, asked("from"), asked("to")));
    }
    case "GET /moves/undo": {
      const auth = await requireIdentity(request, env);
      return auth instanceof Response ? auth : json(await previewUndo(env, await mergeOf(env, auth, asked("id"))));
    }
    case "POST /moves": {
      const g = await gate(request, env);
      if (g instanceof Response) return g;
      const leave = Array.isArray(g.body.leave) ? g.body.leave.filter((v): v is string => typeof v === "string") : [];
      const id = await claimMerge(env, g.auth, { from: text(g.body.from), to: text(g.body.to), leave, seen: text(g.body.seen) });
      sendSoon(env, ctx);
      return step(env, g.auth, id, ctx);
    }
    case "POST /moves/continue": {
      const g = await gate(request, env);
      return g instanceof Response ? g : step(env, g.auth, text(g.body.id), ctx);
    }
    case "POST /moves/undo": {
      const g = await gate(request, env);
      if (g instanceof Response) return g;
      const row = await mergeOf(env, g.auth, text(g.body.id));
      await claimUndo(env, g.auth, row);
      return step(env, g.auth, row.id, ctx);
    }
    case "POST /moves/finish": {
      const g = await gate(request, env);
      if (g instanceof Response) return g;
      const row = await mergeOf(env, g.auth, text(g.body.id));
      await makeFinal(env, row);
      return step(env, g.auth, row.id, ctx);
    }
  }
  return null;
}
