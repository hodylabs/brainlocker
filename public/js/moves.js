// Settings > Lockers > Merge (/moves): everything in one shared locker goes into another, and can come back for 30 days.
// What an admin shares of a removed person's My Locker (/leavers, leavers.js) moves the same way, so its rows, its
// progress, Undo and Make final are drawn and run here too: `base` says which of the two it is.

/** The Worker's lists by base, newest first. null: not read, or it failed. */
const moveLists = { '/moves': null, '/leavers': null }
/** Whose steps this page asks for, by ID: { base, left, why }. `why` is set when it stopped asking. */
const movesRunning = new Map()
/** The lists with something unfinished in them, as this tab keeps them. */
const movesOpen = new Set()
/** Whether the Worker lets this sign-in change them, by base. undefined: not read, or a Worker that does not say. */
const moveMayChange = {}
let mergesFailed = false
/** The locker that is to be merged: { id, name }, or null while the page is closed. */
let mergeFrom = null
/** The preview on screen: only what it was asked for can be merged. */
let mergeSeen = null
/** Bumped when another locker is chosen or the page closes, so a late preview never stands beside another name. */
let mergeAsked = 0
/** Between two steps. A test sets it to 0. */
let moveWait = 1500

/** Kept in this tab while something moves, so that a reload goes on with it. Without storage the Worker goes on at night. */
const MOVES_OPEN = 'sb_moves'
function keepOpen(base) {
  if ([...movesRunning.values()].some((x) => x.base === base)) movesOpen.add(base)
  else movesOpen.delete(base)
  try {
    if (movesOpen.size) sessionStorage.setItem(MOVES_OPEN, [...movesOpen].join(' '))
    else sessionStorage.removeItem(MOVES_OPEN)
  } catch {}
}

const moveDate = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })
const moveUnfinished = (m) => m.state === 'moving' || m.state === 'undoing'
/** Finished ones stay in the activity log, not in a list here. */
const moveList = (base) => (moveLists[base] || []).filter((m) => moveUnfinished(m) || m.can_undo)
const personName = (p) => shownName(p && p.name) || t('legalHold.somebody')

/**
 * A token may read all of this and change none of it, and neither may a passkey where approvals ask for single sign-on.
 * So that is said where the buttons would be, before anybody chooses.
 */
const mayNotMove = (base) => AUTH_TOKEN !== SESSION_AUTH || moveMayChange[base] === false
const moveSignIn = () => `<p class="digest-note">${escHtml(t('merge.errSignIn'))}</p>`

/** Why the Worker refused, in the person's language. `stays` is what a legal hold kept from happening. */
function moveRefusal(r, stays) {
  const { code } = r.data
  if (code === 'on_hold') return heldBack(r.data, stays).error
  const said = {
    sign_in_first: t('merge.errSignIn'),
    changed: t('merge.errChanged'),
    locker_closed: t('merge.errClosed'),
    merge_open: t('merge.errOpen'),
    team_busy: t('merge.errBusy'),
    too_late: t('merge.errLate'),
    already_shared: t('leavers.errShared'),
    leavers_off: t('leavers.errOff'),
    leavers_waiting: t('leavers.errWaiting'),
    person_unavailable: t('leavers.errPerson'),
  }[code]
  return said || (r.status === 403 && !code ? t('merge.errSignIn') : r.status === 404 ? t('merge.errGone') : r.error)
}

// ── The rows ──────────────────────────────────────────────────────────────

function moveName(m) {
  const to = placeName(m.to)
  return m.person ? t('leavers.sharedIn', { name: personName(m.person), to }) : t('merge.rowName', { from: m.from.name, to })
}

/** What happened, one fact a line, and only what did. */
function moveFacts(m) {
  const to = placeName(m.to)
  return [
    tPlural('merge.moved', m.moved || 0),
    m.doubled ? tPlural('merge.doubledDone', m.doubled) : '',
    m.with_authors ? tPlural('merge.withAuthors', m.with_authors) : '',
    m.stayed ? tPlural('leavers.stayed', m.stayed) : '',
    ...(m.skills_renamed || []).map((s) => t('merge.renamed', { from: s.from, name: s.to, to })),
  ].filter(Boolean)
}

/** `i` is its place in moveList(): no name is in what a click runs. */
function moveRow(base, m, i) {
  const about = (small) => `<span class="org-stream-about"><b>${escHtml(moveName(m))}</b><small>${escHtml(small)}</small></span>`
  if (moveUnfinished(m)) {
    const { left, why } = movesRunning.get(m.id) || {}
    const going = left === undefined ? t('integrations.loading') : m.state === 'moving' ? tPlural('merge.moving', left) : tPlural('merge.undoing', left)
    return `<div class="org-stream org-pair">${about(why || `${going} ${t('merge.goesOn')}`)}</div>`
  }
  const button = (run, label, danger = '') =>
    `<button type="button" class="digest-btn${danger}" aria-label="${escAttr(`${label}: ${moveName(m)}`)}" data-onclick="${run}">${escHtml(label)}</button>`
  const back = m.person ? `<button type="button" class="digest-btn" data-onclick="returnSharedLeaver(${i})">${escHtml(t('leavers.bringBack', { name: personName(m.person) }))}</button>` : ''
  return `<details class="org-hold"><summary class="org-stream org-pair">${about(t('merge.until', { date: moveDate(m.until) }))}<i class="ti ti-chevron-down" aria-hidden="true"></i></summary><div class="org-hold-about">${moveFacts(m).map((l) => `<p>${escHtml(l)}</p>`).join('')}${mayNotMove(base) ? moveSignIn() : `<div class="team-actions-row">${button(`askUndoMove('${base}', ${i})`, t('merge.undo'))}${back}${button(`askFinalMove('${base}', ${i})`, t('merge.final'), ' danger')}</div>`}</div></details>`
}

function renderMoves() {
  const rows = (base) => moveList(base).map((m, i) => moveRow(base, m, i)).join('')
  holdList('settings-moves', mergesFailed ? `<p class="digest-note">${escHtml(t('merge.unread'))}</p>` : rows('/moves'))
  holdList('leavers-moves', rows('/leavers'))
}

// ── Reading, and going on ─────────────────────────────────────────────────

async function loadMerges() {
  const r = await orgRead('/moves')
  if (!r) return
  mergesFailed = !r.ok || !Array.isArray(r.data.moves)
  const before = mayNotMove('/moves')
  if (!mergesFailed) moveMayChange['/moves'] = r.data.may_change
  if (mergeFrom && before !== mayNotMove('/moves')) changeMergeTarget()
  setMoves('/moves', mergesFailed ? moveLists['/moves'] : r.data.moves)
}

/** After a change. An answer that is still on its way may not know it, and is dropped for this one. */
const readMoves = (base) => (base === '/moves' ? loadMerges() : loadLeavers())

/** A new list from the Worker. What is not done yet is gone on with. */
function setMoves(base, list) {
  moveLists[base] = list
  // One that stopped here may have been finished since: at night, or in another window.
  if (list) for (const [id, x] of movesRunning) if (x.base === base && x.why && !list.some((m) => m.id === id && moveUnfinished(m))) movesRunning.delete(id)
  for (const m of list || []) {
    const running = movesRunning.get(m.id)
    if (moveUnfinished(m) && (!running || running.why)) void runMove(base, m)
  }
  if (list) keepOpen(base)
  renderMoves()
}

/** After a reload: only when this tab was moving something, so nobody else's page asks for it. */
function resumeMoves() {
  let open = ''
  try { open = sessionStorage.getItem(MOVES_OPEN) || '' } catch {}
  // Both are known before either answers, or the first one done would forget the other.
  for (const base of open.split(' ')) if (base in moveLists) movesOpen.add(base)
  if (movesOpen.has('/moves')) void loadMerges()
  if (movesOpen.has('/leavers')) void loadLeavers()
}

/** One of them as the Worker says it is now. */
function putMove(base, m) {
  const list = moveLists[base] || []
  moveLists[base] = list.some((x) => x.id === m.id) ? list.map((x) => (x.id === m.id ? m : x)) : [m, ...list]
}

/**
 * Asks for one step after the other until it is done. `first` is the answer that began it. When it stops, the Worker goes
 * on at night, and so does this page when the list is read again.
 */
async function runMove(base, m, first) {
  const person = orgPerson
  const way = m.state
  const mine = { base, left: first ? first.data.left : undefined, why: '' }
  movesRunning.set(m.id, mine)
  keepOpen(base)
  putMove(base, m)
  renderMoves()
  let r = first || (await orgRequest('POST', `${base}/continue`, { id: m.id }))
  let failures = 0
  let still = 0
  while (person === orgPerson && !(r.ok && r.status !== 202)) {
    if (r.ok) {
      failures = 0
      if (r.data.code === 'on_hold') mine.why = heldBack(r.data, t('merge.keptRest')).message
      still = r.data.left === mine.left ? still + 1 : 0
      mine.left = r.data.left
      if (still >= TEAM_DELETE_CLEANUP_MAX) mine.why = t('merge.later')
    } else if (r.status && r.status < 500 && r.status !== 429) mine.why = moveRefusal(r, t('merge.keptRest'))
    else if (++failures >= TEAM_DELETE_GIVE_UP) mine.why = t('merge.later')
    renderMoves()
    if (mine.why) return
    await new Promise((resolve) => setTimeout(resolve, moveWait))
    if (person !== orgPerson) return
    r = await orgRequest('POST', `${base}/continue`, { id: m.id })
  }
  if (person !== orgPerson) return
  movesRunning.delete(m.id)
  keepOpen(base)
  putMove(base, r.data)
  renderMoves()
  showToast(way === 'moving' ? t('merge.done') : t('merge.undone'))
  await Promise.all([rereadLockers(), readMoves(base)])
  if (typeof refreshAll === 'function') refreshAll()
}

// ── Undo, and make final ──────────────────────────────────────────────────

/** What comes back and what does not, one fact a line. */
function undoText(m, u) {
  const names = { from: m.person ? t('lockers.mine') : m.from.name, to: placeName(m.to) }
  const part = (...lines) => lines.filter(Boolean).join('\n')
  return [
    part(m.person ? tPlural('leavers.undoBack', u.back) : tPlural('merge.undoBack', u.back, names), u.people_back && tPlural('merge.undoPeople', u.people_back, names)),
    part(
      u.with_authors && tPlural('merge.undoAuthors', u.with_authors, names),
      u.gone && tPlural('merge.undoGone', u.gone, names),
      u.moved_on && tPlural('merge.undoMovedOn', u.moved_on, names),
      u.people_not_back && tPlural('merge.undoNotBack', u.people_not_back, names),
      t('merge.undoStays', names),
      m.person ? '' : t('merge.undoKeys'),
    ),
    t('merge.undoLast', { date: moveDate(m.until) }),
  ].join('\n\n')
}

async function askUndoMove(base, i) {
  const m = moveList(base)[i]
  if (!m) return
  const person = orgPerson
  const mayAsk = orgMayAsk()
  const u = await orgRequest('GET', `${base}/undo?id=${encodeURIComponent(m.id)}`)
  if (!mayAsk()) return
  const stays = t('merge.keptUndo', { date: moveDate(m.until) })
  if (!u.ok) return showToast(moveRefusal(u, stays))
  openDangerConfirm({
    title: t('merge.undoTitle'),
    body: undoText(m, u.data),
    confirmLabel: t('merge.undo'),
    tone: 'primary',
    onConfirm: async (_checked, done) => {
      const r = await orgRequest('POST', `${base}/undo`, { id: m.id })
      done()
      if (person !== orgPerson) return
      moveFocus(base)
      if (!r.ok) return showToast(moveRefusal(r, stays))
      const going = runMove(base, { ...r.data, state: 'undoing' }, r)
      void readMoves(base)
      await going
    },
  })
}

function askFinalMove(base, i) {
  const m = moveList(base)[i]
  if (!m) return
  const person = orgPerson
  openDangerConfirm({
    title: t('merge.finalTitle'),
    body: m.person ? t('leavers.finalBody', { name: personName(m.person) }) : t('merge.finalBody', { from: m.from.name }),
    confirmLabel: t('merge.final'),
    onConfirm: async (_checked, done) => {
      const r = await orgRequest('POST', `${base}/finish`, { id: m.id })
      done()
      if (person !== orgPerson) return
      moveFocus(base)
      if (!r.ok) return showToast(moveRefusal(r, t('legalHold.keptLocker')))
      putMove(base, r.data)
      renderMoves()
      showToast(t('merge.finalDone'))
      await readMoves(base)
    },
  })
}

/** The button that was pressed is gone with its row. */
const moveFocus = (base) => orgAt(base === '/moves' ? 'settings-moves' : 'org-title-leavers').focus()

// ── Merging one ───────────────────────────────────────────────────────────

/** The open lockers this person runs, `id` left out: where a merge or a removed person's notes can go. */
const lockersToFill = (id) => openTeams().filter((x) => x.id !== id && ownsTeam(x))
const lockerOptions = (list) => [`<option value="">${escHtml(t('lockers.choose'))}</option>`, ...list.map((x) => `<option value="${escAttr(x.id)}">${escHtml(teamLabel(x.id))}</option>`)].join('')

/** On the locker's page (team-admin.js). The Company Locker takes others in and is never merged away. */
function mergeLine(team) {
  if (isCompanyTeam(team.id) || !ownsTeam(team) || !lockersToFill(team.id).length || lockerIsOff(team.id)) return ''
  return pageLine({ id: `locker-merge-${team.id}`, mark: '<i class="ti ti-arrow-merge" aria-hidden="true"></i>', name: t('merge.line'), run: `openMerge('${escAttr(team.id)}')` })
}

function openMerge(id) {
  if (!teamById(id)) return
  orgView++
  mergeFrom = { id, name: teamLabel(id) }
  orgAt('merge-title').textContent = t('merge.title', { from: mergeFrom.name })
  orgAt('merge-back-name').textContent = mergeFrom.name
  orgAt('merge-to').innerHTML = lockerOptions(lockersToFill(id))
  orgAt('merge-to').value = ''
  changeMergeTarget()
  showLockerView()
  orgAt('merge-title').focus()
}

/** Also when the section is left (organization.js). */
function closeMerge() {
  orgView++
  mergeFrom = null
  orgAt('merge-to').innerHTML = ''
  changeMergeTarget()
  showLockerView()
}

function cancelMerge() {
  const id = mergeFrom && mergeFrom.id
  closeMerge()
  orgAt(`locker-merge-${id}`)?.focus()
}

/** Another locker: what was said about the last one is gone, and with it the way to merge. */
function changeMergeTarget() {
  mergeAsked++
  mergeSeen = null
  orgAt('merge-preview').innerHTML = ''
  orgAt('merge-go').textContent = t('merge.check')
  orgAt('merge-to').disabled = orgAt('merge-go').disabled = mayNotMove('/moves')
  orgError('merge-error', mergeFrom && mayNotMove('/moves') ? t('merge.errSignIn') : '')
}

/** "Ada (owner of this Brain Locker)", "Bo (can manage lockers)", "Cy (you)". */
function readerName(p) {
  const more = p.install_owner ? t('merge.isOwner') : p.manages ? t('merge.manages') : p.by_group ? t('merge.byGroup') : ''
  const name = settingsMe && settingsMe.userId === p.id ? t('family.you', { name: personName(p) }) : personName(p)
  return name + (more ? ` (${more})` : '')
}

const factList = (lines) => `<ul class="org-facts">${lines.filter(Boolean).map((l) => `<li>${escHtml(l)}</li>`).join('')}</ul>`
const factPart = (title, lines) => (lines.length ? `<h4 class="org-sub">${escHtml(title)}</h4>${factList(lines)}` : '')
const retentionFact = (p, to) => (p.retention ? `${tPlural('merge.retention', p.retention.days, { to })}${p.retention.old ? ` ${tPlural('merge.retentionOld', p.retention.old)}` : ''}` : '')

function mergePreviewHtml(p, from, to) {
  const n = { from, to }
  const come = [
    p.notes ? tPlural('merge.notes', p.notes) : t('merge.noNotes'),
    p.doubled && tPlural('merge.doubled', p.doubled, n),
    p.trash && tPlural('merge.trash', p.trash, n),
    p.projects && tPlural('merge.projects', p.projects, n),
    ...p.projects_joined.map((x) => (x.name === x.into ? t('merge.joinedSame', { name: x.name }) : t('merge.joined', x))),
    p.skills && tPlural('merge.skills', p.skills, n),
    ...p.skills_renamed.map((s) => t('merge.renamed', { from: s.from, name: s.to, to })),
    p.requests && tPlural('merge.requests', p.requests, n),
    retentionFact(p, to),
  ]
  const ends = [
    ...p.keys_ended.map((k) => {
      const key = { name: k.name, person: personName({ name: k.person }) }
      return k.kind === 'script' ? t('merge.scriptKey', key) : t('merge.backupKey', key)
    }),
    ...p.groups.map((name) => t('merge.group', { name, from })),
    p.webhooks && tPlural('merge.webhooks', p.webhooks, n),
    ...p.apps.map((a) => (a.stops ? t('merge.appStops', { name: a.name }) : t('merge.app', { name: a.name, to }))),
    p.backup === 'moves' ? t('merge.backupMoves', n) : p.backup === 'stops' ? t('merge.backupStops', n) : p.backup === 'ends' && t('merge.backupEnds', n),
  ].filter(Boolean)
  return [
    `<h3 class="org-sub" id="merge-preview-title" tabindex="-1">${escHtml(t('merge.previewTitle', n))}</h3>`,
    factList(come),
    factPart(t('merge.readTitle', n), p.will_read_from.map(readerName)),
    p.will_join.length
      ? `<fieldset class="org-picks"><legend class="org-sub">${escHtml(t('merge.joinTitle', n))}</legend><p class="digest-note" id="merge-join-note">${escHtml(t('merge.joinNote', n))}</p>${p.will_join.map((x, i) => pickRow(`merge-join-${i}`, readerName(x), true)).join('')}</fieldset>`
      : '',
    factPart(t('merge.endsTitle'), ends),
    `<p class="digest-note org-end">${escHtml(t('merge.undoUntil', { from, date: moveDate(Date.now() + p.undo_days * ORG_DAY) }))}</p>`,
  ].join('')
}

const pickRow = (id, label, checked) => `<label class="org-pick"><input type="checkbox" id="${id}"${checked ? ' checked' : ''} /><span>${escHtml(label)}</span></label>`

/** The one button: first it asks what would happen, then it merges exactly that. */
async function submitMerge() {
  if (!mergeFrom || orgAt('merge-go').disabled) return
  const from = mergeFrom
  const to = orgAt('merge-to').value
  if (!to) {
    orgError('merge-error', t('lockers.choose'))
    return orgAt('merge-to').focus()
  }
  if (mergeSeen) return startMerge(from, mergeSeen)
  orgError('merge-error', '')
  const asked = ++mergeAsked
  orgAt('merge-go').disabled = true
  const r = await orgRequest('GET', `/moves/preview?${new URLSearchParams({ from: from.id, to })}`)
  if (asked !== mergeAsked) return
  orgAt('merge-go').disabled = false
  if (!r.ok) {
    orgError('merge-error', moveRefusal(r, t('legalHold.keptLocker')))
    return orgFocus('merge-go')
  }
  mergeSeen = r.data
  const name = placeName(r.data.to)
  orgAt('merge-preview').innerHTML = mergePreviewHtml(r.data, from.name, name)
  orgAt('merge-go').textContent = t('merge.do', { from: from.name, to: name })
  // Not on the button: a second Enter would merge what nobody read.
  orgAt('merge-preview-title').focus()
}

async function startMerge(from, seen) {
  const person = orgPerson
  const view = orgView
  const leave = seen.will_join.filter((_, i) => !orgAt(`merge-join-${i}`).checked).map((p) => p.id)
  const held = [orgAt('merge-go'), orgAt('merge-to')]
  for (const el of held) el.disabled = true
  const r = await orgRequest('POST', '/moves', { from: from.id, to: seen.to.id, leave, seen: seen.seen })
  for (const el of held) el.disabled = false
  if (person !== orgPerson) return
  if (!r.ok) {
    const said = moveRefusal(r, t('legalHold.keptLocker'))
    if (view !== orgView || mergeSeen !== seen) return showToast(said)
    // Who is in them is another answer now, so it is to be read again.
    if (r.data.code === 'changed') changeMergeTarget()
    orgError('merge-error', said)
    return orgFocus('merge-go')
  }
  if (view === orgView && mergeSeen === seen) {
    teamPicked = '' // It is gone: back to the list, where the merge is.
    closeMerge()
    moveFocus('/moves')
  }
  const going = runMove('/moves', { ...r.data, state: 'moving' }, r)
  void loadTeams() // The merged locker is gone from every list at once.
  void loadMerges()
  await going
}

function forgetMoves() {
  mergesFailed = false
  moveLists['/moves'] = moveLists['/leavers'] = null
  moveMayChange['/moves'] = moveMayChange['/leavers'] = undefined
  movesRunning.clear()
  for (const base of Object.keys(moveLists)) keepOpen(base)
  closeMerge()
  renderMoves()
}
