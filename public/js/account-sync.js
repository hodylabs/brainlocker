// Settings > Sign-in > Account sync (SCIM): the address and token an identity provider uses to add people and
// switch them off (src/routes/scim.ts). Admins see whether it is set up; only the owner may change it. The token is
// shown once, right after it is made, and leaves the page when Sign-in is left.

let accountSyncState = null
let accountSyncFailed = false
let accountSyncToken = ''
/** Bumped when the section is left, so a late answer never shows a token in a later view. */
let accountSyncView = 0
/** One change at a time: ending a token while a new one is being made would show a token that is already dead. */
let accountSyncBusy = false
let accountSyncLoads = 0

const accountSyncDate = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })

/** On the Worker this dashboard talks to, like the invite links' callback (settings-page.js). */
const accountSyncAddress = () => `${settingsOriginOf(WORKER_URL || window.location.origin)}/scim/v2`

async function accountSyncFetch(method) {
  const res = await fetch(`${WORKER_URL}/settings/scim`, { method, headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || !data.ok) throw new Error((data && data.error) || t('team.actionFailed'))
  return data
}

function renderAccountSync() {
  const at = (id) => document.getElementById(`account-sync-${id}`)
  if (!at('state')) return
  const state = accountSyncState
  const token = state && state.token
  at('state').textContent = !state
    ? accountSyncFailed ? t('accountSync.failed') : ''
    : !token
      ? t('accountSync.off')
      : token.lastUsedAt
        ? t('accountSync.used', { date: accountSyncDate(token.lastUsedAt) })
        : t('accountSync.waiting', { date: accountSyncDate(token.createdAt) })
  at('address').textContent = accountSyncAddress()
  // A token just made stays on screen even when the status after it could not be read: it is not shown again.
  at('setup').hidden = !state && !accountSyncToken
  const mayChange = !!(state && state.mayChange)
  at('create').hidden = !mayChange
  at('create').textContent = token ? t('accountSync.replace') : t('accountSync.create')
  at('revoke').hidden = !(mayChange && token)
  at('create').disabled = accountSyncBusy || (!token && licenseWaits('POST /settings/scim'))
  at('revoke').disabled = accountSyncBusy
  at('reveal').hidden = !accountSyncToken
  at('token').textContent = accountSyncToken
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** The line in the list of Sign-in (organization.js). */
function accountSyncLineState() {
  if (accountSyncFailed) return [t('organization.stateUnread'), true]
  if (!accountSyncState) return ['']
  const { token } = accountSyncState
  return [!token ? t('organization.stateOff') : token.lastUsedAt ? t('organization.stateOn') : t('settingsPage.tokenNeverUsed')]
}

async function loadAccountSync() {
  const load = ++accountSyncLoads
  const state = await accountSyncFetch('GET').catch(() => null)
  if (load !== accountSyncLoads) return // a newer answer is on its way or already shown
  accountSyncState = state
  accountSyncFailed = !state
  renderAccountSync()
  if (state && state.token && typeof loadSyncGroups === 'function') void loadSyncGroups()
}

function closeAccountSync() {
  accountSyncView++
  accountSyncToken = ''
  renderAccountSync()
}

/** Runs one change to the token, then shows where things stand. */
async function changeAccountSync(method, then) {
  if (accountSyncBusy) return
  const same = orgSamePerson()
  accountSyncBusy = true
  renderAccountSync()
  try {
    const data = await accountSyncFetch(method)
    if (!same()) return
    then(data)
    renderAccountSync() // before the status is read again: a slow answer must not hold back a token that is shown once
  } catch (e) {
    if (!same()) return
    showToast(e.message || t('team.actionFailed'))
  } finally {
    accountSyncBusy = false
    if (!same()) renderAccountSync()
  }
  await loadAccountSync()
}

async function makeAccountSyncToken() {
  const view = accountSyncView
  await changeAccountSync('POST', (made) => {
    // Left before it answered: nobody saw this token, and making it already ended the old one. The state says it is unused.
    if (view === accountSyncView) accountSyncToken = made.token
  })
  if (accountSyncToken) document.getElementById('account-sync-token-title')?.focus?.()
}

/** Replacing a token stops the sync until the provider has the new one, so that asks first. */
function createAccountSyncToken() {
  if (!(accountSyncState && accountSyncState.token)) return makeAccountSyncToken()
  openDangerConfirm({
    title: t('accountSync.replaceTitle'),
    body: t('accountSync.replaceBody'),
    confirmLabel: t('accountSync.replace'),
    onConfirm: async (_checked, done) => {
      await makeAccountSyncToken()
      done()
    },
  })
}

function revokeAccountSyncToken() {
  openDangerConfirm({
    title: t('accountSync.revokeTitle'),
    body: t('accountSync.revokeBody'),
    confirmLabel: t('accountSync.revoke'),
    onConfirm: async (_checked, done) => {
      await changeAccountSync('DELETE', ({ stayed }) => {
        accountSyncToken = ''
        if (stayed) showToast(tPlural('syncGroups.stayed', stayed))
      })
      done()
    },
  })
}

function copyAccountSync(what) {
  const text = what === 'token' ? accountSyncToken : accountSyncAddress()
  if (text) return settingsCopy(text, `account-sync-copy-${what}`)
}
