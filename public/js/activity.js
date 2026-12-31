// The admin activity feed — who changed what on this team, newest first.
//
// A separate module rather than a section of team.js: team.js is already the
// roster, the token reveal, the team name and the org capture default, and a
// feed with its own paging, its own failure state and its own vocabulary is a
// module by any reading of the layer table in docs/dashboard-architecture.md.
//
// For admins and Auditors: GET /team/activity refuses everybody else. The
// reveal ALSO stands down when team.js's probe has said this member may not
// read it, so a member does not pay for a request that can only be a 403.
//
// Nothing here is editable. That is the point of a record: the screen shows
// what the trail says and offers no way to make it say something else.

/** Rows per page. The Worker caps `limit`; this is the request, not the cap. */
const ACTIVITY_PAGE = 50

/** Everything loaded so far, in the order the server sent it. Never re-sorted
 *  here — the server decides what "newest first" means, and two orderings of
 *  the same audit trail is one ordering too many. */
let activityRows = []
/** An admin's rows have titles, and an Auditor may see none. */
const activityAsAdmin = () => typeof teamIsAdmin === 'undefined' || teamIsAdmin !== false
let activityRowsOfAdmin = false

function forgetActivity() {
  activityRows = []
  document.getElementById('activity-list').innerHTML = ''
}

/** Once it is known that this is no admin (any more): what was read as one goes. */
function forgetAdminActivity() {
  if (activityAsAdmin()) return
  if (activityRowsOfAdmin) forgetActivity()
  activityRowsOfAdmin = false
  if (typeof forgetAdminReads === 'function') forgetAdminReads()
}
let activityFilter = 'all'

function activityFilterFor(event) {
  if (event === 'shared' || event === 'unshared') return 'shared'
  if (event === 'insight_confirmed' || event === 'insight_dismissed') return 'insights'
  if (/^(member_|team_|integration_|lockers_)/.test(event || '')) return 'members'
  return 'all'
}

function setActivityFilter(filter, button) {
  activityFilter = filter
  document.querySelectorAll('.activity-filters [role="radio"]').forEach((el) => {
    const selected = el === button
    el.setAttribute('aria-checked', String(selected))
    el.classList.toggle('active', selected)
  })
  // Who read or searched is a list of its own (organization.js), shown in place of the history.
  if (typeof showReadList === 'function') showReadList(filter === 'reads')
  renderActivity()
}

/**
 * The one place that decides whether a GET /team/activity body is usable.
 *
 * Shared by the view and the export ON PURPOSE. When those two disagreed, a
 * 200 whose body was the wrong shape stated a failure on screen and quietly
 * DOWNLOADED a header-only CSV — and an empty audit log is not an empty
 * result, it is a claim that nothing happened. One check means the two paths
 * cannot drift into disagreeing about the same response again.
 */
function activityEventsFrom(data) {
  if (!data || !Array.isArray(data.events)) throw new Error('failed')
  return data.events
}

/**
 * Does this row have a clock reading at all?
 *
 * ONE definition, read by the export (activityIsoAt) and the view
 * (activityWhen) alike. They render the same rows, so an `at` one of them
 * refuses and the other prints is two different answers to one question — and
 * the view had exactly that: it printed "Invalid Date", and for `at: null` it
 * printed 31 December 1969.
 *
 * `at` is EPOCH MILLISECONDS on the wire (`Number(r.created_at) || 0`,
 * src/routes/admin.ts); an ISO string is accepted too, because the dry-run and
 * export paths have both carried one. The cases that matter are neither:
 *
 *  - missing, empty or unparseable — a row that used to throw out of
 *    toISOString() and cost the admin the WHOLE file. One unusable row is not
 *    a reason to refuse the other nine hundred.
 *  - ZERO, which is the route's own spelling of "no clock": `|| 0` turns an
 *    absent or unparseable created_at into 0, and `new Date(0)` is a perfectly
 *    valid date that would have this column assert, in a compliance record,
 *    that the thing happened in 1970 — or in 1969, west of UTC, which is worse
 *    because a substring check for "1970" calls it a pass.
 *
 * Inventing a date is the one answer that is never acceptable here.
 */
function activityHasClock(at) {
  if (at === null || at === undefined || at === '' || at === 0) return false
  return !Number.isNaN(new Date(at).getTime())
}

/**
 * A row's timestamp as ISO 8601, or an empty cell if it does not have one.
 *
 * Empty, not a marker word and never a guess. A literal like "unknown" would
 * give an ISO-8601 column a second grammar for a parser to trip over; an empty
 * cell is what every other column in this document already uses for an absent
 * value.
 */
function activityIsoAt(at) {
  return activityHasClock(at) ? new Date(at).toISOString() : ''
}

/**
 * The same reading, formatted for the screen instead of for a parser.
 *
 * Empty for the same reason and by the same test: the view and the export must
 * not disagree about which rows have a time.
 */
function activityWhen(at) {
  return activityHasClock(at) ? formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''
}

/**
 * Fetch a page of the trail.
 *
 * `append` is the whole difference between the two callers: a cold load
 * replaces and may state a failure, an append extends and must not — losing
 * fifty rows on screen because the fifty-first page timed out is a worse
 * outcome than the missing page.
 */
async function loadTeamActivity({ append = false } = {}) {
  if (!WORKER_URL || !AUTH_TOKEN) return
  const list = document.getElementById('activity-list')
  const same = orgSamePerson()
  const asAdmin = activityAsAdmin()
  try {
    const res = await fetch(
      `${WORKER_URL}/team/activity?limit=${ACTIVITY_PAGE}&offset=${append ? activityRows.length : 0}`,
      { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } },
    )
    if (!res.ok) {
      if (typeof logRefused === 'function') logRefused(res.status)
      throw new Error(String(res.status))
    }
    const events = activityEventsFrom(await res.json())
    if (!same()) return
    // Asked before it was known who this is: asked again as who they are now.
    if (asAdmin !== activityAsAdmin()) return activityAdminRefused() ? undefined : loadTeamActivity()
    activityRowsOfAdmin = asAdmin
    activityRows = append ? [...activityRows, ...events] : events
    renderActivity()
  } catch {
    if (!same()) return
    if (append) {
      // The rows stay. The button goes back to being a button, because a
      // Show-more left disabled says there is more and refuses to fetch it.
      const btn = document.getElementById('activity-more')
      if (btn) {
        btn.disabled = false
        btn.textContent = t('activity.more')
      }
    } else if (list) {
      list.innerHTML = `<p class="digest-note"><i class="ti ti-wifi-off"></i> ${escHtml(t('activity.loadFailed'))}</p>`
    }
  }
}

/** Same shape loadMorePatterns already uses: disable, say so, then fetch. */
function loadMoreActivity(btn) {
  btn.disabled = true
  btn.textContent = t('activity.loading')
  loadTeamActivity({ append: true })
}

/**
 * The audit event name → the sentence a person reads.
 *
 * A literal map, deliberately the same shape as timelineEventLabel() in
 * memory-crud.js: it is the one dynamic i18n call site this work is allowed,
 * and keeping it to a single known form is what lets test/ui/i18n.test.ts hold
 * the set of dynamic sites closed. An event name with no entry falls through
 * to itself rather than to a blank line. That fallback is permanent, not
 * transitional: the endpoint's admin arm has no event filter, so any name
 * added to AdminEventName reaches this map with no route change at all.
 * test/ui/team-activity.test.ts pins the map against that union so the
 * divergence is a red test rather than an unlabelled row in a browser.
 */
function activityEventLabel(event, detail) {
  const keys = {
    member_created: 'activity.evMemberCreated',
    member_removed: 'activity.evMemberRemoved',
    member_erased: 'activity.evMemberErased',
    owner_change_refused: 'activity.evOwnerChangeRefused',
    member_suspended: 'activity.evMemberSuspended',
    member_unsuspended: 'activity.evMemberUnsuspended',
    member_made_admin: 'activity.evMemberMadeAdmin',
    member_admin_ended: 'activity.evMemberAdminEnded',
    member_role_given: 'activity.evMemberRoleGiven',
    member_role_ended: 'activity.evMemberRoleEnded',
    member_token_rotated: 'activity.evMemberTokenRotated',
    member_default_share_set: 'activity.evMemberDefaultShareSet',
    member_default_team_set: 'activity.evMemberDefaultTeamSet',
    member_profile_updated: 'activity.evMemberProfileUpdated',
    sign_in_invited: 'activity.evSignInInvited',
    sign_in_linked: 'activity.evSignInLinked',
    sign_in_unlinked: 'activity.evSignInUnlinked',
    passkey_added: 'activity.evPasskeyAdded',
    passkey_removed: 'activity.evPasskeyRemoved',
    app_disconnected: 'activity.evAppDisconnected',
    token_sign_in_on: 'activity.evTokenSignInOn',
    token_sign_in_off: 'activity.evTokenSignInOff',
    token_tools_disconnected: 'activity.evTokenToolsDisconnected',
    all_apps_disconnected: 'activity.evAllAppsDisconnected',
    automatic_updates_on: 'activity.evAutomaticUpdatesOn',
    automatic_updates_off: 'activity.evAutomaticUpdatesOff',
    update_copy_saved: 'activity.evUpdateCopySaved',
    setup_code_used: 'activity.evSetupCodeUsed',
    setup_code_sso_off: 'activity.evSetupCodeSsoOff',
    team_renamed: 'activity.evTeamRenamed',
    team_created: 'activity.evTeamCreated',
    team_member_added: 'activity.evTeamMemberAdded',
    team_member_removed: 'activity.evTeamMemberRemoved',
    owner_joined_locker: 'activity.evOwnerJoinedLocker',
    owner_left_locker: 'activity.evOwnerLeftLocker',
    owner_got_notes: 'activity.evOwnerGotNotes',
    team_role_set: 'activity.evTeamRoleSet',
    team_mode_set: 'activity.evTeamModeSet',
    lockers_opened: 'activity.evLockersOpened',
    lockers_closed: 'activity.evLockersClosed',
    team_deleted: 'activity.evTeamDeleted',
    team_delete_finished: 'activity.evTeamDeleteFinished',
    locker_merged: 'activity.evLockerMerged',
    locker_merge_undone: 'activity.evLockerMergeUndone',
    leaver_lockers_on: 'activity.evLeaverLockersOn',
    leaver_lockers_off: 'activity.evLeaverLockersOff',
    leaver_locker_shared: 'activity.evLeaverLockerShared',
    leaver_locker_undone: 'activity.evLeaverLockerUndone',
    leaver_locker_deleted: 'activity.evLeaverLockerDeleted',
    leaver_returned: 'activity.evLeaverReturned',
    team_webhook_added: 'activity.evTeamWebhookAdded',
    team_webhook_removed: 'activity.evTeamWebhookRemoved',
    share_requested: 'activity.evShareRequested',
    share_approved: 'activity.evShareApproved',
    share_rejected: 'activity.evShareRejected',
    share_withdrawn: 'activity.evShareWithdrawn',
    skill_sent: 'activity.evSkillSent',
    skill_published: 'activity.evSkillPublished',
    skill_approved: 'activity.evSkillApproved',
    skill_refused: 'activity.evSkillRefused',
    skill_withdrawn: 'activity.evSkillWithdrawn',
    skill_archived: 'activity.evSkillArchived',
    skill_restored: 'activity.evSkillRestored',
    skill_from_backup: 'activity.evSkillFromBackup',
    integration_connected: 'activity.evIntegrationConnected',
    integration_disconnected: 'activity.evIntegrationDisconnected',
    integration_layer_changed: 'activity.evIntegrationLayerChanged',
    integration_memories_moved: 'activity.evIntegrationMemoriesMoved',
    export_token_created: 'activity.evExportTokenCreated',
    export_token_revoked: 'activity.evExportTokenRevoked',
    script_key_created: 'activity.evScriptKeyCreated',
    script_key_revoked: 'activity.evScriptKeyRevoked',
    scim_token_created: 'activity.evScimTokenCreated',
    scim_token_revoked: 'activity.evScimTokenRevoked',
    group_linked: 'activity.evGroupLinked',
    group_person_confirmed: 'activity.evGroupPersonConfirmed',
    group_unlinked: 'activity.evGroupUnlinked',
    setting_changed: 'activity.evSettingChanged',
    setting_saved: 'activity.evSettingSaved',
    setting_cleared: 'activity.evSettingCleared',
    sign_in_sessions_ended: 'activity.evSignInSessionsEnded',
    settings_key_reset: 'activity.evSettingsKeyReset',
    log_stream_added: 'activity.evLogStreamAdded',
    log_stream_removed: 'activity.evLogStreamRemoved',
    log_stream_on: 'activity.evLogStreamOn',
    log_stream_off: 'activity.evLogStreamOff',
    log_stream_key: 'activity.evLogStreamKey',
    log_stream_failing: 'activity.evLogStreamFailing',
    activity_downloaded: 'activity.evActivityDownloaded',
    logs_opened: 'activity.evLogsOpened',
    access_log_on: 'activity.evAccessLogOn',
    access_log_off: 'activity.evAccessLogOff',
    sensitive_check_set: 'activity.evSensitiveCheckSet',
    hold_started: 'activity.evHoldStarted',
    hold_ended: 'activity.evHoldEnded',
    retention_set: 'activity.evRetentionSet',
    retention_applied: 'activity.evRetentionApplied',
    sensitive_saved_anyway: 'activity.evSensitiveSavedAnyway',
    app_rule_set: 'activity.evAppRuleSet',
    networks_on: 'activity.evNetworksOn',
    networks_off: 'activity.evNetworksOff',
    networks_changed: 'activity.evNetworksChanged',
    email_codes_on: 'activity.evEmailCodesOn',
    email_codes_off: 'activity.evEmailCodesOff',
    address_confirmed: 'activity.evAddressConfirmed',
    app_connected_by_code: 'activity.evAppByCode',
    backup_storage_set: 'activity.evBackupStorageSet',
    backup_storage_off: 'activity.evBackupStorageOff',
    backup_locker_left: 'activity.evBackupLockerLeft',
    backup_failing: 'activity.evBackupFailing',
    odd_activity: 'activity.evOddActivity',
    warnings_set: 'activity.evWarningsSet',
    used_by_set: 'activity.evUsedBySet',
    license_entered: 'activity.evLicenseEntered',
    license_renew_on: 'activity.evLicenseRenewOn',
    license_renew_off: 'activity.evLicenseRenewOff',
    license_renewed: 'activity.evLicenseRenewed',
    family_marked: 'activity.evFamilyMarked',
    family_answered: 'activity.evFamilyAnswered',
    family_own_locker_set: 'activity.evFamilyOwnLockerSet',
    family_locker_opened: 'activity.evFamilyLockerOpened',
    family_note_changed: 'activity.evFamilyNoteChanged',
    family_app_disconnected: 'activity.evFamilyAppDisconnected',
    shared: 'activity.evShared',
    unshared: 'activity.evUnshared',
    insight_confirmed: 'activity.evInsightConfirmed',
    insight_dismissed: 'activity.evInsightDismissed',
  }
  if (event === 'sign_in_linked' && detail?.google) return t('activity.evGoogleLinked')
  if (event === 'sign_in_unlinked' && detail?.google) return t('activity.evGoogleUnlinked')
  if (event === 'sign_in_sessions_ended' && String(detail?.name).startsWith('GOOGLE_')) return t('activity.evGoogleSessionsEnded')
  if (event === 'member_token_rotated' && !TOKEN_SIGN_IN) return t('activity.evMemberSignInReset')
  if (event === 'all_apps_disconnected' && detail?.incomplete) return t('activity.evAllAppsIncomplete')
  if (event === 'backup_locker_left' && detail?.ends) return t('activity.evBackupEnds')
  return keys[event] ? t(keys[event]) : event || ''
}

/**
 * One line of the record: who, what, to whom, about which memory.
 *
 * An actor the trail has outlived is named "Removed account" rather than left
 * blank — a blank subject reads as a bug, and "someone removed Bob" with the
 * someone missing is the half of the sentence that matters. A memory whose
 * row is gone gets the same treatment for the same reason.
 */
/** The locker a row is about, or '' when it has none or this person is not in it. One created, renamed or deleted has its name in the record, and an Auditor's answer names each. */
function activityLocker(row) {
  const { which, teamId, workspaceId, fromWorkspaceId, name } = row.detail || {}
  if (which) return which === 'company' ? companyLockerName() : teamLockersName()
  if (/^(team_(created|renamed|deleted)|locker_merge(d|_undone)|backup_locker_left)$/.test(row.event)) return name || ''
  if (row.locker) return row.locker
  const id = teamId || (row.event === 'unshared' ? fromWorkspaceId : workspaceId)
  return id && typeof teamName === 'function' ? teamName(id) : ''
}

/** Which setting, by the name docs/reference.md has it under, and what it was and is now where the record says so. */
function activitySetting({ event, detail }) {
  if (!/^setting_(changed|saved|cleared)$/.test(event) || !detail?.name) return ''
  if (!('new' in detail)) return detail.name
  return `${detail.name}: ${'old' in detail ? detail.old : t('activity.settingUnknown')} → ${detail.new === 'save failed' && !('old' in detail) ? t('activity.settingSaveFailed') : detail.new}`
}

/** What a warning about odd activity was about (src/warnings/check.ts). An Auditor is not told how many notes. */
function oddActivityText({ kind, count, role }) {
  const known = count !== undefined
  const texts = {
    reading: () => (known ? tPlural('activity.oddReading', count, { n: count }) : t('activity.oddReadingPlain')),
    deleting: () => (known ? tPlural('activity.oddDeleting', count, { n: count }) : t('activity.oddDeletingPlain')),
    export: () => (known ? tPlural('activity.oddExport', count, { n: count }) : t('activity.oddExportPlain')),
    new_access: () => tPlural('activity.oddNewAccess', count, { n: count }),
    failed_sign_ins: () => tPlural('activity.oddFailedSignIns', count, { n: count }),
    new_admin: () => (role ? t('activity.oddNewRole', { role: teamRoleLabel(role) }) : t('activity.oddNewAdmin')),
  }
  return texts[kind] ? texts[kind]() : ''
}

function activityRow(row) {
  return (
    `<div class="activity-row">` +
    `<div class="activity-line">${[
      // The account sync has no person behind it, and says so in its payload (src/routes/scim.ts).
      escHtml(shownName(row.actor) || (['odd_activity', 'backup_failing', 'license_renewed'].includes(row.event) ? 'Brain Locker' : row.detail?.via === 'scim' ? t('activity.accountSync') : t('activity.unknownActor'))),
      escHtml(activityEventLabel(row.event, row.detail)),
      escHtml(activityLocker(row)),
      escHtml(activitySetting(row)),
      row.detail?.skill ? escHtml(`“${row.detail.skill}”`) : '',
      /^member_role_/.test(row.event) && row.detail?.role ? escHtml(teamRoleLabel(row.detail.role)) : '',
      row.subject ? escHtml(shownName(row.subject)) : '',
      row.detail?.invites ? escHtml(t('activity.invitesEnded')) : '',
      row.event === 'odd_activity' ? escHtml(oddActivityText(row.detail || {})) : '',
      row.kind === 'entry' && (row.title || row.entryId) ? escHtml(row.title ? `“${row.title}”` : t('activity.memoryGone')) : '',
    ]
      .filter(Boolean)
      .join(' · ')}</div>` +
    `<div class="activity-when">${escHtml(activityWhen(row.at))}</div>` +
    `</div>`
  )
}

/**
 * Paint the rows and re-state the button.
 *
 * The button's three properties are set on BOTH branches. `hidden` follows the
 * last page's size — a page that came back short is the last page — and
 * `disabled`/`textContent` are reset unconditionally, so the control cannot be
 * left mid-fetch by a render that happened to arrive from somewhere else.
 */
function renderActivity() {
  const list = document.getElementById('activity-list')
  if (list) {
    const rows = activityFilter === 'all' ? activityRows : activityRows.filter((row) => activityFilterFor(row.event) === activityFilter)
    list.innerHTML = rows.length
      ? rows.map(activityRow).join('')
      : `<p class="digest-note">${escHtml(t('activity.empty'))}</p>`
  }
  const btn = document.getElementById('activity-more')
  if (btn) {
    btn.hidden = activityRows.length % ACTIVITY_PAGE !== 0 || activityRows.length === 0
    btn.disabled = false
    btn.textContent = t('activity.more')
  }
}

/**
 * Whether the roster probe has positively said this member may NOT read the log.
 *
 * GET /team/activity is for admins and Auditors, so for a member it can only ever
 * be a 403 — one per Team-tab visit, whose failure line lands in a panel they
 * cannot see. team.js's probe has already answered the question by the time
 * switchTab gets here, so the request is simply not made.
 *
 * Only a positive NO stands the feed down. `teamIsAdmin` is null until the
 * probe answers and absent entirely where team.js is not loaded, and both of
 * those must behave exactly as before: showing an admin an empty feed because
 * a signal was missing is a far worse failure than one avoidable 403.
 */
function activityAdminRefused() {
  return typeof teamIsAdmin !== 'undefined' && teamIsAdmin === false && !(typeof teamMay !== 'undefined' && teamMay && teamMay.includes('logs'))
}

/** Bumped each time it is decided who sees the log: an answer to an earlier time decides nothing. */
let activityAsked = 0

/**
 * Settings, Activity: the log for an admin, and for anybody else why there is none. Both are set every time, because
 * an admin can become a member while the page is open, and a shared install one person's.
 */
function maybeRevealActivity() {
  const asked = ++activityAsked
  const el = document.getElementById('team-activity')
  const note = document.getElementById('settings-activity-member')
  if (!el || !note) return
  const show = (on, why = '') => {
    el.style.display = on ? '' : 'none'
    note.hidden = on || !why
    note.textContent = why
    if (on && activityRows.length === 0) return loadTeamActivity()
  }
  if (activityAdminRefused()) return show(false, t('settingsPage.activityAdminOnly'))
  const reads = typeof syncReadChoice === 'function' ? syncReadChoice() : null
  // People can be here while every shared locker is off, and what they do is still recorded.
  if (TEAM_MODE || (typeof teamMembers !== 'undefined' && teamMembers.length > 1)) return show(true)
  const alone = t('settingsPage.activityAlone')
  // Somebody alone has no team to follow, but this is the one place their own log of reads can be seen.
  if (!reads) return show(false, alone)
  return reads.then((any) => (asked === activityAsked ? show(any, alone) : undefined))
}

/** Rows one export will read. Ten pages; a trail longer than this is a
 *  database export, not a button. */
const ACTIVITY_EXPORT_MAX = 1000

/**
 * The trail as a CSV.
 *
 * Built in the browser, because there is no build step and the tree ships to
 * Workers: a server-side /team/activity.csv would be a second response format,
 * a second content-type path and a second projection of the same rows that can
 * drift from the JSON one — and it would have to page an unbounded trail
 * inside one Worker invocation. The DATA is deliberately not client-side: this
 * re-reads the same endpoint the view reads, so there is exactly one
 * implementation of what an activity row is.
 *
 * The seven column names are English literals in both locales, and `when` is
 * ISO 8601 while the screen shows a locale-formatted date. A CSV is read by a
 * compliance tool and by a spreadsheet formula someone wrote last quarter; a
 * header row that changes with the operator's browser language is a file
 * format that changes with the operator's browser language.
 */
async function exportActivityCsv(btn) {
  if (btn) {
    btn.disabled = true
    btn.textContent = t('activity.loading')
  }
  const same = orgSamePerson()
  try {
    // The same endpoint the view reads, page by page. Not a second query and
    // not the rows already on screen: "export what I can see" is a different
    // document depending on how many times someone pressed Show more.
    const all = []
    while (all.length < ACTIVITY_EXPORT_MAX) {
      const res = await fetch(
        `${WORKER_URL}/team/activity?limit=${ACTIVITY_PAGE}&offset=${all.length}`,
        { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } },
      )
      if (!res.ok) throw new Error(String(res.status))
      // The same check the view runs: a 200 whose body is not a feed is a
      // failure to state, not an empty file to hand someone.
      const page = activityEventsFrom(await res.json())
      if (!same()) return // One file never holds what two people may read.
      all.push(...page)
      if (page.length < ACTIVITY_PAGE) break
    }
    const ts = new Date().toISOString().slice(0, 10)
    downloadTextFile(
      document,
      csvDocument(
        ['when', 'event', 'actor', 'subject', 'memory_id', 'memory', 'detail'],
        all.map((r) => [
          activityIsoAt(r.at),
          r.event,
          r.actor ?? '',
          r.subject ?? '',
          r.entryId ?? '',
          r.title ?? '',
          JSON.stringify(r.detail ?? {}),
        ]),
      ),
      `brainlocker-activity-${ts}.csv`,
      'text/csv;charset=utf-8',
    )
  } catch {
    if (same()) showToast(t('activity.exportFailed'))
  } finally {
    if (btn) {
      btn.disabled = false
      btn.textContent = t('activity.exportCsv')
    }
  }
}
