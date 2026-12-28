/**
 * Brain Locker: Macro provider (macro.com).
 *
 * Mirrors the documents a person owns in Macro into memory. Macro keeps tasks, snippets and skills as documents
 * too; those are left out. There is no way to pick documents in Macro and its API keys cannot be limited, so the
 * card says that all of them are copied and what the key can do.
 */

import type { IntegrationProvider } from "./framework";
import { runPageSync, type NotionPageMeta } from "./notion";

const MACRO_API_BASE = "https://gateway.macro.com";
const LIST_PAGE_SIZE = 100; // Macro refuses more
// Of the 50 outside requests a free-plan run has: at most 21 for the list and one per synced document (5).
// shortcut: with more than 2,000 documents the newest are synced and nothing is removed here; read on from a saved place when somebody has that many.
const MAX_LISTING_REQUESTS = 20;

async function macroFetch(token: string, path: string): Promise<any> {
  const res = await fetch(`${MACRO_API_BASE}${path}`, {
    // A redirect would take the key along to wherever it points.
    redirect: "manual",
    headers: { "x-macro-user-api-key": token, Accept: "application/json", "User-Agent": "Brain-Locker/1.0 (+https://brainlocker.dev)" },
  });
  if (res.status === 401) throw new Error("Macro does not accept this key. Make a new one in Macro under Settings > API Keys.");
  if (!res.ok) throw new Error(`Macro API error (${res.status})`);
  return res.json();
}

/** The person the key belongs to. Macro's user id is "macro|" and their email address. */
export async function macroValidateToken(token: string): Promise<string> {
  const me = await macroFetch(token, "/auth/user/me");
  if (typeof me?.user_id !== "string" || !me.user_id) throw new Error("Macro did not say whose key this is. Try again later.");
  return me.user_id.replace(/^macro\|/, "");
}

async function listPage(token: string, limit: number, offset: number): Promise<{ documents: any[]; total: number; next: unknown }> {
  const answer = await macroFetch(token, `/dss/documents?limit=${limit}&offset=${offset}&file_type=md`);
  const { documents, total, next_offset: next } = answer?.data ?? {};
  // Never read as an empty list: that would remove every copy.
  if (answer?.error || !Array.isArray(documents) || typeof total !== "number") throw new Error("Macro did not answer with a list of documents");
  return { documents, total, next };
}

/** The newest document and how many there are. */
const snapshot = (documents: any[], total: number): string => JSON.stringify([total, documents[0]?.documentId, documents[0]?.updatedAt]);

export async function macroListDocuments(token: string): Promise<{ pages: NotionPageMeta[]; complete: boolean }> {
  const pages: NotionPageMeta[] = [];
  const seen = new Set<string>();
  let offset = 0;
  let began: string | undefined;
  for (let i = 0; i < MAX_LISTING_REQUESTS; i++) {
    const { documents, total, next } = await listPage(token, LIST_PAGE_SIZE, offset);
    began ??= snapshot(documents, total);
    for (const d of documents) {
      if (typeof d?.documentId !== "string" || seen.has(d.documentId)) continue;
      seen.add(d.documentId);
      if (d.subType) continue;
      pages.push({
        id: d.documentId,
        lastEdited: d.updatedAt ?? "",
        title: d.documentName || "Untitled",
        url: `https://macro.com/app/md/${encodeURIComponent(d.documentId)}`,
        archived: !!d.deletedAt,
      });
    }
    if (typeof next !== "number") {
      if (seen.size !== total) return { pages, complete: false };
      if (i === 0) return { pages, complete: true };
      // The newest edit is first, so a document edited while this reads can jump to a page already read and be missed,
      // and would look deleted. An edit changes what is on top and a deletion the total: both must be as they were.
      const end = await listPage(token, 1, 0);
      return { pages, complete: snapshot(end.documents, end.total) === began };
    }
    if (next <= offset) break;
    offset = next;
  }
  return { pages, complete: false };
}

/** What a person reads in place of one of Macro's tags. */
function tagText(tag: string, json: string): string {
  let data: any;
  try { data = JSON.parse(json); } catch { return json; }
  const first = (...keys: string[]): string => keys.map((k) => data?.[k]).find((v) => typeof v === "string" && v.trim()) ?? "";
  if (tag === "m-link" && first("url")) return first("text") ? `[${first("text")}](${first("url")})` : first("url");
  return first("name", "documentName", "displayFormat", "label", "text", "email", "emailOrDomain", "groupAlias", "equation", "alt", "content", "url", "date");
}

/** Macro's Markdown holds people, links, dates and tables as <m-...> tags, most with JSON inside. One pass, so a broken text costs no more than a good one. */
export function flattenMacroTags(text: string): string {
  const parts = text.split(/(<\/?m-[a-z-]+(?:\s[^<>]*)?>)/);
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      const tag = parts[i - 1]?.match(/^<(m-[a-z-]+)/)?.[1];
      const isJson = tag && parts[i + 1] === `</${tag}>` && parts[i].trimStart().startsWith("{");
      out += isJson ? tagText(tag, parts[i]) : parts[i];
    } else if (parts[i] === "</m-table-cell>") out += " | ";
    else if (parts[i] === "</m-table-row>") out += "\n";
  }
  return out;
}

export async function macroFetchDocumentText(token: string, documentId: string): Promise<string> {
  const { text } = await macroFetch(token, `/dss/documents/${encodeURIComponent(documentId)}/text-content`);
  // Not an empty document (""): saving that would wipe the copy.
  if (typeof text !== "string") throw new Error("Macro sent no text for this document");
  return flattenMacroTags(text);
}

export const macroProvider: IntegrationProvider = {
  id: "macro",
  name: "Macro",
  category: "knowledge",
  connectLabel: "Paste your Macro API key",
  connectPlaceholder: "mak_…",
  connectHint:
    "In Macro: Settings → <b>API Keys</b>, make a key and paste it here. Every document you own is copied, but no tasks. The key can do all you can do in Macro, so delete it there when you disconnect.",
  validateToken: macroValidateToken,
  sync: (env, store) => runPageSync(env, store, { id: "macro", name: "Macro", list: macroListDocuments, text: macroFetchDocumentText }),
};
