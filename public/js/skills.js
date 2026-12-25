// ── Skills ────────────────────────────────────────────────────────────────
//
// A skill is a page of steps for the AI apps, in one locker. This file owns the
// Skills screen and the skills on the Review screen (js/approvals.js draws the
// notes there). Everything goes through /skills; the Worker decides every rule,
// this page only words it.
//
// Names, descriptions, texts and findings were written by other people, or came
// out of a file. They reach the page as text nodes only: nothing here uses
// innerHTML, and the locker menus come from fillLockerMenu(), which escapes.

/** GET /skills, or null before it has answered. */
let skillsList = null
/** The lockers this person may write a skill in, from the same answer. null: not said, so the page stays general. */
let skillPlaces = null
let skillsFailed = false
let skillsAsked = 0
/** Goes up when somebody signs out: an answer to the one before is not for the next. */
let skillsPerson = 0
let skillsRead = null
/** 'list', 'one', 'write', 'copy' or 'import'. */
let skillView = 'list'
/** The skill on screen, with its versions, and a number so that a late answer for another one is dropped. */
let skillOpen = null
let skillVersions = []
let skillOpenAsked = 0
let skillOpenFailed = ''
/** Which view is drawn: a redraw of the same one keeps its place. */
let skillDrawn = ''
/** What is being written. It outlives leaving the screen. */
let skillForm = null
/** What POST /skills/import/preview said about the chosen file. */
let skillImport = null
/** Goes up with each file, and when the screen is opened again or somebody signs out: an earlier file is dropped. */
let skillFileAsked = 0
let skillSearch = ''
let skillFilter = ''
/** The archived ones, or null while they are not shown. */
let skillsArchived = null

const SKILL_MAX_BYTES = 32 * 1024
/** SKILL_WARN_ABOVE_LINES in src/skills/skill-md.ts. */
const SKILL_LONG_LINES = 500
/** The Worker's own limit for a file: the text, and as much again for the header. */
const SKILL_MAX_FILE = 64 * 1024

// ── Building the page ─────────────────────────────────────────────────────

/** An element. Strings among the children become text nodes. */
function skillEl(tag, props, ...children) {
  const el = document.createElement(tag)
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === false) continue
    // A button that is held keeps the keyboard, so it still hears a press.
    if (key === 'onclick') el.addEventListener('click', (e) => (el.getAttribute('aria-disabled') === 'true' ? undefined : value(e)))
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value)
    else if (key === 'value') el.value = value
    else el.setAttribute(key, value === true ? '' : String(value))
  }
  el.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== ''))
  return el
}

const skillIcon = (name) => skillEl('i', { class: `ti ti-${name}`, 'aria-hidden': 'true' })
const skillButton = (id, label, onclick, { icon, primary, hide, ...props } = {}) =>
  skillEl('button', { type: 'button', class: `btn ${primary ? 'btn-primary' : 'btn-secondary'} btn-sm${hide ? ` ${hide}` : ''}`, id, onclick, ...props }, icon ? skillIcon(icon) : null, label)
const skillHint = (...children) => skillEl('p', { class: 'skill-hint' }, ...children)
const skillChip = (text, shared) => skillEl('span', { class: `tag-chip${shared ? ' tag-chip--shared' : ''}` }, text)
const skillError = (id) => skillEl('p', { class: 'inline-error', id, role: 'alert', hidden: true })

function showSkillError(id, text, field) {
  const el = document.getElementById(id)
  if (!el) return showToast(text)
  el.hidden = false
  el.textContent = text
  const input = field && document.getElementById(field)
  if (input) input.focus()
}

/**
 * What shows as nothing. Left alone, in the group: an emoji with its own joiners, the three flags that are spelled
 * with tag characters, and a letter with one joiner in a script that is written with them. The signs around Arabic and Syriac
 * numbers do show. Never less than showInvisible() in src/skills/skill-md.ts finds: test/ui/skills.test.ts compares.
 */
const SKILL_UNSEEN = /(\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F}|[0-9#*]\uFE0F\u20E3|\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:[\uFE0E\uFE0F]|\p{Emoji_Modifier})?)*|(?![\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Default_Ignorable_Code_Point}])[\p{L}\p{M}][\u200B-\u200D])|(?![\t\n\u0600-\u0605\u06DD\u070F\u0890\u0891\u08E2\u{110BD}\u{110CD}])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Co}\p{Cn}\p{Zl}\p{Zp}\u2800]/gu

/** What a person typed or pasted, or what a file held, without the characters that do not show: [text, how many went]. */
function cleanSkillText(text) {
  let count = 0
  const clean = text.replace(/\r\n?/g, '\n').replace(SKILL_UNSEEN, (all, ordinary) => {
    if (ordinary) return all
    count++
    return ''
  })
  return [clean, count]
}

/** What says which change was on screen: its text, what it was compared with, and when it was saved. */
const skillSeen = ({ hash, base_version, created_at }) => ({ hash, base_version, created_at })

/** Text as text, with a chip where a character does not show. */
function skillText(text) {
  const out = []
  let at = 0
  for (const m of text.matchAll(SKILL_UNSEEN)) {
    if (m[1]) continue
    out.push(text.slice(at, m.index), skillChip(`U+${m[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`))
    at = m.index + m[0].length
  }
  return [...out, text.slice(at)]
}

const skillUnseenCount = (text) => [...text.matchAll(SKILL_UNSEEN)].filter((m) => !m[1]).length
const skillUnseenWarning = (text) => {
  const count = skillUnseenCount(text)
  return count ? skillEl('p', { class: 'inline-error' }, skillIcon('alert-triangle'), ` ${tPlural('approvals.unseen', count)}`) : null
}

const SKILL_CLIENT_SHOWN = 40
/** Who wrote a version, and with which AI app. An app chooses its own name: one line, without what does not show, and cut. */
function skillBy(v) {
  const client = Array.from(cleanSkillText(v.client || '')[0].replace(/\s+/g, ' ').trim())
  if (!client.length) return v.author
  return t('skills.byWith', { author: v.author, client: client.length > SKILL_CLIENT_SHOWN ? `${client.slice(0, SKILL_CLIENT_SHOWN).join('')}\u2026` : client.join('') })
}
/** The same as a sentence, only where an AI app had a part in it. */
const skillWithApp = (v) => (v.client ? `${t('skills.writtenBy')} ${skillBy(v)}.`.replace('\u2026.', '\u2026') : '')

const skillDate = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })

// ── Lockers ───────────────────────────────────────────────────────────────

const skillLockerId = (locker) => (locker.kind === 'personal' ? 'personal' : locker.team_id)
const skillLockerName = (locker) => lockerName(skillLockerId(locker)) || locker.name || ''
const skillLockerBody = (id) => ({ kind: id === 'personal' ? 'personal' : isCompanyTeam(id) ? 'company' : 'team', team_id: id === 'personal' ? null : id })
const skillPlace = (id) => (skillPlaces || []).find((place) => skillLockerId(place) === id)
const skillPlaceIds = () => (skillPlaces ? skillPlaces.map(skillLockerId) : saveLockers())
/** Signed in with a token: the Worker lets such a person read, and names no locker to write in. */
const skillsReadOnly = () => !!skillPlaces && !skillPlaces.length
const skillStartPlace = () => (skillPlaceIds().includes(defaultLocker()) ? defaultLocker() : defaultLocker() ? skillPlaceIds()[0] || 'personal' : '')

/** The people who can approve there besides this person, in one phrase, or ''. */
const skillApprovers = (id) => ((skillPlace(id) || {}).approvers || []).join(t('skills.or'))

/**
 * What happens on "Publish", for a locker: { icon, text, send }. `skill` is the one being changed.
 * A hint: the Worker decides again when it is sent.
 */
function skillNextStep(id, skill) {
  if (!id) return { icon: 'lock', text: t('lockers.chooseFirst'), send: t('skills.publish') }
  if (id === 'personal') return { icon: 'user', text: t('skills.nextMine'), send: t('skills.publish') }
  const place = skillPlace(id)
  const alone = skill ? skill.may.publish_alone : place && place.publish_alone
  if (alone) return { icon: 'user-check', text: t('skills.nextAlone', { who: whoSees(id) }), send: t('skills.publish') }
  if ((skill ? skill.may : place || {}).needs_sign_in) return { icon: 'lock', text: t('skills.nextSignIn'), send: t('skills.publish') }
  if (!place && !skill) return { icon: 'checks', text: t('skills.nextUnknown'), send: t('skills.publish') }
  const names = skillApprovers(id)
  const until = skill && skill.current ? t('skills.untilOld', { n: skill.current.number }) : t('skills.untilNone')
  return { icon: 'checks', text: `${names ? t('skills.nextNamed', { names }) : t('skills.nextSecond')} ${until}`, send: t('skills.sendForApproval') }
}

/** "Save to" with the line under it. Shown for a skill that is changed too, but fixed. */
function skillPlaceField(selected, skill, onpick) {
  const ids = skill ? [selected] : skillPlaceIds()
  const next = skillNextStep(selected, skill)
  const select = skillEl('select', { class: 'team-select', id: 'skill-place', 'aria-describedby': 'skill-next', disabled: !!skill })
  fillLockerMenu(select, { ids, selected: lockerValue(selected) })
  const icon = skillIcon(next.icon)
  const text = skillEl('span', {}, next.text)
  select.addEventListener('change', () => {
    const id = layerChoice(select.value).team || select.value
    const step = skillNextStep(id)
    onpick(id)
    icon.className = `ti ti-${step.icon}`
    text.textContent = step.text
    const send = document.getElementById('skill-send')
    if (send) send.textContent = step.send
  })
  return skillEl('div', { class: 'skill-place' },
    ids.length > 1 || skill || !selected
      ? skillEl('label', { class: 'save-to' }, skillEl('span', {}, t('lockers.saveTo')), skillEl('span', { class: 'team-select-wrap' }, select, skillIcon('chevron-down')))
      : null,
    skillEl('p', { class: 'skill-hint', id: 'skill-next', role: 'status' }, icon, text))
}

// ── Reading ───────────────────────────────────────────────────────────────

/** The Worker lists the names that stand for a removed person in `former`: said here in the reader's language. */
function nameFormer(at) {
  if (!at || typeof at !== 'object') return at
  if (Array.isArray(at.former)) for (const key of at.former) at[key] = t('memories.authorFormer')
  Object.values(at).forEach(nameFormer)
  return at
}

/** One request, never thrown: { ok, status, data }. */
async function askSkills(method, path, body) {
  const person = skillsPerson
  const res = await projectsRequest(method, path, body).catch(() => null)
  return res && person === skillsPerson ? { ...res, data: nameFormer(res.data || {}) } : { ok: false, status: 0, data: {} }
}
const skillPath = (id, rest = '') => `/skills/${encodeURIComponent(id)}${rest}`
/** Why the Worker said no: in the person's language where it gives a code, else in its own words. `draft`: a draft was being saved. */
function skillFailure(res, draft = false) {
  switch (res.data.code) {
    case 'changed': return t('skills.noChanged')
    case 'archived': return t('skills.noArchived')
    case 'full': return draft ? t('skills.noDraftRoom') : t('skills.noFull')
    case 'author_gone': return t('skills.noAuthorGone')
    case 'sign_in_alone': return t('skills.nextSignIn')
    case 'name_taken': return t('skills.noNameTaken')
    case 'not_published': return t('skills.noNotPublished')
    case 'sign_in': return t('skills.noSignIn')
    case 'on_hold': return `${t('legalHold.kept')} ${t('legalHold.keptDraft')}`
    default: return res.data.error || t('skills.failed')
  }
}

/** Read the list; true when it could be. An answer overtaken by a newer question waits for that one. */
function fetchSkills() {
  return (skillsRead = readSkills(++skillsAsked))
}

async function readSkills(asked) {
  const res = await askSkills('GET', '/skills')
  if (asked !== skillsAsked) return skillsRead
  skillsFailed = !res.ok
  if (res.ok) {
    skillsList = res.data.skills || []
    skillPlaces = Array.isArray(res.data.lockers) ? res.data.lockers : null
  }
  return res.ok
}

async function loadSkills() {
  const was = JSON.stringify([skillsList, skillPlaces, skillsFailed])
  await fetchSkills()
  if (skillView === 'list' && was !== JSON.stringify([skillsList, skillPlaces, skillsFailed])) renderSkills()
}

/** Coming to the screen: what was open is still open, and is read again unless it is a form. */
function openSkillsTab() {
  renderSkills()
  return refreshSkills()
}

/** For refreshAll(). Never under a form. */
function refreshSkills() {
  if (currentTab !== 'skills') return
  if (skillView === 'one' && skillOpen) return openSkill(skillOpen.id, true)
  if (skillView === 'list') return loadSkills()
}

/** Nothing of one person stays for the next: not kept, not on the page, and not from an answer that is still coming. */
function forgetSkills() {
  skillsPerson++
  skillsAsked++
  skillFileAsked++
  skillsRead = Promise.resolve(false)
  skillOpenAsked++
  skillsList = skillPlaces = skillOpen = skillForm = skillImport = skillCopyForm = skillsArchived = null
  skillVersions = []
  skillView = 'list'
  skillSearch = skillFilter = skillOpenFailed = ''
  setSkillReviews({ skills: [], more: 0, failed: false })
  for (const id of ['skills-body', 'review-skills']) document.getElementById(id).replaceChildren()
}

async function openSkill(id, quiet) {
  const asked = ++skillOpenAsked
  if (!quiet) {
    skillView = 'one'
    skillOpen = null
    skillOpenFailed = ''
    renderSkills()
  }
  const [one, versions] = await Promise.all([askSkills('GET', skillPath(id)), askSkills('GET', skillPath(id, '/versions'))])
  if (asked !== skillOpenAsked || skillView !== 'one') return
  if (!one.ok) {
    skillOpen = null
    skillOpenFailed = id
    if (one.status !== 404) return renderSkills()
    showToast(t('skills.notHere'))
    return showSkillList()
  }
  const was = JSON.stringify([skillOpen, skillVersions])
  skillOpen = one.data
  skillVersions = versions.ok ? (versions.data.versions || []).sort((a, b) => b.number - a.number) : null
  // Read again and nothing new: what is unfolded stays unfolded.
  if (!quiet || was !== JSON.stringify([skillOpen, skillVersions])) renderSkills(quiet ? '' : 'skill-title')
}

/** A write answered with the skill as it is now. `here`: the person is still where they sent it from, and sees it next. */
async function skillWritten(skill, said, here) {
  showToast(said)
  loadReviewCount()
  loadSkills()
  if (!here) return
  skillView = 'one'
  await openSkill(skill.id)
}

// ── The screen ────────────────────────────────────────────────────────────

/** Put `children` in `box`, and give the keyboard a place: `focus`, or what had it before, with the caret where it was. */
function redrawSkills(box, children, focus) {
  const had = document.activeElement
  const inside = had && had.id && box.contains(had)
  const caret = inside && !focus && had.selectionStart
  box.replaceChildren(...children)
  const target = document.getElementById(focus || (inside ? had.id : ''))
  if (!target) return
  target.focus({ preventScroll: true })
  if (typeof caret === 'number') target.setSelectionRange(caret, caret)
}

function renderSkills(focus) {
  const box = document.getElementById('skills-body')
  const drawn = `${skillView} ${skillOpen ? skillOpen.id : ''}`
  const top = drawn === skillDrawn ? box.scrollTop : 0
  skillDrawn = drawn
  const views = { list: skillListView, one: skillOneView, write: skillWriteView, copy: skillCopyView, import: skillImportView }
  document.getElementById('skills-actions').hidden = skillsReadOnly() || (skillView !== 'list' && skillView !== 'one')
  redrawSkills(box, [skillEl('div', { class: 'skills-view' }, ...views[skillView]())], focus)
  box.scrollTop = top
  const form = shownSkillForm()
  if (form && form.sending) markSkillForm(true)
}

function showSkillList() {
  const from = skillOpen && skillView === 'one' ? `skill-row-${skillOpen.id}` : ''
  skillOpenAsked++
  skillView = 'list'
  renderSkills('skills-title')
  const row = from && document.getElementById(from)
  if (row) row.focus()
  else document.getElementById('skills-title').focus()
  return loadSkills()
}

const skillBack = (label, onclick) => skillEl('button', { class: 'project-back', type: 'button', id: 'skill-back', onclick }, skillIcon('arrow-left'), skillEl('span', {}, label))
const skillRetry = (onclick) => [skillEl('p', { class: 'digest-note', role: 'alert' }, t('skills.loadFailed')), skillButton('skills-retry', t('signIn.tryAgain'), onclick)]

/** The switch that is only for this person. */
function skillSwitch(skill, label) {
  const input = skillEl('input', { type: 'checkbox', class: 'sb-switch-input', id: `skill-switch-${skill.id}`, 'aria-label': label, onchange: () => switchSkill(skill, input) })
  input.checked = !skill.off_for_me
  input.disabled = skillsReadOnly()
  return skillEl('label', { class: 'sb-switch' }, input, skillEl('span', { class: 'sb-switch-track' }, skillEl('span', { class: 'sb-switch-knob' })))
}

async function switchSkill(skill, input) {
  const off = !input.checked
  const letGo = holdSkillButtons(input.id)
  const res = await askSkills('POST', skillPath(skill.id, '/off'), { off })
  letGo()
  if (!res.ok) {
    input.checked = off
    showToast(skillFailure(res))
    return
  }
  for (const one of [skill, ...(skillsList || []), skillOpen]) if (one && one.id === skill.id) one.off_for_me = off
  showToast(off ? t('skills.offToast') : t('skills.onToast'))
  renderSkills(document.getElementById(input.id) ? input.id : '')
}

// ── The list ──────────────────────────────────────────────────────────────

function skillState(skill) {
  if (skill.state === 'archived') return [skillChip(t('skills.archived'))]
  // With a token, nobody can see that change or decide about it.
  if (skill.has_waiting && !skillsReadOnly()) return skill.version === null ? [skillChip(t('skills.waiting'), true)] : [t('skills.published'), skillEl('br'), skillChip(t('skills.changeWaiting'), true)]
  if (skill.version === null) return [skillChip(skill.state === 'draft' ? t('skills.draft') : t('skills.notPublished'))]
  return [skill.off_for_me ? t('skills.publishedOff') : t('skills.published')]
}

function skillRow(skill) {
  const usable = skill.version !== null && skill.state !== 'archived'
  return skillEl('div', { class: `skill-row${skill.off_for_me ? ' skill-row--off' : ''}` },
    skillEl('button', { type: 'button', class: 'project-row', id: `skill-row-${skill.id}`, onclick: () => openSkill(skill.id) },
      skillEl('span', { class: 'project-row-main' }, skillEl('span', { class: 'project-row-name' }, skillText(skill.name)), skillEl('span', { class: 'project-row-desc' }, skillText(skill.description))),
      skillEl('span', { class: 'skill-where' }, skillEl('b', {}, skillLockerName(skill.locker)), skill.author),
      skillEl('span', { class: 'skill-state' }, skillState(skill))),
    usable ? skillSwitch(skill, t('skills.useNamed', { name: skill.name })) : null)
}

function skillRows() {
  const words = skillSearch.toLowerCase().trim()
  const found = skillsList
    .filter((s) => (!skillFilter || skillLockerId(s.locker) === skillFilter) && (!words || `${s.name} ${s.name.replace(/-/g, ' ')} ${s.description} ${s.author}`.toLowerCase().includes(words)))
    .sort((a, b) => a.name.localeCompare(b.name))
  return found.length ? found.map(skillRow) : [skillEl('p', { class: 'skills-none' }, t('skills.noneFit'))]
}

const drawSkillRows = () => document.getElementById('skill-rows').replaceChildren(...skillRows())

function skillListView() {
  if (!skillsList) return skillsFailed ? skillRetry(loadSkills) : [skillEl('p', { class: 'digest-note' }, t('integrations.loading'))]
  if (!skillsList.length) return [...skillEmptyView(), skillArchivedPart()]
  const search = skillEl('input', { class: 'filter-field', id: 'skill-search', type: 'search', placeholder: t('skills.search'), 'aria-label': t('skills.search'), autocomplete: 'off', value: skillSearch, oninput: () => { skillSearch = search.value; drawSkillRows() } })
  const ids = ['personal', ...openTeams().map((team) => team.id)]
  if (!ids.includes(skillFilter)) skillFilter = ''
  const where = skillEl('select', { class: 'team-select', id: 'skill-filter', 'aria-label': t('lockers.filter'), onchange: () => { skillFilter = layerChoice(where.value).team || where.value; drawSkillRows() } })
  fillLockerMenu(where, { ids, selected: lockerValue(skillFilter), all: true })
  return [
    skillsFailed ? skillEl('p', { class: 'digest-note', role: 'alert' }, t('skills.loadFailed')) : null,
    skillEl('div', { class: 'skills-filters' },
      skillEl('label', { class: 'filter-inner' }, skillIcon('search'), search),
      ids.length > 1 ? skillEl('span', { class: 'team-select-wrap' }, where, skillIcon('chevron-down')) : null),
    skillEl('p', { class: 'digest-note' }, skillsReadOnly() ? t('skills.noSignIn') : t('skills.switchNote')),
    skillEl('div', { class: 'project-rows', id: 'skill-rows' }, skillRows()),
    skillArchivedPart(),
  ]
}

function skillEmptyView() {
  const example = { name: t('skills.exampleName'), description: t('skills.exampleUse'), text: t('skills.exampleText') }
  return [
    skillEl('div', { class: 'projects-empty' }, skillIcon('book-2'), skillEl('h3', {}, t('skills.emptyTitle')), skillEl('p', {}, t('skills.emptyBody'))),
    skillEl('section', { class: 'panel project-create', 'aria-labelledby': 'skill-example-title' },
      skillEl('p', { class: 'digest-note' }, t('skills.example')),
      skillEl('h3', { class: 'skill-title', id: 'skill-example-title' }, example.name),
      skillHint(`${t('skills.useWhen')}: ${example.description}`),
      skillEl('p', { class: 'view-content' }, example.text),
      skillsReadOnly() ? skillHint(t('skills.noSignIn')) : skillEl('div', { class: 'project-create-actions' }, skillButton('skill-example', t('skills.exampleStart'), () => startSkillForm(example), { primary: true }))),
  ]
}

function skillArchivedPart() {
  const open = !!skillsArchived
  return skillEl('div', { class: 'projects-archived' },
    skillEl('button', { class: 'projects-archived-toggle', id: 'skills-archived-toggle', type: 'button', 'aria-expanded': String(open), onclick: toggleArchivedSkills }, t('skills.archivedTitle')),
    open ? skillsArchived.length ? skillEl('div', { class: 'project-rows' }, skillsArchived.map(skillRow)) : skillHint(t('skills.archivedNone')) : null)
}

async function toggleArchivedSkills() {
  if (skillsArchived) skillsArchived = null
  else {
    const res = await askSkills('GET', '/skills?archived=1')
    if (!res.ok) return showToast(skillFailure(res))
    skillsArchived = (res.data.skills || []).filter((skill) => skill.state === 'archived')
  }
  if (skillView === 'list') renderSkills('skills-archived-toggle')
}

// ── One skill ─────────────────────────────────────────────────────────────

/** The version this page is about: the one in use, else the newest there is. */
const skillNow = (skill) => skill.current || skill.waiting || skill.my_draft || (skillVersions || [])[0] || null

function skillOneView() {
  const back = skillBack(t('skills.all'), showSkillList)
  if (!skillOpen) return [back, ...(skillOpenFailed ? skillRetry(() => openSkill(skillOpenFailed)) : [skillEl('p', { class: 'digest-note' }, t('integrations.loading'))])]
  const skill = skillOpen
  const archived = skill.state === 'archived'
  const now = skillNow(skill) || { number: 0, description: skill.description, text: '', author: skill.author, created_at: skill.updated_at }
  const older = (skillVersions || []).filter((v) => ![skill.current, skill.waiting, skill.my_draft].some((used) => used && used.number === v.number) && v.number !== now.number)
  const locker = skillLockerId(skill.locker)
  const actions = [
    skill.may.edit && !skill.has_waiting && !archived ? skillButton('skill-change', t('skills.change'), editSkill, { icon: 'pencil' }) : null,
    skill.current ? skillButton('skill-export', t('skills.export'), exportSkill, { icon: 'download' }) : null,
    skill.current && !archived ? skillButton('skill-copy', t('skills.copy'), openSkillCopy, { icon: 'copy' }) : null,
    skill.may.archive && !archived ? skillButton('skill-archive', t('skills.archive'), confirmArchiveSkill, { icon: 'archive' }) : null,
  ]
  const approved = !skill.current ? t('skills.nobodyYet')
    : locker === 'personal' ? t('skills.notNeeded')
      : now.decided_by || [now.author, skillEl('small', {}, t('skills.onlyOne'))]
  const fact = (label, ...value) => skillEl('div', {}, skillEl('dt', {}, label), skillEl('dd', {}, ...value))
  return [
    back,
    skillEl('header', { class: 'project-head' },
      skillEl('div', { class: 'project-head-top' }, skillEl('h2', { id: 'skill-title', tabindex: '-1' }, skillText(skill.name)), skillEl('div', { class: 'skill-head-actions' }, actions)),
      skillEl('p', { class: 'project-head-desc' }, skillEl('b', {}, `${t('skills.useWhen')}: `), skillText(now.description))),
    ...skillNotices(skill, archived),
    skillEl('dl', { class: 'skill-facts' },
      fact(t('skills.writtenBy'), skillBy(now)),
      fact(t('skills.approvedBy'), approved),
      fact(t('lockers.filter'), skillLockerName(skill.locker), whoSees(locker) ? skillEl('small', {}, whoSees(locker)) : ''),
      fact(t('skills.version'), String(now.number), skillEl('small', {}, skillDate(now.decided_at || now.created_at)))),
    skill.current && !archived
      ? skillEl('div', { class: 'locker-row' }, skillEl('div', { class: 'locker-about' }, skillEl('b', {}, t('skills.useMine')), skillEl('small', {}, t('skills.useMineNote'))), skillSwitch(skill, t('skills.useMine')))
      : null,
    skillEl('div', { class: 'project-sections' },
      skillEl('section', { class: 'panel project-section' },
        skillEl('h2', {}, t('skills.steps')),
        skillEl('p', { class: 'panel-sub' }, t('skills.stepsNote')),
        skillUnseenWarning(now.text),
        skillEl('p', { class: 'view-content' }, skillText(now.text))),
      !skillVersions ? skillHint(t('skills.versionsFailed')) : older.length
        ? skillEl('section', { class: 'panel project-section' }, skillEl('h2', {}, t('skills.earlier')), skillEl('ul', { class: 'history-list' }, older.map((v) => skillVersionRow(skill, v, now))))
        : null),
  ]
}

function openSkillReview() {
  reviewTab = 'to_review'
  switchTab('review')
}

/** What stands above a skill: archived, waiting, refused, or a draft. */
function skillNotices(skill, archived) {
  const notice = (text, ...buttons) => skillEl('div', { class: 'view-held' }, skillEl('p', { class: 'view-held-line' }, text), buttons.some(Boolean) ? skillEl('div', { class: 'skill-head-actions' }, buttons) : null)
  if (archived) return [notice(t('skills.archivedNote'), skill.may.archive ? skillButton('skill-restore', t('skills.restore'), restoreSkill) : null)]
  const out = []
  const { current, waiting, my_draft: draft } = skill
  // The waiting text comes only to its author and to who may approve it.
  if (!waiting && skill.has_waiting) out.push(notice(current ? t('skills.otherWaits', { old: current.number }) : t('skills.newWaits')))
  if (waiting) {
    const names = skillApprovers(skillLockerId(skill.locker))
    const text = current ? t('skills.changeWaits', { n: waiting.number, author: skillBy(waiting), old: current.number }) : t('skills.newWaits')
    out.push(notice(!skill.may.approve && names ? `${text} ${t('skills.canApprove', { names })}` : text,
      skill.waiting_for_me ? skillButton('skill-review', t('skills.reviewIt'), openSkillReview) : null,
      skill.waiting_mine && !skillsReadOnly() ? skillButton('skill-withdraw', t('approvals.withdraw'), withdrawSkill) : null))
  }
  const last = (skillVersions || [])[0]
  if (last && last.state === 'refused' && !draft) {
    const text = last.decided_by ? t('skills.refusedBy', { n: last.number, name: last.decided_by }) : t('skills.refused', { n: last.number })
    out.push(notice(skillText(last.reason ? `${text} ${t('approvals.reason', { reason: last.reason })}` : text)))
  }
  if (draft) {
    // Without a version in use, the page below is about this draft and says who wrote it.
    out.push(notice(`${t('skills.draftNote', { n: draft.number })}${current || waiting ? ` ${skillWithApp(draft)}` : ''}`,
      skill.ai_draft_for_me ? skillButton('skill-review-draft', t('skills.reviewIt'), openSkillReview) : null,
      skill.may.edit && (current || skill.has_waiting) ? skillButton('skill-open-draft', t('skills.openDraft'), editSkill) : null,
      skillsReadOnly() ? null : skillButton('skill-discard', t('skills.discardDraft'), confirmDiscardDraft, { hide: 'not-by-code' })))
  }
  return out
}

/** A button and the box it opens, with what is different in `to`. Drawn anew each time, as `to` can be a form. `open`: from the start. */
function skillCompare(id, title, from, to, open) {
  const box = skillEl('div', { hidden: true })
  const toggle = () => {
    if (box.hidden) box.replaceChildren(skillHint(title), ...(from.description === to.description ? [] : [skillDiff(from.description, to.description)]), skillDiff(from.text, to.text))
    box.hidden = !box.hidden
    compare.setAttribute('aria-expanded', String(!box.hidden))
    compare.textContent = box.hidden ? t('skills.compare') : t('skills.hide')
  }
  const compare = skillEl('button', { type: 'button', class: 'history-link-btn', id, 'aria-expanded': 'false', onclick: toggle }, t('skills.compare'))
  if (open) toggle()
  return [compare, box]
}

function skillVersionRow(skill, v, now) {
  const meta = [t('skills.versionBy', { date: skillDate(v.created_at), author: skillBy(v) })]
  if (v.decided_by && v.decided_by !== v.author) meta.push(v.state === 'refused' ? t('skills.versionRefused', { name: v.decided_by }) : t('skills.versionApproved', { name: v.decided_by }))
  const [compare, box] = skillCompare(`skill-compare-${v.number}`, t('skills.fromTo', { from: v.number, to: now.number }), v, now)
  const again = skill.may.edit && !skill.has_waiting && skill.state !== 'archived'
    ? skillEl('button', { type: 'button', class: 'history-link-btn', id: `skill-again-${v.number}`, onclick: () => useSkillAgain(v) }, t('skills.useAgain'))
    : null
  return skillEl('li', { class: 'history-item history-item--change' },
    skillEl('div', { class: 'skill-version' }, skillEl('span', { class: 'history-meta' }, skillEl('b', {}, t('skills.versionN', { n: v.number })), ` · ${meta.join(', ')}`), compare, again),
    v.reason ? skillHint(skillText(t('approvals.reason', { reason: v.reason }))) : null,
    box)
}

/** By what the write itself did: somebody may have decided about it before the skill was read again. A Worker before 0.4.0 does not say it. */
const skillWaits = (skill) => (skill.outcome ? skill.outcome === 'waiting' : !!skill.waiting_mine)
const skillSaid = (skill) => (skillWaits(skill) ? t('approvals.sentToast', { team: skillLockerName(skill.locker) }) : t('skills.publishedToast'))

/** A button of the page that writes: held while it works, and the page shows what the Worker says after. */
async function skillAction(button, path, body, said) {
  const skill = skillOpen
  const letGo = holdSkillButtons(button)
  const res = await askSkills('POST', skillPath(skill.id, path), body)
  const here = skillView === 'one' && !!skillOpen && skillOpen.id === skill.id
  if (res.ok) return skillWritten(skill, typeof said === 'function' ? said(res.data) : said, here)
  showToast(skillFailure(res))
  letGo()
  // Somebody else changed it meanwhile: show how it is now.
  if (res.status === 409 && here) await openSkill(skill.id, true)
}

const useSkillAgain = (v) => skillAction(`skill-again-${v.number}`, '/versions', { description: v.description, text: v.text, base_version: skillOpen.version || 0, action: 'publish' }, skillSaid)
const withdrawSkill = () => skillAction('skill-withdraw', `/versions/${skillOpen.waiting.number}/withdraw`, { hash: skillOpen.waiting.hash }, t('approvals.withdrawnToast'))
const restoreSkill = () => {
  skillsArchived = null
  return skillAction('skill-restore', '/restore', {}, t('skills.restoredToast'))
}

/** Back to a list without this one, so that the keyboard does not land on a row that is about to go. */
function dropSkill(id) {
  if (skillsList) skillsList = skillsList.filter((s) => s.id !== id)
  return showSkillList()
}

function confirmArchiveSkill() {
  const skill = skillOpen
  openDangerConfirm({
    title: t('skills.archiveTitle', { name: skill.name }),
    body: t('skills.archiveBody'),
    confirmLabel: t('skills.archive'),
    tone: 'primary',
    onConfirm: async (_checked, done) => {
      const res = await askSkills('POST', skillPath(skill.id, '/archive'), {})
      done()
      if (!res.ok) return showToast(skillFailure(res))
      skillsArchived = null
      showToast(t('skills.archivedToast'))
      loadReviewCount()
      if (skillView === 'one' && skillOpen && skillOpen.id === skill.id) dropSkill(skill.id)
    },
  })
}

/** Asks first, and sends the hash of the draft that was on screen then. `only`: nothing is left of the skill without this draft. `after` gets the Worker's answer. */
function askDiscardDraft(skill, only, after) {
  openDangerConfirm({
    title: t('skills.discardTitle', { name: skill.name }),
    body: only ? t('skills.discardBodyOnly') : t('skills.discardBody'),
    confirmLabel: t('skills.discardDraft'),
    onConfirm: async (_checked, done) => {
      const res = await askSkills('DELETE', skillPath(skill.id, '/draft'), { hash: skill.my_draft.hash })
      done()
      return after(res)
    },
  })
}

function confirmDiscardDraft() {
  const skill = skillOpen
  askDiscardDraft(skill, !!skillVersions && skillVersions.length === 1, async (res) => {
    const here = skillView === 'one' && skillOpen && skillOpen.id === skill.id
    if (!res.ok) {
      showToast(skillFailure(res))
      if (here && (res.status === 404 || res.status === 409)) await openSkill(skill.id, true)
      return
    }
    if (skillForm && skillForm.skill && skillForm.skill.id === skill.id) skillForm = null
    showToast(t('skills.discardedToast'))
    loadReviewCount()
    // Without the skill in the answer, nothing is left of it.
    if (here) return res.data.id ? openSkill(skill.id) : dropSkill(skill.id)
  })
}

async function exportSkill() {
  const { id } = skillOpen
  const person = skillsPerson
  try {
    const res = await fetch(`${WORKER_URL}${skillPath(id, '/export')}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    if (!res.ok) throw new Error()
    const file = await res.text()
    if (person !== skillsPerson) return
    downloadTextFile(document, file, 'SKILL.md', 'text/markdown')
    showToast(t('skills.exportedToast'))
  } catch {
    showToast(t('skills.failed'))
  }
}

// ── What changed ──────────────────────────────────────────────────────────

/** [kind, line, its number in the new text] for each line of both. */
function skillDiffLines(a, b) {
  let [x, y] = [a.split('\n'), b.split('\n')]
  const out = []
  let first = 0
  while (first < x.length && first < y.length && x[first] === y[first]) out.push(['same', x[first], ++first])
  let last = 0
  while (last < x.length - first && last < y.length - first && x[x.length - 1 - last] === y[y.length - 1 - last]) last++
  const tail = y.slice(y.length - last).map((line, i) => ['same', line, y.length - last + i + 1])
  x = x.slice(first, x.length - last)
  y = y.slice(first, y.length - last)
  // shortcut: past a million pairs the changed middle is shown as all out, all in. Enough while a skill is 32 KB.
  const best = x.length * y.length > 1e6 ? null : Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1))
  if (best) for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) best[i][j] = x[i] === y[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1])
  let [i, j] = [0, 0]
  while (i < x.length || j < y.length) {
    if (best && i < x.length && j < y.length && x[i] === y[j]) out.push(['same', x[i++], first + ++j])
    else if (i < x.length && (j >= y.length || !best || best[i + 1][j] >= best[i][j + 1])) out.push(['del', x[i++], 0])
    else out.push(['add', y[j], first + ++j])
  }
  return [...out, ...tail]
}

/** What to look at, for each kind in FINDING_KINDS (src/skills/skill-md.ts). A kind this page does not know still gets a sentence. */
function skillLook(kind) {
  if (kind === 'invisible') return t('skills.lookInvisible')
  if (kind === 'no_asking') return t('skills.lookNoAsking')
  if (kind === 'hides') return t('skills.lookHides')
  if (kind === 'outranks') return t('skills.lookOutranks')
  if (kind === 'sends_out') return t('skills.lookSendsOut')
  if (kind === 'asks_secret') return t('skills.lookAsksSecret')
  if (kind === 'missing_file') return t('skills.lookMissingFile')
  if (kind === 'encoded') return t('skills.lookEncoded')
  return t('skills.lookOther')
}

const skillMark = (kind, ...more) => skillEl('div', { class: 'skill-mark' }, skillIcon('alert-triangle'), ` ${skillLook(kind)}`, ...more)

/** One line: a sign, a colour, and a word for a screen reader. `marks` are the findings by line. */
function skillLine([kind, line, number], marks) {
  const word = { add: t('skills.added'), del: t('skills.removed') }[kind]
  const el = skillEl('div', { class: `skill-line skill-line--${kind}` },
    skillEl('i', { 'aria-hidden': 'true' }, { add: '+', del: '\u2212' }[kind]),
    skillEl('span', {}, word ? skillEl('span', { class: 'sr-only' }, `${word}: `) : null, skillText(line)))
  return kind === 'del' ? [el] : [el, ...(marks.get(number) || []).map((found) => skillMark(found))]
}

/** The kinds of finding for each line. */
function skillMarks(findings) {
  const marks = new Map()
  for (const { line, kind } of findings || []) marks.set(line, [...(marks.get(line) || []), kind])
  return marks
}

/** The findings of the text, or those of the description. */
const skillFindings = (findings, part = 'text') => (findings || []).filter((f) => (f.part || 'text') === part)

const skillPlain = (text, findings) => skillEl('div', { class: 'skill-diff' }, text.split('\n').flatMap((line, i) => skillLine(['same', line, i + 1], skillMarks(findings))))

/** Both texts as one. Longer runs without a change are folded, unless one of their lines needs a look, or the `whole` text is asked for. */
function skillDiff(a, b, findings, whole) {
  const marks = skillMarks(findings)
  const lines = skillDiffLines(a, b)
  const out = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i][0] !== 'same') {
      out.push(...skillLine(lines[i], marks))
      continue
    }
    const run = []
    while (i < lines.length && lines[i][0] === 'same') run.push(lines[i++])
    i--
    const drawn = run.flatMap((line) => skillLine(line, marks))
    if (whole || run.length < 2 || run.some((line) => marks.has(line[2]) || skillUnseenCount(line[1]))) {
      out.push(...drawn)
      continue
    }
    const more = skillEl('button', { type: 'button', class: 'skill-same', onclick: () => {
      const box = skillEl('div', { tabindex: '-1' }, drawn)
      more.replaceWith(box)
      box.focus()
    } }, tPlural('skills.sameLines', run.length))
    out.push(more)
  }
  return skillEl('div', { class: 'skill-diff' }, out)
}

/** A finding that points at no line of the text is still said. */
function skillLooseFindings(text, findings) {
  const count = text.split('\n').length
  return (findings || []).filter((f) => !(f.line >= 1 && f.line <= count)).map((f) => skillMark(f.kind, ' ', skillText(String(f.excerpt || ''))))
}

// ── Write or change ───────────────────────────────────────────────────────

/** The name as SKILL.md wants it: small letters, digits and single hyphens. '' when nothing is left. */
const skillSlug = (name) => name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-/, '').slice(0, 64).replace(/-$/, '')

function startSkillForm(from) {
  // What was typed for a new skill is still there after a look elsewhere.
  if (from || !skillForm || skillForm.skill) skillForm = { name: '', description: '', text: '', gone: 0, ...from, place: (from && from.place) || skillStartPlace() }
  skillView = 'write'
  renderSkills('skill-name')
}

function editSkill() {
  const skill = skillOpen
  const from = skill.my_draft || skillNow(skill)
  if (!skillForm || !skillForm.skill || skillForm.skill.id !== skill.id) {
    skillForm = { skill, gone: 0, name: skill.name, description: from.description, text: from.text, place: skillLockerId(skill.locker), base: skill.current && skill.my_draft ? skill.my_draft.base_version : skill.version || 0, draft: skill.my_draft ? skill.my_draft.number : null, hash: skill.my_draft ? skill.my_draft.hash : '' }
  }
  skillView = 'write'
  if (!meetNewerSkill(skill)) renderSkills('skill-use')
}

/**
 * Another version came into use since the text in the form was started: say so above it, and only then go on from that
 * one. True when there was one. What is typed stays.
 */
function meetNewerSkill(skill) {
  if (!skill.current || skill.version === skillForm.base) return false
  Object.assign(skillForm, { skill, base: skill.version, newer: skill.current })
  renderSkills('skill-newer')
  document.getElementById('skills-body').scrollTop = 0
  return true
}

/**
 * The draft on the server is not the text this form knows, but one from another window or an app: show it above what is
 * typed, and only then may a save replace it, as that needs its hash. True when there was one. What is typed stays.
 */
function meetOtherDraft(draft) {
  const form = skillForm
  if (draft && draft.hash === form.hash) return false
  form.hash = draft ? draft.hash : ''
  form.other = draft && draft.description === form.description && draft.text === form.text ? null : draft
  if (!form.other) return false
  renderSkills('skill-other')
  document.getElementById('skills-body').scrollTop = 0
  return true
}

function leaveSkillForm() {
  if (!skillForm || !skillForm.skill) return showSkillList()
  const { id } = skillForm.skill
  skillForm = null
  return openSkill(id)
}

const skillSlugLine = (name) => (skillSlug(name) ? t('skills.savedAs', { name: skillSlug(name) }) : t('skills.nameHint'))

function skillSizeLine(text) {
  const kb = (new TextEncoder().encode(text).length / 1024).toLocaleString(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 })
  const long = text.split('\n').length > SKILL_LONG_LINES ? ` ${t('skills.long', { n: SKILL_LONG_LINES })}` : ''
  return `${t('skills.size', { kb })}${long}`
}

const skillGoneLine = (count) => (count ? tPlural('skills.gone', count) : '')

/** What is in `input`, without what does not show. The caret stays where it was; nothing is touched while a word is being composed. */
function readSkillInput(form, input, event) {
  if (event && event.isComposing) return input.value
  const [clean, count] = cleanSkillText(input.value)
  if (count) {
    const caret = cleanSkillText(input.value.slice(0, input.selectionStart))[0].length
    input.value = clean
    input.setSelectionRange(caret, caret)
    form.gone += count
    document.getElementById('skill-gone').textContent = skillGoneLine(form.gone)
  }
  return clean
}

function skillNameField(form) {
  const line = skillEl('p', { class: 'project-slug', id: 'skill-slug', 'aria-live': 'polite' }, skillSlugLine(form.name))
  const input = skillEl('input', { class: 'project-input', id: 'skill-name', maxlength: '100', autocomplete: 'off', placeholder: t('skills.namePlaceholder'), 'aria-describedby': 'skill-slug', value: form.name, oninput: () => { form.name = input.value; line.textContent = skillSlugLine(form.name) } })
  return skillEl('div', { class: 'project-field' }, skillEl('label', { for: 'skill-name' }, t('skills.name')), input, line)
}

function skillWriteView() {
  const form = skillForm
  const { skill, newer, other } = form
  const size = skillEl('p', { class: 'skill-hint', id: 'skill-size' }, skillSizeLine(form.text))
  const use = skillEl('textarea', { class: 'project-input', id: 'skill-use', rows: '2', maxlength: '1024', autocomplete: 'off', placeholder: t('skills.usePlaceholder'), 'aria-describedby': 'skill-use-hint', value: form.description, oninput: (e) => { form.description = readSkillInput(form, use, e) }, oncompositionend: () => { form.description = readSkillInput(form, use) } })
  const text = skillEl('textarea', { class: 'project-input', id: 'skill-text', autocomplete: 'off', placeholder: t('skills.textPlaceholder'), 'aria-describedby': 'skill-size', value: form.text, oninput: (e) => typed(e), oncompositionend: () => typed() })
  const typed = (e) => {
    form.text = readSkillInput(form, text, e)
    size.textContent = skillSizeLine(form.text)
  }
  return [
    skillBack(skill ? skill.name : t('skills.all'), leaveSkillForm),
    skillEl('section', { class: 'panel project-create', 'aria-labelledby': 'skill-title' },
      skillEl('h2', { id: 'skill-title', tabindex: '-1' }, skill ? t('skills.changeTitle') : t('skills.new')),
      other ? skillEl('div', { class: 'view-held', id: 'skill-other', tabindex: '-1' }, skillEl('p', { class: 'view-held-line' }, t('skills.otherDraft', { n: other.number, by: other.client ? `${skillWithApp(other)} ` : '' })),
        ...skillCompare('skill-other-compare', t('skills.otherToYours'), other, form, true)) : null,
      newer ? skillEl('div', { class: 'view-held', id: 'skill-newer', tabindex: '-1' }, skillEl('p', { class: 'view-held-line' }, t('skills.newer', { n: newer.number, author: skillBy(newer) })),
        ...skillCompare('skill-newer-compare', t('skills.toYours', { n: newer.number }), newer, form)) : null,
      skillEl('form', { id: 'skill-form', novalidate: true, onsubmit: (e) => { e.preventDefault(); saveSkill('publish') } },
        skill
          ? skillEl('div', { class: 'project-field' }, skillEl('b', { class: 'skill-label' }, t('skills.name')), skillEl('p', { class: 'skill-fixed' }, skillEl('code', {}, skillText(skill.name))),
              skillHint(t('skills.nameFixed'), ' ', skill.current ? skillEl('button', { type: 'button', class: 'history-link-btn', id: 'skill-copy-instead', onclick: openSkillCopy }, t('skills.copyInstead')) : null))
          : skillNameField(form),
        skillEl('div', { class: 'project-field' }, skillEl('label', { for: 'skill-use' }, t('skills.useWhen')), use, skillEl('p', { class: 'skill-hint', id: 'skill-use-hint' }, t('skills.useHint'))),
        skillEl('div', { class: 'project-field' }, skillEl('label', { for: 'skill-text' }, t('skills.steps')), text, size, skillEl('p', { class: 'skill-hint', id: 'skill-gone', role: 'status' }, skillGoneLine(form.gone))),
        skillError('skill-error'),
        skillEl('div', { class: 'skill-foot' },
          skillPlaceField(form.place, skill, (id) => { form.place = id }),
          skillEl('div', { class: 'project-create-actions' },
            skillButton('skill-draft', t('skills.saveDraft'), () => saveSkill('draft')),
            skillButton('skill-send', skillNextStep(form.place, skill).send, undefined, { type: 'submit', primary: true }))))),
  ]
}

/** A button says that it is held, and does nothing: disabled, it would lose the keyboard. A menu or a switch has no such state. */
function holdSkillControl(el, held) {
  if (el.tagName === 'BUTTON') el.setAttribute('aria-disabled', String(held))
  else el.disabled = held
}

/** Hold the buttons of a form while it is sent; returns how to let go of them, which gives a switch the keyboard back. */
function holdSkillButtons(...ids) {
  const buttons = ids.map((id) => document.getElementById(id)).filter(Boolean)
  const had = buttons.find((btn) => btn === document.activeElement)
  for (const btn of buttons) holdSkillControl(btn, true)
  return () => {
    for (const btn of buttons) holdSkillControl(btn, false)
    if (had && had.isConnected && (!document.activeElement || document.activeElement === document.body)) had.focus()
  }
}

/** The form on screen, if it is one that is sent. */
const shownSkillForm = () => ({ write: skillForm, copy: skillCopyForm, import: skillImport })[skillView]

/** Fields are read-only, so that they keep the keyboard and are still read out. A menu has no such state. */
function markSkillForm(sending) {
  const find = (...ids) => ids.map((id) => document.getElementById(id)).filter(Boolean)
  for (const field of find('skill-name', 'skill-use', 'skill-text')) field.readOnly = sending
  const fixed = skillView === 'write' && skillForm.skill
  for (const el of find('skill-draft', 'skill-send', 'skill-import-edit', fixed ? '' : 'skill-place')) holdSkillControl(el, sending)
}

/** Hold the whole form while it is sent, also when it is drawn again meanwhile; returns how to let go of it. */
function holdSkillForm(form) {
  const giveBack = holdSkillButtons('skill-draft', 'skill-send', 'skill-import-edit')
  form.sending = true
  markSkillForm(true)
  return () => {
    form.sending = false
    if (shownSkillForm() === form) markSkillForm(false)
    giveBack()
  }
}

async function saveSkill(action) {
  const form = skillForm
  if (!form || form.sending) return
  const { skill } = form
  if (!skill && !skillSlug(form.name)) return showSkillError('skill-error', t('skills.needName'), 'skill-name')
  if (!form.description.trim()) return showSkillError('skill-error', t('skills.needUse'), 'skill-use')
  if (!form.text.trim()) return showSkillError('skill-error', t('skills.needText'), 'skill-text')
  if (new TextEncoder().encode(form.text).length > SKILL_MAX_BYTES) return showSkillError('skill-error', t('skills.tooLong'), 'skill-text')
  if (!form.place) return showSkillError('skill-error', t('lockers.chooseFirst'), 'skill-place')
  const letGo = holdSkillForm(form)
  const [description, text] = [form.description, form.text].map((part) => cleanSkillText(part)[0])
  let res
  if (!skill) res = await askSkills('POST', '/skills', { locker: skillLockerBody(form.place), name: skillSlug(form.name), description, text, action })
  else if (form.draft === null) res = await askSkills('POST', skillPath(skill.id, '/versions'), { description, text, base_version: form.base, action })
  else {
    res = await askSkills('PUT', skillPath(skill.id, `/versions/${form.draft}`), { hash: form.hash, description, text, base_version: form.base })
    if (res.ok && action === 'publish') {
      form.other = null
      // The hash of what was typed here, never of what another window saved in the same moment.
      const saved = res.data.my_draft
      if (saved && saved.description === description && saved.text === text) {
        form.hash = saved.hash
        res = await askSkills('POST', skillPath(skill.id, `/versions/${form.draft}/publish`), { ...skillSeen(saved), ...(res.sensitiveConfirmed ? { confirm_sensitive: res.sensitiveConfirmed } : {}) })
      } else res = { ok: false, status: 409, data: { code: 'changed' } }
    }
  }
  const now = (res.data.code === 'changed' || res.status === 404) && skill && shownSkillForm() === form ? await askSkills('GET', skillPath(skill.id)) : null
  letGo()
  if (!res.ok) {
    if (now && now.ok && shownSkillForm() === form) {
      skillOpen = now.data
      res.data.code = 'changed'
      const { my_draft: draft } = now.data
      form.draft = draft ? draft.number : null
      // One after the other: a draft that changed as well is met by the next save, which still has the old hash.
      if (meetNewerSkill(now.data) || meetOtherDraft(draft)) return
    }
    if (skillForm === form && skillView === 'write') {
      // The draft shown there has been replaced, or is gone.
      if (!form.other && document.getElementById('skill-other')) renderSkills()
      showSkillError('skill-error', skillFailure(res, action === 'draft'), res.data.code === 'name_taken' ? 'skill-name' : '')
    } else showToast(skillFailure(res, action === 'draft'))
    return
  }
  const here = skillForm === form && skillView === 'write'
  if (skillForm === form) skillForm = null
  const said = action === 'draft' ? t('skills.draftToast') : skillSaid(res.data)
  return skillWritten(res.data, said, here)
}

// ── Copy ──────────────────────────────────────────────────────────────────

let skillCopyForm = null

function openSkillCopy() {
  const skill = skillForm && skillView === 'write' ? skillForm.skill : skillOpen
  const here = skillLockerId(skill.locker)
  // Another locker if there is one; in the same one only a new name works.
  // The hash says which text this is a copy of: the one that was on screen.
  skillCopyForm = { skill, hash: skill.current.hash, name: skill.name, place: skillView === 'write' ? here : skillPlaceIds().find((id) => id !== here) || here }
  skillView = 'copy'
  renderSkills('skill-title')
}

function skillCopyView() {
  const form = skillCopyForm
  return [
    skillBack(form.skill.name, () => (skillForm && skillForm.skill && skillForm.skill.id === form.skill.id ? editSkill() : openSkill(form.skill.id))),
    skillEl('section', { class: 'panel project-create', 'aria-labelledby': 'skill-title' },
      skillEl('h2', { id: 'skill-title', tabindex: '-1' }, t('skills.copyTitle', { name: form.skill.name })),
      skillEl('form', { id: 'skill-copy-form', novalidate: true, onsubmit: (e) => { e.preventDefault(); sendSkillCopy() } },
        skillHint(t('skills.copyNote')),
        skillNameField(form),
        skillError('skill-error'),
        skillEl('div', { class: 'skill-foot' }, skillPlaceField(form.place, null, (id) => { form.place = id }),
          skillEl('div', { class: 'project-create-actions' }, skillButton('skill-send', skillNextStep(form.place).send, undefined, { type: 'submit', primary: true }))))),
  ]
}

async function sendSkillCopy() {
  const form = skillCopyForm
  if (form.sending) return
  const name = skillSlug(form.name)
  if (!name) return showSkillError('skill-error', t('skills.needName'), 'skill-name')
  if (name === form.skill.name && form.place === skillLockerId(form.skill.locker)) return showSkillError('skill-error', t('skills.copySame'), 'skill-name')
  const letGo = holdSkillForm(form)
  const res = await askSkills('POST', skillPath(form.skill.id, '/copy'), { locker: skillLockerBody(form.place), name, hash: form.hash })
  letGo()
  const here = shownSkillForm() === form
  // Not the text that was on screen any more: back to the skill as it is now.
  if (['changed', 'not_published'].includes(res.data.code) && here) {
    showToast(t('skills.changedLook'))
    return openSkill(form.skill.id)
  }
  if (!res.ok) return here ? showSkillError('skill-error', skillFailure(res), res.data.code === 'name_taken' ? 'skill-name' : '') : showToast(skillFailure(res))
  return skillWritten(res.data, skillSaid(res.data), here)
}

// ── Import ────────────────────────────────────────────────────────────────

function openSkillImport() {
  skillFileAsked++
  skillImport = null
  skillView = 'import'
  renderSkills('skill-title')
}

async function readSkillFile(file) {
  if (!file) return
  const asked = ++skillFileAsked
  if (file.size > SKILL_MAX_FILE) return showSkillError('skill-error', t('skills.tooLong'))
  const [clean, count] = cleanSkillText(await file.text())
  if (asked !== skillFileAsked) return
  const res = await askSkills('POST', '/skills/import/preview', { file: clean })
  if (asked !== skillFileAsked || skillView !== 'import') return
  if (!res.ok) return showSkillError('skill-error', skillFailure(res))
  // Once more: a header can spell such a character out.
  const parts = [res.data.name, res.data.description, res.data.text].map((part) => cleanSkillText(part || ''))
  const [[name], [description], [text]] = parts
  skillImport = { ...res.data, name, description, text, gone: parts.reduce((sum, part) => sum + part[1], count), place: skillStartPlace() }
  renderSkills('skill-title')
}

const skillStaysOut = () => skillEl('p', { class: 'skill-hint skill-stays-out' }, skillIcon('file-off'), skillEl('span', {}, t('skills.staysOut')))

/** Why a field of the file stays out, for the two that would do something. */
const skillLeftWhy = (field) => (field === 'allowed-tools' ? ` (${t('skills.leftTools')})` : field === 'hooks' ? ` (${t('skills.leftHooks')})` : '')

function skillImportView() {
  const found = skillImport
  if (!found) {
    const input = skillEl('input', { type: 'file', id: 'skill-file', accept: '.md,text/markdown', onchange: () => { const [file] = input.files; input.value = ''; return readSkillFile(file) } })
    return [
      skillBack(t('skills.all'), showSkillList),
      skillEl('header', { class: 'project-head' }, skillEl('h2', { id: 'skill-title', tabindex: '-1' }, t('skills.importTitle')), skillEl('p', { class: 'project-head-desc' }, t('skills.importLede'))),
      skillEl('div', { class: 'skill-drop' }, skillStaysOut(), input, skillEl('label', { class: 'btn btn-primary btn-sm', for: 'skill-file' }, skillIcon('file-import'), t('skills.chooseFile'))),
      skillError('skill-error'),
    ]
  }
  const { name, description, text, gone, dropped = [], errors = [] } = found
  const findings = skillFindings(found.findings)
  const fits = skillSlug(name)
  return [
    skillBack(t('skills.anotherFile'), openSkillImport),
    skillEl('section', { class: 'panel project-create', 'aria-labelledby': 'skill-title' },
      skillEl('p', { class: 'digest-note' }, t('skills.notSaved')),
      skillEl('h2', { id: 'skill-title', tabindex: '-1' }, name ? skillText(name) : t('skills.noName')),
      skillHint(`${t('skills.useWhen')}: `, description ? skillText(description) : t('skills.noUse')),
      skillFindings(found.findings, 'description').map((f) => skillMark(f.kind)),
      gone ? skillHint(skillGoneLine(gone)) : null,
      text.split('\n').length > SKILL_LONG_LINES ? skillHint(t('skills.long', { n: SKILL_LONG_LINES })) : null,
      errors.map((error) => skillEl('p', { class: 'inline-error' }, skillIcon('alert-triangle'), ' ', skillText(String(error)))),
      fits && fits !== name ? skillHint(t('skills.nameFits', { name: fits })) : null,
      skillLooseFindings(text, findings),
      skillPlain(text, findings),
      skillEl('h3', { class: 'skill-title' }, t('skills.leftOut')),
      dropped.length ? skillEl('ul', { class: 'skill-left' }, dropped.map((field) => skillEl('li', {}, skillIcon('x'), skillEl('span', {}, skillEl('code', {}, skillText(String(field))), skillLeftWhy(field))))) : null,
      skillStaysOut(),
      skillError('skill-error'),
      skillEl('div', { class: 'skill-foot' },
        skillPlaceField(found.place, null, (id) => { found.place = id }),
        skillEl('div', { class: 'project-create-actions' },
          skillButton('skill-import-edit', t('skills.changeFirst'), () => startSkillForm({ name: fits || name, description, text, gone, place: found.place }), { icon: 'pencil', primary: errors.length > 0 }),
          errors.length ? null : skillButton('skill-send', skillNextStep(found.place).send, saveSkillImport, { primary: true })))),
  ]
}

async function saveSkillImport() {
  const found = skillImport
  if (!found.place) return showSkillError('skill-error', t('lockers.chooseFirst'), 'skill-place')
  const letGo = holdSkillForm(found)
  const { name, description, text } = found
  const res = await askSkills('POST', '/skills', { locker: skillLockerBody(found.place), name, description, text, action: 'publish' })
  letGo()
  const here = shownSkillForm() === found
  if (!res.ok) return here ? showSkillError('skill-error', skillFailure(res)) : showToast(skillFailure(res))
  return skillWritten(res.data, skillSaid(res.data), here)
}

// ── On the Review screen ──────────────────────────────────────────────────

/** The skills for the open tab of Review, in full. */
let skillReviews = []
let skillReviewsMore = 0
let skillReviewsFailed = false
/** The skill whose refusal is being written, and what is written of it. */
let skillRejecting = ''
let skillReason = ''
const SKILL_REVIEWS_SHOWN = 20

/** What there is to decide about a skill: a change that waits, and one's own draft that an AI app wrote. */
const skillsToReview = (skills) => skills.reduce((n, s) => n + (s.waiting_for_me ? 1 : 0) + (s.ai_draft_for_me ? 1 : 0), 0)

/** { to_review, mine } for the number on the tab, or null when it could not be read. */
async function countSkillReviews() {
  if (!hasOpenLockers()) return { to_review: 0, mine: 0 }
  if (!(await fetchSkills())) return null
  return { to_review: skillsToReview(skillsList), mine: skillsList.filter((s) => s.waiting_mine).length }
}

/** Read what `tab` shows. js/approvals.js draws it when it is there. */
async function loadSkillReviews(tab) {
  if (!hasOpenLockers()) return { skills: [], more: 0, failed: false }
  if (!(await fetchSkills())) return { skills: [], more: 0, failed: true }
  const rows = skillsList.filter((s) => (tab === 'mine' ? s.waiting_mine : skillsToReview([s])))
  const full = await Promise.all(rows.slice(0, SKILL_REVIEWS_SHOWN).map((s) => askSkills('GET', skillPath(s.id))))
  // Decided or withdrawn while it was read: no longer here, which is not a failure.
  const skills = full.filter((res) => res.ok && (tab === 'mine' ? res.data.waiting : skillsToReview([res.data]))).map((res) => res.data)
  const left = rows.slice(SKILL_REVIEWS_SHOWN)
  return { skills, more: tab === 'mine' ? left.length : skillsToReview(left), failed: full.some((res) => !res.ok && res.status !== 404) }
}

function setSkillReviews({ skills, more, failed }) {
  skillReviews = skills
  skillReviewsMore = more
  skillReviewsFailed = failed
  // Not read is not gone: a reason that is being written is kept for the next try.
  if (!failed && !skills.some((s) => s.id === skillRejecting && s.waiting_for_me)) skillRejecting = skillReason = ''
}

/** Whether there is anything of them on the screen. */
const skillReviewsShown = () => skillReviewsFailed || skillReviews.length > 0

/** [the ID of its card, the skill, what draws it] for everything `tab` shows. */
const skillCards = (tab) => skillReviews.flatMap((s) => (tab === 'mine' ? [[`review-skill-${s.id}`, s, ownSkillCard]] : [
  ...(s.waiting_for_me ? [[`review-skill-${s.id}`, s, skillReviewCard]] : []),
  ...(s.ai_draft_for_me ? [[`review-draft-${s.id}`, s, skillDraftCard]] : []),
]))

function renderSkillReviews(tab, focus) {
  const box = document.getElementById('review-skills')
  if (!box) return
  redrawSkills(box, [
    ...(skillReviewsFailed ? [skillEl('p', { class: 'digest-note', role: 'alert' }, t('skills.loadFailed'))] : []),
    ...skillCards(tab).map(([, skill, draw]) => draw(skill)),
    ...(skillReviewsMore ? [skillEl('p', { class: 'digest-note' }, tPlural('approvals.more', skillReviewsMore))] : []),
  ], focus)
}

/** A version that would come into use: what it replaces, who wrote it, what to look at, and all of its text. */
function skillProposal(id, title, skill, version, findings, whole, ...below) {
  const { current } = skill
  const who = whoSees(skillLockerId(skill.locker))
  const [inUse, inText] = [skillFindings(findings, 'description'), skillFindings(findings)]
  const look = skillMarks(inUse).size + skillMarks(inText).size
  const numbers = current && { old: current.number, n: version.number, who }
  const about = who ? (current ? t('skills.wouldReplace', numbers) : t('skills.wouldBeNew', { who }))
    : current ? t('skills.wouldReplaceMine', numbers) : t('skills.wouldBeNewMine')
  const part = (key, found) => (current ? skillDiff(current[key], version[key], found, whole) : skillPlain(version[key], found))
  return skillEl('article', { class: 'panel project-create', id, tabindex: '-1', 'aria-label': title },
    skillEl('p', { class: 'digest-note' }, `${title} · ${relativeTime(version.created_at)}`),
    skillEl('h3', { class: 'skill-title' }, skillText(skill.name)),
    skillHint([skillWithApp(version), about, look ? tPlural('skills.closerLook', look) : ''].filter(Boolean).join(' ')),
    skillUnseenWarning(`${version.description}${version.text}`),
    skillHint(t('skills.useWhen')),
    skillLooseFindings(version.description, inUse),
    part('description', inUse),
    skillHint(t('skills.steps')),
    skillLooseFindings(version.text, inText),
    part('text', inText),
    ...below)
}

function skillReviewCard(skill) {
  const { current, waiting } = skill
  const names = { who: waiting.author, locker: skillLockerName(skill.locker) }
  return skillProposal(`review-skill-${skill.id}`, current ? t('skills.wantsChange', names) : t('skills.wantsNew', names), skill, waiting, skill.findings, false, skillReviewActions(skill))
}

/** One's own draft that an AI app wrote, in a locker where nobody else can approve it. */
function skillDraftCard(skill) {
  const { id, current, my_draft: draft } = skill
  // The findings are those of the version that waits, if there is one.
  const findings = skill.has_waiting ? [] : skill.findings
  // Nothing can be published past a change that waits, nor over a version this text was not written from.
  const newer = !skill.has_waiting && draft.base_version !== (skill.version || 0)
  const next = skill.has_waiting ? ['checks', t('skills.draftBehind')]
    : newer ? ['alert-triangle', t('skills.draftOld', { n: skill.version || 0 })]
      : skill.may.needs_sign_in ? ['lock', t('skills.nextSignIn')] : null
  return skillProposal(`review-draft-${id}`, t('skills.aiDraft', { locker: skillLockerName(skill.locker) }), skill, draft, findings, true,
    next ? skillHint(skillIcon(next[0]), ` ${next[1]}`) : null,
    skillEl('div', { class: 'project-create-actions' },
      skill.has_waiting ? null
        : newer ? skillButton(`skill-open-${id}`, t('skills.open'), () => openFromReview(id), { primary: true })
          : skillButton(`skill-publish-${id}`, t('approvals.approve'), () => publishSkillDraft(skill), { primary: true }),
      skillButton(`skill-discard-${id}`, t('skills.discardDraft'), () => discardFromReview(skill), { hide: 'not-by-code' })))
}

function skillReviewActions(skill) {
  const { id } = skill
  if (skillRejecting !== id) {
    return skillEl('div', { class: 'project-create-actions' },
      skillButton(`skill-approve-${id}`, t('approvals.approve'), () => decideSkill(skill, 'approve', skillSeen(skill.waiting)), { primary: true }),
      skillButton(`skill-reject-${id}`, t('approvals.rejectOpen'), () => startRejectingSkill(id)))
  }
  const reason = skillEl('textarea', { class: 'project-input', id: 'skill-reason', rows: '2', maxlength: '500', autocomplete: 'off', value: skillReason, oninput: () => { skillReason = reason.value }, onkeydown: (e) => { if (e.key === 'Escape') startRejectingSkill('') } })
  return skillEl('div', {},
    skillEl('div', { class: 'project-field' }, skillEl('label', { for: 'skill-reason' }, t('approvals.reasonLabel')), reason),
    skillError('skill-reason-error'),
    skillEl('div', { class: 'project-create-actions' },
      skillButton('skill-reject-send', t('approvals.reject'), () => {
        const text = skillReason.trim()
        if (!text) return showSkillError('skill-reason-error', t('approvals.reasonNeeded'), 'skill-reason')
        return decideSkill(skill, 'refuse', { ...skillSeen(skill.waiting), reason: text })
      }, { primary: true }),
      skillButton('skill-reject-cancel', t('memories.cancel'), () => startRejectingSkill(''))))
}

function startRejectingSkill(id) {
  const from = skillRejecting
  if (id !== from) skillReason = ''
  skillRejecting = id
  renderSkillReviews('to_review', id ? 'skill-reason' : `skill-reject-${from}`)
}

function openFromReview(id) {
  switchTab('skills')
  return openSkill(id)
}

function ownSkillCard(skill) {
  const locker = skillLockerName(skill.locker)
  const names = skillApprovers(skillLockerId(skill.locker))
  const title = skill.current ? t('skills.mineChange', { locker }) : t('skills.mineNew', { locker })
  return skillEl('article', { class: 'panel project-create', id: `review-skill-${skill.id}`, tabindex: '-1', 'aria-label': title },
    skillEl('p', { class: 'digest-note' }, `${title} · ${relativeTime(skill.waiting.created_at)}`),
    skillEl('h3', { class: 'skill-title' }, skillText(skill.name)),
    skillHint(skillWithApp(skill.waiting), skill.waiting.client ? ' ' : '', `${t('approvals.statusPending')}.`, names ? ` ${t('skills.canApprove', { names })}` : ''),
    skillEl('div', { class: 'project-create-actions' },
      skillButton(`skill-open-${skill.id}`, t('skills.open'), () => openFromReview(skill.id)),
      skillButton(`skill-take-back-${skill.id}`, t('approvals.withdraw'), () => decideSkill(skill, 'withdraw', { hash: skill.waiting.hash }))))
}

const skillCardPlace = (card) => skillCards(reviewTab).findIndex(([id]) => id === card)

/**
 * After an answer about the card `card`, which was number `at`: read again whatever the answer was, and give the
 * keyboard that card, or the one that took its place. `said`: what to say when it was done.
 */
async function skillDecided(card, at, res, said) {
  await readReview().skills
  loadReviewCount()
  const ids = skillCards(reviewTab).map(([id]) => id)
  const here = ids.includes(card)
  const el = currentTab === 'review' && document.getElementById((here ? card : ids[Math.min(at, ids.length - 1)]) || `review-tab-${reviewTab}`)
  if (el) el.focus()
  if (res.ok) showToast(said)
  else showToast(!here ? t('approvals.alreadyGone') : ['full', 'author_gone'].includes(res.data.code) ? skillFailure(res) : t('approvals.changedLook'))
}

/** Sent with what was on screen: skillSeen(), or the hash alone to take one's own back. */
async function decideSkill(skill, action, body) {
  const reason = document.getElementById('skill-reason')
  if (reason) reason.readOnly = true
  const letGo = holdSkillButtons(`skill-approve-${skill.id}`, `skill-reject-${skill.id}`, 'skill-reject-send', `skill-take-back-${skill.id}`)
  const card = `review-skill-${skill.id}`
  const at = skillCardPlace(card)
  const res = await askSkills('POST', skillPath(skill.id, `/versions/${skill.waiting.number}/${action}`), body)
  if (!res.ok && res.status !== 409 && res.status !== 404) {
    letGo()
    if (reason) reason.readOnly = false
    showToast(skillFailure(res))
    return
  }
  if (res.ok && skillRejecting === skill.id) skillRejecting = skillReason = ''
  return skillDecided(card, at, res, action === 'approve' ? t('skills.approvedToast', { n: skill.waiting.number, locker: skillLockerName(skill.locker) })
    : action === 'refuse' ? t('approvals.rejectedToast') : t('approvals.withdrawnToast'))
}

/** The draft is no draft any more. What is being typed in its form stays, and is saved as a new version, or as a new skill when none is left. */
function keepSkillForm(skill, gone) {
  if (skillForm && skillForm.skill && skillForm.skill.id === skill.id) Object.assign(skillForm, { draft: null }, gone && { skill: null })
}

/** Sent with what is on screen, like decideSkill. */
async function publishSkillDraft(skill) {
  const { id, my_draft: draft } = skill
  const letGo = holdSkillButtons(`skill-publish-${id}`, `skill-discard-${id}`)
  const card = `review-draft-${id}`
  const at = skillCardPlace(card)
  const res = await askSkills('POST', skillPath(id, `/versions/${draft.number}/publish`), skillSeen(draft))
  if (!res.ok && res.status !== 409 && res.status !== 404) {
    letGo()
    showToast(skillFailure(res))
    return
  }
  if (res.ok) keepSkillForm(skill)
  // Somebody who can approve may have come meanwhile: then it waits for them.
  const locker = skillLockerName(skill.locker)
  return skillDecided(card, at, res, skillWaits(res.data) ? t('approvals.sentToast', { team: locker }) : t('skills.approvedToast', { n: draft.number, locker }))
}

function discardFromReview(skill) {
  const card = `review-draft-${skill.id}`
  askDiscardDraft(skill, !skill.current && !skill.has_waiting && skill.my_draft.number === 1, (res) => {
    if (!res.ok && (res.data.code === 'on_hold' || (res.status !== 409 && res.status !== 404))) return showToast(skillFailure(res))
    if (res.ok) keepSkillForm(skill, !res.data.id)
    return skillDecided(card, skillCardPlace(card), res, t('skills.discardedToast'))
  })
}
