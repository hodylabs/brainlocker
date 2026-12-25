/**
 * Config read/write surface for the desktop app (#245, consumed by #246).
 *
 * Authenticated with the same AUTH_TOKEN as the rest of the API: the Worker
 * stores and reads config, and the desktop app is the only writer.
 *
 * GET /config is member-readable. PATCH and DELETE require admin — these values
 * drive deployment-wide AI, recall, compression, and team defaults.
 *
 * The response deliberately carries three things rather than one — the
 * effective values, the sparse overrides, and the shipped defaults. A settings
 * UI needs all three to render a row as "changed from 0.6 to 0.4" and to know
 * whether a reset control should be active at all, and deriving that from the
 * effective values alone is impossible once an override happens to equal a
 * default.
 */
import type { Env } from "../env";
import { json } from "../lib/http";
import { requireAdmin, requireIdentity, type Identity } from "../lib/identity";
import { SWITCH_ROWS } from "../lib/lockers";
import {
  isOrganizationSetting, ORGANIZATION_DEFAULTS, organizationSettingError, savedOrganizationSettings, saveOrganizationSettings,
} from "../lib/organization-settings";
import { eraseOf } from "../leavers/kept";
import { TeamAdminError } from "../lib/team-admin";
import { ADMINS_MAY, tokensOff } from "../lib/token-setting";
import { isSignInSwitch, savedSwitches, SWITCH_DEFAULTS, writeSignInSwitch } from "../lib/sign-in-methods";
import { isOwnerNow } from "../lib/tenancy";
import { holds, ONLY_SSO, ownerSurelyKeeps, tokenSignInError, whyKept, writeTokenSignIn } from "../lib/token-sign-in";
import {
  describeSignInSettings, isSignInSetting, readSignInSetting, SIGN_IN_DEFAULTS, signInSettingError, takeBackRequireSso, changeSignInSetting, undoRequireSso, type SignInSettingKey,
} from "../oauth/sign-in-settings";
import { readSwitches } from "../lockers/switches";
import { oidcIntended } from "../oidc/client";
import { ownerHasSignIn } from "../oidc/flow";
import { isPerson } from "./script-keys";
import { mayChangeSettings, maySwitchSignIn } from "./settings";
import {
  DEFAULTS,
  readOverrides,
  resetOverride,
  resolveConfig,
  writeOverrides,
  type ConfigKey,
} from "../config";

/**
 * The settings this route shows that resolveConfig does not know: the sign-in ones in KV, and in D1 the switch of each way to sign in
 * (src/lib/token-sign-in.ts, sign-in-methods.ts) and the organization's, which are the owner's alone to change (organization-settings.ts).
 */
async function describeSignIn(env: Env) {
  const [{ config, overrides }, off, switches, organization] = await Promise.all([describeSignInSettings(env), tokensOff(env), savedSwitches(env), savedOrganizationSettings(env)]);
  const moved = Object.fromEntries(Object.entries(switches).filter(([name, value]) => value !== SWITCH_DEFAULTS[name as keyof typeof SWITCH_DEFAULTS]));
  return {
    config: { ...config, TOKEN_SIGN_IN: off ? "off" : "on", ...switches, ...ORGANIZATION_DEFAULTS, ...organization },
    overrides: { ...overrides, ...(off && { TOKEN_SIGN_IN: "off" }), ...moved, ...organization },
  };
}

/** The locker switches are shown with the settings, and changed with POST /lockers/switch alone: it asks who is there and records them. */
const isLockerSwitch = (key: string) => (Object.values(SWITCH_ROWS) as string[]).includes(key);
const lockerSwitchError = (key: string) => `Change ${key} with POST /lockers/switch`;

/**
 * How everybody signs in, and whether tokens approve, is for a person at the dashboard, or the owner's password: with tokens alone nobody
 * has a session, and with the provider gone it is the way back. Never for a stored token, which an AI app or a script can hold.
 */
const signInFirst = () => json({ ok: false, error: "Sign in to the dashboard with a passkey, Google or single sign-on to change this setting. With a token only the owner can, with AUTH_TOKEN.", code: "sign_in_first" }, 403);

/** The organization's settings (src/lib/organization-settings.ts), and whether a family or a company uses this, are the owner's alone to change. */
const ownerOnly = () => json({ ok: false, error: "Only the owner can change this setting", code: "owner_only" }, 403);

/** The answer to a switch of one way to sign in. `logged: false`: done, and not in the activity log. */
async function switched(env: Env, write: () => Promise<{ logged: boolean }>): Promise<Response> {
  let logged: boolean;
  try {
    ({ logged } = await write());
  } catch (e) {
    if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
    throw e;
  }
  const [config, stored] = await Promise.all([resolveConfig(env), describeSignIn(env)]);
  return json({ ok: true, config: { ...config, ...stored.config }, ...(!logged && { logged }) });
}

async function saveForOwner(request: Request, env: Env, auth: Identity, patch: Parameters<typeof saveOrganizationSettings>[2], erase?: string): Promise<Response> {
  try {
    if (!(await mayChangeSettings(request, env, auth)) || !(await saveOrganizationSettings(env, auth.userId, patch, erase))) return ownerOnly();
  } catch (e) {
    if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code, ...("seen" in e ? { seen: e.seen } : {}), ...("people" in e ? { people: e.people } : {}), ...("on" in e ? { on: e.on } : {}) }, e.status);
    throw e;
  }
  const [config, stored] = await Promise.all([resolveConfig(env), describeSignIn(env)]);
  return json({ ok: true, config: { ...config, ...stored.config } });
}

export async function handleConfigRoutes(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response | null> {
  // GET /config — effective values, what is overridden, and the shipped defaults
  if (url.pathname === "/config" && request.method === "GET") {
    const auth = await requireIdentity(request, env);
    if (auth instanceof Response) return auth;

    const [config, overrides, signIn, lockers] = await Promise.all([resolveConfig(env), readOverrides(env), describeSignIn(env), readSwitches(env)]);
    return json({
      ok: true,
      config: { ...config, ...signIn.config, TEAM_LOCKERS: lockers.teams ? "on" : "off", COMPANY_LOCKER: lockers.company ? "on" : "off" },
      overrides: { ...overrides, ...signIn.overrides },
      defaults: { ...DEFAULTS, ...SIGN_IN_DEFAULTS, TOKEN_SIGN_IN: "on", ...SWITCH_DEFAULTS, ...ORGANIZATION_DEFAULTS },
    });
  }

  // PATCH /config — sparse update; the whole patch is rejected if any key fails
  if (url.pathname === "/config" && request.method === "PATCH") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;

    let patch: Record<string, unknown>;
    try {
      patch = await request.json() as Record<string, unknown>;
    } catch {
      return json({ ok: false, error: "Invalid JSON" }, 400);
    }
    if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
      return json({ ok: false, error: "Body must be an object of setting → value" }, 400);
    }

    if ("TOKEN_SIGN_IN" in patch) {
      // On its own, so that the whole patch still lands or none of it does: this one is not stored with the others.
      if (Object.keys(patch).length > 1) return json({ ok: false, error: "Change TOKEN_SIGN_IN on its own" }, 400);
      const value = patch.TOKEN_SIGN_IN as "off" | "on";
      const refused = await tokenSignInError(request, env, auth, value);
      if (refused) return json({ ok: false, error: refused.error, code: refused.code }, refused.status);
      return switched(env, () => writeTokenSignIn(request, env, value, auth.userId));
    }

    const name = Object.keys(patch).find(isSignInSwitch);
    if (name) {
      if (Object.keys(patch).length > 1) return json({ ok: false, error: `Change ${name} on its own` }, 400);
      const by = await maySwitchSignIn(request, env, auth);
      if (!by || (name === ADMINS_MAY && by !== "settings")) return isPerson(request, env, auth) ? ownerOnly() : signInFirst();
      const value = patch[name];
      if (value !== "off" && value !== "on") return json({ ok: false, error: `${name} must be one of off, on` }, 400);
      return switched(env, () => writeSignInSwitch(request, env, auth.userId, name, value));
    }

    // Not a setting: the answer to "a family uses this" while the My Locker of somebody who was removed waits (src/leavers/kept.ts).
    const { erase, ...settings } = patch;
    if ("LOCKER_WORDS" in patch && "erase" in patch) patch = settings;
    const locker = Object.keys(patch).find(isLockerSwitch);
    if (locker) return json({ ok: false, error: lockerSwitchError(locker) }, 400);

    const organization = Object.keys(patch).filter(isOrganizationSetting);
    if (organization.length) {
      // On their own, as TOKEN_SIGN_IN and for the same reason.
      if (organization.length < Object.keys(patch).length) return json({ ok: false, error: `Change ${organization[0]} on its own` }, 400);
      const error = organization.map((key) => organizationSettingError(key, patch[key])).find(Boolean);
      if (error) return json({ ok: false, error }, 400);
      return saveForOwner(request, env, auth, patch as Record<string, string | number>, eraseOf(erase));
    }

    const signIn = Object.fromEntries(Object.entries(patch).filter(([key]) => isSignInSetting(key)));
    if (Object.keys(signIn).length && !isPerson(request, env, auth)) return signInFirst();
    const others = Object.fromEntries(Object.entries(patch).filter(([key]) => !isSignInSetting(key)));
    for (const [key, value] of Object.entries(signIn)) {
      const error = signInSettingError(key as SignInSettingKey, value);
      if (error) return json({ ok: false, error }, 400);
    }
    // Here and not in writeOverrides: one key's rule, and it needs the database.
    const ownerNotLinked = () => json({ ok: false, error: "Set up single sign-on and link the owner's own sign-in before you require it.", code: "owner_not_linked" }, 400);
    if (patch.REQUIRE_SSO === "on" && !(await ownerHasSignIn(env))) return ownerNotLinked();
    const ownerKeeps = async () => holds(env, await ownerSurelyKeeps(request, env, ONLY_SSO, auth.userId));
    // For an admin only AUTH_TOKEN can count here.
    const ownerNotSure = async () => {
      if (!(await isOwnerNow(env, auth.userId))) return json({ ok: false, error: "While AUTH_TOKEN does not sign the owner in, only the owner can require single sign-on.", code: "owner_requires_sso" }, 409);
      const { message, code, status } = await whyKept(request, env, ONLY_SSO, auth.userId);
      return json({ ok: false, error: message, code }, status);
    };
    if (patch.REQUIRE_SSO === "on" && !(await ownerKeeps())) return ownerNotSure();

    if (patch.APPROVALS_WITHOUT_SSO === "on" && (await oidcIntended(env))) {
      return json({ ok: false, error: "Tokens cannot approve while single sign-on is set up: approving then needs someone signed in.", code: "tokens_cannot_approve" }, 400);
    }

    // On its own, like TOKEN_SIGN_IN and for the same reason: each has its own place, and one can be refused after the others landed.
    const signInKey = Object.keys(signIn)[0];
    if (signInKey && Object.keys(patch).length > 1) return json({ ok: false, error: `Change ${signInKey} on its own` }, 400);

    // Nothing but sign-in settings leaves the shared blob alone, which may be what is broken.
    const result = Object.keys(signIn).length && !Object.keys(others).length ? { ok: true as const } : await writeOverrides(env, others as never, auth.userId);
    // 400 rather than 422: the message names the offending key or the invariant
    // it breaks, which is what the settings UI surfaces to the user.
    if (!result.ok) return json({ ok: false, error: result.error, code: result.unavailable ? "settings_unread" : "setting_refused" }, result.unavailable ? 503 : 400);
    try {
      const before = patch.REQUIRE_SSO === "on" ? await readSignInSetting(env, "REQUIRE_SSO") : null;
      // Without the earlier value a failed second check could not put it back.
      if (before && "problem" in before && before.problem === "unreadable") throw new Error("REQUIRE_SSO could not be read");
      const by = crypto.randomUUID();
      for (const [key, value] of Object.entries(signIn)) await changeSignInSetting(env, auth.userId, key as SignInSettingKey, value, by);
      // Asked again: an unlink at the same moment would leave the owner outside. unlinkOwner looks at this setting after its delete, and
      // the write that turns tokens off at the line above.
      const still = async () => (await ownerHasSignIn(env)) && (await ownerKeeps());
      if (patch.REQUIRE_SSO === "on" && !(await still().catch(async (e) => {
        // Not known is not "no": back to what it was. If that was "on" there is nothing to put back, and somebody may have turned it off since.
        if (before && "value" in before && before.value === "off") await takeBackRequireSso(env, by, auth.userId);
        throw e;
      }))) {
        await undoRequireSso(env, auth.userId);
        return (await ownerHasSignIn(env)) ? ownerNotSure() : ownerNotLinked();
      }
    } catch (e) {
      if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
      console.error("Saving the sign-in settings failed:", e);
      return json({ ok: false, error: "The sign-in settings could not be saved. Check them and try again." }, 503);
    }

    const [config, stored] = await Promise.all([resolveConfig(env), describeSignIn(env)]);
    // KV may still show what was there before.
    return json({ ok: true, config: { ...config, ...stored.config, ...signIn } });
  }

  // DELETE /config/:key — per-setting reset, independent of every other setting
  if (url.pathname.startsWith("/config/") && request.method === "DELETE") {
    const auth = await requireAdmin(request, env);
    if (auth instanceof Response) return auth;

    const key = decodeURIComponent(url.pathname.slice("/config/".length));
    // Its default is on, and only the owner may turn tokens on.
    if (key === "TOKEN_SIGN_IN") return json({ ok: false, error: "Change TOKEN_SIGN_IN with PATCH /config, signed in as the owner" }, 403);
    if (isSignInSwitch(key)) return json({ ok: false, error: `Change ${key} with PATCH /config` }, 403);
    if (isLockerSwitch(key)) return json({ ok: false, error: lockerSwitchError(key) }, 400);
    if (isSignInSetting(key)) {
      if (!isPerson(request, env, auth)) return signInFirst();
      try {
        await changeSignInSetting(env, auth.userId, key, SIGN_IN_DEFAULTS[key]);
      } catch (e) {
        if (e instanceof TeamAdminError) return json({ ok: false, error: e.message, code: e.code }, e.status);
        console.error(`Resetting ${key} failed:`, e);
        return json({ ok: false, error: `${key} could not be reset. Try again.` }, 503);
      }
      const [config, stored] = await Promise.all([resolveConfig(env), describeSignIn(env)]);
      return json({ ok: true, config: { ...config, ...stored.config, [key]: SIGN_IN_DEFAULTS[key] } });
    }
    if (isOrganizationSetting(key)) return saveForOwner(request, env, auth, { [key]: null });
    if (!(key in DEFAULTS)) {
      return json({ ok: false, error: `${key} is not a known setting` }, 404);
    }

    const reset = await resetOverride(env, key as ConfigKey, auth.userId);
    if (!reset.ok) return json({ ok: false, error: reset.error }, 503);
    const [config, stored] = await Promise.all([resolveConfig(env), describeSignIn(env)]);
    return json({ ok: true, config: { ...config, ...stored.config } });
  }

  return null;
}
