/**
 * Whether the token may be sent to this Worker address: https, or http on this machine only, so the token and the
 * secrets saved in Settings never cross a network in the clear. Not even to the page's own address, if that is http.
 */
function workerAddressAllowed(url) {
  return /^https:\/\/[^/]/i.test(url) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(url)
}

/** The page talks to its own address only (public/_headers), so somebody who typed another one is sent there. */
function sayOtherAddress(origin) {
  const err = document.getElementById('auth-error')
  const link = document.createElement('a')
  link.href = link.textContent = origin
  err.textContent = `${t('auth.otherAddress')} `
  err.append(link)
}

async function connect() {
  const typed = document.getElementById('auth-url').value.trim()
  const tok = document.getElementById('auth-token').value.trim()
  const err = document.getElementById('auth-error')
  const btn = document.getElementById('auth-connect')
  if (!typed || !tok) {
    err.textContent = t('auth.fillBoth')
    return
  }
  if (!workerAddressAllowed(typed) || !URL.canParse(typed)) {
    err.textContent = t('auth.httpsOnly')
    return
  }
  const url = new URL(typed).origin
  if (url !== window.location.origin) return sayOtherAddress(url)
  btn.textContent = t('auth.connecting')
  btn.disabled = true
  err.textContent = ''
  try {
    const res = await fetch(`${url}/list?n=1`, { headers: { Authorization: `Bearer ${tok}` } })
    if (res.status === 401) {
      // The Worker says WHY (src/lib/identity.ts): a suspended or removed member
      // holds a token that is not wrong, so "Invalid token" sent them off to
      // re-copy a token that was never the problem. Only a token that hashes to
      // a real member can produce anything but invalid_token, so this cannot
      // report an account state to someone who guessed. An older Worker sends no
      // code at all, which falls through to the message it always sent.
      const body = await res.json().catch(() => ({}))
      if (body.code === 'secret_replaced') throw new Error(t('auth.secretReplaced'))
      if (body.code === 'example_token') throw new Error(t('auth.exampleToken'))
      if (body.code === 'tokens_off') {
        setTokenSignIn(false)
        offerSingleSignOn()
        throw new Error(t('auth.tokensOff'))
      }
      throw new Error(
        t(
          `auth.${body.code === 'suspended' ? 'accountSuspended' : body.code === 'removed' ? 'accountRemoved' : 'invalidToken'}`,
        ),
      )
    }
    if (res.status === 429 && (await res.json().catch(() => ({}))).code === 'too_many_tries') throw new Error(t('auth.tooManyTries'))
    if (!res.ok) throw new Error((typeof networkRefusalOf === 'function' && (await networkRefusalOf(res))) || t('auth.serverError', { status: res.status }))
    const goesOn = !pageOpened || (await isSamePerson(url, tok))
    localStorage.setItem('sb_url', url)
    localStorage.setItem('sb_token', tok)
    try { sessionStorage.removeItem(DRAFT_KEY) } catch {}
    if (!goesOn && startOver()) return
    WORKER_URL = url
    AUTH_TOKEN = tok
    sessionUserId = ''
    document.body.classList.remove('by-code')
    btn.textContent = t('auth.connect')
    btn.disabled = false
    showApp()
    if (typeof offerFirstPasskey === 'function') offerFirstPasskey()
  } catch (e) {
    err.textContent = e.message || t('auth.couldNotConnect')
    btn.textContent = t('auth.connect')
    btn.disabled = false
  }
}

/** Whose session this page opened with, or '' for a token. */
let sessionUserId = ''
/** Whether this page has shown someone's memories, and whose, if it is known and they did not sign out. */
let pageOpened = false
let pageUserId = ''
/** Whether this browser held a session next to the token the page opened with. */
let sessionBeside = false
const DRAFT_KEY = 'sb_draft'
/** The ways in without a token, in the order of their buttons in index.html. The first one shown is the main one. */
const WAYS_IN = ['auth-passkey', 'auth-sso', 'auth-google', 'auth-email']
/** A new install: the setup page is the only place to go (resumeSession). */
let nobodyCanSignIn = false

/**
 * Shows the buttons for the ways to sign in this Worker offers without a token, and says whether someone may be signed
 * in without one. Anything but a 200 means it has no such way. With tokens off the token form is gone (data-tokens), so
 * a screen without a button says what to do instead.
 */
async function offerSingleSignOn() {
  // Back from the provider, the desktop app's window would open with the app's own token instead.
  if (window.SB_DESKTOP) return false
  if (WAYS_IN.some((id) => document.getElementById(id).style.display !== 'none')) return true
  let options
  try {
    const res = await fetch(`${window.location.origin}/sign-in/options`)
    if (res.status !== 200) return false
    options = await res.json()
  } catch {
    return false
  }
  const passkeys = options?.passkeys === true
  const offered = {
    'auth-passkey': passkeys,
    'auth-sso': options?.oidc === true,
    'auth-google': options?.google === true,
    'auth-email': options?.emailCodes === true,
  }
  const ways = WAYS_IN.filter((id) => offered[id])
  if (options?.oidc === true) SINGLE_SIGN_ON = true
  document.getElementById('auth-email').href = `/sign-in/code?lang=${getLocale()}`
  // A browser that cannot use passkeys keeps the token form, but may still hold a session.
  const usable = typeof passkeysUsable === 'function' && passkeysUsable()
  const shown = ways.filter((id) => id !== 'auth-passkey' || usable).map((id) => document.getElementById(id))
  for (const button of shown) button.style.display = ''
  const first = shown[0]
  if (first) putFirst(first, options.requireSso === true)
  if (options?.tokens !== false) return ways.length > 0
  setTokenSignIn(false)
  document.getElementById('auth-setup').hidden = ways.length > 0
  if (options.requireSso === true) {
    const about = document.getElementById('auth-setup-about')
    about.setAttribute('data-i18n', 'auth.ssoMissing')
    about.textContent = t('auth.ssoMissing')
  }
  document.getElementById('auth-no-passkeys').hidden = !!first || !passkeys
  document.getElementById('auth-no-way').hidden = !first
  nobodyCanSignIn = !ways.length && options.requireSso !== true
  return true
}

/**
 * The sign-in screen once there is a way in without a token. The token form stays in reach behind a link: it is the owner's
 * way in when the provider is down, and an invited member's first way in while single sign-on is not required. This
 * only arranges the screen; the Worker decides who gets in.
 */
function putFirst(button, required) {
  button.classList.remove('btn-secondary')
  button.classList.add('btn-primary')
  document.getElementById('auth-invite-toggle').style.display = 'none'
  const toggle = document.getElementById('auth-owner-toggle')
  toggle.style.display = ''
  if (!required) {
    toggle.setAttribute('data-i18n', 'auth.useToken')
    toggle.textContent = t('auth.useToken')
    tokenForInvites = true
  }
  showTokenForm(false)
}

/** Whether opening the token form also brings back the note for people with a team invite. */
let tokenForInvites = false

function showTokenForm(visible) {
  if (tokenForInvites) document.getElementById('auth-invite-toggle').style.display = visible ? '' : 'none'
  for (const id of ['auth-subtitle', 'auth-form']) document.getElementById(id).style.display = visible ? '' : 'none'
  document.getElementById('auth-owner-toggle').setAttribute('aria-expanded', String(visible))
  // Its steps are about that form.
  if (!visible && document.getElementById('auth-invite-help').style.display !== 'none') toggleInviteHelp()
}

function toggleOwnerSignIn() {
  const opening = document.getElementById('auth-form').style.display === 'none'
  showTokenForm(opening)
  if (opening) document.getElementById('auth-token').focus()
}

/**
 * Opens the dashboard for someone whose browser holds a session. Scripts cannot see that cookie, so
 * the Worker is asked. It belongs to this page's own address, whatever address a token was used with.
 */
async function resumeSession() {
  const person = (await offerSingleSignOn()) && (await whoIs(window.location.origin, { 'X-SB-Session': '1' }))
  // They may have connected with a token while this was being asked.
  if (person && !AUTH_TOKEN) {
    WORKER_URL = window.location.origin
    AUTH_TOKEN = SESSION_AUTH
    sessionUserId = person.userId
    // Leaves out what a code by email is not enough for (css, src/email-codes/limits.ts).
    document.body.classList.toggle('by-code', !!person.byCode)
    restoreDraft()
    showApp()
  } else if (nobodyCanSignIn && !AUTH_TOKEN) window.location.replace('/setup')
  // Only now, or the token form would flash up for someone who is already signed in.
  document.getElementById('auth-overlay').classList.remove('checking')
}

/** The person these headers sign in at this address, or null. */
async function whoIs(url, headers) {
  try {
    const res = await fetch(`${url}/team/me`, { headers })
    const person = res.ok ? (await res.json()).profile : null
    return person?.userId ? person : null
  } catch {
    return null
  }
}

/**
 * Opens with the stored token as always, and asks which account to go on with when the sign-in that was
 * just linked belongs to someone else. The session is asked about before the token is in use: a 401 for
 * it would otherwise count as the token's.
 */
async function openBesideSession(url, tok) {
  const signedIn = await whoIs(window.location.origin, { 'X-SB-Session': '1' })
  sessionBeside = !!signedIn
  WORKER_URL = url
  AUTH_TOKEN = tok
  showApp()
  const current = signedIn && (await whoIs(url, { Authorization: `Bearer ${tok}` }))
  if (!current || current.userId === signedIn.userId) return
  const names = { signedIn: signedIn.name || signedIn.userId, current: current.name || current.userId }
  let changing = false
  openDangerConfirm({
    title: t('auth.whichTitle'),
    body: t('auth.whichBody', names),
    confirmLabel: t('auth.whichChange', names),
    tone: 'primary',
    onConfirm: (_checked, done) => {
      changing = true
      localStorage.removeItem('sb_url')
      localStorage.removeItem('sb_token')
      done()
      startOver()
    },
    onClose: () => {
      if (!changing) endServerSession()
    },
  })
}

/** What is in the composer when a session ends waits in this tab for the same person. */
function stashDraft(user = sessionUserId) {
  const text = document.getElementById('home-field')?.value
  if (!text || !user) return
  try { sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ user, text })) } catch {}
}

function restoreDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(DRAFT_KEY))
    sessionStorage.removeItem(DRAFT_KEY)
    if (draft?.user !== sessionUserId) return
    const field = document.getElementById('home-field')
    field.value = draft.text
    onHomeInput(field)
  } catch {}
}

/** The request as it has to leave while a session is what signs it in. */
function withSession(input, opts, ours) {
  const headers = new Headers(opts?.headers ?? input?.headers)
  if (headers.get('Authorization') === `Bearer ${SESSION_AUTH}`) headers.delete('Authorization')
  if (ours && !headers.has('Authorization')) {
    headers.set('X-SB-Session', '1')
    // Tabs share the cookie: after someone else signs in, the Worker refuses this page instead of answering as them.
    headers.set('X-SB-User', sessionUserId)
  }
  return { ...opts, headers }
}

/** The Back button can bring this page back as it was, after someone else signed in. A 401 closes it. */
function recheckSession(event) {
  if (!event.persisted || AUTH_TOKEN !== SESSION_AUTH) return
  fetch(`${WORKER_URL}/team/me`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }).catch(() => {})
}

/** Secrets on screen go as soon as a sign-in ends. The rest waits, covered, for the same person. */
function hideSecrets() {
  if (typeof closeTeamTokenReveal === 'function') closeTeamTokenReveal()
  if (typeof closeSignInInvite === 'function') closeSignInInvite()
  if (typeof closeWebhookKey === 'function') closeWebhookKey()
  if (typeof closeBackupToken === 'function') closeBackupToken()
  if (typeof closeScriptKey === 'function') closeScriptKey()
  if (typeof closeOrganization === 'function') closeOrganization()
  if (typeof closeFamily === 'function') closeFamily()
}

/** Whether a token belongs to the person this page was showing. Not knowing is a no. */
async function isSamePerson(url, tok) {
  return !!pageUserId && (await whoIs(url, { Authorization: `Bearer ${tok}` }))?.userId === pageUserId
}

/**
 * The desktop app's window writes the app's own token on every page load, before this page runs. So who is to be signed in
 * after a reload, or nobody, waits in this tab for the next load (js/app.js), and only for that one.
 */
const RELOAD_KEY = 'sb_after_reload'
const SIGN_IN_KEYS = ['sb_url', 'sb_token']

/**
 * False when this browser keeps nothing: a reload would then sign the app's own person in.
 * shortcut: the page then goes on without one, and a late answer can still draw. Guard each loader if that is ever seen.
 */
function keepForReload() {
  try {
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(SIGN_IN_KEYS.map((key) => localStorage.getItem(key))))
    return true
  } catch {
    return false
  }
}

function takeFromReload() {
  let kept = null
  try {
    kept = sessionStorage.getItem(RELOAD_KEY)
    sessionStorage.removeItem(RELOAD_KEY)
  } catch {}
  if (!kept) return
  JSON.parse(kept).forEach((value, i) => (value === null ? localStorage.removeItem(SIGN_IN_KEYS[i]) : localStorage.setItem(SIGN_IN_KEYS[i], value)))
}

/**
 * Leaves nothing of the last person for the next one, and says whether the page is reloading. Typed text
 * goes first, because a browser may put it back after a reload.
 */
function startOver() {
  hideSecrets()
  if (typeof forgetToast === 'function') forgetToast()
  if (typeof forgetHome === 'function') forgetHome()
  if (typeof forgetSkills === 'function') forgetSkills()
  if (typeof forgetReview === 'function') forgetReview()
  if (typeof forgetOrganization === 'function') forgetOrganization()
  if (typeof forgetFamily === 'function') forgetFamily()
  document.querySelectorAll('#app input:not([type="checkbox"]), textarea').forEach((field) => { field.value = '' })
  if (window.SB_DESKTOP && !keepForReload()) return false
  window.location.reload()
  return true
}

/**
 * The session ended underneath us: an admin suspended or removed this member,
 * or rotated their token, while the window sat open. Phase 1 made the Worker
 * say WHY on every guarded route; connect() was the only thing reading it, so
 * a revocation mid-session showed up as four silently swallowed failures and a
 * screen full of numbers from before it happened.
 *
 * Self-disarming in two layers, both load-bearing. The watcher below is guarded
 * on AUTH_TOKEN, which covers a SEQUENTIAL burst; but refreshAll() fires four
 * requests at once, and all four get past that guard before any of them has
 * cleared it — so the guard on the first line here is what makes four
 * concurrent 401s produce one overlay. sb_url survives so the address stays
 * prefilled; only the token is dropped.
 *
 * Every element is guarded the same way. A missing one would throw part-way
 * through, INSIDE the interceptor's catch, which would swallow the sign-out and
 * leave a dead token on a screen with no message — the exact failure this whole
 * function exists to end.
 */
function sessionEnded(code) {
  if (!AUTH_TOKEN) return
  const url = WORKER_URL
  // They signed in without a token, so do not tell them to get a new one.
  const bySignIn = AUTH_TOKEN === SESSION_AUTH
  try { localStorage.removeItem('sb_token') } catch {}
  pageUserId = sessionUserId || (typeof teamYouId === 'undefined' ? '' : teamYouId) || ''
  // Someone here with a token comes back with a session once tokens are off.
  stashDraft(code === 'tokens_off' ? pageUserId : sessionUserId)
  hideSecrets()
  AUTH_TOKEN = ''
  // Tokens were turned off here. The page opens anew without the token, once: with a session if this browser has one, or
  // on the sign-in screen. Only if the token is really gone, or this would never end. The app's window has no
  // other way in to offer: there the reason stays on screen, and the page waits, covered, as after any ended sign-in.
  if (code === 'tokens_off' && !bySignIn && url === window.location.origin) {
    setTokenSignIn(false)
    let gone = false
    try { gone = localStorage.getItem('sb_token') === null } catch {}
    if (gone && !window.SB_DESKTOP && startOver()) return
  }
  const appEl = document.getElementById('app')
  if (appEl) appEl.style.display = 'none'
  const overlayEl = document.getElementById('auth-overlay')
  if (overlayEl) overlayEl.style.display = 'flex'
  const urlEl = document.getElementById('auth-url')
  if (urlEl) urlEl.value = url
  const tokEl = document.getElementById('auth-token')
  if (tokEl) tokEl.value = ''
  const errEl = document.getElementById('auth-error')
  if (errEl) {
    errEl.textContent = t(
      `auth.${code === 'suspended' ? 'accountSuspended' : code === 'removed' ? 'accountRemoved' : code === 'tokens_off' ? 'tokensOff' : bySignIn ? 'signInEnded' : 'sessionExpired'}`,
    )
  }
  offerSingleSignOn()
}

/**
 * One interceptor rather than 45 call sites. Every authenticated request in
 * the dashboard goes through the global fetch, and nothing else does; the
 * response is returned untouched, and — see the detached read below — at the
 * same moment native fetch would have returned it, so no caller's behaviour
 * and no caller's TIMING changes.
 */
function installAuthWatch(scope) {
  const target = scope || (typeof globalThis !== 'undefined' ? globalThis : null)
  if (!target || typeof target.fetch !== 'function' || target.__sbAuthWatch) return
  const native = target.fetch
  target.__sbAuthWatch = true
  target.fetch = async (input, opts) => {
    // fetch()'s first argument is a string, a Request, or a URL, and all three
    // spell the address differently. Reading only `.url` handled the first two
    // and silently produced `''` for a URL — which fails the same-Worker check
    // below, so a genuine revocation was ignored with nothing logged anywhere.
    // No call site passes a URL today; `fetch(new URL(path, WORKER_URL))` is
    // the idiomatic way to build one, so the next one will.
    const reqUrl =
      typeof input === 'string'
        ? input
        : typeof (input && input.url) === 'string'
          ? input.url // Request
          : typeof (input && input.href) === 'string'
            ? input.href // URL
            : ''
    // The boundary is the path separator, not a bare prefix: `startsWith` alone
    // would treat `https://brain.example.com.attacker.test/x` as this Worker and
    // let a lookalike host end a valid session. connect() strips the trailing
    // slash from what it stores and all 45 call sites build `${WORKER_URL}/…`,
    // so this excludes nothing the dashboard actually asks for.
    const isOurs = () => !!WORKER_URL && (reqUrl === WORKER_URL || reqUrl.startsWith(WORKER_URL + '/'))
    const res = await native(input, AUTH_TOKEN === SESSION_AUTH ? withSession(input, opts, isOurs()) : opts)
    // Asked again: they may have signed out, or in somewhere else, while this was on its way.
    if (res.status !== 401 || !AUTH_TOKEN || !isOurs()) return res
    // DETACHED, not awaited. `await res.clone().json()` would hold the caller
    // until the body finished streaming, while native fetch resolves at the
    // HEADERS — so a 401 whose body is slow (or never lands) would stall every
    // one of the 45 call sites behind a wrapper that is supposed to be
    // invisible. Reading it on its own chain restores native timing and only
    // moves the sign-out later, never away: sessionEnded still runs the moment
    // the body arrives. The `.catch` is load-bearing now that nothing awaits
    // this — a truncated or non-JSON body would otherwise become an unhandled
    // rejection with no owner.
    //
    // clone() itself is inside this try. Native fetch would have handed the
    // caller `res` untouched; a clone() that throws synchronously (a body
    // already read, a Response-like object that does not implement it) must
    // not turn that into a rejection the pre-wrapper code would never have
    // produced. The reason is simply unreachable then, same as a 401 from a
    // Worker too old to send a code — the session stands.
    try {
      res
        .clone()
        .json()
        .then((body) => {
          if (body && body.code) sessionEnded(body.code)
        })
        .catch(() => {})
    } catch {}
    return res
  }
}

/**
 * The sign-in overlay renders before any authenticated request, so TEAM_MODE
 * (set from GET /health, which requires a valid token) is not knowable here.
 * Probing team-mode unauthenticated would tell any visitor whether this
 * deployment has members — deployment shape leaking to the public internet.
 * So this ships unconditionally, as a single collapsed text link that issues
 * no request and causes no layout shift until pressed.
 */
function toggleInviteHelp() {
  const help = document.getElementById('auth-invite-help')
  const btn = document.getElementById('auth-invite-toggle')
  if (!help || !btn) return
  const opening = help.style.display === 'none'
  help.style.display = opening ? '' : 'none'
  btn.setAttribute('aria-expanded', String(opening))
  btn.textContent = opening ? t('auth.inviteHide') : t('auth.haveInvite')
  if (!opening) return
  // An invited member is, by construction, already looking at the Worker that
  // invited them — the URL is the one thing they do not have to be told, and
  // the token is the only thing they hold. Guarded on emptiness so this never
  // overwrites a URL someone typed; init() already prefills it anyway, so this
  // is a belt-and-braces path for a page loaded from a bookmark.
  const url = document.getElementById('auth-url')
  if (url && !url.value) url.value = window.location.origin
  const tok = document.getElementById('auth-token')
  if (tok) tok.focus()
}

async function showApp() {
  pageOpened = true
  document.getElementById('auth-overlay').style.display = 'none'
  // For the sign-in screen this page may show later, when they sign out or their session ends.
  document.getElementById('auth-overlay').classList.remove('checking')
  document.getElementById('app').style.display = 'flex'
  if (typeof renderHome === 'function') renderHome(null) // greeting before the network
  checkVectorize()
  // Doubles as the admin check: the Team nav entries stay hidden unless this
  // probe answers 200. See js/team.js.
  if (typeof loadTeam === 'function') loadTeam()
  // Awaited, unlike everything else here: a cold boot's very first
  // authenticated request can race a session/Worker that is not fully ready
  // yet, and nothing else on this screen surfaces that failure to the user —
  // refreshAll's own panels just render a beat late. #due/<id> deep links hit
  // this reliably, because loadDueQueue (unlike those) shows a permanent
  // "could not load" note on a failed fetch. Waiting for refreshAll first
  // gives whatever causes that race the time its own round trip already
  // takes, before the one fetch whose failure is visible fires.
  await refreshAll()
  // A due deep link (public/sw.js's notificationclick, or a shared link).
  // Needs WORKER_URL/AUTH_TOKEN, which is why these run here rather than in
  // init() — both the auto-login and manual-login paths call showApp(), and
  // neither has credentials before this point. Both are no-ops if nothing
  // is actually pending on their own channel(s); see public/js/due.js.
  if (typeof handleDueLink === 'function') handleDueLink()
  if (typeof handleReviewLink === 'function') handleReviewLink()
  if (typeof handleSettingsLink === 'function') handleSettingsLink()
  if (typeof handleConnectLink === 'function') void handleConnectLink()
  if (typeof resumeMoves === 'function') resumeMoves()
  if (typeof handleFamilyLink === 'function') void handleFamilyLink()
  if (typeof flushPendingDueLinkMessage === 'function') flushPendingDueLinkMessage()
  if (typeof loadNotificationsState === 'function') loadNotificationsState()
  // Gentle once-per-session nudge toward the install guide (mobile browsers
  // only) — a no-op everywhere else, see install-guide.js's own guards.
  if (typeof showInstallNudge === 'function') showInstallNudge()
}

/**
 * Ends the browser's session on the server, whose cookie is out of this page's reach, and says whether
 * it is gone. `device` is this browser's push subscription, which goes with it. `keepalive`: the person may close the tab right away.
 */
async function endServerSession(device) {
  try {
    const res = await fetch(`${window.location.origin}/sign-in/out`, {
      method: 'POST',
      headers: { 'X-SB-Session': '1', ...(device ? { 'Content-Type': 'application/json' } : {}) },
      ...(device ? { body: JSON.stringify({ endpoint: device.endpoint }) } : {}),
      keepalive: true,
    })
    // 404: single sign-on was turned off since, and with it every session.
    return res.ok || res.status === 404
  } catch {
    return false
  }
}

async function logout() {
  if (typeof closeSettings === 'function') closeSettings({ restoreFocus: false })
  // Whenever the dashboard is on the Worker's own address, with a token too: the browser may also hold a session
  // whatever this page knows about single sign-on, and the reload would open the dashboard with it. A 404 counts as
  // gone. The last two add the case of a token used with another of the Worker's addresses.
  const hasSession = AUTH_TOKEN === SESSION_AUTH || WORKER_URL === window.location.origin || SINGLE_SIGN_ON || sessionBeside
  const byToken = AUTH_TOKEN !== SESSION_AUTH
  const unsubscribeAt = `${WORKER_URL}/push/unsubscribe`
  const asThem = { Authorization: `Bearer ${AUTH_TOKEN}` }
  localStorage.removeItem('sb_url')
  localStorage.removeItem('sb_token')
  document.getElementById('app').style.display = 'none'
  WORKER_URL = ''
  AUTH_TOKEN = ''
  document.getElementById('auth-overlay').style.display = 'flex'
  document.getElementById('auth-url').value = ''
  document.getElementById('auth-token').value = ''
  document.getElementById('auth-error').textContent = ''
  sessionUserId = ''
  document.body.classList.remove('by-code')
  pageUserId = ''
  hideSecrets()
  // A shared browser must not go on showing this person's notifications. The server is told first: without its
  // row nothing is sent, whatever the browser's own half does.
  const device = typeof notificationsSupported === 'function' && notificationsSupported() ? await deviceToForget() : null
  if (device && byToken) tellServerToForget(unsubscribeAt, asThem, device.endpoint)
  const ending = hasSession ? endServerSession(device) : true
  if (device) await within(1000, Promise.resolve().then(() => device.unsubscribe()))
  if (!(await ending)) {
    // No reload: it would open the dashboard with the session that is still there.
    document.getElementById('auth-error').textContent = t('auth.signOutFailed')
    offerSingleSignOn()
    return
  }
  startOver()
}
