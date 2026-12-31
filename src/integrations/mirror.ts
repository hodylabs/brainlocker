import { lockerClosedSql } from "../lib/lockers";
import type { Env } from "../env";
import { resolveConfig, type Config } from "../config";
import {
  INTEGRATION_PROVIDERS,
  getProvider,
  loadIntegration,
  updateIntegration,
  deleteIntegration,
} from "../integrations";
import type { IntegrationProvider, IntegrationRecord, ItemMapEntry, MirrorStore, SyncedItem, SyncOutcome } from "./framework";
import { ItemMapDeltas, removedHere, MirrorTargetChangedError, mirrorTargetKey, narrowMirrorLayer, narrowMirrorTeam } from "./framework";
import { JUST_CHANGED } from "./app-secret";
import { initializeDatabase } from "../db/init";
import { forgetEntry } from "../capture/lifecycle";
import { deleteStaleVectors, embedContextForRow, retireReplacedVectors, savedForLater, storeEntry } from "../capture/store";
import { classifyEntry } from "../capture/classify";
import { withKind } from "../memory/kind";
import { withStatus } from "../memory/status";
import { tagsAfterWrite } from "../memory/stale";
import { rememberTags } from "../tags/vocabulary";
import { OWNER_WRITE_CONTEXT, primaryCompanyWorkspaceId, ScopeWriteError, scopeWrite, type WriteContext } from "../lib/scope";
import { resolveIdentityByUserId } from "../lib/identity";
import { teamStillLive } from "../lib/team-policy";
import { ensureTenantBootstrap } from "../lib/tenancy";
import { MIRROR_VERSION_KEEP, WRITE_CAS_ATTEMPTS } from "../constants";
import { changesOf, LOCKER_OPEN, mirrorPruneStatement, pruneStatement, snapshotStatement } from "../memory/versions";
import { scoreWrite } from "../quarantine/score";
import { heldTagsFor, holdDecision, holdStatements } from "../quarantine/hold";
import { isHeld } from "../quarantine/tags";
import { normalizeTagList } from "../tags/system";
import { deleteOrQueueEntryVectors } from "../vectorize/batch";
import { trashedEventsStatement } from "../memory/trash";
import { findSecret } from "../secrets/guard";
import { findSensitive, sensitiveMode } from "../secrets/sensitive";

// ─── What a sync has done so far ──────────────────────────────────────────────
// The item map is saved once, at the end of a sync. A run that ends before that (the free plan's 10 ms of CPU) would find its own
// notes unknown the next hour and add them all again. So each item is written down in the batch that writes its note, as a row of
// sign_in_state (`SYNC:<provider>:<connection>:<item>`). The next sync puts what it finds on the map before it starts.

/** `sensitive`: saved in mode warn. Counted from here when the sync could not save its own count. */
type Progress = ItemMapEntry & { meta?: object; sensitive?: true };

/** The rows of one connection's provider: a range, because an item's key holds any characters. */
const progressRange = (providerId: string) => [`SYNC:${providerId}:`, `SYNC:${providerId};`] as const;

/** The row that says when a connection last had its turn (runScheduledIntegrationSync). */
const syncStarted = (providerId: string) => `SYNC_STARTED:${providerId}`;

const forgetProgress = (env: Env, names: string[]) =>
  env.DB.prepare(`DELETE FROM sign_in_state WHERE name IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(names)).run();

function countSensitive(r: IntegrationRecord, done: (readonly [string, Progress | null])[]): void {
  const n = done.filter(([, item]) => item?.sensitive).length;
  if (n) r.savedSensitive = (r.savedSensitive ?? 0) + n;
}

/** Puts what an ended sync had done on the item map. One read when there is nothing. False: it could not be saved now. */
export async function settleProgress(env: Env, providerId: string): Promise<boolean> {
  const { results } = await env.DB.prepare(`SELECT name, value FROM sign_in_state WHERE name > ? AND name < ?`)
    .bind(...progressRange(providerId)).all<{ name: string; value: string }>();
  if (!results?.length) return true;
  const saved = await updateIntegration(env, providerId, (r) => {
    // Rows of an account that was connected before this one are only removed.
    const own = `${progressRange(providerId)[0]}${r.createdAt}:`;
    const done = results.filter((row) => row.name.startsWith(own)).map((row) => [row.name.slice(own.length), JSON.parse(row.value) as Progress | null] as const);
    if (getProvider(providerId)?.category === "email") {
      // Email has no map: a message is only remembered as seen.
      const seen = Array.isArray(r.config.ingestedIds) ? r.config.ingestedIds as string[] : [];
      const more = done.filter(([key]) => !seen.includes(key));
      r.config = { ...r.config, ingestedIds: [...seen, ...more.map(([key]) => key)] };
      r.lastSkipped = (r.lastSkipped ?? 0) + more.filter(([, item]) => !item?.entryId).length;
      countSensitive(r, more);
      return;
    }
    const delta = new ItemMapDeltas(r.itemMap);
    // One that is on the map at this version was counted by the sync that put it there.
    countSensitive(r, done.filter(([key, item]) => { const known = delta.get(key); return known?.entryId !== item?.entryId || known?.version !== item?.version; }));
    const metas: [string, object][] = [];
    for (const [key, item] of done) {
      if (!item) { delta.delete(key); continue; }
      const { meta, sensitive: _, ...entry } = item;
      delta.put(key, entry);
      if (meta) metas.push([key, meta]);
    }
    delta.applyTo(r.itemMap);
    if (metas.length) r.config = { ...r.config, calendarMeta: { ...(r.config.calendarMeta as object | undefined), ...Object.fromEntries(metas) } };
  });
  // Not saved: the connection is gone or was just changed. The rows stay for the next try.
  if (saved) await forgetProgress(env, results.map((row) => row.name));
  return !!saved;
}

/** One bounded sync, for the schedule and for "Sync now". */
export async function syncOnce(env: Env, provider: IntegrationProvider, store: ReturnType<typeof makeMirrorStore>): Promise<SyncOutcome> {
  // A sync that does not know what is there would add it again.
  if (!(await settleProgress(env, provider.id))) return { ok: false, error: JUST_CHANGED };
  const result = await provider.sync(env, store);
  if (result.ok) await store.finish();
  return result;
}

/** Which of a connection's entries are there, whatever its map says: one can be restored at any time. */
export async function liveEntries(env: Env, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const { results } = await env.DB.prepare(
    // scope-exempt: by-id: entries this connector wrote, only whether they are there
    // validity: any: existence only
    `SELECT id FROM entries WHERE id IN (SELECT value FROM json_each(?))`,
  ).bind(JSON.stringify(ids)).all<{ id: string }>();
  return new Set((results ?? []).map((r) => r.id));
}

/** The connection is removed: so is what its syncs had written down. */
export const dropProgress = (env: Env, providerId: string) =>
  env.DB.prepare(`DELETE FROM sign_in_state WHERE (name > ? AND name < ?) OR name = ?`).bind(...progressRange(providerId), syncStarted(providerId)).run();

export function makeMirrorStore(env: Env, writeCtx: WriteContext = OWNER_WRITE_CONTEXT, resolved?: Readonly<Config>, providerId?: string, started?: Pick<IntegrationRecord, "config" | "createdAt"> | null): MirrorStore & { finish(): Promise<void> } {
  // The layer and team this sync began with: a create after either changed would land in the old place.
  const startedKey = started?.config ? mirrorTargetKey(started.config) : undefined;
  // The write context is a property of the store rather than of each method because
  // the MirrorStore interface (integrations/framework.ts) is shared with providers
  // that must not learn about tenancy. A sync batch is one actor's work, so one
  // context per store is the right granularity anyway.
  // One config read per store, not one per mirrored item. A store is built once
  // per sync batch, so this is still the per-request scope every other caller
  // resolves at (src/config.ts) — but the batch writes up to SYNC_EVENT_BATCH
  // items, and resolving inside the write paths made each of those cost its own
  // KV read on top of its D1, Workers AI and Vectorize calls (#290).
  //
  // Lazy rather than eager so makeMirrorStore stays synchronous for its callers
  // and a sync with nothing to write still costs nothing. Memoising the promise
  // rather than the value is what makes concurrent writes share one read;
  // resolveConfig degrades to the defaults instead of rejecting, so there is no
  // failure to latch.
  let pending: Promise<Readonly<Config>> | null = resolved ? Promise.resolve(resolved) : null;
  const config = () => (pending ??= resolveConfig(env));

  const written: string[] = [];
  /** What writes an item down. `landed` says that its note was written, for the end of the batch that writes it. */
  const progress = (item: { key: string }, done: Progress | null, landed = "1", ...values: string[]): D1PreparedStatement[] => {
    if (!providerId || !started) return [];
    const name = `${progressRange(providerId)[0]}${started.createdAt}:${item.key}`;
    written.push(name);
    return [env.DB.prepare(
      `INSERT INTO sign_in_state (name, value, updated_by, updated_at) SELECT ?, ?, '', ? WHERE ${landed}
       ON CONFLICT(name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).bind(name, JSON.stringify(done), Date.now(), ...values)];
  };
  const asDone = (item: SyncedItem, entryId: string, skipped = false, sensitive = false): Progress =>
    ({ entryId, version: item.version, ...(sensitive ? { sensitive: true as const } : {}), ...(skipped ? { skipped: true as const } : {}), ...(item.meta ? { meta: item.meta } : {}) });
  /** After the note was written, or when there was nothing to write. */
  const writeDown = async (item: { key: string }, done: Progress | null) => {
    const [statement] = progress(item, done);
    if (statement) await statement.run();
  };

  /**
   * Whether an entry that is not there any more went without a person deleting it: past the locker's time to keep notes, or as
   * the second of two equal notes in a merge. Those come back when the item changes. The trash knows, and after it the last
   * event: "permanent" when a person deleted it for good, and the trash's own reason when the trash emptied itself, which
   * decides nothing. Nothing found counts as deleted by a person, which is the one that must hold.
   */
  const goneBySystem = async (id: string): Promise<boolean> => {
    // An item left out for holding a credential never had a memory.
    if (!id) return true;
    const row = await env.DB.prepare(
      // scope-exempt: by-id: the entry this connector wrote, only why it went
      `SELECT COALESCE((SELECT reason FROM entries_trash WHERE id = ?1),
         (SELECT json_extract(payload, '$.reason') FROM entry_events WHERE entry_id = ?1 AND event IN ('purged', 'deleted') ORDER BY rowid DESC LIMIT 1)) AS reason`,
    ).bind(id).first<{ reason: string | null }>();
    return ["retention", "merged", "mirror", "disconnect"].includes(row?.reason ?? "");
  };

  let savedSensitive = 0;
  const store: MirrorStore & { finish(): Promise<void> } = {
    liveEntries: (ids) => liveEntries(env, ids),
    /** The sync has saved its map. */
    async finish() {
      if (written.length) await forgetProgress(env, written.splice(0));
    },
    takeSavedSensitive() {
      const n = savedSensitive;
      savedSensitive = 0;
      return n;
    },
    async createEntry(content, tags, source, item) {
      // A mirrored record that holds a key is skipped, not stored: "" tells the provider to mark the item seen at
      // this version, so the next sync does not try it again until its content changes. Before any other work.
      const cfg = await config();
      const leaveOut = async () => { if (item) await writeDown(item, asDone(item, "")); return ""; };
      if (findSecret(cfg, content, tags, source)) return leaveOut();
      // The same for a card number in a shared locker. In mode warn there is nobody to ask: saved, and counted.
      const sensitive = await sensitiveMode(env, writeCtx.workspaceId, findSensitive(content, tags, source));
      // Re-checks live state, not the record this store was built from (T-0089.7.5, "3.7 had the
      // same problem"): runScheduledIntegrationSync and the manual sync route both check
      // disconnecting only once, before their whole batch starts, so a disconnect purge that
      // begins mid-batch was free to finish — snapshot its itemMap, trash it — while this same
      // batch kept creating mirrors the purge had already stopped looking for. Checked per item,
      // right before the row would exist, narrows that window from the whole batch's duration to
      // the gap between this read and the disconnect route's own next KV write; it does not close
      // it (see the round 2 adversary test for the residual). Absent entirely — never connected,
      // or the disconnect already finished and deleted the record — is not this check's job: a
      // caller that never verified the connection exists is a bug elsewhere, and treating "gone"
      // the same as "disconnecting" here misclassified plenty of tests that build a bare store
      // with no KV record at all, on purpose, to test mechanics this check has nothing to do with.
      if (providerId) {
        const live = await loadIntegration(env, providerId);
        if (live?.disconnecting) throw new Error(`${providerId} is being disconnected`);
        // Thrown so the provider counts the item as failed and retries it next sync, into the new target.
        if (startedKey !== undefined && live && mirrorTargetKey(live.config) !== startedKey) {
          throw new MirrorTargetChangedError();
        }
      }
      // Only now: this locker blocks it, and with another target the item has to be tried again there.
      if (sensitive === "block") return leaveOut();
      const id = crypto.randomUUID();
      const now = Date.now();
      // Classify like a normal capture so mirror entries (email, calendar,
      // Notion) get a kind/importance and don't sit in the "not classified"
      // bucket. Non-fatal — a failure just leaves it for the backfill to pick up.
      // Codex review class B (T-0089.4.2): normalized at the door — a provider's own tags are
      // untrusted input, same reasoning as import and restore.
      let finalTags = normalizeTagList(tags);
      let importance = 0;
      // Used for both the classify and the embed below: they must agree on the
      // model, and this function once resolved config for the embed while
      // classifying with the shipped default.

      // Codex review, T-0102 C: scored BEFORE classify, not after -- classifyEntry is a model
      // call, and a held row's content must never reach a model prompt (the class E rule this
      // whole gate exists to enforce), classification included. Track 4 (16-t3-t4-trust-spec.md
      // 5.1, 5.4 W-d): mirror writes are scored strictest -- channel system:mirror, x1.25, no
      // meta-discussion damping -- because an email or a calendar invite sets its own `source`
      // and can never declare itself `direct`. Scored on the tags as sync offered them: classify
      // only ever adds kind:/status:canonical, neither of which a hold signal depends on, so
      // scoring first changes no verdict, only the order content reaches the model in.
      const change = { actorId: writeCtx.actorId, channel: "system:mirror" as const };
      const score = scoreWrite({ content, tags: finalTags, source, channel: "system:mirror", kind: "create" }, cfg);
      // Codex review class D (T-0089.4.2): a `partial` score holds too, reason too_long.
      const decision = holdDecision(score);

      // Classify like a normal capture so mirror entries (email, calendar, Notion) get a
      // kind/importance and don't sit in the "not classified" bucket. Non-fatal — a failure just
      // leaves it for the backfill to pick up. Skipped entirely when held: nothing classifies
      // content a model may not see, and the backfill picks it up once released, the same as any
      // other held row's classification.
      if (!decision.hold) {
        try {
          const c = await classifyEntry(content, env, cfg);
          importance = c.importance;
          if (c.kind) finalTags = withKind(finalTags, c.kind);
          if (c.canonical) finalTags = withStatus(finalTags, "canonical");
        } catch (e) {
          console.error("Mirror classify failed (non-fatal):", e);
        }
      }

      // versioning: exempt: creation — a new row has no prior state to keep
      const insertStatement = env.DB.prepare(
        `INSERT INTO entries (id, content, tags, source, created_at, updated_at, vector_ids, importance_score, workspace_id, actor_id) ${writeCtx.onlyIf ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${writeCtx.onlyIf.sql}` : "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"}`
      ).bind(id, content, JSON.stringify(finalTags), source, now, now, "[]", importance, writeCtx.workspaceId, writeCtx.actorId, ...(writeCtx.onlyIf?.bindings ?? []));
      // scope-exempt: by-id: whether the note this batch adds is there
      const done = item ? progress(item, asDone(item, id, false, sensitive === "warn"), "EXISTS (SELECT 1 FROM entries WHERE id = ?)", id) : [];
      // The team was deleted (or claimed for deletion) since the sync began: nothing was saved, and the item is retried.
      const assertSaved = (inserted: D1Result) => {
        if (writeCtx.onlyIf && changesOf(inserted) === 0) throw new MirrorTargetChangedError();
      };

      if (decision.hold) {
        // Same shape as a held capture (W1): the INSERT (with the tags the sync asked for)
        // and the hold's own version, guarded UPDATE and prune all land in one batch, so a
        // crash between them can never leave an unheld row. No storeEntry call: a held
        // create is never vectorized.
        const heldTags = heldTagsFor(finalTags, decision.reasons);
        const [inserted] = await env.DB.batch([
          insertStatement,
          ...holdStatements(env, { snapshotStatement, pruneStatement, versionKeep: cfg.VERSION_KEEP }, {
            entryId: id, reasons: decision.reasons, score: decision.score, signals: decision.signals, change, heldTags, now,
          }),
          ...done,
        ]);
        assertSaved(inserted);
        if (sensitive === "warn") savedSensitive++;
        await rememberTags(env, finalTags, writeCtx.workspaceId);
        return id;
      }

      assertSaved(done.length ? (await env.DB.batch([insertStatement, ...done]))[0] : await insertStatement.run());
      if (sensitive === "warn") savedSensitive++;
      // Promptness, not correctness (#288). Every tag inserted here is a compile-time
      // constant — a provider id from the registry in integrations/index.ts, plus
      // whatever kind:/status: the classifier added — so the vocabulary's age limit
      // would admit them on its own. This just means a freshly connected integration
      // shows up in the dashboard's tag filter today rather than tomorrow.
      //
      // Awaited because the scheduled sync has no ExecutionContext to defer to. Costs
      // one KV get per created entry; the put fires only on the first item of a newly
      // connected provider.
      await rememberTags(env, finalTags, writeCtx.workspaceId);
      try {
        await storeEntry(env, id, content, finalTags, source, now, cfg, writeCtx);
      } catch (e) {
        console.error("Vectorize insert failed (non-fatal):", e);
      }
      return id;
    },
    async updateEntry(id, content) {
      const cfg = await config();
      // The mirror keeps its last clean text. "skipped" tells the provider to mark this version seen: the item is
      // not retried every sync, and is picked up again when its content changes.
      if (findSecret(cfg, content)) return "skipped";
      const sensitiveKind = findSensitive(content);
      // Compare-and-set on the tags (and content) this attempt read (ADV-8): a user's set_status
      // committed between the read and the batch must not be silently overwritten by tags this
      // attempt computed from a state that has since moved. A lost attempt re-reads and recomputes
      // rather than retrying the same stale write, bounded like every other CAS writer.
      for (let attempt = 1; attempt <= WRITE_CAS_ATTEMPTS; attempt++) {
        const row = await env.DB.prepare(
          // scope-exempt: by-id: the mirrored row this connector wrote
          `SELECT content, tags, source, vector_ids, workspace_id FROM entries WHERE id = ?`
        ).bind(id).first() as Record<string, any> | null;
        if (!row) return (await goneBySystem(id)) ? "not_found" : "removed";
        // The locker the note is in now, which may not be the one new items go to.
        const sensitive = await sensitiveMode(env, row.workspace_id, sensitiveKind);
        if (sensitive === "block") return "skipped";

        const readContent: string = row.content;
        const readTags: string = row.tags ?? "[]";
        const tags: string[] = JSON.parse(readTags);
        const oldVectorIds: string[] = JSON.parse(row.vector_ids ?? "[]");

        let refreshedTags = tagsAfterWrite(tags);
        const now = Date.now();
        const change = { actorId: writeCtx.actorId, channel: "system:mirror" as const };

        // Track 4 (5.1, 5.4 W-e): scored on every changed sync. D4.1: an already-held row is
        // never rescored — quarantine:* is worker-owned, so tagsAfterWrite above leaves it on
        // refreshedTags regardless, and a benign re-sync must not look like a release.
        const alreadyHeld = isHeld(tags);
        const score = alreadyHeld ? null : scoreWrite(
          { content, tags: refreshedTags, source: row.source as string, channel: "system:mirror", kind: "update" }, cfg,
        );
        // Codex review class D (T-0089.4.2): a `partial` score holds too, reason too_long.
        const decision = score ? holdDecision(score) : { hold: false as const };
        const heldTags = decision.hold ? heldTagsFor(refreshedTags, decision.reasons) : null;

        // Versioned, keeping the last MIRROR_VERSION_KEEP (D1.1): the normal prune caps the row
        // at VERSION_KEEP whatever it holds, and the mirror prune below brings it back to 3 once
        // no user version remains in the window (N1) — both bottom-up, so the chain stays contiguous.
        const results = await env.DB.batch([
          snapshotStatement(env, {
            entryId: id, reason: "mirror", change,
            content: { kind: "next", content }, nextTags: refreshedTags, meta: { provider: providerId }, now,
            guard: p => `e.content = ${p.add(readContent)} AND e.tags = ${p.add(readTags)} AND e.workspace_id = ${p.add(row.workspace_id)} AND ${LOCKER_OPEN}`,
          }),
          // versioning: snapshot — updated_at clamped strictly past its own previous value (the
          // digest mark guard trusts it plus byte length; a same-millisecond, same-length sync
          // with no clamp would leave it unmoved and invisible to it).
          env.DB.prepare(`UPDATE entries SET content = ?, tags = ?, updated_at = MAX(?, COALESCE(updated_at, created_at) + 1) WHERE id = ? AND content = ? AND tags = ? AND workspace_id = ? AND NOT ${lockerClosedSql("workspace_id")}`)
            .bind(content, JSON.stringify(refreshedTags), now, id, readContent, readTags, row.workspace_id),
          pruneStatement(env, id, cfg.VERSION_KEEP, true),
          mirrorPruneStatement(env, id, Math.min(MIRROR_VERSION_KEEP, cfg.VERSION_KEEP)),
          // 5.4: holdStatements appended to the same batch — the edit is its own version and the
          // hold is the next. Guarded on the edit's OWN post-state, so a lost race (the UPDATE
          // above changed nothing) cannot land the hold either.
          ...(heldTags && decision.hold ? holdStatements(env, { snapshotStatement, pruneStatement, versionKeep: cfg.VERSION_KEEP }, {
            entryId: id, reasons: decision.reasons, score: decision.score, signals: decision.signals, change, heldTags, now,
            // holdStatements' own UPDATE targets plain `entries`, unaliased (unlike snapshotStatement's `entries e` above).
            guard: p => `content = ${p.add(content)} AND tags = ${p.add(JSON.stringify(refreshedTags))}`,
          }) : []),
        ]);
        if (changesOf(results[1]) === 0) continue;
        if (sensitive === "warn") savedSensitive++;

        if (heldTags) {
          // No pre-commit re-embed here (saves a model call): a held update is never vectorized.
          // The row's PRIOR vectors are deleted after commit, same as deprecateEntry (5.3 point 1).
          await deleteOrQueueEntryVectors(env, [{ entryId: id, vectorIds: oldVectorIds }]);
          return "updated";
        }
        if (alreadyHeld) {
          // Codex review class A (T-0089.4.2): a benign re-sync of an already-held row (D4.1) —
          // refreshedTags still carries the quarantine: tag, so this skips storeEntry entirely
          // rather than reaching upsertEntryVectors' own gate only to have it refused.
          return "updated";
        }

        // The sync's write context decides where a NEW mirror goes (createEntry).
        // An UPDATE refreshes a row whose home is already decided and may have moved
        // since this batch's context was resolved (#351) — stamp from the row itself,
        // exactly as the manual-edit path does.
        const embedCtx = embedContextForRow(row, writeCtx);
        let newVectorIds: string[] = [];
        let committed = false;
        try {
          // Compare-and-set on the vector_ids read with the row (round 6): the old ids are retired
          // below only if this upload is what replaced them.
          const stored = await storeEntry(env, id, content, refreshedTags, row.source as string, now, cfg, embedCtx, { expectedVectorIds: (row.vector_ids as string) ?? "[]" });
          newVectorIds = stored.vectorIds;
          committed = stored.committed !== false;
        } catch (e) {
          console.error("Vectorize re-embed failed (non-fatal):", e);
          if (await savedForLater(e, env, cfg)) {
            // The old vectors describe text the row no longer holds: queue it for the pending-vectors pass.
            // scope-exempt: by-id: the mirror row this sync just updated
            // versioning: exempt: vector bookkeeping
            const queued = await env.DB.prepare(`UPDATE entries SET vector_ids = '[]' WHERE id = ? AND vector_ids = ?`).bind(id, (row.vector_ids as string) ?? "[]").run();
            if (changesOf(queued) > 0) await retireReplacedVectors(env, id, oldVectorIds, []);
          }
        }
        if (committed) {
          try {
            await deleteStaleVectors(env, id, oldVectorIds, newVectorIds);
          } catch (e) {
            console.error("Old vector cleanup failed (non-fatal):", e);
          }
        }
        return "updated";
      }
      // The row is still live (ADV-8's fix already checked that above) — every attempt just lost
      // the race. Distinct from "not_found": a caller reading this as "gone" and re-creating the
      // mirror duplicates the memory (round 2 adversary). The next sync retries it untouched.
      console.error(`Mirror update lost its compare-and-set ${WRITE_CAS_ATTEMPTS} times in a row (non-fatal): ${id}`);
      return "busy";
    },
    async deleteEntry(id, key) {
      const change = { actorId: writeCtx.actorId, channel: "system:mirror" as const };
      const opts = {
        reason: "mirror" as const, config: await config(), purge: false,
        alongside: (now: number) => [
          trashedEventsStatement(env, [id], "mirror", now, { provider: providerId ?? null }),
          // scope-exempt: by-id: whether the note this batch deletes is gone
          ...(key === undefined ? [] : progress({ key }, null, "NOT EXISTS (SELECT 1 FROM entries WHERE id = ?)", id)),
        ],
      };
      let r = await forgetEntry(id, env, change, opts, writeCtx.workspaceId);
      if (r.status === "not_found") {
        // The connection's target may have changed since this item was saved, so it can still sit in the old
        // team or in personal. Look only after the normal delete found nothing. Wherever it sits it goes: the id
        // comes from this connection's own map, updateEntry rewrites the same row by id, and the row goes to trash.
        // scope-exempt: by-id: the mirrored row this connector wrote, read only to learn which workspace holds it
        const row = await env.DB.prepare(`SELECT workspace_id FROM entries WHERE id = ?`).bind(id).first<{ workspace_id: string | null }>();
        if (!row) {
          if (key !== undefined) await writeDown({ key }, null);
          return;
        }
        const home = row.workspace_id ?? "";
        // A lost race throws, so the item stays on the map and the next sync looks again.
        if (home === writeCtx.workspaceId) throw new Error(`Mirrored item ${id} could not be deleted`);
        r = await forgetEntry(id, env, change, opts, home);
        if (r.status !== "deleted") throw new Error(`Mirrored item ${id} could not be deleted`);
      }
      // Under a hold and too large for the trash: it stays on the map as well, and a later sync looks again.
      if (r.status !== "deleted") throw new Error(`Mirrored item ${id} could not be deleted`);
    },
  };
  return {
    ...store,
    async updateEntry(id, content, item) {
      const before = savedSensitive;
      const result = await store.updateEntry(id, content);
      // Only now, not in the batch with the text: a run that ends before the note is indexed again must do it again.
      if (item && result === "removed") await writeDown(item, { ...removedHere(id), ...(item.meta ? { meta: item.meta } : {}) });
      if (item && (result === "updated" || result === "skipped")) await writeDown(item, asDone(item, id, result === "skipped", savedSensitive > before));
      return result;
    },
  };
}

export async function isManagedMirror(source: string, env: Env): Promise<boolean> {
  return getProvider(source) !== null && (await loadIntegration(env, source)) !== null;
}

export function mirrorEditError(source: string): string {
  const name = getProvider(source)?.name ?? source;
  return `This memory is synced from ${name}. Edit it in ${name} (the change syncs automatically), or disconnect the ${name} integration to make it editable.`;
}

/** Undo's own refusal text (T-0089.6.6): a revert would only be overwritten by the next sync. */
export function mirrorUndoError(source: string): string {
  const name = getProvider(source)?.name ?? source;
  return `This memory is synced from ${name}. Change it in ${name}; the change syncs back.`;
}

/** Restoring a mirror row from the trash works, but the integration still thinks it is gone. */
export function mirrorRestoreWarning(id: string, source: string): string {
  const name = getProvider(source)?.name ?? source;
  return `Restored entry ${id}. ${name} still has it archived, so the next sync will remove it again. Restore the page in ${name} to keep it.`;
}

/**
 * The schedule this job owns, and the reason it has one.
 *
 * Every Worker invocation gets only 10 ms of CPU on the free plan, and this
 * codebase holds itself to a self-imposed D1 budget of ~50 calls per
 * invocation for cost discipline (the platform's real ceiling is 1,000
 * D1/KV/Vectorize calls and 50 external fetch()es per invocation). The
 * nightly maintenance pass already spends 30 of that self-imposed budget,
 * which left a mirror sync sharing that invocation with room for nothing
 * useful: five batches cost 100 D1 queries on their own, and even one batch
 * put the shared invocation exactly at that self-imposed budget — over it as
 * soon as the batch was updates rather than creates, or a second provider was
 * connected (#290).
 *
 * So the sync runs on its own trigger with its own allowance. Must match the
 * second entry in wrangler.jsonc's `triggers.crons` exactly — scheduled() in
 * src/index.ts routes on it, and a mismatch would silently send this job's work
 * to the nightly invocation, which is the problem it exists to avoid.
 * test/unit/cron-triggers.test.ts fails if the two drift apart.
 */
export const INTEGRATION_SYNC_CRON = "30 * * * *";

/**
 * Batches per run.
 *
 * One. The caller has always been the thing that loops: every sync returns
 * `remaining`, and the dashboard's "Sync now" drains a backlog on demand. The
 * cron only has to make progress, and one batch an hour does, on a cursor the
 * next run resumes from. Raising this spends a budget that is now sized for one
 * batch — and it would spend the CPU cap too, since each batch re-fetches and
 * re-expands the whole feed.
 */
const CRON_SYNC_MAX_BATCHES = 1;

/**
 * Sync ONE provider per run, least-recently-attempted first.
 *
 * Syncing every connected provider in a single invocation multiplies the cost by
 * however many the user has connected — two calendars measured 70 D1 queries
 * against this codebase's self-imposed budget of 50 — and no per-provider batch
 * size can fix that, because the
 * multiplier is the provider count. Rotating keeps the cost of a run flat in the
 * number of connections; the hourly schedule is what keeps each one fresh.
 *
 * The rotation key is `updatedAt`, not `lastSyncedAt`. Providers write
 * `updatedAt` on every sync ATTEMPT but `lastSyncedAt` only on success, so
 * ordering by the latter would park the rotation on a provider whose token has
 * expired — it would be picked every hour, forever, and starve the ones that
 * still work.
 *
 * Advancing that key is this function's job, not the provider's — see
 * advanceRotationCursor. Under rotation a provider that never advances is not a
 * slow provider, it is a stuck queue.
 */
export async function runScheduledIntegrationSync(env: Env, resolved?: Readonly<Config>): Promise<void> {
  const connected: { provider: IntegrationProvider; touchedAt: number }[] = [];
  for (const provider of Object.values(INTEGRATION_PROVIDERS)) {
    const record = await loadIntegration(env, provider.id);
    // A record being disconnected is mid-purge: syncing it would re-create what the purge just trashed.
    if (record && !record.disconnecting) connected.push({ provider, touchedAt: record.updatedAt ?? 0 });
    // A plain secret from before moves at the record's next write (app-secret.ts), and a purge that stopped halfway has none.
    else if (record?.credentials?.token && Date.now() - (record.updatedAt ?? 0) > 3_600_000) {
      await initializeDatabase(env);
      await updateIntegration(env, provider.id, () => {}, record).catch((e) => console.error(`The secret of ${provider.id} was not moved yet; the next hour tries again:`, e));
    }
  }
  if (!connected.length) return;

  await initializeDatabase(env);
  if (connected.length > 1) {
    // A sync that ended halfway never got to updatedAt. Its start counts as its turn, or the others would wait for it forever.
    const { results } = await env.DB.prepare(`SELECT name, updated_at AS at FROM sign_in_state WHERE name IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(connected.map((c) => syncStarted(c.provider.id)))).all<{ name: string; at: number }>();
    const startedAt = new Map((results ?? []).map((r) => [r.name, r.at]));
    for (const c of connected) c.touchedAt = Math.max(c.touchedAt, startedAt.get(syncStarted(c.provider.id)) ?? 0);
  }
  // Strict <, so registry order breaks ties deterministically, which is what
  // orders the first run after two providers are connected together.
  const due = connected.reduce((a, b) => (b.touchedAt < a.touchedAt ? b : a)).provider;
  try {
    if (connected.length > 1) {
      await env.DB.prepare(`INSERT INTO sign_in_state (name, value, updated_by, updated_at) VALUES (?, '', '', ?) ON CONFLICT(name) DO UPDATE SET updated_at = excluded.updated_at`)
        .bind(syncStarted(due.id), Date.now()).run();
    }
    const record = await loadIntegration(env, due.id);
    const target = await writeContextOrRefusal(env, due.id, record);
    if (!("ctx" in target)) return;
    const store = makeMirrorStore(env, target.ctx, resolved, due.id, record);
    for (let i = 0; i < CRON_SYNC_MAX_BATCHES; i++) {
      const result = await syncOnce(env, due, store);
      if (!result.ok || result.remaining === 0) break;
    }
  } finally {
    await advanceRotationCursor(env, due.id);
  }
}

/**
 * Where a mirrored item lands, for BOTH sync paths.
 *
 * An integration is one connection for the whole deployment
 * (`integrations:<provider>` in KV), so the memories it mirrors have to have one
 * home. This used to be decided in two places that disagreed: the cron resolved
 * the owner and wrote to the owner's workspace, while POST
 * /integrations/:provider/sync built a context from whoever called it. The same
 * connection therefore mirrored into different people's private workspaces
 * depending on who last pressed "Sync now" — and a member's manual sync put the
 * org's Notion pages somewhere the admin could not see them.
 *
 * One function, called by both, resolving the owner either way. Falls back to
 * OWNER_WRITE_CONTEXT's pre-team sentinel if identity cannot be resolved, which
 * is the behaviour a v2 brain had.
 */
export async function mirrorWriteContext(
  env: Env,
  record: { config?: Record<string, unknown> } | null,
): Promise<WriteContext> {
  const mirrorWorkspace = narrowMirrorLayer(record?.config?.mirrorWorkspace);
  const team = narrowMirrorTeam(record?.config);
  try {
    const roots = await ensureTenantBootstrap(env);
    const owner = await resolveIdentityByUserId(env, roots.ownerUserId);
    if (team) {
      if (!owner || !owner.companyWorkspaceIds.includes(team)) throw new MirrorTargetError(MIRROR_OWNER_LEFT_MESSAGE, "owner_left");
      const workspaceId = scopeWrite(owner, "company", team);
      return { workspaceId, actorId: owner.userId, onlyIf: teamStillLive(workspaceId) };
    }
    // The owner's oldest team, not their default: one connection serves everyone, and nobody is there to be asked.
    if (owner) {
      const workspaceId = scopeWrite({ ...owner, defaultTeamId: primaryCompanyWorkspaceId(owner) }, mirrorWorkspace);
      // Only the share-mode half of modeStillAllows is skipped: nobody is present for a sync, so modes never ask it.
      return { workspaceId, actorId: owner.userId, ...(owner.companyWorkspaceIds.includes(workspaceId) ? { onlyIf: teamStillLive(workspaceId) } : {}) };
    }
  } catch (e) {
    // With a team stored, any failure stops the sync: the fallback below is an unscoped write, which is the wrong place for a team's memories.
    // Closed: the connection waits, and carries on by itself once the locker is open again.
    if (e instanceof ScopeWriteError && e.code === "locker_closed") throw new MirrorTargetError(`${e.message} This connection waits until then.`, e.code);
    if (team || e instanceof MirrorTargetError) throw e;
    console.error("Integration identity resolve failed (non-fatal):", e);
  }
  return OWNER_WRITE_CONTEXT;
}

export const MIRROR_OWNER_LEFT_MESSAGE = "The connection's owner is no longer in this locker";
export const MIRROR_STORED_TEAM_MESSAGE = "This connection saves to a locker you are not in. Ask someone who is, or the owner, to change it. You can also disconnect it.";
export const MIRROR_UNNAMED_TEAM_MESSAGE = "This would save to a locker you are not in. Ask to be added to it, or name one of yours.";
export const MIRROR_TARGET_UNCHECKED_MESSAGE = "The connection's team could not be checked. It will be tried again.";

/**
 * The write context for a sync, or the reason there is none. Either way nothing is written, the reason is
 * left on the connection where the dashboard shows it, and the schedule moves on.
 */
export async function writeContextOrRefusal(
  env: Env,
  providerId: string,
  record: { config?: Record<string, unknown> } | null,
): Promise<{ ctx: WriteContext } | { error: string; code?: string; status: 409 | 502 }> {
  try {
    return { ctx: await mirrorWriteContext(env, record) };
  } catch (e) {
    // Only a stored team can reach here with a non-target error: without one the fallback absorbs it.
    const target = e instanceof MirrorTargetError;
    if (!target) console.error("Integration target could not be read:", e);
    const error = target ? (e as Error).message : MIRROR_TARGET_UNCHECKED_MESSAGE;
    await recordMirrorRefusal(env, providerId, error);
    return { error, ...(target && { code: (e as MirrorTargetError).code }), status: target ? 409 : 502 };
  }
}

/** The connection saves to a team its owner cannot write to. Nothing is written until that is fixed. */
export class MirrorTargetError extends Error {
  constructor(message: string, public code: string) {
    super(message);
    this.name = "MirrorTargetError";
  }
}

/**
 * Show a refused sync on the connection and let the rotation move on. Touching updatedAt is what
 * keeps the schedule's pace: the next hourly run picks a different connection first.
 */
export async function recordMirrorRefusal(env: Env, providerId: string, error: string): Promise<void> {
  await updateIntegration(env, providerId, (r) => {
    r.status = "error";
    r.lastSyncError = error;
    r.updatedAt = Date.now();
  });
}

/**
 * Move the rotation past the provider that just had its turn, whatever happened
 * during it.
 *
 * Providers persist `updatedAt` themselves on success and on the errors their own
 * handlers catch, but a throw that escapes those handlers persists nothing.
 * `job()` in src/index.ts swallows it, the record keeps its old `updatedAt`, and
 * the selection above picks the same provider again — every hour, forever, while
 * every other connection waits. Its item map did not persist either, so each of
 * those runs re-mirrors the same batch under fresh ids: new memories and new D1
 * writes every hour for work already done. The old shape visited every provider
 * per run, so a throw cost the providers after it in registry order one turn;
 * under rotation it costs all of them every turn, which is why this is the
 * caller's responsibility now rather than a detail each provider gets right.
 *
 * Best effort by design. If this write is the thing failing there is nothing
 * further to try, and it must not replace the sync error that brought us here —
 * hence the catch, in a `finally` block.
 *
 * One case it deliberately cannot fix: a KV outage broad enough to fail this put
 * would have failed the provider's own save too. The cursor lives in KV, so
 * nothing in-process can advance it. What this does cover is the far likelier
 * shape — a provider throwing past its handlers while KV is perfectly healthy.
 */
async function advanceRotationCursor(env: Env, providerId: string): Promise<void> {
  try {
    // null when disconnected mid-run — nothing to advance.
    await updateIntegration(env, providerId, (r) => { r.updatedAt = Date.now(); });
  } catch (e) {
    console.error(`Integration rotation cursor did not advance for ${providerId} (non-fatal):`, e);
  }
}
