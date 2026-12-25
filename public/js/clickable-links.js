// ---- Clickable links ----
// Off until somebody turns it on in Settings, and for this browser only. A note can come from somebody else, so a link never
// hides where it goes: what it opens and what it says are one string, the address as the browser reads it. In that form
// a foreign letter that looks like a Latin one shows as xn--, and no invisible or right-to-left character is left.
const CLICKABLE_LINKS_KEY = 'sb_clickable_links'
// Stops at the "](" of a Markdown link, so an address written as the name of a link does not swallow the real one.
const WEB_ADDRESS = /\bhttps?:\/\/(?:(?!\]\()[^\s<>"'`])+/gi
const CARD_LINKS = 3
const CARD_LINK_LENGTH = 100
const LONGEST_ADDRESS = 2000

function clickableLinksOn() {
  try {
    return localStorage.getItem(CLICKABLE_LINKS_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Without the punctuation of the sentence around it. A ")" stays when the address opened it.
 * Empty when what is left is longer than any address people use: that stays text.
 * The brackets are counted once: a note can end in thousands of them, and every card comes through here.
 */
function trimAddress(raw) {
  let open = 0
  let close = 0
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '(') open++
    else if (raw[i] === ')') close++
  }
  // The "]" of an address like https://[::1] is part of it.
  const host = raw.match(/^https?:\/\/\[[\da-f:.]+\]/i)
  const least = host ? host[0].length : 0
  let end = raw.length
  for (; end > least; end--) {
    const last = raw[end - 1]
    if (last === ')' && close > open) close--
    else if (!'.,;:!?]}*'.includes(last)) break
  }
  return end > LONGEST_ADDRESS ? '' : raw.slice(0, end)
}

/** The address to open and to show, or null. One with a user name in it stays text: https://bank.example@other.example opens the second. */
function openableAddress(raw) {
  try {
    const url = new URL(raw)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}

/** On a card a long address ends in "…". Never before the end of the site's name, which is the part that counts. */
function linkHtml(href, short) {
  const text = short && href.length > CARD_LINK_LENGTH ? href.slice(0, Math.max(CARD_LINK_LENGTH, new URL(href).origin.length + 1)) + '…' : href
  return `<a class="note-link" href="${escHtml(href)}" title="${escHtml(href)}" target="_blank" rel="noopener noreferrer">${escHtml(text)}</a>`
}

/** The text as safe HTML, with its web addresses as links. */
function textWithLinks(text) {
  let html = ''
  let from = 0
  for (const match of text.matchAll(WEB_ADDRESS)) {
    const raw = trimAddress(match[0])
    const href = openableAddress(raw)
    if (!href) continue
    html += escHtml(text.slice(from, match.index)) + linkHtml(href)
    from = match.index + raw.length
  }
  return html + escHtml(text.slice(from))
}

/** The open note. Its text is kept, because a link can read differently from what was written. */
let noteOnView = ''
function showNoteText(text) {
  noteOnView = text
  const el = document.getElementById('view-content-text')
  if (clickableLinksOn()) el.innerHTML = textWithLinks(text)
  else el.textContent = text
}

/** The title and preview on a card leave addresses out, so it lists the first few below them. */
function showCardLinks(card, content) {
  if (content !== undefined) card.noteText = String(content ?? '')
  card.querySelector('.card-links')?.remove()
  if (!clickableLinksOn() || !card.noteText) return
  const links = new Set()
  for (const match of card.noteText.matchAll(WEB_ADDRESS)) {
    const href = openableAddress(trimAddress(match[0]))
    if (href) links.add(href)
    if (links.size === CARD_LINKS) break
  }
  if (links.size) card.querySelector('.card-content').insertAdjacentHTML('afterend', `<div class="card-links">${[...links].map((href) => linkHtml(href, true)).join('')}</div>`)
}

function setClickableLinks(on) {
  try {
    localStorage.setItem(CLICKABLE_LINKS_KEY, on ? '1' : '0')
  } catch {}
  showNoteText(noteOnView)
  document.querySelectorAll('.memory-card').forEach((card) => showCardLinks(card))
}

const clickableLinksSwitch = document.getElementById('clickable-links-on')
if (clickableLinksSwitch) {
  clickableLinksSwitch.checked = clickableLinksOn()
  clickableLinksSwitch.addEventListener('change', () => setClickableLinks(clickableLinksSwitch.checked))
}
