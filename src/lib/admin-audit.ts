import type { Env } from "../env";
import { classifyD1DailyLimitError } from "./daily-limit";
import { json } from "./http";

/**
 * Immutable audit trail writes for team administration actions. admin_events is
 * INSERT-only by design, same contract as entry_events (see src/lib/audit.ts) —
 * there is no update or delete path anywhere in src/, so tamper evidence is the
 * absence of a way to rewrite it. One exception: src/people/erase.ts takes the name or address of an erased person out of
 * four kinds of rows, in the batch that writes "member_erased". What happened, when and by whom stays.
 *
 * Changing a setting that counts for everybody never happens without its row: the row goes in the batch of the change
 * (adminEventStatement), or is awaited before it when the setting is in KV. The same for connecting, disconnecting or redirecting
 * an integration, and for disconnecting every AI app. For the rest a lost row is acceptable and a
 * failed administration action is not, so adminAuditEvent is fire-and-forget.
 */
export type AdminEventName =
  | "member_created"
  | "member_removed"
  // An admin erased the name and address of somebody who was removed (src/people/erase.ts). No payload.
  | "member_erased"
  | "member_suspended"
  | "member_unsuspended"
  // The owner made somebody an admin later, or ended it (src/people/role.ts). No payload.
  | "member_made_admin"
  | "member_admin_ended"
  | "member_role_given"
  | "member_role_ended"
  | "member_token_rotated"
  | "member_default_share_set"
  | "member_default_team_set"
  | "member_profile_updated"
  | "sign_in_invited"
  | "sign_in_linked"
  | "sign_in_unlinked"
  // Passkeys (src/routes/passkeys.ts). The payload is the name the person gave it, and who invited them.
  | "passkey_added"
  | "passkey_removed"
  // One connected AI app disconnected by its own person (src/oauth/connected-apps.ts). The payload is the name the app gave itself.
  | "app_disconnected"
  | "team_renamed"
  | "team_created"
  | "team_member_added"
  | "team_member_removed"
  // The owner went into a shared locker by themselves, or let themselves in by a merge, and that ended (src/people/lockers.ts). Each in the batch that does it.
  | "owner_joined_locker"
  | "owner_left_locker"
  // Notes without a current writer came to the owner when a locker they were not in was merged or deleted (ownerGotNotes in src/teams/delete.ts).
  | "owner_got_notes"
  | "team_role_set"
  | "team_mode_set"
  // One of the two locker switches (src/routes/lockers.ts). The payload is { which }.
  | "lockers_opened"
  | "lockers_closed"
  // A team claimed for deletion (src/teams/delete.ts), written in the claim's own batch.
  | "team_deleted"
  // The same team once its drain finished and the team row was deleted (finish() in src/teams/delete.ts), raw SQL.
  | "team_delete_finished"
  // One shared locker merged into another, and that undone (src/moves/), in the claim's and the last batch. Payload { name, into, intoName } and counts.
  | "locker_merged"
  | "locker_merge_undone"
  // The My Locker of somebody who was removed (src/leavers/), each in the batch that does it. Never a title or a text.
  | "leaver_lockers_on"
  | "leaver_lockers_off"
  | "leaver_locker_shared"
  | "leaver_locker_undone"
  | "leaver_locker_deleted"
  | "leaver_returned"
  // A team's webhooks (src/routes/webhooks.ts). They name the host, never the address.
  | "team_webhook_added"
  | "team_webhook_removed"
  // A team that reviews what it is given (src/approvals/requests.ts). They carry the team in workspace_id and never any text.
  | "share_requested"
  | "share_approved"
  | "share_rejected"
  | "share_withdrawn"
  // Skills in a shared locker (src/skills/service.ts). The payload is { teamId, skill, version }, never the text.
  | "skill_sent"
  | "skill_published"
  | "skill_approved"
  | "skill_refused"
  | "skill_withdrawn"
  | "skill_archived"
  | "skill_restored"
  // One skill put back into a shared locker from a backup file (src/skills/backup.ts), never one of My Locker. The payload is
  // { teamId, skill, in_use, file_author, file_approved_by }: the last two are only what the file says. Never the text.
  | "skill_from_backup"
  | "integration_connected"
  | "integration_disconnected"
  | "integration_layer_changed"
  | "integration_memories_moved"
  | "script_key_created"
  | "script_key_revoked"
  | "export_token_created"
  | "export_token_revoked"
  // Account sync (src/routes/scim.ts). What the sync does to people is member_* with no actor, and the payload says a sync did it.
  | "scim_token_created"
  | "scim_token_revoked"
  // A directory group linked to a locker, or not any more (src/scim/groups.ts). Payload { teamId, group }, and { via } when the provider deleted the group.
  // Whom it brings in or takes out is team_member_*, with no actor and { teamId, via, group }.
  // The owner confirmed that an account from before the directory is its person (confirmPerson in src/scim/groups.ts). No payload.
  | "group_person_confirmed"
  | "group_linked"
  | "group_unlinked"
  // The sync tried to change, suspend or delete the owner, and nothing was changed. At most one a day. Payload { via }.
  | "owner_change_refused"
  // A setting of PATCH or DELETE /config changed (src/config.ts, src/oauth/sign-in-settings.ts), one line for each. The payload is { name, old, new },
  // without old when it could not be read, and { name } alone where a value can be an address or free text.
  | "setting_changed"
  // Settings saved from the dashboard (src/routes/settings.ts). The payload is { name } only, never the value.
  | "setting_saved"
  | "setting_cleared"
  // Every dashboard session ended by a new issuer or a cleared sign-in value. Payload { name, count }.
  | "sign_in_sessions_ended"
  // The owner replaced a settings key that could no longer be read. No payload.
  | "settings_key_reset"
  // Token sign-in switched (src/lib/token-sign-in.ts), and every AI tool approved with a token disconnected. No payload.
  | "token_sign_in_on"
  | "token_sign_in_off"
  | "token_tools_disconnected"
  // The owner asked to disconnect every AI app at once (src/routes/oauth-revoke.ts): no payload, written before it starts.
  // A second one with { incomplete: true } if some stayed.
  | "all_apps_disconnected"
  // Automatic updates switched (src/routes/automatic-updates.ts). No payload.
  | "automatic_updates_on"
  | "automatic_updates_off"
  // The owner named their copy on GitHub, for the update button. No payload.
  | "update_copy_saved"
  // The owner made a passkey with SETUP_CODE (src/passkeys/setup.ts). Payload { endedOthers }, never the code.
  | "setup_code_used"
  // And REQUIRE_SSO, which was on or made no sense, was turned off for it. No payload.
  | "setup_code_sso_off"
  // The activity log sent to a SIEM or downloaded (src/siem/). They carry { kind, host }, never an address or key; a download carries { from, to, format }.
  | "log_stream_added"
  | "log_stream_removed"
  | "log_stream_on"
  | "log_stream_off"
  // The key of one was replaced (newKeyFor in src/siem/routes.ts). Payload as for the others.
  | "log_stream_key"
  | "log_stream_failing"
  | "activity_downloaded"
  // Somebody with a role of the owner's looked at the activity log or the log of reads (src/people/auditor.ts), once a day for each. No payload.
  | "logs_opened"
  // The log of who read or searched (src/access-log/). The payload is { words, days }.
  | "access_log_on"
  | "access_log_off"
  // The sensitive data check for shared lockers (src/secrets/sensitive.ts): { mode }, and { teamId, kind } when somebody saved after a warning.
  | "sensitive_check_set"
  | "sensitive_saved_anyway"
  // A legal hold (src/hold/routes.ts). The payload is { hold, scope }: its ID and "locker", "all" or "person", never whom it is about or why.
  | "hold_started"
  | "hold_ended"
  // For how long a shared locker keeps its notes (src/retention/). { teamId, days }, 0 when turned off, and { teamId, count } for a night's run.
  | "retention_set"
  | "retention_applied"
  // The owner's rule for one AI app (src/app-rules/). The payload is { app, rule }: a host, "@computer" or "@unknown".
  | "app_rule_set"
  // The networks people may use this from (src/networks/). The last one's payload is { count }, never an address.
  | "networks_on"
  | "networks_off"
  | "networks_changed"
  // Sign-in codes by email (src/email-codes/): the owner's switch, { admins }, and somebody who confirmed their address, which is not in it.
  | "email_codes_on"
  | "email_codes_off"
  | "address_confirmed"
  // An AI app was connected with an emailed code. Its name is not in it: the app chose that itself.
  | "app_connected_by_code"
  // The scheduled backup to the install's own storage (src/backup/). Payload { host, bucket }, never a key. The last one has no actor, and comes once until a backup is complete again.
  | "backup_storage_set"
  | "backup_storage_off"
  | "backup_failing"
  // A picked locker left it, merged into one that is not in it (src/moves/merge.ts). Payload { name, into, intoName, ends }, `ends` when it was the only one and the backup stops, about the merged one, so only those who read its events see it.
  | "backup_locker_left"
  // Warnings about odd activity (src/warnings/): { kind, count } about the target, with no actor, and { kinds } when the owner sets them.
  | "odd_activity"
  | "warnings_set"
  // The owner said who uses this Brain Locker. The payload is { by }: "family" or "company".
  | "used_by_set"
  // The license of a company was entered (src/license/): { license, kind, until }, its ID, and "" for no end.
  | "license_entered"
  // "Renew by itself" switched (src/license/renew.ts). No payload.
  | "license_renew_on"
  | "license_renew_off"
  // The nightly run fetched the next license and it counts now. No actor, payload as for license_entered.
  | "license_renewed"
  // Below: the owner reads these, nobody else (GET /team/activity), and no log stream gets them. The payload never names a note.
  // The owner marked a person: { as }, "parent", "child" or "none".
  | "family_marked"
  // The person's own answer to being asked: { yes }.
  | "family_answered"
  // A parent let the other parents open their own My Locker, or no longer: { on }.
  | "family_own_locker_set"
  // A parent opened something of the person: { what }, a page of Family Controls (src/family/locker.ts).
  | "family_locker_opened"
  // A parent changed a note of the child: { change }, "edited", "removed" or "brought_back".
  | "family_note_changed"
  // A parent disconnected an AI app of the child.
  | "family_app_disconnected";

/**
 * Project registry events. Audited to the same INSERT-only table but deliberately a
 * separate union: GET /team/activity is deployment-wide and would show one member's
 * personal project names to every admin, so its admin arm skips the `project_` prefix.
 */
export type ProjectEventName =
  | "project_created"
  | "project_updated"
  | "project_deleted"
  | "project_autocreated";

export interface AdminEvent {
  actorId: string;
  targetUserId?: string;
  workspaceId?: string;
  event: AdminEventName | ProjectEventName;
  payload?: Record<string, unknown>;
}

/** For adminEventStatement: only if the statement right before it in the batch changed a row. */
export const IF_CHANGED = "changes() > 0";

/** The same row as a statement, for the batch of the change it records: neither lands without the other. `when` is a condition in SQL. */
export function adminEventStatement(env: Env, { actorId, targetUserId, workspaceId, event, payload }: AdminEvent, when = "1", ...args: unknown[]): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO admin_events (id, actor_id, target_user_id, workspace_id, event, payload, created_at) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${when}`,
  ).bind(crypto.randomUUID(), actorId, targetUserId ?? "", workspaceId ?? "", event, JSON.stringify(payload ?? {}), Date.now(), ...args);
}

/**
 * Writes that row by itself. Awaited: callers that need the row
 * committed before responding (e.g. the #347 move route, same "don't claim
 * what hasn't landed yet" reasoning as its awaited vector re-stamp) call this
 * directly; adminAuditEvent wraps it in ctx.waitUntil for its own fire-and-
 * forget callers.
 */
export function writeAdminEvent(env: Env, event: AdminEvent): Promise<void> {
  return adminEventStatement(env, event).run().then(() => undefined);
}

/**
 * For a change that is kept in KV: its lines first, all or none, and the answer to send when they could not be written. KV and D1
 * share no transaction, so without a line nothing is changed, and a line can be there for a change that then failed.
 */
export async function logFirst(env: Env, events: AdminEvent[]): Promise<Response | null> {
  try {
    await env.DB.batch(events.map((event) => adminEventStatement(env, event)));
    return null;
  } catch (e) {
    if (classifyD1DailyLimitError(e)) throw e; // src/index.ts names the limit
    return notLogged(e);
  }
}
/** For what takes access away: that goes ahead in any case, so this only says whether its line was written. The answer passes it on. */
export async function lineWritten(env: Env, event: AdminEvent): Promise<boolean> {
  return writeAdminEvent(env, event).then(() => true, (e) => {
    console.error(`${event.event} is not in the activity log, and was done all the same:`, e);
    return false;
  });
}
export const NOT_LOGGED = "The change could not be written to the activity log, so nothing was changed. Try again.";
export function notLogged(e: unknown): Response {
  console.error("The activity log could not be written, so the change was not made:", e);
  return json({ ok: false, error: NOT_LOGGED, code: "not_logged" }, 503);
}

export function adminAuditEvent(
  env: Env,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  event: AdminEvent,
): void {
  ctx.waitUntil(
    writeAdminEvent(env, event).catch((e: unknown) => console.error("admin_events insert failed (non-fatal):", e)),
  );
}
