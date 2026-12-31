/**
 * A connected app's secret is sealed in D1 beside the saved settings, and its key is in KV (src/settings/secrets.ts):
 * the record in KV holds none, because the key is in that same store. The record names its secret (`secretId`), so a
 * record in hand always goes with its own. A record from before still holds it as `credentials.token`, which then
 * counts, until its next write moves it.
 */
import type { Env } from "../env";
import { dropAppSecret, readAppSecrets, saveAppSecret, type AppSecretRef } from "../settings/secrets";
import type { IntegrationEnv, IntegrationRecord } from "./framework";

export const CONNECT_AGAIN = "The saved secret can no longer be read. Connect again; what is already synced stays.";
/** The app itself no longer lets this connection in. The card then has its Connect button again. */
export const SIGN_IN_ENDED = "The sign-in has ended. Connect again; what is already synced stays.";
const NOT_NOW = "The saved secret cannot be read right now. The next sync tries again.";
export const JUST_CHANGED = "This connection was changed a moment ago. Try again in a minute.";

export const secretRef = (provider: string, record: IntegrationRecord): AppSecretRef =>
  ({ provider, id: record.credentials?.secretId, updatedAt: record.updatedAt });
const hasDb = (env: IntegrationEnv): env is Env => !!(env as Partial<Env>).DB;
const isEnded = (secret: unknown) => typeof secret === "object" && secret !== null && "ended" in secret;
const isReplaced = (secret: unknown) => typeof secret === "object" && secret !== null && "replaced" in secret;

/** Throws a message for the connection's own error line. `provider` is the caller's, never the record's word for it. */
export async function tokenOf(env: IntegrationEnv, provider: string, record: IntegrationRecord): Promise<string> {
  const { token } = record.credentials;
  if (!hasDb(env)) return token;
  const [secret] = await readAppSecrets(env, [secretRef(provider, record)]).catch(() => { throw new Error(NOT_NOW); });
  if (isReplaced(secret)) throw new Error(JUST_CHANGED);
  if (token && !isEnded(secret)) return token;
  if (typeof secret === "string") return secret;
  throw new Error(secret ? CONNECT_AGAIN : NOT_NOW);
}

/** Whether this is the connection's record and not an old copy that KV still shows here. Not known counts as no. */
export const isCurrent = (env: Env, provider: string, record: IntegrationRecord): Promise<boolean> =>
  readAppSecrets(env, [secretRef(provider, record)]).then(([own]) => !isReplaced(own), () => false);

/**
 * Before a record is written back: whether it is the current one (`unknown`: D1 could not be read, twice), and the id
 * its plain secret was sealed under, if it had one. One that cannot be sealed now stays in the record: losing the write
 * would lose the item map. `ended`: a disconnect took its plain secret away and was cut off before the record went.
 */
export async function beforeWrite(env: Env, provider: string, record: IntegrationRecord): Promise<{ state: "current" | "replaced" | "ended" | "unknown"; movedTo?: string }> {
  const token = record.credentials?.token;
  let movedTo: string | undefined;
  if (token) try {
    movedTo = await saveAppSecret(env, provider, token, String(record.config?.connectedByUserId ?? ""), [], record.updatedAt ?? 0);
  } catch (e) {
    console.error(`The secret of ${provider} could not be encrypted yet; the next write tries again:`, e);
  }
  const ask = () => readAppSecrets(env, [secretRef(provider, record), { provider, id: movedTo }]);
  const read = await ask().catch(ask).catch(() => null);
  if (movedTo && read?.[1] !== token) {
    await dropAppSecret(env, provider, movedTo).catch((e) => console.error(`An unused secret of ${provider} was not removed:`, e));
    movedTo = undefined;
  }
  return { state: !read ? "unknown" : isReplaced(read[0]) ? "replaced" : token && isEnded(read[0]) ? "ended" : "current", movedTo };
}
