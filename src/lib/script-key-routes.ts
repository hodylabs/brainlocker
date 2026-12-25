import { json } from "./http";

/** Keys for scripts (src/lib/script-keys.ts). Not `sbx_`, which reads GET /export and nothing else. */
export const SCRIPT_KEY_PREFIX = "sbk_";

export const SCRIPT_KEY_SCOPES = ["read", "write", "delete", "export"] as const;
export type ScriptKeyScope = (typeof SCRIPT_KEY_SCOPES)[number];

/**
 * Every request a script key may make, by the scope it needs. The one list: a route that is not here, one added
 * later included, answers a key as if the key did not exist. Before adding one, check that it keeps to the key's
 * locker, and that it cannot mark a note as trusted, approve anything, or change a person, a team or a setting.
 */
const SCRIPT_KEY_ROUTES: ReadonlyMap<string, ScriptKeyScope | "any"> = new Map<string, ScriptKeyScope | "any">([
  ["GET /health", "any"],
  ["GET /recall", "read"],
  ["POST /recall", "read"],
  ["GET /list", "read"],
  ["GET /count", "read"],
  ["GET /brief", "read"],
  // Published skills only (readableSql in src/skills/service.ts). No key changes one.
  ["GET /skills", "read"],
  ["GET /skills/:id", "read"],
  ["GET /skills/:id/export", "read"],
  ["POST /capture", "write"],
  ["POST /append", "write"],
  ["POST /update", "write"],
  ["POST /import", "write"],
  ["POST /vectorize-pending", "write"],
  ["POST /forget", "delete"],
  ["GET /export", "export"],
]);

/** What this request needs from a script key, or null when no key may make it. */
export function scriptKeyScopeFor(request: Request): ScriptKeyScope | "any" | null {
  const path = new URL(request.url).pathname.replace(/^\/skills\/[\w-]+(\/export)?$/, "/skills/:id$1");
  return SCRIPT_KEY_ROUTES.get(`${request.method} ${path}`) ?? null;
}

/** The answer to a script key on a route it may not use, before any handler runs. The same 401 as an unknown key. */
export function refuseScriptKey(token: string | null, request: Request): Response | null {
  return token?.startsWith(SCRIPT_KEY_PREFIX) && !scriptKeyScopeFor(request)
    ? json({ ok: false, error: "Unauthorized", code: "invalid_token" }, 401)
    : null;
}
