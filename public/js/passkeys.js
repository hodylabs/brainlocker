// Passkeys in the dashboard: the sign-in button, the offer after the first sign-in with the setup password, and the
// list under Settings > Sign-in. The ceremony itself is js/passkey-ceremony.js; who may do what is src/passkeys/store.ts.

/** undefined: not read yet. null: it failed. */
let passkeyState
let passkeyLoads = 0
/** The one being renamed, and whether a change is on its way. */
let passkeyRenaming = ''
let passkeyBusy = false

/** A passkey works only on the address this page is on. The desktop app's window signs in with its own token. */
const passkeysUsable = () => passkeysSupported() && !window.SB_DESKTOP
const passkeysAreHere = () => WORKER_URL === window.location.origin && !window.SB_DESKTOP

function passkeyProblem(e) {
  if (e.name === 'NotAllowedError' || e.name === 'AbortError') return t('passkeys.cancelled')
  if (e.name === 'InvalidStateError') return t('passkeys.exists')
  return (e.name === 'Error' && signInRefusal(e.code, e.message)) || t('passkeys.failed')
}

/** The button on the sign-in screen. The page then opens anew with the session, so nothing of the last person stays. */
async function signInWithPasskey() {
  const button = document.getElementById('auth-passkey')
  const error = document.getElementById('auth-error')
  button.disabled = true
  error.textContent = ''
  try {
    await passkeyPost('finish', { response: await askPasskey() })
    startOver()
  } catch (e) {
    error.textContent = passkeyProblem(e)
  }
  button.disabled = false
}

/** Adds one. Someone who came in with the setup password goes on with the passkey: the password leaves this browser. */
async function makePasskey() {
  await createPasskey({ name: navigator.userAgentData?.platform || 'Passkey', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  if (AUTH_TOKEN === SESSION_AUTH) return false
  localStorage.removeItem('sb_url')
  localStorage.removeItem('sb_token')
  return startOver()
}

async function readPasskeys() {
  const res = await fetch(`${WORKER_URL}/sign-in/passkey/list`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'X-SB-Session': '1' } })
  if (res.status === 401 && AUTH_TOKEN === SESSION_AUTH) sessionEnded('')
  if (res.status === 403) return { passkeys: [], refused: true }
  const data = await res.json().catch(() => null)
  return res.ok && data && Array.isArray(data.passkeys) ? data : null
}

/** Right after signing in with the setup password: it is needed once, a passkey does the rest. */
async function offerFirstPasskey() {
  if (!passkeysUsable() || !passkeysAreHere()) return
  const mayAsk = orgMayAsk()
  const state = await readPasskeys().catch(() => null)
  if (!AUTH_TOKEN || !mayAsk()) return // signed out, or asked something else meanwhile
  if (!state || !state.mayAdd || !state.allowed || state.passkeys.length) return
  openDangerConfirm({
    title: t('passkeys.firstTitle'),
    body: t('passkeys.firstBody'),
    confirmLabel: t('passkeys.create'),
    tone: 'primary',
    onConfirm: async (_checked, done, progress) => {
      progress(t('passkeys.waiting'))
      try {
        await makePasskey()
      } catch (e) {
        showToast(passkeyProblem(e))
      }
      done()
    },
  })
}

// ── Settings > Sign-in ──

async function loadPasskeys() {
  const block = document.getElementById('settings-passkeys')
  if (!block) return
  block.hidden = !passkeysAreHere()
  if (block.hidden) return
  const load = ++passkeyLoads
  const state = await readPasskeys().catch(() => null)
  if (load !== passkeyLoads) return
  passkeyState = state
  passkeyRenaming = ''
  renderPasskeys()
}

function passkeyRow(key) {
  const id = escAttr(key.id)
  const date = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })
  if (key.id === passkeyRenaming) {
    return `<div class="team-open-row">
      <i class="ti ti-fingerprint"></i>
      <input class="filter-field" id="passkey-name" maxlength="60" autocomplete="off" value="${escHtml(key.name)}" aria-label="${escHtml(t('passkeys.name'))}" data-onkeydown="passkeyNameKey(event)" />
      <button class="digest-btn" type="button" data-onclick="savePasskeyName()">${escHtml(t('passkeys.save'))}</button>
    </div>`
  }
  const about = [
    t('passkeys.added', { date: date(key.createdAt) }),
    key.lastUsedAt ? t('passkeys.used', { date: date(key.lastUsedAt) }) : t('passkeys.unused'),
    key.host === window.location.hostname ? '' : t('passkeys.otherHost', { host: key.host }),
  ].filter(Boolean).join(' · ')
  const button = (label, icon, call, tone = '') =>
    `<button class="team-icon-btn${tone}" type="button" title="${escHtml(label)}" aria-label="${escHtml(`${label}: ${key.name}`)}" data-onclick="${call}"><i class="ti ${icon}"></i></button>`
  return `<div class="team-open-row passkey-row">
    <i class="ti ti-fingerprint"></i>
    <div class="passkey-about"><div class="team-name">${escHtml(key.name)}</div><div class="team-sub">${escHtml(about)}</div></div>
    <div class="team-actions not-by-code">${button(t('passkeys.rename'), 'ti-pencil', `renamePasskey('${id}')`)}${button(t('passkeys.remove'), 'ti-trash', `removePasskey('${id}')`, ' danger')}</div>
  </div>`
}

/** The line in the list of Sign-in (organization.js). */
function passkeysLineState() {
  if (passkeyState === null) return [t('organization.stateUnread'), true]
  if (passkeyState?.switchedOff || signInWayOff('passkey')) return [t('organization.stateOff')]
  return [passkeyState && !passkeyState.refused ? String(passkeyState.passkeys.length) : '']
}

function renderPasskeys() {
  const at = (id) => document.getElementById(`settings-passkeys-${id}`)
  const state = passkeyState
  at('list').innerHTML = state ? state.passkeys.map(passkeyRow).join('') : ''
  const mayAdd = !!(state && state.mayAdd && state.allowed)
  at('note').textContent = !state ? t('passkeys.listFailed')
    : state.refused ? (TOKEN_SIGN_IN ? t('passkeys.ownerPassword') : t('passkeys.ownerPasskey'))
      : state.switchedOff ? (signInWays ? '' : t('passkeys.switchedOff'))
      : !state.allowed ? t('passkeys.off')
        : !mayAdd ? t('passkeys.needInvite')
          : !passkeysUsable() ? t('passkeys.unsupported') : ''
  at('note').hidden = !at('note').textContent
  at('add').hidden = !mayAdd || !passkeysUsable()
  at('add').disabled = passkeyBusy
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** One change at a time. What went wrong is said, and the list is read again either way. */
async function changePasskeys(change) {
  if (passkeyBusy) return
  passkeyBusy = true
  renderPasskeys()
  let reloading = false
  try {
    reloading = await change()
  } catch (e) {
    showToast(passkeyProblem(e))
  }
  passkeyBusy = false
  if (!reloading) await loadPasskeys()
}

function addPasskey() {
  return changePasskeys(makePasskey)
}

function renamePasskey(id) {
  passkeyRenaming = id
  renderPasskeys()
  document.getElementById('passkey-name')?.focus()
}

function passkeyNameKey(event) {
  if (event.key !== 'Enter' && event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation() // Escape leaves the name, not Settings.
  if (event.key === 'Enter') return savePasskeyName()
  passkeyRenaming = ''
  renderPasskeys()
}

function savePasskeyName() {
  const name = document.getElementById('passkey-name').value.trim()
  const id = passkeyRenaming
  if (!name || !id) return
  return changePasskeys(async () => { await passkeyPost('rename', { id, name }, { Authorization: `Bearer ${AUTH_TOKEN}` }) })
}

function removePasskey(id) {
  const key = passkeyState?.passkeys.find((k) => k.id === id)
  if (!key) return
  if (passkeyBusy) return showToast(t('passkeys.busy'))
  openDangerConfirm({
    title: t('passkeys.removeTitle'),
    body: t('passkeys.removeBody', { name: key.name }),
    confirmLabel: t('passkeys.remove'),
    onConfirm: async (_checked, done) => {
      await changePasskeys(async () => {
        const result = await passkeyPost('remove', { id }, { Authorization: `Bearer ${AUTH_TOKEN}` })
        showToast(result.toolsFailed ? t('passkeys.toolsFailed') : t('passkeys.removed'))
        void loadAiApps() // Those it approved went with it.
      })
      done()
    },
  })
}
