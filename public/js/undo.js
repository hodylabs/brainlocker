// The one place a dashboard write turns into POST /undo and a result toast.
// SH-1's history rows (Undo, Restore this version) and every SH-2 write-site
// toast call through these three functions, so the result mapping and the
// double-submit guard live once.

/** Never throws: a network failure and a 4xx/5xx both come back as {ok:false}. `sensitive`: as in apiShare (api.js). */
async function apiUndo(id, toVersion, sensitive) {
  const body = { id, ...(toVersion ? { to_version: toVersion } : {}), ...(sensitive && sensitive !== 'tell' ? { confirm_sensitive: sensitive } : {}) }
  try {
    const res = await fetch(`${WORKER_URL}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify(body),
      ...(sensitive === 'tell' ? { sensitive } : {}),
    })
    let data = {}
    try {
      data = await res.json()
    } catch {}
    return { ok: res.ok, status: res.status, data }
  } catch (e) {
    return { ok: false, status: 0, data: { error: e.message } }
  }
}

/**
 * Maps one /undo result to a toast, and reports whether the memory actually
 * changed so the caller knows whether to refresh.
 *
 * Branches on `data.status` and HTTP status first, then on the `code` of a 409
 * and `gone` of a 404. Anything else shows the server's own message.
 *
 * `opts.provider`, when the caller has it (the entry's own source, read the
 * same way history rows read {provider} for a sync row), fills the mirror
 * toast's template. BE-4's 409 body carries no provider field of its own, so
 * without one this falls back to the server's own sentence.
 */
function undoResultToast(result, opts = {}) {
  const data = result.data || {}
  if (result.ok && data.ok) {
    if (data.status === 'no_change') {
      showToast(t('undo.noChange'))
      return { changed: false }
    }
    if (data.recreatedIncomingId) {
      showToast(t('undo.recreated'), {
        action: t('undo.open'),
        onAction: () => {
          if (typeof opts.onOpen === 'function') opts.onOpen(data.recreatedIncomingId)
        },
      })
      return { changed: true }
    }
    if (data.incomingTruncated) {
      showToast(t('undo.incomingTruncated'))
      return { changed: true }
    }
    // reverted and restored share one toast (SH-2's result table).
    showToast(t('undo.undone'))
    return { changed: true }
  }
  // A team that limits who can add says so itself; the author lock has its own translated line.
  if (result.status === 403 && data.code !== 'team_restricted') {
    showToast(t('undo.forbidden'))
    return { changed: false }
  }
  if (result.status === 409 && data.code === 'changed') {
    showToast(t('undo.stale'))
    return { changed: false }
  }
  if (result.status === 409 && data.code === 'synced_note') {
    showToast(opts.provider ? t('undo.mirror', { provider: opts.provider }) : data.error || t('team.actionFailed'))
    return { changed: false }
  }
  if (result.status === 404 && data.gone) {
    showToast(t('undo.gone'))
    return { changed: false }
  }
  if (result.status === 500 || result.status === 502) {
    showToast(t('undo.reembedFailed'))
    return { changed: false }
  }
  showToast(data.error || t('team.actionFailed'))
  return { changed: false }
}

/**
 * The write-site pattern: show the "it happened" toast with an Undo action.
 * A second click while the first POST is in flight is a no-op — the guard is
 * per call, matching the one Undo button the toast ever shows at once.
 */
function undoToast(message, id, opts = {}) {
  let inFlight = false
  showToast(message, {
    action: t('history.undo'),
    onAction: async () => {
      if (inFlight) return
      inFlight = true
      const same = orgSamePerson()
      try {
        const result = await apiUndo(id)
        if (!same()) return
        const { changed } = undoResultToast(result, opts)
        if (changed && typeof opts.onUndone === 'function') opts.onUndone(result.data)
      } finally {
        inFlight = false
      }
    },
  })
}

/** Sequential, capped at 50 (SH-2): one summary toast, not one per row. */
async function undoMany(ids) {
  const capped = ids.slice(0, 50)
  let succeeded = 0
  let refusal = ''
  const warned = []
  const same = orgSamePerson()
  const undo = async (id, sensitive) => {
    if (!same()) return
    const result = await apiUndo(id, undefined, sensitive)
    if (result.ok && result.data?.ok && result.data.status !== 'no_change') succeeded++
    else if (result.data?.code === 'team_restricted') refusal = result.data.error
    else if (sensitive === 'tell' && isSensitiveWarning(result.data)) warned.push({ id, locker: result.data.team.id, kind: result.data.kind, place: sensitivePlace(result.data) })
  }
  for (const id of capped) await undo(id, 'tell')
  // One question for all of them, not one each.
  if (warned.length && same() && (await askSensitive(warned))) for (const { id, locker } of warned) await undo(id, locker)
  if (!same()) return { succeeded, total: capped.length }
  const summary = t('undo.bulkSummary', { n: succeeded, total: capped.length })
  showToast(refusal ? `${summary} · ${refusal}` : summary)
  return { succeeded, total: capped.length }
}
