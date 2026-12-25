// ── Review ────────────────────────────────────────────────────────────────
//
// A team can have someone look at each memory before the rest of it does. This
// file owns the Review screen, the number on its tab, and the words for "it
// waits" that the composer, the share controls and the cards use.
//
// The tab shows only to someone who can approve somewhere or has a request of
// their own. Whether to ask comes with the team list (`reviews`), so a brain
// that never uses this sends nothing for it.
//
// What is approved is what was on screen: each request carries a `version`,
// approving sends it back, and the Worker refuses when the memory has changed.
//
// Skills that wait are on the same screen and in the same number. js/skills.js
// reads and draws them; a shared locker always has them approved, also one that
// does not review memories.

/** 'to_review' or 'mine'. */
let reviewTab = 'to_review'
/** GET /approvals for that tab, or null before it has answered. */
let reviewData = null
let reviewFailed = false
/** The request whose reason is being written, or ''. */
let reviewRejecting = ''
/** What is written of it so far. It outlives every redraw, and leaving the screen. */
let reviewReason = ''
/** The version of each request last put on screen, and those that came back different since the tab was opened. */
const reviewSeen = new Map()
const reviewMoved = new Set()
/** Reads are numbered, so one for the other tab that answers late is dropped. */
let reviewAsked = 0
/** The read whose memories are on screen, and whether its skills are still to come. */
let reviewNotesAsked = 0
let reviewSkillsComing = false
/** Goes up with each count, and when somebody signs out: an earlier number is not shown over a later one, nor to the next person. */
let reviewCountAsked = 0
/** The tab as it was last shown. */
let reviewNav = { visible: false, count: 0 }

// ── The tab ───────────────────────────────────────────────────────────────

function setReviewNav(visible, count) {
  reviewNav = { visible, count }
  for (const id of ['sb-tab-review', 'tab-review']) {
    const tab = document.getElementById(id)
    if (tab) tab.style.display = visible ? '' : 'none'
    const badge = document.getElementById(`${id}-count`)
    if (!badge) continue
    badge.style.display = count ? '' : 'none'
    badge.textContent = count ? String(count) : ''
    badge.setAttribute('aria-label', count ? tPlural('approvals.countLabel', count) : '')
  }
}

async function loadReviewCount() {
  const none = { to_review: 0, mine: 0 }
  const asked = ++reviewCountAsked
  const reviews = teamWorkspaces.some((team) => team.reviews)
  if (!AUTH_TOKEN || (!reviews && !hasOpenLockers())) {
    setReviewNav(currentTab === 'review', 0)
    return
  }
  let notes = null
  let skills = null
  const show = () => asked === reviewCountAsked && (notes || skills) && showReviewCount(notes, skills)
  // Neither waits for the other to be shown.
  await Promise.all([
    Promise.resolve(reviews ? readReviewCount() : none).then((read) => { notes = read; show() }),
    Promise.resolve(typeof countSkillReviews === 'function' ? countSkillReviews() : none).then((read) => { skills = read; show() }),
  ])
  if (asked !== reviewCountAsked || reviewData || (!notes && !skills)) return
  // An open Review keeps its tab: the list on its way was asked for that one.
  if (currentTab === 'review') return
  // Someone who only has requests of their own starts at those.
  if ((notes && notes.reviewer) || reviewNav.count) reviewTab = 'to_review'
  else if ((notes && skills) || (notes || skills).mine) reviewTab = 'mine'
}

/** The tab and its number. Null for the one that is not there yet, or could not be read. */
function showReviewCount(notes, skills) {
  const none = { to_review: 0, mine: 0 }
  // One of them missing: what is known can bring the tab and raise the number, and takes neither away.
  const shown = notes && skills ? { visible: false, count: 0 } : reviewNav
  const reviewer = !!notes && notes.reviewer
  const toReview = Math.max((notes || none).to_review + (skills || none).to_review, shown.count)
  const mine = (notes || none).mine + (skills || none).mine
  setReviewNav(reviewer || toReview > 0 || mine > 0 || shown.visible || currentTab === 'review', toReview)
}

async function readReviewCount() {
  try {
    const res = await fetch(`${WORKER_URL}/approvals/count`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const data = await res.json()
    return res.ok && data.ok ? data : null
  } catch {
    return null
  }
}

/** `#review`, from a notice's link: on load and when an open page is sent there. */
function handleReviewLink() {
  if (window.location.hash !== '#review' || !AUTH_TOKEN) return
  history.replaceState(null, '', window.location.pathname + window.location.search)
  reviewTab = 'to_review'
  setReviewNav(true, 0)
  switchTab('review')
  loadReviewCount()
}
window.addEventListener?.('hashchange', handleReviewLink)

// ── Reading ───────────────────────────────────────────────────────────────

function loadReview() {
  return Promise.all(Object.values(readReview()))
}

/** The memories and the skills, each drawn when it arrives; a promise for each, so that nobody waits for the other. */
function readReview() {
  const asked = ++reviewAsked
  reviewSkillsComing = typeof loadSkillReviews === 'function'
  if (!reviewData) renderReviewList()
  const notes = readReviewNotes(asked)
  return { notes, skills: reviewSkillsComing ? readReviewSkills(asked) : null }
}

/** What comes later goes below what is there, or it would push another "Approve" under the finger. Only for a part that shows nothing yet. */
function placeReview(id, below) {
  document.getElementById('review-panel')[below ? 'append' : 'prepend'](document.getElementById(id))
}

async function readReviewSkills(asked) {
  const skills = await loadSkillReviews(reviewTab)
  if (asked !== reviewAsked) return
  if (!skillReviewsShown()) placeReview('review-skills', !!reviewData || reviewFailed)
  setSkillReviews(skills)
  reviewSkillsComing = false
  renderSkillReviews(reviewTab)
  // An empty list says something else with a skill above it. One with memories in it keeps its focus.
  if (reviewNotesAsked === asked && reviewData && !reviewData.requests.length) renderReviewList()
}

async function readReviewNotes(asked) {
  let data = null
  try {
    const res = await fetch(`${WORKER_URL}/approvals?view=${reviewTab}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    const body = await res.json()
    if (res.ok && body.ok) data = body
  } catch {}
  if (asked !== reviewAsked) return
  if (!reviewData || !reviewData.requests.length) placeReview('review-list', typeof skillReviewsShown === 'function' && skillReviewsShown())
  reviewNotesAsked = asked
  reviewFailed = !data
  if (data) {
    reviewData = data
    if (reviewTab === 'to_review') {
      for (const r of data.requests) {
        if (reviewSeen.has(r.id) && reviewSeen.get(r.id) !== r.version) reviewMoved.add(r.id)
        reviewSeen.set(r.id, r.version)
      }
    }
  }
  renderReviewList()
}

/** Nothing of one person stays for the next, and an answer that is still coming is dropped. */
function forgetReview() {
  reviewAsked++
  reviewCountAsked++
  reviewData = null
  reviewFailed = false
  reviewRejecting = reviewReason = ''
  reviewSeen.clear()
  reviewMoved.clear()
  setReviewNav(false, 0)
  renderReview()
}

function openReviewTab(tab) {
  reviewTab = tab
  reviewData = null
  reviewFailed = false
  reviewMoved.clear()
  if (typeof setSkillReviews === 'function') setSkillReviews({ skills: [], more: 0, failed: false })
  renderReview()
  return loadReview()
}

function renderReview() {
  if (typeof renderSkillReviews === 'function') renderSkillReviews(reviewTab)
  renderReviewList()
}

function renderReviewList() {
  for (const tab of ['to_review', 'mine']) {
    const btn = document.getElementById(`review-tab-${tab}`)
    btn.classList.toggle('active', tab === reviewTab)
    btn.setAttribute('aria-selected', String(tab === reviewTab))
  }
  const list = document.getElementById('review-list')
  // With a skill above it, an empty list of memories has nothing to say.
  const skillsShown = typeof skillReviewsShown === 'function' && skillReviewsShown()
  const loading = `<p class="digest-note">${escHtml(t('integrations.loading'))}</p>`
  const nothing = (text) => (skillsShown ? '' : reviewSkillsComing ? loading : reviewEmpty(text))
  if (!reviewData) {
    list.innerHTML = reviewFailed
      ? `<p class="digest-note" role="alert">${escHtml(t('approvals.loadFailed'))}</p><button type="button" class="digest-btn" data-onclick="loadReview()">${escHtml(t('signIn.tryAgain'))}</button>`
      : loading
    return
  }
  if (reviewTab === 'mine') {
    list.innerHTML = reviewData.requests.map(ownRequestCard).join('') || nothing(t('approvals.emptyMine'))
    return
  }
  if (reviewData.blocked && (reviewData.waiting || !(skillsShown || reviewSkillsComing))) {
    const why = reviewData.blocked === 'sign_in'
      ? TOKEN_SIGN_IN ? t('approvals.blockedSignIn') : t('approvals.blockedSignInNoTokens')
      : TOKEN_SIGN_IN ? t('approvals.blockedSetUp') : t('approvals.blockedSetUpNoTokens')
    list.innerHTML = reviewEmpty(`${tPlural('approvals.countLabel', reviewData.waiting)}. ${why}`, 'ti-shield-lock')
    return
  }
  const more = reviewData.waiting - reviewData.requests.length
  // A reason may be being written in there: its field keeps the keyboard, and the caret its place.
  const writing = document.activeElement && document.activeElement.id === 'review-reason' ? document.activeElement : null
  const caret = writing && writing.selectionStart
  list.innerHTML =
    (reviewData.requests.map(reviewCard).join('') || nothing(t('approvals.emptyToReview'))) +
    (more > 0 && reviewData.requests.length ? `<p class="digest-note">${escHtml(tPlural('approvals.more', more))}</p>` : '')
  const field = writing && document.getElementById('review-reason')
  if (!field) return
  field.focus({ preventScroll: true })
  field.setSelectionRange(caret, caret)
}

const reviewEmpty = (text, icon = 'ti-checks') => `<div class="empty-state"><i class="ti ${icon}"></i><span>${escHtml(text)}</span></div>`

// ── One request ───────────────────────────────────────────────────────────

/** Text as text. A character that does not show gets a chip with its number where it stands. */
function reviewText(text, unseen = []) {
  let at = 0
  let html = ''
  for (const i of unseen) {
    const code = text.codePointAt(i)
    html += `${escHtml(text.slice(at, i))}<span class="tag-chip">U+${code.toString(16).toUpperCase().padStart(4, '0')}</span>`
    at = i + (code > 0xffff ? 2 : 1)
  }
  return `<p class="view-content">${html}${escHtml(text.slice(at))}</p>`
}

const reviewDate = (at) => formatDateUI(at, { year: 'numeric', month: 'short', day: 'numeric' })
const reviewNote = (text) => `<p class="digest-note">${escHtml(text)}</p>`
const reviewWarning = (text) => `<p class="inline-error"><i class="ti ti-alert-triangle"></i> ${escHtml(text)}</p>`

/**
 * Everything else the team would get with the text. Nothing is dropped: this starts from all the tags and all the
 * fields, takes out only what it has just said in words, and shows the rest as it came. `left` is what the card has
 * not shown itself.
 */
function reviewDetails(left) {
  const take = (key) => {
    const value = left[key]
    delete left[key]
    return value
  }
  const tags = [...(take('tags') || [])]
  // The one tag a fact is read from. A second value of the same kind stays, and is shown as a chip.
  const fact = (prefix, label, words) => {
    const at = tags.findIndex((tag) => String(tag).toLowerCase().startsWith(prefix))
    const said = at < 0 ? '' : words(String(tags[at]).slice(prefix.length).toLowerCase())
    if (!said) return ''
    tags.splice(at, 1)
    return `${label}: ${said}`
  }
  const source = take('source') || ''
  const facts = [`${t('approvals.source')}: ${source === 'web-ui' ? t('common.sourceDashboard') : source}`]
  const day = (key, words) => {
    if (left[key]) facts.push(words(reviewDate(take(key))))
  }
  day('written_at', (date) => t('approvals.written', { date }))
  facts.push(
    fact('kind:', t('memories.kind'), viewKindLabel),
    fact('status:', t('memories.status'), viewStatusLabel),
    fact('volatility:', t('memories.lifespan'), (value) => (viewVolatility(value) || [''])[0]),
  )
  day('when_at', (date) => {
    const [label, kind, source] = [take('when_label'), take('when_kind'), take('when_source')]
    const about = [date, kind, label].filter(Boolean).join(', ')
    return `${t('approvals.when')}: ${about}. ${source === 'explicit' ? t('approvals.whenSet') : t('approvals.whenFound')}`
  })
  day('valid_from', (date) => t('approvals.validFrom', { date }))
  day('valid_until', (date) => t('approvals.validUntil', { date }))
  for (const [key, value] of Object.entries(left)) {
    if (value === null || value === false || value === '' || (Array.isArray(value) && !value.length)) continue
    facts.push(`${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`)
  }
  const chips = tags.map((tag) => projectChipsHtml([tag]) || `<span class="tag-chip">${escHtml(tag)}</span>`).join('')
  return (chips ? `<div class="card-tags">${chips}</div>` : '') + reviewNote(facts.filter(Boolean).join(' · '))
}

/** One link the team would see, in the direction it goes. */
function reviewLink(link) {
  const type = edgeTypeLabel(link.type)
  if (link.memory === null) return reviewNote(link.from_this ? t('approvals.linkToUnseen', { type }) : t('approvals.linkFromUnseen', { type }))
  return reviewNote(link.from_this ? t('approvals.linkTo', { type, memory: link.memory }) : t('approvals.linkFrom', { type, memory: link.memory }))
}

function reviewCard(r) {
  // Said by the card itself, or only used to make it work.
  const { id: _id, kind: _kind, version, team, requester, author, created_at, text, old_text, tags_added, tags_removed, standing, capsule, unseen, unseen_at, links, released_at, released_before, ...left } = r
  const who = r.author ? t('approvals.byFor', { requester: r.requester, author: r.author }) : r.requester
  const title = r.kind === 'edit' ? t('approvals.titleEdit', { who, team: placeName(r.team) }) : t('approvals.titleShare', { who, team: placeName(r.team) })
  const id = escAttr(r.id)
  const changes = [
    ...(r.tags_added || []).map((tag) => t('approvals.tagAdded', { tag })),
    ...(r.tags_removed || []).map((tag) => t('approvals.tagRemoved', { tag })),
  ]
  const body =
    r.kind === 'edit'
      ? `<h3>${escHtml(t('approvals.now'))}</h3>${reviewText(r.old_text)}<h3>${escHtml(t('approvals.after'))}</h3>${reviewText(r.text, r.unseen_at)}${changes.length ? reviewNote(changes.join(' · ')) : ''}`
      : reviewText(r.text, r.unseen_at)
  const actions =
    reviewRejecting === r.id
      ? `
      <div class="project-field">
        <label for="review-reason">${escHtml(t('approvals.reasonLabel'))}</label>
        <textarea class="project-input" id="review-reason" rows="2" maxlength="1000" autocomplete="off" data-oninput="keepReviewReason(this.value)">${escHtml(reviewReason)}</textarea>
      </div>
      <p class="inline-error" id="review-reason-error" role="alert" hidden></p>
      <div class="project-create-actions">
        <button type="button" class="btn btn-primary btn-sm" id="review-reject-send" data-onclick="sendRejection('${id}')">${escHtml(t('approvals.reject'))}</button>
        <button type="button" class="btn btn-secondary btn-sm" data-onclick="startRejecting('')">${escHtml(t('memories.cancel'))}</button>
      </div>`
      : `
      <div class="project-create-actions">
        <button type="button" class="btn btn-primary btn-sm" id="review-approve-${id}" data-onclick="approveReview('${id}')">${escHtml(t('approvals.approve'))}</button>
        <button type="button" class="btn btn-secondary btn-sm" id="review-reject-${id}" data-onclick="startRejecting('${id}')">${escHtml(t('approvals.rejectOpen'))}</button>
      </div>`
  return `
    <article class="panel project-create" id="review-item-${id}" tabindex="-1" aria-label="${escHtml(title)}">
      ${reviewNote(`${title} · ${relativeTime(r.created_at)}`)}
      ${reviewMoved.has(r.id) ? reviewWarning(t('approvals.changedSince')) : ''}
      ${r.released_at ? reviewWarning(t('approvals.released', { date: reviewDate(r.released_at) })) : r.released_before ? reviewWarning(t('approvals.releasedBefore')) : ''}
      ${r.standing ? reviewWarning(t('approvals.standing')) : ''}
      ${r.capsule ? reviewWarning(t('approvals.capsule')) : ''}
      ${r.unseen ? reviewWarning(tPlural('approvals.unseen', r.unseen)) : ''}
      ${body}
      ${reviewDetails(left)}
      ${(r.links || []).map(reviewLink).join('')}
      ${actions}
    </article>`
}

function requestStatusText(r) {
  if (r.status === 'pending') return t('approvals.statusPending')
  if (r.status === 'approved') return r.decided_by ? t('approvals.statusApprovedBy', { name: r.decided_by }) : t('approvals.statusApproved')
  if (r.status === 'rejected') return r.decided_by ? t('approvals.statusRejectedBy', { name: r.decided_by }) : t('approvals.statusRejected')
  if (r.status === 'withdrawn') return r.edited ? (r.kind === 'edit' ? t('approvals.statusOvertaken') : t('approvals.statusEdited')) : t('approvals.statusWithdrawn')
  return t('approvals.statusClosed')
}

function ownRequestCard(r) {
  const title = r.kind === 'edit' ? t('approvals.mineEdit', { team: placeName(r.team) }) : t('approvals.mineShare', { team: placeName(r.team) })
  return `
    <article class="panel project-create" id="review-item-${escAttr(r.id)}" tabindex="-1" aria-label="${escHtml(title)}">
      ${reviewNote(`${title} · ${relativeTime(r.created_at)}`)}
      ${reviewText(r.text === null ? t('activity.memoryGone') : r.text)}
      <p class="digest-note"><strong>${escHtml(requestStatusText(r))}</strong></p>
      ${r.reason ? reviewNote(t('approvals.reason', { reason: r.reason })) : ''}
      ${r.kept ? `${reviewNote(t('approvals.kept', { date: reviewDate(r.decided_at + 30 * 86400000) }))}<div class="project-create-actions"><button type="button" class="btn btn-secondary btn-sm" id="review-copy-${escAttr(r.id)}" data-onclick="copyReviewText('${escAttr(r.id)}')">${escHtml(t('approvals.copyText'))}</button><button type="button" class="btn btn-secondary btn-sm" data-onclick="dismissReview('${escAttr(r.id)}')">${escHtml(t('approvals.dismiss'))}</button></div>` : ''}
      ${r.status === 'pending' ? `<div class="project-create-actions"><button type="button" class="btn btn-secondary btn-sm" data-onclick="withdrawReview('${escAttr(r.id)}')">${escHtml(t('approvals.withdraw'))}</button></div>` : ''}
    </article>`
}

// ── Deciding ──────────────────────────────────────────────────────────────

/** The answer, or null when there was none. */
async function postReview(id, action, body) {
  try {
    const res = await fetch(`${WORKER_URL}/approvals/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify(body || {}),
    })
    return await res.json()
  } catch {
    return null
  }
}

/** Reads again whatever the answer was, so the list, the number and the memories are what the Worker says now. */
async function afterReview(id, answer, said) {
  const at = reviewData ? reviewData.requests.findIndex((r) => r.id === id) : -1
  const was = at < 0 ? null : reviewData.requests[at]
  if (reviewRejecting === id) reviewRejecting = reviewReason = ''
  await readReview().notes
  focusReview(id, at)
  loadReviewCount()
  if (answer && answer.ok) {
    showToast(said)
    if (typeof refreshAll === 'function') refreshAll()
    return
  }
  const here = !!reviewData && reviewData.requests.some((r) => r.id === id)
  if (answer && answer.status === 'changed') showToast(here ? t('approvals.changedLook') : was && was.kind === 'edit' ? t('approvals.changedGoneEdit') : t('approvals.changedGone'))
  else if (answer && answer.status === 'already_decided') showToast(answer.decision === 'approved' ? t('approvals.alreadyApproved') : answer.decision === 'rejected' ? t('approvals.alreadyRejected') : t('approvals.alreadyGone'))
  else if (answer && answer.status === 'not_found') showToast(t('approvals.notYours'))
  else showToast((answer && answer.error) || t('team.actionFailed'))
}

/** The redraw took the pressed button away. The item itself, not its buttons: nothing is decided before it is read. */
function focusReview(id, at) {
  if (currentTab !== 'review') return
  const items = (reviewData && reviewData.requests) || []
  const next = items.find((r) => r.id === id) || items[Math.min(Math.max(at, 0), items.length - 1)]
  const el = document.getElementById(next ? `review-item-${next.id}` : `review-tab-${reviewTab}`)
  if (el) el.focus()
}

function keepReviewReason(text) {
  reviewReason = text
}

const holdReviewButton = (id) => {
  const btn = document.getElementById(id)
  if (btn) btn.disabled = true
}

async function approveReview(id) {
  const r = reviewData && reviewData.requests.find((x) => x.id === id)
  if (!r) return
  holdReviewButton(`review-approve-${id}`)
  holdReviewButton(`review-reject-${id}`)
  await afterReview(id, await postReview(id, 'approve', { version: r.version }), t('approvals.approvedToast', { team: placeName(r.team) }))
}

function startRejecting(id) {
  const from = reviewRejecting
  if (id !== from) reviewReason = ''
  reviewRejecting = id
  renderReview()
  const next = document.getElementById(id ? 'review-reason' : `review-reject-${from}`)
  if (next) next.focus()
}

async function sendRejection(id) {
  const error = document.getElementById('review-reason-error')
  const reason = (document.getElementById('review-reason').value || '').trim()
  error.hidden = !!reason
  error.textContent = reason ? '' : t('approvals.reasonNeeded')
  if (!reason) return
  holdReviewButton('review-reject-send')
  const answer = await postReview(id, 'reject', { reason })
  // Refused for what was written, or not sent: the words stay where they are.
  if (!answer || (!answer.ok && !answer.status)) {
    document.getElementById('review-reject-send').disabled = false
    error.hidden = false
    error.textContent = (answer && answer.error) || t('team.actionFailed')
    return
  }
  await afterReview(id, answer, t('approvals.rejectedToast'))
}

async function withdrawReview(id) {
  await afterReview(id, await postReview(id, 'withdraw'), t('approvals.withdrawnToast'))
}

async function dismissReview(id) {
  await afterReview(id, await postReview(id, 'dismiss'), t('approvals.dismissedToast'))
}

async function copyReviewText(id) {
  const r = reviewData && reviewData.requests.find((x) => x.id === id)
  if (!r) return
  try {
    await navigator.clipboard.writeText(r.text)
    showToast(t('team.copied'))
  } catch {
    showToast(t('team.actionFailed'))
  }
}

// ── Elsewhere on the page ─────────────────────────────────────────────────

/** The team each memory on a card waits to join, so an edit, which ends that, can say so. */
const sharesWaiting = new Map()

/** After new text was saved: true if it took a memory out of an approver's queue, and the person was told. */
function editEndedWaiting(id) {
  const team = sharesWaiting.get(id)
  if (!team) return false
  sharesWaiting.delete(id)
  loadReviewCount()
  showToast(t('approvals.endedByEdit', { team: placeName(team) }), {
    action: t('approvals.sendAgain'),
    onAction: () => moveEntry(id, 'personal', team.id),
  })
  return true
}

/** A card's mark for a memory its author sent to an approver, or ''. */
function waitingChipHtml(entry) {
  if (!entry.waiting) {
    sharesWaiting.delete(entry.id)
    return ''
  }
  if (entry.waiting.kind === 'share') sharesWaiting.set(entry.id, entry.waiting.team)
  const team = placeName(entry.waiting.team)
  return `<span class="tag-chip">${escHtml(entry.waiting.kind === 'edit' ? t('approvals.chipEdit', { team }) : t('approvals.chipShare', { team }))}</span>`
}

async function withdrawFromCard(requestId) {
  const answer = await postReview(requestId, 'withdraw')
  showToast(answer && answer.ok ? t('approvals.withdrawnToast') : (answer && answer.error) || t('team.actionFailed'))
  loadReviewCount()
  loadRecent()
}

/** For a save, a share or an edit that now waits. `pending` is the Worker's: { id, team }. */
function waitingToast(pending) {
  loadReviewCount()
  showToast(t('approvals.sentToast', { team: placeName(pending.team) }), {
    action: t('approvals.withdraw'),
    onAction: async () => {
      const answer = await postReview(pending.id, 'withdraw')
      showToast(answer && answer.ok ? t('approvals.withdrawnToast') : (answer && answer.error) || t('team.actionFailed'))
      loadReviewCount()
      if (currentTab === 'review') loadReview()
      else if (currentTab === 'memories') loadRecent()
    },
  })
}
