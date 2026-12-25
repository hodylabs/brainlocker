import type { Env } from "../env";
import { noteRead } from "../access-log/log";
import { CORS_HEADERS, json } from "../lib/http";
import { requireIdentity } from "../lib/identity";
import { TeamAdminError } from "../lib/team-admin";
import {
  addVersion, approveVersion, assertBrowser, copySkill, createSkill, discardDraft, editDraft, findingsOf, getSkill, listSkills, listVersions, publishDraft, refuseVersion,
  setArchived, setOff, withdrawVersion, type LockerChoice, type Skill, type SkillAction, type Seen, type SkillInput,
} from "./service";
import { parseSkillMd, toSkillMd } from "./skill-md";
import { confirmation, type Confirmation } from "../secrets/sensitive";

const VERSION_PATH = /^\/skills\/([\w-]+)\/versions\/(\d{1,9})(\/\w+)?$/;
const SKILL_PATH = /^\/skills\/([\w-]+)(\/[\w/]+)?$/;

const bad = (message: string) => new TeamAdminError(400, message);
type Body = Record<string, unknown>;

async function readBody(request: Request): Promise<Body> {
  const body: unknown = await request.json().catch(() => null);
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw bad("The request must be a JSON object");
  return body as Body;
}
function text(body: Body, key: string): string {
  const value = body[key];
  if (typeof value !== "string") throw bad(`${key} must be a text`);
  return value;
}
/** A browser on Windows sends \r\n: the same text has to have the same hash wherever it was typed. */
const typed = (body: Body, key: string) => text(body, key).replace(/\r\n/g, "\n");
const input = (body: Body): SkillInput => ({ description: typed(body, "description"), text: typed(body, "text") });
function action(body: Body): SkillAction {
  if (body.action !== "draft" && body.action !== "publish") throw bad("action must be draft or publish");
  return body.action;
}
const confirmed = (body: Body): Confirmation => confirmation(body.confirm_sensitive);
function base(body: Body): number {
  if (!Number.isInteger(body.base_version)) throw bad("base_version must be the number of the published version, or 0");
  return Number(body.base_version);
}
/** The change that was on screen, as it was read. */
function seen(body: Body): Seen {
  // A dashboard page from before 0.4.0 sends none, and shows this as it is.
  if (typeof body.created_at !== "number") throw bad("Brain Locker was updated while this page was open. Reload the page, then try again.");
  return { hash: text(body, "hash"), base_version: base(body), created_at: body.created_at };
}
function locker(body: Body): LockerChoice {
  const { kind, team_id } = (body.locker ?? {}) as Body;
  if (kind !== "personal" && kind !== "team" && kind !== "company") throw bad("locker.kind must be personal, team or company");
  if (kind === "team" && typeof team_id !== "string") throw bad("locker.team_id must name the locker");
  return { kind, team_id: typeof team_id === "string" ? team_id : null };
}

export async function handleSkillsRoutes(request: Request, url: URL, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname !== "/skills" && !url.pathname.startsWith("/skills/")) return null;
  const identity = await requireIdentity(request, env);
  if (identity instanceof Response) return identity;
  // Every write, one added later included, before its body or the skill it names is looked at.
  if (request.method !== "GET") assertBrowser(identity);

  const version = VERSION_PATH.exec(url.pathname);
  const [, id = "", rest = ""] = version ?? (url.pathname === "/skills/import/preview" ? [] : SKILL_PATH.exec(url.pathname)) ?? [];
  const number = Number(version?.[2]);
  const route = `${request.method} ${version ? `/skills/:id/versions/:n${version[3] ?? ""}` : id ? `/skills/:id${rest}` : url.pathname}`;
  const saved = (skill: Skill) => json({ ok: true, ...skill });
  // Not in getSkill: every write answers with it too.
  const read = async () => {
    const skill = await getSkill(env, identity, id);
    noteRead(identity, [{ workspace_id: skill.locker.team_id }]);
    return skill;
  };

  switch (route) {
    case "GET /skills":
      return json({ ok: true, ...(await listSkills(env, identity, { archived: url.searchParams.get("archived") === "1" })) });
    case "GET /skills/:id":
      return json({ ok: true, ...(await read()) });
    case "GET /skills/:id/versions":
      return json({ ok: true, versions: await listVersions(env, identity, id) });
    case "GET /skills/:id/export": {
      const { name, current } = await read();
      if (!current) throw new TeamAdminError(409, "Only a published skill can be exported.", "not_published");
      return new Response(toSkillMd({ name, description: current.description, text: current.text }), {
        headers: { ...CORS_HEADERS, "Content-Type": "text/markdown; charset=utf-8", "Content-Disposition": `attachment; filename="SKILL.md"`, "X-Content-Type-Options": "nosniff" },
      });
    }
    case "POST /skills": {
      const body = await readBody(request);
      return saved(await createSkill(env, identity, locker(body), { name: text(body, "name"), ...input(body) }, action(body), confirmed(body)));
    }
    case "POST /skills/import/preview": {
      const { errors, ...parts } = parseSkillMd(text(await readBody(request), "file"));
      return json({ ok: true, ...parts, findings: findingsOf(parts), errors });
    }
    case "POST /skills/:id/versions": {
      const body = await readBody(request);
      return saved(await addVersion(env, identity, id, input(body), base(body), action(body), confirmed(body)));
    }
    case "PUT /skills/:id/versions/:n": {
      const body = await readBody(request);
      return saved(await editDraft(env, identity, id, number, text(body, "hash"), input(body), base(body), confirmed(body)));
    }
    case "DELETE /skills/:id/draft":
      // Without the skill in the answer when the person no longer sees it.
      return json({ ok: true, ...(await discardDraft(env, identity, id, text(await readBody(request), "hash"))) });
    case "POST /skills/:id/versions/:n/publish": {
      const body = await readBody(request);
      return saved(await publishDraft(env, identity, id, number, seen(body), confirmed(body)));
    }
    case "POST /skills/:id/versions/:n/approve": {
      const body = await readBody(request);
      return saved(await approveVersion(env, identity, id, number, seen(body), confirmed(body)));
    }
    case "POST /skills/:id/versions/:n/refuse": {
      const body = await readBody(request);
      return saved(await refuseVersion(env, identity, id, number, seen(body), text(body, "reason"), confirmed(body)));
    }
    case "POST /skills/:id/versions/:n/withdraw":
      return saved(await withdrawVersion(env, identity, id, number, text(await readBody(request), "hash")));
    case "POST /skills/:id/archive":
      return saved(await setArchived(env, identity, id, true));
    case "POST /skills/:id/restore":
      return saved(await setArchived(env, identity, id, false));
    case "POST /skills/:id/off": {
      const { off } = await readBody(request);
      if (typeof off !== "boolean") throw bad("off must be true or false");
      return saved(await setOff(env, identity, id, off));
    }
    case "POST /skills/:id/copy": {
      const body = await readBody(request);
      return saved(await copySkill(env, identity, id, locker(body), text(body, "hash"), body.name === undefined ? undefined : text(body, "name"), confirmed(body)));
    }
  }
  return json({ ok: false, error: "Not found" }, 404);
}
