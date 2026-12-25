// Settings > Security > Odd activity warnings (a page of organization.js): GET and PATCH /warnings. The owner changes
// them, admins read them.

/** Each has #warn-<kind> in index.html. */
const WARNING_KINDS = ['reading', 'deleting', 'export', 'new_access', 'failed_sign_ins', 'new_admin']

/** The last answer, or null: not read, or it failed. */
let warnings = null
let warningsFailed = false
let warningsSaving = false

function warningsLineState() {
  if (warningsFailed) return [t('organization.stateUnread'), true]
  return [!warnings ? '' : warnings.on ? t('organization.stateOn') : t('organization.stateOff')]
}

async function loadWarnings() {
  const r = await orgRead('/warnings')
  if (!r) return
  warningsFailed = !r.ok || !Array.isArray(r.data.kinds)
  warnings = warningsFailed ? null : r.data
  orgError('warnings-error', warningsFailed ? t('organization.unread') : '')
  renderWarnings()
}

function renderWarnings() {
  const { on, access_log: logged, kinds = [] } = warnings || {}
  const locked = !settingsIsOwner() || !warnings || warningsSaving
  orgAt('warnings-toggle').checked = !!on
  orgAt('warnings-toggle').disabled = locked
  orgAt('warnings-kinds').hidden = !on
  for (const kind of WARNING_KINDS) {
    orgAt(`warn-${kind}`).checked = kinds.some((k) => k.kind === kind && k.on)
    orgAt(`warn-${kind}`).disabled = locked
  }
  orgAt('warnings-need-log').hidden = !!logged
  renderOrgLists()
}

/** One change at a time: `kinds` replaces the whole list, so it is made from the last answer. */
async function saveWarnings(patch, controlId) {
  if (warningsSaving || !settingsIsOwner() || !warnings) return renderWarnings()
  warningsSaving = true
  orgError('warnings-error', '')
  renderWarnings()
  const r = await orgSave('PATCH', '/warnings', patch)
  if (!r) return
  warningsSaving = false
  if (r.ok) {
    warnings = r.data
    warningsFailed = false
    orgError('warnings-error', '')
    showToast(t('settingsPanel.saved'))
  } else orgError('warnings-error', r.error)
  renderWarnings()
  orgFocus(controlId)
}

function switchWarnings(on) {
  return saveWarnings({ on }, 'warnings-toggle')
}

function saveWarningKind(kind, on) {
  const others = ((warnings && warnings.kinds) || []).filter((k) => k.on && k.kind !== kind).map((k) => k.kind)
  return saveWarnings({ kinds: on ? [...others, kind] : others }, `warn-${kind}`)
}

function forgetWarnings() {
  warnings = null
  warningsFailed = warningsSaving = false
}
