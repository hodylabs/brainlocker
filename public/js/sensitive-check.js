// "Save anyway?" for text the Worker found a card, account or ID number in on its way to a shared locker.
//
// The owner turns the check on in Settings > Security. In warn mode every write that puts text in a shared
// locker answers 409 `sensitive_warning` with the kind, and the same call with that locker's ID in
// `confirm_sensitive` saves it. If the note went to another locker since, the answer is a warning again, and so is the question.
// fetch is wrapped once here, like daily-limit-banner.js does, so every place that saves, shares, approves, moves,
// undoes or restores asks the same question, also one that is added later. A caller only ever sees the final answer:
// saved, or a refusal in words it shows where it shows any other.

function isSensitiveWarning(data) {
  return !!data && (data.code === 'sensitive_warning' || data.error === 'sensitive_warning')
}

function sensitiveKind(kind) {
  if (kind === 'payment_card') return t('sensitive.card')
  if (kind === 'us_ssn') return t('sensitive.ssn')
  if (kind === 'iban') return t('sensitive.iban')
  if (kind === 'codice_fiscale') return t('sensitive.codiceFiscale')
  return t('sensitive.other')
}

/** The locker a write goes to: the Worker's word for it, else what the request itself named. An ID, or { id, name }. */
function sensitivePlace(data, body) {
  const place = data.team || (body && (body.team || (body.locker && body.locker.team_id))) || ''
  if (!place) return ''
  return typeof place === 'string' ? lockerName(place) : placeName(place)
}

/** One question for all of `warnings` ({ kind, place }). Names the kind and the locker, never the number. */
function askSensitive(warnings) {
  const said = (parts) => [...new Set(parts.filter(Boolean))].join(', ')
  const about = { kind: said(warnings.map((w) => sensitiveKind(w.kind))), locker: said(warnings.map((w) => w.place)) || t('sensitive.someLocker') }
  return new Promise((resolve) => {
    let yes = false
    openDangerConfirm({
      title: t('sensitive.title'),
      body: warnings.length > 1 ? t('sensitive.bodyMany', { n: warnings.length, ...about }) : t('sensitive.body', about),
      confirmLabel: t('sensitive.save'),
      tone: 'primary',
      onConfirm: (_checked, done) => {
        yes = true
        done()
        resolve(true)
      },
      // Also when another question takes its place: not asked is not a yes.
      onClose: () => {
        if (!yes) resolve(false)
      },
    })
  })
}

const _sensitiveOriginalFetch = window.fetch ? window.fetch.bind(window) : null

if (_sensitiveOriginalFetch) {
  /** `sensitive` in the options is a caller that asks once for many and wants the warning itself. */
  window.fetch = async function sensitiveAwareFetch(...args) {
    const same = orgSamePerson()
    let res = await _sensitiveOriginalFetch(...args)
    const [url, init] = args
    for (;;) {
      if (res.status !== 409 || !init || init.sensitive || typeof init.body !== 'string') return res
      let data
      let body
      try {
        data = await res.clone().json()
        body = JSON.parse(init.body)
      } catch {
        return res
      }
      // Nobody else is asked about it, or answers for the one who wrote it.
      if (!isSensitiveWarning(data) || !same()) return res
      if (!(await askSensitive([{ kind: data.kind, place: sensitivePlace(data, body) }]))) {
        // 422, as for a password: 409 means "somebody changed it" to several callers.
        return new Response(JSON.stringify({ ok: false, code: 'sensitive_declined', error: t('sensitive.declined') }), { status: 422, headers: { 'Content-Type': 'application/json' } })
      }
      const confirmed = data.team?.id
      res = await _sensitiveOriginalFetch(url, { ...init, body: JSON.stringify({ ...body, confirm_sensitive: confirmed }) })
      res.sensitiveConfirmed = confirmed
    }
  }
}
