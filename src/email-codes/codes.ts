/**
 * Sign-in codes sent by email. A code opens an account only in the browser that asked for it, once, within ten minutes.
 *
 * What is kept is one row of `sign_in_attempts` under the hash of a secret that only that browser has: whose code it is and a keyed
 * hash of it, never the code. An address that no code opens gets the same row, the same statements and the same answer; the
 * mail goes out after the answer. The counters are rows there too, so they hold across every instance of the Worker. A full
 * counter only stops more mail: a code already sent still works, and every other way to sign in is untouched.
 */
import { liveSessionSql } from "../lib/live-session";
import { EMAIL_SENDER, resolveConfig, type Config } from "../config";
import type { Env } from "../env";
import { ssoIssuerNow } from "../oidc/client";
import { hostCookie, readCookie } from "../lib/http";
import { ensureIdentityReady, hashToken } from "../lib/identity";
import { generateToken, TeamAdminError } from "../lib/team-admin";
import { missingForEmail, sendEmail } from "../notify/email";
import { OWNER_ID_SQL } from "../lib/tenancy";
import { passkeysAllowed } from "../oauth/sign-in-settings";
import { addressOf } from "../networks/check";
import { parseRange, show } from "../networks/address";
import { emailCodeKey } from "../settings/secrets";
import { addressConfirmedSql, codeOpensSql, codesForSql, EMAIL_CODES } from "./address";
import { codeMail, type MailFor, type Words } from "./words";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CODE_MS = 10 * MINUTE;
const TRIES = 5;
const COOKIE = "__Host-sb_code";
/** When the last code could not be sent, for the owner to see. Never on the sign-in page: it would say that an address is known. */
export const EMAIL_CODES_FAILED = "EMAIL_CODES_FAILED";

/** Each: how many, in how long, and how many a day. An address has room for two people who ask from different places. */
const LIMITS = {
  client: [10, 15 * MINUTE],
  /** All together, so that a flood cannot use up the rows a day the free plan may write: 1000 are about a sixth of them. */
  all: [100, HOUR, 1000],
  clientAndAddress: [3, HOUR],
  /** A session lasts a day, so somebody needs one code a day for each device, and one for each AI app they connect: 20 leaves room for lost ones. */
  address: [6, HOUR, 20],
  person: [5, HOUR],
  /** Mails to addresses a person's account had before (notice.ts). */
  told: [5, HOUR],
  /** Mails to a person's own confirmed address that a sign-in was added (notice.ts). */
  added: [5, HOUR, 10],
  /** Invites that all People managers send, together (src/people/manager.ts). They can add any address, so this is what one of them can make this Brain Locker send. */
  invites: [50, DAY, 50],
} as const;

const utf8 = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (text: string) => new Uint8Array((text.match(/../g) ?? []).map((pair) => parseInt(pair, 16)));
const message = (...parts: unknown[]) => utf8.encode(JSON.stringify(parts));
const mac = async (key: CryptoKey, ...parts: unknown[]) => hex(await crypto.subtle.sign("HMAC", key, message(...parts)));

/** Eight digits, each as likely as any other. */
export function newCode(random = () => crypto.getRandomValues(new Uint32Array(1))[0]): string {
  let n: number;
  do n = random(); while (n >= 4_200_000_000);
  return String(n % 100_000_000).padStart(8, "0");
}

// ── Whether codes can be used ───────────────────────────────────────────────

export type Switch = "off" | "on" | "admins";
export async function readSwitch(env: Env): Promise<Switch> {
  await ensureIdentityReady(env);
  const value = (await env.DB.prepare(`SELECT value FROM sign_in_state WHERE name = '${EMAIL_CODES}'`).first<{ value: string }>())?.value;
  return value === "on" || value === "admins" ? value : "off";
}

export async function mailReady(env: Env, config: Readonly<Config>): Promise<boolean> {
  if (config.EMAIL_PROVIDER === "off" || !EMAIL_SENDER.test(config.EMAIL_FROM)) return false;
  return !(await missingForEmail(env))[config.EMAIL_PROVIDER as "resend" | "smtp2go" | "cloudflare"];
}

/** "off": nobody is to learn more. "not_now": switched on, but no mail can be sent or only single sign-on may be used. */
export async function codesState(env: Env): Promise<"off" | "not_now" | "ready"> {
  if ((await readSwitch(env)) === "off") return "off";
  return (await passkeysAllowed(env)) && (await mailReady(env, await resolveConfig(env))) ? "ready" : "not_now";
}
export const codesOffered = async (env: Env): Promise<boolean> => (await codesState(env)) === "ready";

// ── Counting ───────────────────────────────────────────────────────────────

/** Room for one more in the counter `c`: `n` were counted until `h`, and `d` since the row began. ?3 is now. */
const room = (c: string, most: number | string, day: number | string) =>
  `(json_extract(${c}.payload, '$.d') < ${day} AND (json_extract(${c}.payload, '$.h') <= ?3 OR json_extract(${c}.payload, '$.n') < ${most}))`;
/** Counts one, and answers a row only while there is room, also in the day if the limit has one. A full one is not written again. `when`: SQL that has to hold as well. */
function count(env: Env, name: string, [most, during, day]: readonly [number, number, number?], now: number, when = "1"): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO sign_in_attempts (state_hash, payload, expires_at) SELECT ?1, json_object('n', 1, 'h', ?5, 'd', 1), ?2 WHERE ${when}
     ON CONFLICT (state_hash) DO UPDATE SET
       payload = CASE WHEN sign_in_attempts.expires_at <= ?3 THEN excluded.payload
         WHEN json_extract(sign_in_attempts.payload, '$.h') <= ?3 THEN json_set(excluded.payload, '$.d', json_extract(sign_in_attempts.payload, '$.d') + 1)
         ELSE json_set(sign_in_attempts.payload, '$.n', json_extract(sign_in_attempts.payload, '$.n') + 1, '$.d', json_extract(sign_in_attempts.payload, '$.d') + 1) END,
       expires_at = CASE WHEN sign_in_attempts.expires_at <= ?3 THEN excluded.expires_at ELSE sign_in_attempts.expires_at END
     WHERE sign_in_attempts.expires_at <= ?3 OR ${room("sign_in_attempts", "?4", "?6")}
     RETURNING 1`,
  ).bind(name, now + (day ? DAY : during), now, most, now + during, day ?? Number.MAX_SAFE_INTEGER);
}
const IF_COUNTED = "changes() > 0";
/** Whether the counter has room for one more, without counting. ?3 is now. */
const hasRoom = (name: string, [most, , day]: readonly [number, number, number]) =>
  `NOT EXISTS (SELECT 1 FROM sign_in_attempts x WHERE x.state_hash = '${name}' AND x.expires_at > ?3 AND NOT ${room("x", most, day)})`;
/** Each new client is a row of its own, so none is written while everybody together has had their share. */
const ROOM_FOR_ALL = hasRoom("codes.all", LIMITS.all);
const counted = (result: D1Result<unknown>) => (result.results ?? []).length > 0;

/** Whether one more mail may go to an address this person's account had. They can type any address, and each change tells the last one. */
export const mayTellOldAddress = async (env: Env, userId: string): Promise<boolean> =>
  counted(await count(env, `told.${userId}`, LIMITS.told, Date.now()).all());

/** Whether one more mail may say that a sign-in was added to this person's account. Whoever is signed in as them could add and remove one again and again. */
export const mayTellSignInAdded = async (env: Env, userId: string): Promise<boolean> =>
  counted(await count(env, `added.${userId}`, LIMITS.added, Date.now()).all());

const INVITES = "invites.people";
/** For the statement that makes a People manager's invite, with now as ?3. The next one in the batch counts it, if it was made. */
export const ROOM_FOR_INVITE = hasRoom(INVITES, LIMITS.invites);
export const countInvite = (env: Env, now: number): D1PreparedStatement => count(env, INVITES, LIMITS.invites, now, IF_COUNTED);
export const tooManyInvites = () => new TeamAdminError(429, `People managers can send ${LIMITS.invites[2]} invites a day, all together, and that many were sent. Try again tomorrow, or ask an admin to invite them.`, "too_many_invites");

/** An IPv6 client changes its address at will inside its network, so the network is what counts. */
function clientOf(request: Request): string {
  const at = addressOf(request);
  return !at ? "unknown" : at.bits === 32 ? show(at) : show(parseRange(`${show(at)}/64`)!);
}

// ── Asking for one and using it ─────────────────────────────────────────────

interface Kept { user: string; at: number; address: string; mac: string; tries: number }

/** Writes the row, and clears away a few old ones: a flood must not leave more than the night can delete. */
async function keep(env: Env, row: string, kept: Omit<Kept, "tries">, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO sign_in_attempts (state_hash, payload, expires_at) VALUES (?1, ?2, ?3)
      ON CONFLICT (state_hash) DO UPDATE SET payload = excluded.payload, expires_at = excluded.expires_at`).bind(row, JSON.stringify({ ...kept, tries: 0 }), now + CODE_MS),
    env.DB.prepare(`DELETE FROM sign_in_attempts WHERE state_hash IN (SELECT state_hash FROM sign_in_attempts WHERE expires_at <= ? LIMIT 5)`).bind(now),
  ]);
}

/** Counts the try before it looks, so that many at once are not more. A right one is used up here, by the first that asks. */
async function take(env: Env, key: CryptoKey, row: string, code: string, ...bound: string[]): Promise<Kept | "wrong" | "over"> {
  const now = Date.now();
  const found = await env.DB.prepare(
    `UPDATE sign_in_attempts SET payload = json_set(payload, '$.tries', json_extract(payload, '$.tries') + 1)
      WHERE state_hash = ? AND expires_at > ? AND json_extract(payload, '$.tries') < ${TRIES} RETURNING payload`,
  ).bind(row, now).first<{ payload: string }>();
  if (!found) return "over";
  const kept = JSON.parse(found.payload) as Kept;
  const right = await crypto.subtle.verify("HMAC", key, unhex(kept.mac), message(row, kept.user, kept.at, kept.address, ...bound, code));
  if (!right || !kept.user) return kept.tries >= TRIES ? "over" : "wrong";
  // Only the code that was checked: a newer one for the same session can be in the row by now.
  return (await env.DB.prepare(`DELETE FROM sign_in_attempts WHERE state_hash = ? AND json_extract(payload, '$.mac') = ? RETURNING 1`).bind(row, kept.mac).first()) ? kept : "over";
}

async function send(env: Env, to: string, code: string, host: string, words: Words, why: MailFor): Promise<boolean> {
  const config = await resolveConfig(env);
  const sent = await sendEmail(env, config, { to, id: crypto.randomUUID(), ...codeMail(words, why, code, host) });
  if (!sent.ok) console.error("A code could not be sent:", sent.error);
  await (sent.ok
    ? env.DB.prepare(`DELETE FROM sign_in_state WHERE name = '${EMAIL_CODES_FAILED}'`)
    : env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES ('${EMAIL_CODES_FAILED}', '', '', ?)
        ON CONFLICT (name) DO UPDATE SET updated_at = excluded.updated_at`).bind(Date.now())).run();
  return sent.ok;
}

/** A form on another site could have this browser ask for mail. A browser that sends no such header is old, and the counters hold there too. */
export const isFormFromElsewhere = (request: Request): boolean =>
  request.method !== "GET" && !["same-origin", "none", null].includes(request.headers.get("Sec-Fetch-Site"));

const rowOf = (browser: string) => hashToken(`code.${browser}`);
export const clearCode = () => hostCookie(COOKIE, "", 0);

/** What a code of the sign-in page opens. It is part of what is hashed, so the mail says the truth and a code for the one never opens the other. */
export type Opens = "dashboard" | "app";

/** Sends a code if this address opens an account, and answers alike if not. "busy": this client, or everybody together, asked too often. */
export async function askForCode(request: Request, env: Env, ctx: ExecutionContext, address: string, opens: Opens, words: Words): Promise<{ cookie: string } | "busy" | "not_now"> {
  const key = await emailCodeKey(env, false);
  if (!key) return "not_now";
  const now = Date.now();
  const client = clientOf(request);
  const small = address.toLowerCase();
  const names = await Promise.all([mac(key, "client", client), mac(key, "client+address", client, small), mac(key, "address", small)]);
  const sso = await ssoIssuerNow(env);
  const [byClient, byAll, found] = await env.DB.batch<{ id: string; email: string; at: number }>([
    count(env, names[0], LIMITS.client, now, ROOM_FOR_ALL),
    count(env, "codes.all", LIMITS.all, now, IF_COUNTED),
    env.DB.prepare(`SELECT u.id, u.email, u.email_confirmed_at AS at FROM users u WHERE lower(u.email) = lower(?) AND ${codeOpensSql("u", "?")}`).bind(address, sso),
  ]);
  if (!counted(byClient) || !counted(byAll)) return "busy";
  const [byPair, byAddress] = await env.DB.batch([count(env, names[1], LIMITS.clientAndAddress, now), count(env, names[2], LIMITS.address, now, IF_COUNTED)]);
  const person = counted(byPair) && counted(byAddress) ? found.results[0] : undefined;

  const browser = (await generateToken()).token;
  const [row, code] = [await rowOf(browser), newCode()];
  // Nobody's: no code opens it, whatever is typed.
  const whose = { user: person?.id ?? "", at: person?.at ?? 0, address: "" };
  await keep(env, row, { ...whose, mac: await mac(key, row, whose.user, whose.at, whose.address, opens, code) }, now);
  if (person) ctx.waitUntil(send(env, person.email, code, new URL(request.url).host, words, opens).catch((e) => { console.error("A code could not be sent:", e); }));
  return { cookie: hostCookie(COOKIE, browser, CODE_MS / 1000) };
}

/** Whose code this is. Whether they may still come in is asked by what is opened with it. */
export async function useCode(request: Request, env: Env, code: string, opens: Opens): Promise<{ user: string; at: number } | "wrong" | "over" | "not_now"> {
  const browser = readCookie(request, COOKIE);
  if (!browser) return "over";
  const key = await emailCodeKey(env, false);
  return key ? take(env, key, await rowOf(browser), code, opens) : "not_now";
}

/** The person whose code this was, while it would still open their account. */
export const codePerson = async (env: Env, by: { user: string; at: number }): Promise<{ id: string; name: string } | null> =>
  env.DB.prepare(`SELECT u.id, u.name FROM users u WHERE u.id = ? AND u.email_confirmed_at = ? AND ${codeOpensSql("u", "?")}`).bind(by.user, by.at, await ssoIssuerNow(env)).first();

// ── Confirming one's own address ────────────────────────────────────────────

/** How the address of `userId` stands. `can`: codes are for this person, and the address is theirs alone. */
export async function ownAddress(env: Env, userId: string): Promise<{ address: string | null; confirmed: boolean; can: boolean; owner: boolean }> {
  const row = await env.DB.prepare(
    `SELECT u.email AS address, ${addressConfirmedSql("u")} AS confirmed, ${codesForSql("u", "?2")} AND ${ALONE_SQL} AS can, u.id = ${OWNER_ID_SQL} AS owner FROM users u WHERE u.id = ?1`,
  ).bind(userId, await ssoIssuerNow(env)).first<{ address: string | null; confirmed: number | null; can: number; owner: number }>();
  return { address: row?.address ?? null, confirmed: !!row?.confirmed, can: !!row?.can, owner: !!row?.owner };
}
const ALONE_SQL = `NOT EXISTS (SELECT 1 FROM users other WHERE other.id <> u.id AND lower(other.email) = lower(u.email) AND (other.removed_at IS NULL OR other.removed_at = 0))`;

const NOT_NOW = () => new TeamAdminError(503, "No code can be sent right now. Ask the owner to check the email settings", "email_not_ready");
const rowOfOwn = (userId: string, session: string) => hashToken(`confirm.${userId}.${session}`);

/** `session`: the hash of the one they are signed in with, and the only one the code works in. */
export async function askToConfirm(request: Request, env: Env, userId: string, session: string, words: Words): Promise<void> {
  if ((await codesState(env)) !== "ready") throw NOT_NOW();
  const { address, confirmed, can } = await ownAddress(env, userId);
  if (!address || !can) throw new TeamAdminError(409, "This account cannot use codes", "not_for_you");
  if (confirmed) throw new TeamAdminError(409, "This address is confirmed already", "already_confirmed");
  const key = await emailCodeKey(env, false);
  if (!key) throw NOT_NOW();
  const now = Date.now();
  const [byPerson, byAddress] = await env.DB.batch([
    count(env, await mac(key, "person", userId), LIMITS.person, now), count(env, await mac(key, "address", address.toLowerCase()), LIMITS.address, now, IF_COUNTED),
  ]);
  if (!counted(byPerson) || !counted(byAddress)) throw new TeamAdminError(429, "Too many codes were asked for. Try again later", "too_many_codes");
  const [row, code] = [await rowOfOwn(userId, session), newCode()];
  await keep(env, row, { user: userId, at: 0, address, mac: await mac(key, row, userId, 0, address, code) }, now);
  if (!(await send(env, address, code, new URL(request.url).host, words, "confirm"))) throw NOT_NOW();
}

/** Everything is asked again in the write: the address, the session, the switch, and that nobody else has the address. */
export async function confirmAddress(env: Env, userId: string, session: string, code: string): Promise<void> {
  const key = await emailCodeKey(env, false);
  if (!key) throw NOT_NOW();
  const kept = await take(env, key, await rowOfOwn(userId, session), code);
  if (kept === "wrong") throw new TeamAdminError(400, "That is not the code", "wrong_code");
  const now = Date.now();
  const done = kept !== "over" && await env.DB.prepare(
    `UPDATE users AS u SET email_confirmed = lower(u.email), email_confirmed_at = ?1
      WHERE u.id = ?2 AND u.email = ?3 AND ${codesForSql("u", "?5")} AND ${ALONE_SQL} AND NOT ${addressConfirmedSql("u")}
        AND EXISTS (SELECT 1 FROM sessions s WHERE s.id_hash = ?4 AND s.user_id = u.id AND s.method <> 'email' AND ${liveSessionSql("s", "?1")})
      RETURNING id`,
  ).bind(now, userId, kept.address, session, await ssoIssuerNow(env)).first();
  if (!done) throw new TeamAdminError(410, "This code is used up or too old. Ask for a new one", "code_over");
}
