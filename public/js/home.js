// One input for both halves of the product.
//
// Recall and Remember were separate tabs because they are separate verbs, but
// nobody arrives at their own brain thinking "I am now in capture mode" — they
// arrive with a sentence. The sentence itself says which verb it is, most of
// the time, and this reads that intent and shows its guess before acting on it.
//
// SHOWING the guess is the whole design. Getting it wrong silently is
// asymmetric: a question stored as a memory is junk in the brain forever, while
// a memory searched instead of stored is a strange answer and nothing lost. So
// the mode is always visible and always one tap from being overridden — a
// prediction the user can veto, never a guess acted on behind their back.

/** 'ask' | 'remember' — null until the field has enough to judge. */
let homeMode = null
/** Set once the user overrides, after which typing never changes it back. */
let homeModeLocked = false

// ── Save to ───────────────────────────────────────────────────────────────
// The menu shows the locker the next note goes to, and only exists while there
// is more than one to choose from. Where it goes and what the line under it
// says are both teams.js's (composerDestination, composerHint).

function onHomeLayerChange(value) {
  const pick = layerChoice(value)
  homeLayer = pick.layer
  homeTeam = pick.team
  renderCaptureHint()
}

/** Whatever changes where a note goes calls this one function: the menu, the line under it and the tip. */
function renderCaptureHint() {
  const el = document.getElementById('home-layer-hint')
  if (typeof renderComposerMenu === 'function') {
    renderComposerMenu()
    clearStaleComposerProblem()
    // Nothing is known about the other lockers: say that, rather than looking like there are none.
    const unread = TEAM_MODE && lockersUnknown()
    const text = unread ? t('lockers.unreadSave') : composerHint()
    if (el) {
      el.style.display = text ? '' : 'none'
      if (unread) el.innerHTML = `${escHtml(text)} <button type="button" class="digest-btn digest-btn--quiet" data-onclick="loadTeams()">${escHtml(t('signIn.tryAgain'))}</button>`
      else if (el.textContent !== text) el.textContent = text
    }
  }
  renderComposerCoach()
}

/** What saving outside My Locker means, once, while there is such a locker. */
function renderComposerCoach() {
  const due = typeof saveLockers === 'function' && saveLockers().length > 1
  renderCoachMark('coach-home', 'shared', due ? { title: t('coach.sharedTitle'), body: t('coach.sharedBody') } : null)
}

/** /health says whether any locker besides My Locker is open; without one nobody sees a choice anywhere. */
function maybeRevealHomeLayer(health) {
  TEAM_MODE = !!(health && health.team)
  renderCaptureHint()
}

/** Leading words that make a sentence a question even without a question mark. */
const ASK_OPENERS_EN =
  /^(who|what|when|where|why|how|which|whose|did|do|does|is|are|was|were|can|could|should|would|will|have|has|had|am|tell me|show me|find|search|remind me what|list)\b/i
/** Italian interrogatives only — statement starters like ho/sono/devo are excluded. */
const ASK_OPENERS_IT =
  /^(chi|cosa|quando|dove|perché|perche|come|quale|quali|di chi|può|puoi|posso|possono|dovrei|vorrei|dimmi|mostrami|trova|cerca|elenca)\b/i

function askOpenersForLocale() {
  return getLocale() === 'it' ? ASK_OPENERS_IT : ASK_OPENERS_EN
}

/**
 * Read the sentence, not the user's mind.
 *
 * Ordered by how strong the signal is. A trailing question mark is the closest
 * thing to certainty; an interrogative opener is nearly as good. Everything
 * else is a memory, because that is the safer default on a tie: an unwanted
 * search costs a moment, an unwanted memory costs a cleanup.
 */
function detectHomeMode(text) {
  const s = String(text || '').trim()
  if (!s) return null
  if (s.endsWith('?')) return 'ask'
  if (askOpenersForLocale().test(s)) return 'ask'
  // "remember that…" / "note:" are explicit the other way.
  if (/^(remind me to|ricordami di|remember|note|todo|log|ricorda|nota|promemoria|registra)\b/i.test(s))
    return 'remember'
  return 'remember'
}

function applyHomeMode(mode) {
  homeMode = mode
  const btn = document.getElementById('home-mode')
  const label = document.getElementById('home-mode-label')
  if (!btn || !label) return
  const asking = mode === 'ask'
  label.textContent = asking ? t('home.willSearch') : t('home.willRemember')
  btn.classList.toggle('home-mode--remember', !asking)
  btn.style.visibility = mode ? 'visible' : 'hidden'
}

function onHomeInput(el) {
  autoResize(el)
  if (homeModeLocked) return
  applyHomeMode(detectHomeMode(el.value))
}

/** The override. Locks the mode so the next keystroke does not undo the choice. */
function toggleHomeMode() {
  homeModeLocked = true
  applyHomeMode(homeMode === 'ask' ? 'remember' : 'ask')
}

/**
 * Set the mode from elsewhere and hold it — for callers that already know which
 * verb the user is here for, so an empty field does not read as "will remember"
 * only to flip on the first typed word.
 */
function lockHomeMode(mode) {
  homeModeLocked = true
  applyHomeMode(mode)
}

function handleHomeKey(e) {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    submitHome()
  }
}

/**
 * Hand the sentence to whichever half of the app owns it.
 *
 * Asking leaves home behind and becomes the conversation; remembering keeps
 * you here, because capture is a thing you do repeatedly and being thrown into
 * another view each time would be hostile.
 */
async function submitHome() {
  const field = document.getElementById('home-field')
  // Held for the whole save (the send button stays live), so a second press cannot file the note twice.
  if (field.disabled) return
  const text = field.value.trim()
  if (!text) return
  const mode = homeMode || detectHomeMode(text) || 'remember'

  if (mode === 'ask') {
    field.value = ''
    autoResize(field)
    leaveHome()
    const input = document.getElementById('recall-input')
    input.value = text
    sendRecall()
    return
  }

  // Capture in place, with the receipt that was the deleted Remember tab's one
  // good idea (captureReceipt, still in remember.js).
  field.disabled = true
  // The menus too: what is sent is what they show from here on.
  const menus = ['home-layer', 'home-project'].map((id) => document.getElementById(id)).filter(Boolean)
  for (const menu of menus) menu.disabled = true
  const receipts = document.getElementById('home-more')
  const same = orgSamePerson()
  try {
    // The Worker distinguishes hashtags from URL fragments, Markdown links
    // and code, and keeps any tags over the limit in the text.
    const tags = []

    // Asked again when the wait changed the answer: the projects or the teams
    // can arrive during it, and redraw the menus.
    let project
    let target
    let before
    // What the page said when they pressed: an answer that comes later never changes it unseen.
    const shown = typeof composerShown === 'function' ? composerShown() : ''
    do {
      before = typeof composerState === 'function' ? composerState() : ''
      project = selectedComposerProject()
      target = await composerCaptureTarget(project, shown)
    } while (typeof composerState === 'function' && composerState() !== before)
    if (!same()) return // Never into the locker of whoever is here now.
    if (target.problem) {
      showComposerProblem(receipts, target, project)
      return
    }
    const named = target.team ? teamLabel(target.team) : ''
    const result = await apiCapture(text, tags, 'web-ui', target.workspace, project, target.team)
    if (!same()) return
    // Rejected before anything is cleared: the too-large reply promises "your
    // text is still here", so the field keeps it exactly like a network
    // failure below does, and this is not a receipt (nothing was stored).
    if (result && result.ok === false && result.error === 'too_large') {
      // Not .receipt/.receipt-headline: that pairing is set in the dashboard's
      // monospace receipt font, right for a short status word like "stored to
      // brain" and wrong for a full sentence, which read like a debug log.
      // The same inline-error treatment settings' save error uses instead.
      receipts.innerHTML = `<p class="inline-error">${escHtml(t('home.tooLong'))}</p>`
      return
    }
    // Any other refusal stored nothing, so it must not clear the field or look
    // like a receipt. A duplicate is the one ok:false that is not a failure.
    if (!result?.ok && !result?.duplicate) {
      let why = result.code === 'locker_closed' ? result.error : result.message || result.error || `${t('home.receiptCouldNotSave')}. ${t('home.receiptCouldNotSaveNote')}`
      let role = result.code === 'locker_closed' ? ' role="alert"' : ''
      if (named && !(await stillOnTeam(target.team))) {
        why = t('teams.goneSave', { team: named })
        role = ' role="alert"'
      }
      receipts.innerHTML = `<p class="inline-error"${role}>${escHtml(why)}</p>`
      return
    }
    field.value = ''
    autoResize(field)
    if (result.duplicate) {
      receipts.innerHTML = `<div class="receipt"><div class="receipt-headline"><span class="receipt-dot"></span>${escHtml(t('home.receiptAlreadyKept'))}</div><div class="receipt-note">${escHtml(t('home.receiptAlreadyKeptNote'))}</div></div>`
    } else {
      receipts.innerHTML = ''
      receipts.appendChild(captureReceipt(result, tags))
      if (result.id && typeof showToast === 'function') {
        const saved = result.fell_back_from ? t('lockers.savedFellBack', { locker: placeName(result.fell_back_from) }) : result.pending ? t('approvals.sentToast', { team: placeName(result.pending.team) }) : result.not_sent ? t('approvals.notSentToast') : result.team ? t('teams.savedTo', { team: placeName(result.team) }) : TEAM_MODE && target.workspace === 'personal' ? t('teams.savedTo', { team: lockerName('personal') }) : t('undo.saved')
        // A merge or replacement returns the existing memory's id. Forgetting
        // it would trash the original too. Only a new memory has no prior version.
        if (result.action === 'merged' || result.action === 'replaced') {
          undoToast(saved, result.id, {
            onUndone: () => notifyMemoryRestored(result.id),
            onOpen: openValidityLink,
          })
        } else showToast(saved, {
          action: t('history.undo'),
          onAction: async () => {
            try {
              const res = await fetch(`${WORKER_URL}/forget`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
                body: JSON.stringify({ id: result.id }),
              })
              const data = heldBack(await res.json(), t('legalHold.keptForget'))
              if (!res.ok || !data.ok) throw new Error(data.code === 'not_allowed' ? t('memories.tooLargeToForget') : data.error || t('team.actionFailed'))
              showToast(data.trash === false ? t('memories.forgetHardDeleted') : t('undo.trashed'))
              refreshAll()
            } catch (e) {
              showToast(e.message || t('team.actionFailed'))
            }
          },
        })
      }
    }
    // Outside the try: a refresh hiccup must never rewrite a successful
    // capture's receipt as "could not save" — that lie cost a user trust once.
    Promise.resolve(refreshAll()).catch((e) => console.error('refresh after capture failed:', e))
  } catch {
    if (same()) receipts.innerHTML = `<div class="receipt"><div class="receipt-headline"><span class="receipt-dot"></span>${escHtml(t('home.receiptCouldNotSave'))}</div><div class="receipt-note">${escHtml(t('home.receiptCouldNotSaveNote'))}</div></div>`
  } finally {
    field.disabled = false
    for (const menu of menus) menu.disabled = false
    field.focus()
  }
}

/** Home gives way to the conversation, and the brief and board go with it. */
function leaveHome() {
  // Without dropping this class the old input bar stays hidden and the
  // conversation has nothing to type into.
  const screen = document.getElementById('screen-home')
  if (screen) screen.classList.remove('home-visible')
  const home = document.getElementById('home')
  if (home) home.style.display = 'none'
  const brief = document.getElementById('brief')
  if (brief) brief.style.display = 'none'
  const boardTiles = document.getElementById('board-tiles')
  if (boardTiles) boardTiles.style.display = 'none'
  const board = document.getElementById('board')
  if (board) board.style.display = 'none'
}

/** For the next person: not what the last one asked, what was found, nor their brief. */
function forgetHome() {
  briefData = null
  clearRecall()
}

/**
 * And back again. A conversation is a state home enters, not a place the user
 * travels to, so it needs an exit — before this, asking one question replaced
 * home for the rest of the session and the only way back was pressing the tab
 * you were already on.
 */
function returnHome() {
  if (typeof dropSummary === 'function') dropSummary()
  const screen = document.getElementById('screen-home')
  if (screen) screen.classList.add('home-visible')
  const home = document.getElementById('home')
  if (home) home.style.display = ''
  const boardTiles = document.getElementById('board-tiles')
  if (boardTiles) boardTiles.style.display = ''
  const board = document.getElementById('board')
  if (board) board.style.display = ''

  // A fresh start, so the field makes no claim about a sentence nobody has
  // written yet — coming back from a question otherwise left "will search"
  // sitting under an empty box, and any earlier override still in force.
  homeModeLocked = false
  applyHomeMode(null)
  // Re-rendered rather than merely re-shown: the brief may have gone stale
  // while the conversation was on top of it.
  if (typeof briefData !== 'undefined' && briefData) {
    renderHome(briefData)
    renderBrief(briefData)
  }
}

/**
 * The greeting. Time of day is reliable and never wrong about you, which is
 * what a greeting has to be — a brain-derived line ("you have been on signpath
 * all week") is more charming and occasionally says something false about how
 * someone spent their week.
 */
function greetingFor(date) {
  const h = date.getHours()
  if (h < 5) return t('home.greetingStillUp')
  if (h < 12) return t('home.greetingMorning')
  if (h < 17) return t('home.greetingAfternoon')
  if (h < 22) return t('home.greetingEvening')
  return t('home.greetingLate')
}

/** Fills the greeting and the one number worth putting above the input. */
function renderHome(data) {
  const greet = document.getElementById('home-greeting')
  if (greet) greet.textContent = greetingFor(new Date())

  const sub = document.getElementById('home-sub')
  if (sub && data) {
    const bits = []
    if (data.total)
      bits.push(tPlural('home.subMemory', data.total, { n: formatNumberUI(data.total) }))
    // Summed from the activity strip rather than reusing `captured`, which is a
    // 48-hour count and would have been labelled "this week" incorrectly.
    const week = (data.activity || []).slice(-7).reduce((n, d) => n + (d.count || 0), 0)
    if (week) bits.push(t('home.subThisWeek', { n: formatNumberUI(week) }))
    sub.textContent = bits.join(' · ')
  }

  const topics = document.getElementById('home-topics')
  if (topics && data && (data.topics || []).length) {
    // What you could ask, drawn from what you have actually been writing about.
    topics.innerHTML = data.topics
      .filter((t) => !isSystemTag(t.tag))
      .slice(0, 4)
      .map(
        (t) =>
          `<button class="topic-chip" data-onclick="askAbout('${escAttr(t.tag)}')">${escHtml(t.tag)}<span>${t.count}</span></button>`,
      )
      .join('')
  }
}

function askAbout(tag) {
  leaveHome()
  const input = document.getElementById('recall-input')
  input.value = t('home.askAbout', { tag })
  sendRecall()
}
