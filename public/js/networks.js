// Settings > Security > Allowed networks (/networks): from which addresses people may use this Brain Locker. The page is
// one of ORG_PAGES in organization.js. What somebody on another network sees is in daily-limit-banner.js.

/** The Worker's answer: { on, networks, max, address, suggested, off_by_cloudflare }. null: not read, or it failed. */
let networks = null
let networksFailed = false
let networksSaving = false
/** What the Worker refused because it would lock the owner out, to send again with their own address. */
let networksRefused = null

function networksLineState() {
  if (networksFailed) return [t('organization.stateUnread'), true]
  if (!networks) return ['']
  if (networks.on && networks.off_by_cloudflare) return [t('networks.stateStopped'), true]
  return [networks.on ? t('organization.stateOn') : t('organization.stateOff')]
}

async function loadNetworks() {
  const r = await orgRead('/networks')
  if (!r) return
  networksFailed = !r.ok || !Array.isArray(r.data.networks)
  if (!networksFailed) networks = r.data
  renderNetworks()
}

/** The network this person is on now, when the list does not name it yet. */
function ownNetwork(list) {
  const own = networks && networks.suggested
  return own && !list.some((n) => n.range === own) ? own : ''
}

function networkRow(n, i) {
  const remove = settingsIsOwner()
    ? `<button type="button" class="digest-btn danger" id="network-remove-${i}" aria-label="${escAttr(t('networks.removeOne', { range: n.range }))}"${networksSaving ? ' disabled' : ''} data-onclick="removeNetwork(${i})">${escHtml(t('team.remove'))}</button>`
    : ''
  return `<div class="org-stream org-pair"><div class="org-stream-about"><b>${escHtml(n.range)}</b>${n.note ? `<small>${escHtml(n.note)}</small>` : ''}</div>${remove}</div>`
}

function renderNetworks() {
  const { on = false, networks: list = [], max = 50, off_by_cloudflare: stopped = false } = networks || {}
  const locked = !settingsIsOwner() || !networks || networksSaving
  orgAt('networks-on').checked = on
  orgAt('networks-on').disabled = locked || (!on && licenseWaits('PUT /networks'))
  orgAt('networks-list').innerHTML = list.map(networkRow).join('')
  const room = settingsIsOwner() && networks && list.length < max && orgAt('network-form').hidden
  const own = networksRefused ? ownNetwork(networksRefused.networks) : ''
  orgAt('network-new').hidden = !room
  orgAt('network-own').hidden = !room || !!own || !ownNetwork(list)
  for (const id of ['network-new', 'network-own', 'network-add']) orgAt(id).disabled = locked
  orgAt('networks-stopped').textContent = networksFailed ? t('networks.unread') : stopped ? t('networks.stopped') : t('networks.wayBack')
  orgAt('networks-stopped').className = `digest-note${stopped ? ' org-warn' : ''}`
  orgAt('networks-fix').hidden = !own || locked
  orgAt('networks-fix').textContent = own ? t('networks.addOwn', { range: own }) : ''
  renderOrgLists()
}

/** The Worker takes the switch and the whole list together. True when it was saved. */
async function saveNetworks(next, focusId) {
  if (networksSaving || !networks || !settingsIsOwner()) {
    renderNetworks()
    return false
  }
  const view = orgView
  networksSaving = true
  networksRefused = null
  orgError('networks-error', '')
  renderNetworks()
  const r = await orgSave('PUT', '/networks', next)
  if (!r) return false
  const lockedOut = r.data.code === 'own_address_missing'
  // They may have moved to another network since the page was read: ask what to add now.
  const person = orgPerson
  if (lockedOut) await loadNetworks()
  if (person !== orgPerson) return false
  networksSaving = false
  if (r.ok) {
    networks = r.data
    networksFailed = false
    showToast(t('settingsPanel.saved'))
  } else {
    const said = !lockedOut ? r.error : r.data.address ? t('networks.ownMissing', { address: r.data.address }) : t('networks.ownUnknown')
    if (view === orgView) {
      if (lockedOut) networksRefused = next
      orgError('networks-error', said)
    } else showToast(said)
  }
  renderNetworks()
  if (view === orgView) orgFocus(orgAt('networks-fix').hidden ? focusId : 'networks-fix')
  return r.ok
}

function switchNetworks(on) {
  return saveNetworks({ on, networks: networks ? networks.networks : [] }, 'networks-on')
}

function addOwnNetwork() {
  const own = networksRefused && ownNetwork(networksRefused.networks)
  if (own) return saveNetworks({ on: networksRefused.on, networks: [...networksRefused.networks, { range: own, note: '' }] }, 'networks-on')
}

/** `own`: filled in with the network this person is on now. */
function openNetworkForm(own) {
  if (!settingsIsOwner() || !networks) return
  orgAt('network-form').hidden = false
  orgAt('network-range').value = own ? networks.suggested || '' : ''
  renderNetworks()
  orgAt(own ? 'network-note' : 'network-range').focus()
}

/** Also when the page is left (organization.js). */
function closeNetworkForm() {
  orgView++
  orgAt('network-range').value = orgAt('network-note').value = ''
  orgAt('network-form').hidden = true
  networksRefused = null
  orgError('networks-error', '')
  renderNetworks()
}

function cancelNetworkForm() {
  closeNetworkForm()
  orgLeaveForm('network-new', 'networks')
}

async function addNetwork() {
  const range = (orgAt('network-range').value || '').trim()
  if (!range) {
    orgError('networks-error', t('networks.rangeMissing'))
    return orgAt('network-range').focus()
  }
  if (!networks) return
  const view = orgView
  const saved = await saveNetworks({ on: networks.on, networks: [...networks.networks, { range, note: (orgAt('network-note').value || '').trim() }] }, 'network-range')
  if (saved && view === orgView) cancelNetworkForm()
}

function removeNetwork(i) {
  if (networks) return saveNetworks({ on: networks.on, networks: networks.networks.filter((_n, at) => at !== i) }, 'network-new')
}

function forgetNetworks() {
  networks = null
  networksFailed = networksSaving = false
  closeNetworkForm()
}
