/**
 * Settings the owner can save from the dashboard instead of as Cloudflare secrets. Values are sealed with
 * AES-GCM in D1 (`app_secrets`, where connected apps' secrets are too) under a key Brain Locker makes itself and keeps in KV, so the database
 * alone, an export or a git backup does not give them away. A Cloudflare secret of the same name always wins.
 * Write-only: nothing here hands a saved secret to a route, except the names in SHOWN, which are not secret.
 *
 * Which key is current is recorded in D1 (`app_settings_key`, its id only, never the key itself). D1 is strongly
 * consistent and KV is not, so the record decides: exactly one INSERT can make the first key, and a key KV has
 * not shown yet is waited for. A key that is gone is replaced by itself only while nothing is saved with it, which
 * loses nothing; otherwise only by the owner, on purpose (resetSettingsKey). Every save is written only while the key
 * it was sealed with is still the recorded one.
 */
import type { Env } from "../env";
import { adminEventStatement, IF_CHANGED, type AdminEvent } from "../lib/admin-audit";
import { initializeDatabase } from "../db/init";
import { TeamAdminError } from "../lib/team-admin";
import { fromBase64Url, toBase64Url } from "../push/base64url";
import { onceInRequest } from "../runtime/in-request";
import { parseDsn } from "../sentry/dsn";

export const SETTING_NAMES = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESEND_API_KEY", "SMTP2GO_API_KEY", "SENTRY_DSN"] as const;
export type SettingName = (typeof SETTING_NAMES)[number];

/** Not secret: the status shows their saved value so the page can. */
const SHOWN: ReadonlySet<SettingName> = new Set(["OIDC_ISSUER", "OIDC_CLIENT_ID", "GOOGLE_CLIENT_ID"]);
/** Where the one key was before each had a place of its own (slotOf). Still read, and still gets a copy: a version before that reads only this. */
const KEY_KV = "settings:key:v1";
/** Named with the key's id, so a write that lands late can never replace another key. */
const slotOf = (id: string) => `${KEY_KV}:${id}`;
const MAX_CHARS = 4096;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const NOTIFY_INFO = "brainlocker notify v1";
const PASSKEY_INFO = "brainlocker passkey v1";
const EMAIL_CODE_INFO = "brainlocker email code v1";
/** KV can take about a minute to show a new key in another location; twice that, and a key it does not show reads as gone. */
const KEY_VISIBLE_MS = 120_000;
const utf8 = new TextEncoder();

export const STALE_SETTING = "Saved with a key that no longer exists. Enter it again.";
export const KEY_PENDING = "Settings are still being saved. Try again in a minute.";
export const KEY_LOST = "The settings key cannot be read. If it was deleted, use Reset saved keys in Settings > Sign-in.";
export const KEY_CHANGED = "The saved keys were reset while this was being saved. Enter it again.";

/**
 * `stale`: a row is there but its key is gone, so it reads as unset until it is saved again. `unavailable`: KV could
 * not be read just now, so whether the key is there is not known; the value reads as unset meanwhile.
 */
export interface SettingStatus {
  name: SettingName;
  source: "cloudflare" | "saved" | "none";
  updatedBy: string | null;
  updatedAt: number | null;
  value?: string;
  stale?: true;
  unavailable?: true;
  /** A Cloudflare secret is in use and a saved value is here too, unused: it would come back if the secret were removed. */
  shadowed?: true;
}

/** The status, and whether the recorded key is gone (KV does not show it, long after it was made): then only a reset helps. */
export interface SettingsState { settings: SettingStatus[]; keyMissing: boolean }

interface Row { name: string; ciphertext: string; iv: string; keyId: string; updatedBy: string; updatedAt: number }
interface KeyRecord { id: string; at: number }
interface SettingsKey { id: string; aes: CryptoKey; notify: CryptoKey; passkey: CryptoKey; emailCode: CryptoKey }
/** What a read can use: the current key, or none, and if none whether it is only not visible yet or KV failed. */
interface ReadKey { key: SettingsKey | null; pending: boolean; unavailable: boolean }

// Per isolate, keyed on its KV binding (the same object for every request an isolate serves): the key it last made or read.
interface Isolate { held: SettingsKey | null }
let isolates = new WeakMap<object, Isolate>();
const isolateOf = (env: Env): Isolate => {
  let state = isolates.get(env.OAUTH_KV);
  if (!state) isolates.set(env.OAUTH_KV, (state = { held: null }));
  return state;
};

/** Test seam: new isolates. */
export function resetSettingsKeyCache(): void {
  isolates = new WeakMap();
}

const fromEnv = (env: Env, name: SettingName): string | undefined => (env[name] as string | undefined)?.trim() || undefined;
const pending = () => new TeamAdminError(503, KEY_PENDING);
const visibleYet = (record: KeyRecord) => Date.now() - record.at >= KEY_VISIBLE_MS;

async function importKey(id: string, raw: Uint8Array): Promise<SettingsKey> {
  const [aes, hkdf] = await Promise.all([
    crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
    crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]),
  ]);
  const from = (info: string) => ({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: utf8.encode(info) });
  const derive = (info: string) => crypto.subtle.deriveKey(from(info), hkdf, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const [notify, passkey, emailCode] = await Promise.all([
    derive(NOTIFY_INFO), derive(PASSKEY_INFO),
    crypto.subtle.deriveKey(from(EMAIL_CODE_INFO), hkdf, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"]),
  ]);
  return { id, aes, notify, passkey, emailCode };
}

/** A key as KV holds it, or null when there is none or it is damaged: a damaged key opens nothing, so it is as good as gone. */
async function usableKey(env: Env, raw: string | null): Promise<SettingsKey | null> {
  const state = isolateOf(env);
  try {
    const stored = JSON.parse(raw ?? "null");
    if (typeof stored?.id !== "string" || typeof stored.key !== "string") return null;
    if (state.held?.id === stored.id) return state.held;
    const bytes = fromBase64Url(stored.key);
    return bytes.length === KEY_BYTES ? (state.held = await importKey(stored.id, bytes)) : null;
  } catch {
    return null;
  }
}

/** The key KV shows in this one's place, else in the old one, or null. Throws when KV cannot be read, so a write never decides a key is lost on a KV failure. */
async function kvKey(env: Env, id?: string): Promise<SettingsKey | null> {
  return (id && await usableKey(env, await env.OAUTH_KV.get(slotOf(id)))) || usableKey(env, await env.OAUTH_KV.get(KEY_KV));
}

/** The key the record names: the one this isolate holds, else KV's. Without a record (an older install), KV's. */
async function keyFor(env: Env, record: KeyRecord | null): Promise<SettingsKey | null> {
  const held = isolateOf(env).held;
  if (record && held?.id === record.id) return held;
  const fromKv = await kvKey(env, record?.id);
  return !record || fromKv?.id === record.id ? fromKv : null;
}

async function readKey(env: Env, record: KeyRecord | null): Promise<ReadKey> {
  try {
    const key = await keyFor(env, record);
    return { key, pending: !key && !!record && !visibleYet(record), unavailable: false };
  } catch {
    // KV failing reads as unset, never a 500 on sign-in, and never as a lost key.
    return { key: null, pending: false, unavailable: true };
  }
}

const currentRecord = async (env: Env): Promise<KeyRecord | null> => {
  await initializeDatabase(env);
  return env.DB.prepare(`SELECT id, created_at AS at FROM app_settings_key LIMIT 1`).first<KeyRecord>();
};

async function freshKey(): Promise<{ key: SettingsKey; raw: Uint8Array }> {
  const raw = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  return { key: await importKey(crypto.randomUUID(), raw), raw };
}

async function publish(env: Env, made: { key: SettingsKey; raw: Uint8Array }): Promise<SettingsKey> {
  const value = JSON.stringify({ id: made.key.id, key: toBase64Url(made.raw) });
  await Promise.all([env.OAUTH_KV.put(slotOf(made.key.id), value), env.OAUTH_KV.put(KEY_KV, value).catch(() => {})]);
  return (isolateOf(env).held = made.key);
}

/**
 * Makes the first key, or adopts one KV holds from before the record existed, deciding in D1 so that exactly one
 * writer anywhere wins. A loser writes nothing to KV and gets a 503 to try again once the winner's key is visible.
 */
async function firstKey(env: Env, fromKv: SettingsKey | null): Promise<SettingsKey> {
  const made = fromKv ? null : await freshKey();
  const id = fromKv?.id ?? made!.key.id;
  const won = await env.DB.prepare(`INSERT INTO app_settings_key (id, created_at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM app_settings_key) RETURNING 1`)
    .bind(id, Date.now()).all();
  if (!won.results?.length) throw pending();
  return made ? publish(env, made) : fromKv!;
}

const NOTHING_SEALED = "NOT EXISTS (SELECT 1 FROM app_secrets WHERE ciphertext <> '') AND NOT EXISTS (SELECT 1 FROM team_webhooks) AND NOT EXISTS (SELECT 1 FROM log_streams) AND NOT EXISTS (SELECT 1 FROM backup_storage)";

async function keyForWrite(env: Env): Promise<SettingsKey> {
  const record = await currentRecord(env);
  // A KV failure throws here, before anything is made.
  const key = await keyFor(env, record);
  if (key && record) return key;
  // Recorded but not shown: KV has not caught up yet, or the key is gone (its maker may have been cut off before it got to KV).
  // KV gives no bound on how long a key takes to show, and a replacement orphans every value sealed with the old one, so
  // only with nothing saved. Any webhook, log stream or backup storage counts: which key sealed it is not written down.
  if (record) {
    if (!visibleYet(record)) throw pending();
    const made = await replaceKey(env, record, { sql: NOTHING_SEALED, args: [] });
    if (made) return made;
    throw (await currentRecord(env))?.id === record.id ? new TeamAdminError(409, KEY_LOST, "settings_key_lost") : pending();
  }
  return onceInRequest(env, "settings-key", () => firstKey(env, key));
}

/** A new key in place of the recorded one, if that is still the one recorded and `unless` holds in the same statement; else null. */
async function replaceKey(env: Env, old: KeyRecord, unless: Keep, ...alongside: D1PreparedStatement[]): Promise<SettingsKey | null> {
  const made = await freshKey();
  const [won] = await env.DB.batch([
    env.DB.prepare(`UPDATE app_settings_key SET id = ?, created_at = ? WHERE id = ? AND ${unless.sql} RETURNING 1`).bind(made.key.id, Date.now(), old.id, ...unless.args), ...alongside,
  ]);
  return won.results?.length ? publish(env, made) : null;
}

/**
 * The owner's explicit recovery when the recorded key is gone: a new key, recorded in place of the old one only if
 * the old one is still recorded. Every value saved before then reads as stale and has to be entered again, and a
 * webhook sealed with a key derived from the old one (no NOTIFY_KEY) has to be added again. Connected apps have to be
 * connected again; their synced memories and item maps stay.
 */
export async function resetSettingsKey(env: Env, actorId: string, keep = NO_CONDITION): Promise<void> {
  const record = await currentRecord(env);
  if (!record) throw new TeamAdminError(409, "Nothing has been saved yet, so there is no key to reset.", "nothing_to_reset");
  let key: SettingsKey | null;
  try {
    key = await keyFor(env, record);
  } catch {
    throw new TeamAdminError(503, "The settings key cannot be checked right now. Try again in a minute.");
  }
  if (key) throw new TeamAdminError(409, "The settings key can be read, so there is nothing to reset.", "nothing_to_reset");
  if (!visibleYet(record)) throw pending();
  // Someone else reset it meanwhile: theirs stands.
  if (!(await replaceKey(env, record, keep, adminEventStatement(env, { actorId, event: "settings_key_reset" }, IF_CHANGED)))) throw pending();
}

async function savedRows(env: Env): Promise<{ rows: Map<string, Row>; record: KeyRecord | null }> {
  // Readers run before the request's own schema check (the session cookie, the sign-in routes).
  await initializeDatabase(env);
  // Always one row at least, so the key record is known with nothing saved too (a reset may still be needed then).
  const { results } = await env.DB.prepare(
    `SELECT s.name, s.ciphertext, s.iv, s.key_id AS keyId, s.updated_by AS updatedBy, s.updated_at AS updatedAt,
            k.id AS recordId, k.created_at AS recordAt
       FROM (SELECT 1) one LEFT JOIN app_secrets s ON 1 = 1 LEFT JOIN app_settings_key k ON 1 = 1`,
  ).all<Row & { recordId: string | null; recordAt: number | null }>();
  const first = results?.[0];
  return {
    rows: new Map((results ?? []).filter((r) => r.name !== null).map((r) => [r.name, r])),
    record: first?.recordId ? { id: first.recordId, at: first.recordAt ?? 0 } : null,
  };
}

/** The saved value, undefined while its key is not visible yet or KV cannot be read, or `stale` when its key is gone. */
async function unseal({ key, pending: waiting, unavailable }: ReadKey, row: Row): Promise<string | { stale: true } | undefined> {
  if (waiting || unavailable) return undefined;
  if (!key || key.id !== row.keyId) return { stale: true };
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(row.iv), additionalData: utf8.encode(row.name) }, key.aes, fromBase64Url(row.ciphertext),
    );
    return new TextDecoder().decode(plain);
  } catch {
    return { stale: true };
  }
}

/** Each name's value: the Cloudflare secret, else the saved one. D1 is read only when the environment does not settle it. */
export async function getSettings<N extends SettingName>(env: Env, names: readonly N[]): Promise<Partial<Record<N, string>>> {
  const out: Partial<Record<N, string>> = {};
  for (const name of names) out[name] = fromEnv(env, name);
  const rest = names.filter((name) => !out[name]);
  if (!rest.length) return out;
  const { rows, record } = await savedRows(env);
  if (!rest.some((name) => rows.has(name))) return out;
  const key = await readKey(env, record);
  await Promise.all(rest.map(async (name) => {
    const row = rows.get(name);
    const value = row && await unseal(key, row);
    if (typeof value === "string") out[name] = value;
  }));
  return out;
}

export const getSetting = async (env: Env, name: SettingName): Promise<string | undefined> => (await getSettings(env, [name]))[name];

/** Whether any of these has a value in Cloudflare or a saved row, readable or not. */
export async function anySettingPresent(env: Env, names: readonly SettingName[]): Promise<boolean> {
  if (names.some((name) => fromEnv(env, name))) return true;
  const { rows } = await savedRows(env);
  return names.some((name) => rows.has(name));
}

export async function settingsState(env: Env): Promise<SettingsState> {
  const { rows, record } = await savedRows(env);
  const key: ReadKey = rows.size || record ? await readKey(env, record) : { key: null, pending: false, unavailable: false };
  const settings = await Promise.all(SETTING_NAMES.map(async (name): Promise<SettingStatus> => {
    const row = rows.get(name);
    if (fromEnv(env, name)) return { name, source: "cloudflare", updatedBy: null, updatedAt: null, ...(row && { shadowed: true as const }) };
    if (!row) return { name, source: "none", updatedBy: null, updatedAt: null };
    const meta = { updatedBy: row.updatedBy, updatedAt: row.updatedAt };
    const value = await unseal(key, row);
    if (typeof value === "object") return { name, source: "saved", ...meta, stale: true };
    if (key.unavailable) return { name, source: "saved", ...meta, unavailable: true };
    return { name, source: "saved", ...meta, ...(value !== undefined && SHOWN.has(name) && { value }) };
  }));
  return { settings, keyMissing: !!record && !key.key && !key.pending && !key.unavailable };
}

export const settingStatus = async (env: Env): Promise<SettingStatus[]> => (await settingsState(env)).settings;

/**
 * Why a value that reads as unset cannot be used, as a sentence starting with `label`; null when nothing is saved
 * for it, or a Cloudflare secret holds it. Never the value.
 */
export async function whyUnreadable(env: Env, name: SettingName, label: string = name): Promise<string | null> {
  const status = (await settingStatus(env)).find((s) => s.name === name);
  if (status?.source !== "saved") return null;
  return status.stale ? `${label} was saved with a key that no longer exists. Enter it again.` : `${label} is saved but cannot be read right now. Try again in a minute.`;
}

function checkName(name: string): asserts name is SettingName {
  if (!(SETTING_NAMES as readonly string[]).includes(name)) throw new TeamAdminError(400, `That setting cannot be saved here. These can: ${SETTING_NAMES.join(", ")}`);
}

/** What has to hold when a value lands or goes: that the owner keeps a way in (ownerSurelyKeeps in src/lib/token-sign-in.ts). */
export interface Keep { sql: string; args: unknown[] }
const NO_CONDITION: Keep = { sql: "1", args: [] };

/** The save itself. It lands only while its key is still the recorded one: no row back means it did not. */
async function sealedWrite(env: Env, name: string, text: string, actorId: string, keep = NO_CONDITION, overwrite = ""): Promise<{ write: D1PreparedStatement; keyId: string }> {
  const key = await keyForWrite(env);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  // Bound to its name, so a value copied to another row does not open.
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8.encode(name) }, key.aes, utf8.encode(text));
  const write = env.DB.prepare(
    `INSERT INTO app_secrets (name, ciphertext, iv, key_id, updated_by, updated_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM app_settings_key WHERE id = ?) AND ${keep.sql}
     ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext, iv = excluded.iv, key_id = excluded.key_id,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at ${overwrite}
     RETURNING 1`,
  ).bind(name, toBase64Url(new Uint8Array(sealed)), toBase64Url(iv), key.id, actorId, Date.now(), key.id, ...keep.args);
  return { write, keyId: key.id };
}

/**
 * A secret the app makes for itself, once: whoever comes first saves theirs, and everybody gets that one. One sealed with
 * a key that was reset is made again. No status lists it. Throws like saveSetting, and a 503 while it cannot be read.
 */
export async function madeOnce(env: Env, name: string, make: () => Promise<string>): Promise<string> {
  const read = async () => {
    const { rows, record } = await savedRows(env);
    const row = rows.get(name);
    if (!row) return null;
    const value = await unseal(await readKey(env, record), row);
    return typeof value === "string" ? value : null; // Not to be read yet: keyForWrite says so.
  };
  const saved = await read();
  if (saved !== null) return saved;
  const text = await make();
  const { write } = await sealedWrite(env, name, text, "", NO_CONDITION, "WHERE app_secrets.key_id <> excluded.key_id");
  if ((await write.all()).results?.length) return text;
  const theirs = await read();
  if (theirs === null) throw pending();
  return theirs;
}

/**
 * Throws a 503 (KEY_PENDING) while a new key is not visible here yet: the caller asks to try again. A 409 when the key
 * is gone (KEY_LOST), or `keep` does not hold, or it was reset after this save read it (KEY_CHANGED): the row is written only under the recorded key.
 */
export async function saveSetting(env: Env, name: string, value: unknown, actorId: string, endSessions = false, keep = NO_CONDITION): Promise<number> {
  checkName(name);
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new TeamAdminError(400, "A value is required", "value_needed");
  if (text.length > MAX_CHARS) throw new TeamAdminError(400, `The value can be at most ${MAX_CHARS} characters`, "value_too_long");
  if (name === "OIDC_ISSUER" && !(URL.canParse(text) && new URL(text).protocol === "https:")) {
    throw new TeamAdminError(400, "OIDC_ISSUER must be an https:// address");
  }
  if (name === "SENTRY_DSN") parseDsn(text);
  const { write, keyId } = await sealedWrite(env, name, text, actorId, keep);
  const event = adminEventStatement(env, { actorId, event: "setting_saved", payload: { name } }, IF_CHANGED);
  if (!endSessions) {
    if (!(await env.DB.batch([write, event]))[0].results?.length) throw new TeamAdminError(409, KEY_CHANGED, "changed");
    return 0;
  }
  // One batch, one transaction: the value never lands while the sessions it should end are still there. Under the
  // same key condition as the write, so a refused save ends nothing.
  const [ended, written] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM sessions WHERE method = 'oidc' AND EXISTS (SELECT 1 FROM app_settings_key WHERE id = ?) AND ${keep.sql} RETURNING 1`).bind(keyId, ...keep.args),
    write,
    event,
  ]);
  if (!written.results?.length) throw new TeamAdminError(409, KEY_CHANGED, "changed");
  return ended.results?.length ?? 0;
}

/**
 * Whether there was a saved value, and how many sessions ended with it (`endSessions`: the kind to end, in the same transaction, and
 * only if there was one). `keep` is asked by each statement.
 */
export async function clearSetting(env: Env, name: string, actorId: string, endSessions: "oidc" | "google" | false = false, keep = NO_CONDITION): Promise<{ removed: boolean; ended: number }> {
  checkName(name);
  await initializeDatabase(env);
  const remove = env.DB.prepare(`DELETE FROM app_secrets WHERE name = ? AND ${keep.sql} RETURNING 1`).bind(name, ...keep.args);
  const event = adminEventStatement(env, { actorId, event: "setting_cleared", payload: { name } }, IF_CHANGED);
  if (!endSessions) return { removed: !!(await env.DB.batch([remove, event]))[0].results?.length, ended: 0 };
  const [ended, removed] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM sessions WHERE method = ? AND EXISTS (SELECT 1 FROM app_secrets WHERE name = ?) AND ${keep.sql} RETURNING 1`).bind(endSessions, name, ...keep.args),
    remove,
    event,
  ]);
  return { removed: !!removed.results?.length, ended: ended.results?.length ?? 0 };
}

/**
 * Connected apps' secrets (src/integrations/app-secret.ts). Not settings: no status lists them. Each connect saves its
 * own row, and the connection's record in KV names it, so a record always goes with its own secret or with none.
 *
 * KV can show an old record elsewhere for about a minute. So a row that was replaced stays for a while, blank: that
 * tells an old copy of the record (try again, and never write it back) from a secret that is lost (connect again).
 * The row `plain` says the same about records from before, which held the secret themselves.
 */
const appSecret = (provider: string, id: string) => `integration:${provider}:${id}`;
const PLAIN = "plain";
/** For this long a blank row means "an old copy". A record that is still there after that is the real one. */
const REPLACED_MS = 10 * 60_000;

/** Which secret a record goes with. Without an id it is one from before, last written at `updatedAt`. */
export interface AppSecretRef { provider: string; id?: string; updatedAt?: number }
/**
 * `stale`: it is lost. `replaced`: the record asked about is an old copy. undefined: cannot be told now.
 * `ended`: a record from before whose disconnect was cut off. The secret in it counts no more, however long ago that was.
 */
export type AppSecret = string | { stale: true; ended?: true } | { replaced: true } | undefined;

/** Ids of secrets that were moved out of a record from before. A connect's have no such start. */
const MOVED = "moved-";
export const isMovedSecret = (id: string | undefined): boolean => !!id?.startsWith(MOVED);

/** The app's plain secrets were replaced, or it was disconnected, since `updatedAt`: args are the row's name and that time. */
const PLAIN_ENDED = `EXISTS (SELECT 1 FROM app_secrets WHERE name = ? AND updated_at >= ?)`;

/**
 * Saves it under an id of its own and returns that, with the activity log's lines about it in the same transaction. Throws like saveSetting.
 * `movedFrom`: it comes out of a record from before, last written then, and lands only while no disconnect came after that.
 */
export async function saveAppSecret(env: Env, provider: string, text: string, actorId: string, events: AdminEvent[] = [], movedFrom?: number): Promise<string> {
  const moved = movedFrom !== undefined;
  const id = (moved ? MOVED : "") + crypto.randomUUID();
  const { write } = await sealedWrite(env, appSecret(provider, id), text, actorId, moved ? { sql: `NOT ${PLAIN_ENDED}`, args: [appSecret(provider, PLAIN), movedFrom] } : NO_CONDITION);
  // Each line follows a row that was written: the secret's, then the line before.
  if (!(await env.DB.batch([write, ...events.map((event) => adminEventStatement(env, event, IF_CHANGED))]))[0].results?.length) throw new TeamAdminError(409, KEY_CHANGED, "changed");
  return id;
}

/** Each one's secret, in the order asked. One query for all. */
export async function readAppSecrets(env: Env, refs: AppSecretRef[]): Promise<AppSecret[]> {
  const { rows, record } = await savedRows(env);
  const key = await readKey(env, record);
  return Promise.all(refs.map(async ({ provider, id, updatedAt }) => {
    const row = rows.get(appSecret(provider, id ?? PLAIN));
    if (row?.ciphertext) return unseal(key, row);
    const old = row && (id !== undefined || (updatedAt ?? 0) <= row.updatedAt);
    if (old && Date.now() - row.updatedAt < REPLACED_MS) return { replaced: true as const };
    return { stale: true as const, ...(old && id === undefined && { ended: true as const }) };
  }));
}

/** Far longer than one refresh with its timeout and three tries to save: a second run would spend the same key again. One that was cut off holds it this long. */
const RENEW_LEASE_MS = 5 * 60_000;

/**
 * Replaces a secret in its own row, so the record in KV goes on naming it. `next` gets the saved one and returns the new
 * one, or the same when nothing is to be done. It may use up the old one for good: so one run at a time, and only once
 * the settings key is there to seal the new one. Throws when another run is at it, or the app was disconnected meanwhile.
 */
export async function renewAppSecret(env: Env, provider: string, id: string, next: (current: string) => Promise<string>): Promise<string> {
  await keyForWrite(env);
  const lease = `RENEW:${provider}:${id}`;
  const mine = crypto.randomUUID();
  const now = Date.now();
  const got = await env.DB.prepare(
    `INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, ?, '', ?)
     ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE sign_in_state.updated_at < ? RETURNING 1`,
  ).bind(lease, mine, now, now - RENEW_LEASE_MS).all();
  if (!got.results?.length) throw new TeamAdminError(503, "Another sync is running. Try again in a few minutes.");
  try {
    const [current] = await readAppSecrets(env, [{ provider, id }]);
    if (typeof current !== "string") throw pending();
    const made = await next(current);
    if (made === current) return current;
    const name = appSecret(provider, id);
    // A disconnect blanks the row: that one wins.
    const save = async () => (await (await sealedWrite(env, name, made, "", { sql: `EXISTS (SELECT 1 FROM app_secrets WHERE name = ? AND ciphertext <> '')`, args: [name] })).write.all()).results?.length;
    // The old one is used up, so a database that fails once is asked again.
    if (!(await save().catch(save).catch(save))) throw new TeamAdminError(409, KEY_CHANGED, "changed");
    return made;
  } finally {
    await env.DB.prepare(`DELETE FROM sign_in_state WHERE name = ? AND value = ?`).bind(lease, mine).run().catch(() => {});
  }
}

/** For a secret no record names. */
export async function dropAppSecret(env: Env, provider: string, id: string): Promise<void> {
  await env.DB.prepare(`DELETE FROM app_secrets WHERE name = ?`).bind(appSecret(provider, id)).run();
}

/** Whether the app was disconnected after its record from before was last written: nothing of it is saved, and it was connected no more. */
export async function disconnectedSince(env: Env, provider: string, updatedAt: number): Promise<boolean> {
  return !!(await env.DB.prepare(`SELECT 1 WHERE ${PLAIN_ENDED} AND NOT EXISTS (SELECT 1 FROM app_secrets WHERE name LIKE ? AND ciphertext <> '')`)
    .bind(appSecret(provider, PLAIN), updatedAt, appSecret(provider, "%")).first());
}

/**
 * Blanks the secrets of this app except `keep`: the one of the record that was replaced (`old`), and all saved up to
 * `upTo`. A disconnect passes the moment it began, and takes every moved one too (`moved`): that is the secret it ends,
 * whenever it was sealed. Otherwise it is two minutes ago, because a newer one can belong to a connect that is still
 * running. `event`: the activity log's line for a disconnect, in the same transaction.
 * shortcut: so the secret of a connect that lost to another one at the same moment stays, sealed and unused, until the
 * next connect or disconnect of that app. A nightly pass would take it sooner.
 */
export async function retireAppSecrets(env: Env, provider: string, { old = "", keep = "", upTo = Date.now() - KEY_VISIBLE_MS, moved = false }, event?: AdminEvent): Promise<void> {
  await initializeDatabase(env);
  const now = Date.now();
  const mine = appSecret(provider, "%");
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM app_secrets WHERE name LIKE ? AND ciphertext = '' AND updated_at <= ?`).bind(mine, now - REPLACED_MS),
    env.DB.prepare(`UPDATE app_secrets SET ciphertext = '', iv = '', updated_at = ?1 WHERE name LIKE ?2 AND ciphertext <> '' AND name <> ?3 AND (name = ?4 OR updated_at <= ?5 OR (?6 AND name LIKE ?7))`)
      .bind(now, mine, appSecret(provider, keep), appSecret(provider, old), upTo, moved ? 1 : 0, appSecret(provider, `${MOVED}%`)),
    env.DB.prepare(`INSERT INTO app_secrets (name, ciphertext, iv, key_id, updated_by, updated_at) VALUES (?, '', '', '', '', ?)
      ON CONFLICT(name) DO UPDATE SET updated_at = MAX(updated_at, excluded.updated_at)`).bind(appSecret(provider, PLAIN), now),
    ...(event ? [adminEventStatement(env, event)] : []),
  ]);
}

/**
 * The webhook box's key. NOTIFY_KEY, when set, still wins, so webhooks sealed under it keep opening. Without
 * it the box key is derived from the settings key with HKDF, made through the same guarded path as a save on the
 * first seal (`create`, which can throw the same 503) and never on an open, which throws that 503 while a key made
 * moments ago is not visible here yet. If NOTIFY_KEY is removed later,
 * webhooks sealed under it no longer open and have to be added again, as when it changed before.
 */
export async function notifyKey(env: Env, create = true): Promise<CryptoKey | string | null> {
  if (create) return (await notifySealKey(env)).key;
  const secret = env.NOTIFY_KEY?.trim();
  if (secret) return secret;
  const record = await currentRecord(env);
  const key = await keyFor(env, record);
  // Made moments ago and not visible here yet: a 503, so a delivery tries again instead of giving up.
  if (!key && record && !visibleYet(record)) throw pending();
  return key?.notify ?? null;
}

/** The box's key for a seal, and the id that must still be in `app_settings_key` when the sealed value is written: null under NOTIFY_KEY. */
export async function notifySealKey(env: Env): Promise<{ key: CryptoKey | string; id: string | null }> {
  const secret = env.NOTIFY_KEY?.trim();
  if (secret) return { key: secret, id: null };
  const made = await keyForWrite(env);
  return { key: made.notify, id: made.id };
}

/**
 * What seals a passkey sign-in's challenge in the browser. `create` makes the settings key when there is none, and
 * can throw like a save. Without it, null while no key is readable here.
 */
export async function passkeyKey(env: Env, create: boolean): Promise<CryptoKey | null> {
  if (create) return (await keyForWrite(env)).passkey;
  return (await keyFor(env, await currentRecord(env)))?.passkey ?? null;
}

/** The recorded key is gone and values depend on it: keyForWrite makes no new one, so no passkey signs in until a reset. */
export async function settingsKeyLost(env: Env): Promise<boolean> {
  const record = await currentRecord(env);
  if (!record) return false;
  const { key, pending: waiting, unavailable } = await readKey(env, record);
  return !key && !waiting && !unavailable && !(await env.DB.prepare(`SELECT 1 WHERE ${NOTHING_SEALED}`).first());
}

/** What an emailed sign-in code is hashed with (src/email-codes/codes.ts), as passkeyKey. */
export async function emailCodeKey(env: Env, create: boolean): Promise<CryptoKey | null> {
  if (create) return (await keyForWrite(env)).emailCode;
  return (await keyFor(env, await currentRecord(env)))?.emailCode ?? null;
}
