// Settings > Security > Keep notes for a set time (/retention): how long each shared locker keeps its notes. The page is
// one of ORG_PAGES in organization.js. Nothing is saved before the Worker said how many notes would go now.

/** The Worker's answer: { min_days, max_days, wait_days, lockers: [{ id, name, days, starts_at }] }. null: not read, or it failed. */
let noteTimes = null
let noteTimesFailed = false
/** The locker whose form is open, or null. */
let noteTimeLocker = null
/** The number of days the Worker answered for: only that number can be saved. */
let noteTimeSeen = null
/** Bumped when the number changes or the form closes, so a late count never stands beside another number. */
let noteTimeAsked = 0

function retentionLineState() {
  if (noteTimesFailed) return [t('organization.stateUnread'), true]
  if (!noteTimes) return ['']
  const n = noteTimes.lockers.filter((l) => l.days).length
  return [n ? tPlural('retention.lockers', n) : t('organization.stateOff')]
}

async function loadRetention() {
  const r = await orgRead('/retention')
  if (!r) return
  noteTimesFailed = !r.ok || !Array.isArray(r.data.lockers)
  if (!noteTimesFailed) {
    noteTimes = r.data
    freshRetentionForm()
  }
  renderRetention()
}

/** The list was replaced: an open form goes by what is saved now. Days that were typed stay. */
function freshRetentionForm() {
  const was = noteTimeLocker
  const now = was && noteTimes.lockers.find((l) => l.id === was.id)
  if (!now) return
  noteTimeLocker = now
  if (now.days === was.days && now.starts_at === was.starts_at) return
  const field = orgAt('retention-days')
  if (field.value === String(was.days || '')) field.value = String(now.days || '')
  changeRetentionDays()
}

const noteTimeDate = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })

function noteTimeRow(l, i) {
  const from = l.days && l.starts_at > Date.now() ? `<small>${escHtml(t('retention.from', { date: noteTimeDate(l.starts_at) }))}</small>` : ''
  const about = `<span class="org-stream-about"><b>${escHtml(placeName(l))}</b>${from}</span><small>${escHtml(l.days ? tPlural('retention.days', l.days) : t('organization.stateOff'))}</small>`
  return settingsIsOwner()
    ? `<button type="button" class="org-stream org-pair org-open" id="retention-row-${i}" data-onclick="openRetentionForm(${i})">${about}<i class="ti ti-chevron-right" aria-hidden="true"></i></button>`
    : `<div class="org-stream org-pair">${about}</div>`
}

/** A count or a save is on its way. Only one runs at a time, so its answer alone gives the buttons back. */
let noteTimeBusy = false

/** Both buttons wait for that answer. The first also for a license: for one more locker, or a shorter time, as the Worker sees it. */
function holdRetention(busy = noteTimeBusy) {
  noteTimeBusy = busy
  const now = noteTimeLocker && noteTimeLocker.days
  const days = Number(orgAt('retention-days').value)
  orgAt('retention-off').disabled = busy
  orgAt('retention-save').disabled = busy || (licenseWaits('POST /retention') && (!now || (days > 0 && days < now)))
}

function renderRetention() {
  const lockers = noteTimes ? noteTimes.lockers : []
  orgAt('retention-list').innerHTML = lockers.map(noteTimeRow).join('')
  orgAt('retention-list').hidden = !!noteTimeLocker
  const note = noteTimesFailed ? t('retention.unread') : noteTimes && !lockers.length ? t('retention.none') : ''
  orgAt('retention-note').textContent = note
  orgAt('retention-note').hidden = !note
  orgAt('retention-form').hidden = !noteTimeLocker
  orgAt('retention-off').hidden = !(noteTimeLocker && noteTimeLocker.days)
  orgAt('retention-save').textContent = noteTimeSeen === null ? t('retention.check') : t('retention.save')
  holdRetention()
  renderOrgLists()
}

function openRetentionForm(i) {
  const locker = noteTimes && noteTimes.lockers[i]
  if (!locker || !settingsIsOwner()) return
  noteTimeLocker = locker
  orgAt('retention-locker').textContent = placeName(locker)
  orgAt('retention-days').value = locker.days ? String(locker.days) : ''
  orgAt('retention-days').min = String(noteTimes.min_days)
  orgAt('retention-days').max = String(noteTimes.max_days)
  orgAt('retention-range').textContent = t('retention.range', { min: noteTimes.min_days, max: noteTimes.max_days })
  changeRetentionDays()
  orgAt('retention-days').focus()
}

/** Another number: what was said about the last one is gone, and with it the way to save. */
function changeRetentionDays() {
  noteTimeAsked++
  noteTimeSeen = null
  orgAt('retention-preview').textContent = ''
  orgError('retention-error', '')
  renderRetention()
}

/** Also when the page is left (organization.js). */
function closeRetentionForm() {
  orgView++
  noteTimeLocker = null
  orgAt('retention-days').value = orgAt('retention-locker').textContent = ''
  changeRetentionDays()
}

/** Closes it and gives the keyboard back to the row it came from. */
function cancelRetentionForm() {
  const id = noteTimeLocker && noteTimeLocker.id
  closeRetentionForm()
  orgAt(`retention-row-${noteTimes ? noteTimes.lockers.findIndex((l) => l.id === id) : -1}`)?.focus()
}

/** When the first notes go: the wait starts again when it is turned on or made shorter, as the Worker does it. */
function noteTimeStart(days) {
  const { days: now, starts_at: from } = noteTimeLocker
  if (!now || days < now) return t('retention.starts', { days: noteTimes.wait_days, date: noteTimeDate(Date.now() + noteTimes.wait_days * ORG_DAY) })
  return from > Date.now() ? t('retention.startsOn', { date: noteTimeDate(from) }) : t('retention.startsTonight')
}

/** The one button of the form: first it asks how many notes would go, then it saves that same number. */
async function submitRetention() {
  if (!noteTimeLocker || !noteTimes || orgAt('retention-save').disabled) return
  const days = Number(orgAt('retention-days').value)
  if (!Number.isInteger(days) || days < noteTimes.min_days || days > noteTimes.max_days) {
    orgError('retention-error', t('retention.badDays', { min: noteTimes.min_days, max: noteTimes.max_days }))
    return orgAt('retention-days').focus()
  }
  if (noteTimeSeen === days) return saveRetention(days)
  const locker = noteTimeLocker
  orgError('retention-error', '')
  const asked = ++noteTimeAsked
  // Off is a save too, and only one runs at a time.
  holdRetention(true)
  const r = await orgRequest('GET', `/retention/preview?${new URLSearchParams({ team: locker.id, days })}`)
  holdRetention(false)
  if (asked !== noteTimeAsked) return
  if (!r.ok || !Number.isInteger(r.data.would_go)) return orgError('retention-error', r.ok ? t('retention.noCount') : r.error)
  noteTimeSeen = days
  orgAt('retention-preview').textContent = [tPlural('retention.wouldGo', r.data.would_go), noteTimeStart(days), t('retention.toTrash'), t('retention.stay')].join(' ')
  renderRetention()
  orgFocus('retention-save')
}

/** Off takes nothing away and so needs no count. */
function turnOffRetention() {
  return saveRetention(null)
}

async function saveRetention(days) {
  const locker = noteTimeLocker
  if (!locker || !settingsIsOwner()) return
  const view = orgView
  holdRetention(true)
  orgAt('retention-days').disabled = true
  const r = await orgSave('POST', '/retention', { team: locker.id, days })
  holdRetention(false)
  orgAt('retention-days').disabled = false
  if (!r) return
  if (!r.ok) {
    if (view !== orgView) return showToast(r.error)
    orgError('retention-error', r.error)
    return orgFocus('retention-save')
  }
  if (noteTimes) noteTimes.lockers = noteTimes.lockers.map((l) => (l.id === locker.id ? r.data.locker : l))
  showToast(t('settingsPanel.saved'))
  if (view === orgView) return cancelRetentionForm()
  if (noteTimes) freshRetentionForm()
  renderRetention()
}

function forgetRetention() {
  noteTimes = null
  noteTimesFailed = false
  closeRetentionForm()
}
