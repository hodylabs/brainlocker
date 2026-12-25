// ── The caller's lockers ──────────────────────────────────────────────────
//
// One owner for which lockers a person has, which of them are open, what each
// is called, and every control that names one: the composer's "Save to", the
// filters and "Move to". Two lists answer two questions. GET /lockers says what
// is open and where something may be saved; GET /team/workspaces says who is on
// what, and keeps a closed locker, because its people can still be managed.
// In the code a locker's ID is 'personal' (My Locker) or its team's ID.

/** GET /team/workspaces, oldest team first, the closed ones too. */
let teamWorkspaces = []
/** The last answer of GET /lockers, or null while there has been none for this person. */
let lockers = null
/** Whether the last read of GET /lockers failed. With `lockers` null nothing is known, which must be said, not guessed. */
let lockersUnread = false
/** The team picked for the next note. Goes with homeLayer 'company'; homeLayer null means nobody picked. */
let homeTeam = ''
/** The newest read in flight. A save or a share waits for it (teamsReady) instead of acting on half an answer. */
let teamsRead = null
/** Whether the list could not be read: teamWorkspaces is then [], which looks like being on one team. */
let teamsUnread = false
/** Reads are numbered as they are sent, so one that answers late cannot undo a newer one. */
let teamsAsked = 0
let teamsApplied = 0
/** Set once a locker's page or a person's is open: each read then also asks who is in the ones this person owns. */
let teamsWithPeople = false
/** Whether an owner can choose that a team reviews memories first: someone has to be able to approve them. */
let teamApprovalsPossible = false
/** Whose list teamWorkspaces is: another person can sign in without a reload. */
let teamsToken = ''

function lockerById(id) {
  return lockers ? lockers.lockers.find((locker) => locker.id === id) : undefined
}

/** The teams whose locker is open: the only ones anything can be read from, saved in or moved to. */
function openTeams() {
  // null is /health not answered yet, which says nothing: GET /lockers may already have.
  if (TEAM_MODE === false) return []
  return teamWorkspaces.filter((team) => (lockerById(team.id) || {}).open === true)
}

/** Whether there is any locker besides My Locker, which is when a page has to name one at all. */
function hasOpenLockers() {
  return openTeams().length > 0
}

/** Whether any of it is unknown because a read failed. With nothing older to go on the page says so, and offers to ask again. */
function lockersUnknown() {
  return teamsUnread || (lockersUnread && !lockers)
}

/** The words for the kinds: work (Team, Company) or family (Shared, Family). */
function familyWords() {
  return !!lockers && lockers.words === 'family'
}

function companyLockerName() {
  return t(`lockers.company${familyWords() ? 'Family' : 'Work'}`)
}

/** "Team Lockers", the switch and the list. */
function teamLockersName() {
  return t(`lockers.teams${familyWords() ? 'Family' : 'Work'}`)
}

/** The company team, by the Worker's own mark in either list. */
function isCompanyTeam(id) {
  return (teamById(id) || {}).root === true || (lockerById(id) || {}).kind === 'company'
}

function teamById(id) {
  return teamWorkspaces.find((team) => team.id === id)
}

function teamName(id) {
  const team = teamById(id)
  if (team && isCompanyTeam(id)) return companyLockerName()
  return team ? (team.name || '').trim() || team.id : ''
}

/** Where a new memory goes when nobody picks: 'personal', or an open locker this person may add to. '' is several shared ones and none chosen, so they are asked. */
function defaultLocker() {
  const id = lockers ? lockers.newGoesTo.id : 'personal'
  if (!id && saveLockers().length > 1) return ''
  return saveLockers().includes(id) ? id : 'personal'
}

/**
 * Whether this person may add to a team at once, as GET /lockers says. Only for not offering what would be
 * refused: the Worker decides (teamWriteDecision). False where an approver looks first (teamReviewsMine):
 * a save or a move then waits, and a move straight from another team, a status or a ruling is refused.
 */
function teamTakesMine(id) {
  return (lockerById(id) || {}).canAdd === 'yes'
}

/** Whether what this person adds to or changes in the team waits for an approver. The Worker decides; this only words it. */
function teamReviewsMine(id) {
  return (lockerById(id) || {}).canAdd === 'approval'
}

/** Whether My Locker is kept after a removal, as everybody is told by GET /lockers. */
function leaversOn() {
  return !!(lockerById('personal') || {}).keptIfRemoved
}

/** Where this person can save: My Locker, then each open locker that takes something from them. */
function saveLockers() {
  return ['personal', ...openTeams().map((team) => team.id).filter((id) => teamTakesMine(id) || teamReviewsMine(id))]
}

function sameNameTeams(id) {
  const name = teamName(id).toLowerCase()
  return teamWorkspaces.filter((team) => teamName(team.id).toLowerCase() === name)
}

/** "6 people", plus the team's place by age when a namesake has as many. */
function teamPeople(id) {
  const count = teamById(id).memberCount
  const people = tPlural('teams.people', count)
  const twins = sameNameTeams(id).filter((team) => team.memberCount === count)
  if (twins.length < 2) return people
  return `${people}, ${t('teams.byAge', { n: twins.findIndex((team) => team.id === id) + 1, total: twins.length })}`
}

/** The name, with what tells it apart only when another team shares it. '' for a team they are not on. */
function teamLabel(id) {
  if (!teamById(id)) return ''
  return sameNameTeams(id).length > 1 ? `${teamName(id)} (${teamPeople(id)})` : teamName(id)
}

/** A locker's name, My Locker's too. '' for one they are not on. */
function lockerName(id) {
  return id === 'personal' ? t('lockers.mine') : teamLabel(id)
}

/** What to call a team the Worker named: the page's own name for its locker, else the Worker's. */
function placeName(team) {
  return teamLabel(team.id) || team.name || ''
}

/** "only you", "6 people", "all 23 people". '' for My Locker: nothing is said there, to anybody, since in a family it can be open to parents. */
function whoSees(id) {
  if (id === 'personal') return ''
  const team = teamById(id)
  if (!team || team.memberCount < 2) return t('lockers.onlyYou')
  return isCompanyTeam(id) ? tPlural('lockers.allPeople', team.memberCount) : teamPeople(id)
}

/** The ID of the locker a memory or a project is in, '' when unknown. GET /recall and /patterns leave it out for someone with one shared locker. */
function entryLocker(entry) {
  if ((entry.workspace || entry.layer) !== 'company') return 'personal'
  const open = openTeams()
  return entry.workspace_id || (open.length === 1 ? open[0].id : '')
}

// ── Loading ───────────────────────────────────────────────────────────────

/** Both lists, each null when it could not be read. Asked for together, so one numbering covers both. */
async function fetchTeams() {
  const read = async (path) => {
    try {
      const res = await fetch(`${WORKER_URL}${path}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
      return res.ok ? await res.json() : null
    } catch {
      return null
    }
  }
  const [people, places] = await Promise.all([read(`/team/workspaces${teamsWithPeople ? '?people=1' : ''}`), read('/lockers')])
  if (people && typeof people.approvals === 'boolean') teamApprovalsPossible = people.approvals
  return {
    teams: people && (Array.isArray(people.teams) ? people.teams : []),
    lockers: places && Array.isArray(places.lockers) && places.switches && places.newGoesTo ? places : null,
  }
}

/** Resolves to whether both lists could be read. */
function loadTeams() {
  const asked = ++teamsAsked
  const read = fetchTeams().then((got) => {
    if (teamsRead !== read) return teamsRead || !(teamsUnread || lockersUnread)
    teamsRead = null
    if (asked < teamsApplied) return true
    teamsApplied = asked
    applyTeams(got)
    return !!(got.teams && got.lockers)
  })
  teamsRead = read
  return read
}

/** An unreadable list is not a removal: for the same person, what was read before stays. */
function applyTeams(got) {
  const keep = !got.teams && teamWorkspaces.length > 0 && teamsToken === AUTH_TOKEN
  setTeams(keep ? teamWorkspaces : got.teams || [], !got.teams && !keep, got.lockers)
  if (typeof syncFamily === 'function') void syncFamily()
}

/**
 * Waits for the lists, but not for a stalled request, and never on a solo brain.
 * `sharing` asks once more for a list that could not be read, because which
 * locker gets the memory now matters.
 */
async function teamsReady(sharing) {
  if (TEAM_MODE === false) return
  if (sharing && (teamsUnread || lockersUnread) && !teamsRead) loadTeams()
  if (teamsRead) await atMost(teamsRead)
}

/**
 * Asked after a request naming a team was refused. Re-reads the lists, which
 * resets any control still on a locker that has closed or that they have left.
 * A failed read counts as still theirs.
 */
async function stillOnTeam(id) {
  const asked = ++teamsAsked
  const got = await atMost(fetchTeams())
  if (!got || !got.teams) return true
  if (asked > teamsApplied) {
    teamsApplied = asked
    applyTeams(got)
  }
  return !!teamById(id)
}

function setTeams(list, unread = false, next = null) {
  const samePerson = teamsToken === AUTH_TOKEN
  const before = new Map(teamWorkspaces.map((team) => [team.id, teamLabel(team.id)]))
  const rules = (id) => JSON.stringify([(lockerById(id) || {}).open, (lockerById(id) || {}).canAdd])
  const ruledBefore = new Map(teamWorkspaces.map((team) => [team.id, rules(team.id)]))
  teamsToken = AUTH_TOKEN
  teamsUnread = unread
  lockersUnread = !next
  if (next) lockers = next
  else if (!samePerson) lockers = null
  teamWorkspaces = list
  const left = new Set()
  const closed = new Set()
  const gone = (id) => {
    if (!id || openTeams().some((team) => team.id === id)) return false
    if (teamById(id)) closed.add(teamLabel(id))
    else left.add(before.get(id) || '')
    return true
  }
  // Named here so it is said once; renderLockerPage() then shows the list.
  if (typeof teamPicked !== 'undefined' && before.has(teamPicked) && !teamById(teamPicked)) gone(teamPicked)

  if (gone(homeTeam)) {
    // My Locker, not their default: the default may share, and nobody has chosen that.
    homeLayer = 'personal'
    homeTeam = ''
  }

  const recall = document.getElementById('recall-layer')
  const recallValue = recall && !gone(layerChoice(recall.value).team) ? recall.value : ''
  const memoriesGone = typeof memoryTeamFilter !== 'undefined' && gone(memoryTeamFilter)
  const graphGone = typeof graphTeamFilter !== 'undefined' && gone(graphTeamFilter)
  if (memoriesGone) onLayerFilterChange('')
  if (graphGone) {
    graphLayerFilter = null
    graphTeamFilter = ''
    if (memoryView === 'graph') loadGraph()
  }

  if (typeof renderTeamName === 'function') renderTeamName()
  const empty = document.getElementById('recent-empty')
  if (empty && typeof emptyMemoriesText === 'function') empty.textContent = emptyMemoriesText()
  if (typeof renderPeople === 'function') renderPeople()
  if (typeof loadReviewCount === 'function') loadReviewCount()
  renderLockerParts(recallValue)
  const relabelled = teamWorkspaces.some((team) => before.get(team.id) !== teamLabel(team.id))
  if (relabelled && !memoriesGone && currentTab === 'memories' && allEntries.length && typeof applyRecentFilters === 'function') applyRecentFilters()

  // What each memory offers came with the memory, and a closed locker's are not shown: read them again.
  const ruled = samePerson && teamWorkspaces.some((team) => ruledBefore.has(team.id) && ruledBefore.get(team.id) !== rules(team.id))
  if (ruled && allEntries.length && typeof loadRecent === 'function') loadRecent()
  if (ruled && !graphGone && memoryView === 'graph' && typeof loadGraph === 'function') loadGraph()

  const said = [
    ...(left.size ? [t('teams.reset', { team: [...left].join(', ') })] : []),
    ...(closed.size ? [t('lockers.closedReset', { locker: [...closed].join(', ') })] : []),
  ]
  if (samePerson && said.length) showToast(said.join(' '))
}

/** Every control that names a locker, drawn again after each read of the lists. */
function renderLockerParts(recallValue = (document.getElementById('recall-layer') || {}).value || '') {
  if (typeof maybeRevealRecallLayer === 'function') maybeRevealRecallLayer()
  if (typeof maybeRevealGraphLayer === 'function') maybeRevealGraphLayer()
  if (typeof maybeRevealMemoryLayerFilter === 'function') maybeRevealMemoryLayerFilter()
  renderTeamFilters(recallValue)
  if (typeof renderCaptureHint === 'function') renderCaptureHint()
  if (typeof renderProjectLocker === 'function') renderProjectLocker()
  if (typeof renderLockerSettings === 'function') renderLockerSettings()
  if (typeof renderLockerOffNotice === 'function') renderLockerOffNotice()
  if (typeof renderSyncGroups === 'function') renderSyncGroups()
}

// ── Menus ─────────────────────────────────────────────────────────────────

/** A locker's value in a menu; layerChoice() reads it back. */
function lockerValue(id) {
  return !id || id === 'personal' ? id : layerValue('company', id)
}

/** Fill a menu with lockers. `all` makes it a filter; without it the menu picks where something goes, so each shared one says who can see it. */
function fillLockerMenu(el, { ids, selected, all }) {
  if (!el) return
  const option = (value, label) => `<option value="${escAttr(value)}">${escHtml(label)}</option>`
  const html = (all || !selected ? option('', all ? t('teams.everything') : t('lockers.choose')) : '') +
    ids.map((id) => option(lockerValue(id), all ? lockerName(id) : id === 'personal' ? lockerName(id) : `${teamName(id)} (${whoSees(id)})`)).join('')
  if (el.lockerMenu !== html) {
    el.lockerMenu = html
    el.innerHTML = html
  }
  el.value = selected
}

function renderTeamFilters(recallValue) {
  const ids = ['personal', ...openTeams().map((team) => team.id)]
  const show = (id, selected) => fillLockerMenu(document.getElementById(id), { ids, selected, all: true })
  if (typeof memoryTeamFilter !== 'undefined') show('layer-filter-recent', layerValue(memoryLayerFilter, memoryTeamFilter))
  if (typeof graphTeamFilter !== 'undefined') show('graph-layer', layerValue(graphLayerFilter, graphTeamFilter))
  show('recall-layer', recallValue)
}

/** The locker a card's memory is in, for layerChipHtml. '' for My Locker, and before the lists have answered. */
function cardTeam(entry) {
  return TEAM_MODE ? teamLabel(entryLocker(entry)) : ''
}

// ── The composer ──────────────────────────────────────────────────────────

function composerRows(slug) {
  return typeof composerProjectRows === 'undefined' ? [] : composerProjectRows.filter((p) => p.id === slug)
}

/**
 * The locker "Save to" shows: the one they picked, else their default. A
 * project that lives in one other locker moves an unpicked menu there, in view.
 */
function composerLocker(slug) {
  if (homeLayer) return homeTeam || 'personal'
  const own = defaultLocker()
  const homes = composerRows(slug).map(entryLocker).filter((id) => saveLockers().includes(id))
  return homes.length === 1 ? homes[0] : own
}

/**
 * Where a note goes. The menu, the line under it and the request all come from
 * here, so they cannot disagree.
 *
 * { workspace, team } to send, or a `problem` instead of sending: 'choose',
 * they have no default and picked nothing, or 'elsewhere', the project is not
 * in that locker.
 */
function composerDestination(slug, id = composerLocker(slug)) {
  const rows = composerRows(slug)
  if (!id) return { problem: 'choose', team: '', rows }
  if (id === 'personal') return { workspace: 'personal', team: '', rows }
  if (rows.length && !rows.some((p) => p.workspace_id === id)) return { problem: 'elsewhere', team: id, rows }
  return { workspace: 'company', team: id, rows }
}

/** The locker the page says a save goes to right now, '' while it does not say. What was shown is what is sent. */
function composerShown() {
  if (!TEAM_MODE || !(lockers || lockersUnread)) return ''
  return composerLocker(selectedComposerProject())
}

function renderComposerMenu() {
  const ids = saveLockers()
  const wrap = document.getElementById('home-layer-wrap')
  if (wrap) wrap.style.display = ids.length > 1 ? '' : 'none'
  fillLockerMenu(document.getElementById('home-layer'), { ids, selected: lockerValue(composerLocker(selectedComposerProject())) })
}

/** Why a note cannot be saved as picked, in a sentence. */
function composerProblemText(to, slug) {
  if (to.problem === 'choose') return t('lockers.chooseFirst')
  return t('home.projectNotInTeam', { project: projectName(slug), team: teamLabel(to.team) })
}

/** The line under the composer: who can see the next note, and anything else the menu cannot say. '' for none. */
function composerHint() {
  const back = lockers && !homeLayer ? lockers.newGoesTo.fellBackFrom : null
  const closed = back ? t('lockers.fellBack', { locker: teamLabel(back.id) || back.name }) : ''
  // Nothing to choose between, so there is nothing to say either.
  if (saveLockers().length < 2) return closed
  const slug = selectedComposerProject()
  const to = composerDestination(slug)
  if (to.problem) return composerProblemText(to, slug)
  if (to.team && teamReviewsMine(to.team)) return t('approvals.goesToReview', { team: teamLabel(to.team) })
  const who = to.team ? t('lockers.whoSees', { who: whoSees(to.team) }) : ''
  // A project never turns sharing on, so the server files this under one of the same name in My Locker.
  const elsewhere = !to.team && to.rows.length && !to.rows.some((p) => p.layer === 'personal')
  return [closed, who, elsewhere ? t('home.projectStaysPersonal', { project: projectName(slug) }) : ''].filter(Boolean).join(' ')
}

/** The message and offers on screen: { box, state }. They answer one state of the menus, and go when it changes. */
let composerProblem = null

/** Everything that decides where the next note goes, to tell whether it changed while something was awaited. */
function composerState() {
  const slug = selectedComposerProject()
  return JSON.stringify([slug, homeLayer, homeTeam, composerDestination(slug)])
}

function clearStaleComposerProblem() {
  if (!composerProblem || composerProblem.state === composerState()) return
  composerProblem.box.innerHTML = ''
  composerProblem = null
}

/** Say why nothing was saved, and offer each place the note could go instead. */
function showComposerProblem(box, to, slug) {
  composerProblem = { box, state: composerState() }
  box.innerHTML = ''
  const why = document.createElement('p')
  why.className = 'inline-error'
  why.setAttribute('role', 'alert')
  why.textContent = composerProblemText(to, slug)
  box.appendChild(why)
  const choices = document.createElement('div')
  choices.className = 'quick composer-offers'
  const offer = (label, change) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'digest-btn'
    btn.textContent = label
    btn.onclick = () => {
      // A save already running has read the menus; it must not find them moved.
      if (document.getElementById('home-field').disabled) return
      change()
      return submitHome()
    }
    choices.appendChild(btn)
  }
  for (const id of to.problem === 'choose' ? saveLockers() : new Set(to.rows.map(entryLocker))) {
    if (saveLockers().includes(id)) offer(t('home.saveTo', { where: lockerName(id) }), () => onHomeLayerChange(lockerValue(id)))
  }
  if (to.team) offer(t('home.saveWithoutProject', { where: teamLabel(to.team) }), () => {
    const pick = document.getElementById('home-project')
    if (pick) pick.value = ''
    onHomeProjectChange('')
    // The locker on the button, whatever their default would now say.
    onHomeLayerChange(lockerValue(to.team))
  })
  box.appendChild(choices)
}

// ── Moving ────────────────────────────────────────────────────────────────

/**
 * The lockers a memory in `from` could go to; `from` '' is several at once. A
 * locker that reviews first takes one only out of My Locker, where it waits.
 */
function moveTargets(from) {
  const teams = openTeams().map((team) => team.id).filter((id) => id !== from && (teamTakesMine(id) || (teamReviewsMine(id) && (from === 'personal' || !from))))
  return from === 'personal' ? teams : ['personal', ...teams]
}

/** Why there is nothing to pick from. Only an answer from the Worker may say there is no other open locker. */
function nowhereToMove() {
  return t(`lockers.${lockers && !lockersUnread && !teamsUnread ? 'nowhere' : 'loadFailed'}`)
}

/** Whether to offer "Move to" on a memory: it is theirs to move (its author's or an admin's), is not waiting to join another, and has somewhere to go. */
function canMoveEntry(entry) {
  if (!TEAM_MODE || entry.can_edit === false || (entry.waiting && entry.waiting.kind === 'share')) return false
  return moveTargets(entryLocker(entry)).length > 0
}

/** What openDangerConfirm needs to ask which locker. Nothing is chosen for them, unless there is one answer. */
function lockerChoices(ids) {
  return {
    tone: 'primary',
    confirmLabel: t('lockers.choose'),
    choices: {
      selected: ids.length === 1 ? ids[0] : '',
      confirmLabel: (id) => (teamReviewsMine(id) ? t('approvals.sendTo', { team: teamLabel(id) }) : t('teams.moveTo', { team: lockerName(id) })),
      options: ids.map((id) => ({
        value: id,
        label: id === 'personal' ? lockerName(id) : teamName(id),
        note: [whoSees(id), teamReviewsMine(id) ? t('approvals.reviewedFirst') : ''].filter(Boolean).join(' · '),
      })),
    },
  }
}

/** The end of a move question: what it does not say about lockers that review first. '' when none on offer does. */
function reviewSentence(ids) {
  return ids.some(teamReviewsMine) ? ` ${t('approvals.someReview')}` : ''
}

/** Put a moved memory back where the server says it came from. */
function apiShareBack(id, from, sensitive) {
  return teamById(from) ? apiShare(id, 'company', from, sensitive) : apiShare(id, 'personal')
}

/** A memory whose locker they have left can only be put back in My Locker, which the Undo has to say. */
function cannotGoBack(wasShared, from) {
  return wasShared && !teamById(from)
}
