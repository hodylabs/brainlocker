// Settings > Backup > Backup to your own storage (a page of organization.js): /backup-storage. The owner changes it,
// admins read it, and members do not see its line. The typed keys go with the form: closeOrganization() closes it.

const STORAGE_FIELDS = ['endpoint', 'region', 'bucket', 'folder', 'key_id', 'secret_key', 'encryption_key']
/** The Worker answers at once and works on: a small backup is over by then. */
const STORAGE_RUN_WAIT = 4000

/** The last answer, or null: not read, or it failed. */
let ownStorage = null
let ownStorageFailed = false
/** Whether the open form takes a new key for the files, in place of the saved one. */
let storageKeyNew = false
/** The shared lockers the open form offers. */
let storageLockers = []

function storageLineState() {
  if (ownStorageFailed) return [t('organization.stateUnread'), true]
  if (!ownStorage) return ['']
  if (!ownStorage.on) return [t('organization.stateOff')]
  if (ownStorage.problem) return [t('organization.stateFailing'), true]
  // No backup finished yet is not a sign that it works.
  return [ownStorage.last ? t('organization.stateWorking') : t('organization.stateOn')]
}

/** The Backup section, which everyone has. The line to one's own storage, and what it says, only for the owner and admins. */
async function loadBackupSection(page) {
  const openAsked = orgPageAsked('backup', page)
  renderOrgLists()
  await null // openSettings() puts the focus on the section first
  openAsked()
  await settingsStatusLoaded
  if (settingsSectionShown() !== 'backup') return
  renderOwnStorage()
  openAsked()
  if (settingsStatusState !== 'ok') return
  await loadOwnStorage()
}

/** Counts the changes: the backup can be turned off while a save is still on its way. */
let storageChanges = 0

/** Saves, and shows the answer. When another change was made since, that is read instead: `late`. null: somebody else is here. */
async function changeOwnStorage(method, body) {
  const change = ++storageChanges
  const r = await orgSave(method, '/backup-storage', body)
  if (!r || !r.ok) return r
  if (change === storageChanges) showOwnStorage(r.data)
  else {
    r.late = true
    await loadOwnStorage()
  }
  return r
}

async function loadOwnStorage() {
  const r = await orgRead('/backup-storage')
  if (!r) return
  ownStorageFailed = !r.ok || typeof r.data.on !== 'boolean'
  ownStorage = ownStorageFailed ? null : r.data
  renderOwnStorage()
}

const storageNotes = (n) => tPlural('ownStorage.notes', n || 0)

/** Each a line of text, and true for the warning colour. An Auditor's answer has no number of notes. */
function storageAbout(s) {
  const lockers = [...s.lockers.map((team) => placeName(team)), s.other_lockers && tPlural('ownStorage.others', s.other_lockers), s.my_locker && (settingsIsOwner() ? t('lockers.mine') : t('ownStorage.ownersLocker'))]
  const run = s.running
  return [
    [`${s.host} · ${s.every === 'week' ? t('ownStorage.week') : t('ownStorage.day')}`],
    [t('ownStorage.inside', { list: lockers.filter(Boolean).join(', ') })],
    s.encrypted && [t('ownStorage.encryptedWith', { key: s.encrypted })],
    s.problem && [refusedWords(s.problem.code, s.problem.text), true],
    [!s.last ? t('ownStorage.none') : s.last.notes === undefined ? t('ownStorage.lastAt', { when: relativeTime(s.last.at) }) : t('ownStorage.last', { when: relativeTime(s.last.at), notes: storageNotes(s.last.notes) })],
    run ? [run.notes === undefined ? t('ownStorage.runningSince', { when: relativeTime(run.started_at) }) : t('ownStorage.running', { when: relativeTime(run.started_at), notes: storageNotes(run.notes) })] : s.next_at <= Date.now() && [t('ownStorage.soon')],
  ].filter(Boolean)
}

function renderOwnStorage() {
  const owner = settingsIsOwner()
  const form = !orgAt('storage-form').hidden
  const s = ownStorage
  orgAt('storage-about').hidden = form
  orgAt('storage-about').innerHTML = ownStorageFailed
    ? `<p class="digest-note">${escHtml(t('organization.unread'))}</p>`
    : s && s.on
      ? `<div class="org-stream-about"><b>${escHtml([s.bucket, s.folder].filter(Boolean).join('/'))}</b>${storageAbout(s).map(([text, warn]) => `<small${warn ? ' class="org-warn"' : ''}>${escHtml(text)}</small>`).join('')}</div>`
      : ''
  orgAt('storage-new').hidden = !owner || form || !s || s.on
  for (const id of ['test', 'run', 'change', 'off']) orgAt(`storage-${id}`).hidden = !owner || form || !s || !s.on
  orgAt('storage-save').hidden = orgAt('storage-cancel').hidden = !form
  orgAt('backup-owner-note').hidden = owner
  orgAt('backup-owner-note').textContent = notOwnerNote()
  renderOrgLists()
}

// ── The form ──────────────────────────────────────────────────────────────

const storageField = (name) => orgAt(`storage-field-${name}`)

/** Some providers show their endpoint without the https://. '' when it is not such an address. */
function storageHost(typed) {
  const address = typed.includes('://') ? typed : `https://${typed}`
  return settingsHttps(address) ? new URL(address).host : ''
}

function openStorageForm() {
  if (!settingsIsOwner() || !ownStorage) return
  const s = ownStorage.on ? ownStorage : { host: '', region: '', bucket: '', folder: '', every: 'day', lockers: [], other_lockers: 0, my_locker: false }
  orgError('storage-error', '')
  storageField('endpoint').value = s.host
  for (const name of ['region', 'bucket', 'folder']) storageField(name).value = s[name]
  orgAt('storage-every').value = s.every
  storageLockers = lockersForKeys().map((team) => team.id)
  const picked = s.lockers.map((team) => team.id)
  orgAt('storage-lockers').innerHTML = storageLockers
    .map((id) => `<label class="team-open-row"><input type="checkbox" id="storage-locker-${escAttr(id)}"${picked.includes(id) ? ' checked' : ''} /><span>${escHtml(lockerName(id))}</span></label>`)
    .join('')
  orgAt('storage-mine').checked = s.my_locker
  // Nothing leaves the backup without a word: one the owner cannot pick here is not in the list above.
  const lost = s.other_lockers + picked.filter((id) => !storageLockers.includes(id)).length
  orgAt('storage-lost').hidden = !lost
  orgAt('storage-lost').textContent = lost ? tPlural('ownStorage.lost', lost) : ''
  orgAt('storage-encrypt').checked = !!s.encrypted
  storageKeyNew = !s.encrypted
  orgAt('storage-form').hidden = false
  syncStorageKeys()
  syncStorageKey()
  renderOwnStorage()
  storageField('endpoint').focus()
}

/** The saved keys are for the saved host only. */
function storageNeedsKeys() {
  return !ownStorage || !ownStorage.on || storageHost((storageField('endpoint').value || '').trim()) !== ownStorage.host
}

function syncStorageKeys() {
  const text = !ownStorage || !ownStorage.on ? t('ownStorage.keysNew') : storageNeedsKeys() ? t('ownStorage.keysAgain') : t('ownStorage.keysKept')
  // Said once, not again with every letter.
  if (orgAt('storage-keys-note').textContent !== text) orgAt('storage-keys-note').textContent = text
}

/** The key for the files: the saved one, or a field for a new one. */
function syncStorageKey() {
  const on = orgAt('storage-encrypt').checked
  orgAt('storage-key-saved').hidden = !on || storageKeyNew
  orgAt('storage-key-which').textContent = ownStorage && ownStorage.encrypted ? t('ownStorage.encryptedWith', { key: ownStorage.encrypted }) : ''
  orgAt('storage-key-new').hidden = !on || !storageKeyNew
  orgAt('storage-know').hidden = on
  orgAt('storage-know-encrypted').hidden = !on
}

function changeStorageKey() {
  storageKeyNew = true
  syncStorageKey()
  storageField('encryption_key').focus()
}

/** Another key needs its own "I have stored the key". */
function storageKeyEdited() {
  orgAt('storage-key-stored').checked = false
}

function makeStorageKey() {
  storageField('encryption_key').value = newBackupKey()
  storageKeyEdited()
  storageField('encryption_key').focus()
  storageField('encryption_key').select()
}

async function copyStorageKey() {
  const key = (storageField('encryption_key').value || '').trim()
  if (!key) return storageField('encryption_key').focus()
  try {
    await navigator.clipboard.writeText(key)
    showToast(t('team.copied'))
  } catch {
    showToast(t('team.actionFailed'))
  }
}

function closeStorageForm() {
  orgView++
  for (const name of STORAGE_FIELDS) storageField(name).value = ''
  storageLockers = []
  orgAt('storage-lockers').innerHTML = orgAt('storage-lost').textContent = ''
  for (const id of ['mine', 'encrypt', 'key-stored']) orgAt(`storage-${id}`).checked = false
  orgAt('storage-form').hidden = true
  orgError('storage-error', '')
  renderOwnStorage()
}

function cancelStorageForm() {
  closeStorageForm()
  orgAt(ownStorage && ownStorage.on ? 'storage-change' : 'storage-new').focus()
}

async function saveOwnStorage() {
  if (!settingsIsOwner() || orgAt('storage-save').disabled) return
  const typed = Object.fromEntries(STORAGE_FIELDS.map((name) => [name, (storageField(name).value || '').trim()]))
  const lockers = storageLockers.filter((id) => orgAt(`storage-locker-${id}`).checked)
  const mine = orgAt('storage-mine').checked
  const encrypt = orgAt('storage-encrypt').checked
  const newKey = encrypt && storageKeyNew
  const empty = ['endpoint', 'bucket'].find((name) => !typed[name])
  const key = ['key_id', 'secret_key'].find((name) => !typed[name])
  const [wrong, message] = empty
    ? [storageField(empty), t('ownStorage.fill')]
    : !storageHost(typed.endpoint)
      ? [storageField('endpoint'), t('organization.siemHttps')]
      : key && (typed.key_id || typed.secret_key || storageNeedsKeys())
        ? [storageField(key), t('ownStorage.keysBoth')]
        : newKey && !readBackupKey(typed.encryption_key)
          ? [storageField('encryption_key'), t('ownStorage.keyFormat')]
          : newKey && !orgAt('storage-key-stored').checked
            ? [orgAt('storage-key-stored'), t('ownStorage.keyStoreFirst')]
            : !lockers.length && !mine
              ? [orgAt(storageLockers.length ? `storage-locker-${storageLockers[0]}` : 'storage-mine'), t('ownStorage.pick')]
              : []
  orgError('storage-error', message)
  if (wrong) return wrong.focus()
  const view = orgView
  if (key) delete typed.key_id
  if (key) delete typed.secret_key
  if (!newKey) delete typed.encryption_key
  orgAt('storage-save').disabled = true
  const r = await changeOwnStorage('PUT', { ...typed, every: orgAt('storage-every').value || 'day', lockers, my_locker: mine, encrypt })
  orgAt('storage-save').disabled = false
  if (!r) return
  if (!r.ok) {
    const said = r.data.code === 'changed_meanwhile' ? t('ownStorage.changedMeanwhile') : r.error
    // Somebody else saved the key, or it cannot be read any more.
    if (view === orgView && r.data.code === 'backup_key_needed') changeStorageKey()
    if (view === orgView) orgError('storage-error', said)
    else showToast(said)
    return
  }
  if (!r.late) showToast(t('ownStorage.saved'))
  if (view !== orgView) return
  closeStorageForm()
  orgAt('storage-test').focus()
}

function showOwnStorage(state) {
  ownStorage = state
  ownStorageFailed = false
  renderOwnStorage()
}

// ── The buttons ───────────────────────────────────────────────────────────

/** Held down until it is over, `then` included. What the storage answered stays on the page: it is too long for a toast. */
async function pressStorage(what, said, then) {
  const [view, person] = [orgView, orgPerson]
  const button = orgAt(`storage-${what}`)
  button.disabled = true
  orgError('storage-error', '')
  const r = await orgRequest('POST', `/backup-storage/${what}`, {})
  if (person === orgPerson) {
    if (r.ok) showToast(said)
    else if (view === orgView) orgError('storage-error', r.error)
    else showToast(r.error)
  }
  if (r.ok && then) await then()
  button.disabled = false
  if (view === orgView) orgFocus(`storage-${what}`)
}

function testOwnStorage() {
  return pressStorage('test', t('ownStorage.tested'))
}

function runOwnStorage() {
  return pressStorage('run', t('ownStorage.started'), async () => {
    const person = orgPerson
    await new Promise((done) => setTimeout(done, STORAGE_RUN_WAIT))
    if (person === orgPerson) await loadOwnStorage()
  })
}

function turnOffOwnStorage() {
  openDangerConfirm({
    title: t('ownStorage.offTitle'),
    body: t('ownStorage.offBody'),
    confirmLabel: t('ownStorage.off'),
    onConfirm: async (_checked, done) => {
      const r = await changeOwnStorage('DELETE')
      done()
      if (!r) return
      if (!r.late) showToast(r.ok ? t('ownStorage.offDone') : r.error)
      orgFocus('storage-new')
    },
  })
}

function forgetOwnStorage() {
  forgetBackupKeys()
  ownStorage = null
  ownStorageFailed = false
}
