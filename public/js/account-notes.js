// What somebody is told about their own account, above home: a way to sign in that was added, and once that they have no email address.
// From GET /team/me. Each is gone for good once it is closed, in this browser (js/coach.js).

/** The profile as team.js read it last, or null. */
let myAccount = null

function noteMyAccount(me) {
  myAccount = me
  renderAccountNote()
}

function renderAccountNote() {
  const me = myAccount
  const added = me && me.newSignIn
  const note = !me ? null
    : added && !coachDismissed(`sign-in-${me.userId}-${added.at}`) ? { id: `sign-in-${me.userId}-${added.at}`, title: t('accountNote.addedTitle'), body: t('accountNote.added', { way: signInWayName(added.way), date: formatDateUI(added.at, { month: 'short', day: 'numeric' }) }) }
      // An older Worker does not say whether an address is confirmed, and takes none away from anybody.
      : me.email === null && me.emailConfirmed === false && !me.child && !me.byCode && !coachDismissed(`no-email-${me.userId}`) ? { id: `no-email-${me.userId}`, title: t('accountNote.emailTitle'), body: t('accountNote.email'), add: true }
        : null
  const el = document.getElementById('account-note')
  el.hidden = !note
  el.innerHTML = !note ? '' : `<div class="coach-mark-title">${escHtml(note.title)}</div><p class="coach-mark-body">${escHtml(note.body)}</p>`
    + (note.add ? `<button class="coach-mark-dismiss" type="button" data-onclick="addMyEmail()">${escHtml(t('accountNote.emailAdd'))}</button> ` : '')
    + `<button class="coach-mark-dismiss" type="button" data-onclick="closeAccountNote('${escAttr(note.id)}')">${escHtml(note.add ? t('accountNote.later') : t('coach.dismiss'))}</button>`
}

/** Written out one by one, so that a search for a key finds where it is used. */
const signInWayName = (way) => ({ passkey: t('accountNote.passkey'), google: t('accountNote.google'), sso: t('accountNote.sso') })[way] || ''

function closeAccountNote(id) {
  dismissCoachMark(id, 'account-note')
  renderAccountNote() // the other one, if there is one
}

async function addMyEmail() {
  await openSettings('general')
  document.getElementById('profile-email').focus()
}

/** Under the field in Settings > General: an address nobody confirmed proves nothing, and is shown as such. */
function renderProfileEmail(me) {
  const input = document.getElementById('profile-email')
  // What somebody is typing stays.
  if (input.value === input.defaultValue) input.value = me.email || ''
  input.defaultValue = me.email || ''
  document.getElementById('profile-email-note').textContent = me.email ? (me.emailConfirmed === false ? t('accountNote.notConfirmed') : '') : me.child ? t('accountNote.childNoEmail') : t('accountNote.email')
}

async function saveProfileEmail() {
  const input = document.getElementById('profile-email')
  const email = input.value.trim()
  try {
    const r = await postTeam('/team/profile', { email })
    if (!r.ok || !r.data.ok) throw new Error(r.status === 409 && !r.data.code ? t('team.duplicateEmail') : signInRefusal(r.data.code, r.data.error) || t('team.actionFailed'))
    input.value = input.defaultValue = email
    showToast(t('accountNote.saved'))
    if (myAccount) noteMyAccount({ ...myAccount, email: email || null })
    loadProfileName()
  } catch (e) {
    showToast(e.message || t('team.actionFailed'))
  }
}
