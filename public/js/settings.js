// Settings, General (display name), Upkeep (the chore panels) and Backup (export, restore).
// settings-page.js opens the popup and calls into these.

/** The name last loaded or saved: the field is filled only while it still shows that, so typing is never overwritten. */
let profileNameShown = ''

async function loadProfileName() {
  const input = document.getElementById('profile-name')
  if (!input || !WORKER_URL || !AUTH_TOKEN) return
  try {
    const res = await fetch(`${WORKER_URL}/team/me`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    if (!res.ok) return
    const data = await res.json()
    if (data.profile && typeof renderProfileEmail === 'function') renderProfileEmail(data.profile)
    if (data.profile?.name && input.value === profileNameShown) {
      input.value = input.defaultValue = data.profile.name
      profileNameShown = data.profile.name
    }
  } catch {}
}

async function saveProfileName() {
  const input = document.getElementById('profile-name')
  const name = (input?.value || '').trim()
  if (!name) return
  try {
    const res = await fetch(`${WORKER_URL}/team/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
      body: JSON.stringify({ name }),
    })
    const data = await res.json()
    if (!res.ok || !data.ok) throw new Error(data.code === 'name_has_link' ? t('team.nameHasLink') : data.error || t('team.actionFailed'))
    profileNameShown = input.defaultValue = name
    showToast(t('team.profileSaved'))
  } catch (e) {
    showToast(e.message || t('team.actionFailed'))
  }
}

// The count, the week, the most-used tags and the sources all live on home now
// (GET /brief), so this no longer renders any of them — showing the same numbers
// in two places just meant they could disagree, which is exactly what happened
// after a delete. What is left is the chore queue.
async function loadMenuStats() {
  try {
    // For admins only, like the chores. The patterns below wait for everybody.
    const member = typeof teamIsAdmin !== 'undefined' && teamIsAdmin === false
    const data = member ? {} : await (await fetch(`${WORKER_URL}/stats`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })).json()
    vectorizeGraceMs = data.vectorize_grace_ms ?? vectorizeGraceMs
    renderDigestSection(data.digest_candidates ?? [])
    renderVectorizeSection(data.unvectorized ?? 0)
    renderClassifySection(data.unclassified ?? 0)
    await loadPatternCount()
    await loadRebuild()
  } catch {
  } finally {
    upkeepLoaded = true
    syncUpkeepGroup()
  }
}

/** Whether the chore counts have answered once: until then an empty Upkeep is not known to be empty. */
let upkeepLoaded = false
/** A restore's import is running: the Upkeep badge says so, for someone on another section. */
let upkeepRestoring = false

/** The chore panels, in the order they appear under "Upkeep". */
const UPKEEP_SECTIONS = ['patterns-section', 'digest-section', 'vectorize-section', 'rebuild-section', 'classify-section', 'restore-section']

/**
 * A heading over nothing reads as a broken screen, and a brain with no chores
 * pending is the normal case. So the group goes when every panel inside it has
 * hidden itself, and Upkeep leaves the Settings list with it, unless it is the
 * section on screen, which then says there is nothing to do.
 */
function syncUpkeepGroup() {
  const group = document.getElementById('upkeep-group')
  if (!group) return
  group.hidden = !UPKEEP_SECTIONS.some((id) => {
    const el = document.getElementById(id)
    return el && el.style.display !== 'none'
  })
  const section = document.getElementById('settings-section-upkeep')
  const nav = document.getElementById('settings-nav-upkeep')
  if (nav) nav.hidden = group.hidden && !(section && !section.hidden)
  const badge = document.getElementById('settings-badge-upkeep')
  if (badge) {
    badge.textContent = upkeepRestoring ? t('settingsPage.upkeepRestoring') : t('settingsPage.upkeepBadge')
    badge.hidden = group.hidden
  }
  const none = document.getElementById('settings-upkeep-none')
  if (none) none.hidden = !(upkeepLoaded && group.hidden)
}

/** How many compression candidates to show before the list becomes a chore wall. */
const DIGEST_VISIBLE = 4

function digestCandidateRow(c) {
  return `
      <div class="digest-candidate-row" id="digest-row-${escAttr(c.tag)}">
        <div class="digest-candidate-label">
          <span>${escHtml(c.tag)}</span>
          <span class="digest-candidate-count">${escHtml(tPlural('upkeep.digestEntries', c.count))}</span>
        </div>
        <button class="digest-btn" data-onclick="runDigest('${escAttr(c.tag)}', this)">${escHtml(t('upkeep.digestAction'))}</button>
      </div>`
}

function renderDigestSection(candidates) {
  const el = document.getElementById('digest-section')
  if (!candidates.length) {
    el.style.display = 'none'
    return
  }
  el.style.display = ''
  // Candidates arrive largest-first, and the tail is always the least worth
  // doing. Nine identical rows read as a backlog someone is failing to keep up
  // with; four read as a suggestion, with the rest one tap away.
  const shown = candidates.slice(0, DIGEST_VISIBLE)
  const rest = candidates.slice(DIGEST_VISIBLE)
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.digestLabel'))}</div>
    <p class="digest-note">${escHtml(t('upkeep.digestNote'))}</p>
    ${shown.map(digestCandidateRow).join('')}
    ${
      rest.length
        ? `<div id="digest-rest" hidden>${rest.map(digestCandidateRow).join('')}</div>
           <button class="digest-more" id="digest-more" data-onclick="showAllDigestCandidates()">${escHtml(t('upkeep.digestMore', { n: rest.length }))}</button>`
        : ''
    }
  `
}

function showAllDigestCandidates() {
  const rest = document.getElementById('digest-rest')
  const btn = document.getElementById('digest-more')
  if (rest) rest.hidden = false
  if (btn) btn.remove()
}

async function runDigest(tag, btn) {
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.working'))}`
  const row = document.getElementById('digest-row-' + tag)
  const same = orgSamePerson()
  try {
    const res = await fetch(`${WORKER_URL}/digest?tag=${encodeURIComponent(tag)}`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    })
    const data = await res.json()
    if (!same()) return
    if (data.synthesis) {
      btn.classList.remove('digest-btn--loading')
      btn.innerHTML = `<i class="ti ti-check"></i> ${escHtml(t('upkeep.done'))}`
      btn.style.color = 'var(--good)'
      setTimeout(() => {
        row.innerHTML = `<div class="digest-result"><strong>${escHtml(tag)}:</strong> ${escHtml(data.synthesis)}<div class="digest-result-meta"><i class="ti ti-lock"></i> ${escHtml(tPlural('upkeep.digestPreserved', data.source_count))}</div>${digestLeftOut(data) ? `<p class="digest-note">${escHtml(digestLeftOut(data))}</p>` : ''}</div>`
      }, 700)
    } else {
      btn.classList.remove('digest-btn--loading')
      btn.innerHTML = '<i class="ti ti-alert-triangle"></i> ' + escHtml([refusedWords(data.code, data.error) || t('upkeep.digestFailed'), digestLeftOut(data)].filter(Boolean).join(' '))
      btn.style.color = 'var(--danger)'
      setTimeout(() => {
        btn.disabled = false
        btn.innerHTML = escHtml(t('upkeep.digestAction'))
        btn.style.color = ''
      }, 3000)
    }
  } catch {
    if (!same()) return
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-wifi-off"></i> ${escHtml(t('upkeep.requestFailed'))}`
    btn.style.color = 'var(--danger)'
    setTimeout(() => {
      btn.disabled = false
      btn.innerHTML = escHtml(t('upkeep.digestAction'))
      btn.style.color = ''
    }, 3000)
  }
}

function renderVectorizeSection(count) {
  const el = document.getElementById('vectorize-section')
  if (!count) {
    el.style.display = 'none'
    return
  }
  el.style.display = ''
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.vectorizeLabel'))}</div>
    <p class="digest-note">${escHtml(tPlural('upkeep.vectorizeNote', count))} ${escHtml(t('upkeep.vectorizeFull'))} <a href="/help/ai-limit-and-costs#when-the-search-index-is-full" target="_blank" rel="noopener">${escHtml(t('upkeep.vectorizeFullHelp'))}</a></p>
    <button class="digest-btn" id="vectorize-btn" data-onclick="runVectorize(this)">${escHtml(t('upkeep.vectorizeAction'))}</button>
  `
}

/** The daily AI limit stopped a batch: what is left stays queued, so say when to come back instead of "done". */
function showUpkeepPaused(btn, resetsAt, action) {
  btn.classList.remove('digest-btn--loading')
  btn.disabled = false
  btn.textContent = action
  showToast(t('aiUsage.paused', { time: formatDateUI(resetsAt, { hour: 'numeric', minute: '2-digit' }) }))
  // Part of the batch may be done: read the counts again.
  return loadMenuStats()
}

/** Index now ended with memories still waiting: say why, instead of "done". */
function indexingLeftText(done, left, refused) {
  const n = left.toLocaleString(localeTag())
  return refused
    ? tPlural('upkeep.vectorizeRefused', left, { n })
    : t('upkeep.vectorizeLeft', { done: done.toLocaleString(localeTag()), n })
}

async function runVectorize(btn) {
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.working'))}`
  const same = orgSamePerson()
  try {
    let remaining = 1
    let totalProcessed = 0
    let refused = false
    while (remaining > 0) {
      const res = await fetch(`${WORKER_URL}/vectorize-pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
      if (!res.ok) throw new Error(t('auth.serverError', { status: res.status }))
      const data = await res.json()
      if (!same()) return
      remaining = data.remaining ?? 0
      totalProcessed += data.processed ?? 0
      if (data.paused) return showUpkeepPaused(btn, data.resets_at, t('upkeep.vectorizeAction'))
      refused = !!data.index_refused
      if ((data.processed ?? 0) === 0 && remaining > 0) break
    }
    btn.classList.remove('digest-btn--loading')
    if (remaining > 0) {
      btn.disabled = false
      btn.textContent = t('upkeep.vectorizeAction')
      showToast(indexingLeftText(totalProcessed, remaining, refused))
      await loadMenuStats()
      if (totalProcessed) refreshAll()
      return
    }
    btn.innerHTML = `<i class="ti ti-check"></i> ${escHtml(tPlural('upkeep.vectorizeDone', totalProcessed, { n: totalProcessed }))}`
    btn.style.color = 'var(--good)'
    await loadMenuStats()
    refreshAll()
  } catch {
    if (!same()) return
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-wifi-off"></i> ${escHtml(t('upkeep.requestFailed'))}`
    btn.style.color = 'var(--danger)'
    setTimeout(() => {
      btn.disabled = false
      btn.innerHTML = escHtml(t('upkeep.vectorizeAction'))
      btn.style.color = ''
    }, 3000)
  }
}

/** Rebuilding search runs in this window: a status read in between must not draw over its progress. */
let rebuildRunning = false
/** Why the last run in this window stopped: { reason, id, hidden }. */
let rebuildStop = null

/** Asks whether the owner can open the memory it stopped at. If not, its ID is all this page ever gets. */
async function findRebuildStop({ stalledReason, failedId }) {
  if (stalledReason === 'budget' || !failedId) return { reason: stalledReason }
  const res = await fetch(`${WORKER_URL}/entry?id=${encodeURIComponent(failedId)}`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }).catch(() => null)
  return { reason: stalledReason, id: failedId, hidden: res?.status === 404 }
}

function rebuildStopHtml() {
  if (!rebuildStop) return ''
  const { reason, id, hidden } = rebuildStop
  const text = reason === 'budget' ? t('upkeep.rebuildPaused') : !id ? t('upkeep.rebuildFailed') : hidden ? t('upkeep.rebuildStoppedHidden', { id }) : t('upkeep.rebuildStoppedAt')
  const open = id && !hidden ? `<button class="digest-btn" type="button" data-id="${escAttr(id)}" data-onclick="openRebuildStop(this.dataset.id)">${escHtml(t('upkeep.rebuildOpenMemory'))}</button>` : ''
  return `<p class="digest-note" id="rebuild-stop">${escHtml(text)}</p>${open}`
}

function openRebuildStop(id) {
  closeSettings({ restoreFocus: false })
  return openValidityLink(id)
}

/** Only the owner is offered it, and only when it is needed. What was done so far comes from the server, so a reload loses nothing. */
async function loadRebuild() {
  if (rebuildRunning || typeof settingsStatusLoaded === 'undefined') return
  const el = document.getElementById('rebuild-section')
  await settingsStatusLoaded
  let data = null
  if (settingsIsOwner()) {
    const res = await fetch(`${WORKER_URL}/migration/status`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } }).catch(() => null)
    data = res && res.ok ? await res.json() : null
  }
  if (rebuildRunning) return
  el.style.display = data && data.needed ? '' : 'none'
  if (!data || !data.needed) return
  const going = data.needed === 'continue'
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.rebuildLabel'))}</div>
    <p class="digest-note">${escHtml(t('upkeep.rebuildNote'))}</p>
    <p class="digest-note" id="rebuild-progress" role="status">${going ? escHtml(t('upkeep.rebuildProgress', { done: data.state.processed, total: Math.max(data.state.totalAtStart, data.state.processed) })) : ''}</p>
    ${rebuildStopHtml()}
    <button class="digest-btn" id="rebuild-btn" type="button" data-onclick="runRebuild(this)">${escHtml(going || rebuildStop ? t('upkeep.rebuildContinue') : t('upkeep.rebuildAction'))}</button>
  `
}

async function runRebuild(btn) {
  if (rebuildRunning) return
  rebuildRunning = true
  rebuildStop = null
  const label = btn.innerHTML
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.working'))}`
  let message = t('upkeep.requestFailed')
  const same = orgSamePerson()
  try {
    for (let start = true; ; start = false) {
      const res = await fetch(`${WORKER_URL}/migration/reembed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${AUTH_TOKEN}` },
        body: JSON.stringify({ start }),
      })
      if (!same()) break
      // 409: somebody finished it in another window, or has just started it there.
      if (res.status === 409) { message = (await res.json()).running ? t('upkeep.rebuildRunning') : ''; break }
      if (!res.ok) break
      const data = await res.json()
      if (!same()) break
      document.getElementById('rebuild-progress').textContent = t('upkeep.rebuildProgress', { done: data.total - data.remaining, total: data.total })
      if (data.done) { message = t('upkeep.rebuildDone'); break }
      if (data.stalled) { rebuildStop = await findRebuildStop(data); message = data.stalledReason === 'budget' ? t('upkeep.rebuildPaused') : t('upkeep.rebuildFailed'); break }
    }
  } catch {}
  rebuildRunning = false
  if (!same()) {
    rebuildStop = null
    return
  }
  // The section is drawn again below, unless that request fails too.
  btn.disabled = false
  btn.classList.remove('digest-btn--loading')
  btn.innerHTML = label
  if (message) showToast(message)
  await loadMenuStats()
}

function renderClassifySection(count) {
  const el = document.getElementById('classify-section')
  if (!count) { el.style.display = 'none'; return }
  el.style.display = ''
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.classifyLabel'))}</div>
    <p class="digest-note">${escHtml(tPlural('upkeep.classifyNote', count))}</p>
    <button class="digest-btn" id="classify-btn" data-onclick="runClassify(this)">${escHtml(t('upkeep.classifyAction'))}</button>
  `
}

async function runClassify(btn) {
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.working'))}`
  const same = orgSamePerson()
  try {
    let remaining = 1
    let prevRemaining = Infinity
    let totalProcessed = 0
    while (remaining > 0) {
      const res = await fetch(`${WORKER_URL}/classify-pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
      })
      if (!res.ok) throw new Error(t('auth.serverError', { status: res.status }))
      const data = await res.json()
      if (!same()) return
      remaining = data.remaining ?? 0
      totalProcessed += data.processed ?? 0
      if (data.paused) return showUpkeepPaused(btn, data.resets_at, t('upkeep.classifyAction'))
      if (remaining >= prevRemaining) break
      prevRemaining = remaining
    }
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-check"></i> ${escHtml(tPlural('upkeep.classifyDone', totalProcessed, { n: totalProcessed }))}`
    btn.style.color = 'var(--good)'
    await loadMenuStats()
    refreshAll()
  } catch {
    if (!same()) return
    btn.classList.remove('digest-btn--loading')
    btn.innerHTML = `<i class="ti ti-wifi-off"></i> ${escHtml(t('upkeep.requestFailed'))}`
    btn.style.color = 'var(--danger)'
    setTimeout(() => {
      btn.disabled = false
      btn.innerHTML = escHtml(t('upkeep.classifyAction'))
      btn.style.color = ''
    }, 3000)
  }
}

// ---- Restore from backup -------------------------------------------------
//
// The counterpart to "Back up as JSON", and a two-stage flow by design. Stage
// one walks POST /import's cursor — one call per page, because a whole restore
// in one request would blow the D1 free plan's per-invocation query budget, and
// a 5,000-entry file is ~125 sequential calls nobody should run by hand. Stage
// two matters just as much: imported entries carry no embeddings, so recall
// cannot see them until they are indexed. A restore that ends before search
// works would look complete and be broken — so the flow carries the user
// straight into "Make searchable", which spends Workers AI quota only when
// they choose to.

/**
 * Walk the /import cursor until entries, edges, projects and skills are all exhausted.
 *
 * Split from the DOM so the paging protocol is testable: `post` is
 * `(query) => Promise<summary>`, `onProgress` gets running totals per page.
 * Re-running after a failure is safe — the server skips existing ids — which
 * is why this throws on error and lets the caller offer a retry.
 */
async function runImportLoop(payload, post, onProgress) {
  const totals = { imported: 0, skipped: 0, failed: 0, too_large: 0, skipped_credential: 0, projects_skipped_credential: 0, edges_imported: 0, edges_skipped: 0, edges_failed: 0, projects_imported: 0, projects_skipped: 0, projects_failed: 0, skills_imported: 0, skills_present: 0, skills_failed: 0, skills_skipped_credential: 0, skills_unpublished: 0, skills_name_taken: 0, skills_drafts_full: 0, skill_versions_left_out: 0, skills_need_sign_in: 0, redirected: 0 }
  let offset = 0
  let edgeOffset = 0
  let projectOffset = 0
  let skillOffset = 0
  const totalEntries = (payload.entries || []).length
  const totalEdges = (payload.edges || []).length
  const totalProjects = (payload.projects || []).length
  const totalSkills = (payload.skills || []).length

  for (;;) {
    const data = await post(`offset=${offset}&edge_offset=${edgeOffset}&project_offset=${projectOffset}${totalSkills ? `&skill_offset=${skillOffset}` : ''}`)
    totals.imported += data.imported || 0
    totals.skipped += data.skipped || 0
    totals.failed += data.failed || 0
    totals.too_large += data.too_large || 0
    totals.skipped_credential += data.skipped_credential || 0
    totals.projects_skipped_credential += data.projects_skipped_credential || 0
    totals.edges_imported += data.edges_imported || 0
    totals.edges_skipped += data.edges_skipped || 0
    totals.edges_failed += data.edges_failed || 0
    totals.projects_imported += data.projects_imported || 0
    totals.projects_skipped += data.projects_skipped || 0
    totals.projects_failed += data.projects_failed || 0
    for (const k of ['skills_imported', 'skills_present', 'skills_failed', 'skills_skipped_credential', 'skills_unpublished', 'skills_name_taken', 'skills_drafts_full', 'skill_versions_left_out', 'skills_need_sign_in']) totals[k] += data[k] || 0
    // Card, account and ID numbers: saved with a warning, or left out, by the owner's setting.
    for (const what of ['skipped_sensitive', 'saved_sensitive']) {
      const n = (data[what] || 0) + (data[`projects_${what}`] || 0) + (data[`skills_${what}`] || 0)
      if (n) totals[what] = (totals[what] || 0) + n
    }
    // Also in `skipped`, but not already present.
    if (data.skipped_sensitive) totals.entries_skipped_sensitive = (totals.entries_skipped_sensitive || 0) + data.skipped_sensitive
    totals.redirected += data.redirected_to_personal || 0

    // Apply the fallback BEFORE the stall check: a pre-cursor Worker echoes no
    // next_offset at all, and comparing against undefined would wave it through
    // into an infinite loop — the exact case the check exists for.
    const nextOffset = data.next_offset ?? offset
    const nextEdgeOffset = data.next_edge_offset ?? edgeOffset
    // A Worker from before projects or skills echoes neither field, so it never blocks the walk.
    const nextProjectOffset = data.next_project_offset ?? projectOffset
    const nextSkillOffset = data.next_skill_offset ?? skillOffset
    const stalled = nextOffset === offset && nextEdgeOffset === edgeOffset && nextProjectOffset === projectOffset && nextSkillOffset === skillOffset
    offset = nextOffset
    edgeOffset = nextEdgeOffset
    projectOffset = nextProjectOffset
    skillOffset = nextSkillOffset
    const total = totalEntries + totalEdges + totalProjects + totalSkills
    if (onProgress) onProgress({ done: Math.min(offset + edgeOffset + projectOffset + skillOffset, total), total, totals })

    if ((data.remaining_entries || 0) === 0 && (data.remaining_edges || 0) === 0 && (data.remaining_projects || 0) === 0 && (data.remaining_skills || 0) === 0) return totals
    if (stalled) throw new Error(t('upkeep.importStalled'))
  }
}

// Revealing the panel has to reveal the group above it, or a restore in progress
// renders under a heading that is still hidden.
function restoreSection() {
  const el = document.getElementById('restore-section')
  el.style.display = ''
  syncUpkeepGroup()
  return el
}

function renderRestoreProgress(label, done, total) {
  const el = restoreSection()
  el.style.display = ''
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.restoreLabel'))}</div>
    <p class="digest-note">${label}</p>
    <button class="digest-btn digest-btn--loading" disabled><i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.restoreOf', { done: done.toLocaleString(localeTag()), total: total.toLocaleString(localeTag()) }))}</button>
  `
}

function renderRestoreFailure(message) {
  const el = restoreSection()
  el.style.display = ''
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.restoreLabel'))}</div>
    <p class="digest-note">${message} ${escHtml(t('upkeep.restoreFailureTail'))}</p>
    <button class="digest-btn" data-onclick="restoreFromBackup()">${escHtml(t('upkeep.restoreTryAgain'))}</button>
  `
}

function renderRestoreDone(totals) {
  const el = restoreSection()
  const parts = [tPlural('upkeep.restoreSummaryRestored', totals.imported, { n: totals.imported.toLocaleString(localeTag()) })]
  if (totals.edges_imported) parts.push(tPlural('upkeep.restoreSummaryConnections', totals.edges_imported, { n: totals.edges_imported.toLocaleString(localeTag()) }))
  if (totals.skills_imported) parts.push(tPlural('upkeep.restoreSkills', totals.skills_imported, { n: totals.skills_imported.toLocaleString(localeTag()) }))
  // Rows skipped for holding a credential are not "already present": they get their own line below.
  const present = totals.skipped - totals.skipped_credential - (totals.entries_skipped_sensitive || 0)
  if (present > 0) parts.push(tPlural('upkeep.restoreSummaryPresent', present, { n: present.toLocaleString(localeTag()) }))
  const failures = totals.failed + totals.edges_failed + totals.projects_failed + (totals.skills_failed || 0)
  const failNote = failures
    ? ` ${tPlural('upkeep.restoreFailNote', failures, { n: failures.toLocaleString(localeTag()) })}`
    : ''
  const tooLargeNote = totals.too_large
    ? ` ${tPlural('upkeep.importTooLarge', totals.too_large, { n: totals.too_large.toLocaleString(localeTag()) })}`
    : ''
  // Memories, projects and skills alike: all were left out of the restore for holding a password or key.
  const credentialSkipped = totals.skipped_credential + totals.projects_skipped_credential + (totals.skills_skipped_credential || 0)
  const credentialNote = credentialSkipped
    ? ` ${tPlural('upkeep.importCredential', credentialSkipped, { n: credentialSkipped.toLocaleString(localeTag()) })}`
    : ''
  const redirectedNote = totals.redirected ? ` ${tPlural('upkeep.restoreRedirected', totals.redirected, { n: totals.redirected.toLocaleString(localeTag()) })}` : ''
  const n = (count) => ({ n: count.toLocaleString(localeTag()) })
  const sensitiveNote = ['skipped', 'saved'].map((what) => {
    const count = totals[`${what}_sensitive`]
    return count ? ` ${what === 'saved' ? tPlural('sensitive.saved', count, n(count)) : tPlural('sensitive.skipped', count, n(count))}` : ''
  }).join('')
  const skillNotes = [
    totals.skills_unpublished ? ` ${tPlural('upkeep.restoreSkillsUnpublished', totals.skills_unpublished, n(totals.skills_unpublished))}` : '',
    totals.skill_versions_left_out ? ` ${tPlural('upkeep.restoreSkillVersionsLeftOut', totals.skill_versions_left_out, n(totals.skill_versions_left_out))}` : '',
    totals.skills_name_taken ? ` ${tPlural('upkeep.restoreSkillsNameTaken', totals.skills_name_taken, n(totals.skills_name_taken))}` : '',
    totals.skills_drafts_full ? ` ${tPlural('upkeep.restoreSkillsDraftsFull', totals.skills_drafts_full, n(totals.skills_drafts_full))}` : '',
    totals.skills_need_sign_in ? ` ${tPlural('upkeep.restoreSkillsSignIn', totals.skills_need_sign_in, n(totals.skills_need_sign_in))}` : '',
  ].join('')
  const needsIndexing = totals.imported > 0
  el.style.display = ''
  el.innerHTML = `
    <div class="digest-section-label">${escHtml(t('upkeep.restoreLabel'))}</div>
    <p class="digest-note"><i class="ti ti-check"></i> ${escHtml(parts.join(' · '))}.${escHtml(failNote)}${escHtml(tooLargeNote)}${escHtml(credentialNote)}${escHtml(sensitiveNote)}${escHtml(redirectedNote)}${escHtml(skillNotes)}${
      needsIndexing ? ` ${escHtml(t('upkeep.restoreNeedsIndex'))}` : ''
    }</p>
    ${needsIndexing ? `<button class="digest-btn" data-onclick="indexRestored(this)">${escHtml(t('upkeep.restoreMakeSearchable'))}</button>` : ''}
  `
}

/** Stage two: the same /vectorize-pending loop the "Not indexed" section runs,
 * kept inside the restore flow so finishing doesn't require finding another
 * button elsewhere in Settings. */
async function indexRestored(btn) {
  btn.disabled = true
  btn.classList.add('digest-btn--loading')
  btn.innerHTML = `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.restoreIndexing'))}`
  const same = orgSamePerson()
  try {
    let remaining = 1
    let totalProcessed = 0
    let last = {}
    while (remaining > 0) {
      const res = await fetch(`${WORKER_URL}/vectorize-pending`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
      })
      if (!res.ok) throw new Error(t('auth.serverError', { status: res.status }))
      const data = await res.json()
      if (!same()) return
      last = data
      remaining = data.remaining ?? 0
      totalProcessed += data.processed ?? 0
      btn.innerHTML = remaining
        ? `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.restoreIndexingProgress', { done: totalProcessed.toLocaleString(localeTag()), remaining: remaining.toLocaleString(localeTag()) }))}`
        : `<i class="ti ti-loader-2"></i> ${escHtml(t('upkeep.restoreIndexingDoneOnly', { done: totalProcessed.toLocaleString(localeTag()) }))}`
      if ((data.processed ?? 0) === 0 && remaining > 0) break
    }
    btn.classList.remove('digest-btn--loading')
    if (remaining > 0) {
      btn.disabled = false
      btn.innerHTML = escHtml(
        last.paused
          ? t('upkeep.restoreQuotaLeft', { n: remaining.toLocaleString(localeTag()) })
          : indexingLeftText(totalProcessed, remaining, last.index_refused),
      )
    } else {
      btn.innerHTML = `<i class="ti ti-check"></i> ${escHtml(t('upkeep.restoreAllSearchable'))}`
      btn.style.color = 'var(--good)'
    }
    await loadMenuStats()
    refreshAll()
  } catch {
    if (!same()) return
    btn.classList.remove('digest-btn--loading')
    btn.disabled = false
    btn.innerHTML = `<i class="ti ti-wifi-off"></i> ${escHtml(t('upkeep.restoreIndexFailed'))}`
    btn.style.color = 'var(--danger)'
    btn.onclick = () => indexRestored(btn)
  }
}

function pickBackupFile() {
  return new Promise((resolveFile) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.json,application/json,.enc'
    // A cancelled picker fires no event; the unresolved promise is harmless.
    input.onchange = () => resolveFile(input.files && input.files[0] ? input.files[0] : null)
    input.click()
  })
}

/** "12 memories", "1 project", or both. */
function restoreCount({ memories, projects, skills }) {
  const say = []
  if (memories || !(projects || skills)) say.push(tPlural('lockers.memories', memories, { n: memories.toLocaleString(localeTag()) }))
  if (projects) say.push(tPlural('upkeep.restoreProjects', projects, { n: projects.toLocaleString(localeTag()) }))
  if (skills) say.push(tPlural('upkeep.restoreSkills', skills, { n: skills.toLocaleString(localeTag()) }))
  return say.join(', ')
}

/**
 * Where each locker's rows in a backup go, and the words that say so. The file is untrusted: its locker IDs only
 * choose among the lockers GET /lockers gives this person, its names only label the ones they do not have, and its
 * own team_map is never used. Every ID in it gets an answer, so the Worker does what was shown or refuses.
 */
function planRestore(payload) {
  const rows = new Map()
  const count = (list, what) => {
    for (const row of Array.isArray(list) ? list : []) {
      const id = row && typeof row.workspace_id === 'string' ? row.workspace_id : undefined
      if (!rows.has(id)) rows.set(id, { memories: 0, projects: 0, skills: 0 })
      rows.get(id)[what] += 1
    }
  }
  count(payload.entries, 'memories')
  count(payload.projects, 'projects')
  count(payload.skills, 'skills')
  const listed = Array.isArray(payload.teams)
  // On one line: a name with line breaks in it could write lines of its own into the question.
  const label = (name) => (typeof name === 'string' ? name.replace(/[\p{C}\s]+/gu, ' ').trim().slice(0, 60) : '')
  const named = new Map((listed ? payload.teams : []).filter((x) => x && typeof x.id === 'string').map((x) => [x.id, label(x.name)]))

  const teamMap = new Map()
  const mine = { memories: 0, projects: 0, skills: 0 }
  const back = []
  const kept = []
  let unmarked = 0
  for (const [id, n] of rows) {
    const locker = id === undefined || id === 'personal' ? undefined : lockerById(id)
    const line = `${locker ? teamLabel(id) || locker.name : named.get(id) || t('upkeep.restoreUnnamed')}: ${restoreCount(n)}.`
    if (locker && locker.open && locker.canAdd === 'yes') {
      teamMap.set(id, id)
      back.push(line)
      continue
    }
    if (id !== undefined) teamMap.set(id, 'personal')
    mine.memories += n.memories
    mine.projects += n.projects
    mine.skills += n.skills
    // One reason for "gone" and "not on it": the Worker does not tell anyone which lockers exist without them.
    let why = ''
    if (!locker) why = named.has(id) ? t('upkeep.restoreWhyGone') : ''
    else if (!locker.open) why = t('upkeep.restoreWhyClosed')
    else why = locker.canAdd === 'approval' ? t('upkeep.restoreWhyApproval') : t('upkeep.restoreWhyRole')
    if (why) kept.push(`${line} ${why}`)
    else if (id === undefined || !listed) unmarked += n.memories
  }
  const links = Array.isArray(payload.edges) ? payload.edges.length : 0
  if (mine.memories || mine.projects || mine.skills || !back.length) back.unshift(`${t('lockers.mine')}: ${restoreCount(mine)}.`)
  const body = [
    ...back,
    ...(kept.length ? ['', t('upkeep.restoreKept'), ...kept] : []),
    ...(links ? ['', tPlural('upkeep.restoreLinks', links, { n: links.toLocaleString(localeTag()) })] : []),
    ...(unmarked ? ['', tPlural('upkeep.restoreUnmarked', unmarked, { n: unmarked.toLocaleString(localeTag()) })] : []),
    '',
    t('upkeep.restorePresentStay'),
  ].join('\n')
  return { teamMap: Object.fromEntries(teamMap), body }
}

/** Shows where everything goes, and `from` where it comes from. Resolves to the map to send, or null when they cancel. */
function askRestore(payload, from) {
  return new Promise((resolve) => {
    const { teamMap, body } = planRestore(payload)
    let agreed = false
    openDangerConfirm({
      title: t('upkeep.restoreAskTitle'),
      body: from ? `${from}\n\n${body}` : body,
      confirmLabel: t('history.restoreConfirm'),
      tone: 'primary',
      onConfirm: (_checked, done) => {
        agreed = true
        done()
        resolve(teamMap)
      },
      onClose: () => {
        if (!agreed) resolve(null)
      },
    })
  })
}

async function restoreFromBackup() {
  const same = orgSamePerson()
  const file = await pickBackupFile()
  if (!file || !same()) return
  // The button is in Backup; the progress and the result are in Upkeep, so that is shown.
  const showUpkeep = () => {
    if (typeof showSettingsSection === 'function') showSettingsSection('upkeep')
  }

  let payload
  let from
  try {
    const read = await readBackupFile(file)
    if (!read || !same()) return
    if (read.problem) {
      showUpkeep()
      renderRestoreFailure(escHtml(read.problem))
      return
    }
    from = read.from
    payload = JSON.parse(read.text)
  } catch {
    showUpkeep()
    renderRestoreFailure(t('upkeep.restoreInvalidJson', { filename: `<strong>${escHtml(file.name)}</strong>` }))
    return
  }
  if (!payload || !Array.isArray(payload.entries)) {
    showUpkeep()
    renderRestoreFailure(t('upkeep.restoreNotBackup', { filename: `<strong>${escHtml(file.name)}</strong>` }))
    return
  }

  // Read again now: a locker may have closed since the page was opened. Not known means not started.
  const lockersRead = await atMost(loadTeams())
  if (!same()) return
  if (!lockersRead || !lockers) {
    showUpkeep()
    renderRestoreFailure(escHtml(t('upkeep.restoreLockersUnread')))
    return
  }
  const teamMap = await askRestore(payload, from)
  if (!teamMap || !same()) return
  showUpkeep()
  const body = JSON.stringify({ ...payload, team_map: teamMap })

  const total = payload.entries.length + (payload.edges || []).length + (payload.projects || []).length + (payload.skills || []).length
  upkeepRestoring = true
  renderRestoreProgress(t('upkeep.restoreProgress', { filename: `<strong>${escHtml(file.name)}</strong>` }), 0, total)
  try {
    const totals = await runImportLoop(
      payload,
      async (query) => {
        // The next part would go into the lockers of whoever is here now.
        if (!same()) throw new Error()
        const res = await fetch(`${WORKER_URL}/import?restore_teams=1&${query}`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${AUTH_TOKEN}`, 'Content-Type': 'application/json' },
          body,
        })
        if (!res.ok) throw new Error(t('auth.serverError', { status: res.status }))
        return res.json()
      },
      ({ done }) => same() && renderRestoreProgress(t('upkeep.restoreProgress', { filename: `<strong>${escHtml(file.name)}</strong>` }), done, total),
    )
    upkeepRestoring = false
    if (!same()) return
    renderRestoreDone(totals)
    await loadMenuStats()
    refreshAll()
  } catch (e) {
    upkeepRestoring = false
    if (same()) renderRestoreFailure(t('upkeep.restoreStopped'))
  }
}

async function exportMemories(format) {
  const same = orgSamePerson()
  try {
    // /export returns everything — entries AND edges — in one shot; /list caps
    // at 100 rows, which used to silently truncate bigger brains
    const res = await fetch(`${WORKER_URL}/export`, { headers: { Authorization: `Bearer ${AUTH_TOKEN}` } })
    if (!res.ok) throw new Error(t('auth.serverError', { status: res.status }))
    const data = await res.json()
    if (!same()) return
    const entries = data.entries || []
    const edges = data.edges || []

    let content, filename, mime
    const ts = new Date().toISOString().slice(0, 10)

    if (format === 'json') {
      content = JSON.stringify(data, null, 2)
      filename = `brainlocker-export-${ts}.json`
      mime = 'application/json'
    } else {
      const lines = [t('menu.exportMdTitle'), t('menu.exportMdExported', { date: ts }), '']
      entries.forEach((e, i) => {
        const tags = e.tags || []
        const date = formatDateUI(e.created_at, { year: 'numeric', month: 'short', day: 'numeric' })
        lines.push(t('menu.exportMdMemory', { n: i + 1 }))
        lines.push(t('menu.exportMdDate', { date }))
        if (tags.length) lines.push(t('menu.exportMdTags', { tags: tags.join(', ') }))
        if (e.source) lines.push(t('menu.exportMdSource', { source: e.source }))
        lines.push('')
        lines.push(e.content)
        lines.push('')
        lines.push('---')
        lines.push('')
      })
      if (edges.length) {
        const labelById = new Map(entries.map((e) => [e.id, (e.content || '').slice(0, 60)]))
        lines.push(t('menu.exportMdRelationships'))
        lines.push('')
        edges.forEach((e) => {
          const src = labelById.get(e.source_id) || e.source_id
          const tgt = labelById.get(e.target_id) || e.target_id
          lines.push(`- [${e.type}] ${src} -> ${tgt} (${e.weight})`)
        })
        lines.push('')
      }
      content = lines.join('\n')
      filename = `brainlocker-export-${ts}.md`
      mime = 'text/markdown'
    }

    // The one downloader (public/utils.js), shared with the activity CSV
    // export. Same content, same filename, same mime as when those five lines
    // lived here — the BOM branch inside it is for text/csv only.
    downloadTextFile(document, content, filename, mime)
    const left = data.skill_versions_left_out
    if (format === 'json' && left) showToast(tPlural('menu.exportSkillsLeftOut', left, { n: left.toLocaleString(localeTag()) }), { duration: 15000 })
  } catch (e) {
    if (same()) showToast(t('menu.exportFailed', { message: e.message }))
  }
}
