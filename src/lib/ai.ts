import type { Env } from "../env";
import { DEFAULTS, type Config } from "../config";
import { EMBED_BATCH_SIZE, EMBED_MAX_CHARS, EMBEDDING_MODEL } from "../constants";
import { countAiUse } from "./ai-budget";

export function graceMs(env: Env): number {
  return parseInt(env.VECTORIZE_GRACE_MS ?? "300000", 10) || 300000;
}

/**
 * Workers AI streams two different answer shapes depending on model lineage.
 * Llama-family models (the shipped default) put the text directly on
 * `response`. OpenAI-lineage models (`@cf/openai/gpt-oss-*`) stream an
 * OpenAI-style chat-completion delta instead, under `choices[0].delta.content`
 * — and the reasoning ones in that family emit chain-of-thought first, as
 * `delta.reasoning` / `delta.reasoning_content`, before any `delta.content`.
 * Llama 4 sends both, and its `response` copy arrives with the quote marks
 * around a piece removed, which breaks every JSON answer: so the delta wins.
 * That chain-of-thought is deliberately never returned here: every caller of
 * `readStreamText` treats the result as the answer — JSON.parse'ing it or
 * feeding it straight into a digest — not as reasoning prose.
 *
 * POST /chat (src/routes/recall.ts) is the one caller that does NOT go
 * through `readStreamText` — it streams the raw Workers AI response
 * straight to the browser, so public/js/recall.js hand-mirrors this exact
 * function (extractChatChunkText) and the buffering below it. Keep the two
 * in sync: a change here is a prompt to check there, and vice versa.
 */
function extractChunkText(d: any): string {
  const content = d?.choices?.[0]?.delta?.content;
  if (typeof content === "string" && content) return content;
  return d?.response || "";
}

function consumeSseLine(line: string, onText: (chunk: string) => void): void {
  if (!line.startsWith("data:")) return;
  // SSE permits exactly one optional space after the field colon.
  const payload = line.slice(line.startsWith("data: ") ? 6 : 5);
  // The completion sentinel is the WHOLE payload, never a substring of one —
  // an answer may legitimately contain the text "[DONE]". trimEnd() tolerates
  // the trailing \r a CRLF stream leaves after splitting on \n.
  if (payload.trimEnd() === "[DONE]") return;
  try {
    const d = JSON.parse(payload);
    const text = extractChunkText(d);
    if (text) onText(text);
  } catch (e) {
    // A parse failure here is on a COMPLETE line (buffering already held back
    // any partial one), so it's a genuine anomaly rather than a chunk-boundary
    // artifact — worth a log, but it must not interrupt the stream: dropping
    // one malformed SSE line is far better than losing everything read so far.
    console.error("readStreamText: malformed SSE line (non-fatal):", e);
  }
}

export async function readStreamText(stream: ReadableStream): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    // { stream: true } holds back a trailing partial multi-byte sequence
    // until the bytes that complete it arrive in the next chunk.
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    // The last element is either "" (buffer ended on a newline) or an
    // incomplete line — either way it isn't a complete line yet, so it stays
    // buffered for the next read rather than being parsed now.
    buffer = lines.pop() ?? "";
    for (const line of lines) consumeSseLine(line, chunk => { text += chunk; });
  }
  // Flush any bytes the decoder was holding back for a not-yet-complete
  // multi-byte character.
  buffer += decoder.decode();
  reader.releaseLock();
  // The stream may end without a trailing newline after its last line —
  // process whatever is left in the buffer rather than dropping it.
  if (buffer) consumeSseLine(buffer, chunk => { text += chunk; });
  return text;
}

/**
 * What a text is embedded for. Search models of this kind place a question and a stored note differently, so a query
 * vector is only ever compared with document vectors. Anything compared as text against text (the duplicate check, an
 * appended part looking for neighbours, the graph pass) is a document on both sides: the stored vectors already are.
 */
export type EmbedPurpose = "query" | "document";

export async function embed(
  text: string,
  purpose: EmbedPurpose,
  env: Env,
  config: Readonly<Config> = DEFAULTS,
): Promise<number[]> {
  const [vector] = await embedMany([text], purpose, env, config);
  return vector;
}

/** The prompts Google's model card requires; any other configured model gets the bare text. */
const EMBEDDING_GEMMA_PROMPT: Record<EmbedPurpose, string> = {
  query: "task: search result | query: ",
  document: "title: none | text: ",
};

/**
 * Embeds every text in `texts`, in order, EMBED_BATCH_SIZE per AI call: one call for the few texts
 * standing memory (Track 7) and the single-text wrapper pass, a handful for a long note's chunks (T-0089.1.1).
 * Texts are cut to EMBED_MAX_CHARS first: embeddinggemma-2 rejects an over-long input instead of shortening it.
 * Throws if a call returns a count that does not match its batch, so a caller never pairs a vector with the wrong
 * text, and if the vectors are not EMBEDDING_DIM long, so a model and an index of different sizes never mix.
 */
export async function embedMany(texts: readonly string[], purpose: EmbedPurpose, env: Env, config: Readonly<Config> = DEFAULTS): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const batch = texts.slice(i, i + EMBED_BATCH_SIZE).map(t => t.slice(0, EMBED_MAX_CHARS));
    const input = config.EMBEDDING_MODEL === EMBEDDING_MODEL
      ? { input: batch.map(t => EMBEDDING_GEMMA_PROMPT[purpose] + t), dimensions: config.EMBEDDING_DIM }
      : { text: batch };
    // Workers AI requires `as any` here — the SDK types don't cover all models
    const result = (await env.AI.run(config.EMBEDDING_MODEL as any, input as any)) as any;
    countAiUse(env, "search", config.EMBEDDING_MODEL, batch, result?.usage);
    const vectors = vectorsOf(result);
    if (vectors.length !== batch.length) throw new Error(`embedMany: expected ${batch.length} vectors, got ${vectors.length}`);
    for (const v of vectors) {
      if (v?.length !== config.EMBEDDING_DIM) {
        throw new Error(`embedMany: ${config.EMBEDDING_MODEL} returned ${v?.length ?? 0} dimensions but EMBEDDING_DIM is ${config.EMBEDDING_DIM}; the model, EMBEDDING_DIM and the Vectorize index must all agree`);
      }
    }
    out.push(...vectors);
  }
  return out;
}

/** Both answer shapes Workers AI uses: bare arrays, or `{index, embedding}` rows placed by their index. */
export function vectorsOf(result: unknown): number[][] {
  const data = (result as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];
  const out: number[][] = [];
  data.forEach((row, i) => { if (Array.isArray(row)) out[i] = row; else out[row?.index ?? i] = row?.embedding; });
  return out;
}
