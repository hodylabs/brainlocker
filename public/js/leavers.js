// Settings > Security > When somebody leaves (/leavers): whether the My Locker of a removed person waits for an admin, and
// what an admin does with one: share it, bring the person back, or delete it. Never a title or a text of a note.
// The page is one of ORG_PAGES in organization.js. What was shared moves, and is undone, like a merge: moves.js.

/** The Worker's answer: { available, on, can_change, kept }. null: not read, or it failed. */
let leavers = null
let leaversFailed = false
/** The form: { id, name, isNew, people: [{ id, name }] }, or null while it is closed. */
let leaverShare = null
/** The preview on screen, with what it was asked for: { data, body }. Only that can be shared. */
let leaverSeen = null
/** Bumped when something in the form changes or it closes. */
let leaverAsked = 0

function leaversLineState() {
  if (leaversFailed) return [t('organization.stateUnread'), true]
  if (!leavers) return ['']
  const n = leavers.kept.length
  return [n ? tPlural('leavers.waiting', n) : leavers.on ? t('organization.stateOn') : t('organization.stateOff')]
}

async function loadLeavers() {
  const r = await orgRead('/leavers')
  if (r) takeLeavers(r)
}

function takeLeavers(r) {
  leaversFailed = !r.ok || !Array.isArray(r.data.kept)
  if (!leaversFailed) {
    leavers = r.data
    moveMayChange['/leavers'] = r.data.may_change
    setMoves('/leavers', r.data.moves)
  }
  renderLeavers()
}

/** `i` is its place in the Worker's list: no name is in what a click runs. */
function leaverRow(k, i) {
  const name = personName(k)
  const button = (run, id, label, danger = '') =>
    `<button type="button" class="digest-btn${danger}" id="leaver-${id}-${i}" aria-label="${escAttr(`${label}: ${name}`)}" data-onclick="${run}">${escHtml(label)}</button>`
  const share = k.notes
    ? `${button(`openLeaverShare(${i}, true)`, 'new', t('leavers.toNew'))}${lockersToFill('').length ? button(`openLeaverShare(${i}, false)`, 'into', t('leavers.toExisting')) : ''}`
    : ''
  return `<details class="org-hold"><summary id="leaver-row-${i}" class="org-stream org-pair"><span class="org-stream-about"><b>${escHtml(name)}</b><small>${escHtml(`${t('leavers.removed', { date: moveDate(k.removed_at) })} · ${tPlural('leavers.notes', k.notes)}`)}</small></span><i class="ti ti-chevron-down" aria-hidden="true"></i></summary><div class="org-hold-about">${mayNotMove('/leavers') ? moveSignIn() : `<div class="team-actions-row">${share}${button(`returnLeaver(${i})`, 'back', t('leavers.return'))}${button(`deleteLeaver(${i})`, 'delete', t('leavers.delete'), ' danger')}</div>`}</div></details>`
}

function renderLeavers() {
  const kept = leavers ? leavers.kept : []
  const typing = !!leaverShare
  const toggle = orgAt('leavers-toggle')
  toggle.checked = !!leavers && leavers.on
  toggle.disabled = !settingsIsOwner() || !leavers || leaversFailed || mayNotMove('/leavers') || (!leavers.on && licenseWaits('POST /leavers/settings'))
  holdList('leavers-list', kept.map(leaverRow).join(''))
  const note = leaversFailed ? t('leavers.unread') : leavers && mayNotMove('/leavers') ? t('merge.errSignIn') : leavers && leavers.on && !kept.length ? t('leavers.nobody') : ''
  orgAt('leavers-note').textContent = note
  orgAt('leavers-note').hidden = !note
  orgAt('leavers-main').hidden = typing
  orgAt('leaver-form').hidden = !typing
  renderOrgLists()
}

function switchLeavers(on) {
  return saveLeavers(on)
}

/** On: from now on. Off deletes what waits, so the Worker asks first. `erase`: what they were asked about. */
async function saveLeavers(on, erase) {
  if (!settingsIsOwner() || !leavers || mayNotMove('/leavers')) return
  const mayAsk = orgMayAsk()
  orgAt('leavers-toggle').disabled = true
  orgError('leavers-error', '')
  const r = await orgSave('POST', '/leavers/settings', { on, ...(erase ? { erase } : {}) }, '/leavers')
  if (!r) return
  if (r.ok) takeLeavers(r)
  else renderLeavers()
  orgFocus('leavers-toggle')
  if (r.data.code === 'leavers_waiting' && !mayAsk()) return showToast(moveRefusal(r, ''))
  if (r.data.code === 'leavers_waiting') return askToErase(t('leavers.offTitle'), t('leavers.offDo'), r.data.seen, (seen) => saveLeavers(false, seen))
  if (!r.ok) return orgError('leavers-error', moveRefusal(r, ''))
  showToast(on ? t('leavers.onDone') : t('leavers.offDone'))
  await rereadLockers() // The line on My Locker, for this person too.
}

/** Both ways to end it, here and by becoming a family (lockers.js), delete every My Locker that waits. */
function askToErase(title, confirmLabel, seen, run) {
  openDangerConfirm({
    title,
    body: tPlural('leavers.eraseBody', JSON.parse(seen).length),
    confirmLabel,
    onConfirm: async (_checked, done) => {
      await run(seen)
      done()
    },
  })
}

// ── Sharing one ───────────────────────────────────────────────────────────

async function openLeaverShare(i, isNew) {
  const kept = leavers && leavers.kept[i]
  if (!kept) return
  orgView++ // Asked for another person meanwhile, the last one does not open.
  const mayAsk = orgMayAsk()
  let people = []
  orgError('leavers-error', '')
  if (isNew) {
    const r = await orgRequest('GET', '/team/members')
    if (!mayAsk()) return
    if (!r.ok || !Array.isArray(r.data.members)) return orgError('leavers-error', t('leavers.noPeople'))
    // Whoever makes the locker is in it, so they are not a choice.
    const me = settingsMe && settingsMe.userId
    people = r.data.members.filter((m) => !m.suspended && m.userId !== me).map((m) => ({ id: m.userId, name: teamMemberLabel(m) }))
  }
  leaverShare = { id: kept.id, name: personName(kept), i, isNew, people }
  orgAt('leaver-share-title').textContent = isNew ? t('leavers.newTitle', leaverShare) : t('leavers.intoTitle', leaverShare)
  orgAt('leaver-name-row').hidden = orgAt('leaver-people').hidden = !isNew
  orgAt('leaver-to-row').hidden = isNew
  orgAt('leaver-name').value = ''
  orgAt('leaver-to').innerHTML = isNew ? '' : lockerOptions(lockersToFill(''))
  orgAt('leaver-to').value = ''
  orgAt('leaver-people-list').innerHTML = people.map((p, n) => pickRow(`leaver-pick-${n}`, p.name, false)).join('')
  changeLeaverShare()
  renderLeavers()
  orgAt('leaver-share-title').focus()
}

/** Also when the page is left (organization.js). */
function closeLeaverShare() {
  orgView++
  leaverShare = null
  orgAt('leaver-name').value = ''
  orgAt('leaver-to').innerHTML = orgAt('leaver-people-list').innerHTML = ''
  changeLeaverShare()
  renderLeavers()
}

function cancelLeaverShare() {
  const i = leaverShare && leaverShare.i
  closeLeaverShare()
  orgAt(`leaver-row-${i}`)?.focus()
}

/** Something else was chosen: what was said about the last choice is gone, and with it the way to share. */
function changeLeaverShare() {
  leaverAsked++
  leaverSeen = null
  orgAt('leaver-preview').innerHTML = ''
  orgAt('leaver-go').textContent = t('merge.check')
  orgAt('leaver-go').disabled = false
  orgError('leaver-error', '')
}

function leaverPreviewHtml(p, to) {
  const { trash, skills } = p.stays
  const stays = [trash ? tPlural('leavers.staysTrash', trash) : '', skills ? tPlural('leavers.staysSkills', skills) : '', t('leavers.staysOld'), t('leavers.staysKeys')]
  return [
    `<h3 class="org-sub" id="leaver-preview-title" tabindex="-1">${escHtml(t('merge.previewTitle', { from: leaverShare.name, to }))}</h3>`,
    factList([tPlural('merge.notes', p.notes), retentionFact(p, to)]),
    factPart(t('leavers.readTitle'), p.will_read.map(readerName)),
    factPart(t('leavers.staysTitle'), stays.filter(Boolean)),
    `<p class="digest-note org-end">${escHtml(t('leavers.undoUntil', { date: moveDate(Date.now() + p.undo_days * ORG_DAY) }))}</p>`,
  ].join('')
}

/** The one button: first it asks what would happen, then it shares exactly that. */
async function submitLeaverShare() {
  if (!leaverShare || orgAt('leaver-go').disabled) return
  if (leaverSeen) return startLeaverShare(leaverSeen)
  const { id, isNew } = leaverShare
  const name = orgAt('leaver-name').value.trim()
  const to = orgAt('leaver-to').value
  const people = leaverShare.people.filter((_, n) => orgAt(`leaver-pick-${n}`).checked).map((p) => p.id)
  if (isNew ? !name : !to) {
    orgError('leaver-error', isNew ? t('leavers.nameFirst') : t('lockers.choose'))
    return orgAt(isNew ? 'leaver-name' : 'leaver-to').focus()
  }
  orgError('leaver-error', '')
  const asked = ++leaverAsked
  orgAt('leaver-go').disabled = true
  const r = await orgRequest('GET', `/leavers/preview?${new URLSearchParams(isNew ? { id, people: people.join(',') } : { id, to })}`)
  if (asked !== leaverAsked) return
  orgAt('leaver-go').disabled = false
  if (!r.ok) {
    orgError('leaver-error', moveRefusal(r, t('legalHold.keptLocker')))
    return orgFocus('leaver-go')
  }
  leaverSeen = { data: r.data, body: isNew ? { id, name, people } : { id, to, seen: r.data.seen } }
  const place = isNew ? name : placeName(r.data.to)
  orgAt('leaver-preview').innerHTML = leaverPreviewHtml(r.data, place)
  orgAt('leaver-go').textContent = t('leavers.do', { to: place })
  // Not on the button: a second Enter would share what nobody read.
  orgAt('leaver-preview-title').focus()
}

async function startLeaverShare(seen) {
  const person = orgPerson
  const view = orgView
  orgAt('leaver-go').disabled = true
  const r = await orgRequest('POST', '/leavers/share', seen.body)
  if (person !== orgPerson) return
  const here = view === orgView && leaverSeen === seen
  if (here) orgAt('leaver-go').disabled = false
  if (!r.ok) {
    const said = moveRefusal(r, t('legalHold.keptLocker'))
    if (!here) return showToast(said)
    if (r.data.code === 'changed') changeLeaverShare()
    orgError('leaver-error', said)
    return orgFocus('leaver-go')
  }
  if (here) {
    closeLeaverShare()
    moveFocus('/leavers')
  }
  const going = runMove('/leavers', { ...r.data, state: 'moving' }, r)
  void loadTeams()
  void loadLeavers()
  await going
}

// ── Bringing back, and deleting ───────────────────────────────────────────

/** `id` is the person. The two bodies differ in what they find in My Locker. */
function decideLeaver(id, way, words) {
  const person = orgPerson
  openDangerConfirm({
    ...words,
    onConfirm: async (_checked, done) => {
      const r = await orgRequest('POST', `/leavers/${way}`, { id })
      if (person === orgPerson) await loadLeavers()
      done()
      if (person !== orgPerson) return
      orgAt('org-title-leavers').focus()
      showToast(r.ok ? (way === 'return' ? t('leavers.returned') : t('leavers.deleted')) : moveRefusal(r, t('legalHold.keptLocker')))
    },
  })
}

function returnLeaver(i) {
  const kept = leavers && leavers.kept[i]
  if (!kept) return
  const name = personName(kept)
  decideLeaver(kept.id, 'return', { title: t('leavers.returnTitle', { name }), body: t('leavers.returnBody'), confirmLabel: t('leavers.return'), tone: 'primary' })
}

function returnSharedLeaver(i) {
  const m = moveList('/leavers')[i]
  if (!m) return
  const name = personName(m.person)
  decideLeaver(m.person.id, 'return', { title: t('leavers.returnTitle', { name }), body: t('leavers.returnSharedBody', { to: placeName(m.to) }), confirmLabel: t('leavers.return'), tone: 'primary' })
}

function deleteLeaver(i) {
  const kept = leavers && leavers.kept[i]
  if (!kept) return
  decideLeaver(kept.id, 'delete', { title: t('leavers.deleteTitle', { name: personName(kept) }), body: tPlural('leavers.deleteBody', kept.notes), confirmLabel: t('leavers.delete') })
}

function forgetLeavers() {
  leavers = null
  leaversFailed = false
  closeLeaverShare()
}
