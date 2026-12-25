// Settings > Sign-in > Codes by email (/sign-in/codes): a person's own address, and for the owner the two switches. The
// page is one of ORG_PAGES in organization.js. Signing in with a code happens on the Worker's own page (/sign-in/code).

/** The Worker's answer: { on, mine, settings }, `settings` only for the owner and admins. null: not read, or it failed. */
let emailCodes = null
let emailCodesFailed = false
let emailCodesBusy = false
/** Whether a code to confirm the address is on its way to this person. */
let emailCodeSent = false

const emailCodesAreHere = () => passkeysAreHere() && !!emailCodes && (emailCodes.on || !!emailCodes.settings)

function emailCodesLineState() {
  if (emailCodesFailed) return [t('organization.stateUnread'), true]
  if (!emailCodes) return ['']
  const s = emailCodes.settings
  if (emailCodes.on && s && (!s.mail_ready || s.only_sso || s.failed_at)) return [t('emailCodes.stateStopped'), true]
  const mine = emailCodes.mine
  if (mine && mine.can && !mine.confirmed) return [t('emailCodes.stateConfirm')]
  return [emailCodes.on ? t('organization.stateOn') : t('organization.stateOff')]
}

async function loadEmailCodes() {
  const r = await orgRead('/sign-in/codes')
  if (!r) return
  emailCodesFailed = !r.ok
  if (r.ok) emailCodes = r.data
  renderEmailCodes()
}

/** What stops the codes, for whoever can do something about it. */
function emailCodesNote(s) {
  if (!s) return ''
  if (!s.mail_ready) return emailCodes.on ? t('emailCodes.mailGone') : t('emailCodes.mailFirst')
  if (!emailCodes.on) return ''
  if (s.only_sso) return t('emailCodes.onlySso')
  return s.failed_at ? t('emailCodes.failed', { when: formatDateUI(s.failed_at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }) : ''
}

function emailCodesMine(mine) {
  if (!mine) return ''
  if (mine.owner) return t('emailCodes.notOwner')
  if (!mine.address) return t('emailCodes.noAddress')
  if (!mine.can) return t('emailCodes.notYou')
  if (mine.confirmed) return t('emailCodes.confirmed', { address: mine.address })
  return mine.signed_in ? t('emailCodes.unconfirmed', { address: mine.address }) : t('emailCodes.signInFirst', { address: mine.address })
}

function renderEmailCodes() {
  const { on = false, mine = null, settings: s = null } = emailCodes || {}
  const mayAll = !!(s && s.can_change) && !emailCodesBusy
  // An admin the owner lets do it turns codes off and on. Whether admins may use one stays with the owner.
  const may = mayAll || (!!s && signInByAdmin() && !emailCodesBusy)
  orgAt('email-codes-switches').hidden = !s
  orgAt('email-codes-on').checked = on
  // Off can always be chosen, on only once there is something to send with.
  orgAt('email-codes-on').disabled = !may || (!on && !s.mail_ready)
  orgAt('email-codes-admins').checked = !!(s && s.admins)
  orgAt('email-codes-admins').disabled = !mayAll || !on
  const note = emailCodesNote(s)
  orgAt('email-codes-note').textContent = note
  orgAt('email-codes-note').hidden = !note
  orgAt('email-codes-mail').hidden = !s || s.mail_ready
  const words = emailCodesMine(mine)
  orgAt('email-codes-mine').textContent = words
  orgAt('email-codes-mine').hidden = !words
  const open = !!mine && mine.can && !mine.confirmed && mine.signed_in
  orgAt('email-codes-form').hidden = !open || !emailCodeSent
  orgAt('email-codes-send').hidden = !open
  orgAt('email-codes-send').textContent = emailCodeSent ? t('emailCodes.again') : t('emailCodes.send')
  for (const id of ['email-codes-send', 'email-codes-confirm']) orgAt(id).disabled = emailCodesBusy
  renderOrgLists()
}

/** One change at a time. The answer, or null when it is not for this person any more. */
async function emailCodesAsk(method, path, body, focusId) {
  if (emailCodesBusy) return null
  const view = orgView
  emailCodesBusy = true
  orgError('email-codes-error', '')
  renderEmailCodes()
  const r = await orgSave(method, path, body, '/sign-in/codes')
  if (!r) return null
  emailCodesBusy = false
  const said = r.ok ? '' : emailCodesRefusal(r)
  if (said && view === orgView) orgError('email-codes-error', said)
  else if (said) showToast(said)
  renderEmailCodes()
  if (view === orgView) orgFocus(focusId)
  return r
}

function emailCodesRefusal(r) {
  if (r.data.code === 'wrong_code') return t('emailCodes.wrong')
  if (r.data.code === 'code_over') return t('emailCodes.over')
  if (r.data.code === 'too_many_codes') return t('emailCodes.tooMany')
  if (r.data.code === 'code_not_enough' || r.data.code === 'sign_in_first') return t('emailCodes.strongerFirst')
  if (r.data.code === 'email_not_ready') return t('emailCodes.notNow')
  return r.error
}

async function saveEmailCodes(on, admins, focusId) {
  const r = await emailCodesAsk('PUT', '/sign-in/codes', { on, admins }, focusId)
  if (!r || !r.ok) return
  emailCodes = r.data
  emailCodesFailed = false
  renderEmailCodes()
  orgFocus(focusId)
  showToast(r.data.logged === false ? t('signInMethods.notLogged') : t('settingsPanel.saved'))
}

async function switchEmailCodes(on) {
  if (on) return saveEmailCodes(true, false, 'email-codes-on')
  const mayAsk = orgMayAsk()
  await loadSignInWays()
  if (!mayAsk()) return renderEmailCodes()
  askSignInOff('code', () => saveEmailCodes(false, false, 'email-codes-on'), renderEmailCodes)
}

function switchEmailCodesAdmins(admins) {
  return saveEmailCodes(true, admins, 'email-codes-admins')
}

async function sendAddressCode() {
  const r = await emailCodesAsk('POST', `/sign-in/codes/address?lang=${getLocale()}`, {}, 'email-codes-send')
  if (!r || !r.ok) return
  emailCodeSent = true
  orgAt('email-codes-code').value = ''
  renderEmailCodes()
  if (!orgAt('org-page-email-codes').hidden) orgAt('email-codes-code').focus()
}

async function confirmAddressCode() {
  const code = orgAt('email-codes-code').value.trim()
  if (!code) return orgAt('email-codes-code').focus()
  const r = await emailCodesAsk('POST', '/sign-in/codes/confirm', { code }, 'email-codes-code')
  if (!r) return
  if (!r.ok) {
    if (r.data.code === 'code_over') closeEmailCode()
    return
  }
  closeEmailCode()
  showToast(t('emailCodes.done'))
  await loadEmailCodes()
  if (!orgAt('org-page-email-codes').hidden) orgAt('org-title-email-codes').focus()
}

/** Also when the page is left (organization.js). */
function closeEmailCode() {
  emailCodeSent = false
  orgAt('email-codes-code').value = ''
  renderEmailCodes()
}

function forgetEmailCodes() {
  emailCodes = null
  emailCodesFailed = emailCodesBusy = false
  orgError('email-codes-error', '')
  closeEmailCode()
}
