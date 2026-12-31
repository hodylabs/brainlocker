// Who uses this Brain Locker, and the license of a company: the page Settings > General > License (one of ORG_PAGES in
// organization.js), the line and the question above the tiles on Home, and the notes beside what waits for either.
// The Worker decides everything (GET and PUT /license, src/license/). A family, and whoever never chose, get no word of a
// license here. A license text is written by somebody else: what it says goes into the page as text only.

/** The browser keeps the day the reminder was closed, so it is back the next day. */
const LICENSE_LINE_KEY = 'bl-license-line-closed'

/** The Worker's answer to GET /license. null: not read, or not for this person. */
let license = null
/** What the check said about the text in the field: { text, license }. */
let licenseChecked = null
let licenseBusy = false
/** One at a time with licenseBusy: each answer holds the whole license, and an older one must not come last. */
let licenseSwitching = false

/** What this answer shows to this person. Who uses it is looked at first: only a company hears of a license. */
function licenseShows(answer, owner) {
  const { usedBy, state } = answer || {}
  if (usedBy === 'company') return { page: true, line: state === 'reminder' || state === 'frozen' ? state : '', question: false }
  const waits = usedBy === 'unsaid' && (state === 'reminder' || state === 'frozen')
  return { page: false, line: waits && !owner && state === 'frozen' ? 'unsaid' : '', question: waits && owner }
}

/** From the list of people: Home asks before Settings knows who this is. */
const licenseOwnerHere = () => !!teamYouId && teamYouId === teamOwnerId
const licensePageHere = () => licenseShows(license, false).page
const licenseDay = (day) => formatDateUTC(day, { year: 'numeric', month: 'long', day: 'numeric' })
const licenseShort = (id) => (id && id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id || '')

function licenseKind({ kind, until }) {
  if (!until) return t('license.lifetime')
  return kind === 'trial' ? t('license.trial', { date: licenseDay(until) }) : t('license.yearly', { date: licenseDay(until) })
}

function licenseLineState() {
  if (!license) return ['']
  if (license.state === 'licensed') return [t('license.lineLicensed')]
  if (license.state === 'reminder') return [tPlural('license.lineDays', license.daysLeft), true]
  return license.state === 'frozen' ? [t('license.lineNeeded'), true] : [t('license.lineFree')]
}

/** What a company without a license reads, on the page and on Home. */
function licenseNeededText() {
  const { state, daysLeft, license: own } = license
  const ended = own && own.ended && !own.elsewhere ? `${t('license.endedOn', { date: licenseDay(own.until) })} ` : ''
  return ended + (state === 'reminder' ? tPlural('license.reminder', daysLeft) : t('license.frozen'))
}

/** `known` is called once it is known whether this person has the page. */
async function loadLicense(known = () => {}) {
  const r = await orgRead('/license')
  if (!r) return
  if (r.ok) license = r.data
  // Not an admin any more, or a Worker without it. When it could not be read, what was known stays.
  else if (r.status === 403 || r.status === 404) license = null
  renderLicense()
  known()
}

function renderLicense() {
  renderLicensePage()
  renderLicenseHome()
  renderLicenseNotes()
  renderOrgLists()
}

function renderLicensePage() {
  const here = licensePageHere()
  const own = here && license.license
  const needed = here && (license.state === 'reminder' || license.state === 'frozen')
  const state = orgAt('license-state')
  state.className = `digest-note${needed ? ' org-warn' : ''}`
  state.textContent = !here ? '' : license.state === 'licensed' ? t('license.licensedTo', { company: own.to })
    : needed ? licenseNeededText() : t('license.free', { max: license.freeBelow, n: license.people })
  const detail = !own ? '' : own.elsewhere ? t('license.elsewhere', { other: licenseShort(own.for), here: licenseShort(license.deployment) })
    : own.ended ? '' : licenseKind(own)
  orgAt('license-detail').textContent = detail
  orgAt('license-detail').hidden = !detail
  orgAt('license-clock').hidden = !(here && license.clockWrong)
  orgAt('license-deployment').textContent = (here && license.deployment) || ''
  orgAt('license-buy').href = `https://buy.brainlocker.dev/${here && license.deployment ? `?deployment=${encodeURIComponent(license.deployment)}` : ''}`
  // Not beside one that is paid, so that nobody buys a second one. A trial is followed by one.
  orgAt('license-buy').hidden = here && license.state === 'licensed' && own.kind !== 'trial'
  renderLicenseRenew(own)
  const checked = licenseChecked && licenseChecked.license
  orgAt('license-checked').hidden = !checked
  orgAt('license-check-row').hidden = !!checked
  orgAt('license-checked-to').textContent = checked ? t('license.licensedTo', { company: checked.to }) : ''
  orgAt('license-checked-kind').textContent = checked ? licenseKind(checked) : ''
  for (const id of ['license-check', 'license-use', 'license-cancel']) orgAt(id).disabled = licenseBusy || licenseSwitching
}

/** Only a yearly license for this deployment has a next one, also for a while after it ended. */
function renderLicenseRenew(own) {
  const renew = own && license.renew
  const date = renew ? licenseDay(renew.at) : ''
  const last = renew ? { none: t('license.renewNone', { date }), renewed: t('license.renewRenewed', { date }), failed: t('license.renewFailed', { date }) }[renew.result] : ''
  orgAt('license-renew').hidden = !own || own.kind !== 'yearly' || own.elsewhere
  orgAt('license-renew-on').checked = !!renew
  orgAt('license-renew-on').disabled = licenseBusy || licenseSwitching
  orgAt('license-renew-last').textContent = last || ''
  orgAt('license-renew-last').hidden = !last
}

async function switchLicenseRenew(on) {
  if (licenseBusy || licenseSwitching) return
  const view = orgView
  orgError('license-renew-error', '')
  licenseSwitching = true
  renderLicensePage()
  const r = await orgSave('PUT', '/license', { renew: on })
  if (!r) return
  licenseSwitching = false
  if (r.ok) license = r.data
  renderLicense()
  if (view !== orgView) return
  if (!r.ok) orgError('license-renew-error', r.error)
  else showToast(r.data.logged === false ? t('signInMethods.notLogged') : t('settingsPanel.saved'))
  orgFocus('license-renew-on')
}

function licenseClosedToday() {
  try { return localStorage.getItem(LICENSE_LINE_KEY) === new Date().toDateString() } catch { return false }
}

function renderLicenseHome() {
  const { line, question } = licenseShows(license, licenseOwnerHere())
  orgAt('license-line').hidden = !line || (line === 'reminder' && licenseClosedToday())
  orgAt('license-line-text').textContent = !line ? '' : line === 'unsaid' ? t('license.ownerFirst') : licenseNeededText()
  orgAt('license-line-open').hidden = line === 'unsaid'
  orgAt('license-line-close').hidden = line !== 'reminder'
  orgAt('who-uses').hidden = !question
  orgAt('who-uses-waits').hidden = !(question && license.state === 'frozen')
}

/** Whether adding a person is refused now, as the Worker said last. */
const addingWaits = () => !!license && license.state === 'frozen'

/** Whether something new through this route is refused now. The Worker's own list (src/license/freeze.ts); whether it would be something new, each page knows. */
const licenseWaits = (route) => !!license && (license.waits || []).includes(route)
/** Somebody who waited can come in now. Not while the answer is unread, or not for this person: then nobody knows. */
const mayLetIn = (m) => m.waitsForLicense && !!license && !addingWaits()

/** What the pages were last drawn with. */
const licenseKey = () => JSON.stringify([!!license, license?.waits])
let licenseDrawn = licenseKey()
/** Their own answers may have come before this one, so what waits is drawn again, but only when that changed: a menu may be open. */
function renderWhatWaits() {
  if (licenseKey() === licenseDrawn) return
  licenseDrawn = licenseKey()
  for (const draw of [renderSettingsValues, renderAccountSync, renderSyncGroups, renderSiem, renderAppRules, renderNetworks, renderRetention, renderLeavers, renderPeople]) draw()
}

/** Beside the buttons that wait, and on the pages of features for companies. The Worker refuses by itself, so these only explain. */
function renderLicenseNotes() {
  const { usedBy, state } = license || {}
  const add = orgAt('team-add-license')
  add.hidden = !addingWaits()
  add.textContent = !addingWaits() ? '' : usedBy === 'company' ? t('license.addWaits') : t('license.addWaitsAnswer')
  orgAt('team-add-btn').disabled = addingWaits()
  const said = usedBy === 'family' ? t('license.forCompanies') : usedBy === 'unsaid' ? (state === 'frozen' ? t('license.answerFirst') : t('license.makesCompany'))
    : state === 'frozen' ? t('license.onWaits') : ''
  for (const note of document.querySelectorAll('.license-note')) {
    note.textContent = said
    note.hidden = !said
  }
  renderWhatWaits()
  renderLicenseWaiting()
}

/** People the directory added while the license was missing. The license alone lets nobody in: an admin does. */
function renderLicenseWaiting() {
  const n = teamView === 'admin' && !personOpen ? teamMembers.filter((m) => m.waitsForLicense).length : 0
  orgAt('people-waiting').hidden = !n
  orgAt('people-waiting-text').textContent = !n ? '' : addingWaits() ? tPlural('license.waiting', n) : tPlural('license.waitingReady', n)
  orgAt('people-let-in').hidden = !n || addingWaits()
}

async function letPeopleIn() {
  const btn = orgAt('people-let-in')
  const same = orgSamePerson()
  btn.disabled = true
  const r = await orgRequest('POST', '/team/members/let-in', {})
  btn.disabled = false
  if (!same()) return
  showToast(r.ok ? tPlural('license.letInDone', r.data.let_in) : r.error)
  await loadTeam()
  if (same()) orgAt(btn.hidden || orgAt('people-waiting').hidden ? 'team-page-title' : 'people-let-in').focus()
}

function closeLicenseLine() {
  try { localStorage.setItem(LICENSE_LINE_KEY, new Date().toDateString()) } catch {}
  renderLicenseHome()
  orgAt('home-greeting').focus()
}

/** The same choice as "Used by" in Settings, Lockers, which stays the place to change it. */
async function answerWhoUses(value) {
  const same = orgSamePerson()
  const buttons = ['who-uses-family', 'who-uses-company'].map(orgAt)
  buttons.forEach((b) => { b.disabled = true })
  const saved = await setTeamConfigValue('settings-locker-words', 'LOCKER_WORDS', value, (v) => (v === 'family' ? 'family' : 'work'))
  buttons.forEach((b) => { b.disabled = false })
  if (!same()) return
  // My Lockers of removed people wait: that question is asked in Settings.
  if (saved.waiting) return openSettings('teams')
  if (saved !== true) return orgAt(value === 'family' ? 'who-uses-family' : 'who-uses-company').focus()
  showToast(t('settingsPanel.saved'))
  orgAt('home-greeting').focus()
  await Promise.all([loadTeams(), loadLicense()])
}

/** The names of what the Worker says is on, for "family" being refused (setTeamConfigValue in team.js). */
function companyFeature(name) {
  const names = {
    sync: () => t('accountSync.title'), logs: () => t('organization.siemTitle'), roles: () => t('license.roles'), leavers: () => t('leavers.title'),
    holds: () => t('legalHold.title'), retention: () => t('retention.title'), networks: () => t('networks.title'), apps: () => t('appRules.title'), sso: () => t('settingsPage.ssoTitle'),
  }
  return Object.hasOwn(names, name) ? names[name]() : name
}

function licenseError(r) {
  const { code, until, here } = r.data
  if (code === 'license_ended' && until) return t('license.endedOn', { date: licenseDay(until) })
  if (code === 'license_elsewhere' && here) return t('license.elsewhere', { other: licenseShort(r.data.for), here: licenseShort(here) })
  return r.error
}

/** Looks at the text first and saves nothing: the person sees whose license it is before it counts. */
async function sendLicense(save) {
  const text = save ? licenseChecked && licenseChecked.text : (orgAt('license-text').value || '').trim()
  if (licenseBusy || licenseSwitching || (save && !text)) return
  orgError('license-error', '')
  if (!text) {
    orgError('license-error', t('license.missing'))
    return orgAt('license-text').focus()
  }
  const view = orgView
  licenseBusy = true
  renderLicensePage()
  const r = await orgSave('PUT', '/license', { license: text, ...(!save && { check: true }) })
  if (!r) return
  licenseBusy = false
  if (save && r.ok) {
    license = r.data
    showToast(t('license.saved'))
  }
  if (view !== orgView) return renderLicense()
  // Changed while the answer was on its way: it is about another text, and what is typed now stays.
  const still = (orgAt('license-text').value || '').trim() === text
  licenseChecked = !save && r.ok && still ? { text, license: r.data.license } : null
  if (save && r.ok && still) orgAt('license-text').value = ''
  if (!r.ok && (save || still)) orgError('license-error', licenseError(r))
  renderLicense()
  orgAt(!r.ok || !still ? 'license-text' : save ? 'org-title-license' : 'license-use').focus()
}

function cancelLicense() {
  licenseChecked = null
  renderLicensePage()
  orgAt('license-text').focus()
}

/** Also when the page is left (organization.js). */
function closeLicense() {
  licenseChecked = null
  orgAt('license-text').value = ''
  orgError('license-error', '')
  orgError('license-renew-error', '')
  renderLicensePage()
}

function forgetLicense() {
  license = null
  licenseDrawn = licenseKey() // Nothing of the last person is drawn once more: the pages are emptied by their own files.
  licenseBusy = false
  licenseSwitching = false
  closeLicense()
  renderLicenseHome()
  renderLicenseNotes()
}

for (const [id, event, run] of [
  ['license-form', 'submit', (e) => { e.preventDefault(); sendLicense(!!licenseChecked) }],
  // Another text is another license, so what was checked does not count for it.
  ['license-text', 'input', () => { licenseChecked = null; orgError('license-error', ''); renderLicensePage() }],
  ['license-cancel', 'click', cancelLicense],
  ['license-renew-on', 'change', (e) => switchLicenseRenew(e.target.checked)],
  ['license-copy', 'click', () => settingsCopy(orgAt('license-deployment').textContent, 'license-copy')],
  ['license-line-open', 'click', () => openSettings('general', 'license')],
  ['license-line-close', 'click', closeLicenseLine],
  ['who-uses-family', 'click', () => answerWhoUses('family')],
  ['who-uses-company', 'click', () => answerWhoUses('work')],
  ['people-let-in', 'click', letPeopleIn],
]) document.getElementById(id)?.addEventListener(event, run)
