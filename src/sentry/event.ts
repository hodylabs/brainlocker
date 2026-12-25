/**
 * What an error report says. Everything free in an error is a person's text until proven otherwise: a message, a cause
 * or a database error can quote a note, a search, an address or a key. So a report is built only from words of our own
 * code: the class, a message on the list below, and the place in our bundle.
 */
import { BRAINLOCKER_VERSION } from "../env";

/** Our own fixed messages, compared whole. Never add one with a value in it. The test checks that each is still in the source. */
export const FIXED_MESSAGES: ReadonlySet<string> = new Set([
  "re-embed produced no vectors",
  "INSERT INTO entries missing column list",
  "projectFilterSql: no project rows to filter by",
  "Expected an uncompressed P-256 point (65 bytes, leading 0x04)",
  "heldTagsFor: a hold needs at least one reason",
  "Invalid reranker response",
  "Incomplete reranker response",
  "Invalid reranker score",
  "REQUIRE_SSO could not be read",
  "entries_fts is not live (missing table, a sync trigger, or a trigger with an unexpected body)",
  "The search index refused a write",
  "changed while saving, try again",
  "projectId is required for a project capsule",
  "maxChars must be a positive safe integer",
  "maxChars is smaller than the empty capsule representation",
]);

const MAX_CAUSES = 3;
const MAX_FRAMES = 30;
/** What a DOMException calls itself. Its class alone does not tell a time limit from a closed connection. */
const PLATFORM_NAMES = new Set(["AbortError", "TimeoutError", "NetworkError", "OperationError", "DataError", "DataCloneError", "QuotaExceededError"]);

export interface Frame { filename: string; function?: string; lineno: number; colno: number; in_app: true }
interface Thrown { type: string; value?: string; mechanism: { type: string; handled: false }; stacktrace?: { frames: Frame[] } }

/** The class it was made from, not its `name`, which is a value like any other. */
function classOf(e: unknown): string {
  if (!(e instanceof Error)) return "NotAnError";
  if (PLATFORM_NAMES.has(e.name) && e instanceof DOMException) return e.name;
  const name: unknown = Object.getPrototypeOf(e)?.constructor?.name;
  return typeof name === "string" && /^[A-Za-z_$][\w$]{0,59}$/.test(name) ? name : "Error";
}

const FRAME = /^ {4}at (?:(?:async )?(?:new )?([\w$.<>#]{1,100})(?: \[as [^\]]*\])? \((.+)\)|(?:async )?(.+))$/;
const PLACE = /^(?:[^\s?#]*\/)?([\w.-]{1,60}\.[cm]?[jt]s):(\d{1,9}):(\d{1,9})$/;

/**
 * The frames in our own bundle, oldest first as Sentry wants them. A stack begins with the message, which can have many
 * lines and one that looks like a frame, so the message has to be there, whole, and is cut off first. If it is not, no frames.
 */
export function framesOf(e: Error): Frame[] {
  const { stack, message } = e;
  if (typeof stack !== "string" || typeof message !== "string") return [];
  const head = (/^[\w$]{1,60}/.exec(stack)?.[0] ?? "") + (message && `: ${message}`);
  if (!stack.startsWith(`${head}\n`)) return [];
  const frames: Frame[] = [];
  for (const line of stack.slice(head.length + 1).split("\n")) {
    const [, fn, inBrackets, alone] = FRAME.exec(line) ?? [];
    const place = inBrackets ?? alone ?? "";
    const [, filename, lineno, colno] = PLACE.exec(place) ?? [];
    if (!filename || place.includes("node_modules")) continue;
    frames.push({ filename, ...(fn && { function: fn }), lineno: Number(lineno), colno: Number(colno), in_app: true });
  }
  return frames.slice(0, MAX_FRAMES).reverse();
}

/** The error and what caused it, oldest first. */
function thrown(e: unknown): Thrown[] {
  const out: Thrown[] = [];
  for (let at = e; at !== undefined && at !== null && out.length < MAX_CAUSES; at = at instanceof Error ? at.cause : undefined) {
    const frames = at instanceof Error ? framesOf(at) : [];
    out.unshift({
      type: classOf(at),
      ...(at instanceof Error && FIXED_MESSAGES.has(at.message) && { value: at.message }),
      mechanism: { type: "auto.brainlocker.uncaught", handled: false },
      ...(frames.length && { stacktrace: { frames } }),
    });
  }
  return out.length ? out : [{ type: "NotAnError", mechanism: { type: "auto.brainlocker.uncaught", handled: false } }];
}

/** `where` is a route pattern (routePattern) or a scheduled job's name, never a path. */
export const errorEvent = (e: unknown, where: string) => ({ level: "error", transaction: where, exception: { values: thrown(e) } });

export const testEvent = () => ({
  level: "info", transaction: "POST /error-reports/test",
  exception: { values: [{ type: "TestReport", value: "A test from your Brain Locker. Nothing is wrong." }] },
});

/** One event in Sentry's envelope format: develop.sentry.dev/sdk/foundations/envelopes. The key goes in a header, never in here. */
export function envelope(event: object, now = Date.now()): { id: string; body: string } {
  const id = crypto.randomUUID().replaceAll("-", "");
  const payload = JSON.stringify({
    event_id: id, timestamp: now / 1000, platform: "node", release: `brainlocker@${BRAINLOCKER_VERSION}`,
    // Sentry must not note down the address a report came from.
    sdk: { name: "brainlocker", version: BRAINLOCKER_VERSION, settings: { infer_ip: "never" } },
    // Nor the town that address is in, which it still looks up unless a place is given. Not an empty one: that can get lost on the way.
    user: { geo: { region: "not recorded" } },
    ...event,
  });
  const head = JSON.stringify({ event_id: id, sent_at: new Date(now).toISOString() });
  const item = JSON.stringify({ type: "event", length: new TextEncoder().encode(payload).length, content_type: "application/json" });
  return { id, body: `${head}\n${item}\n${payload}\n` };
}
