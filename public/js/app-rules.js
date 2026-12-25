// Settings > Security > AI app rules (/app-rules): what each AI app may do here. The page is one of ORG_PAGES in
// organization.js. An app is known by the host its sign-in goes back to, which somebody else chose: a row carries only
// its number, never that text, in what a click runs.

/** null: not read, or it failed. */
let appRules = null
let appRulesFailed = false
let appRuleSaving = false

function appRulesLineState() {
  if (appRulesFailed) return [t('organization.stateUnread'), true]
  if (!appRules) return ['']
  const limited = appRules.filter((app) => app.rule !== 'allowed').length
  return [limited ? tPlural('appRules.limited', limited) : t('appRules.allAllowed')]
}

function takeAppRules(r) {
  appRulesFailed = !r.ok || !Array.isArray(r.data.apps)
  if (!appRulesFailed) appRules = r.data.apps
}

async function loadAppRules() {
  const r = await orgRead('/app-rules')
  if (!r) return
  takeAppRules(r)
  renderAppRules()
}

const appRuleName = (app) => (app.kind === 'computer' ? t('appRules.computer') : app.kind === 'unknown' ? t('appRules.unknown') : app.name)

function appRuleRow(app, i) {
  const name = appRuleName(app)
  const about = [
    app.kind === 'site' && app.name !== app.app && app.app,
    app.people ? tPlural('appRules.people', app.people) : t('appRules.unused'),
    app.last_used_at && t('appRules.lastUsed', { date: formatDateUI(app.last_used_at, { year: 'numeric', month: 'short', day: 'numeric' }) }),
  ]
  // Only the first rule of all waits.
  const waits = licenseWaits('PUT /app-rules') && appRules.every((a) => a.rule === 'allowed')
  const option = (value, label) => `<option value="${value}"${app.rule === value ? ' selected' : ''}>${escHtml(label)}</option>`
  return `<div class="org-stream org-pair"><div class="org-stream-about"><b>${escHtml(name)}</b><small>${escHtml(about.filter(Boolean).join(' · '))}</small></div>
    <span class="team-select-wrap"><select class="team-select" id="app-rule-${i}" aria-label="${escAttr(t('appRules.ruleFor', { name }))}" aria-describedby="license-note-apps"${settingsIsOwner() && !appRuleSaving && !waits ? '' : ' disabled'} data-onchange="saveAppRule(${i}, this.value)">${option('allowed', t('appRules.allowed'))}${option('read-only', t('appRules.readOnly'))}${option('blocked', t('appRules.blocked'))}</select><i class="ti ti-chevron-down"></i></span></div>`
}

function renderAppRules() {
  orgAt('app-rules-list').innerHTML = (appRules || []).map(appRuleRow).join('')
  const note = appRulesFailed ? t('appRules.unread') : appRules && !appRules.length ? t('appRules.none') : ''
  orgAt('app-rules-note').textContent = note
  orgAt('app-rules-note').hidden = !note
  renderOrgLists()
}

async function saveAppRule(i, rule) {
  const app = (appRules || [])[i]
  if (!app || appRuleSaving || !settingsIsOwner()) return renderAppRules()
  appRuleSaving = true
  orgError('app-rules-error', '')
  renderAppRules()
  const r = await orgSave('PUT', '/app-rules', { app: app.app, rule })
  if (!r) return
  appRuleSaving = false
  if (r.ok) {
    takeAppRules(r)
    showToast(t('settingsPanel.saved'))
  } else orgError('app-rules-error', r.error)
  renderAppRules()
  // An app nobody uses leaves the list with its rule.
  const at = (appRules || []).findIndex((a) => a.app === app.app)
  orgFocus(at < 0 ? 'org-title-apps' : `app-rule-${at}`)
}

function forgetAppRules() {
  appRules = null
  appRulesFailed = appRuleSaving = false
  renderAppRules()
}
