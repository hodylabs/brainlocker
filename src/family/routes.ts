import type { Env } from "../env";
import { json } from "../lib/http";
import { TeamAdminError } from "../lib/team-admin";
import * as locker from "./locker";
import { answer, callerOf, CHILD_QUESTION, letParentsIn, mark, notFound, people } from "./members";

const PERSON_PATH = /^\/family\/people\/([^/]+)(?:\/(notes|skills|trash|apps|activity)(?:\/([^/]+)(\/restore|\/versions(?:\/(\d{1,15})(?:\/restore)?)?)?)?)?$/;

/** A child's notes never stay in a browser's or anybody else's cache. */
function reply(data: Record<string, unknown>, status = 200): Response {
  const res = json({ ok: true, ...data }, status);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") throw new TeamAdminError(400, "Invalid JSON");
  return body as Record<string, unknown>;
}

const plain = (part: string | undefined): string | null => { try { return decodeURIComponent(part ?? ""); } catch { return null; } };

/** Family Controls. Signed in in a browser only; anybody who is not meant here gets the answer of an unknown path. */
export async function handleFamilyRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname !== "/family" && !url.pathname.startsWith("/family/")) return null;
  const [, rawId, part, rawItem, rest = "", seq = ""] = PERSON_PATH.exec(url.pathname) ?? [];
  const personId = plain(rawId), item = plain(rawItem);
  if (personId === null || item === null) return notFound();
  const route = `${request.method} ${rawId ? `/family/people/:id${part ? `/${part}` : ""}${rawItem ? "/:item" : ""}${rest.replace(/\d+/, ":seq")}` : url.pathname}`;

  const caller = await callerOf(request, env);
  if (caller instanceof Response) return caller;
  const visit: locker.Visit = { env, ctx, parentId: caller.userId, personId };
  // The statements ask again. This keeps the rest of the answers, a bad cursor's too, from anybody else.
  const isParent = caller.kind === "parent";
  if (route !== "GET /family/me" && route !== "POST /family/me/answer" && !(isParent || (caller.owner && (route === "GET /family" || route === "PUT /family/people/:id")))) return notFound();
  const query = url.searchParams;

  switch (route) {
    case "GET /family/me":
      return reply({
        owner: caller.owner,
        kind: caller.kind === "child" && !caller.confirmed ? null : caller.kind,
        question: caller.kind === "child" && !caller.confirmed ? CHILD_QUESTION : null,
        ...(isParent && { open_to_parents: caller.openToParents }),
      });
    case "POST /family/me/answer":
      return await answer(env, caller, (await bodyOf(request)).yes) ? reply({}) : notFound();
    case "POST /family/me/open":
      await letParentsIn(env, caller, (await bodyOf(request)).on);
      return reply({});
    case "GET /family":
      return reply({ family: caller.family, owner: caller.owner, you: { id: caller.userId, kind: caller.kind, open_to_parents: caller.openToParents }, people: await people(env, caller) });
    case "PUT /family/people/:id":
      if (!caller.owner) return notFound();
      await mark(env, caller, personId, (await bodyOf(request)).as);
      return reply({ people: await people(env, caller) });

    case "GET /family/people/:id": return reply(await locker.summary(visit));
    case "GET /family/people/:id/notes": return reply(await locker.notes(visit, query.get("before")));
    case "GET /family/people/:id/notes/:item": return reply({ note: await locker.note(visit, item) });
    case "PATCH /family/people/:id/notes/:item":
      await locker.editNote(visit, item, (await bodyOf(request)).content);
      return reply({});
    case "DELETE /family/people/:id/notes/:item": return reply(await locker.removeNote(visit, item));
    case "GET /family/people/:id/notes/:item/versions": return reply(await locker.versions(visit, item, query.get("before")));
    case "GET /family/people/:id/notes/:item/versions/:seq": return reply({ version: await locker.version(visit, item, seq) });
    case "POST /family/people/:id/notes/:item/versions/:seq/restore":
      await locker.bringBackVersion(visit, item, seq);
      return reply({});
    case "GET /family/people/:id/skills": return reply({ skills: await locker.skills(visit) });
    case "GET /family/people/:id/skills/:item": return reply({ skill: await locker.skill(visit, item) });
    case "GET /family/people/:id/trash": return reply(await locker.trash(visit, query.get("before")));
    case "POST /family/people/:id/trash/:item/restore":
      await locker.bringBack(visit, item, (await bodyOf(request)).nonce);
      return reply({});
    case "GET /family/people/:id/apps": return reply(await locker.apps(visit, query.get("after") ?? ""));
    case "DELETE /family/people/:id/apps/:item": return reply({ ...(await locker.disconnect(visit, item)) });
    case "GET /family/people/:id/activity": {
      const offset = query.get("offset") ?? "0";
      if (!/^\d{1,9}$/.test(offset)) throw new TeamAdminError(400, "offset must be a whole number");
      return reply(await locker.activity(visit, Number(offset)));
    }
    default: return notFound();
  }
}
