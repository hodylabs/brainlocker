import { MOST_FAILED_SIGN_INS } from "../warnings/signs";
import { isFamilyNotice, type FamilyNotice, type TeamNotice, type WebhookMessage } from "./types";

const MAX_NAME_CHARS = 120;
/** Control characters, line and paragraph separators, and the marks that reverse text direction. */
const UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu;

/** A name on one line, with nothing that can break a header or reorder the text around it. */
export function plain(value: string): string {
  return [...value.replace(UNSAFE, " ").replace(/\s+/g, " ").trim()].slice(0, MAX_NAME_CHARS).join("");
}

/** A name from account sync, without the "://" that is refused where a person types one. */
export const withoutLink = (value: string): string => plain(plain(value).replaceAll("://", " "));

const WORD_JOINER = String.fromCodePoint(0x2060);
/**
 * For mail and push only: text somebody chose, looking the same, in which no app finds a web address to make a link of. Nothing
 * that is stored, searched, copied, compared or read by an AI app may go through here, as the joiners would stay in it.
 */
export const unlinked = (text: string): string => text.replace(/:\/\/|[.\u3002\uFF0E\uFF61](?=[\p{L}\p{N}])/gu, `$&${WORD_JOINER}`);

const FOUND = { address: "a street address", phone: "a phone number", card: "a card number", id_number: "an ID or bank account number" };

function aboutChild(notice: FamilyNotice, child: string): string {
  const notes = (n: number) => `${n} ${n === 1 ? "note" : "notes"}`;
  if (notice.type === "family_weekly") {
    const read = notice.read === null ? "" : ` Read or found in a search: ${notes(notice.read)}.`;
    return `This week ${child} saved ${notes(notice.saved)}, changed ${notice.changed} and deleted ${notice.deleted}.${read}`;
  }
  if (notice.what === "app") return `${child} connected a new AI app.`;
  if (notice.what === "deletions") return `${child} deleted ${notes(notice.count)} within an hour. They are in the trash.`;
  return `${child} saved a note that seems to have ${FOUND[notice.what]} in it.`;
}

const ROLE_NAMES: Record<string, string> = { auditor: "the role Auditor", people: "the role People manager" };

function describeOdd({ kind, count, at, role }: TeamNotice & { type: "odd_activity" }, person: string): string {
  const notes = count === 1 ? "1 note" : `${count} notes`;
  const said = {
    reading: `${person} read, searched or exported ${notes} within an hour, far more than they usually do`,
    deleting: `${person} deleted ${notes} within an hour`,
    export: `${person} exported shared lockers, ${notes} in all`,
    new_access: `${person} ${count === 1 ? "connected an AI app or made a key for scripts" : `connected AI apps or made keys for scripts, ${count} in all`}`,
    failed_sign_ins: `Signing in failed ${count >= MOST_FAILED_SIGN_INS ? `${MOST_FAILED_SIGN_INS} times or more` : `${count} times`} within an hour`,
    new_admin: role ? `${person} was given ${ROLE_NAMES[role] ?? "a role"}` : `${person} was made an admin`,
  }[kind];
  return `${said} (${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC).`;
}

/** The notice in one sentence. `escape` is the channel's own, applied to names only. */
export function describe(notice: WebhookMessage | FamilyNotice, escape: (name: string) => string = (name) => name): string {
  const name = (value: string, fallback: string) => escape(plain(value) || fallback);
  if (isFamilyNotice(notice)) return aboutChild(notice, name(notice.childName, "your child"));
  if (notice.type === "odd_activity") return describeOdd(notice, name(notice.personName, "Somebody"));
  if (notice.type === "leavers_on") {
    return "From now on, when somebody is removed here, an admin can turn the notes in their My Locker into a shared locker. Until then nobody else can read them.";
  }
  const team = name(notice.teamName, "your team");
  if (notice.type === "test") return `This is a test for ${team}. Memories that wait for approval will be announced here.`;
  if (notice.type === "approval_result") {
    return notice.result === "approved"
      ? `Your memory was approved for ${team}.`
      : `Your memory was not approved for ${team}. Open the dashboard to see why.`;
  }
  if (notice.type === "owner_visit") {
    const owner = `${name(notice.personName, "Somebody")}, the owner of this Brain Locker,`;
    const when = `(${new Date(notice.at).toISOString().slice(0, 16).replace("T", " ")} UTC)`;
    if (notice.some) return `${owner} got notes from ${team} that have no current writer ${when}. That locker was merged or deleted.`;
    if (notice.away) {
      return notice.left ? `The merge of ${team} into another locker was undone ${when}. ${owner.slice(0, -1)}, is not in ${team}.`
        : `${owner} can now read and change everything that was in ${team} ${when}. Its notes are in another locker now.`;
    }
    if (notice.left) return `${owner} is no longer in ${team} ${when}.`; // They left, or were taken out.
    const how = notice.merged ? `merged ${name(notice.merged, "another locker")} into ${team}` : `joined ${team}`;
    return `${owner} ${how} ${when}. They can now read and change everything in it.`;
  }
  if (notice.type === "retention_set") {
    return `From ${new Date(notice.from).toISOString().slice(0, 10)}, notes in ${team} that nobody changed for ${notice.days} days go to the trash.`;
  }
  if (notice.type === "backup_failing") return "The backup to your own storage did not get through, twice in a row. Open Settings > Backup > Backup to your own storage to see why.";
  const one = notice.count === 1;
  if (notice.type === "approval_reminder") {
    return `${one ? "1 memory is" : `${notice.count} memories are`} still waiting for approval in ${team}.`;
  }
  const from = name(notice.requesterName, "someone");
  return one
    ? `A memory from ${from} is waiting for approval in ${team}.`
    : `${notice.count} memories are waiting for approval in ${team}. The newest is from ${from}.`;
}
