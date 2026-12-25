// ── The Worker's refusals, in the person's language ───────────────────────
//
// The Worker answers in English, for AI apps and scripts too. Its refusals
// carry a `code`, and many screens print `error` as it comes. Wrapping fetch
// once here gives them all the sentence from js/i18n.js for that code. The
// code stays, so a screen with better words of its own still uses them, and a
// refusal without a code, or without words, is handed on as it came.

const _wordsOriginalFetch = window.fetch ? window.fetch.bind(window) : null

if (_wordsOriginalFetch) {
  window.fetch = async function translatedFetch(...args) {
    const res = await _wordsOriginalFetch(...args)
    const url = String(args[0]?.url ?? args[0])
    if (res.ok || getLocale() === 'en' || !url.startsWith(`${WORKER_URL || window.location.origin}/`)) return res
    const data = await within(ERROR_READ_MS, res.clone().json())
    const words = data && refusedWords(data.code, data.error)
    if (!words || words === data.error) return res
    // Some screens read `message` first, others `error`.
    return new Response(JSON.stringify({ ...data, error: words, ...(data.message && { message: words }) }), { status: res.status, headers: { 'Content-Type': 'application/json' } })
  }
}
