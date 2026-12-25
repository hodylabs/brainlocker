// Settings > General > Updates. What updates is a workflow in the owner's own copy on GitHub (integrations/easy-update/
// github.yml). Brain Locker has no key for GitHub and sends it nothing: this page opens GitHub's own pages, where the owner
// presses the button. The Worker keeps the name of that copy and the switch that the workflow asks for once a day.

/** undefined: not asked yet. null: it could not be read. { missing: true }: not the owner, or a Worker without it. */
let automaticUpdates
/** Whether a newer version is out, as far as the last check knows. */
let updateIsReady = false
/** Counts loads and changes, so that an answer from before a later one is dropped. */
let automaticUpdatesTurn = 0
/** GitHub can be late or skip a day, so one quiet day says nothing. */
const UPDATES_QUIET_MS = 3 * 24 * 60 * 60 * 1000
const UPDATE_WORKFLOW = 'update-brain-locker.yml'
const UPDATE_SOURCE_COPY = 'hodylabs/brainlocker'
/** The workflow as the Worker ships it. Read ahead, because a tab may only open during the click itself. */
let updateFile = null
/** The owner pressed Change, so the form shows although the button is there. */
let updateCopyChanging = false
/** What the last press of Add did with the clipboard: true, false, or null before that. */
let updateFileCopied = null
let updateCheckTurn = 0

async function automaticUpdatesCall(path, body) {
  const res = await fetch(`${WORKER_URL}/automatic-updates/${path}`, {
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
    headers: { ...(body && { 'Content-Type': 'application/json' }), Authorization: `Bearer ${AUTH_TOKEN}` },
  })
  // Not the owner, or a Worker without the switch: there is nothing to show.
  if (res.status === 403 || res.status === 404) return { missing: true }
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || typeof data.on !== 'boolean') throw new Error((data && data.error) || t('team.actionFailed'))
  return data
}

const updatesAreHere = () => automaticUpdates !== undefined && !(automaticUpdates && automaticUpdates.missing)

/** The line in General. */
function updatesLineState() {
  if (updateIsReady) return [t('automaticUpdates.ready'), true]
  if (!automaticUpdates) return [t('organization.stateUnread'), true]
  const v = String(window.SB_PRODUCT_VERSION || '').split('.').slice(0, 3).join('.')
  return [[v, automaticUpdates.on ? t('automaticUpdates.lineOn') : t('automaticUpdates.lineOff')].filter(Boolean).join(', ')]
}

/** Nothing of the last owner stays for the next person. */
function forgetAutomaticUpdates() {
  automaticUpdatesTurn++
  updateCheckTurn++
  automaticUpdates = undefined
  updateIsReady = updateCopyChanging = false
  updateFileCopied = null
  document.getElementById('update-copy-address').value = document.getElementById('update-copy-name').textContent = ''
  document.getElementById('update-now').removeAttribute('href')
  showUpdateCopyError('')
  renderAutomaticUpdates()
}

/** `known` is called once it is known whether this person has the page, before the check on GitHub. */
async function loadAutomaticUpdates(known = () => {}) {
  const turn = ++automaticUpdatesTurn
  await settingsStatusLoaded // it says who the owner is
  if (turn !== automaticUpdatesTurn) return
  const status = knownNotOwner() ? { missing: true } : await automaticUpdatesCall('status').catch(() => null)
  if (turn !== automaticUpdatesTurn) return
  automaticUpdates = status
  renderAutomaticUpdates()
  known()
  if (status && status.missing) return
  await Promise.all([checkForUpdate(), loadUpdateFile()])
}

async function loadUpdateFile() {
  if (updateFile) return
  const file = await fetch(`${WORKER_URL}/help/files/${UPDATE_WORKFLOW}`).then((r) => (r.ok ? r.text() : null)).catch(() => null)
  if (file) updateFile = file
}

/** Compares as the banner on Home does (update-banner.js), with the same answer kept for 12 hours unless `now` is true. */
async function checkForUpdate(now = false) {
  const turn = ++updateCheckTurn
  const at = (id) => document.getElementById(id)
  at('updates-check').disabled = now
  const health = window.SB_PRODUCT_VERSION && !now ? null : await fetch(`${WORKER_URL}/health`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` }, signal: AbortSignal.timeout(UPDATE_CHECK_MS) }).then((r) => r.json()).catch(() => null)
  const v = (health && health.product_version) || window.SB_PRODUCT_VERSION
  const latest = await fetchLatestWorkerVersion(now)
  if (turn !== updateCheckTurn) return
  // An update may have arrived since this page was opened.
  if (v !== window.SB_PRODUCT_VERSION) { window.SB_PRODUCT_VERSION = v; renderAboutCredits() }
  const newer = !!v && !!latest && isUpdate(v, latest)
  updateIsReady = newer
  if (typeof renderOrgLists === 'function') renderOrgLists()
  at('updates-version').textContent = !v ? '' : newer ? t('automaticUpdates.newer', { v, latest }) : latest ? t('automaticUpdates.newest', { v }) : t('automaticUpdates.checkFailed', { v })
  at('updates-notes').hidden = !newer
  if (newer) at('updates-notes').href = `https://github.com/${UPDATE_SOURCE_COPY}/releases/tag/v${latest.split('.').slice(0, 3).join('.')}`
  // Disabling it took the focus away from somebody on a keyboard.
  if (now && at('updates-check').disabled) { at('updates-check').disabled = false; at('updates-check').focus() }
}

function renderAutomaticUpdates() {
  const at = (part) => document.getElementById(`automatic-updates${part}`)
  const s = automaticUpdates
  if (!at('-select')) return
  at('-select').value = s && s.on ? 'on' : 'off'
  at('-select').disabled = !s
  at('-note').textContent = automaticUpdatesNote(s)
  renderUpdateCopy(s)
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** Set up means that the owner said so, or that somebody has asked. Both can be wrong, so nothing here says that it works. */
function renderUpdateCopy(s) {
  const at = (id) => document.getElementById(id)
  const ready = !!(s && s.copy && (s.added || s.lastAsked)) && !updateCopyChanging
  at('update-ready').hidden = !ready
  at('update-copy-form').hidden = !s || ready
  if (!s) return
  if (ready) {
    at('update-now').href = `https://github.com/${s.copy}/actions/workflows/${UPDATE_WORKFLOW}`
    at('update-copy-name').textContent = t('automaticUpdates.copyIs', { copy: s.copy })
    return
  }
  const field = at('update-copy-address')
  if (!field.value && s.copy) field.value = `https://github.com/${s.copy}`
  at('update-copy-note').textContent = updateFileCopied === null ? t('automaticUpdates.setUp') : updateFileCopied ? t('automaticUpdates.added') : t('automaticUpdates.addedNoCopy')
}

/** OWNER/REPO from what people paste: with .git, without https://, or from a page deeper in the copy. Null for anything else. */
function updateCopyOf(text) {
  const typed = String(text).trim()
  let url
  try { url = new URL(/^(www\.)?github\.com\//i.test(typed) ? `https://${typed}` : typed) } catch { return null }
  if (!/^https:\/\/(www\.)?github\.com$/.test(url.origin) || url.username || url.password) return null
  const [, owner, repo = ''] = url.pathname.split('/')
  const copy = `${owner}/${repo.replace(/\.git$/i, '')}`
  // The same rule as in src/routes/automatic-updates.ts.
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(copy) ? copy : null
}

function showUpdateCopyError(text) {
  document.getElementById('update-copy-error').textContent = text
}

/** The copy in the field, or null after saying what is wrong with it. */
function typedUpdateCopy() {
  const field = document.getElementById('update-copy-address')
  const copy = updateCopyOf(field.value)
  const ours = !!copy && copy.toLowerCase() === UPDATE_SOURCE_COPY
  showUpdateCopyError(!copy ? t('automaticUpdates.badAddress') : ours ? t('automaticUpdates.ourAddress') : '')
  if (copy && !ours) return copy
  field.focus()
  return null
}

/** GitHub's page for a new file, with the name and the text filled in. GitHub does not document the two names. */
function newUpdateFileUrl(copy, text) {
  return `https://github.com/${copy}/new/main?${new URLSearchParams({ filename: `.github/workflows/${UPDATE_WORKFLOW}`, value: text })}`
}

async function addUpdateButton() {
  const copy = typedUpdateCopy()
  const text = copy && filledUpdateFile()
  if (!text) return
  // Both within the click, or the browser refuses them. The clipboard is for the day GitHub leaves the text out.
  const copied = navigator.clipboard ? navigator.clipboard.writeText(text).then(() => true, () => false) : Promise.resolve(false)
  window.open(newUpdateFileUrl(copy, text), '_blank', 'noopener,noreferrer')
  const same = orgSamePerson()
  const isCopied = await copied
  if (!same()) return
  updateFileCopied = isCopied
  await saveUpdateCopy(copy, false)
}

async function updateButtonIsThere() {
  const copy = typedUpdateCopy()
  if (copy && await saveUpdateCopy(copy, true)) document.getElementById('update-now').focus()
}

async function saveUpdateCopy(copy, added) {
  const turn = ++automaticUpdatesTurn
  const same = orgSamePerson()
  try {
    const state = await automaticUpdatesCall('copy', { copy, added })
    if (state.missing) throw new Error(t('team.actionFailed'))
    if (turn !== automaticUpdatesTurn) return false
    automaticUpdates = state
    updateCopyChanging = !added
    renderAutomaticUpdates()
    return true
  } catch (e) {
    if (!same()) return false
    renderAutomaticUpdates()
    showUpdateCopyError(e.message || t('team.actionFailed'))
    return false
  }
}

function changeUpdateCopy() {
  updateCopyChanging = true
  updateFileCopied = null
  renderAutomaticUpdates()
  document.getElementById('update-copy-address').focus()
}

/** From the line on Home (update-banner.js). */
async function openUpdateSettings() {
  await openSettings('general')
  await loadAutomaticUpdates()
  if (settingsSectionShown() !== 'general' || !openOrgPage('general', 'updates')) return
  document.getElementById(document.getElementById('update-ready').hidden ? 'update-copy-address' : 'update-now').focus()
}

/** Anybody can ask, so this says when somebody last did and never that updates work. */
function automaticUpdatesNote(s) {
  if (!s) return t('automaticUpdates.failed')
  if (!s.lastAsked) return t('automaticUpdates.never')
  const date = formatDateUI(s.lastAsked, { year: 'numeric', month: 'short', day: 'numeric' })
  return s.on && Date.now() - s.lastAsked > UPDATES_QUIET_MS ? t('automaticUpdates.stale', { date }) : t('automaticUpdates.asked', { date })
}

/** The choice is read from the menu itself, never taken from the attribute that calls this. */
async function changeAutomaticUpdates() {
  const select = document.getElementById('automatic-updates-select')
  const value = select.value
  if (value !== 'on' && value !== 'off') return
  const hadFocus = document.activeElement === select
  const same = orgSamePerson()
  select.disabled = true
  automaticUpdatesTurn++
  try {
    const state = await automaticUpdatesCall('switch', { on: value === 'on' })
    if (!same()) return
    automaticUpdates = state
    automaticUpdatesTurn++
    renderAutomaticUpdates()
    showToast(automaticUpdates.on ? t('automaticUpdates.onSaved') : t('automaticUpdates.offSaved'))
  } catch (e) {
    if (!same()) return
    showToast(e.message || t('team.actionFailed'))
    // It may have been saved although the answer got lost, so ask what is stored.
    await loadAutomaticUpdates()
  }
  // Disabling it took the focus away from somebody on a keyboard.
  if (hadFocus) select.focus()
}

/** This install's origin for the workflow, or null. Nothing that passes here can mean anything to YAML or a shell. */
function updateFileOrigin(address) {
  try {
    const { origin } = new URL(address)
    return /^https:\/\/[a-z0-9.-]+(:[0-9]+)?$/.test(origin) ? origin : null
  } catch {
    return null
  }
}

/** The workflow with a daily run and that origin in it. scripts/update-copy.mjs ignores these lines when it compares files. */
function updateFileFor(origin, file) {
  const filled = file
    .replace(/^ {2}# schedule:\n {2}# {3}- cron: (.*)$/m, (_, cron) => `  schedule:\n    - cron: ${cron}`)
    .replace('ADDRESS: ""', () => `ADDRESS: "${origin}"`)
  return filled.includes('\n  schedule:\n    - cron: ') && filled.includes(`ADDRESS: "${origin}"`) ? filled : null
}

/** The file for this install, or null after saying why there is none. */
function filledUpdateFile() {
  const origin = updateFileOrigin(WORKER_URL)
  const filled = origin && updateFile ? updateFileFor(origin, updateFile) : null
  // For the next press: waiting for it here would keep the browser from opening GitHub's page.
  if (origin && !updateFile) loadUpdateFile()
  if (!filled) showToast(origin ? t('automaticUpdates.noFile') : t('automaticUpdates.noAddress'))
  return filled
}

async function downloadUpdateFile() {
  await loadUpdateFile()
  const filled = filledUpdateFile()
  if (filled) downloadTextFile(document, filled, UPDATE_WORKFLOW, 'text/yaml')
}
