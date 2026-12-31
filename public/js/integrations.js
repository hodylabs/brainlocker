// ── Integrations (registry-driven) ────────────────────────────────────

// Ordered category groups for the two-level integrations UI. Only categories
// that have at least one registered provider are shown, so Email appears
// automatically once email providers are registered.
const CATEGORY_META = [
  { id: 'knowledge', icon: 'ti-notebook' },
  { id: 'calendar', icon: 'ti-calendar' },
  { id: 'email', icon: 'ti-mail' },
]

/** Whether this caller may change connections; see loadIntegrations. */
let integrationsAdmin = true
/** Whether this caller IS the tenant owner; see loadIntegrations. Only the
 * owner may run POST /integrations/:provider/move (#347) — mirrored
 * memories live in the owner's own workspace. */
let integrationsOwner = true

/** Teams this admin may point a connection at, and where one that names no team saves; see GET /integrations. */
let integrationsTeams = null
let integrationsUnnamedTeam = null

/** Whether a connection's menu can name lockers: the Worker said which teams this admin may choose, and one is open. */
function integrationTeamsShown() {
  return !!integrationsTeams && hasOpenLockers()
}

/** The team a connection saves to: { id, name }, with '' for what this person may not know. Null when it is the owner's My Locker. */
function integrationTeam(info) {
  if (info.mirrorWorkspace !== 'company') return null
  const id = info.mirrorTeam ? info.mirrorTeam.id || '' : integrationsUnnamedTeam || ''
  return { id, name: teamLabel(id) || (info.mirrorTeam && info.mirrorTeam.name) || '' }
}

/** The owner's own locker, which is where a connection saves unless it was pointed at another. */
function ownerLockerName() {
  return t(`lockers.${integrationsOwner ? 'mine' : 'owners'}`)
}

/** The locker a connection saves to, by name. */
function integrationPlaceName(info) {
  const team = integrationTeam(info)
  return team ? team.name || t('memories.sharedChip') : ownerLockerName()
}

/** Whether a connection saves to a closed locker, and so waits. */
function integrationPaused(info) {
  const team = integrationTeam(info)
  return !!team && (lockerById(team.id) || {}).open === false
}

function integrationTeamOptions(info) {
  const now = info.connected ? integrationTeam(info) : null
  const teams = integrationTeamsShown() ? openTeams().map((team) => team.id).filter((id) => integrationsTeams.includes(id)) : []
  const option = (value, label, more = '') => `<option value="${escAttr(value)}"${more}>${escHtml(label)}</option>`
  // Where it saves now may be a locker that can no longer be chosen. Say so instead of showing another one.
  const gone = now && !teams.includes(now.id)
  return [
    gone ? option('', now.name || t('integrations.mirrorTeamOther'), ' selected disabled') : '',
    option('personal', ownerLockerName(), info.connected && !now ? ' selected' : ''),
    ...teams.map((id) => option(layerValue('company', id), teamLabel(id), now && now.id === id ? ' selected' : '')),
  ].join('')
}

/** The menu's value as the Worker wants it. */
function integrationTarget(value) {
  const { team } = layerChoice(value)
  return team ? { workspace: 'company', team } : { workspace: value }
}

function integrationCategoryName(id) {
  const keys = {
    knowledge: 'integrations.categoryKnowledge',
    calendar: 'integrations.categoryCalendars',
    email: 'integrations.categoryEmail',
    other: 'integrations.categoryOther',
  }
  return t(keys[id] || 'integrations.categoryOther')
}

function integrationNounKey(provider) {
  if (provider.startsWith('calendar')) return 'integrations.nounEvent'
  if (provider.startsWith('email')) return 'integrations.nounEmail'
  return 'integrations.nounItem'
}

function integrationNoun(provider, n) {
  return tPlural(integrationNounKey(provider), n)
}

function integrationConnectI18n(provider, field, apiFallback, fallbackKey) {
  const key = `integrations.connect.${provider}.${field}`
  const translated = t(key)
  if (translated !== key) return translated
  if (apiFallback) return apiFallback
  return fallbackKey ? t(fallbackKey) : ''
}

async function loadIntegrations() {
  const el = document.getElementById('integrations-list')
  try {
    const res = await fetch(`${WORKER_URL}/integrations`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json()
    integrationsInfo = data.integrations || []
    // Connections are one per provider for the whole brain, so only an admin can
    // change them. Absent (an older Worker) reads as admin, which is what a
    // single-user brain is.
    integrationsAdmin = data.admin !== false
    // Same absent-reads-as-true fallback as integrationsAdmin, for an older
    // Worker that predates the `owner` field — a solo brain has no other
    // owner it could be.
    integrationsOwner = data.owner !== false
    integrationsTeams = Array.isArray(data.ownerTeams) ? data.ownerTeams : null
    integrationsUnnamedTeam = data.unnamedTeam || null
    renderIntegrations()
  } catch {
    el.innerHTML = `<p class="digest-note">${escHtml(t('integrations.loadFailed'))}</p>`
  }
}

// Resolve a provider's category id, falling back to 'other' so nothing is lost.
function integrationCategoryId(info) {
  return CATEGORY_META.some((c) => c.id === info.category) ? info.category : 'other'
}

function categoryMeta(id) {
  return CATEGORY_META.find((c) => c.id === id) || { id, icon: 'ti-plug' }
}

// Categories present in the data, in CATEGORY_META order, with any leftover
// 'other' bucket last.
function presentCategories() {
  const present = new Set(integrationsInfo.map(integrationCategoryId))
  const ordered = CATEGORY_META.filter((c) => present.has(c.id))
  if (present.has('other')) ordered.push(categoryMeta('other'))
  return ordered
}

// Header back-button / title / intro reflect the current level. The top level
// is the Settings popup's Integrations section, whose list is the way back.
function renderIntegrationsChrome() {
  const back = document.getElementById('integrations-back')
  const title = document.getElementById('integrations-title')
  const intro = document.getElementById('integrations-intro')
  back.hidden = !currentCategory
  if (currentCategory) {
    title.textContent = integrationCategoryName(currentCategory)
    back.setAttribute('title', t('integrations.backList'))
    back.onclick = backToCategoryList
    intro.style.display = 'none'
  } else {
    title.textContent = t('menu.integrations')
    intro.style.display = ''
  }
}

function renderIntegrations() {
  renderIntegrationsChrome()
  const el = document.getElementById('integrations-list')
  if (!integrationsInfo.length) {
    el.innerHTML = `<p class="digest-note">${escHtml(t('integrations.none'))}</p>`
    return
  }
  if (currentCategory) {
    const cards = integrationsInfo
      .filter((i) => integrationCategoryId(i) === currentCategory)
      .map(renderIntegrationCard)
      .join('')
    el.innerHTML = cards || `<p class="digest-note">${escHtml(t('integrations.emptyCategory'))}</p>`
    return
  }
  el.innerHTML = presentCategories().map(renderCategoryRow).join('')
}

function renderCategoryRow(cat) {
  const items = integrationsInfo.filter((i) => integrationCategoryId(i) === cat.id)
  const connected = items.filter((i) => i.connected).length
  const summary = connected > 0 ? tPlural('integrations.summaryConnected', connected) : t('integrations.notConnected')
  return `
    <button class="integration-category-row" data-onclick="openCategory('${cat.id}')">
      <i class="ti ${cat.icon}"></i>
      <span class="integration-category-name">${escHtml(integrationCategoryName(cat.id))}</span>
      <span class="integration-category-summary">${escHtml(summary)}</span>
      <i class="ti ti-chevron-right integration-category-chevron"></i>
    </button>`
}

function openCategory(id) {
  currentCategory = id
  renderIntegrations()
}
function backToCategoryList() {
  currentCategory = null
  renderIntegrations()
}

/** The fields a connection's secret is typed into; connectIntegration reads them. */
function integrationInputs(info) {
  const p = info.provider
  const label = escHtml(
    integrationConnectI18n(p, 'label', info.connectLabel, 'integrations.pasteSecret'),
  )
  const isEmail = p.startsWith('email')
  let inputs
  if (info.signIn) {
    // Only the button: it leads to the app's own sign-in. An app people can host themselves asks where it is first (main.css shows the field), and one that is connected stays there.
    inputs = info.selfHosted && !info.connected
      ? `<input type="text" id="addr-${p}" placeholder="${escAttr(p)}.example.com" aria-label="${escAttr(t('integrations.hostAddress', { name: info.name }))}" inputmode="url" autocapitalize="none" spellcheck="false" autocomplete="off" />`
      : ''
  } else if (isEmail) {
    // Email needs two fields; connectIntegration packs them into the token.
    inputs =
      `<input type="email" id="email-${p}" placeholder="${escAttr(t('integrations.emailPlaceholder'))}" aria-label="${escAttr(t('integrations.emailAria'))}" autocomplete="off" />` +
      `<input type="password" id="tok-${p}" placeholder="${escHtml(
        integrationConnectI18n(p, 'placeholder', info.connectPlaceholder, 'integrations.appPassword'),
      )}" aria-label="${escAttr(t('integrations.appPasswordAria'))}" autocomplete="off" />`
  } else {
    const placeholder = escHtml(
      integrationConnectI18n(
        p,
        'placeholder',
        info.connectPlaceholder,
        p === 'notion' ? 'integrations.notionPlaceholder' : 'integrations.urlPlaceholder',
      ),
    )
    inputs = `<input type="password" id="tok-${p}" placeholder="${placeholder}" aria-label="${label}" autocomplete="off" />`
  }
  return { isEmail, inputs }
}

/** For an app people can also host themselves: in its cloud, or at an address of their own. */
function integrationHostChoice(info) {
  const p = info.provider
  const option = (value, label, more) => `<label><input type="radio" name="host-${p}" value="${value}"${more}><span>${escHtml(label)}</span></label>`
  return `<div class="host-choice" role="radiogroup" aria-label="${escAttr(t('integrations.hostWhere', { name: info.name }))}">
          ${option('cloud', t('integrations.hostCloud', { name: info.name }), ' checked')}${option('own', t('integrations.hostOwn'), ` id="own-${p}"`)}
        </div>`
}

function renderIntegrationCard(info) {
  const p = info.provider
  const icon = appIcon(p)
  if (!info.connected) {
    const hint =
      p === 'notion'
        ? t('integrations.notionHint')
        : integrationConnectI18n(p, 'hint', info.connectHint, '')
    const { isEmail, inputs } = integrationInputs(info)
    const mirrorLayer = TEAM_MODE
      ? `<span class="team-select-wrap"><select class="team-select" id="ws-${p}" title="${escAttr(t('integrations.mirrorLayerTitle'))}">
          ${integrationTeamOptions(info)}
        </select><i class="ti ti-chevron-down"></i></span>`
      : ''
    const connectRow = integrationsAdmin
      ? `<div class="integration-connect-row${isEmail ? ' integration-connect-col' : ''}">
          ${inputs}
          ${mirrorLayer}
          <button class="digest-btn" data-onclick="connectIntegration('${p}', this)">${escHtml(t('auth.connect'))}</button>
        </div>
        <div class="integration-error" id="err-${p}"></div>`
      : `<p class="digest-note">${escHtml(t('integrations.adminsOnly'))}</p>`
    return `
      <div class="integration-row">
        <div class="integration-head"><i class="ti ${icon}"></i><span>${appLink(p, info.name, info.site)}</span><span class="integration-state">${escHtml(t('integrations.notConnected'))}</span></div>
        <p class="digest-note">${hint}</p>
        ${info.selfHosted && integrationsAdmin ? integrationHostChoice(info) : ''}${connectRow}
      </div>`
  }
  const last = info.lastSyncedAt
    ? formatDateUI(info.lastSyncedAt, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : t('integrations.never')
  const count = tPlural('integrations.countSynced', info.itemCount, {
    noun: integrationNoun(p, info.itemCount),
  })
  const skippedLine = info.skippedCount
    ? `<div class="digest-note">${escHtml(info.category === 'email' ? tPlural('integrations.skippedNoteEmail', info.skippedCount, { n: info.skippedCount }) : tPlural('integrations.skippedNote', info.skippedCount, { n: info.skippedCount }))}</div>`
    : ''
  const sensitiveLine = info.savedSensitiveCount
    ? `<div class="digest-note">${escHtml(tPlural('sensitive.saved', info.savedSensitiveCount, { n: info.savedSensitiveCount }))}</div>`
    : ''
  // Who to ask, where a synced page lands, and when it was connected — a member
  // can read what the connection IS even though only an admin can act on it
  // (adminsOnly below).
  //
  // THE WHOLE LINE is gated on TEAM_MODE, not merely its mirror-layer clause.
  // Two of these three facts are not new data: `connectedAt` has been on the
  // record since integrations shipped, and `connectedBy` resolves for any brain
  // whose roster carries a name. Gating only the middle element would therefore
  // grow a "Connected by Owner · Connected 3 Mar" line on a solo brain that did
  // nothing but upgrade — new UI with no user action, which is exactly what the
  // phase's backwards-compatibility constraint forbids. "Lands in the personal
  // layer" is separately meaningless where no other layer exists. So: no team,
  // no provenance line at all.
  const provenance = !TEAM_MODE
    ? ''
    : [
        info.connectedBy ? t('integrations.connectedByLabel', { name: info.connectedBy }) : null,
        // A locker they are not on has no name for them, only that there is one.
        info.mirrorTeam && !info.mirrorTeam.onTeam ? t('integrations.mirrorTeamOther') : t('integrations.mirrorTeamNamed', { name: integrationPlaceName(info) }),
        info.connectedAt ? t('integrations.connectedOn', { when: new Date(info.connectedAt).toLocaleDateString(localeTag()) }) : null,
      ].filter(Boolean).join(' · ')
  // Admin-only control that lets an already-connected integration save to another
  // locker without a disconnect/reconnect. Same menu as the not-connected row's,
  // preselected from the record. Gated so a member or a solo brain sees neither
  // this select nor its error slot — see integration-provenance.test.ts's
  // pinned solo-brain fixtures, which this must leave untouched.
  const teamNow = integrationTeam(info)
  const valueNow = !teamNow ? 'personal' : integrationTeamsShown() && integrationsTeams.includes(teamNow.id) && !integrationPaused(info) ? layerValue('company', teamNow.id) : ''
  // Also with every shared locker closed, if this one waits on one of them: that is the way to point it elsewhere.
  const layerControl = (TEAM_MODE || integrationPaused(info)) && integrationsAdmin
    ? `<p class="digest-note">
        <span class="team-select-wrap"><select class="team-select" id="ws-${p}" title="${escAttr(t('integrations.mirrorLayerTitle'))}" aria-label="${escAttr(t('integrations.mirrorLayerTitle'))}" data-onchange="changeIntegrationLayer('${p}', this, '${escAttr(valueNow)}')">
          ${integrationTeamOptions(info)}
        </select><i class="ti ti-chevron-down"></i></span>
        ${escHtml(t('integrations.mirrorLayerNewSyncsOnly'))}
      </p>
      <div class="integration-error" id="err-${p}" role="alert"></div>`
    : ''
  // Connecting over it keeps what is synced. Disconnecting first would sync it all a second time.
  const again = info.connectAgain && integrationsAdmin ? integrationInputs(info) : null
  const againRow = again
    ? `<div class="integration-connect-row${again.isEmail ? ' integration-connect-col' : ''}">
        ${again.inputs}
        <button class="digest-btn" data-onclick="connectIntegration('${p}', this)">${escHtml(t('auth.connect'))}</button>
      </div>${layerControl ? '' : `<div class="integration-error" id="err-${p}" role="alert"></div>`}`
    : ''
  const err = info.connectAgain
    ? `<div class="integration-error">${escHtml(info.signIn ? t('integrations.accessEnded') : t('integrations.connectAgain'))}</div>${againRow}`
    : info.lastSyncError
      ? `<div class="integration-error">${escHtml(t('integrations.lastSyncFailed', { error: info.lastSyncError }))}</div>`
      : ''
  // Moving already-synced memories into the layer above (#347). Strictly
  // narrower than layerControl's own gate: only the tenant owner may run this,
  // because mirrored memories live in the owner's workspace and moveEntry run
  // as anyone else would silently match nothing. `move-note-${p}` is its own
  // element, deliberately NOT `note-${p}` — that one is sync's own progress
  // surface, and the two drains must not fight over one text node.
  const moveControl = TEAM_MODE && integrationsAdmin && integrationsOwner && !integrationPaused(info)
    ? `<p class="digest-note">${escHtml(tPlural('integrations.moveHint', info.itemCount, {
        noun: integrationNoun(p, info.itemCount),
        layer: integrationPlaceName(info),
      }))}</p>
      <button class="digest-btn" id="move-${p}" data-onclick="confirmMoveIntegrationMemories('${p}', this)"><i class="ti ti-arrow-right"></i> ${escHtml(t('integrations.moveNow'))}</button>
      <p class="digest-note" id="move-note-${p}" aria-live="polite"></p>`
    : ''
  return `
    <div class="integration-row">
      <div class="integration-head"><i class="ti ${icon}"></i><span>${appLink(p, info.name, info.site)}</span><span class="integration-state connected">${escHtml(info.workspaceName || t('integrations.connected'))}</span></div>
      <p class="digest-note" id="note-${p}">${escHtml(count)} &middot; ${escHtml(t('integrations.lastSync', { when: last }))}</p>
      ${provenance ? `<p class="digest-note">${escHtml(provenance)}</p>` : ''}${integrationPaused(info) ? `
      <p class="digest-note"><i class="ti ti-player-pause"></i> ${escHtml(t('integrations.paused', { locker: integrationPlaceName(info) }))}</p>` : ''}
      ${layerControl}
      ${moveControl}
      ${err}
      ${skippedLine}
      ${sensitiveLine}
      ${integrationsAdmin
        ? `<div class="integration-actions">
        <button class="digest-btn" data-onclick="syncIntegration('${p}', this)"><i class="ti ti-refresh"></i> ${escHtml(t('integrations.syncNow'))}</button>
        <button class="digest-btn danger" data-onclick="disconnectIntegration('${p}', this)">${escHtml(t('menu.disconnect'))}</button>
      </div>`
        : `<p class="digest-note">${escHtml(t('integrations.adminsOnly'))}</p>`}
    </div>`
}

async function connectIntegration(provider, btn) {
  const errEl = document.getElementById(`err-${provider}`)
  const signIn = integrationsInfo.some((i) => i.provider === provider && i.signIn)
  let token
  if (signIn) {
    // The app sends the browser back to this address, so it has to be the one that is open.
    if (WORKER_URL !== window.location.origin) { errEl.textContent = t('integrations.signInBrowser'); return }
  } else if (provider.startsWith('email')) {
    const email = (document.getElementById(`email-${provider}`).value || '').trim()
    const pw = (document.getElementById(`tok-${provider}`).value || '').trim()
    if (!email || !pw) { errEl.textContent = t('integrations.needEmailPw'); return }
    token = JSON.stringify({ email: email, appPassword: pw })
  } else {
    token = (document.getElementById(`tok-${provider}`).value || '').trim()
    if (!token) { errEl.textContent = t('integrations.needSecret'); return }
  }
  const wsEl = document.getElementById(`ws-${provider}`)
  // One that is connected keeps its place, so none is named.
  const connected = integrationsInfo.some((i) => i.provider === provider && i.connected)
  const target = connected ? {} : integrationTarget(wsEl && TEAM_MODE ? wsEl.value : 'personal')
  if (signIn) await startSignIn(provider, target, btn, errEl)
  else await sendConnection(provider, token, target, btn, errEl)
}

async function sendConnection(provider, token, target, btn, errEl) {
  btn.disabled = true
  btn.textContent = t('auth.connectingEllipsis')
  errEl.textContent = ''
  try {
    const res = await fetch(`${WORKER_URL}/integrations/${encodeURIComponent(provider)}/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ token, ...target }),
    })
    const data = await res.json()
    if (!res.ok || !data.ok) throw new Error(data.error || t('integrations.couldNotConnectShort'))
    await loadIntegrations()
    // Kick off the first sync automatically.
    const syncBtn = document.querySelector(`[data-onclick^="syncIntegration('${provider}'"]`)
    if (syncBtn) syncIntegration(provider, syncBtn)
  } catch (e) {
    errEl.textContent = e.message || t('auth.couldNotConnect')
    btn.disabled = false
    btn.textContent = t('auth.connect')
  }
}

const SIGN_IN_KEY = 'sb_connect'

/** To the app's own sign-in. What this tab keeps meanwhile is needed to finish, so a link somebody sends cannot. */
async function startSignIn(provider, target, btn, errEl) {
  const field = document.getElementById(`addr-${provider}`)
  const own = document.getElementById(`own-${provider}`)
  // Nothing for one that is connected: it stays where it is.
  const address = !field ? undefined : own && own.checked ? field.value.trim() : ''
  if (own && own.checked && !address) { errEl.textContent = t('integrations.needAddress'); field.focus(); return }
  btn.disabled = true
  errEl.textContent = ''
  try {
    const res = await fetch(`${WORKER_URL}/integrations/${encodeURIComponent(provider)}/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ address }),
    })
    const data = await res.json()
    if (!res.ok || !data.ok) throw new Error(data.error || t('integrations.couldNotConnectShort'))
    sessionStorage.setItem(SIGN_IN_KEY, JSON.stringify({ provider, state: data.state, keep: data.keep, target }))
    window.location.assign(data.url)
  } catch (e) {
    errEl.textContent = e.message || t('auth.couldNotConnect')
    btn.disabled = false
  }
}

/** Back from there: `/?connect=<provider>&code=…&state=…`. On load (auth.js showApp). */
async function handleConnectLink() {
  const params = new URLSearchParams(window.location.search)
  const provider = params.get('connect')
  if (!provider || !AUTH_TOKEN) return
  history.replaceState(null, '', window.location.pathname)
  let kept = null
  try {
    kept = JSON.parse(sessionStorage.getItem(SIGN_IN_KEY))
    sessionStorage.removeItem(SIGN_IN_KEY)
  } catch {}
  await openSettings('integrations')
  await loadIntegrations()
  const info = integrationsInfo.find((i) => i.provider === provider && i.signIn)
  if (!info) return
  openCategory(integrationCategoryId(info))
  const errEl = document.getElementById(`err-${provider}`)
  const btn = document.querySelector(`[data-onclick^="connectIntegration('${provider}'"]`)
  if (!errEl || !btn) return
  const code = params.get('code')
  if (!code || !kept || kept.provider !== provider || !kept.state || kept.state !== params.get('state')) {
    errEl.textContent = t('integrations.signInUnfinished')
    return
  }
  await sendConnection(provider, JSON.stringify({ ...kept.keep, code, iss: params.get('iss') }), kept.target, btn, errEl)
}

/**
 * Move a connected integration's mirror layer without disconnecting.
 *
 * Only an EXPLICIT rejection from the Worker (a parsed JSON body with
 * `ok: false`, e.g. a 403) proves the write never landed — that is the one
 * case it is safe to restore `previousValue` locally. Two other failure
 * shapes can happen AFTER the Worker has already committed and audited the
 * change: `res.json()` throwing on a non-JSON body (a plain-text 404 from the
 * generic router, or a Cloudflare 502/504 HTML page replacing a response
 * whose origin write already succeeded) and the fetch promise rejecting after
 * the request was served. For those, guessing at `previousValue` could show
 * "personal" while the server holds "company", so instead this re-reads the
 * server's actual state via loadIntegrations() (which re-renders from a fresh
 * GET and swallows its own errors) and surfaces the error alongside it. The
 * select is disabled for the duration of the request so a second rapid
 * change cannot fire an overlapping last-write-wins request.
 *
 * A 409 means someone else changed the connection first: also re-read, then
 * shown with the server's words. Re-reading redraws the card, so the message
 * is written to the card that is on screen by then.
 */
async function changeIntegrationLayer(provider, selectEl, previousValue) {
  if (selectEl.disabled) return
  const requested = selectEl.value
  const info = integrationsInfo.find((i) => i.provider === provider) || {}
  if (requested === 'personal' && info.mirrorTeam) {
    let sent = false
    openDangerConfirm({
      title: t('integrations.toPersonalTitle'),
      body: t('integrations.toPersonalBody', { name: info.name || provider }),
      confirmLabel: t('integrations.toPersonal'),
      tone: 'primary',
      onConfirm: (_checked, done) => {
        sent = true
        done()
        return sendIntegrationLayer(provider, selectEl, previousValue)
      },
      onClose: () => {
        if (!sent) selectEl.value = previousValue
      },
    })
    return
  }
  return sendIntegrationLayer(provider, selectEl, previousValue)
}

/** Asked already, where it needs that. */
async function sendIntegrationLayer(provider, selectEl, previousValue) {
  if (selectEl.disabled) return
  const requested = selectEl.value
  const say = (message) => {
    const el = document.getElementById(`err-${provider}`)
    if (el) el.textContent = message
  }
  say('')
  selectEl.disabled = true
  try {
    let res
    try {
      res = await fetch(`${WORKER_URL}/integrations/${encodeURIComponent(provider)}/layer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
        body: JSON.stringify(integrationTarget(requested)),
      })
    } catch (e) {
      // The request may have already been served — do not guess.
      await loadIntegrations()
      say(e.message || t('integrations.layerChangeFailedShort'))
      return
    }
    let data
    try {
      data = await res.json()
    } catch {
      // Non-JSON body (plain-text 404, or a gateway HTML page) — same "may
      // have already committed" uncertainty as above.
      await loadIntegrations()
      say(t('integrations.layerChangeFailedShort'))
      return
    }
    if (!res.ok || !data.ok) {
      // An explicit, parsed rejection — the server did not commit, so
      // restoring the pre-change value is accurate, not a guess.
      selectEl.value = previousValue
      if (res.status === 409) await loadIntegrations()
      say(data.error || t('integrations.layerChangeFailedShort'))
      return
    }
    await loadIntegrations()
  } finally {
    selectEl.disabled = false
    // The card was redrawn under the keyboard: give the new menu the focus the old one had.
    const again = document.getElementById(`ws-${provider}`)
    if (again && again !== selectEl && (!document.activeElement || document.activeElement === document.body)) again.focus()
  }
}

async function syncIntegration(provider, btn) {
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('integrations.syncing'))}`
  const note = document.getElementById(`note-${provider}`)
  const same = orgSamePerson()
  try {
    // Each call processes a bounded batch and reports what's left — loop
    // until the backlog drains (same pattern as runVectorize).
    let remaining = 1, processed = 0, skipped = 0, guard = 0
    // 2,000 rounds: 10,000 notes, the most a list has. The hourly run does what is left.
    while (remaining > 0 && guard < 2000) {
      guard++
      const res = await fetch(`${WORKER_URL}/integrations/${encodeURIComponent(provider)}/sync`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
      const data = await res.json()
      if (!same()) return
      if (!res.ok || !data.ok) throw new Error(data.error || t('integrations.syncFailed'))
      processed += (data.created ?? 0) + (data.updated ?? 0)
      skipped += data.skipped ?? 0
      remaining = data.remaining ?? 0
      if (note) {
        note.textContent = t('integrations.syncingProgress', {
          n: processed,
          noun: integrationNoun(provider, processed),
        })
      }
      // A batch with zero progress means everything in it failed: stop. A batch that was all skipped (items
      // holding a password or key), or whose memories were deleted here, is progress: the next batch is a different set.
      if ((data.created ?? 0) + (data.updated ?? 0) + (data.deleted ?? 0) + (data.removed ?? 0) + (data.skipped ?? 0) === 0 && remaining > 0) break
    }
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-check"></i> ${escHtml(tPlural('integrations.synced', processed))}`
    btn.style.color = 'var(--good)'
    if (note && skipped) note.textContent = tPlural('integrations.skippedNote', skipped, { n: skipped })
    setTimeout(loadIntegrations, 900)
    refreshAll()
  } catch (e) {
    if (!same()) return
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-alert-triangle"></i> ${escHtml(t('integrations.syncFailed'))}`
    btn.style.color = 'var(--danger)'
    setTimeout(loadIntegrations, 3000)
  }
}

/**
 * The confirmation gate (locked decision 11): openDangerConfirm is the
 * question, moveIntegrationMemories is the operation, and they are two
 * functions so the drain can keep running after the sheet closes, the same
 * way confirmBulkMove's own drain outlives its sheet (public/js/recent.js).
 * Reads itemCount and mirrorWorkspace off integrationsInfo — the same source
 * disconnectIntegration reads its own confirmation facts from.
 */
function confirmMoveIntegrationMemories(provider, btn) {
  const info = integrationsInfo.find((i) => i.provider === provider) || {}
  const sharing = info.mirrorWorkspace === 'company'
  const noun = integrationNoun(provider, info.itemCount)
  // Captured HERE, at confirmation time, and threaded through every page of
  // the drain (#347 review item 5) — moveIntegrationMemories never re-reads
  // the connection's live layer mid-drain, so a layer flip after the user
  // confirmed cannot silently move memories somewhere they never agreed to.
  const expectedTarget = sharing ? 'company' : 'personal'
  // The move route compares the team too, so a team change mid-drain stops it like a layer change does.
  const expectedTeam = sharing && info.mirrorTeam && info.mirrorTeam.id ? info.mirrorTeam.id : undefined
  openDangerConfirm({
    title: t('danger.confirmMoveTitle'),
    body: tPlural('integrations.confirmMoveBodyTeam', info.itemCount, { noun, team: integrationPlaceName(info) }),
    confirmLabel: t('integrations.moveNow'),
    // done() closes the sheet immediately and unconditionally — the drain
    // outlives the sheet (locked decision 11) — but the handler still awaits
    // moveIntegrationMemories so a caller driving confirmation programmatically
    // (or runConfirmAction itself) can await the full drain if it chooses to.
    onConfirm: async (_checked, done) => {
      done()
      await moveIntegrationMemories(provider, btn, expectedTarget, expectedTeam)
    },
  })
}

/**
 * Pure drain loop for POST /integrations/:provider/move — no DOM, so it can be
 * driven with a fake `post` in tests (see test/ui/move-loop.test.ts). Calls
 * `post(cursor)` with `undefined` first, then the previous response's own
 * `cursor`, until a response comes back with a falsy cursor.
 *
 * Unlike syncIntegration's guard-counted loop, a mid-drain failure here does
 * NOT throw away what was already moved: the thrown Error carries a `.partial`
 * totals object, so the caller can say "N moved so far, safe to resume"
 * instead of a bare "failed". A batch that reports `remaining > 0` but returns
 * the SAME cursor it was called with is a stalled drain (the server made no
 * forward progress through the item map) and fails loudly rather than
 * spinning forever — distinct from a batch that is all refusals but whose
 * cursor keeps advancing, which is real progress through the map even though
 * nothing moved.
 *
 * A finished pass (cursor exhausted) whose vectorFailures is greater than
 * zero means some entries moved in D1 but never got their Vectorize stamp
 * confirmed — moveEntry's no_change branch now carries vectorIds so a fresh
 * walk of the item map (a "repair pass": another call with no cursor) can
 * fix them, since they come back as alreadyThere and get re-stamped. Only
 * worth another pass while it is actually improving: each pass's
 * vectorFailures must be strictly less than the one before it (the first
 * pass is compared against Infinity, so any non-zero result earns one
 * attempt). That strictly-decreasing rule is the termination rule and stays
 * exactly as written — the ceiling below is a backstop against a future
 * regression of it, not a retry policy.
 *
 * A repair pass re-walks the WHOLE item map from index 0, so `missing` and
 * `refused` (and `errored` — see below) would double-count on every pass if
 * accumulated unconditionally: the same stale pointer is "missing" again on
 * every walk, not a newly discovered one. Only the first pass's counts (and
 * the progress denominator they drive) are shown to the operator; `moved`
 * and `alreadyThere` keep accumulating across every pass, since a repair
 * pass turning a moved-but-unstamped entry into a confirmed alreadyThere IS
 * new information.
 */
async function runMoveLoop(provider, post, onProgress) {
  const totals = { moved: 0, alreadyThere: 0, missing: 0, refused: 0, errored: 0 }
  let cursor
  let pass = 0
  let passCount = 0
  let prevPassFailures = Infinity
  let passFailures = 0
  // The first pass's own progress figure, frozen once it finishes — used
  // both to pin the progress denominator during repair passes (which must
  // not inflate it) and to derive the ceiling below, since a repair pass
  // cannot discover more items than the first pass already found.
  let mapSize = null
  for (;;) {
    const sentCursor = cursor
    let res
    try {
      res = await post(cursor)
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e))
      err.partial = { ...totals }
      throw err
    }
    totals.moved += res.moved ?? 0
    totals.alreadyThere += res.alreadyThere ?? 0
    if (res.savedSensitive) totals.savedSensitive = (totals.savedSensitive ?? 0) + res.savedSensitive
    if (pass === 0) {
      totals.missing += res.missing ?? 0
      totals.refused += res.refused ?? 0
      if (res.kept) totals.kept = (totals.kept ?? 0) + res.kept
      totals.errored += res.errored ?? 0
    }
    // The server reports vectorFailures once per call, so a multi-page pass
    // accumulates it across its own pages.
    passFailures += res.vectorFailures ?? 0
    const remaining = res.remaining ?? 0
    let done, total
    if (pass === 0) {
      // Reflects actual moves (plus already-there, which is idempotent
      // success), never missing, refused, or errored — those didn't move
      // anything, so counting them here would inflate the in-progress figure
      // past what actually happened.
      done = totals.moved + totals.alreadyThere
      total = done + remaining
    } else {
      // A repair pass re-walks the same map — it cannot make the map bigger
      // or reveal new items, so the operator sees the size the first pass
      // already established, not an inflated repeat count.
      done = mapSize
      total = mapSize
    }
    if (onProgress) onProgress({ done, total })
    if (remaining > 0 && res.cursor === sentCursor) {
      const err = new Error('Move did not advance: the cursor is stalled')
      err.partial = { ...totals }
      throw err
    }
    cursor = res.cursor
    if (!cursor) {
      if (pass === 0) mapSize = done
      if (passFailures > 0 && passFailures < prevPassFailures) {
        prevPassFailures = passFailures
        passFailures = 0
        pass++
        passCount++
        // Backstop against a regression of the strictly-decreasing check
        // above (a mutation-tested `<=` spins forever): the number of
        // repair passes can never exceed the number of items in the map,
        // since vectorFailures is itself bounded by mapSize and strictly
        // decreases by at least 1 each pass. Anything past that is not a
        // slow repair, it is a broken termination rule.
        const ceiling = Math.max(mapSize, 1)
        if (passCount > ceiling) {
          throw new Error(
            `Move did not finish: repair passed ${passCount} times without converging. Stop and check Vectorize/D1 before retrying.`
          )
        }
        // Yield to the macrotask queue between passes so a spinning loop
        // (e.g. from a regression of the check above) stays interruptible
        // instead of starving the event loop with a pure microtask cycle.
        // setTimeout isn't available in every harness this file loads into
        // (see test/ui/move-loop.test.ts's bare vm context), so fall back to
        // a plain microtask there rather than throwing.
        await (typeof setTimeout === 'function'
          ? new Promise((resolve) => setTimeout(resolve, 0))
          : Promise.resolve())
        continue // cursor is already falsy — next call starts a fresh pass
      }
      totals.vectorFailures = passFailures
      return totals
    }
  }
}

/**
 * Drive runMoveLoop against the real Worker route, reporting progress into
 * move-note-${provider} and, on a mid-drain failure, saying plainly that the
 * move stopped partway and that resuming is safe — the upkeep.restore*
 * convention, not syncIntegration's bare "failed" with no count.
 */
async function moveIntegrationMemories(provider, btn, expectedTarget, expectedTeam) {
  if (btn.disabled) return
  const note = document.getElementById(`move-note-${provider}`)
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('integrations.moving'))}`
  const same = orgSamePerson()
  const post = async (cursor) => {
    if (!same()) throw new Error() // Ends the loop; nothing is said below.
    const res = await fetch(`${WORKER_URL}/integrations/${encodeURIComponent(provider)}/move`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ ...(cursor ? { cursor } : {}), ...(expectedTarget ? { expectedTarget } : {}), ...(expectedTeam ? { expectedTeam } : {}) }),
    })
    let data
    try {
      data = await res.json()
    } catch {
      const err = new Error(t('integrations.moveFailedShort'))
      err.status = res.status
      throw err
    }
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || t('integrations.moveFailedShort'))
      err.status = res.status
      err.code = data.code
      throw err
    }
    return data
  }
  try {
    const totals = await runMoveLoop(provider, post, ({ done }) => {
      if (note && same()) {
        note.textContent = t('integrations.movingProgress', {
          n: done,
          noun: integrationNoun(provider, done),
        })
      }
    })
    if (!same()) return
    // The success condition is "did anything productive happen", never a
    // single named field — a D1 problem that makes every item throw reports
    // moved:0 errored:10 forever advancing, and a future counter meaning
    // failure must trip this the same way `errored` and `missing` already do.
    const nothingProductive = totals.moved + totals.alreadyThere === 0
    const failedCount = (totals.refused ?? 0) + (totals.errored ?? 0)
    // Of the refused ones: what a legal hold keeps where it is. Trying again changes nothing.
    const kept = totals.kept ?? 0
    const keptText = kept ? tPlural('legalHold.keptByMove', kept, { n: kept }) : ''
    // Only stale item-map pointers, nothing else went wrong: the existing
    // "nothing left to move" empty state.
    const onlyMissing = nothingProductive && totals.missing > 0 && failedCount === 0
    // Refusals and/or errors, not just stale pointers — a real failure, not
    // an empty map.
    const hasFailures = nothingProductive && failedCount > 0
    // A drain that finishes with outstanding vectorFailures did move the D1
    // rows, but the repair passes inside runMoveLoop couldn't close the gap
    // (a genuinely broken index, most likely) — real, not the "all clear"
    // checkmark, since search still can't see those entries in their new layer.
    const hasVectorFailures = (totals.vectorFailures ?? 0) > 0
    if (hasFailures) {
      // Same short label a network-level failure gets — the operator sees
      // the consequence spelled out in the note below, not here.
      btn.innerHTML = `<i class="ti ti-alert-triangle"></i> ${escHtml(t('integrations.moveFailedShort'))}`
      btn.style.color = ''
    } else if (onlyMissing) {
      btn.innerHTML = `<i class="ti ti-alert-triangle"></i> ${escHtml(t('integrations.moveResultNone'))}`
      btn.style.color = ''
    } else if (hasVectorFailures) {
      btn.innerHTML = `<i class="ti ti-alert-triangle"></i> ${escHtml(t('integrations.moveResultNeedsRepair'))}`
      btn.style.color = ''
    } else {
      btn.innerHTML = `<i class="ti ti-check"></i> ${escHtml(tPlural('integrations.moveResultMoved', totals.moved, { n: totals.moved }))}`
      btn.style.color = 'var(--good)'
    }
    btn.classList.remove('digest-btn--loading')
    btn.disabled = false
    if (note) {
      if (hasFailures) {
        // States the count, that those memories could NOT be moved, and what
        // to do — the consequence, not the field name (`refused`/`errored`).
        const failed = failedCount - kept
        note.textContent = [failed > 0 && tPlural('integrations.moveResultFailed', failed, { n: failed }), keptText].filter(Boolean).join(' ')
      } else {
        const parts = []
        if (totals.moved > 0) parts.push(tPlural('integrations.moveResultMoved', totals.moved, { n: totals.moved }))
        const refused = (totals.refused ?? 0) - kept
        if (refused > 0) parts.push(tPlural('integrations.moveResultRefused', refused, { n: refused }))
        if (kept) parts.push(keptText)
        if (totals.missing > 0) parts.push(tPlural('integrations.moveResultMissing', totals.missing, { n: totals.missing }))
        note.textContent = parts.length ? parts.join(' · ') : t('integrations.moveResultNone')
        if (totals.savedSensitive) note.textContent += ' · ' + tPlural('sensitive.saved', totals.savedSensitive, { n: totals.savedSensitive })
        if (hasVectorFailures) {
          note.textContent += ' ' + tPlural('integrations.moveVectorFailures', totals.vectorFailures, { n: totals.vectorFailures })
        }
      }
    }
    setTimeout(loadIntegrations, 900)
    refreshAll()
  } catch (e) {
    if (!same()) return
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-alert-triangle"></i> ${escHtml(t('integrations.moveFailedShort'))}`
    btn.style.color = 'var(--danger)'
    btn.disabled = false
    const movedSoFar = e.partial ? e.partial.moved : 0
    if (note) {
      if (e.code === 'owner_left') {
        // The server says exactly why; retrying or reconfirming cannot help until the owner is back on the team.
        note.textContent = e.message
      } else if (e.status === 403) {
        // A permission refusal, never a transient failure — retrying (or
        // "resuming") can never fix it, so this copy is deliberately never
        // the retry-safe / resume-safe family, no matter how much already
        // moved before the refusal landed.
        note.textContent = t('integrations.moveRefusedOwner')
      } else if (e.status === 409) {
        // The confirmed layer no longer matches the connection's current
        // one — a fresh confirmation is required, not a resume: blindly
        // continuing would move memories into a layer the user never agreed to.
        // The operator can only decide WHAT to reconfirm if told how much
        // already landed in the layer they originally confirmed (#355).
        note.textContent = movedSoFar > 0
          ? tPlural('integrations.moveLayerChangedPartial', movedSoFar, { n: movedSoFar })
          : t('integrations.moveLayerChanged')
      } else if (movedSoFar > 0) {
        note.textContent = t('integrations.moveStoppedPartway', { n: movedSoFar })
      } else {
        note.textContent = t('integrations.moveFailedFirstCall')
      }
    }
  }
}

/**
 * Drop a connection, optionally taking what it synced with it.
 *
 * This used to ask twice in a row: disconnect?, then delete the memories?.
 * Two stacked dialogs for one action is what teaches people to click through
 * without reading, and the second question was never a second decision — it
 * modifies the first. So it is a checkbox on the one sheet, and it is only
 * offered when there is actually something to delete. A hidden checkbox
 * reports false, which is the same default the second confirm had.
 */
async function disconnectIntegration(provider, btn) {
  const info = integrationsInfo.find((i) => i.provider === provider) || {}
  openDangerConfirm({
    title: t('danger.disconnectTitle'),
    body: t('integrations.disconnectConfirm', { name: info.name || provider }),
    confirmLabel: t('menu.disconnect'),
    checkboxLabel:
      info.itemCount > 0
        ? tPlural('integrations.purgeConfirm', info.itemCount, {
            noun: tPlural('integrations.nounMemory', info.itemCount),
          })
        : '',
    onConfirm: async (purge, done) => {
      btn.disabled = true
      btn.textContent = t('integrations.disconnecting')
      const same = orgSamePerson()
      try {
        // A purge runs in pages: 202 with done:false hands back next_cursor to continue from.
        let cursor
        for (;;) {
          const res = await fetch(`${WORKER_URL}/integrations/${encodeURIComponent(provider)}/disconnect`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
            body: JSON.stringify(cursor === undefined ? { purge } : { purge, cursor }),
          })
          const data = await res.json()
          if (!same()) return
          if (!res.ok || !data.ok) throw new Error(data.error || t('integrations.disconnectFailed'))
          if (data.logged === false) showToast(t('activity.doneNotLogged'))
          if (data.done !== false) break
          cursor = data.next_cursor
        }
        await loadIntegrations()
        if (purge) refreshAll()
      } catch (e) {
        if (!same()) return
        btn.disabled = false
        btn.textContent = t('menu.disconnect')
        showToast(e.message || t('integrations.disconnectFailed'))
      }
      done()
    },
  })
}
