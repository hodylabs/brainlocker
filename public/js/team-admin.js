// ── A locker's page ───────────────────────────────────────────────────────
//
// Settings, Lockers, one locker: its people and their roles, who can add, its
// name, its notices, merging, leaving and deleting. The list in lockers.js and a
// person's page (people.js) both open this one. In the code a shared locker is a team.
//
// Nothing here edits the list itself. After each request the list is read
// again through loadTeams(), so the screen, the menus and the cards all show
// what the Worker says now, also when someone else changed it meanwhile.

/** What is open: a locker's ID, 'create', 'company' while this person is not in that one, or '' for the list. */
let teamPicked = ''
/** Which of its pages: see LOCKER_PARTS. */
let teamPart = 'main'
/** Opened from the page with all shared lockers: the way back goes there. */
let lockerFromAll = false
/** The locker opened last, which is where "Add person" starts. '' until one is opened. */
let teamOpenedLast = ''
/** Whether the last read of the people on their teams failed. */
let teamPeopleUnread = false

/** The pages of one locker, each with the title that takes the focus. */
const LOCKER_PARTS = { main: 'team-one-title', people: 'team-one-people-title', name: 'team-one-name-title', hooks: 'team-hooks-title' }

/** The sharing modes an owner can choose. 'approval' can be picked only where someone could approve (teamApprovalsPossible). */
const TEAM_MODES = ['open', 'restricted', 'approval']
const TEAM_PERSON_ROLES = ['member', 'contributor', 'approver', 'owner']

const ownsTeam = (team) => !!team && team.role === 'owner'

/** Whether adding a person asks which locker they join: with several, or when somebody here is not in the only one. */
function asksForLocker() {
  if (teamWorkspaces.length !== 1) return teamWorkspaces.length > 1
  return teamMembers.some((m) => !m.suspended && Array.isArray(m.teamIds) && !m.teamIds.includes(teamWorkspaces[0].id))
}

/** Whether the Worker says a team's locker is closed. False while it has not said. */
function lockerIsOff(id) {
  return (lockerById(id) || {}).open === false
}

function showTeamPart(id, on) {
  const el = document.getElementById(id)
  if (el) el.style.display = on ? '' : 'none'
}

function teamModeText(mode) {
  if (mode === 'open') return { label: t('teamAdmin.modeOpen'), hint: t('teamAdmin.modeOpenHint') }
  if (mode === 'approval') return { label: t('teamAdmin.modeApproval'), hint: t('teamAdmin.modeApprovalHint') }
  return { label: t('teamAdmin.modeRestricted'), hint: t('teamAdmin.modeRestrictedHint') }
}

function teamRoleText(role) {
  if (role === 'owner') return { label: t('teamAdmin.roleOwner'), hint: t('teamAdmin.roleOwnerHint') }
  if (role === 'approver') return { label: t('teamAdmin.roleApprover'), hint: t('teamAdmin.roleApproverHint') }
  if (role === 'contributor') return { label: t('teamAdmin.roleContributor'), hint: t('teamAdmin.roleContributorHint') }
  return { label: t('teamAdmin.roleMember'), hint: t('teamAdmin.roleMemberHint') }
}

// ── Drawing ───────────────────────────────────────────────────────────────

/** The list, one locker or the merge page (moves.js): one of the three. */
function showLockerView() {
  const at = (id) => document.getElementById(id)
  at('teams-list').hidden = !!mergeFrom || !!teamPicked
  at('teams-locker').hidden = !!mergeFrom || !teamPicked
  at('teams-page').hidden = !mergeFrom
}

/** The open page, again after each read of the lists (renderLockerSettings in lockers.js). */
function renderLockerPage() {
  const at = (id) => document.getElementById(id)
  if (teamPicked === 'company' && companyTeam()) teamPicked = companyTeam().id
  const team = teamById(teamPicked)
  const creating = teamPicked === 'create'
  const all = teamPicked === 'all' && !!allLockers
  if (teamPicked && !team && !creating && !all && teamPicked !== 'company') teamPicked = ''
  // Its pages are for who runs it, also when that has just ended.
  if (!team || !ownsTeam(team)) teamPart = 'main'
  showLockerView()
  if (!teamPicked) return
  showTeamPart('team-create-view', creating)
  showTeamPart('team-one', !creating && !all)
  at('team-all-view').hidden = !all
  at('team-back-name').textContent = teamPart === 'main' ? (lockerFromAll ? allLockersName() : t('settingsPage.teams')) : teamLabel(teamPicked)
  if (all) return renderAllLockers()
  if (creating) {
    at('team-create-title').textContent = t(`lockers.new${familyWords() ? 'Family' : 'Work'}`)
    return
  }
  for (const part of Object.keys(LOCKER_PARTS)) at(`team-part-${part}`).hidden = part !== teamPart
  at('team-one-switch').innerHTML = !team || isCompanyTeam(team.id) ? companySwitchRow() : ''
  if (team) return renderTeamOne(team)
  // The company's, and this admin is not in it: there is only its switch.
  at('team-one-title').textContent = companyLockerName()
  for (const id of ['team-one-sub', 'team-one-visits', 'team-one-mode-hint', 'team-one-role']) at(id).textContent = ''
  at('team-one-lines').innerHTML = ''
  for (const id of ['team-one-settings', 'team-one-end']) showTeamPart(id, false)
}

/** Also the retry, when the first one failed. */
async function readTeamPeople() {
  teamsWithPeople = true
  teamPeopleUnread = false
  teamPeopleUnread = !(await atMost(loadTeams()))
  if (teamPeopleUnread) renderLockerPage()
}

/** Which locker somebody new joins. Never guessed: a choice, the locker opened last, or the only one. */
function renderTeamAddTeams(start) {
  const pick = document.getElementById('team-add-team')
  const want = start === undefined ? pick.value || teamOpenedLast : start
  pick.innerHTML =
    `<option value="">${escHtml(t('teams.choose'))}</option>` +
    teamWorkspaces.map((x) => `<option value="${escAttr(x.id)}">${escHtml(teamLabel(x.id))}</option>`).join('')
  pick.value = teamById(want) ? want : teamWorkspaces.length === 1 ? teamWorkspaces[0].id : ''
  renderTeamAddNote()
}

function renderTeamAddNote() {
  const team = teamLabel(document.getElementById('team-add-team').value)
  document.getElementById('team-add-note').textContent = team ? t('teamAdmin.newMemberTeam', { team }) : t('teamAdmin.newMemberNoTeam')
}

/** What an owner opens from a locker's page. Drawn again when its webhooks are known (team-notices.js). */
function renderLockerLines(team) {
  const company = isCompanyTeam(team.id)
  const { hooks, failures } = teamNotices.team === team.id ? teamNotices : { hooks: null, failures: [] }
  const part = (id, icon, name, state, warn = false) => pageLine({ id: `team-line-${id}`, mark: `<i class="ti ${icon}" aria-hidden="true"></i>`, name, state, warn, run: `openTeamPane('${escAttr(team.id)}', '${id}')` })
  document.getElementById('team-one-lines').innerHTML = !ownsTeam(team) ? '' : [
    part('people', 'ti-users', t('teamAdmin.people'), String(team.memberCount)),
    part('name', 'ti-pencil', company ? t('team.orgNameLabel') : t('team.nameLabel'), team.name || ''),
    part('hooks', 'ti-bell', t('teamNotices.line'), failures.length ? t('teamNotices.lineFailed') : hooks ? (hooks.length ? String(hooks.length) : t('teamNotices.lineNone')) : '', failures.length > 0),
    mergeLine(team),
  ].join('')
}

function renderTeamOne(team) {
  const at = (id) => document.getElementById(id)
  const owner = ownsTeam(team)
  if (owner && !teamsWithPeople) readTeamPeople()
  if (typeof renderTeamNotices === 'function') renderTeamNotices(team)
  renderLockerLines(team)
  const company = isCompanyTeam(team.id)
  at('team-one-title').textContent = teamLabel(team.id)
  // The company's own name stands at the top of the page; its locker is called by its kind.
  const own = company && companyTeamName(team) !== teamName(team.id) ? `${companyTeamName(team)}, ` : ''
  at('team-one-sub').textContent = `${own}${lockerIsOff(team.id) ? `${teamPeople(team.id)}. ${t('lockers.offHere')}` : teamPeople(team.id)}`

  showTeamPart('team-one-settings', owner)
  showTeamPart('team-one-end', true)
  showTeamPart('team-delete-btn', owner && !company)
  const mode = teamModeText(team.mode)
  at('team-one-mode-hint').textContent = owner ? mode.hint : `${t('teamAdmin.modeLabel')}: ${mode.label}. ${mode.hint}`
  const mine = teamRoleText(team.role)
  const visits = (team.ownerVisits || []).map((v) => `<p class="digest-note">${escHtml(ownerVisit(v))}</p>`)
  at('team-one-visits').innerHTML = visits.slice(0, 2).join('') + (visits.length > 2 ? `<details class="settings-details"><summary>${escHtml(t('lockers.visitsBefore'))}</summary>${visits.slice(2).join('')}</details>` : '')
  at('team-one-role').textContent = owner ? '' : `${t('teamAdmin.yourRole')}: ${mine.label}. ${mine.hint}`

  // Another locker, or this one renamed: then the field starts again. Otherwise it may hold half a name.
  const name = at('team-one-name')
  const shown = `${team.id} ${team.name}`
  const moved = name.dataset.shown === undefined || !name.dataset.shown.startsWith(`${team.id} `)
  if (name.dataset.shown !== shown) name.value = team.name || ''
  name.dataset.shown = shown
  at('team-one-name-title').textContent = company ? t('team.orgNameLabel') : t('team.nameLabel')
  at('team-one-name-note').textContent = company ? t('team.nameHint') : ''
  if (moved) {
    for (const id of ['team-one-name-error', 'team-one-add-error']) at(id).textContent = ''
    for (const id of ['team-one-email', 'team-one-person', 'team-one-find']) at(id).value = ''
    showLockerAdd(false)
  }
  if (!owner) return

  const modes = TEAM_MODES.includes(team.mode) ? TEAM_MODES : [...TEAM_MODES, team.mode]
  at('team-one-mode').innerHTML = modes
    .map((m) => {
      const cannot = m === 'approval' && m !== team.mode && !teamApprovalsPossible
      const label = teamModeText(m).label
      return `<option value="${escAttr(m)}"${cannot ? ' disabled' : ''}>${escHtml(cannot ? t('approvals.onlyWithSignIn', { mode: label }) : label)}</option>`
    })
    .join('')
  at('team-one-mode').value = team.mode

  const focused = document.activeElement && document.activeElement.id
  at('team-one-people').innerHTML = team.people
    ? findAmong('team-one-find', team.people, (p) => p.name || p.userId).map(teamPersonRow).join('') || nothingFound()
    : teamPeopleUnread
      ? `<p class="digest-note">${escHtml(t('teamAdmin.peopleFailed'))}</p><button type="button" class="digest-btn" id="team-people-retry" data-onclick="readTeamPeople()">${escHtml(t('signIn.tryAgain'))}</button>`
      : `<p class="digest-note">${escHtml(t('integrations.loading'))}</p>`
  if (/^team-(role|off|person)-/.test(focused || '')) at(focused)?.focus()
  at('team-one-roles').innerHTML = [
    ...TEAM_PERSON_ROLES.map((role) => `${teamRoleText(role).label}: ${teamRoleText(role).hint}`),
    t('teamAdmin.roleAdminHint'),
  ]
    .map((line) => `<p class="digest-note">${escHtml(line)}</p>`)
    .join('')
  renderTeamAdd(team)
}

/** A line that unfolds to the role and to taking them out. An admin's role here is owner whatever is stored. */
function teamPersonRow(p) {
  const isSelf = p.userId === teamYouId
  const name = p.name || p.userId
  const id = escAttr(p.userId)
  const about = `<span class="org-stream-about"><b>${escHtml(name)}${isSelf ? ` <small>${escHtml(t('team.you'))}</small>` : ''}</b></span><small>${escHtml(p.admin ? `${teamRoleText('owner').label} · ${t('team.roleAdmin')}` : teamRoleText(p.role).label)}</small>`
  if (p.admin && isSelf) return `<div class="org-stream org-pair">${about}</div>`
  const role = p.admin
    ? ''
    : `<span class="team-select-wrap"><select class="team-select" id="team-role-${id}" aria-label="${escHtml(t('teamAdmin.roleFor', { name }))}" data-onchange="setPersonTeamRole('${id}', this)">${TEAM_PERSON_ROLES.map(
        (r) => `<option value="${r}"${r === p.role ? ' selected' : ''}>${escHtml(teamRoleText(r).label)}</option>`,
      ).join('')}</select><i class="ti ti-chevron-down"></i></span>`
  const remove = isSelf ? '' : `<button type="button" class="digest-btn danger" id="team-off-${id}" aria-label="${escHtml(t('teamAdmin.removeFrom', { name }))}" data-onclick="removeFromTeam('${id}')">${escHtml(t('teamAdmin.takeOut'))}</button>`
  const open = (document.getElementById(`team-person-${p.userId}`) || {}).open === true
  return `<details class="org-hold" id="team-person-${id}"${open ? ' open' : ''}><summary class="org-stream org-pair">${about}<i class="ti ti-chevron-down" aria-hidden="true"></i></summary><div class="org-hold-about"><div class="team-actions-row">${role}${remove}</div></div></details>`
}

/** An admin picks from the accounts. An owner who is not one may not see them, so they type an address. */
function renderTeamAdd(team) {
  const admin = teamView === 'admin'
  const on = new Set((team.people || []).map((p) => p.userId))
  const free = admin ? teamMembers.filter((m) => !m.suspended && !on.has(m.userId)) : []
  const nobody = admin && !!team.people && !free.length
  showTeamPart('team-one-add-form', !nobody)
  showTeamPart('team-one-person', admin)
  showTeamPart('team-one-email', !admin)
  document.getElementById('team-one-add-note').textContent = nobody ? t('teamAdmin.addNobody') : t('teamAdmin.addNote')
  const pick = document.getElementById('team-one-person')
  const before = pick.value
  pick.innerHTML =
    `<option value="">${escHtml(t('teamAdmin.choosePerson'))}</option>` +
    free.map((m) => `<option value="${escAttr(m.userId)}">${escHtml([m.name && m.email ? `${m.name} (${m.email})` : teamMemberLabel(m), m.addedBy ? t('people.addedBy', { name: shownName(m.addedBy) }) : ''].filter(Boolean).join(', '))}</option>`).join('')
  pick.value = free.some((m) => m.userId === before) ? before : ''
}

// ── Moving around ─────────────────────────────────────────────────────────

function openTeamPane(pick, part = 'main') {
  orgView++ // Another page: an answer meant for the last one opens nothing here.
  mergeFrom = null
  if (pick !== teamPicked) lockerFromAll = false
  teamPicked = pick
  teamPart = part
  lockerNotice = ''
  document.getElementById('team-create-error').textContent = ''
  if (teamById(pick)) teamOpenedLast = pick
  renderLockerSettings()
  // Opening the page is asking for them.
  if (teamPart === 'hooks' && !teamNotices.hooks) void loadTeamNotices(teamPicked)
  document.getElementById(pick === 'create' ? 'team-create-name' : teamPicked === 'all' ? 'team-all-title' : LOCKER_PARTS[teamPart]).focus()
}

/** One step back: from a page of the locker to the locker, from there to the list. */
function closeTeamPane() {
  if (teamPart === 'main' && lockerFromAll && allLockers) {
    const i = allLockers.findIndex((x) => x.id === teamPicked)
    openTeamPane('all')
    document.getElementById(`all-locker-${i}`)?.focus()
    return
  }
  orgView++
  const from = teamPart === 'main' ? (teamPicked === 'create' ? 'locker-new' : `locker-open-${teamPicked}`) : `team-line-${teamPart}`
  if (teamPart === 'main') {
    teamPicked = ''
    if (allLockers) void loadAllLockers() // One may be new, or have other people now.
  }
  teamPart = 'main'
  renderLockerSettings()
  ;(document.getElementById(from) || document.getElementById('teams-title'))?.focus()
}

/** Everybody in a locker sees when the owner of the Brain Locker came in, and left. */
function ownerVisit(v) {
  const said = { name: v.name, locker: v.merged || '', joined: activityWhen(v.joinedAt), left: v.leftAt ? activityWhen(v.leftAt) : '' }
  if (v.away) return t('lockers.visitAway', said)
  if (v.merged) return v.leftAt ? t('lockers.visitMergedLeft', said) : t('lockers.visitMerged', said)
  return v.leftAt ? t('lockers.visitLeft', said) : t('lockers.visitIn', said)
}

/** The section starts with its list. */
function forgetLockerPage() {
  orgView++
  teamPicked = ''
  lockerFromAll = false
  teamPart = 'main'
  mergeFrom = null
  showLockerView()
}

function showLockerAdd(on) {
  document.getElementById('team-one-add-panel').hidden = !on
  document.getElementById('team-one-add-open').setAttribute('aria-expanded', String(on))
}

function toggleLockerAdd() {
  const on = document.getElementById('team-one-add-panel').hidden
  showLockerAdd(on)
  if (on) document.getElementById(teamView === 'admin' ? 'team-one-person' : 'team-one-email').focus()
}

// ── Changes ───────────────────────────────────────────────────────────────

/**
 * Send one change, then read the teams again whatever the answer was: a refusal
 * often means someone else changed the team first. Returns the answer, or null.
 *
 *   held   controls held down meanwhile
 *   done   the confirm sheet's own close
 *   said   the toast, from the answer
 *   fail   where a refusal goes; a toast unless the form has a place for it. Told
 *          whether the teams were read again, which redraws every menu by itself
 *   then   runs on success, before the teams are read again
 */
async function changeTeam(path, body, { held = [], done, said, fail = (message) => showToast(message), then }) {
  let at = document.activeElement
  held.forEach((c) => (c.disabled = true))
  let r = null
  try {
    r = await postTeam(path, body)
  } catch {}
  const ok = !!r && r.ok && !!r.data.ok
  if (ok && then) then(r.data)
  if (done) {
    done()
    // The sheet has just given the focus back to what opened it.
    at = document.activeElement
  }
  const read = !!(await atMost(loadTeams()))
  // "You" lists the people on all their teams, and their defaults, from reads of its own.
  if (read && ['member', 'role'].includes(teamView)) await atMost(loadTeamMemberView())
  held.forEach((c) => (c.disabled = false))
  keepTeamFocus(at)
  const stale = read ? '' : ` ${t('teamAdmin.loadFailed')}`
  if (ok) showToast(said(r.data) + stale)
  else fail(((r && r.data.error) || t('team.actionFailed')) + stale, read)
  return ok ? r.data : null
}

/** A control that was held down, or redrawn, has lost the focus: give it back, or go to the page's title. */
function keepTeamFocus(from) {
  const lost = () => !document.activeElement || document.activeElement === document.body || document.activeElement.isConnected === false || document.activeElement === from
  if (!from || from === document.body || !lost()) return
  const again = from.id ? document.getElementById(from.id) : null
  for (const el of [again, document.getElementById(teamPicked ? LOCKER_PARTS[teamPart] : 'teams-title')]) {
    if (!el) continue
    el.focus()
    if (document.activeElement === el) return
  }
}

/** The author filter on Memories lists the people on all of the caller's teams. */
function forgetTeamAuthors() {
  if (typeof memoryAuthors !== 'undefined') memoryAuthors = null
}

/** A refusal beside the field it is about, unless another team is open by the time it arrives. */
function teamFormError(team, error) {
  return (message) => {
    if (teamPicked === team) error.textContent = message
    else showToast(message)
  }
}

async function submitNewTeam() {
  const input = document.getElementById('team-create-name')
  const error = document.getElementById('team-create-error')
  const name = (input.value || '').trim()
  error.textContent = name ? '' : t('team.nameNeeded')
  if (!name) return
  const made = await changeTeam('/team/workspaces', { name }, {
    held: [document.getElementById('team-create-save')],
    said: (data) => t('teamAdmin.created', { team: data.team.name }),
    fail: teamFormError('create', error),
  })
  if (!made) return
  input.value = ''
  // Not read back yet, or they have moved on meanwhile: there is nothing to open.
  if (teamById(made.team.id) && teamPicked === 'create') {
    openTeamPane(made.team.id)
  }
  // The first one can open these lockers by itself, which changes what the whole page offers.
  await rereadLockers()
}

async function submitTeamRename() {
  const input = document.getElementById('team-one-name')
  const error = document.getElementById('team-one-name-error')
  const name = (input.value || '').trim()
  error.textContent = name ? '' : t('team.nameNeeded')
  if (!name) return
  await changeTeam('/team/workspaces/rename', { id: teamPicked, name }, {
    held: [document.getElementById('team-one-name-btn')],
    said: () => t('team.nameSaved'),
    fail: teamFormError(teamPicked, error),
  })
}

async function setTeamShareMode(select) {
  const team = teamPicked
  const before = teamById(team).mode
  await changeTeam('/team/workspaces/mode', { team, mode: select.value }, {
    held: [select],
    said: () => t('teamAdmin.modeSaved'),
    fail: (message, read) => {
      if (!read && teamPicked === team) select.value = before
      showToast(message)
    },
  })
}

async function submitTeamPerson() {
  const admin = teamView === 'admin'
  const field = document.getElementById(admin ? 'team-one-person' : 'team-one-email')
  const error = document.getElementById('team-one-add-error')
  const who = (field.value || '').trim()
  error.textContent = who ? '' : admin ? t('teamAdmin.needPerson') : t('teamAdmin.needEmail')
  if (!who) return
  const id = teamPicked
  const team = teamLabel(id)
  await changeTeam('/team/workspaces/members', { team: teamPicked, ...(admin ? { id: who } : { email: who }) }, {
    held: [document.getElementById('team-one-add-btn')],
    said: (data) => (data.added ? t('teamAdmin.added', { team }) : t('teamAdmin.addedAlready', { team })),
    fail: teamFormError(id, error),
    then: () => {
      if (teamPicked === id) field.value = ''
      forgetTeamAuthors()
    },
  })
}

function teamPerson(id) {
  return ((teamById(teamPicked) || {}).people || []).find((p) => p.userId === id)
}

async function setPersonTeamRole(id, select) {
  const p = teamPerson(id)
  if (!p) return
  const role = select.value
  const body = { team: teamPicked, id, role }
  const names = { name: p.name || id, team: teamLabel(teamPicked) }
  const said = () => t('teamAdmin.roleSaved', { ...names, role: teamRoleText(role).label })
  const fail = (message, read) => {
    if (!read) select.value = p.role
    showToast(message)
  }
  if (role !== 'owner' && p.role !== 'owner') {
    await changeTeam('/team/workspaces/members/role', body, { held: [select], said, fail })
    return
  }
  // Who manages the team is asked about. It also catches a menu that arrow keys change while it is closed.
  const ask =
    role === 'owner' ? { title: t('teamAdmin.makeOwnerTitle', names), body: t('teamAdmin.makeOwnerBody'), confirmLabel: t('teamAdmin.makeOwner'), tone: 'primary' }
      : id === teamYouId ? { title: t('teamAdmin.stepDownTitle'), body: t('teamAdmin.stepDownBody', names), confirmLabel: t('teamAdmin.stepDown') }
        : { title: t('teamAdmin.endOwnerTitle', names), body: t('teamAdmin.endOwnerBody'), confirmLabel: t('teamAdmin.endOwner') }
  let sent = false
  openDangerConfirm({
    ...ask,
    onConfirm: async (_checked, done) => {
      sent = true
      await changeTeam('/team/workspaces/members/role', body, { done, said, fail })
    },
    onClose: () => {
      if (!sent) select.value = p.role
    },
  })
}

function removeFromTeam(id) {
  const p = teamPerson(id)
  if (!p) return
  const team = teamPicked
  const names = { name: p.name || id, team: teamLabel(team) }
  openDangerConfirm({
    title: t('teamAdmin.removeTitle', names),
    body: t('teamAdmin.removeBody'),
    confirmLabel: t('team.remove'),
    onConfirm: async (_checked, done, progress) => {
      progress(t('team.removing'))
      await changeTeam('/team/workspaces/members/remove', { team, id }, {
        done,
        said: () => t('teamAdmin.removed', names),
        then: forgetTeamAuthors,
      })
    },
  })
}

// ── Deleting a team ───────────────────────────────────────────────────────

/** How long to wait before asking again after the Worker failed mid-way. A test sets it to 0. */
let teamDeleteBackoff = 1500
/** Failures in a row after which the page stops asking: the nightly run finishes it. */
const TEAM_DELETE_GIVE_UP = 8
/** Answers in a row that did not lower `remaining`, after which the page stops asking. */
const TEAM_DELETE_STALL = 10
/** Answers in a row at `remaining` 0 (the history clean-up), after which the page stops asking. Generous: each one is progress. */
const TEAM_DELETE_CLEANUP_MAX = 60

/** The open sheet's pick, once the name is typed and a destination is chosen. */
function teamDeleteReady(name) {
  const choice = confirmChoice ? confirmChoice.value : ''
  const target = document.getElementById('team-delete-target')
  if (!choice || document.getElementById('team-delete-name').value !== name) return false
  return choice !== 'team' || !!(target && target.value)
}

/** Delete stays down until the name matches exactly and a destination is chosen. */
function syncTeamDelete() {
  const open = teamDeleteOpen
  if (!open) return
  const accept = document.getElementById('confirm-accept-btn')
  if (accept && !open.running) accept.disabled = !teamDeleteReady(open.name)
  const target = document.getElementById('team-delete-target')
  const choice = confirmChoice ? confirmChoice.value : ''
  if (target) target.disabled = choice !== 'team' || open.running
  document.getElementById('team-delete-move').hidden = choice !== 'team'
  // What the picked choice does to the notes, right above the button. While it runs, that line says how it goes.
  if (!open.running) document.getElementById('team-delete-note').textContent = choice === 'team' && target ? t('teamDelete.willMove', { locker: teamLabel(target.value) }) : choice === 'authors' ? t('teamDelete.willReturn') : ''
}

/** What the open delete sheet is about: { team, name, targets, running }, or null. */
let teamDeleteOpen = null

/** One request, through the same headers as every other team action. Null when it never arrived. */
async function sendTeamDelete(path, body) {
  try {
    return await postTeam(path, body)
  } catch {
    return null
  }
}

function openTeamDelete() {
  const team = teamById(teamPicked)
  if (!team || !ownsTeam(team) || isCompanyTeam(team.id)) return
  const label = teamLabel(team.id)
  // Nothing can be moved into a closed locker.
  const targets = openTeams().filter((x) => x.id !== team.id && ownsTeam(x))
  const state = { team: team.id, name: team.name || '', targets, running: false }
  const at = (id) => document.getElementById(id)

  openDangerConfirm({
    title: t('teamDelete.title', { team: label }),
    body: [t('teamDelete.body'), targets.length ? '' : t('teamDelete.toTeamNone')].filter(Boolean).join('\n\n'),
    confirmLabel: t('teamDelete.action'),
    choices: {
      options: [
        ...(targets.length ? [{ value: 'team', label: t('teamDelete.toTeam'), note: t('teamDelete.teamNote') }] : []),
        { value: 'authors', label: t('teamDelete.toAuthors'), note: t('teamDelete.authorsNote') },
      ],
      selected: '',
      confirmLabel: () => t('teamDelete.action'),
    },
    onClose: () => {
      teamDeleteOpen = null
      showTeamPart('team-delete-extra', false)
    },
    onConfirm: async (_checked, done, progress, choice) => {
      // The sheet may be closed, or another one open, by the time a request answers: then none of these screen writes are ours.
      const mine = () => teamDeleteOpen === state
      const write = (id, text) => {
        if (mine()) at(id).textContent = text
      }
      const unlock = () => {
        if (mine()) at('team-delete-name').disabled = false
      }
      const release = (message) => {
        state.running = false
        if (!mine()) return
        write('team-delete-error', message || '')
        write('team-delete-note', '')
        const picks = at('confirm-choices')
        if (picks) picks.disabled = false
        progress(t('teamDelete.action'))
        const accept = at('confirm-accept-btn')
        if (accept) accept.disabled = false
        syncTeamDelete()
      }
      // The claim has landed and the page stops asking: continue or the nightly run finishes it.
      const later = async (why = t('teamDelete.later')) => {
        state.running = false
        unlock()
        done()
        showToast(why)
        await atMost(loadTeams())
      }
      const wait = () => new Promise((resolve) => setTimeout(resolve, teamDeleteBackoff))
      // The nightly run goes on with it: nobody else asks for the next step.
      const same = orgSamePerson()
      if (!teamDeleteReady(state.name)) return release()
      state.running = true
      write('team-delete-error', '')
      at('team-delete-name').disabled = true
      progress(t('teamDelete.starting'))
      const body = { team: state.team, to: choice, confirmName: at('team-delete-name').value }
      if (choice === 'team') body.target = at('team-delete-target').value
      let r = await sendTeamDelete('/team/delete', body)
      if (!same()) return
      if (!r || !r.ok) {
        unlock()
        // Read the list again whatever the answer was. An answer that never came, or a 5xx, may still have claimed the team.
        await atMost(loadTeams())
        if (!same()) return
        if (r && r.status < 500) return release((r.data && heldBack(r.data, t('legalHold.keptLocker')).error) || t('team.actionFailed'))
        if (teamById(state.team)) return release((r && r.data && r.data.error) || t('team.actionFailed'))
        r = { ok: true, status: 202, data: { status: 'deleting' } }
        if (mine()) at('team-delete-name').disabled = true
      }
      // Until it says deleted, not until "remaining" is 0: the history is still cleaned after the last memory moves.
      let failures = 0
      let stalled = 0
      let atZero = 0
      let last = Infinity
      while (!(r && r.ok && r.data.status === 'deleted')) {
        if (r && r.ok) {
          failures = 0
          // A hold started on the way: asking again changes nothing while it stands. The nightly run goes on after it.
          if (r.data.code === 'on_hold') return later(heldBack(r.data, t('legalHold.keptRest')).message)
          const remaining = r.data.remaining ?? 0
          // At 0 the history is being cleaned, which `remaining` cannot show: those answers are not a stall.
          if (remaining > 0) stalled = remaining < last ? 0 : stalled + 1
          atZero = remaining > 0 ? 0 : atZero + 1
          last = remaining
          if (stalled >= TEAM_DELETE_STALL || atZero >= TEAM_DELETE_CLEANUP_MAX) return later()
          if (mine()) progress(t('teamDelete.moving', { remaining }))
          write('team-delete-note', t('teamDelete.closeNote'))
        } else if (!r || r.status >= 500 || r.status === 429) {
          if (++failures >= TEAM_DELETE_GIVE_UP) return later()
        } else {
          // Any other refusal after the claim (signed out, not the claimer): asking again will not change it.
          return later()
        }
        await wait()
        if (!same()) return
        r = await sendTeamDelete('/team/delete/continue', { team: state.team })
        if (!same()) return
      }
      unlock()
      done()
      if (teamPicked === state.team) teamPicked = ''
      forgetTeamAuthors()
      await atMost(loadTeams())
      if (!teamPicked) document.getElementById('teams-title').focus()
      showToast(t('teamDelete.done', { moved: r.data.moved ?? 0 }))
      await rereadLockers()
      if (typeof refreshAll === 'function') refreshAll()
    },
  })

  teamDeleteOpen = state
  at('team-delete-error').textContent = ''
  at('team-delete-note').textContent = ''
  at('team-delete-name-label').textContent = t('teamDelete.typeName', { name: state.name })
  const name = at('team-delete-name')
  name.value = ''
  name.disabled = false
  at('team-delete-target').innerHTML = targets.map((x) => `<option value="${escAttr(x.id)}">${escHtml(teamLabel(x.id))}</option>`).join('')
  showTeamPart('team-delete-extra', true)
  // The picks are the sheet's: after its own handler, also re-check what Delete waits for.
  confirmChoice.radios.forEach((radio) => {
    const own = radio.onchange
    radio.onchange = () => {
      if (own) own()
      syncTeamDelete()
    }
  })
  syncTeamDelete()
}

function leaveTeam() {
  const team = teamPicked
  const name = teamLabel(team)
  openDangerConfirm({
    title: t('teamAdmin.leaveTitle', { team: name }),
    body: t('teamAdmin.leaveBody'),
    confirmLabel: t('teamAdmin.leave'),
    onConfirm: async (_checked, done, progress) => {
      progress(t('teamAdmin.leaving'))
      const left = await changeTeam('/team/workspaces/members/remove', { team, id: teamYouId }, {
        done,
        said: () => t('teamAdmin.left', { team: name }),
        then: () => {
          // Already told: it did not go away on its own.
          if (teamPicked === team) teamPicked = ''
          forgetTeamAuthors()
        },
      })
      if (!left) return
      document.getElementById('teams-title').focus()
      await rereadLockers()
      // Their lists still hold what only that team could read.
      if (typeof refreshAll === 'function') refreshAll()
    },
  })
}
