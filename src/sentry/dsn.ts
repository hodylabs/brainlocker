import { TeamAdminError } from "../lib/team-admin";
import { hostProblem } from "../notify/request";

/** Where one Sentry project takes reports, and the public key it knows us by. */
export interface Dsn { endpoint: string; key: string; host: string }

const bad = (problem: string) => new TeamAdminError(400, `A Sentry address (DSN) ${problem}`, "dsn_invalid");

/**
 * `https://PUBLIC_KEY@HOST/PATH/PROJECT_ID`, as develop.sentry.dev/sdk/foundations/transport/authentication describes it.
 * PATH is there only on some self-hosted installs. An old address can hold a secret key too, which Sentry no longer needs: it is not sent.
 * No message here repeats the address.
 */
export function parseDsn(raw: string): Dsn {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw bad("looks like https://key@host/number. Copy it again from Sentry"); }
  if (url.protocol !== "https:") throw bad("must start with https://");
  const problem = hostProblem(url);
  if (problem) throw bad(problem);
  const path = /^((?:\/[\w.-]+)*)\/(\d{1,20})$/.exec(url.pathname);
  if (!/^\w{1,64}$/.test(url.username) || !path || url.search || url.hash) throw bad("looks like https://key@host/number. Copy it again from Sentry");
  return { endpoint: `https://${url.host}${path[1]}/api/${path[2]}/envelope/`, key: url.username, host: url.hostname };
}
