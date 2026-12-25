// Settings > Sign-in: the switches of passkeys, Google and single sign-on, each on the page of its own line, and the owner's switch
// that lets admins move them. Tokens and codes have theirs in token-sign-in.js and email-codes.js, and ask here how many
// people depend on them. Who may, and whether the owner keeps a way in, is decided by the Worker (src/lib/sign-in-methods.ts).

/** GET /sign-in/methods, for the owner, admins and Auditors. null: not read, not for this person, or it failed. */
let signInWays = null
let signInWaysBusy = false

const SIGN_IN_METHODS = {
  passkey: { setting: 'PASSKEY_SIGN_IN', icon: 'fingerprint', page: 'passkeys' },
  google: { setting: 'GOOGLE_SIGN_IN', icon: 'brand-google', page: 'google' },
  sso: { setting: 'SSO_SIGN_IN', icon: 'id', page: 'sso' },
}
/** An admin the owner lets move them. The owner has more to see, and reads it where it was. */
const signInByAdmin = () => !!signInWays && signInWays.may === 'switches'
/** Whether this one is known to be switched off. */
const signInWayOff = (way) => !!signInWays && signInWays[way].on === false

async function loadSignInWays() {
  const r = await orgRead('/sign-in/methods')
  if (!r) return
  signInWays = r.ok && r.data.passkey ? r.data : null
  renderSignInWays()
}

function renderSignInWays() {
  const ways = signInWays
  for (const [way, { icon }] of Object.entries(SIGN_IN_METHODS)) {
    const box = orgAt(`sign-in-method-${way}`)
    // Nothing to turn off before it is set up.
    box.hidden = !ways || (ways[way].on && ways[way].set_up === false)
    if (box.hidden) continue
    if (!box.firstChild) {
      box.innerHTML = `<div class="team-open-row"><i class="ti ti-${icon}"></i><span id="sign-in-${way}-label"></span><label class="sb-switch"><input type="checkbox" class="sb-switch-input" id="sign-in-${way}-on" aria-labelledby="sign-in-${way}-label" aria-describedby="sign-in-${way}-note" data-onchange="switchSignInWay('${way}', this.checked)" /><span class="sb-switch-track"><span class="sb-switch-knob"></span></span></label></div><p class="digest-note" id="sign-in-${way}-note" role="status"></p>`
    }
    orgAt(`sign-in-${way}-label`).textContent = signInWayText(way, 'label')
    orgAt(`sign-in-${way}-on`).checked = ways[way].on
    orgAt(`sign-in-${way}-on`).disabled = !ways.may || signInWaysBusy
    // The pages of the other two say below the keys that only the owner changes them.
    const locked = ways.may || way !== 'passkey' ? '' : notOwnerNote()
    const note = [ways[way].on ? '' : t('signInMethods.isOff'), locked].filter(Boolean).join(' ')
    orgAt(`sign-in-${way}-note`).textContent = note
    orgAt(`sign-in-${way}-note`).hidden = !note
  }
  const owner = !!ways && ways.may === 'settings'
  orgAt('sign-in-admins-row').hidden = orgAt('sign-in-admins-about').hidden = !owner
  orgAt('sign-in-admins').checked = !!ways && ways.admins_may
  orgAt('sign-in-admins').disabled = !owner || signInWaysBusy
  renderSsoRules()
  renderTokenSignIn()
  renderEmailCodes()
  if (passkeyState?.switchedOff) renderPasskeys() // the switch above the list says it
}

/** Written out one by one, so that a search for a key finds where it is used. */
function signInWayText(way, what) {
  const words = {
    passkey: { label: t('signInMethods.passkeyLabel'), title: t('signInMethods.passkeyOff') },
    google: { label: t('signInMethods.googleLabel'), title: t('signInMethods.googleOff') },
    sso: { label: t('signInMethods.ssoLabel'), title: t('signInMethods.ssoOff') },
    code: { title: t('signInMethods.codeOff') },
  }
  return words[way][what]
}

/** For how many people it is the only way in, as a sentence. Nothing when that is not known. */
function signInOnlyWay(way) {
  if (!signInWays) return ''
  const n = signInWays[way].only_way
  if (!n) return t('signInMethods.onlyNobody')
  return [tPlural('signInMethods.only', n), way !== 'token' && TOKEN_SIGN_IN ? t('signInMethods.orToken') : ''].filter(Boolean).join(' ')
}

/** Asks before one goes off. `save` answers when it is done, `back` puts the control back to what is stored. */
function askSignInOff(way, save, back) {
  openDangerConfirm({
    title: signInWayText(way, 'title'),
    body: [way === 'code' ? t('signInMethods.codeOffBody') : t('signInMethods.offBody'), signInOnlyWay(way), way === 'sso' ? t('signInMethods.ssoApprovals') : '', way === 'code' ? '' : t('signInMethods.yours')].filter(Boolean).join('\n\n'),
    confirmLabel: t('tokenSignIn.turnOff'),
    onClose: back,
    onConfirm: async (_checked, done, progress) => {
      progress(t('tokenSignIn.saving'))
      await save()
      done()
    },
  })
}

async function switchSignInWay(way, on) {
  if (on) return saveSignInSwitch(SIGN_IN_METHODS[way].setting, 'on', `sign-in-${way}-on`)
  // Counted again: people sign in and link while Settings is open.
  const mayAsk = orgMayAsk()
  await loadSignInWays()
  if (!mayAsk() || !signInWays || !signInWays[way].on) return renderSignInWays()
  askSignInOff(way, () => saveSignInSwitch(SIGN_IN_METHODS[way].setting, 'off', `sign-in-${way}-on`), renderSignInWays)
}

function switchSignInAdmins(on) {
  return saveSignInSwitch('ADMINS_CHANGE_SIGN_IN', on ? 'on' : 'off', 'sign-in-admins')
}

async function saveSignInSwitch(setting, value, focusId) {
  if (signInWaysBusy) return
  signInWaysBusy = true
  renderSignInWays()
  const r = await orgSave('PATCH', '/config', { [setting]: value }, '/sign-in/methods')
  if (!r) return
  signInWaysBusy = false
  showToast(!r.ok ? signInRefusal(r.data.code, r.error) : r.data.logged === false ? t('signInMethods.notLogged') : t('settingsPanel.saved'))
  // Whoever signed in with it is signed out now, and hears that from any of these.
  await Promise.all([loadSignInWays(), loadPasskeys(), loadTokenSignIn(), ...(typeof loadTeam === 'function' ? [loadTeam()] : [])])
  // The sign-in screen then still has the button of what is off, so the page opens anew. Not over the only word that there is no line in the log.
  if (r.ok && r.data.logged !== false && !AUTH_TOKEN) return startOver()
  if (typeof renderSettingsValues === 'function') renderSettingsValues() // the button that links Google
  orgFocus(focusId)
}

function forgetSignInWays() {
  signInWays = null
  signInWaysBusy = false
  renderSignInWays()
}
