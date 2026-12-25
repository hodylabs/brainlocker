// ── Settings, Lockers ─────────────────────────────────────────────────────
//
// Everything about sharing in one place: which lockers are open, who can open
// each, and where this person's new memories go. teams.js owns the lists and
// the names; this file draws the list and is the only caller of the two
// switches, so a locker is never closed without the question that says what is
// inside. A line opens the locker's own page: team-admin.js.

/** What a change here did, said until the next one or until Settings is opened again. */
let lockerNotice = ''
/** Held while a switch is being asked about or sent, so two cannot cross. */
let lockerSwitchBusy = false
/** Whether a long list is shown whole. */
let lockersAll = false
/** This many lines, and a button for the rest: what comes after the list must stay easy to find. */
const LOCKERS_SHOWN = 8

const LOCKER_ICON = '<svg class="locker-icon" viewBox="0 0 20 28" aria-hidden="true"><path fill-rule="evenodd" d="M0 0H20V28H0zM4 4V6H16V4zM4 8V10H16V8zM4 15V21H7V15z"/></svg>'

function switchedLockerName(which) {
  return which === 'company' ? companyLockerName() : teamLockersName()
}

function lockerRow(name, note, control, { on = true, sub = false } = {}) {
  return `<div class="locker-row${sub ? ' locker-row--sub' : ''}${on ? '' : ' locker-row--off'}">${sub ? '' : LOCKER_ICON}<div class="locker-about"><b>${escHtml(name)}</b><small>${escHtml(note)}</small></div>${control}</div>`
}

function lockerSwitchHtml(which) {
  const { on, canChange } = lockers.switches[which]
  return `<label class="sb-switch"><input type="checkbox" class="sb-switch-input" id="locker-switch-${which}" aria-label="${escHtml(switchedLockerName(which))}"${on ? ' checked' : ''}${canChange && !lockerSwitchBusy ? '' : ' disabled'} data-onchange="switchLocker('${which}', this.checked)" /><span class="sb-switch-track"><span class="sb-switch-knob"></span></span></label>`
}

const lockerLine = (id, name, state, on) => pageLine({ id: `locker-open-${id}`, mark: on ? LOCKER_ICON : LOCKER_ICON.replace('locker-icon', 'locker-icon locker-icon--off'), name, state, run: `openTeamPane('${escAttr(id)}')` })

/** The Company Locker's switch, on its own page. */
function companySwitchRow() {
  if (!lockers) return ''
  const { on } = lockers.switches.company
  const root = lockers.lockers.find((x) => x.kind === 'company')
  // Its title says how many people it has.
  const everyone = !root || root.people < 2 ? t('lockers.everyoneYouAdd') : ''
  return lockerRow(companyLockerName(), [everyone, on ? '' : t('lockers.offKept')].filter(Boolean).join('. '), lockerSwitchHtml('company'), { on })
}

function lockerRowsHtml() {
  const { teams, company } = lockers.switches
  const root = companyTeam()
  return [
    lockerRow(t('lockers.mine'), leaversOn() ? t('leavers.mineNote') : t('lockers.mineNote'), ''),
    lockerLine(root ? root.id : 'company', companyLockerName(), !company.on ? t('lockers.off') : root ? teamPeople(root.id) : '', company.on),
    lockerRow(teamLockersName(), teams.on ? t(`lockers.teamsNote${familyWords() ? 'Family' : 'Work'}`) : t('lockers.offKept'), lockerSwitchHtml('teams'), { on: teams.on }),
  ].join('')
}

/** The Team Lockers this person is in, closed ones too: their people can still be managed. */
function teamLockerLines() {
  const all = teamWorkspaces.filter((x) => !isCompanyTeam(x.id))
  const found = findAmong('locker-find', all, (x) => teamName(x.id))
  const whole = lockersAll || found.length < all.length || all.length <= LOCKERS_SHOWN + 1
  const lines = (whole ? found : found.slice(0, LOCKERS_SHOWN)).map((x) => lockerLine(x.id, teamLabel(x.id), lockerIsOff(x.id) ? t('lockers.offNote', { people: teamPeople(x.id) }) : teamPeople(x.id), !lockerIsOff(x.id)))
  if (all.length && !found.length) lines.push(nothingFound())
  const buttons = [
    whole ? '' : `<button type="button" class="digest-btn" id="locker-all" data-onclick="showAllLockers()">${escHtml(tPlural('lockers.showAll', all.length))}</button>`,
    // An admin makes new ones. With these lockers off it asks about turning them on first.
    teamView === 'admin' ? `<button type="button" class="digest-btn" id="locker-new" data-onclick="startNewLocker()"><i class="ti ti-plus" aria-hidden="true"></i> ${escHtml(t(`lockers.new${familyWords() ? 'Family' : 'Work'}`))}</button>` : '',
  ].filter(Boolean)
  return `<div class="locker-lines">${lines.join('')}</div>${buttons.length ? `<div class="team-actions-row locker-more">${buttons.join('')}</div>` : ''}`
}

function showAllLockers() {
  lockersAll = true
  renderLockerSettings()
  // The first of those that were not there.
  const first = teamWorkspaces.filter((x) => !isCompanyTeam(x.id))[LOCKERS_SHOWN]
  if (first) document.getElementById(`locker-open-${first.id}`)?.focus()
}

/** The section, drawn again after each read of the lists. Controls keep their IDs, so the focus can go back to the one that had it. */
function renderLockerSettings() {
  const box = document.getElementById('settings-lockers')
  if (!box) return
  const focused = document.activeElement && document.activeElement.id
  renderLockerPage()
  const at = (id) => document.getElementById(id)
  const unknown = lockersUnread || teamsUnread
  at('settings-lockers-failed').hidden = !unknown
  at('settings-locker-choices').hidden = !lockers
  // Only when it changes: writing the same words again would announce them again.
  if (at('settings-locker-status').textContent !== lockerNotice) at('settings-locker-status').textContent = lockerNotice
  renderAllLockersLine()
  if (!lockers) {
    box.innerHTML = unknown ? '' : `<p class="digest-note">${escHtml(t('integrations.loading'))}</p>`
    at('settings-lockers-teams').innerHTML = ''
    return
  }
  box.innerHTML = lockerRowsHtml()
  at('settings-lockers-teams').innerHTML = teamLockerLines()

  const back = lockers.newGoesTo.fellBackFrom
  at('settings-locker-default-note').textContent = back
    ? t('lockers.fellBack', { locker: placeName(back) })
    : t(`lockers.${!defaultLocker() ? 'defaultNone' : lockers.newGoesTo.setBy === 'admin' ? 'defaultByAdmin' : 'defaultNote'}`)
  fillLockerMenu(at('settings-locker-default'), { ids: saveLockers(), selected: lockerValue(defaultLocker()) })
  const admin = lockers.switches.company.canChange
  renderLockerWords()
  at('settings-lockers-admin').hidden = admin

  const again = /^(all-)?locker-/.test(focused || '') && at(focused)
  if (again) again.focus()
}

/** "Used by": a menu for the owner, the same as text for another admin. Drawn again when Settings knows who this is. */
function renderLockerWords() {
  const row = document.getElementById('settings-locker-words-row')
  if (!row || !lockers) return
  const at = (part) => document.getElementById(`settings-locker-words${part}`)
  const owner = settingsIsOwner()
  const note = owner || settingsStatusState === 'pending' ? '' : settingsMe ? t('settingsPage.ownerChange') : t('settingsPage.ownerUnknown')
  row.hidden = !lockers.switches.company.canChange
  at('-unsaid').hidden = !lockers.unsaid
  at('').value = lockers.unsaid ? '' : lockers.words
  at('-wrap').hidden = !owner
  at('-value').hidden = owner
  at('-value').textContent = lockers.unsaid ? t('lockers.wordsUnsaid') : lockers.words === 'family' ? t('lockers.wordsFamily') : t('lockers.wordsWork')
  // For the owner alone: anybody else, a child too, is not told that there is something to end.
  at('-ends').hidden = !owner || lockers.words !== 'family'
  at('-owner').hidden = !note
  at('-owner').textContent = note
}

/** Opening the section: what is on screen is what the Worker says now. */
function openLockerSettings() {
  lockerNotice = ''
  lockersAll = false
  renderLockerSettings()
  // Only for who runs a locker: nobody else has merged one.
  void loadAllLockers()
  return loadTeams().then(() => teamWorkspaces.some(ownsTeam) && loadMerges())
}

/** Ask the Worker again whether anything is shared at all, then for both lists. */
async function rereadLockers() {
  await checkVectorize()
  await atMost(teamsRead || loadTeams())
}

// ── All shared lockers, for the owner ─────────────────────────────────────

/** Every shared locker here, also those the owner is not in. Null for anybody else, and while a Worker does not know of it. */
let allLockers = null
/** The Worker lists them only for an owner signed in as a person, not with a token. */
let allLockersSignIn = false
let allLockersAsked = 0
/** Raised when the page passes to somebody else. */
let allLockersViewer = 0

async function loadAllLockers() {
  const asked = ++allLockersAsked
  await settingsStatusLoaded
  const owner = settingsIsOwner()
  const r = owner ? await atMost(projectsRequest('GET', '/team/lockers/all').catch(() => null)) : null
  if (asked !== allLockersAsked) return
  // No answer this time: what was read before stays.
  if (owner && allLockers && (!r || r.status >= 500)) return
  allLockersSignIn = !!r && r.data.code === 'sign_in_first'
  allLockers = r && r.ok && Array.isArray(r.data.lockers) ? r.data.lockers : allLockersSignIn ? [] : null
  renderLockerSettings()
}

function forgetAllLockers() {
  allLockersViewer++
  allLockersAsked++
  allLockers = null
}

/** In a family "Shared Lockers" are the ones beside the Family Locker, and this list has both. */
const allLockersName = () => (familyWords() ? t('lockers.allFamily') : t('lockers.all'))
const sharedLockerName = (x) => (x.root ? companyLockerName() : x.name)

function renderAllLockersLine() {
  document.getElementById('settings-lockers-all').innerHTML = !allLockers ? '' : pageLine({ id: 'locker-open-all', mark: LOCKER_ICON, name: allLockersName(), state: allLockersSignIn ? '' : String(allLockers.length), run: "openTeamPane('all')" })
}

/** One the owner is in opens its page. Any other says who runs it, and can be joined unless it is off or busy. */
function sharedLockerLine(x, i) {
  const name = sharedLockerName(x)
  const about = [tPlural('teams.people', x.people), x.owners.length ? t('lockers.runBy', { names: x.owners.join(', ') }) : t('lockers.runByNobody')].join(' · ')
  const said = `<span class="integration-category-name">${escHtml(name)}<small>${escHtml(about)}</small></span>`
  if (teamById(x.id)) return `<button type="button" class="integration-category-row page-line" id="all-locker-${i}" data-onclick="openFromAllLockers('${escAttr(x.id)}')">${said}<i class="ti ti-chevron-right integration-category-chevron" aria-hidden="true"></i></button>`
  const why = x.busy === 'merging' ? t('lockers.busyMerging') : x.busy ? t('lockers.busyDeleting') : x.closed ? t('lockers.off') : ''
  return `<div class="integration-category-row page-line page-line--still">${said}${why
    ? `<span class="integration-category-summary">${escHtml(why)}</span>`
    : `<button type="button" class="digest-btn" id="all-locker-${i}" aria-label="${escHtml(t('lockers.joinNamed', { locker: name }))}" data-onclick="askJoinLocker(${i})">${escHtml(t('lockers.join'))}</button>`}</div>`
}

function renderAllLockers() {
  document.getElementById('team-all-title').textContent = allLockersName()
  const found = findAmong('all-lockers-find', allLockers, (x) => [sharedLockerName(x), ...x.owners].join(' '))
  document.getElementById('all-lockers-list').innerHTML = allLockersSignIn
    ? `<p class="digest-note">${escHtml(t('person.errSignIn'))}</p>`
    : found.length ? found.map((x) => sharedLockerLine(x, allLockers.indexOf(x))).join('') : nothingFound()
}

function openFromAllLockers(id) {
  openTeamPane(id)
  lockerFromAll = true
  renderLockerPage()
}

/** The Worker's codes in the person's language. Without one, its own words. */
function joinRefusal(r) {
  const code = r && r.data.code
  if (code === 'sign_in_first') return t('person.errSignIn')
  if (code === 'not_found') return t('lockers.errJoinGone')
  if (code === 'personal_locker' || code === 'child_locker') return t('lockers.errJoinPrivate')
  if (code === 'locker_closed') return t('lockers.errJoinOff')
  if (code === 'team_busy') return t('lockers.errJoinBusy')
  if (code === 'too_many_lockers') return t('lockers.errJoinMany')
  if (code === 'changed') return t('lockers.errJoinChanged')
  return (r && r.data.error) || t('team.actionFailed')
}

function askJoinLocker(i) {
  const { id } = allLockers[i]
  const name = sharedLockerName(allLockers[i])
  openDangerConfirm({
    title: t('lockers.joinTitle', { locker: name }),
    body: `${t('lockers.joinBody')}\n\n${t('lockers.joinTold')}`,
    confirmLabel: t('lockers.join'),
    tone: 'primary',
    onConfirm: async (_checked, done) => {
      const viewer = allLockersViewer
      const r = await postTeam('/team/lockers/join', { id }).catch(() => null)
      if (viewer !== allLockersViewer) return
      done()
      // Either way: a refusal often means that somebody changed the locker first.
      await Promise.all([atMost(loadTeams()), loadAllLockers()])
      if (viewer !== allLockersViewer) return
      if (!r || !r.ok || !r.data.ok) {
        showToast(joinRefusal(r))
        document.getElementById(`all-locker-${i}`)?.focus()
        return
      }
      showToast(t('lockers.joined', { locker: name }))
      if (teamPicked === 'all' && teamById(id)) {
        openFromAllLockers(id)
        syncBack() // Opened after an answer, not by the tap.
      }
      // What is in it is theirs to see from now on.
      if (typeof refreshAll === 'function') refreshAll()
    },
  })
}

// ── The switches ──────────────────────────────────────────────────────────

/** What is inside, before it closes, one fact a line. */
function closingText(which, inside) {
  const name = switchedLockerName(which)
  const several = which === 'teams' && inside.lockers.length > 0
  // Lockers this admin is not in close too. The Worker counts them and does not name them.
  const unnamed = inside.memories - inside.lockers.reduce((sum, x) => sum + x.memories, 0)
  return [
    tPlural('lockers.closingKept', inside.memories),
    ...(several ? inside.lockers.map((x) => `${x.name}: ${tPlural('lockers.memories', x.memories)}, ${tPlural('teams.people', x.people)}`) : []),
    ...(unnamed > 0 ? [tPlural('lockers.closingUnnamed', unnamed)] : []),
    '',
    t('lockers.closingNothing'),
    t('lockers.closingKeys'),
    ...(inside.integrations.length ? [t('lockers.closingApps', { apps: inside.integrations.join(', ') })] : []),
    ...(inside.waiting ? [tPlural('lockers.closingWaiting', inside.waiting)] : []),
    ...(inside.defaults ? [tPlural('lockers.closingDefaults', inside.defaults)] : []),
    '',
    t('lockers.closingBack'),
  ].join('\n')
}

/**
 * Open or close one kind of locker. Closing first reads what is inside and
 * asks. The switch goes back to what the Worker says on every way out.
 * Resolves to whether it was changed.
 */
async function switchLocker(which, on) {
  if (lockerSwitchBusy) return false
  const mayAsk = orgMayAsk()
  lockerSwitchBusy = true
  let changed = false
  try {
    if (on) changed = await sendLockerSwitch(which, true, '')
    else {
      const inside = await readClosing(which)
      if (inside && mayAsk()) changed = await askToClose(which, inside)
    }
  } finally {
    lockerSwitchBusy = false
    const input = document.getElementById(`locker-switch-${which}`)
    const lost = !document.activeElement || document.activeElement === document.body || document.activeElement === input
    renderLockerSettings()
    const again = document.getElementById(`locker-switch-${which}`)
    if (lost && again) again.focus()
  }
  return changed
}

/** Null when it could not be read. Then nothing is closed: they would not know what is inside. */
async function readClosing(which) {
  const same = orgSamePerson()
  try {
    const res = await fetch(`${WORKER_URL}/lockers/closing?which=${encodeURIComponent(which)}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json()
    if (!res.ok || !data.ok) throw new Error(data.error)
    return data
  } catch {
    if (same()) showToast(t('lockers.closingFailed', { locker: switchedLockerName(which) }))
    return null
  }
}

function askToClose(which, inside) {
  return new Promise((resolve) => {
    let sent = false
    openDangerConfirm({
      title: t('lockers.closeTitle', { locker: switchedLockerName(which) }),
      body: closingText(which, inside),
      confirmLabel: t('lockers.close'),
      onConfirm: async (_checked, done) => {
        sent = true
        const ok = await sendLockerSwitch(which, false, tPlural('lockers.offNotice', inside.memories, { locker: switchedLockerName(which) }))
        done()
        resolve(ok)
      },
      onClose: () => {
        if (!sent) resolve(false)
      },
    })
  })
}

async function sendLockerSwitch(which, on, notice) {
  const same = orgSamePerson()
  try {
    const r = await postTeam('/lockers/switch', { which, on })
    if (!r.ok || !r.data.ok) throw new Error(r.data.error || t('team.actionFailed'))
  } catch (e) {
    if (same()) showToast(e.message || t('team.actionFailed'))
    return false
  }
  if (!same()) return false
  lockerNotice = on ? t('lockers.onNotice', { locker: switchedLockerName(which) }) : notice
  await rereadLockers()
  if (!same()) return false
  if (!settingsIsOpen()) showToast(lockerNotice)
  return true
}

// ── The other choices ─────────────────────────────────────────────────────

async function setDefaultLocker(select) {
  const pick = layerChoice(select.value)
  const same = orgSamePerson()
  select.disabled = true
  try {
    const r = await postTeam('/lockers/default', { id: pick.team || pick.layer })
    if (!r.ok || !r.data.ok) throw new Error(r.data.error || t('team.actionFailed'))
    if (same()) lockerNotice = t('lockers.defaultSaved', { locker: lockerName(pick.team || pick.layer) })
  } catch (e) {
    if (same()) showToast(e.message || t('team.actionFailed'))
  }
  // Either way: a refusal puts the menu back on the stored choice.
  await atMost(loadTeams())
  renderLockerSettings()
  select.disabled = false
  select.focus()
}

/** A company ends Family Controls, so somebody who is a parent or a child, or asked to be one, is worth a question first. */
async function setLockerWords(select) {
  const { value } = select
  const [same, mayAsk] = [orgSamePerson(), orgMayAsk()]
  select.disabled = true
  if (value !== 'family' && familyWords()) {
    const r = await familyRequest('GET', '/family')
    select.disabled = false
    if (!same()) return
    if (!mayAsk()) return renderLockerSettings() // They went on: nothing is changed, and the menu says so.
    // Not known, for an owner here with a token too: then it is asked as well.
    if (!r.ok || (r.data.people || []).some((p) => p.kind)) {
      select.value = 'family'
      select.focus() // Lost while it was disabled, and where the sheet goes back to.
      return openDangerConfirm({
        title: t('lockers.endsTitle'),
        body: t('lockers.endsBody'),
        confirmLabel: t('lockers.endsDo'),
        onConfirm: async (_checked, done) => {
          select.value = value
          await saveLockerWords(select)
          done()
        },
      })
    }
  }
  select.value = value // The list may have been drawn again meanwhile, with what is saved now.
  return saveLockerWords(select)
}

async function saveLockerWords(select, erase) {
  const [same, mayAsk] = [orgSamePerson(), orgMayAsk()]
  select.disabled = true
  const { value } = select
  const saved = await setTeamConfigValue('settings-locker-words', 'LOCKER_WORDS', value, (v) => (v === 'family' ? 'family' : 'work'), erase ? { erase } : {})
  if (saved === true && same()) {
    if (typeof loadLicense === 'function' && teamIsAdmin === true) void loadLicense()
    await atMost(loadTeams())
  }
  select.disabled = false
  if (!same()) return
  if (saved === true) lockerNotice = t('lockers.wordsSaved')
  renderLockerSettings()
  select.focus()
  // A family has no use for the My Locker of somebody who was removed, so what waits would be deleted.
  if (saved.waiting && !mayAsk()) showToast(t('leavers.errWaiting'))
  else if (saved.waiting) {
    askToErase(t('leavers.familyTitle'), t('leavers.familyDo'), saved.waiting, (seen) => {
      select.value = value
      return saveLockerWords(select, seen)
    })
  }
}

// ── New lockers ──────────────────────────────────────────────────────────

/** The form, or the question whether to open these lockers first: a new one could not be used while they are off. */
function startNewLocker() {
  const { on, canChange } = lockers ? lockers.switches.teams : { on: true, canChange: true }
  if (on) return openTeamPane('create')
  const name = teamLockersName()
  if (!canChange) return showToast(t('lockers.offAskAdmin', { locker: name }))
  openDangerConfirm({
    title: t('lockers.offTitle', { locker: name }),
    body: t('lockers.offBody'),
    confirmLabel: t('lockers.turnOn'),
    tone: 'primary',
    onConfirm: async (_checked, done) => {
      const ok = await switchLocker('teams', true)
      done()
      if (ok) openTeamPane('create')
    },
  })
}

/** On the People screen, once there is a second person: the locker they would all share is closed, and nothing opens it by itself. */
function renderLockerOffNotice() {
  const row = document.getElementById('team-locker-off')
  if (!row) return
  if (personOpen) {
    row.style.display = 'none'
    return
  }
  const people = teamMembers.filter((m) => !m.suspended).length
  const off = people > 1 && !!lockers && !lockers.switches.company.on
  row.style.display = off ? '' : 'none'
  if (!off) return
  const name = companyLockerName()
  document.getElementById('team-locker-off-title').textContent = t('lockers.offTitle', { locker: name })
  document.getElementById('team-locker-off-text').textContent = t(`lockers.${lockers.switches.teams.on ? 'offSomeShare' : 'offNobodyShares'}`)
  const open = document.getElementById('team-locker-off-open')
  open.textContent = t('lockers.turnOnNamed', { locker: name })
  open.style.display = lockers.switches.company.canChange ? '' : 'none'
}

async function openCompanyLocker() {
  const btn = document.getElementById('team-locker-off-open')
  btn.disabled = true
  const ok = await switchLocker('company', true)
  btn.disabled = false
  // The notice, and the button with it, is gone now.
  const title = document.getElementById('team-page-title')
  if (ok && title) title.focus()
}
