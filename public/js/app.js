function init() {
  // First, so no authenticated request can outrun it: a token revoked while the
  // window sat open has to end the session rather than be swallowed. See
  // installAuthWatch in js/auth.js.
  installAuthWatch()
  initI18n()
  applyI18nDom()
  applyTheme()
  applyLocale()
  // Before anything renders, so the Memories screen is already showing the
  // projection this user last chose rather than snapping to it after paint.
  initMemoryView()
  if (typeof renderAboutCredits === 'function') renderAboutCredits()
  if (typeof renderDownloadButton === 'function') renderDownloadButton()
  // Auto-populate URL from the current page origin (UI is hosted on the same Worker)
  const origin = window.location.origin
  // These files are also served over plain http, where nobody can sign in (src/index.ts): go to https, except on this computer.
  if (/^http:/.test(origin) && !/^(localhost|.+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(window.location.hostname)) {
    const { hostname, pathname, search, hash } = window.location
    window.location.replace(`https://${hostname}${pathname}${search}${hash}`)
    return
  }
  document.getElementById('auth-url').value = origin

  if (window.SB_DESKTOP) takeFromReload()
  const stored = localStorage.getItem('sb_url')
  // However it was typed. Another address has its own page: the token stays here unused.
  const elsewhere = stored && URL.canParse(stored) && new URL(stored).origin !== origin ? new URL(stored).origin : ''
  const url = elsewhere || origin
  // A token is never sent to a stored address that is not https (auth.js workerAddressAllowed): connect again instead.
  const tok = !elsewhere && workerAddressAllowed(url) ? localStorage.getItem('sb_token') : null
  const justSignedIn = window.location.hash === '#signed-in'
  if (justSignedIn) history.replaceState(null, '', window.location.pathname)
  if (tok && justSignedIn && !window.SB_DESKTOP) {
    openBesideSession(url, tok)
  } else if (tok) {
    WORKER_URL = url
    AUTH_TOKEN = tok
    showApp()
  } else {
    resumeSession()
    if (elsewhere && workerAddressAllowed(elsewhere)) {
      document.getElementById('auth-url').value = elsewhere
      sayOtherAddress(elsewhere)
    }
  }
}

window.addEventListener?.('pageshow', recheckSession)

document.getElementById('confirm-dialog').addEventListener('click', (e) => {
  if (e.target === document.getElementById('confirm-dialog')) closeConfirm()
})
document.getElementById('append-sheet').addEventListener('click', (e) => {
  if (e.target === document.getElementById('append-sheet')) closeAppend()
})
document.getElementById('view-sheet').addEventListener('click', (e) => {
  if (e.target === document.getElementById('view-sheet')) closeView()
})
document.getElementById('edit-sheet').addEventListener('click', (e) => {
  if (e.target === document.getElementById('edit-sheet')) closeEdit()
})
document.getElementById('patterns-sheet').addEventListener('click', (e) => {
  if (e.target === document.getElementById('patterns-sheet')) closePatternsSheet()
})
document.getElementById('due-sheet').addEventListener('click', (e) => {
  if (e.target === document.getElementById('due-sheet')) closeDueSheet()
})
document.getElementById('install-guide-sheet').addEventListener('click', (e) => {
  if (e.target === document.getElementById('install-guide-sheet')) closeInstallGuide()
})

// Keeps a copy of the help pages for when there is no connection. Its scope is /help/: the app itself is not kept (sw.js).
window.navigator?.serviceWorker?.register('/help/sw.js')?.catch(() => {})

init()
