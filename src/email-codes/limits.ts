import type { Identity } from "../lib/identity";
import { TeamAdminError } from "../lib/team-admin";

/**
 * What somebody signed in with an emailed code may change: the everyday work with notes, tasks, projects and skills, their own
 * display settings, and ending access of their own. Every other write is refused, one added later included, until it is listed
 * here. An AI app that reads a mailbox could ask for a code itself, so nothing on this list may make access that outlasts the
 * session, give access to somebody, send data out, change rules or settings for others, or delete for good.
 *
 * The list says what; whose is decided by the identity, which is a plain member's also for an admin or a locker's owner (asMember).
 *
 * Two that were decided on purpose. Not here: adding a passkey, also a first one, because it would outlive the owner turning
 * codes off; an invite is the way to a first passkey. And not a request this list sees: connecting an AI app with a code. That is
 * allowed, being what the product is for, and it stops with codes, the confirmation or the account (resolveIdentityByUserId).
 */
export const WRITES_WITH_A_CODE = [
  "POST /capture", "POST /append", "POST /update", "POST /status", "POST /import", "POST /share", "POST /link", "POST /unlink", "POST /chat", "POST /recall", "POST /contradictions/answer",
  // To the trash only: deleting for good is refused where the body is read (src/routes/entries.ts).
  "POST /forget", "POST /restore", "POST /undo", "POST /undo/group",
  "POST /due/clear", "POST /due/snooze", "POST /stale/keep", "POST /standing/stop", "POST /loops/resolve", "POST /patterns/resolve", "POST /resurface/dismiss", "POST /decisions/outcome",
  "POST /projects", "PATCH /projects/:slug",
  // Their own requests. Approving and refusing somebody else's is not here.
  "POST /approvals/:id/withdraw", "POST /approvals/:id/dismiss",
  // Writing a skill. For a shared locker it waits for somebody who signed in with more (mayReview). In My Locker it is in use at once,
  // like a standing note there: only their own AI apps read it.
  "POST /skills", "POST /skills/import/preview", "POST /skills/:id/versions", "PUT /skills/:id/versions/:n", "POST /skills/:id/versions/:n/withdraw", "POST /skills/:id/off", "POST /skills/:id/copy",
  "POST /team/me/default-share", "POST /team/me/default-team", "POST /lockers/default", "POST /notifications/me",
  // Asks whether, or ends.
  "POST /push/check", "POST /push/unsubscribe", "POST /sign-in/out", "POST /sign-in/apps/disconnect", "POST /script-keys/revoke",
];
const ALLOWED = new RegExp(`^(?:${WRITES_WITH_A_CODE.map((route) => route.replace(/:\w+/g, "[^/]+")).join("|")})$`);
const READS = new Set(["GET", "HEAD", "OPTIONS"]);

export const NOT_WITH_A_CODE = "You signed in with a code from an email. For this, sign in with a passkey, Google or single sign-on.";

/** A session from a code, or an AI app connected with one. */
export const cameWithCode = (auth: Identity["auth"]): boolean => auth.method === "email";

export function refuseByCode(request: Request): void {
  if (!READS.has(request.method) && !ALLOWED.test(`${request.method} ${new URL(request.url).pathname}`)) throw new TeamAdminError(403, NOT_WITH_A_CODE, "code_not_enough");
}
