// ── A team's webhooks ─────────────────────────────────────────────────────
//
// The part of an owner's team pane about messages that leave the brain: the
// webhooks that announce waiting memories, and the notices that could not be
// delivered. team-admin.js draws the rest of the pane and calls in here.
//
// An address is a secret. It is sent once, the field is emptied, and the Worker
// only ever says its host back. A signing key is shown once, like a token.

/** What was read for the team that is open. `hooks` is null before it was read. */
let teamNotices = { team: '', hooks: null, failures: [], failed: false }

const WEBHOOK_APPS = ['teams', 'google_chat', 'discord', 'generic']
const webhookApp = (format) => (format === 'teams' ? 'Microsoft Teams' : format === 'google_chat' ? 'Google Chat' : format === 'discord' ? 'Discord' : t('teamNotices.generic'))

/**
 * A team that reviews has something to announce, so its webhooks are read when
 * it is opened. For any other they are read when the owner asks, so opening a
 * team costs nothing more than it did.
 */
function renderTeamNotices(team) {
  const owner = ownsTeam(team)
  if (!owner) return
  if (teamNotices.team !== team.id) {
    teamNotices = { team: team.id, hooks: null, failures: [], failed: false }
    closeWebhookKey()
    for (const id of ['team-hook-name', 'team-hook-url']) document.getElementById(id).value = ''
    document.getElementById('team-hook-error').textContent = ''
    if (team.mode === 'approval') {
      loadTeamNotices(team.id)
      return
    }
  }
  drawTeamNotices()
}

async function loadTeamNotices(id) {
  drawTeamNotices(true)
  const read = (path) => projectsRequest('GET', path).catch(() => ({ ok: false, data: {} }))
  const [hooks, failures] = await Promise.all([read(`/team/webhooks?team=${encodeURIComponent(id)}`), read('/notifications/failures')])
  // Another team was opened meanwhile.
  if (teamNotices.team !== id) return
  teamNotices = {
    team: id,
    hooks: hooks.ok ? hooks.data.webhooks || [] : teamNotices.hooks,
    failures: ((failures.ok && failures.data.failures) || []).filter((f) => f.team && f.team.id === id),
    failed: !hooks.ok,
  }
  drawTeamNotices()
}

function reloadTeamNotices() {
  return loadTeamNotices(teamNotices.team)
}

function drawTeamNotices(loading = false) {
  const { hooks, failures, failed } = teamNotices
  const at = (id) => document.getElementById(id)
  at('team-hooks-note').textContent = failed ? t('teamNotices.loadFailed') : ''
  showTeamPart('team-hooks-show', !hooks && !loading)
  showTeamPart('team-hook-form', !!hooks)
  if (hooks) at('team-hooks-list').innerHTML = hooks.length ? webhookTable(hooks) : `<p class="digest-note">${escHtml(t('teamNotices.none'))}</p>`
  else at('team-hooks-list').innerHTML = loading ? `<p class="digest-note">${escHtml(t('integrations.loading'))}</p>` : ''
  if (!at('team-hook-format').innerHTML) {
    at('team-hook-format').innerHTML = WEBHOOK_APPS.map((format) => `<option value="${format}">${escHtml(webhookApp(format))}</option>`).join('')
  }
  showTeamPart('team-failures-title', failures.length > 0)
  at('team-failures').innerHTML = failures.slice(0, 10).map(failureLine).join('')
  // The line that leads here says how many there are.
  const team = teamById(teamNotices.team)
  if (team && team.id === teamPicked) renderLockerLines(team)
}

function webhookTable(hooks) {
  return `
    <table class="team-table">
      <caption class="sr-only">${escHtml(t('teamNotices.title'))}</caption>
      <thead>
        <tr>
          <th scope="col">${escHtml(t('teamNotices.colWhere'))}</th>
          <th scope="col">${escHtml(t('teamNotices.colLast'))}</th>
          <th scope="col">${escHtml(t('team.colActions'))}</th>
        </tr>
      </thead>
      <tbody>${hooks.map(webhookRow).join('')}</tbody>
    </table>`
}

function webhookRow(hook) {
  const id = escAttr(hook.id)
  const last = !hook.last
    ? t('teamNotices.neverSent')
    : `${hook.last.ok ? t('teamNotices.delivered') : t('teamNotices.notDelivered', { error: hook.last.error })} · ${relativeTime(hook.last.at)}`
  return `
    <tr class="team-row">
      <td data-label="${escAttr(t('teamNotices.colWhere'))}"><div class="team-name">${escHtml(hook.name)}</div><div class="digest-note">${escHtml(`${webhookApp(hook.format)} · ${hook.host}`)}</div></td>
      <td data-label="${escAttr(t('teamNotices.colLast'))}">${escHtml(last)}</td>
      <td data-label="${escAttr(t('team.colActions'))}">
        <button type="button" class="digest-btn" id="team-hook-test-${id}" aria-label="${escHtml(t('teamNotices.testOne', { name: hook.name }))}" data-onclick="testWebhook('${id}')">${escHtml(t('teamNotices.test'))}</button>
        <button type="button" class="digest-btn danger" id="team-hook-remove-${id}" aria-label="${escHtml(t('teamNotices.removeOne', { name: hook.name }))}" data-onclick="removeWebhook('${id}')">${escHtml(t('team.remove'))}</button>
      </td>
    </tr>`
}

function failureLine(f) {
  const channel = f.channel === 'push' ? t('teamNotices.push') : f.channel === 'email' ? t('teamNotices.email') : t('teamNotices.webhook')
  const about = f.type === 'approval_reminder' ? t('teamNotices.aboutReminder') : f.type === 'approval_result' ? t('teamNotices.aboutResult') : f.type === 'retention_set' ? t('teamNotices.aboutRetention') : f.type === 'owner_visit' ? t('teamNotices.aboutOwnerVisit') : f.type === 'leavers_on' ? t('teamNotices.aboutLeavers') : t('teamNotices.aboutRequest')
  return `<p class="digest-note team-name-note">${escHtml(`${channel}, ${about}: ${f.error} · ${relativeTime(f.created_at)}`)}</p>`
}

// ── Changes ───────────────────────────────────────────────────────────────

/** Sends one change, with the button that asked for it held down. */
async function changeWebhooks(method, path, body, held) {
  const btn = held ? document.getElementById(held) : null
  if (btn) btn.disabled = true
  try {
    const r = await projectsRequest(method, path, body)
    return { ok: r.ok && !!r.data.ok, data: r.data, error: r.data.error || t('team.actionFailed') }
  } catch {
    return { ok: false, data: {}, error: t('team.actionFailed') }
  } finally {
    if (btn) btn.disabled = false
  }
}

async function submitWebhook() {
  const at = (id) => document.getElementById(id)
  const team = teamNotices.team
  const url = (at('team-hook-url').value || '').trim()
  const error = at('team-hook-error')
  error.textContent = url ? '' : t('teamNotices.urlNeeded')
  if (!url) return
  const r = await changeWebhooks('POST', '/team/webhooks', { team, format: at('team-hook-format').value, name: (at('team-hook-name').value || '').trim(), url }, 'team-hook-add')
  if (!r.ok) {
    if (teamNotices.team === team) error.textContent = r.error
    else showToast(r.error)
    return
  }
  showToast(t('teamNotices.added'))
  if (teamNotices.team !== team) return
  at('team-hook-url').value = ''
  at('team-hook-name').value = ''
  if (r.data.signing_key) {
    at('team-hook-key-value').textContent = r.data.signing_key
    showTeamPart('team-hook-key', true)
    at('team-hook-key-title').focus()
  }
  await loadTeamNotices(team)
}

async function testWebhook(id) {
  const team = teamNotices.team
  const r = await changeWebhooks('POST', '/team/webhooks/test', { team, id }, `team-hook-test-${id}`)
  showToast(r.ok ? t('teamNotices.testSent') : t('teamNotices.testFailed', { error: r.error }))
  if (teamNotices.team !== team) return
  await loadTeamNotices(team)
  const btn = document.getElementById(`team-hook-test-${id}`)
  if (btn) btn.focus()
}

function removeWebhook(id) {
  const team = teamNotices.team
  const hook = (teamNotices.hooks || []).find((h) => h.id === id)
  if (!hook) return
  openDangerConfirm({
    title: t('teamNotices.removeTitle', { name: hook.name }),
    body: t('teamNotices.removeBody'),
    confirmLabel: t('team.remove'),
    onConfirm: async (_checked, done) => {
      const r = await changeWebhooks('DELETE', `/team/webhooks?team=${encodeURIComponent(team)}&id=${encodeURIComponent(id)}`)
      done()
      showToast(r.ok ? t('teamNotices.removed') : r.error)
      if (teamNotices.team !== team) return
      await loadTeamNotices(team)
      document.getElementById('team-hooks-title').focus()
    },
  })
}

async function copyWebhookKey() {
  try {
    await navigator.clipboard.writeText(document.getElementById('team-hook-key-value').textContent)
    showToast(t('team.copied'))
  } catch {
    showToast(t('team.actionFailed'))
  }
}

/** Also when the session ends (auth.js): it is a secret. */
function closeWebhookKey() {
  document.getElementById('team-hook-key-value').textContent = ''
  showTeamPart('team-hook-key', false)
}
