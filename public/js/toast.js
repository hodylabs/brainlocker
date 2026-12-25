/** Lightweight toast with optional undo action. No dependency on a component library. */
let toastTimer = null
/** How long one stays before the next may take its place: two warnings at once are both read. */
const TOAST_READ_MS = 3000
let toastShown = { message: '', at: 0 }
let toastsWaiting = []
/** Somebody who goes on has seen it, and the answer to what they do now comes before any that waits. */
function toastSeen() {
  toastShown.at = 0
}
for (const type of ['pointerdown', 'keydown']) document.addEventListener?.(type, toastSeen, true)

/**
 * SH-1 and SH-3 were the first callers that could show a toast while
 * `#view-sheet` stays open (Trash and the other sheets do too) (its history row actions and its status control
 * both re-hydrate in place rather than closing the sheet first). Below the
 * same 768px breakpoint main.css uses to switch the sheet from centered to
 * bottom-anchored, the sheet's fixed action row sits at the same screen edge
 * as the toast's own default position, and a tall toast can cover more than
 * just that row. Decided: on a narrow screen with a sheet open, the toast
 * moves to the top of the viewport instead, clear of the sheet entirely.
 * Desktop (the sheet is centered there, with room below it) is unaffected.
 */
function positionToastForOpenSheet(el) {
  el.classList.remove('app-toast--top')
  // Settings fills the phone and has no buttons at the bottom edge; its own are at the top.
  const isSheetOpen = !!document.querySelector('[id$="-sheet"].open:not(#settings-sheet), #confirm-dialog.open')
  const isNarrow = typeof window !== 'undefined' && typeof window.innerWidth === 'number' && window.innerWidth < 768
  if (isSheetOpen && isNarrow) el.classList.add('app-toast--top')
}

/** For the next person: neither what was said to the last one, nor its Undo. */
function forgetToast() {
  clearTimeout(toastTimer)
  toastTimer = null
  toastsWaiting = []
  const el = document.getElementById('app-toast')
  if (!el) return
  el.classList.remove('visible')
  el.innerHTML = ''
}

function showToast(message, opts = {}) {
  const { action, onAction, duration = 6000 } = opts
  const left = toastTimer ? toastShown.at + TOAST_READ_MS - Date.now() : 0
  if (left > 0 && message !== toastShown.message) {
    toastsWaiting = [...toastsWaiting.filter((w) => w[0] !== message), [message, opts]]
    clearTimeout(toastTimer)
    toastTimer = setTimeout(nextToast, left)
    return
  }
  toastsWaiting = toastsWaiting.filter((w) => w[0] !== message)
  toastShown = { message, at: Date.now() }
  let el = document.getElementById('app-toast')
  if (!el) {
    el = document.createElement('div')
    el.id = 'app-toast'
    el.className = 'app-toast'
    el.setAttribute('role', 'status')
    document.body.appendChild(el)
  }
  if (toastTimer) clearTimeout(toastTimer)
  el.innerHTML =
    `<span class="app-toast-msg">${escHtml(message)}</span>` +
    (action
      ? `<button type="button" class="app-toast-action">${escHtml(action)}</button>`
      : '')
  positionToastForOpenSheet(el)
  el.classList.add('visible')
  const btn = el.querySelector('.app-toast-action')
  if (btn && onAction) {
    // Returned, not dropped: the action can be async and can fail, and its
    // caller — or a test — needs something to wait on. A promise is truthy, so
    // this does not suppress the click the way returning false would.
    btn.onclick = () => {
      nextToast()
      return onAction()
    }
  }
  toastTimer = setTimeout(nextToast, toastsWaiting.length ? TOAST_READ_MS : duration)
}

/** The one that waits, or none. */
function nextToast() {
  clearTimeout(toastTimer)
  toastTimer = null
  const next = toastsWaiting.shift()
  if (next) return showToast(...next)
  document.getElementById('app-toast')?.classList.remove('visible')
}
