import { resolveConfig } from "../config";
import type { Env } from "../env";
import { FAMILY_SQL } from "../family/sql";
import { mayBegin } from "../license/freeze";
import { refuseFamily } from "../license/used-by";
import { json } from "../lib/http";
import type { Identity } from "../lib/identity";
import { changedRows } from "../lib/team-admin";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { plain } from "../notify/text";
import { allowed, mayChangeSettings, notFound } from "../routes/settings";
import { errorPage, jsonReply } from "../routes/sign-in";
import { refuseSecrets } from "../secrets/guard";
import { parseRange, show } from "./address";
import { addressOf, forgetNetworks, isCovered, networkRefusal, networksFrom, offByCloudflare, savedNetworks, type Networks } from "./check";
import { NETWORKS } from "./sql";

const MAX_NETWORKS = 50;
const MAX_NOTE = 100;
const bad = (error: string, code: string) => json({ ok: false, error, code }, 400);

/** The list as it is kept, each range once and written one way, or what to tell the owner. */
async function readList(env: Env, value: unknown): Promise<Networks["list"] | Response> {
  if (!Array.isArray(value)) return bad("networks must be a list of { range, note }", "bad_networks");
  const kept = new Map<string, string>();
  for (const item of value.slice(0, 1000) as ({ range?: unknown; note?: unknown } | null)[]) {
    const text = typeof item?.range === "string" ? item.range.trim() : "";
    const range = parseRange(text);
    if (!range) return bad(`"${plain(text).slice(0, 60)}" is not an address or a range like 203.0.113.0/24 or 2001:db8::/48`, "bad_range");
    if (range.prefix === 0) return bad(`"${show(range)}" is every address there is. To allow every network, turn this off.`, "bad_range");
    const note = item?.note === undefined || item.note === null ? "" : typeof item.note === "string" && [...item.note.trim()].length <= MAX_NOTE ? plain(item.note) : null;
    if (note === null) return bad(`A note has at most ${MAX_NOTE} characters`, "bad_note");
    kept.set(show(range), kept.get(show(range)) || note);
  }
  if (value.length > 1000 || kept.size > MAX_NETWORKS) return bad(`At most ${MAX_NETWORKS} networks`, "too_many_networks");
  if ([...kept.values()].some(Boolean)) refuseSecrets(await resolveConfig(env), ...kept.values());
  return [...kept].map(([range, note]) => ({ range, note }));
}

/** `suggested`: an IPv6 address changes all the time inside its network, so the network is what to allow. */
function state(request: Request, env: Env, { on, list }: Networks) {
  const at = addressOf(request);
  return {
    on, networks: list, max: MAX_NETWORKS, address: at && show(at), suggested: at && (at.bits === 32 ? show(at) : show(parseRange(`${show(at)}/64`)!)),
    off_by_cloudflare: offByCloudflare(env),
  };
}

/** Saves both and records what changed, in one transaction and only while the person is the owner. On only while they are on already or, with `anew`, for whoever is no family. False when nothing was saved. */
async function save(env: Env, auth: Identity, { on, list }: Networks, anew: boolean): Promise<boolean> {
  const now = Date.now();
  // As networksFrom reads it: a row without a proper `on` and `list` counts as on, and as another list.
  const saved = (path: string, none: string, damaged: string) =>
    `COALESCE((SELECT CASE WHEN json_valid(value) THEN CASE WHEN json_type(value, '$.on') IN ('true', 'false') AND json_type(value, '$.list') = 'array'
       THEN json_extract(value, '$.${path}') ELSE ${damaged} END ELSE ${damaged} END FROM sign_in_state WHERE name = '${NETWORKS}'), ${none})`;
  const byOwner = `?1 = ${OWNER_ID_SQL}${on ? ` AND ${anew ? `NOT ${FAMILY_SQL}` : `${saved("on", "0", "1")} = 1`}` : ""}`;
  const record = (event: string, payload: string, when: string, value: string | number) => env.DB.prepare(
    `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at)
     SELECT ?2, ?1, '', '', ?3, ${payload}, ?4 WHERE ${byOwner} AND ${when}`,
  ).bind(auth.userId, crypto.randomUUID(), event, now, value, ...(event === "networks_changed" ? [list.length] : []));
  const results = await env.DB.batch([
    record("networks_changed", `json_object('count', ?6)`, `${saved("list", "'[]'", "''")} <> ?5`, JSON.stringify(list)),
    record(on ? "networks_on" : "networks_off", `'{}'`, `${saved("on", "0", "1")} <> ?5`, on ? 1 : 0),
    env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT '${NETWORKS}', ?2, ?1, ?3 WHERE ${byOwner}
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    ).bind(auth.userId, JSON.stringify({ on, list }), now),
  ]);
  forgetNetworks(env);
  return !!changedRows(results[2]);
}

/** The steps that sign somebody in. /oauth/authorize asks for itself, with the app's own rule. */
const PAGES = ["GET /sign-in/start", "GET /sign-in/callback", "GET /sign-in/google/start", "GET /sign-in/google/callback", "POST /sign-in/confirm", "GET /sign-in/passkey", "POST /sign-in/passkey/tool",
  "GET /sign-in/code", "POST /sign-in/code", "POST /sign-in/code/check"];
const CALLS = ["POST /sign-in/passkey/start", "POST /sign-in/passkey/finish", "POST /sign-in/passkey/new", "POST /sign-in/passkey/save", "POST /setup/start", "POST /setup/finish"];

/** Before any of them does something: a code, an invite or a confirm page is not used up by a refused address. */
export async function handleNetworkCheck(request: Request, url: URL, env: Env, _ctx: ExecutionContext): Promise<Response | null> {
  const step = `${request.method} ${url.pathname}`;
  const onPage = PAGES.includes(step);
  if ((!onPage && !CALLS.includes(step)) || offByCloudflare(env)) return null;
  const refusal = networkRefusal(request, env, await savedNetworks(env));
  if (!refusal) return null;
  return onPage ? errorPage(refusal, 403) : jsonReply({ ok: false, error: refusal, code: "network_not_allowed" }, 403);
}

/** The owner sets the list, admins see it, and nobody else learns that this is here. */
export async function handleNetworksRoutes(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response | null> {
  if (url.pathname !== "/networks") return null;
  const route = `${request.method} ${url.pathname}`;
  switch (route) {
    case "GET /networks": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      return json({ ok: true, can_change: await mayChangeSettings(request, env, auth), ...state(request, env, networksFrom(auth.networks)) });
    }
    case "PUT /networks": {
      const auth = await allowed(request, env);
      if (auth instanceof Response) return auth;
      const body = (await request.json().catch(() => null)) as { on?: unknown; networks?: unknown } | null;
      if (!body || typeof body !== "object") return bad("Invalid JSON", "bad_json");
      if (typeof body.on !== "boolean") return bad("on must be true or false", "bad_on");
      const list = await readList(env, body.networks);
      if (list instanceof Response) return list;
      const at = addressOf(request);
      // Also while Cloudflare has it off: that can end at any moment.
      if (body.on && !isCovered(list, at)) {
        const address = at && show(at);
        const error = address
          ? `Your own address, ${address}, is not in this list, so you would lock yourself out. Add it first.`
          : "Brain Locker cannot see the address you have now, so you could lock yourself out.";
        return json({ ok: false, error, code: "own_address_missing", address }, 409);
      }
      const wanted = { on: body.on, list };
      // The list of networks that are on may change: the office can get a new address. Whether they are is asked in the write.
      let saved = await save(env, auth, wanted, false);
      if (!saved && body.on) {
        const wait = await mayBegin(request, env, ctx, auth);
        if (wait) return wait;
        saved = await save(env, auth, wanted, true);
      }
      // Not saved, and no family: this is not the owner any more.
      if (!saved) return (body.on && (await refuseFamily(env))) || notFound();
      return json({ ok: true, can_change: true, ...state(request, env, wanted) });
    }
    default:
      return null;
  }
}
