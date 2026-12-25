import type { Env } from "../env";
import { mayBegin } from "../license/freeze";
import { companyOn } from "../license/state";
import { json } from "../lib/http";
import type { Identity } from "../lib/identity";
import { notFound } from "../family/members";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { claimUndo, listMerges, makeFinal, mergeOf, previewUndo, shownMerge } from "../moves/merge";
import { gate, step, text, type Body } from "../moves/routes";
import { revokeTools } from "../oauth/authorize";
import { dashboardLink } from "../notify/link";
import { noticeStatements, sendSoon } from "../notify/outbox";
import { allowed, mayChangeSettings } from "../routes/settings";
import { mayReview } from "../skills/service";
import { endLeavers, eraseOf, LEAVERS_ON_SQL, leaversWaiting, WAITING_SQL } from "./kept";
import { claimShare, dropKept, giveBack, listKept, previewShare, usedByCompany } from "./share";

const SIGN_IN_MESSAGE = "Sign in to the dashboard to decide about a removed person's My Locker";
const ids = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && !!v) : [];

async function state(request: Request, env: Env, auth: Identity) {
  const on = !!(await env.DB.prepare(`SELECT 1 WHERE ${LEAVERS_ON_SQL}`).first());
  return json({
    ok: true, available: await usedByCompany(env), on, can_change: await mayChangeSettings(request, env, auth), may_change: await mayReview(env, auth), kept: await listKept(env),
    moves: (await listMerges(env, auth, "", true)).map(shownMerge),
  });
}

/** Switches it on, and tells everybody the same day; or off, which deletes the My Lockers that wait, so it asks first. */
async function change(request: Request, env: Env, ctx: ExecutionContext, auth: Identity, body: Body): Promise<Response> {
  if (typeof body.on !== "boolean") return json({ ok: false, error: "on must be true or false" }, 400);
  if (!body.on) {
    const erase = eraseOf(body.erase);
    const [asked] = await env.DB.batch<{ seen: string }>([env.DB.prepare(`SELECT ${WAITING_SQL} AS seen`), ...endLeavers(env, auth.userId, erase)]);
    const waiting = leaversWaiting(asked.results[0].seen, erase);
    if (waiting) return json({ ok: false, error: waiting.message, code: waiting.code, seen: waiting.seen }, waiting.status);
    return state(request, env, auth);
  }
  if (!(await usedByCompany(env))) return notFound();
  const wait = !(await companyOn(env)).includes("leavers") && await mayBegin(request, env, ctx, auth);
  if (wait) return wait;
  const now = Date.now();
  // Who asks is still the owner, and no family has moved in since.
  const may = `NOT EXISTS (SELECT 1 FROM sign_in_state lf WHERE lf.name = 'LOCKER_WORDS' AND lf.value = 'family') AND NOT ${LEAVERS_ON_SQL}`;
  // The line in the log and the notice come first, because they ask what was set until now.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) SELECT ?2, ?1, '', '', 'leaver_lockers_on', '{}', ?3 WHERE ${may} AND ?1 = ${OWNER_ID_SQL}`,
    ).bind(auth.userId, crypto.randomUUID(), now),
    // Written down as a choice, so that no other setting can make it a family without ending this (endLeavers).
    env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'LOCKER_WORDS', 'work', ?1, ?2 WHERE ${may} AND ?1 = ${OWNER_ID_SQL} ON CONFLICT DO NOTHING`).bind(auth.userId, now),
    ...noticeStatements(env, { type: "leavers_on", teamId: "", teamName: "", url: await dashboardLink(env) }, { teamId: "" }, { onlyIf: { sql: `${may} AND ? = ${OWNER_ID_SQL}`, bindings: [auth.userId] } }),
    env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT 'LEAVER_LOCKERS', 'on', ?1, ?2 WHERE ${may} AND ?1 = ${OWNER_ID_SQL}
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(auth.userId, now),
  ]);
  sendSoon(env, ctx);
  return state(request, env, auth);
}

/** What an admin does with the My Locker of somebody who was removed (./share.ts). Anybody else gets the answer an unknown path gets. */
export async function handleLeaversRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname !== "/leavers" && !url.pathname.startsWith("/leavers/")) return null;
  const route = `${request.method} ${url.pathname}`;
  const asked = (name: string) => url.searchParams.get(name)?.trim() ?? "";
  const auth = await allowed(request.clone(), env);
  if (auth instanceof Response) return auth;
  let body: Body = {};
  if (route.startsWith("POST ")) {
    const g = await gate(request, env, SIGN_IN_MESSAGE);
    if (g instanceof Response) return g;
    body = g.body;
  }
  const id = text(body.id);
  switch (route) {
    case "GET /leavers": return state(request, env, auth);
    case "POST /leavers/settings": return change(request, env, ctx, auth, body);
    case "GET /leavers/preview":
      return json(await previewShare(env, auth, { id: asked("id"), to: asked("to"), people: asked("people").split(",").filter(Boolean) }));
    case "GET /leavers/undo": return json(await previewUndo(env, await mergeOf(env, auth, asked("id"), true)));
    case "POST /leavers/share":
      return step(env, auth, await claimShare(env, auth, { id, to: text(body.to), name: text(body.name), people: ids(body.people), seen: text(body.seen) }), ctx, true);
    case "POST /leavers/continue": return step(env, auth, id, ctx, true);
    case "POST /leavers/undo": {
      const row = await mergeOf(env, auth, id, true);
      await claimUndo(env, auth, row);
      return step(env, auth, id, ctx, true);
    }
    case "POST /leavers/finish": {
      const row = await mergeOf(env, auth, id, true);
      await makeFinal(env, row);
      return step(env, auth, id, ctx, true);
    }
    case "POST /leavers/return": {
      await giveBack(env, auth, id);
      await revokeTools(env, id, "all"); // refused already; this only tidies up
      return json({ ok: true, id });
    }
    case "POST /leavers/delete": {
      await dropKept(env, auth, id);
      return json({ ok: true, id });
    }
  }
  return null;
}
