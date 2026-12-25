// Settings > Sign-in: whether tokens still open this Brain Locker. Only the owner can change it, and the Worker decides
// whether they may right now; this shows what turning it off means before it happens. Where the page itself depends on
// tokens is setTokenSignIn() in js/state.js.

/** undefined: not read yet. */
let tokenStatus
let tokenStatusLoads = 0
/** Of a long list, so the question still fits on a phone. */
const TOKEN_NAMES_SHOWN = 5

/** null when it could not be read, { missing } from a Worker without the switch, { refused } for anyone but the owner. */
async function readTokenStatus() {
  if (knownNotOwner()) return { refused: true }
  const res = await fetch(`${WORKER_URL}/sign-in/token-status`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  if (res.status === 404) return { missing: true }
  if (res.status === 403) return { refused: true }
  const data = await res.json().catch(() => null)
  return res.ok && data && ['on', 'off'].includes(data.tokenSignIn) ? data : null
}

async function loadTokenSignIn() {
  const load = ++tokenStatusLoads
  const status = await readTokenStatus().catch(() => null)
  if (load !== tokenStatusLoads) return
  tokenStatus = status
  if (status && status.tokenSignIn) setTokenSignIn(status.tokenSignIn === 'on')
  renderTokenSignIn()
}

/** Names as plain text, the first few of a long list. */
function tokenNames(rows, date) {
  const names = rows.slice(0, TOKEN_NAMES_SHOWN).map((row) =>
    date && row[date] ? `${row.name || row.id} (${formatDateUI(row[date], { month: 'short', day: 'numeric' })})` : row.name || row.id)
  const more = rows.length - names.length
  return names.join(', ') + (more > 0 ? ` ${t('tokenSignIn.more', { n: more })}` : '')
}

/** The Worker's refusal in the reader's language, by its code. A code this page does not know keeps the Worker's own words. */
function signInRefusal(code, text) {
  if (code === 'sign_in_first') return t('tokenSignIn.blocked')
  if (code === 'code_not_enough') return t('emailCodes.strongerFirst')
  if (code === 'no_known_token') return t('tokenSignIn.noKnownToken')
  if (code === 'last_way_in') return signInByAdmin() ? t('signInMethods.ownerLast') : t('tokenSignIn.lastWayIn')
  if (code === 'sign_in_with_link') return t('signInMethods.provenFirst')
  if (code === 'admin_protected') return t('team.adminProtected')
  if (code === 'key_lost') return t('tokenSignIn.keyLost')
  if (code === 'owner_only') return t('signIn.ownerOnly')
  if (code === 'sso_required') return t('signInMethods.ssoRequired')
  if (code === 'settings_unread') return t('signInMethods.unread')
  if (code === 'owner_turns_on') return t('signInMethods.ownerTurnsOn')
  return text
}

function renderTokenSignIn() {
  const at = (part) => document.getElementById(`token-sign-in${part}`)
  const s = tokenStatus
  if (!at('')) return
  at('').hidden = !!(s && s.missing)
  const off = !TOKEN_SIGN_IN
  const owner = !!(s && s.tokenSignIn)
  // An admin the owner lets do it: the Worker says no when it cannot be done now.
  const byAdmin = !!(s && s.refused) && signInByAdmin()
  const may = byAdmin || (owner && (off ? s.canTurnOn : s.canTurnOff) === true)
  // Nobody knows a token on an install that never had one, so there is nothing to turn on.
  at('-row').hidden = !s || (owner && off && !may)
  at('-select').value = off ? 'off' : 'on'
  at('-select').disabled = !may
  at('-note').textContent = !s ? t('tokenSignIn.failed') : off ? t('tokenSignIn.isOff') : t('tokenSignIn.isOn')
  const why = s && s.refused && !byAdmin ? t('signIn.ownerOnly') : owner && !off && !may ? signInRefusal(s.blockedCode, s.blockedReason) || t('tokenSignIn.blocked') : ''
  at('-why').textContent = why
  at('-why').hidden = !why
  at('-short').hidden = !(owner && s.tokenShort)
  at('-setup-code').hidden = !(owner && s.setupCodeUnused)
  at('-setup-code-not-kept').hidden = !(owner && s.setupCodeNotKept)
  at('-secret').hidden = !(owner && s.secretChangedWhileOff)
  const tools = owner ? s.toolsApprovedWithToken || [] : []
  at('-tools').hidden = !tools.length
  at('-tools-names').textContent = tools.length ? t('tokenSignIn.tools', { names: tokenNames(tools, 'approvedAt') }) : ''
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** The line in the list of Sign-in (organization.js). A setup code that still opens this place, and a changed secret that signed nobody out, are said there too. */
function tokenLineState() {
  if (tokenStatus === undefined) return ['']
  if (!tokenStatus) return [t('organization.stateUnread'), true]
  if (tokenStatus.setupCodeUnused || tokenStatus.setupCodeNotKept) return [t('tokenSignIn.checkCode'), true]
  if (tokenStatus.tokenShort) return [t('tokenSignIn.canBeGuessed'), true]
  if (tokenStatus.secretChangedWhileOff) return [t('tokenSignIn.offSecretChanged')]
  return [TOKEN_SIGN_IN ? t('organization.stateOn') : t('organization.stateOff')]
}

/** What turning tokens off means here, one fact to a paragraph. */
function tokenOffFacts(s) {
  const [stuck, used, tools] = [s.peopleWithoutWayIn || [], s.tokensUsedRecently || [], s.toolsApprovedWithToken || []]
  return [
    t('tokenSignIn.offBody'),
    stuck.length ? tPlural('tokenSignIn.stuck', stuck.length, { names: tokenNames(stuck) }) : t('tokenSignIn.nobodyStuck'),
    `${used.length ? t('tokenSignIn.used', { names: tokenNames(used, 'lastUsedAt') }) : t('tokenSignIn.notUsed')}${
      s.hasScriptKey ? '' : ` ${t('tokenSignIn.noScriptKey')}`}`,
    tools.length ? t('tokenSignIn.toolsKeep', { names: tokenNames(tools) }) : '',
    t('tokenSignIn.wayBack', { url: `${WORKER_URL}/setup` }),
  ].filter(Boolean).join('\n\n')
}

/** Asks first, both ways. The control goes back to what is stored unless the change happened. */
async function changeTokenSignIn(value) {
  // Read again: people sign in and connect tools while Settings is open.
  const mayAsk = orgMayAsk()
  if (value === 'off') await Promise.all([loadTokenSignIn(), loadSignInWays()])
  if (!mayAsk()) return renderTokenSignIn()
  const s = tokenStatus
  const byAdmin = !!(s && s.refused) && signInByAdmin()
  if (!s || (!byAdmin && (value === 'off' ? s.canTurnOff : s.canTurnOn) !== true)) return renderTokenSignIn()
  const off = value === 'off'
  const tools = off && (s.toolsApprovedWithToken || []).length > 0
  openDangerConfirm({
    title: off ? t('tokenSignIn.offTitle') : t('tokenSignIn.onTitle'),
    body: off && byAdmin ? [t('tokenSignIn.offBody'), signInOnlyWay('token')].filter(Boolean).join('\n\n') : off ? tokenOffFacts(s) : t('tokenSignIn.onBody'),
    confirmLabel: off ? t('tokenSignIn.turnOff') : t('tokenSignIn.turnOn'),
    ...(tools && { checkboxLabel: t('tokenSignIn.alsoDisconnect') }),
    onClose: renderTokenSignIn,
    onConfirm: async (disconnect, done, progress) => {
      progress(t('tokenSignIn.saving'))
      const same = orgSamePerson()
      try {
        const res = await fetch(`${WORKER_URL}/config`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
          body: JSON.stringify({ TOKEN_SIGN_IN: value }),
        })
        const data = await res.json().catch(() => null)
        if (!same()) return
        if (!res.ok || !data || !data.ok) throw new Error(res.status === 403 && !byAdmin ? t('signIn.ownerOnly') : (data && signInRefusal(data.code, data.error)) || t('team.actionFailed'))
        setTokenSignIn(!off)
        showToast(data.logged === false ? t('signInMethods.notLogged') : off ? t('tokenSignIn.offSaved') : t('tokenSignIn.onSaved'))
        if (disconnect) await disconnectTokenTools()
        if (!same()) return
      } catch (e) {
        if (!same()) return
        showToast(e.message || t('team.actionFailed'))
      }
      done()
      await loadTokenSignIn()
      // Its rows offer an invite or a token by this setting.
      if (typeof loadTeam === 'function') await loadTeam()
    },
  })
}

/** The tools may still have access until this has worked, so a failure stays on screen with a way to try again. */
async function disconnectTokenTools() {
  let failed = ''
  let logged = true
  const same = orgSamePerson()
  try {
    const res = await fetch(`${WORKER_URL}/sign-in/disconnect-token-tools`, { method: 'POST', headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data || !data.ok || data.toolsFailed) failed = t('tokenSignIn.toolsFailed')
    else logged = data.logged !== false
  } catch {
    failed = t('tokenSignIn.toolsFailed')
  }
  if (!same()) return
  if (!failed) return showToast(logged ? t('tokenSignIn.toolsGone') : t('activity.doneNotLogged'))
  showToast(failed, {
    action: t('signIn.tryAgain'),
    duration: 30000,
    onAction: async () => {
      await disconnectTokenTools()
      await loadTokenSignIn()
    },
  })
}

function askDisconnectTokenTools() {
  openDangerConfirm({
    title: t('tokenSignIn.disconnectTitle'),
    body: t('tokenSignIn.disconnectBody', { names: tokenNames((tokenStatus && tokenStatus.toolsApprovedWithToken) || []) }),
    confirmLabel: t('tokenSignIn.disconnect'),
    onConfirm: async (_checked, done) => {
      await disconnectTokenTools()
      done()
      await loadTokenSignIn()
    },
  })
}
