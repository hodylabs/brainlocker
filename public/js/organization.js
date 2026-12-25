// Settings > Logs & SIEM, Security, Backup, Sign-in, Data and retention, and parts of General and Notifications: each a
// list with one line per feature, and a page for each line.
// The newer pages have their own files: warnings.js, own-storage.js, app-rules.js, networks.js, directory-groups.js,
// holds.js, retention.js and leavers.js. So have those of Sign-in: passkeys.js, ai-apps.js, token-sign-in.js, account-sync.js, and
// its rules in team.js. Single sign-on and the tokens and keys of Backup are in settings-page.js. The others are in
// automatic-updates.js, license.js, settings-panel.js (history and trash), ai-usage.js and notifications.js (email).
// Only the owner changes Logs & SIEM and Security, admins and Auditors read them, and nobody else sees the two: they are listed, and
// asked about, only once the settings status has answered (settings-page.js). Everybody has the other sections.
// Who read or searched is shown with the activity in Settings (activity.js).

const SIEM_MAX = 3
/** What each kind of system needs, by the name the Worker takes it under. Each has #siem-row-<name> and #siem-field-<name>. */
const SIEM_FIELDS = {
  splunk: ['url', 'token'],
  sentinel: ['tenant', 'app_id', 'secret', 'endpoint', 'rule_id', 'stream'],
  elastic: ['url', 'api_key', 'index'],
  generic: ['url'],
}
const DOWNLOAD_MAX_DAYS = 31
const ACCESS_PAGE = 50
const ORG_DAY = 24 * 60 * 60 * 1000

/** GET /config's four values, or null when they could not be read. */
let orgConfig = null
let orgConfigFailed = false
/** One change of a setting at a time, or a slow answer would put back an older value. */
let orgSaving = false
/** null: not read, or it failed. */
let siemStreams = null
let siemFailed = false
/** null: not read, or it failed. */
let errorReports = null
let accessRows = []
/** An admin's rows have search words, and an Auditor may see none. */
let accessRowsOfAdmin = false
let accessNext = null
let accessReads = 0
/** Whether the log has any rows, also after it was turned off. null: not asked yet. */
let accessKept = null

const orgAt = (id) => document.getElementById(id)

function orgError(id, message) {
  const el = orgAt(id)
  el.textContent = message || ''
  el.hidden = !message
}

/** Not found without a reason: a path that this Worker does not know, while the page is newer than it (an update, or a way back). */
const orgOldPage = (r) => r.status === 404 && !(r.data && r.data.error)

/** One request, never thrown: { ok, status, data, error }. */
async function orgRequest(method, path, body) {
  const r = await projectsRequest(method, path, body).catch(() => ({ ok: false, status: 0, data: {} }))
  const data = r.data || {}
  return { ok: r.ok && data.ok !== false, status: r.status, data, error: data.code === 'owner_only' ? t('settingsPage.ownerChange') : data.error || (orgOldPage(r) ? t('team.oldPage') : t('team.actionFailed')) }
}

// ── Which answer still counts ─────────────────────────────────────────────
//
// orgPerson and orgView are in state.js, because more than this page asks. orgReads: whether
// something newer is known. What is both read and saved goes through orgRead() and orgSave(), which look at the first
// and the last.

/** How often each path was read or saved. */
const orgReads = {}

/** Call it before asking for `path`: it answers later whether what comes back is still the newest, and for this person. */
function orgNewest(path) {
  const person = orgPerson
  const read = (orgReads[path] = (orgReads[path] || 0) + 1)
  return () => person === orgPerson && read === orgReads[path]
}

/** null: drop it. */
async function orgRead(path) {
  const newest = orgNewest(path)
  const r = await orgRequest('GET', path)
  return newest() ? r : null
}

/** `read`: the path that reads what this saves. Once it is saved, a read asked earlier may not know it and is dropped. null: somebody else is here. */
async function orgSave(method, path, body, read = path) {
  const person = orgPerson
  const r = await orgRequest(method, path, body)
  if (person !== orgPerson) return null
  if (r.ok) orgNewest(read)
  return r
}

/** From a form back to the button that opened it, or to the title of page `id` when there is no room for another. */
function orgLeaveForm(button, id) {
  orgAt(orgAt(button).hidden ? `org-title-${id}` : button).focus()
}

/** The button that was pressed was held down or drawn again, which drops the keyboard's place: give it back. */
function orgFocus(id) {
  const el = orgAt(id)
  if (!el || el.hidden || (document.activeElement && document.activeElement !== document.body)) return
  if (!el.disabled) el.focus()
  // Turned off, it now waits for a license itself.
  else if (addingWaits()) el.closest('[id^="org-page-"]')?.querySelector('h2')?.focus()
}

// ── The lists and their pages ─────────────────────────────────────────────

/**
 * One row is one line in the list of its section, with #org-page-<id> and #org-title-<id> in index.html.
 * `state` answers [words] or [words, true] in the warning colour, and [''] while it is not known or there is none.
 * `when`: who has the line, where that is not everybody who has the section.
 * `go`: the section and page the line leads to, instead of one of its own. `fixed`: its line is written in index.html.
 */
const ORG_PAGES = [
  { section: 'general', id: 'updates', icon: 'refresh', name: () => t('automaticUpdates.title'), state: () => updatesLineState(), when: () => updatesAreHere() },
  { section: 'general', id: 'license', icon: 'certificate', name: () => t('license.title'), state: () => licenseLineState(), when: () => licensePageHere() },
  { section: 'general', id: 'about', fixed: true },
  { section: 'logs', id: 'siem', icon: 'send', name: () => t('organization.siemTitle'), state: siemLineState },
  { section: 'logs', id: 'access', icon: 'eye', name: () => t('organization.accessTitle'), state: () => configLineState((c) => (c.ACCESS_LOG === 'on' ? t('organization.stateOn') : t('organization.stateOff'))) },
  { section: 'logs', id: 'download', icon: 'download', name: () => t('organization.downloadTitle'), state: () => [''], when: () => settingsIsOwner() || settingsIsReader() },
  { section: 'logs', id: 'errors', icon: 'bug', name: () => t('organization.errorsTitle'), state: errorsLineState },
  { section: 'security', id: 'sensitive', icon: 'credit-card', name: () => t('organization.sensitiveTitle'), state: () => configLineState((c) => sensitiveModeText(c.SENSITIVE_CHECK)) },
  { section: 'security', id: 'warnings', icon: 'alert-triangle', name: () => t('warnings.title'), state: () => warningsLineState() },
  { section: 'backup', id: 'export', icon: 'download', name: () => t('settingsPage.backupDownload'), state: () => [''] },
  { section: 'backup', id: 'restore', icon: 'upload', name: () => t('settingsPage.backupRestore'), state: () => [''] },
  { section: 'backup', id: 'storage', icon: 'cloud-upload', name: () => t('ownStorage.title'), state: () => storageLineState(), when: () => settingsStatusState === 'ok' },
  { section: 'backup', id: 'git', icon: 'git-branch', name: () => t('settingsPage.backupDaily'), state: () => backupTokensLineState() },
  { section: 'backup', id: 'cloudflare', icon: 'history', name: () => t('settingsPage.backupCloudflare'), state: () => [''] },
  { section: 'backup', id: 'keys', icon: 'key', name: () => t('settingsPage.keys'), state: () => scriptKeysLineState() },
  { section: 'security', id: 'apps', icon: 'plug', name: () => t('appRules.title'), state: () => appRulesLineState() },
  { section: 'security', id: 'networks', icon: 'network', name: () => t('networks.title'), state: () => networksLineState() },
  { section: 'security', id: 'holds', icon: 'gavel', name: () => t('legalHold.title'), state: () => holdsLineState() },
  { section: 'security', id: 'retention', icon: 'calendar-time', name: () => t('retention.title'), state: () => retentionLineState() },
  // A family is not offered it, and who only reads the settings may not see who left.
  { section: 'security', id: 'leavers', icon: 'user-minus', name: () => t('leavers.title'), state: () => leaversLineState(), when: () => !settingsIsReader() && (leaversFailed || !!(leavers && leavers.available)) },
  { section: 'sign-in', id: 'passkeys', icon: 'fingerprint', name: () => t('passkeys.title'), state: () => passkeysLineState(), when: () => passkeysAreHere() },
  { section: 'sign-in', id: 'email-codes', icon: 'mail', name: () => t('emailCodes.title'), state: () => emailCodesLineState(), when: () => emailCodesAreHere() },
  { section: 'sign-in', id: 'ai-apps', icon: 'plug', name: () => t('aiApps.title'), state: () => aiAppsLineState(), when: () => passkeysAreHere() },
  { section: 'sign-in', id: 'tokens', icon: 'key', name: () => t('tokenSignIn.title'), state: () => tokenLineState(), when: () => settingsStatusState === 'ok' && !(tokenStatus && tokenStatus.missing) },
  { section: 'sign-in', id: 'sso', icon: 'id', name: () => t('settingsPage.ssoTitle'), state: () => ssoLineState(), when: () => settingsStatusState === 'ok' },
  { section: 'sign-in', id: 'google', icon: 'brand-google', name: () => t('settingsPage.googleTitle'), state: () => googleLineState(), when: () => settingsStatusState === 'ok' },
  { section: 'sign-in', id: 'sync', icon: 'refresh', name: () => t('accountSync.title'), state: () => accountSyncLineState(), when: () => settingsStatusState === 'ok' },
  { section: 'sign-in', id: 'groups', icon: 'users', name: () => t('syncGroups.title'), state: () => syncGroupsLineState(), when: () => settingsStatusState === 'ok' && !!(accountSyncState && accountSyncState.token) },
  { section: 'sign-in', id: 'rules', icon: 'lock', name: () => t('settingsPage.rulesTitle'), state: () => signInRulesLineState(), when: () => settingsStatusState === 'ok' && signInRulesShown() },
  { section: 'notifications', id: 'email', icon: 'mail', name: () => t('emailSettings.title'), state: () => emailLineState(), when: () => settingsStatusState === 'ok' },
  { section: 'data', id: 'history', icon: 'trash', name: () => t('settingsPanel.title'), state: () => historyLineState() },
  { section: 'data', id: 'ai-use', icon: 'gauge', name: () => t('aiUsage.title'), state: () => aiUseLineState() },
  { section: 'data', id: 'data-retention', icon: 'calendar-time', name: () => t('retention.title'), state: () => retentionLineState(), when: () => settingsStatusState === 'ok', go: ['security', 'retention'] },
  { section: 'data', id: 'data-backup', icon: 'archive', name: () => t('settingsPage.backup'), state: () => [t('settingsPage.backupLine')], go: ['backup'] },
]
const ORG_SECTIONS = ['general', 'logs', 'security', 'sign-in', 'backup', 'notifications', 'data']
/** The page open in each section. */
const orgOpen = {}

const orgPagesOf = (section) => ORG_PAGES.filter((p) => p.section === section && (!p.when || p.when()))

function siemLineState() {
  if (siemFailed) return [t('organization.stateUnread'), true]
  if (!siemStreams) return ['']
  const on = siemStreams.filter((s) => s.enabled)
  if (!on.length) return [t('organization.stateOff')]
  if (on.some((s) => s.failing_since)) return [t('organization.stateFailing'), true]
  // Nothing delivered yet is not a sign that it works.
  return [on.some((s) => s.last_ok_at) ? t('organization.stateWorking') : t('organization.stateOn')]
}

function configLineState(say) {
  if (orgConfigFailed) return [t('organization.stateUnread'), true]
  return [orgConfig ? say(orgConfig) : '']
}

function sensitiveModeText(mode) {
  return mode === 'warn' ? t('organization.sensitiveModeWarn') : mode === 'block' ? t('organization.sensitiveModeBlock') : t('organization.sensitiveModeOff')
}

function errorsLineState() {
  if (!settingIsSet('SENTRY_DSN')) return [t('organization.stateOff')]
  return errorReports && errorReports.problem ? [t('organization.stateBroken'), true] : [t('organization.stateOn')]
}

function orgLine(p) {
  const [state, warn] = p.state()
  const opens = p.go ? `openSettings(${p.go.map((to) => `'${to}'`).join(', ')})` : `openOrgPage('${p.section}', '${p.id}')`
  return `
    <button type="button" class="integration-category-row" id="org-line-${p.id}" data-onclick="${opens}">
      <i class="ti ti-${p.icon}" aria-hidden="true"></i>
      <span class="integration-category-name">${escHtml(p.name())}</span>
      <span class="integration-category-summary${warn ? ' org-warn' : ''}">${escHtml(state)}</span>
      <i class="ti ti-chevron-right integration-category-chevron" aria-hidden="true"></i>
    </button>`
}

function renderOrgLists() {
  // Drawn again when an answer comes, maybe under the keyboard: its place is given back.
  const at = document.activeElement?.id || ''
  for (const section of ORG_SECTIONS) {
    const lines = orgAt(`${section}-lines`)
    // Who this is and what is saved are being read again: what is on screen stays until then. Lines that are
    // everybody's do not wait for that.
    if (settingsStatusState === 'pending' && lines.innerHTML) continue
    lines.innerHTML = orgPagesOf(section).filter((p) => !p.fixed).map(orgLine).join('')
    // Not for this person any more, or switched off meanwhile.
    if (orgOpen[section] && settingsStatusState !== 'pending' && !orgPagesOf(section).some((p) => p.id === orgOpen[section])) closeOrgPage(section)
  }
  if (at.startsWith('org-line-')) orgAt(at)?.focus()
}

/** One page of a section, or its list. What was typed and a key shown once stay behind. */
function showOrgPage(section, id) {
  const page = orgPagesOf(section).find((p) => p.id === id && !p.go)
  orgOpen[section] = page && page.id // first: what follows draws the lists again, which look at it
  forgetTypedSettings()
  for (const p of ORG_PAGES) if (p.section === section && !p.go) orgAt(`org-page-${p.id}`).hidden = p !== page
  orgAt(`${section}-list`).hidden = !!page
  orgAt(`${section}-page`).hidden = !page
  for (const part of ['access', 'sensitive']) orgError(`${part}-error`, orgConfigFailed ? t('organization.unread') : '')
  for (const part of ['download', 'error-reports', 'app-rules', 'sync-groups', 'storage', 'leavers', 'email-codes']) orgError(`${part}-error`, '')
  orgError('warnings-error', warningsFailed ? t('organization.unread') : '')
  if (section === 'logs') showLogsNote()
  // A token or key shown once, or still being made, goes with its page.
  if (section === 'sign-in') {
    closeAccountSync()
    if (orgOpen[section] !== 'email-codes' && emailCodeSent) closeEmailCode()
  }
  if (section === 'backup') {
    closeBackupToken()
    closeScriptKey()
  }
  return !!page
}

/** Not on the download: whoever has that page can do all there is on it. */
function showLogsNote() {
  orgAt('logs-owner-note').hidden = settingsIsOwner() || orgOpen.logs === 'download'
}

/** False when there is no such page for this person. */
function openOrgPage(section, id) {
  if (!showOrgPage(section, id)) return false
  orgAt(`org-title-${id}`).focus()
  if (typeof syncBack === 'function') syncBack() // An answer can open it, long after the click.
  return true
}

/** Opens the page a link asks for, once, as soon as this person has it. Call it whenever more lines may be there. */
function orgPageAsked(section, page) {
  let asked = page
  return () => {
    if (asked && settingsSectionShown() === section && (orgOpen[section] || openOrgPage(section, asked))) asked = ''
  }
}

function closeOrgPage(section) {
  const from = ORG_PAGES.find((p) => p.section === section && !p.go && !orgAt(`org-page-${p.id}`).hidden)
  showOrgPage(section)
  if (from) (orgAt(`org-line-${from.id}`) || orgAt(`settings-nav-${section}`))?.focus()
}

async function loadOrganization(section) {
  const note = orgAt(`${section}-owner-note`)
  note.hidden = settingsIsOwner()
  note.textContent = notOwnerNote()
  if (section === 'logs') showLogsNote()
  if (!orgAt('download-from').value) {
    orgAt('download-from').value = orgAt('download-from').defaultValue = orgDay(Date.now() - (DOWNLOAD_MAX_DAYS - 1) * ORG_DAY)
    orgAt('download-to').value = orgAt('download-to').defaultValue = orgDay(Date.now())
  }
  renderOrganization()
  await Promise.all([loadOrgConfig(), ...(section === 'logs' ? [loadSiemStreams(), loadErrorReports()] : [loadWarnings(), loadAppRules(), loadNetworks(), loadHolds(), loadRetention(), ...(settingsIsReader() ? [] : [loadLeavers()])])])
}

function renderOrganization() {
  renderSiem()
  renderOrgConfig(true)
  renderErrorReports()
  renderWarnings()
  renderOwnStorage()
  renderAppRules()
  renderNetworks()
  renderHolds()
  renderRetention()
  renderLeavers()
  renderSyncGroups()
}

/** What was typed and not sent, and a key shown once, never outlive the section. Also when a sign-in ends (auth.js). */
function closeOrganization() {
  orgView++
  closeSiemForm()
  closeSiemKey()
  closeStorageForm()
  closeNetworkForm()
  closeHoldForm()
  closeRetentionForm()
  closeLeaverShare()
  closeMerge()
  closeLicense()
}

/** Leaves nothing of what the last person read here for the next one. */
function forgetOrganization() {
  orgPerson++
  accessReads++
  // A question of the last person would be answered as the next one.
  if (orgAt('confirm-dialog').classList.contains('open')) closeConfirm()
  orgAt('confirm-title').textContent = orgAt('confirm-body').textContent = ''
  orgSaving = false
  teamConfigRead = null // One still on its way was asked for the last person.
  orgConfig = siemStreams = errorReports = accessNext = accessKept = readsLogged = null
  siemFailed = orgConfigFailed = false
  accessRows = []
  forgetWarnings()
  forgetOwnStorage()
  orgAt('access-person').value = orgAt('access-action').value = ''
  orgAt('access-person').innerHTML = ''
  forgetSignIn()
  forgetAppRules()
  forgetNetworks()
  forgetHolds()
  forgetRetention()
  forgetLeavers()
  forgetLicense()
  forgetPeople()
  forgetMoves()
  forgetSyncGroups()
  forgetBackup()
  forgetAutomaticUpdates()
  forgetEmailSettings()
  for (const section of ORG_SECTIONS) showOrgPage(section)
  renderOrganization()
  // Everyone has these, so the next person may be a member: drawn again once it is known who they are.
  for (const section of ['general', 'backup', 'sign-in', 'notifications', 'data']) orgAt(`${section}-lines`).innerHTML = ''
  renderAccessLog()
  forgetActivity()
  orgAt('activity-filter-reads').hidden = true
  setActivityFilter('all', orgAt('activity-filter-all'))
}

// ── Activity log to a SIEM ────────────────────────────────────────────────

function siemKind(kind) {
  if (kind === 'splunk') return 'Splunk'
  if (kind === 'sentinel') return 'Microsoft Sentinel'
  if (kind === 'elastic') return 'Elastic'
  return t('organization.siemGeneric')
}

async function loadSiemStreams() {
  const r = await orgRead('/siem/streams')
  if (!r) return
  siemFailed = !r.ok || !Array.isArray(r.data.streams)
  if (!siemFailed) siemStreams = r.data.streams
  renderSiem()
}

/** Why nothing arrived, in our words: { code, status, type }, where type is the other system's own name for it. */
function siemProblem(error) {
  const { code, status, type } = error || {}
  if (code === 'no_answer') return t('organization.siemNoAnswer')
  if (code === 'unreadable') return t('organization.siemUnreadable')
  const said = [status && `HTTP ${status}`, type].filter(Boolean).join(', ')
  return (code === 'refused' ? t('organization.siemRefused') : t('organization.siemError')) + (said ? ` (${said})` : '')
}

function siemStateText(s) {
  if (!s.enabled) return t('organization.siemPaused')
  if (s.failing_since) return t('organization.siemFailing', { when: relativeTime(s.failing_since), why: siemProblem(s.error) })
  if (s.last_ok_at) return t('organization.siemWorking', { when: relativeTime(s.last_ok_at) })
  return t('organization.siemWaiting')
}

function siemRow(s) {
  const id = escAttr(s.id)
  const name = s.name || siemKind(s.kind)
  const waits = !s.enabled && licenseWaits('PATCH /siem/streams/:id')
  const button = (what, call, label, aria, danger = '') =>
    `<button type="button" class="digest-btn${danger}" id="siem-${what}-${id}" aria-label="${escAttr(aria)}"${what === 'pause' && waits ? ' aria-describedby="license-note-siem" disabled' : ''} data-onclick="${call}">${escHtml(label)}</button>`
  const actions = settingsIsOwner()
    ? `<div class="team-actions-row">${s.enabled ? button('test', `testSiemStream('${id}')`, t('organization.siemTest'), t('organization.siemTestOne', { name })) : ''}${button('pause', `pauseSiemStream('${id}')`, s.enabled ? t('organization.siemPause') : t('organization.siemResume'), s.enabled ? t('organization.siemPauseOne', { name }) : t('organization.siemResumeOne', { name }))}${button('remove', `removeSiemStream('${id}')`, t('team.remove'), t('organization.siemRemoveOne', { name }), ' danger')}</div>`
    : ''
  return `<div class="org-stream"><div class="org-stream-about"><b>${escHtml(name)}</b><small>${escHtml(s.name ? `${siemKind(s.kind)} · ${s.host}` : s.host)}</small><small class="${s.enabled && s.failing_since ? 'org-warn' : ''}">${escHtml(siemStateText(s))}</small></div>${actions}</div>`
}

function renderSiem() {
  const streams = siemStreams || []
  orgAt('siem-list').innerHTML = siemFailed ? `<p class="digest-note">${escHtml(t('organization.siemUnread'))}</p>` : streams.map(siemRow).join('')
  orgAt('siem-new').hidden = !settingsIsOwner() || siemFailed || !siemStreams || streams.length >= SIEM_MAX || !orgAt('siem-form').hidden
  // With one here it stays: a new key for that one is saved by adding it again.
  orgAt('siem-new').disabled = !streams.length && licenseWaits('POST /siem/streams')
  orgAt('siem-full').hidden = !settingsIsOwner() || streams.length < SIEM_MAX
  renderOrgLists()
}

function openSiemForm() {
  if (!settingsIsOwner()) return
  closeSiemKey()
  orgAt('siem-form').hidden = false
  syncSiemForm()
  renderSiem()
  orgAt('siem-kind').focus()
}

/** The fields of the chosen system. What was typed for another one never waits in a field nobody can see. */
function syncSiemForm() {
  const wanted = SIEM_FIELDS[orgAt('siem-kind').value] || SIEM_FIELDS.splunk
  for (const name of new Set(Object.values(SIEM_FIELDS).flat())) {
    orgAt(`siem-row-${name}`).hidden = !wanted.includes(name)
    if (!wanted.includes(name)) orgAt(`siem-field-${name}`).value = ''
  }
  orgError('siem-error', '')
}

function closeSiemForm() {
  orgAt('siem-kind').value = 'splunk'
  orgView++
  for (const name of new Set(Object.values(SIEM_FIELDS).flat())) orgAt(`siem-field-${name}`).value = ''
  orgAt('siem-name').value = ''
  orgAt('siem-form').hidden = true
  orgError('siem-error', '')
  renderSiem()
}

function cancelSiemForm() {
  closeSiemForm()
  orgLeaveForm('siem-new', 'siem')
}

async function addSiemStream() {
  const kind = orgAt('siem-kind').value || 'splunk'
  const typed = Object.fromEntries(SIEM_FIELDS[kind].map((name) => [name, (orgAt(`siem-field-${name}`).value || '').trim()]))
  const empty = SIEM_FIELDS[kind].find((name) => !typed[name])
  const address = SIEM_FIELDS[kind].find((name) => ['url', 'endpoint'].includes(name))
  const wrong = empty || (settingsHttps(typed[address]) ? '' : address)
  orgError('siem-error', empty ? t('settingsPage.fillAll') : wrong ? t('organization.siemHttps') : '')
  if (wrong) {
    orgAt(`siem-field-${wrong}`).focus()
    return
  }
  const view = orgView
  const same = orgSamePerson()
  orgAt('siem-add').disabled = true
  const r = await orgSave('POST', '/siem/streams', { kind, name: (orgAt('siem-name').value || '').trim(), ...typed })
  orgAt('siem-add').disabled = false
  if (!r) return
  if (!r.ok) {
    if (view === orgView) orgError('siem-error', r.error)
    else showToast(r.error)
    return
  }
  await loadSiemStreams()
  if (!same()) return
  // The key belongs to the form that asked for it. Nobody sees it later, so that is said.
  if (view !== orgView) return showToast(r.data.signing_key ? t('organization.siemKeyUnseen') : t('organization.siemAdded'))
  // Not over the key: a toast would cover it on a phone.
  if (!r.data.signing_key) showToast(t('organization.siemAdded'))
  closeSiemForm()
  if (r.data.signing_key) {
    orgAt('siem-key-value').textContent = r.data.signing_key
    orgAt('siem-key').hidden = false
    orgAt('siem-key-title').focus()
  } else orgLeaveForm('siem-new', 'siem')
}

function copySiemKey() {
  return settingsCopy(orgAt('siem-key-value').textContent, 'siem-key-copy')
}

function closeSiemKey() {
  orgAt('siem-key-value').textContent = ''
  orgAt('siem-key').hidden = true
}

/** The answer to a change of one stream, with its button held down while it is on its way. null: somebody else is here. */
async function changeSiemStream(what, id, method, path, body) {
  const same = orgSamePerson()
  const button = orgAt(`siem-${what}-${id}`)
  if (button) button.disabled = true
  const r = await orgSave(method, path, body, '/siem/streams')
  if (r) await loadSiemStreams()
  if (!same()) return null
  orgFocus(`siem-${what}-${id}`)
  return r
}

async function testSiemStream(id) {
  const r = await changeSiemStream('test', id, 'POST', `/siem/streams/${encodeURIComponent(id)}/test`, {})
  if (!r) return
  // `sent`, not ok: the Worker did its part also when the other system refused.
  showToast(r.ok && r.data.sent ? t('organization.siemTested') : t('organization.siemTestFailed', { error: r.ok ? siemProblem(r.data.error) : r.error }))
}

async function pauseSiemStream(id) {
  const stream = (siemStreams || []).find((s) => s.id === id)
  if (!stream) return
  const enabled = !stream.enabled
  const r = await changeSiemStream('pause', id, 'PATCH', `/siem/streams/${encodeURIComponent(id)}`, { enabled })
  if (r) showToast(!r.ok ? r.error : enabled ? t('organization.siemResumed') : t('organization.siemPausedToast'))
}

function removeSiemStream(id) {
  const stream = (siemStreams || []).find((s) => s.id === id)
  if (!stream) return
  openDangerConfirm({
    title: t('organization.siemRemoveTitle', { name: stream.name || siemKind(stream.kind) }),
    body: t('organization.siemRemoveBody'),
    confirmLabel: t('team.remove'),
    onConfirm: async (_checked, done) => {
      const same = orgSamePerson()
      const r = await orgSave('DELETE', `/siem/streams/${encodeURIComponent(id)}`, undefined, '/siem/streams')
      if (r) await loadSiemStreams()
      done()
      if (!same()) return
      showToast(r.ok ? t('organization.siemRemoved') : r.error)
      orgFocus('siem-new')
    },
  })
}

// ── Download of the activity log ──────────────────────────────────────────

/** A day as a date field writes it, in UTC as the Worker reads it. */
const orgDay = (at) => new Date(at).toISOString().slice(0, 10)

/** Where the last line of a file says that it stops early, and what to ask for the rest with. Null for a whole file. */
function downloadStop(text) {
  const at = text.lastIndexOf('\n', text.length - 2) + 1
  const found = /^(?:\{"id":)?"incomplete:([\w.]+)"/.exec(text.slice(at, at + 100))
  return found && { at, after: found[1] }
}

async function downloadActivity() {
  const [from, to, format] = ['download-from', 'download-to', 'download-format'].map((id) => orgAt(id).value)
  const days = (Date.parse(to) - Date.parse(from)) / ORG_DAY + 1
  const wrong = !(days >= 1) ? t('organization.downloadDates') : days > DOWNLOAD_MAX_DAYS ? t('organization.downloadTooLong') : ''
  orgError('download-error', wrong)
  if (wrong) return
  const button = orgAt('download-go')
  const same = orgSamePerson()
  button.disabled = true
  try {
    const part = (after) => fetch(`${WORKER_URL}/siem/download?${new URLSearchParams({ from, to, format, ...(after && { after }) })}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    let res = await part('')
    let text = res.ok ? await res.text() : ''
    // A long file comes in parts, each asked for with what the last line of the one before says.
    let stop = downloadStop(text)
    while (stop && same()) {
      const next = await part(stop.after).catch(() => null)
      if (next && next.status === 404) { res = next; break }
      const more = next && next.ok ? await next.text().catch(() => null) : null
      if (more === null) break
      text = text.slice(0, stop.at) + more
      stop = downloadStop(text)
    }
    // The role ended while the page was open. Reading Settings again takes them to what they still have.
    if (res.status === 404) {
      if (!same()) return
      showToast(t('organization.downloadEnded'))
      loadSettingsStatus()
      if (settingsSectionShown() === 'logs') await showSettingsSection('logs')
      return
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null)
      throw new Error((data && data.error) || t('organization.downloadFailed'))
    }
    if (!same()) return
    if (stop) orgError('download-error', t('organization.downloadIncomplete'))
    downloadTextFile(document, text, `brainlocker-activity-${from}-${to}.${format}`, format === 'csv' ? 'text/csv' : 'application/x-ndjson')
  } catch (e) {
    if (same()) orgError('download-error', e instanceof TypeError ? t('organization.downloadFailed') : e.message)
  } finally {
    button.disabled = false
    orgFocus('download-go')
  }
}

// ── The switches: who read or searched, and the sensitive data check ──────

async function loadOrgConfig() {
  const newest = orgNewest('/config')
  const data = await readTeamConfig().catch(() => null)
  // Nor while one is being saved: a read that fails would take away what the answer is added to.
  if (orgSaving || !newest()) return
  orgConfig = (data && data.config) || null
  orgConfigFailed = !orgConfig
  for (const part of ['access', 'sensitive']) orgError(`${part}-error`, orgConfig ? '' : t('organization.unread'))
  renderOrgConfig()
  if (orgConfig) void syncLoggedNote(orgConfig)
}

/** `redraw`: for a reason of another part of the page, so a number that is being typed stays. */
function renderOrgConfig(redraw = false) {
  const c = orgConfig || {}
  const locked = !settingsIsOwner() || !orgConfig || orgSaving
  const on = c.ACCESS_LOG === 'on'
  orgAt('access-toggle').checked = on
  orgAt('access-toggle').disabled = locked
  orgAt('access-words').checked = c.ACCESS_LOG_WORDS === 'on'
  const days = orgAt('access-days')
  if (!redraw || !orgConfig || days.value === days.defaultValue) days.value = days.defaultValue = String(c.ACCESS_LOG_DAYS || 90)
  orgAt('access-words').disabled = orgAt('access-days').disabled = locked
  orgAt('access-options').hidden = !on
  orgAt('siem-words').hidden = !(on && c.ACCESS_LOG_WORDS === 'on')
  const mode = ['warn', 'block'].includes(c.SENSITIVE_CHECK) ? c.SENSITIVE_CHECK : 'off'
  orgAt('sensitive-mode').value = mode
  orgAt('sensitive-mode').disabled = locked
  orgAt('sensitive-about').textContent = mode === 'warn' ? t('organization.sensitiveWarn') : mode === 'block' ? t('organization.sensitiveBlock') : ''
  renderOrgLists()
}

/** Saves these alone: the Worker refuses them mixed with other settings. Its answer has the new values, a read just after may not. */
async function saveOrgConfig(patch, errorId, controlId) {
  if (orgSaving || !settingsIsOwner() || !orgConfig) return renderOrgConfig()
  orgSaving = true
  orgError(errorId, '')
  renderOrgConfig()
  const r = await orgSave('PATCH', '/config', patch)
  if (!r) return
  orgSaving = false
  if (r.ok) {
    teamConfigRead = null // The next read is not one asked before this.
    orgConfig = { ...orgConfig, ...patch, ...r.data.config }
    showToast(t('settingsPanel.saved'))
  } else orgError(errorId, r.error)
  renderOrgConfig()
  orgFocus(controlId)
  if (!r.ok) return
  // Turned off, the log may still have rows: asked when the activity is next looked at.
  if ('ACCESS_LOG' in patch) accessKept = null
  void syncLoggedNote(orgConfig)
}

function saveSensitiveCheck(mode) {
  return saveOrgConfig({ SENSITIVE_CHECK: mode }, 'sensitive-error', 'sensitive-mode')
}

function switchOrgConfig(name, on, errorId, controlId) {
  if (name !== 'ACCESS_LOG' && name !== 'ACCESS_LOG_WORDS') return
  return saveOrgConfig({ [name]: on ? 'on' : 'off' }, errorId, controlId)
}

function saveAccessDays(value) {
  const days = Number(value)
  if (!Number.isInteger(days) || days < 7 || days > 730) {
    orgError('access-error', t('organization.accessDaysRange'))
    return
  }
  return saveOrgConfig({ ACCESS_LOG_DAYS: days }, 'access-error', 'access-days')
}

// ── The list of who read or searched, a choice in the activity (activity.js) ─

/** Whether there is anything to choose: the log is on, or has rows from when it was. Shows the choice, or takes it away. */
async function syncReadChoice() {
  const person = orgPerson
  if (!(await readsAreLogged()) && accessKept === null) await loadAccessLog()
  if (person !== orgPerson) return false
  const any = !!readsLogged || !!accessKept
  orgAt('activity-filter-reads').hidden = !any
  if (!any && activityFilter === 'reads') setActivityFilter('all', orgAt('activity-filter-all'))
  return any
}

function showReadList(on) {
  orgAt('activity-history').hidden = on
  orgAt('activity-reads').hidden = !on
  if (on) void loadAccessLog()
}

/** From the page of the log to the list. */
function openReadList() {
  orgAt('activity-filter-reads').hidden = false
  setActivityFilter('reads', orgAt('activity-filter-reads'))
  void showSettingsSection('activity')
  orgAt('activity-filter-reads').focus({ preventScroll: true })
}

function accessPeople() {
  const people = (typeof teamMembers !== 'undefined' && teamMembers) || []
  const select = orgAt('access-person')
  const picked = select.value || ''
  select.innerHTML = `<option value="">${escHtml(t('organization.accessEveryone'))}</option>` + people.map((m) => `<option value="${escAttr(m.userId)}"${m.userId === picked ? ' selected' : ''}>${escHtml(m.name || m.userId)}</option>`).join('')
  select.value = people.some((m) => m.userId === picked) ? picked : ''
}

function forgetAdminReads() {
  if (!accessRowsOfAdmin) return
  accessRowsOfAdmin = false
  accessRows = []
  accessNext = accessKept = null
  renderAccessLog()
  if (activityFilter === 'reads' && !activityAdminRefused()) void loadAccessLog()
}

/** From the top, or the next page after what is shown. Rows stay on screen when a later page cannot be read. */
async function loadAccessLog({ more = false } = {}) {
  const read = ++accessReads
  const asAdmin = activityAsAdmin()
  accessPeople()
  const params = new URLSearchParams({ limit: String(ACCESS_PAGE) })
  if (more && accessNext) params.set('before', String(accessNext))
  for (const [name, id] of [['person', 'access-person'], ['action', 'access-action']]) if (orgAt(id).value) params.set(name, orgAt(id).value)
  orgAt('access-more').disabled = true
  const r = await orgRequest('GET', `/access-log?${params}`)
  if (read !== accessReads) return
  if (asAdmin !== activityAsAdmin()) return activityAdminRefused() ? undefined : loadAccessLog()
  orgAt('access-more').disabled = false
  logRefused(r.status)
  const events = r.ok && Array.isArray(r.data.events) ? r.data.events : null
  orgError('access-list-error', events ? '' : t('organization.accessUnread'))
  if (events) {
    const shown = more ? accessRows.length : 0
    accessRowsOfAdmin = asAdmin
    accessRows = more ? [...accessRows, ...events] : events
    accessNext = r.data.next || null
    if (events.length) accessKept = true
    else if (!more && !orgAt('access-person').value && !orgAt('access-action').value) accessKept = false
    renderAccessLog()
    // The first row that was not there before, or the keyboard is left behind on a button that may be gone.
    if (more && events.length) orgAt(`access-row-${shown}`)?.focus()
  }
}

function accessRow(row, i) {
  const what = row.action === 'searched' ? t('organization.didSearch') : row.action === 'exported' ? t('organization.didExport') : t('organization.didRead')
  const through = row.app || (row.channel === 'mcp' ? t('organization.byApp') : row.channel === 'script' ? t('organization.byScript') : t('organization.byDashboard'))
  const places = [row.my_locker && t('lockers.mine'), ...(row.lockers || []).map((locker) => placeName(locker) || t('organization.anotherLocker'))]
  // No count: an admin sees a row that also covered a locker they are not in, without that part, and an Auditor never a number of notes in a My Locker.
  const { id, name } = row.person || {}
  const who = id === 'export-token' ? t('organization.exportToken') : shownName(name) || t('activity.unknownActor')
  const parts = [who, what, places.filter(Boolean).join(', '), row.count === null ? '' : tPlural('organization.accessCount', row.count), row.words ? `“${row.words}”` : '']
  return `<div class="activity-row" id="access-row-${i}" tabindex="-1"><div class="activity-line">${escHtml(parts.filter(Boolean).join(' · '))}</div><div class="activity-when">${escHtml(`${activityWhen(row.at)} · ${through}`)}</div></div>`
}

function renderAccessLog() {
  orgAt('access-list').innerHTML = accessRows.length ? accessRows.map(accessRow).join('') : accessKept === null ? '' : `<p class="digest-note">${escHtml(t('organization.accessEmpty'))}</p>`
  orgAt('access-more').hidden = !accessNext
  orgAt('access-filters').hidden = !accessKept
}

// ── Error reports to the install's own Sentry ─────────────────────────────

async function loadErrorReports() {
  const r = await orgRead('/error-reports')
  if (!r) return
  errorReports = r.ok ? r.data : null
  renderErrorReports()
}

function renderErrorReports() {
  const on = settingIsSet('SENTRY_DSN')
  const { host, problem } = errorReports || {}
  orgAt('error-reports-state').textContent = !on ? t('organization.errorsOff') : problem ? t('organization.errorsBroken', { problem }) : host ? t('organization.errorsOn', { host }) : t('organization.errorsOnPlain')
  orgAt('error-reports-test').hidden = !on || !settingsIsOwner()
  // Its row has nothing to say to somebody who cannot type in it while nothing is set.
  orgAt('error-reports-save').hidden = orgAt('settings-field-SENTRY_DSN').hidden
  renderOrgLists()
}

async function saveErrorReports() {
  const button = orgAt('error-reports-save')
  const same = orgSamePerson()
  button.disabled = true
  const saved = await saveSettingValues(SETTINGS_REPORT_NAMES, 'error-reports-error')
  button.disabled = false
  if (saved) await loadErrorReports()
  if (same()) orgFocus(saved ? 'error-reports-test' : 'settings-field-SENTRY_DSN')
}

async function testErrorReports() {
  const button = orgAt('error-reports-test')
  const same = orgSamePerson()
  button.disabled = true
  const r = await orgRequest('POST', '/error-reports/test', {})
  button.disabled = false
  if (!same()) return
  orgFocus('error-reports-test')
  showToast(r.ok ? t('organization.errorsTested') : t('organization.errorsTestFailed', { error: r.error }))
}

// ── The line on My Locker (recent.js calls it with every load of the list) ─

/** Whether the organization logs reads and searches. null: not read yet. */
let readsLogged = null

async function readsAreLogged() {
  if (readsLogged !== null) return readsLogged
  const person = orgPerson
  const read = await readTeamConfig().catch(() => null)
  if (person === orgPerson && read && read.config && readsLogged === null) readsLogged = read.config.ACCESS_LOG === 'on'
  return readsLogged
}

/** The line on My Locker that says so. Asked once a page, and only where the line would show. `config`: a newer answer than the one read. */
async function syncLoggedNote(config) {
  const note = document.getElementById('mem-logged-note')
  if (!note) return
  if (config) readsLogged = config.ACCESS_LOG === 'on'
  // With no shared locker open there is no filter, and everything here is My Locker.
  const mine = () => TEAM_MODE === false || memoryLayerFilter === 'personal'
  if (mine()) await readsAreLogged()
  note.hidden = !(mine() && readsLogged)
}
