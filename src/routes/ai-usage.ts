import type { Env } from "../env";
import { resolveConfig } from "../config";
import { aiUsageReport } from "../lib/ai-budget";
import { json } from "../lib/http";
import { requireIdentity } from "../lib/identity";

/** GET /ai-usage: the Settings meter. Readable by whoever may read GET /config; the limit itself is set there, by admins. */
export async function handleAiUsageRoutes(request: Request, url: URL, env: Env): Promise<Response | null> {
  if (url.pathname === "/ai-usage" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;
    return json({ ok: true, ...(await aiUsageReport(env, await resolveConfig(env))) });
  }
  return null;
}
