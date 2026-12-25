// ── People ────────────────────────────────────────────────────────────────
//
// One short line for each person, and a page for each with what can be done
// about their account. team.js asks the Worker and holds the actions; this file
// draws. What belongs to a locker (who is in it, their role, its name) is on
// that locker's page in Settings, Lockers: openLocker() goes there.

/** What covers the list: a person's ID, 'add', 'removed', or '' for the list. */
let personOpen = ''

/** A list gets a field to search it from this many lines on. */
const FIND_FROM = 10

/** What is typed in the field narrows the list; `words` is what a line is found by. Shorter lists have no field. */
function findAmong(id, all, words) {
  const field = document.getElementById(id)
  field.hidden = all.length < FIND_FROM
  if (field.hidden) field.value = ''
  const typed = (field.value || '').trim().toLowerCase()
  return typed ? all.filter((x) => words(x).toLowerCase().includes(typed)) : all
}

const nothingFound = () => `<p class="digest-note" role="status">${escHtml(t('people.noneFound'))}</p>`

/** A line that opens a page; without `run` it only says something. `mark` is an icon of the page's own, as HTML, and `beside` a button after it. */
function pageLine({ id = '', mark = '', name, you = false, state = '', run = '', warn = false, beside = '' }) {
  const inner = `${mark}<span class="integration-category-name">${escHtml(name)}${you ? ` <small>${escHtml(t('team.you'))}</small>` : ''}</span><span class="integration-category-summary${warn ? ' org-warn' : ''}">${escHtml(state)}</span>`
  if (beside) return `<div class="page-line-pair">${pageLine({ id, mark, name, you, state, run, warn })}${beside}</div>`
  return run
    ? `<button type="button" class="integration-category-row page-line"${id ? ` id="${escAttr(id)}"` : ''} data-onclick="${run}">${inner}<i class="ti ti-chevron-right integration-category-chevron" aria-hidden="true"></i></button>`
    : `<div class="integration-category-row page-line page-line--still"${id ? ` id="${escAttr(id)}"` : ''}>${inner}</div>`
}

const personById = (id) => teamMembers.find((m) => m.userId === id)
const isOwnerAccount = (id) => !!teamOwnerId && id === teamOwnerId
const neverUsed = (m) => !(Number(m.lastUsedAt) > 0) && !m.seen && m.userId !== teamYouId
/** Nothing for somebody who did sign in, when nobody can say when they last did. */
const lastUsedText = (m) => Number(m.lastUsedAt) > 0 ? t('team.lastUsed', { when: relativeTime(m.lastUsedAt) }) : m.seen ? '' : t('team.lastUsedNever')

function personRole(m) {
  return isOwnerAccount(m.userId) ? t('teamAdmin.roleOwner') : teamRoleLabel(m.role)
}

/** Somebody the directory added while a license was missing was never in: they are let in, not back in, and only once there is one (license.js). */
const suspendedWord = (m) => (!m.waitsForLicense ? t('team.suspendedChip') : mayLetIn(m) ? t('license.mayLetIn') : t('license.waits'))
const restoreButton = (m) =>
  m.waitsForLicense && addingWaits() ? '' : personButton('restore', m.waitsForLicense ? t('license.letInOne') : t('team.restore'), 'ti-player-play', `setTeamSuspended('${escAttr(m.userId)}', false)`)

/** What a line says beside the name: only what is out of the ordinary. Being a member is not. */
const roleWorthSaying = (m) => (m.role !== 'member' ? personRole(m) : '')

/** Two columns where there is room, but not for a handful. */
const peopleLines = (lines) => `<div class="people-lines${lines.length >= FIND_FROM ? ' people-lines--many' : ''}">${lines.join('')}</div>`

function personLine(m) {
  const state = m.suspended ? suspendedWord(m) : neverUsed(m) ? t('team.lastUsedNever') : ''
  // Everybody is to have one, a child apart. Who has none from before keeps working.
  const noEmail = !m.email && m.emailConfirmed === false && !m.child ? t('people.noEmail') : ''
  return pageLine({
    id: `person-line-${m.userId}`,
    name: teamMemberLabel(m),
    you: m.userId === teamYouId,
    state: [state, noEmail, roleWorthSaying(m)].filter(Boolean).join(' · '),
    run: `openPerson('${escAttr(m.userId)}')`,
    // As on their page: how somebody with a role gets in is the owner's alone.
    beside: m.suspended && teamView === 'admin' && m.waitsForLicense && mayLetIn(m) && (m.role === 'member' || isOwnerAccount(teamYouId))
      ? `<button type="button" class="digest-btn" id="person-let-in-${escAttr(m.userId)}" aria-label="${escAttr(`${t('license.letInOne')}: ${teamMemberLabel(m)}`)}" data-onclick="setTeamSuspended('${escAttr(m.userId)}', false)">${escHtml(t('license.letInOne'))}</button>` : '',
  })
}

/** An address nobody confirmed is only what somebody typed, and is shown as such. An older Worker does not say. */
const emailText = (m) =>
  m.email ? (m.emailConfirmed === false ? t('people.emailUnconfirmed', { email: m.email }) : m.email) : m.child ? t('people.childNoEmail') : m.emailConfirmed === false ? t('people.noEmail') : ''

/** The whole screen, again after each read. team.js decides whose it is (teamView). */
function renderPeople() {
  const admin = teamView === 'admin'
  const pages = admin || teamView === 'role'
  const adds = admin || managesPeople()
  const person = pages ? personById(personOpen) : undefined
  if (personOpen && !person && !(adds && personOpen === 'add') && !(admin && personOpen === 'removed')) personOpen = ''
  const focused = document.activeElement && document.activeElement.id
  const list = !personOpen
  showTeamPart('people-view', !!teamView)
  showTeamPart('team-body', pages)
  showTeamPart('team-member-view', teamView === 'member')
  showTeamPart('people-lockers-btn', !!teamView && list)
  showTeamPart('people-add-btn', adds && list)
  showTeamPart('team-list', list)
  showTeamPart('people-one', !!person)
  showTeamPart('people-add', personOpen === 'add')
  showTeamPart('people-gone', personOpen === 'removed')
  if (typeof renderLockerOffNotice === 'function') renderLockerOffNotice()
  if (typeof renderLicenseWaiting === 'function') renderLicenseWaiting()
  if (!teamView) return

  const all = pages ? teamMembers : teamRoster
  const found = findAmong('people-find', all, (m) => `${m.name || ''} ${m.email || ''}`)
  if (!list) document.getElementById('people-find').hidden = true
  if (pages) document.getElementById('team-list').innerHTML = (found.length ? peopleLines(found.map(personLine)) : nothingFound()) + (adds ? '' : `<p class="digest-note org-end">${escHtml(t('people.lookOnly'))}</p>`)
    + (teamRemoved ? `<div class="team-actions-row org-end">${personButton('gone', t('peopleGone.title'), 'ti-user-x', "openPerson('removed')")}</div>` : '')
  else renderPeopleForMember(found)
  if (personOpen === 'add') renderAddPerson()
  if (personOpen === 'removed') renderRemoved()
  if (person) renderPerson(person)
  // The line or button was drawn again and lost the focus with it.
  if (/^person-/.test(focused || '')) document.getElementById(focused)?.focus()
}

/** Somebody who is not an admin reads names and roles, and how they sign in themselves. */
function renderPeopleForMember(found) {
  const own = teamRosterTeams.length === 1 ? teamRosterTeams[0] : null
  const hint = !own ? t('teamAdmin.rosterHint') : lockerIsOff(own.id) ? t('team.rosterHintOff') : t('team.rosterHint')
  document.getElementById('team-member-view').innerHTML = [
    found.length ? peopleLines(found.map((m) => pageLine({ name: m.name || m.userId, you: m.userId === teamYouId, state: roleWorthSaying(m) }))) : nothingFound(),
    `<p class="digest-note org-end">${escHtml(hint)}</p>`,
    teamMySignIn ? `<p class="digest-note">${escHtml(mySignInText())}</p>` : '',
    ownSignInButtons(teamMySignIn, false),
  ].join('')
}

const mySignInText = () =>
  !SINGLE_SIGN_ON || teamMySignIn.google || teamMySignIn.alsoGoogle ? signInText(teamMySignIn) : `${t('signIn.yours')}: ${teamMySignIn.linked ? signInText(teamMySignIn) : t('signIn.yoursNotLinked')}`

// ── One person ────────────────────────────────────────────────────────────

const personButton = (id, label, icon, call, danger = false) =>
  `<button type="button" class="digest-btn${danger ? ' danger' : ''}" id="person-${id}" data-onclick="${call}"><i class="ti ${icon}" aria-hidden="true"></i> ${escHtml(label)}</button>`

/** The lockers this person shares with the one who looks. The Worker names no other (listMembers), and the page says so. */
function personLockers(m, isSelf) {
  const shared = (Array.isArray(m.teamIds) ? m.teamIds : []).filter(teamById)
  if (shared.length && !teamsWithPeople) readTeamPeople()
  const lines = shared.map((id) => {
    const p = (teamById(id).people || []).find((x) => x.userId === m.userId)
    return pageLine({ id: `person-locker-${id}`, name: teamLabel(id), state: p ? teamRoleText(p.admin ? 'owner' : p.role).label : '', run: `openLocker('${escAttr(id)}', 'people')` })
  })
  return `<h3 class="org-sub">${escHtml(isSelf ? t('people.yourLockers') : t('people.sharedLockers'))}</h3>`
    + (lines.join('') || `<p class="digest-note">${escHtml(t('people.noLockers'))}</p>`)
    + (isSelf ? '' : `<p class="digest-note org-end">${escHtml(t('people.lockersNote'))}</p>`)
}

/** For a role: a button only for what the Worker says they may do with this person (an Auditor nothing), and nothing about lockers or private notes. */
function renderPersonForRole(m) {
  const id = escAttr(m.userId)
  const may = (action) => Array.isArray(m.may) && m.may.includes(action)
  const noSignIn = !m.passkeys && !(m.signIn && m.signIn.linked)
  drawPerson(m, {
    facts: [
      emailText(m),
      lastUsedText(m),
      m.signIn ? signInText(m.signIn) : '',
      m.signIn && !m.signIn.linked && SINGLE_SIGN_ON && m.userId === teamYouId ? t('signIn.askOwner') : '',
      m.passkeys ? tPlural('passkeys.count', m.passkeys) : '',
      may('suspend') && !may('invite') && noSignIn ? t('people.adminInvites') : '',
      managesPeople() && m.suspended && m.role === 'member' && !may('restore') ? t('people.adminRestores') : '',
    ],
    actions: [
      may('invite') ? personButton('sign-in', t('signIn.sendInvite'), 'ti-mail', `mailInvite('${id}')`) : '',
      may('restore') ? restoreButton(m) : '',
      m.userId === teamYouId ? ownSignInButtons(m.signIn, false) : '',
    ],
    ends: [may('suspend') ? personButton('suspend', t('team.suspend'), 'ti-user-pause', `setTeamSuspended('${id}', true)`, true) : ''],
  })
}

function renderPerson(m) {
  if (teamView === 'role') return renderPersonForRole(m)
  const id = escAttr(m.userId)
  const isSelf = m.userId === teamYouId
  // Only the owner changes the owner's account. Letting them back in is the one thing an admin may do.
  const locked = !isSelf && isOwnerAccount(m.userId)
  // How another admin, or anybody with a role, gets in is the owner's alone: a new token or invite would let whoever made it in as them.
  const adminLocked = !isSelf && !locked && m.role !== 'member' && !isOwnerAccount(teamYouId)
  // Giving and ending roles is the owner's alone, and of somebody suspended only ending. The Worker decides again.
  const picksRole = !isSelf && !locked && isOwnerAccount(teamYouId) && (!m.suspended || m.role !== 'member')
  const own = isSelf ? ownSignInButtons(m.signIn, isOwnerAccount(m.userId)) : ''
  const facts = [
    emailText(m),
    lastUsedText(m),
    tPlural('team.privateEntries', Number(m.privateEntries) || 0),
    m.signIn ? signInText(m.signIn) : '',
    m.signIn && !m.signIn.linked && SINGLE_SIGN_ON && isSelf && !isOwnerAccount(m.userId) ? t('signIn.askOwner') : '',
    m.formerSignIn ? t('signIn.former', { label: m.formerSignIn.label || t('signIn.formerNoLabel') }) : '',
    m.passkeys ? tPlural('passkeys.count', m.passkeys) : '',
    m.signIn && (SINGLE_SIGN_ON || ssoOf(m.signIn)) && isSelf && isOwnerAccount(m.userId) && TOKEN_SIGN_IN && AUTH_TOKEN === SESSION_AUTH && !own.includes('id="person-sso') ? t('signIn.ownerNeedsPassword') : '',
    locked ? t('team.ownerProtected') : adminLocked ? t('team.adminProtected') : '',
    adminLocked && m.suspended ? t('team.restoreByOwner') : '',
    m.addedBy ? t('people.addedBy', { name: shownName(m.addedBy) }) : '',
  ]
  // With tokens off the owner's "Remove sign-in" leaves passkeys (unlinkOwner), so with Google alone it is "Remove Google" again. Anybody else's takes them too.
  const twice = isOwnerAccount(m.userId) && !TOKEN_SIGN_IN && own.includes('id="person-google-end"') && !ssoOf(m.signIn)
  const sign = adminLocked || twice ? '' : signInAction(m)
  const actions = [sign && !sign.danger ? sign.html : '', own]
  const ends = []
  if (!isSelf) {
    if (m.suspended && !adminLocked) actions.push(restoreButton(m))
    if (!locked) {
      if (!adminLocked) actions.push(personButton('reset', TOKEN_SIGN_IN ? t('team.rotateToken') : t('signIn.takeBack'), 'ti-key', `rotateTeamToken('${id}')`))
      if (!adminLocked) actions.push(personButton('email', t('person.email'), 'ti-mail', `askPersonEmail('${id}')`))
      if (!m.suspended) ends.push(personButton('suspend', t('team.suspend'), 'ti-user-pause', `setTeamSuspended('${id}', true)`, true))
      ends.push(personButton('remove', t('people.remove'), 'ti-trash', `removeTeamMember('${id}')`, true))
    }
  }
  if (sign && sign.danger) ends.unshift(sign.html)
  // Left from a former provider: the invite is offered as well, so this is a second button.
  else if (m.formerSignIn && !isSelf && !locked && !adminLocked) ends.unshift(personButton('former', t('signIn.unlink'), 'ti-unlink', `unlinkSignIn('${id}')`, true))
  drawPerson(m, { facts, picksRole, actions, lockers: personLockers(m, isSelf), ends })
}

function drawPerson(m, { facts, picksRole = false, actions, lockers = '', ends }) {
  const row = (buttons, cls = '') => (buttons.some(Boolean) ? `<div class="team-actions-row${cls}">${buttons.join('')}</div>` : '')

  document.getElementById('people-one-title').textContent = teamMemberLabel(m)
  document.getElementById('people-one-body').innerHTML = `
    <p class="people-role">${[picksRole ? '' : personRole(m), m.userId === teamYouId ? t('team.you') : '', m.suspended ? suspendedWord(m) : ''].filter(Boolean).map((x) => `<span class="tag-chip">${escHtml(x)}</span>`).join('')}</p>
    <ul class="people-facts">${facts.filter(Boolean).map((x) => `<li>${escHtml(x)}</li>`).join('')}</ul>
    ${picksRole ? pageLine({ id: 'person-role', name: t('person.role'), state: personRole(m), run: `pickPersonRole('${escAttr(m.userId)}')` }) : ''}
    ${row(actions)}
    ${lockers}
    ${row(ends, ' people-end')}`
}

/** Why the Worker did not change it, in the person's language. */
function personRoleRefusal(r) {
  const { code, error } = r.data
  const said = {
    sign_in_first: t('person.errSignIn'),
    is_owner: t('person.errOwner'),
    person_suspended: t('person.errSuspended'),
    person_removed: t('person.errRemoved'),
    locker_waits: t('person.errWaits'),
    child_account: t('person.errChild'),
    child_asked: t('person.errAsked'),
    before_owner: t('person.errOlder'),
    roles_not_in_family: t('person.errFamily'),
    changed: t('person.errChanged'),
  }[code]
  // A Worker from before this route knows nothing of it.
  return said || (r.status === 404 && !error ? t('person.errOld') : error || t('team.actionFailed'))
}

/** Somebody's script keys that still work, or null when that could not be read. An admin's list has everybody's, with whose it is. */
async function liveScriptKeys(id) {
  const r = await atMost(projectsRequest('GET', '/script-keys').catch(() => null))
  if (!r || !r.ok || !Array.isArray(r.data.keys)) return null
  // An older Worker does not say whose they are.
  if (r.data.keys.some((key) => !key.mine && !key.ownerId)) return null
  return r.data.keys.filter((key) => key.ownerId === id && !key.revokedAt && key.expiresAt > Date.now())
}

/** The first few names, each cut to a length that leaves room for the others, and how many more there are. */
function keyNames(keys) {
  const names = keys.slice(0, 4).map(({ name }) => {
    const letters = Array.from(name.replace(/\s+/g, ' '))
    return letters.length > 30 ? `${letters.slice(0, 29).join('')}…` : letters.join('')
  })
  return [...names, ...(keys.length > names.length ? [t('person.makeKeysMore', { n: keys.length - names.length })] : [])].join(', ')
}

/** What an owner has to know before somebody becomes an admin: how they get in, to check that it is really them, what stops, and what goes on. */
function makeAdminFacts(m, keys, give) {
  const day = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })
  const links = m.signIn && m.signIn.linked ? [ssoOf(m.signIn), googleOf(m.signIn)].filter(Boolean) : []
  const days = Array.isArray(m.passkeysAt) ? m.passkeysAt.filter((at) => Number(at) > 0).map(day) : []
  const rows = [
    m.email && [t('person.makeEmail'), emailText(m)],
    ...links.map((link) => [link.google ? 'Google' : t('person.makeSso'), [link.label, Number(link.linkedAt) > 0 ? day(link.linkedAt) : '', link.google && !GOOGLE_SIGN_IN ? t('signIn.googleUnused') : ''].filter(Boolean).join(' · ') || t('signIn.linkedOnly')]),
    m.passkeys && [t('person.makePasskeys'), days.length ? days.join('; ') : tPlural('passkeys.count', m.passkeys)],
  ].filter(Boolean)
  return [
    {
      title: rows.length ? t('person.makeCheck') : '',
      rows,
      text: [m.email ? '' : t('person.makeNoEmail'), links.length || m.passkeys ? '' : t('person.makeNoSignIn')].filter(Boolean).join(' '),
    },
    { title: t('person.makeStops'), text: give ? t('person.giveStopsWhat') : t('person.makeStopsWhat') },
    ...(give ? [{ text: t('person.giveKnow') }] : []),
    ...(!keys ? [{ text: t('person.makeKeysUnread') }] : keys.length ? [{
      title: tPlural('person.makeKeys', keys.length),
      // A line each for one or two. More would push the buttons off a phone, so then their names in one line.
      ...(keys.length > 2 ? { text: keyNames(keys) } : { rows: keys.map((key) => [key.name.replace(/\s+/g, ' '), `${t('settingsPage.keyMade', { date: day(key.createdAt) })} · ${key.lastUsedAt ? t('settingsPage.tokenUsed', { date: day(key.lastUsedAt) }) : t('settingsPage.tokenNeverUsed')}`]) }),
    }] : []),
  ]
}

/** Every role somebody could have instead, with what it means. An older Worker, and a family, have only members and admins. */
function pickPersonRole(id) {
  const m = personById(id)
  if (!m) return
  if (m.suspended) return askPersonRole(id, 'member')
  // The Worker refuses these two now, so that is said before one is picked. Whoever never chose hears of the question, not of a license.
  const waits = !licenseWaits('POST /team/members/role') ? '' : license.usedBy === 'company' ? t('license.waits') : t('license.answerWaits')
  const forCompanies = (value, note) => ({ value, note: waits ? `${waits}. ${note}` : note, off: !!waits })
  const options = [
    { value: 'member', note: t('person.memberNote') },
    ...(teamMay && !familyWords() ? [forCompanies('auditor', t('person.auditorNote')), forCompanies('people', t('person.peopleNote'))] : []),
    { value: 'admin', note: t('person.adminNote') },
  ].filter(({ value }) => value !== m.role).map((option) => ({ ...option, label: teamRoleLabel(option.value) }))
  openDangerConfirm({
    title: t('person.roleTitle', { name: teamMemberLabel(m) }),
    body: t('person.roleNow', { role: personRole(m) }),
    confirmLabel: t('person.rolePick'),
    tone: 'primary',
    choices: { options, selected: '', confirmLabel: () => t('person.rolePick') },
    // Nothing is changed yet: the next question says what stops, and whom to check.
    onConfirm: (_checked, done, _progress, role) => {
      done()
      return askPersonRole(id, role)
    },
  })
}

async function askPersonRole(id, role) {
  const make = role === 'admin'
  const give = role === 'auditor' || role === 'people'
  const mayAsk = orgMayAsk()
  const keys = make ? await liveScriptKeys(id) : []
  const m = personById(id)
  // Signed out, went on to another page, or was asked something else meanwhile.
  if (!m || personOpen !== id || !mayAsk()) return
  const name = teamMemberLabel(m)
  const wasAdmin = m.role === 'admin'
  const said = make ? { title: t('person.makeTitle', { name }), body: t('person.makeBody'), confirmLabel: t('person.makeAdmin') }
    : give ? { title: t('person.giveTitle', { name, role: teamRoleLabel(role) }), body: [role === 'auditor' ? t('person.auditorNote') : t('person.peopleNote'), t('person.giveBody'), wasAdmin ? t('person.giveAfterAdmin') : ''].filter(Boolean).join(' '), confirmLabel: t('person.give') }
      : wasAdmin ? { title: t('person.endTitle', { name }), body: t('person.endBody'), confirmLabel: t('person.endAdmin') }
        : { title: t('person.endRoleTitle', { name, role: personRole(m) }), body: t('person.endRoleBody'), confirmLabel: t('person.endRole') }
  if (m.suspended) said.body += ` ${t('person.endSuspended')}`
  openDangerConfirm({
    ...said,
    ...(make || give ? {
      facts: makeAdminFacts(m, keys, give),
      more: { label: make ? t('person.makeMore') : t('person.giveMore'), href: `/help/teams-and-approvals#${make ? 'make-somebody-an-admin-or-end-it' : 'auditor-and-people-manager'}` },
      tone: 'primary',
    } : {}),
    // The role changes only for an owner signed in as a person: with a token the keys would end and the change be refused.
    ...(keys && keys.length && AUTH_TOKEN === SESSION_AUTH ? { checkboxLabel: tPlural('person.keysOff', keys.length) } : {}),
    onConfirm: async (checked, done) => {
      let said
      let keysOff = 0
      let needsInvite = false
      const same = orgSamePerson()
      try {
        // First, so that none of them is an admin's for a moment. One that stays on stops the rest.
        for (const key of checked ? keys : []) {
          const off = await postTeam('/script-keys/revoke', { id: key.id })
          if (!same()) return
          if (!off.ok || !off.data.ok) throw new Error(off.data.error || t('team.actionFailed'))
          keysOff++
        }
        const r = await postTeam('/team/members/role', { id, role })
        if (!same()) return
        if (!r.ok || !r.data.ok) throw new Error(personRoleRefusal(r))
        needsInvite = (make || give) && r.data.needs_invite === true
        const kept = (r.data.made_owner || []).map((x) => x.name).filter(Boolean)
        said = [
          make ? t('person.made', { name }) : give ? t('person.given', { name, role: teamRoleLabel(role) }) : wasAdmin ? t('person.ended', { name }) : t('person.endedRole', { name }),
          kept.length ? t('person.nowOwner', { lockers: kept.join(', ') }) : '',
          r.data.backup_tokens_ended ? tPlural('person.tokensEnded', r.data.backup_tokens_ended) : '',
          !r.data.invites_ended ? '' : make || give ? tPlural('person.oldInvitesEnded', r.data.invites_ended) : tPlural('person.invitesEnded', r.data.invites_ended),
          (make || give) && r.data.made_invites_ended ? tPlural('person.invitesEnded', r.data.made_invites_ended) : '',
          needsInvite ? t('person.needsInvite') : '',
        ].filter(Boolean).join(' ')
        // Who runs which locker is another answer now.
        await Promise.all([loadTeam(), atMost(loadTeams())])
      } catch (e) {
        if (!same()) return
        said = e.message || t('team.actionFailed')
      }
      if (keysOff) said = `${said} ${tPlural('person.keysEnded', keysOff)}`
      done()
      keepPersonFocus()
      if (needsInvite) showToast(said, { action: t('signIn.invite'), duration: 30000, onAction: () => copySignInInvite(id) })
      else showToast(said)
    },
  })
}

/** Another address for somebody else. Your own is in Settings > General. What goes on and what ends: src/email-codes/address.ts. */
function askPersonEmail(id) {
  const m = personById(id)
  if (!m) return
  const [extra, field, error] = ['person-email-extra', 'person-email-new', 'person-email-error'].map((x) => document.getElementById(x))
  const name = teamMemberLabel(m)
  const has = !!(m.passkeys || (m.signIn && m.signIn.linked))
  // A confirmed address may have been their only way in, with a code. While tokens are on, somebody without one may have a token.
  const stuck = !m.suspended && !has && (!TOKEN_SIGN_IN || m.emailConfirmed === true)
  const same = orgSamePerson()
  let open = true
  openDangerConfirm({
    title: t('person.emailTitle', { name }),
    body: t('person.emailBody'),
    confirmLabel: t('accountNote.save'),
    tone: 'primary',
    ...(has || stuck ? { facts: [{ text: has ? t('person.emailKeeps') : t('person.makeNoSignIn') }] } : {}),
    onConfirm: async (_checked, done) => {
      const say = (message) => {
        if (!open) return
        error.textContent = message
        document.getElementById('confirm-accept-btn').disabled = false
        field.focus()
      }
      const email = field.value.trim()
      if (!email && !m.child) return say(t('team.needEmail'))
      if (email === (m.email || '')) return done()
      const r = await postTeam('/team/profile', { id, email: email || null }).catch(() => null)
      if (!same()) return
      if (!r || !r.ok || !r.data.ok) {
        const { code, error: words } = r ? r.data : {}
        return say(code === 'email_taken' ? t('team.duplicateEmail') : code === 'email_invalid' ? t('person.emailInvalid') : signInRefusal(code, words) || t('team.actionFailed'))
      }
      await loadTeam()
      if (!same()) return
      done()
      keepPersonFocus()
      const needsInvite = r.data.needs_invite === true || stuck
      const said = [t('accountNote.saved'), r.data.invites_ended ? tPlural('person.oldInvitesEnded', r.data.invites_ended) : '', needsInvite ? t('person.needsInvite') : ''].filter(Boolean)
      if (needsInvite) showToast(said.map((x) => x.replace(/\.?$/, '.')).join(' '), { action: t('signIn.invite'), duration: 30000, onAction: () => copySignInInvite(id) })
      else showToast(said.join('. '))
    },
    onClose: () => {
      open = false
      field.value = error.textContent = ''
      extra.style.display = 'none'
    },
  })
  field.value = m.email || ''
  error.textContent = ''
  extra.style.display = ''
  field.onkeydown = (event) => {
    if (event.key === 'Enter' && !event.isComposing) return runConfirmAction()
  }
  field.focus()
}

// ── People who were removed ───────────────────────────────────────────────

/** The answer of GET /team/members/removed, false when it could not be read, null before. */
let removedPeople = null

async function loadRemoved() {
  const newest = orgNewest('/team/members/removed')
  const r = await atMost(projectsRequest('GET', '/team/members/removed').catch(() => null))
  if (!newest()) return
  removedPeople = !!r && r.ok && Array.isArray(r.data.people) && r.data
  if (personOpen === 'removed') renderRemoved()
}

const removedLabel = (p) => p.name || p.email || t('legalHold.somebody')
const removedStops = { on_hold: () => t('legalHold.kept'), locker_waits: () => t('peopleGone.waits') }

function renderRemoved() {
  const people = removedPeople ? removedPeople.people : []
  // Its place in the list: no text of a person is in what a click runs.
  const rows = people.map((p, i) => {
    const about = [p.email, t('peopleGone.day', { date: formatDateUI(p.removed_at, { year: 'numeric', month: 'short', day: 'numeric' }) }), p.stops ? (removedStops[p.stops] || removedStops.on_hold)() : '']
    return `<div class="org-stream org-pair"><span class="org-stream-about"><b>${escHtml(removedLabel(p))}</b><small>${escHtml(about.filter(Boolean).join(' · '))}</small></span>${p.stops ? '' : `<button type="button" class="digest-btn danger" id="gone-erase-${i}" aria-label="${escHtml(t('peopleGone.eraseOne', { name: removedLabel(p) }))}" data-onclick="askErase(${i})">${escHtml(t('peopleGone.erase'))}</button>`}</div>`
  })
  document.getElementById('people-gone-body').innerHTML = removedPeople === null ? `<p class="digest-note">${escHtml(t('activity.loading'))}</p>`
    : removedPeople === false ? `<p class="digest-note" role="alert">${escHtml(t('peopleGone.unread'))}</p>`
      : rows.join('') || `<p class="digest-note">${escHtml(t('peopleGone.none'))}</p>`
}

/** Why the Worker did not, in the person's language. */
function eraseRefusal({ data }) {
  const said = { locker_waits: t('peopleGone.waits'), erased: t('peopleGone.errDone'), not_removed: t('peopleGone.errHere') }[data.code]
  return said || heldBack(data, t('legalHold.keptName')).error || t('team.actionFailed')
}

function askErase(i) {
  const p = removedPeople && removedPeople.people[i]
  if (!p) return
  openDangerConfirm({
    title: t('peopleGone.ask', { name: removedLabel(p) }),
    body: t('peopleGone.body'),
    facts: [
      ...(removedPeople.sync ? [{ title: t('peopleGone.syncTitle'), text: t('peopleGone.sync') }] : []),
      { title: t('peopleGone.staysTitle'), text: t('peopleGone.stays') },
      { title: t('peopleGone.outsideTitle'), text: t('peopleGone.outside') },
    ],
    more: { label: t('peopleGone.more'), href: '/help/teams-and-approvals#erase-a-removed-persons-name' },
    confirmLabel: t('peopleGone.erase'),
    onConfirm: async (_checked, done) => {
      const same = orgSamePerson()
      let said
      try {
        const r = await postTeam('/team/members/erase', { id: p.id })
        if (!same()) return
        said = r.ok && r.data.ok ? t('peopleGone.done', { name: shownName(r.data.name) }) : eraseRefusal(r)
        await Promise.all([loadRemoved(), loadTeam()])
      } catch {
        said = t('team.actionFailed')
      }
      if (!same()) return
      if (personOpen === 'removed' && removedPeople && !removedPeople.people.length) showPeopleList()
      done()
      keepPersonFocus()
      showToast(said)
    },
  })
}

// ── Moving around ─────────────────────────────────────────────────────────

const personPageTitle = () => ({ add: 'people-add-title', removed: 'people-gone-title' }[personOpen] || 'people-one-title')

function openPerson(id) {
  personOpen = id
  if (id === 'removed') void loadRemoved()
  renderPeople()
  document.getElementById(personPageTitle()).focus()
}

function closePerson() {
  const from = personOpen
  showPeopleList()
  document.getElementById({ add: 'people-add-btn', removed: 'person-gone' }[from] || `person-line-${from}`)?.focus()
}

/** Also on arriving at the tab: it starts with the list. */
function showPeopleList() {
  personOpen = ''
  renderPeople()
}

/** After an action: the button that was pressed may be gone, and the person with it. */
function keepPersonFocus() {
  const at = document.activeElement
  // Of a question that just closed, the browser takes the focus away only later.
  const closed = at?.closest?.('#confirm-dialog:not(.open)')
  if (at && at !== document.body && at.isConnected !== false && !closed) return
  document.getElementById(personOpen === 'add' ? 'team-add-btn' : personOpen ? personPageTitle() : 'team-page-title')?.focus()
}

/** The form for somebody new, also from Family Controls. */
function openAddPerson() {
  settingsLeaveForTeam()
  openPerson('add')
}

/** Which locker they join is asked only where there is more than one answer. */
function renderAddPerson() {
  renderFamilyAdd()
  const manages = managesPeople()
  const asks = !manages && asksForLocker()
  showTeamPart('team-add-team', asks)
  showTeamPart('team-add-note', asks || manages)
  if (asks) renderTeamAddTeams()
  else if (manages) document.getElementById('team-add-note').textContent = t('people.addNote')
}

/** A locker's page, from anywhere: it is the same one everywhere. */
function openLocker(id, part) {
  if (!settingsIsOpen() || settingsSectionShown() !== 'teams') void openSettings('teams')
  openTeamPane(id, part)
}

/** Nothing of one person stays for the next. */
function forgetPeople() {
  personOpen = ''
  teamMay = null
  removedPeople = null
  teamRemoved = 0
  document.getElementById('people-gone-body').innerHTML = ''
  for (const id of ['people-find', 'team-one-find', 'locker-find', 'all-lockers-find']) document.getElementById(id).value = ''
  forgetAllLockers()
  forgetLockerPage()
}
