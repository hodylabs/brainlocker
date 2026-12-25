// Web Push notifications: enable/disable this device, and a content-free
// toggle (hide memory content in the notification itself). See src/push/
// (VAPID key, RFC 8291 encryption) and src/routes/push.ts for the Worker side.

/** This device's current subscription state, refreshed by loadNotificationsState(). */
let notificationsSubscribed = false

function notificationsSupported() {
  return typeof navigator !== 'undefined' && 'serviceWorker' in navigator &&
    typeof window !== 'undefined' && 'PushManager' in window && 'Notification' in window
}

/** applicationServerKey wants a Uint8Array, GET /push/vapid-public-key answers base64url. */
function urlBase64ToUint8Array(base64Url) {
  const padding = '='.repeat((4 - (base64Url.length % 4)) % 4)
  const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return bytes
}

async function currentPushSubscription() {
  if (!notificationsSupported()) return null
  const reg = await navigator.serviceWorker.getRegistration('/sw.js')
  return reg ? reg.pushManager.getSubscription() : null
}

async function loadNotificationsState() {
  renderNotificationsState() // unsupported/default state first, before any await
  if (!notificationsSupported()) return
  try {
    const sub = await currentPushSubscription()
    // Left by whoever used this browser before: their notifications are not for this person to see.
    const foreign = !!sub && (await isSomeoneElsesDevice(sub.endpoint))
    if (foreign) await sub.unsubscribe()
    notificationsSubscribed = !!sub && !foreign
  } catch {
    notificationsSubscribed = false
  }
  renderNotificationsState()
}

/** Only a clear answer counts: a Worker that is down, or too old to know, turns nothing off. */
async function isSomeoneElsesDevice(endpoint) {
  try {
    const res = await fetch(`${WORKER_URL}/push/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ endpoint }),
    })
    return res.ok && (await res.json()).mine === false
  } catch {
    return false
  }
}

/** What a promise gives within `ms`, or null: a browser's push service may never answer. */
const within = (ms, promise) => Promise.race([Promise.resolve(promise).catch(() => null), new Promise((done) => setTimeout(() => done(null), ms))])

/** This browser's subscription, for signing out: that must not wait long for it. */
async function deviceToForget() {
  return notificationsSupported() ? within(1000, currentPushSubscription()) : null
}

/** For someone with a token, who has no session to end with it. Not waited for; `keepalive` lets it outlive the page. */
function tellServerToForget(url, asThem, endpoint) {
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...asThem },
    body: JSON.stringify({ endpoint }),
    keepalive: true,
  }).catch(() => {})
}

function renderNotificationsState() {
  const btn = document.getElementById('notifications-toggle-btn')
  if (!btn) return
  const hint = document.getElementById('notifications-hint')
  const toggle = document.getElementById('notifications-content-free-toggle')

  // A mobile browser tapping this used to just hear "not supported" — a dead
  // end. The real answer is installing the PWA, so the row becomes that
  // instead, before the unsupported check below ever runs.
  if (typeof needsInstallGuide === 'function' && needsInstallGuide()) {
    btn.disabled = false
    btn.textContent = t('notifications.installToEnable')
    if (hint) hint.textContent = t('notifications.installHint')
    if (toggle) toggle.disabled = true
    return
  }

  if (!notificationsSupported()) {
    btn.disabled = true
    btn.textContent = t('notifications.unsupported')
    if (hint) hint.textContent = ''
    if (toggle) toggle.disabled = true
    return
  }

  // With a code by email this browser can only be taken off.
  btn.classList.toggle('not-by-code', !notificationsSubscribed)
  btn.disabled = false
  btn.textContent = notificationsSubscribed ? t('notifications.disable') : t('notifications.enable')
  if (hint) hint.textContent = notificationsSubscribed ? t('notifications.enabled') : t('notifications.disabledHint')
  if (toggle) toggle.disabled = !notificationsSubscribed
}

async function toggleNotifications() {
  if (typeof needsInstallGuide === 'function' && needsInstallGuide()) {
    if (typeof openInstallGuide === 'function') openInstallGuide()
    return
  }
  const btn = document.getElementById('notifications-toggle-btn')
  const wasSubscribed = notificationsSubscribed
  if (btn) btn.disabled = true
  try {
    if (wasSubscribed) await disableNotifications()
    else await enableNotifications()
  } catch (e) {
    showToast(wasSubscribed
      ? t('notifications.disableFailed', { message: e.message })
      : t('notifications.enableFailed', { message: e.message }))
  } finally {
    renderNotificationsState()
  }
}

async function enableNotifications() {
  const same = orgSamePerson()
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error(t('notifications.permissionDenied'))

  const reg = await navigator.serviceWorker.register('/sw.js')
  const keyRes = await fetch(`${WORKER_URL}/push/vapid-public-key`, {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  })
  const keyData = await keyRes.json()
  if (!keyData.ok) throw new Error(keyData.error || 'failed')

  const contentFreeToggle = document.getElementById('notifications-content-free-toggle')
  const contentFree = !!(contentFreeToggle && contentFreeToggle.checked)

  const subscription = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(keyData.publicKey),
  })

  if (!same()) return // This device would get what the next person is told.
  const res = await fetch(`${WORKER_URL}/push/subscribe`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
    body: JSON.stringify({ subscription: subscription.toJSON(), content_free: contentFree }),
  })
  const data = await res.json()
  if (!data.ok) throw new Error(data.error || 'failed')
  notificationsSubscribed = true
}

async function disableNotifications() {
  const sub = await currentPushSubscription()
  if (sub) {
    const endpoint = sub.endpoint
    await sub.unsubscribe()
    await fetch(`${WORKER_URL}/push/unsubscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ endpoint }),
    })
  }
  notificationsSubscribed = false
}

/** The content-free toggle's onchange: re-subscribes with the flag flipped, same endpoint. */
async function setNotificationsContentFree(checked) {
  if (!notificationsSubscribed) return
  const same = orgSamePerson()
  try {
    const sub = await currentPushSubscription()
    if (!sub || !same()) return
    const res = await fetch(`${WORKER_URL}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ subscription: sub.toJSON(), content_free: checked }),
    })
    const data = await res.json()
    if (!data.ok) throw new Error(data.error || 'failed')
  } catch (e) {
    showToast(t('notifications.enableFailed', { message: e.message }))
  }
}

// ── Email ─────────────────────────────────────────────────────────────────

/**
 * When Settings, Notifications opens: the person's own choice, above the setup.
 * The choice is asked for only where a team reviews what it is given, because nothing else sends an email.
 */
async function loadEmailChoice() {
  const row = document.getElementById('notifications-email-row')
  if (!row) return
  if (!TEAM_MODE || !teamWorkspaces.some((team) => team.reviews)) return
  const same = orgSamePerson()
  try {
    const res = await fetch(`${WORKER_URL}/notifications/me`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json()
    if (!res.ok || !data.ok || !same()) return
    row.style.display = data.available ? '' : 'none'
    document.getElementById('notifications-email-toggle').checked = data.email
  } catch {}
}

async function setEmailNotices(on) {
  let saved = false
  const same = orgSamePerson()
  try {
    const r = await postTeam('/notifications/me', { email: on })
    saved = r.ok && !!r.data.ok
  } catch {}
  if (saved || !same()) return
  document.getElementById('notifications-email-toggle').checked = !on
  showToast(t('team.actionFailed'))
}

/** The provider and sender as saved, and what each provider still needs, by name. */
let emailSettings = { provider: 'off', from: '', missing: {} }
/** Whether emailSettings came from the Worker: until then the Set up badge cannot go by the provider. */
let emailSettingsLoaded = false
let emailSettingsFailed = false
/** Bumped when the page passes to somebody else, so an answer meant for the last person is dropped. */
let emailSettingsPerson = 0

const EMAIL_PROVIDER_NAMES = { resend: 'Resend', smtp2go: 'SMTP2GO', cloudflare: 'Cloudflare' }

/** The line in Notifications. */
function emailLineState() {
  if (emailSettingsFailed) return [t('organization.stateUnread'), true]
  if (!emailSettingsLoaded) return ['']
  const name = EMAIL_PROVIDER_NAMES[emailSettings.provider]
  if (!name) return [t('emailSettings.off')]
  return settingsEmailNeedsSetup() ? [t('emailSettings.unfinished', { name }), true] : [name]
}

/** Nothing of what the last person read stays for the next one. */
function forgetEmailSettings() {
  emailSettingsPerson++
  emailSettings = { provider: 'off', from: '', missing: {} }
  emailSettingsLoaded = emailSettingsFailed = false
  renderEmailSettings()
}

/** Each provider's key, saved in Settings (settings-page.js). Cloudflare Email needs a binding instead. */
const EMAIL_PROVIDER_KEYS = { resend: 'RESEND_API_KEY', smtp2go: 'SMTP2GO_API_KEY' }

/** When Settings, Notifications opens for the owner or an admin (settings-page.js). */
async function loadEmailSettings() {
  const person = emailSettingsPerson
  emailError('')
  try {
    const [config, needs] = await Promise.all([
      readTeamConfig(),
      fetch(`${WORKER_URL}/notifications/email`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }).then((res) => res.json()),
    ])
    if (person !== emailSettingsPerson) return
    emailSettings = { provider: config.config.EMAIL_PROVIDER || 'off', from: config.config.EMAIL_FROM || '', missing: needs.missing || {} }
    emailSettingsLoaded = true
    emailSettingsFailed = false
  } catch {
    if (person !== emailSettingsPerson) return
    emailSettingsFailed = true
    emailError(t('team.actionFailed'))
  }
  const from = document.getElementById('email-from')
  from.value = from.defaultValue = emailSettings.from
  // The badges go by the provider now known (settings-page.js).
  renderEmailSettings()
  if (typeof renderSettingsBadges === 'function') renderSettingsBadges()
}

/** Only the owner changes these; an admin sees them as they are. */
function renderEmailSettings() {
  const { provider, missing } = emailSettings
  const owner = typeof settingsIsOwner === 'function' && settingsIsOwner()
  const names = [['off', t('emailSettings.off')], ...Object.entries(EMAIL_PROVIDER_NAMES)]
  const pick = document.getElementById('email-provider')
  // A choice on its way to the Worker stays on screen; only a saved or refused one resets the menu.
  if (!emailProviderSaving) {
    pick.innerHTML = names.map(([value, name]) => `<option value="${value}">${escHtml(name)}</option>`).join('')
    pick.value = provider
  }
  // One provider change at a time: a later answer must not put an earlier choice back.
  pick.disabled = !owner || emailProviderSaving
  for (const id of ['email-save', 'email-test']) {
    const btn = document.getElementById(id)
    if (btn) btn.disabled = emailProviderSaving
  }
  document.getElementById('email-from').disabled = !owner
  // The two keys show in their own rows; only the binding has no row.
  const name = provider === 'cloudflare' ? missing.cloudflare : ''
  document.getElementById('email-missing').textContent = name ? t('emailSettings.missingBinding', { name }) : ''
  for (const [value, key] of Object.entries(EMAIL_PROVIDER_KEYS)) {
    const row = document.getElementById(`settings-row-${key}`)
    if (row) row.hidden = provider !== value
  }
  for (const id of ['email-from-row', 'email-test']) document.getElementById(id).style.display = provider === 'off' ? 'none' : ''
}

function emailError(message) {
  const el = document.getElementById('email-error')
  el.textContent = message
  el.hidden = !message
}

/** True while a provider choice is being saved, so a re-render meanwhile does not put the old one back. */
let emailProviderSaving = false

async function saveEmailProvider() {
  const provider = document.getElementById('email-provider').value
  emailError('')
  const same = orgSamePerson()
  emailProviderSaving = true
  renderEmailSettings()
  try {
    await patchSetting('EMAIL_PROVIDER', provider)
    if (!same()) return
    emailSettings.provider = provider
    showToast(t('settingsPanel.saved'))
  } catch (e) {
    if (same()) emailError(e.message)
  } finally {
    emailProviderSaving = false
    if (!same()) renderEmailSettings()
  }
  renderEmailSettings()
  if (typeof renderSettingsBadges === 'function') renderSettingsBadges()
}

/** A refused sender stays in the field, to be corrected. True when it was saved. */
async function saveEmailFrom() {
  emailError('')
  const from = (document.getElementById('email-from').value || '').trim()
  const same = orgSamePerson()
  try {
    await patchSetting('EMAIL_FROM', from)
    if (!same()) return false
    emailSettings.from = document.getElementById('email-from').defaultValue = from
    showToast(t('settingsPanel.saved'))
    return true
  } catch (e) {
    if (same()) emailError(e.message)
    return false
  }
}

/**
 * The form's Save: the sender if it changed, then the provider's key if one was typed. The provider and the key
 * are read before the first wait, so leaving the section meanwhile (which empties the field) loses nothing.
 */
async function saveEmailSetup() {
  const from = (document.getElementById('email-from').value || '').trim()
  const changedFrom = from !== emailSettings.from
  const key = EMAIL_PROVIDER_KEYS[emailSettings.provider]
  const field = key && document.getElementById(`settings-field-${key}`)
  const typed = field && !field.hidden ? (field.value || '').trim() : ''
  if (changedFrom && !(await saveEmailFrom())) return
  if (typed) await saveSettingValues([key], 'email-error', [[key, typed]])
  // A changed sender alone is a finished save, whether or not a key field is open.
  else if (!changedFrom) emailError(t('settingsPage.typeFirst'))
}

async function testEmail() {
  const btn = document.getElementById('email-test')
  const same = orgSamePerson()
  btn.disabled = true
  emailError('')
  try {
    const r = await postTeam('/settings/email/test', {})
    if (!same()) return
    if (r.ok && r.data.ok) showToast(t('emailSettings.testSent'))
    else emailError(r.data.error || t('team.actionFailed'))
  } catch {
    if (same()) emailError(t('team.actionFailed'))
  } finally {
    btn.disabled = false
  }
}
