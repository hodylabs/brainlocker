// Team-edition flag for the whole dashboard: set once /health answers (see
// maybeRevealHomeLayer in home.js). Every control that names a locker (Save to,
// Move to, the filters) reads this, so somebody with only My Locker never sees any
// of it. Declared here because api.js loads before every consumer.
// null = /health has not answered (or failed), false = no shared locker is open. Display code
// reads it as falsy either way; only the capture target tells the two apart.
let TEAM_MODE = null
/** What they picked in Save to; null or '' until they do, and then their default is shown. */
let homeLayer = null

async function apiCapture(content, tags, source, workspace, project, team) {
  const res = await fetch(`${WORKER_URL}/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
    // workspace is omitted unless the user picked a layer explicitly — the
    // server's per-member/org default then decides, which is what makes admin
    // policy the quiet default rather than a hard-coded one here.
    // project files the memory under a registered project; the Worker unions the
    // project:<slug> tag in itself.
    // team only accompanies workspace "company"; the caller decides when.
    body: JSON.stringify({ content, tags, source: source || 'web-ui', ...(workspace ? { workspace } : {}), ...(project ? { project } : {}), ...(team ? { team } : {}) }),
  })
  return res.json()
}

async function apiList(n = 50, workspace, actor, tag, project, team) {
  const params = new URLSearchParams({ n: String(n) })
  // A team says the layer by itself.
  if (team) params.set('team', team)
  else if (workspace) params.set('workspace', workspace)
  // Only ever set from the shared layer's author filter (js/recent.js), so a
  // solo brain's URL stays byte-identical to what it has always sent.
  if (actor) params.set('actor', actor)
  // Server-side, not just the client-side pass in applyRecentFilters: without
  // this, a tag filter only narrows whichever `n` most-recent rows already
  // happened to be fetched, a tag with real matches outside that window read
  // as "no results" (this bit the contradictions tile, whose tag is hidden
  // from the select and so was easy to miss testing without it).
  if (tag) params.set('tag', tag)
  // A project's memories: its own tag plus any aliases it claims, expanded server-side.
  if (project) params.set('project', project)
  const res = await fetch(`${WORKER_URL}/list?${params}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
  return res.json()
}

/**
 * One request to the /projects routes, resolved to { ok, status, data }.
 *
 * Not thrown on a non-2xx: callers branch on the status (409 means the slug is
 * taken, which the create form explains rather than reports as a failure).
 * A rejected promise still means the network itself failed.
 */
async function projectsRequest(method, path, body) {
  const res = await fetch(`${WORKER_URL}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Authorization: `Bearer ${AUTH_TOKEN}` },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  let data = {}
  try {
    data = await res.json()
  } catch {}
  return { ok: res.ok, status: res.status, data, ...(res.sensitiveConfirmed ? { sensitiveConfirmed: res.sensitiveConfirmed } : {}) }
}

/**
 * Registry rows. The Projects screen wants counts and archived rows; a picker
 * wants neither, and counts cost a scan on the Worker.
 */
function apiProjects({ counts = true, includeArchived = true } = {}) {
  const params = new URLSearchParams()
  if (counts) params.set('counts', '1')
  if (includeArchived) params.set('include_archived', '1')
  const query = String(params)
  return projectsRequest('GET', query ? `/projects?${query}` : '/projects')
}

function apiProjectCreate(body) {
  return projectsRequest('POST', '/projects', body)
}

/** `workspace` is the row's layer and `team` its shared locker: the same slug can exist in several. */
function projectPath(slug, workspace, team) {
  const q = workspace ? `?workspace=${encodeURIComponent(workspace)}${team ? `&team=${encodeURIComponent(team)}` : ''}` : ''
  return `/projects/${encodeURIComponent(slug)}${q}`
}

function apiProjectPatch(slug, body, workspace, team) {
  return projectsRequest('PATCH', projectPath(slug, workspace, team), body)
}

function apiProjectDelete(slug, workspace, team) {
  return projectsRequest('DELETE', projectPath(slug, workspace, team))
}

/**
 * Move a memory to My Locker ('personal'), or to a team's locker ('company' and the team). It lives in one.
 * `sensitive`: 'tell' hands back a sensitive data warning instead of asking (sensitive-check.js), any other text
 * is the yes to it: the ID of the locker it named. Warned about another one, it asks.
 */
async function apiShare(id, workspace, team, sensitive) {
  const res = await fetch(`${WORKER_URL}/share`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
    body: JSON.stringify({ id, workspace, ...(team ? { team } : {}), ...(sensitive && sensitive !== 'tell' ? { confirm_sensitive: sensitive } : {}) }),
    ...(sensitive === 'tell' ? { sensitive } : {}),
  })
  return heldBack(await res.json(), t('legalHold.keptMove'))
}

/**
 * Ask which locker a memory moves to. For its author or an admin. `from` is
 * 'personal' or the team it is in, and `refusal` the memory's edit_refusal:
 * that team would then refuse it back as well.
 */
async function openMove(id, from, refusal) {
  const mayAsk = orgMayAsk()
  await teamsReady(true)
  if (!mayAsk()) return
  const ids = moveTargets(from)
  if (!ids.length) {
    showToast(nowhereToMove())
    return
  }
  const leaving = from === 'personal' ? t('teams.shareBody') : t('teams.moveBody', { team: teamLabel(from) })
  openDangerConfirm({
    title: t('teams.moveTitle'),
    body: `${leaving} ${from !== 'personal' && refusal ? t('teams.moveForGood') : t('teams.moveUndo')}${reviewSentence(ids)}`,
    ...lockerChoices(ids),
    onConfirm: async (_checked, done, _progress, to) => {
      await moveEntry(id, from, to, refusal)
      done()
    },
  })
}

/** Move one memory, say where it went and who can see it now, and offer the way back. */
async function moveEntry(id, from, to, refusal) {
  const team = to === 'personal' ? undefined : to
  const named = lockerName(to)
  try {
    const r = await apiShare(id, team ? 'company' : 'personal', team)
    if (!r.ok) {
      if (team && !(await stillOnTeam(team))) throw new Error(t('teams.gone', { team: named }))
      throw new Error((r.code === 'locker_closed' && r.error) || r.message || r.error || t('team.actionFailed'))
    }
    if (r.pending) {
      waitingToast(r.pending)
      if (currentTab === 'memories') loadRecent()
      return
    }
    // Already there, so there is nothing to put back; or the team it left would not take it.
    const noWayBack = r.status === 'no_change' || (from !== 'personal' && refusal)
    showToast(whoSees(to) ? t('teams.movedToast', { team: named, who: whoSees(to) }) : t('teams.movedHere', { team: named }), noWayBack ? {} : {
      action: t('team.undo'),
      onAction: async () => {
        // Checked and caught: this control's entire job is reversing a mistake,
        // so an undo that was refused or never arrived has to say so.
        try {
          // The team it left, by the server's word, not whichever the page thought.
          const back = r.fromWorkspaceId || from
          const undone = await apiShareBack(id, back)
          if (!undone.ok) throw new Error(undone.message || undone.error || t('team.actionFailed'))
          if (undone.pending) waitingToast(undone.pending)
          else if (cannotGoBack(from !== 'personal', back)) showToast(tPlural('teams.undoneToPersonal', 1))
          else showToast(t('undo.undone'))
        } catch (e) {
          showToast(e.message || t('team.actionFailed'))
          return
        }
        if (typeof refreshAll === 'function') refreshAll()
      },
    })
    if (typeof loadRecent === 'function') loadRecent()
    else if (typeof refreshAll === 'function') refreshAll()
  } catch (e) {
    showToast(e.message || t('team.actionFailed'))
  }
}
