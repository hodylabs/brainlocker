// ── Team administration ───────────────────────────────────────────────────
//
// Members, tokens and suspensions for the Team Edition. Everything here hangs
// off one question — "is whoever is holding this bearer token an admin?" — and
// the Worker already answers it implicitly: GET /team/members is 200 for an
// admin and 403 for everyone else. That probe doubles as the data fetch, so
// the nav entries ship hidden and appear only once the roster is actually in
// hand; a personal install never sees the panel exist.

let teamMembers = []
let teamYouId = null
/** The owner's id, from an admin's roster while single sign-on is on. Their sign-in has rules of its own. */
let teamOwnerId = null
/** How many removed people still have a name here. */
let teamRemoved = 0
/**
 * The probe's answer to "is whoever holds this bearer token an admin?" — true,
 * false, or null while it has not been asked. Nothing on this screen branches
 * on it (the screen's three states come from which fetch succeeded); it exists
 * so js/activity.js can decline to request an admin-only feed on a member's
 * behalf. Null is deliberately not false: an unanswered probe must not be able
 * to hide an admin's own activity log.
 */
let teamIsAdmin = null
/** What this sign-in may do for the organization, as GET /team/me says it. Null from an older Worker, or when it could not be read. */
let teamMay = null
/** What People shows this person: 'admin', 'role' for an Auditor or a People manager, 'member', or '' for nothing. */
let teamView = ''
/** GET /team/roster's members — names and roles only. The member view's list. */
let teamRoster = []
/** GET /team/roster's teams, same shape as teamWorkspaces but for a member. */
let teamRosterTeams = []
/** The caller's own sign-in status from GET /team/me, or null while single sign-on is off. */
let teamMySignIn = null
// The plaintext token the server hands back exactly once, plus who it is for.
// The token is dropped the moment the reveal is dismissed — after that,
// rotation is the only way back.
let lastTeamInvite = { name: '', email: '', token: '' }

/**
 * The team's name, for everyone.
 *
 * Deliberately NOT part of loadTeam(): that probes /team/members, which is 403
 * for a member, so anything hanging off it is admin-only by construction. A
 * member needs the name more than an admin does — it is how they know which
 * company they are about to share into.
 */
async function loadTeamName() {
  if (!WORKER_URL || !AUTH_TOKEN) return
  await loadTeams()
}

/**
 * Both branches are always set, never just the reveal: TEAM_MODE can go from
 * true to false when the last member is removed, and a name left on screen
 * would name a team that no longer has anyone in it.
 */
function renderTeamName() {
  // The company's own name, while its locker is open: a team is not what the whole page is about.
  const root = companyTeam()
  const open = !!root && openTeams().includes(root)
  const name = open ? companyTeamName(root) : ''
  // Sidebar and mobile topbar both: they are two renderings of one header, and
  // the sidebar is hidden at phone widths.
  for (const id of ['sb-team-name', 'topbar-team-name']) {
    const el = document.getElementById(id)
    if (!el) continue
    el.textContent = name
    el.style.display = name ? '' : 'none'
  }
}

/** The company team's own name. The one it was made with is a kind, so it follows the words chosen for the kinds. */
function companyTeamName(team) {
  const name = (team.name || '').trim()
  return name === 'Company' && isCompanyTeam(team.id) && typeof familyWords === 'function' && familyWords() ? companyLockerName() : name
}

function companyTeam() {
  return teamWorkspaces.find((team) => isCompanyTeam(team.id))
}

/** The sidebar and bottom-bar entries exist in the markup, hidden by default. */
function setTeamNavVisible(visible) {
  ;['sb-tab-team', 'tab-team'].forEach((id) => {
    const el = document.getElementById(id)
    if (el) el.style.display = visible ? '' : 'none'
  })
}

/**
 * Fetch the roster and decide, from how that goes, which of the screen's three
 * states this user gets. Runs at connect time and again on every visit to the
 * screen, because suspensions and rotations can happen while the window sits.
 *
 * An admin makes ONE request and /team/members is both their answer and their
 * data. Somebody /health calls a member is not sent there to be refused. For the
 * rest, /team/roster is the endpoint that can
 * tell the three refusals apart — 403-because-not-an-admin has a screen now,
 * 401 and unreachable still do not.
 */
async function loadTeam() {
  if (!WORKER_URL || !AUTH_TOKEN) return
  const same = orgSamePerson()
  // Teams change while the window sits, like the roster. Before the first visit nobody is looking.
  if (teamsWithPeople && !teamsRead && currentTab === 'team') loadTeams()
  if (typeof healthRead !== 'undefined') await healthRead
  if (!same()) return
  // A member would only be refused.
  if (teamIsAdmin === false) return loadTeamMemberView()
  try {
    const [res, me] = await Promise.all([
      fetch(`${WORKER_URL}/team/members`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }),
      readMyProfile().catch(() => null),
    ])
    if (!res.ok) throw new Error(String(res.status))
    if (!same()) return
    teamMay = me && Array.isArray(me.can) ? me.can : null
    if (typeof noteMyAccount === 'function') noteMyAccount(me)
    // A 200 does not say who is an admin: a role may read some of the same. Where `can` is not said, everybody it answers is one.
    // Not when the profile could not be read: then nobody knows, and the roster says it.
    if (!me || (teamMay && !teamMay.includes('run'))) throw new Error('not an admin')
    const data = await res.json()
    if (!same()) return
    if (!data.ok || !Array.isArray(data.members)) throw new Error(t('common.invalidResponse'))
    teamMembers = data.members
    teamYouId = data.you ?? null
    teamOwnerId = data.ownerId ?? null
    teamRemoved = Number(data.removed) || 0
    // Read every time, so that what was cleared in Settings is off here too. An older Worker says it only with signIn.
    SINGLE_SIGN_ON = data.singleSignOn ?? teamMembers.some((m) => m.signIn)
    GOOGLE_SIGN_IN = data.googleSignIn === true
    teamIsAdmin = true
    setTeamNavVisible(true)
    renderTeam()
    if (typeof loadLicense === 'function') void loadLicense() // Somebody added can be the fifth.
  } catch {
    if (same()) await loadTeamMemberView()
  }
}

/**
 * The member's half of the screen.
 *
 * /team/roster is identity-scoped (requireIdentity, not requireAdmin), so a
 * signed-in member gets 200 here after the admin probe gave them 403. Anything
 * else — 401 from a token that no longer resolves, 404 from a Worker older than
 * this endpoint, a network failure — leaves the screen where it was: hidden nav,
 * quiet notice, nothing claimed.
 *
 * `admin` in the response is the caller's OWN role, so it needs no third probe
 * to be trusted. Reaching here having been told yes means /team/members failed
 * for some reason other than permission, and a member view is the wrong answer
 * for an admin — so that stands down too.
 */
async function loadTeamMemberView() {
  const same = orgSamePerson()
  try {
    const res = await fetch(`${WORKER_URL}/team/roster`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    if (!res.ok) throw new Error(String(res.status))
    const data = await res.json()
    if (!same()) return
    if (!data.ok || !Array.isArray(data.members)) throw new Error(t('common.invalidResponse'))
    // The caller's OWN role, from an identity-scoped endpoint, so it is the
    // answer either way — including on the path that stands this view down.
    const madeAdmin = data.admin && teamIsAdmin === false
    teamIsAdmin = !!data.admin
    if (madeAdmin) return loadTeam()
    if (data.admin) throw new Error('admin')
    teamRoster = data.members
    teamRosterTeams = Array.isArray(data.teams) ? data.teams : []
    teamYouId = data.you ?? null
    await loadMySignIn()
    if (!same()) return
    setTeamNavVisible(true)
    if (teamMay && teamMay.includes('people.see') && (await loadPeopleForRole())) return showPeopleFor('role')
    if (!same()) return
    teamMembers = []
    renderTeamMember()
  } catch {
    if (!same()) return
    setTeamNavVisible(false)
    renderTeamAdminsOnly()
  }
}

/** The accounts, for a role that sees them. The Worker says about each what a People manager may do: `may`. False when it does not answer. */
async function loadPeopleForRole() {
  const same = orgSamePerson()
  const res = await fetch(`${WORKER_URL}/team/members`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }).catch(() => null)
  const data = res && res.ok ? await res.json().catch(() => null) : null
  if (!same() || !data || !data.ok || !Array.isArray(data.members)) return false
  teamMembers = data.members
  teamOwnerId = data.ownerId ?? null
  return true
}

const managesPeople = () => teamView === 'role' && !!teamMay && teamMay.includes('people.manage')

async function readMyProfile() {
  const res = await fetch(`${WORKER_URL}/team/me`, {
    headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
  })
  if (!res.ok) throw new Error(String(res.status))
  return (await res.json()).profile || {}
}

/** The caller's own sign-in status, from GET /team/me. A failure leaves it out rather than guessing. */
async function loadMySignIn() {
  const same = orgSamePerson()
  try {
    const profile = await readMyProfile()
    if (!same()) return
    if (typeof noteMyAccount === 'function') noteMyAccount(profile)
    teamMay = Array.isArray(profile.can) ? profile.can : null
    teamMySignIn = profile.signIn ?? null
    if (profile.singleSignOn ?? !!teamMySignIn) SINGLE_SIGN_ON = true
    GOOGLE_SIGN_IN = profile.googleSignIn === true
  } catch {
    if (same()) teamMySignIn = teamMay = null
  }
}

/**
 * People has three states, and each is set every time, never just the one being revealed: an admin made a member
 * (or the reverse) while the window sits must not be left looking at what their new role may not see.
 */
function showPeopleFor(view) {
  teamView = view
  if (view !== 'admin' && typeof forgetAdminActivity === 'function') forgetAdminActivity()
  document.getElementById('team-admins-only').style.display = view ? 'none' : ''
  // Names must not stay on screen for somebody whose sign-in stops working.
  if (view !== 'member') document.getElementById('team-member-view').innerHTML = ''
  if (view !== 'admin' && view !== 'role') document.getElementById('team-list').innerHTML = document.getElementById('people-one-body').innerHTML = ''
  renderPeople()
  maybeRevealTeamInsights()
  // Settings may have been opened before it was known who this is.
  if (typeof renderSettingsMenu === 'function') renderSettingsMenu()
  if (typeof settingsSectionShown === 'function' && settingsIsOpen() && settingsSectionShown() === 'activity') maybeRevealActivity()
}

function renderTeamMember() {
  showPeopleFor('member')
}

function renderTeamAdminsOnly() {
  showPeopleFor('')
}

/** Also for a role that only a later version knows. */
function teamRoleLabel(role) {
  const names = { member: t('team.roleMember'), auditor: t('team.roleAuditor'), people: t('team.rolePeople'), admin: t('team.roleAdmin') }
  return Object.hasOwn(names, role) ? names[role] : t('team.roleOther')
}

function teamMemberLabel(m) {
  return m.name || m.email || m.userId
}

/** Somebody may have both: single sign-on is then said first, and Google beside it. */
const googleOf = (signIn) => (signIn.google ? signIn : signIn.alsoGoogle ? { ...signIn.alsoGoogle, linked: true, google: true } : null)
const ssoOf = (signIn) => (signIn.linked && !signIn.google ? signIn : null)

/** Whether someone has single sign-on or Google linked, in words. The label is the provider's text: escape it. */
function signInText(signIn) {
  if (signIn.alsoGoogle) return `${signInText({ ...signIn, alsoGoogle: undefined })}; ${signInText(googleOf(signIn))}`
  // With neither on offer there is nothing to link.
  if (!signIn.linked) return SINGLE_SIGN_ON ? t('signIn.notLinked') : GOOGLE_SIGN_IN ? t('signIn.googleNotLinked') : ''
  if (signIn.google) {
    const day = Number(signIn.linkedAt) > 0 ? formatDateUI(signIn.linkedAt, { year: 'numeric', month: 'short', day: 'numeric' }) : ''
    return ['Google', signIn.label, day && t('signIn.googleSince', { date: day }), !GOOGLE_SIGN_IN && t('signIn.googleUnused')].filter(Boolean).join(' · ')
  }
  // No day is said where none is known.
  if (!(Number(signIn.linkedAt) > 0)) return signIn.label ? t('signIn.linkedAsOnly', { label: signIn.label }) : t('signIn.linkedOnly')
  const date = formatDateUI(signIn.linkedAt, { year: 'numeric', month: 'short', day: 'numeric' })
  return signIn.label ? t('signIn.linkedAs', { label: signIn.label, date }) : t('signIn.linked', { date })
}

/** What to do about someone's sign-in, single sign-on, Google or passkeys: a button and whether it takes something away, or ''. */
function signInAction(m) {
  if (!m.signIn && m.passkeys === undefined) return ''
  const button = (label, icon, call, danger = false) => ({ html: personButton('sign-in', label, icon, call, danger), danger })
  const isOwner = m.userId === teamOwnerId
  const isSelf = m.userId === teamYouId
  const remove = () => button(t('signIn.unlink'), 'ti-unlink', `unlinkSignIn('${escAttr(m.userId)}')`, true)
  const invite = () => (m.suspended ? '' : button(t('signIn.invite'), 'ti-link', `copySignInInvite('${escAttr(m.userId)}')`))
  // Without single sign-on it is passkeys. People see to their own in Settings, and nobody else touches the owner's.
  if (!m.signIn) return isOwner || isSelf ? '' : m.passkeys ? remove() : invite()
  // Only the owner changes the owner's link: with their password while tokens are on, from their session once they are off.
  if (isOwner && (m.userId !== teamYouId || (TOKEN_SIGN_IN && AUTH_TOKEN === SESSION_AUTH))) return ''
  if (m.signIn.linked) return remove()
  // The sign-in comes back to the Worker's own address with a cookie, so it has to start there.
  if (isOwner) return SINGLE_SIGN_ON && WORKER_URL === window.location.origin ? button(t('signIn.linkOwn'), 'ti-link', 'linkOwnSignIn()') : ''
  // Nobody invites themselves (createInvite in src/oidc/flow.ts).
  return isSelf ? '' : m.passkeys ? remove() : invite()
}

/**
 * Everybody links Google and single sign-on to their own account themselves, one of each, from a dashboard they signed in to. The owner may
 * with their password too. Google they may remove again. Single sign-on of a member is an admin's to remove (src/routes/sign-in.ts).
 */
function ownSignInButtons(signIn, isOwner) {
  if (!signIn || WORKER_URL !== window.location.origin || !(isOwner || AUTH_TOKEN === SESSION_AUTH)) return ''
  // A code by email is not enough for it (src/email-codes/limits.ts).
  if (document.body.classList.contains('by-code')) return ''
  const [google, sso] = [googleOf(signIn), ssoOf(signIn)]
  return [
    GOOGLE_SIGN_IN && !google ? personButton('google', t('signIn.linkGoogle'), 'ti-link', 'linkGoogle()') : '',
    // With nothing linked the owner has this button already (signInAction).
    SINGLE_SIGN_ON && !sso && !(isOwner && !google && (!TOKEN_SIGN_IN || AUTH_TOKEN !== SESSION_AUTH)) ? personButton('sso', t('signIn.linkOwn'), 'ti-link', 'linkOwnSignIn()') : '',
    google ? personButton('google-end', t('signIn.removeGoogle'), 'ti-unlink', "removeOneSignIn('google')", true) : '',
    google && sso && isOwner ? personButton('sso-end', t('signIn.removeSso'), 'ti-unlink', "removeOneSignIn('sso')", true) : '',
  ].join('')
}

/** One of their own two. The other one, and passkeys, go on. */
function removeOneSignIn(way) {
  openDangerConfirm({
    title: way === 'google' ? t('signIn.removeGoogle') : t('signIn.removeSso'),
    body: t('signIn.removeOneBody'),
    confirmLabel: t('signIn.remove'),
    onConfirm: async (_checked, done, progress) => {
      progress(t('signIn.unlinking'))
      const r = await postTeam('/sign-in/remove-one', { way }).catch(() => null)
      const ok = !!r && r.ok && r.data.ok
      showToast(ok ? t('signIn.unlinked') : (r && signInRefusal(r.data.code, r.data.error)) || t('team.actionFailed'))
      if (ok) await loadTeam()
      done()
      keepPersonFocus()
    },
  })
}

function renderTeam() {
  showPeopleFor('admin')
  loadSignInSettings()
}

/**
 * Weekly insights in Settings, Lockers: both branches, on every render of People. It writes to everyone's review queue,
 * so it is for an admin, and only where somebody shares: a solo owner is an admin too (src/lib/tenancy.ts), which is why
 * TEAM_MODE is asked as well. Hidden, it is not read either.
 */
function maybeRevealTeamInsights() {
  const on = TEAM_MODE && teamView === 'admin'
  const row = document.getElementById('team-insights-row')
  if (row) row.style.display = on ? '' : 'none'
  return on ? loadTeamInsights() : Promise.resolve()
}

/** A People manager's request refused because the role, or their sign-in, ended while the page was open. Reading the people again takes the buttons away. */
const rolesOver = (status, data) => managesPeople() && status === 403 && (!data.code || data.code === 'role_ended')

async function postTeam(path, body) {
  const res = await fetch(`${WORKER_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
    body: JSON.stringify(body),
  })
  let data = {}
  try {
    data = await res.json()
  } catch {}
  if (data.code === 'name_has_link') data.error = t('team.nameHasLink')
  if (rolesOver(res.status, data)) data.error = t('people.roleOver')
  return { ok: res.ok, status: res.status, data }
}

function showTeamError(message) {
  const el = document.getElementById('team-add-error')
  if (!el) return
  el.textContent = message
  el.style.display = message ? '' : 'none'
}

/**
 * One-time token reveal. A section rather than a dialog: the token is long,
 * the point is to sit there until it has been copied, and a modal invites
 * dismissing it by accident.
 */
function showTeamToken(token, name, email, where = '') {
  lastTeamInvite = { name, email: email || '', token }
  const wrap = document.getElementById('team-token-reveal')
  if (!wrap) return
  const sub = document.getElementById('team-token-for')
  if (sub) sub.textContent = t('team.tokenFor', { name })
  const team = document.getElementById('team-token-team')
  if (team) team.textContent = where
  const val = document.getElementById('team-token-value')
  if (val) val.textContent = token
  const copyBtn = document.getElementById('team-copy-btn')
  if (copyBtn) copyBtn.textContent = t('team.copy')
  const mailBtn = document.getElementById('team-invite-mail-btn')
  // Both branches: a member added without an email has no address to mail.
  if (mailBtn) mailBtn.style.display = lastTeamInvite.email ? '' : 'none'
  wrap.style.display = ''
  if (wrap.scrollIntoView) wrap.scrollIntoView({ block: 'nearest' })
  // A status line rather than the static title carrying aria-live: the title
  // never changes text, so a screen reader has nothing to announce from it.
  // This one exists to say the token is ready, once, the moment it is.
  const status = document.getElementById('team-token-status')
  if (status) status.textContent = t('team.tokenReady')
  focusTeamTokenHeading()
}

/**
 * Separated from showTeamToken so rotateTeamToken can defer this one step
 * past the confirm sheet's own dismissal. dismissConfirmSheet() (confirm-
 * sheet.js) synchronously returns focus to whatever opened the sheet, the
 * rotate icon button, so calling this in the same tick as that dismissal had
 * the sheet's own focus-return fire second and steal focus straight back off
 * the heading it had just landed on. submitNewMember has no confirm sheet in
 * its path, so it still calls this synchronously from inside showTeamToken.
 */
function focusTeamTokenHeading() {
  const wrap = document.getElementById('team-token-reveal')
  if (!wrap) return
  const heading = wrap.querySelector('h2')
  if (heading && typeof heading.focus === 'function') heading.focus()
}

function closeTeamTokenReveal() {
  const wrap = document.getElementById('team-token-reveal')
  if (wrap) wrap.style.display = 'none'
  const val = document.getElementById('team-token-value')
  if (val) val.textContent = ''
  lastTeamInvite.token = ''
}

function copyTeamToken() {
  if (!lastTeamInvite.token || !navigator.clipboard) return
  navigator.clipboard.writeText(lastTeamInvite.token)
  const btn = document.getElementById('team-copy-btn')
  if (!btn) return
  btn.textContent = t('team.copied')
  setTimeout(() => {
    btn.textContent = t('team.copy')
  }, 1500)
}

/** The covering note an admin would otherwise have to compose by hand, every time. */
function inviteMessage() {
  return t('invite.body', { name: lastTeamInvite.name, url: WORKER_URL, token: lastTeamInvite.token })
}

function copyInviteMessage() {
  if (!lastTeamInvite.token || !navigator.clipboard) return
  navigator.clipboard.writeText(inviteMessage())
  const btn = document.getElementById('team-invite-copy-btn')
  if (!btn) return
  btn.textContent = t('invite.copied')
  setTimeout(() => {
    btn.textContent = t('invite.copy')
  }, 1500)
}

/**
 * The one-time token rides in this URL's `body` parameter. A plain mailto:
 * handoff to the OS mail client is not a navigation and leaves no history
 * entry, but a user with a WEBMAIL protocol handler registered (e.g. Gmail
 * via registerProtocolHandler) gets this rewritten by the browser into a real
 * navigation — `https://mail.google.com/…?url=mailto%3A…` — which lands the
 * token in browser history and in that webmail provider's request logs.
 *
 * Kept anyway: the admin has already chosen to send a credential by email,
 * which is an insecure channel regardless — the token sits in the
 * recipient's inbox and the sender's Sent folder no matter what this
 * function does. The webmail-handler path adds history and a provider log
 * on top of a risk the admin already accepted; stripping the token from the
 * email would leave an invite nobody can act on, which defeats the feature.
 * `copyInviteMessage()` (clipboard, no URL, no navigation) is the
 * lower-exposure option and is the button placed first/primary in the row.
 */
function emailInvite() {
  if (!lastTeamInvite.token) return
  window.location.href = `mailto:${encodeURIComponent(lastTeamInvite.email)}?subject=${encodeURIComponent(t('invite.subject'))}&body=${encodeURIComponent(inviteMessage())}`
}

async function submitNewMember() {
  const nameEl = document.getElementById('team-add-name')
  const emailEl = document.getElementById('team-add-email')
  const roleEl = document.getElementById('team-add-role')
  const btn = document.getElementById('team-add-btn')
  const name = (nameEl?.value || '').trim()
  const email = (emailEl?.value || '').trim()
  const child = roleEl?.value === 'child'
  const role = roleEl?.value === 'admin' ? 'admin' : 'member'
  showTeamError('')
  if (!name) {
    showTeamError(t('team.needName'))
    return
  }
  if (!email && !child) {
    showTeamError(t('team.needEmail'))
    emailEl.focus()
    return
  }
  const manages = managesPeople()
  const asks = !manages && asksForLocker()
  const team = asks ? document.getElementById('team-add-team').value : ''
  if (asks && !team) {
    showTeamError(t('teamAdmin.newMemberNoTeam'))
    return
  }
  const where = team ? t('teamAdmin.newMemberAdded', { name, team: teamLabel(team) }) : ''
  if (btn) {
    btn.disabled = true
    btn.textContent = t('team.adding')
  }
  const same = orgSamePerson()
  try {
    if (child) {
      // Asked again: a Worker from before 0.4.0 would make an ordinary account and not say so.
      await syncFamily()
      if (!same()) return
      if (!familyMe || !familyMe.owner) throw new Error(t('team.oldPage'))
    }
    const r = await postTeam('/team/members', { name, ...(email ? { email } : {}), ...(manages ? {} : { role }), ...(child ? { child } : {}), ...(team ? { team } : {}) })
    if (!same()) return // The token or the link is for the one who asked.
    if (rolesOver(r.status, r.data)) {
      showToast(r.data.error)
      return await loadTeam()
    }
    const refused = child ? familyAddError(r.data) : r.data.code === 'admin_by_owner' ? t('person.errAddAdmin') : ''
    if (refused) throw new Error(refused)
    if (r.status === 409) throw new Error(t('team.duplicateEmail'))
    if (!r.ok || !r.data.ok) throw new Error(r.data.error || t('team.actionFailed'))
    const member = r.data.member
    // With tokens off the person is made without one, and gets in with this link. A People manager gets neither.
    if (manages) showToast(t('people.added', { name: member.name }))
    else if (r.data.invite) revealSignInInvite(member?.userId, member?.name || name, member?.email || email, r.data.invite, where)
    else showTeamToken(r.data.token, member?.name || name, email, where)
    if (nameEl) nameEl.value = ''
    if (emailEl) emailEl.value = ''
    if (roleEl) roleEl.value = 'member'
    if (child) renderFamilyAddNote()
    // The list, under the invite that is shown once.
    personOpen = ''
    await loadTeam()
    // Where "Send invite" is.
    if (manages && same() && personById(member.userId)) openPerson(member.userId)
  } catch (e) {
    if (same()) showTeamError(e.message || t('team.actionFailed'))
  } finally {
    if (btn) {
      btn.disabled = typeof addingWaits === 'function' && addingWaits()
      btn.textContent = t('people.add')
    }
    if (same()) keepPersonFocus() // A button that is off loses it.
  }
}

// ── Single sign-on ────────────────────────────────────────────────────────

/** The settings as the Worker last reported them, or null before it has. */
let teamSignInSettings = null

/**
 * The two stricter settings. On screen while single sign-on is set up or someone has a passkey, and also while one is in force
 * without it, so that an admin can see why tools are refused and undo it.
 */
/** Whether the sign-in rules are there to set: with single sign-on or a passkey somewhere, or while one of them is on. */
function signInRulesShown() {
  if (!teamSignInSettings) return false
  const { REQUIRE_SSO: sso = 'off', MAX_SIGN_IN_AGE_DAYS: days = 0 } = teamSignInSettings
  return SINGLE_SIGN_ON || GOOGLE_SIGN_IN || (typeof ssoRulesStrict === 'function' && ssoRulesStrict()) || teamMembers.some((m) => m.passkeys) || sso !== 'off' || days === null || days > 0
}

/** Their line in the list of Sign-in (organization.js). */
function signInRulesLineState() {
  const { REQUIRE_SSO: sso = 'off', MAX_SIGN_IN_AGE_DAYS: days = 0 } = teamSignInSettings
  if (sso === null || days === null) return [t('organization.stateUnread'), true]
  if (sso === 'on') return SINGLE_SIGN_ON ? [t('signIn.stateRequired')] : [t('organization.stateBroken'), true]
  return [days ? tPlural('settingsPanel.days', days) : t('organization.stateOff')]
}

async function loadSignInSettings() {
  const block = document.getElementById('team-sign-in-settings')
  if (!block) return
  try {
    teamSignInSettings = (await readTeamConfig())?.config ?? null
  } catch {
    // What was stored when last asked is still the best answer, and the controls go back to it.
  }
  if (!teamSignInSettings) return
  // null is a setting the Worker cannot tell: nothing is picked then, and picking sets it again.
  const { REQUIRE_SSO: sso = 'off', MAX_SIGN_IN_AGE_DAYS: days = 0 } = teamSignInSettings
  const required = sso === 'on'
  const unreadable = sso === null || days === null
  const tokensOn = teamSignInSettings.TOKEN_SIGN_IN === 'on'
  if (['on', 'off'].includes(teamSignInSettings.TOKEN_SIGN_IN) && tokensOn !== TOKEN_SIGN_IN) {
    setTokenSignIn(tokensOn)
    // Changed in another tab: the rows offer other things then. Once only, because the next read agrees.
    if (teamIsAdmin && teamMembers.length) return renderTeam()
  }
  const shown = signInRulesShown()
  block.style.display = shown ? '' : 'none'
  if (typeof renderOrgLists === 'function') renderOrgLists()
  if (!shown) return
  document.getElementById('team-sign-in-unreadable').style.display = unreadable ? '' : 'none'
  document.getElementById('team-require-sso').value = sso ?? ''
  document.getElementById('team-require-sso-broken').style.display = required && !SINGLE_SIGN_ON ? '' : 'none'
  renderSettingsOptions('team-sign-in-age', [0, 7, 30, 90, 365], days, (n) => (n ? tPlural('settingsPanel.days', n) : t('signIn.ageNever')))
  if (days === null) document.getElementById('team-sign-in-age').value = ''
  // Admins set these too. Who only reads the settings sees what is chosen.
  const reads = settingsIsReader()
  for (const id of ['team-require-sso', 'team-sign-in-age']) document.getElementById(id).disabled = reads
  const note = document.getElementById('sign-in-rules-note')
  note.hidden = !reads
  note.textContent = reads ? t('settingsPage.lookOnlyAdmins') : ''
}

async function setSignInSetting(key, value) {
  try {
    const res = await fetch(`${WORKER_URL}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ [key]: value }),
    })
    if (!res.ok) {
      const { code, error } = await res.json().catch(() => ({}))
      if (code === 'sign_in_first') throw new Error(error)
      if (code === 'sign_in_with_link' || code === 'last_way_in' || code === 'sso_required') throw new Error(signInRefusal(code, error))
      if (code === 'owner_requires_sso') throw new Error(t('signInMethods.ownerRequires'))
      throw new Error(key === 'REQUIRE_SSO' && res.status === 400 ? t('signIn.requireRefused') : t('team.actionFailed'))
    }
  } catch (e) {
    showToast(e.message || t('team.actionFailed'))
  }
  // Either way: a refused change has to leave the control on what is stored.
  await loadSignInSettings()
}

function setRequireSso(value) {
  return setSignInSetting('REQUIRE_SSO', value)
}

function setSignInAge(days) {
  return setSignInSetting('MAX_SIGN_IN_AGE_DAYS', Number(days))
}

/** The invite link on screen. Like a token, the server hands it back exactly once. */
let lastSignInLink = ''
let lastSignInFor = ''
/** The address on the button. The list may be read again meanwhile, and the admin agreed to this one. */
let lastSignInEmail = ''
/** One invite at a time: each ends the one before, so two at once could leave a dead link on screen. */
let signInInviteBusy = false

async function copySignInInvite(id) {
  const m = teamMembers.find((x) => x.userId === id)
  if (!m || signInInviteBusy) return
  signInInviteBusy = true
  const same = orgSamePerson()
  try {
    const r = await postTeam('/team/members/invite', { id })
    if (!same()) return
    if (!r.ok || !r.data.ok) throw new Error(signInRefusal(r.data.code, r.data.error) || t('team.actionFailed'))
    revealSignInInvite(id, teamMemberLabel(m), m.email, r.data)
  } catch (e) {
    if (same()) showToast(e.message || t('team.actionFailed'))
  } finally {
    signInInviteBusy = false
  }
}

/** A People manager's: the Worker emails it, and nobody here sees the link. */
async function mailInvite(id) {
  const m = personById(id)
  if (!m || signInInviteBusy) return
  const btn = document.getElementById('person-sign-in')
  signInInviteBusy = true
  if (btn) btn.disabled = true
  const same = orgSamePerson()
  let said
  try {
    const r = await postTeam('/team/members/invite', { id, email: m.email })
    // Whoever was made an admin meanwhile gets an admin's answer, which is ok without an email too.
    said = r.ok && r.data.ok && r.data.emailed ? t('signIn.inviteSent', { email: m.email }) : r.data.error || r.data.emailError || t('team.actionFailed')
  } catch {
    said = t('team.actionFailed')
  } finally {
    signInInviteBusy = false
    if (btn) btn.disabled = false
  }
  if (!same()) return
  showToast(said)
  await loadTeam()
  keepPersonFocus()
}

function revealSignInInvite(id, name, email, invite, where = '') {
  lastSignInFor = id
  lastSignInEmail = email || ''
  showSignInInvite(invite, name, where)
  const emailBtn = document.getElementById('team-sso-email-btn')
  emailBtn.style.display = email ? '' : 'none'
  emailBtn.textContent = t('signIn.emailIt', { email: lastSignInEmail })
}

/** The Worker keeps no link it gave out, so the one it emails is new, and it replaces the one on screen. */
async function emailSignInInvite() {
  const m = teamMembers.find((x) => x.userId === lastSignInFor)
  const btn = document.getElementById('team-sso-email-btn')
  if (!m || signInInviteBusy) return
  const [shown, email] = [lastSignInLink, lastSignInEmail]
  signInInviteBusy = btn.disabled = true
  const same = orgSamePerson()
  try {
    const r = await postTeam('/team/members/invite', { id: m.userId, email })
    if (!same()) return
    if (!r.ok || !r.data.ok) throw new Error(signInRefusal(r.data.code, r.data.error) || t('team.actionFailed'))
    // Closed, or another invite by now: a link is not put back on screen.
    if (lastSignInLink === shown) {
      lastSignInLink = r.data.link
      document.getElementById('team-sso-link').textContent = r.data.link
    }
    showToast(r.data.emailed ? t('signIn.emailSent', { email }) : t('signIn.emailNotSent', { reason: (r.data.emailError || t('team.actionFailed')).replace(/\.?$/, '.') }))
  } catch (e) {
    if (same()) showToast(e.message || t('team.actionFailed'))
  } finally {
    signInInviteBusy = btn.disabled = false
  }
}

/** Copied at once, and shown as well: a browser may refuse a copy that comes after a request. */
function showSignInInvite({ link, expiresAt }, name, where = '') {
  lastSignInLink = link
  const date = formatDateUI(expiresAt, { year: 'numeric', month: 'short', day: 'numeric' })
  document.getElementById('team-sso-for').textContent = t('team.tokenFor', { name })
  document.getElementById('team-sso-note').textContent = [where, t('signIn.inviteNote', { name, date }), teamMembers.find((m) => m.userId === lastSignInFor)?.formerSignIn ? t('signIn.inviteEnds') : '', TOKEN_SIGN_IN ? t('signIn.inviteToken') : ''].filter(Boolean).join(' ')
  document.getElementById('team-sso-link').textContent = link
  document.getElementById('team-sso-copy-btn').textContent = t('team.copy')
  const wrap = document.getElementById('team-sso-reveal')
  wrap.style.display = ''
  wrap.scrollIntoView({ block: 'nearest' })
  document.getElementById('team-sso-status').textContent = t('signIn.inviteReady')
  document.getElementById('team-sso-title').focus()
  copySignInLink()
}

async function copySignInLink() {
  const btn = document.getElementById('team-sso-copy-btn')
  try {
    await navigator.clipboard.writeText(lastSignInLink)
  } catch {
    return
  }
  btn.textContent = t('team.copied')
  setTimeout(() => {
    btn.textContent = t('team.copy')
  }, 1500)
}

function closeSignInInvite() {
  lastSignInLink = lastSignInFor = lastSignInEmail = ''
  document.getElementById('team-sso-link').textContent = ''
  document.getElementById('team-sso-reveal').style.display = 'none'
}

/** Why the owner's own link was not changed. Without tokens there is more than one reason, and the Worker says which. */
const ownerRefusal = (r) => (TOKEN_SIGN_IN ? t('signIn.ownerNeedsPassword') : r.data.error || t('signIn.ownerOnly'))

async function linkGoogle() {
  try {
    const r = await postTeam('/sign-in/google/link', {})
    if (r.data.code === 'sign_in_first') throw new Error(t('signIn.googleSignInFirst'))
    if (r.data.code === 'already_linked') throw new Error(t('signIn.googleAlready'))
    if (!r.ok || !r.data.ok) throw new Error(r.data.error || t('team.actionFailed'))
    window.location.href = r.data.url
  } catch (e) {
    showToast(e.message || t('team.actionFailed'))
  }
}

/** Their browser then signs in at the provider. */
async function linkOwnSignIn() {
  try {
    const r = await postTeam('/sign-in/link', {})
    if (r.status === 403) throw new Error(r.data.code === 'sign_in_first' ? r.data.error : ownerRefusal(r))
    if (!r.ok || !r.data.ok) throw new Error(r.data.code === 'already_linked' ? t('signIn.ssoAlready') : r.data.error || t('team.actionFailed'))
    window.location.href = r.data.url
  } catch (e) {
    showToast(e.message || t('team.actionFailed'))
  }
}

function unlinkSignIn(id) {
  const m = teamMembers.find((x) => x.userId === id)
  if (!m) return
  openDangerConfirm({
    title: t('signIn.unlinkTitle'),
    // Tools connected with a token stop as well while single sign-on is required, or may.
    body: `${t('signIn.unlinkConfirm', { name: teamMemberLabel(m) })} ${
      !TOKEN_SIGN_IN ? t('signIn.unlinkNoTokens')
        : teamSignInSettings?.REQUIRE_SSO === 'off' ? t('signIn.unlinkKeepsTools') : t('signIn.unlinkKeepsToken')}`,
    confirmLabel: t('signIn.unlink'),
    onConfirm: async (_checked, done, progress) => {
      progress(t('signIn.unlinking'))
      try {
        const r = await postTeam('/team/members/unlink', { id })
        if (r.status === 403 && !['admin_protected', 'own_sign_in'].includes(r.data.code)) throw new Error(ownerRefusal(r))
        if (!r.ok || !r.data.ok) throw new Error(signInRefusal(r.data.code, r.data.error) || t('team.actionFailed'))
        await loadTeam()
        if (r.data.toolsFailed) warnToolsFailed(m)
        else showToast(t('signIn.unlinked'))
      } catch (e) {
        showToast(e.message || t('team.actionFailed'))
      }
      done()
      keepPersonFocus()
    },
  })
}

/**
 * After an unlink the Worker already refuses those tools, and what is left is their stored records. After a
 * token reset, tools connected with the old token may still get in. Unlinking again is what clears both: a
 * second reset would issue a second token.
 */
function warnToolsFailed(m, afterReset = false) {
  const name = teamMemberLabel(m)
  const message = afterReset ? t('signIn.toolsStillIn', { name }) : t('signIn.toolsFailed', { name })
  showToast(message, {
    action: t('signIn.tryAgain'),
    duration: 30000,
    onAction: async () => {
      try {
        const r = await postTeam('/team/members/unlink', { id: m.userId, ...(afterReset ? { tools: 'all' } : {}) })
        if (!r.ok || !r.data.ok) throw new Error(signInRefusal(r.data.code, r.data.error) || t('team.actionFailed'))
        if (r.data.toolsFailed) warnToolsFailed(m, afterReset)
        else showToast(t('signIn.toolsCleared'))
        // That also ended the invite they got with the reset.
        if (afterReset && !TOKEN_SIGN_IN) await copySignInInvite(m.userId)
      } catch (e) {
        showToast(e.message || t('team.actionFailed'))
      }
    },
  })
}

async function rotateTeamToken(id) {
  const m = teamMembers.find((x) => x.userId === id)
  if (!m) return
  const signInToo = TOKEN_SIGN_IN && (m.signIn?.linked || m.passkeys) ? ` ${t('signIn.resetAlso')}` : ''
  const name = teamMemberLabel(m)
  openDangerConfirm({
    title: TOKEN_SIGN_IN ? t('team.rotateTitle') : t('signIn.takeBackTitle'),
    body: !TOKEN_SIGN_IN ? t('signIn.takeBackBody', { name }) : t('team.rotateConfirm', { name }) + signInToo,
    confirmLabel: TOKEN_SIGN_IN ? t('team.rotateToken') : t('signIn.takeBack'),
    tone: 'primary',
    // Progress copy is this action's to own — runConfirmAction disables the
    // button for the duration, but has no idea what to say while it waits.
    onConfirm: async (_checked, done) => {
      const btn = document.getElementById('confirm-accept-btn')
      if (btn) btn.textContent = t('team.rotating')
      let result = null
      const same = orgSamePerson()
      try {
        const r = await postTeam('/team/members/token', { id })
        if (!same()) return
        if (!r.ok || !r.data.ok) throw new Error(signInRefusal(r.data.code, r.data.error) || t('team.actionFailed'))
        result = r.data
      } catch (e) {
        if (!same()) return
        showToast(e.message || t('team.actionFailed'))
      }
      // `done`, not `closeConfirm()`: this POST can resolve long after the
      // user dismissed this sheet and asked something else, and by then "what
      // is on screen" belongs to another caller. `done` closes this question
      // and is inert once this question has been superseded.
      //
      // Called BEFORE revealing the token, and on purpose: dismissConfirmSheet
      // (confirm-sheet.js) synchronously returns focus to the rotate button
      // that opened this sheet. Revealing the token and focusing its heading
      // first would have that return-focus run second, in the same tick, and
      // steal focus straight back off the heading. A microtask is late enough
      // to land after it: done()'s own focus-return is entirely synchronous,
      // so anything queued after it runs, even one tick later, is already
      // ordered correctly.
      done()
      if (result) Promise.resolve().then(() => {
        if (result.token || TOKEN_SIGN_IN) return showTeamToken(result.token, teamMemberLabel(m), m.email)
        if (result.invite) return revealSignInInvite(id, teamMemberLabel(m), m.email, result.invite)
        // Someone suspended could not use one: it can be sent once they are restored.
        if (!m.suspended) return copySignInInvite(id)
      })
      if (!result) return
      if (result.unlinked || signInToo || !TOKEN_SIGN_IN) await loadTeam()
      if (result.toolsFailed) warnToolsFailed(m, true)
    },
  })
}

/**
 * Suspending someone else's access is destructive enough to gate on the
 * sheet; restoring it is not. Restore is instantly reversible by the Suspend
 * button sitting right beside it, and a confirmation dialog in front of an
 * undoable act only trains people to dismiss dialogs without reading them.
 */
async function setTeamSuspended(id, suspended) {
  const m = teamMembers.find((x) => x.userId === id)
  if (!m) return
  if (!suspended) {
    try {
      const r = await postTeam('/team/members/suspend', { id, suspended })
      if (!r.ok || !r.data.ok) throw new Error(r.data.error || t('team.actionFailed'))
      await loadTeam()
      keepPersonFocus()
      showToast(t('team.restoredToast'))
    } catch (e) {
      showToast(e.message || t('team.actionFailed'))
      if (managesPeople()) await loadTeam()
      keepPersonFocus()
    }
    return
  }
  openDangerConfirm({
    title: t('team.suspendTitle'),
    body: t('team.suspendConfirm', { name: teamMemberLabel(m) }) + (m.fromDirectory ? ` ${t('team.suspendDirectory')}` : ''),
    confirmLabel: t('team.suspend'),
    onConfirm: async (_checked, done) => {
      const btn = document.getElementById('confirm-accept-btn')
      if (btn) btn.textContent = t('team.suspending')
      try {
        const r = await postTeam('/team/members/suspend', { id, suspended })
        if (!r.ok || !r.data.ok) throw new Error(r.data.error || t('team.actionFailed'))
        await loadTeam()
      } catch (e) {
        showToast(e.message || t('team.actionFailed'))
        if (managesPeople()) await loadTeam()
      }
      done()
      keepPersonFocus()
    },
  })
}

/**
 * Hard offboarding. The server refuses self-removal and last-admin removal;
 * the sheet body carries the destructive detail — the member's PRIVATE
 * memories die with the account, shared ones stay.
 */
async function removeTeamMember(id) {
  const m = teamMembers.find((x) => x.userId === id)
  if (!m) return
  const about = { name: teamMemberLabel(m), n: Number(m.privateEntries) || 0 }
  const keeps = leaversOn()
  openDangerConfirm({
    title: t('team.removeTitle'),
    body: keeps ? t('team.removeKeeps', about) : t('team.removeConfirm', about),
    confirmLabel: t('team.remove'),
    onConfirm: async (_checked, done) => {
      const btn = document.getElementById('confirm-accept-btn')
      if (btn) btn.textContent = t('team.removing')
      const same = orgSamePerson()
      try {
        // Asked again for a Worker from before 0.4.0, which deletes it. This one refuses `keep` itself once it is switched off.
        if (keeps && !((await loadTeams()) && leaversOn())) throw new Error(t('team.keepsNoMore'))
        if (!same()) return
        // A large history is cleaned in bounded calls: 202 with done:false means call again.
        let r = await postTeam('/team/members/remove', { id, ...(keeps && { keep: true }) })
        for (let i = 0; i < 200 && same() && r.ok && r.data.ok && r.data.done === false; i++) {
          r = await postTeam('/team/members/remove', { id, ...(keeps && { keep: true }) })
        }
        if (!same()) return
        if (r.data.code === 'not_kept') throw new Error(t('team.keepsNoMore'))
        if (!r.ok || !r.data.ok || r.data.done === false) throw new Error(heldBack(r.data, t('legalHold.keptPerson')).error || t('team.actionFailed'))
        await loadTeam()
      } catch (e) {
        if (!same()) return
        showToast(e.message || t('team.actionFailed'))
      }
      done()
      keepPersonFocus()
    },
  })
}

// ── Settings kept in the Worker's config ──────────────────────────────────

/**
 * The one in-flight GET /config, shared by every select reading from it.
 *
 * renderTeam() starts one loader per settings row and each wants the same blob,
 * so without this the screen issues N identical requests to render N rows. The
 * handle lives only while the request is in flight and is dropped the moment it
 * settles, so this coalesces concurrent readers and never serves a cached body:
 * a later read — the reload after a refused write, say — always goes to the
 * server. Rejections propagate to every sharer, which is what each one's own
 * catch arm already handles.
 */
let teamConfigRead = null

function readTeamConfig() {
  if (!teamConfigRead) {
    teamConfigRead = (async () => {
      const res = await fetch(`${WORKER_URL}/config`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
      if (!res.ok) throw new Error(String(res.status))
      return await res.json()
    })().finally(() => {
      teamConfigRead = null
    })
  }
  return teamConfigRead
}

/**
 * Read one config key into one <select>.
 *
 * `narrow` maps whatever the server has to one of the option values, because
 * config values are free text in KV and a <select> whose value is not one of
 * its options renders blank — which reads as "unset" for a setting that is
 * very much set.
 */
async function loadTeamConfigSelect(selectId, key, narrow) {
  const sel = document.getElementById(selectId)
  if (!sel) return
  try {
    const data = await readTeamConfig()
    sel.value = narrow(data?.config?.[key])
  } catch {
    sel.value = narrow(undefined)
  }
}

/**
 * Write one config key, and put the control back if the server refused. Resolves to whether it was saved, or { waiting } when
 * the Worker asks first (leavers_waiting): nothing is said then, the caller asks, and a yes sends that back as `erase`.
 */
async function setTeamConfigValue(selectId, key, value, narrow, more = {}) {
  const same = orgSamePerson()
  try {
    // PATCH /config is a sparse key→value patch for the whole settings blob.
    const res = await fetch(`${WORKER_URL}/config`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ [key]: value, ...more }),
    })
    const asked = res.status === 409 ? await res.json() : {}
    if (asked.code === 'roles_held') throw new Error(t('lockers.errRolesHeld', { names: (asked.people || []).join(', ') }))
    if (asked.code === 'company_settings_on') throw new Error(t('lockers.errCompanyOn', { names: (asked.on || []).map(companyFeature).join(', ') }))
    if (asked.code === 'leavers_waiting') {
      await loadTeamConfigSelect(selectId, key, narrow)
      return { waiting: asked.seen }
    }
    if (!res.ok) throw new Error(t('team.actionFailed'))
    return true
  } catch (e) {
    if (!same()) return false
    showToast(e.message || t('team.actionFailed'))
    await loadTeamConfigSelect(selectId, key, narrow)
    return false
  }
}

async function loadTeamInsights() {
  await loadTeamConfigSelect('team-insights', 'TEAM_INSIGHTS', (v) => (v === 'on' ? 'on' : 'off'))
}

async function setTeamInsights(value) {
  await setTeamConfigValue('team-insights', 'TEAM_INSIGHTS', value, (v) => (v === 'on' ? 'on' : 'off'))
}
