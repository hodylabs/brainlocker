// Settings > Security > Legal hold (/holds): what may not be deleted for good now, and why. The page is one of ORG_PAGES
// in organization.js. What a person reads when a hold refused their delete is heldBack() in i18n.js.

/** The Worker's answer: { max, holds }, the open ones first, or for an Auditor { open }, only how many. null: not read, or it failed. */
let holds = null
let holdsFailed = false
/** What the form offers: { locker: [{ id, name }], person: [{ id, name }] }, or null while the form is closed. */
let holdTargets = null

const openHolds = () => (holds ? holds.holds.filter((h) => !h.ended_at) : [])
const holdsOpen = () => (holds && holds.counted ? holds.open : openHolds().length)

function holdsLineState() {
  if (holdsFailed) return [t('organization.stateUnread'), true]
  if (!holds) return ['']
  const n = holdsOpen()
  return [n ? tPlural('legalHold.open', n) : t('legalHold.none')]
}

async function loadHolds() {
  const r = await orgRead('/holds')
  if (!r) return
  const counted = Number.isInteger(r.data.open)
  holdsFailed = !r.ok || !(counted || Array.isArray(r.data.holds))
  if (!holdsFailed) holds = counted ? { ...r.data, counted, holds: [] } : r.data
  renderHolds()
}

const holdPerson = (p) => shownName(p && p.name) || t('legalHold.somebody')

function holdScopeText(h) {
  if (h.scope === 'all') return t('legalHold.allLockers')
  if (h.scope === 'person') return t('legalHold.byPerson', { name: holdPerson(h.target) })
  return (h.target && placeName(h.target)) || t('organization.anotherLocker')
}

const holdDate = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })

/** `i` is its place in the Worker's list: no text of a hold is in what a click runs. */
function holdRow(h, i) {
  const lines = [
    h.reason,
    t('legalHold.startedBy', { date: holdDate(h.started_at), name: holdPerson(h.started_by) }),
    h.ended_at ? t('legalHold.endedBy', { date: holdDate(h.ended_at), name: holdPerson(h.ended_by) }) : h.deleting ? t('legalHold.waits') : '',
  ]
  const end = !h.ended_at && settingsIsOwner()
    ? `<button type="button" class="digest-btn danger" id="hold-end-${i}" aria-label="${escAttr(t('legalHold.endOne', { name: h.name }))}" data-onclick="endHold(${i})">${escHtml(t('legalHold.end'))}</button>`
    : ''
  return `<details class="org-hold"><summary id="hold-row-${i}" class="org-stream org-pair"><span class="org-stream-about"><b>${escHtml(h.name)}</b><small>${escHtml(holdScopeText(h))}</small></span><i class="ti ti-chevron-down" aria-hidden="true"></i></summary><div class="org-hold-about">${lines.filter(Boolean).map((l) => `<p>${escHtml(l)}</p>`).join('')}${end}</div></details>`
}

/** The same rows again leave the page alone: the hold somebody is reading stays open. */
function holdList(id, html) {
  const list = orgAt(id)
  if (list.shownHolds !== html) list.innerHTML = list.shownHolds = html
}

function renderHolds() {
  const all = holds ? holds.holds : []
  const open = openHolds().length
  const typing = !!holdTargets
  const max = holds ? holds.max : 0
  // The open ones come first, so a place in the list is a place in the Worker's answer.
  holdList('holds-list', all.slice(0, open).map(holdRow).join(''))
  holdList('holds-ended-list', all.slice(open).map((h, i) => holdRow(h, open + i)).join(''))
  orgAt('holds-ended-title').textContent = tPlural('legalHold.ended', all.length - open)
  orgAt('holds-list').hidden = typing
  orgAt('holds-ended').hidden = typing || all.length === open
  const note = holdsFailed ? t('legalHold.unread') : holds && holds.counted ? `${holdsOpen() ? tPlural('legalHold.open', holdsOpen()) : t('legalHold.none')}. ${t('legalHold.onlyCount')}` : holds && settingsIsOwner() && open >= max ? t('legalHold.full', { n: max }) : ''
  orgAt('holds-note').textContent = note
  orgAt('holds-note').hidden = !note
  orgAt('hold-new').hidden = !settingsIsOwner() || !holds || holdsFailed || open >= max || typing
  orgAt('hold-form').hidden = !typing
  renderOrgLists()
}

/** The lockers and people are read when they are needed: the owner sees all lockers there, also those they are not in. */
async function openHoldForm() {
  if (!settingsIsOwner() || orgAt('hold-new').disabled) return
  const mayAsk = orgMayAsk()
  orgAt('hold-new').disabled = true
  orgError('hold-error', '')
  const [lockers, people] = await Promise.all([orgRequest('GET', '/retention'), orgRequest('GET', '/team/members')])
  orgAt('hold-new').disabled = false
  if (!mayAsk()) return
  if (!lockers.ok || !Array.isArray(lockers.data.lockers) || !people.ok || !Array.isArray(people.data.members)) {
    orgError('hold-error', t('legalHold.noTargets'))
    return orgFocus('hold-new')
  }
  holdTargets = {
    locker: lockers.data.lockers.map((l) => ({ id: l.id, name: placeName(l) })),
    person: people.data.members.map((m) => ({ id: m.userId, name: teamMemberLabel(m) })),
  }
  orgAt('hold-scope').value = 'locker'
  syncHoldForm()
  renderHolds()
  orgAt('hold-name').focus()
}

function syncHoldForm() {
  const scope = orgAt('hold-scope').value
  const choices = (holdTargets && holdTargets[scope]) || []
  orgAt('hold-target-row').hidden = scope === 'all'
  orgAt('hold-target-label').textContent = scope === 'person' ? t('legalHold.person') : t('legalHold.locker')
  orgAt('hold-target').innerHTML = [`<option value="">${escHtml(t('legalHold.choose'))}</option>`, ...choices.map((c) => `<option value="${escAttr(c.id)}">${escHtml(c.name)}</option>`)].join('')
  orgAt('hold-target').value = ''
  orgError('hold-error', '')
}

/** Also when the page is left (organization.js). */
function closeHoldForm() {
  orgView++
  holdTargets = null
  orgAt('hold-name').value = orgAt('hold-reason').value = ''
  orgAt('hold-scope').value = 'locker'
  syncHoldForm()
  renderHolds()
}

function cancelHoldForm() {
  closeHoldForm()
  orgLeaveForm('hold-new', 'holds')
}

const holdFields = () => ['hold-name', 'hold-reason', 'hold-scope', 'hold-target'].map((id) => (orgAt(id).value || '').trim())

/** The first field that is still to fill in, or ''. */
function emptyHoldField() {
  const [name, reason, scope, target] = holdFields()
  return !name ? 'hold-name' : !reason ? 'hold-reason' : scope !== 'all' && !target ? 'hold-target' : ''
}

/** Something was typed or chosen: the message goes, unless it still asks for a field that is empty. */
function changeHoldForm() {
  if (!emptyHoldField()) orgError('hold-error', '')
}

async function startHold() {
  if (!holdTargets || orgAt('hold-start').disabled) return
  const [name, reason, scope, target] = holdFields()
  const empty = emptyHoldField()
  orgError('hold-error', empty ? t('settingsPage.fillAll') : '')
  if (empty) return orgAt(empty).focus()
  const view = orgView
  const same = orgSamePerson()
  orgAt('hold-start').disabled = true
  const r = await orgSave('POST', '/holds', { name, reason, scope, ...(scope === 'all' ? {} : { target }) })
  orgAt('hold-start').disabled = false
  if (!r) return
  if (!r.ok) return view === orgView ? orgError('hold-error', r.error) : showToast(r.error)
  await loadHolds()
  if (!same()) return
  showToast(t('legalHold.started'))
  if (view === orgView) cancelHoldForm()
}

function endHold(i) {
  const hold = holds && holds.holds[i]
  if (!hold || hold.ended_at || !settingsIsOwner()) return
  const person = orgPerson
  const view = orgView
  openDangerConfirm({
    title: t('legalHold.endTitle', { name: hold.name }),
    body: t('legalHold.endBody'),
    confirmLabel: t('legalHold.end'),
    onConfirm: async (_checked, done) => {
      const r = await orgRequest('POST', `/holds/${encodeURIComponent(hold.id)}/end`)
      if (person === orgPerson) await loadHolds()
      done()
      if (person !== orgPerson) return
      showToast(r.ok ? t('legalHold.endedToast') : r.status === 404 && r.data.error ? t('legalHold.gone') : r.error)
      if (view === orgView) orgLeaveForm('hold-new', 'holds')
    },
  })
}

function forgetHolds() {
  holds = null
  holdsFailed = false
  closeHoldForm()
}
