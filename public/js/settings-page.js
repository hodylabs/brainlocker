// ── Settings popup: one section at a time, a list on the left (plan 15) ──
//
// The popup keeps the old sheet's id (#settings-sheet), so the three original
// controls in Data and retention > History and trash keep their ids and settings-panel.js drives
// them unchanged. The Integrations section holds the list integrations.js
// renders. `Set up` badges come from GET /settings/secrets, which the owner
// and admins can read; anyone else gets a 404 and sees no badges and no setup
// content.

/** In list order. Each has #settings-nav-<id> and #settings-section-<id>. */
const SETTINGS_SECTIONS = ['general', 'sign-in', 'notifications', 'teams', 'family', 'integrations', 'backup', 'data', 'upkeep', 'activity', 'logs', 'security']

// The Sign-in and Notifications setup forms are gated on GET /team/me's
// `settingsOwner` (the owner by AUTH_TOKEN itself or their own session, not a
// stored token an admin could have reset), not on the status route answering. Admins can read
// GET /settings/secrets too, so "status readable" (state 'ok' below) only means
// "may see what is set", never "may change it": saving is owner only and
// answers 404 to anyone else (src/routes/settings.ts).

/** Sections with a list everybody has (ORG_PAGES in organization.js). Backup has its own order of loading. */
const SETTINGS_LISTS = ['general', 'sign-in', 'notifications', 'data']

/** Each status state shows exactly one of these lines per section, or none while it is still loading. */
const SETTINGS_STATUS_PARTS = {
  ok: ['settings-general-status', 'settings-signin-setup', 'settings-signin-body', 'settings-google-body', 'settings-notify-body'],
  refused: ['settings-signin-member', 'settings-notify-member'],
  failed: ['settings-signin-failed', 'settings-notify-failed'],
}

/** Overlays that can open over the popup and own Escape and Tab while they are up. */
const SETTINGS_ABOVE = ['confirm-dialog', 'append-sheet', 'edit-sheet', 'install-guide-sheet', 'trash-sheet', 'patterns-sheet']

let settingsOpener = null
let settingsStatus = null

function settingsSheet() {
  return document.getElementById('settings-sheet')
}

function settingsIsOpen() {
  const sheet = settingsSheet()
  return !!sheet && sheet.classList.contains('open')
}

/** `page`: one of ORG_PAGES (organization.js). */
async function openSettings(section, page) {
  const sheet = settingsSheet()
  if (!sheet) return
  // Closing puts focus back on what opened it: the gear, the phone's topbar button, or a home card.
  if (!settingsIsOpen()) settingsOpener = document.activeElement || null
  sheet.classList.add('open')
  // The section is switched before its first await, so focus moves in before the network answers.
  const loads = [loadSettingsStatus(), showSettingsSection(SETTINGS_SECTIONS.includes(section) ? section : 'general', page)]
  // A phone shows the list of sections first, unless one was asked for.
  if (!section) sheet.classList.add('settings-menu')
  // The chore counts, read on every open as the old menu did: they decide whether Upkeep is listed (settings.js).
  if (typeof loadMenuStats === 'function') loads.push(loadMenuStats())
  focusSettingsNav()
  syncBack()
  await Promise.all(loads)
  showSettingsNavItem() // Entries can have come in above it.
}

/** A low window cuts the list off: brings the chosen entry into view, and moves nothing but the list. */
function showSettingsNavItem() {
  const item = document.getElementById(`settings-nav-${settingsSectionShown()}`)
  const nav = item && item.closest?.('.settings-nav')
  if (!nav) return
  const [box, own] = [nav.getBoundingClientRect(), item.getBoundingClientRect()]
  if (own.top < box.top) nav.scrollTop -= box.top - own.top
  else if (own.bottom > box.bottom) nav.scrollTop += own.bottom - box.bottom
}

/** What names the open section: its place in the list, or on a phone, where the list is another screen, the way back to it. */
function focusSettingsNav() {
  const inSection = settingsOnPhone() && !settingsSheet().classList.contains('settings-menu')
  document.getElementById(inSection ? 'settings-back' : `settings-nav-${settingsSectionShown()}`)?.focus()
}

function closeSettings({ restoreFocus = true } = {}) {
  const sheet = settingsSheet()
  if (sheet) sheet.classList.remove('open', 'settings-menu')
  // A token shown once, or a secret typed and not saved, never outlives the popup, on any close path.
  closeBackupToken()
  closeScriptKey()
  if (typeof closeAccountSync === 'function') closeAccountSync()
  forgetTypedSettings()
  const opener = settingsOpener
  settingsOpener = null
  syncBack()
  if (restoreFocus && opener && typeof opener.focus === 'function') opener.focus()
}

function settingsSectionShown() {
  return SETTINGS_SECTIONS.find((id) => {
    const el = document.getElementById(`settings-section-${id}`)
    return el && !el.hidden
  })
}

async function showSettingsSection(section, page) {
  if (section !== 'teams' && typeof forgetLockerPage === 'function') forgetLockerPage()
  const sheet = settingsSheet()
  if (sheet && sheet.classList.contains('settings-menu')) {
    sheet.classList.remove('settings-menu')
    // On a phone the line that was tapped goes away with the list.
    if (settingsOnPhone()) document.getElementById('settings-back').focus()
  }
  if (section !== 'backup') {
    closeBackupToken()
    closeScriptKey()
  }
  if (section !== 'sign-in' && typeof closeAccountSync === 'function') closeAccountSync()
  // Back to the list at once, as in showOrgSection().
  const listed = SETTINGS_LISTS.includes(section)
  if (listed && typeof showOrgPage === 'function' && !document.getElementById(`${section}-page`).hidden) showOrgPage(section)
  // What was typed and not saved stays with the section it was typed in.
  if (section !== settingsSectionShown()) forgetTypedSettings()
  for (const id of SETTINGS_SECTIONS) {
    const panel = document.getElementById(`settings-section-${id}`)
    if (panel) panel.hidden = id !== section
    const item = document.getElementById(`settings-nav-${id}`)
    if (!item) continue
    if (id === section) item.setAttribute('aria-current', 'true')
    else item.removeAttribute('aria-current')
  }
  showSettingsNavItem()
  if (typeof syncUpkeepGroup === 'function') syncUpkeepGroup()
  if (section === 'general' && typeof loadProfileName === 'function') loadProfileName()
  const openAsked = listed && typeof orgPageAsked === 'function' ? orgPageAsked(section, page) : () => {}
  if (listed && typeof renderOrgLists === 'function') renderOrgLists()
  if (section === 'general' && typeof loadAutomaticUpdates === 'function') void loadAutomaticUpdates(openAsked)
  // With each list that has a page for companies: its note says what waits. Only General has a page of it to open before it is known who this is.
  if ((section === 'general' ? teamIsAdmin !== false : ['logs', 'security', 'sign-in'].includes(section) && teamIsAdmin === true) && typeof loadLicense === 'function') void loadLicense(openAsked)
  const panel = section === 'data' ? loadSettingsPanel() : null
  if (section === 'integrations' && typeof loadIntegrations === 'function') {
    currentCategory = null
    await loadIntegrations()
  }
  if (section === 'teams') renderSettingsTeams()
  if (section === 'activity') maybeRevealActivity()
  if (section === 'family' && typeof showFamilySection === 'function') return showFamilySection()
  if (section === 'backup') {
    // Back to the list at once, as in showOrgSection().
    if (typeof showOrgPage === 'function') showOrgPage(section)
    await Promise.all([loadBackupTokens(), loadScriptKeys(), typeof loadBackupSection === 'function' ? loadBackupSection(page) : null])
  }
  // Not waiting for the status below: everyone has their own passkeys and AI apps.
  if (section === 'sign-in' && typeof loadPasskeys === 'function') void loadPasskeys()
  if (section === 'sign-in' && typeof loadAiApps === 'function') void loadAiApps()
  if (section === 'sign-in' && typeof loadEmailCodes === 'function') void loadEmailCodes().then(openAsked)
  if (section === 'notifications') {
    if (typeof loadNotificationsState === 'function') loadNotificationsState()
    if (typeof loadEmailChoice === 'function') loadEmailChoice()
  }
  if (section === 'logs' || section === 'security') return showOrgSection(section, page)
  if (!listed) return
  await null // the popup puts the focus on its list first
  openAsked()
  if (section === 'general') return
  await panel
  // Who may see what comes from the status, which may still be on its way.
  await settingsStatusLoaded
  openAsked()
  if (settingsStatusState !== 'ok' || settingsSectionShown() !== section) return
  if (section === 'sign-in' && typeof loadTokenSignIn === 'function') void loadTokenSignIn()
  if (section === 'sign-in' && typeof loadSignInWays === 'function') void loadSignInWays()
  if (section === 'sign-in' && typeof loadAccountSync === 'function') void loadAccountSync().then(openAsked)
  if (section === 'sign-in' && typeof loadSignInSettings === 'function') await loadSignInSettings()
  openAsked()
  if (section === 'notifications' && typeof loadEmailSettings === 'function') await loadEmailSettings()
  if (section === 'data' && typeof loadRetention === 'function') await loadRetention()
}

/** Only the owner and admins have these two. A link to one takes anybody else to General, and asks the Worker nothing. */
async function showOrgSection(section, page) {
  // Back to the list at once, so a page left open never shows again by itself.
  if (typeof showOrgPage === 'function') showOrgPage(section)
  await settingsStatusLoaded
  if (settingsSectionShown() !== section) return
  const known = settingsStatusState === 'ok'
  // Followed from a link, its list item was still hidden when the popup put the focus on it.
  const lost = !document.activeElement || document.activeElement === document.body || document.activeElement === settingsOpener
  const loading = known ? (typeof loadOrganization === 'function' ? loadOrganization(section) : null) : showSettingsSection('general')
  if (known && page && typeof openOrgPage === 'function' && openOrgPage(section, page)) return loading
  if (lost) focusSettingsNav()
  await loading
}

// ── Older entry points, kept working ──────────────────────────────────────

function openSettingsSheet() {
  return openSettings('data', 'history')
}

function closeSettingsSheet() {
  closeSettings()
}

function openIntegrations() {
  return openSettings('integrations')
}

// ── The way back, a phone's own button included ───────────────────────────
//
// A phone shows the list of sections, then one section, then a page of it. Each
// of those levels is one step in the browser's history, so its back button
// closes one of them and never leaves the app while something is open.

const settingsOnPhone = () => typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches

function showSettingsMenu() {
  settingsSheet().classList.add('settings-menu')
  // What was typed or shown once stays with the section it was in, as when another one is opened.
  forgetTypedSettings()
  closeBackupToken()
  closeScriptKey()
  if (typeof closeAccountSync === 'function') closeAccountSync()
  focusSettingsNav()
  syncBack()
}

/** The button on screen that goes from a page to its list. */
function pageBackButton() {
  const within = settingsIsOpen() ? document.getElementById(`settings-section-${settingsSectionShown()}`) : currentTab === 'team' ? document.getElementById('people-view') : null
  if (!within || typeof within.querySelectorAll !== 'function') return null
  return [...within.querySelectorAll('.project-back, #integrations-back')].find((b) => b.getClientRects().length > 0) || null
}

/** How many steps back there are before the app itself. */
function backSteps() {
  const page = pageBackButton() ? 1 : 0
  if (!settingsIsOpen()) return page
  const phone = settingsOnPhone()
  if (phone && settingsSheet().classList.contains('settings-menu')) return 1
  // A page of a locker lies over the locker, and the merge page as well. A locker can lie over the page with all of them.
  const deeper = page && settingsSectionShown() === 'teams' ? (mergeFrom || teamPart !== 'main' ? 1 : 0) + (lockerFromAll ? 1 : 0) : 0
  return (phone ? 2 : 1) + page + deeper
}

function stepBack() {
  const back = pageBackButton()
  if (back) return back.click()
  if (settingsOnPhone() && !settingsSheet().classList.contains('settings-menu')) return showSettingsMenu()
  closeSettings()
}

/** The steps the history holds for us, and whether it is on its way to fewer. */
let backKept = 0
let backGoing = false

/** Makes the history as deep as the screen. */
function syncBack() {
  if (backGoing || typeof history.pushState !== 'function') return
  const steps = backSteps()
  if (steps < backKept) {
    backGoing = true
    history.go(steps - backKept)
    backKept = steps
    return
  }
  while (backKept < steps) history.pushState({ back: ++backKept }, '')
}

window.addEventListener?.('popstate', (e) => {
  if (backGoing) {
    backGoing = false
    return syncBack()
  }
  backKept = Math.min(backKept, (e.state && e.state.back) || 0)
  // A question over the page: back answers it with no, and the page stays.
  if (settingsCoveredByAnother()) {
    if (document.getElementById('confirm-dialog').classList.contains('open')) closeConfirm()
    return syncBack()
  }
  // Each step closes something, or this stops.
  for (let left = backSteps(); left > backKept; left = backSteps()) {
    stepBack()
    if (backSteps() >= left) break
  }
})
// Whatever a tap or a key opened or closed.
document.addEventListener('click', () => setTimeout(syncBack))

// ── Closing: Escape, the backdrop, and a focus trap ───────────────────────

function settingsCoveredByAnother() {
  return SETTINGS_ABOVE.some((id) => {
    const el = document.getElementById(id)
    return el && el.classList.contains('open')
  })
}

function settingsFocusables() {
  const sheet = settingsSheet()
  if (!sheet || typeof sheet.querySelectorAll !== 'function') return []
  const all = sheet.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
  // A control in a hidden section, or a hidden button, has no box on screen.
  return [...all].filter((el) => !el.disabled && el.getClientRects().length > 0)
}

function onSettingsKeydown(e) {
  // A confirm over the popup handles its own Escape first (its listener is registered earlier) and prevents default.
  if (e.defaultPrevented || !settingsIsOpen() || settingsCoveredByAnother()) return
  if (e.key === 'Escape') {
    if (typeof e.preventDefault === 'function') e.preventDefault()
    closeSettings()
    return
  }
  if (e.key !== 'Tab') return
  const focusable = settingsFocusables()
  if (focusable.length === 0) return
  const at = focusable.indexOf(document.activeElement)
  const next = e.shiftKey
    ? focusable[(at <= 0 ? focusable.length : at) - 1]
    : focusable[at === focusable.length - 1 ? 0 : at + 1]
  if (typeof e.preventDefault === 'function') e.preventDefault()
  if (next && typeof next.focus === 'function') next.focus()
}

document.addEventListener('keydown', onSettingsKeydown)
settingsSheet()?.addEventListener?.('click', (e) => {
  if (e.target === settingsSheet()) closeSettings()
})

// ── Set up badges ─────────────────────────────────────────────────────────

const SETTINGS_SIGN_IN_NAMES = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET']
/** Beside single sign-on, and not needed for it (src/oidc/google.ts). */
const SETTINGS_GOOGLE_NAMES = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET']
const SETTINGS_EMAIL_NAMES = ['RESEND_API_KEY', 'SMTP2GO_API_KEY']
/** In Logs & SIEM (organization.js). */
const SETTINGS_REPORT_NAMES = ['SENTRY_DSN']
const SETTINGS_ALL_NAMES = [...SETTINGS_SIGN_IN_NAMES, ...SETTINGS_GOOGLE_NAMES, ...SETTINGS_EMAIL_NAMES, ...SETTINGS_REPORT_NAMES]
/** Not secret, so the status returns their saved value (src/settings/secrets.ts SHOWN). */
const SETTINGS_SHOWN_NAMES = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'GOOGLE_CLIENT_ID']

/** A value saved under a key that no longer exists reads as unset, so it needs entering again. */
function settingIsSet(name) {
  const s = (settingsStatus || []).find((row) => row.name === name)
  return !!s && s.source !== 'none' && !s.stale
}

/** 'pending' until GET /settings/secrets settles; 'refused' is the 403/404 a member gets; 'failed' is anything else. */
let settingsStatusState = 'pending'
/** The status read in flight, or the last one: a section waits for it before it shows a form. */
let settingsStatusLoaded = Promise.resolve()
/** GET /team/me's profile, read with the status. Its `settingsOwner` is the only thing that opens the setup forms. */
let settingsMe = null
/** The recorded settings key cannot be read: only then is Reset saved keys offered. */
let settingsKeyMissing = false
/** 'google' or 'oidc' when that is the owner's only way in: said on its page, before new values are saved. */
let settingsOnlyWayIn = null
/** Which status read is current: an older one that answers late is dropped, so it never puts back what a save changed. */
let settingsStatusSeq = 0

function loadSettingsStatus() {
  settingsStatusLoaded = readSettingsStatus()
  return settingsStatusLoaded
}

async function readSettingsStatus() {
  const seq = ++settingsStatusSeq
  settingsStatus = null
  settingsMe = null
  settingsKeyMissing = false
  settingsOnlyWayIn = null
  settingsStatusState = 'pending'
  renderSettingsBadges()
  let state = 'failed'
  let status = null
  let me = null
  let keyMissing = false
  let onlyWayIn = null
  try {
    const res = await fetch(`${WORKER_URL}/settings/secrets`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    if (res.status === 404 || (res.status === 403 && !(typeof networkRefusalOf === 'function' && (await networkRefusalOf(res))))) {
      state = 'refused'
    } else {
      const data = res.ok ? await res.json() : null
      if (data && Array.isArray(data.settings)) {
        me = await readSettingsMe()
        // A role may be answered as well. An older Worker does not say what somebody may do, and answers admins only.
        if (me && Array.isArray(me.can) && !me.can.includes('settings.see')) state = 'refused'
        else {
          status = data.settings
          keyMissing = data.keyMissing === true
          onlyWayIn = data.onlyWayIn
          state = 'ok'
        }
      }
    }
  } catch {}
  if (seq !== settingsStatusSeq) return
  settingsStatus = status
  settingsMe = me
  settingsKeyMissing = keyMissing
  settingsOnlyWayIn = onlyWayIn
  settingsStatusState = state
  renderSettingsBadges()
  // Who could read the logs and is refused here has no such role any more: People and Activity close too.
  if (state === 'refused' && roleOnlyReads() && teamMay.includes('logs')) void loadTeam()
}

/**
 * A save, clear or reset answers with the status after it, newer than any read still on its way: that read is
 * dropped. If one was on its way, the forms are not showing yet, so it is simply asked again.
 */
function settingsStatusFromWrite(data) {
  if (!data || !Array.isArray(data.settings)) return
  const reading = settingsStatusState === 'pending'
  settingsStatusSeq++
  if (reading) {
    loadSettingsStatus()
    return
  }
  settingsStatus = data.settings
  settingsKeyMissing = data.keyMissing === true
  settingsOnlyWayIn = data.onlyWayIn
}

/** Null on any failure, which reads as "not the owner": the forms stay closed. */
async function readSettingsMe() {
  try {
    const res = await fetch(`${WORKER_URL}/team/me`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = res.ok ? await res.json() : null
    return (data && data.profile) || null
  } catch {
    return null
  }
}

function settingsIsOwner() {
  return settingsStatusState === 'ok' && !!settingsMe && settingsMe.settingsOwner === true
}

/** Somebody whose role reads the settings, and who is neither the owner nor an admin. */
function settingsIsReader() {
  return settingsStatusState === 'ok' && !!settingsMe && Array.isArray(settingsMe.can) && !settingsMe.can.includes('run')
}

/** The same, known from sign-in on: they are not sent to ask for what only the owner or an admin gets. */
const roleOnlyReads = () => typeof teamMay !== 'undefined' && !!teamMay && teamMay.length > 0 && !teamMay.includes('run')

/** Known not to be the owner, so what only the owner gets is not asked for. Not known yet, or not said by an older Worker, is no. */
const knownNotOwner = () => roleOnlyReads() || settingsStatusState === 'refused' || (!!settingsMe && settingsMe.settingsOwner === false)

/** A log was refused to somebody whose role reads it: it may have ended while the page was open, which reading Settings again finds out. */
function logRefused(status) {
  if ((status === 403 || status === 404) && roleOnlyReads()) void loadSettingsStatus()
}

/** What a page says to whoever cannot change it. Not knowing still closes the forms, but says why rather than claiming somebody else owns this. */
const notOwnerNote = () => (!settingsMe ? t('settingsPage.ownerUnknown') : settingsIsReader() ? t('settingsPage.lookOnly') : t('settingsPage.ownerChange'))

/**
 * Whether email still needs setting up, by what the chosen provider needs (notifications.js): its key, or for
 * Cloudflare its binding. Until Notifications has read the provider, any saved key counts.
 */
function settingsEmailNeedsSetup() {
  if (typeof emailSettingsLoaded === 'undefined' || !emailSettingsLoaded) return !SETTINGS_EMAIL_NAMES.some(settingIsSet)
  const { provider, missing } = emailSettings
  if (provider === 'cloudflare') return !!(missing && missing.cloudflare)
  const key = EMAIL_PROVIDER_KEYS[provider]
  return !key || !settingIsSet(key)
}

/** Who sees which section. For somebody with only a few, the groups have no names. */
function renderSettingsMenu() {
  const item = (id) => document.getElementById(`settings-nav-${id}`)
  const known = settingsStatusState === 'ok'
  // Kept as it is while the status is read again, so it does not blink.
  if (settingsStatusState !== 'pending') item('logs').hidden = item('security').hidden = !known
  // Known not to read it: the log would only be refused.
  const member = typeof activityAdminRefused === 'function' && activityAdminRefused()
  item('activity').hidden = member
  document.getElementById('settings-menu').classList.toggle('settings-nav--plain', member)
}

function renderSettingsBadges() {
  const known = settingsStatusState === 'ok'
  const needs = {
    'sign-in': known && !SETTINGS_SIGN_IN_NAMES.every(settingIsSet),
    notifications: known && settingsEmailNeedsSetup(),
  }
  for (const [id, on] of Object.entries(needs)) {
    const badge = document.getElementById(`settings-badge-${id}`)
    if (!badge) continue
    badge.textContent = t('settingsPage.upkeepBadge')
    badge.hidden = !on
  }
  for (const [state, ids] of Object.entries(SETTINGS_STATUS_PARTS)) {
    for (const id of ids) {
      const el = document.getElementById(id)
      if (el) el.hidden = state !== settingsStatusState
    }
  }
  renderSettingsMenu()
  const todo = []
  if (needs['sign-in']) todo.push(t('settingsPage.signIn'))
  if (needs.notifications) todo.push(t('settingsPage.notifications'))
  const general = document.getElementById('settings-general-status')
  if (general) general.textContent = todo.length ? t('settingsPage.generalTodo', { list: todo.join(', ') }) : t('settingsPage.generalDone')
  renderSettingsValues()
  // Also for a member, who has a list in Backup and in Sign-in.
  if (typeof renderOrgLists === 'function') renderOrgLists()
  if (typeof renderLockerWords === 'function') renderLockerWords()
}

// ── Sign-in and email values: saved here, never read back ─────────────────

/** Values the owner chose to type again over one that is set. */
const settingsReplacing = new Set()

const settingRowOf = (name) => (settingsStatus || []).find((row) => row.name === name) || { name, source: 'none' }

/** Only the owner saves these, so only they could have; the roster or their own profile names them. */
function settingSetterName(id) {
  if (!id) return ''
  if (settingsMe && settingsMe.userId === id) return settingsMe.name || ''
  const m = typeof teamMembers !== 'undefined' ? teamMembers.find((x) => x.userId === id) : null
  return (m && m.name) || ''
}

function settingStateText(name, s, owner) {
  // A saved value under a Cloudflare secret is not in use, and would come back if the secret were removed.
  if (s.source === 'cloudflare' && s.shadowed) return `${t('settingsPage.inCloudflare')} · ${t('settingsPage.shadowed')}`
  if (s.source === 'cloudflare') return t('settingsPage.inCloudflare')
  if (s.stale) return t('settingsPage.stale')
  if (s.unavailable) return t('settingsPage.unavailable')
  if (s.source !== 'saved') return owner ? '' : t('settingsPage.notSet')
  // Only the issuer and client ID come back, as they are not secret. Anything else is never put on screen.
  if (SETTINGS_SHOWN_NAMES.includes(name) && typeof s.value === 'string') return s.value
  const date = formatDateUI(s.updatedAt, { year: 'numeric', month: 'short', day: 'numeric' })
  const by = settingSetterName(s.updatedBy)
  return by ? t('settingsPage.setBy', { name: by, date }) : t('settingsPage.setOn', { date })
}

/** A field only where the owner can type a value: never for a Cloudflare secret, and always empty when it opens. */
function renderSettingValue(name) {
  const at = (part) => document.getElementById(`settings-${part}-${name}`)
  const s = settingRowOf(name)
  const owner = settingsIsOwner()
  const saved = s.source === 'saved'
  const typing = owner && s.source !== 'cloudflare' && (!settingIsSet(name) || settingsReplacing.has(name))
  const field = at('field')
  if (field) {
    field.hidden = !typing
    // A value never waits in a field nobody can see.
    if (!typing) field.value = ''
  }
  const replace = at('replace')
  if (replace) replace.hidden = !(owner && saved && !s.stale && !settingsReplacing.has(name))
  const clear = at('clear')
  if (clear) clear.hidden = !(owner && (saved || !!s.shadowed))
  const state = at('state')
  if (state) state.textContent = settingStateText(name, s, owner)
  // Nothing to type, nothing to save: the values are set in Cloudflare, or kept until Replace is pressed.
  for (const [id, names] of [['settings-signin-save', SETTINGS_SIGN_IN_NAMES], ['settings-google-save', SETTINGS_GOOGLE_NAMES]]) {
    const save = names.includes(name) && document.getElementById(id)
    if (save) save.hidden = names.every((other) => (document.getElementById(`settings-field-${other}`) || {}).hidden)
    // One that ran out is there all the same: a new value for it is a repair.
    if (save && names === SETTINGS_SIGN_IN_NAMES) save.disabled = typeof licenseWaits === 'function' && licenseWaits('PUT /settings/secrets/*') && names.some((other) => settingRowOf(other).source === 'none')
  }
  // Its page also says whether reports are on, and has a Save button of its own.
  if (name === 'SENTRY_DSN' && typeof renderErrorReports === 'function') renderErrorReports()
}

/** The line of single sign-on in the list of Sign-in (organization.js), and of Google with its own names. */
function ssoLineState(names = SETTINGS_SIGN_IN_NAMES) {
  const rows = names.map(settingRowOf)
  if (rows.some((s) => s.unavailable)) return [t('organization.stateUnread'), true]
  if (rows.every((s) => s.source === 'none')) return [t('organization.stateOff')]
  if (signInWayOff(names === SETTINGS_GOOGLE_NAMES ? 'google' : 'sso')) return [t('organization.stateOff')]
  return names.every(settingIsSet) ? [t('settingsPage.ssoReady')] : [t('settingsPage.ssoIncomplete'), true]
}

/** Set up, it is still not offered while single sign-on is required or goes through Google itself (src/oidc/google.ts). */
function googleLineState() {
  if (signInWayOff('google')) return [t('organization.stateOff')]
  const unused = (teamSignInSettings && teamSignInSettings.REQUIRE_SSO === 'on') || (settingRowOf('OIDC_ISSUER').value === 'https://accounts.google.com' && SETTINGS_SIGN_IN_NAMES.every(settingIsSet))
  return unused && SETTINGS_GOOGLE_NAMES.every(settingIsSet) ? [t('settingsPage.googleUnused')] : ssoLineState(SETTINGS_GOOGLE_NAMES)
}

/** Leaves nothing of the last person's Sign-in for the next one. An answer still on its way is dropped. */
function forgetSignIn() {
  passkeyLoads++
  aiAppLoads++
  tokenStatusLoads++
  accountSyncLoads++
  passkeyState = aiApps = tokenStatus = undefined
  accountSyncState = teamSignInSettings = null
  accountSyncFailed = false
  passkeyRenaming = ''
  forgetEmailCodes()
  forgetSignInWays()
  noteMyAccount(null)
  document.getElementById('profile-email').value = document.getElementById('profile-email').defaultValue = ''
  for (const id of ['settings-passkeys-list', 'settings-ai-apps-list']) document.getElementById(id).innerHTML = ''
  for (const id of ['settings-passkeys-note', 'settings-ai-apps-note', 'token-sign-in-tools-names', 'settings-sso-result']) document.getElementById(id).textContent = ''
  document.getElementById('token-sign-in').hidden = true
  document.getElementById('team-sign-in-settings').style.display = 'none'
}

function renderSettingsValues() {
  // In the list, not on a page: it goes as soon as this is not known to be the owner.
  const reset = document.getElementById('settings-key-reset')
  if (reset) reset.hidden = !(settingsIsOwner() && settingsKeyMissing)
  if (settingsStatusState !== 'ok') return
  for (const name of SETTINGS_ALL_NAMES) renderSettingValue(name)
  const owner = settingsIsOwner()
  for (const id of ['settings-signin-actions', 'settings-google-actions', 'settings-email-actions']) {
    const el = document.getElementById(id)
    if (el) el.hidden = !owner
  }
  for (const [id, way] of [['settings-signin-only-way', 'oidc'], ['settings-google-only-way', 'google']]) {
    const el = document.getElementById(id)
    el.hidden = !owner || settingsOnlyWayIn !== way
    el.textContent = el.hidden ? '' : t('settingsPage.onlyWayIn')
  }
  // The steps are about fields and buttons that somebody who only reads does not have.
  for (const id of ['settings-signin-steps', 'settings-google-steps']) document.getElementById(id).hidden = settingsIsReader()
  for (const id of ['settings-signin-readonly', 'settings-google-readonly', 'account-sync-readonly', 'settings-notify-readonly']) {
    const el = document.getElementById(id)
    if (!el) continue
    el.hidden = owner
    el.textContent = notOwnerNote()
  }
  const callback = document.getElementById('settings-callback')
  if (callback) callback.textContent = settingsCallbackUrl()
  const other = settingsWorkerCallbackUrl()
  const also = document.getElementById('settings-callback-also')
  if (also) {
    also.hidden = other === settingsCallbackUrl()
    also.textContent = also.hidden ? '' : t('settingsPage.callbackAlso', { url: other })
  }
  document.getElementById('settings-google-callback').textContent = settingsCallbackUrl(GOOGLE_CALLBACK)
  document.getElementById('settings-google-callback-other').textContent = settingsWorkerCallbackUrl(GOOGLE_CALLBACK)
  document.getElementById('settings-google-also').hidden = also ? also.hidden : true
  document.getElementById('settings-google-link').hidden = !GOOGLE_SIGN_IN || WORKER_URL !== window.location.origin || !!(settingsMe && settingsMe.signIn && googleOf(settingsMe.signIn))
  if (typeof renderEmailSettings === 'function') renderEmailSettings()
  if (typeof renderOrganization === 'function') renderOrganization()
}

/** Google comes back to an address of its own (src/oidc/flow.ts). */
const GOOGLE_CALLBACK = '/sign-in/google/callback'

const settingsOriginOf = (url) => (/^https?:\/\/[^/]+/i.exec(url || '') || [''])[0].toLowerCase()

/**
 * Where the provider sends people back. src/oidc/flow.ts builds it from the origin the sign-in started on, and the
 * sign-in screen starts it on the page's own origin (auth.js), so that is the one to add.
 */
function settingsCallbackUrl(path = '/sign-in/callback') {
  return `${settingsOriginOf(window.location.origin)}${path}`
}

/** The Worker this dashboard talks to, when it is another address: invite links start a sign-in there. */
function settingsWorkerCallbackUrl(path = '/sign-in/callback') {
  return `${settingsOriginOf(WORKER_URL || window.location.origin)}${path}`
}

/** "Copied" only once the browser says so; a refused write leaves the value on screen to copy by hand. */
async function settingsCopy(text, btnId) {
  if (!navigator.clipboard) return
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    showToast(t('settingsPage.copyFailed'))
    return
  }
  const btn = document.getElementById(btnId)
  if (!btn) return
  btn.textContent = t('team.copied')
  setTimeout(() => {
    btn.textContent = t('team.copy')
  }, 1500)
}

function copySettingsCallback() {
  return settingsCopy(settingsCallbackUrl(), 'settings-callback-copy')
}

function copyGoogleCallback(other = false) {
  return other
    ? settingsCopy(settingsWorkerCallbackUrl(GOOGLE_CALLBACK), 'settings-google-copy-other')
    : settingsCopy(settingsCallbackUrl(GOOGLE_CALLBACK), 'settings-google-copy')
}

function replaceSettingValue(name) {
  if (!settingsIsOwner()) return
  settingsReplacing.add(name)
  renderSettingValue(name)
  const field = document.getElementById(`settings-field-${name}`)
  if (field && typeof field.focus === 'function') field.focus()
}

const settingLabel = (name) =>
  ({
    OIDC_ISSUER: t('settingsPage.issuer'),
    OIDC_CLIENT_ID: t('settingsPage.clientId'),
    OIDC_CLIENT_SECRET: t('settingsPage.clientSecret'),
    GOOGLE_CLIENT_ID: t('settingsPage.clientId'),
    GOOGLE_CLIENT_SECRET: t('settingsPage.clientSecret'),
    RESEND_API_KEY: t('settingsPage.resendKey'),
    SMTP2GO_API_KEY: t('settingsPage.smtp2goKey'),
    SENTRY_DSN: t('organization.dsn'),
  })[name] || name

const settingsHttps = (value) => {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Saves every open field of `names` that has text, one at a time: the first save makes the settings key, and a
 * second one made alongside it is refused (src/settings/secrets.ts). Everything is checked before anything is
 * sent, so a half-filled sign-in is never saved, because a partial sign-in pauses tool approvals on the Worker.
 * A field whose save failed keeps its text, to try again; a saved one is emptied. True when nothing failed.
 * `given`: [name, value] pairs read before the caller's own first wait, used instead of the fields.
 */
async function saveSettingValues(names, errorId, given) {
  const say = (message) => {
    const el = document.getElementById(errorId)
    if (!el) return
    el.textContent = message
    el.hidden = !message
  }
  say('')
  if (!settingsIsOwner()) return false
  const fieldOf = (name) => document.getElementById(`settings-field-${name}`)
  const open = given ? [] : names.filter((name) => fieldOf(name) && !fieldOf(name).hidden)
  const typed = given || open.map((name) => [name, (fieldOf(name).value || '').trim()]).filter(([, value]) => value)
  if (open.some((name) => !settingIsSet(name) && !typed.some(([n]) => n === name))) {
    say(t('settingsPage.fillAll'))
    return false
  }
  if (!typed.length) {
    say(t('settingsPage.typeFirst'))
    return false
  }
  const issuer = typed.find(([name]) => name === 'OIDC_ISSUER')
  if (issuer && !settingsHttps(issuer[1])) {
    say(t('settingsPage.issuerHttps'))
    return false
  }
  const same = orgSamePerson()
  const failed = []
  // The issuer last: a new one ends every session, the owner's own too, so on a session the others would be refused after it.
  const ordered = [...typed.filter(([name]) => name !== 'OIDC_ISSUER'), ...(issuer ? [issuer] : [])]
  for (const [name, value] of ordered) {
    let res = null
    let data = null
    try {
      res = await fetch(`${WORKER_URL}/settings/secrets/${encodeURIComponent(name)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
        body: JSON.stringify({ value }),
      })
      data = await res.json().catch(() => null)
    } catch {}
    // Nor is the rest sent: it would go out in the name of whoever is here now.
    if (!same()) return false
    if (res && res.ok && data && data.ok) {
      settingsStatusFromWrite(data)
      settingsReplacing.delete(name)
      if (fieldOf(name)) fieldOf(name).value = ''
    } else {
      failed.push([name, (data && signInRefusal(data.code, data.error)) || t('team.actionFailed')])
    }
  }
  renderSettingsBadges()
  if (typed.some(([name]) => !failed.some(([n]) => n === name))) await settingsSignInChanged(names)
  if (!same()) return false
  if (!failed.length) {
    if (typed.length) showToast(t('settingsPanel.saved'))
    return true
  }
  // A secret never waits in a field after a failed save; the issuer and client ID stay, to try again.
  for (const [name] of failed) if (!SETTINGS_SHOWN_NAMES.includes(name) && fieldOf(name)) fieldOf(name).value = ''
  const lines = [t('settingsPage.notSaved', { names: failed.map(([name]) => settingLabel(name)).join(', '), error: failed[0][1] })]
  if (failed.length < typed.length) lines.push(t('settingsPage.othersSaved'))
  // Some of the three but not all: the Worker treats sign-in as intended and pauses token approvals.
  const signIn = SETTINGS_SIGN_IN_NAMES.filter((name) => names.includes(name))
  if (signIn.length && signIn.some(settingIsSet) && !signIn.every(settingIsSet)) lines.push(TOKEN_SIGN_IN ? t('settingsPage.signInIncomplete') : t('settingsPage.signInIncompleteNoTokens'))
  say(lines.join(' '))
  return false
}

/** Enter in a field saves its group, as the form it is no longer in would have. */
function settingsEnterSaves(event, save) {
  if (event.key !== 'Enter' || event.isComposing) return
  event.preventDefault()
  save()
}

/** Every value typed and not saved: on close, and when another section is shown. */
function forgetTypedSettings() {
  if (typeof closeOrganization === 'function') closeOrganization()
  if (typeof closeFamily === 'function') closeFamily()
  settingsReplacing.clear()
  for (const name of SETTINGS_ALL_NAMES) {
    const field = document.getElementById(`settings-field-${name}`)
    if (field) field.value = ''
  }
  const from = document.getElementById('email-from')
  if (from && typeof emailSettings !== 'undefined') from.value = emailSettings.from
  renderSettingsValues()
}

function saveSignInSetup() {
  if (document.getElementById('settings-signin-save').disabled) return // Enter in a field comes here too.
  return saveSettingValues(SETTINGS_SIGN_IN_NAMES, 'settings-signin-error')
}

function saveGoogleSetup() {
  return saveSettingValues(SETTINGS_GOOGLE_NAMES, 'settings-google-error')
}

/**
 * Whether single sign-on or Google is set up is known from the roster (team.js), which the sign-in rules and their
 * "required but not set up" warning read. A sign-in value saved or cleared can change it, so the roster is read again.
 */
async function settingsSignInChanged(names) {
  if (!names.some((name) => SETTINGS_SIGN_IN_NAMES.includes(name) || SETTINGS_GOOGLE_NAMES.includes(name)) || typeof loadTeam !== 'function') return
  // The switches and the domains of Google come with it, too.
  await Promise.all([loadTeam(), loadSignInWays()])
  // The button to link a Google account follows from it.
  renderSettingsValues()
}

function settingClearBody(name) {
  // Under a Cloudflare secret, only the unused copy goes; nothing stops.
  if (settingRowOf(name).source === 'cloudflare') return t('settingsPage.clearShadowedBody')
  // Without all three, sign-in is off and every session ends (src/routes/settings.ts).
  if (SETTINGS_SIGN_IN_NAMES.includes(name)) return TOKEN_SIGN_IN ? t('settingsPage.clearSignInBody') : t('settingsPage.clearSignInBodyNoTokens')
  if (SETTINGS_GOOGLE_NAMES.includes(name)) return t('settingsPage.clearGoogleBody')
  return t('settingsPage.clearBody')
}

function clearSettingValue(name) {
  if (!settingsIsOwner()) return
  openDangerConfirm({
    title: t('settingsPage.clearTitle', { name: settingLabel(name) }),
    body: settingClearBody(name),
    confirmLabel: t('settingsPage.clear'),
    onConfirm: async (_checked, done) => {
      const same = orgSamePerson()
      try {
        const res = await fetch(`${WORKER_URL}/settings/secrets/${encodeURIComponent(name)}`, { method: 'DELETE', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
        const data = await res.json().catch(() => null)
        if (!same()) return done()
        if (!res.ok || !data || !data.ok) throw new Error((data && signInRefusal(data.code, data.error)) || t('team.actionFailed'))
        settingsStatusFromWrite(data)
        settingsReplacing.delete(name)
        showToast(t('settingsPage.cleared'))
        await settingsSignInChanged([name])
      } catch (e) {
        if (!same()) return done()
        showToast(e.message || t('team.actionFailed'))
      }
      done()
      renderSettingsBadges()
    },
  })
}

/** Only when the recorded key cannot be read: a new one, after which every saved value is entered again. */
function resetSettingsKeys() {
  if (!settingsIsOwner() || !settingsKeyMissing) return
  openDangerConfirm({
    title: t('settingsPage.keyResetTitle'),
    body: t('settingsPage.keyResetBody'),
    confirmLabel: t('settingsPage.keyReset'),
    onConfirm: async (_checked, done) => {
      const same = orgSamePerson()
      try {
        const res = await fetch(`${WORKER_URL}/settings/secrets/reset-key`, { method: 'POST', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
        const data = await res.json().catch(() => null)
        if (!same()) return done()
        if (!res.ok || !data || !data.ok) throw new Error((data && signInRefusal(data.code, data.error)) || t('team.actionFailed'))
        settingsStatusFromWrite(data)
        showToast(t('settingsPage.keyResetDone'))
      } catch (e) {
        if (!same()) return done()
        showToast(e.message || t('team.actionFailed'))
      }
      done()
      renderSettingsBadges()
    },
  })
}

/** Discovery against the issuer in use. The Worker's own words, as text. */
async function testSignInSetup() {
  const out = document.getElementById('settings-sso-result')
  const btn = document.getElementById('settings-sso-test')
  const same = orgSamePerson()
  if (btn) btn.disabled = true
  if (out) out.textContent = ''
  let data = null
  try {
    const res = await fetch(`${WORKER_URL}/settings/sso/test`, { method: 'POST', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    data = await res.json().catch(() => null)
  } catch {}
  if (out && same()) out.textContent = data && data.ok ? t('settingsPage.ssoTestOk') : (data && data.error) || t('team.actionFailed')
  if (btn) btn.disabled = false
}

// ── Lockers, Activity ────────────────────────────────────────────

function renderSettingsTeams() {
  forgetLockerPage()
  if (typeof openLockerSettings === 'function') void openLockerSettings()
}

function settingsLeaveForTeam() {
  closeSettings({ restoreFocus: false })
  switchTab('team')
}

// ── Backup: the export tokens a git backup uses ───────────────────────────
//
// GET, POST /export-tokens and POST /export-tokens/revoke all require an admin
// (src/routes/export-tokens.ts), and the list only answers an admin. So the
// list answering is the gate: making and revoking show only then. An admin
// can only name teams they are on (assertOnTeam), which is teamWorkspaces.

/** Same cap as src/lib/export-tokens.ts MAX_TOKEN_NAME_LENGTH. */
const BACKUP_TOKEN_NAME_MAX = 60

let backupTokens = []
/** The list has answered, which it does only for an admin. */
let backupTokensMine = false
let backupTokensFailed = false
/** Bumped when the page passes to somebody else: an answer for the last person is dropped. */
let backupPerson = 0
let backupTokenShown = ''
/** A token being made: Create stays off until it answers, whatever closes meanwhile. */
let backupTokenCreating = false
/** Bumped whenever the reveal is closed, so an answer for a Backup view that was left is not shown in a later one. */
let backupView = 0

function backupTokenRow(token) {
  const teams = (token.teams || []).map((team) => placeName(team) || team.id).join(', ')
  const when = token.revokedAt
    ? t('settingsPage.tokenRevoked')
    : token.lastUsedAt
      ? t('settingsPage.tokenUsed', { date: formatDateUI(token.lastUsedAt, { year: 'numeric', month: 'short', day: 'numeric' }) })
      : t('settingsPage.tokenNeverUsed')
  const revoke = token.revokedAt
    ? ''
    : `<button class="digest-btn danger" type="button" data-onclick="revokeBackupToken('${escAttr(token.id)}')">${escHtml(t('settingsPage.tokenRevoke'))}</button>`
  return `<div class="team-open-row"><i class="ti ti-key"></i><span>${escHtml(token.name)}<span class="digest-note settings-token-meta">${escHtml(teams)} · ${escHtml(when)}</span></span>${revoke}</div>`
}

/** The shared lockers a key can be made for: one that is off is refused. */
function lockersForKeys() {
  return typeof teamWorkspaces === 'undefined' ? [] : teamWorkspaces.filter((team) => (lockerById(team.id) || {}).open !== false)
}

function renderBackupTeams() {
  const box = document.getElementById('settings-backup-teams')
  if (!box) return
  const teams = lockersForKeys()
  box.innerHTML = teams.length
    ? teams
        .map((team) => `<label class="team-open-row"><input type="checkbox" value="${escAttr(team.id)}"${teams.length === 1 ? ' checked' : ''} /><span>${escHtml(lockerName(team.id))}</span></label>`)
        .join('')
    : `<p class="digest-note">${escHtml(t('settingsPage.teamsNone'))}</p>`
}

/** Nothing of the last person's tokens and keys stays for the next one. */
function forgetBackup() {
  backupPerson++
  backupTokens = []
  scriptKeys = []
  backupTokensMine = backupTokensFailed = scriptKeysCanChange = scriptKeysFailed = false
  for (const id of ['settings-backup-tokens', 'settings-backup-teams', 'settings-keys-list', 'settings-keys-locker']) document.getElementById(id).innerHTML = ''
  closeBackupToken()
  closeScriptKey()
}

/** The form shows only after its button, and the button not over a token that is still to be copied. */
function showBackupForm(open) {
  document.getElementById('settings-backup-new').hidden = !open || !backupTokensMine
  document.getElementById('settings-backup-open').hidden = open || !backupTokensMine || !!backupTokenShown
}

function openBackupForm() {
  setBackupError('')
  renderBackupTeams()
  showBackupForm(true)
  document.getElementById('settings-backup-name').focus()
}

/** Cancel, and Done under a new token. A token still being made is dropped, as when the page is left. */
function cancelBackupForm() {
  closeBackupToken()
  document.getElementById('settings-backup-open').focus()
}

function setBackupError(message) {
  const el = document.getElementById('settings-backup-error')
  if (!el) return
  el.textContent = message || ''
  el.hidden = !message
}

async function loadBackupTokens() {
  const address = document.getElementById('settings-backup-address')
  if (address) address.textContent = WORKER_URL
  const box = document.getElementById('settings-backup-tokens')
  if (!box) return
  const person = backupPerson
  let res = null
  let data = null
  try {
    res = roleOnlyReads() ? { status: 403 } : await fetch(`${WORKER_URL}/export-tokens`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    if (res.json) data = await res.json()
  } catch {}
  if (person !== backupPerson) return
  const admin = !!(res && res.ok && data && Array.isArray(data.tokens))
  backupTokensMine = admin
  showBackupForm(!document.getElementById('settings-backup-new').hidden)
  backupTokens = admin ? data.tokens : []
  backupTokensFailed = !admin && !(res && (res.status === 403 || res.status === 404))
  if (res && (res.status === 403 || res.status === 404)) {
    box.innerHTML = `<p class="digest-note">${escHtml(t('settingsPage.backupAdminOnly'))}</p>`
  } else if (!admin) {
    box.innerHTML = `<p class="digest-note">${escHtml(t('settingsPage.backupFailed'))}</p>`
  } else if (!backupTokens.length) {
    box.innerHTML = `<p class="digest-note">${escHtml(t('settingsPage.backupNone'))}</p>`
  } else {
    box.innerHTML = backupTokens.map(backupTokenRow).join('')
  }
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** Only what is known: when a copy was last fetched, not that it arrived anywhere. */
function backupTokensLineState() {
  if (backupTokensFailed) return [t('organization.stateUnread'), true]
  const live = backupTokens.filter((token) => !token.revokedAt)
  const used = Math.max(0, ...live.map((token) => token.lastUsedAt || 0))
  if (used) return [t('settingsPage.tokenUsed', { date: formatDateUI(used, { month: 'short', day: 'numeric' }) })]
  return [live.length ? t('settingsPage.tokenNeverUsed') : backupTokensMine ? t('organization.stateOff') : '']
}

async function createBackupToken() {
  const nameEl = document.getElementById('settings-backup-name')
  const name = (nameEl?.value || '').trim()
  const box = document.getElementById('settings-backup-teams')
  const teams = [...(box?.querySelectorAll('input[type="checkbox"]') || [])].filter((c) => c.checked).map((c) => c.value)
  // One at a time: a second token would replace the first before it was copied.
  if (backupTokenShown || backupTokenCreating) return
  if (!name) return setBackupError(t('settingsPage.tokenNameNeeded'))
  if (!teams.length) return setBackupError(t('settingsPage.tokenTeamNeeded'))
  const btn = document.getElementById('settings-backup-create')
  if (btn) btn.disabled = true
  backupTokenCreating = true
  const view = backupView
  const same = orgSamePerson()
  try {
    const res = await fetch(`${WORKER_URL}/export-tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ name: name.slice(0, BACKUP_TOKEN_NAME_MAX), teams }),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data || !data.ok || !data.token) throw new Error((data && data.error) || t('team.actionFailed'))
    if (!same()) return // Only its owner can end it, and finds it in the list. Nobody saw the token.
    if (view !== backupView) {
      // Backup was left before it answered: nobody saw the token, so it is revoked rather than left working.
      await dropBackupToken(data.id)
      return
    }
    setBackupError('')
    if (nameEl) nameEl.value = ''
    showBackupToken(data.token, data.name)
    await loadBackupTokens()
  } catch (e) {
    if (view === backupView) setBackupError(e.message || t('team.actionFailed'))
    else if (same()) showToast(e.message || t('team.actionFailed'))
  } finally {
    backupTokenCreating = false
    if (btn) btn.disabled = !!backupTokenShown
  }
}

async function dropBackupToken(id) {
  if (!id) return
  try {
    await fetch(`${WORKER_URL}/export-tokens/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ id }),
    })
  } catch {}
}

/** Shown once, like the Team screen's sign-in token (#team-token-reveal): only its hash is stored. */
function showBackupToken(token, name) {
  backupTokenShown = token
  const wrap = document.getElementById('settings-backup-reveal')
  if (!wrap) return
  const value = document.getElementById('settings-backup-value')
  if (value) value.textContent = token
  const forEl = document.getElementById('settings-backup-for')
  if (forEl) forEl.textContent = name || ''
  const copy = document.getElementById('settings-backup-copy')
  if (copy) copy.textContent = t('team.copy')
  wrap.hidden = false
  const create = document.getElementById('settings-backup-create')
  if (create) create.disabled = true
  const status = document.getElementById('settings-backup-status')
  if (status) status.textContent = t('team.tokenReady')
  showBackupForm(false)
  const heading = typeof wrap.querySelector === 'function' ? wrap.querySelector('h2') : null
  if (heading && typeof heading.focus === 'function') heading.focus()
}

function copyBackupToken() {
  if (!backupTokenShown) return
  return settingsCopy(backupTokenShown, 'settings-backup-copy')
}

/** The daily copy's steps ask for this address. */
function copyBackupAddress() {
  return settingsCopy(WORKER_URL, 'settings-backup-address-copy')
}

function closeBackupToken() {
  backupView++
  backupTokenShown = ''
  const value = document.getElementById('settings-backup-value')
  if (value) value.textContent = ''
  const wrap = document.getElementById('settings-backup-reveal')
  if (wrap) wrap.hidden = true
  const create = document.getElementById('settings-backup-create')
  if (create) create.disabled = backupTokenCreating
  document.getElementById('settings-backup-name').value = ''
  showBackupForm(false)
}

function revokeBackupToken(id) {
  const token = backupTokens.find((x) => x.id === id)
  if (!token) return
  openDangerConfirm({
    title: t('settingsPage.tokenRevokeTitle'),
    body: t('settingsPage.tokenRevokeBody', { name: token.name }),
    confirmLabel: t('settingsPage.tokenRevoke'),
    onConfirm: async (_checked, done) => {
      const same = orgSamePerson()
      try {
        const res = await fetch(`${WORKER_URL}/export-tokens/revoke`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
          body: JSON.stringify({ id }),
        })
        const data = await res.json().catch(() => null)
        if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || t('team.actionFailed'))
        if (same()) showToast(t('settingsPage.tokenRevoked'))
      } catch (e) {
        if (same()) showToast(e.message || t('team.actionFailed'))
      }
      done()
      if (!same()) return
      await loadBackupTokens()
    },
  })
}

// ── Keys for scripts ──────────────────────────────────────────────────────
//
// src/routes/script-keys.ts. Everyone has their own; an admin also sees other people's and can switch them off.
// `can_change` is false for someone who came in with a token: making a key needs a passkey or single sign-on.

let scriptKeys = []
let scriptKeysCanChange = false
let scriptKeysFailed = false
let scriptKeyShown = ''
let scriptKeyCreating = false
/** As backupView: a key that answers after its view was left is switched off, unseen. */
let scriptKeyView = 0

function scriptKeyScopeLabel(scope) {
  if (scope === 'read') return t('settingsPage.keyRead')
  if (scope === 'write') return t('settingsPage.keyWrite')
  if (scope === 'delete') return t('settingsPage.keyDelete')
  return t('settingsPage.keyExport')
}

function scriptKeyRequest(path, body) {
  return fetch(`${WORKER_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
    body: JSON.stringify(body),
  })
}

function scriptKeyRow(key) {
  const day = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })
  const live = !key.revokedAt && key.expiresAt > Date.now()
  const where =
    key.locker === 'personal'
      ? t('settingsPage.keyPersonal')
      : key.locker === 'all'
        ? t('settingsPage.keyAll')
        : placeName({ id: key.teamId, name: key.team }) || t('settingsPage.keyOtherTeam')
  const about = [
    ...(key.mine ? [] : [key.owner]),
    key.scopes.map(scriptKeyScopeLabel).join(', '),
    where,
  ]
  const when = [
    t('settingsPage.keyMade', { date: day(key.createdAt) }),
    key.lastUsedAt ? t('settingsPage.tokenUsed', { date: day(key.lastUsedAt) }) : t('settingsPage.tokenNeverUsed'),
    key.revokedAt
      ? t('settingsPage.keyOff')
      : live
        ? t('settingsPage.keyEnds', { date: day(key.expiresAt) })
        : t('settingsPage.keyEnded', { date: day(key.expiresAt) }),
  ]
  const off =
    live && scriptKeysCanChange
      ? `<button class="digest-btn danger" type="button" aria-label="${escAttr(t('settingsPage.keySwitchOffNamed', { name: key.name }))}" data-onclick="switchOffScriptKey('${escAttr(key.id)}')">${escHtml(t('settingsPage.keySwitchOff'))}</button>`
      : ''
  const line = (parts) => `<span class="digest-note settings-token-meta">${escHtml(parts.filter(Boolean).join(' · '))}</span>`
  return `<div class="team-open-row"><i class="ti ti-key"></i><span>${escHtml(key.name)}${line(about)}${line(when)}</span>${off}</div>`
}

/** As showBackupForm. */
function showScriptKeyForm(open) {
  document.getElementById('settings-keys-new').hidden = !open || !scriptKeysCanChange
  document.getElementById('settings-keys-open').hidden = open || !scriptKeysCanChange || !!scriptKeyShown
}

function openScriptKeyForm() {
  setScriptKeyError('')
  renderScriptKeyLockers()
  showScriptKeyForm(true)
  document.getElementById('settings-keys-name').focus()
}

/** As cancelBackupForm. */
function cancelScriptKeyForm() {
  closeScriptKey()
  document.getElementById('settings-keys-open').focus()
}

/** Those of other people too for an admin, as in the list on the page. */
function scriptKeysLineState() {
  if (scriptKeysFailed) return [t('organization.stateUnread'), true]
  const live = scriptKeys.filter((key) => !key.revokedAt && key.expiresAt > Date.now()).length
  return [live ? tPlural('settingsPage.keysLive', live) : '']
}

function setScriptKeyError(message) {
  const el = document.getElementById('settings-keys-error')
  if (!el) return
  el.textContent = message || ''
  el.hidden = !message
}

function renderScriptKeyLockers() {
  const select = document.getElementById('settings-keys-locker')
  if (!select) return
  const teams = lockersForKeys()
  const option = (value, label) => `<option value="${escAttr(value)}">${escHtml(label)}</option>`
  select.innerHTML = [
    option('personal', t('settingsPage.keyPersonal')),
    ...teams.map((team) => option(team.id, lockerName(team.id))),
    ...(teams.length ? [option('all', t('settingsPage.keyAll'))] : []),
  ].join('')
}

async function loadScriptKeys() {
  const box = document.getElementById('settings-keys-list')
  if (!box) return
  const person = backupPerson
  let data = null
  try {
    const res = await fetch(`${WORKER_URL}/script-keys`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    if (res.ok) data = await res.json()
  } catch {}
  if (person !== backupPerson) return
  const loaded = !!(data && Array.isArray(data.keys))
  scriptKeys = loaded ? data.keys : []
  scriptKeysCanChange = loaded && data.can_change === true
  scriptKeysFailed = !loaded
  showScriptKeyForm(!document.getElementById('settings-keys-new').hidden)
  const signIn = document.getElementById('settings-keys-sign-in')
  if (signIn) signIn.hidden = !loaded || scriptKeysCanChange
  box.innerHTML = scriptKeys.length
    ? scriptKeys.map(scriptKeyRow).join('')
    : `<p class="digest-note">${escHtml(loaded ? t('settingsPage.keysNone') : t('settingsPage.keysFailed'))}</p>`
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

async function createScriptKey() {
  // One at a time: a second key would replace the first before it was copied.
  if (scriptKeyShown || scriptKeyCreating) return
  const name = (document.getElementById('settings-keys-name')?.value || '').trim()
  const box = document.getElementById('settings-keys-scopes')
  const scopes = [...(box?.querySelectorAll('input[type="checkbox"]') || [])].filter((c) => c.checked).map((c) => c.value)
  if (!name) return setScriptKeyError(t('settingsPage.keyNameNeeded'))
  if (!scopes.length) return setScriptKeyError(t('settingsPage.keyScopeNeeded'))
  const btn = document.getElementById('settings-keys-create')
  if (btn) btn.disabled = true
  scriptKeyCreating = true
  const view = scriptKeyView
  const same = orgSamePerson()
  try {
    const res = await scriptKeyRequest('/script-keys', {
      name,
      scopes,
      locker: document.getElementById('settings-keys-locker')?.value || 'personal',
      days: Number(document.getElementById('settings-keys-days')?.value) || 90,
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data || !data.ok || !data.key) throw new Error((data && data.error) || t('team.actionFailed'))
    if (!same()) return // As with a backup token.
    if (view !== scriptKeyView) {
      const off = await scriptKeyRequest('/script-keys/revoke', { id: data.id }).catch(() => null)
      if (!off?.ok && same()) showToast(t('settingsPage.keyLeftOn', { name: data.name }))
      return
    }
    setScriptKeyError('')
    showScriptKey(data.key, data.name)
    await loadScriptKeys()
  } catch (e) {
    if (view === scriptKeyView) setScriptKeyError(e.message || t('team.actionFailed'))
    else if (same()) showToast(e.message || t('team.actionFailed'))
  } finally {
    scriptKeyCreating = false
    if (btn) btn.disabled = !!scriptKeyShown
  }
}

function showScriptKey(key, name) {
  scriptKeyShown = key
  const wrap = document.getElementById('settings-keys-reveal')
  if (!wrap) return
  document.getElementById('settings-keys-value').textContent = key
  document.getElementById('settings-keys-for').textContent = name || ''
  document.getElementById('settings-keys-copy').textContent = t('team.copy')
  wrap.hidden = false
  document.getElementById('settings-keys-status').textContent = t('settingsPage.keyReady')
  showScriptKeyForm(false)
  const heading = typeof wrap.querySelector === 'function' ? wrap.querySelector('h2') : null
  if (heading && typeof heading.focus === 'function') heading.focus()
}

function copyScriptKey() {
  if (!scriptKeyShown) return
  return settingsCopy(scriptKeyShown, 'settings-keys-copy')
}

function closeScriptKey() {
  scriptKeyView++
  scriptKeyShown = ''
  const value = document.getElementById('settings-keys-value')
  if (value) value.textContent = ''
  const wrap = document.getElementById('settings-keys-reveal')
  if (wrap) wrap.hidden = true
  const create = document.getElementById('settings-keys-create')
  if (create) create.disabled = scriptKeyCreating
  // Back to the least a key can do, so the next one does not start with more.
  const form = document.getElementById('settings-keys-new')
  if (typeof form.reset === 'function') form.reset()
  showScriptKeyForm(false)
}

function switchOffScriptKey(id) {
  const key = scriptKeys.find((x) => x.id === id)
  if (!key) return
  openDangerConfirm({
    title: t('settingsPage.keyOffTitle'),
    body: t('settingsPage.keyOffBody', { name: key.name }),
    confirmLabel: t('settingsPage.keySwitchOff'),
    onConfirm: async (_checked, done) => {
      const same = orgSamePerson()
      try {
        const res = await scriptKeyRequest('/script-keys/revoke', { id })
        const data = await res.json().catch(() => null)
        if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || t('team.actionFailed'))
        if (same()) showToast(t('settingsPage.keyOff'))
      } catch (e) {
        if (same()) showToast(e.message || t('team.actionFailed'))
      }
      done()
      if (!same()) return
      await loadScriptKeys()
    },
  })
}

// ── Deep links: #settings, #settings/<section> and #settings/<section>/<page> 

/** On load (auth.js showApp) and when an open page is sent to one. */
async function handleSettingsLink() {
  const m = /^#settings(?:\/([a-z-]+)(?:\/([a-z-]+))?)?$/.exec(window.location.hash || '')
  if (!m || !AUTH_TOKEN) return
  history.replaceState(null, '', window.location.pathname + window.location.search)
  await openSettings(m[1], m[2])
}
window.addEventListener?.('hashchange', handleSettingsLink)
