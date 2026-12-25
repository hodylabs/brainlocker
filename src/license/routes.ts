import type { Env } from "../env";
import { notFound } from "../family/members";
import { adminEventStatement, notLogged } from "../lib/admin-audit";
import { json } from "../lib/http";
import { allowed } from "../routes/settings";
import { deploymentId } from "./deployment";
import { DEPENDS, FROZEN, WHO_USES_THIS } from "./freeze";
import { FREE_BELOW, hasEnded, LICENSE_ROW, licenseState } from "./state";
import { readLicense } from "./text";

const refused = (status: number, code: string, error: string, more: Record<string, string> = {}) => json({ ok: false, code, error, ...more }, status);

/** A family, and whoever never chose, get no word about a license. `waits`: the routes that may refuse now, so that the dashboard has no list of its own. */
async function answer(env: Env): Promise<Response> {
  const { state, usedBy, people, daysLeft, clockWrong, license } = await licenseState(env);
  const waits = state === "frozen" && { waits: [...FROZEN, ...DEPENDS] };
  if (usedBy !== "company") return json({ ok: true, state, usedBy, ...(state !== "not_needed" && { people, daysLeft }), ...waits });
  return json({ ok: true, state, usedBy, people, freeBelow: FREE_BELOW, daysLeft, clockWrong, license, deployment: await deploymentId(env), ...waits });
}

/** The license of a company: the owner and admins see it and enter it. One that would not count here is refused, so it cannot take the place of a good one. */
export async function handleLicenseRoutes(request: Request, url: URL, env: Env): Promise<Response | null> {
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /license": {
      const auth = await allowed(request, env);
      return auth instanceof Response ? auth : answer(env);
    }
    case "PUT /license": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const { usedBy } = await licenseState(env);
      if (usedBy === "family") return notFound();
      if (usedBy === "unsaid") return refused(409, "who_uses_this", WHO_USES_THIS);
      const body: { license?: unknown; check?: unknown } | null = await request.json<any>().catch(() => null);
      const text = typeof body?.license === "string" ? body.license : "";
      const said = await readLicense(text);
      if (said === "newer") return refused(400, "license_newer", "This license was made for a newer version of Brain Locker. Update first, then enter it again.");
      if (said === "unreadable") return refused(400, "license_unreadable", "This is not a license for Brain Locker, or a part of it is missing. Copy the whole text, from BL1 to its end.");
      const here = await deploymentId(env);
      if (said.for !== here) return refused(409, "license_elsewhere", "This license is for another deployment. Write to licensing@brainlocker.dev for one for this one.", { for: said.for, here });
      if (hasEnded(said)) return refused(409, "license_ended", `This license ended on ${said.until}.`, { until: said.until! });
      if (body!.check) return json({ ok: true, license: said, deployment: here });
      try {
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('${LICENSE_ROW}', ?1, ?2, ?3)
             ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
          ).bind(text.replace(/\s+/g, ""), auth.userId, Date.now()),
          adminEventStatement(env, { actorId: auth.userId, event: "license_entered", payload: { license: said.id, kind: said.kind, until: said.until ?? "" } }),
        ]);
      } catch (e) {
        return notLogged(e);
      }
      return answer(env);
    }
    default:
      return null;
  }
}
