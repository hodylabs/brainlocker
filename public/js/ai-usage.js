// ── Settings: AI use and the daily AI limit ──
//
// Everyone sees the use (GET /ai-usage). Only an admin changes the limit, which the Worker enforces on
// PATCH /config; the controls are switched off here so nobody is offered a change that would be refused.

/** The Worker's jobs, in the order the table lists them. */
const AI_USAGE_JOBS = {
  search: () => t('aiUsage.jobSearch'),
  ranking: () => t('aiUsage.jobRanking'),
  sorting: () => t('aiUsage.jobSorting'),
  insights: () => t('aiUsage.jobInsights'),
  contradictions: () => t('clash.job'),
  chat: () => t('aiUsage.jobChat'),
}

/** Must equal DEFAULTS.AI_DAILY_LIMIT_NEURONS (src/config.ts): what turning on falls back to when the saved number is 0. */
const AI_LIMIT_DEFAULT = 8000

/**
 * The saved settings, for putting the controls back after a refused change. `known` once they have been read,
 * `saving` while a change is on its way: a second one could reach the server first and be overwritten.
 * `changed` once one was saved since the settings were last asked for: an answer from before it is out of date.
 */
const aiLimitSaved = { on: true, units: AI_LIMIT_DEFAULT, known: false, saving: false, changed: false }

const aiUnits = (n) => n.toLocaleString(localeTag(), { useGrouping: 'always' })
const aiResetTime = (resetsAt) => formatDateUI(resetsAt, { hour: 'numeric', minute: '2-digit' })

function renderAiLimit() {
  const toggle = document.getElementById('ai-limit-toggle')
  const input = document.getElementById('ai-limit-units')
  // Not read yet: a change would overwrite a number nobody has seen.
  const locked = teamIsAdmin === false || !aiLimitSaved.known || aiLimitSaved.saving
  toggle.checked = aiLimitSaved.on
  toggle.disabled = locked
  input.value = input.defaultValue = String(aiLimitSaved.units)
  input.disabled = locked || !aiLimitSaved.on
  document.getElementById('ai-limit-admin-note').hidden = teamIsAdmin !== false
}

function renderAiUsage(report) {
  const { today, last_7: week, last_30: month } = report
  // With no limit the bar fills toward what Cloudflare gives the account free.
  const top = report.limit || report.free_daily
  const line = report.limit
    ? t('aiUsage.todayOfLimit', { n: aiUnits(today.total), limit: aiUnits(top) })
    : t('aiUsage.todayNoLimit', { n: aiUnits(today.total), free: aiUnits(top) })
  document.getElementById('ai-usage-today').textContent = line
  document.getElementById('ai-usage-reset').textContent = t('aiUsage.resets', { time: aiResetTime(report.resets_at) })
  const meter = document.getElementById('ai-usage-meter')
  meter.max = top
  meter.value = Math.min(today.total, top)
  meter.setAttribute('aria-valuetext', line)
  const cost = document.getElementById('ai-usage-cost')
  cost.hidden = today.total <= report.free_daily
  cost.textContent = cost.hidden
    ? ''
    : t('aiUsage.extraCost', {
        cost: today.extra_usd.toLocaleString(localeTag(), { style: 'currency', currency: 'USD', maximumFractionDigits: 3 }),
        free: aiUnits(report.free_daily),
      })
  const row = (label, ...cells) => `<tr><th scope="row">${escHtml(label)}</th>${cells.map((n) => `<td>${n === null ? '' : escHtml(aiUnits(n))}</td>`).join('')}</tr>`
  document.getElementById('ai-usage-rows').innerHTML =
    Object.entries(AI_USAGE_JOBS)
      // Off by default, so it has a line only once it has used something.
      .filter(([job]) => job !== 'contradictions' || month.by_job[job])
      .map(([job, label]) => row(label(), today.by_job[job], week.by_job[job], month.by_job[job]))
      .join('') +
    row(t('aiUsage.total'), today.total, week.total, month.total) +
    row(t('aiUsage.perDay'), null, week.per_day, month.per_day)
}

let aiUsageRead = 0
/** The last answer: undefined before the first, null when it could not be read. */
let aiUsageReport

/** The line in Data and retention. */
function aiUseLineState() {
  if (aiUsageReport === null) return [t('organization.stateUnread'), true]
  if (!aiUsageReport) return ['']
  const { today, limit } = aiUsageReport
  return limit ? [t('aiUsage.lineOfLimit', { n: aiUnits(today.total), limit: aiUnits(limit) }), today.total >= limit] : [t('aiUsage.lineNoLimit', { n: aiUnits(today.total) })]
}

async function readAiUsage() {
  // A slow answer from before a save must not replace the newer one.
  const read = ++aiUsageRead
  const card = document.getElementById('ai-usage')
  const failed = document.getElementById('ai-usage-failed')
  try {
    const res = await fetch(`${WORKER_URL}/ai-usage`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    if (!res.ok) throw new Error(String(res.status))
    const report = await res.json()
    if (read !== aiUsageRead) return
    renderAiUsage(report)
    aiUsageReport = report
    card.hidden = false
    failed.hidden = true
  } catch {
    if (read !== aiUsageRead) return
    aiUsageReport = null
    card.hidden = true
    failed.hidden = false
  }
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** Called with GET /config's effective values each time the Data section opens. */
async function loadAiUsage(config) {
  if (typeof config?.AI_DAILY_LIMIT_NEURONS === 'number' && !aiLimitSaved.changed) {
    aiLimitSaved.on = config.AI_DAILY_LIMIT !== 'off' && config.AI_DAILY_LIMIT_NEURONS > 0
    aiLimitSaved.units = config.AI_DAILY_LIMIT_NEURONS || AI_LIMIT_DEFAULT
    aiLimitSaved.known = true
  }
  if (config && !clashSaving) {
    clashOn = config.NOTICE_CONTRADICTIONS === 'on'
    clashKnown = true
  }
  showAiLimitError('')
  renderAiLimit()
  renderClashSwitch()
  await readAiUsage()
}

function showAiLimitError(message) {
  const el = document.getElementById('ai-limit-error')
  el.textContent = message
  el.hidden = !message
}

/** Save both settings together: switching off keeps the number, so switching on brings it back. */
async function saveAiLimit(on, units) {
  if (aiLimitSaved.saving) return
  const focused = document.activeElement
  const same = orgSamePerson()
  aiLimitSaved.saving = true
  document.getElementById('ai-limit-toggle').disabled = true
  document.getElementById('ai-limit-units').disabled = true
  // Switching a control off drops the keyboard's place, so give it back.
  const saved = () => {
    aiLimitSaved.saving = false
    renderAiLimit()
    if (focused?.id?.startsWith('ai-limit-') && document.activeElement === document.body) focused.focus()
  }
  try {
    await requestConfig(`${WORKER_URL}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ AI_DAILY_LIMIT: on ? 'on' : 'off', AI_DAILY_LIMIT_NEURONS: units }),
    })
  } catch (e) {
    saved()
    if (same()) showAiLimitError(e.message)
    return
  }
  aiLimitSaved.on = on
  aiLimitSaved.units = units
  aiLimitSaved.changed = true
  showAiLimitError('')
  saved()
  if (!same()) return
  showToast(t('settingsPanel.saved'))
  await readAiUsage()
}

/** "Notes that may disagree" (NOTICE_CONTRADICTIONS). */
let clashOn = false
let clashKnown = false
let clashSaving = false

function renderClashSwitch(error = '') {
  const toggle = document.getElementById('clash-toggle')
  toggle.checked = clashOn
  toggle.disabled = teamIsAdmin === false || !clashKnown || clashSaving
  const el = document.getElementById('clash-error')
  el.textContent = error
  el.hidden = !error
}

async function onClashToggle(on) {
  if (clashSaving) return
  const same = orgSamePerson()
  const hadFocus = document.activeElement?.id === 'clash-toggle'
  let error = ''
  clashSaving = true
  document.getElementById('clash-toggle').disabled = true
  try {
    await requestConfig(`${WORKER_URL}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ NOTICE_CONTRADICTIONS: on ? 'on' : 'off' }),
    })
    clashOn = on
  } catch (e) {
    error = e.message
  }
  clashSaving = false
  if (!same()) return
  renderClashSwitch(error)
  if (hadFocus && document.activeElement === document.body) document.getElementById('clash-toggle').focus()
  if (!error) showToast(t('settingsPanel.saved'))
}

function onAiLimitToggle(on) {
  return saveAiLimit(on, aiLimitSaved.units)
}

function onAiLimitUnits(value) {
  const units = Number(value)
  if (!Number.isInteger(units) || units < 1) {
    renderAiLimit()
    showAiLimitError(t('aiUsage.badNumber'))
    return
  }
  return saveAiLimit(true, units)
}
