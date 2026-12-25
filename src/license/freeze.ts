import { noteCompany, refuseFamily } from "./used-by";
import type { Env } from "../env";
import { json } from "../lib/http";
import { requireIdentity, type Identity } from "../lib/identity";
import { canAsk } from "../lib/permissions";
import { reportError } from "../sentry/report";
import { licenseState } from "./state";

/**
 * What waits while a company of FREE_BELOW people or more has had no license for REMINDER_DAYS: people who were never in, and turning on
 * something for companies. Never signing in, reading, writing, export, backup, updates, entering a license, repairing what is on, or
 * anything that takes access away. test/unit/license-routes.test.ts has every other route that writes, so a new one has to be decided.
 */
/** Refused as a whole, below. */
export const FROZEN: readonly string[] = ["POST /team/members", "POST /team/members/let-in"];
/** Only some of what they do: their handlers ask mayBegin() at the point where something new begins. */
export const DEPENDS: readonly string[] = [
  "POST /team/members/suspend", "POST /team/members/role", "POST /settings/scim", "PUT /settings/scim/groups/:id", "POST /settings/scim/groups/confirm", "POST /siem/streams", "PATCH /siem/streams/:id", "POST /retention",
  "PUT /app-rules", "PUT /networks", "POST /leavers/settings", "PUT /settings/secrets/*", "POST /scim/v2/Users", "PATCH /scim/v2/Users/:id", "PUT /scim/v2/Users/:id",
];

const LICENSE_NEEDED = "New people and new company settings wait for a license. An admin can enter one in Settings. Everything you have goes on working.";
/** For whoever never chose. It may be a family, so it says nothing about a license. */
export const WHO_USES_THIS = "The owner has to answer one question on Home first: who uses this Brain Locker. That is all, and for family and friends it is free. Everything you have goes on working.";

/** Null when it is not frozen, and also when that cannot be read: this protects a sale, and nobody may stand still because of it. */
async function whyFrozen(request: Request, env: Env, ctx: ExecutionContext): Promise<{ code: string; error: string } | null> {
  try {
    const { state, usedBy } = await licenseState(env);
    if (state !== "frozen") return null;
    return usedBy === "unsaid" ? { code: "who_uses_this", error: WHO_USES_THIS } : { code: "license_needed", error: LICENSE_NEEDED };
  } catch (e) {
    console.error("Whether a license is needed could not be read, so nothing is held up:", e);
    reportError(env, ctx, e, () => `${request.method} ${new URL(request.url).pathname}: license`);
    return null;
  }
}

/** Whether new people from the directory wait (./waiting.ts). */
export const newPeopleWait = async (request: Request, env: Env, ctx: ExecutionContext): Promise<boolean> => !!(await whyFrozen(request, env, ctx));

/** The refusal, or null to go on. For a person; for a setting see mayBegin. */
export async function refusal(request: Request, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  const why = await whyFrozen(request, env, ctx);
  return why && json({ ok: false, ...why }, 403);
}

/** For the handlers of DEPENDS only, after their own checks of who asks and what: something for companies is turned on. Adding a person is not that. */
export async function mayBegin(request: Request, env: Env, ctx: ExecutionContext, auth: Identity): Promise<Response | null> {
  return (await refuseFamily(env)) ?? (await refusal(request, env, ctx)) ?? (await noteCompany(env, auth));
}

/** Stands before the handlers of FROZEN. Whoever may not do it anyway gets the handler's own refusal, and learns nothing about a license. */
export async function handleFrozenRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (!FROZEN.includes(`${request.method} ${url.pathname}`)) return null;
  const auth = await requireIdentity(request, env);
  return auth instanceof Response || !canAsk(auth, request) ? null : refusal(request, env, ctx);
}
