// What people who have single sign-on may also use (Settings > Sign-in > Sign-in rules), and the Google Workspace domains Google is accepted
// from, for everybody and without single sign-on too (the page of Google): GET /sign-in/methods, PATCH /sign-in/rules. Who may change it,
// and what counts, is decided by the Worker.

const SSO_ALSO = { passkey: 'fingerprint', google: 'brand-google', email: 'mail' }
let ssoRulesBusy = false

/** The rules as last read, or null. An older Worker has none. */
const ssoRules = () => (signInWays && signInWays.rules) || null
const ssoRulesStrict = () => {
  const rules = ssoRules()
  return !!rules && Object.keys(SSO_ALSO).some((way) => !rules[way])
}

/** Written out one by one, so that a search for a key finds where it is used. */
const ssoAlsoLabel = (way) => ({ passkey: t('ssoRules.passkey'), google: 'Google', email: t('ssoRules.email') })[way]

function renderSsoRules() {
  const rules = ssoRules()
  renderGoogleDomains(rules)
  const box = orgAt('sso-rules')
  // Also while a rule is in force without single sign-on, so that it can be undone.
  box.hidden = !rules || !(signInWays.sso.set_up || ssoRulesStrict())
  if (box.hidden) return
  const list = orgAt('sso-rules-ways')
  if (!list.firstChild) {
    list.innerHTML = Object.entries(SSO_ALSO).map(([way, icon]) => `<div class="team-open-row"><i class="ti ti-${icon}"></i><span id="sso-also-${way}-label"></span><label class="sb-switch"><input type="checkbox" class="sb-switch-input" id="sso-also-${way}" aria-labelledby="sso-also-${way}-label" aria-describedby="sso-rules-about" data-onchange="switchSsoAlso('${way}', this.checked)" /><span class="sb-switch-track"><span class="sb-switch-knob"></span></span></label></div>`).join('')
  }
  const locked = !signInWays.may || ssoRulesBusy
  for (const way of Object.keys(SSO_ALSO)) {
    orgAt(`sso-also-${way}-label`).textContent = ssoAlsoLabel(way)
    orgAt(`sso-also-${way}`).checked = rules[way]
    orgAt(`sso-also-${way}`).disabled = locked
  }
  // Without single sign-on these people have only what the rules leave them.
  const stuck = !(signInWays.sso.set_up && signInWays.sso.on) && Object.keys(SSO_ALSO).some((way) => !rules[way])
  orgAt('sso-rules-stuck').hidden = !stuck
}

function renderGoogleDomains(rules) {
  const box = orgAt('google-domains-box')
  // Also where Google is the single sign-on, and while some are in force without Google, so that they can be taken out.
  box.hidden = !rules || !(signInWays.google.set_up || signInWays.sso.is_google || rules.google_domains.length)
  if (box.hidden) return
  const field = orgAt('google-domains')
  const saved = rules.google_domains.join(', ')
  // What somebody is typing stays.
  if (field.value === field.defaultValue) field.value = saved
  field.defaultValue = saved
  field.disabled = orgAt('google-domains-save').disabled = !signInWays.may || ssoRulesBusy
}

function switchSsoAlso(way, on) {
  if (!Object.hasOwn(SSO_ALSO, way)) return
  if (on) return saveSsoRule({ [way]: true }, `sso-also-${way}`)
  openDangerConfirm({
    title: t('ssoRules.offTitle', { way: ssoAlsoLabel(way) }),
    body: t('ssoRules.offBody'),
    confirmLabel: t('tokenSignIn.turnOff'),
    onClose: renderSsoRules,
    onConfirm: async (_checked, done, progress) => {
      progress(t('tokenSignIn.saving'))
      await saveSsoRule({ [way]: false }, `sso-also-${way}`)
      done()
    },
  })
}

/** Whom it would shut out, as sentences: those from elsewhere, and those whose domain Google has not said yet. */
function googleOutsideText({ refused, unknown }) {
  const stuck = (group) => {
    if (!group.only_google) return ''
    const more = group.only_google - group.names.length
    const names = group.names.join(', ') + (more > 0 ? ` ${t('ssoRules.moreNames', { n: more })}` : '')
    return [t('ssoRules.onlyGoogle', { names }), TOKEN_SIGN_IN ? t('signInMethods.orToken') : ''].filter(Boolean).join(' ')
  }
  if (!refused.people && !unknown.people) return t('ssoRules.outsideNobody')
  return [
    refused.people ? [tPlural('ssoRules.outside', refused.people), stuck(refused)].filter(Boolean).join(' ') : '',
    unknown.people ? [tPlural('ssoRules.unknown', unknown.people), stuck(unknown)].filter(Boolean).join(' ') : '',
  ].filter(Boolean).join('\n\n')
}

async function saveGoogleDomains() {
  const google_domains = orgAt('google-domains').value.split(/[\s,;]+/).filter(Boolean)
  const save = () => saveSsoRule({ google_domains }, 'google-domains')
  if (!google_domains.length) return save()
  // Said before it is saved, and not saved when nobody can say it.
  const mayAsk = orgMayAsk()
  const r = await orgRead(`/sign-in/methods?google_domains=${encodeURIComponent(google_domains.join(','))}`)
  if (!r || !mayAsk()) return
  if (!r.ok || !r.data.outside) return showToast(ssoRuleRefusal(r))
  openDangerConfirm({
    title: t('ssoRules.domainsTitle'),
    body: [t('ssoRules.domainsBody', { domains: google_domains.join(', ') }), googleOutsideText(r.data.outside)].join('\n\n'),
    confirmLabel: t('ssoRules.save'),
    onConfirm: async (_checked, done, progress) => {
      progress(t('tokenSignIn.saving'))
      await save()
      done()
    },
  })
}

const ssoRuleRefusal = (r) => (r.data.code === 'bad_domains' ? t('ssoRules.badDomain') : signInRefusal(r.data.code, r.error))

async function saveSsoRule(change, focusId) {
  if (ssoRulesBusy) return
  ssoRulesBusy = true
  renderSsoRules()
  const r = await orgSave('PATCH', '/sign-in/rules', change, '/sign-in/methods')
  ssoRulesBusy = false
  if (!r) return
  if (r.ok && change.google_domains) orgAt('google-domains').value = orgAt('google-domains').defaultValue
  showToast(!r.ok ? ssoRuleRefusal(r) : r.data.logged === false ? t('signInMethods.notLogged') : t('settingsPanel.saved'))
  await loadSignInWays()
  orgFocus(focusId)
}
