import type { Env } from "../env";
import { resolveConfig } from "../config";
import { readPushOrigin } from "../push/vapid";

const httpsUrl = (value: string): URL | null => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
};

/**
 * The dashboard's address for a notice: the DASHBOARD_URL setting, else the origin a signed-in
 * browser was using when it turned push on. Never the current request's. "" when neither is
 * known, and the notice goes out without a link.
 */
export async function dashboardLink(env: Env, hash = ""): Promise<string> {
  const config = await resolveConfig(env);
  const base = httpsUrl(config.DASHBOARD_URL || await readPushOrigin(env) || "");
  return base ? `${base.origin}/${hash}` : "";
}

/** A notice's link, or "" if it is not a plain https address. */
export const safeLink = (value: unknown): string => typeof value === "string" ? httpsUrl(value)?.href ?? "" : "";
