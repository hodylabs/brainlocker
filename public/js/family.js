// Settings > Family Controls: who is a parent and who is a child, and what a parent sees of one child. Only while a family
// uses this Brain Locker, for the owner and for parents; anybody who is asked to become a child account gets the question on
// Home. The Worker (src/family/) decides all of it. Everything a child wrote, and what their apps call themselves, goes
// through escHtml() and is shown as text only. One view at a time: leaving one drops it, so nothing stays for the next person.

/** What GET /family/me said: { owner, kind, question }, { signIn } for somebody here with a token, or null while not known. */
let familyMe = null
let familyMeAsks = 0
let familyMeRead = null
/** GET /family, while its page is open. */
let family = null
/** The view on screen: { view, person, up, ... }, where `up` is the one before it and `from` the line that led on. Null while closed. */
let familyAt = null
/** Bumped with every view, so a late answer never lands in another one. */
let familyView = 0
/** Bumped when the page passes to somebody else. */
let familyViewer = 0
/** The question of confirm-sheet.js that this page asked last. */
let familyConfirm = 0

const familyEl = (id) => document.getElementById(id)

/** One request, never thrown. The header is what tells the Worker that a browser asks: a token alone gets a 404. */
async function familyRequest(method, path, body) {
  try {
    const res = await fetch(`${WORKER_URL}${path}`, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${AUTH_TOKEN}`, 'X-SB-Session': '1' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
    return { ok: res.ok, status: res.status, data: (await res.json().catch(() => null)) || {} }
  } catch {
    return { ok: false, status: 0, data: {} }
  }
}

function familyError(r) {
  const known = {
    not_family: 'family.errNotFamily',
    admin_not_child: 'family.errAdmin',
    roles_held: 'family.errRoles',
    changed: 'family.errChanged',
    synced_note: 'family.synced',
    too_large: 'family.errTooLarge',
    search_unavailable: 'family.errSearch',
    id_taken: 'family.errTaken',
  }[r.data.code]
  return known ? t(known) : r.status === 404 ? t('team.oldPage') : t('team.actionFailed')
}

// ── Who this is ───────────────────────────────────────────────────────────

/** Asked after each read of the lockers, and only in a family. Anybody else loses what was on screen. */
function syncFamily() {
  familyMeRead = familyWords() ? readFamilyMe() : (forgetFamily(), null)
  // A company from now on: the section is empty, so whoever is in it goes on to one that is there.
  if (!familyMeRead && settingsIsOpen() && settingsSectionShown() === 'family') {
    void showSettingsSection('general')
    focusSettingsNav()
  }
  return familyMeRead
}

async function readFamilyMe() {
  const asked = ++familyMeAsks
  const r = await familyRequest('GET', '/family/me')
  if (asked !== familyMeAsks) return
  const { code, owner, kind, question } = r.data
  if (r.ok) familyMe = { owner: owner === true, kind: kind || null, question: !!question }
  else if (code === 'sign_in_first') familyMe = { signIn: true }
  else if (code === 'sign_in_to_answer') familyMe = { signInToAnswer: true }
  else if (r.status === 404) familyMe = {}
  else return // Not reached: what is known stays.
  renderFamilyParts()
}

const familyIsMine = () => familyWords() && !!familyMe && (!!familyMe.signIn || !!familyMe.owner || familyMe.kind === 'parent')

/** Whether the page is there for this person, once that is known. */
async function familyIsHere() {
  if (!lockers) await atMost(teamsRead || loadTeams())
  if (familyMeRead) await atMost(familyMeRead)
  return familyIsMine()
}

/** The entry in Settings, and the question on Home. */
function renderFamilyParts() {
  familyEl('settings-nav-family').hidden = !familyIsMine()
  familyEl('family-question').hidden = !(familyMe && familyMe.question)
  familyEl('family-question-sign-in').hidden = !(familyMe && familyMe.signInToAnswer)
  renderFamilyAdd()
  if (settingsSectionShown() !== 'family') return
  if (!familyIsMine()) {
    if (familyAt) void showSettingsSection('general')
  } else if (!familyAt && settingsIsOpen()) void loadFamily() // The same person signed in again.
}

/** Leaves nothing for the next person, or when a company uses this from now on. */
function forgetFamily() {
  familyViewer++
  familyMeAsks++
  closeFamily()
  familyMe = familyMeRead = null
  renderFamilyParts()
}

// ── The question ──────────────────────────────────────────────────────────

async function answerFamily(yes) {
  const viewer = familyViewer
  const buttons = ['family-yes', 'family-no'].map(familyEl)
  const error = familyEl('family-question-error')
  error.hidden = true
  buttons.forEach((b) => { b.disabled = true })
  const r = await familyRequest('POST', '/family/me/answer', { yes })
  buttons.forEach((b) => { b.disabled = false })
  if (viewer !== familyViewer) return
  // 404: nothing is asked any more.
  if (!r.ok && r.status !== 404) {
    error.textContent = familyError(r)
    error.hidden = false
    return
  }
  showToast(!r.ok ? t('family.askedNoMore') : yes ? t('family.saidYes') : t('family.saidNo'))
  familyEl('home-greeting').focus()
  await syncFamily()
}

// ── The section, and the way between its views ────────────────────────────

/** `#family`, from a notice. For anybody it is not meant for it is a link to nothing. */
async function handleFamilyLink() {
  if (window.location.hash !== '#family' || !AUTH_TOKEN || !(await familyIsHere())) return
  history.replaceState(null, '', window.location.pathname + window.location.search)
  await openSettings('family')
}
window.addEventListener?.('hashchange', handleFamilyLink)

async function showFamilySection() {
  closeFamily()
  familyAt = { view: 'people' }
  renderFamily()
  const here = await familyIsHere()
  if (settingsSectionShown() !== 'family') return
  if (here) return loadFamily()
  await showSettingsSection('general')
  familyEl('settings-nav-general')?.focus()
}

/** Whatever way out: the views, what was typed, and a question that names something of a child. */
function closeFamily() {
  familyView++
  if (familyConfirm && familyConfirm === confirmGeneration) {
    if (familyEl('confirm-dialog').classList.contains('open')) closeConfirm()
    familyEl('confirm-title').textContent = familyEl('confirm-body').textContent = ''
  }
  familyConfirm = 0
  family = familyAt = null
  renderFamily()
}

function askFamily(question) {
  familyConfirm = openDangerConfirm(question)
}

/** A request of this view, or null when the view is gone by then or the answer took the person elsewhere. */
async function familyAsk(method, path, body) {
  const [view, viewer] = [familyView, familyViewer]
  const r = await familyRequest(method, path, body)
  if (view !== familyView) {
    if (method !== 'GET' && !r.ok && viewer === familyViewer) showToast(familyError(r))
    return null
  }
  if (r.data.code === 'sign_in_first') {
    familyMe = { signIn: true }
    familyAt = { view: 'people' }
    renderFamily()
    return null
  }
  if (r.status !== 404 || familyAt.editing) return r // What is being typed is not taken away.
  // Whoever or whatever it was is not there any more, or not for this person.
  if (path === '/family') {
    familyMe = {}
    renderFamilyParts()
    return null
  }
  showToast(t('family.gone'))
  if (familyAt.item !== undefined) openFamilyList(familyAt.up.view, familyAt.up.up)
  else if (method !== 'GET' && FAMILY_LISTS[familyAt.view]) openFamilyList(familyAt.view, familyAt.up)
  else void loadFamily()
  return null
}

function goFamily(next, focus = 'family-title') {
  familyView++
  familyAt = next
  renderFamily()
  familyEl(focus)?.focus()
  if (next.view === 'person' && next.person.kind === 'child' && next.week === undefined) void loadFamilyWeek()
}

/** The week of a child. Not known yet when their page was left before it came: then it is asked for again. */
async function loadFamilyWeek() {
  const at = familyAt
  const r = await familyAsk('GET', familyPath())
  if (!r) return
  at.week = r.ok ? r.data.week : null
  renderFamily()
}

/** One view back, to the line that led here. */
function backFamily() {
  if (!familyAt || !familyAt.up) return
  if (familyAt.editing) return cancelFamilyEdit()
  goFamily(familyAt.up, familyAt.up.from)
}

/** Reads the first page again. `focus`: the line to give the keyboard to, for whoever is on the page already. */
async function loadFamily(focus) {
  familyView++
  familyAt = { view: 'people' }
  renderFamily()
  if (familyMe.signIn) return
  const r = await familyAsk('GET', '/family')
  if (!r) return
  family = r.ok ? r.data : null
  familyAt.failed = !r.ok
  renderFamily()
  if (focus) familyEl(focus)?.focus()
}

const familyPath = (rest = '') => `/family/people/${encodeURIComponent(familyAt.person.id)}${rest}`

function openFamilyPerson(i) {
  const person = family.people[i]
  if (!person) return
  familyAt.from = `family-line-${i}`
  goFamily({ view: 'person', person, index: i, up: familyAt })
}

/** The lists behind a child's page: how each is asked for a next page, and drawn. */
const FAMILY_LISTS = {
  notes: { icon: 'notes', name: () => t('family.notes'), rows: 'notes', page: 'before', none: () => t('family.noNotes'), row: familyNoteLine },
  skills: { icon: 'books', name: () => t('family.skills'), rows: 'skills', none: () => t('family.noSkills'), row: familySkillLine },
  trash: { icon: 'trash', name: () => t('family.trash'), rows: 'notes', page: 'before', none: () => t('family.noTrash'), row: familyTrashRow, about: (at) => (at.days ? t('family.trashAbout', { n: at.days }) : '') },
  apps: { icon: 'plug', name: () => t('family.apps'), rows: 'apps', page: 'after', whole: true, none: () => t('family.noApps'), row: familyAppRow, about: () => t('family.limits') },
  // Behind a note, not on the page of the person.
  versions: { name: () => t('family.versions'), rows: 'versions', page: 'before', none: () => t('family.noVersions'), row: familyVersionLine, path: (at) => `/notes/${encodeURIComponent(at.up.item.id)}/versions` },
  activity: { icon: 'activity', name: () => t('family.activity'), rows: 'events', page: 'offset', none: () => t('family.noActivity'), row: familyEventRow, about: (at) => (at.reads === false ? t('family.readsOff') : '') },
}

const familyListPath = (at) => (FAMILY_LISTS[at.view].path ? FAMILY_LISTS[at.view].path(at) : `/${at.view}`)

/** `up`: the page it belongs to. */
function openFamilyList(view, up = familyAt) {
  up.from = `family-line-${view}`
  goFamily({ view, person: up.person, up, rows: [] })
  return loadFamilyRows()
}

/** The first rows, or the next ones. */
async function loadFamilyRows() {
  const at = familyAt
  const list = FAMILY_LISTS[at.view]
  const more = familyEl('family-more')
  if (more) more.disabled = true
  const had = at.rows.length
  const rows = []
  let next = at.next
  let r
  do {
    r = await familyAsk('GET', familyPath(`${familyListPath(at)}${next ? `?${list.page}=${encodeURIComponent(next)}` : ''}`))
    if (!r) return
    if (r.ok) {
      rows.push(...r.data[list.rows])
      next = r.data.next || null
    }
    // The apps come in two parts, and the second is mostly empty: read to the end, as the person's own list is (ai-apps.js).
  } while (r.ok && next && list.whole)
  if (r.ok) {
    at.rows.push(...rows)
    Object.assign(at, { next, days: r.data.retention_days, reads: r.data.reads, read: true, failed: false })
  } else at.failed = true
  renderFamily()
  if (had) (familyEl(`family-line-${had}`) || familyEl('family-more') || familyEl('family-title')).focus()
}

async function openFamilyItem(i) {
  const list = familyAt
  const row = list.rows[i]
  if (!row) return
  list.from = `family-line-${i}`
  goFamily({ view: { notes: 'note', versions: 'version' }[list.view] || 'skill', person: list.person, up: list, index: i, item: null })
  await loadFamilyItem()
}

async function loadFamilyItem() {
  const at = familyAt
  const row = at.up.rows[at.index]
  const r = await familyAsk('GET', familyPath(`${familyListPath(at.up)}/${encodeURIComponent(row.id ?? row.seq)}`))
  if (!r) return
  at.item = r.ok ? r.data.note || r.data.skill || r.data.version : null
  at.failed = !r.ok
  renderFamily()
}

function againFamily() {
  familyAt.failed = false
  if (familyAt.view === 'people') return loadFamily('family-title')
  renderFamily()
  familyEl('family-title').focus()
  return familyAt.item === undefined ? loadFamilyRows() : loadFamilyItem()
}

// ── Drawing ───────────────────────────────────────────────────────────────

function familyLine(id, icon, name, state, call) {
  return `
    <button type="button" class="integration-category-row" id="family-line-${id}" data-onclick="${call}">
      <i class="ti ti-${icon}" aria-hidden="true"></i>
      <span class="integration-category-name">${escHtml(name)}</span>
      <span class="integration-category-summary">${escHtml(state)}</span>
      <i class="ti ti-chevron-right integration-category-chevron" aria-hidden="true"></i>
    </button>`
}

const familyNote = (text) => (text ? `<p class="digest-note">${escHtml(text)}</p>` : '')
const familyDay = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })

function familyKind(p) {
  if (p.waiting) return t('family.waiting')
  return p.kind === 'parent' ? t('family.parent') : p.kind === 'child' ? t('family.child') : t('family.neither')
}

function familyPeopleHtml() {
  if (familyMe && familyMe.signIn) {
    return `${familyNote(t('family.signInFirst'))}<div class="team-actions-row">${familyButton('signout', t('family.signOut'), 'logout()')}${familyButton('passkey', t('family.addPasskey'), "showSettingsSection('sign-in')")}</div>`
  }
  if (!family) return ''
  const parent = family.you.kind === 'parent'
  const lines = family.people.map((p, i) => (family.owner || p.can_open
    ? familyLine(i, p.kind === 'child' ? 'mood-kid' : 'user', p.id === family.you.id ? t('family.you', { name: p.name }) : p.name, familyKind(p), p.can_open ? `openFamilyPerson(${i})` : `markFamilyPerson(${i})`)
    : '')).join('')
  return familyNote(family.owner && !parent ? t('family.ownerAbout') : t('family.about'))
    + (lines || familyNote(t('family.nobody')))
    + (parent ? `
      <div class="team-open-row" id="family-open-row">
        <i class="ti ti-eye" aria-hidden="true"></i>
        <span>${escHtml(t('family.letIn'))}</span>
        <label class="sb-switch"><input type="checkbox" class="sb-switch-input" id="family-open"${family.you.open_to_parents ? ' checked' : ''} aria-label="${escHtml(t('family.letIn'))}" aria-describedby="family-open-note" data-onchange="setFamilyOpen(this)" /><span class="sb-switch-track"><span class="sb-switch-knob"></span></span></label>
      </div>
      <p class="digest-note" id="family-open-note">${escHtml(t('family.letInAbout'))}</p>` : '')
    + (family.owner ? `<div class="team-actions-row org-end">${familyButton('add', t('family.add'), 'openAddPerson()')}</div>` : '')
}

const familyButton = (id, label, call, danger = '') => `<button type="button" class="digest-btn${danger}" id="family-${id}" data-onclick="${call}">${escHtml(label)}</button>`

function familyPersonHtml() {
  const { person, week, index } = familyAt
  const child = person.kind === 'child'
  const counts = week && [
    tPlural('family.saved', week.saved), tPlural('family.changed', week.changed), tPlural('family.deleted', week.deleted),
    ...(week.read === null ? [] : [tPlural('family.read', week.read)]),
  ].join(' · ')
  return (child ? `<p class="digest-note" id="family-week" role="status">${escHtml(counts ? t('family.week', { counts }) : week === null ? t('family.weekUnread') : t('activity.loading'))}</p>` : familyNote(t('family.readOnly')))
    + Object.entries(FAMILY_LISTS).filter(([id, l]) => !l.path && (child || id === 'notes' || id === 'skills')).map(([id, l]) => familyLine(id, l.icon, l.name(), '', `openFamilyList('${id}')`)).join('')
    + (family.owner ? familyLine('mark', 'user-cog', t('family.markLine'), familyKind(person), `markFamilyPerson(${index})`) : '')
    + (child ? `<div class="family-foot">${familyNote(t('family.limits'))}${week && week.read === null ? familyNote(t('family.readsOff')) : ''}</div>` : '')
}

function familyListHtml() {
  const list = FAMILY_LISTS[familyAt.view]
  if (!familyAt.read) return ''
  return familyNote(list.about ? list.about(familyAt) : '')
    + (familyAt.rows.length ? familyAt.rows.map(list.row).join('') : familyNote(list.none()))
    + (familyAt.next ? `<div class="org-end">${familyButton('more', t('activity.more'), 'loadFamilyRows()')}</div>` : '')
}

function familyNoteLine(note, i) {
  return familyLine(i, 'note', note.preview.trim() || t('family.empty'), familyDay(note.created_at), `openFamilyItem(${i})`)
}

const familyMinute = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
/** For a line on a phone: the time or, of another year, the year. The page of the version has both. */
const familyShortDate = (at) => formatDateUI(at, { month: 'short', day: 'numeric', ...(new Date(at).getFullYear() === new Date().getFullYear() ? { hour: 'numeric', minute: '2-digit' } : { year: 'numeric' }) })
/** Who changed the text of that version, which ended it. "child" is the person whose locker it is. */
const familyBy = (v) => (v.by === 'child' ? familyAt.person.name : v.by === 'you' ? t('family.byYou') : t('family.byOther'))

function familyVersionLine(v, i) {
  return familyLine(i, 'history', t('family.until', { date: familyShortDate(v.until) }), familyBy(v), `openFamilyItem(${i})`)
}

function familySkillLine(skill, i) {
  const state = skill.archived ? t('family.skillArchived') : skill.state === 'published' ? t('family.skillOn') : skill.state === 'draft' ? t('family.skillDraft') : ''
  return familyLine(i, 'book', skill.name, state, `openFamilyItem(${i})`)
}

function familyRow(icon, title, about, button) {
  return `<div class="team-open-row passkey-row">
    <i class="ti ti-${icon}" aria-hidden="true"></i>
    <div class="passkey-about"><div class="team-name family-clip">${escHtml(title)}</div><div class="team-sub">${escHtml(about)}</div></div>
    ${button}
  </div>`
}

function familyTrashRow(note, i) {
  const text = note.preview.trim() || t('family.empty')
  const when = { when: relativeTime(note.deleted_at), name: familyAt.person.name }
  const about = note.by === 'child' ? t('family.deletedByChild', when) : note.by === 'you' ? t('family.deletedByYou', when) : t('family.deletedByOther', when)
  return familyRow('trash', text, about,
    `<button type="button" class="digest-btn" id="family-back-${i}" aria-label="${escHtml(t('family.bringBackOne', { note: text.slice(0, 80) }))}" data-onclick="bringBackFamilyNote(${i})">${escHtml(t('family.bringBack'))}</button>`)
}

function familyAppRow(app, i) {
  // The Worker looks 90 days back.
  const unused = app.connectedAt > Date.now() - 90 * 864e5 ? t('family.appNotYet') : t('family.appUnused')
  const about = [aiAppLeadsTo(app), t('aiApps.connected', { date: familyDay(app.connectedAt) }), app.last_used_at ? t('family.appUsed', { when: relativeTime(app.last_used_at) }) : unused].join(' · ')
  return familyRow('plug', aiAppName(app), about,
    `<button type="button" class="digest-btn danger" aria-label="${escHtml(`${t('aiApps.disconnect')}: ${aiAppName(app)}, ${aiAppLeadsTo(app)}`)}" data-onclick="askDisconnectFamilyApp(${i})">${escHtml(t('aiApps.disconnect'))}</button>`)
}

function familyEventRow(row) {
  const count = row.count || 0
  const said = {
    created: () => t('family.evSaved'),
    updated: () => t('family.evChanged'),
    appended: () => t('family.evChanged'),
    reverted: () => t('family.evChanged'),
    deleted: () => t('family.evDeleted'),
    restored: () => t('family.evBroughtBack'),
    // Only the name of the locker: this parent may not be in it. "Company" is what the Worker calls the one for everybody.
    moved: () => (row.locker ? t('family.evMoved', { locker: row.locker === 'Company' ? companyLockerName() : row.locker }) : t('family.evMovedAway')),
    searched: () => tPlural('family.evSearched', count),
    read: () => tPlural('family.evRead', count),
    exported: () => tPlural('family.evExported', count),
  }[row.event]
  const line = [said ? said() : row.event, row.app, row.preview ? `“${row.preview}”` : ''].filter(Boolean).join(' · ')
  return `<div class="activity-row"><div class="activity-line family-clip">${escHtml(line)}</div><div class="activity-when">${escHtml(activityWhen(row.at))}</div></div>`
}

function familyNoteHtml() {
  const note = familyAt.item
  if (familyAt.editing) {
    return `
      <textarea class="filter-field family-edit" id="family-text" rows="10" autocomplete="off" aria-label="${escHtml(t('family.text'))}" data-onkeydown="familyEditKey(event)">${escHtml(note.content)}</textarea>
      <div class="team-actions-row org-end"><button type="button" class="btn btn-primary" id="family-save" data-onclick="saveFamilyNote()">${escHtml(t('passkeys.save'))}</button>${familyButton('cancel', t('family.cancel'), 'cancelFamilyEdit()')}</div>`
  }
  const about = [t('family.savedOn', { date: familyDay(note.created_at) }), sourceBadge(note.source).label, ...note.tags.map((tag) => `#${tag}`)].join(' · ')
  return `${familyNote(about)}<div class="family-text">${escHtml(note.content)}</div>`
    + (note.earlier ? familyLine('versions', 'history', t('family.versions'), '', "openFamilyList('versions')") : '')
    + (note.may.remove
      ? `${note.may.edit ? '' : familyNote(t('family.synced'))}<div class="team-actions-row org-end">${note.may.edit ? familyButton('edit', t('family.edit'), 'editFamilyNote()') : ''}${familyButton('delete', t('family.delete'), 'askDeleteFamilyNote()', ' danger')}</div>`
      : familyNote(t('family.readOnly')))
}

function familyVersionHtml() {
  const v = familyAt.item
  return `${familyNote(t('family.versionAbout', { date: familyMinute(v.until), by: familyBy(v) }))}<div class="family-text">${escHtml(v.content)}</div>`
    + (v.may.bring_back ? `${familyNote(t('family.versionBack'))}<div class="team-actions-row org-end">${familyButton('version-back', t('family.bringBack'), 'bringBackFamilyVersion()')}</div>` : '')
}

function familySkillHtml() {
  const skill = familyAt.item
  const about = [t('family.version', { n: skill.version }), skill.written_with].filter(Boolean).join(' · ')
  return `${familyNote(skill.description)}${familyNote(about)}<div class="family-text">${escHtml(skill.text)}</div>`
}

function renderFamily() {
  const at = familyAt || { view: 'people' }
  const list = FAMILY_LISTS[at.view]
  const [title, html] = at.view === 'people' ? [t('family.title'), familyPeopleHtml]
    : at.view === 'person' ? [at.person.name, familyPersonHtml]
      : list ? [list.name(), familyListHtml]
        : at.view === 'note' ? [t('family.note'), familyNoteHtml]
          : at.view === 'version' ? [t('family.versionTitle'), familyVersionHtml] : [at.item ? at.item.name : t('family.skill'), familySkillHtml]
  const back = familyEl('family-back')
  back.hidden = !at.up
  familyEl('family-back-name').textContent = !at.up ? '' : at.up.view === 'people' ? t('family.title') : at.up.view === 'person' ? at.person.name : at.up.view === 'note' ? t('family.note') : FAMILY_LISTS[at.up.view].name()
  familyEl('family-title').textContent = title
  const waits = familyAt && !at.failed && (at.item === null || (list && !at.read) || (at.view === 'people' && !family && !(familyMe && familyMe.signIn)))
  familyEl('family-body').innerHTML = !familyAt ? '' : at.failed && !(at.rows && at.rows.length)
    ? `${familyNote(t('family.unread'))}${familyButton('again', t('family.again'), 'againFamily()')}`
    : waits ? familyNote(t('activity.loading')) : html()
  orgError('family-error', at.failed && at.rows && at.rows.length ? t('family.unread') : '')
}

// ── Changes ───────────────────────────────────────────────────────────────

/** What marking somebody means is said for each choice, before it is made. */
function markFamilyPerson(i) {
  const p = family.people[i]
  if (!p || !family.owner) return
  const choices = [
    { value: 'parent', label: t('family.parent'), note: t('family.toParent') },
    { value: 'child', label: t('family.child'), note: t('family.toChild') },
    { value: 'none', label: t('family.neither'), note: p.waiting ? t('family.toNoneWaiting') : p.kind === 'child' ? t('family.toNoneChild') : t('family.toNoneParent') },
  ].filter((c) => c.value !== (p.kind || 'none') && !(c.value === 'child' && (p.admin || p.owner)))
  askFamily({
    title: p.name,
    body: [p.kind ? t('family.now', { as: familyKind(p) }) : t('family.nowNeither'), p.admin && p.kind !== 'child' ? t('family.errAdmin') : ''].filter(Boolean).join(' '),
    confirmLabel: t('passkeys.save'),
    tone: 'primary',
    choices: { options: choices, selected: '', confirmLabel: (as) => (as === 'parent' ? t('family.doParent') : as === 'child' ? t('family.doChild') : t('family.doNone')) },
    onConfirm: async (_checked, done, _progress, as) => {
      const r = await familyAsk('PUT', `/family/people/${encodeURIComponent(p.id)}`, { as })
      done()
      if (!r) return
      if (!r.ok) return orgError('family-error', familyError(r))
      showToast(as === 'child' ? t('family.asked', { name: p.name }) : t('family.marked'))
      await loadFamily(`family-line-${i}`)
      void syncFamily()
    },
  })
}

async function setFamilyOpen(box) {
  box.disabled = true
  const on = box.checked
  const r = await familyAsk('POST', '/family/me/open', { on })
  if (!r) return
  if (r.ok) family.you.open_to_parents = on
  renderFamily()
  if (!r.ok) orgError('family-error', familyError(r))
  familyEl('family-open')?.focus()
}

function editFamilyNote() {
  familyAt.editing = {} // This opening of it, and no other.
  renderFamily()
  familyEl('family-text').focus()
}

function cancelFamilyEdit() {
  familyAt.editing = false
  renderFamily()
  familyEl('family-edit').focus()
}

function familyEditKey(event) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation() // Escape leaves the text, not Settings.
  cancelFamilyEdit()
}

async function saveFamilyNote() {
  const at = familyAt
  const content = familyEl('family-text').value.trim()
  if (!content) return orgError('family-error', t('family.errEmpty'))
  orgError('family-error', '')
  const { editing } = at
  const [text, save] = [familyEl('family-text'), familyEl('family-save')]
  text.readOnly = save.disabled = true // Nothing is typed that this save would not have.
  const r = await familyAsk('PATCH', familyPath(`/notes/${encodeURIComponent(at.item.id)}`), { content })
  text.readOnly = save.disabled = false
  if (!r) return
  const here = at.editing === editing
  // What was typed stays: only the message is new.
  if (!r.ok) return here ? orgError('family-error', familyError(r)) : showToast(familyError(r))
  at.item.content = at.up.rows[at.index].preview = content
  if (here) cancelFamilyEdit()
  else if (!at.editing) renderFamily()
  showToast(t('family.noteSaved'))
  if (at.item.earlier) return
  // Only the Worker knows whether that made an earlier version: the same text makes none.
  const now = await familyAsk('GET', familyPath(`/notes/${encodeURIComponent(at.item.id)}`))
  if (!now || !now.ok || !now.data.note.earlier) return
  at.item.earlier = true
  if (at.editing) return // Drawn when they are done.
  const focused = document.activeElement?.id
  renderFamily()
  if (focused) familyEl(focused)?.focus()
}

/** Back to the note, which has that text again. What it said until now is an earlier version from here on. */
async function bringBackFamilyVersion() {
  const at = familyAt
  const note = at.up.up
  familyEl('family-version-back').disabled = true
  const r = await familyAsk('POST', familyPath(`${familyListPath(at.up)}/${at.item.seq}/restore`))
  if (!r) return
  if (!r.ok) {
    familyEl('family-version-back').disabled = false
    return orgError('family-error', familyError(r))
  }
  showToast(t('family.versionIsBack'))
  goFamily(note)
  await loadFamilyItem()
  if (familyAt === note && note.item) note.up.rows[note.index].preview = note.item.content
}

function askDeleteFamilyNote() {
  const at = familyAt
  askFamily({
    title: t('family.deleteTitle'),
    body: t('family.deleteBody'),
    confirmLabel: t('family.delete'),
    onConfirm: async (_checked, done) => {
      const r = await familyAsk('DELETE', familyPath(`/notes/${encodeURIComponent(at.item.id)}`))
      done()
      if (!r) return
      if (!r.ok) return orgError('family-error', familyError(r))
      // Too large for the trash: then it is gone, and the page says so.
      showToast(r.data.trash ? t('family.noteDeleted') : t('family.noteGone'))
      at.up.rows.splice(at.index, 1)
      goFamily(at.up)
    },
  })
}

async function bringBackFamilyNote(i) {
  const at = familyAt
  const note = at.rows[i]
  familyEl(`family-back-${i}`).disabled = true
  const r = await familyAsk('POST', familyPath(`/trash/${encodeURIComponent(note.id)}/restore`), { nonce: note.nonce })
  if (!r) return
  if (r.ok) at.rows.splice(at.rows.indexOf(note), 1)
  renderFamily()
  if (r.ok) showToast(t('family.broughtBack'))
  else orgError('family-error', familyError(r))
  familyEl('family-title').focus()
}

function askDisconnectFamilyApp(i) {
  const at = familyAt
  const app = at.rows[i]
  askFamily({
    title: t('aiApps.askTitle'),
    body: t('family.disconnectBody', { app: aiAppName(app), where: aiAppLeadsTo(app), name: at.person.name }),
    confirmLabel: t('aiApps.disconnect'),
    onConfirm: async (_checked, done) => {
      const r = await familyAsk('DELETE', familyPath(`/apps/${encodeURIComponent(app.id)}`))
      done()
      if (!r) return
      if (r.ok) at.rows.splice(at.rows.indexOf(app), 1)
      renderFamily()
      if (r.ok) showAiAppDisconnected(r.data)
      else orgError('family-error', familyError(r))
      familyEl('family-title').focus()
    },
  })
}

// ── A new person who is a child from the start (team.js) ──────────────────

/** The roles for a new person. Only the owner adds an admin, and "Child account" is for the owner of a family. */
function renderFamilyAdd() {
  const role = familyEl('team-add-role')
  const offer = familyWords() && !!familyMe && !!familyMe.owner
  const admin = isOwnerAccount(teamYouId)
  const offers = `${admin} ${offer}`
  if (role.offers === offers) return
  role.offers = offers
  const kept = (role.value === 'child' && !offer) || (role.value === 'admin' && !admin) ? 'member' : role.value || 'member'
  role.innerHTML = `<option value="member" data-i18n="team.roleMember">${escHtml(t('team.roleMember'))}</option>`
    + (admin ? `<option value="admin" data-i18n="team.roleAdmin">${escHtml(t('team.roleAdmin'))}</option>` : '')
    + (offer ? `<option value="child" data-i18n="family.childAccount">${escHtml(t('family.childAccount'))}</option>` : '')
  role.value = kept
  role.hidden = !admin && !offer // Nothing to choose.
  renderFamilyAddNote()
}

function renderFamilyAddNote() {
  const child = familyEl('team-add-role').value === 'child'
  familyEl('family-add-note').hidden = !child
  familyEl('team-add-email').placeholder = child ? t('team.emailOptional') : t('team.emailPlaceholder')
}

/** Why a child account could not be made, or '' for any other refusal. */
function familyAddError(data) {
  return ['not_family', 'admin_not_child'].includes(data.code) ? familyError({ data }) : ''
}
