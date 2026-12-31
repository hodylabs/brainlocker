/**
 * What the activity log tells an Auditor. It is put together from what is listed here, never by taking something out of the
 * owner's answer: a new event is not shown, and a new field is missing, until somebody adds it to the list.
 */
import type { Env } from "../env";
import { FAMILY_SQL } from "../family/sql";
import { adminEventStatement, type AdminEventName } from "../lib/admin-audit";
import type { Identity } from "../lib/identity";

/**
 * Each event with the fields of its payload that are shown, or null for one that is not shown at all. Names of lockers and people,
 * settings and numbers. Never a name somebody gave a thing of their own (a passkey, a key, an app), and no number that counts notes in a My Locker.
 * A hold is only a number on its page, so not even when one started is told here.
 */
const SHOWN = {
  member_created: "role via", member_removed: "via", member_erased: "", member_suspended: "via", member_unsuspended: "via", member_made_admin: "", member_admin_ended: "",
  member_role_given: "role", member_role_ended: "", member_token_rotated: "", member_default_share_set: "", member_default_team_set: "", member_profile_updated: "via",
  sign_in_invited: "", sign_in_linked: "google", sign_in_unlinked: "google", passkey_added: "", passkey_removed: "", app_disconnected: "",
  team_renamed: "name", team_created: "teamId name", team_member_added: "teamId via", team_member_removed: "teamId via",
  owner_joined_locker: "teamId via", owner_left_locker: "teamId via", owner_got_notes: "teamId", team_role_set: "teamId role", team_mode_set: "teamId mode",
  lockers_opened: "which", lockers_closed: "which", team_deleted: "name", team_delete_finished: "", locker_merged: "name intoName", locker_merge_undone: "name intoName",
  leaver_lockers_on: "", leaver_lockers_off: "", leaver_locker_shared: "teamId", leaver_locker_undone: "", leaver_locker_deleted: "", leaver_returned: "",
  team_webhook_added: "teamId format host", team_webhook_removed: "teamId format host",
  share_requested: "teamId", share_approved: "teamId", share_rejected: "teamId", share_withdrawn: "teamId",
  skill_sent: "teamId skill version", skill_published: "teamId skill version", skill_approved: "teamId skill version", skill_refused: "teamId skill version",
  skill_withdrawn: "teamId skill version", skill_archived: "teamId skill version", skill_restored: "teamId skill version", skill_from_backup: "teamId skill",
  integration_connected: "provider", integration_disconnected: "provider", integration_layer_changed: "provider", integration_memories_moved: "provider",
  script_key_created: "", script_key_revoked: "", export_token_created: "", export_token_revoked: "",
  scim_token_created: "", scim_token_revoked: "", group_person_confirmed: "", group_linked: "teamId group via", group_unlinked: "teamId group via", owner_change_refused: "via",
  setting_changed: "name old new", setting_saved: "name", setting_cleared: "name", sign_in_sessions_ended: "name count", settings_key_reset: "",
  token_sign_in_on: "", token_sign_in_off: "", token_tools_disconnected: "", all_apps_disconnected: "",
  automatic_updates_on: "", automatic_updates_off: "", update_copy_saved: "", setup_code_used: "", setup_code_sso_off: "",
  log_stream_added: "kind host", log_stream_removed: "kind host", log_stream_on: "kind host", log_stream_off: "kind host", log_stream_key: "kind host", log_stream_failing: "kind host",
  activity_downloaded: "from to format", logs_opened: "", access_log_on: "words days", access_log_off: "words days",
  sensitive_check_set: "mode", sensitive_saved_anyway: "teamId kind", hold_started: null, hold_ended: null, retention_set: "teamId days", retention_applied: "teamId count",
  app_rule_set: "app rule", networks_on: "", networks_off: "", networks_changed: "count",
  email_codes_on: "admins", email_codes_off: "admins", address_confirmed: "", app_connected_by_code: "",
  backup_storage_set: "host bucket encrypted", backup_storage_off: "host bucket", backup_failing: "host bucket", backup_locker_left: "name intoName ends",
  odd_activity: "kind count role", warnings_set: "", used_by_set: "by", license_entered: "license kind until", license_renew_on: "", license_renew_off: "", license_renewed: "license kind until",
  family_marked: null, family_answered: null, family_own_locker_set: null, family_locker_opened: null, family_note_changed: null, family_app_disconnected: null,
} as const satisfies Record<AdminEventName, string | null>;
const LIST: Readonly<Record<string, string | null>> = SHOWN;

/** The events of the admin log an Auditor sees. */
export const AUDITOR_EVENTS: readonly string[] = Object.keys(LIST).filter((event) => LIST[event] !== null);
/**
 * Of a locker that is gone nobody can tell any more whether it was somebody's My Locker, so its lines are shown only for what
 * happens to shared lockers alone.
 */
export const SHARED_LOCKER_EVENTS: readonly string[] = AUDITOR_EVENTS.filter((event) => /^(team|locker|owner|leaver|share|skill|group)_/.test(event));
/** Of a note, only what the activity screen has a line for. */
export const NOTE_EVENTS: readonly string[] = ["shared", "unshared", "insight_confirmed", "insight_dismissed"];
/** Warnings whose number is not one of notes. The others count what is in a My Locker too. */
const COUNTS_NO_NOTES = ["new_access", "failed_sign_ins", "new_admin"];

/** What is shown of an event's payload. `lockers`: those the Auditor is in, for the name of a skill. */
export function auditorDetail(event: string, payload: unknown, lockers: readonly string[]): Record<string, string | number | boolean> {
  const from = (payload && typeof payload === "object" ? payload : {}) as Record<string, unknown>;
  const detail: Record<string, string | number | boolean> = {};
  for (const key of (AUDITOR_EVENTS.includes(event) && LIST[event]?.split(" ")) || []) {
    const value = Object.hasOwn(from, key) ? from[key] : undefined;
    if (key === "skill" && !lockers.includes(String(from.teamId))) continue;
    if (key === "count" && event === "odd_activity" && !COUNTS_NO_NOTES.includes(String(from.kind))) continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") detail[key] = value;
  }
  return detail;
}

/** Before the first look of a day (UTC), so that the owner and admins see that somebody looks. One line, however often they look, and none for whoever has no role by now. */
export async function noteLogsOpened(env: Env, { userId, orgRole }: Pick<Identity, "userId" | "orgRole">): Promise<void> {
  await adminEventStatement(env, { actorId: userId, event: "logs_opened" },
    `EXISTS (SELECT 1 FROM users WHERE id = ? AND role = ? AND suspended = 0) AND NOT ${FAMILY_SQL}
       AND NOT EXISTS (SELECT 1 FROM admin_events WHERE created_at >= ? AND event = 'logs_opened' AND actor_id = ?)`,
    userId, orgRole ?? "", new Date().setUTCHours(0, 0, 0, 0), userId).run();
}
