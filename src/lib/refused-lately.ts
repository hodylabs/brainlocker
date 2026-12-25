import { MANY_FAILED } from "../warnings/known";

/**
 * A program with an old key or token can ask again and again, and each time costs up to five database reads to say no. So
 * after REFUSALS in a minute the same no comes from memory, for a minute; then one look at the database decides again.
 *
 * It is about one key on one address of this Worker, never about where a request comes from: many people share an
 * internet address, and a key that is good must work whatever a neighbour does. Many different keys from one place are
 * slowed in guesses.ts, short ones only. Nothing is written anywhere, and
 * each running copy of the Worker counts by itself. A key that becomes good again waits a minute at most.
 */
/** What is answered from memory is not counted as a failed sign-in, so this waits until the warning about those has its number. */
export const REFUSALS = MANY_FAILED;
export const REPEAT_MS = 60_000;
/** Every guess is an entry, so the oldest goes when there are this many. */
export const MOST_REMEMBERED = 1000;

export interface Refusal { error: string; code: string }
interface Entry { since: number; times: number; until: number; answer: Refusal | null }
const refused = new Map<string, Entry>();
export const forgetRefusals = () => refused.clear();
export const refusalsRemembered = () => refused.size;

/** With the route: a script key that may not save can still be good for reading. With the hour: failed sign-ins are counted by the hour. Hashed, so that no key stays in memory. */
async function nameOf(request: Request, token: string): Promise<string> {
  const text = `${Math.floor(Date.now() / 3_600_000)} ${request.method} ${new URL(request.url).pathname} ${token}`;
  return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))));
}

/** The answer to repeat, or null to look it up. */
export async function refusedLately(request: Request, token: string | null): Promise<{ answer: Refusal | null } | null> {
  if (!token || !refused.size) return null;
  const entry = refused.get(await nameOf(request, token));
  return entry && Date.now() < entry.until ? entry : null;
}

/** After the database said no. `answer`: what was sent, where the caller does not make its own. */
export async function noteRefusal(request: Request, token: string, answer: Refusal | null = null): Promise<void> {
  const name = await nameOf(request, token);
  const now = Date.now();
  const had = refused.get(name);
  const goesOn = had && now < Math.max(had.since, had.until) + REPEAT_MS;
  const entry = goesOn ? { ...had, times: had.times + 1, answer } : { since: now, times: 1, until: 0, answer };
  if (entry.times >= REFUSALS) entry.until = now + REPEAT_MS;
  refused.delete(name); // to the end of the line
  if (refused.size >= MOST_REMEMBERED) refused.delete(refused.keys().next().value!);
  refused.set(name, entry);
}
