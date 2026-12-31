/**
 * Brain Locker — integration framework.
 *
 * Provider-agnostic machinery for mirroring external sources into memory.
 * Each provider (src/integrations/<provider>.ts) supplies an
 * IntegrationProvider; the registry in src/integrations/index.ts wires them
 * together so the Worker's routes, cron, and settings UI never hardcode a
 * provider.
 *
 * Design notes:
 * - All integration state but the token (app-secret.ts) lives in
 *   OAUTH_KV under `integrations:<provider>` — one JSON blob per provider. KV
 *   is deliberate: the namespace is already provisioned in every deployment,
 *   so shipping a provider is a pure code deploy with no schema migration, and
 *   the access pattern (read once at sync start, write once at the end) is
 *   exactly what KV wants.
 * - Synced items are MIRRORS: the external tool is the source of truth. Every
 *   sync replaces a mirrored entry's content wholesale, dedupe is by external
 *   item id (the itemMap), and an item that disappears upstream deletes its
 *   mirror. Mirrors therefore bypass captureEntry's duplicate/contradiction
 *   pipeline — MirrorStore below is the narrow write surface a sync needs,
 *   implemented by index.ts.
 * - Sync work per call is bounded (Workers subrequest limits, especially on
 *   the free plan). Outcomes report `remaining` so callers loop until it hits
 *   0 — same pattern as POST /vectorize-pending.
 */

import type { Env } from "../env";
import { disconnectedSince, dropAppSecret, retireAppSecrets } from "../settings/secrets";
import { beforeWrite } from "./app-secret";

export interface IntegrationEnv {
  OAUTH_KV: KVNamespace;
}

// ─── Provider interface ───────────────────────────────────────────────────────
// The whole contract a new provider must implement. Deliberately thin: how a
// provider lists changes, fetches content, and detects deletions is private to
// it — sync semantics differ too much between APIs (Notion: full listing +
// completeness-gated deletion sweep; cursor-native APIs: incremental exports)
// to abstract further from one data point.

export interface IntegrationProvider {
  id: string;   // registry key, entry `source` value, and URL segment (/integrations/<id>/…)
  name: string; // display name for the settings UI
  // Optional presentational hints for the settings UI (registry-driven cards).
  connectLabel?: string;       // input label, e.g. "Paste your secret iCal URL"
  connectPlaceholder?: string; // input placeholder
  connectHint?: string;        // where to find the secret (may contain safe HTML)
  category?: string;           // settings-UI grouping id: "knowledge" | "calendar" | "email"
  // Validate a pasted token against the provider's API; returns an account /
  // workspace label for the UI's "Connected to …" confirmation. Throws with a
  // user-presentable message when the token is rejected.
  validateToken(token: string): Promise<string>;
  // For an app one signs in to instead of pasting a key. The connect route then gets what the browser came back with.
  signIn?: {
    // `address`: as typed, for an app people can host themselves.
    start(origin: string, address?: unknown): Promise<SignInStart>;
    // Returns the secret to save, or throws like validateToken.
    finish(input: string, origin: string): Promise<string>;
    // Ends the access at the app. Never throws.
    end(secret: string): Promise<void>;
    // For an app people can also host themselves: `start` then takes its address, and this is the one a connection uses.
    selfHosted?: boolean;
    siteOf?(secret: string): string | undefined;
  };
  // Run one bounded sync batch against the stored record.
  sync(env: IntegrationEnv, store: MirrorStore): Promise<SyncOutcome>;
}

/** Where to send the browser, and what it keeps until it comes back with the same `state`. */
export interface SignInStart { url: string; state: string; keep: Record<string, string> }

export type SyncOutcome =
  // `skipped`: items whose text held a credential (SECRET_CHECK), or a card number or the like for a shared locker (SENSITIVE_CHECK block).
  // `savedSensitive`: the same kind of text saved in mode warn. Both present only when there were some.
  // `removed`: items that changed, but whose memory a person had deleted here. Present only when there were some.
  | { ok: true; created: number; updated: number; deleted: number; failed: number; removed?: number; skipped?: number; savedSensitive?: number; remaining: number; total: number }
  | { ok: false; error: string };

// ─── Integration record (the KV blob) ─────────────────────────────────────────

export interface ItemMapEntry {
  entryId: string; // the mirrored entry's id in D1
  version: string; // the item's change marker (e.g. Notion's last_edited_time) when mirrored
  /** Set while the latest version of the item was refused for holding a credential: the entry keeps its last clean text. Cleared by the next version that syncs. */
  skipped?: true;
  /** A person deleted the memory here. The item is left alone until the memory is back from the trash, or the item was gone at the source and is there again. */
  removed?: true;
}

export interface IntegrationRecord {
  provider: string;
  authKind: "token"; // "oauth2" reserved for future providers that require it
  credentials: { token: string; secretId?: string }; // token is "" once it is sealed in D1 under secretId: read it with tokenOf (app-secret.ts)
  config: Record<string, unknown>; // escape hatch for future per-provider options
  status: "connected" | "error";
  workspaceName: string | null;
  lastSyncedAt: number | null;
  lastSyncError: string | null;
  /** Items left out because their text holds a credential (SECRET_CHECK), as of the last sync. Written with the sync's own save. */
  lastSkipped?: number;
  /** How often a sync saved a text with a card number or the like into a shared locker (SENSITIVE_CHECK warn), since the connection was made. */
  savedSensitive?: number;
  itemMap: Record<string, ItemMapEntry>;
  /**
   * Set while a disconnect purge is paging through the item map; syncs skip the record. Carries
   * the running totals, plus the cursor this page was computed from (`fromCursor`, undefined for
   * the first page) and the cursor it handed back (`nextCursor`, undefined once done): a repeated
   * call whose own cursor matches `fromCursor` is the same page again (its response was lost) and
   * must return this same state rather than reprocessing and double-counting it.
   */
  disconnecting?: { purged: number; skipped: number; fromCursor?: string; nextCursor?: string };
  /** Also says which connection this is: the same account connected again keeps it, another account gets a new one. */
  createdAt: number;
  updatedAt: number;
}

// The one narrowing rule for a mirror layer, on both the read and write side:
// anything that isn't the exact literal "company" is personal. Extracted so
// every call site agrees by construction rather than by everyone typing the
// same ternary — the divergence the union type otherwise can't catch.
export function narrowMirrorLayer(value: unknown): "company" | "personal" {
  return value === "company" ? "company" : "personal";
}

/**
 * The named team a company-layer connection saves to, or null for "the owner's oldest team".
 * A stored team under a personal layer is ignored, the same narrowing the layer itself gets.
 */
export function narrowMirrorTeam(config: Record<string, unknown> | undefined): string | null {
  const team = config?.mirrorTeamId;
  return narrowMirrorLayer(config?.mirrorWorkspace) === "company" && typeof team === "string" && team ? team : null;
}

/**
 * A sync began for one target and the connection now saves to another. Thrown for the item in hand so it is
 * retried; a provider that moves a checkpoint past its items must not move it when it sees this.
 */
export class MirrorTargetChangedError extends Error {
  constructor() {
    super("The connection's target changed during this sync; this item will be retried");
    this.name = "MirrorTargetChangedError";
  }
}

/** One string for where a connection saves, to tell whether it changed while a sync ran. */
export function mirrorTargetKey(config: Record<string, unknown> | undefined): string {
  return `${narrowMirrorLayer(config?.mirrorWorkspace)}:${narrowMirrorTeam(config) ?? ""}`;
}

// Prefixed so integration keys coexist with workers-oauth-provider's own
// token:/grant:/client: keys in the same namespace.
const INTEGRATIONS_KEY_PREFIX = "integrations:";

export async function loadIntegration(env: IntegrationEnv, provider: string): Promise<IntegrationRecord | null> {
  const raw = await env.OAUTH_KV.get(`${INTEGRATIONS_KEY_PREFIX}${provider}`);
  if (!raw) return null;
  try {
    const record = JSON.parse(raw) as any;
    // Migrate pre-registry blobs (first Notion release): pageMap/lastEdited →
    // itemMap/version. Persisted back on the next save; losing the map would
    // duplicate every mirror on the following sync.
    if (record.pageMap && !record.itemMap) {
      record.itemMap = Object.fromEntries(
        Object.entries(record.pageMap as Record<string, any>).map(([id, v]) => [
          id,
          { entryId: v.entryId, version: v.version ?? v.lastEdited ?? "" },
        ])
      );
      delete record.pageMap;
    }
    record.itemMap ??= {};
    return record as IntegrationRecord;
  } catch {
    return null;
  }
}

// Create-or-replace, for connect only — partial updates go through updateIntegration.
export async function saveIntegration(env: IntegrationEnv, record: IntegrationRecord): Promise<void> {
  await env.OAUTH_KV.put(`${INTEGRATIONS_KEY_PREFIX}${record.provider}`, JSON.stringify(record));
}

// The ONLY way to update part of an existing record. Every writer that held a
// record across awaited work and saved it back clobbered whatever landed in
// between — a mid-sync layer change most damagingly (#348). Reading fresh at
// save time shrinks the lost-update window from "the whole sync" to "the gap
// between this read and this put"; KV has no compare-and-swap, so the gap
// cannot be closed entirely, only made vanishingly small.
// Writes nothing and returns null when the connection is gone, when KV still shows an old copy of it here, or when it
// is no longer the one in `of`: a sync passes the record it began with, so its items never land in another account's.
// The same when D1 cannot say whether it is an old copy, except at the end of a sync whose secret was read at its start
// (`proved`) and is still the one named here: losing the item map then adds everything twice, and an old copy only names
// a secret that is gone. Not for a plain record from before: an old copy of that still works, so writing it would bring
// a disconnected account back.
export async function updateIntegration(
  env: IntegrationEnv,
  provider: string,
  mutate: (record: IntegrationRecord) => void,
  of?: IntegrationRecord,
  proved = false,
): Promise<IntegrationRecord | null> {
  let record = await loadIntegration(env, provider);
  if (!record) return null;
  let movedTo: string | undefined;
  /** When the record was last written, if it came with a plain secret that still counts. */
  let plainFrom: number | undefined;
  const db = (env as Partial<Env>).DB ? env as Env : null;
  if (db) {
    const { credentials, updatedAt } = record;
    const before = await beforeWrite(db, provider, record);
    // That took time, so read again. A secret of another revision is not the one that was moved.
    record = before.state === "replaced" ? null : await loadIntegration(env, provider);
    if (before.state === "unknown" && !(proved && !!of?.credentials.secretId && record?.credentials.secretId === of.credentials.secretId)) return null;
    const same = !!record && record.credentials.token === credentials.token && record.updatedAt === updatedAt;
    if (same && before.state === "ended") record!.credentials = { token: "" };
    else if (record?.credentials.token) plainFrom = record.updatedAt ?? 0;
    if (before.movedTo) {
      if (record && same) {
        record.credentials = { token: "", secretId: (movedTo = before.movedTo) };
      } else {
        await dropAppSecret(db, provider, before.movedTo).catch((e) => console.error(`An unused secret of ${provider} was not removed:`, e));
      }
    }
  }
  if (!record || (of && record.createdAt !== of.createdAt)) return null;
  mutate(record);
  await saveIntegration(env, record);
  // A disconnect that ended just before that write did not see it: it wins, and the record goes again. One that comes later removes it itself.
  if (plainFrom !== undefined) {
    const ask = () => disconnectedSince(db!, provider, plainFrom!);
    if (await ask().catch(ask).catch((e) => { console.error(`Whether ${provider} was disconnected meanwhile is not known:`, e); return false; })) {
      const live = await loadIntegration(env, provider);
      if (live?.createdAt === record.createdAt && live.credentials.secretId === movedTo) await deleteIntegration(env, provider);
      return null;
    }
  }
  if (movedTo) await retireAppSecrets(db!, provider, { keep: movedTo }).catch((e) => console.error(`Old secrets of ${provider} were not removed:`, e));
  return record;
}

// A sync's itemMap writes as deltas over its read snapshot (#348). The persisted
// write is the deltas, applied to a freshly read record; `get` is the sync's
// own working view (snapshot + earlier puts/deletes this run), which later
// iterations need to see just as the old in-place writes let them — a repeated
// key must update the mirror it just created, and a deleted one must not be
// deleted twice. Record only successful operations.
/** Items on a map left out because their text holds a credential: no entry at all, or an entry whose newest version was refused. */
export const countSkippedItems = (itemMap: Record<string, ItemMapEntry>): number =>
  Object.values(itemMap).filter((e) => !e.entryId || e.skipped).length;

/** Memories mirrored: an item left out for holding a credential is on the map with no entry, and one a person deleted here is not there. */
export const countMirrored = (itemMap: Record<string, ItemMapEntry>): number =>
  Object.values(itemMap).filter((e) => e.entryId && !e.removed).length;

/** What stands on the map for an item whose memory a person deleted here. No version, so it syncs once the memory is restored. */
export const removedHere = (entryId: string): ItemMapEntry => ({ entryId, version: "", removed: true });

/** The items to leave alone: deleted here by a person, and not restored since. One read, only when there are such items. */
export async function itemsLeftAlone(itemMap: Record<string, ItemMapEntry>, store: MirrorStore): Promise<Set<string>> {
  const removed = Object.entries(itemMap).filter(([, e]) => e.removed);
  if (!removed.length) return new Set();
  const live = await store.liveEntries(removed.map(([, e]) => e.entryId));
  return new Set(removed.filter(([, e]) => !live.has(e.entryId)).map(([key]) => key));
}

export class ItemMapDeltas {
  // Item ids are arbitrary upstream strings, so nothing here may treat a plain
  // object's inherited members ("constructor", "__proto__", ...) as entries:
  // pending state is Map/Set, and the snapshot is read by own property only.
  private puts = new Map<string, ItemMapEntry>();
  private deletes = new Set<string>();

  constructor(private snapshot: Record<string, ItemMapEntry>) {}

  get(key: string): ItemMapEntry | undefined {
    if (this.deletes.has(key)) return undefined;
    const put = this.puts.get(key);
    if (put) return put;
    return Object.hasOwn(this.snapshot, key) ? this.snapshot[key] : undefined;
  }

  put(key: string, entry: ItemMapEntry): void {
    this.deletes.delete(key);
    this.puts.set(key, entry);
  }

  delete(key: string): void {
    this.puts.delete(key);
    this.deletes.add(key);
  }

  applyTo(itemMap: Record<string, ItemMapEntry>): void {
    // defineProperty, not assignment: `itemMap["__proto__"] = x` would rewire
    // the prototype instead of creating the key.
    for (const [key, entry] of this.puts) {
      Object.defineProperty(itemMap, key, { value: entry, enumerable: true, writable: true, configurable: true });
    }
    for (const key of this.deletes) delete itemMap[key];
  }
}

export async function deleteIntegration(env: IntegrationEnv, provider: string): Promise<void> {
  await env.OAUTH_KV.delete(`${INTEGRATIONS_KEY_PREFIX}${provider}`);
}

// Connection status for the settings UI. Never exposes credentials — the token
// is write-only from the dashboard's perspective. Presentational hints pass
// through only when set, so providers that omit them (Notion) are unchanged.
export function integrationStatus(
  provider: Pick<IntegrationProvider, "id" | "name" | "connectLabel" | "connectPlaceholder" | "connectHint" | "category" | "signIn">,
  record: IntegrationRecord | null,
) {
  return {
    provider: provider.id,
    name: provider.name,
    connected: record !== null,
    status: record?.status ?? null,
    workspaceName: record?.workspaceName ?? null,
    lastSyncedAt: record?.lastSyncedAt ?? null,
    lastSyncError: record?.lastSyncError ?? null,
    ...(record?.lastSkipped ? { skippedCount: record.lastSkipped } : {}),
    ...(record?.savedSensitive ? { savedSensitiveCount: record.savedSensitive } : {}),
    itemCount: record ? countMirrored(record.itemMap) : 0,
    // Connection provenance. `mirrorWorkspace` is NARROWED here rather than
    // passed through, exactly as mirrorWriteContext narrows it: `config` is a
    // Record<string, unknown> escape hatch, and anything that is not "company"
    // is personal-by-default on the write path — so the readout has to agree
    // with the writer rather than with the blob.
    mirrorWorkspace: narrowMirrorLayer(record?.config?.mirrorWorkspace),
    // The id, not the name. Resolving it needs D1 and the caller's own team
    // scope, neither of which this module has; the route swaps it for a name
    // and drops the id before the response leaves (src/routes/integrations.ts).
    connectedByUserId: typeof record?.config?.connectedByUserId === "string" ? record.config.connectedByUserId : null,
    connectedAt: record?.createdAt ?? null,
    ...(provider.connectLabel ? { connectLabel: provider.connectLabel } : {}),
    ...(provider.connectPlaceholder ? { connectPlaceholder: provider.connectPlaceholder } : {}),
    ...(provider.connectHint ? { connectHint: provider.connectHint } : {}),
    ...(provider.category ? { category: provider.category } : {}),
    ...(provider.signIn ? { signIn: true } : {}),
    ...(provider.signIn?.selfHosted ? { selfHosted: true } : {}),
    ...(typeof record?.config?.site === "string" ? { site: record.config.site } : {}),
  };
}

// ─── Mirror store ─────────────────────────────────────────────────────────────
// The write primitives a sync needs against the memory store. Implemented by
// index.ts (which owns storeEntry/forgetEntry); injected so this module never
// imports from index.ts (no circular dependency).

/** What a store writes down about an item together with its note, so that a sync that ends halfway is not done again. */
export interface SyncedItem {
  key: string;
  version: string;
  /** What the calendar keeps about an event beside the map (calendarMeta). */
  meta?: object;
}

export interface MirrorStore {
  // Insert a new entry and return its id. "" means the text held a credential and nothing was stored (SECRET_CHECK):
  // the caller records the item as seen at this version, with no entry, so it is not retried until it changes.
  createEntry(content: string, tags: string[], source: string, item?: SyncedItem): Promise<string>;
  // Replace an entry's content wholesale (re-embed): "updated" on success, "removed" when a person
  // deleted it here (the caller leaves the item alone, removedHere), "not_found" when it is gone for
  // any other reason (the caller re-creates the mirror), "busy" when the row is still
  // there but every compare-and-set attempt lost the race (round 2 adversary, ADV-8 exhaustion:
  // a caller that read "busy" as "gone" and re-created the mirror duplicated the memory). The
  // caller must leave its item map untouched on "busy" so the next sync retries the same row
  // rather than orphaning it under a second, freshly created copy. "skipped": the new text holds a credential,
  // the mirror keeps its last clean text, and the caller marks this version seen like an update.
  updateEntry(entryId: string, content: string, item?: SyncedItem): Promise<"updated" | "not_found" | "removed" | "busy" | "skipped">;
  // Which of these entries are there now.
  liveEntries(ids: string[]): Promise<Set<string>>;
  // Permanently delete an entry and its vectors.
  deleteEntry(entryId: string, key?: string): Promise<void>;
  // How many texts with a card number or the like were saved (SENSITIVE_CHECK warn) since this was last asked.
  takeSavedSensitive?(): number;
}
