// Settings > Sign-in: the AI apps this person connected, and disconnecting one. Their own only; the Worker decides
// (src/oauth/connected-apps.ts). An app chooses its own name, so it is only ever shown as text, beside where it leads.

/** undefined: not read yet. null: it failed, or a token is asking. */
let aiApps
let aiAppLoads = 0

async function readAiApps() {
  const apps = []
  let after = ''
  do {
    const res = await fetch(`${WORKER_URL}/sign-in/apps?after=${encodeURIComponent(after)}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'X-SB-Session': '1' } })
    if (res.status === 401) sessionEnded('')
    const data = await res.json().catch(() => null)
    if (!res.ok || !data || !Array.isArray(data.apps)) return null
    apps.push(...data.apps)
    after = data.next
  } while (after)
  return apps.sort((a, b) => b.connectedAt - a.connectedAt)
}

async function loadAiApps() {
  const block = document.getElementById('settings-ai-apps')
  if (!block) return
  block.hidden = !passkeysAreHere()
  if (block.hidden) return
  const load = ++aiAppLoads
  // Someone here with a token is told to sign in: anything holding that token could ask the same.
  const apps = AUTH_TOKEN === SESSION_AUTH ? await readAiApps().catch(() => null) : null
  if (load !== aiAppLoads) return
  aiApps = apps
  document.getElementById('settings-ai-apps-list').innerHTML = (aiApps || []).map(aiAppRow).join('')
  const note = document.getElementById('settings-ai-apps-note')
  note.textContent = AUTH_TOKEN !== SESSION_AUTH ? t('aiApps.signInFirst') : !aiApps ? t('aiApps.listFailed') : aiApps.length ? '' : t('aiApps.none')
  note.hidden = !note.textContent
  if (typeof renderOrgLists === 'function') renderOrgLists()
}

/** The line in the list of Sign-in (organization.js). */
function aiAppsLineState() {
  if (aiApps === null && AUTH_TOKEN === SESSION_AUTH) return [t('organization.stateUnread'), true]
  return [aiApps ? String(aiApps.length) : '']
}

const aiAppName = (app) => app.name || t('aiApps.noName')
const aiAppLeadsTo = (app) => (app.site ? t('aiApps.leadsTo', { site: app.site }) : app.device ? t('aiApps.onDevice', { scheme: app.device }) : t('aiApps.leadsNowhere'))

function aiAppRow(app) {
  const how = {
    passkey: app.passkey ? t('aiApps.byPasskeyNamed', { name: app.passkey }) : t('aiApps.byPasskey'),
    email: t('aiApps.byEmail'),
    sso: t('aiApps.bySso'),
    google: t('aiApps.byGoogle'),
    token: t('aiApps.byToken'),
    setup_password: t('aiApps.bySetupPassword'),
  }[app.approvedWith]
  const about = [
    aiAppLeadsTo(app),
    t('aiApps.connected', { date: formatDateUI(app.connectedAt, { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) }),
    how,
  ].filter(Boolean).join(' · ')
  return `<div class="team-open-row passkey-row">
    <i class="ti ti-plug"></i>
    <div class="passkey-about"><div class="team-name">${escHtml(aiAppName(app))}</div><div class="team-sub">${escHtml(about)}</div></div>
    <button class="digest-btn danger" type="button" aria-label="${escHtml(`${t('aiApps.disconnect')}: ${aiAppName(app)}, ${aiAppLeadsTo(app)}`)}" data-onclick="askDisconnectAiApp('${escAttr(app.id)}')">${escHtml(t('aiApps.disconnect'))}</button>
  </div>`
}

/** Also for a child's app (family.js). `mayReturn`: it is disconnected, but that could not be saved. */
function showAiAppDisconnected(done) {
  if (done.mayReturn) showToast(t('aiApps.mayReturn'), { duration: 30000 })
  else showToast(t('aiApps.done'))
}

function askDisconnectAiApp(id) {
  const app = (aiApps || []).find((a) => a.id === id)
  if (!app) return
  openDangerConfirm({
    title: t('aiApps.askTitle'),
    body: t('aiApps.askBody', { name: aiAppName(app), where: aiAppLeadsTo(app) }),
    confirmLabel: t('aiApps.disconnect'),
    onConfirm: async (_checked, done) => {
      try {
        showAiAppDisconnected(await passkeyPost('/sign-in/apps/disconnect', { id }))
      } catch {
        showToast(t('aiApps.failed'))
      }
      await loadAiApps()
      done()
    },
  })
}
