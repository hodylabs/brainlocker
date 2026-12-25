// Settings > Sign-in > Directory groups (/settings/scim/groups): which locker each of the provider's
// groups gives. The page is one of ORG_PAGES in organization.js, listed while account sync is on. Names of groups and
// people come from the provider: a row carries only its number in what a change runs.

/** null: not read, or it failed. */
let syncGroups = null
/** Accounts from before the directory, which a group brings in only after the owner confirms them. For the owner alone. */
let syncWaiting = []
let syncGroupsFailed = false
const GROUP_NAMES_SHOWN = 5

function syncGroupsLineState() {
  if (syncGroupsFailed) return [t('organization.stateUnread'), true]
  if (!syncGroups) return ['']
  const linked = syncGroups.filter((g) => g.locker).length
  return [[linked ? tPlural('syncGroups.linkedCount', linked) : t('syncGroups.noneLinked'), syncWaiting.length ? tPlural('syncGroups.waitingCount', syncWaiting.length) : ''].filter(Boolean).join(' · '), syncWaiting.length > 0]
}

async function loadSyncGroups() {
  const r = await orgRead('/settings/scim/groups')
  if (!r) return
  syncGroupsFailed = !r.ok || !Array.isArray(r.data.groups)
  if (!syncGroupsFailed) {
    syncGroups = r.data.groups
    syncWaiting = r.data.waiting || []
  }
  renderSyncGroups()
}

function groupNames(people) {
  const names = people.slice(0, GROUP_NAMES_SHOWN).map((p) => p.name || p.id).join(', ')
  return people.length > GROUP_NAMES_SHOWN ? t('syncGroups.andMore', { names, n: people.length - GROUP_NAMES_SHOWN }) : names
}

const groupLockerName = (locker) => placeName(locker) || t('organization.anotherLocker')

function syncGroupRow(g, i) {
  const current = g.locker ? g.locker.id : ''
  const lines = [
    [tPlural('syncGroups.people', g.people), g.placed ? tPlural('syncGroups.placed', g.placed) : ''].filter(Boolean).join(' · '),
    g.admins.length ? t('syncGroups.addByHand', { names: groupNames(g.admins) }) : '',
  ]
  // Open ones this person manages. The one the group has now stays in the list whatever it is.
  const own = openTeams().filter((team) => team.role === 'owner')
  const choices = [...(current && !own.some((team) => team.id === current) ? [g.locker] : []), ...own]
  // Not linking it any more takes away, so that stays.
  const waits = licenseWaits('PUT /settings/scim/groups/:id')
  const option = (id, name) => `<option value="${escAttr(id)}"${id === current ? ' selected' : waits && id ? ' disabled' : ''}>${escHtml(name)}</option>`
  const control = settingsIsOwner()
    ? `<span class="team-select-wrap"><select class="team-select" id="sync-group-${i}" aria-label="${escAttr(t('syncGroups.lockerFor', { group: g.name }))}" aria-describedby="license-note-groups"${waits && !current ? ' disabled' : ''} data-onchange="pickGroupLocker(${i}, this.value)">${option('', t('syncGroups.notLinked'))}${choices.map((l) => option(l.id, groupLockerName(l))).join('')}</select><i class="ti ti-chevron-down"></i></span>`
    : `<small>${escHtml(g.locker ? groupLockerName(g.locker) : t('syncGroups.notLinked'))}</small>`
  return `<div class="org-stream org-pair"><div class="org-stream-about"><b>${escHtml(g.name)}</b>${lines.filter(Boolean).map((l) => `<small>${escHtml(l)}</small>`).join('')}</div>${control}</div>`
}

/** Who gave them this address: they may have done it themselves, to be taken for somebody else. */
function waitingSetBy(p) {
  if (!p.setBy) return t('syncGroups.setByUnknown')
  const date = formatDateUI(p.setBy.at, { year: 'numeric', month: 'short', day: 'numeric' })
  if (p.setBy.who === 'self') return t('syncGroups.setBySelf', { date })
  return p.setBy.who === 'directory' ? t('syncGroups.setByDirectory', { date }) : t('syncGroups.setByAdmin', { name: p.setBy.name || t('syncGroups.someAdmin'), date })
}

function waitingSince(p) {
  if (p.since === 'before') return t('syncGroups.sinceBefore')
  return p.since === 'changed' ? t('syncGroups.sinceChanged') : t('syncGroups.sinceUnknown')
}

const waitingAddress = (p) => p.address || t('syncGroups.noAddress')

function syncWaitingRow(p, i) {
  const lines = [
    waitingAddress(p),
    p.directoryName && p.directoryName.toLowerCase() !== (p.address || '').toLowerCase() ? t('syncGroups.inDirectory', { name: p.directoryName }) : '',
    waitingSince(p),
    waitingSetBy(p),
    t('syncGroups.waitsFor', { groups: p.groups.join(', ') }),
  ]
  const button = settingsIsOwner()
    ? `<button type="button" class="digest-btn" id="sync-waiting-${i}" aria-label="${escAttr(t('syncGroups.confirmOne', { name: p.name, address: waitingAddress(p) }))}" aria-describedby="license-note-groups"${licenseWaits('POST /settings/scim/groups/confirm') ? ' disabled' : ''} data-onclick="askConfirmPerson(${i})">${escHtml(t('syncGroups.confirm'))}</button>`
    : ''
  return `<div class="org-stream org-pair"><div class="org-stream-about"><b>${escHtml(p.name)}</b>${lines.filter(Boolean).map((l) => `<small>${escHtml(l)}</small>`).join('')}</div>${button}</div>`
}

function askConfirmPerson(i) {
  const person = syncWaiting[i]
  if (!person || !settingsIsOwner()) return
  orgError('sync-groups-error', '')
  openDangerConfirm({
    title: t('syncGroups.confirmTitle', { name: person.name }),
    body: [
      t('syncGroups.confirmBody', { address: waitingAddress(person), groups: person.groups.join(', ') }),
      [waitingSince(person), waitingSetBy(person)].join('. ') + '.',
      t('syncGroups.confirmEnds'),
    ].join('\n\n'),
    confirmLabel: t('syncGroups.confirm'),
    tone: 'primary',
    onConfirm: async (_checked, done) => {
      const view = orgView
      const same = orgSamePerson()
      const r = await orgSave('POST', '/settings/scim/groups/confirm', { id: person.id, seen: person.seen }, '/settings/scim/groups')
      if (r) await loadSyncGroups()
      done()
      if (!same()) return
      if (r.ok) showToast(r.data.added ? tPlural('syncGroups.confirmed', r.data.added) : t('syncGroups.confirmedOnly'))
      else if (view === orgView) orgError('sync-groups-error', r.error)
      else showToast(r.error)
      if (view === orgView) orgFocus(syncWaiting.length ? `sync-waiting-${Math.min(i, syncWaiting.length - 1)}` : 'org-title-groups')
    },
  })
}

function renderSyncGroups() {
  orgAt('sync-waiting-list').innerHTML = syncWaiting.map(syncWaitingRow).join('')
  orgAt('sync-waiting').hidden = !syncWaiting.length
  orgAt('sync-groups-list').innerHTML = (syncGroups || []).map(syncGroupRow).join('')
  const note = syncGroupsFailed ? t('syncGroups.unread') : syncGroups && !syncGroups.length ? t('syncGroups.none') : ''
  orgAt('sync-groups-note').textContent = note
  orgAt('sync-groups-note').hidden = !note
  orgAt('sign-in-owner-note').hidden = settingsIsOwner()
  orgAt('sign-in-owner-note').textContent = notOwnerNote()
  renderOrgLists()
}

/** Nothing changes before the question is answered, so the choice goes back to what is saved meanwhile. */
async function pickGroupLocker(i, locker) {
  const group = (syncGroups || [])[i]
  if (!group || !settingsIsOwner() || locker === (group.locker ? group.locker.id : '')) return
  orgError('sync-groups-error', '')
  if (!locker) {
    renderSyncGroups()
    orgFocus(`sync-group-${i}`)
    return askUnlinkGroup(group)
  }
  const view = orgView
  const mayAsk = orgMayAsk()
  orgAt(`sync-group-${i}`).disabled = true
  const r = await orgRequest('PUT', `/settings/scim/groups/${encodeURIComponent(group.id)}?preview=1`, { locker })
  if (view !== orgView) return
  renderSyncGroups()
  orgFocus(`sync-group-${i}`)
  if (!r.ok) return orgError('sync-groups-error', r.error)
  if (mayAsk()) askLinkGroup(group, r.data)
}

function askLinkGroup(group, { locker, adds, waiting = [], admins, atLimit }) {
  openDangerConfirm({
    title: t('syncGroups.linkTitle', { group: group.name, locker: groupLockerName(locker) }),
    body: [
      adds.length ? tPlural('syncGroups.comeIn', adds.length, { names: groupNames(adds) }) : t('syncGroups.nobodyComesIn'),
      waiting.length ? tPlural('syncGroups.waitFirst', waiting.length, { names: groupNames(waiting.map((p) => ({ name: `${p.name} (${waitingAddress(p)})` }))) }) : '',
      admins.length ? t('syncGroups.adminsByHand', { names: groupNames(admins) }) : '',
      atLimit > 0 ? tPlural('syncGroups.atLimit', atLimit) : '',
      group.locker ? t('syncGroups.lastStays', { locker: groupLockerName(group.locker) }) : '',
    ].filter(Boolean).join('\n\n'),
    confirmLabel: t('syncGroups.link'),
    tone: 'primary',
    onConfirm: (_checked, done) => changeGroupLink(group, 'PUT', '', { locker: locker.id }, done, (d) => [tPlural('syncGroups.linked', d.added), d.stayed && tPlural('syncGroups.stayed', d.stayed)]),
  })
}

function askUnlinkGroup(group) {
  openDangerConfirm({
    title: t('syncGroups.unlinkTitle', { group: group.name, locker: groupLockerName(group.locker) }),
    body: t('syncGroups.unlinkBody'),
    confirmLabel: t('syncGroups.unlink'),
    onConfirm: (_checked, done) => changeGroupLink(group, 'DELETE', '/link', undefined, done, (d) => [t('syncGroups.unlinked'), d.stayed && tPlural('syncGroups.stayed', d.stayed)]),
  })
}

async function changeGroupLink(group, method, path, body, done, said) {
  const view = orgView
  const same = orgSamePerson()
  const r = await orgSave(method, `/settings/scim/groups/${encodeURIComponent(group.id)}${path}`, body, '/settings/scim/groups')
  if (r) await loadSyncGroups()
  done()
  if (!same()) return
  if (r.ok) showToast(said(r.data).filter(Boolean).join(' '))
  else if (view === orgView) orgError('sync-groups-error', r.error)
  else showToast(r.error)
  if (view === orgView) orgFocus(`sync-group-${(syncGroups || []).findIndex((g) => g.id === group.id)}`)
}

function forgetSyncGroups() {
  syncGroups = null
  syncWaiting = []
  syncGroupsFailed = false
  renderSyncGroups()
}
