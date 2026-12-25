import type { WarningKind } from "../warnings/known";

/** What a team is told. It never holds memory text or a rejection reason. */
export type TeamNotice =
  | { type: "approval_waiting"; teamId: string; teamName: string; count: number; requesterName: string; url: string }
  | { type: "approval_reminder"; teamId: string; teamName: string; count: number; url: string }
  /** About the install, not a team, so its team has no ID. For the owner alone. */
  | { type: "backup_failing"; teamId: ""; teamName: string; url: string }
  /** About a person, for the owner alone. It says nothing about what was read, deleted or exported. */
  | { type: "odd_activity"; id: string; teamId: ""; teamName: ""; kind: WarningKind; personName: string; count: number; at: number; url: string; /** For new_admin: the role they were given, when it is not admin. */ role?: string }
  /** For everybody here: what happens to My Locker when somebody is removed (src/leavers/). About the install, so its team has no ID. */
  | { type: "leavers_on"; teamId: ""; teamName: ""; url: string }
  | { type: "approval_result"; teamId: string; requestId: string; teamName: string; result: "approved" | "rejected"; url: string }
  /** For everyone else in the locker: the owner went into it without being added by them, or is out again. As it was then, also when that locker is gone by now
   * (visitNotice in src/people/lockers.ts). `away`: they read it in another locker, while it is merged into that, or got its notes.
   * `some`: they got only the notes without a writer, when it was merged or deleted. */
  | { type: "owner_visit"; id: string; teamId: ""; teamName: string; personName: string; left: boolean; merged: string; away: boolean; some: boolean; at: number; url: string }
  /** For everyone in the locker: notes nobody changed for `days` go to the trash, from `from` on. */
  | { type: "retention_set"; teamId: string; teamName: string; days: number; from: number; url: string };

/** What the parents are told about a child (src/family/alerts.ts): kinds and counts. By push and email, never to a webhook. */
export type FamilyNotice =
  | { type: "family_alert"; childId: string; childName: string; what: "address" | "phone" | "card" | "id_number" | "app" | "deletions"; count: number; url: string }
  /** `read` is null when the owner keeps no log of it. */
  | { type: "family_weekly"; childId: string; childName: string; saved: number; changed: number; deleted: number; read: number | null; url: string };

export type Notice = TeamNotice | FamilyNotice;
export const isFamilyNotice = (notice: { type: string }): notice is FamilyNotice => notice.type.startsWith("family_");

/** What a webhook can carry: a team's notice, or the message its owner sends to try it. */
export type WebhookMessage = TeamNotice | { type: "test"; teamId: string; teamName: string; url: string };

/** The notices for whoever decides in a team, or for the owner. */
export type TeamNoticeType = Exclude<TeamNotice["type"], "approval_result" | "retention_set" | "owner_visit">;

/** `error` is shown to admins and stored, so it names a status or a code, never an address, a key or a response body. */
export type SendResult = { ok: true } | { ok: false; retry: boolean; error: string };
