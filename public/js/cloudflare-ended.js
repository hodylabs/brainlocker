// ── A request that Cloudflare ended ───────────────────────────────────────
//
// On the free plan Cloudflare can end a request in the middle, and then the
// answer is its own page (HTTP 503, or its code 1102) and not the Worker's
// JSON. Wrapping fetch once here says so for any call, as
// daily-limit-banner.js does for the daily limit, whose banner this shares.
//
// Reading: the caller gets the answer as it came and leaves its screen alone;
// the banner has a button that reads the screen again. Saving: nothing is ever
// sent twice from here, because it may have been saved before the end. The
// caller gets a refusal in plain words, so its form stays as it was typed.

/** Its own answer is JSON, and says that nothing was read or written. */
const DATABASE_NOT_READY = 'database_not_ready'

/** The answers that never came from the Worker's own code, for a caller that says it in its own place (js/recall.js). */
const endedAnswers = new WeakMap()

/** The addresses whose reading was ended: one of them that answers again takes the banner away. */
const endedReads = new Set()

/** How long the text of an error may take: whoever asked waits for it too, and after this gets the answer as it came. */
let ERROR_READ_MS = 3000

/** What to tell the person about this answer, or '' for every other answer. Never reads the body of a good one. */
async function endedSentence(res, saving) {
  if (res.ok) return ''
  const text = await within(ERROR_READ_MS, res.clone().text().catch(() => ''))
  if (text === null) return ''
  try {
    return JSON.parse(text).code === DATABASE_NOT_READY ? t('limits.notReady') : ''
  } catch {
    if (res.status !== 503 && !/\b1102\b/.test(text)) return ''
    return saving ? t('limits.endedSave') : t('limits.ended')
  }
}

function hideEndedBanner() {
  if (!endedReads.size) return
  endedReads.clear()
  // The daily limit or a refused network has taken the banner over.
  if (dailyLimitShown) return
  const el = document.getElementById('daily-limit-banner')
  if (el) {
    el.hidden = true
    el.classList.remove('network-refused')
  }
  updateDailyLimitOffset()
}

function showEndedBanner(sentence) {
  if (dailyLimitShown) return
  const el = ensureDailyLimitBanner()
  // Over Settings too, like that banner.
  el.classList.add('network-refused')
  el.innerHTML = `<span class="daily-limit-text">${escHtml(sentence)}</span><button type="button" class="digest-btn" data-onclick="readAgain()">${escHtml(t('limits.again'))}</button>`
  el.hidden = false
  updateDailyLimitOffset()
}

/**
 * What in Settings waits for a Save button: text, and the lists and boxes that save nothing by themselves. Those have no
 * onchange, but for the four named here, which only change what the form shows.
 */
const TYPED_IN_SETTINGS = ['input:not([type=checkbox], [type=radio])', 'textarea', 'select:not([data-onchange])', 'input[type=checkbox]:not([data-onchange])', '#siem-kind', '#hold-scope', '#merge-to', '#leaver-to']
  .map((field) => `#settings-sheet ${field}`).join()

/** What a section fills in or saves by itself is set as the field's defaultValue too, so it does not count. */
function wasTyped(field) {
  if (field.type === 'checkbox') return field.checked !== field.defaultChecked
  if (field.options) return field.selectedIndex !== Math.max(0, [...field.options].findIndex((option) => option.defaultSelected))
  return field.value !== field.defaultValue
}

/** Tokens and keys that Settings shows once. Reading their section again would take them away before they are copied. */
const SHOWN_ONCE = ['account-sync-token', 'settings-backup-value', 'settings-keys-value', 'siem-key-value', 'team-hook-key-value']

function onceOnScreen(id) {
  const el = document.getElementById(id)
  return !!el && !!el.offsetParent && el.textContent !== ''
}

/** Reads the open screen again. Only loaders are called, never the request that was ended. */
async function readAgain() {
  hideEndedBanner()
  if (typeof settingsIsOpen === 'function' && settingsIsOpen()) {
    // A section that is read again empties its fields, and takes away what it shows once.
    const typed = [...document.querySelectorAll(TYPED_IN_SETTINGS)].some((f) => f.offsetParent && wasTyped(f))
    // The other tokens are made from a form, which counts as typed. This one has none, and its old one has already ended.
    const once = accountSyncBusy || SHOWN_ONCE.some(onceOnScreen)
    const section = settingsSectionShown()
    if (!typed && !once) void showSettingsSection(section, orgOpen[section])
  } else if (currentTab === 'team') void loadTeam()
  else if (currentTab === 'review') void loadReview()
  else if (currentTab === 'projects') void loadProjects()
  else if (currentTab === 'skills') void loadSkills()
  else if (currentTab === 'memories' && memoryView === 'graph') void loadGraph()
  await refreshAll()
}

const _endedOriginalFetch = window.fetch ? window.fetch.bind(window) : null

if (_endedOriginalFetch) {
  window.fetch = async function endedAwareFetch(...args) {
    const res = await _endedOriginalFetch(...args)
    const url = String(args[0]?.url ?? args[0])
    if (!AUTH_TOKEN || !url.startsWith(`${WORKER_URL}/`)) return res
    const path = url.slice(WORKER_URL.length).split('?')[0]
    const method = String(args[1]?.method ?? args[0]?.method ?? 'GET').toUpperCase()
    if (res.ok && endedReads.delete(path) && !endedReads.size) {
      endedReads.add(path)
      hideEndedBanner()
    }
    const asks = path === '/recall' || path === '/chat'
    const saving = method !== 'GET' && !asks
    const sentence = await endedSentence(res, saving)
    if (!sentence) return res
    endedAnswers.set(res, sentence)
    if (asks) return res
    if (!saving) {
      endedReads.add(path)
      showEndedBanner(sentence)
      return res
    }
    // The toast for a caller that has only a sentence of its own; the same words twice are one toast.
    showToast(sentence, { duration: 10_000 })
    return new Response(JSON.stringify({ ok: false, code: 'cloudflare_ended', error: sentence }), { status: 503, headers: { 'Content-Type': 'application/json' } })
  }
}
