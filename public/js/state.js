let WORKER_URL = '',
  AUTH_TOKEN = '',
  allEntries = []
/**
 * Stands in AUTH_TOKEN while the browser's session cookie is what signs requests in. The fetch wrapper
 * (installAuthWatch in js/auth.js) takes it out again. Tokens are trimmed, so none can equal it.
 */
const SESSION_AUTH = ' session'
/** Whether this Worker has said it offers single sign-on. */
let SINGLE_SIGN_ON = false
/** Whether this Worker offers Google beside it, which is not single sign-on (src/oidc/google.ts). */
let GOOGLE_SIGN_IN = false
/** Whether this Worker takes tokens. It does unless it says otherwise, so an older one keeps every screen it had. */
let TOKEN_SIGN_IN = true
/** Parts of the page marked data-tokens="on" or "off" follow the attribute (css/main.css). */
function setTokenSignIn(on) {
  TOKEN_SIGN_IN = on
  document.documentElement.setAttribute('data-token-sign-in', on ? 'on' : 'off')
}
let pendingForgetId = null,
  pendingAppendId = null,
  pendingForgetCard = null
let currentTab = 'home',
  selectedTag = '',
  selectedTimeRange = '',
  /** Project slug narrowing the Memories list and recall; '' = every project. */
  selectedProject = ''
/** 'list' | 'graph' — which projection of the corpus the Memories screen shows. */
let memoryView = 'list'
let currentCount = 0
let vectorizeGraceMs = 300000
let pendingEditId = null
let integrationsInfo = []
let currentCategory = null
let graphState = null
/** Bumped when the page passes to somebody else, so an answer meant for the last person is dropped. */
let orgPerson = 0
/** Bumped when the section is left and when a form in it closes: a late answer never shows a key in a later view, nor touches a form opened since. */
let orgView = 0
/** Call it before the first wait: it answers later whether the same person is still here. What is said, shown, saved or downloaded after that is theirs alone. */
function orgSamePerson() {
  const person = orgPerson
  return () => person === orgPerson
}

/** Call it before asking for what a question needs: it answers later whether that question may still open. Not over another page, nor in place of a newer one. */
function orgMayAsk() {
  const [person, view, question] = [orgPerson, orgView, confirmGeneration]
  return () => person === orgPerson && view === orgView && question === confirmGeneration
}
