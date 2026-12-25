/**
 * Error reports to the install's own Sentry (src/sentry/report.ts). The address is saved and cleared as SENTRY_DSN at
 * /settings/secrets; here are its state, for the owner and admins, and a test, for the owner. Only its host is ever shown.
 */
import type { Env } from "../env";
import { json } from "../lib/http";
import { TeamAdminError } from "../lib/team-admin";
import { allowed } from "../routes/settings";
import { getSetting, settingStatus, whyUnreadable } from "../settings/secrets";
import { parseDsn, type Dsn } from "./dsn";
import { testEvent } from "./event";
import { mayReport, sendEvent } from "./report";

const LABEL = "The Sentry address (DSN)";

/** The address in use, or why there is none: null when nothing is set. */
async function currentDsn(env: Env): Promise<Dsn | string | null> {
  const saved = await getSetting(env, "SENTRY_DSN");
  if (!saved) return whyUnreadable(env, "SENTRY_DSN", LABEL);
  try {
    return parseDsn(saved);
  } catch (e) {
    // A Cloudflare secret is never checked when it is set.
    if (e instanceof TeamAdminError) return e.message;
    throw e;
  }
}

function whatSentrySaid(status: number | null): string {
  if (status === null) return "Sentry did not answer. Check the address, then try again";
  if (status === 429) return "Sentry takes no more reports right now (HTTP 429). Check the limits of your Sentry project";
  if (status >= 500) return `Sentry has a problem (HTTP ${status}). Try again later`;
  return `Sentry refused the report (HTTP ${status}). Copy the address (DSN) again from your Sentry project`;
}

export async function handleErrorReportsRoutes(request: Request, url: URL, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname === "/error-reports" && request.method === "GET") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const dsn = await currentDsn(env);
    const { source, updatedAt } = (await settingStatus(env)).find((s) => s.name === "SENTRY_DSN")!;
    const usable = dsn !== null && typeof dsn === "object";
    return json({ ok: true, on: usable, source, host: usable ? dsn.host : null, updatedAt, problem: typeof dsn === "string" ? dsn : null });
  }

  // POST /error-reports/test: one harmless event now, and what Sentry answered.
  if (url.pathname === "/error-reports/test" && request.method === "POST") {
    const auth = await allowed(request, env);
    if (auth instanceof Response) return auth;
    const dsn = await currentDsn(env);
    if (dsn === null || typeof dsn === "string") return json({ ok: false, error: dsn ?? "Error reports are off. Save the address (DSN) of your Sentry project first", code: "dsn_needed" }, 400);
    if (!mayReport(env)) return json({ ok: false, error: "Wait a minute before sending another test", code: "too_soon" }, 429);
    const { id, status } = await sendEvent(env, dsn, testEvent());
    if (status !== null && status >= 200 && status < 300) return json({ ok: true, status, event_id: id });
    return json({ ok: false, status, error: whatSentrySaid(status) }, 502);
  }

  return null;
}
