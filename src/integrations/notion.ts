/**
 * Brain Locker — Notion provider.
 *
 * Mirrors every page shared with the user's internal Notion connection into
 * memory. Notion's sharing model IS the selection mechanism: users share pages
 * (and their subtrees) with the connection in Notion, and the search listing
 * returns exactly that set.
 */

import { JUST_CHANGED, tokenOf } from "./app-secret";
import type { IntegrationEnv, IntegrationProvider, IntegrationRecord, ItemMapEntry, MirrorStore, SyncOutcome } from "./framework";
import { countSkippedItems, ItemMapDeltas, itemsLeftAlone, loadIntegration, removedHere, updateIntegration } from "./framework";

// ─── API client ───────────────────────────────────────────────────────────────

const NOTION_API_BASE = "https://api.notion.com/v1";
const NOTION_VERSION = "2022-06-28";

// Bounds tuned for the Workers free-plan budget of 50 external fetches per
// invocation: a full sync batch costs ≤ MAX_LISTING_REQUESTS +
// SYNC_PAGE_BATCH × (ROOT_BLOCK_REQUESTS + NESTED_BLOCK_REQUESTS) ≈ 35.
const SEARCH_PAGE_SIZE = 100;
const MAX_LISTING_REQUESTS = 5;    // ≤ 500 accessible pages listed per sync
export const SYNC_PAGE_BATCH = 5;  // pages ingested per sync call; callers loop on `remaining`
const BLOCK_PAGE_SIZE = 100;
const ROOT_BLOCK_REQUESTS = 2;     // ≤ 200 top-level blocks per page
const NESTED_BLOCK_REQUESTS = 4;   // one level of children for the first 4 nested blocks
const MAX_PAGE_CONTENT_CHARS = 8000;

async function notionFetch(token: string, path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(`${NOTION_API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Notion-Version": NOTION_VERSION,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    let message = `Notion API error (${res.status})`;
    try {
      const body = await res.json() as any;
      if (body?.message) message = `Notion: ${body.message}`;
    } catch { /* non-JSON error body — keep the status message */ }
    throw new Error(message);
  }
  return res.json();
}

// Validate an internal-connection token and return the workspace name for the
// settings UI's "Connected to …" confirmation.
export async function notionValidateToken(token: string): Promise<string> {
  const me = await notionFetch(token, "/users/me");
  return me?.bot?.workspace_name ?? me?.name ?? "Notion workspace";
}

export interface NotionPageMeta {
  id: string;
  lastEdited: string;
  title: string;
  url: string;
  archived: boolean;
}

// List every page the connection can access.
export async function notionListPages(token: string): Promise<{ pages: NotionPageMeta[]; complete: boolean }> {
  const pages: NotionPageMeta[] = [];
  let cursor: string | undefined;
  let complete = false;
  for (let i = 0; i < MAX_LISTING_REQUESTS; i++) {
    const body: Record<string, unknown> = {
      filter: { property: "object", value: "page" },
      page_size: SEARCH_PAGE_SIZE,
    };
    if (cursor) body.start_cursor = cursor;
    const data = await notionFetch(token, "/search", { method: "POST", body: JSON.stringify(body) });
    for (const p of (data.results ?? []) as any[]) {
      if (p?.object !== "page") continue;
      pages.push({
        id: p.id as string,
        lastEdited: (p.last_edited_time as string) ?? "",
        title: extractPageTitle(p),
        url: (p.url as string) ?? "",
        archived: p.archived === true || p.in_trash === true,
      });
    }
    if (!data.has_more) { complete = true; break; }
    cursor = data.next_cursor as string;
  }
  return { pages, complete };
}

// A page's title lives in whichever property has type "title" (name varies by
// parent database; standalone pages use "title").
export function extractPageTitle(page: any): string {
  const props = page?.properties ?? {};
  for (const key of Object.keys(props)) {
    const prop = props[key];
    if (prop?.type === "title" && Array.isArray(prop.title)) {
      const text = prop.title.map((t: any) => t?.plain_text ?? "").join("").trim();
      if (text) return text;
    }
  }
  return "Untitled";
}

function blockText(block: any): string {
  const data = block?.[block?.type];
  const rich = data?.rich_text;
  if (!Array.isArray(rich)) return "";
  return rich.map((t: any) => t?.plain_text ?? "").join("");
}

// Flatten Notion blocks to plain text for embedding. Nested children (attached
// as `_children` by notionFetchPageText) indent one level per depth.
export function flattenBlocks(blocks: any[], depth = 0): string {
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  for (const block of blocks ?? []) {
    const text = blockText(block);
    let line = "";
    switch (block?.type) {
      case "heading_1": line = `# ${text}`; break;
      case "heading_2": line = `## ${text}`; break;
      case "heading_3": line = `### ${text}`; break;
      case "bulleted_list_item":
      case "numbered_list_item": line = `- ${text}`; break;
      case "to_do": line = `[${block.to_do?.checked ? "x" : " "}] ${text}`; break;
      case "quote":
      case "callout": line = `> ${text}`; break;
      case "code": line = "```" + (block.code?.language ?? "") + "\n" + text + "\n```"; break;
      case "divider": line = "---"; break;
      // Child pages sync as their own entries when shared — reference, don't inline.
      case "child_page": line = `[Sub-page: ${block.child_page?.title ?? "Untitled"}]`; break;
      case "child_database": line = `[Database: ${block.child_database?.title ?? "Untitled"}]`; break;
      case "bookmark": line = block.bookmark?.url ?? ""; break;
      default: line = text; // paragraph, toggle, and anything else with rich_text
    }
    if (line.trim()) lines.push(indent + line);
    if (Array.isArray(block?._children) && block._children.length) {
      const childText = flattenBlocks(block._children, depth + 1);
      if (childText) lines.push(childText);
    }
  }
  return lines.join("\n");
}

async function notionListChildren(token: string, blockId: string, maxRequests: number): Promise<any[]> {
  const blocks: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < maxRequests; i++) {
    const qs = new URLSearchParams({ page_size: String(BLOCK_PAGE_SIZE) });
    if (cursor) qs.set("start_cursor", cursor);
    const data = await notionFetch(token, `/blocks/${blockId}/children?${qs}`);
    blocks.push(...((data.results ?? []) as any[]));
    if (!data.has_more) break;
    cursor = data.next_cursor as string;
  }
  return blocks;
}

// Fetch a page's content as flattened text. One level of nesting only
// (indented bullets, toggle bodies) under a bounded request budget — deep
// trees truncate rather than risk the Worker's subrequest limit.
export async function notionFetchPageText(token: string, pageId: string): Promise<string> {
  const blocks = await notionListChildren(token, pageId, ROOT_BLOCK_REQUESTS);
  let nestedBudget = NESTED_BLOCK_REQUESTS;
  for (const block of blocks) {
    if (nestedBudget <= 0) break;
    if (block?.has_children && block.type !== "child_page" && block.type !== "child_database") {
      nestedBudget--;
      try {
        block._children = await notionListChildren(token, block.id, 1);
      } catch (e) {
        console.error(`Notion nested block fetch failed for ${block.id} (non-fatal):`, e);
      }
    }
  }
  return flattenBlocks(blocks);
}

// Title + source URL lead the content: the title sharpens embedding quality,
// and the URL lets recall results link back to the live page.
export function buildPageContent(title: string, url: string, text: string): string {
  const body = text.length > MAX_PAGE_CONTENT_CHARS ? `${text.slice(0, MAX_PAGE_CONTENT_CHARS)}\n…` : text;
  return [`# ${title}`, url, "", body].join("\n").trim();
}

// ─── Sync planning ────────────────────────────────────────────────────────────
// Per-page version comparison against the itemMap (not a global cursor):
// robust to Notion's minute-granularity timestamps, and a partially-processed
// batch simply leaves the unprocessed pages "changed" for the next run.

export interface SyncPlan {
  changed: NotionPageMeta[]; // new or edited, oldest first so partial batches converge
  deleted: string[];         // page ids whose mirrors should be removed
}

export function computeSyncPlan(
  pages: NotionPageMeta[],
  itemMap: Record<string, ItemMapEntry>,
  listingComplete: boolean,
): SyncPlan {
  // Item ids are arbitrary external strings, so a plain bracket read can hit an
  // inherited name ("constructor", "__proto__") and report a mirror that is not there.
  const mirrored = (id: string) => (Object.hasOwn(itemMap, id) ? itemMap[id] : undefined);

  const changed = pages
    .filter(p => !p.archived && mirrored(p.id)?.version !== p.lastEdited)
    .sort((a, b) => (a.lastEdited < b.lastEdited ? -1 : 1));

  const deleted: string[] = [];
  // Archived/trashed pages are an explicit delete signal even on a truncated listing.
  for (const p of pages) {
    if (p.archived && mirrored(p.id)) deleted.push(p.id);
  }
  // Silent disappearance (page unshared or connection access revoked) is only
  // trustworthy when the listing was complete — a truncated listing must never
  // trigger deletions.
  if (listingComplete) {
    const listed = new Set(pages.map(p => p.id));
    for (const id of Object.keys(itemMap)) {
      if (!listed.has(id)) deleted.push(id);
    }
  }
  return { changed, deleted };
}

// ─── Sync loop ────────────────────────────────────────────────────────────────

/** An app whose documents are listed with a change marker and read one by one. */
export interface PageSource<T = string> {
  id: string;
  name: string;
  /** What `list` and `text` get in place of the saved secret. */
  open?(secret: string, record: IntegrationRecord): Promise<T>;
  /** Every page there is. `complete` only when none can be missing: a page that is not on a complete list is removed here. */
  list(token: T): Promise<{ pages: NotionPageMeta[]; complete: boolean }>;
  text(token: T, id: string): Promise<string>;
}

export async function runPageSync<T = string>(env: IntegrationEnv, store: MirrorStore, source: PageSource<T>): Promise<SyncOutcome> {
  const record = await loadIntegration(env, source.id);
  if (!record) return { ok: false, error: `${source.name} is not connected` };

  let pages: NotionPageMeta[];
  let complete: boolean;
  let token: T;
  try {
    const secret = await tokenOf(env, source.id, record);
    token = source.open ? await source.open(secret, record) : secret as T;
    ({ pages, complete } = await source.list(token));
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await updateIntegration(env, source.id, (r) => {
      r.status = "error";
      r.lastSyncError = error;
      r.updatedAt = Date.now();
    }, record);
    return { ok: false, error };
  }

  const plan = computeSyncPlan(pages, record.itemMap, complete);
  const left = await itemsLeftAlone(record.itemMap, store);
  const changed = plan.changed.filter((page) => !left.has(page.id));
  // Those that failed last time go last. A few that always fail would otherwise be every batch, and nothing else would sync.
  const before = new Set(Array.isArray(record.config?.failedItems) ? record.config.failedItems : []);
  const batch = [...changed].sort((a, b) => Number(before.has(a.id)) - Number(before.has(b.id))).slice(0, SYNC_PAGE_BATCH);
  const failedNow = new Set<string>();

  // `record` is only the read snapshot (credentials, plan input). Writes are
  // deltas, applied to a freshly read record at save time (#348); in-batch
  // lookups go through the deltas so they see this run's earlier work.
  const delta = new ItemMapDeltas(record.itemMap);

  let created = 0, updated = 0, failed = 0, skipped = 0, removed = 0;
  for (const page of batch) {
    const item = { key: page.id, version: page.lastEdited };
    try {
      const text = await source.text(token, page.id);
      const content = buildPageContent(page.title, page.url, text);
      const existing = delta.get(page.id);
      const result = existing ? await store.updateEntry(existing.entryId, content, item) : "not_found";
      if (result === "updated" || result === "skipped") {
        // "skipped": the new text holds a credential. The version is recorded all the same, so it is not retried every sync.
        delta.put(page.id, { entryId: existing!.entryId, version: page.lastEdited, ...(result === "skipped" ? { skipped: true as const } : {}) });
        if (result === "updated") updated++; else skipped++;
      } else if (result === "removed") {
        delta.put(page.id, removedHere(existing!.entryId));
        removed++;
      } else if (result === "busy") {
        // Still live, just lost every compare-and-set: leave the item map untouched so the
        // next sync retries this same page rather than duplicating it (round 2 adversary).
        failed++;
        failedNow.add(page.id);
      } else {
        // New page, or its mirror went without a person deleting it; (re-)create it.
        const entryId = await store.createEntry(content, [source.id], source.id, item);
        // "" is a page whose text holds a credential: recorded with no entry, so it waits for an edit.
        delta.put(page.id, { entryId, version: page.lastEdited });
        if (entryId) created++; else skipped++;
      }
    } catch (e) {
      // Per-page failure is non-fatal: the itemMap doesn't advance for this
      // page, so the next sync retries it.
      console.error(`${source.name} sync failed for page ${page.id} (non-fatal):`, e);
      failed++;
      failedNow.add(page.id);
    }
  }

  let deleted = 0;
  for (const pageId of plan.deleted) {
    const mapped = delta.get(pageId);
    if (!mapped) continue;
    try {
      await store.deleteEntry(mapped.entryId, pageId);
      delta.delete(pageId);
      deleted++;
    } catch (e) {
      console.error(`${source.name} mirror delete failed for page ${pageId} (non-fatal):`, e);
    }
  }

  // Still waiting: failed now, or before and not tried again. Only for the order, so a cap loses nothing.
  const tried = new Set(batch.map((p) => p.id));
  const failedItems = plan.changed.filter((p) => failedNow.has(p.id) || (before.has(p.id) && !tried.has(p.id))).map((p) => p.id).slice(0, 500);

  const savedSensitive = store.takeSavedSensitive?.() ?? 0;
  const saved = await updateIntegration(env, source.id, (r) => {
    delta.applyTo(r.itemMap);
    const { failedItems: _, ...config } = r.config ?? {};
    r.config = failedItems.length ? { ...config, failedItems } : config;
    r.lastSkipped = countSkippedItems(r.itemMap);
    if (savedSensitive) r.savedSensitive = (r.savedSensitive ?? 0) + savedSensitive;
    r.status = "connected";
    r.lastSyncedAt = Date.now();
    r.lastSyncError = null;
    r.updatedAt = Date.now();
  }, record, true);
  // Disconnected or replaced in the meantime: the notes stay, but nothing remembers them.
  if (!saved) return { ok: false, error: JUST_CHANGED };

  return {
    ok: true,
    created,
    updated,
    deleted,
    failed,
    ...(removed ? { removed } : {}),
    ...(skipped ? { skipped } : {}),
    ...(savedSensitive ? { savedSensitive } : {}),
    remaining: changed.length - batch.length,
    total: pages.filter(p => !p.archived).length,
  };
}

export const notionProvider: IntegrationProvider = {
  id: "notion",
  name: "Notion",
  category: "knowledge",
  validateToken: notionValidateToken,
  sync: (env, store) => runPageSync(env, store, { id: "notion", name: "Notion", list: notionListPages, text: notionFetchPageText }),
};
